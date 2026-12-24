import "server-only";
import { getEnv } from "@/lib/env";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { formatGeo } from "@/lib/geo";
import { summariseNetworkMoney, summariseNetworkEarnings, fmtUsdPrecise, countCompletedWindows } from "@/lib/earnings/core";
import { c0mputeCard, fetchC0mputeSummary, llmProvidersCard, summarizeProviders } from "@/lib/data/network-nodes";
import { fetchC0mputeInference } from "@/lib/chat/c0mpute-inference";

function withLimit(query, limit) {
  const pageSize = getEnv().pageSize;
  const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : pageSize;
  return query.limit(Math.min(safeLimit, 100));
}

function mapCurrency(value) {
  if (value === null || value === undefined) {
    return "—";
  }

  return `$${Number(value).toFixed(4)}`;
}

function mapNode(row) {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    status: row.status,
    location: row.location || row.region || "unknown",
    capacity: row.capacity || row.compute_capacity || "—"
  };
}

function mapProvider(row) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    gpu_summary: summarizeGpu(row),
    cpu_summary: summarizeCpu(row.specs),
    fabric: summarizeFabric(row.specs),
    price_display: mapCurrency(row.price),
    reputation: row.reputation ?? "—",
    cli_version: row.specs?.cli_version ?? "—"
  };
}

function summarizeGpu(row) {
  const specs = row.specs && typeof row.specs === "object" ? row.specs : {};
  if (Array.isArray(specs.gpus) && specs.gpus.length > 0) {
    const first = specs.gpus[0];
    const more = specs.gpus.length > 1 ? ` +${specs.gpus.length - 1}` : "";
    return `${first.model ?? first.vendor ?? "GPU"}${more}`;
  }
  return row.gpu_model || "—";
}

function summarizeCpu(specs) {
  if (!specs || typeof specs !== "object" || !specs.cpu) return "—";
  const c = specs.cpu;
  const parts = [];
  if (c.vendor) parts.push(c.vendor);
  if (c.arch) parts.push(c.arch);
  if (Number.isFinite(c.cores)) parts.push(`${c.cores} cores`);
  return parts.join(" · ") || "—";
}

function summarizeFabric(specs) {
  if (!specs || typeof specs !== "object" || !specs.interconnects) return "—";
  const ic = specs.interconnects;
  const flags = [];
  if (ic.nvlink?.available) flags.push("NVLink");
  if (ic.xgmi?.available) flags.push("xGMI");
  if (ic.infiniband?.available) flags.push("IB");
  if (ic.efa?.available) flags.push("EFA");
  if (flags.length === 0) return ic.rdma_capable ? "RDMA" : "—";
  return flags.join(" · ");
}

function mapJob(row, charges = null) {
  return {
    id: row.id,
    // The title can carry the caller's content for some job types, so it is
    // never shown; the type and a short id say which job it is.
    title: `${row.type || "job"} · ${String(row.id ?? "").slice(0, 8)}`,
    charged: chargedLabel(row, charges),
    status: row.status,
    model_name: row.model_name || row.models?.name || "unassigned",
    payment_offer: mapCurrency(row.payment_offer),
    client_name: row.client_name || row.clients?.name || "unknown"
  };
}

function mapModel(row) {
  return {
    id: row.id,
    name: row.name,
    family: row.family || "custom",
    context_length: row.context_length ?? "—",
    visibility: row.visibility || "private"
  };
}

export async function runQuery(builder, emptyValue = []) {
  const { data, error } = await builder;
  if (error) {
    throw new Error(error.message);
  }
  return data ?? emptyValue;
}

export async function getNodes({ limit, status, pubkey } = {}) {
  const supabase = getSupabaseServerClient();

  // The legacy `nodes` table has no pubkey column. When the caller is
  // authenticated, pivot to the live role tables (providers /
  // aggregators / clients) — those carry `public_key` and represent the
  // operator's actual fleet.
  if (pubkey) {
    return getNodesByPubkey({ pubkey, status, limit });
  }

  let query = supabase
    .from("nodes")
    .select("id,name,role,status,location,region,capacity,compute_capacity,created_at")
    .order("created_at", { ascending: false });

  if (status) {
    query = query.eq("status", status);
  }

  const rows = await runQuery(withLimit(query, limit));
  return rows.map(mapNode);
}

