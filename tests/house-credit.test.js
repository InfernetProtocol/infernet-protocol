import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { HOUSE_SOURCE, MAX_HOUSE_CREDIT_USD, parseHouseCredit } from "../apps/web/lib/billing/house-credit.js";

const ok = { subject: "cp_sub_1", amount_usd: 1, note: "house account: prove database charging" };

describe("house credit rules", () => {
    it("takes one account, whole cents and a reason", () => {
        expect(parseHouseCredit(ok)).toEqual({
            ok: true,
            value: { subject: "cp_sub_1", userId: null, amountUsd: 1, amountMicro: 1_000_000, note: "house account: prove database charging" }
        });
        expect(parseHouseCredit({ user_id: "u1", amount_usd: 0.25, note: "  goodwill   for an outage " }).value).toMatchObject({
            userId: "u1", subject: null, amountUsd: 0.25, amountMicro: 250_000, note: "goodwill for an outage"
        });
    });

    it("needs exactly one way to name the account", () => {
        expect(parseHouseCredit({ ...ok, user_id: "u1" }).ok).toBe(false);
        expect(parseHouseCredit({ amount_usd: 1, note: "why" }).ok).toBe(false);
    });

    it("refuses amounts that are not whole cents, not positive, or over the limit", () => {
        for (const amount_usd of [0, -1, 0.001, 1.005, NaN, "1", null, MAX_HOUSE_CREDIT_USD + 0.01]) {
            expect(parseHouseCredit({ ...ok, amount_usd })).toMatchObject({ ok: false, status: 400 });
        }
        expect(parseHouseCredit({ ...ok, amount_usd: MAX_HOUSE_CREDIT_USD }).ok).toBe(true);
        expect(parseHouseCredit({ ...ok, amount_usd: 0.01 }).value.amountMicro).toBe(10_000);
    });

    it("always needs a reason", () => {
        for (const note of [undefined, "", "  ", "ab", "x".repeat(201)]) {
            expect(parseHouseCredit({ ...ok, note }).ok).toBe(false);
        }
    });

    it("is marked as its own source, and the schema allows it", () => {
        expect(HOUSE_SOURCE).toBe("house");
        const sql = readFileSync(new URL("../supabase/migrations/20261206220000_house_credit.sql", import.meta.url), "utf8");
        expect(sql).toContain("check (source in ('checkout', 'x402', 'house'))");
    });
});
