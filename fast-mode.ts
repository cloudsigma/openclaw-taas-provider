import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { OpenClawPluginApi, ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/core";
import { readProviderJsonObjectResponse } from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard, ssrfPolicyFromHttpBaseUrlAllowedHostname } from "openclaw/plugin-sdk/ssrf-runtime";
import { CLOUDSIGMA_BASE_URL } from "./models.js";

type RecordValue = Record<string, unknown>;
const CHAT = "/v1/chat/completions";
const selectors = {
  [CHAT]: ["service_tier", "fast"],
  "/v1/codex/responses": ["service_tier", "priority"],
  "/v1/messages": ["speed", "fast"],
} as const;
type Endpoint = keyof typeof selectors;

function record(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

// Decode only the reviewed selector for the actual transport. A model name,
// static seed, Fast alias or another endpoint's offer cannot authorize Fast.
export function offersFast(row: RecordValue, model: string, endpoint: Endpoint): boolean {
  const modes = record(row.service_modes);
  const route = record(record(modes?.endpoints)?.[endpoint]);
  const offer = record(route?.fast);
  const [field, value] = selectors[endpoint];
  return row.id === model && modes?.version === 1 && offer?.available === true &&
    offer.field === field && offer.value === value && offer.price_multiplier === 2;
}

async function chatOffer(model: string, apiKey: string, signal?: AbortSignal): Promise<boolean> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(model)) return false;
  try {
    const { response, release } = await fetchWithSsrFGuard({
      url: CLOUDSIGMA_BASE_URL + "/models/" + encodeURIComponent(model),
      init: { headers: { Accept: "application/json", Authorization: "Bearer " + apiKey },
        cache: "no-store", redirect: "error" },
      maxRedirects: 0,
      timeoutMs: 5000,
      signal,
      policy: ssrfPolicyFromHttpBaseUrlAllowedHostname(CLOUDSIGMA_BASE_URL),
      auditContext: "cloudsigma.fast_discovery",
    });
    try {
      return response.ok && offersFast(await readProviderJsonObjectResponse(response, "CloudSigma model"), model, CHAT);
    } finally {
      await release();
    }
  } catch {
    // Never surface supplier response text, request headers or credentials.
    return false;
  }
}

// Store consent only, never the host's Fast decision or a discovery result.
// A short-lived challenge binds confirmation to the account shown at review.
type Scope = { model: string; principal: string; expires: number };
const challenges = new Map<string, Scope & { id: string }>();
const grants = new Map<string, Scope>();
const salt = randomBytes(32);
const principal = (key: string) => createHmac("sha256", salt).update(key).digest("hex");
function remember<T extends Scope>(map: Map<string, T>, session: string, scope: T) {
  map.delete(session);
  if (map.size >= 512) map.delete(map.keys().next().value!);
  map.set(session, scope);
}
function matches(scope: Scope | undefined, model: string, key: string) {
  return scope && scope.expires > Date.now() && scope.model === model && scope.principal === principal(key);
}

export function registerFastMode(api: OpenClawPluginApi) {
  if (typeof api.registerGatewayMethod !== "function") return;
  api.registerGatewayMethod("taas.fast.offer", async ({ params, respond }) => {
    const { sessionId, model } = params;
    if (!validSession(sessionId) || typeof model !== "string") {
      respond(false, undefined, { code: "invalid_request", message: "Session and model required." });
      return;
    }
    const id = randomUUID();
    challenges.delete(sessionId);
    let apiKey: string | undefined;
    try {
      apiKey = (await api.runtime.modelAuth.resolveApiKeyForProvider({ provider: "cloudsigma", cfg: api.config })).apiKey;
    } catch { /* An unresolved profile cannot grant Fast. */ }
    if (!apiKey || !(await chatOffer(model, apiKey))) {
      respond(true, { available: false });
      return;
    }
    remember(challenges, sessionId, { id, model, principal: principal(apiKey), expires: Date.now() + 120_000 });
    respond(true, { available: true, model, multiplier: 2, challenge: id,
      consented: Boolean(matches(grants.get(sessionId), model, apiKey)) });
  }, { scope: "operator.write" });

  api.registerGatewayMethod("taas.fast.consent", async ({ params, respond }) => {
    const { sessionId, model, challenge, allow } = params;
    if (validSession(sessionId)) {
      const pending = challenges.get(sessionId);
      if (allow === false) {
        grants.delete(sessionId);
        challenges.delete(sessionId);
        respond(true, { consented: false });
        return;
      }
      if (allow === true && pending && pending.expires > Date.now() &&
          pending.id === challenge && pending.model === model && params.multiplier === 2) {
        challenges.delete(sessionId);
        remember(grants, sessionId, { model: pending.model, principal: pending.principal,
          expires: Date.now() + 24 * 60 * 60 * 1000 });
        respond(true, { consented: true });
        return;
      }
    }
    respond(false, undefined, { code: "invalid_request", message: "Review this session's current Fast offer." });
  }, { scope: "operator.write" });
}

function validSession(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function param(params: RecordValue, name: string, alias: string) {
  if (Object.hasOwn(params, name) && Object.hasOwn(params, alias) && params[name] !== params[alias]) {
    throw new Error("Conflicting CloudSigma Speed controls.");
  }
  return Object.hasOwn(params, name) ? params[name] : params[alias];
}

type ChatModel = { id: string; baseUrl?: string; api?: string; provider?: string; headers?: Record<string, string> };

export function isCloudsigmaChat(model: ChatModel): boolean {
  return model.api === "openai-completions" &&
    ["cloudsigma", "cloudsigma-taas"].includes(model.provider ?? "") &&
    model.baseUrl?.replace(/\/$/, "") === CLOUDSIGMA_BASE_URL;
}

type Stream = Awaited<ReturnType<NonNullable<ProviderWrapStreamFnContext["streamFn"]>>>;
type Message = Awaited<ReturnType<Stream["result"]>>;

// TaaS strips whitespace and compares tiers and suffixes case-insensitively.
// Python also strips these control characters. Only normalize for retry safety.
function retrySelector(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u001c-\u001f\u0085]/gu, " ").trim().toLowerCase() : "";
}