async function getNodesByPubkey({ pubkey, status, limit }) {
  const supabase = getSupabaseServerClient();
  const tables = [
    { name: "providers", role: "provider" },
    { name: "aggregators", role: "aggregator" },
    { name: "clients", role: "client" }
  ];

  const results = await Promise.all(
    tables.map(async ({ name, role }) => {
      let q = supabase
        .from(name)
        .select("id,name,status,created_at")
        .eq("public_key", pubkey)
        .order("created_at", { ascending: false });
      if (status) q = q.eq("status", status);
      const rows = await runQuery(withLimit(q, limit));
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        role,
        status: row.status,
        location: "—",
        capacity: "—"
      }));
    })
  );

  return results.flat();
}

export async function getProviders({ limit, status, pubkey } = {}) {
  const supabase = getSupabaseServerClient();
  let query = supabase
    .from("providers")
    .select("id,name,status,gpu_model,price,reputation,specs,created_at")
    .order("created_at", { ascending: false });

  if (status) {
    query = query.eq("status", status);
  }
  if (pubkey) {
    query = query.eq("public_key", pubkey);
  }

  const rows = await runQuery(withLimit(query, limit));
  return rows.map(mapProvider);
}

/**
 * IPIP-0006 bootstrap seed peers. Recently-heartbeat'd providers that
 * advertise a dialable address, as `{ pubkey, multiaddr, last_seen,
 * served_models, gpu_model }`. Public read — the daemon calls this on startup
 * (apps/cli/lib/peers.js) to join the p2p mesh, so keep it cheap and unsigned.
 */
/**
 * False for an IPv4 address nobody outside its network can dial: private
 * (10/8, 172.16/12, 192.168/16), loopback, link-local, CGNAT (100.64/10),
 * benchmark / VPN fake-IP (198.18/15), unspecified, multicast and reserved.
 * Hostnames and anything that is not dotted IPv4 pass (they may resolve to a
 * public address).
 */
export function isPublicAddress(address) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(address ?? "").trim());
  if (!m) return String(address ?? "").trim() !== "" && String(address).trim() !== "localhost";
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some((n) => n > 255)) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}

