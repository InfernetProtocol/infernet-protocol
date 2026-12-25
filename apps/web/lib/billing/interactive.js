/**
 * Pay-as-you-go for interactive inference: the pure half.
 *
 * Paid batch inference (lib/billing/core.js) already prices per model in
 * integer micro-USD, holds funds at submit and charges per item at settle.
 * Interactive requests cannot work that way — nobody waits for a quote to
 * send a chat message — so they are priced on exactly the same table and
 * charged once, after the fact:
 *
 *   authorise   is this caller identified, and does the balance have anything
 *               in it (counting what their nodes earned)?
 *   run         the request goes out as it always did
 *   charge      one ledger entry, idem key job:<id>:charge
 *
 * The risk a hold would remove is that a request costs more than the balance
 * had. That is bounded by max_tokens and settled by capping the charge at the
 * balance (billing_charge_interactive), so the worst case is a fraction of a
 * cent the house absorbs, not a consumer in debt.
 */

import {
    MICRO,
    modelPriceMicro,
    estimateInputTokens,
    estimateOutputTokens,
    costMicro,
    microToUsd
} from "./core.js";
import { freeTierAllows, resolveGpuPolicy } from "./gpu-models.js";

/** Settings row that switches interactive metering on and shapes the free tier. */
export const INTERACTIVE_SETTINGS_KEY = "interactive_billing";

/**
 * The house's cut of an interactive charge, in percent. The provider keeps the
 * rest, exactly as on a paid batch.
 *
 * 5%, the same house fee as paid jobs and batches and the c0mpute market fee
 * (Anthony, 2026-11-08: one 5% commission across c0mpute and Infernet, the
 * operator keeps 95%). It was 20% from 2026-11-05. Each credit records the
 * fee it was taken at in metadata.house_fee_pct, so a change only affects new
 * charges. It is a fee on the charge rather than a markup over a cost basis because
 * that is how this ledger already pays providers: the customer price is the
 * per-model table, and provider_earnings takes its share of what was actually
 * collected. A markup on the free-tier subsidy rate instead would pay a
 * provider many times the sale price on these models.
 */
export const DEFAULT_INTERACTIVE_HOUSE_FEE_PCT = 5;

export const DEFAULT_INTERACTIVE_CONFIG = Object.freeze({
    house_fee_pct: DEFAULT_INTERACTIVE_HOUSE_FEE_PCT,
    /**
     * Off by default so deploying this charges nobody until it is switched on
     * deliberately, per environment.
     */
    enabled: false,
    /**
     * An identified caller with an empty balance falls back to the free,
     * IP-rate-limited tier rather than getting a 402. The free tier is the
     * product's front door; metering must not shut it.
     */
    free_tier_when_empty: true,
    /**
     * Pull from confirmed node earnings to cover a charge the prepaid balance
     * cannot. This is "use what you earned to pay for tasks": on by default,
     * since a provider who has earned money should not have to top up to use
     * the network.
     */
    spend_earned: true,
    /**
     * A model with no price in the table is served free rather than refused.
     * Refusing would make adding a model to the network a billing incident.
     */
    free_when_unpriced: true,
    /**
     * Least a billed chat job costs, in USD (Anthony 2026-11-14: "$0.001
     * minimum per job"). Per-token pricing alone came to ~$0.00003-0.00008
     * for a short chat. The node keeps its share of the floored charge.
     * Free-tier jobs bill nobody and stay free. 0 turns the floor off.
     */
    min_charge_usd: 0.001,
    /**
     * A model that needs a GPU is never served free: not to an anonymous
     * caller, not on an empty balance, not when unpriced (Anthony 2026-11-22:
     * "we need to charge for anything that requires a gpu"). GPU-class is
     * decided in lib/billing/gpu-models.js: above free_max_params_b billion
     * parameters, a hosted @cf/ model, or listed in gpu_models; free_models
     * overrides. Admins are unaffected (adminFallback).
     */
    gpu_requires_balance: true,
    free_max_params_b: 4,
    gpu_models: [],
    free_models: []
});

function pct(v, fallback) {
    const n = typeof v === "string" ? Number.parseFloat(v) : v;
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
}

function bool(v, fallback) {
    if (v === true || v === "true" || v === "1" || v === 1) return true;
    if (v === false || v === "false" || v === "0" || v === 0) return false;
    return fallback;
}

