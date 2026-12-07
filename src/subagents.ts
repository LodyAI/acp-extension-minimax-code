import { randomUUID } from "node:crypto";

import {
  LodySubagentEmitter,
  type LodySubagentEvent,
  type LodySubagentSnapshot,
  type LodySubagentState,
  type LodySubagentSupport,
  type LodySubagentTask,
  type LodySubagentsListResponse,
} from "acp-extension-core";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function toEpochSeconds(ms: unknown): number | undefined {
  const value = nonNegativeNumber(ms);
  if (value === undefined) return undefined;
  return value >= 1e11 ? Math.floor(value / 1000) : Math.floor(value);
}

export interface UpstreamDelegatedAgent {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly agentName?: string;
  readonly task?: string;
  readonly status: string;
  readonly waitingReason?: string;
  readonly createdAtMs?: number;
  readonly updatedAtMs?: number;
  readonly errorMessage?: string;
}

export interface UpstreamDelegationSnapshot {
  readonly schemaVersion: 1;
  readonly rootSessionId: string;
  readonly members: readonly UpstreamDelegatedAgent[];
}

export function parseUpstreamDelegationSnapshot(
  raw: unknown,
): UpstreamDelegationSnapshot | undefined {
  if (!isRecord(raw)) return undefined;
  const rootSessionId = raw["rootSessionId"];
  const membersRaw = raw["members"];
  if (typeof rootSessionId !== "string" || !rootSessionId.trim()) {
    return undefined;
  }
  if (!Array.isArray(membersRaw)) return undefined;

  const members: UpstreamDelegatedAgent[] = [];
  for (const entry of membersRaw) {
    if (!isRecord(entry)) continue;
    const sessionId = entry["sessionId"];
    const parentSessionId = entry["parentSessionId"];
    const status = entry["status"];
    if (
      typeof sessionId !== "string" ||
      !sessionId.trim() ||
      typeof parentSessionId !== "string" ||
      !parentSessionId.trim() ||
      typeof status !== "string"
    ) {
      continue;
    }
    members.push({
      sessionId,
      parentSessionId,
      ...(typeof entry["agentName"] === "string" && entry["agentName"].trim()
        ? { agentName: entry["agentName"].trim() }
        : {}),
      ...(typeof entry["task"] === "string" && entry["task"].trim()
        ? { task: entry["task"].trim() }
        : {}),
      status,
      ...(typeof entry["waitingReason"] === "string"
        ? { waitingReason: entry["waitingReason"] }
        : {}),
      ...(nonNegativeNumber(entry["createdAtMs"]) !== undefined
        ? { createdAtMs: entry["createdAtMs"] as number }
        : {}),
      ...(nonNegativeNumber(entry["updatedAtMs"]) !== undefined
        ? { updatedAtMs: entry["updatedAtMs"] as number }
        : {}),
      ...(typeof entry["errorMessage"] === "string" &&
      entry["errorMessage"].trim()
        ? { errorMessage: entry["errorMessage"].trim() }
        : {}),
    });
  }
  return {
    schemaVersion: 1,
    rootSessionId,
    members,
  };
}

const DELEGATION_SUPPORT: LodySubagentSupport = {
  stream: [],
  progress: false,
  outputRead: "live_tail",
  cancel: true,
};

function mapDelegatedState(status: string): LodySubagentState {
  switch (status) {
    case "queued":
      return "pending";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
      return "cancelled";
    default:
      return "unknown";
  }
}

function mapTaskStatus(status: string): LodySubagentTask["status"] {
  switch (status) {
    case "queued":
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
      return "killed";
    default:
      return "lost";
  }
}

function isLiveState(state: LodySubagentState): boolean {
  return state === "pending" || state === "running";
}

function snapshotSignature(snapshot: LodySubagentSnapshot): string {
  return JSON.stringify(snapshot);
}

/**
 * Per-root-session subagent tracker bridging MiniMax Code's delegation tree
 * (`mcode/session/delegation_update` and `mcode/session/delegation/*`) to
 * Core `LodySubagentEmitter` (`_lody/subagents/event`) and `_lody/subagents/*`.
 */