export async function getBootstrapPeers({ limit } = {}) {
  const supabase = getSupabaseServerClient();
  // Only peers seen recently enough to likely still be dialable.
  const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const query = supabase
    .from("providers")
    .select("public_key,address,port,last_seen,gpu_model,specs")
    .not("address", "is", null)
    .gte("last_seen", cutoff)
    .order("last_seen", { ascending: false });

  const rows = await runQuery(withLimit(query, limit));
  return rows
    .filter((r) => r.public_key && r.address && Number.isFinite(r.port) && r.port > 0)
    // A bootstrap peer must be dialable from anywhere: a LAN, CGNAT or VPN
    // fake-IP address is not (2026-11-30: 192.168.11.2, 192.168.0.195 and
    // 198.18.0.1 were listed, and `c0mpute pool` counted them as dialable).
    .filter((r) => isPublicAddress(r.address))
    .map((r) => {
      // Raw IPv4 → /ip4/, anything else (hostname) → /dns4/.
      const scheme = /^\d{1,3}(\.\d{1,3}){3}$/.test(r.address) ? "ip4" : "dns4";
      const served = Array.isArray(r?.specs?.served_models) ? r.specs.served_models : [];
      return {
        pubkey: r.public_key,
        multiaddr: `/${scheme}/${r.address}/tcp/${r.port}`,
        last_seen: r.last_seen,
        served_models: served,
        gpu_model: r.gpu_model || null
      };
    });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One provider's advertised models (specs.served_models), looked up by
 * row id or node_id. Honors is_public: a private node returns null, the
 * same as a missing one, so existence isn't leaked.
 */
export async function getPublicNodeModels(idOrNodeId) {
  const key = String(idOrNodeId ?? "").trim();
  if (!key) return null;
  const supabase = getSupabaseServerClient();
  // id is a uuid column: comparing it to a non-uuid string is a Postgres error.
  const columns = UUID_RE.test(key) ? ["id", "node_id"] : ["node_id"];
  for (const column of columns) {
    const { data, error } = await supabase
      .from("providers")
      .select("id,node_id,name,status,last_seen,specs")
      .eq(column, key)
      .eq("is_public", true)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (data) {
      const served = Array.isArray(data?.specs?.served_models) ? data.specs.served_models : [];
      return {
        id: data.id,
        node_id: data.node_id ?? null,
        name: data.name ?? null,
        status: data.status ?? null,
        last_seen: data.last_seen ?? null,
        served_models: served.filter((m) => typeof m === "string" && m)
      };
    }
  }
  return null;
}

export async function getJobs({ limit, status, pubkey } = {}) {
  const supabase = getSupabaseServerClient();
  let query = supabase
    .from("jobs")
    .select("id,type,title,status,payment_offer,model_name,client_name,client_pubkey,provider_id,billed_user_id,created_at")
    .order("created_at", { ascending: false });

  if (status) {
    query = query.eq("status", status);
  }
  if (pubkey) query = await filterJobsByPubkey(supabase, query, pubkey);

  const rows = await runQuery(withLimit(query, limit));
  const charges = await chargesFor(supabase, rows.map((r) => r.id));
  return rows.map((row) => mapJob(row, charges));
}

/**
 * What each job was actually charged, from billing_ledger (job:<id>:charge).
 * Interactive chat is priced per token after it finishes, so payment_offer
 * (an up-front price batch and marketplace jobs use) is 0 for every chat.
 * Never throws: the table just shows no charge.
 */
async function chargesFor(supabase, ids) {
  const out = new Map();
  const keys = ids.filter(Boolean).map((id) => `job:${id}:charge`);
  if (keys.length === 0) return out;
  try {
    const { data } = await supabase.from("billing_ledger").select("idem_key, amount_micro").in("idem_key", keys);
    for (const r of data ?? []) {
      const id = String(r.idem_key).slice(4, -7);
      out.set(id, (out.get(id) ?? 0) + Math.abs(Number(r.amount_micro) || 0));
    }
  } catch {
    // no charges shown
  }
  return out;
}

/** "$0.000045" for a charge in micro-USD, "free" for an unbilled job. */
export function chargedLabel(row, charges) {
  const micro = charges?.get?.(row.id);
  if (micro > 0) return `$${(micro / 1e6).toFixed(6)}`;
  if (Number(row.payment_offer) > 0) return mapCurrency(row.payment_offer);
  if (!row.billed_user_id) return "free";
  return row.status === "completed" ? "$0" : "pending";
}

// A pubkey may identify either the consumer (jobs.client_pubkey) or a
// provider (jobs.provider_id -> providers.public_key). Resolve the provider
// id first so we can filter with a single OR.
async function filterJobsByPubkey(supabase, query, pubkey) {
  const { data: providerRows } = await supabase
    .from("providers")
    .select("id")
    .eq("public_key", pubkey);
  const providerIds = (providerRows ?? []).map((r) => r.id);
  const orParts = [`client_pubkey.eq.${pubkey}`];
  if (providerIds.length > 0) {
    orParts.push(`provider_id.in.(${providerIds.join(",")})`);
  }
  return query.or(orParts.join(","));
}

// Exact row count (no rows fetched), so the status cards show the real total
// rather than the length of a 100-row page.
export async function countJobs({ status, pubkey } = {}) {
  const supabase = getSupabaseServerClient();
  let query = supabase.from("jobs").select("id", { count: "exact", head: true });
  if (status) query = query.eq("status", status);
  if (pubkey) query = await filterJobsByPubkey(supabase, query, pubkey);
  const { count, error } = await query;
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function getModels({ limit } = {}) {
  const supabase = getSupabaseServerClient();
  const rows = await runQuery(
    withLimit(
      supabase
        .from("models")
        .select("id,name,family,context_length,visibility,created_at")
        .order("created_at", { ascending: false }),
      limit
    )
  );

  return rows.map(mapModel);
}

export async function getClients({ limit } = {}) {
  const supabase = getSupabaseServerClient();
  const rows = await runQuery(
    withLimit(
      supabase
        .from("clients")
        .select("id,name,status,budget_usd,created_at")
        .order("created_at", { ascending: false }),
      limit
    )
  );
  return rows.map((row) => ({
    ...row,
    budget_usd: mapCurrency(row.budget_usd)
  }));
}

const ONLINE_WINDOW_MS = 10 * 60 * 1000;
const PROBE_WINDOW_MS = 60 * 60 * 1000;

function isOnline(row, now = Date.now()) {
  return row.status === "available" && row.last_seen && now - new Date(row.last_seen).getTime() < ONLINE_WINDOW_MS;
}

/** Online first, then most recently seen. */
function byLiveness(a, b) {
  const on = Number(isOnline(b)) - Number(isOnline(a));
  if (on !== 0) return on;
  return String(b.last_seen ?? "").localeCompare(String(a.last_seen ?? ""));
}

/** Last-hour aggregator probes, grouped by `key` (provider_id or aggregator_id). */
async function recentProbesBy(key, ids) {
  if (ids.length === 0) return new Map();
  const supabase = getSupabaseServerClient();
  const since = new Date(Date.now() - PROBE_WINDOW_MS).toISOString();
  const rows = await runQuery(
    supabase
      .from("provider_probes")
      .select("provider_id,aggregator_id,reachable,rtt_ms")
      .in(key, ids)
      .gte("probed_at", since)
      .limit(20000)
  );
  const out = new Map();
  for (const r of rows) {
    const g = out.get(r[key]) ?? { probes: 0, reachable: 0, aggregators: new Set(), okAggregators: new Set(), providers: new Set(), rtts: [] };
    g.probes += 1;
    g.aggregators.add(r.aggregator_id);
    g.providers.add(r.provider_id);
    if (r.reachable) {
      g.reachable += 1;
      g.okAggregators.add(r.aggregator_id);
      if (Number.isFinite(r.rtt_ms)) g.rtts.push(r.rtt_ms);
    }
    out.set(r[key], g);
  }
  return out;
}

function median(nums) {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function verifiedLabel(g) {
  if (!g) return "—";
  if (g.okAggregators.size === 0) return `unreachable (${g.aggregators.size} checked)`;
  const rtt = median(g.rtts);
  return `${g.okAggregators.size} of ${g.aggregators.size}${rtt != null ? ` · ${rtt} ms` : ""}`;
}

/**
 * Providers for /status: online first, then most recently seen, each linking
 * to its /nodes/[id] page (public nodes only).
 */
export async function getStatusProviders({ limit = 12 } = {}) {
  const supabase = getSupabaseServerClient();
  const rows = await runQuery(
    supabase
      .from("providers")
      .select("id,name,status,gpu_model,price,reputation,specs,created_at,last_seen,geo,is_public")
      .order("last_seen", { ascending: false, nullsFirst: false })
      .limit(500)
  );
  const top = rows.sort(byLiveness).slice(0, limit);
  const probes = await recentProbesBy("provider_id", top.map((r) => r.id));
  return top.map((row) => ({
    ...mapProvider(row),
    status: isOnline(row) ? "online" : "offline",
    location: formatGeo(row.geo) ?? "—",
    last_seen: row.last_seen ? relativeAgo(row.last_seen) : "never",
    verified: verifiedLabel(probes.get(row.id)),
    href: row.is_public ? `/nodes/${row.id}` : null
  }));
}

export async function getAggregators({ limit } = {}) {
  const supabase = getSupabaseServerClient();
  const rows = await runQuery(
    withLimit(
      supabase
        .from("aggregators")
        .select("id,name,status,active_jobs,created_at,last_seen,geo,is_public")
        .order("last_seen", { ascending: false, nullsFirst: false }),
      limit
    )
  );
  const probes = await recentProbesBy("aggregator_id", rows.map((r) => r.id));
  return rows.sort(byLiveness).map((row) => {
    const g = probes.get(row.id);
    return {
      ...row,
      status: isOnline(row) ? "online" : "offline",
      location: formatGeo(row.geo) ?? "—",
      last_seen: row.last_seen ? relativeAgo(row.last_seen) : "never",
      probed: g ? `${g.providers.size} providers · ${g.reachable}/${g.probes} reachable` : "—",
      href: row.is_public ? `/nodes/${row.id}` : null
    };
  });
}

/**
 * Everything /nodes/[id] shows about one public provider or aggregator:
 * jobs (counts, success rate, recent list without prompt content), aggregator
 * verification, and for aggregators what they have probed.
 */
export async function getNodeActivity({ id, role }) {
  const supabase = getSupabaseServerClient();
  const DAY = 24 * 60 * 60 * 1000;
  const since7d = new Date(Date.now() - 7 * DAY).toISOString();
  if (role === "aggregator") {
    const probes = await recentProbesBy("aggregator_id", [id]);
    const g = probes.get(id);
    return {
      aggregator: g
        ? { providers: g.providers.size, probes: g.probes, reachable: g.reachable, median_rtt_ms: median(g.rtts) }
        : null
    };
  }
  const count = async (q) => {
    const { count: n, error } = await q;
    if (error) throw new Error(error.message);
    return n ?? 0;
  };
  const head = () => supabase.from("jobs").select("id", { count: "exact", head: true }).eq("provider_id", id);
  const since24h = new Date(Date.now() - DAY).toISOString();
  const [total, completed, failed, jobs24h, jobs7d, recent, probes] = await Promise.all([
    count(head()),
    count(head().eq("status", "completed")),
    count(head().eq("status", "failed")),
    count(head().gte("created_at", since24h)),
    count(head().gte("created_at", since7d)),
    runQuery(
      supabase
        .from("jobs")
        .select("id,type,status,model_name,created_at,completed_at")
        .eq("provider_id", id)
        .order("created_at", { ascending: false })
        .limit(15)
    ),
    recentProbesBy("provider_id", [id])
  ]);
  const durations = recent
    .filter((j) => j.status === "completed" && j.completed_at)
    .map((j) => new Date(j.completed_at).getTime() - new Date(j.created_at).getTime())
    .filter((ms) => ms >= 0);
  const g = probes.get(id);
  let earnings = null;
  let earnedByJob = new Map();
  try {
    const { getEarningsForProviders, getEarningsByJob } = await import("@/lib/data/earnings");
    const [e, byJob] = await Promise.all([
      getEarningsForProviders([id], { recent: 0 }),
      getEarningsByJob(recent.map((j) => j.id))
    ]);
    earnings = { ...e.balance, config: e.config };
    earnedByJob = byJob;
  } catch {
    /* earnings are additive; the page renders without them */
  }
  return {
    earnings,
    jobs: {
      total,
      completed,
      failed,
      last24h: jobs24h,
      last7d: jobs7d,
      success_rate: completed + failed > 0 ? Math.round((completed / (completed + failed)) * 100) : null,
      median_duration_ms: median(durations)
    },
    recent: recent.map((j) => ({
      id: j.id,
      type: j.type ?? "inference",
      status: j.status,
      model: j.model_name ?? "—",
      when: relativeAgo(j.created_at),
      earned_usd: earnedByJob.get(j.id)?.amount_usd ?? null,
      earned_status: earnedByJob.get(j.id)?.status ?? null,
      duration_ms: j.completed_at ? new Date(j.completed_at).getTime() - new Date(j.created_at).getTime() : null
    })),
    verification: g
      ? { aggregators: g.aggregators.size, reachable_from: g.okAggregators.size, median_rtt_ms: median(g.rtts) }
      : null
  };
}

/** Every row of a table/select, paged past PostgREST's 1,000-row cap. */
async function selectAll(supabase, table, columns, pageSize = 1000) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < pageSize) return rows;
  }
}

