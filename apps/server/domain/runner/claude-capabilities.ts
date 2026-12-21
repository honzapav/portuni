// What a Claude Code instance offers without a model turn: the pure half of
// the adapter's capabilities() probe (adapters/claude.ts runs the query).
// The CLI answers in two places, and neither is complete on its own:
// initializationResult().commands carries each command's description and
// argument hint, the `system/init` frame of a turn carries which of them
// are skills and which are bound to the terminal (`terminal_slash_commands`).

import type {
  AccountInfo,
  SDKControlGetContextUsageResponse,
  SDKControlGetUsageResponse,
  SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import type { RunnerCapabilities, RunnerContextBreakdown } from "./types.js";
import type {
  RunnerCommandInfo,
  RunnerContextCategoryInfo,
  RunnerContextCategoryKind,
  RunnerLimitWindowInfo,
} from "../../shared/api-types.js";

export interface ClaudeInitCommands {
  slash_commands?: readonly string[];
  terminal_slash_commands?: readonly string[];
  skills?: readonly string[];
}

// The commands CLI 2.1.281 marks terminal-bound (its `terminalOriented`
// commands, as its init frame lists them, plus `exit` and `statusline`,
// the SDK's own examples). Used when no init frame arrived or it lacks the
// field: the menu must not offer what the terminal alone can run.
const FALLBACK_TERMINAL_COMMANDS: readonly string[] = [
  "color",
  "doctor",
  "exit",
  "focus",
  "reload-plugins",
  "statusline",
];

// The menu's commands: every command the CLI lists, terminal-bound ones
// left out, one row per name (the CLI's own row wins over a user's of the
// same name, as /name runs it), sorted by name.
export function capabilityCommands(
  listed: readonly SlashCommand[],
  init: ClaudeInitCommands | null,
): RunnerCommandInfo[] {
  // A CLI that predates the field lists none: the known set stands in.
  const terminal = new Set(init?.terminal_slash_commands ?? FALLBACK_TERMINAL_COMMANDS);
  const skills = new Set(init?.skills ?? []);
  const byName = new Map<string, { row: RunnerCommandInfo; builtin: boolean }>();
  const add = (name: string, description: string, argumentHint: string, builtin: boolean, aliases: string[]): void => {
    if (name === "" || terminal.has(name)) return;
    const existing = byName.get(name);
    if (existing && (existing.builtin || !builtin)) return;
    byName.set(name, {
      row: {
        name,
        description,
        argument_hint: argumentHint,
        kind: skills.has(name) ? "skill" : "command",
        ...(aliases.length > 0 ? { aliases } : {}),
      },
      builtin,
    });
  };
  for (const c of listed) {
    if (typeof c?.name !== "string") continue;
    add(
      c.name,
      typeof c.description === "string" ? c.description : "",
      typeof c.argumentHint === "string" ? c.argumentHint : "",
      c.builtin === true,
      Array.isArray(c.aliases) ? c.aliases.filter((a): a is string => typeof a === "string" && a !== "") : [],
    );
  }
  for (const name of init?.slash_commands ?? []) {
    if (typeof name === "string" && !byName.has(name)) add(name, "", "", false, []);
  }
  return [...byName.values()].map((v) => v.row).sort((a, b) => a.name.localeCompare(b.name));
}

export function capabilityAccount(account: AccountInfo | null | undefined): RunnerCapabilities["account"] {
  if (!account || typeof account !== "object") return null;
  const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  return {
    email: str(account.email),
    organization: str(account.organization),
    subscription_type: str(account.subscriptionType),
    api_provider: str(account.apiProvider),
  };
}

const LIMIT_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "seven_day_oauth_apps"] as const;

// The plan's limit windows from the SDK's usage answer. The answer's shape
// is experimental (the SDK may change it in any release), so every field is
// read defensively and an unknown shape yields no windows, never a throw.
export function capabilityLimits(usage: SDKControlGetUsageResponse | null | undefined): RunnerCapabilities["limits"] {
  if (!usage || typeof usage !== "object") return null;
  const available = usage.rate_limits_available === true;
  const windows: RunnerLimitWindowInfo[] = [];
  const rl = usage.rate_limits;
  if (available && rl && typeof rl === "object") {
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
    for (const id of LIMIT_WINDOWS) {
      const w = rl[id];
      if (w && typeof w === "object") windows.push({ id, utilization: num(w.utilization), resets_at: str(w.resets_at) });
    }
    if (Array.isArray(rl.model_scoped)) {
      for (const w of rl.model_scoped) {
        if (w && typeof w === "object" && typeof w.display_name === "string") {
          windows.push({ id: `model:${w.display_name}`, utilization: num(w.utilization), resets_at: str(w.resets_at) });
        }
      }
    }
  }
  return { available, windows };
}

const CONTEXT_KINDS: readonly RunnerContextCategoryKind[] = ["used", "free", "buffer", "deferred"];

// The live run's /context answer as the panel's categories. The SDK names
// each row in English and classifies it in `kind`; a row without a kind it
// knows is taken as used, a row without a name or a token count is left
// out, and an empty row (0 tokens) says nothing the reader can act on.
export function contextBreakdown(usage: SDKControlGetContextUsageResponse | null | undefined): RunnerContextBreakdown {
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const categories: RunnerContextCategoryInfo[] = [];
  const rows: unknown = usage?.categories;
  if (Array.isArray(rows)) {
    for (const c of rows as Array<Record<string, unknown> | null>) {
      if (!c || typeof c !== "object" || typeof c.name !== "string" || c.name === "") continue;
      const tokens = num(c.tokens);
      if (tokens === null || tokens <= 0) continue;
      const kind = CONTEXT_KINDS.find((k) => k === c.kind) ?? (c.isDeferred === true ? "deferred" : "used");
      categories.push({ name: c.name, tokens, kind });
    }
  }
  const max = num(usage?.maxTokens);
  return {
    categories,
    total_tokens: num(usage?.totalTokens) ?? 0,
    max_tokens: max !== null && max > 0 ? max : null,
    model: typeof usage?.model === "string" && usage.model !== "" ? usage.model : null,
  };
}
