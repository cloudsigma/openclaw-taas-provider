import { beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { offersFast } from "./fast-mode.js";
import { CLOUDSIGMA_BASE_URL, CLOUDSIGMA_MODEL_CATALOG } from "./models.js";

const fetchOffer = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...await importOriginal<object>(), fetchWithSsrFGuard: fetchOffer,
}));

const model = "gpt-6.3-astra";
const sessionId = "test-session";
const chat = "/v1/chat/completions";
const offer = { available: true, field: "service_tier", value: "fast", price_multiplier: 2 };
function row(id = model, fast = offer, endpoint = chat) {
  return { id, service_modes: { version: 1, endpoints: { [endpoint]: { fast } } } };
}
const release = vi.fn();
const reply = (data: unknown) => ({ response: Response.json(data), release });
function setup() {
  const methods = new Map<string, any>();
  let provider: any;
  plugin.register!({
    config: {}, runtime: { modelAuth: { resolveApiKeyForProvider: async () => ({ apiKey: "test-only" }) } },
    registerProvider(p: unknown) { provider = p; },
    registerGatewayMethod(name: string, handler: unknown, options: any) {
      if (name.startsWith("taas.fast.")) expect(options.scope).toBe("operator.write");
      methods.set(name, handler);
    },
    registerRealtimeVoiceProvider() {}, registerModelCatalogProvider() {}, on() {},
  } as never);
  const rpc = async (name: string, params = {}) => {
    const respond = vi.fn();
    await methods.get("taas.fast." + name)({ params: { model, sessionId, ...params }, respond });
    expect(respond).toHaveBeenCalledOnce();
    return respond.mock.calls[0]![1];
  };
  const approve = async () => {
    const result = await rpc("offer");
    expect(result.available).toBe(true);
    expect(JSON.stringify(result)).not.toContain("test-only");
    const approval = { ...result, allow: true };
    expect(await rpc("consent", approval)).toEqual({ consented: true });
    expect(await rpc("consent", approval)).toBeUndefined();
  };
  return { rpc, approve, provider };
}
function stream(provider: any, hook: string, extraParams: any, modelParams?: object) {
  const inner = vi.fn((m, _c, options) => options.onPayload({ model: m.id }, m));
  const wrapped = provider[hook]({ provider: "cloudsigma", modelId: model, modelParams, extraParams, streamFn: inner });
  return (options = {}, overrides = {}) => wrapped(
    { id: model, baseUrl: CLOUDSIGMA_BASE_URL, api: "openai-completions", provider: "cloudsigma", ...overrides },
    {}, { sessionId, apiKey: "test-only", ...options },
  );
}

beforeEach(async () => {
  fetchOffer.mockReset().mockImplementation(async () => reply(row()));
  release.mockClear();
  await setup().rpc("consent", { allow: false });
});

