import "server-only";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { isNimConfigured, nimVirtualProvider } from "@infernetprotocol/nim-adapter";
import { encryptJSON, decryptJSON } from "@/lib/encrypt";
import { matchServedModel } from "@/lib/model-names";
import { getModelDenylist } from "@/lib/data/blocklists";
import { deniedModel } from "@/lib/moderation/blocklists";
import { explainPick, isSaturated, isOverloaded, countInflight } from "@/lib/routing/smart-pick";
import { estimateInputTokens } from "@/lib/billing/core";
import { HOUSE_BILLING } from "@/lib/billing/interactive";
import { freeTierAllows } from "@/lib/billing/gpu-models";
import { c0mputeJobsBridge, c0mputeChatModels, c0mputeChatCapacity, c0mputeVirtualProvider } from "@/lib/chat/c0mpute-inference";

/**
 * Pick a P2P provider to serve a chat job.
 *
 * Filtering:
 *   - status = 'available'
 *   - last_seen within the last 2 minutes (liveness)
 *   - if a model is requested, the provider's specs.served_models must
 *     include it (so we don't route to a node that can't serve the
 *     model — that 500s mid-stream and rots reputation)
 *
 * Selection from the filtered set:
 *   - reputation-weighted random pick. Higher-reputation providers get
 *     proportionally more traffic, but no single node monopolizes the
 *     queue when several qualify. Reputation defaults to 50 so brand-
 *     new providers still get tried.
 *
 * Returns null if no provider qualifies. Callers decide whether to use
 * the NIM fallback (see createChatJob).
 */
// IPIP-0026 §2.1 — trust tier ladder. Higher index = more trusted.
// `private` providers are excluded from open-market routing and only
// accept jobs addressed by provider_id with the right allowlist.
const TRUST_TIER_RANK = { public: 0, verified: 1, trusted: 2, private: 3 };

export function meetsTrustTier(provider, minTier) {
  if (!minTier || minTier === "public") return true;
  const have = TRUST_TIER_RANK[provider?.trust_tier ?? "public"] ?? 0;
  const need = TRUST_TIER_RANK[minTier] ?? 0;
  return have >= need;
}

/**
 * Picks made by this process whose job may not be in the database yet.
 *
 * pickChatProvider reads the live in-flight count, then the caller inserts the
 * job. Requests arriving together all read the count before any of them
 * inserts, so a burst of three landed on the same node (2026-11-09, three
 * jobs within 15 ms). The app is one Node process, so each pick is recorded
 * here and counted by every pick whose database read could have missed it:
 * not inserted yet, or inserted after that read started. Entries expire after
 * PICK_TTL_MS, by when the database has them.
 */
const PICK_TTL_MS = 15_000;
const localPicks = [];
const pickEntries = new WeakMap();

/** Add picks the database read starting at `readStartedAt` cannot have seen. Pure. */
export function withLocalPicks(inflight, picks, readStartedAt, now = Date.now()) {
  const out = { ...inflight };
  for (const pick of picks) {
    if (now - pick.at > PICK_TTL_MS) continue;
    if (pick.insertedAt !== null && pick.insertedAt < readStartedAt) continue;
    out[pick.providerId] = (out[pick.providerId] ?? 0) + 1;
  }
  return out;
}

function recordPick(provider) {
  const now = Date.now();
  while (localPicks.length > 0 && now - localPicks[0].at > PICK_TTL_MS) localPicks.shift();
  const entry = { providerId: provider.id, at: now, insertedAt: null };
  localPicks.push(entry);
  pickEntries.set(provider, entry);
}

function markPickInserted(provider) {
  const entry = provider ? pickEntries.get(provider) : null;
  if (entry) entry.insertedAt = Date.now();
}

export async function pickChatProvider({ modelName, minTrustTier, requireE2E = false, excludeProviderIds = [], requireFreeSlot = false, reserve = false } = {}) {
  // When the in-flight read starts; set just before it.
  let readStartedAt = Date.now();
  const opts = { modelName, minTrustTier, requireE2E, excludeProviderIds, requireFreeSlot };
  // Pick and record in one synchronous step, so no other request's pick can
  // run between them.
  const decide = (rows, inflight) => {
    const pick = finishPick(rows, opts, withLocalPicks(inflight, localPicks, readStartedAt));
    if (pick && reserve) recordPick(pick);
    return pick;
  };
  const supabase = getSupabaseServerClient();
  const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from("providers")
    .select("id, node_id, name, reputation, price, gpu_model, specs, public_key, trust_tier")
    .eq("status", "available")
    .is("disabled_at", null)
    .gte("last_seen", twoMinAgo);

  if (error) {
    // Schema may not yet have trust_tier (older deployments). Retry without it.
    if (/trust_tier/.test(error.message ?? "")) {
      const fallback = await supabase
        .from("providers")
        .select("id, node_id, name, reputation, price, gpu_model, specs, public_key")
        .eq("status", "available")
        .gte("last_seen", twoMinAgo);
      if (fallback.error) throw fallback.error;
      readStartedAt = Date.now();
      const inflight = await inflightByProvider(supabase, fallback.data ?? []);
      return decide(fallback.data ?? [], inflight);
    }
    throw error;
  }

  readStartedAt = Date.now();
  const inflight = await inflightByProvider(supabase, data ?? []);
  return decide(data ?? [], inflight);
}

/**
 * Live assigned/running chat jobs per provider. Heartbeats report
 * active_jobs every minute or so; a burst of requests in between would all
 * land on the same "idle" node without this. Jobs older than 15 minutes
 * are ignored (the maintenance cron fails stuck ones). Never throws:
 * routing falls back to heartbeat load alone.
 */
