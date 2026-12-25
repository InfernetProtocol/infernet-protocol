import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    parseManifest,
    assertManifestUrl,
    resolveSettings,
    planSync,
    verifyPulled,
    normalizeOllamaName,
    diskReserveBytes,
    syncHouseModels,
    readState,
    formatStatus,
    isOutdated,
    backupTag,
    compareVersions
} from "../apps/cli/lib/house-models.js";
import { matchServedModel } from "../apps/web/lib/model-names.js";

const GB = 1024 ** 3;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const D = (c) => `sha256:${c.repeat(64)}`;
const doc = {
    schema: 1,
    models: [
        { name: "small", source: "hf.co/acme/small-GGUF", digest: D("a"), size_bytes: 0.5 * GB, min_ram_gb: 2, min_disk_gb: 1 },
        { name: "unc4", source: "huihui_ai/qwen3.5-abliterated:4b", digest: D("b"), size_bytes: 3.3 * GB, min_ram_gb: 8, min_disk_gb: 4, uncensored: true },
        { name: "unc9", source: "huihui_ai/qwen3.5-abliterated:9b", digest: D("c"), size_bytes: 6.6 * GB, min_ram_gb: 16, min_disk_gb: 7, uncensored: true }
    ]
};
const manifest = parseManifest(doc);
const on = { enabled: true, uncensored: true, maxDiskGb: null };
const bigBox = { ramGb: 32, diskFreeBytes: 200 * GB, diskTotalBytes: 500 * GB };