describe.each(["wrapStreamFn", "wrapSimpleCompletionStreamFn"])("%s", hook => {
  it("keeps old preferences free and evaluates Auto separately on each generation", async () => {
    const { provider, approve } = setup();
    let enabled = true;
    const decision = vi.fn(() => enabled);
    const send = stream(provider, hook, { fastMode: decision });
    expect(await send()).not.toHaveProperty("service_tier");
    expect(fetchOffer).not.toHaveBeenCalled();
    await approve();
    const onPayload = vi.fn(async (body) => ({ ...body, tools: [], reasoning_effort: "high" }));
    const result = await send({ onPayload });
    expect(onPayload).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ model, metadata: { session_id: sessionId }, service_tier: "fast",
      tools: [], reasoning_effort: "high" });
    expect(await send()).toHaveProperty("service_tier", "fast");
    enabled = false;
    expect(await send()).not.toHaveProperty("service_tier");
    expect(decision).toHaveBeenCalledTimes(4);
    expect(fetchOffer).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(3);
    expect(fetchOffer.mock.calls[2]![0]).toMatchObject({ url: CLOUDSIGMA_BASE_URL + "/models/" + model,
      maxRedirects: 0, init: { cache: "no-store", headers: { Authorization: "Bearer test-only" } } });
  });

  it("binds approval to the account, session, model and actual endpoint", async () => {
    const { provider, approve, rpc } = setup();
    await approve();
    const send = stream(provider, hook, { fast_mode: true });
    await expect(send({ apiKey: "different" })).rejects.toThrow(/approval/);
    await expect(send({}, { id: "gpt-6-luna" })).rejects.toThrow(/approval/);
    await expect(send({ onPayload: () => ({ model: "gpt-6-luna" }) })).rejects.toThrow(/approval/);
    for (const options of [{ sessionId: undefined }, { sessionId: "unapproved-child" }]) {
      expect(await send(options)).not.toHaveProperty("service_tier");
    }
    for (const overrides of [{ baseUrl: "https://example.invalid" }, { api: "anthropic-messages" },
      { provider: "other" }, { id: model + ":fast" }]) {
      expect(await send({}, overrides)).not.toHaveProperty("service_tier");
    }
    expect(fetchOffer).toHaveBeenCalledOnce();
    await rpc("consent", { allow: false });
    expect(await send()).not.toHaveProperty("service_tier");
  });

  it("honors explicit payloads, rejects conflicting params and never infers from effort", async () => {
    const { provider, approve } = setup();
    await approve();
    const send = stream(provider, hook, { fastMode: true });
    const explicit = { model, service_tier: "default" };
    expect(await send({ onPayload: () => explicit })).toBe(explicit);
    expect(await send({ sessionId: undefined, onPayload: () => explicit })).toBe(explicit);
    await expect(stream(provider, hook, { fast_mode: false, fastMode: true })()).rejects.toThrow(/Conflicting/);
    await expect(stream(provider, hook, { fastMode: true, service_tier: "default" })()).rejects.toThrow(/conflicts/);
    for (const fastMode of [false, "auto", null, undefined, "true", "ultrafast"]) {
      expect(await stream(provider, hook, { fastMode })({ reasoningEffort: "ultra" })).not.toHaveProperty("service_tier");
    }
    expect(fetchOffer).toHaveBeenCalledOnce();
  });

  it("supports explicit per-model opt-in for static seeds and discovered models", async () => {
    const { provider } = setup();
    for (const id of [CLOUDSIGMA_MODEL_CATALOG[0]!.id, "live-model"]) {
      fetchOffer.mockResolvedValueOnce(reply(row(id)));
      const send = stream(provider, hook, undefined, { cloudsigmaFastConsent: "up-to-2x", serviceTier: "priority" });
      expect(await send({}, { id })).toMatchObject({ model: id, service_tier: "priority" });
    }
  });

  it("fails before generation on a revoked, malformed, or unavailable offer", async () => {
    const { provider, approve, rpc } = setup();
    await approve();
    const send = stream(provider, hook, { fastMode: true });
    for (const response of [row("other"), row(model, { ...offer, available: false }), {},
      row(model, { ...offer, field: "arbitrary" }), row(model, { ...offer, price_multiplier: 3 })]) {
      fetchOffer.mockResolvedValueOnce(reply(response));
      await expect(send()).rejects.toThrow(/unavailable/);
    }
    fetchOffer.mockRejectedValueOnce(new Error("sensitive runtime exception"));
    await expect(send()).rejects.toThrow(/CloudSigma Fast is unavailable/);
    fetchOffer.mockImplementationOnce(async () => {
      await rpc("consent", { allow: false });
      return reply(row());
    });
    await expect(send()).rejects.toThrow(/unavailable/);
  });
});

it("keeps Codex priority and Messages speed distinct from Chat offers and capacity", () => {
  const codex = "/v1/codex/responses";
  const messages = "/v1/messages";
  expect(offersFast(row(), model, codex)).toBe(false);
  expect(offersFast(row(model, { ...offer, value: "priority" }, codex), model, codex)).toBe(true);
  expect(offersFast(row(model, offer, messages), model, messages)).toBe(false);
  expect(offersFast(row(model, { ...offer, field: "speed" }, messages), model, messages)).toBe(true);
});

