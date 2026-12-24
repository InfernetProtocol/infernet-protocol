/**
 * Usage charges: bill a balance for metered work that is not inference, and
 * pay the node that did it. The pure half.
 *
 * c0mpute Live (p2p live streaming) meters relay bytes per node. The streamer
 * pays per GB from the same compute balance chat is charged to; the node that
 * relayed keeps its share and the house keeps the same fee as on inference
 * (interactive_billing.house_fee_pct, 5%), out of which a referrer is paid.
 *
 * Nothing here is a second ledger. One usage charge is recorded exactly like
 * one billed chat job:
 *
 *   jobs               one row, type "usage", model_name = the kind
 *   billing_ledger     one 'charge', idem key job:<id>:charge (chargeIdemKey)
 *   provider_earnings  one 'paid' row on the node's provider (c0mpute:<peer>),
 *                      written by creditProvidersFromCharge
 *
 * so the platform_fee and referral-commission triggers, payouts, the
 * leaderboard and every earnings view pick it up with no change. The two
 * differences from chat: the caller states the amount (there are no tokens to
 * price), and the charge is all or nothing (billing_charge_exact), because a
 * capped charge would short the node.
 */

import { createHash } from "node:crypto";
import { MICRO, numericUsdToMicro } from "./core.js";
import { chargeIdemKey } from "./interactive.js";

/** What may be billed this way. The kind is the row's label in every view. */
export const USAGE_KINDS = Object.freeze(["live.relay", "board.meeting", "rent.shell", "rent.desktop", "rent.marketer", "exec.run", "rent.browser", "rent.builder", "rent.mac", "dbml.call", "social.plan", "ai.fallback", "rent.mac.peer", "tools.call", "rent.w3bs", "rent.gpu", "apps.usage", "chat.adapter", "sandbox.process", "sandbox.storage", "sie.call", "scallion.relay"]);

/**
 * Auction jobs settled by c0mpute (DIP 0050): "market.<workload>", such as
 * market.crawl.fetch or market.tts.synthesize. The node that ran the job earns.
 * c0mpute has sent these since 0.3.150 and every one came back 400 "unknown
 * kind", so no market job was ever paid (found 2026-12-24).
 */
export const MARKET_KIND = /^market\.[a-z0-9][a-z0-9._-]{0,47}$/;

/** A kind this endpoint bills. */
export const isUsageKind = (kind) => USAGE_KINDS.includes(kind) || (typeof kind === "string" && MARKET_KIND.test(kind));

export const USAGE_KIND_LABELS = Object.freeze({
    "live.relay": "live relay",
    "board.meeting": "board meeting",
    "rent.shell": "rented shell",
    "rent.desktop": "rented desktop",
    "rent.marketer": "rented marketer",
    "exec.run": "network exec",
    "rent.browser": "browser session",
    "rent.builder": "rented builder",
    "rent.mac": "rented Mac",
    "rent.mac.peer": "rented Mac (peer)",
    "dbml.call": "DBML call",
    "social.plan": "Myna Studio plan",
    "ai.fallback": "AI fallback",
    "tools.call": "tool call",
    "rent.w3bs": "rented W3BS OS box",
    "rent.gpu": "rented GPU",
    "apps.usage": "app hosting",
    "chat.adapter": "fine-tuned chat",
    "sandbox.process": "sandbox process",
    "sandbox.storage": "sandbox storage",
    "sie.call": "SIE inference",
    "scallion.relay": "Scallion relay"
});

/**
 * The provider of a charge no node earns: Board as a Service runs a paid
 * meeting on its own model account (Claude) and bills the person's compute
 * balance for it, so the whole charge is house revenue. Nobody is credited,
 * no provider_earnings row is written, and so no referral commission is paid
 * on it (the commission comes out of the fee on a node's credit).
 */
export const HOUSE_PROVIDER = "house";

