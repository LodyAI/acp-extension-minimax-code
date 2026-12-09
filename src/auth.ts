import type { ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { privateWireContract as contract } from "./manifest.js";
import {
  spawnMiniMaxLogin,
  spawnMiniMaxRuntime,
  type ResolvedMiniMaxRuntime,
} from "./runtime-process.js";

export type MiniMaxAuthRegion = "cn" | "global";

export interface AgentAuthMethod {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

export const AGENT_AUTH_METHODS: readonly AgentAuthMethod[] = [
  {
    id: contract.authMethods.loginCn,
    name: "Sign in to MiniMax Code (Mainland China)",
    description:
      "Sign in with a Mainland China MiniMax account via OAuth device authorization.",
  },
  {
    id: contract.authMethods.loginGlobal,
    name: "Sign in to MiniMax Code (Global)",
    description:
      "Sign in with a Global MiniMax account via OAuth device authorization.",
  },
  {
    id: contract.authMethods.apiKeyCn,
    name: "Use a MiniMax API key (Mainland China)",
    description:
      "Save and activate a Mainland China MiniMax API key for MiniMax Code.",
  },
  {
    id: contract.authMethods.apiKeyGlobal,
    name: "Use a MiniMax API key (Global)",
    description: "Save and activate a Global MiniMax API key for MiniMax Code.",
  },
];

const LOGIN_METHOD_REGIONS = new Map<string, MiniMaxAuthRegion>([
  [contract.authMethods.loginCn, "cn"],
  [contract.authMethods.loginGlobal, "global"],
]);

const API_KEY_METHOD_REGIONS = new Map<string, MiniMaxAuthRegion>([
  [contract.authMethods.apiKeyCn, "cn"],
  [contract.authMethods.apiKeyGlobal, "global"],
]);

const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/gu;
const URL_PATTERN = /https:\/\/[^\s"'<>]+/gu;
const CODE_LINE_PATTERN = /(?:^|\n)\s*Code:\s*([A-Za-z0-9_-]{4,32})\b/u;
const MAX_LOGIN_OUTPUT_BUFFER = 32_768;

export interface ParsedDeviceAuthorization {
  readonly authorizationUrl: string;
  readonly userCode?: string;
}

function hasTrustedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return contract.trustedOAuthHosts.some(
    (trusted) => lower === trusted || lower.endsWith(`.${trusted}`),
  );
}

/**
 * Parse the OAuth device authorization URL and optional user code emitted by
 * `mcode login --region <cn|global> --no-browser`. Only HTTPS URLs on the
 * pinned `trustedOAuthHosts` (`account.minimax.cn`, `account.minimax.io`) are
 * accepted.
 */
export function parseDeviceAuthorizationOutput(
  output: string,
  requireDelimiter = true,
): ParsedDeviceAuthorization | undefined {
  const clean = output.replace(ANSI_ESCAPE_PATTERN, "");
  let authorizationUrl: string | undefined;
  for (const match of clean.matchAll(URL_PATTERN)) {
    const endIndex = (match.index ?? 0) + match[0].length;
    if (requireDelimiter && endIndex === clean.length) {
      // Wait for trailing whitespace/newline so a split chunk never yields a truncated URL.
      continue;
    }
    const candidate = match[0].replace(/[),.;]+$/u, "");
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:" && hasTrustedHost(parsed.hostname)) {
        authorizationUrl = parsed.toString();
        break;
      }
    } catch {
      // Ignore incomplete URL fragments until more output arrives.
    }
  }
  if (!authorizationUrl) return undefined;
  const codeMatch = CODE_LINE_PATTERN.exec(clean);
  if (requireDelimiter && !codeMatch && !clean.includes("\nWaiting")) {
    // `mcode login` writes `Open: <url>\nCode: <code>\nWaiting...` in one call,
    // but piped chunks may split between lines; wait until either `Code:` lands
    // or a subsequent line confirms no code line follows.
    const lines = clean
      .split(/\r?\n/u)
      .filter((line) => line.trim().length > 0);
    if (lines.length < 2) return undefined;
  }
  return {
    authorizationUrl,
    ...(codeMatch?.[1] ? { userCode: codeMatch[1] } : {}),
  };
}

export interface ElicitationClientBridge {
  requestElicitation(
    params: Record<string, unknown>,
  ): Promise<{ action: string; content?: Record<string, unknown> }>;
  requestUpstream(method: string, params: unknown): Promise<unknown>;
}

