import { join, resolve } from "node:path";
import type { ChildProcess, spawn } from "node:child_process";

import { describe, expect, it } from "vitest";

import {
  buildSpawnInvocation,
  extractProfileFromArgs,
  quoteWindowsCmdArg,
  resolveMiniMaxRuntime,
  spawnMiniMaxLogin,
  spawnMiniMaxRuntime,
} from "../src/runtime-process.js";

describe("resolveMiniMaxRuntime", () => {
  it("uses explicit MINIMAX_CODE_PATH for native executables", () => {
    const resolved = resolveMiniMaxRuntime({
      env: { MINIMAX_CODE_PATH: "/opt/mcode/bin/mcode" },
      platform: "darwin",
      homeDir: "/Users/dev",
    });
    expect(resolved).toEqual({
      command: resolve("/opt/mcode/bin/mcode"),
      prefixArgs: [],
      source: "env",
    });
  });

  it("launches explicit JS entrypoints through MINIMAX_CODE_NODE_PATH", () => {
    const resolved = resolveMiniMaxRuntime({
      env: {
        MCODE_PATH: "~/minimax-code/dist/cli.js",
        MINIMAX_CODE_NODE_PATH: "/usr/local/bin/node24",
      },
      platform: "darwin",
      homeDir: "/Users/dev",
    });
    expect(resolved).toEqual({
      command: "/usr/local/bin/node24",
      prefixArgs: [resolve("/Users/dev/minimax-code/dist/cli.js")],
      source: "env",
    });
  });

  it("prefers official installer recorded nodeExecutable to preserve better-sqlite3 ABI", () => {
    const installDir = "/Users/dev/.minimax-code";
    const pkgJson = join(
      installDir,
      "releases",
      "0.8.4",
      "lib",
      "node_modules",
      "@minimax-ai",
      "code",
      "package.json",
    );
    const cliEntry = join(
      installDir,
      "releases",
      "0.8.4",
      "lib",
      "node_modules",
      "@minimax-ai",
      "code",
      "cli.js",
    );
    const nodeExec = join(installDir, "node", "bin", "node");
    const files = new Map<string, string>([
      [join(installDir, "current"), "0.8.4\n"],
      [
        join(installDir, "install.json"),
        JSON.stringify({ nodeExecutable: nodeExec }),
      ],
      [pkgJson, JSON.stringify({ version: "0.8.4", bin: { mcode: "cli.js" } })],
      [cliEntry, "#!/usr/bin/env node\n"],
      [nodeExec, ""],
    ]);

    const resolved = resolveMiniMaxRuntime({
      env: {},
      platform: "linux",
      homeDir: "/Users/dev",
      existsSyncImpl: ((p: string) => files.has(String(p))) as never,
      readFileSyncImpl: ((p: string) => {
        const value = files.get(String(p));
        if (value === undefined) throw new Error("ENOENT");
        return value;
      }) as never,
    });

    expect(resolved).toEqual({
      command: nodeExec,
      prefixArgs: [cliEntry],
      source: "official-installer",
    });
  });

  it("resolves official installer packages installed under lib64/node_modules", () => {
    const installDir = "/home/dev/.minimax-code";
    const pkgJson = join(
      installDir,
      "releases",
      "0.8.5",
      "lib64",
      "node_modules",
      "@minimax-ai",
      "code",
      "package.json",
    );
    const cliEntry = join(
      installDir,
      "releases",
      "0.8.5",
      "lib64",
      "node_modules",
      "@minimax-ai",
      "code",
      "cli.js",
    );
    const nodeExec = join(installDir, "node", "bin", "node");
    const files = new Map<string, string>([
      [join(installDir, "current"), "0.8.5\n"],
      [
        join(installDir, "install.json"),
        JSON.stringify({ nodeExecutable: nodeExec }),
      ],
      [pkgJson, JSON.stringify({ version: "0.8.5", bin: { mcode: "cli.js" } })],
      [cliEntry, "#!/usr/bin/env node\n"],
      [nodeExec, ""],
    ]);

    const resolved = resolveMiniMaxRuntime({
      env: {},
      platform: "linux",
      homeDir: "/home/dev",
      existsSyncImpl: ((p: string) => files.has(String(p))) as never,
      readFileSyncImpl: ((p: string) => {
        const value = files.get(String(p));
        if (value === undefined) throw new Error("ENOENT");
        return value;
      }) as never,
    });

    expect(resolved).toEqual({
      command: nodeExec,
      prefixArgs: [cliEntry],
      source: "official-installer",
    });
  });

  it("rejects traversal keys in official installer current pointer and falls back to PATH", () => {
    const installDir = "/Users/dev/.minimax-code";
    const pathMcode = "/usr/local/bin/mcode";
    const files = new Map<string, string>([
      [join(installDir, "current"), "../evil"],
      [pathMcode, ""],
    ]);

    const resolved = resolveMiniMaxRuntime({
      env: { PATH: "/usr/local/bin" },
      platform: "darwin",
      homeDir: "/Users/dev",
      existsSyncImpl: ((p: string) => files.has(String(p))) as never,
      readFileSyncImpl: ((p: string) => {
        const value = files.get(String(p));
        if (value === undefined) throw new Error("ENOENT");
        return value;
      }) as never,
    });

    expect(resolved).toEqual({
      command: pathMcode,
      prefixArgs: [],
      source: "path",
    });
  });

  it("throws an actionable error when mcode cannot be found anywhere", () => {
    expect(() =>
      resolveMiniMaxRuntime({
        env: { PATH: "" },
        platform: "linux",
        homeDir: "/Users/dev",
        existsSyncImpl: (() => false) as never,
      }),
    ).toThrow(/MINIMAX_CODE_PATH/u);
  });
});

