import type {
  LodyElicitationOption,
  LodyElicitationQuestion,
} from "acp-extension-core";

type WireRecord = Record<string, unknown>;

function isRecord(value: unknown): value is WireRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Check whether the client advertised Core elicitation v1 under either
 * `_meta.lody.elicitation` or V2 reverse-DNS `_meta["ai.lody/elicitation"]`.
 */
export function clientSupportsLodyElicitation(capabilities: unknown): boolean {
  if (!isRecord(capabilities)) return false;
  const meta = capabilities["_meta"];
  if (!isRecord(meta)) return false;
  const v2 = meta["ai.lody/elicitation"];
  if (isRecord(v2) && v2["version"] === 1) return true;
  const lody = meta["lody"];
  if (!isRecord(lody)) return false;
  const elicitation = lody["elicitation"];
  return isRecord(elicitation) && elicitation["version"] === 1;
}

function extractOptions(entries: unknown): LodyElicitationOption[] {
  if (!Array.isArray(entries)) return [];
  const options: LodyElicitationOption[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      options.push({ label: entry });
      continue;
    }
    if (!isRecord(entry)) continue;
    const title = entry["title"];
    const value = entry["const"];
    const description = entry["description"];
    const label =
      typeof title === "string" && title.trim()
        ? title
        : typeof value === "string"
          ? value
          : undefined;
    if (label === undefined) continue;
    const option: LodyElicitationOption = { label };
    if (typeof description === "string" && description.trim()) {
      option.description = description;
    }
    options.push(option);
  }
  return options;
}

function questionShape(property: WireRecord): {
  readonly options: LodyElicitationOption[];
  readonly multiSelect: boolean;
  readonly hasOptions: boolean;
} {
  if (property["type"] === "array") {
    const items = isRecord(property["items"]) ? property["items"] : {};
    const raw = items["anyOf"] ?? items["oneOf"] ?? items["enum"];
    return {
      multiSelect: true,
      hasOptions: Array.isArray(raw) && raw.length > 0,
      options: extractOptions(raw),
    };
  }
  const raw = property["oneOf"] ?? property["anyOf"] ?? property["enum"];
  return {
    multiSelect: false,
    hasOptions: Array.isArray(raw) && raw.length > 0,
    options: extractOptions(raw),
  };
}

/**
 * Identify MiniMax Code's companion custom-answer properties (`<stepId>__other`
 * plus optional trailing underscores for collision avoidance, with `type: "string"`
 * and no options, following an option-bearing `<stepId>`).
 */
function findCompanionTarget(
  key: string,
  property: WireRecord,
  optionQuestionKeys: ReadonlySet<string>,
): string | undefined {
  if (property["type"] !== "string") return undefined;
  const shape = questionShape(property);
  if (shape.hasOptions) return undefined;
  const match = /^(.+?)__other_*$/u.exec(key);
  if (!match?.[1]) return undefined;
  return optionQuestionKeys.has(match[1]) ? match[1] : undefined;
}

/**
 * Annotate MiniMax Code `elicitation/create` (`mode: "form"`) requests with
 * Core `_meta.lody.elicitation` metadata so Lody renders `<stepId>__other` as
 * an inline "Other" input (`customAnswerFor`) rather than a disconnected field.
 *
 * Because MiniMax Code already reads `<stepId>__other` natively in its
 * `questionnaireAnswers` handler, the client response passes straight back
 * without needing destructive key stripping.
 */
export function rewriteMiniMaxElicitationParams(
  params: WireRecord,
): WireRecord | undefined {
  if (params["mode"] !== "form") return undefined;
  const schema = isRecord(params["requestedSchema"])
    ? params["requestedSchema"]
    : undefined;
  const properties =
    schema && isRecord(schema["properties"]) ? schema["properties"] : undefined;
  if (!schema || !properties) return undefined;

  const optionQuestionKeys = new Set<string>();
  for (const [key, raw] of Object.entries(properties)) {
    if (isRecord(raw) && questionShape(raw).hasOptions) {
      optionQuestionKeys.add(key);
    }
  }

  const companionByQuestion = new Map<string, string>();
  const companionTargets = new Map<string, string>();
  for (const [key, raw] of Object.entries(properties)) {
    if (!isRecord(raw)) continue;
    const target = findCompanionTarget(key, raw, optionQuestionKeys);
    if (target) {
      companionByQuestion.set(target, key);
      companionTargets.set(key, target);
    }
  }
  if (companionTargets.size === 0) return undefined;

  const rewrittenProperties: WireRecord = {};
  const questions: LodyElicitationQuestion[] = [];

  for (const [key, raw] of Object.entries(properties)) {
    if (!isRecord(raw)) {
      rewrittenProperties[key] = raw;
      continue;
    }
    const target = companionTargets.get(key);
    if (target) {
      const existingMeta = isRecord(raw["_meta"]) ? raw["_meta"] : {};
      const existingLody = isRecord(existingMeta["lody"])
        ? existingMeta["lody"]
        : {};
      rewrittenProperties[key] = {
        ...raw,
        _meta: {
          ...existingMeta,
          lody: {
            ...existingLody,
            elicitation: {
              version: 1,
              customAnswerFor: target,
              secret: false,
            },
          },
        },
      };
      continue;
    }

    rewrittenProperties[key] = raw;
    const shape = questionShape(raw);
    const title = typeof raw["title"] === "string" ? raw["title"] : key;
    const description =
      typeof raw["description"] === "string" ? raw["description"] : undefined;
    questions.push({
      id: key,
      question: title,
      header: description ?? title,
      options: shape.options,
      multiSelect: shape.multiSelect,
      allowCustomAnswer: companionByQuestion.has(key) || !shape.hasOptions,
    });
  }

  const existingMeta = isRecord(params["_meta"]) ? params["_meta"] : {};
  const existingLody = isRecord(existingMeta["lody"])
    ? existingMeta["lody"]
    : {};
  const existingElicitation = isRecord(existingLody["elicitation"])
    ? existingLody["elicitation"]
    : {};

  return {
    ...params,
    requestedSchema: {
      ...schema,
      properties: rewrittenProperties,
    },
    _meta: {
      ...existingMeta,
      lody: {
        ...existingLody,
        elicitation: {
          ...existingElicitation,
          version: 1,
          questions,
        },
      },
    },
  };
}