export interface MiniMaxAuthBridgeOptions {
  readonly runtime: ResolvedMiniMaxRuntime;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly profile?: string;
  readonly spawnImpl?: typeof spawn;
  readonly timeoutMs?: number;
}

const DEFAULT_AUTH_TIMEOUT_MS = 270_000;

export function isBridgeableAuthMethod(methodId: string): boolean {
  return (
    LOGIN_METHOD_REGIONS.has(methodId) || API_KEY_METHOD_REGIONS.has(methodId)
  );
}

/**
 * Protocol authentication bridge for ACP clients (such as Lody) that do not
 * support interactive `terminal` or deprecated `env_var` auth methods.
 */
export class MiniMaxAuthBridge {
  private readonly runtime: ResolvedMiniMaxRuntime;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly profile?: string;
  private readonly spawnImpl?: typeof spawn;
  private readonly timeoutMs: number;
  private activeChild?: ChildProcess;

  constructor(options: MiniMaxAuthBridgeOptions) {
    this.runtime = options.runtime;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.profile = options.profile?.trim() || undefined;
    this.spawnImpl = options.spawnImpl;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  }

  /** Terminate any in-flight login/helper child process on disconnect. */
  dispose(): void {
    const child = this.activeChild;
    this.activeChild = undefined;
    if (child && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
    }
  }

  async authenticate(
    methodId: string,
    bridge: ElicitationClientBridge,
  ): Promise<Record<string, never>> {
    const loginRegion = LOGIN_METHOD_REGIONS.get(methodId);
    if (loginRegion) {
      await this.runDeviceLogin(methodId, loginRegion, bridge);
      return {};
    }
    const apiKeyRegion = API_KEY_METHOD_REGIONS.get(methodId);
    if (apiKeyRegion) {
      await this.runApiKeyAuth(methodId, apiKeyRegion, bridge);
      return {};
    }
    throw new Error(
      `Unsupported MiniMax Code authentication method: ${methodId}`,
    );
  }

  private async runDeviceLogin(
    methodId: string,
    region: MiniMaxAuthRegion,
    bridge: ElicitationClientBridge,
  ): Promise<void> {
    const child = spawnMiniMaxLogin(this.runtime, region, {
      env: this.env,
      platform: this.platform,
      ...(this.profile ? { profile: this.profile } : {}),
      ...(this.spawnImpl ? { spawnImpl: this.spawnImpl } : {}),
    });
    this.activeChild = child;

    let output = "";
    let promptSent = false;
    let clientDeclined = false;

    const killChild = () => {
      if (!child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore exit race.
        }
      }
    };

