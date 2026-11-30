// Which video models a GPU on the c0mpute network can render right now.
//
// A video worker advertises `c0mpute:video:model:<id>` for every model its
// card can hold (c0mpute video.rs models_for_vram: 8 GiB = Wan 2.1 1.3B,
// 24 GiB = + Wan 2.2 5B, 48 GiB = + 14B/LTX), and c0mpute.com/api/status
// counts them in network.workers_with_tag. Before this, a /video on a model no
// node served sat "queued" on the gateway until someone cancelled it (49 min
// on 2026-11-30, when the only GPU was a 12 GB card running chat).

export const VIDEO_MODEL_TAG = "c0mpute:video:model:";

/** Best first: the fallback order when the asked-for model has no node. */
export const VIDEO_MODEL_PREFERENCE = Object.freeze(["wan2.2-ti2v-5b", "wan2.2-t2v-a14b", "wan2.1-t2v-1.3b"]);

const STATUS_URL = () => process.env.C0MPUTE_STATUS_URL || "https://c0mpute.com/api/status";
const TTL_MS = 30_000;

/** { model: nodes } from a c0mpute status body, or null when it has no tag table. */
export function videoModelsFromStatus(body) {
  const tags = body?.network?.workers_with_tag;
  if (!tags || typeof tags !== "object" || Array.isArray(tags)) return null;
  const out = {};
  for (const [tag, count] of Object.entries(tags)) {
    if (!tag.startsWith(VIDEO_MODEL_TAG)) continue;
    const id = tag.slice(VIDEO_MODEL_TAG.length);
    const n = Number(count);
    if (id && Number.isFinite(n) && n > 0) out[id] = n;
  }
  return out;
}

const g = globalThis;
/** Online video models (cached 30 s), or null when the status page cannot be read (then nothing is blocked). */
export async function onlineVideoModels({ fetchImpl = fetch, now = Date.now(), url = STATUS_URL() } = {}) {
  const c = g.__infernetVideoCapacity;
  if (c && now - c.at < TTL_MS) return c.models;
  let models = null;
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(5_000), headers: { accept: "application/json" } });
    if (r.ok) models = videoModelsFromStatus(await r.json());
  } catch {}
  g.__infernetVideoCapacity = { at: now, models };
  return models;
}

/**
 * Pick the model a video job runs on.
 * `model` = what the request resolved to; `explicit` = the caller named it.
 * `online` = { model: nodes } or null (unknown: keep the model, never block).
 * Returns { ok: true, model, fallback? } or { ok: false, error }.
 * An explicit model or an adult job (its LoRAs are 5B-only) never silently changes.
 */
export function pickVideoModel({ model, explicit = false, adult = false, online }) {
  if (!online) return { ok: true, model };
  if (online[model] > 0) return { ok: true, model };
  const up = VIDEO_MODEL_PREFERENCE.filter((m) => online[m] > 0);
  const avail = [...up, ...Object.keys(online).filter((m) => !up.includes(m))];
  if (!avail.length) {
    return { ok: false, error: "No video GPU is online on the c0mpute network right now, so this cannot render. Try again later." };
  }
  if (explicit || adult || !up.length) {
    const hint = !adult && up.length ? ` (use model "${up[0]}")` : "";
    return { ok: false, error: `No GPU online can run ${model} right now. Online video models: ${avail.join(", ")}${hint}.` };
  }
  const n = online[up[0]];
  return {
    ok: true,
    model: up[0],
    fallback: { from: model, to: up[0], reason: `No GPU online can run ${model}; rendering on ${up[0]} instead (${n} node${n > 1 ? "s" : ""} online).` }
  };
}
