import { describe, expect, it } from "vitest";
import { isPublicAddress } from "../apps/web/lib/data/infernet.js";

describe("bootstrap peers are dialable (2026-11-30)", () => {
    it("drops LAN, CGNAT, loopback and VPN fake-IP addresses", () => {
        for (const a of ["192.168.11.2", "192.168.0.195", "198.18.0.1", "198.19.2.3", "10.0.0.5", "172.16.0.1", "172.31.255.1", "100.64.0.1", "100.115.66.111", "127.0.0.1", "169.254.1.1", "0.0.0.0", "224.0.0.1", "999.1.1.1", "", null, "localhost"]) {
            expect(isPublicAddress(a), String(a)).toBe(false);
        }
    });

    it("keeps public addresses and hostnames", () => {
        for (const a of ["23.95.228.174", "152.53.47.37", "102.89.47.202", "172.32.0.1", "100.128.0.1", "198.20.0.1", "node.example.com"]) {
            expect(isPublicAddress(a), a).toBe(true);
        }
    });
});
