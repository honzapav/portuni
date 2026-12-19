---
title: Runners
description: The adapter registry and provider instances behind a session's task — GET /runners, GET/POST/PATCH/DELETE /runners/instances.
---

A **runner** is a foreign coding agent (Claude Code today; Codex/OpenCode are a later step) the server spawns and drives through a canonical event model. This page documents the REST surface for detecting installed runners and managing **provider instances**, the server-side successor to the desktop's CLI spawn profiles.

## GET /runners

Lists every registered adapter and its detected availability. A usable detection (installed and logged in) is cached for 60 seconds per adapter; a negative one is never cached, so the next call probes again. When a probe fails (`claude --version` or `claude auth status` exits non-zero, times out or cannot start, or no `claude` binary is found), the server writes one line to its log with the exit code and stderr.

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Adapter id, e.g. `claude` |
| `availability.installed` | boolean | Whether the underlying CLI is installed on this host |
| `availability.version` | string \| null | Installed CLI version, when known |
| `availability.logged_in` | boolean | Whether the CLI has its own valid login |
| `availability.instances_supported` | boolean | Whether this runner can select a provider instance (e.g. `CLAUDE_CONFIG_DIR`) |

Requires `read` scope.

## Provider instances

An **instance** is a named set of environment variables (and which runner they apply to) a task can be started under — most commonly `CLAUDE_CONFIG_DIR`, to run a task under a different Claude Code account. Instances are persisted in `<dataDir>/runners.json` on the sidecar (`PORTUNI_DATA_DIR`; the standalone server keeps it next to its database). The file is device-local: in a team workspace the desktop routes every `/runners*` call to this device's own sync agent, never to the central server, so the Runners tab always describes the machine a task would actually run on. This replaces the desktop's old `config.json` profiles registry (`apps/desktop/src/workspace.rs`), which is removed in a later step of the runner batch.

Env values are never returned to any client — every response below carries `env_keys` (names only), not the values. A secret-shaped key (matching `*_TOKEN`, `*_KEY`, `*_SECRET`, or containing `PASSWORD`, case-insensitive) or any `PORTUNI_*` key is refused outright on create/update with a 400 and `code: "INSTANCE_ENV_KEY_SECRET"` (secret-shaped) or `code: "INSTANCE_ENV_KEY_RESERVED"` (`PORTUNI_*`), the key in `params.key` — secrets belong in the OS keychain, not this registry. A leading `~` in a value expands to the server process's home directory when the env is actually read (server-side only), never on disk.

### GET /runners/instances