async function inflightByProvider(supabase, rows) {
  const ids = rows.map((r) => r?.id).filter(Boolean);
  if (ids.length === 0) return {};
  try {
    const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("jobs")
      .select("provider_id")
      .in("status", ["assigned", "running"])
      .in("provider_id", ids)
      .gte("created_at", since)
      .limit(5000);
    if (error) return {};
    return countInflight(data);
  } catch {
    return {};
  }
}

/**
 * Why a provider was picked (live, serving the model, candidates, the ranked
 * list with scores), keyed by the provider row finishPick returned. Read with
 * pickDecision(); answered to the caller as `x_infernet_route.decision`.
 */
const pickDecisions = new WeakMap();

export function pickDecision(provider) {
  return provider && typeof provider === "object" ? pickDecisions.get(provider) ?? null : null;
}

export function finishPick(rows, { modelName, minTrustTier, requireE2E = false, excludeProviderIds = [], requireFreeSlot = false } = {}, inflight = {}) {
  const live = Array.isArray(rows) ? rows.length : 0;
  let candidates = rows ?? [];
  const excluded = new Set(Array.isArray(excludeProviderIds) ? excludeProviderIds : []);
  if (excluded.size > 0) candidates = candidates.filter((provider) => !excluded.has(provider?.id));

  if (requireE2E) {
    candidates = candidates.filter((provider) => {
      const specs = provider?.specs ?? {};
      const nodeKey = provider?.public_key;
      if (
        specs.e2e_capable !== true
        || specs.e2e_version !== "nip44-v2"
        || typeof nodeKey !== "string"
        || !/^(?:[0-9a-f]{64}|[0-9a-f]{66})$/i.test(nodeKey)
      ) return false;
      if (!modelName) return true;
      const servedName = matchServedModel(specs.served_models, modelName) ?? modelName;
      const modelKey = specs.model_keys?.[servedName];
      return typeof modelKey === "string" && /^(?:[0-9a-f]{64}|[0-9a-f]{66})$/i.test(modelKey);
    });
  }

  // A node that advertises no model cannot answer a chat. Routing one a
  // model-less request anyway is how c0mpute.com chat got the provider
  // daemon's stub backend ("This is a stub response ...") or an Ollama 404
  // for the daemon's default tag as its "answer" (2026-11-11).
  candidates = candidates.filter((p) => servedModelsOf(p).length > 0);

  if (typeof modelName === "string" && modelName) {
    // Any name of the model counts: catalog id, Ollama tag, HF repo or the
    // allmodels.io id (lib/model-names.js).
    candidates = candidates.filter((p) => matchServedModel(p?.specs?.served_models, modelName) !== null);
  }
  const serving = candidates.length;

  // IPIP-0026 §2.2 — clients can require a minimum trust tier. Default
  // routing also drops `private` providers, which only accept jobs sent
  // by provider_id with an explicit allowlist.
  candidates = candidates.filter((p) => (p.trust_tier ?? "public") !== "private");
  if (minTrustTier) {
    candidates = candidates.filter((p) => meetsTrustTier(p, minTrustTier));
  }

  // Hard filter: drop saturated nodes, whose queue is full (active jobs at
  // the queue limit, max(concurrency cap, 4)) or whose GPU is pegged. Live
  // in-flight jobs count too: the daemon's heartbeat only reports the job it
  // is running, never the ones assigned behind it. Nodes with every slot
  // busy stay eligible but rank last (lib/routing/smart-pick.js), so a burst
  // queues on the node expected to finish first instead of failing over to
  // the paid fallback or a 503.
  candidates = candidates.filter((p) => !isSaturated(p, inflight));
  // Moving a queued job (lib/data/chat-rebalance.js) only helps if the new
  // node can start it now.
  if (requireFreeSlot) candidates = candidates.filter((p) => !isOverloaded(p, inflight));

  if (candidates.length === 0) return null;
  // Smart routing: a weighted draw among the providers expected to finish
  // the job first (lib/routing/smart-pick.js).
  const { pick, ranked, nearBest } = explainPick(candidates, inflight);
  if (pick) {
    pickDecisions.set(pick, {
      policy: "smart",
      live,
      serving_model: serving,
      candidates: candidates.length,
      near_best: nearBest,
      ranked: ranked.slice(0, 8)
    });
  }
  return pick;
}

/** False when routing must not add work to this node (heartbeat load only). */
export function notSaturated(p) {
  return !isSaturated(p, {});
}

/**
 * Pick one provider, weighted by `reputation × throughput × headroom`.
 *
 *   - reputation: trust signal (CPR + history). Floor 1, default 50.
 *   - throughput: rolling tokens_per_second_avg from the last N
 *     completed chat jobs. Default 10 when missing (conservative
 *     baseline so brand-new providers aren't stranded).
 *   - headroom: live free-resource snapshot from the last heartbeat.
 *     Free-RAM-gb plus free-VRAM-gb plus a slot bonus per unused
 *     concurrency cap. Default 1 when missing — i.e. the picker
 *     doesn't penalize providers that don't advertise load yet.
 *
 * The product means: a fast node currently saturated loses to a
 * mid-tier node with headroom. A slow node with lots of free RAM
 * still loses to a fast node with even modest headroom. No single
 * factor monopolizes the ranking.
 *
 * Hard filtering (active_jobs ≥ cap, GPU util ≥ 95%) happens upstream
 * in pickChatProvider — by the time we get here, every candidate is
 * at least nominally available.
 */