/** defaults < env < settings row, same contract as the rest of billing config. */
export function resolveInteractiveConfig({ env = {}, settings = null } = {}) {
    const d = DEFAULT_INTERACTIVE_CONFIG;
    const s = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
    const fromEnv = {
        house_fee_pct: pct(env.INFERNET_INTERACTIVE_HOUSE_FEE_PCT, d.house_fee_pct),
        enabled: bool(env.INFERNET_INTERACTIVE_BILLING, d.enabled),
        free_tier_when_empty: bool(env.INFERNET_INTERACTIVE_FREE_TIER, d.free_tier_when_empty),
        spend_earned: bool(env.INFERNET_INTERACTIVE_SPEND_EARNED, d.spend_earned),
        free_when_unpriced: bool(env.INFERNET_INTERACTIVE_FREE_UNPRICED, d.free_when_unpriced),
        min_charge_usd: usdAmount(env.INFERNET_INTERACTIVE_MIN_CHARGE_USD, d.min_charge_usd)
    };
    return {
        house_fee_pct: pct(s.house_fee_pct, fromEnv.house_fee_pct),
        enabled: bool(s.enabled, fromEnv.enabled),
        free_tier_when_empty: bool(s.free_tier_when_empty, fromEnv.free_tier_when_empty),
        spend_earned: bool(s.spend_earned, fromEnv.spend_earned),
        free_when_unpriced: bool(s.free_when_unpriced, fromEnv.free_when_unpriced),
        min_charge_usd: usdAmount(s.min_charge_usd, fromEnv.min_charge_usd),
        ...resolveGpuPolicy({
            gpu_requires_balance: bool(s.gpu_requires_balance, bool(env.INFERNET_GPU_REQUIRES_BALANCE, d.gpu_requires_balance)),
            free_max_params_b: s.free_max_params_b ?? env.INFERNET_FREE_MAX_PARAMS_B ?? d.free_max_params_b,
            gpu_models: s.gpu_models ?? d.gpu_models,
            free_models: s.free_models ?? d.free_models
        })
    };
}

