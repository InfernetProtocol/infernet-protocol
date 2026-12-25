import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { createChatJob, liveModelNames, abandonChatJob } from "@/lib/data/chat";
import { streamJobEvents } from "@/lib/data/chat-stream";
import { failoverEvents } from "@/lib/data/chat-failover";
import { isPeerId } from "@/lib/data/chat-c0mpute";
import { bearerFrom, isReservationKey } from "@/lib/reservations/core";
import { serveChatCompletion } from "@/lib/reservations/serve";
import { checkChatLimit, wantsP2pOnly } from "@/lib/trusted-clients";
import { trustedClientFor, paidLimit } from "@/lib/trusted-clients";
import { resolveBillingCaller, authorizeInteractive } from "@/lib/data/interactive-billing";
import { consumeFreeQuery } from "@/lib/data/free-tier";
import { freeLimitMessage, TOP_UP_URL } from "@/lib/billing/free-tier";
import { initialRouteInfo, applyRouteEvent, routeHeaders, routeComment } from "@/lib/chat/route-info";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * OpenAI-compatible chat completions endpoint.
 *
 * Drop this URL into anything that speaks OpenAI:
 *   - Hermes (`ollama launch hermes` → custom endpoint)
 *   - LangChain (`OPENAI_API_BASE=…/v1`)
 *   - Cursor / Continue / Cline / Aider — same env var
 *   - openai-python / openai-node — same env var
 *
 * Wire format:
 *   POST /v1/chat/completions
 *   Body: { model, messages, stream?, temperature?, max_tokens?, ... }
 *
 *   stream=false → single JSON: { id, object: "chat.completion", choices: [...] }
 *   stream=true  → SSE: `data: <chunk>\n\n` chunks then `data: [DONE]\n\n`
 *
 * Internally: createChatJob() routes to a P2P provider (model-aware
 * weighted random pick), streamJobEvents() relays the daemon's
 * tokens; this route reformats them as OpenAI chunks.
 */
const limit = rateLimit({ windowMs: 60 * 60 * 1000, max: 20 });

function err(status, message, extra) {
    // OpenAI-shaped error envelope so SDKs surface a useful message.
    return NextResponse.json(
        { error: { message, type: "infernet_error", code: status, ...extra } },
        { status }
    );
}