export function reputationWeightedPick(candidates, rng = Math.random) {
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const weights = candidates.map((c) => {
    const repNum = Number(c.reputation);
    const reputation = Math.max(1, Number.isFinite(repNum) ? repNum : 50);
    const tps = Number(c?.specs?.bench?.tokens_per_second_avg);
    const speed = Number.isFinite(tps) && tps > 0 ? tps : 10;
    const headroom = headroomScore(c);
    return reputation * speed * headroom;
  });
  const total = weights.reduce((a, w) => a + w, 0);
  let r = rng() * total;
  for (let i = 0; i < candidates.length; i++) {
    r -= weights[i];
    if (r <= 0) return candidates[i];
  }
  return candidates[candidates.length - 1];
}

/**
 * Headroom score from the candidate's specs.load snapshot.
 * Returns 1 when no load info is available (don't penalize), or a
 * value > 0 representing "how much capacity does this provider have
 * to spare right now":
 *
 *   free_vram_gb + free_ram_gb + slot_bonus
 *
 * where slot_bonus = 4 × (1 - active_jobs/cap), so a fully-idle
 * 4-slot node gets +4, a half-busy one gets +2, fully-busy gets +0.
 *
 * Floor 1 so saturated-but-still-eligible nodes (e.g. one with no
 * load info) get tried at minimal weight rather than zero.
 */
export function headroomScore(c) {
  const load = c?.specs?.load;
  if (!load) return 1;
  const freeRam = Number.isFinite(load.ram?.free_gb) ? load.ram.free_gb : 0;
  const freeVram = Number.isFinite(load.vram?.free_gb) ? load.vram.free_gb : 0;
  const cap = Number.isFinite(load.concurrency_cap) ? load.concurrency_cap : 4;
  const active = Number.isFinite(load.active_jobs) ? load.active_jobs : 0;
  const slotBonus = cap > 0 ? 4 * Math.max(0, 1 - active / cap) : 0;
  return Math.max(1, freeRam + freeVram + slotBonus);
}

/**
 * Create a chat job and route it to either a live P2P provider or the
 * NVIDIA NIM fallback. Routing policy:
 *
 *   1. If a P2P provider is available, assign the job to it. The provider
 *      daemon picks it up from its poll loop and streams tokens into
 *      job_events.
 *   2. Otherwise, if NVIDIA_NIM_API_KEY is set, mark the job as running
 *      via the NIM fallback. The SSE stream route detects this and
 *      streams from build.nvidia.com directly while mirroring events
 *      into job_events for a uniform audit trail.
 *   3. If neither is available, the job is recorded as 'failed' with a
 *      `no_provider:` error and callers answer 503.
 *
 * @param {Object} params
 * @param {Array<{role: string, content: string}>} params.messages
 * @param {string} [params.modelName]
 * @param {number} [params.maxTokens]
 * @param {number} [params.temperature]
 * @returns {Promise<{ job: Object, provider: Object | null, source: 'p2p' | 'nim' | 'none' }>}
 */
/**
 * @param {Object} params
 * @param {Array}  [params.messages]          - plaintext messages (legacy / NIM path)
 * @param {string} [params.encryptedMessages] - NIP-44 ciphertext (E2E path, IPIP-0027)
 * @param {string} [params.clientPubkey]      - consumer's x-only pubkey hex (E2E path)
 * @param {string} [params.modelPubkey]       - model's x-only pubkey hex (IPIP-0028; null → node-keyed)
 * @param {string} [params.providerId]        - pre-selected provider UUID (E2E path)
 * @param {string} [params.modelName]
 * @param {number} [params.maxTokens]
 * @param {number} [params.temperature]
 */
/**
 * The error recorded on a chat job no provider could take. Starts with
 * `no_provider:` so unmet demand can be counted apart from engine failures.
 */
export function noProviderError(modelName) {
  return modelName
    ? `no_provider: no live provider serves model "${modelName}" and the NVIDIA NIM fallback is not configured`
    : "no_provider: no live provider and the NVIDIA NIM fallback is not configured";
}

/**
 * Names no Infernet node will ever serve: the defaults OpenAI-compatible
 * clients send when the user never picked a model (gpt-4o-mini is the
 * openai-python / LangChain / Cursor default), other hosted-API names, and
 * routing placeholders like `auto` or `auto/best-fast`. In production these
 * were the newest failures (chat:gpt-4o-mini, chat:gpt-5.2-mini,
 * chat:auto/best-fast), each a 503 for someone trying the network.
 *
 * Such a request means "any good chat model", so it is served by whatever a
 * live node runs, and the response reports the model that actually answered.
 * A real open-model name nobody serves (llama3.1:70b, or gpt-oss, which is
 * open weights) still fails, with the served list: substituting a different
 * open model there would be a lie.
 */
const MODEL_ALIAS_RE = /^(?:auto(?:[/:-].*)?|default|any|gpt-(?!oss)[\w.:-]+|chatgpt[\w.:-]*|o[1-9](?:-[\w.:-]+)?|text-davinci[\w.:-]*|claude[\w.:-]*|gemini[\w.:-]*)$/i;

// Retired house models -> what replaced them. Clients built on older
// @profullstack/ai-providers (or with a pinned C0MPUTE_MODEL) still send these;
// on 2026-11-18 about half of all chats asked for qwen2.5:7b and failed.
export const RETIRED_MODELS = Object.freeze({
  "qwen2.5:7b": "eriktonon/qwen3.8-uncensored:9b",
  "huihui_ai/qwen3.5-abliterated:9b": "eriktonon/qwen3.8-uncensored:9b"
});

export function currentModelName(modelName) {
  if (typeof modelName !== "string") return modelName;
  return RETIRED_MODELS[modelName.trim()] ?? modelName;
}

export function isModelAlias(modelName) {
  return typeof modelName === "string" && MODEL_ALIAS_RE.test(modelName.trim());
}

