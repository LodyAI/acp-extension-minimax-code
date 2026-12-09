import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, spawn } from "node:child_process";

import { describe, expect, it } from "vitest";

import {
  MiniMaxAuthBridge,
  parseDeviceAuthorizationOutput,
  type ElicitationClientBridge,
} from "../src/auth.js";

function createFakeChild() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    kill: (signal?: string) => boolean;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    proc.emit("close", null, "SIGTERM");
    return true;
  };
  return proc;
}

describe("parseDeviceAuthorizationOutput", () => {
  it("accepts trusted CN and Global MiniMax OAuth URLs and waits for complete lines", () => {
    // Split chunk without delimiter must wait to avoid truncated URLs.
    expect(
      parseDeviceAuthorizationOutput(
        "Open: https://account.minimax.cn/oauth2/de",
      ),
    ).toBeUndefined();

    expect(
      parseDeviceAuthorizationOutput(
        "Open: https://account.minimax.cn/oauth2/device?user_code=ABCD-1234\nCode: ABCD-1234\nWaiting for authorization…\n",
      ),
    ).toEqual({
      authorizationUrl:
        "https://account.minimax.cn/oauth2/device?user_code=ABCD-1234",
      userCode: "ABCD-1234",
    });

    expect(
      parseDeviceAuthorizationOutput(
        "\x1b[1mOpen:\x1b[0m \x1b[36mhttps://account.minimax.io/oauth2/device\x1b[0m\n\x1b[1mCode:\x1b[0m \x1b[33mWXYZ-9876\x1b[0m\n",
      ),
    ).toEqual({
      authorizationUrl: "https://account.minimax.io/oauth2/device",
      userCode: "WXYZ-9876",
    });
  });

  it("rejects untrusted hosts and non-https URLs", () => {
    expect(
      parseDeviceAuthorizationOutput(
        "Open: https://evil.example.com/oauth2/device\nCode: ABCD-1234\n",
      ),
    ).toBeUndefined();
    expect(
      parseDeviceAuthorizationOutput(
        "Open: http://account.minimax.cn/oauth2/device\nCode: ABCD-1234\n",
      ),
    ).toBeUndefined();
  });
});

describe("MiniMaxAuthBridge", () => {
  const runtime = {
    command: "/opt/mcode",
    prefixArgs: [] as readonly string[],
    source: "env" as const,
  };

  it("runs OAuth device login via URL elicitation and verifies upstream authenticate", async () => {
    const loginChild = createFakeChild();
    let spawnedArgs: readonly string[] = [];
    const spawnImpl = ((_cmd: string, args: readonly string[]) => {
      spawnedArgs = args;
      queueMicrotask(() => {
        loginChild.stderr.write(
          "Open: https://account.minimax.io/oauth2/device\nCode: ABCD-5678\nWaiting for authorization…\n",
        );
      });
      return loginChild as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const elicitations: Record<string, unknown>[] = [];
    const upstreamCalls: Array<{ method: string; params: unknown }> = [];
    const clientBridge: ElicitationClientBridge = {
      async requestElicitation(params) {
        elicitations.push(params);
        queueMicrotask(() => loginChild.emit("close", 0, null));
        return { action: "accept" };
      },
      async requestUpstream(method, params) {
        upstreamCalls.push({ method, params });
        return {};
      },
    };

    const bridge = new MiniMaxAuthBridge({
      runtime,
      spawnImpl,
      platform: "darwin",
    });
    await bridge.authenticate("minimax-code-login-global", clientBridge);

    expect(spawnedArgs).toEqual([
      "login",
      "--region",
      "global",
      "--no-browser",
    ]);
    expect(elicitations).toEqual([
      {
        mode: "url",
        url: "https://account.minimax.io/oauth2/device",
        message:
          "Sign in to MiniMax Code (Global). Verification code: ABCD-5678",
      },
    ]);
    expect(upstreamCalls).toEqual([
      {
        method: "authenticate",
        params: { methodId: "minimax-code-login-global" },
      },
    ]);
  });

  it("kills login process when client declines URL elicitation", async () => {
    const loginChild = createFakeChild();
    const spawnImpl = (() => {
      queueMicrotask(() => {
        loginChild.stderr.write(
          "Open: https://account.minimax.cn/oauth2/device\nCode: QWER-1111\n",
        );
      });
      return loginChild as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const bridge = new MiniMaxAuthBridge({
      runtime,
      spawnImpl,
      platform: "darwin",
    });
    await expect(
      bridge.authenticate("minimax-code-login", {
        async requestElicitation() {
          return { action: "decline" };
        },
        async requestUpstream() {
          throw new Error("should not call upstream");
        },
      }),
    ).rejects.toThrow(/cancelled/u);
    expect(loginChild.killed).toBe(true);
  });

  it("collects API key via secret form elicitation and persists via isolated one-shot helper", async () => {
    const helperChild = createFakeChild();
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let capturedArgs: readonly string[] = [];
    const helperReceived: Record<string, unknown>[] = [];

    helperChild.stdin.on("data", (chunk) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        helperReceived.push(msg);
        if (msg["id"] === 1) {
          helperChild.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } })}\n`,
          );
        } else if (msg["id"] === 2) {
          helperChild.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} })}\n`,
          );
        }
      }
    });

    const spawnImpl = ((
      _cmd: string,
      args: readonly string[],
      opts: { env?: NodeJS.ProcessEnv },
    ) => {
      capturedArgs = args;
      capturedEnv = opts.env;
      return helperChild as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const elicitations: Record<string, unknown>[] = [];
    const upstreamCalls: Array<{ method: string; params: unknown }> = [];
    const bridge = new MiniMaxAuthBridge({
      runtime,
      env: { PATH: "/usr/bin" },
      profile: "enterprise",
      spawnImpl,
      platform: "darwin",
    });

    await bridge.authenticate("minimax-code-api-key", {
      async requestElicitation(params) {
        elicitations.push(params);
        return {
          action: "accept",
          content: { apiKey: "sk-test-secret-value" },
        };
      },
      async requestUpstream(method, params) {
        upstreamCalls.push({ method, params });
        return {};
      },
    });

    expect(elicitations[0]?.["mode"]).toBe("form");
    const apiKeySchema = (
      elicitations[0]?.["requestedSchema"] as {
        properties?: { apiKey?: Record<string, unknown> };
      }
    )?.properties?.apiKey;
    expect(apiKeySchema?.["format"]).toBeUndefined();
    expect(apiKeySchema?.["_meta"]).toEqual({
      lody: { elicitation: { version: 1, secret: true } },
    });
    expect(capturedArgs).toEqual(["acp", "--profile", "enterprise"]);
    expect(capturedEnv?.["MCODE_PROVIDER_API_KEY"]).toBe(
      "sk-test-secret-value",
    );
    expect(helperReceived.map((m) => m["method"])).toEqual([
      "initialize",
      "authenticate",
    ]);
    expect(helperReceived[1]?.["params"]).toEqual({
      methodId: "minimax-code-api-key",
    });
    expect(upstreamCalls).toEqual([
      { method: "authenticate", params: { methodId: "minimax-code-login" } },
    ]);
  });
});