/**
 * Money earned and spent across every node (provider_earnings ledger +
 * sent payouts). Null when the ledger can't be read, so /status still renders.
 */
/**
 * Public money stats start here. Everything before 2026-12-24 18:30 UTC was
 * built on charges that never settled or never could (c0mpute market jobs
 * were refused until Infernet #306), so the totals start fresh at the first
 * real market payment. The ledger itself keeps every row.
 * INFERNET_STATS_FROM (ISO time) moves it.
 */
export const STATS_FROM = Date.parse(process.env.INFERNET_STATS_FROM || "2026-12-24T18:30:00Z");

/** Rows recorded since STATS_FROM (a row with no time is left out). */
export function sinceStatsStart(rows, field = "created_at", from = STATS_FROM) {
  if (!Number.isFinite(from)) return rows;
  return (rows ?? []).filter((r) => {
    const t = Date.parse(r?.[field] ?? "");
    return Number.isFinite(t) && t >= from;
  });
}

export async function getNetworkMoney() {
  try {
    const supabase = getSupabaseServerClient();
    const [earnings, payouts] = await Promise.all([
      selectAll(supabase, "provider_earnings", "id, provider_id, kind, status, amount_usd, fee_usd, gross_usd, created_at").then((r) => sinceStatsStart(r)),
      selectAll(supabase, "payout_requests", "id, status, amount_usd, created_at").then((r) => sinceStatsStart(r))
    ]);
    return summariseNetworkMoney(earnings, payouts);
  } catch (err) {
    console.warn(`network money stats failed: ${err?.message ?? err}`);
    return null;
  }
}