// What an alias resolves to, best first, when the picked node serves several.
// Plain chat models that answer well at small sizes. Reasoning models come
// last: a client that sent gpt-4o-mini with max_tokens 16 expects an answer,
// and qwen3 spent the whole budget thinking, so the reply was empty (seen
// live on 2026-10-07; the same prompt on gemma3:4b answered at once).
//
// The house 9B leads (named here on purpose, although NOT_A_DEFAULT_RE keeps
// other uncensored builds out of the fallback): it is what our GPU node keeps
// loaded. qwen2.5:7b led before and was dropped from the house models on
// 2026-11-18: alias traffic asking for it on the GPU that also held the 9B
// evicted and reloaded the 9B on every switch, pushing jobs onto CPU nodes for
// ~10 min. It stays second only for nodes whose operators still serve it.
//
// qwen2.5-coder:7b (2026-11-30): served by several CPU workers and answered a
// plain chat in ~12 s while the 9B took 73-227 s on the three CPU nodes that
// serve it.
const ALIAS_PREFERENCE = [
  "eriktonon/qwen3.8-uncensored:9b", "qwen2.5:7b", "llama3.1:8b", "qwen2.5-coder:7b", "gemma3:4b",
  "llama3.2:3b", "llama-3.2-3b:latest", "qwen2.5:3b",
  "llama3.2:1b", "llama-3.2-1b:latest", "qwen2.5:1.5b", "qwen2.5:0.5b"
];

/** Live nodes a default model needs when none of them has a GPU. */
export const ALIAS_MIN_NODES = 3;

/**
 * ALIAS_PREFERENCE narrowed to models the network can actually carry: at
 * least one live serving node has a GPU, or at least ALIAS_MIN_NODES live
 * nodes serve it. Order is kept. With no capacity info, or when nothing
 * qualifies, the full list (the order before 2026-11-30).
 *
 * Why: "auto" and no-model chats resolved to the house 9B first, which only
 * ~3 CPU nodes served, one chat slot each: answers took 73-227 s or ended
 * "Network is busy" (c0mpute #503) while qwen2.5-coder:7b answered in ~12 s.
 *
 * @param {{ counts?: Record<string, number>, gpu?: Iterable<string> } | null} capacity
 *   counts: live nodes per served model name; gpu: model names some live GPU node serves.
 */
export function aliasCandidates(capacity, { minNodes = ALIAS_MIN_NODES } = {}) {
  const counts = capacity?.counts && typeof capacity.counts === "object" ? capacity.counts : null;
  const gpu = capacity?.gpu ? [...capacity.gpu] : [];
  if (!counts && gpu.length === 0) return ALIAS_PREFERENCE;
  const names = counts ? Object.keys(counts) : [];
  const ok = ALIAS_PREFERENCE.filter((m) => {
    if (gpu.length > 0 && matchServedModel(gpu, m) !== null) return true;
    const name = names.length > 0 ? matchServedModel(names, m) : null;
    return name !== null && Number(counts[name]) >= minNodes;
  });
  return ok.length > 0 ? ok : ALIAS_PREFERENCE;
}

/** Live-node capacity per model from providers rows (counts, and models a GPU node serves). */
export function providerCapacity(rows) {
  const counts = {};
  const gpu = new Set();
  for (const p of rows ?? []) {
    const specs = p?.specs ?? {};
    const vram = Number(specs?.load?.vram?.total_gb);
    const hasGpu = Number(specs.gpu_count) > 0 || (Number.isFinite(vram) && vram > 0);
    for (const m of servedModelsOf(p)) {
      counts[m] = (counts[m] ?? 0) + 1;
      if (hasGpu) gpu.add(m);
    }
  }
  return { counts, gpu };
}

/** Capacity of the live provider daemons (null when it cannot be read). */
async function liveProviderCapacity() {
  try {
    const supabase = getSupabaseServerClient();
    const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("providers")
      .select("specs")
      .eq("status", "available")
      .is("disabled_at", null)
      .gte("last_seen", twoMinAgo);
    if (error) return null;
    return providerCapacity(data ?? []);
  } catch {
    return null;
  }
}
const REASONING_MODEL_RE = /^(?:qwen3|deepseek-r1|qwq|phi4-reasoning|magistral)|think/i;

// Model filter for the router: everything, unless the caller is on the free
// tier, where GPU models are skipped (gpuModelFilter).
const ALLOW_ANY = () => true;

/**
 * The router's model filter for one request. A free-tier caller may not land
 * on a GPU model (Anthony 2026-11-22: charge for anything that needs a GPU);
 * everyone else may run anything.
 */
export function gpuModelFilter({ freeTier = false, config = null } = {}) {
  if (!freeTier) return ALLOW_ANY;
  return (m) => freeTierAllows(m, config ?? {});
}

function servedModelsOf(provider) {
  return Array.isArray(provider?.specs?.served_models)
    ? provider.specs.served_models.filter((m) => typeof m === "string" && m)
    : [];
}

// Fine-tunes for one job (hf.co/<org>/...-agent) and uncensored builds are
// served on purpose, but only to a caller who names them.
const NOT_A_DEFAULT_RE = /^hf\.co\/|abliterated|uncensored/i;

/**
 * The model to run on c0mpute workers (infernet.inference) for a request no
 * Infernet provider can take, or null. `served` is c0mpute's model list.
 * A named model must be served there (under any of its names); no model or an
 * alias gets the best general chat model, ranked like provider models.
 */
