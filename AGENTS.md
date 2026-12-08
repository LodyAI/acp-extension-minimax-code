# MiniMax Code ACP adapter guidelines

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

## Scope

- Standalone public ACP-to-ACP compatibility adapter over the official MiniMax Code CLI (`mcode acp`). Never import Lody workspace packages, bundle MiniMax Code runtime code, or add native Node dependencies (`better-sqlite3` stays owned by the upstream runtime installation).
- Launch `mcode acp` preserving its bound standalone Node ABI: check explicit `MINIMAX_CODE_PATH` / `MCODE_PATH`, then the official installer release (`~/.minimax-code/current` with `install.json`'s `nodeExecutable`), then `PATH`. Never force an Electron runtime onto upstream `better-sqlite3@12`.
- Private `minimax-code/*` and `mcode/*` methods and `_meta` fields are translated inside this adapter only. Every relied-on wire name is pinned in `runtime-manifest.json` and asserted by tests.
- Advertise only implemented `acp-extension-core` capabilities (`_meta.lody.*`) that the upstream handshake actually supports (for example, advertise `goal` only when upstream advertises `mcode/session/goal/*`). Never synthesize `sessionActivity` from heuristics or fabricate `costUSD`.
- `stdout` carries ACP JSON-RPC only; diagnostics go to `stderr`. Never log API keys, OAuth tokens, or authorization secrets. On client stdin close, end the child's stdin and propagate child error/exit codes and signals.

## Translation contracts

- **Steering**: `_lody/session/steer` translates to `mcode/session/steer`. Only proven upstream refusals (`-32602` or `-32603` with `data.code === "local_session_busy"`) return `{ outcome: "failed" }`; transport or unexpected internal errors propagate as JSON-RPC errors so consumers keep `unknown`. Successful injection emits `_lody/session/steer_applied` before returning `{ outcome: "injected" }`.
- **Goal**: `_lody/session/goal` handles out-of-band `pause` and `clear` (`controlActions`); `session/prompt` carrying `_meta.lody.goalControl` applies `set`, `resume`, `pause`, or `clear` before forwarding the prompt (`promptActions`). Map `budget_limited` and `usage_limited` to Core `limited`, and convert millisecond timestamps to epoch seconds.
- **Subagents**: `subagentEvents` (`_lody/subagents/event`) requires bilateral negotiation (`clientCapabilities._meta.lody.subagentEvents` in, `minimax-code/extensions` notifications out). Run IDs are adapter-owned (`LodySubagentEmitter`); a native delegated session ID reused after termination gets a fresh run ID. `_lody/subagents/{list,cancel,output}` translate to `mcode/session/delegation/{get,stop,transcript}`.
- **Usage**: Translate `PromptResponse.usage` + `_meta["minimax-code/turn"]` into `_lody/session/usage_update` using `SessionUsageAccumulator` with a per-session never-reused `usageScopeId`. MiniMax Code's token buckets (`inputTokens`, `outputTokens`, `thoughtTokens`, `cachedReadTokens`, `cachedWriteTokens`) are already disjoint. `contextWindow` hydrates from `models`, `contextWindow` config option, `session/set_model`, and live `usage_update.size`. Replay never contributes to usage.
- **Session title, model capabilities & startup config**: Tag upstream `session_info_update` titles with `_meta.lody.titleSource = "generated"` (outside replay) and advertise `sessionTitle`. Project MiniMax Code 0.8.5+ `models.availableModels[]._meta["minimax-code/model"]` onto `_meta.lody.modelCapabilities` / `_meta.lody.modelReasoningEfforts` (and reverse-DNS `ai.lody/*` V2 keys) on session setup and `session/set_model`. Translate `_meta.lody.sessionConfig` / `_meta["ai.lody/session_config"]` on `session/new|load|resume|fork` into sequential upstream mutations (`mode` → `permissionMode` → `model` → `thinkingEffort` → `contextWindow` → others) before returning the session response.
- **Elicitation**: When the client advertises `_meta.lody.elicitation` or `_meta["ai.lody/elicitation"]`, annotate MiniMax Code's `<stepId>__other` companion properties with `_meta.lody.elicitation.customAnswerFor` and attach structured `_meta.lody.elicitation.questions`.
- **Authentication**: When the client does not advertise terminal auth, expose `type: "agent"` methods for Mainland China / Global OAuth device login and API key entry. Device login spawns `mcode login --region cn|global --no-browser [--profile <name>]` and relays trusted `account.minimax.cn` / `account.minimax.io` URLs via ACP URL elicitation. API key entry collects the secret via ACP form elicitation and persists it through an isolated one-shot upstream `mcode acp [--profile <name>]` `authenticate` call with `MCODE_PROVIDER_API_KEY` scoped strictly to that child's environment.

## Tests & Checks

- Synthetic inputs and explicit signals only: no sleeps, no real MiniMax Code process, no network or live credentials. Inject `spawnImpl` for process tests.
- Before committing run `pnpm check` and `pnpm build`.
- Conventional Commits: `feat:`, `fix:`, `docs:`, `chore:`, `test:`. AI commits end with `Model: <runtime-model-id>`.
