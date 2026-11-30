// Which node served a chat and why, for the caller (`c0mpute chat --debug`,
// moshcode, anyone debugging a slow answer).
//
// /v1/chat/completions answers it three ways:
//   - headers, set before the body: x-infernet-route (daemon | c0mpute | nim),
//     x-infernet-provider (provider id, or "c0mpute" / "nim"), x-infernet-model,
//     x-infernet-job;
//   - an SSE comment `: route {...}` (OpenAI clients skip comments): once when
//     the job is routed, and again at the end with the c0mpute worker, the
//     auction's bids and the failovers;
//   - `x_infernet_route` in a JSON answer, plus the compact header
//     x-infernet-route-info.
//
// Nothing here is secret: provider ids, names, coarse specs and scores are
// public on /api/peers already. Prompts, keys and client IPs never go in.

export const ROUTE_INFO_VERSION = 1;
/** Headers stay small: nginx rejects an upstream header block over its buffer. */
export const MAX_HEADER_BYTES = 1500;

function str(v, max = 120) {
  return typeof v === "string" && v ? v.slice(0, max) : null;
}

/** Name, GPU, CPU and region of a providers row, coarse like /api/peers. */
export function providerSummary(row) {
  if (!row || typeof row !== "object") return null;
  const specs = row.specs && typeof row.specs === "object" ? row.specs : {};
  const gpus = Array.isArray(specs.gpus) ? specs.gpus : [];
  const gpu = str(row.gpu_model) ?? str(gpus[0]?.model) ?? null;
  const cpu = specs.cpu && typeof specs.cpu === "object" ? specs.cpu : null;
  const region = str(specs.region) ?? str(specs.location?.region) ?? str(specs.location?.country) ?? null;
  return {
    id: str(row.id, 64),
    node_id: str(row.node_id, 80),
    name: str(row.name, 80),
    gpu,
    gpu_count: Number.isFinite(specs.gpu_count) ? specs.gpu_count : gpus.length,
    cpu: cpu ? { vendor: str(cpu.vendor, 20), cores: Number.isFinite(cpu.cores) ? cpu.cores : null, ram_gb: Number.isFinite(cpu.ram_gb) ? cpu.ram_gb : null } : null,
    region,
    reputation: Number.isFinite(Number(row.reputation)) ? Number(row.reputation) : null
  };
}

/** The route info for a freshly created chat job (createChatJob's bundle). */
export function initialRouteInfo(bundle, { requestedModel = null } = {}) {
  const job = bundle?.job ?? {};
  const route = bundle?.route ?? (bundle?.source === "nim" ? "nim" : bundle?.source ?? "none");
  return {
    v: ROUTE_INFO_VERSION,
    route,
    source: bundle?.source ?? null,
    job_id: str(job.id, 64),
    model_requested: str(requestedModel) ?? str(bundle?.requestedModel),
    model: str(job.model_name),
    provider: route === "daemon" ? providerSummary(bundle?.provider) : null,
    worker: null,
    decision: bundle?.decision ?? null,
    failovers: 0
  };
}

/**
 * Fold one stream event into the route info. Returns true when something a
 * caller would want to see changed (a failover to another provider, the
 * c0mpute worker that answered).
 */
export function applyRouteEvent(info, ev) {
  if (!info || !ev) return false;
  if (ev.type === "job" && ev.data) {
    const pid = str(ev.data.provider_id, 64);
    const jid = str(ev.data.id, 64);
    let changed = false;
    if (jid && jid !== info.job_id) {
      info.job_id = jid;
      info.failovers += 1;
      changed = true;
    }
    if (pid && pid !== info.provider?.id) {
      // Moved to a provider daemon (failover, or the c0mpute queue handing it on).
      info.route = "daemon";
      info.provider = { id: pid };
      info.decision = null;
      changed = true;
    }
    if (str(ev.data.model_name)) info.model = str(ev.data.model_name);
    return changed;
  }
  if (ev.type === "meta" && ev.data) {
    if (ev.data.provider_node_id === "nvidia-nim") {
      info.route = "nim";
      info.provider = null;
      return true;
    }
    return false;
  }
  if (ev.type === "done" && ev.data) {
    const d = ev.data;
    if (typeof d.worker === "string") {
      info.route = "c0mpute";
      info.worker = d.worker.slice(0, 80);
    }
    if (str(d.model)) info.model = str(d.model);
    if (Number.isFinite(d.price)) info.price_usd = d.price;
    if (Number.isFinite(d.attempts)) info.attempts = d.attempts;
    if (Number.isFinite(d.requeues)) info.requeues = d.requeues;
    if (Array.isArray(d.bids)) info.bids = d.bids;
    if (str(d.c0mpute_job_id, 64)) info.c0mpute_job_id = str(d.c0mpute_job_id, 64);
    return true;
  }
  return false;
}

/** Make `s` safe for a header value: ASCII only (JSON escapes kept). */
function asciiOnly(s) {
  return s.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Route info without the long lists, for a header. */
export function compactRouteInfo(info) {
  if (!info) return null;
  const { decision, bids, ...rest } = info;
  const out = { ...rest };
  if (decision) {
    out.decision = { policy: decision.policy, live: decision.live, serving_model: decision.serving_model, candidates: decision.candidates, near_best: decision.near_best };
  }
  if (Array.isArray(bids)) out.bid_count = bids.length;
  return out;
}

/** The headers for a response whose route is `info` (before the body). */
export function routeHeaders(info, { full = false } = {}) {
  if (!info) return {};
  const h = { "x-infernet-route": info.route };
  const provider = info.route === "daemon" ? info.provider?.id : info.route;
  if (provider) h["x-infernet-provider"] = asciiOnly(String(provider));
  if (info.model) h["x-infernet-model"] = asciiOnly(info.model);
  if (info.job_id) h["x-infernet-job"] = info.job_id;
  if (full) {
    let json = asciiOnly(JSON.stringify(compactRouteInfo(info)));
    if (json.length > MAX_HEADER_BYTES) {
      const { provider: p, ...small } = compactRouteInfo(info);
      json = asciiOnly(JSON.stringify({ ...small, provider: p ? { id: p.id, name: p.name } : null }));
    }
    if (json.length <= MAX_HEADER_BYTES) h["x-infernet-route-info"] = json;
  }
  return h;
}

/** The `: route {...}` SSE comment line. */
export function routeComment(info) {
  return `: route ${JSON.stringify(info)}\n\n`;
}
