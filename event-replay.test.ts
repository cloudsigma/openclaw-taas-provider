// CloudSigma event replay tests cover buffering, per-run cursors and service lifecycle.
import { describe, expect, it, vi } from "vitest";
import { AgentEventReplayBuffer, EVENT_REPLAY_METHOD, registerEventReplay } from "./event-replay.js";

const SESSION = "agent:main:main";

function agentEvent(runId: string, seq: number, stream = "tool", data: Record<string, unknown> = {}, sessionKey: string | undefined = SESSION) {
  return { runId, seq, stream, ts: 1_000 + seq, sessionKey, data };
}

describe("AgentEventReplayBuffer", () => {
  it("replays events after each run cursor in emission order", () => {
    const buffer = new AgentEventReplayBuffer();
    buffer.record(agentEvent("run-a", 1));
    buffer.record(agentEvent("run-b", 1));
    buffer.record(agentEvent("run-a", 2));
    buffer.record(agentEvent("run-b", 2));

    const result = buffer.replay({ cursors: { "run-a": 1, "run-b": 0 } });

    expect(result.truncated).toBe(false);
    expect(result.events.map((event) => [event.runId, event.seq])).toEqual([
      ["run-b", 1],
      ["run-a", 2],
      ["run-b", 2],
    ]);
    expect(result.events[0]).toMatchObject({
      stream: "agent",
      sessionKey: SESSION,
      data: { runId: "run-b", seq: 1, stream: "tool", sessionKey: SESSION },
    });
  });

  it("never retains events without a session key", () => {
    const buffer = new AgentEventReplayBuffer();
    // Build the event inline: passing undefined to agentEvent would apply the default session key.
    buffer.record({ runId: "hidden", seq: 1, stream: "tool", ts: 1_001, data: {} });
    expect(buffer.size).toBe(0);
    expect(buffer.replay({ cursors: {} }).events).toEqual([]);
  });

  it("filters by session key when requested", () => {
    const buffer = new AgentEventReplayBuffer();
    buffer.record(agentEvent("run-a", 1));
    buffer.record(agentEvent("run-b", 1, "tool", {}, "agent:other:main"));
    const result = buffer.replay({ cursors: {}, sessionKey: "agent:other:main" });
    expect(result.events.map((event) => event.runId)).toEqual(["run-b"]);
  });

  it("asks legacy single-checkpoint clients to reconcile", () => {
    const buffer = new AgentEventReplayBuffer();
    buffer.record(agentEvent("run-a", 1));
    expect(buffer.replay({ lastEventSeq: 41, maxEvents: 200 })).toEqual({
      events: [],
      truncated: true,
      oldestSeq: 42,
      truncatedRunIds: [],
    });
  });

  it("reports truncation when a run's earliest retained event is past the cursor", () => {
    const buffer = new AgentEventReplayBuffer({ maxEvents: 2 });
    for (let seq = 1; seq <= 4; seq += 1) buffer.record(agentEvent("run-a", seq));
    const result = buffer.replay({ cursors: { "run-a": 1 } });
    expect(result.events.map((event) => event.seq)).toEqual([3, 4]);
    expect(result.truncated).toBe(true);
    expect(result.truncatedRunIds).toEqual(["run-a"]);
  });

  it("reports truncation for a known run whose events have all expired", () => {
    let now = 0;
    const buffer = new AgentEventReplayBuffer({ ttlMs: 100, now: () => now });
    buffer.record(agentEvent("run-a", 1));
    buffer.record(agentEvent("run-a", 2));
    now = 500;
    const result = buffer.replay({ cursors: { "run-a": 1 } });
    expect(result.events).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(result.truncatedRunIds).toEqual(["run-a"]);
  });

  it("does not report truncation for a caught-up run", () => {
    const buffer = new AgentEventReplayBuffer();
    buffer.record(agentEvent("run-a", 1));
    buffer.record(agentEvent("run-a", 2));
    expect(buffer.replay({ cursors: { "run-a": 2 } })).toMatchObject({ events: [], truncated: false });
  });

  it("bounds replay size and flags the overflow", () => {
    const buffer = new AgentEventReplayBuffer();
    for (let seq = 1; seq <= 5; seq += 1) buffer.record(agentEvent("run-a", seq));
    const result = buffer.replay({ cursors: { "run-a": 0 }, maxEvents: 2 });
    expect(result.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(result.truncated).toBe(true);
  });

  it("projects assistant deltas into accumulated text like live delivery", () => {
    const buffer = new AgentEventReplayBuffer();
    buffer.record(agentEvent("run-a", 1, "assistant", { itemId: "i1", delta: "Hel" }));
    buffer.record(agentEvent("run-a", 2, "assistant", { itemId: "i1", delta: "lo" }));
    buffer.record(agentEvent("run-a", 3, "assistant", { itemId: "i2", delta: "New" }));
    const texts = buffer.replay({ cursors: {} }).events.map((event) => (event.data.data as { text?: string }).text);
    expect(texts).toEqual(["Hel", "Hello", "New"]);
  });
});

describe("registerEventReplay", () => {
  function fakeApi() {
    const methods = new Map<string, (opts: unknown) => Promise<void>>();
    const services: Array<{ id: string; start: () => void; stop?: () => void }> = [];
    return {
      methods,
      services,
      api: {
        registerGatewayMethod(name: string, handler: (opts: unknown) => Promise<void>) {
          methods.set(name, handler);
        },
        registerService(service: { id: string; start: () => void; stop?: () => void }) {
          services.push(service);
        },
      },
    };
  }

  it("subscribes on start, serves replay, and releases the listener on stop", async () => {
    const { api, methods, services } = fakeApi();
    let listener: ((event: unknown) => void) | undefined;
    const unsubscribe = vi.fn(() => { listener = undefined; });
    const subscribe = vi.fn((next: (event: unknown) => void) => { listener = next; return unsubscribe; });

    registerEventReplay(api as never, { subscribe });
    expect(services).toHaveLength(1);
    expect(subscribe).not.toHaveBeenCalled();

    services[0]!.start();
    listener?.(agentEvent("run-a", 1));

    const respond = vi.fn();
    await methods.get(EVENT_REPLAY_METHOD)!({ params: { cursors: {} }, respond });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({
      events: [expect.objectContaining({ runId: "run-a", seq: 1 })],
      truncated: false,
    }));

    services[0]!.stop?.();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(listener).toBeUndefined();
  });

  it("is a no-op on hosts without service registration", () => {
    expect(registerEventReplay({ registerGatewayMethod() {} } as never)).toBeUndefined();
  });
});
