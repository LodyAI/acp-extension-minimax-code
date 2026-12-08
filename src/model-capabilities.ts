import { privateWireContract as contract } from "./manifest.js";

export interface LodyModelControls {
  readonly effortValues?: string[];
}

export interface LodyModelCapabilitiesDeclaration {
  readonly version: 1;
  readonly models: Record<string, LodyModelControls>;
}

export interface ProjectedModelMetadata {
  readonly modelCapabilities: LodyModelCapabilitiesDeclaration;
  readonly modelReasoningEfforts: Record<string, string[]>;
}

export interface CurrentSessionModelInfo {
  readonly modelId?: string;
  readonly contextLimit?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function extractEffortOptions(modelMeta: Record<string, unknown>): string[] {
  const thinking = modelMeta["thinking"];
  if (!isRecord(thinking)) return [];
  const raw = thinking["effortOptions"];
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (
      typeof entry === "string" &&
      entry.trim() &&
      !out.includes(entry.trim())
    ) {
      out.push(entry.trim());
    }
  }
  return out;
}

/**
 * Extract the active model id and its declared context limit from a MiniMax
 * Code 0.8.5+ `models` block (`{ currentModelId, availableModels }`).
 */
export function extractCurrentSessionModelInfo(
  models: unknown,
): CurrentSessionModelInfo {
  if (!isRecord(models)) return {};
  const currentModelId =
    typeof models["currentModelId"] === "string" &&
    models["currentModelId"].trim()
      ? models["currentModelId"].trim()
      : undefined;
  if (!currentModelId) return {};

  let contextLimit: number | undefined;
  const available = models["availableModels"];
  if (Array.isArray(available)) {
    for (const entry of available) {
      if (!isRecord(entry) || entry["modelId"] !== currentModelId) continue;
      const meta = isRecord(entry["_meta"]) ? entry["_meta"] : undefined;
      const modelMeta =
        meta && isRecord(meta[contract.modelMetaKey])
          ? (meta[contract.modelMetaKey] as Record<string, unknown>)
          : undefined;
      if (modelMeta) {
        contextLimit = positiveNumber(modelMeta["contextLimit"]);
      }
      break;
    }
  }
  return {
    modelId: currentModelId,
    ...(contextLimit !== undefined ? { contextLimit } : {}),
  };
}

/**
 * Project MiniMax Code 0.8.5+ per-model `_meta["minimax-code/model"]` catalog
 * entries into Lody's model-independent `_meta.lody.modelCapabilities` /
 * `_meta.lody.modelReasoningEfforts` (and reverse-DNS V2 keys).
 *
 * Returns `undefined` when the upstream response does not carry any
 * `minimax-code/model` metadata (for example MiniMax Code 0.8.0–0.8.4), so
 * older runtimes are never misrepresented with empty declarations.
 */
export function projectMiniMaxModelMetadata(
  models: unknown,
): ProjectedModelMetadata | undefined {
  if (!isRecord(models)) return undefined;
  const available = models["availableModels"];
  if (!Array.isArray(available) || available.length === 0) return undefined;

  const modelControls: Record<string, LodyModelControls> = {};
  const modelReasoningEfforts: Record<string, string[]> = {};
  let foundAnyMeta = false;

  for (const entry of available) {
    if (!isRecord(entry)) continue;
    const modelId =
      typeof entry["modelId"] === "string" && entry["modelId"].trim()
        ? entry["modelId"].trim()
        : undefined;
    if (!modelId) continue;
    const meta = isRecord(entry["_meta"]) ? entry["_meta"] : undefined;
    const modelMeta =
      meta && isRecord(meta[contract.modelMetaKey])
        ? (meta[contract.modelMetaKey] as Record<string, unknown>)
        : undefined;
    if (!modelMeta) continue;

    foundAnyMeta = true;
    const efforts = extractEffortOptions(modelMeta);
    modelControls[modelId] = { effortValues: [...efforts] };
    modelReasoningEfforts[modelId] = [...efforts];
  }

  if (!foundAnyMeta) return undefined;
  return {
    modelCapabilities: {
      version: 1,
      models: modelControls,
    },
    modelReasoningEfforts,
  };
}

/**
 * Attach Lody per-model capability metadata to a session setup or
 * `session/set_model` response when upstream MiniMax Code published
 * `models.availableModels[]._meta["minimax-code/model"]`.
 */
export function enrichSessionResultWithModelCapabilities(
  result: Record<string, unknown>,
): Record<string, unknown> {
  const projected = projectMiniMaxModelMetadata(result["models"]);
  if (!projected) return result;

  const existingMeta = isRecord(result["_meta"]) ? result["_meta"] : {};
  const existingLody = isRecord(existingMeta["lody"])
    ? existingMeta["lody"]
    : {};

  return {
    ...result,
    _meta: {
      ...existingMeta,
      "ai.lody/model_capabilities": projected.modelCapabilities,
      "ai.lody/model_reasoning_efforts": projected.modelReasoningEfforts,
      lody: {
        ...existingLody,
        modelCapabilities: projected.modelCapabilities,
        modelReasoningEfforts: projected.modelReasoningEfforts,
      },
    },
  };
}
