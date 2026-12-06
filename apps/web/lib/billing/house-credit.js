/**
 * House credit: prepaid balance an admin grants with no payment behind it
 * (our own accounts, goodwill, proving a paid path end to end). Pure rules;
 * the DB half is grantHouseCredit in lib/data/billing.js.
 *
 * It is spendable like any top-up, and what it pays a node becomes that
 * node's withdrawable earnings, so it is real money leaving the house:
 * small, always with a reason, always attributed to the admin who gave it.
 */

/** The top-up source that marks a grant. Never counted as revenue. */
export const HOUSE_SOURCE = "house";
/** Most one grant can add. */
export const MAX_HOUSE_CREDIT_USD = 100;

const bad = (error) => ({ ok: false, status: 400, error });

/**
 * { subject | user_id, amount_usd, note } -> { ok, value: { subject, userId, amountUsd, amountMicro, note } }
 * Name the account by its CoinPay sub (subject) or its Infernet user id.
 */
export function parseHouseCredit(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return bad("a JSON object is required");
    const subject = typeof body.subject === "string" ? body.subject.trim() : "";
    const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
    if (!subject === !userId) return bad("name the account with exactly one of subject (CoinPay sub) or user_id");
    if ((subject || userId).length > 200) return bad("subject / user_id is too long");

    const amount = body.amount_usd;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return bad("amount_usd must be a positive number");
    const cents = Math.round(amount * 100);
    if (cents < 1 || Math.abs(cents / 100 - amount) > 1e-9) return bad("amount_usd must be whole cents, at least 0.01");
    if (cents > MAX_HOUSE_CREDIT_USD * 100) return bad(`amount_usd is over the ${MAX_HOUSE_CREDIT_USD} USD limit for one grant`);

    const note = typeof body.note === "string" ? body.note.trim().replace(/\s+/g, " ") : "";
    if (note.length < 3 || note.length > 200) return bad("note is required: why this credit is given, 3 to 200 characters");

    return { ok: true, value: { subject: subject || null, userId: userId || null, amountUsd: cents / 100, amountMicro: cents * 10_000, note } };
}