    const onOutput = (chunk: Buffer | string) => {
      if (output.length < MAX_LOGIN_OUTPUT_BUFFER) {
        output += chunk.toString();
      }
      if (promptSent) return;
      const parsed = parseDeviceAuthorizationOutput(output);
      if (!parsed) return;
      promptSent = true;
      const regionLabel = region === "cn" ? "Mainland China" : "Global";
      const message = parsed.userCode
        ? `Sign in to MiniMax Code (${regionLabel}). Verification code: ${parsed.userCode}`
        : `Sign in to MiniMax Code (${regionLabel}).`;
      void bridge
        .requestElicitation({
          mode: "url",
          url: parsed.authorizationUrl,
          message,
        })
        .then((response) => {
          if (response.action !== "accept") {
            clientDeclined = true;
            killChild();
          }
        })
        .catch(() => {
          clientDeclined = true;
          killChild();
        });
    };

    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);

    try {
      await new Promise<void>((resolveLogin, rejectLogin) => {
        const timer = setTimeout(() => {
          killChild();
          rejectLogin(new Error("MiniMax Code sign-in timed out."));
        }, this.timeoutMs);
        timer.unref();

        child.once("error", (err) => {
          clearTimeout(timer);
          rejectLogin(
            new Error(`Failed to launch MiniMax Code login: ${err.message}`),
          );
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          if (clientDeclined) {
            rejectLogin(new Error("MiniMax Code sign-in was cancelled."));
            return;
          }
          if (code !== 0) {
            rejectLogin(
              new Error(
                `MiniMax Code login exited with code ${code ?? "unknown"}.`,
              ),
            );
            return;
          }
          resolveLogin();
        });
      });
    } finally {
      if (this.activeChild === child) this.activeChild = undefined;
      child.stdout?.off("data", onOutput);
      child.stderr?.off("data", onOutput);
    }

    // Re-sync the running `mcode acp` process with the selected region and
    // verify credentials through its own `authenticate` handler.
    await bridge.requestUpstream("authenticate", { methodId });
  }

  private async runApiKeyAuth(
    methodId: string,
    region: MiniMaxAuthRegion,
    bridge: ElicitationClientBridge,
  ): Promise<void> {
    const regionLabel = region === "cn" ? "Mainland China" : "Global";
    const response = await bridge.requestElicitation({
      mode: "form",
      message: `Enter your MiniMax API key (${regionLabel}).`,
      requestedSchema: {
        type: "object",
        title: `MiniMax API key (${regionLabel})`,
        properties: {
          apiKey: {
            type: "string",
            title: "MiniMax API key",
            description: `API key for MiniMax Code (${regionLabel}).`,
            _meta: {
              lody: {
                elicitation: {
                  version: 1,
                  secret: true,
                },
              },
            },
          },
        },
        required: ["apiKey"],
      },
    });

    if (response.action !== "accept") {
      throw new Error("MiniMax API key entry was cancelled.");
    }
    const rawKey = response.content?.["apiKey"];
    const apiKey = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!apiKey) {
      throw new Error("MiniMax API key must be a non-empty string.");
    }

    // Persist the key via MiniMax Code's own `mcode acp` `authenticate` flow
    // in a short-lived helper child whose environment receives the secret
    // exclusively (MiniMax Code immediately removes it from process.env before
    // constructing its runtime). Never log the key.
    await this.persistApiKeyViaHelper(methodId, apiKey);

    // Ask the active upstream `mcode acp` process to switch to the chosen
    // region and verify that the saved API key satisfies authentication.
    const verifyMethod =
      region === "cn"
        ? contract.authMethods.loginCn
        : contract.authMethods.loginGlobal;
    await bridge.requestUpstream("authenticate", { methodId: verifyMethod });
  }

  private async persistApiKeyViaHelper(
    methodId: string,
    apiKey: string,
  ): Promise<void> {
    const childEnv: NodeJS.ProcessEnv = {
      ...this.env,
      [contract.authApiKeyEnv]: apiKey,
    };
    const child = spawnMiniMaxRuntime(this.runtime, {
      env: childEnv,
      platform: this.platform,
      ...(this.profile ? { extraArgs: ["--profile", this.profile] } : {}),
      ...(this.spawnImpl ? { spawnImpl: this.spawnImpl } : {}),
    });
    this.activeChild = child;

    if (!child.stdin || !child.stdout) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore.
      }
      throw new Error("MiniMax Code helper stdio is unavailable.");
    }

    const childStdin = child.stdin;
    const childStdout = child.stdout;
    const rl = createInterface({ input: childStdout });

    try {
      await new Promise<void>((resolveHelper, rejectHelper) => {
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          rl.close();
          try {
            childStdin.end();
          } catch {
            // Ignore.
          }
          if (!child.killed) {
            try {
              child.kill("SIGTERM");
            } catch {
              // Ignore.
            }
          }
          if (err) rejectHelper(err);
          else resolveHelper();
        };

        const timer = setTimeout(
          () => {
            finish(new Error("MiniMax API key verification timed out."));
          },
          Math.min(this.timeoutMs, 60_000),
        );
        timer.unref();

        child.once("error", (err) => {
          finish(
            new Error(
              `Failed to launch MiniMax Code helper for API key setup: ${err.message}`,
            ),
          );
        });
        child.once("close", (code) => {
          if (!settled) {
            finish(
              new Error(
                `MiniMax Code helper exited before completing API key setup (code ${code ?? "unknown"}).`,
              ),
            );
          }
        });

        rl.on("line", (line) => {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }
          if (parsed["id"] === 1) {
            if (parsed["error"]) {
              finish(new Error("MiniMax Code helper initialize failed."));
              return;
            }
            childStdin.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "authenticate",
                params: { methodId },
              })}\n`,
            );
            return;
          }
          if (parsed["id"] === 2) {
            if (parsed["error"]) {
              const errObj = parsed["error"] as { message?: unknown };
              const msg =
                typeof errObj.message === "string" && errObj.message.trim()
                  ? errObj.message
                  : "MiniMax Code rejected the API key.";
              finish(new Error(msg));
              return;
            }
            finish();
          }
        });

        childStdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: 1,
              clientCapabilities: { auth: { terminal: true } },
              clientInfo: {
                name: "acp-extension-minimax-code-auth-helper",
                version: "0.1.0",
              },
            },
          })}\n`,
        );
      });
    } finally {
      if (this.activeChild === child) this.activeChild = undefined;
    }
  }
}
