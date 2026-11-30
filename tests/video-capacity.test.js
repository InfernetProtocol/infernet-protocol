import { describe, it, expect } from "vitest";
import { videoModelsFromStatus, onlineVideoModels, pickVideoModel } from "../apps/web/lib/video/capacity.js";
import { clipOnModel, validateVideoRequest } from "../apps/web/lib/billing/video.js";
import { shotCount, shotTiming } from "../apps/web/lib/video/shots.js";

const status = (tags) => ({ network: { workers_with_tag: tags } });

describe("video capacity", () => {
  it("reads online video models from c0mpute status tags", () => {
    expect(
      videoModelsFromStatus(status({ "c0mpute:video:model:wan2.1-t2v-1.3b": 1, "c0mpute:video:model:wan2.2-ti2v-5b": 0, "infernet:inference": 6 }))
    ).toEqual({ "wan2.1-t2v-1.3b": 1 });
    expect(videoModelsFromStatus({})).toBeNull();
  });

  it("does not count a CPU video node as clip capacity, but keeps it for a one-shot draft", () => {
    const cpuOnly = videoModelsFromStatus(status({ "c0mpute:video:model:wan2.1-t2v-1.3b": 1, "c0mpute:video:cpu": 1 }));
    expect(cpuOnly).toEqual({});
    expect(cpuOnly.cpuDraftNodes).toBe(1);
    const both = videoModelsFromStatus(status({ "c0mpute:video:model:wan2.1-t2v-1.3b": 2, "c0mpute:video:cpu": 1 }));
    expect(both).toEqual({ "wan2.1-t2v-1.3b": 1 });
    // The default clip cannot fall back onto the CPU node...
    expect(pickVideoModel({ model: "wan2.2-ti2v-5b", online: cpuOnly }).ok).toBe(false);
    // ...but `model: wan2.1-t2v-1.3b` (a 33-frame draft) still runs there.
    expect(pickVideoModel({ model: "wan2.1-t2v-1.3b", explicit: true, draft: true, online: cpuOnly })).toEqual({ ok: true, model: "wan2.1-t2v-1.3b" });
  });

  it("caches the status read and returns null when it fails", async () => {
    globalThis.__infernetVideoCapacity = undefined;
    let calls = 0;
    const fetchImpl = async () => (calls++, { ok: true, json: async () => status({ "c0mpute:video:model:wan2.2-ti2v-5b": 2 }) });
    expect(await onlineVideoModels({ fetchImpl, now: 1000 })).toEqual({ "wan2.2-ti2v-5b": 2 });
    await onlineVideoModels({ fetchImpl, now: 2000 });
    expect(calls).toBe(1);
    const failing = async () => { throw new Error("down"); };
    expect(await onlineVideoModels({ fetchImpl: failing, now: 100_000 })).toBeNull();
  });

  it("keeps the model when it is online or capacity is unknown", () => {
    expect(pickVideoModel({ model: "wan2.2-ti2v-5b", online: null })).toEqual({ ok: true, model: "wan2.2-ti2v-5b" });
    expect(pickVideoModel({ model: "wan2.2-ti2v-5b", online: { "wan2.2-ti2v-5b": 1 } })).toEqual({ ok: true, model: "wan2.2-ti2v-5b" });
  });

  it("fails fast with a plain reason when no video GPU is online", () => {
    const r = pickVideoModel({ model: "wan2.2-ti2v-5b", online: {} });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/No video GPU is online/);
  });

  it("falls the default back to the best online model and says so", () => {
    const r = pickVideoModel({ model: "wan2.2-ti2v-5b", online: { "wan2.1-t2v-1.3b": 1 } });
    expect(r).toMatchObject({ ok: true, model: "wan2.1-t2v-1.3b", fallback: { from: "wan2.2-ti2v-5b", to: "wan2.1-t2v-1.3b" } });
    expect(r.fallback.reason).toMatch(/rendering on wan2.1-t2v-1.3b/);
  });

  it("never silently swaps an explicit model or an adult job", () => {
    const e = pickVideoModel({ model: "wan2.2-ti2v-5b", explicit: true, online: { "wan2.1-t2v-1.3b": 1 } });
    expect(e.ok).toBe(false);
    expect(e.error).toMatch(/Online video models: wan2.1-t2v-1.3b/);
    expect(pickVideoModel({ model: "wan2.2-ti2v-5b", adult: true, online: { "wan2.1-t2v-1.3b": 1 } }).ok).toBe(false);
  });

  it("cuts a fallback 1.3B clip into 5 s shots of 81 frames", () => {
    const { long } = validateVideoRequest({ prompt: "a 30 second video of a cat and a dog" });
    const moved = clipOnModel(long, "wan2.1-t2v-1.3b");
    expect(moved).toMatchObject({ model: "wan2.1-t2v-1.3b", seconds: 30, shots: 6 });
    expect(shotTiming("wan2.1-t2v-1.3b")).toEqual({ frames: 81, fps: 16 });
    expect(shotCount(30, "wan2.1-t2v-1.3b")).toBe(1); // asked for by name: still a one-shot draft
  });
});