describe("Windows cmd invocation & spawn helpers", () => {
  it("wraps .cmd executables via cmd.exe /d /s /c with safe escaping", () => {
    const inv = buildSpawnInvocation(
      "C:\\Users\\dev\\.minimax-code\\mcode.cmd",
      ["acp", "--flag=a&b"],
      "win32",
      "C:\\Windows\\System32\\cmd.exe",
    );
    expect(inv.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(inv.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(inv.args[3]).toContain(quoteWindowsCmdArg("--flag=a&b"));
    expect(inv.options.windowsVerbatimArguments).toBe(true);
    expect(inv.options.windowsHide).toBe(true);
  });

  it("spawns mcode acp and mcode login with expected stdio and args", () => {
    const calls: Array<{
      cmd: string;
      args: readonly string[];
      stdio: unknown;
    }> = [];
    const fakeSpawn = ((
      cmd: string,
      args: readonly string[],
      opts: { stdio: unknown },
    ) => {
      calls.push({ cmd, args, stdio: opts.stdio });
      return {} as ChildProcess;
    }) as unknown as typeof spawn;

    const runtime = {
      command: "/opt/node",
      prefixArgs: ["/opt/mcode/cli.js"],
      source: "env" as const,
    };

    spawnMiniMaxRuntime(runtime, {
      extraArgs: ["--system-prompt-file", "/tmp/p.md"],
      platform: "darwin",
      spawnImpl: fakeSpawn,
    });
    spawnMiniMaxLogin(runtime, "global", {
      platform: "darwin",
      profile: "work",
      spawnImpl: fakeSpawn,
    });

    expect(calls[0]).toEqual({
      cmd: "/opt/node",
      args: ["/opt/mcode/cli.js", "acp", "--system-prompt-file", "/tmp/p.md"],
      stdio: ["pipe", "pipe", "inherit"],
    });
    expect(calls[1]).toEqual({
      cmd: "/opt/node",
      args: [
        "/opt/mcode/cli.js",
        "login",
        "--region",
        "global",
        "--no-browser",
        "--profile",
        "work",
      ],
      stdio: ["ignore", "pipe", "pipe"],
    });
  });

  it("extracts --profile flags while stopping at --", () => {
    expect(extractProfileFromArgs(["--profile", "work", "--ptc"])).toBe("work");
    expect(extractProfileFromArgs(["--profile=staging"])).toBe("staging");
    expect(
      extractProfileFromArgs(["--ptc", "--", "--profile", "ignored"]),
    ).toBeUndefined();
  });
});
