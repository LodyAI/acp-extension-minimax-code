import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { runtimeManifest } from "./manifest.js";

export interface ResolvedMiniMaxRuntime {
  readonly command: string;
  readonly prefixArgs: readonly string[];
  readonly source: "env" | "official-installer" | "path";
}

export interface ResolveMiniMaxRuntimeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly nodeExecutable?: string;
  readonly existsSyncImpl?: typeof existsSync;
  readonly readFileSyncImpl?: typeof readFileSync;
}

export interface SpawnMiniMaxRuntimeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly extraArgs?: readonly string[];
  readonly spawnImpl?: typeof spawn;
}

export interface SpawnMiniMaxLoginOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly profile?: string;
  readonly spawnImpl?: typeof spawn;
}

/**
 * Extract an explicit `--profile <name>` or `--profile=<name>` flag from CLI
 * arguments forwarded to `mcode acp`, stopping at `--`.
 */
export function extractProfileFromArgs(
  extraArgs: readonly string[],
): string | undefined {
  let profile: string | undefined;
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (arg === undefined) continue;
    if (arg === "--") break;
    if (arg === "--profile") {
      const next = extraArgs[i + 1];
      if (next !== undefined && next.trim()) {
        profile = next.trim();
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--profile=")) {
      const value = arg.slice("--profile=".length).trim();
      if (value) profile = value;
    }
  }
  return profile;
}

const WINDOWS_CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/gu;

function escapeWindowsCmdCommand(command: string): string {
  return command.replace(WINDOWS_CMD_META_CHARS, "^$1");
}

export function quoteWindowsCmdArg(
  value: string,
  doubleEscapeMetaChars = false,
): string {
  let arg = value;
  arg = arg.replace(/(?=(\\+?)?)\1"/gu, '$1$1\\"');
  arg = arg.replace(/(?=(\\+?)?)\1$/gu, "$1$1");
  arg = `"${arg}"`;
  arg = arg.replace(WINDOWS_CMD_META_CHARS, "^$1");
  if (doubleEscapeMetaChars) {
    arg = arg.replace(WINDOWS_CMD_META_CHARS, "^$1");
  }
  return arg;
}

export function buildSpawnInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comSpec: string = process.env["ComSpec"] || "cmd.exe",
): { command: string; args: string[]; options: Partial<SpawnOptions> } {
  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(command)) {
    const isNodeBinShim = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/iu.test(
      command,
    );
    const commandLine = [
      escapeWindowsCmdCommand(command),
      ...args.map((arg) => quoteWindowsCmdArg(arg, isNodeBinShim)),
    ].join(" ");
    return {
      command: comSpec,
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      options: { windowsVerbatimArguments: true, windowsHide: true },
    };
  }
  return {
    command,
    args: [...args],
    options: { windowsHide: true },
  };
}

function expandHome(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homeDir, value.slice(2));
  }
  return value;
}

function isJsEntrypoint(filePath: string): boolean {
  return /\.(?:[cm]?js)$/iu.test(filePath);
}

function readInstallerNodeExecutable(
  installDir: string,
  exists: typeof existsSync,
  readFile: typeof readFileSync,
): string | undefined {
  try {
    const raw = readFile(join(installDir, "install.json"), "utf8");
    const parsed = JSON.parse(raw) as { nodeExecutable?: unknown };
    const candidate =
      typeof parsed.nodeExecutable === "string"
        ? parsed.nodeExecutable.trim()
        : "";
    if (candidate && exists(candidate)) return candidate;
  } catch {
    // install.json is optional in custom installer layouts.
  }
  return undefined;
}

function resolveBinEntryFromPkgJson(
  pkgJsonPath: string,
  nodeBinary: string,
  exists: typeof existsSync,
  readFile: typeof readFileSync,
): ResolvedMiniMaxRuntime | undefined {
  try {
    const raw = readFile(pkgJsonPath, "utf8");
    const pkg = JSON.parse(raw) as {
      bin?: string | Record<string, string>;
    };
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["mcode"];
    if (!bin) return undefined;
    const entry = resolve(dirname(pkgJsonPath), bin);
    if (!exists(entry)) return undefined;
    return {
      command: nodeBinary,
      prefixArgs: [entry],
      source: "official-installer",
    };
  } catch {
    return undefined;
  }
}

