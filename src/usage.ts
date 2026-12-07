import { randomUUID } from "node:crypto";

import {
  SessionUsageAccumulator,
  type ModelUsage,
  type SessionUsageUpdate,
} from "acp-extension-core";

import { privateWireContract as contract } from "./manifest.js";

const FALLBACK_MODEL_ID = "minimax-code";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function parseModelConfigValue(value: string): string {
  // MiniMax Code encodes model select values as `m:<provider>:<model>:u` or
  // `m:<provider>:<model>:v:<variant>`. Decode to a readable `<provider>/<model>`
  // key when valid, otherwise preserve the raw string.
  const parts = value.split(":");
  if (
    parts[0] === "m" &&
    parts[1] &&
    parts[2] &&
    (parts[3] === "u" || parts[3] === "v")
  ) {
    try {
      const provider = decodeURIComponent(parts[1]);
      const model = decodeURIComponent(parts[2]);
      const variant =
        parts[3] === "v" && parts[4] !== undefined
          ? decodeURIComponent(parts[4])
          : undefined;
      return variant
        ? `${provider}/${model}#${variant}`
        : `${provider}/${model}`;
    } catch {
      return value;
    }
  }
  return value;
}

function modelIdFromTurnMeta(meta: unknown): string | undefined {
  if (!isRecord(meta)) return undefined;
  const turn = meta[contract.turnMetaKey];
  if (!isRecord(turn)) return undefined;
  const model = turn["model"];
  if (!isRecord(model)) return undefined;
  const providerId =
    typeof model["providerId"] === "string" && model["providerId"].trim()
      ? model["providerId"].trim()
      : undefined;
  const modelId =
    typeof model["modelId"] === "string" && model["modelId"].trim()
      ? model["modelId"].trim()
      : undefined;
  if (!modelId) return undefined;
  const variant =
    typeof model["variant"] === "string" && model["variant"].trim()
      ? model["variant"].trim()
      : undefined;
  const base = providerId ? `${providerId}/${modelId}` : modelId;
  return variant ? `${base}#${variant}` : base;
}

function operationIdFromTurnMeta(meta: unknown): string | undefined {
  if (!isRecord(meta)) return undefined;
  const turn = meta[contract.turnMetaKey];
  if (!isRecord(turn)) return undefined;
  if (typeof turn["runId"] === "string" && turn["runId"].trim()) {
    return turn["runId"].trim();
  }
  if (typeof turn["turnId"] === "string" && turn["turnId"].trim()) {
    return turn["turnId"].trim();
  }
  return undefined;
}

/**
 * Per-session MiniMax Code usage accounting.
 *
 * MiniMax Code reports per-turn disjoint token buckets on `PromptResponse.usage`
 * (`inputTokens`, `outputTokens`, `thoughtTokens`, `cachedReadTokens`,
 * `cachedWriteTokens`) together with the actual serving model in
 * `PromptResponse._meta["minimax-code/turn"].model`, and context occupancy/size
 * on `session/update` (`usage_update`).
 *
 * This tracker maintains one process-local `SessionUsageAccumulator` per
 * admitted ACP session with a never-reused `usageScopeId`, and never fabricates
 * `costUSD`.
 */
export class MiniMaxSessionUsage {
  private accumulator?: SessionUsageAccumulator;
  private modelId = FALLBACK_MODEL_ID;
  private contextWindow?: number;
  private sequence = 0;
  private readonly newId: () => string;

  constructor(
    readonly sessionId: string,
    newId: () => string = randomUUID,
  ) {
    this.newId = newId;
  }

  /** Track the selected ACP `model` config option as fallback attribution. */
  observeConfigOptions(options: unknown): void {
    if (!Array.isArray(options)) return;
    for (const option of options) {
      if (
        !isRecord(option) ||
        (option["id"] !== contract.configOptionIds.model &&
          option["category"] !== "model")
      ) {
        continue;
      }
      const value = option["currentValue"];
      if (typeof value === "string" && value.trim()) {
        this.modelId = parseModelConfigValue(value.trim());
      }
    }
  }

  /** Observe context window capacity from standard ACP `usage_update`. */
  observeUsageUpdate(update: Record<string, unknown>): void {
    const size = positiveNumber(update["size"]);
    if (size !== undefined) {
      this.contextWindow = size;
    }
  }

  /**
   * Account one completed `PromptResponse` into a Core `SessionUsageUpdate`.
   * Returns `undefined` when the response carries no countable token usage.
   */
  recordPromptResponse(result: unknown): SessionUsageUpdate | undefined {
    if (!isRecord(result)) return undefined;
    const rawUsage = result["usage"];
    if (!isRecord(rawUsage)) return undefined;

    const inputTokens = nonNegativeNumber(rawUsage["inputTokens"]);
    const outputTokens = nonNegativeNumber(rawUsage["outputTokens"]);
    if (inputTokens === undefined || outputTokens === undefined) {
      return undefined;
    }

    const cacheReadInputTokens =
      nonNegativeNumber(rawUsage["cachedReadTokens"]) ?? 0;
    const cacheCreationInputTokens = nonNegativeNumber(
      rawUsage["cachedWriteTokens"],
    );
    const reasoningOutputTokens = nonNegativeNumber(rawUsage["thoughtTokens"]);

    const row: ModelUsage = {
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      ...(cacheCreationInputTokens !== undefined
        ? { cacheCreationInputTokens }
        : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    };

    const meta = result["_meta"];
    const modelId = modelIdFromTurnMeta(meta) ?? this.modelId;
    const operationId =
      operationIdFromTurnMeta(meta) ?? `mcode-turn-${++this.sequence}`;

    this.accumulator ??= new SessionUsageAccumulator(this.newId());
    const update = this.accumulator.update(this.sessionId, operationId, {
      [modelId]: row,
    });
    if (!update) return undefined;

    if (this.contextWindow !== undefined) {
      update.usage.contextWindow = this.contextWindow;
    }
    return update;
  }
}