let networkEarningsCache = { at: 0, value: null };

/**
 * Network-wide earnings, house fee and referral commissions, all time and
 * over 24h/7d/30d (summariseNetworkEarnings). Public, so cached 60 s: the
 * ledger read pages through every row. Null when the ledger can't be read.
 */
export async function getNetworkEarnings({ now = Date.now(), maxAgeMs = 60_000 } = {}) {
  if (networkEarningsCache.value && now - networkEarningsCache.at < maxAgeMs) return networkEarningsCache.value;
  try {
    const supabase = getSupabaseServerClient();
    const [earnings, payouts, commissions] = await Promise.all([
      selectAll(supabase, "provider_earnings", "id, provider_id, kind, status, amount_usd, fee_usd, gross_usd, created_at").then((r) => sinceStatsStart(r)),
      selectAll(supabase, "payout_requests", "id, status, amount_usd, created_at").then((r) => sinceStatsStart(r)),
      // Older databases have no referral program yet: zero commissions, not an error.
      selectAll(supabase, "referral_commissions", "id, referrer_user_id, status, amount_usd, earned_at").then((r) => sinceStatsStart(r, "earned_at")).catch(() => [])
    ]);
    const value = summariseNetworkEarnings(earnings, payouts, commissions, now);
    // Completed jobs by window, billed or not. The earnings ledger only counts
    // jobs that moved money, so an operator's own unmetered traffic (and the
    // free tier) looked like no traffic at all; c0mpute.com/status reads these.
    value.jobs_completed = await countCompletedWindows(supabase, now).catch(() => null);
    networkEarningsCache = { at: now, value };
    return value;
  } catch (err) {
    console.warn(`network earnings stats failed: ${err?.message ?? err}`);
    return null;
  }
}

