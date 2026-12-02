import { createHash, timingSafeEqual } from "node:crypto";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { fetchSpeechGateway, readLimitedBody, speechGateway, errorJson } from "@/lib/chat/speech-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const limit = rateLimit({ windowMs: 60 * 60 * 1000, max: 40 });
// Server-side apps (web.critic renders promo videos on c0mpute Apps, whose
// sandbox cannot reach the private speech gateway) send a key from
// VOICE_API_KEYS as a Bearer and get their own, larger hourly bucket.
const keyed = rateLimit({ windowMs: 60 * 60 * 1000, max: Number(process.env.VOICE_API_KEY_MAX_PER_HOUR || 1500) });

const sha = (v) => createHash("sha256").update(String(v)).digest();

/** The bucket id for a valid VOICE_API_KEYS Bearer, or null. Constant-time compare. */
function voiceKeyBucket(request, env = process.env) {
  const keys = String(env.VOICE_API_KEYS || "").split(",").map((k) => k.trim()).filter(Boolean);
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
  if (!keys.length || !m) return null;
  const got = sha(m[1]);
  return keys.some((k) => timingSafeEqual(sha(k), got)) ? `key:${got.toString("hex").slice(0, 16)}` : null;
}

export async function POST(request) {
  const bucket = voiceKeyBucket(request);
  const rate = bucket ? keyed.check(bucket) : limit.check(getClientIp(request));
  if (!rate.ok) return errorJson("Voice rate limit exceeded — try again later", 429);
  if (!speechGateway()) return errorJson("Voice mode is not configured", 503);
  if (Number(request.headers.get("content-length") ?? 0) > 24 * 1024) {
    return errorJson("Voice request is too large", 413);
  }

  let body;
  try {
    const bytes = await readLimitedBody(request, 24 * 1024);
    if (!bytes) return errorJson("Voice request is too large", 413);
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return errorJson("Invalid JSON body", 400);
  }
  if (!body || typeof body.text !== "string" || body.text.length > 6000) {
    return errorJson("Text must contain 1 to 6000 characters", 400);
  }

  let response;
  try {
    response = await fetchSpeechGateway("/v1/tts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch (error) {
    return errorJson("Speech synthesis failed", 502, error?.message ?? String(error));
  }
  if (!response) return errorJson("Voice mode is not configured", 503);
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return errorJson("Speech synthesis failed", response.status, detail.slice(0, 500));
  }
  return new Response(response.body, {
    status: 200,
    headers: {
      "content-type": response.headers.get("content-type") ?? "audio/wav",
      "cache-control": "no-store",
      ...(response.headers.get("x-c0mpute-job-id") ? { "x-c0mpute-job-id": response.headers.get("x-c0mpute-job-id") } : {}),
      ...(response.headers.get("x-c0mpute-worker-peer-id") ? { "x-c0mpute-worker-peer-id": response.headers.get("x-c0mpute-worker-peer-id") } : {})
    }
  });
}
