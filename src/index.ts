#!/usr/bin/env node
import os from "node:os";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";

import { MiniMaxAuthBridge } from "./auth.js";
import {
  MiniMaxCodeAcpProxy,
  type JsonRpcMessage,
  type ProxyOutput,
} from "./proxy.js";
import {
  extractProfileFromArgs,
  resolveMiniMaxRuntime,
  spawnMiniMaxRuntime,
} from "./runtime-process.js";

let resolvedRuntime;
try {
  resolvedRuntime = resolveMiniMaxRuntime();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const child = spawnMiniMaxRuntime(resolvedRuntime, { extraArgs });

if (!child.stdin || !child.stdout) {
  console.error("Official MiniMax Code runtime stdio is not piped");
  process.exit(1);
}
const childStdin = child.stdin;
const childStdout = child.stdout;

function write(stream: Writable, message: JsonRpcMessage): void {
  if (!stream.destroyed && !stream.writableEnded) {
    stream.write(`${JSON.stringify(message)}\n`);
  }
}

function dispatch(output: ProxyOutput): void {
  for (const message of output.toRuntime) write(childStdin, message);
  for (const message of output.toClient) write(process.stdout, message);
}

const profile = extractProfileFromArgs(extraArgs);
const authBridge = new MiniMaxAuthBridge({
  runtime: resolvedRuntime,
  ...(profile ? { profile } : {}),
});
const proxy = new MiniMaxCodeAcpProxy({
  authBridge,
  onAsyncOutput: dispatch,
});

function exit(code: number): void {
  process.stdout.write("", () => process.exit(code));
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  try {
    dispatch(proxy.handleClient(JSON.parse(line)));
  } catch (error) {
    console.error(
      `Invalid ACP client message: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
});

createInterface({ input: childStdout }).on("line", (line) => {
  if (!line.trim()) return;
  try {
    dispatch(proxy.handleRuntime(JSON.parse(line)));
  } catch (error) {
    console.error(
      `Invalid MiniMax Code runtime message: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    authBridge.dispose();
    try {
      child.kill(signal);
    } catch {
      // Ignore already-exited child.
    }
  });
}

process.stdin.on("end", () => {
  authBridge.dispose();
  childStdin.end();
});

child.on("error", (error) => {
  dispatch(proxy.handleRuntimeDisconnect());
  console.error(
    `Failed to launch official MiniMax Code runtime: ${error.message}`,
  );
  exit(1);
});

child.on("close", (code, signal) => {
  dispatch(proxy.handleRuntimeDisconnect());
  if (signal) {
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.removeAllListeners(s);
    }
    try {
      process.kill(process.pid, signal);
    } catch {
      // Fallback on platforms where self-signal is unsupported.
    }
    exit(128 + (os.constants.signals[signal] ?? 0));
    return;
  }
  exit(code ?? 1);
});