function resolveOfficialInstaller(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
  exists: typeof existsSync,
  readFile: typeof readFileSync,
): ResolvedMiniMaxRuntime | undefined {
  const rawInstallDir = env["MCODE_INSTALL_DIR"]?.trim();
  const installDir = rawInstallDir
    ? expandHome(rawInstallDir, homeDir)
    : join(homeDir, ".minimax-code");
  const currentPointer = join(installDir, "current");
  if (!exists(currentPointer)) return undefined;

  let releaseKey = "";
  try {
    releaseKey = readFile(currentPointer, "utf8").trim();
  } catch {
    return undefined;
  }
  if (
    !releaseKey ||
    releaseKey === "." ||
    releaseKey === ".." ||
    /[\\/]/.test(releaseKey)
  ) {
    return undefined;
  }

  const releaseRoot = join(installDir, "releases", releaseKey);
  const pkgParts = runtimeManifest.upstreamPackage.split("/");
  const pkgCandidates = [
    join(releaseRoot, "lib", "node_modules", ...pkgParts, "package.json"),
    join(releaseRoot, "lib64", "node_modules", ...pkgParts, "package.json"),
    join(releaseRoot, "node_modules", ...pkgParts, "package.json"),
  ];
  const matchedPkg = pkgCandidates.find((candidate) => exists(candidate));

  // Prefer the installer's recorded Node executable so a managed Node 24/22
  // better-sqlite3 ABI is preserved instead of inheriting the caller's runtime.
  const recordedNode = readInstallerNodeExecutable(
    installDir,
    exists,
    readFile,
  );
  if (matchedPkg && recordedNode) {
    const resolved = resolveBinEntryFromPkgJson(
      matchedPkg,
      recordedNode,
      exists,
      readFile,
    );
    if (resolved) return resolved;
  }

  const launcherCandidates =
    platform === "win32"
      ? [join(installDir, "mcode.cmd"), join(releaseRoot, "mcode.cmd")]
      : [
          join(installDir, "bin", "mcode"),
          join(releaseRoot, ".mcode-launcher"),
        ];
  for (const launcher of launcherCandidates) {
    if (exists(launcher)) {
      return {
        command: launcher,
        prefixArgs: [],
        source: "official-installer",
      };
    }
  }
  return undefined;
}

function resolvePathMcode(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
  exists: typeof existsSync,
): ResolvedMiniMaxRuntime | undefined {
  const pathKey =
    platform === "win32"
      ? (Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path")
      : "PATH";
  const rawPath = env[pathKey];
  const pathDirs = rawPath ? rawPath.split(delimiter).filter(Boolean) : [];
  if (platform !== "win32") {
    for (const extra of [
      join(homeDir, ".minimax-code", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      join(homeDir, ".local", "bin"),
    ]) {
      if (!pathDirs.includes(extra)) pathDirs.push(extra);
    }
  }
  const names =
    platform === "win32" ? ["mcode.cmd", "mcode.exe", "mcode"] : ["mcode"];
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (exists(candidate)) {
        return { command: candidate, prefixArgs: [], source: "path" };
      }
    }
  }
  return undefined;
}

/**
 * Resolve the official MiniMax Code executable without forcing an incompatible
 * Node ABI onto its native `better-sqlite3` addon:
 * 1. Explicit `MINIMAX_CODE_PATH` or `MCODE_PATH`;
 * 2. Official installer (`~/.minimax-code/current` + `install.json` Node);
 * 3. `mcode` on `PATH` (including `~/.minimax-code/bin`).
 */
export function resolveMiniMaxRuntime(
  options: ResolveMiniMaxRuntimeOptions = {},
): ResolvedMiniMaxRuntime {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const exists = options.existsSyncImpl ?? existsSync;
  const readFile = options.readFileSyncImpl ?? readFileSync;
  const explicitPath = (env["MINIMAX_CODE_PATH"] ?? env["MCODE_PATH"])?.trim();

  if (explicitPath) {
    const expanded = resolve(expandHome(explicitPath, homeDir));
    if (isJsEntrypoint(expanded)) {
      const nodeBin =
        options.nodeExecutable ??
        env["MINIMAX_CODE_NODE_PATH"]?.trim() ??
        process.execPath;
      return {
        command: nodeBin,
        prefixArgs: [expanded],
        source: "env",
      };
    }
    return { command: expanded, prefixArgs: [], source: "env" };
  }

  const official = resolveOfficialInstaller(
    env,
    platform,
    homeDir,
    exists,
    readFile,
  );
  if (official) return official;

  const fromPath = resolvePathMcode(env, platform, homeDir, exists);
  if (fromPath) return fromPath;

  throw new Error(
    "MiniMax Code CLI (`mcode`) was not found. Install it from https://github.com/MiniMax-AI/minimax-code or set MINIMAX_CODE_PATH.",
  );
}

/** Launch `mcode acp` over piped stdin/stdout while inheriting stderr. */
export function spawnMiniMaxRuntime(
  runtime: ResolvedMiniMaxRuntime,
  {
    env = process.env,
    platform = process.platform,
    extraArgs = [],
    spawnImpl = spawn,
  }: SpawnMiniMaxRuntimeOptions = {},
): ChildProcess {
  const invocation = buildSpawnInvocation(
    runtime.command,
    [...runtime.prefixArgs, "acp", ...extraArgs],
    platform,
    env["ComSpec"],
  );
  return spawnImpl(invocation.command, invocation.args, {
    ...invocation.options,
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
}

/** Launch `mcode login --region <cn|global> --no-browser [--profile <name>]` for OAuth device auth. */
export function spawnMiniMaxLogin(
  runtime: ResolvedMiniMaxRuntime,
  region: "cn" | "global",
  {
    env = process.env,
    platform = process.platform,
    profile,
    spawnImpl = spawn,
  }: SpawnMiniMaxLoginOptions = {},
): ChildProcess {
  const args = [
    ...runtime.prefixArgs,
    "login",
    "--region",
    region,
    "--no-browser",
    ...(profile ? ["--profile", profile] : []),
  ];
  const invocation = buildSpawnInvocation(
    runtime.command,
    args,
    platform,
    env["ComSpec"],
  );
  return spawnImpl(invocation.command, invocation.args, {
    ...invocation.options,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