function moneyCards(money) {
  if (!money) {
    return [
      { label: "Earned by nodes", value: "—", note: "ledger unavailable" },
      { label: "Spent by nodes", value: "—", note: "ledger unavailable" },
      { label: "Platform fees", value: "—", note: "ledger unavailable" }
    ];
  }
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return [
    {
      label: "Earned by nodes",
      value: fmtUsdPrecise(money.earned_usd),
      note: `${fmtUsdPrecise(money.earned_confirmed_usd)} confirmed · ${fmtUsdPrecise(money.earned_pending_usd)} pending · ${money.earning_nodes} node${money.earning_nodes === 1 ? "" : "s"}`
    },
    {
      label: "Spent by nodes",
      value: fmtUsdPrecise(money.spent_usd),
      note: `${fmtUsdPrecise(money.spent_on_compute_usd)} on compute · ${fmtUsdPrecise(money.paid_out_usd)} paid out`
    },
    {
      // The house's cut of node-billed work, with the effective rate so it
      // can be checked against the published 5% house fee.
      label: "Platform fees",
      value: fmtUsdPrecise(money.fees_usd),
      note: money.fee_jobs === 0
        ? "no billed jobs yet"
        : `${money.fee_pct}% of ${fmtUsdPrecise(money.fee_gross_usd)} billed · ${plural(money.fee_jobs, "job")}`
    }
  ];
}