/** Which provider each kind must name: a c0mpute node, or the house. */
const KIND_PROVIDER = Object.freeze({
    "live.relay": "node",
    "board.meeting": "house",
    // c0mpute.com rent-a-shell / rent-a-desktop (c0mpute DIP 0038): $5/day
    // boxes on our own nodes, so the whole charge is house revenue.
    "rent.shell": "house",
    "rent.desktop": "house",
    // c0mpute.com rent-a-marketer (c0mpute DIP 0039): an AI marketer billed at
    // 2x its measured cost (house inference + time), all house revenue.
    "rent.marketer": "house",
    // c0mpute.com exec (c0mpute DIP 0040): one command on our own nodes,
    // $0.001 plus $0.0001 per second, all house revenue.
    "exec.run": "house",
    // c0mpute.com distributed browsing (c0mpute DIP 0041): remote browser
    // sessions on our own nodes, billed per minute; all house revenue.
    "rent.browser": "house",
    // c0mpute.com rent-a-builder (c0mpute DIP 0042): an AI developer billed at
    // 2x its measured cost (inference, workspace and container time), all house revenue.
    "rent.builder": "house",
    // c0mpute.com rent-a-mac (c0mpute DIP 0044): a macOS VM on a dedicated Mac,
    // by the day at 2x our cost of the Mac, all house revenue.
    "rent.mac": "house",
    // c0mpute.com dbml (c0mpute DIP 0045): one schema call ($0.001) served by
    // any c0mpute node; the node that served it earns, like live.relay.
    "dbml.call": "node",
    // Myna Studio (mynaposter.com/studio): a 30-day social scheduler plan an
    // approved app charges through c0mpute's /api/v1/billing/charge; house revenue.
    "social.plan": "house",
    // c0mpute.com /api/v1/ai/text: an answer the c0mpute network could not give
    // in time, written by OpenAI or Anthropic on the house account and billed
    // at 1.25x its list-price cost; house revenue, no node earns it.
    "ai.fallback": "house",
    // c0mpute.com rent-a-mac on a peer's Mac (c0mpute DIP 0044, "Peer Macs"):
    // the Mac's owner earns the charge minus the fee, like any node work.
    "rent.mac.peer": "node",
    // c0mpute.com tools (server-run tool calls with linked accounts, and the
    // keyless fleet tools): one charge per successful call, house revenue.
    "tools.call": "house",
    // c0mpute.com rent-a-W3BS-OS box (c0mpute DIP 0038, kind w3bs): an SSH box
    // on the w3bs.org/os:shell image, $1/day on our own nodes; house revenue.
    "rent.w3bs": "house",
    // c0mpute.com rent-a-gpu: a cloud GPU box (Vast.ai, Thunder Compute) rented
    // on the house account and sold by the hour; house revenue (the provider
    // bill is not in this ledger).
    "rent.gpu": "house",
    // c0mpute apps and databases (c0mpute DIP 0047 phase 3): one metered hour
    // of an app (CPU, RAM, disk, egress) on the node that ran it, billed to
    // the app's owner; that node earns, like live.relay.
    "apps.usage": "node",
    // c0mpute.com managed fine-tunes (c0mpute DIP 0056): one answer from a
    // customer's LoRA adapter (infernet.text.infer) at the posted inference
    // price; the node that generated it earns, like any chat.
    "chat.adapter": "node",
    // c0mpute.com sandbox processes (c0mpute DIP 0055): a long-running process
    // on our own rent hosts, $0.002/min in 5-minute blocks; house revenue.
    "sandbox.process": "house",
    // c0mpute.com sandbox snapshots (c0mpute DIP 0055): storage over the free
    // 1 GiB per account, $0.10 per GiB-month charged daily; house revenue.
    "sandbox.storage": "house",
    // c0mpute.com embeddings, rerank and extraction (/v1/embeddings, /v1/rerank,
    // /v1/sie/*): one call to a node's SIE (Superlinked Inference Engine)
    // runtime, priced per token or per image; the node that served it earns,
    // like dbml.call.
    "sie.call": "node",
    // c0mpute Scallion (bandwidth billing): one hop's share of the paid
    // gigabytes a client carried over a three-hop circuit, billed to the
    // client's account; the relay that carried it earns (guard and middle one
    // share each, the exit two), like live.relay.
    "scallion.relay": "node"
});

