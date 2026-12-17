// CloudSigma event replay retains recent sequenced agent events so reconnecting clients can recover missed frames.
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";

export const EVENT_REPLAY_METHOD = "events.replay";
const EVENT_REPLAY_SERVICE_ID = "cloudsigma-event-replay";
const DEFAULT_MAX_EVENTS = 2000;
const DEFAULT_TTL_MS = 120_000;
const DEFAULT_MAX_RUNS = 256;
const DEFAULT_REPLAY_EVENTS = 200;
const MAX_REPLAY_EVENTS = 500;
const MAX_CURSORS = 512;
const IDENTITY_LIMIT = 200;

type AgentEventListener = (event: unknown) => void;
type AgentEventSubscriber = (listener: AgentEventListener) => () => void;

/**
 * One replayed Gateway `agent` frame. `seq` is the agent event's per-run
 * sequence, not a connection-wide frame sequence; `data` is the wire payload.
 */
export type ReplayedAgentEvent = {
  seq: number;
  stream: "agent";
  ts: number;
  runId: string;
  sessionKey: string;
  data: Record<string, unknown>;
};

export type EventReplayResult = {
  events: ReplayedAgentEvent[];
  truncated: boolean;
  oldestSeq: number;
  truncatedRunIds: string[];
};

export type AgentEventReplayBufferOptions = {
  maxEvents?: number;
  ttlMs?: number;
  maxRuns?: number;
  now?: () => number;
};

type BufferEntry = { event: ReplayedAgentEvent; bufferedAt: number };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function boundedIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= IDENTITY_LIMIT ? trimmed : undefined;
}

function sequence(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseCursors(value: unknown): Map<string, number> | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const cursors = new Map<string, number>();
  for (const [rawRunId, rawSeq] of Object.entries(record)) {
    if (cursors.size >= MAX_CURSORS) break;
    const runId = boundedIdentity(rawRunId);
    const seq = sequence(rawSeq);
    if (runId && seq !== undefined) cursors.set(runId, seq);
  }
  return cursors;
}

/**
 * Bounded, time-limited buffer of control-UI-visible agent events. Events are
 * kept in emission order and selected per run, because OpenClaw sequences
 * agent events per run rather than per connection.
 */
export class AgentEventReplayBuffer {
  private readonly entries: BufferEntry[] = [];
  private readonly lastSeqByRun = new Map<string, number>();
  private readonly assistantTextByRun = new Map<string, { itemId?: string; text: string }>();
  private readonly maxEvents: number;
  private readonly ttlMs: number;
  private readonly maxRuns: number;
  private readonly now: () => number;

  constructor(options: AgentEventReplayBufferOptions = {}) {
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxRuns = options.maxRuns ?? DEFAULT_MAX_RUNS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.length;
  }

  record(raw: unknown): void {
    const event = asRecord(raw);
    if (!event) return;
    const runId = boundedIdentity(event.runId);
    const seq = sequence(event.seq);
    const stream = typeof event.stream === "string" ? event.stream : undefined;
    // OpenClaw publishes hidden runs without a session key. Never retain them,
    // so replay cannot reveal anything live delivery would not have shown.
    const sessionKey = boundedIdentity(event.sessionKey);
    let data = asRecord(event.data);
    if (!runId || seq === undefined || !stream || !sessionKey || !data) return;
    if (stream === "assistant") data = this.projectAssistantText(runId, data);
    const ts = typeof event.ts === "number" && Number.isFinite(event.ts) ? event.ts : this.now();
    const payload: Record<string, unknown> = { runId, seq, stream, ts, data, sessionKey };
    const sessionId = boundedIdentity(event.sessionId);
    const agentId = boundedIdentity(event.agentId);
    if (sessionId) payload.sessionId = sessionId;
    if (agentId) payload.agentId = agentId;

    this.touchRun(runId, seq);
    this.entries.push({ event: { seq, stream: "agent", ts, runId, sessionKey, data: payload }, bufferedAt: this.now() });
    if (stream === "lifecycle" && (data.phase === "end" || data.phase === "error")) {
      this.assistantTextByRun.delete(runId);
    }
    this.prune();
  }

