import { describe, expect, it } from "vitest";

import { MiniMaxSessionUsage } from "../src/usage.js";

describe("MiniMaxSessionUsage", () => {
  it("accounts disjoint token buckets per turn with a never-reused usageScopeId and no fabricated costUSD", () => {
    const usage = new MiniMaxSessionUsage("sess-1", () => "scope-uuid-1");
    usage.observeConfigOptions([
      {
        id: "model",
        category: "model",
        currentValue: "m:minimax:MiniMax-M3:u",
      },
    ]);
    usage.observeUsageUpdate({
      sessionUpdate: "usage_update",
      used: 4000,
      size: 200000,
    });

    const first = usage.recordPromptResponse({
      stopReason: "end_turn",
      usage: {
        totalTokens: 1500,
        inputTokens: 1000,
        outputTokens: 300,
        thoughtTokens: 120,
        cachedReadTokens: 150,
        cachedWriteTokens: 50,
      },
      _meta: {
        "minimax-code/turn": {
          runId: "acp_turn-1",
          turnId: "turn-1",
          model: { providerId: "minimax", modelId: "MiniMax-M3" },
          durationMs: 420,
          usageIncomplete: false,
        },
      },
    });

    expect(first).toEqual({
      sessionId: "sess-1",
      usage: {
        inputTokens: 1000,
        outputTokens: 300,
        cacheReadInputTokens: 150,
        cacheCreationInputTokens: 50,
        reasoningOutputTokens: 120,
        webSearchRequests: 0,
        contextWindow: 200000,
      },
      modelUsage: {
        "minimax/MiniMax-M3": {
          inputTokens: 1000,
          outputTokens: 300,
          cacheReadInputTokens: 150,
          cacheCreationInputTokens: 50,
          reasoningOutputTokens: 120,
          webSearchRequests: 0,
        },
      },
      delta: {
        usage: {
          inputTokens: 1000,
          outputTokens: 300,
          cacheReadInputTokens: 150,
          cacheCreationInputTokens: 50,
          reasoningOutputTokens: 120,
          webSearchRequests: 0,
        },
        modelUsage: {
          "minimax/MiniMax-M3": {
            inputTokens: 1000,
            outputTokens: 300,
            cacheReadInputTokens: 150,
            cacheCreationInputTokens: 50,
            reasoningOutputTokens: 120,
            webSearchRequests: 0,
          },
        },
      },
      _meta: { lody: { usageScopeId: "scope-uuid-1" } },
    });
    expect(first?.usage.costUSD).toBeUndefined();

    // Duplicate report for the same runId produces no duplicate accounting.
    const duplicate = usage.recordPromptResponse({
      stopReason: "end_turn",
      usage: {
        totalTokens: 1500,
        inputTokens: 1000,
        outputTokens: 300,
        thoughtTokens: 120,
        cachedReadTokens: 150,
        cachedWriteTokens: 50,
      },
      _meta: {
        "minimax-code/turn": {
          runId: "acp_turn-1",
          turnId: "turn-1",
          model: { providerId: "minimax", modelId: "MiniMax-M3" },
        },
      },
    });
    expect(duplicate).toBeUndefined();

    // Second turn falls back to observed config model when turn meta omits model.
    const second = usage.recordPromptResponse({
      stopReason: "end_turn",
      usage: {
        totalTokens: 500,
        inputTokens: 400,
        outputTokens: 100,
      },
      _meta: {
        "minimax-code/turn": {
          runId: "acp_turn-2",
          turnId: "turn-2",
        },
      },
    });

    expect(second?.modelUsage?.["minimax/MiniMax-M3"]?.inputTokens).toBe(1400);
    expect(second?.modelUsage?.["minimax/MiniMax-M3"]?.outputTokens).toBe(400);
    expect(second?.delta?.usage.inputTokens).toBe(400);
    expect(second?.delta?.usage.outputTokens).toBe(100);
  });

  it("observes 0.8.5 models metadata and contextWindow config option as fallback attribution", () => {
    const usage = new MiniMaxSessionUsage("sess-2", () => "scope-uuid-2");
    usage.observeSessionModels({
      currentModelId: "minimax/MiniMax-M4",
      availableModels: [
        {
          modelId: "minimax/MiniMax-M4",
          name: "MiniMax M4",
          _meta: {
            "minimax-code/model": {
              providerId: "minimax",
              modelId: "MiniMax-M4",
              contextLimit: 204800,
              contextWindowOptions: [204800, 1000000],
            },
          },
        },
      ],
    });
    usage.observeConfigOptions([
      { id: "model", category: "model", currentValue: "minimax/MiniMax-M4" },
      { id: "contextWindow", currentValue: "1000000" },
    ]);

    const update = usage.recordPromptResponse({
      stopReason: "end_turn",
      usage: { totalTokens: 600, inputTokens: 500, outputTokens: 100 },
      _meta: { "minimax-code/turn": { runId: "acp_turn-10", turnId: "t10" } },
    });

    expect(update?.usage.contextWindow).toBe(1000000);
    expect(update?.modelUsage?.["minimax/MiniMax-M4"]?.inputTokens).toBe(500);
  });

  it("ignores responses without countable input/output tokens", () => {
    const usage = new MiniMaxSessionUsage("sess-1");
    expect(
      usage.recordPromptResponse({ stopReason: "end_turn" }),
    ).toBeUndefined();
    expect(
      usage.recordPromptResponse({
        stopReason: "end_turn",
        usage: { inputTokens: 10 },
      }),
    ).toBeUndefined();
  });
});