export function c0mputeModelFor(served, modelName, allow = ALLOW_ANY, capacity = null) {
  if (!Array.isArray(served) || served.length === 0) return null;
  if (typeof modelName === "string" && modelName && !isModelAlias(modelName)) {
    const hit = matchServedModel(served, modelName);
    return hit && allow(hit) ? hit : null;
  }
  served = served.filter(allow);
  if (served.length === 0) return null;
  for (const m of aliasCandidates(capacity)) {
    const hit = matchServedModel(served, m);
    if (hit) return hit;
  }
  const general = served.find((m) => !REASONING_MODEL_RE.test(m) && !NOT_A_DEFAULT_RE.test(m));
  if (general || allow === ALLOW_ANY) return general ?? null;
  // Free caller with the GPU models filtered out: a CPU reasoning model
  // (qwen3:4b) beats no answer. Uncensored still only when named.
  return served.find((m) => !NOT_A_DEFAULT_RE.test(m)) ?? null;
}

export function aliasTargetFor(provider, allow = ALLOW_ANY) {
  const served = servedModelsOf(provider).filter(allow);
  if (served.length === 0) return null;
  for (const m of ALIAS_PREFERENCE) if (served.includes(m)) return m;
  return served.find((m) => !REASONING_MODEL_RE.test(m)) ?? served[0];
}

// Hosted fallback requests per UTC day. The fallback is a paid API once its
// free allowance runs out, and the public chat endpoints are anonymous, so the
// spend has a ceiling: past it, requests get the usual "no live node" 503.
// 0 turns the fallback off; unset means 300.
const DEFAULT_FALLBACK_DAILY_LIMIT = 300;

export function hostedFallbackDailyLimit(env = process.env) {
  const raw = env.HOSTED_FALLBACK_DAILY_LIMIT;
  if (raw === undefined || raw === "") return DEFAULT_FALLBACK_DAILY_LIMIT;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_FALLBACK_DAILY_LIMIT;
}

/**
 * True while today's hosted-fallback jobs are under the cap. A fallback job is
 * one with no provider that was still assigned (no_provider failures are never
 * assigned). A failed count query means no fallback: an unbounded bill is worse
 * than a 503.
 */
export async function hostedFallbackUnderDailyCap(now = new Date()) {
  const limit = hostedFallbackDailyLimit();
  if (limit === 0) return false;
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const supabase = getSupabaseServerClient();
  const { count, error } = await supabase
    .from("jobs")
    .select("id", { count: "exact", head: true })
    .is("provider_id", null)
    .not("assigned_at", "is", null)
    .gte("created_at", midnight);
  if (error || typeof count !== "number") return false;
  return count < limit;
}

/** excludeProviderIds entry that keeps a retry off the c0mpute network. */
export const C0MPUTE_ROUTE = "c0mpute";

/**
 * Can this request run on c0mpute workers (infernet.inference via the jobs
 * bridge)? Plaintext only (the winning worker reads the prompt), so never E2E,
 * an addressed provider, a reservation, a batch item or a distributed run.
 * They carry no Infernet trust tier, so a caller who asked for verified or
 * trusted nodes never lands there. They are peer nodes, so p2p_only allows them.
 */
export function c0mputeEligible({ providerId, e2e, pinned, distributed, reservationId, batchItemId, minTrustTier, messages, excludeProviderIds = [] }) {
  return !providerId && !e2e && !pinned && !distributed && !reservationId && !batchItemId
    && (!minTrustTier || minTrustTier === "public")
    && Array.isArray(messages) && messages.length > 0
    && !(Array.isArray(excludeProviderIds) && excludeProviderIds.includes(C0MPUTE_ROUTE));
}

