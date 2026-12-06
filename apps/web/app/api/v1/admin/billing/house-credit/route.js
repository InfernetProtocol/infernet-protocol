import { requireAdmin, ok, fail } from "@/lib/reservations/http";
import { parseHouseCredit } from "@/lib/billing/house-credit";
import { grantHouseCredit } from "@/lib/data/billing";
import { userIdForCoinpaySubject } from "@/lib/data/interactive-billing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/v1/admin/billing/house-credit
 * Authorization: Bearer $INFERNET_ADMIN_TOKEN (or an admin CLI login)
 *   { subject: "<CoinPay sub>" | user_id: "<Infernet user id>", amount_usd, note }
 *   → 201 { data: { topup_id, user_id, amount_usd, source: "house", note, balance_usd } }
 *
 * Grants prepaid balance with no payment behind it (lib/billing/house-credit.js):
 * our own accounts, goodwill, proving a paid path. At most 100 USD a grant, a
 * note is required, and the row is a billing_topups with source "house" so it
 * is never mistaken for money that came in.
 */
export async function POST(request) {
    const { actor, error } = await requireAdmin(request);
    if (error) return error;
    let body;
    try {
        body = await request.json();
    } catch {
        return fail(400, "invalid JSON body");
    }
    const parsed = parseHouseCredit(body);
    if (!parsed.ok) return fail(parsed.status, parsed.error);
    try {
        const userId = parsed.value.userId ?? (await userIdForCoinpaySubject(parsed.value.subject));
        if (!userId) return fail(404, "no account for that CoinPay subject");
        return ok(await grantHouseCredit({ userId, amountUsd: parsed.value.amountUsd, amountMicro: parsed.value.amountMicro, note: parsed.value.note, actor }), 201);
    } catch (err) {
        const status = Number.isInteger(err?.status) ? err.status : 500;
        if (status >= 500) console.error("[house-credit]", err?.message ?? err);
        return fail(status, err.message);
    }
}