/**
 * The label of a usage job from its title ("usage:live.relay" -> "Live
 * relay"), or null for any other job. For views that list earnings by job.
 */
export function usageKindLabel(title) {
    const m = /^usage:(.+)$/.exec(String(title ?? ""));
    if (!m) return null;
    const label = USAGE_KIND_LABELS[m[1]] ?? (MARKET_KIND.test(m[1]) ? `market job (${m[1].slice(7)})` : m[1]);
    return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Most one call may charge, in USD. A meter bug must not empty a balance. */
export const MAX_USAGE_CHARGE_USD = 50;

/** jobs.type of a usage charge, so chat job lists (type "chat") leave it out. */
export const USAGE_JOB_TYPE = "usage";

/** provider_earnings.metadata.source of a usage credit ("interactive" for chat). */
export const USAGE_SOURCE = "usage";

const MAX_IDEM_KEY = 200;
const MAX_META_CHARS = 2000;
// A libp2p peer id (base58), the same shape lib/data/chat-c0mpute.js accepts.
const C0MPUTE_PROVIDER = /^c0mpute:([1-9A-HJ-NP-Za-km-z]{32,64})$/;

function bad(error) {
    return { ok: false, status: 400, error };
}

/**
 * Validate a usage-charge body.
 * Returns { ok, value: { idemKey, kind, costMicro, provider, peerId, meta } }
 * or { ok: false, status: 400, error }.
 */
export function validateUsageCharge(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return bad("a JSON object is required");

    const idemKey = typeof body.idem_key === "string" ? body.idem_key.trim() : "";
    if (!idemKey || idemKey.length > MAX_IDEM_KEY || !/^[\x21-\x7e]+$/.test(idemKey)) {
        return bad(`idem_key is required: 1 to ${MAX_IDEM_KEY} printable characters, no spaces`);
    }

    if (!isUsageKind(body.kind)) {
        return bad(`unknown kind; one of: ${USAGE_KINDS.join(", ")}, or market.<workload>`);
    }

    // A number, not a numeric string: "1e3" or "5,00" must not become money.
    const cost = body.cost_usd;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) {
        return bad("cost_usd must be a positive, finite number");
    }
    if (cost > MAX_USAGE_CHARGE_USD) {
        return bad(`cost_usd is over the ${MAX_USAGE_CHARGE_USD} USD limit for one call`);
    }
    // The ledger is integer micro-USD. Rounded to the nearest; the response
    // reports what was actually charged.
    const costMicro = Math.round(cost * MICRO);
    if (costMicro < 1) {
        return bad("cost_usd is under one micro-dollar (0.000001); accumulate usage and charge a larger amount");
    }

    let provider;
    let peerId;
    if (KIND_PROVIDER[body.kind] === "house") {
        if (body.provider !== HOUSE_PROVIDER) return bad(`provider must be "${HOUSE_PROVIDER}" for ${body.kind}`);
        provider = HOUSE_PROVIDER;
        peerId = null;
    } else {
        const m = C0MPUTE_PROVIDER.exec(typeof body.provider === "string" ? body.provider : "");
        if (!m) return bad('provider must be "c0mpute:<peer_id>"');
        provider = m[0];
        peerId = m[1];
    }

    let meta = null;
    if (body.meta != null) {
        if (typeof body.meta !== "object" || Array.isArray(body.meta)) return bad("meta must be an object");
        let text;
        try {
            text = JSON.stringify(body.meta);
        } catch {
            return bad("meta must be JSON");
        }
        if (text.length > MAX_META_CHARS) return bad(`meta is over ${MAX_META_CHARS} characters`);
        meta = JSON.parse(text);
    }

    return { ok: true, value: { idemKey, kind: body.kind, costMicro, provider, peerId, meta } };
}

/**
 * The jobs.id of a usage charge: a UUID derived from the calling client and
 * its idem key, so the same call always lands on the same job, ledger key
 * (chargeIdemKey) and earnings row. Scoped by client so two trusted clients
 * cannot collide on a key.
 */