export async function getDashboardOverview({ pubkey } = {}) {
  const supabase = getSupabaseServerClient();
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

  // Provider rows include specs so the public status card can count
  // distinct models advertised by currently online providers.
  let providersQuery = supabase.from("providers").select("status, last_seen, specs");
  if (pubkey) providersQuery = providersQuery.eq("public_key", pubkey);
  const [{ data: providersAll, error: pErr }, totalJobs, pendingJobs, money, c0mpute, c0mputeInference] = await Promise.all([
    providersQuery,
    countJobs({ pubkey }),
    countJobs({ status: "pending", pubkey }),
    // Network-wide totals belong on the public page only, not a per-node view.
    pubkey ? Promise.resolve(undefined) : getNetworkMoney(),
    pubkey ? Promise.resolve(undefined) : fetchC0mputeSummary(),
    // c0mpute workers serving LLM chat (infernet.inference) join the LLM card.
    pubkey ? Promise.resolve(undefined) : fetchC0mputeInference()
  ]);
  if (pErr) throw new Error(pErr.message);
  const providers = providersAll ?? [];

  const onlineProviders = providers.filter(
    (p) => p.status === "available" && p.last_seen && p.last_seen >= tenMinAgo
  );

  // Distinct models advertised by online providers' specs.served_models.
  const modelSet = new Set();
  for (const p of onlineProviders) {
    const served = Array.isArray(p?.specs?.served_models) ? p.specs.served_models : [];
    for (const m of served) {
      if (typeof m === "string" && m) modelSet.add(m);
    }
  }

  // Freshest heartbeat among online providers (the list is unordered).
  const lastSeen = onlineProviders.reduce((max, p) => (p.last_seen > max ? p.last_seen : max), "");

  return {
    cards: [
      pubkey
        ? { label: "Online nodes", value: onlineProviders.length, note: `of ${providers.length} registered` }
        : // `registered` counts every identity ever created and nothing prunes
          // it, so "6 of 60" read as a mostly dead network. Online uses the
          // same 10-minute window as the rest of this card set.
          llmProvidersCard({ ...summarizeProviders(providers), online: onlineProviders.length }, c0mputeInference),
      ...(pubkey ? [] : [c0mputeCard(c0mpute)]),
      {
        label: "Models served",
        value: modelSet.size,
        note: modelSet.size === 0
          ? "no models advertised"
          : [...modelSet].slice(0, 3).join(", ") + (modelSet.size > 3 ? "…" : "")
      },
      {
        label: "Jobs",
        value: totalJobs,
        note: `${pendingJobs} pending`
      },
      {
        label: "Last heartbeat",
        value: lastSeen ? relativeAgo(lastSeen) : "—",
        note: lastSeen || "no heartbeats yet"
      },
      ...(money === undefined ? [] : moneyCards(money))
    ]
  };
}

/**
 * Distinct served-model names across online providers, with each
 * model's count of advertising providers and freshest last_seen.
 * The /status "Models served" panel reads this — replaces the old
 * `models`-table query which was effectively dead.
 */
