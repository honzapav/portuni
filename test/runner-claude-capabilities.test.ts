// The composer's / menu on the server side: the Claude adapter's
// capabilities() probe (commands and skills without terminal-bound ones,
// account, plan limits, all without a model turn) and the translation of a
// slash command's output into a command row instead of a model reply.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Options, Query, SDKMessage, SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { createClaudeAdapter } from "../apps/server/domain/runner/adapters/claude.js";
import { capabilityCommands, capabilityLimits } from "../apps/server/domain/runner/claude-capabilities.js";
import { capEventPayload } from "../apps/server/domain/runner/store-content.js";
import type { CanonicalEvent, DeltaFrame, RunStart } from "../apps/server/domain/runner/types.js";
import { queryFrom, sdkMessage } from "./helpers/sdk-fakes.js";

const LISTED: SlashCommand[] = [
  { name: "context", description: "Show context usage", argumentHint: "", builtin: true },
  { name: "compact", description: "Compact the conversation", argumentHint: "[instructions]", builtin: true },
  { name: "color", description: "Set the prompt bar color", argumentHint: "<color>", builtin: true },
  { name: "dataviz", description: "Charts", argumentHint: "", builtin: true },
  { name: "review", description: "My own review", argumentHint: "" },
  { name: "review", description: "The CLI's review", argumentHint: "", builtin: true },
];
const INIT = {
  slash_commands: ["context", "compact", "color", "dataviz", "review", "usage"],
  terminal_slash_commands: ["color"],
  skills: ["dataviz"],
};

describe("capabilityCommands", () => {
  it("leaves terminal-bound commands out, marks skills, keeps the CLI's row of a shared name", () => {
    const rows = capabilityCommands(LISTED, INIT);
    assert.deepEqual(
      rows.map((r) => [r.name, r.kind]),
      [
        ["compact", "command"],
        ["context", "command"],
        ["dataviz", "skill"],
        ["review", "command"],
        ["usage", "command"],
      ],
    );
    assert.equal(rows.find((r) => r.name === "review")?.description, "The CLI's review");
    assert.equal(rows.find((r) => r.name === "compact")?.argument_hint, "[instructions]");
  });

  it("an init frame of a CLI without the field: the known terminal-bound commands stay out", () => {
    const rows = capabilityCommands(LISTED, { slash_commands: INIT.slash_commands, skills: INIT.skills });
    assert.equal(rows.some((r) => r.name === "color"), false);
    assert.equal(rows.find((r) => r.name === "dataviz")?.kind, "skill");
  });

  it("keeps a command's aliases", () => {
    const rows = capabilityCommands([{ name: "usage", description: "", argumentHint: "", aliases: ["cost", "stats"], builtin: true }], INIT);
    assert.deepEqual(rows.find((r) => r.name === "usage")?.aliases, ["cost", "stats"]);
  });

  it("without an init frame, the known terminal-bound commands stay out", () => {
    const rows = capabilityCommands(LISTED, null);
    assert.equal(rows.some((r) => r.name === "color"), false);
    assert.equal(rows.some((r) => r.name === "context"), true);
    assert.equal(rows.every((r) => r.kind === "command"), true, "no skill is known without the init frame");
  });
});

describe("capabilityLimits", () => {
  it("reads the plan's windows and tolerates an unknown shape", () => {
    assert.deepEqual(
      capabilityLimits({
        session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 0, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 12, resets_at: "2026-12-18T20:00:00Z" },
          seven_day: null,
          model_scoped: [{ display_name: "Opus", utilization: 40, resets_at: null }],
        },
        behaviors: null,
      }),
      {
        available: true,
        windows: [
          { id: "five_hour", utilization: 12, resets_at: "2026-12-18T20:00:00Z" },
          { id: "model:Opus", utilization: 40, resets_at: null },
        ],
      },
    );
    assert.equal(capabilityLimits(null), null);
    assert.deepEqual(capabilityLimits({ rate_limits_available: false, rate_limits: null } as never), { available: false, windows: [] });
  });
});