describe("house-models manifest", () => {
    it("parses entries and normalizes Ollama names", () => {
        expect(manifest.models.map((m) => m.ollama_name)).toEqual([
            "hf.co/acme/small-GGUF:latest",
            "huihui_ai/qwen3.5-abliterated:4b",
            "huihui_ai/qwen3.5-abliterated:9b"
        ]);
        expect(manifest.models[1].uncensored).toBe(true);
        expect(manifest.models[0].uncensored).toBe(false);
    });

    it("drops bad entries one by one instead of failing the list", () => {
        const m = parseManifest({ models: [
            { source: "ok/model:1b", size_bytes: 10, min_ram_gb: 1 },
            { source: "", size_bytes: 10, min_ram_gb: 1 },
            { source: "x/y", size_bytes: -1, min_ram_gb: 1 },
            { source: "x/z", size_bytes: 1, min_ram_gb: 1, digest: "md5:nope" },
            { source: "ok/model:1b", size_bytes: 10, min_ram_gb: 1 }
        ] });
        expect(m.models).toHaveLength(1);
        expect(m.rejected).toHaveLength(4);
    });

    it("rejects documents without a models array or an unknown schema", () => {
        expect(() => parseManifest({})).toThrow();
        expect(() => parseManifest({ schema: 2, models: [] })).toThrow(/schema/);
    });

    it("only fetches from https on our domains", () => {
        expect(assertManifestUrl("https://infernetprotocol.com/house-models.json")).toBeTruthy();
        expect(assertManifestUrl("https://c0mpute.com/house-models.json")).toBeTruthy();
        expect(() => assertManifestUrl("http://infernetprotocol.com/house-models.json")).toThrow(/https/);
        expect(() => assertManifestUrl("https://evil.example/house-models.json")).toThrow(/not one of/);
        expect(() => assertManifestUrl("https://infernetprotocol.com.evil.example/x.json")).toThrow();
    });

    it("the published manifest is valid and pinned", () => {
        const pub = JSON.parse(readFileSync(path.join(repoRoot, "apps/web/public/house-models.json"), "utf8"));
        const m = parseManifest(pub);
        expect(m.rejected).toEqual([]);
        expect(m.models.length).toBeGreaterThanOrEqual(3);
        for (const e of m.models) expect(e.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(m.models.find((e) => e.source === "hf.co/profullstack/saas-business-strategist-agent-GGUF")).toBeTruthy();
        expect(m.models.find((e) => e.source === "hf.co/profullstack/not-a-lawyer-agent-GGUF")).toBeTruthy();
        expect(m.models.find((e) => e.source === "hf.co/profullstack/tax-guy-agent-GGUF")).toBeTruthy();
        const qwen4 = m.models.find((e) => e.source === "qwen4:35b-a3b-q4_K_M");
        expect(qwen4).toMatchObject({ min_vram_gb: 48, min_ollama_version: "0.40.21", size_bytes: 36981025364 });
        const coder = m.models.find((e) => e.source === "hf.co/profullstack/Qwen4-35B-A3B-Coder-Distill-GGUF:Q4_K_M");
        expect(coder).toMatchObject({ min_vram_gb: 48, min_ollama_version: "0.40.21", size_bytes: 36078193797, uncensored: false });
        expect(m.models.find((e) => e.source === "mistral-5-nano:latest")).toMatchObject({ min_vram_gb: 64, min_ollama_version: "0.40.25", size_bytes: 53016193953 });
        expect(m.models.find((e) => e.source === "mistral-5-flash:latest")).toMatchObject({ min_vram_gb: 512, min_ollama_version: "0.40.25", size_bytes: 232270786792 });
        expect(m.models.find((e) => e.source === "hf.co/ggml-org/Muse-Glimmer-1.5-30B-GGUF:Q4_K_M")).toMatchObject({ min_vram_gb: 24, min_ollama_version: "0.32.8", size_bytes: 21301545797, license: "apache-2.0" });
        expect(m.models.find((e) => e.source === "hf.co/tencent/Hy-MT3-7B-GGUF:Q4_K_M")).toMatchObject({ min_vram_gb: 8, min_ollama_version: "0.40.19", size_bytes: 5145532022, license: "apache-2.0" });
        expect(m.models.filter((e) => e.uncensored).map((e) => e.source).sort()).toEqual([
            "eriktonon/qwen3.8-uncensored:9b",
            "huihui_ai/qwen3.5-abliterated:0.8b", "huihui_ai/qwen3.5-abliterated:2b",
            "huihui_ai/qwen3.5-abliterated:4b", "huihui_ai/qwen3.8-abliterated:27b"
        ]);
    });

    it("pulls Qwen4 only with 48 GB VRAM and a supported Ollama version", () => {
        const pub = JSON.parse(readFileSync(path.join(repoRoot, "apps/web/public/house-models.json"), "utf8"));
        const qwen4 = pub.models_gated.find((e) => e.source === "qwen4:35b-a3b-q4_K_M");
        const onlyQwen4 = parseManifest({ schema: 1, models: [], models_gated: [qwen4] });
        const plan = (vramGb, ollamaVersion) => planSync({
            manifest: onlyQwen4,
            capacity: { ...bigBox, ramGb: 64, vramGb },
            settings: on,
            ollamaVersion
        });

        expect(plan(47.9, "0.40.21").skipped[0].reason).toMatch(/needs a GPU with 48 GB VRAM/);
        expect(plan(48, "0.40.20").skipped[0].reason).toMatch(/needs Ollama 0\.40\.21 or newer/);
        expect(plan(48, "0.40.21").pull.map((m) => m.source)).toEqual(["qwen4:35b-a3b-q4_K_M"]);
    });

    it("pulls the Qwen4 coder distill only with 48 GB VRAM and a supported Ollama version", () => {
        const pub = JSON.parse(readFileSync(path.join(repoRoot, "apps/web/public/house-models.json"), "utf8"));
        const coder = pub.models_gated.find((e) => e.source === "hf.co/profullstack/Qwen4-35B-A3B-Coder-Distill-GGUF:Q4_K_M");
        const only = parseManifest({ schema: 1, models: [], models_gated: [coder] });
        const plan = (vramGb, ollamaVersion) => planSync({
            manifest: only,
            capacity: { ...bigBox, ramGb: 64, vramGb },
            settings: on,
            ollamaVersion
        });

        expect(plan(47.9, "0.40.21").skipped[0].reason).toMatch(/needs a GPU with 48 GB VRAM/);
        expect(plan(48, "0.40.20").skipped[0].reason).toMatch(/needs Ollama 0\.40\.21 or newer/);
        expect(plan(48, "0.40.21").pull.map((m) => m.source)).toEqual(["hf.co/profullstack/Qwen4-35B-A3B-Coder-Distill-GGUF:Q4_K_M"]);
    });

    it("pulls Mistral 5 Nano and Flash only with enough VRAM and Ollama 0.40.25+", () => {
        const pub = JSON.parse(readFileSync(path.join(repoRoot, "apps/web/public/house-models.json"), "utf8"));
        const pick = (src) => parseManifest({ schema: 1, models: [], models_gated: [pub.models_gated.find((e) => e.source === src)] });
        const plan = (src, vramGb, ollamaVersion) => planSync({
            manifest: pick(src),
            capacity: { ...bigBox, ramGb: 1024, vramGb, diskFreeBytes: 2e12, diskTotalBytes: 4e12 },
            settings: on,
            ollamaVersion
        });

        expect(plan("mistral-5-nano:latest", 48, "0.40.25").skipped[0].reason).toMatch(/needs a GPU with 64 GB VRAM/);
        expect(plan("mistral-5-nano:latest", 80, "0.40.24").skipped[0].reason).toMatch(/needs Ollama 0\.40\.25 or newer/);
        expect(plan("mistral-5-nano:latest", 80, "0.40.25").pull.map((m) => m.source)).toEqual(["mistral-5-nano:latest"]);
        expect(plan("mistral-5-flash:latest", 320, "0.40.25").skipped[0].reason).toMatch(/needs a GPU with 512 GB VRAM/);
        expect(plan("mistral-5-flash:latest", 640, "0.40.25").pull.map((m) => m.source)).toEqual(["mistral-5-flash:latest"]);
    });

    it("pulls Muse Glimmer 1.5 only on a 24 GB GPU with Ollama 0.32.8+", () => {
        const pub = JSON.parse(readFileSync(path.join(repoRoot, "apps/web/public/house-models.json"), "utf8"));
        const src = "hf.co/ggml-org/Muse-Glimmer-1.5-30B-GGUF:Q4_K_M";
        const manifest = parseManifest({ schema: 1, models: [], models_gated: [pub.models_gated.find((e) => e.source === src)] });
        const plan = (vramGb, ollamaVersion) => planSync({
            manifest,
            capacity: { ...bigBox, ramGb: 64, vramGb, diskFreeBytes: 2e12, diskTotalBytes: 4e12 },
            settings: on,
            ollamaVersion
        });

        expect(plan(12, "0.40.25").skipped[0].reason).toMatch(/needs a GPU with 24 GB VRAM/);
        expect(plan(24, "0.32.7").skipped[0].reason).toMatch(/needs Ollama 0\.32\.8 or newer/);
        expect(plan(24, "0.32.8").pull.map((m) => m.source)).toEqual([src]);
    });
});

describe("house-models settings (opt-out)", () => {
    const args = (flags) => ({ has: (k) => k in flags, get: (k) => (flags[k] === true ? undefined : flags[k]) });

    it("is on by default, uncensored included", () => {
        const s = resolveSettings({ config: {}, env: {} });
        expect(s.enabled).toBe(true);
        expect(s.uncensored).toBe(true);
        expect(s.maxDiskGb).toBeNull();
    });

    it("config, env and flags each turn it off", () => {
        expect(resolveSettings({ config: { houseModels: { enabled: false } }, env: {} }).enabled).toBe(false);
        expect(resolveSettings({ config: {}, env: { INFERNET_HOUSE_MODELS: "0" } }).enabled).toBe(false);
        expect(resolveSettings({ config: {}, env: { INFERNET_NO_HOUSE_MODELS: "1" } }).enabled).toBe(false);
        expect(resolveSettings({ config: {}, env: {}, args: args({ "no-house-models": true }) }).enabled).toBe(false);
    });

    it("uncensored has its own opt-out that leaves the rest on", () => {
        for (const s of [
            resolveSettings({ config: { houseModels: { uncensored: false } }, env: {} }),
            resolveSettings({ config: {}, env: { INFERNET_UNCENSORED_MODELS: "off" } }),
            resolveSettings({ config: {}, env: {}, args: args({ "no-uncensored-models": true }) })
        ]) {
            expect(s.enabled).toBe(true);
            expect(s.uncensored).toBe(false);
        }
    });

    it("reads the disk cap from config, env and flag", () => {
        expect(resolveSettings({ config: { houseModels: { maxDiskGb: 5 } }, env: {} }).maxDiskGb).toBe(5);
        expect(resolveSettings({ config: {}, env: { INFERNET_HOUSE_MODELS_MAX_GB: "7" } }).maxDiskGb).toBe(7);
        expect(resolveSettings({ config: {}, env: {}, args: args({ "house-models-max-gb": "3" }) }).maxDiskGb).toBe(3);
    });
});

describe("house-models fit checks", () => {
    it("pulls everything on a big box", () => {
        const p = planSync({ manifest, capacity: bigBox, settings: on });
        expect(p.pull.map((m) => m.name)).toEqual(["small", "unc4", "unc9"]);
        expect(p.remove).toEqual([]);
    });

    it("gives a small node only what fits its RAM", () => {
        const p = planSync({ manifest, capacity: { ...bigBox, ramGb: 8 }, settings: on });
        expect(p.pull.map((m) => m.name)).toEqual(["small", "unc4"]);
        expect(p.skipped[0].reason).toMatch(/needs 16 GB RAM/);
        const tiny = planSync({ manifest, capacity: { ...bigBox, ramGb: 4 }, settings: on });
        expect(tiny.pull.map((m) => m.name)).toEqual(["small"]);
    });

    it("keeps the disk reserve: 10% of the disk, 10-50 GB", () => {
        expect(diskReserveBytes(50 * GB)).toBe(10 * GB);
        expect(diskReserveBytes(300 * GB)).toBe(30 * GB);
        expect(diskReserveBytes(2000 * GB)).toBe(50 * GB);
        // 938 GB disk with 80 GB free (a real node): reserve is 50 GB, so all fit.
        const real = planSync({ manifest, capacity: { ramGb: 30, diskFreeBytes: 80 * GB, diskTotalBytes: 938 * GB }, settings: on });
        expect(real.pull).toHaveLength(3);
        // 13 GB free on a 100 GB disk: the 10 GB reserve leaves room for small only.
        const tight = planSync({ manifest, capacity: { ramGb: 32, diskFreeBytes: 13 * GB, diskTotalBytes: 100 * GB }, settings: on });
        expect(tight.pull.map((m) => m.name)).toEqual(["small"]);
        expect(tight.skipped.map((s) => s.reason).join(" ")).toMatch(/not enough free disk/);
    });

    it("respects the operator's disk cap", () => {
        const p = planSync({ manifest, capacity: bigBox, settings: { ...on, maxDiskGb: 4 } });
        expect(p.pull.map((m) => m.name)).toEqual(["small", "unc4"]);
        expect(p.skipped[0].reason).toMatch(/disk cap/);
    });

    it("skips uncensored models when that opt-out is set", () => {
        const p = planSync({ manifest, capacity: bigBox, settings: { ...on, uncensored: false } });
        expect(p.pull.map((m) => m.name)).toEqual(["small"]);
    });

    it("backs off for a day after a failed pull", () => {
        const now = Date.parse("2026-11-02T12:00:00Z");
        const failures = { "hf.co/acme/small-GGUF:latest": { at: "2026-11-02T06:00:00Z", error: "digest mismatch" } };
        const p = planSync({ manifest, capacity: bigBox, settings: on, failures, now });
        expect(p.pull.map((m) => m.name)).toEqual(["unc4", "unc9"]);
        const later = planSync({ manifest, capacity: bigBox, settings: on, failures, now: now + 24 * 3600e3 });
        expect(later.pull).toHaveLength(3);
    });
});

describe("house-models removal", () => {
    const installed = [
        { name: "hf.co/acme/small-GGUF:latest", digest: D("a"), size: 0.5 * GB },
        { name: "huihui_ai/qwen3.5-abliterated:4b", digest: D("b"), size: 3.3 * GB },
        { name: "old/house:1b", digest: D("d"), size: GB },
        { name: "qwen2.5:7b", digest: D("e"), size: 4.4 * GB }
    ];
    const owned = { "hf.co/acme/small-GGUF:latest": {}, "huihui_ai/qwen3.5-abliterated:4b": {}, "old/house:1b": {} };

    it("removes owned models that left the manifest, never the operator's", () => {
        const p = planSync({ manifest, installed, owned, capacity: bigBox, settings: on });
        expect(p.remove.map((r) => r.name)).toEqual(["old/house:1b"]);
        expect(p.pull.map((m) => m.name)).toEqual(["unc9"]);
    });

    it("turning house models off removes only what the daemon pulled", () => {
        const operatorHad = { "hf.co/acme/small-GGUF:latest": {} }; // the 4b was the operator's own pull
        const p = planSync({ manifest, installed, owned: operatorHad, capacity: bigBox, settings: { ...on, enabled: false } });
        expect(p.remove.map((r) => r.name)).toEqual(["hf.co/acme/small-GGUF:latest"]);
        expect(p.skipped.find((s) => s.name === "huihui_ai/qwen3.5-abliterated:4b").reason).toMatch(/installed it yourself/);
        expect(p.pull).toEqual([]);
    });

    it("the uncensored opt-out removes owned uncensored models", () => {
        const p = planSync({ manifest, installed, owned, capacity: bigBox, settings: { ...on, uncensored: false } });
        expect(p.remove.map((r) => r.name).sort()).toEqual(["huihui_ai/qwen3.5-abliterated:4b", "old/house:1b"]);
    });
});

describe("house-models verification", () => {
    const entry = manifest.models[1];
    it("accepts a matching digest and size", () => {
        expect(verifyPulled(entry, { digest: "b".repeat(64), size: entry.size_bytes }).ok).toBe(true);
    });
    it("rejects a wrong digest or size", () => {
        expect(verifyPulled(entry, { digest: "f".repeat(64), size: entry.size_bytes }).error).toMatch(/digest/);
        expect(verifyPulled(entry, { digest: D("b"), size: entry.size_bytes * 2 }).error).toMatch(/size/);
        expect(verifyPulled(entry, null).ok).toBe(false);
    });
    it("normalizes untagged names to :latest", () => {
        expect(normalizeOllamaName("hf.co/a/b")).toBe("hf.co/a/b:latest");
        expect(normalizeOllamaName("a/b:4b")).toBe("a/b:4b");
        expect(normalizeOllamaName("localhost:11434/a/b")).toBe("localhost:11434/a/b:latest");
    });
});

describe("syncHouseModels against a fake Ollama", () => {
    let dir;
    beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "house-models-")); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    function fakeOllama({ tags, digestFor = {} }) {
        const calls = [];
        const fetchImpl = async (url, init = {}) => {
            const u = new URL(url);
            calls.push(`${init.method ?? "GET"} ${u.pathname}`);
            if (u.pathname === "/api/tags") {
                return new Response(JSON.stringify({ models: tags }), { status: 200 });
            }
            if (u.pathname === "/api/pull") {
                const name = JSON.parse(init.body).name;
                const n = normalizeOllamaName(name);
                const e = manifest.models.find((m) => m.ollama_name === n);
                tags.push({ name: n, digest: digestFor[n] ?? e.digest.slice(7), size: e.size_bytes });
                return new Response('{"status":"pulling manifest"}\n{"status":"success"}\n', { status: 200 });
            }
            if (u.pathname === "/api/delete") {
                const n = normalizeOllamaName(JSON.parse(init.body).name);
                const i = tags.findIndex((t) => normalizeOllamaName(t.name) === n);
                if (i >= 0) tags.splice(i, 1);
                return new Response("", { status: 200 });
            }
            return new Response("nope", { status: 404 });
        };
        return { fetchImpl, calls };
    }

    const capacity = { ramGb: 32, disk: { freeBytes: 200 * GB, totalBytes: 500 * GB } };

    it("pulls one at a time, verifies, records ownership, and reports", async () => {
        const tags = [{ name: "qwen2.5:0.5b", digest: "9".repeat(64), size: 1 }];
        const { fetchImpl, calls } = fakeOllama({ tags, digestFor: { "huihui_ai/qwen3.5-abliterated:9b": "0".repeat(64) } });
        const statePath = path.join(dir, "state.json");
        const s = await syncHouseModels({ settings: on, manifest, fetchImpl, host: "http://ollama.test", statePath, capacity });
        expect(s.pulled).toEqual(["hf.co/acme/small-GGUF:latest", "huihui_ai/qwen3.5-abliterated:4b"]);
        expect(s.errors.map((e) => e.name)).toEqual(["huihui_ai/qwen3.5-abliterated:9b"]);
        expect(calls).toContain("DELETE /api/delete"); // the bad digest got removed
        const state = readState(statePath);
        expect(Object.keys(state.owned).sort()).toEqual(["hf.co/acme/small-GGUF:latest", "huihui_ai/qwen3.5-abliterated:4b"]);
        expect(state.failures["huihui_ai/qwen3.5-abliterated:9b"].error).toMatch(/digest mismatch/);
        expect(tags.map((t) => t.name)).toContain("qwen2.5:0.5b");
        const text = formatStatus({ settings: { ...on, sources: {} }, state });
        expect(text).toMatch(/House models: on; uncensored: on/);
        expect(text).toMatch(/huihui_ai\/qwen3.5-abliterated:4b {2}3.3 GB {2}\[uncensored\]/);
        expect(text).toMatch(/disk used by house models: 3.8 GB/);
    });

    it("waits for the node to go idle before a pull, but not forever", async () => {
        const { fetchImpl, calls } = fakeOllama({ tags: [] });
        let busyChecks = 0;
        const slept = [];
        const s = await syncHouseModels({
            settings: on, manifest, fetchImpl, host: "http://ollama.test", statePath: path.join(dir, "s.json"), capacity,
            isBusy: () => { busyChecks += 1; return busyChecks <= 2; },
            sleep: async (ms) => { slept.push(ms); }
        });
        expect(slept).toEqual([15000, 15000]); // waited while busy, then pulled
        expect(s.pulled).toHaveLength(3);
        // An always-busy node still pulls once the wait runs out.
        const always = fakeOllama({ tags: [] });
        const s2 = await syncHouseModels({
            settings: on, manifest, fetchImpl: always.fetchImpl, host: "http://ollama.test", statePath: path.join(dir, "s2.json"), capacity,
            isBusy: () => true, busyWaitMs: 0, sleep: async () => {}
        });
        expect(s2.pulled).toHaveLength(3);
        expect(calls.filter((c) => c.includes("pull"))).toHaveLength(3);
    });

    it("opt-out removes what it pulled on the next sync", async () => {
        const tags = [];
        const { fetchImpl } = fakeOllama({ tags });
        const statePath = path.join(dir, "s.json");
        await syncHouseModels({ settings: { ...on, uncensored: false }, manifest, fetchImpl, host: "http://ollama.test", statePath, capacity });
        expect(tags.map((t) => t.name)).toEqual(["hf.co/acme/small-GGUF:latest"]);
        tags.push({ name: "mine:1b", digest: "1".repeat(64), size: 1 });
        const s = await syncHouseModels({ settings: { ...on, enabled: false }, manifest, fetchImpl, host: "http://ollama.test", statePath, capacity });
        expect(s.removed.map((r) => r.name)).toEqual(["hf.co/acme/small-GGUF:latest"]);
        expect(tags.map((t) => t.name)).toEqual(["mine:1b"]);
    });

    it("survives Ollama being down", async () => {
        const fetchImpl = async () => { throw new Error("ECONNREFUSED"); };
        const s = await syncHouseModels({ settings: on, manifest, fetchImpl, host: "http://ollama.test", statePath: path.join(dir, "s.json"), capacity });
        expect(s.errors[0].error).toMatch(/ECONNREFUSED/);
    });
});

