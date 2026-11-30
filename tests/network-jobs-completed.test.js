import { describe, it, expect } from "vitest";
import { countCompletedWindows, COMPLETED_WINDOWS } from "../apps/web/lib/earnings/core.js";

/** A stand-in for supabase.from("jobs").select(..., {count, head}).eq().gte().is() that counts in memory. */
function fakeSupabase(rows) {
    return {
        from(table) {
            expect(table).toBe("jobs");
            const filters = [];
            const q = {
                select(cols, opts) {
                    expect(opts).toEqual({ count: "exact", head: true });
                    return q;
                },
                eq(col, v) { filters.push((r) => r[col] === v); return q; },
                gte(col, v) { filters.push((r) => r[col] >= v); return q; },
                is(col, v) { filters.push((r) => (r[col] ?? null) === v); return q; },
                then(resolve) { resolve({ count: rows.filter((r) => filters.every((f) => f(r))).length, error: null }); }
            };
            return q;
        }
    };
}

const NOW = Date.parse("2026-11-30T12:00:00Z");
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();

describe("countCompletedWindows", () => {
    it("counts completed jobs per window, billed or free, never other statuses", async () => {
        const rows = [
            { status: "completed", completed_at: ago(1), billed_user_id: "u1" },
            { status: "completed", completed_at: ago(2), billed_user_id: null },
            { status: "completed", completed_at: ago(30), billed_user_id: "u1" },
            { status: "completed", completed_at: ago(24 * 20), billed_user_id: null },
            { status: "failed", completed_at: ago(1), billed_user_id: "u1" },
            { status: "completed", completed_at: ago(24 * 40), billed_user_id: "u1" }
        ];
        const out = await countCompletedWindows(fakeSupabase(rows), NOW);
        expect(Object.keys(out)).toEqual(Object.keys(COMPLETED_WINDOWS));
        expect(out["24h"]).toEqual({ jobs: 2, free_tier_jobs: 1 });
        expect(out["7d"]).toEqual({ jobs: 3, free_tier_jobs: 1 });
        expect(out["30d"]).toEqual({ jobs: 4, free_tier_jobs: 2 });
    });

    it("surfaces a query error instead of reporting zero", async () => {
        const broken = { from: () => { const q = { select: () => q, eq: () => q, gte: () => q, is: () => q, then: (r) => r({ count: null, error: { message: "boom" } }) }; return q; } };
        await expect(countCompletedWindows(broken, NOW)).rejects.toThrow("boom");
    });
});
