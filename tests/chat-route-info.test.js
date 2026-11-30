import { describe, expect, it } from "vitest";
import {
    initialRouteInfo, applyRouteEvent, routeHeaders, routeComment, providerSummary, compactRouteInfo, MAX_HEADER_BYTES
} from "../apps/web/lib/chat/route-info.js";
import { bridgeBids } from "../apps/web/lib/chat/c0mpute-inference.js";

const provider = {
    id: "p-1", node_id: "node-abc", name: "profullstack-vienna", reputation: 61, gpu_model: null,
    public_key: "secret-looking-but-public", specs: { cpu: { vendor: "amd", cores: 16, ram_gb: 31 }, gpus: [], gpu_count: 0, served_models: ["qwen2.5:0.5b"] }
};

describe("route info", () => {
    it("names the daemon, its specs and the pick decision", () => {
        const info = initialRouteInfo({
            job: { id: "job-1", model_name: "qwen2.5:0.5b" }, route: "daemon", source: "p2p", provider,
            decision: { policy: "smart", live: 8, serving_model: 6, candidates: 5, near_best: 3, ranked: [{ id: "p-1", score: 3 }] }
        }, { requestedModel: "qwen2.5:0.5b" });
        expect(info.route).toBe("daemon");
        expect(info.provider).toMatchObject({ id: "p-1", name: "profullstack-vienna", cpu: { cores: 16 } });
        expect(info.provider.public_key).toBeUndefined();
        expect(info.decision.near_best).toBe(3);
        const h = routeHeaders(info, { full: true });
        expect(h["x-infernet-route"]).toBe("daemon");
        expect(h["x-infernet-provider"]).toBe("p-1");
        expect(h["x-infernet-model"]).toBe("qwen2.5:0.5b");
        expect(JSON.parse(h["x-infernet-route-info"]).decision.ranked).toBeUndefined();
    });

    it("a c0mpute answer carries the worker, price and the bids", () => {
        const info = initialRouteInfo({ job: { id: "job-2", model_name: "qwen2.5:0.5b" }, route: "c0mpute", source: "p2p" });
        expect(routeHeaders(info)["x-infernet-provider"]).toBe("c0mpute");
        const changed = applyRouteEvent(info, {
            type: "done",
            data: { worker: "12D3KooWDoacXZDg9aUaxVbAqxqgDjK5cGiTbjM1nir3YSxTG5NF", price: 0.0073, attempts: 1, requeues: 0, bids: [{ worker: "w", eta_s: 9 }] }
        });
        expect(changed).toBe(true);
        expect(info.worker).toMatch(/YSxTG5NF$/);
        expect(info.price_usd).toBe(0.0073);
        expect(info.bids).toHaveLength(1);
        expect(compactRouteInfo(info).bid_count).toBe(1);
        expect(routeComment(info)).toMatch(/^: route \{.*\}\n\n$/);
    });

    it("a failover to another provider is reported", () => {
        const info = initialRouteInfo({ job: { id: "job-3" }, route: "daemon", source: "p2p", provider });
        expect(applyRouteEvent(info, { type: "job", data: { id: "job-3", provider_id: "p-1" } })).toBe(false);
        expect(applyRouteEvent(info, { type: "job", data: { id: "job-4", provider_id: "p-2" } })).toBe(true);
        expect(info.failovers).toBe(1);
        expect(info.provider.id).toBe("p-2");
    });

    it("headers stay ASCII and small", () => {
        const info = initialRouteInfo({ job: { id: "j" }, route: "daemon", source: "p2p", provider: { ...provider, name: "nöde ".repeat(30) } });
        const h = routeHeaders(info, { full: true });
        expect(h["x-infernet-route-info"]).toMatch(/^[\x20-\x7e]+$/);
        expect(h["x-infernet-route-info"].length).toBeLessThanOrEqual(MAX_HEADER_BYTES);
    });

    it("providerSummary tolerates rows without specs", () => {
        expect(providerSummary(null)).toBe(null);
        expect(providerSummary({ id: "x" })).toMatchObject({ id: "x", gpu: null, cpu: null });
    });

    it("bridgeBids keeps plain fields and drops junk", () => {
        expect(bridgeBids(undefined)).toBe(null);
        expect(bridgeBids([{ worker: "a", price: 0.006, eta_s: 9, gpu: true, chosen: true, secret: "x" }, null, { price: 1 }]))
            .toEqual([{ worker: "a", price: 0.006, eta_s: 9, gpu: true, chosen: true }]);
    });
});
