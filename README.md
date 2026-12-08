# acp-extension-minimax-code

Thin, zero-runtime ACP-to-ACP compatibility adapter bridging [Lody's `acp-extension-core`](https://github.com/LodyAI/acp-extension-core) contracts to the official [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) CLI (`mcode acp`).

This package contains **no MiniMax Code runtime code and no native Node addons**. It launches the user's or host's official `mcode` binary (preserving its standalone Node ABI for `better-sqlite3`) and translates MiniMax Code's private `_meta["minimax-code/extensions"]` v1 protocol and authentication flows into standard ACP + `acp-extension-core` extensions.

## Supported `acp-extension-core` capabilities

| Capability                      | Upstream MiniMax Code source                                                                        | Adapter behavior                                                                                                                                                                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `steering`                      | `mcode/session/steer`                                                                               | Bridges `_lody/session/steer` and emits `_lody/session/steer_applied`; distinguishes proven refusal (`failed`) from transport ambiguity (error).                                                                                                              |
| `goal`                          | `mcode/session/goal/{get,create,patch,clear}` + `mcode/session/goal_update`                         | Out-of-band `pause`/`clear` on `_lody/session/goal`; `set`/`resume`/`pause`/`clear` on `prompt._meta.lody.goalControl`; pushes `session_info_update._meta.lody.goal`. Advertised only when upstream advertises goal methods.                                  |
| `subagentEvents` & `subagents`  | `mcode/session/delegation/{get,stop,transcript}` + `mcode/session/delegation_update`                | Bilateral negotiation; emits serialized `_lody/subagents/event` via `LodySubagentEmitter` with adapter-owned run IDs; serves `_lody/subagents/{list,cancel,output}`.                                                                                          |
| `usage`                         | `PromptResponse.usage` + `_meta["minimax-code/turn"]` + `models` + `contextWindow` + `usage_update` | Emits `_lody/session/usage_update` with disjoint token buckets, per-session `usageScopeId`, `modelUsage`, `delta`, and `contextWindow` (hydrated from `models`, `contextWindow`, `session/set_model`, and live `usage_update`; never fabricates `costUSD`).   |
| `sessionTitle`                  | `session_info_update` (`title`)                                                                     | Tags live generated titles with `_meta.lody.titleSource = "generated"` (skipping replay).                                                                                                                                                                     |
| `sessionConfig`                 | `session/set_config_option` + `session/set_model`                                                   | Applies `_meta.lody.sessionConfig` / `_meta["ai.lody/session_config"]` on `session/new\|load\|resume\|fork` in deterministic order (`mode` → `permissionMode` → `model` → `thinkingEffort` → `contextWindow` → others) before returning the settled response. |
| Per-model capabilities          | `models.availableModels[]._meta["minimax-code/model"]` (0.8.5+)                                     | Projects per-model effort ladders onto `_meta.lody.modelCapabilities` / `_meta.lody.modelReasoningEfforts` (and reverse-DNS `ai.lody/*` V2 keys) on session setup and `session/set_model`.                                                                    |
| `elicitation`                   | `elicitation/create` (`<stepId>__other` companion fields)                                           | Annotates companion custom-answer properties with `_meta.lody.elicitation.customAnswerFor` and structured question metadata when the client advertises `_meta.lody.elicitation` or `_meta["ai.lody/elicitation"]`.                                            |
| Protocol Auth (`type: "agent"`) | `mcode login --region cn\|global --no-browser [--profile <name>]` & `MCODE_PROVIDER_API_KEY`        | When the client does not advertise terminal auth, exposes 4 `agent` auth methods (CN/Global OAuth device login via URL elicitation + CN/Global API key via secret form elicitation), forwarding any `--profile` flag.                                         |

Both legacy `_meta.lody.*` and V2 reverse-DNS `_meta["ai.lody/*"]` capability/extension keys are supported. Verified against upstream `@minimax-ai/code` **`0.8.5`** (backward compatible down to `0.8.0`).

### Intentionally not advertised

The following Core capabilities are not exposed by upstream `mcode acp` and are therefore never advertised or heuristically synthesized: `rateLimits`, `sessionArchive`, `forkAtTurn`, `sessionActivity`, `promptSuggestions`, `tasks`, `compaction`, `worktreeProject`.

## Runtime resolution

`acp-extension-minimax-code` resolves the upstream `mcode` executable in this order:

1. `MINIMAX_CODE_PATH` or `MCODE_PATH` environment variable (explicit binary/script path; `.js`/`.mjs` files are launched with `process.execPath` or `MINIMAX_CODE_NODE_PATH`).
2. Official MiniMax Code installer layout (`$MCODE_INSTALL_DIR` or `~/.minimax-code`): reads `current` (supporting `lib`, `lib64`, and flat `node_modules` layouts) and prefers `install.json`'s `nodeExecutable` (or `bin/mcode` / `mcode.cmd`) so the installer's Node ABI is preserved.
3. `mcode` on `PATH` (augmented with `~/.minimax-code/bin` on POSIX).

## Usage

```bash
pnpm install
pnpm build
pnpm check
```

Run directly over stdio:

```bash
MINIMAX_CODE_PATH=/path/to/mcode node dist/index.js
```

## License

Apache-2.0