// One guard per invocation. A tool continuation, child or new user message
// gets its own guard even when the prompt and session are identical.
export function chatDeliveryGuard() {
  let refused = false;
  let fast = false;
  let status: number | undefined;

  function terminal(message: Message): Message {
    if (message.stopReason !== "error") return message;
    if (refused) {
      // A local policy refusal is final for this turn. Re-running discovery
      // could otherwise turn a withdrawn approval into a new request.
      return {
        ...message,
        errorCode: "cloudsigma_fast_preflight",
        diagnostics: [...(message.diagnostics ?? []), {
          type: "provider_refusal", timestamp: Date.now(), details: { source: "cloudsigma_fast_preflight" },
        }],
      };
    }
    if (!fast) return message;
    // Leave explicit client rejections to the host. A timeout, conflict or
    // server error can arrive after dispatch, even before the first delta.
    if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 409) return message;
    return {
      ...message,
      errorCode: "PROVIDER_POST_DISPATCH_AMBIGUITY",
      errorMessage: "CloudSigma Fast delivery is uncertain. Check the original request before sending again.",
    };
  }

  function wrap(source: Stream): Stream {
    if (!source?.[Symbol.asyncIterator]) return source;
    return {
      async *[Symbol.asyncIterator]() {
        for await (const event of source) {
          yield event.type === "error" ? { ...event, error: terminal(event.error) } : event;
        }
      },
      result: async () => terminal(await source.result()),
    };
  }

  return {
    async prepare(payload: unknown, args: Parameters<typeof applyChatSpeed>[1]) {
      try {
        const result = await applyChatSpeed(payload, args);
        const body = record(result);
        // extra_body or a payload callback can supply the alias at the last step.
        const tier = retrySelector(body?.service_tier);
        fast = tier === "fast" || tier === "priority" || body?.fastMode === true || body?.fast_mode === true ||
          retrySelector(body?.model ?? args.model.id).endsWith(":fast");
        return result;
      } catch (error) {
        refused = true;
        throw error;
      }
    },
    response(code: number) { status = code; },
    observe(source: Stream | Promise<Stream>): Stream | Promise<Stream> {
      return source instanceof Promise ? source.then(wrap) : wrap(source);
    },
  };
}

export async function applyChatSpeed(payload: unknown, args: {
  model: ChatModel;
  sessionId?: string;
  options?: RecordValue;
  extraParams?: RecordValue;
  modelParams?: RecordValue;
  fallbackActive?: boolean;
}) {
  const body = record(payload);
  const { model, options, sessionId, extraParams, modelParams } = args;
  if (!body || !isCloudsigmaChat(model)) return payload;

  // OpenClaw canonicalizes aliases at the effective layer. Resolve each
  // pair there first so a timed Auto decision masks any static default.
  const paramsFor = (name: string, alias: string) =>
    extraParams && (Object.hasOwn(extraParams, name) || Object.hasOwn(extraParams, alias))
      ? extraParams : modelParams ?? {};
  const configuredTier = param(paramsFor("serviceTier", "service_tier"), "serviceTier", "service_tier");
  const setting = param(paramsFor("fastMode", "fast_mode"), "fastMode", "fast_mode");
  const resolved = typeof setting === "function" ? setting() : setting;
  const alias = model.id.toLowerCase().endsWith(":fast");
  if (Object.hasOwn(body, "service_tier") || "fastMode" in body || "fast_mode" in body ||
      "speed" in body || alias) {
    // The caller's own selector is already on the wire. Never add another.
    if (alias && "service_tier" in body && !["fast", "priority"].includes(String(body.service_tier))) {
      throw new Error("A Fast alias conflicts with the explicit service tier.");
    }
    return payload;
  }
  if (configuredTier !== undefined && configuredTier !== "priority" && configuredTier !== "fast") {
    if (resolved === true) throw new Error("Speed On conflicts with the configured service tier.");
    return payload;
  }
  if (resolved !== true && (configuredTier === undefined || setting !== undefined)) return payload;
  const key = options?.apiKey;
  const approved = sessionId ? grants.get(sessionId) : undefined;
  const configured = modelParams?.cloudsigmaFastConsent === "up-to-2x";
  // An upgrade alone must never turn a stored preference into a paid request.
  if (!configured && (!approved || approved.expires <= Date.now())) return payload;
  if (args.fallbackActive || body.model !== model.id || !sessionId || typeof key !== "string" || !key ||
      [model.headers, record(options?.headers)].some(headers =>
        Object.keys(headers ?? {}).some(k => /^(authorization|x-api-key)$/i.test(k))) ||
      (!configured && !matches(approved, model.id, key))) {
    throw new Error("CloudSigma Fast needs approval for this session, account and model. Select Off for Standard.");
  }
  const signal = options.signal as AbortSignal | undefined;
  if (!(await chatOffer(model.id, key, signal)) || signal?.aborted ||
      (!configured && (grants.get(sessionId) !== approved || !matches(approved, model.id, key)))) {
    throw new Error("CloudSigma Fast is unavailable. Select Off for Standard.");
  }
  return { ...body, service_tier: configuredTier === "priority" ? "priority" : "fast" };
}