export async function createChatJob({
  messages,
  encryptedMessages,
  clientPubkey,
  modelPubkey,
  providerId,
  modelName,
  maxTokens = 512,
  temperature = 0.7,
  distributed = false,
  minTrustTier,
  // Managed reservations: serve on providerId or not at all. No re-pick, no
  // alias rewrite, no hosted fallback (docs/prd/16-managed-endpoints.md).
  pinned = false,
  // The reservation this job serves: tagged on the job so it earns no
  // subsidy (the operator is paid from the reservation order instead).
  reservationId = null,
  // Paid batch inference (lib/data/batches.js): the item this job serves.
  // Billed from the customer's prepaid hold, never a subsidy.
  batchItemId = null,
  // The caller asked for peer nodes only (p2p_only): never the hosted
  // fallback, which is billed. No node free answers 503 like any other miss.
  noFallback = false,
  // Interactive pay-as-you-go: whose compute balance this job is charged to
  // when it finishes (lib/data/interactive-billing.js). Null for the
  // anonymous, IP-rate-limited free tier, which bills nobody. A batch item is
  // billed from its own prepaid hold and never sets this.
  billedUserId = null,
  // Our own site on the fleet key: named as the buyer, never charged.
  house = false,
  // Providers this request must not land on: nodes that already failed it
  // (app/v1/chat/completions fails over before the first token).
  excludeProviderIds = [],
  // Free-tier caller (billing mode "free"): never routed to a GPU model,
  // hosted fallback included. `gpuConfig` is the interactive_billing config
  // carrying the GPU policy (lib/billing/gpu-models.js).
  freeTier = false,
  gpuConfig = null,
  // House lane (lib/reservations/serve.js): keep no content. The prompt, the
  // answer and the token stream are purged when the request finishes
  // (lib/data/job-retention.js); only counts survive, for billing.
  noRetain = false,
  // c0mpute worker to rank first (the conversation's last one); a hint only.
  preferWorker = null
}) {
  const allow = gpuModelFilter({ freeTier, config: gpuConfig });
  // Old clients still name retired house models: run the current one instead
  // of failing (a pinned reservation keeps the exact name it asked for).
  if (!pinned) modelName = currentModelName(modelName);
  const supabase = getSupabaseServerClient();
  const now = new Date().toISOString();

  // Admin kill switch: settings row 'model_denylist'.
  const denylist = await getModelDenylist();
  if (deniedModel(denylist, modelName)) {
    throw withStatus(`model "${modelName}" is not available on Infernet`, 403);
  }

  const e2e = Boolean(encryptedMessages && clientPubkey);
  if (encryptedMessages && (!providerId || !clientPubkey)) {
    throw withStatus("E2E chat requires an explicitly selected provider and client key", 400);
  }

  let p2pProvider = null;
  if (providerId) {
    // Client pre-selected a provider (E2E encryption / IPIP-0026 §2.3).
    const { data } = await supabase
      .from("providers")
      .select("id, node_id, name, reputation, price, gpu_model, specs, public_key, trust_tier")
      .eq("id", providerId)
      .eq("status", "available")
      .is("disabled_at", null)
      .maybeSingle();
    if (data && minTrustTier && !meetsTrustTier(data, minTrustTier)) {
      // Client demanded a higher tier than the addressed provider has —
      // refuse to route there.
      p2pProvider = null;
    } else {
      p2pProvider = data ?? null;
    }
  }

  // The model the job actually runs. Differs from modelName only when an
  // alias (gpt-4o-mini, auto, ...) was resolved to a model a live node serves.
  let servedModel = modelName;
  let requestedModel = null;

  // c0mpute nodes first: every chat that can run peer to peer goes to the
  // c0mpute auction, so any node serving the model can win it and be paid.
  // Infernet's own provider daemons are the other kind of node in the same
  // queue: a job turned away by c0mpute goes to the first daemon with a free
  // slot (chat-c0mpute.js assignC0mputeJob, from the queue in
  // c0mputeJobEvents), or to one serving the model when no c0mpute worker
  // does. Until 2026-11-14 it was the other way round:
  // c0mpute only when no daemon served the model, so two daemons took all of
  // it while c0mpute nodes sat idle.
  let c0mputeModel = null;
  if (c0mputeEligible({ providerId, e2e, pinned, distributed, reservationId, batchItemId, minTrustTier, messages, excludeProviderIds })
      && c0mputeJobsBridge()) {
    const needsDefault = !modelName || isModelAlias(modelName);
    c0mputeModel = c0mputeModelFor(await c0mputeChatModels(), modelName, allow, needsDefault ? await c0mputeChatCapacity() : null);
    if (c0mputeModel) {
      if (modelName && modelName !== c0mputeModel) requestedModel = modelName;
      servedModel = c0mputeModel;
    }
  }

  if (!c0mputeModel && !p2pProvider && !pinned && !providerId && (!modelName || isModelAlias(modelName))) {
    // No model (or an alias like "auto"): take the best model online, not
    // whatever the first node picked serves. Unpinned chats were landing on
    // qwen2.5:0.5b, which parroted history and called itself Alibaba's
    // model while qwen2.5:7b sat idle on another node (2026-11-11).
    for (const preferred of aliasCandidates(await liveProviderCapacity())) {
      if (!allow(preferred)) continue;
      p2pProvider = await pickChatProvider({ modelName: preferred, minTrustTier, excludeProviderIds, reserve: true });
      if (p2pProvider) {
        servedModel = matchServedModel(p2pProvider.specs?.served_models, preferred) ?? preferred;
        if (modelName) requestedModel = modelName;
        break;
      }
    }
  }

  if (!c0mputeModel && !p2pProvider && !pinned && !providerId) {
    p2pProvider = await pickChatProvider({ modelName, minTrustTier, excludeProviderIds, reserve: true });
    // Asked by another name of the model: run it under the name the node serves.
    const servedName = p2pProvider && modelName ? matchServedModel(p2pProvider.specs?.served_models, modelName) : null;
    if (servedName && servedName !== modelName) {
      servedModel = servedName;
      requestedModel = modelName;
    }
    if (!p2pProvider && isModelAlias(modelName)) {
      const anyProvider = await pickChatProvider({ minTrustTier, excludeProviderIds, reserve: true });
      const target = aliasTargetFor(anyProvider, allow);
      if (anyProvider && target) {
        p2pProvider = anyProvider;
        servedModel = target;
        requestedModel = modelName;
      }
    }
    // No model asked for: run one the node really serves. With model_name
    // null the daemon fell back to its configured default, which it may not
    // have pulled ("ollama HTTP 404: model 'qwen2.5:0.5b' not found").
    if (p2pProvider && !servedModel) {
      const target = aliasTargetFor(p2pProvider, allow);
      if (target) servedModel = target;
      // A free caller on a node that serves only GPU models: not this node.
      else if (freeTier) p2pProvider = null;
    }
  }

  // A preselected provider may serve the request under a canonical model
  // name (for example, a model alias). Persist that canonical name so the
  // daemon selects the same per-model key the client used for encryption.
  if (p2pProvider && modelName) {
    const servedName = matchServedModel(p2pProvider.specs?.served_models, modelName);
    if (servedName && servedName !== modelName) {
      servedModel = servedName;
      requestedModel = modelName;
    }
  }

  if (p2pProvider && e2e) {
    const specs = p2pProvider.specs ?? {};
    const servedName = modelName ? (matchServedModel(specs.served_models, modelName) ?? modelName) : null;
    const expectedKey = servedName ? specs.model_keys?.[servedName] : p2pProvider.public_key;
    const suppliedKey = modelPubkey ?? p2pProvider.public_key;
    if (
      specs.e2e_capable !== true
      || specs.e2e_version !== "nip44-v2"
      || typeof expectedKey !== "string"
      || expectedKey !== suppliedKey
    ) {
      p2pProvider = null;
    }
  }

  const nimEligible = !p2pProvider && !providerId && !e2e && !pinned && !noFallback
    && isNimConfigured() && allow(nimVirtualProvider().model) && (await hostedFallbackUnderDailyCap());
  const nimAvailable = nimEligible && !c0mputeModel;
  // route: where the job runs. source: what callers have always been told,
  // and c0mpute workers are peer nodes, so they are "p2p" like a daemon.
  // p2p_only clients (@profullstack/ai-providers, OutreachGraph) open the
  // stream only for source "p2p"; reporting "c0mpute" made them drop every
  // job (they never streamed it, so it never ran: 2026-11-14 10:10-10:24).
  const route = p2pProvider ? "daemon" : c0mputeModel ? "c0mpute" : nimAvailable ? "nim" : "none";
  const source = route === "daemon" || route === "c0mpute" ? "p2p" : route;
  if (nimAvailable) {
    // The hosted fallback serves one configured model. Forwarding the name the
    // caller asked for ("gpt-4o-mini", "qwen2.5:7b") only earned a 404 there.
    const fallbackModel = nimVirtualProvider().model;
    if (modelName && modelName !== fallbackModel) requestedModel = modelName;
    servedModel = fallbackModel;
  }

  // Last guard: whatever the routing above resolved, a free caller never runs
  // a GPU model. authorizeInteractive already refused one asked for by name.
  if (freeTier && servedModel && !allow(servedModel)) {
    throw withStatus(`"${servedModel}" needs a GPU and is paid only: top up with POST /api/v1/billing/topup`, 402);
  }

  // The name the job really runs under (alias or fallback model) counts too.
  if (servedModel && servedModel !== modelName && deniedModel(denylist, servedModel)) {
    throw withStatus(`model "${servedModel}" is not available on Infernet`, 403);
  }

  const inputSpec = {
    ...(e2e
      ? { encrypted_messages: encryptedMessages }
      : { messages }),
    max_tokens: maxTokens,
    temperature,
    ...(requestedModel ? { requested_model: requestedModel } : {}),
    ...(nimAvailable ? { fallback: "nvidia-nim" } : {}),
    // Served by the chat stream (lib/chat/c0mpute-inference.js). nim_ok: the
    // hosted fallback was allowed too, so a c0mpute miss (no worker bid) is
    // still answered there before the caller sees anything.
    ...(c0mputeModel ? { fallback: "c0mpute", c0mpute_model: c0mputeModel, ...(nimEligible ? { nim_ok: true } : {}) } : {}),
    ...(c0mputeModel && typeof preferWorker === "string" && preferWorker ? { prefer_worker: preferWorker } : {}),
    ...(distributed ? { distributed: true } : {}),
    ...(batchItemId ? { billing: "prepaid_batch" } : {}),
    // Stored so the charge at completion prices the same input the caller
    // sent, without decrypting an E2E payload it cannot read.
    ...(billedUserId && !batchItemId
      ? { billing: house ? HOUSE_BILLING : "interactive_balance", input_tokens: estimateInputTokens(messages ?? []) }
      : {}),
    ...(noRetain ? { no_retain: true } : {})
  };

  // Nothing can serve this request. Nothing ever picks up an unassigned
  // 'pending' chat job either (daemons poll for jobs assigned to them), so a
  // pending row here just sat forever and inflated the pending count. Record
  // it as failed instead: the row still shows the unmet demand (which model
  // people asked for), and the caller answers 503.
  const status = p2pProvider ? "assigned" : nimAvailable || c0mputeModel ? "running" : "failed";

  const insertRow = {
    title: servedModel ? `chat:${servedModel}` : "chat",
    type: "chat",
    status,
    provider_id: p2pProvider?.id ?? null,
    model_name: servedModel ?? null,
    input_spec: encryptJSON(inputSpec),
    payment_offer: 0,
    assigned_at: p2pProvider || nimAvailable || c0mputeModel ? now : null,
    updated_at: now,
    ...(billedUserId && !batchItemId ? { billed_user_id: billedUserId } : {}),
    ...(noRetain ? { no_retain: true } : {})
  };
  if (source === "none") {
    insertRow.error = noProviderError(modelName);
    insertRow.completed_at = now;
  }

  if (reservationId) insertRow.reservation_id = reservationId;
  if (batchItemId) insertRow.batch_item_id = batchItemId;
  if (e2e && clientPubkey) insertRow.client_pubkey = clientPubkey;
  if (e2e && modelPubkey) insertRow.model_pubkey = modelPubkey;

  let { data: job, error } = await supabase
    .from("jobs")
    .insert(insertRow)
    .select()
    .single();

  // Legacy plaintext clients can continue without the optional E2E columns.
  // An encrypted job cannot: retrying without its client key would make it
  // undecryptable, and must never turn into a plaintext fallback.
  if (error?.message?.includes("client_pubkey") || error?.message?.includes("model_pubkey")) {
    if (e2e) throw error;
    const fallbackRow = { ...insertRow };
    delete fallbackRow.client_pubkey;
    delete fallbackRow.model_pubkey;
    ({ data: job, error } = await supabase
      .from("jobs")
      .insert(fallbackRow)
      .select()
      .single());
  }

  if (error) throw error;
  markPickInserted(p2pProvider);

  const provider = p2pProvider
    ?? (c0mputeModel ? c0mputeVirtualProvider(c0mputeModel) : nimAvailable ? nimVirtualProvider() : null);
  return { job, provider, source, route, requestedModel, decision: pickDecision(p2pProvider) };
}

