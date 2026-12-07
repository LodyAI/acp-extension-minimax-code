import { isLodySubagentEvent } from "acp-extension-core";
import { describe, expect, it } from "vitest";

import {
  formatDelegationTranscriptOutput,
  MiniMaxSubagents,
  parseUpstreamDelegationSnapshot,
} from "../src/subagents.js";

describe("MiniMaxSubagents", () => {
  it("emits valid Core subagent events with parent-first ordering and fresh run IDs on reuse", () => {
    let seq = 0;
    const tracker = new MiniMaxSubagents("root-1", {
      newId: () => `run-${++seq}`,
      now: () => 1_760_000_100_000,
    });

    // Grandchild listed BEFORE child in upstream snapshot; parentRunId must still resolve.
    const snap1 = parseUpstreamDelegationSnapshot({
      schemaVersion: 1,
      rootSessionId: "root-1",
      members: [
        {
          sessionId: "grandchild-1",
          parentSessionId: "child-1",
          agentName: "researcher",
          task: "Read files",
          status: "queued",
          createdAtMs: 1_760_000_010_000,
        },
        {
          sessionId: "child-1",
          parentSessionId: "root-1",
          agentName: "planner",
          task: "Plan changes",
          status: "running",
          createdAtMs: 1_760_000_005_000,
        },
      ],
    });
    expect(snap1).toBeDefined();

    const events1 = tracker.reconcileSnapshot(snap1!, true);
    expect(events1).toHaveLength(2);
    for (const ev of events1) expect(isLodySubagentEvent(ev)).toBe(true);

    expect(events1[0]).toMatchObject({
      version: 1,
      sessionId: "root-1",
      runId: "run-1",
      type: "snapshot",
      snapshot: {
        state: "running",
        parentRunId: null,
        name: "planner",
        description: "Plan changes",
        startedAtEpochSeconds: 1_760_000_005,
        support: {
          stream: [],
          progress: false,
          outputRead: "live_tail",
          cancel: true,
        },
      },
    });
    expect(events1[1]).toMatchObject({
      runId: "run-2",
      type: "snapshot",
      snapshot: {
        state: "pending",
        parentRunId: "run-1",
        name: "researcher",
      },
    });
    expect(tracker.resolveNativeTargetSessionId("run-1")).toBe("child-1");
    expect(tracker.resolveNativeTargetSessionId("run-2")).toBe("grandchild-1");

    // Duplicate snapshot emits nothing.
    expect(tracker.reconcileSnapshot(snap1!, true)).toEqual([]);

    // Complete child-1, then reuse native id child-1 for a brand new run -> must get run-3.
    const snap2 = parseUpstreamDelegationSnapshot({
      schemaVersion: 1,
      rootSessionId: "root-1",
      members: [
        {
          sessionId: "child-1",
          parentSessionId: "root-1",
          agentName: "planner",
          task: "Plan changes",
          status: "completed",
          createdAtMs: 1_760_000_005_000,
          updatedAtMs: 1_760_000_020_000,
        },
      ],
    })!;
    const events2 = tracker.reconcileSnapshot(snap2, true);
    expect(events2).toHaveLength(1);
    expect(events2[0]?.runId).toBe("run-1");
    expect(events2[0]?.type === "snapshot" && events2[0].snapshot.state).toBe(
      "completed",
    );

    const snap3 = parseUpstreamDelegationSnapshot({
      schemaVersion: 1,
      rootSessionId: "root-1",
      members: [
        {
          sessionId: "child-1",
          parentSessionId: "root-1",
          agentName: "planner",
          task: "Second pass",
          status: "running",
          createdAtMs: 1_760_000_030_000,
        },
      ],
    })!;
    const events3 = tracker.reconcileSnapshot(snap3, true);
    expect(events3).toHaveLength(1);
    expect(events3[0]?.runId).toBe("run-3");
    expect(tracker.resolveNativeTargetSessionId("run-3")).toBe("child-1");

    // Disconnect marks live runs unknown with disconnected reason.
    const disconnectEvents = tracker.disconnect(true);
    expect(disconnectEvents.length).toBeGreaterThanOrEqual(1);
    for (const ev of disconnectEvents) {
      expect(isLodySubagentEvent(ev)).toBe(true);
      expect(ev.type === "snapshot" && ev.snapshot.state).toBe("unknown");
      expect(ev.type === "snapshot" && ev.snapshot.reason).toEqual({
        code: "disconnected",
      });
    }
  });

  it("projects task list with activeOnly filter and formats transcript tail", () => {
    let seq = 0;
    const tracker = new MiniMaxSubagents("root-1", {
      newId: () => `run-${++seq}`,
      now: () => 1_760_000_100_000,
    });
    const snap = parseUpstreamDelegationSnapshot({
      schemaVersion: 1,
      rootSessionId: "root-1",
      members: [
        {
          sessionId: "c1",
          parentSessionId: "root-1",
          agentName: "coder",
          task: "Fix bug",
          status: "running",
          createdAtMs: 1_760_000_000_000,
        },
        {
          sessionId: "c2",
          parentSessionId: "root-1",
          agentName: "tester",
          task: "Run suite",
          status: "failed",
          errorMessage: "Assertion failed",
          createdAtMs: 1_760_000_000_000,
          updatedAtMs: 1_760_000_050_000,
        },
      ],
    })!;

    expect(tracker.toTaskList(snap, true).tasks).toHaveLength(1);
    const all = tracker.toTaskList(snap, false).tasks;
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({
      taskId: "run-2",
      agentId: "c2",
      status: "failed",
      stopReason: "Assertion failed",
      endedAtEpochSeconds: 1_760_000_050,
    });

    const formatted = formatDelegationTranscriptOutput(
      {
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "line1\nline2\n" },
          },
          { sessionUpdate: "tool_call", title: "bash" },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "line3\nline4" },
          },
        ],
      },
      2,
    );
    expect(formatted).toBe("line3\nline4");
  });
});
