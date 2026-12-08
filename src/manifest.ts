import { readFileSync } from "node:fs";

export interface MiniMaxCodePrivateWireContract {
  readonly extensionsMetaKey: string;
  readonly extensionsVersion: number;
  readonly turnMetaKey: string;
  readonly modelMetaKey: string;
  readonly profileMetaKey: string;
  readonly steerMethod: string;
  readonly sideQuestionMethod: string;
  readonly goalGetMethod: string;
  readonly goalCreateMethod: string;
  readonly goalPatchMethod: string;
  readonly goalClearMethod: string;
  readonly goalUpdateNotification: string;
  readonly delegationGetMethod: string;
  readonly delegationStopMethod: string;
  readonly delegationMessageMethod: string;
  readonly delegationTranscriptMethod: string;
  readonly delegationUpdateNotification: string;
  readonly authApiKeyEnv: string;
  readonly authMethods: {
    readonly loginCn: string;
    readonly loginGlobal: string;
    readonly apiKeyCn: string;
    readonly apiKeyGlobal: string;
  };
  readonly trustedOAuthHosts: readonly string[];
  readonly configOptionIds: {
    readonly model: string;
    readonly permissionMode: string;
    readonly thinkingEffort: string;
    readonly contextWindow: string;
  };
}

export interface MiniMaxCodeRuntimeManifest {
  readonly upstreamPackage: string;
  readonly upstreamAcpLauncherPackage: string;
  readonly verifiedUpstreamVersion: string;
  readonly verifiedUpstreamCommit: string;
  readonly minUpstreamVersion: string;
  readonly privateWireContract: MiniMaxCodePrivateWireContract;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(
  record: Record<string, unknown>,
  key: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Invalid runtime-manifest.json: missing string "${key}"`);
  }
  return value;
}

function requirePositiveInteger(
  record: Record<string, unknown>,
  key: string,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(
      `Invalid runtime-manifest.json: "${key}" must be a positive integer`,
    );
  }
  return value;
}

function requireRecord(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const value = record[key];
  if (!isRecord(value)) {
    throw new Error(`Invalid runtime-manifest.json: missing object "${key}"`);
  }
  return value;
}

function requireStringArray(
  record: Record<string, unknown>,
  key: string,
): readonly string[] {
  const value = record[key];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every(
      (entry) => typeof entry === "string" && entry.trim().length > 0,
    )
  ) {
    throw new Error(
      `Invalid runtime-manifest.json: "${key}" must be a non-empty string array`,
    );
  }
  return value;
}

export function parseRuntimeManifest(raw: unknown): MiniMaxCodeRuntimeManifest {
  if (!isRecord(raw)) {
    throw new Error("Invalid runtime-manifest.json: root must be an object");
  }
  const wire = requireRecord(raw, "privateWireContract");
  const authMethods = requireRecord(wire, "authMethods");
  const configOptionIds = requireRecord(wire, "configOptionIds");
  return {
    upstreamPackage: requireNonEmptyString(raw, "upstreamPackage"),
    upstreamAcpLauncherPackage: requireNonEmptyString(
      raw,
      "upstreamAcpLauncherPackage",
    ),
    verifiedUpstreamVersion: requireNonEmptyString(
      raw,
      "verifiedUpstreamVersion",
    ),
    verifiedUpstreamCommit: requireNonEmptyString(
      raw,
      "verifiedUpstreamCommit",
    ),
    minUpstreamVersion: requireNonEmptyString(raw, "minUpstreamVersion"),
    privateWireContract: {
      extensionsMetaKey: requireNonEmptyString(wire, "extensionsMetaKey"),
      extensionsVersion: requirePositiveInteger(wire, "extensionsVersion"),
      turnMetaKey: requireNonEmptyString(wire, "turnMetaKey"),
      modelMetaKey: requireNonEmptyString(wire, "modelMetaKey"),
      profileMetaKey: requireNonEmptyString(wire, "profileMetaKey"),
      steerMethod: requireNonEmptyString(wire, "steerMethod"),
      sideQuestionMethod: requireNonEmptyString(wire, "sideQuestionMethod"),
      goalGetMethod: requireNonEmptyString(wire, "goalGetMethod"),
      goalCreateMethod: requireNonEmptyString(wire, "goalCreateMethod"),
      goalPatchMethod: requireNonEmptyString(wire, "goalPatchMethod"),
      goalClearMethod: requireNonEmptyString(wire, "goalClearMethod"),
      goalUpdateNotification: requireNonEmptyString(
        wire,
        "goalUpdateNotification",
      ),
      delegationGetMethod: requireNonEmptyString(wire, "delegationGetMethod"),
      delegationStopMethod: requireNonEmptyString(wire, "delegationStopMethod"),
      delegationMessageMethod: requireNonEmptyString(
        wire,
        "delegationMessageMethod",
      ),
      delegationTranscriptMethod: requireNonEmptyString(
        wire,
        "delegationTranscriptMethod",
      ),
      delegationUpdateNotification: requireNonEmptyString(
        wire,
        "delegationUpdateNotification",
      ),
      authApiKeyEnv: requireNonEmptyString(wire, "authApiKeyEnv"),
      authMethods: {
        loginCn: requireNonEmptyString(authMethods, "loginCn"),
        loginGlobal: requireNonEmptyString(authMethods, "loginGlobal"),
        apiKeyCn: requireNonEmptyString(authMethods, "apiKeyCn"),
        apiKeyGlobal: requireNonEmptyString(authMethods, "apiKeyGlobal"),
      },
      trustedOAuthHosts: requireStringArray(wire, "trustedOAuthHosts"),
      configOptionIds: {
        model: requireNonEmptyString(configOptionIds, "model"),
        permissionMode: requireNonEmptyString(
          configOptionIds,
          "permissionMode",
        ),
        thinkingEffort: requireNonEmptyString(
          configOptionIds,
          "thinkingEffort",
        ),
        contextWindow: requireNonEmptyString(configOptionIds, "contextWindow"),
      },
    },
  };
}

const manifestUrl = new URL("../runtime-manifest.json", import.meta.url);
export const runtimeManifest: MiniMaxCodeRuntimeManifest = parseRuntimeManifest(
  JSON.parse(readFileSync(manifestUrl, "utf8")),
);
export const privateWireContract: MiniMaxCodePrivateWireContract =
  runtimeManifest.privateWireContract;