// A probe double: initializationResult answers `LISTED`; once the adapter
// pushes its message, the stream yields the init frame and a result.
function probeQuery(opts: {
  usage?: () => Promise<unknown>;
  init?: () => Promise<unknown>;
} = {}) {
  const calls: Options[] = [];
  const prompts: string[] = [];
  let closed = 0;
  const query = ((params: { prompt: unknown; options?: Options }) => {
    calls.push(params.options ?? {});
    const prompt = params.prompt as AsyncIterable<SDKUserMessage>;
    async function* gen(): AsyncGenerator<SDKMessage, void> {
      for await (const m of prompt) {
        prompts.push(typeof m.message.content === "string" ? m.message.content : "");
        yield sdkMessage({ type: "system", subtype: "init", ...INIT });
        yield sdkMessage({ type: "result", subtype: "success", is_error: false, num_turns: 0 });
      }
    }
    return queryFrom(gen(), {
      initializationResult: (opts.init ??
        (async () => ({ commands: LISTED, account: { email: "a@b.c", subscriptionType: "max", apiProvider: "firstParty" } }))) as Query["initializationResult"],
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (opts.usage ??
        (async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 5, resets_at: null } } }))) as Query["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"],
      close: () => void closed++,
    });
  }) satisfies typeof import("@anthropic-ai/claude-agent-sdk").query;
  return { query, calls, prompts, closed: () => closed };
}