export class MiniMaxSubagents {
  private readonly emitter: LodySubagentEmitter;
  private readonly queuedEvents: LodySubagentEvent[] = [];
  private readonly runIdToNative = new Map<string, string>();
  private readonly lastSignatures = new Map<string, string>();
  private readonly now: () => number;

  constructor(
    readonly sessionId: string,
    opts: { newId?: () => string; now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.emitter = new LodySubagentEmitter(
      sessionId,
      (event) => {
        this.queuedEvents.push(event);
      },
      opts.newId ?? randomUUID,
    );
  }

  /**
   * Reconcile one upstream `TuiDelegationSnapshot` into serialized Core
   * `_lody/subagents/event` snapshots.
   *
   * Native delegated session IDs never become run IDs: each live execution
   * receives an adapter-owned run ID, and if a native ID transitions to a new
   * live run after terminating, `LodySubagentEmitter.start()` assigns a fresh
   * run ID.
   */
  reconcileSnapshot(
    snapshot: UpstreamDelegationSnapshot,
    emitEvents: boolean,
  ): LodySubagentEvent[] {
    this.queuedEvents.length = 0;

    // Order members parent-first when possible so parentRunId resolves cleanly.
    const ordered = this.orderAncestorsFirst(snapshot);
    for (const member of ordered) {
      const state = mapDelegatedState(member.status);
      const parentRunId =
        member.parentSessionId === snapshot.rootSessionId
          ? null
          : (this.emitter.get(member.parentSessionId)?.runId ?? null);

      const startedAtEpochSeconds = toEpochSeconds(member.createdAtMs);
      const endedAtEpochSeconds = !isLiveState(state)
        ? (toEpochSeconds(member.updatedAtMs) ?? Math.floor(this.now() / 1000))
        : undefined;

      const reason: LodySubagentSnapshot["reason"] =
        state === "failed"
          ? {
              code: "error",
              ...(member.errorMessage ? { message: member.errorMessage } : {}),
            }
          : state === "cancelled"
            ? { code: "cancelled" }
            : state === "unknown"
              ? { code: "lost" }
              : undefined;

      const coreSnapshot: LodySubagentSnapshot = {
        state,
        parentRunId,
        ...(member.agentName ? { name: member.agentName } : {}),
        ...(member.task ? { description: member.task } : {}),
        ...(startedAtEpochSeconds !== undefined
          ? { startedAtEpochSeconds }
          : {}),
        ...(endedAtEpochSeconds !== undefined ? { endedAtEpochSeconds } : {}),
        ...(reason ? { reason } : {}),
        support: { ...DELEGATION_SUPPORT },
      };

      const existing = this.emitter.get(member.sessionId);
      const sig = snapshotSignature(coreSnapshot);

      if (!existing) {
        void this.emitter.start(member.sessionId, coreSnapshot);
        const created = this.emitter.get(member.sessionId);
        if (created) {
          this.runIdToNative.set(created.runId, member.sessionId);
        }
        this.lastSignatures.set(member.sessionId, sig);
        continue;
      }

      const previouslyLive = this.emitter.live(member.sessionId);
      if (!previouslyLive && isLiveState(state)) {
        // Reused native session ID after a terminal state starts a fresh run.
        void this.emitter.start(member.sessionId, coreSnapshot);
        const restarted = this.emitter.get(member.sessionId);
        if (restarted) {
          this.runIdToNative.set(restarted.runId, member.sessionId);
        }
        this.lastSignatures.set(member.sessionId, sig);
        continue;
      }

      if (previouslyLive && this.lastSignatures.get(member.sessionId) !== sig) {
        void this.emitter.snapshot(member.sessionId, coreSnapshot);
        this.lastSignatures.set(member.sessionId, sig);
      }
    }

    const out = emitEvents ? [...this.queuedEvents] : [];
    this.queuedEvents.length = 0;
    return out;
  }

  /** Convert an upstream snapshot into `_lody/subagents/list` response tasks. */
  toTaskList(
    snapshot: UpstreamDelegationSnapshot,
    activeOnly = false,
  ): LodySubagentsListResponse {
    // Ensure run IDs are mapped for every member without emitting events.
    this.reconcileSnapshot(snapshot, false);

    const tasks: LodySubagentTask[] = [];
    for (const member of snapshot.members) {
      const status = mapTaskStatus(member.status);
      if (activeOnly && status !== "running") continue;
      const runId =
        this.emitter.get(member.sessionId)?.runId ?? member.sessionId;
      const startedAtEpochSeconds =
        toEpochSeconds(member.createdAtMs) ?? Math.floor(this.now() / 1000);
      const endedAtEpochSeconds =
        status === "running"
          ? null
          : (toEpochSeconds(member.updatedAtMs) ??
            Math.floor(this.now() / 1000));
      tasks.push({
        taskId: runId,
        description: member.task ?? member.agentName ?? member.sessionId,
        status,
        agentId: member.sessionId,
        ...(member.agentName ? { subagentType: member.agentName } : {}),
        startedAtEpochSeconds,
        endedAtEpochSeconds,
        ...(member.errorMessage ? { stopReason: member.errorMessage } : {}),
      });
    }
    return { tasks };
  }

  /** Resolve a Core `taskId` (adapter runId or native sessionId) to native targetSessionId. */
  resolveNativeTargetSessionId(taskId: string): string {
    return this.runIdToNative.get(taskId) ?? taskId;
  }

  /** Mark any still-live subagent runs as disconnected when the runtime exits. */
  disconnect(emitEvents: boolean): LodySubagentEvent[] {
    this.queuedEvents.length = 0;
    void this.emitter.disconnect();
    const out = emitEvents ? [...this.queuedEvents] : [];
    this.queuedEvents.length = 0;
    return out;
  }

  private orderAncestorsFirst(
    snapshot: UpstreamDelegationSnapshot,
  ): UpstreamDelegatedAgent[] {
    const byId = new Map(snapshot.members.map((m) => [m.sessionId, m]));
    const visited = new Set<string>();
    const ordered: UpstreamDelegatedAgent[] = [];

    const visit = (member: UpstreamDelegatedAgent, stack: Set<string>) => {
      if (visited.has(member.sessionId)) return;
      if (stack.has(member.sessionId)) return;
      stack.add(member.sessionId);
      const parent = byId.get(member.parentSessionId);
      if (parent && !visited.has(parent.sessionId)) {
        visit(parent, stack);
      }
      stack.delete(member.sessionId);
      visited.add(member.sessionId);
      ordered.push(member);
    };

    for (const member of snapshot.members) {
      visit(member, new Set());
    }
    return ordered;
  }
}

/**
 * Format upstream `mcode/session/delegation/transcript` ACP updates into a plain
 * transcript string for `_lody/subagents/output`, honoring optional `tail`
 * (last N lines).
 */
export function formatDelegationTranscriptOutput(
  result: unknown,
  tail?: number,
): string {
  if (!isRecord(result) || !Array.isArray(result["updates"])) return "";
  const chunks: string[] = [];
  for (const update of result["updates"]) {
    if (!isRecord(update)) continue;
    const kind = update["sessionUpdate"];
    if (
      (kind === "agent_message_chunk" || kind === "user_message_chunk") &&
      isRecord(update["content"]) &&
      update["content"]["type"] === "text" &&
      typeof update["content"]["text"] === "string"
    ) {
      chunks.push(update["content"]["text"]);
    } else if (kind === "tool_call" && typeof update["title"] === "string") {
      chunks.push(`\n[tool: ${update["title"]}]\n`);
    }
  }
  const full = chunks.join("").trim();
  if (!full || tail === undefined || !Number.isInteger(tail) || tail <= 0) {
    return full;
  }
  const lines = full.split(/\r?\n/u);
  return lines.slice(-tail).join("\n");
}
