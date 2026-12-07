import { describe, expect, it } from "vitest";

import {
  buildUpstreamGoalCall,
  extractPromptGoalControl,
  mapUpstreamGoalSnapshot,
  mapUpstreamGoalStatus,
  parseLodyGoalControlRequest,
} from "../src/goal.js";

describe("goal translation", () => {
  it("maps upstream statuses including budget_limited and usage_limited to Core limited", () => {
    expect(mapUpstreamGoalStatus("active")).toBe("active");
    expect(mapUpstreamGoalStatus("paused")).toBe("paused");
    expect(mapUpstreamGoalStatus("blocked")).toBe("blocked");
    expect(mapUpstreamGoalStatus("complete")).toBe("complete");
    expect(mapUpstreamGoalStatus("budget_limited")).toBe("limited");
    expect(mapUpstreamGoalStatus("usage_limited")).toBe("limited");
    expect(mapUpstreamGoalStatus("invalid")).toBeUndefined();
  });

  it("maps GlobalThreadGoal millisecond timestamps and counters into LodyGoalSnapshot", () => {
    const snapshot = mapUpstreamGoalSnapshot({
      goalId: "g-1",
      sessionId: "s-1",
      objective: "Ship wrapper",
      status: "budget_limited",
      createdAt: 1_760_000_000_500,
      updatedAt: 1_760_000_120_999,
      tokensUsed: 42000,
      turnsUsed: 5,
      timeUsedSeconds: 120,
      tokenBudget: 50000,
      statusReason: "budget_limited(token)",
    });

    expect(snapshot).toEqual({
      objective: "Ship wrapper",
      status: "limited",
      iterations: 5,
      lastReason: "budget_limited(token)",
      createdAtEpochSeconds: 1_760_000_000,
      updatedAtEpochSeconds: 1_760_000_120,
      tokenBudget: 50000,
      tokensUsed: 42000,
      timeUsedSeconds: 120,
    });
  });

  it("parses _lody/session/goal requests and builds upstream mcode/session/goal/* calls", () => {
    expect(
      parseLodyGoalControlRequest({
        sessionId: "s-1",
        action: "set",
        objective: "Finish tests",
      }),
    ).toEqual({
      sessionId: "s-1",
      action: "set",
      objective: "Finish tests",
    });
    expect(
      parseLodyGoalControlRequest({ sessionId: "s-1", action: "set" }),
    ).toBeUndefined();

    expect(buildUpstreamGoalCall("s-1", "set", "Finish tests")).toEqual({
      method: "mcode/session/goal/create",
      params: { sessionId: "s-1", objective: "Finish tests" },
      action: "set",
    });
    expect(buildUpstreamGoalCall("s-1", "pause")).toEqual({
      method: "mcode/session/goal/patch",
      params: { sessionId: "s-1", status: "paused" },
      action: "pause",
    });
    expect(buildUpstreamGoalCall("s-1", "resume")).toEqual({
      method: "mcode/session/goal/patch",
      params: { sessionId: "s-1", status: "active" },
      action: "resume",
    });
    expect(buildUpstreamGoalCall("s-1", "clear")).toEqual({
      method: "mcode/session/goal/clear",
      params: { sessionId: "s-1" },
      action: "clear",
    });
  });

  it("extracts and strips _meta.lody.goalControl from prompt params while preserving unrelated _meta", () => {
    const extracted = extractPromptGoalControl({
      sessionId: "s-1",
      prompt: [{ type: "text", text: "Go" }],
      _meta: {
        custom: true,
        lody: {
          goalControl: {
            version: 1,
            action: "set",
            objective: "Refactor module",
          },
          turnId: "t-1",
        },
      },
    });

    expect(extracted?.control).toEqual({
      version: 1,
      action: "set",
      objective: "Refactor module",
    });
    expect(extracted?.strippedParams).toEqual({
      sessionId: "s-1",
      prompt: [{ type: "text", text: "Go" }],
      _meta: {
        custom: true,
        lody: { turnId: "t-1" },
      },
    });
  });
});
