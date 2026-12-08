import type {
  LodyGoalAction,
  LodyGoalCapability,
  LodyGoalControlRequest,
  LodyGoalControlResponse,
  LodyGoalPromptControl,
  LodyGoalSnapshot,
  LodyGoalStatus,
} from "acp-extension-core";

import { privateWireContract as contract } from "./manifest.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Convert MiniMax Code millisecond timestamps to Core epoch seconds.
 * Values already in epoch-seconds range (< 1e11) are preserved directly.
 */
function toEpochSeconds(value: unknown): number | undefined {
  const n = nonNegativeNumber(value);
  if (n === undefined) return undefined;
  return n >= 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

export function mapUpstreamGoalStatus(
  status: unknown,
): LodyGoalStatus | undefined {
  if (
    status === "active" ||
    status === "paused" ||
    status === "blocked" ||
    status === "complete"
  ) {
    return status;
  }
  if (status === "budget_limited" || status === "usage_limited") {
    return "limited";
  }
  return undefined;
}

export function mapUpstreamGoalSnapshot(raw: unknown): LodyGoalSnapshot | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) return null;
  const objective = raw["objective"];
  const status = mapUpstreamGoalStatus(raw["status"]);
  if (typeof objective !== "string" || !status) return null;

  const iterations = nonNegativeNumber(raw["turnsUsed"]);
  const lastReason =
    typeof raw["statusReason"] === "string" || raw["statusReason"] === null
      ? raw["statusReason"]
      : undefined;
  const createdAtEpochSeconds = toEpochSeconds(raw["createdAt"]);
  const updatedAtEpochSeconds = toEpochSeconds(raw["updatedAt"]);
  const tokenBudget =
    raw["tokenBudget"] === null ? null : nonNegativeNumber(raw["tokenBudget"]);
  const tokensUsed = nonNegativeNumber(raw["tokensUsed"]);
  const timeUsedSeconds = nonNegativeNumber(raw["timeUsedSeconds"]);

  return {
    objective,
    status,
    ...(iterations !== undefined ? { iterations } : {}),
    ...(lastReason !== undefined ? { lastReason } : {}),
    ...(createdAtEpochSeconds !== undefined ? { createdAtEpochSeconds } : {}),
    ...(updatedAtEpochSeconds !== undefined ? { updatedAtEpochSeconds } : {}),
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
  };
}

export function buildGoalCapability(): LodyGoalCapability {
  return {
    version: 1,
    actions: ["set", "pause", "resume", "clear"],
    controlActions: ["pause", "clear"],
    promptActions: ["set", "pause", "resume", "clear"],
  };
}

export function buildGoalSessionInfoUpdate(
  sessionId: string,
  goal: LodyGoalSnapshot | null,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "session_info_update",
        _meta: {
          lody: {
            goal,
          },
        },
      },
    },
  };
}

export function parseLodyGoalControlRequest(
  params: unknown,
): LodyGoalControlRequest | undefined {
  if (!isRecord(params)) return undefined;
  const sessionId = params["sessionId"];
  const action = params["action"];
  if (typeof sessionId !== "string" || !sessionId.trim()) return undefined;
  if (action === "set") {
    const objective = params["objective"];
    if (typeof objective !== "string" || !objective.trim()) return undefined;
    return { sessionId: sessionId.trim(), action: "set", objective };
  }
  if (action === "pause" || action === "resume" || action === "clear") {
    return { sessionId: sessionId.trim(), action };
  }
  return undefined;
}

export function extractPromptGoalControl(params: Record<string, unknown>):
  | {
      readonly control: LodyGoalPromptControl;
      readonly strippedParams: Record<string, unknown>;
    }
  | undefined {
  const meta = params["_meta"];
  if (!isRecord(meta)) return undefined;
  const lody = isRecord(meta["lody"]) ? meta["lody"] : undefined;
  const raw = meta["ai.lody/goal_control"] ?? lody?.["goalControl"];
  if (!isRecord(raw) || raw["version"] !== 1) return undefined;

  const action = raw["action"];
  let control: LodyGoalPromptControl | undefined;
  if (action === "set") {
    const objective = raw["objective"];
    if (typeof objective !== "string" || !objective.trim()) return undefined;
    control = { version: 1, action: "set", objective };
  } else if (action === "pause" || action === "resume" || action === "clear") {
    control = { version: 1, action };
  }
  if (!control) return undefined;

  const nextMeta = { ...meta };
  delete nextMeta["ai.lody/goal_control"];
  if (lody) {
    const nextLody = { ...lody };
    delete nextLody["goalControl"];
    if (Object.keys(nextLody).length > 0) {
      nextMeta["lody"] = nextLody;
    } else {
      delete nextMeta["lody"];
    }
  }
  const strippedParams = { ...params };
  if (Object.keys(nextMeta).length > 0) {
    strippedParams["_meta"] = nextMeta;
  } else {
    delete strippedParams["_meta"];
  }
  return { control, strippedParams };
}

export interface UpstreamGoalCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly action: LodyGoalAction;
}

export function buildUpstreamGoalCall(
  sessionId: string,
  action: LodyGoalAction,
  objective?: string,
): UpstreamGoalCall {
  if (action === "set") {
    return {
      method: contract.goalCreateMethod,
      params: { sessionId, objective: objective ?? "" },
      action,
    };
  }
  if (action === "pause") {
    return {
      method: contract.goalPatchMethod,
      params: { sessionId, status: "paused" },
      action,
    };
  }
  if (action === "resume") {
    return {
      method: contract.goalPatchMethod,
      params: { sessionId, status: "active" },
      action,
    };
  }
  return {
    method: contract.goalClearMethod,
    params: { sessionId },
    action,
  };
}

export function mapUpstreamGoalResponse(
  action: LodyGoalAction,
  result: unknown,
): LodyGoalControlResponse {
  if (action === "clear") {
    return { goal: null };
  }
  const rawGoal = isRecord(result) ? result["goal"] : undefined;
  return { goal: mapUpstreamGoalSnapshot(rawGoal) };
}