function firstUserPrompt(messages) {
  for (const m of messages ?? []) {
    if (m?.role === "user" && typeof m.content === "string") return m.content;
  }
  return "";
}

export async function getJobWithEvents(jobId, sinceId = 0) {
  const supabase = getSupabaseServerClient();
  const [{ data: job, error: jobErr }, { data: events, error: evErr }] = await Promise.all([
    supabase.from("jobs").select("*").eq("id", jobId).maybeSingle(),
    supabase
      .from("job_events")
      .select("id, event_type, data, created_at")
      .eq("job_id", jobId)
      .gt("id", sinceId)
      .order("id", { ascending: true })
  ]);
  if (jobErr) throw jobErr;
  if (evErr) throw evErr;

  const decryptedJob = job
    ? { ...job, input_spec: decryptJSON(job.input_spec), result: decryptJSON(job.result) }
    : null;
  const decryptedEvents = (events ?? []).map((ev) => ({ ...ev, data: decryptJSON(ev.data) }));

  return { job: decryptedJob, events: decryptedEvents };
}

/**
 * Models the playground can offer to clients = distinct
 * specs.served_models across providers that are online right now.
 * Falls back to the (manually curated) `models` table if no provider
 * is advertising anything yet. The fallback exists so the playground
 * isn't blank in dev when nothing is registered.
 */
