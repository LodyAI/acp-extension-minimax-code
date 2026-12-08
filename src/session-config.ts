import type { LodySessionConfig } from "acp-extension-core";

import { privateWireContract as contract } from "./manifest.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface PlannedConfigMutation {
  readonly kind: "mode" | "model" | "configOption";
  readonly id: string;
  readonly value: string;
}

/**
 * Extract `_meta.lody.sessionConfig` (or V2-style `_meta["ai.lody/session_config"]`)
 * from a `session/new|load|resume|fork` request.
 */
export function extractLodySessionConfig(
  params: unknown,
): LodySessionConfig | undefined {
  if (!isRecord(params)) return undefined;
  const meta = params["_meta"];
  if (!isRecord(meta)) return undefined;
  const rawV2 = meta["ai.lody/session_config"];
  const rawLegacy = isRecord(meta["lody"])
    ? meta["lody"]["sessionConfig"]
    : undefined;
  const raw = rawV2 ?? rawLegacy;
  if (!isRecord(raw) || raw["version"] !== 1) return undefined;

  const modelId =
    typeof raw["modelId"] === "string" && raw["modelId"].trim()
      ? raw["modelId"].trim()
      : undefined;
  const rawValues = raw["configOptionValues"];
  const configOptionValues: Record<string, string | boolean> = {};
  if (isRecord(rawValues)) {
    for (const [key, value] of Object.entries(rawValues)) {
      if (typeof value === "string" || typeof value === "boolean") {
        configOptionValues[key] = value;
      }
    }
  }
  if (!modelId && Object.keys(configOptionValues).length === 0) {
    return undefined;
  }
  return {
    version: 1,
    ...(modelId ? { modelId } : {}),
    configOptionValues,
  };
}

function currentConfigOptionMap(
  configOptions: unknown,
): Map<string, { currentValue?: string; category?: string }> {
  const map = new Map<string, { currentValue?: string; category?: string }>();
  if (!Array.isArray(configOptions)) return map;
  for (const option of configOptions) {
    if (!isRecord(option) || typeof option["id"] !== "string") continue;
    const currentValue =
      typeof option["currentValue"] === "string"
        ? option["currentValue"]
        : undefined;
    const category =
      typeof option["category"] === "string" ? option["category"] : undefined;
    map.set(option["id"], { currentValue, category });
  }
  return map;
}

function findConfigIdByCategory(
  map: Map<string, { currentValue?: string; category?: string }>,
  category: string,
  fallbackId: string,
): string {
  if (map.has(fallbackId)) return fallbackId;
  for (const [id, info] of map) {
    if (info.category === category) return id;
  }
  return fallbackId;
}

/**
 * Plan ordered upstream config mutations to apply `LodySessionConfig` on a
 * newly established session:
 * 1. Session mode (`modes.currentModeId`) if explicitly requested under `mode`;
 * 2. Permission mode (`permissionMode`);
 * 3. Model (`model` / `sessionConfig.modelId`, using `session/set_model` if
 *    only top-level `models` is present);
 * 4. Dependent options (`thinkingEffort`, `contextWindow`, and any other string
 *    config options).
 *
 * Options already equal to the runtime's current value are skipped.
 */