/** A non-negative USD amount up to $1, or the fallback. */
function usdAmount(v, fallback) {
    const n = typeof v === "string" ? Number.parseFloat(v) : v;
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

/**
 * The charge for a billed job after the per-job floor: at least
 * config.min_charge_usd, never less than the per-token cost. A job with
 * nothing to charge (no output) stays at 0.
 */
export function withMinCharge(costMicro, config) {
    const cost = Math.max(0, Math.round(Number(costMicro) || 0));
    if (cost <= 0) return 0;
    const floor = Math.round((Number(config?.min_charge_usd) || 0) * 1_000_000);
    return Math.max(cost, floor);
}

/**
 * Everything a caller can spend right now: topped-up balance not held by a
 * batch, plus what their nodes have earned and not withdrawn.
 */
export function spendableMicro({ funding, config }) {
    const prepaid = Math.max(0, Number(funding?.prepaid_available_micro) || 0);
    const earned = config?.spend_earned ? Math.max(0, Number(funding?.earned_spendable_micro) || 0) : 0;
    return prepaid + earned;
}

/**
 * How this request is paid for, decided before it runs.
 *
 *   free         metering off, anonymous caller, unpriced model, or an empty
 *                balance while the free tier is on → the existing IP-limited path
 *   balance      charge it when it finishes
 *   insufficient empty balance with the free tier switched off → 402
 */
export function interactiveModeFor({ model, pricing, config, funding, defaults = null, signedIn = true }) {
    // GPU models are never free: whenever this would answer "free", a GPU
    // model gets "insufficient" (402, top up) instead. A caller that named no
    // model stays free and the router keeps it on a CPU model (createChatJob
    // gpuOk:false).
    const free = (reason) => (model && config && !freeTierAllows(model, config)
        ? { mode: "insufficient", reason: "gpu_requires_balance", free_reason: reason, spendable_micro: 0 }
        : { mode: "free", reason });
    if (!config?.enabled) return { mode: "free", reason: "metering_off" }; // nothing can be charged
    if (!signedIn) return free("anonymous");
    if (pricing?.enabled === false) return { mode: "free", reason: "pricing_disabled" }; // nothing can be charged

    // Pre-flight does not know which node will serve this yet, so it cannot
    // apply an operator price. It only needs to know a price EXISTS, and with
    // a house default one always does: `defaults` is passed once operator
    // pricing is live, and `free_when_unpriced` is the pre-default behaviour
    // kept for a network that has deliberately cleared its default.
    const price = modelPriceMicro(pricing, model) ?? (defaults?.default_model_price ? { default: true } : null);
    if (!price) {
        return config.free_when_unpriced
            ? free("unpriced_model")
            : { mode: "insufficient", reason: "unpriced_model" };
    }

    const spendable = spendableMicro({ funding, config });
    if (spendable > 0) return { mode: "balance", reason: "balance", spendable_micro: spendable, price };
    return config.free_tier_when_empty
        ? free("empty_balance")
        : { mode: "insufficient", reason: "empty_balance", spendable_micro: 0 };
}

/**
 * Price one finished interactive request, on the same table and the same
 * server-side token estimate paid batches use. The provider's own token count
 * is deliberately ignored: a node must not be able to inflate a bill.
 */
export function priceInteractive({ model, pricing, price = null, messages, inputTokens = null, result, maxTokens = null }) {
    // `price` is the resolved operator/house/default price for the node that
    // served this job (lib/billing/operator-prices.js). Falling back to the
    // house table alone is for callers that have no provider in hand.
    const resolved = price ?? modelPriceMicro(pricing, model);
    if (!resolved) return { priced: false, cost_micro: 0, input_tokens: 0, output_tokens: 0 };
    const input = inputTokens == null ? estimateInputTokens(messages) : Math.max(0, Math.floor(inputTokens));
    const output = estimateOutputTokens(result, Number.isInteger(maxTokens) ? maxTokens : null);
    return {
        priced: true,
        input_tokens: input,
        output_tokens: output,
        cost_micro: costMicro({
            inputTokens: input,
            outputTokens: output,
            input_micro_per_m: resolved.input_micro_per_m,
            output_micro_per_m: resolved.output_micro_per_m
        }),
        input_micro_per_m: resolved.input_micro_per_m,
        output_micro_per_m: resolved.output_micro_per_m,
        price: resolved.source ? resolved : null
    };
}

/** The ledger key for a job's charge. One per job, which is what makes it idempotent. */
export function chargeIdemKey(jobId) {
    return `job:${jobId}:charge`;
}

/** jobs.input_spec.billing of a job one of our own sites ran: never charged. */
export const HOUSE_BILLING = "house";
export const isHouseJob = (spec) => spec?.billing === HOUSE_BILLING;

/** Micro-USD as a short display string: "$0.000123", "$1.20". */
export function fmtMicro(micro) {
    const n = Math.max(0, Number(micro) || 0);
    if (n === 0) return "$0.00";
    if (n >= 10_000) return `$${(n / MICRO).toFixed(2)}`;
    return `$${microToUsd(n).replace(/0+$/, "").replace(/\.$/, ".0")}`;
}

/**
 * How an admin's request is paid: from the balance whenever it can, and only
 * unmetered ("admin") when it cannot.
 *
 * Admins (INFERNET_ADMIN_USER_IDS) are our own accounts, and the fleet's apps
 * call in on a key one of them owns. Exempting them outright (#194) made every
 * app job free, so no job was charged and no node was paid (11-11 to 11-14).
 * Their jobs now pay like anyone's, so the nodes that ran them are paid; an
 * admin is never sent to the free tier or refused for an empty balance.
 * Anyone else's decision is returned unchanged.
 *
 * `apiKey`: the call came in on an ik_ key, which on an admin account means
 * one of our own sites, not the person. Those run free (Anthony 2026-12-25):
 * on 12-25 a $5 top-up for the person's own use was being spent by
 * OutreachGraph's crawler at about $1.20 an hour. The job still names the
 * account, so it counts as our own use; HOUSE_BILLING keeps it uncharged.
 */
export function adminFallback({ isAdmin, decision, apiKey = false }) {
    if (isAdmin && apiKey) return { ...decision, mode: "admin", reason: "house" };
    if (!isAdmin || decision?.mode === "balance") return decision;
    return { ...decision, mode: "admin", reason: "admin" };
}