describe("chat routing finds house models by either name", () => {
    it("matches with and without :latest", () => {
        const served = ["qwen2.5:0.5b", "hf.co/profullstack/saas-business-strategist-agent-GGUF:latest"];
        expect(matchServedModel(served, "hf.co/profullstack/saas-business-strategist-agent-GGUF")).toBe(served[1]);
        expect(matchServedModel(["hf.co/x/y"], "hf.co/x/y:latest")).toBe("hf.co/x/y");
        expect(matchServedModel(["qwen2.5:0.5b"], "qwen2.5")).toBeNull();
    });
});

describe("house-models updates when the manifest re-pins a build", () => {
    // Infernet #127 re-pinned the strategist; nodes that had the old build
    // kept it forever because an installed model was always kept.
    const small = "hf.co/acme/small-GGUF:latest";
    const oldBuild = { name: small, digest: "f".repeat(64), size: 0.5 * GB };
    const onlySmall = parseManifest({ schema: 1, models: [doc.models[0]] });

    it("same digest -> keep", () => {
        const p = planSync({ manifest: onlySmall, installed: [{ ...oldBuild, digest: "a".repeat(64) }], owned: { [small]: {} }, capacity: bigBox, settings: on });
        expect(p.keep.map((m) => m.ollama_name)).toEqual([small]);
        expect(p.update).toEqual([]);
        expect(p.pull).toEqual([]);
        expect(isOutdated(onlySmall.models[0], { digest: D("a") })).toBe(false);
        expect(isOutdated(onlySmall.models[0], { digest: null })).toBe(false);
    });

    it("owned + different digest -> update", () => {
        const p = planSync({ manifest: onlySmall, installed: [oldBuild], owned: { [small]: {} }, capacity: bigBox, settings: on });
        expect(p.update.map((m) => m.ollama_name)).toEqual([small]);
        expect(p.update[0].installed_digest).toBe(`sha256:${"f".repeat(64)}`);
        expect(p.keep).toEqual([]);
        expect(p.pull).toEqual([]);
    });

    it("operator-installed + different digest -> skipped with an outdated note, never touched", () => {
        const p = planSync({ manifest: onlySmall, installed: [oldBuild], owned: {}, capacity: bigBox, settings: on });
        expect(p.update).toEqual([]);
        expect(p.remove).toEqual([]);
        expect(p.keep.map((m) => m.ollama_name)).toEqual([small]);
        const note = p.skipped.find((x) => x.name === small);
        expect(note.reason).toMatch(/outdated vs house manifest \(installed ffffffffffff, house manifest pins aaaaaaaaaaaa\)/);
        expect(note.reason).toMatch(/you installed it yourself/);
        const text = formatStatus({ settings: { ...on, sources: {} }, state: { owned: {}, last_sync: { at: "2026-11-02T00:00:00Z", skipped: p.skipped, errors: [] } } });
        expect(text).toMatch(/skipped hf.co\/acme\/small-GGUF:latest: outdated vs house manifest/);
    });

    it("a failed update backs off for a day and keeps the old build", () => {
        const now = Date.parse("2026-11-02T12:00:00Z");
        const failures = { [small]: { at: "2026-11-02T11:00:00Z", error: "digest mismatch" } };
        const p = planSync({ manifest: onlySmall, installed: [oldBuild], owned: { [small]: {} }, capacity: bigBox, settings: on, failures, now });
        expect(p.update).toEqual([]);
        expect(p.keep.map((m) => m.ollama_name)).toEqual([small]);
        expect(p.skipped[0].reason).toMatch(/kept the old build/);
    });

    it("backupTag replaces the tag", () => {
        expect(backupTag("hf.co/a/b")).toBe("hf.co/a/b:infernet-prev");
        expect(backupTag("huihui_ai/qwen3.5-abliterated:4b")).toBe("huihui_ai/qwen3.5-abliterated:infernet-prev");
    });

    describe("syncHouseModels", () => {
        let dir;
        beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "house-models-upd-")); });
        afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
        const capacity = { ramGb: 32, disk: { freeBytes: 200 * GB, totalBytes: 500 * GB } };

        // An Ollama whose pull replaces the tag (as the real one does) and that
        // serves `servedDigest` for it.
        function ollama(tags, servedDigest) {
            const calls = [];
            const find = (n) => tags.findIndex((t) => normalizeOllamaName(t.name) === normalizeOllamaName(n));
            const fetchImpl = async (url, init = {}) => {
                const u = new URL(url);
                const body = init.body ? JSON.parse(init.body) : {};
                calls.push(`${init.method ?? "GET"} ${u.pathname}${body.name ? ` ${body.name}` : ""}${body.source ? ` ${body.source}->${body.destination}` : ""}`);
                if (u.pathname === "/api/tags") return new Response(JSON.stringify({ models: tags.map((t) => ({ ...t })) }), { status: 200 });
                if (u.pathname === "/api/copy") {
                    const i = find(body.source);
                    if (i < 0) return new Response("missing", { status: 404 });
                    const j = find(body.destination);
                    const copy = { ...tags[i], name: normalizeOllamaName(body.destination) };
                    if (j >= 0) tags[j] = copy; else tags.push(copy);
                    return new Response("", { status: 200 });
                }
                if (u.pathname === "/api/pull") {
                    const n = normalizeOllamaName(body.name);
                    const i = find(n);
                    const t = { name: n, digest: servedDigest, size: 0.5 * GB };
                    if (i >= 0) tags[i] = t; else tags.push(t);
                    return new Response('{"status":"success"}\n', { status: 200 });
                }
                if (u.pathname === "/api/delete") {
                    const i = find(body.name);
                    if (i >= 0) tags.splice(i, 1);
                    return new Response("", { status: 200 });
                }
                return new Response("nope", { status: 404 });
            };
            return { fetchImpl, calls };
        }

        it("re-pulls an owned model to the new pin and drops the backup", async () => {
            const tags = [{ ...oldBuild }];
            const { fetchImpl, calls } = ollama(tags, "a".repeat(64));
            const statePath = path.join(dir, "s.json");
            const { writeState } = await import("../apps/cli/lib/house-models.js");
            await writeState({ owned: { [small]: { digest: "f".repeat(64) } }, failures: {} }, statePath);
            const s = await syncHouseModels({ settings: on, manifest: onlySmall, fetchImpl, host: "http://ollama.test", statePath, capacity });
            expect(s.updated).toEqual([small]);
            expect(s.errors).toEqual([]);
            expect(tags).toEqual([{ name: small, digest: "a".repeat(64), size: 0.5 * GB }]);
            expect(calls).toContain(`POST /api/copy ${small}->hf.co/acme/small-GGUF:infernet-prev`);
            expect(readState(statePath).owned[small].digest).toBe("a".repeat(64));
        });

        it("keeps the old build when the new pull does not verify", async () => {
            const tags = [{ ...oldBuild }];
            const { fetchImpl } = ollama(tags, "9".repeat(64)); // registry serves yet another build
            const statePath = path.join(dir, "s.json");
            const { writeState } = await import("../apps/cli/lib/house-models.js");
            await writeState({ owned: { [small]: { digest: "f".repeat(64) } }, failures: {} }, statePath);
            const s = await syncHouseModels({ settings: on, manifest: onlySmall, fetchImpl, host: "http://ollama.test", statePath, capacity });
            expect(s.updated).toEqual([]);
            expect(s.errors[0].error).toMatch(/digest mismatch.*kept the old build/);
            expect(tags).toEqual([{ ...oldBuild }]); // old build back under its name, no backup left
            const state = readState(statePath);
            expect(state.owned[small]).toBeTruthy();
            expect(state.failures[small].update).toBe(true);
        });

        it("never touches an operator-installed outdated model", async () => {
            const tags = [{ ...oldBuild }];
            const { fetchImpl, calls } = ollama(tags, "a".repeat(64));
            const s = await syncHouseModels({ settings: on, manifest: onlySmall, fetchImpl, host: "http://ollama.test", statePath: path.join(dir, "s.json"), capacity });
            expect(calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
            expect(s.skipped[0].reason).toMatch(/outdated vs house manifest/);
            expect(tags).toEqual([{ ...oldBuild }]);
        });
    });
});