export async function listChatModels() {
  const supabase = getSupabaseServerClient();
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

  const { data: provs, error: pErr } = await supabase
    .from("providers")
    .select("specs")
    .eq("status", "available")
    .is("disabled_at", null)
    .gte("last_seen", tenMinAgo);
  if (pErr) throw pErr;

  const seen = new Set();
  for (const p of provs ?? []) {
    const served = Array.isArray(p?.specs?.served_models) ? p.specs.served_models : [];
    for (const m of served) {
      if (typeof m === "string" && m) seen.add(m);
    }
  }
  // Models c0mpute workers serve (infernet.inference), when the bridge is
  // configured: createChatJob sends a request for one of them there.
  for (const m of await c0mputeChatModels()) seen.add(m);
  if (seen.size > 0) {
    return [...seen].sort().map((name) => ({ id: name, name, family: null, context_length: null }));
  }

  const { data: models, error: mErr } = await supabase
    .from("models")
    .select("id, name, family, context_length")
    .eq("visibility", "public")
    .order("name");
  if (mErr) throw mErr;
  return models ?? [];
}

/**
 * Models the browser's encrypted playground can actually route right now.
 * A model is shown only when a live provider advertises NIP-44 v2 support,
 * a valid node key, and a valid model-specific key. This keeps the picker
 * aligned with pickChatProvider({ requireE2E: true }) and avoids offering
 * plaintext-only or stale model listings to browser chat.
 */
export function e2EChatModelNames(providers, inflight = {}) {
  const models = new Set();
  for (const provider of providers) {
    const specs = provider?.specs ?? {};
    if (
      specs.e2e_capable !== true
      || specs.e2e_version !== "nip44-v2"
      || (provider.trust_tier ?? "public") === "private"
      || !/^(?:[0-9a-f]{64}|[0-9a-f]{66})$/i.test(provider.public_key ?? "")
    ) continue;

    const keys = specs.model_keys ?? {};
    for (const name of Array.isArray(specs.served_models) ? specs.served_models : []) {
      if (
        typeof name === "string"
        && name.length > 0
        && /^(?:[0-9a-f]{64}|[0-9a-f]{66})$/i.test(keys[name] ?? "")
        && finishPick(providers, { modelName: name, requireE2E: true }, inflight)
      ) models.add(name);
    }
  }

  const lightFirst = ["qwen2.5:0.5b", "qwen2.5:1.5b"];
  return [...models]
    .sort((a, b) => {
      const aRank = lightFirst.indexOf(a);
      const bRank = lightFirst.indexOf(b);
      if (aRank >= 0 || bRank >= 0) {
        return (aRank < 0 ? lightFirst.length : aRank) - (bRank < 0 ? lightFirst.length : bRank);
      }
      return a.localeCompare(b);
    });
}

export async function listE2EChatModels() {
  const supabase = getSupabaseServerClient();
  const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  let query = await supabase
    .from("providers")
    .select("id, reputation, specs, public_key, trust_tier")
    .eq("status", "available")
    .is("disabled_at", null)
    .gte("last_seen", twoMinAgo);

  // Older deployments may not have trust_tier yet. They behave as public in
  // pickChatProvider, so retry with the same default here.
  if (query.error && /trust_tier/.test(query.error.message ?? "")) {
    query = await supabase
      .from("providers")
      .select("id, reputation, specs, public_key")
      .eq("status", "available")
      .is("disabled_at", null)
      .gte("last_seen", twoMinAgo);
  }
  if (query.error) throw query.error;

  const providers = query.data ?? [];
  const inflight = await inflightByProvider(supabase, providers);
  return e2EChatModelNames(providers, inflight)
    .map((name) => ({ id: name, name, family: null, context_length: null }));
}

/**
 * Names of the models live nodes serve right now, for the 503 a caller gets
 * when nothing serves what it asked for. Never throws: the error response
 * must not turn into a 500 because this lookup failed.
 */
export async function liveModelNames() {
  try {
    return (await listChatModels()).map((m) => m.name).filter(Boolean);
  } catch {
    return [];
  }
}

function withStatus(message, status) {
  return Object.assign(new Error(message), { status });
}

/**
 * Mark a chat job failed when the route gives up on its node (see
 * lib/data/chat-failover.js). Only a job still in flight changes, so the
 * node's own completion afterwards is a no-op and bills nobody.
 */
export async function abandonChatJob(jobId, reason) {
  const supabase = getSupabaseServerClient();
  const now = new Date().toISOString();
  await supabase
    .from("jobs")
    .update({ status: "failed", error: String(reason ?? "abandoned").slice(0, 1024), completed_at: now, updated_at: now })
    .eq("id", jobId)
    .in("status", ["pending", "assigned", "running"]);
}