  replay(rawParams: unknown): EventReplayResult {
    this.prune();
    const params = asRecord(rawParams) ?? {};
    const cursors = parseCursors(params.cursors);
    if (!cursors) {
      // Legacy clients send one connection-wide checkpoint, which cannot be
      // mapped onto per-run agent sequences. Ask them to reconcile instead.
      const lastEventSeq = sequence(params.lastEventSeq) ?? 0;
      return { events: [], truncated: true, oldestSeq: lastEventSeq + 1, truncatedRunIds: [] };
    }
    const limit = Math.min(Math.max(sequence(params.maxEvents) ?? DEFAULT_REPLAY_EVENTS, 1), MAX_REPLAY_EVENTS);
    const sessionKey = boundedIdentity(params.sessionKey);

    const earliestRetained = new Map<string, number>();
    const events: ReplayedAgentEvent[] = [];
    let overflow = false;
    for (const { event } of this.entries) {
      if (sessionKey && event.sessionKey !== sessionKey) continue;
      if (!earliestRetained.has(event.runId)) earliestRetained.set(event.runId, event.seq);
      if (event.seq <= (cursors.get(event.runId) ?? 0)) continue;
      if (events.length >= limit) {
        overflow = true;
        continue;
      }
      events.push(event);
    }

    const truncatedRunIds = new Set<string>();
    for (const [runId, first] of earliestRetained) {
      if (first > (cursors.get(runId) ?? 0) + 1) truncatedRunIds.add(runId);
    }
    for (const [runId, cursor] of cursors) {
      if (earliestRetained.has(runId)) continue;
      const last = this.lastSeqByRun.get(runId);
      if (last !== undefined && last > cursor) truncatedRunIds.add(runId);
    }

    return {
      events,
      truncated: overflow || truncatedRunIds.size > 0,
      oldestSeq: events[0]?.seq ?? 0,
      truncatedRunIds: [...truncatedRunIds],
    };
  }

  clear(): void {
    this.entries.length = 0;
    this.lastSeqByRun.clear();
    this.assistantTextByRun.clear();
  }

  // Mirror the Gateway's wire projection so replayed assistant frames carry
  // the accumulated text a live client would have received.
  private projectAssistantText(runId: string, data: Record<string, unknown>): Record<string, unknown> {
    const text = typeof data.text === "string" ? data.text : undefined;
    const delta = typeof data.delta === "string" ? data.delta : undefined;
    if (text === undefined && delta === undefined) return data;
    const itemId = typeof data.itemId === "string" && data.itemId ? data.itemId : undefined;
    const previous = this.assistantTextByRun.get(runId);
    const next = text ?? (data.replace === true || previous?.itemId !== itemId ? "" : previous?.text ?? "") + (delta ?? "");
    this.assistantTextByRun.set(runId, { itemId, text: next });
    return text === undefined ? { ...data, text: next } : data;
  }

  private touchRun(runId: string, seq: number): void {
    const previous = this.lastSeqByRun.get(runId);
    this.lastSeqByRun.delete(runId);
    this.lastSeqByRun.set(runId, Math.max(previous ?? 0, seq));
    while (this.lastSeqByRun.size > this.maxRuns) {
      const oldest = this.lastSeqByRun.keys().next().value;
      if (oldest === undefined) break;
      this.lastSeqByRun.delete(oldest);
      this.assistantTextByRun.delete(oldest);
    }
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    let expired = 0;
    while (expired < this.entries.length && this.entries[expired]!.bufferedAt < cutoff) expired += 1;
    const excess = this.entries.length - expired - this.maxEvents;
    const drop = expired + Math.max(0, excess);
    if (drop > 0) this.entries.splice(0, drop);
  }
}

/**
 * Registers the `events.replay` Gateway method and a service that owns the
 * agent event subscription, so shutdown always releases the listener.
 */
export function registerEventReplay(
  api: OpenClawPluginApi,
  options: { subscribe?: AgentEventSubscriber; buffer?: AgentEventReplayBuffer } = {},
): AgentEventReplayBuffer | undefined {
  if (typeof api.registerGatewayMethod !== "function" || typeof api.registerService !== "function") {
    return undefined;
  }
  const buffer = options.buffer ?? new AgentEventReplayBuffer();
  const subscribe: AgentEventSubscriber = options.subscribe ?? onAgentEvent;
  let unsubscribe: (() => void) | undefined;

  api.registerService({
    id: EVENT_REPLAY_SERVICE_ID,
    start() {
      unsubscribe?.();
      unsubscribe = subscribe((event) => buffer.record(event));
    },
    stop() {
      unsubscribe?.();
      unsubscribe = undefined;
      buffer.clear();
    },
  });

  api.registerGatewayMethod(
    EVENT_REPLAY_METHOD,
    async ({ params, respond }) => {
      respond(true, buffer.replay(params));
    },
    { scope: "operator.read" },
  );
  return buffer;
}