export function usageJobId(client, idemKey) {
    const h = createHash("sha256").update(`usage-charge\n${client}\n${idemKey}`).digest("hex");
    const variant = ((Number.parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function usd(micro) {
    return (Number(micro) || 0) / MICRO;
}

function withStatus(message, status, extra = {}) {
    return Object.assign(new Error(message), { status, ...extra });
}

/**
 * Charge one usage amount to `userId` and credit the node, once.
 *
 * `store` is the database (lib/data/usage-charge.js; a fake in tests):
 *   providerId(peerId)                    the node's providers row id
 *   charge({ userId, idem, costMicro, allowEarned, jobId })
 *                                         billing_charge_exact
 *   job(jobId)                            the usage job row, or null
 *   ensureJob(row)                        insert it unless it exists
 *   credit({ job, chargeMicro, feePct, kind })
 *                                         creditProvidersFromCharge
 *   earning(jobId, providerId)            the 'paid' row, or null
 *
 * Returns the response body. Throws an Error with `.status` for a conflict
 * (409, the idem key was used for a different charge) or a failure after the
 * charge (500); the latter is safe to retry with the same idem key, which
 * finishes the credit and never charges twice.
 */
export async function chargeUsage({ input, userId, client, store, feePct, allowEarned = true, now = () => new Date() }) {
    const jobId = usageJobId(client, input.idemKey);
    const house = input.provider === HOUSE_PROVIDER;
    const providerId = house ? null : await store.providerId(input.peerId);
    if (!house && !providerId) throw withStatus("could not open a provider for that node; try again", 503);

    const out = await store.charge({
        userId,
        idem: chargeIdemKey(jobId),
        costMicro: input.costMicro,
        allowEarned,
        jobId
    });
    const replay = out?.reason === "already_charged";
    if (!out?.charged && !replay) {
        // billing_charge_exact moved nothing.
        return { charged: false, reason: "insufficient_balance", balance_usd: usd(out?.spendable_micro) };
    }

    const chargedMicro = Number(out.charged_micro) || 0;
    const existing = await store.job(jobId);
    if (replay) {
        // The key is the record of one charge. The same key for another
        // person, amount, node or kind is a caller bug, never a new charge.
        const same = String(out.user_id ?? userId) === String(userId)
            && chargedMicro === input.costMicro
            && (!existing || ((existing.provider_id ?? null) === providerId && existing.model_name === input.kind));
        if (!same) {
            throw withStatus("idem_key was already used for a different charge", 409, { code: "idem_key_reused" });
        }
    }

    const at = now().toISOString();
    const job = { id: jobId, provider_id: providerId, model_name: input.kind, billed_user_id: userId };
    if (!existing) {
        await store.ensureJob({
            ...job,
            title: `${USAGE_SOURCE}:${input.kind}`,
            type: USAGE_JOB_TYPE,
            status: "completed",
            payment_offer: 0,
            assigned_at: at,
            completed_at: at,
            updated_at: at,
            input_spec: {
                billing: "usage_charge",
                kind: input.kind,
                idem_key: input.idemKey,
                client,
                provider: input.provider,
                cost_micro: chargedMicro,
                ...(input.meta ? { meta: input.meta } : {})
            }
        });
    }

    if (house) {
        // Nobody to credit: the charge itself is the house's revenue.
        return {
            charged: true,
            cost_usd: usd(chargedMicro),
            operator_usd: 0,
            fee_usd: usd(chargedMicro),
            balance_usd: usd(out.spendable_micro)
        };
    }

    // Idempotent on (job, provider): a replay finds the row already there.
    await store.credit({ job, chargeMicro: chargedMicro, feePct, kind: input.kind });
    const earning = await store.earning(jobId, providerId);
    if (!earning) {
        throw withStatus("charged, but the node credit is not recorded yet; retry with the same idem_key", 500, {
            code: "credit_pending"
        });
    }

    // From the stored row, so a replay reports the split the charge was
    // actually made at, whatever the fee is today.
    return {
        charged: true,
        cost_usd: usd(numericUsdToMicro(earning.gross_usd)),
        operator_usd: usd(numericUsdToMicro(earning.amount_usd)),
        fee_usd: usd(numericUsdToMicro(earning.fee_usd)),
        balance_usd: usd(out.spendable_micro)
    };
}