export async function getServedModelsAcrossProviders({ liveWindowMin = 10 } = {}) {
  const supabase = getSupabaseServerClient();
  const cutoff = new Date(Date.now() - liveWindowMin * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from("providers")
    .select("specs, last_seen")
    .eq("status", "available")
    .gte("last_seen", cutoff);
  if (error) throw new Error(error.message);

  const byName = new Map(); // name → { providers: int, freshest: iso }
  for (const row of data ?? []) {
    const served = Array.isArray(row?.specs?.served_models) ? row.specs.served_models : [];
    for (const m of served) {
      if (typeof m !== "string" || !m) continue;
      const cur = byName.get(m) ?? { providers: 0, freshest: null };
      cur.providers += 1;
      if (!cur.freshest || (row.last_seen && row.last_seen > cur.freshest)) {
        cur.freshest = row.last_seen;
      }
      byName.set(m, cur);
    }
  }

  return [...byName.entries()]
    .map(([name, v]) => ({
      id: name,
      name,
      providers: v.providers,
      freshest_seen: v.freshest ? relativeAgo(v.freshest) : "—"
    }))
    .sort((a, b) => b.providers - a.providers || a.name.localeCompare(b.name));
}

function relativeAgo(iso) {
  if (!iso) return "—";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "—";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ago`;
}

async function fetchLiveProviderSpecs({ liveWindowMin = 10 } = {}) {
  const supabase = getSupabaseServerClient();
  const cutoff = new Date(Date.now() - liveWindowMin * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from("providers")
    .select("specs, last_seen, gpu_model")
    .eq("status", "available")
    .gte("last_seen", cutoff);
  if (error) throw new Error(error.message);
  return data ?? [];
}

/**
 * Network-wide GPU fleet — { vendor, model, vram_tier } counts across
 * every live public provider. Mirrors the schema register.js sends:
 *   specs.gpus = [{ vendor, model, vram_tier }, ...]
 *   specs.gpu_count
 * Plus the legacy `providers.gpu_model` column for older rows.
 */
export async function getGpuFleet({ liveWindowMin = 10 } = {}) {
  const rows = await fetchLiveProviderSpecs({ liveWindowMin });
  const fleet = new Map(); // key → { vendor, model, vram_tier, count, providers, freshest }

  for (const row of rows) {
    const specs = row.specs && typeof row.specs === "object" ? row.specs : {};
    const seen = row.last_seen;
    const gpus = Array.isArray(specs.gpus) && specs.gpus.length > 0
      ? specs.gpus
      : row.gpu_model
        ? [{ vendor: null, model: row.gpu_model, vram_tier: null, count: 1 }]
        : [];

    for (const g of gpus) {
      const vendor = String(g.vendor ?? "").trim() || null;
      const model = String(g.model ?? g.vendor ?? "GPU").trim() || "GPU";
      const vram_tier = g.vram_tier ?? null;
      const key = `${vendor ?? ""}|${model}|${vram_tier ?? ""}`;
      const count = Number(g.count ?? 1) || 1;
      const cur = fleet.get(key) ?? {
        vendor,
        model,
        vram_tier,
        count: 0,
        providers: 0,
        freshest: null
      };
      cur.count += count;
      cur.providers += 1;
      if (!cur.freshest || (seen && seen > cur.freshest)) cur.freshest = seen;
      fleet.set(key, cur);
    }
  }

  return [...fleet.values()]
    .map((g) => ({
      id: `${g.vendor ?? "unknown"}-${g.model}-${g.vram_tier ?? "?"}`,
      vendor: g.vendor ?? "—",
      model: g.model,
      vram_tier: g.vram_tier ?? "—",
      count: g.count,
      providers: g.providers,
      freshest_seen: relativeAgo(g.freshest)
    }))
    .sort((a, b) => b.count - a.count || a.model.localeCompare(b.model));
}

/**
 * Network-wide CPU fleet — { vendor, arch, cores, ram_gb } rolled up
 * across every live public provider. Mirrors register.js:
 *   specs.cpu = { vendor, arch, cores, groups, ram_gb }
 */
export async function getCpuFleet({ liveWindowMin = 10 } = {}) {
  const rows = await fetchLiveProviderSpecs({ liveWindowMin });
  const fleet = new Map(); // key → { vendor, arch, cores, ram_tier, providers, total_cores, total_ram_gb, freshest }

  for (const row of rows) {
    const specs = row.specs && typeof row.specs === "object" ? row.specs : {};
    const cpu = specs.cpu && typeof specs.cpu === "object" ? specs.cpu : null;
    if (!cpu) continue;
    const vendor = String(cpu.vendor ?? "").trim() || "—";
    const arch = String(cpu.arch ?? "").trim() || "—";
    const cores = Number(cpu.cores ?? 0) || 0;
    const ramGb = Number(cpu.ram_gb ?? 0) || 0;
    const ramTier = cpuRamTier(ramGb);
    const key = `${vendor}|${arch}|${ramTier}`;
    const cur = fleet.get(key) ?? {
      vendor,
      arch,
      ram_tier: ramTier,
      providers: 0,
      total_cores: 0,
      total_ram_gb: 0,
      freshest: null
    };
    cur.providers += 1;
    cur.total_cores += cores;
    cur.total_ram_gb += ramGb;
    if (!cur.freshest || (row.last_seen && row.last_seen > cur.freshest)) {
      cur.freshest = row.last_seen;
    }
    fleet.set(key, cur);
  }

  return [...fleet.values()]
    .map((c) => ({
      id: `${c.vendor}-${c.arch}-${c.ram_tier}`,
      vendor: c.vendor,
      arch: c.arch,
      ram_tier: c.ram_tier,
      providers: c.providers,
      total_cores: c.total_cores,
      total_ram_gb: c.total_ram_gb,
      freshest_seen: relativeAgo(c.freshest)
    }))
    .sort((a, b) => b.providers - a.providers || a.vendor.localeCompare(b.vendor));
}

function cpuRamTier(gb) {
  if (!Number.isFinite(gb) || gb <= 0) return "—";
  if (gb < 8) return "<8 GB";
  if (gb < 16) return "8–16 GB";
  if (gb < 32) return "16–32 GB";
  if (gb < 64) return "32–64 GB";
  if (gb < 128) return "64–128 GB";
  return "128+ GB";
}

export const __testables__ = {
  mapCurrency,
  mapJob,
  mapModel,
  mapNode,
  mapProvider,
  withLimit
};