function makeId() {
    return `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function chunkFrame({ id, model, deltaContent = null, finishReason = null, role = null }) {
    const delta = {};
    if (role) delta.role = role;
    if (deltaContent !== null) delta.content = deltaContent;
    return {
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
            { index: 0, delta, finish_reason: finishReason }
        ]
    };
}

export async function POST(request) {
    // Managed reservation keys (ifr_res_...) go to their pinned operator only,
    // under the reservation's own limits — never the open-market path below.
    const presented = bearerFrom(request.headers.get("authorization"));
    if (isReservationKey(presented)) return serveChatCompletion(request, presented);

    const ip = getClientIp(request);

    // Parsed before the limiters: which limiter applies depends on who pays,
    // and that depends on the model being priced.
    let body;
    try {
        body = await request.json();
    } catch {
        return err(400, "invalid JSON body");
    }

    const { model, messages, stream, temperature, max_tokens } = body ?? {};

    // Who pays. An API key, a CLI token or a session identifies an account;
    // with a balance (topped up, or what its nodes earned) the call is billed
    // per request and metered on the paid budget, not the stranger limit.
    const trusted = trustedClientFor(presented);
    const payer = await resolveBillingCaller(request, { trusted });
    const billing = await authorizeInteractive({ userId: payer.userId, model, apiKey: payer.apiKey });

    if (billing.mode === "insufficient") {
        const gpu = billing.reason === "gpu_requires_balance";
        return err(402, gpu
            ? `"${model}" runs on a GPU and is paid only: top up your compute balance, or use a model of ${billing.config?.free_max_params_b ?? 4}B or under`
            : "out of compute balance", {
            reason: billing.reason,
            spendable_usd: billing.spendable_usd,
            top_up: "POST /api/v1/billing/topup, or POST /api/v1/billing/fund-from-earnings"
        });
    }
    if (billing.mode === "balance" || billing.mode === "admin") {
        const pr = paidLimit.check(`paid:${payer.userId}`);
        if (!pr.ok) return err(429, "Rate limit exceeded — try again later");
    } else {
        // Free: the daily allowance, counted in the database so it survives a
        // deploy (lib/data/free-tier.js).
        const free = await consumeFreeQuery({
      userId: payer.userId ?? null,
      clientSubject: payer.subject ?? null,
      ip,
      // Collected by the page against /api/fp/challenge.
      fingerprint: request.headers.get("x-fingerprint"),
      userAgent: request.headers.get("user-agent")
    });
        if (!free.ok) {
            return err(429, freeLimitMessage(free.limit, free), {
                free_limit_per_day: free.limit,
                top_up_url: TOP_UP_URL,
                used_today: free.used,
                retry_after_seconds: free.retryAfter,
                top_up: "POST /api/v1/billing/topup"
            });
        }
        const r = checkChatLimit({ bearer: presented, ip, publicLimit: limit });
        if (!r.ok) return err(429, "Rate limit exceeded — try again later");
    }
    if (!Array.isArray(messages) || messages.length === 0) {
        return err(400, "messages[] is required");
    }
    for (const m of messages) {
        if (!m || typeof m.role !== "string" || typeof m.content !== "string") {
            return err(400, "each message must be { role: string, content: string }");
        }
    }

    // IPIP-0026 §2.2 — accept min_trust_tier per request (snake_case to
    // match the OpenAI request style; some clients pass it via extra
    // `metadata` so we look there too).
    const ALLOWED_TIERS = new Set(["public", "verified", "trusted"]);
    const minTrustTierRaw = body?.min_trust_tier ?? body?.metadata?.min_trust_tier;
    if (minTrustTierRaw !== undefined && !ALLOWED_TIERS.has(minTrustTierRaw)) {
        return err(400, "min_trust_tier must be one of: public, verified, trusted");
    }
    const minTrustTier = ALLOWED_TIERS.has(minTrustTierRaw) ? minTrustTierRaw : undefined;

    // prefer_worker: the c0mpute worker (libp2p peer id) that served this
    // conversation's previous turn. The bridge ranks it first when it bids and
    // is not overloaded, so its prompt cache is warm; never a filter. Echoed
    // back as the `: worker` SSE comment / x-infernet-worker header.
    const preferWorker = isPeerId(body?.prefer_worker) ? body.prefer_worker : null;

    const jobArgs = {
        messages,
        preferWorker,
        modelName: typeof model === "string" ? model : undefined,
        maxTokens: Number.isFinite(max_tokens) ? max_tokens : undefined,
        billedUserId: billing.mode === "balance" || billing.mode === "admin" ? payer.userId : null, house: billing.reason === "house",
        temperature: Number.isFinite(temperature) ? temperature : undefined,
        minTrustTier,
        noFallback: wantsP2pOnly(body),
        // Free tier: the router keeps it off GPU models (lib/billing/gpu-models.js).
        freeTier: billing.mode === "free",
        gpuConfig: billing.config ?? null
    };
    let jobBundle;
    try {
        jobBundle = await createChatJob(jobArgs);
    } catch (e) {
        const status = Number.isInteger(e?.status) && e.status >= 400 && e.status < 500 ? e.status : 500;
        return err(status, e?.message ?? "failed to create chat job");
    }

    if (jobBundle.source === "none") {
        const available = await liveModelNames();
        const message = available.length === 0
            ? "no Infernet node is online right now; try again later"
            : typeof model === "string" && model
                ? `no live node serves model "${model}"; pick one of: ${available.join(", ")}`
                : "no live node could take this request; try again shortly";
        return err(503, message, { available_models: available });
    }

    const job = jobBundle.job;
    // A node that errors before its first token, or answers from the stub
    // backend, hands the request to another node (lib/data/chat-failover.js).
    const events = () => failoverEvents(job, {
        stream: streamJobEvents,
        retry: async (excludeProviderIds) => {
            const next = await createChatJob({ ...jobArgs, excludeProviderIds });
            return next.source === "none" ? null : next.job;
        },
        abandon: (j, reason) => abandonChatJob(j.id, reason),
        log: (m) => console.warn(m)
    });
    const cmplId = makeId();
    const reportedModel = job.model_name ?? model ?? "infernet";
    // Which node serves it and why (lib/chat/route-info.js).
    const routeInfo = initialRouteInfo(jobBundle, { requestedModel: typeof model === "string" ? model : null });

    // ---- Streaming path (OpenAI-shape SSE) -----------------------------
    if (stream === true) {
        const encoder = new TextEncoder();
        const sse = new ReadableStream({
            async start(controller) {
                let closed = false;
                const push = (text) => {
                    if (closed) return;
                    try { controller.enqueue(encoder.encode(text)); } catch { closed = true; }
                };
                const close = () => {
                    if (closed) return;
                    closed = true;
                    try { controller.close(); } catch { /* ignore */ }
                };

                // First chunk announces the assistant role per OpenAI's spec.
                push(`data: ${JSON.stringify(chunkFrame({ id: cmplId, model: reportedModel, role: "assistant", deltaContent: "" }))}\n\n`);
                push(routeComment(routeInfo));

                try {
                    for await (const ev of events()) {
                        if (closed) break;
                        // A failover or a queue hand-off moved it: say where.
                        if (ev.type !== "done" && applyRouteEvent(routeInfo, ev)) push(routeComment(routeInfo));
                        if (ev.type === "token") {
                            const text = ev.data?.text ?? "";
                            if (text) push(`data: ${JSON.stringify(chunkFrame({ id: cmplId, model: reportedModel, deltaContent: text }))}\n\n`);
                        } else if (ev.type === "done") {
                            // Which c0mpute worker answered, so the caller can
                            // ask for it again next turn (prefer_worker).
                            if (typeof ev.data?.worker === "string") push(`: worker ${JSON.stringify({ worker: ev.data.worker })}\n\n`);
                            applyRouteEvent(routeInfo, ev);
                            push(routeComment(routeInfo));
                            push(`data: ${JSON.stringify(chunkFrame({ id: cmplId, model: reportedModel, finishReason: "stop" }))}\n\n`);
                            push(`data: [DONE]\n\n`);
                            close();
                            return;
                        } else if (ev.type === "status") {
                            // "Waiting for a free GPU slot": an SSE comment,
                            // which OpenAI clients skip and moshcode can show.
                            push(`: status ${JSON.stringify(ev.data ?? {})}\n\n`);
                        } else if (ev.type === "error") {
                            const msg = ev.data?.message ?? "engine error";
                            // Emit error in OpenAI-ish shape and close — most clients
                            // don't expect a standalone error frame mid-stream, but
                            // it's the best signal we have without protocol extension.
                            push(`data: ${JSON.stringify({ id: cmplId, object: "chat.completion.chunk", error: { message: msg } })}\n\n`);
                            push(`data: [DONE]\n\n`);
                            close();
                            return;
                        }
                    }
                    // Generator ended without done/error — finalize anyway.
                    push(`data: ${JSON.stringify(chunkFrame({ id: cmplId, model: reportedModel, finishReason: "stop" }))}\n\n`);
                    push(`data: [DONE]\n\n`);
                    close();
                } catch (e) {
                    push(`data: ${JSON.stringify({ id: cmplId, object: "chat.completion.chunk", error: { message: e?.message ?? String(e) } })}\n\n`);
                    push(`data: [DONE]\n\n`);
                    close();
                }
            }
        });

        return new Response(sse, {
            headers: {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache, no-transform",
                "X-Accel-Buffering": "no",
                "Connection": "keep-alive",
                "X-Infernet-Source": jobBundle.source,
                ...routeHeaders(routeInfo)
            }
        });
    }

    // ---- Non-streaming path (single JSON response) ---------------------
    let fullText = "";
    let finished = false;
    // Who answered: a c0mpute job the workers missed moves to the hosted fallback.
    let servedBy = jobBundle.source;
    let worker = null;
    try {
        for await (const ev of events()) {
            applyRouteEvent(routeInfo, ev);
            if (ev.type === "token") fullText += ev.data?.text ?? "";
            else if (ev.type === "meta" && ev.data?.provider_node_id === "nvidia-nim") servedBy = "nim";
            else if (ev.type === "done") {
                if (typeof ev.data?.worker === "string") worker = ev.data.worker;
                if (typeof ev.data?.text === "string" && ev.data.text.length > fullText.length) {
                    fullText = ev.data.text;
                }
                finished = true;
                break;
            } else if (ev.type === "error") {
                return err(502, ev.data?.message ?? "engine error");
            }
        }
    } catch (e) {
        return err(500, e?.message ?? String(e));
    }

    if (!finished && !fullText) {
        return err(504, "stream ended without a response");
    }

    return NextResponse.json({
        id: cmplId,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: reportedModel,
        choices: [
            {
                index: 0,
                message: { role: "assistant", content: fullText },
                finish_reason: "stop"
            }
        ],
        // Token-level usage isn't tracked yet; callers that need it
        // should fall back to estimation (4 chars/token rough).
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        // Which node answered and why (lib/chat/route-info.js).
        x_infernet_route: routeInfo
    }, {
        headers: {
            "x-infernet-source": servedBy,
            ...(worker ? { "x-infernet-worker": worker } : {}),
            ...routeHeaders(routeInfo, { full: true })
        }
    });
}