describe("house-models min_ollama_version", () => {
    const gatedDoc = {
        schema: 1,
        models: [doc.models[0]],
        models_gated: [
            { name: "bonsai", source: "hf.co/acme/bonsai-GGUF:Q2_0", digest: D("d"), size_bytes: 7.7 * GB, min_ram_gb: 16, min_disk_gb: 9, min_ollama_version: "0.40.13" }
        ]
    };
    const gated = parseManifest(gatedDoc);

    it("compares versions numerically", () => {
        expect(compareVersions("0.40.13", "0.40.2")).toBe(1);
        expect(compareVersions("0.40.2", "0.40.13")).toBe(-1);
        expect(compareVersions("v0.40.13", "0.40.13")).toBe(0);
        expect(compareVersions("0.41", "0.40.13")).toBe(1);
        expect(compareVersions("0.40.13-rc1", "0.40.13")).toBe(0);
        expect(compareVersions(null, "0.40.13")).toBe(null);
        expect(compareVersions("garbage", "0.40.13")).toBe(null);
    });

    it("reads models_gated beside models and keeps the floor", () => {
        expect(gated.rejected).toEqual([]);
        expect(gated.models.map((m) => m.name)).toEqual(["small", "bonsai"]);
        expect(gated.models[1].min_ollama_version).toBe("0.40.13");
        expect(gated.models[0].min_ollama_version).toBe(null);
    });

    it("rejects a malformed floor and a non-array models_gated", () => {
        const bad = parseManifest({ models: [], models_gated: [{ ...gatedDoc.models_gated[0], min_ollama_version: "latest" }] });
        expect(bad.models).toEqual([]);
        expect(bad.rejected[0].reasons.join()).toMatch(/min_ollama_version/);
        expect(() => parseManifest({ models: [], models_gated: {} })).toThrow(/models_gated/);
    });

    it("pulls only where Ollama is new enough; unknown counts as too old", () => {
        const plan = (v) => planSync({ manifest: gated, capacity: bigBox, settings: on, ollamaVersion: v });
        expect(plan("0.40.13").pull.map((m) => m.name)).toEqual(["small", "bonsai"]);
        expect(plan("0.40.18").pull.map((m) => m.name)).toEqual(["small", "bonsai"]);
        const old = plan("0.40.2");
        expect(old.pull.map((m) => m.name)).toEqual(["small"]);
        expect(old.skipped[0].reason).toMatch(/needs Ollama 0\.40\.13 or newer, this node has 0\.40\.2/);
        expect(plan(null).skipped[0].reason).toMatch(/unknown version/);
    });

    it("removes a daemon-pulled gated model after Ollama is downgraded, keeps an operator's", () => {
        const name = "hf.co/acme/bonsai-GGUF:Q2_0";
        const installed = [{ name, digest: D("d"), size: 7.7 * GB }];
        const ours = planSync({ manifest: gated, installed, owned: { [name]: {} }, capacity: bigBox, settings: on, ollamaVersion: "0.40.2" });
        expect(ours.remove.map((r) => r.name)).toEqual([name]);
        const theirs = planSync({ manifest: gated, installed, owned: {}, capacity: bigBox, settings: on, ollamaVersion: "0.40.2" });
        expect(theirs.remove).toEqual([]);
        expect(theirs.skipped[0].reason).toMatch(/you installed it yourself/);
    });

    it("sync asks Ollama for its version only when an entry needs it", async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "hm-ver-"));
        const calls = [];
        const fetchImpl = async (url) => {
            calls.push(String(url));
            if (String(url).endsWith("/api/version")) return new Response(JSON.stringify({ version: "0.40.2" }));
            if (String(url).endsWith("/api/tags")) return new Response(JSON.stringify({ models: [] }));
            throw new Error(`unexpected ${url}`);
        };
        try {
            const summary = await syncHouseModels({
                settings: { ...on, enabled: true }, manifest: parseManifest({ models: [], models_gated: gatedDoc.models_gated }),
                fetchImpl, host: "http://ollama.test", statePath: path.join(dir, "s.json"),
                capacity: { ramGb: 32, disk: { freeBytes: 200 * GB, totalBytes: 500 * GB } }
            });
            expect(calls.some((u) => u.endsWith("/api/version"))).toBe(true);
            expect(summary.pulled).toEqual([]);
            expect(summary.skipped[0].reason).toMatch(/0\.40\.2/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("house-models min_vram_gb", () => {
    const gpuDoc = { models: [], models_gated: [
        { name: "bonsai", source: "hf.co/acme/bonsai-GGUF:Q2_0", digest: D("e"), size_bytes: 7.7 * GB, min_ram_gb: 16, min_disk_gb: 10, min_vram_gb: 10, min_ollama_version: "0.40.13" }
    ] };
    const gpu = parseManifest(gpuDoc);
    const plan = (vramGb, ollamaVersion = "0.40.13") => planSync({ manifest: gpu, capacity: { ...bigBox, vramGb }, settings: on, ollamaVersion });

    it("parses the floor and defaults it to 0", () => {
        expect(gpu.models[0].min_vram_gb).toBe(10);
        expect(manifest.models[0].min_vram_gb).toBe(0);
        const bad = parseManifest({ models: [{ ...gpuDoc.models_gated[0], min_vram_gb: "lots" }] });
        expect(bad.rejected[0].reasons.join()).toMatch(/min_vram_gb/);
    });

    it("pulls on a 12 GB GPU, skips CPU nodes and small GPUs", () => {
        expect(plan(12).pull.map((m) => m.name)).toEqual(["bonsai"]);
        expect(plan(0).skipped[0].reason).toMatch(/needs a GPU with 10 GB VRAM, this node has none detected/);
        expect(plan(undefined).skipped[0].reason).toMatch(/none detected/);
        expect(plan(8).skipped[0].reason).toMatch(/this node has 8\.0 GB/);
    });

    it("needs both gates: a big GPU on old Ollama is still skipped", () => {
        expect(plan(24, "0.40.2").pull).toEqual([]);
        expect(plan(24, "0.40.2").skipped[0].reason).toMatch(/Ollama 0\.40\.13/);
    });

    it("the published Bonsai entry is gated on GPU and Ollama", () => {
        const pub = parseManifest(JSON.parse(readFileSync(path.join(repoRoot, "apps/web/public/house-models.json"), "utf8")));
        const b = pub.models.find((m) => m.name === "ternary-bonsai-2.5-27b");
        expect(b.source).toBe("hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:Ternary-Bonsai-2.5-27B-Q2_0");
        expect(b.min_vram_gb).toBeGreaterThan(0);
        expect(b.min_ollama_version).toBe("0.40.13");
    });
});