describe("Claude adapter capabilities()", () => {
  it("probes without a model turn: no MCP server, no hook, no tool, no session file; terminal commands left out", async () => {
    const fake = probeQuery();
    const adapter = createClaudeAdapter({ query: fake.query, resolveExecutable: async () => "/bin/claude" });
    const caps = await adapter.capabilities?.({ instanceEnv: { CLAUDE_CONFIG_DIR: "/cfg/work" } });
    assert.ok(caps);
    assert.deepEqual(
      caps.commands.map((c) => c.name),
      ["compact", "context", "dataviz", "review", "usage"],
    );
    assert.deepEqual(caps.account, { email: "a@b.c", organization: null, subscription_type: "max", api_provider: "firstParty" });
    assert.deepEqual(caps.limits, { available: true, windows: [{ id: "five_hour", utilization: 5, resets_at: null }] });
    assert.equal(typeof caps.probed_at, "string");

    const opts = fake.calls[0];
    assert.equal(opts.env?.CLAUDE_CONFIG_DIR, "/cfg/work");
    assert.equal(opts.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.deepEqual(opts.mcpServers, {});
    assert.equal(opts.strictMcpConfig, true);
    assert.deepEqual(opts.allowedTools, []);
    assert.deepEqual(opts.settings, { disableAllHooks: true });
    assert.equal(opts.persistSession, false);
    assert.deepEqual(fake.prompts, ["/clear"], "the only message is the local /clear, which calls no model");
    assert.equal(fake.closed(), 1);
  });

  it("a failing limits call leaves the commands", async () => {
    const fake = probeQuery({
      usage: async () => {
        throw new Error("usage endpoint unavailable");
      },
    });
    const adapter = createClaudeAdapter({ query: fake.query, resolveExecutable: async () => null });
    const caps = await adapter.capabilities?.({ instanceEnv: {} });
    assert.equal(caps?.limits, null);
    assert.equal(caps?.commands.length, 5);
  });

  it("a failed probe offers nothing and is tried again on the next read", async () => {
    let fail = true;
    const fake = probeQuery({
      init: async () => {
        if (fail) throw new Error("not logged in");
        return { commands: LISTED, account: {} };
      },
    });
    const adapter = createClaudeAdapter({ query: fake.query, resolveExecutable: async () => null });
    assert.deepEqual(await adapter.capabilities?.({ instanceEnv: {} }), { commands: [], account: null, limits: null, probed_at: null });
    fail = false;
    assert.equal((await adapter.capabilities?.({ instanceEnv: {} }))?.commands.length, 5);
    assert.equal(fake.calls.length, 2);
  });

  it("serves the account's answer until it is stale, then the older one while it probes again", async () => {
    let clock = 1_000;
    const fake = probeQuery();
    const adapter = createClaudeAdapter({
      query: fake.query,
      resolveExecutable: async () => null,
      capabilitiesTtlMs: 100,
      now: () => clock,
    });
    const first = await adapter.capabilities?.({ instanceEnv: {} });
    await adapter.capabilities?.({ instanceEnv: {} });
    assert.equal(fake.calls.length, 1, "a fresh answer is served from the cache");
    await adapter.capabilities?.({ instanceEnv: { CLAUDE_CONFIG_DIR: "/cfg/other" } });
    assert.equal(fake.calls.length, 2, "another account probes on its own");
    clock += 101;
    const stale = await adapter.capabilities?.({ instanceEnv: {} });
    assert.equal(stale, first, "a stale answer is still served at once");
    assert.equal(fake.calls.length, 3, "and a new probe started");
  });
});

// Each row: two instance envs, and whether the CLI would use the same login
// with both (the CLI's own auth precedence: CLAUDE_CONFIG_DIR, an API key or
// token, a cloud-provider switch, a base URL each select a different one;
// the default config dir named explicitly is the unset case, see buildEnv).
const HOME = process.env.HOME ?? "/home/x";
const LOGIN_ROWS: Array<[string, Record<string, string>, Record<string, string>, boolean]> = [
  ["both default", {}, {}, true],
  ["same config dir", { CLAUDE_CONFIG_DIR: "/cfg/a" }, { CLAUDE_CONFIG_DIR: "/cfg/a" }, true],
  ["the default dir named explicitly", {}, { CLAUDE_CONFIG_DIR: `${HOME}/.claude` }, true],
  ["another config dir", {}, { CLAUDE_CONFIG_DIR: "/cfg/b" }, false],
  ["an API key", {}, { ANTHROPIC_API_KEY: "sk-test" }, false],
  ["two API keys", { ANTHROPIC_API_KEY: "sk-1" }, { ANTHROPIC_API_KEY: "sk-2" }, false],
  ["an auth token", {}, { ANTHROPIC_AUTH_TOKEN: "tok" }, false],
  ["an OAuth token", {}, { CLAUDE_CODE_OAUTH_TOKEN: "oauth" }, false],
  ["Bedrock", {}, { CLAUDE_CODE_USE_BEDROCK: "1" }, false],
  ["Vertex", {}, { CLAUDE_CODE_USE_VERTEX: "1" }, false],
  ["a base URL", {}, { ANTHROPIC_BASE_URL: "https://proxy.example" }, false],
  ["same config dir, one with an API key", { CLAUDE_CONFIG_DIR: "/cfg/a" }, { CLAUDE_CONFIG_DIR: "/cfg/a", ANTHROPIC_API_KEY: "k" }, false],
  ["a Portuni key only", {}, { PORTUNI_TOKEN: "x" }, true],
];

describe("Claude adapter capabilities() per login", () => {
  for (const [name, a, b, same] of LOGIN_ROWS) {
    it(`${name}: ${same ? "one probe" : "a probe each"}`, async () => {
      const fake = probeQuery({
        usage: async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 42, resets_at: null } } }),
      });
      const adapter = createClaudeAdapter({ query: fake.query, resolveExecutable: async () => null });
      await adapter.capabilities?.({ instanceEnv: a, maxAgeMs: 60_000 });
      await adapter.capabilities?.({ instanceEnv: b, maxAgeMs: 60_000 });
      assert.equal(fake.calls.length, same ? 1 : 2);
    });
  }

  it("an API-key instance after the subscription login gets its own limits, not the subscription's", async () => {
    const fake = probeQuery({});
    const query = ((params: { prompt: unknown; options?: Options }) => {
      const apiKey = params.options?.env?.ANTHROPIC_API_KEY !== undefined;
      const inner = probeQuery({
        usage: async () =>
          apiKey
            ? { rate_limits_available: false, rate_limits: null }
            : { rate_limits_available: true, rate_limits: { five_hour: { utilization: 42, resets_at: null } } },
      });
      fake.calls.push(params.options ?? {});
      return inner.query(params);
    }) as typeof fake.query;
    const adapter = createClaudeAdapter({ query, resolveExecutable: async () => null });
    const sub = await adapter.capabilities?.({ instanceEnv: {}, maxAgeMs: 60_000 });
    assert.equal(sub?.limits?.available, true);
    const key = await adapter.capabilities?.({ instanceEnv: { ANTHROPIC_API_KEY: "sk-test" }, maxAgeMs: 60_000 });
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(key?.limits, { available: false, windows: [] });
  });
});