Returns `{ instances: RunnerInstanceSummary[] }`, each `{ id, name, runner, env_keys, org_defaults, defaults }`. `org_defaults` lists the organization node ids this instance is the default for. `defaults` (`{ model?, effort? }`) is this instance's own model/reasoning-effort default, used by any thread started under it that doesn't override them itself — see [model and effort resolution](#model-and-reasoning-effort) below. Requires `read` scope.

### POST /runners/instances

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | yes | Display name |
| `runner` | string | yes | Adapter id this instance applies to |
| `env` | object | no | Environment variables merged into a run started under this instance |
| `defaults` | object | no | `{ model?: string, effort?: "low"\|"medium"\|"high"\|"xhigh"\|"max" }` -- an unknown key or an invalid `effort` value is refused with 400 `INSTANCE_DEFAULTS_KEY_UNKNOWN` (`params.key`) or `INSTANCE_DEFAULTS_EFFORT_INVALID` (`params.effort`, `params.allowed`) |

Returns the created `RunnerInstanceSummary` (201). Requires `write` scope.

### PATCH /runners/instances/:id

Same body shape as create, every field optional. An **empty string** submitted for an env key that already exists means "leave unchanged" — the client never receives values back to resubmit them verbatim, so a form pre-filled with blank fields for existing keys can still be saved without clobbering them. A key omitted from `env` entirely is dropped from the instance. `defaults`, when given, replaces the instance's defaults wholesale (not merged key-by-key like `env`). Requires `write` scope; 404 for an unknown id.

### DELETE /runners/instances/:id

Requires `admin` scope, same tier as deleting any other entity in this API (actors, nodes, responsibilities, tools, data sources).

### PUT /runners/instances/:id/org-default

Body: `{ org_id: string }`. Sets this instance as the given organization's default — membership is exclusive, so the org is removed from every other instance's `org_defaults` first. Requires `write` scope; 404 for an unknown instance id.

The default is applied when a thread opens: the device resolves the node's organization and, if that organization has a default instance for the runner it picked, writes that pair onto the new draft, where the composer shows it and lets you change it until the first message (`PATCH /sessions/:id` with `runner`/`instance_id`, refused with 409 `SESSION_NOT_DRAFT` afterwards). Promotion then runs the thread on the draft's own pair. This works in both kinds of workspace — a personal workspace reads the node's `belongs_to` edge from its own graph db, and a team-workspace device asks the central server for it (`GET /nodes/:id`). A draft opened while the device detected no usable runner carries no runner; when the composer opens it, it calls `POST /sessions/:id/runner-defaults` (device-local, `write` scope, owner only), which detects again and, if a runner is usable now, writes the same default pair onto the draft and answers the updated row. On any other thread, or with still no runner, the row comes back unchanged. When the organization cannot be resolved at all, the run falls back to the runner's own default account and the sidecar logs one line saying so.

### DELETE /runners/org-defaults/:orgId

Clears the given organization's default instance (no instance is the default for it afterwards). Requires `write` scope.

## Where a thread's record and its transcript live

A runner runs on a device, and so does everything it produces. A thread has
two halves, and only one of them reaches the central server:

| | Held by | What it is |
|---|---|---|
| **Record** | the central server (a personal workspace: the same process) | that the thread exists, its node, its owner, state, `runner`, `instance_id`, `host_id`, model, effort, its runs and its write scope |
| **Content** | the device that ran the thread, in the sidecar's own `content.db` | the first message, every event of the transcript, the inline handoff summary |

Content is never sent to the central server. `SessionSummary` and the
`GET /overview` rows are therefore record only — they name a thread, they
never quote it — and `GET /sessions/:id/events` is a device-local route,
answered by the machine you ask. Ask a device that did not run the thread
and it answers 200 with an empty list plus `transcript_host`, the label of
the machine that has the log; the app shows that as "The transcript is on
the device X" rather than an empty chat.

There is no backup of transcripts: losing a device's database loses the
conversations that ran on it. The records on the central server and the
`wip/sessions/<id>-handoff.md` files tracked in the nodes remain, and the
handoff file is the supported way to move work between machines (**Hand off**
there, **Continue from handoff** here).

In a personal workspace both halves are the same machine, so nothing about
this is visible — the split only decides what a team workspace's sidecar
sends to `api.portuni.com`, which is the record and nothing else.

Threads from before this split keep their history. A personal workspace
copies its transcripts into `content.db` on the first boot. In a team
workspace an older desktop sent the content to the central server; on
its first boot after the upgrade each device downloads, once, the content
of your threads that ran on that device, and keeps it from then on. A
download that fails (the server unreachable, say) runs again on the next
start.

## Model and reasoning effort

`POST /sessions` accepts `model` (a runner-defined model id/alias, free text) and `effort` (`"low" | "medium" | "high" | "xhigh" | "max"`) at creation, `POST /sessions/:id/model` changes either afterwards, and `SessionSummary` carries both back. Either is a per-thread override; when unset, the value resolves at the start of every run, first match wins:

1. The thread's own `sessions.model` / `sessions.effort` (set at creation or by a later `POST /sessions/:id/model`).
2. The runner instance's own `defaults`, when the thread has one.
3. Unset — the runner's own default (for Claude Code, whatever the `claude` binary defaults to).

### POST /sessions/:id/model

Body `{ model?, effort? }`, at least one of the two; `null` clears the override. Answers the patched session row. Requires `write` scope and ownership of the thread.

Setting `model` on a thread with a live run also switches that run's live process immediately, no restart — the Claude adapter forwards it to the SDK's `Query.setModel`. Reasoning effort has no equivalent: the SDK only accepts it when a run starts, so a change there applies from the *next* run, never the current one.

This works the same in a personal workspace and in a team workspace: the route is served by the machine that actually drives the run (in a team workspace that is your own device's sync agent, not the central server), which applies the live change and then writes the columns on the central server for the next run and for your other devices. The task chat's composer has a picker for both (see below); either can also be set through this route or an instance's `defaults`.

### GET /runners/:runner/defaults

Query `instance` (an instance id) and `model` (the thread's own model), both optional. Returns `{ defaults }`: `model` and `effort`, each `{ value, source, detail }` — what a thread without its own choice runs on and where that comes from. `source` is `instance`, `env` (`detail` names the variable), `settings` (`detail` is the settings file's path), `managed` (managed settings; `detail` is `null`), `account` (the account's default model, from the runner's own list), `organization` (the effort your organization's default gave an earlier run on this account and model) or `model` (the model's own default effort). `value` is `null` when the runner cannot tell. For Claude Code the order is the CLI's own: for the model, the instance's default, `ANTHROPIC_MODEL`; for effort, `CLAUDE_CODE_EFFORT_LEVEL` (it overrides the instance's effort), the instance's default; then the managed settings and the user settings file, managed first (`model`, `modelSettings`, `effortLevel`; a top-level `effortLevel` in the user settings file does not count for Opus 5.5 and Sonnet 5.5, in managed settings it counts for every model), `ANTHROPIC_DEFAULT_MODEL`, then the defaults the CLI holds. `CLAUDE_CODE_EFFORT_LEVEL=auto` means the model's own default and still wins over the instance's effort and the settings. The variables are read as the run sees them: the settings file's `env` block, then the managed one, over the instance's env; a value from a block has `source` `settings` or `managed`. Managed settings are read from managed-settings.json, MDM and the cached server-managed settings of the default Claude config directory. An organization's default effort is known only to the CLI: once a run on the account has used the default effort for a model (nothing in env or settings set one for the model the run ran on or capped it, no agent, ultracode or fallback model, no `/effort`, `/model` or skill in its first turn, not a resumed session, and only on the default Claude config directory, since an instance's own `CLAUDE_CONFIG_DIR` has server-managed settings the server cannot read), the answer names the effort that run's first turn got; a run on a dated, Bedrock or Vertex model id teaches nothing; before that, the model's documented default (none for Haiku). Before any run on an account (an instance's `CLAUDE_CONFIG_DIR`) the Claude adapter starts the CLI once for that account to ask for its model list (no model call, no settings file, hooks off). Requires `read` scope; 404 `UNKNOWN_RUNNER`; `defaults: null` for a runner that cannot answer.

### GET /runners/:runner/capabilities

Query `instance` (an instance id, optional) names the account. Returns `{ capabilities }`: `commands` (each `{ name, description, argument_hint, kind, aliases? }`, `name` without the slash, `kind` `command` or `skill`; commands bound to the terminal are left out), `account` (`email`, `organization`, `subscription_type`, `api_provider`, each `null` when unknown), `limits` (`{ available, windows }`, each window `{ id, utilization, resets_at }`; `null` when they could not be read, `available: false` when no plan limits apply to the login) and `probed_at` (when the runner answered; `null` when it could not). The task chat's `/` menu shows the commands. For Claude Code the device starts the CLI for the account without a model turn (no MCP server, no hooks, no tools, no session file), at most once per 10 minutes per account; a failing limits read never hides the commands. Served by your own device in a team workspace, like every `/runners` route. Requires `read` scope; 404 `UNKNOWN_RUNNER`; a runner that cannot tell answers an empty list.

### GET /runners/:runner/models

Query `instance` (an instance id, optional) names the account whose list is wanted: once that account has a list of its own (after its first run or a `defaults` probe), that list is returned. Returns `{ models: RunnerModel[] }`, each `{ id, displayName, description, description_code?, supportsEffort, effortLevels }` — `id` is what a caller sends back as `model`. A model the runner knows without asking the provider (Claude's `sonnet`, `opus`, `haiku` aliases before the first run) has an empty `description` and a `description_code` (`balanced`, `most_capable`, `fastest`) the app shows in the user's language; a list the provider answered carries the provider's own `description` and no code. Requires `read` scope; 404 `UNKNOWN_RUNNER` for an unregistered runner id.

This route never starts a process: before this server process has run any task under this runner, it returns the three documented aliases (`sonnet`, `opus`, `haiku` — the SDK accepts any of these as a bare `model` string) with `supportsEffort: false`, since the real per-model answer isn't known yet. The first live run fills a process-wide cache from the SDK's own `Query.supportedModels()`, and every call after — for any session, on this device — serves that cached list instead. A model not in the list can still be sent as free text; the picker in the app doesn't restrict to it.

The task chat's composer (Work) shows this list in a model selector, preselecting the thread's own `session.model`; blank shows the default from `GET /runners/:runner/defaults` ("Default: Opus 5.5"). A reasoning-effort selector appears next to it only when the selected model, or the default one, has `supportsEffort` true, offering that model's own `effortLevels`, with the default effort as its blank value; it's labelled as applying from the next run, matching the REST behavior above.