export function planSessionConfigMutations(
  sessionConfig: LodySessionConfig,
  sessionResult: Record<string, unknown>,
): PlannedConfigMutation[] {
  const currentOptions = currentConfigOptionMap(sessionResult["configOptions"]);
  const currentModeId =
    isRecord(sessionResult["modes"]) &&
    typeof sessionResult["modes"]["currentModeId"] === "string"
      ? sessionResult["modes"]["currentModeId"]
      : undefined;
  const currentSessionModelId =
    isRecord(sessionResult["models"]) &&
    typeof sessionResult["models"]["currentModelId"] === "string"
      ? sessionResult["models"]["currentModelId"]
      : undefined;

  const values = sessionConfig.configOptionValues;
  const mutations: PlannedConfigMutation[] = [];
  const handled = new Set<string>();

  const modeValue = values["mode"];
  if (typeof modeValue === "string" && modeValue.trim()) {
    handled.add("mode");
    if (modeValue !== currentModeId) {
      mutations.push({ kind: "mode", id: "mode", value: modeValue });
    }
  }

  const permissionConfigId = findConfigIdByCategory(
    currentOptions,
    "_permission",
    contract.configOptionIds.permissionMode,
  );
  const requestedPermission =
    typeof values[permissionConfigId] === "string"
      ? (values[permissionConfigId] as string)
      : typeof values["permission_mode"] === "string"
        ? (values["permission_mode"] as string)
        : undefined;
  if (requestedPermission !== undefined) {
    handled.add(permissionConfigId);
    handled.add("permission_mode");
    if (
      currentOptions.get(permissionConfigId)?.currentValue !==
      requestedPermission
    ) {
      mutations.push({
        kind: "configOption",
        id: permissionConfigId,
        value: requestedPermission,
      });
    }
  }

  const modelConfigId = findConfigIdByCategory(
    currentOptions,
    "model",
    contract.configOptionIds.model,
  );
  const requestedModel =
    typeof values[modelConfigId] === "string"
      ? (values[modelConfigId] as string)
      : sessionConfig.modelId;
  const currentModelValue =
    currentOptions.get(modelConfigId)?.currentValue ?? currentSessionModelId;
  let modelChanged = false;
  if (requestedModel !== undefined) {
    handled.add(modelConfigId);
    if (currentModelValue !== requestedModel) {
      modelChanged = true;
      const useSetModel =
        !currentOptions.has(modelConfigId) && isRecord(sessionResult["models"]);
      mutations.push({
        kind: useSetModel ? "model" : "configOption",
        id: modelConfigId,
        value: requestedModel,
      });
    }
  }

  const effortConfigId = findConfigIdByCategory(
    currentOptions,
    "thought_level",
    contract.configOptionIds.thinkingEffort,
  );
  const requestedEffort =
    typeof values[effortConfigId] === "string"
      ? (values[effortConfigId] as string)
      : typeof values["effort"] === "string"
        ? (values["effort"] as string)
        : typeof values["thought_level"] === "string"
          ? (values["thought_level"] as string)
          : typeof values["reasoning_effort"] === "string"
            ? (values["reasoning_effort"] as string)
            : undefined;
  if (requestedEffort !== undefined) {
    handled.add(effortConfigId);
    handled.add("effort");
    handled.add("thought_level");
    handled.add("reasoning_effort");
    // Re-apply effort whenever the model changed or the current effort differs.
    if (
      modelChanged ||
      currentOptions.get(effortConfigId)?.currentValue !== requestedEffort
    ) {
      mutations.push({
        kind: "configOption",
        id: effortConfigId,
        value: requestedEffort,
      });
    }
  }

  const contextWindowConfigId = findConfigIdByCategory(
    currentOptions,
    "context_window",
    contract.configOptionIds.contextWindow,
  );
  const requestedContextWindow =
    typeof values[contextWindowConfigId] === "string"
      ? (values[contextWindowConfigId] as string)
      : typeof values["context_window"] === "string"
        ? (values["context_window"] as string)
        : typeof values["contextLimit"] === "string"
          ? (values["contextLimit"] as string)
          : undefined;
  if (requestedContextWindow !== undefined) {
    handled.add(contextWindowConfigId);
    handled.add("context_window");
    handled.add("contextLimit");
    // MiniMax Code 0.8.5+ recomputes context windows per model; re-apply
    // whenever the model changed or the active context window differs.
    if (
      modelChanged ||
      (currentOptions.has(contextWindowConfigId) &&
        currentOptions.get(contextWindowConfigId)?.currentValue !==
          requestedContextWindow)
    ) {
      mutations.push({
        kind: "configOption",
        id: contextWindowConfigId,
        value: requestedContextWindow,
      });
    }
  }

  for (const [key, value] of Object.entries(values)) {
    if (handled.has(key) || typeof value !== "string") continue;
    if (!currentOptions.has(key)) continue;
    if (currentOptions.get(key)?.currentValue !== value) {
      mutations.push({ kind: "configOption", id: key, value });
    }
  }

  return mutations;
}