describe("Claude adapter capabilities({ maxAgeMs })", () => {
  it("waits for a fresh answer when the cached one is older, or its limits could not be read", async () => {
    let clock = 1_000;
    let utilization = 5;
    let usageFails = false;
    const fake = probeQuery({
      usage: async () => {
        if (usageFails) throw new Error("usage endpoint unavailable");
        return { rate_limits_available: true, rate_limits: { five_hour: { utilization, resets_at: null } } };
      },
    });
    const adapter = createClaudeAdapter({ query: fake.query, resolveExecutable: async () => null, now: () => clock });
    await adapter.capabilities?.({ instanceEnv: {} });
    utilization = 30;
    clock += 30;
    const young = await adapter.capabilities?.({ instanceEnv: {}, maxAgeMs: 60 });
    assert.equal(young?.limits?.windows[0].utilization, 5, "young enough: the cached answer");
    assert.equal(fake.calls.length, 1);
    clock += 31;
    const fresh = await adapter.capabilities?.({ instanceEnv: {}, maxAgeMs: 60 });
    assert.equal(fresh?.limits?.windows[0].utilization, 30, "older: the new answer, waited for");
    assert.equal(fake.calls.length, 2);

    usageFails = true;
    clock += 61;
    assert.equal((await adapter.capabilities?.({ instanceEnv: {}, maxAgeMs: 60 }))?.limits, null);
    usageFails = false;
    utilization = 50;
    const again = await adapter.capabilities?.({ instanceEnv: {}, maxAgeMs: 60 });
    assert.equal(again?.limits?.windows[0].utilization, 50, "a failed limits read is not served again");
    assert.equal(fake.calls.length, 4);
  });
});

describe("Claude run handle contextUsage()", () => {
  it("asks the live query for the summary breakdown, without a turn", async () => {
    const asked: Array<{ detail?: string } | undefined> = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prompts: string[] = [];
    const query = ((params: { prompt: unknown; options?: Options }) => {
      const prompt = params.prompt as AsyncIterable<SDKUserMessage>;
      void (async () => {
        for await (const m of prompt) prompts.push(typeof m.message.content === "string" ? m.message.content : "");
      })();
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        await held;
        yield* [];
      }
      return queryFrom(gen(), {
        supportedModels: async () => [],
        mcpServerStatus: async () => [],
        getContextUsage: (async (opts?: { detail?: "summary" | "full" }) => {
          asked.push(opts);
          return {
            categories: [
              { name: "Messages", tokens: 900, color: "x", kind: "used" },
              { name: "Free space", tokens: 100, color: "x", kind: "free" },
            ],
            totalTokens: 900,
            maxTokens: 1_000,
            model: "m",
          };
        }) as Query["getContextUsage"],
      });
    }) satisfies typeof import("@anthropic-ai/claude-agent-sdk").query;
    const adapter = createClaudeAdapter({ query, resolveExecutable: async () => null, portuniOrigins: () => [] });
    let ended: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      ended = resolve;
    });
    const handle = await adapter.start(makeRunStart("hi"), (e) => {
      if ("kind" in e && e.kind === "run_ended") ended();
    });
    const breakdown = await handle.contextUsage?.();
    assert.deepEqual(asked, [{ detail: "summary" }]);
    assert.deepEqual(breakdown, {
      categories: [
        { name: "Messages", tokens: 900, kind: "used" },
        { name: "Free space", tokens: 100, kind: "free" },
      ],
      total_tokens: 900,
      max_tokens: 1_000,
      model: "m",
    });
    assert.deepEqual(prompts, ["hi"], "the brief is the only message; the read sent none");
    release();
    await done;
    await handle.close();
    await assert.rejects(() => handle.contextUsage!(), /ended/);
  });
});

// --- command output in a run ----------------------------------------------

function makeRunStart(brief: string): RunStart {
  return {
    sessionId: "S1",
    runId: "R1",
    cwd: "/tmp",
    brief,
    resume: null,
    orientation: "",
    instance: { id: null, env: {} },
    mcp: { url: "http://localhost:4011/mcp", token: "tok", homeNodeId: "N1", headers: { "X-Portuni-Spawn-Id": "S1" } },
    policy: "default",
    portuniRoot: "/tmp",
    mirrors: ["/tmp"],
    model: null,
    effort: null,
  };
}

const ZERO = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };

async function runScript(brief: string, script: SDKMessage[]): Promise<Extract<CanonicalEvent, { kind: "assistant_message" }>[]> {
  const events: (CanonicalEvent | DeltaFrame)[] = [];
  let ended: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    ended = resolve;
  });
  const query = ((_params: { prompt: unknown; options?: Options }) => {
    async function* gen(): AsyncGenerator<SDKMessage, void> {
      yield* script;
    }
    return queryFrom(gen(), { supportedModels: async () => [], mcpServerStatus: async () => [] });
  }) satisfies typeof import("@anthropic-ai/claude-agent-sdk").query;
  const adapter = createClaudeAdapter({ query, resolveExecutable: async () => null, portuniOrigins: () => [] });
  const handle = await adapter.start(makeRunStart(brief), (e) => {
    events.push(e);
    if ("kind" in e && e.kind === "run_ended") ended();
  });
  await done;
  await handle.close();
  return events.filter((e): e is Extract<CanonicalEvent, { kind: "assistant_message" }> => "kind" in e && e.kind === "assistant_message");
}

function result(): SDKMessage {
  return sdkMessage({ type: "result", subtype: "success", is_error: false, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, session_id: "s1" });
}

describe("Claude adapter: a slash command's output", () => {
  it("becomes a command row; the model's own reply stays a reply", async () => {
    const replies = await runScript("/compact", [
      sdkMessage({
        type: "assistant",
        local_command_run: { command: "compact", args: "" },
        local_command_outcome: { kind: "failed" },
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Error: No messages to compact" }], usage: ZERO },
        parent_tool_use_id: null,
        session_id: "s1",
      } as never),
      result(),
      sdkMessage({
        type: "assistant",
        message: { role: "assistant", model: "claude-opus-5", content: [{ type: "text", text: "Hotovo." }], usage: ZERO },
        parent_tool_use_id: null,
        session_id: "s1",
      }),
      result(),
    ]);
    assert.deepEqual(
      replies.map((r) => r.payload),
      [
        { text: "Error: No messages to compact", command: { name: "compact", failed: true } },
        { text: "Hotovo." },
      ],
    );
  });

  it("a CLI that does not name the command: the synthetic answer to a slash message is its output", async () => {
    const replies = await runScript("/usage", [
      sdkMessage({
        type: "assistant",
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Total cost: $0" }], usage: ZERO },
        parent_tool_use_id: null,
        session_id: "s1",
      }),
      result(),
    ]);
    assert.deepEqual(replies.map((r) => r.payload), [{ text: "Total cost: $0", command: { name: "usage" } }]);
  });

  it("a notice for a command that did not run is failed command output, named by the message", async () => {
    const replies = await runScript("/foo", [
      sdkMessage({
        type: "assistant",
        local_command_source: "<local-command-stderr>Unknown command: /foo</local-command-stderr>",
        local_command_outcome: { kind: "unknown" },
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Unknown command: /foo" }], usage: ZERO },
        parent_tool_use_id: null,
        session_id: "s1",
      } as never),
      result(),
    ]);
    assert.deepEqual(replies.map((r) => r.payload), [{ text: "Unknown command: /foo", command: { name: "foo", failed: true } }]);
  });

  it("a slash message's output after the previous turn's result still counts", async () => {
    const replies = await runScript("/usage", [
      result(),
      sdkMessage({
        type: "assistant",
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Total cost: $0" }], usage: ZERO },
        parent_tool_use_id: null,
        session_id: "s1",
      }),
      result(),
    ]);
    assert.deepEqual(replies.map((r) => r.payload), [{ text: "Total cost: $0", command: { name: "usage" } }]);
  });

  it("a synthetic API error after an ordinary message is still no row", async () => {
    const replies = await runScript("Fix it", [
      sdkMessage({
        type: "assistant",
        error: "overloaded",
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: Overloaded" }], usage: ZERO },
        parent_tool_use_id: null,
        session_id: "s1",
      }),
    ]);
    assert.deepEqual(replies, []);
  });
});

describe("capEventPayload keeps a command row's marker", () => {
  it("stores the command next to the capped text", () => {
    assert.deepEqual(
      capEventPayload({ kind: "assistant_message", payload: { text: "x", command: { name: "usage" } } }),
      { kind: "assistant_message", payload: { text: "x", command: { name: "usage" } } },
    );
    assert.deepEqual(capEventPayload({ kind: "assistant_message", payload: { text: "y" } }), {
      kind: "assistant_message",
      payload: { text: "y" },
    });
  });
});