// Simulate the OpenAI transport's two ways of consuming a terminal error.
// Discovery failures are reported on the stream, just like HTTP failures.
describe.each(["wrapStreamFn", "wrapSimpleCompletionStreamFn"])("%s delivery", hook => {
  async function fixture() {
    const { provider, approve } = setup();
    await approve();
    const sends: any[] = [];
    const response = vi.fn();
    const target = { id: model, api: "openai-completions", provider: "cloudsigma", baseUrl: CLOUDSIGMA_BASE_URL };
    const run = async ({ status, stopReason = "error", body = {}, session = sessionId, promised = false,
      modelId = model, content = [] }: {
      status?: number; stopReason?: string; body?: object; session?: string; promised?: boolean;
      modelId?: string; content?: object[];
    } = {}) => {
      const original = { stopReason, content, errorMessage: "connection lost", errorCode: "ECONNRESET",
        usage: { input: 7 }, diagnostics: [{ type: "original" }] };
      const streamFn = (m: any, _: unknown, options: any) => {
        const result = (async () => {
          try {
            sends.push(await options.onPayload({ model: m.id, ...body }, m));
            if (status) await options.onResponse({ status, headers: {} }, m);
          } catch (error) {
            return { ...original, errorMessage: (error as Error).message };
          }
          return original;
        })();
        const source = {
          result: () => result,
          async *[Symbol.asyncIterator]() {
            yield { type: "start" };
            yield { type: "error", reason: stopReason, error: await result };
          },
        };
        return promised ? Promise.resolve(source) : source;
      };
      const wrapped = provider[hook]({ provider: "cloudsigma", modelId, extraParams: { fastMode: true }, streamFn });
      const output = await wrapped({ ...target, id: modelId }, {}, { apiKey: "test-only", sessionId: session, onResponse: response });
      const events = [];
      for await (const event of output) events.push(event);
      expect(events.map(e => e.type)).toEqual(["start", "error"]);
      const result = await output.result();
      expect(events[1].error.errorCode).toEqual(result.errorCode);
      expect(result.usage).toBe(original.usage);
      expect(result.content).toBe(content);
      return { original, result };
    };
    return { sends, run, response };
  }

  it("ends ambiguous Fast attempts before or after headers, without suppressing new calls", async () => {
    const { run, sends, response } = await fixture();
    for (const status of [undefined, 200, 408, 409, 503]) {
      const { result } = await run({ status, promised: status !== undefined,
        content: status === 200 ? [{ type: "text", text: "partial" }] : [] });
      expect(result).toMatchObject({ stopReason: "error", errorCode: "PROVIDER_POST_DISPATCH_AMBIGUITY" });
      expect(result.errorMessage).toContain("uncertain");
    }
    expect(response).toHaveBeenCalledTimes(4);
    expect(sends.map(s => s.service_tier)).toEqual(Array(5).fill("fast"));
  });

  it("uses the final wire selector for explicit Fast, priority and aliases", async () => {
    const { run } = await fixture();
    for (const body of [{ service_tier: "fast" }, { service_tier: "priority" }, { fast_mode: true }, { fastMode: true }]) {
      expect((await run({ body })).result.errorCode).toBe("PROVIDER_POST_DISPATCH_AMBIGUITY");
    }
    expect((await run({ modelId: model + ":fast" })).result.errorCode).toBe("PROVIDER_POST_DISPATCH_AMBIGUITY");
  });

  it.each([
    { service_tier: "FaSt" },
    { service_tier: " PRIORITY " },
    { service_tier: "\u0085Fast\u001c" },
    { model: model + ":fast" },
    { model: model + ":FAST  ", service_tier: " Priority " },
  ])("protects the final Chat body after extra_body overrides %j", async (body) => {
    const { run, sends } = await fixture();
    // No session approval for this child. Only the caller's explicit
    // selector can request Fast, and the guard must leave it unchanged.
    const { result } = await run({ body, session: "separate-child" });
    expect(result.errorCode).toBe("PROVIDER_POST_DISPATCH_AMBIGUITY");
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject(body);
    if (!("service_tier" in body)) expect(sends[0]).not.toHaveProperty("service_tier");
  });

  it("leaves ordinary explicit controls and nested metadata alone", async () => {
    const { run } = await fixture();
    for (const body of [{ service_tier: " Default " }, { service_tier: "ultrafast" },
      { model: model + ":fast-other" }, { metadata: { service_tier: "fast" } }]) {
      const { result, original } = await run({ body, session: "separate-child" });
      expect(result).toBe(original);
    }
  });

  it("retains Standard, child, cancellation and explicit client rejection errors", async () => {
    const { run } = await fixture();
    for (const test of [{ body: { service_tier: "default" } }, { session: "separate-child" },
      { status: 400 }, { status: 401 }, { status: 429 }, { stopReason: "aborted" }]) {
      const { original, result } = await run(test);
      expect(result).toBe(original);
    }
  });

  it("marks a withdrawn offer as a local refusal and leaves the next turn independent", async () => {
    const { run, sends } = await fixture();
    fetchOffer.mockResolvedValueOnce(reply(row(model, { ...offer, available: false })));
    const { result } = await run();
    expect(result).toMatchObject({ errorCode: "cloudsigma_fast_preflight",
      diagnostics: [{ type: "original" }, { type: "provider_refusal", details: { source: "cloudsigma_fast_preflight" } }] });
    expect(result.errorMessage).toContain("unavailable");
    expect(sends).toHaveLength(0);
    await run();
    expect(sends).toHaveLength(1);
  });
});
