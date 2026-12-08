// What a Claude thread without its own model or effort runs on, and where
// that comes from (domain/runner/claude-defaults.ts, the adapter's
// defaults()): the composer names both before the first run.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ModelInfo, ModelUsage, Options, Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { noMessages, queryFrom, sdkMessage, type SdkMessageFixture } from "./helpers/sdk-fakes.js";
import { claudeModelDefaultEffort, resolveClaudeDefaults } from "../apps/server/domain/runner/claude-defaults.js";
import { createClaudeAdapter } from "../apps/server/domain/runner/adapters/claude.js";
import type { RunnerModel } from "../apps/server/domain/runner/types.js";

const MODELS: RunnerModel[] = [
  {
    id: "default",
    displayName: "Default (recommended)",
    description: "Opus 5.5",
    supportsEffort: true,
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
    resolvedModel: "claude-opus-5-5",
  },
  { id: "sonnet", displayName: "Sonnet", description: "", supportsEffort: true, effortLevels: ["low", "high"], resolvedModel: "claude-sonnet-5" },
  { id: "haiku", displayName: "Haiku", description: "", supportsEffort: false, effortLevels: [], resolvedModel: "claude-haiku-4-5" },
];

const base = {
  model: null,
  instanceEnv: {},
  instanceDefaults: null,
  settings: null,
  settingsPath: "/home/u/.claude/settings.json",
  models: MODELS,
};

describe("resolveClaudeDefaults", () => {
  it("with nothing set: the account's default model from the runner's list and that model's own effort", () => {
    assert.deepEqual(resolveClaudeDefaults(base), {
      model: { value: "claude-opus-5-5", source: "account", detail: null },
      effort: { value: "medium", source: "model", detail: null },
    });
  });

  it("a model in the settings file wins over the account's, and names the file", () => {
    const d = resolveClaudeDefaults({ ...base, settings: { model: "sonnet" } });
    assert.deepEqual(d.model, { value: "sonnet", source: "settings", detail: "/home/u/.claude/settings.json" });
    assert.deepEqual(d.effort, { value: "high", source: "model", detail: null });
  });

  it("ANTHROPIC_MODEL wins over the settings file; the instance's own default wins over both", () => {
    const env = { ANTHROPIC_MODEL: "haiku" };
    assert.deepEqual(resolveClaudeDefaults({ ...base, instanceEnv: env, settings: { model: "sonnet" } }).model, {
      value: "haiku",
      source: "env",
      detail: "ANTHROPIC_MODEL",
    });
    assert.deepEqual(
      resolveClaudeDefaults({ ...base, instanceEnv: env, instanceDefaults: { model: "opus" }, settings: { model: "sonnet" } }).model,
      { value: "opus", source: "instance", detail: null },
    );
  });

  it("an effort set in the settings file is the default, the model's own entry before the top-level key", () => {
    const settings = { effortLevel: "low", modelSettings: { "claude-opus-5-5": { effortLevel: "xhigh" } } };
    assert.deepEqual(resolveClaudeDefaults({ ...base, settings }).effort, {
      value: "xhigh",
      source: "settings",
      detail: "/home/u/.claude/settings.json",
    });
    assert.deepEqual(resolveClaudeDefaults({ ...base, model: "sonnet", settings }).effort, {
      value: "low",
      source: "settings",
      detail: "/home/u/.claude/settings.json",
    });
  });

  it("the instance's effort wins over the settings file; CLAUDE_CODE_EFFORT_LEVEL wins over both, as it overrides --effort", () => {
    const settings = { effortLevel: "low" };
    assert.deepEqual(resolveClaudeDefaults({ ...base, model: "sonnet", instanceDefaults: { effort: "high" }, settings }).effort, {
      value: "high",
      source: "instance",
      detail: null,
    });
    const env = { CLAUDE_CODE_EFFORT_LEVEL: "max" };
    assert.deepEqual(resolveClaudeDefaults({ ...base, instanceEnv: env, settings }).effort, {
      value: "max",
      source: "env",
      detail: "CLAUDE_CODE_EFFORT_LEVEL",
    });
    assert.deepEqual(resolveClaudeDefaults({ ...base, instanceEnv: env, instanceDefaults: { effort: "high" }, settings }).effort, {
      value: "max",
      source: "env",
      detail: "CLAUDE_CODE_EFFORT_LEVEL",
    });
  });

  it("the settings file's env block is the run's environment, over the instance's", () => {
    const settings = { env: { ANTHROPIC_MODEL: "sonnet", CLAUDE_CODE_EFFORT_LEVEL: "low" } };
    assert.deepEqual(resolveClaudeDefaults({ ...base, settings }), {
      model: { value: "sonnet", source: "settings", detail: "/home/u/.claude/settings.json" },
      effort: { value: "low", source: "settings", detail: "/home/u/.claude/settings.json" },
    });
    const instanceEnv = { ANTHROPIC_MODEL: "haiku", CLAUDE_CODE_EFFORT_LEVEL: "max" };
    assert.deepEqual(resolveClaudeDefaults({ ...base, instanceEnv, settings }).model.value, "sonnet");
    assert.deepEqual(resolveClaudeDefaults({ ...base, instanceEnv, settings }).effort.value, "low");
    // An empty value in the block unsets the instance's variable.
    const unset = resolveClaudeDefaults({ ...base, instanceEnv, settings: { env: { ANTHROPIC_MODEL: "", CLAUDE_CODE_EFFORT_LEVEL: "" } } });
    assert.deepEqual(unset, {
      model: { value: "claude-opus-5-5", source: "account", detail: null },
      effort: { value: "medium", source: "model", detail: null },
    });
    // The instance's own model is --model, which overrides ANTHROPIC_MODEL wherever it is set.
    assert.deepEqual(resolveClaudeDefaults({ ...base, instanceDefaults: { model: "opus" }, settings }).model, {
      value: "opus",
      source: "instance",
      detail: null,
    });
  });

  it("the effort default follows the thread's own model; a model without effort has none", () => {
    assert.deepEqual(resolveClaudeDefaults({ ...base, model: "sonnet" }).effort, { value: "high", source: "model", detail: null });
    assert.deepEqual(resolveClaudeDefaults({ ...base, model: "haiku" }).effort, { value: null, source: "model", detail: null });
  });

  it("without the runner's list the account's default is unknown, never guessed", () => {
    assert.deepEqual(resolveClaudeDefaults({ ...base, models: [] }), {
      model: { value: null, source: "account", detail: null },
      effort: { value: null, source: "model", detail: null },
    });
  });

  it("a top-level effortLevel in the user settings does not count for Opus 5.5 and Sonnet 5.5; it still does for older models", () => {
    const settings = { effortLevel: "high" };
    assert.deepEqual(resolveClaudeDefaults({ ...base, settings }).effort, { value: "medium", source: "model", detail: null });
    assert.deepEqual(resolveClaudeDefaults({ ...base, model: "claude-sonnet-5-5", settings }).effort, {
      value: "medium",
      source: "model",
      detail: null,
    });
    assert.deepEqual(resolveClaudeDefaults({ ...base, model: "sonnet", settings }).effort, {
      value: "high",
      source: "settings",
      detail: "/home/u/.claude/settings.json",
    });
    // The level saved for the model itself still applies to Opus 5.5.
    const perModel = { effortLevel: "high", modelSettings: { "claude-opus-5-5": { effortLevel: "low" } } };
    assert.deepEqual(resolveClaudeDefaults({ ...base, settings: perModel }).effort.value, "low");
  });

  it("with the model unknown, the top-level effortLevel is not claimed", () => {
    assert.deepEqual(resolveClaudeDefaults({ ...base, models: [], settings: { effortLevel: "high" } }).effort, {
      value: null,
      source: "model",
      detail: null,
    });
  });

  it("values of the wrong shape count as unset", () => {
    const d = resolveClaudeDefaults({ ...base, instanceEnv: { CLAUDE_CODE_EFFORT_LEVEL: "unset" }, settings: { model: 3, effortLevel: "huge" } });
    assert.deepEqual(d.model.source, "account");
    assert.deepEqual(d.effort, { value: "medium", source: "model", detail: null });
  });
});

describe("resolveClaudeDefaults: managed settings, auto, the organization's effort", () => {

  it("the managed tier's model wins over the user settings file with no detail; ANTHROPIC_MODEL still wins", () => {
    const managed = { settings: { model: "claude-opus-4-7" } };
    assert.deepEqual(resolveClaudeDefaults({ ...base, settings: { model: "sonnet" }, managed }).model, {
      value: "claude-opus-4-7",
      source: "managed",
      detail: null,
    });
    assert.deepEqual(
      resolveClaudeDefaults({ ...base, instanceEnv: { ANTHROPIC_MODEL: "haiku" }, managed }).model.source,
      "env",
    );
  });

  it("the managed env block is written over the user one", () => {
    const managed = { settings: { env: { ANTHROPIC_MODEL: "claude-opus-4-7", CLAUDE_CODE_EFFORT_LEVEL: "low" } } };
    const d = resolveClaudeDefaults({
      ...base,
      settings: { env: { ANTHROPIC_MODEL: "sonnet", CLAUDE_CODE_EFFORT_LEVEL: "high" } },
      instanceDefaults: { effort: "max" },
      managed,
    });
    assert.deepEqual(d.model, { value: "claude-opus-4-7", source: "managed", detail: null });
    assert.deepEqual(d.effort, { value: "low", source: "managed", detail: null });
  });

  it("the managed tier's effort wins over the user file's, per model and top-level alike", () => {
    const perModel = resolveClaudeDefaults({
      ...base,
      settings: { modelSettings: { "claude-opus-5-5": { effortLevel: "low" } } },
      managed: { settings: { modelSettings: { "claude-opus-5-5": { effortLevel: "xhigh" } } } },
    });
    assert.deepEqual(perModel.effort, { value: "xhigh", source: "managed", detail: null });
    const legacy = resolveClaudeDefaults({
      ...base,
      model: "sonnet",
      settings: { effortLevel: "low" },
      managed: { settings: { effortLevel: "medium" } },
    });
    assert.deepEqual(legacy.effort, { value: "medium", source: "managed", detail: null });
  });

  it("a top-level effortLevel in managed settings applies to every model, Opus 5.5 and an unknown model too", () => {
    const managed = { settings: { effortLevel: "low" } };
    for (const model of [null, "claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-4-7"]) {
      assert.deepEqual(resolveClaudeDefaults({ ...base, model, managed }).effort, { value: "low", source: "managed", detail: null }, String(model));
    }
    assert.deepEqual(resolveClaudeDefaults({ ...base, models: [], managed }).effort, { value: "low", source: "managed", detail: null });
  });

  it("CLAUDE_CODE_EFFORT_LEVEL=auto is the model's own default, and still wins over the instance and the settings", () => {
    const d = resolveClaudeDefaults({
      ...base,
      instanceEnv: { CLAUDE_CODE_EFFORT_LEVEL: "auto" },
      instanceDefaults: { effort: "max" },
      settings: { modelSettings: { "claude-opus-5-5": { effortLevel: "low" } } },
    });
    assert.deepEqual(d.effort, { value: "medium", source: "env", detail: "CLAUDE_CODE_EFFORT_LEVEL" });
    const haiku = resolveClaudeDefaults({ ...base, model: "haiku", instanceEnv: { CLAUDE_CODE_EFFORT_LEVEL: "auto" } });
    assert.equal(haiku.effort.value, null);
  });

  it("without the runner's list a Haiku model has no effort", () => {
    const d = resolveClaudeDefaults({ ...base, models: [], model: "claude-haiku-4-5" });
    assert.deepEqual(d.effort, { value: null, source: "model", detail: null });
  });

  it("the effort a run of the account got stands for the organization's default; anything set still wins", () => {
    const accountEfforts = { "claude-opus-5-5": "high" as const };
    assert.deepEqual(resolveClaudeDefaults({ ...base, accountEfforts }).effort, {
      value: "high",
      source: "organization",
      detail: null,
    });
    assert.equal(resolveClaudeDefaults({ ...base, accountEfforts, model: "sonnet" }).effort.source, "model");
    assert.equal(resolveClaudeDefaults({ ...base, accountEfforts, instanceDefaults: { effort: "low" } }).effort.source, "instance");
  });
});

describe("claudeModelDefaultEffort", () => {
  it("follows Claude Code's documented defaults; an alias gives null", () => {
    assert.equal(claudeModelDefaultEffort("claude-opus-5-5"), "medium");
    assert.equal(claudeModelDefaultEffort("claude-sonnet-5-5"), "medium");
    assert.equal(claudeModelDefaultEffort("claude-opus-4-7"), "xhigh");
    assert.equal(claudeModelDefaultEffort("claude-sonnet-5"), "high");
    assert.equal(claudeModelDefaultEffort("opus"), null);
    assert.equal(claudeModelDefaultEffort("claude-haiku-4-5"), null);
  });
});

describe("Claude adapter defaults()", () => {
  function probeQuery(models: () => ReturnType<Query["supportedModels"]>) {
    const calls: Options[] = [];
    let closed = 0;
    const query = ((params: { prompt: unknown; options?: Options }) => {
      calls.push(params.options ?? {});
      return queryFrom(noMessages(), { supportedModels: models, close: () => void closed++ });
    }) satisfies typeof import("@anthropic-ai/claude-agent-sdk").query;
    return { query, calls, closed: () => closed };
  }

  it("asks the runner for its list once before any run, with the instance's env, and closes the probe", async () => {
    const fake = probeQuery(async () => [
      { value: "default", displayName: "Default (recommended)", description: "Opus 5.5", resolvedModel: "claude-opus-5-5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
    ]);
    const reads: string[] = [];
    const adapter = createClaudeAdapter({
      query: fake.query,
      resolveExecutable: async () => "/bin/claude",
      readSettings: async (path) => {
        reads.push(path);
        return { effortLevel: "high" };
      },
      readManagedSettings: async () => null,
    });
    const input = { model: null, instanceEnv: { CLAUDE_CONFIG_DIR: "/cfg/work" }, instanceDefaults: null };
    const first = await adapter.defaults?.(input);
    assert.deepEqual(first, {
      model: { value: "claude-opus-5-5", source: "account", detail: null },
      effort: { value: "medium", source: "model", detail: null },
    });
    assert.deepEqual(reads, ["/cfg/work/settings.json"]);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].env?.CLAUDE_CONFIG_DIR, "/cfg/work");
    // No settings file and no hooks: reading the defaults never runs a
    // SessionStart (or any other) hook of the user's.
    assert.deepEqual(fake.calls[0].settingSources, []);
    assert.deepEqual(fake.calls[0].settings, { disableAllHooks: true });
    assert.equal(fake.closed(), 1);
    await adapter.defaults?.(input);
    assert.equal(fake.calls.length, 1, "the list is cached after the first answer");
    assert.equal((await adapter.models()).find((m) => m.id === "default")?.resolvedModel, "claude-opus-5-5");
  });

  it("a probe that fails answers without the account's default and is tried again next time", async () => {
    const fake = probeQuery(async () => {
      throw new Error("not logged in");
    });
    const adapter = createClaudeAdapter({ query: fake.query, resolveExecutable: async () => null, readSettings: async () => null,
      readManagedSettings: async () => null });
    const input = { model: null, instanceEnv: {}, instanceDefaults: null };
    assert.deepEqual((await adapter.defaults?.(input))?.model, { value: null, source: "account", detail: null });
    await adapter.defaults?.(input);
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.closed(), 2);
  });

  it("each account (CLAUDE_CONFIG_DIR) gets its own probe and its own default model", async () => {
    const byDir: Record<string, string> = { "/accountA": "claude-opus-5-5", "/accountB": "claude-sonnet-5" };
    const calls: Options[] = [];
    const query = ((params: { prompt: unknown; options?: Options }) => {
      calls.push(params.options ?? {});
      const resolvedModel = byDir[params.options?.env?.CLAUDE_CONFIG_DIR ?? ""];
      return queryFrom(noMessages(), {
        supportedModels: async () => [
          { value: "default", displayName: "Default", description: "", resolvedModel, supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
        ],
        close: () => undefined,
      });
    }) satisfies typeof import("@anthropic-ai/claude-agent-sdk").query;
    const adapter = createClaudeAdapter({ query, resolveExecutable: async () => null, readSettings: async () => null,
      readManagedSettings: async () => null });
    const a = await adapter.defaults?.({ model: null, instanceEnv: { CLAUDE_CONFIG_DIR: "/accountA" }, instanceDefaults: null });
    const b = await adapter.defaults?.({ model: null, instanceEnv: { CLAUDE_CONFIG_DIR: "/accountB" }, instanceDefaults: null });
    assert.deepEqual(a?.model.value, "claude-opus-5-5");
    assert.deepEqual(a?.effort.value, "medium");
    assert.deepEqual(b?.model.value, "claude-sonnet-5");
    assert.deepEqual(b?.effort.value, "high");
    assert.equal(calls.length, 2);
    await adapter.defaults?.({ model: null, instanceEnv: { CLAUDE_CONFIG_DIR: "/accountA" }, instanceDefaults: null });
    assert.equal(calls.length, 2, "each account's list is cached");
  });

  it("a probe whose start throws, or whose executable lookup fails, is tried again next time", async () => {
    let calls = 0;
    const query = (() => {
      calls++;
      throw new Error("spawn failed");
    }) satisfies typeof import("@anthropic-ai/claude-agent-sdk").query;
    const adapter = createClaudeAdapter({ query, resolveExecutable: async () => null, readSettings: async () => null,
      readManagedSettings: async () => null });
    const input = { model: null, instanceEnv: {}, instanceDefaults: null };
    assert.deepEqual((await adapter.defaults?.(input))?.model, { value: null, source: "account", detail: null });
    assert.deepEqual((await adapter.defaults?.(input))?.model, { value: null, source: "account", detail: null });
    assert.equal(calls, 2);

    let lookups = 0;
    const fake = probeQuery(async () => []);
    const noExecutable = createClaudeAdapter({
      query: fake.query,
      resolveExecutable: async () => {
        lookups++;
        throw new Error("lookup failed");
      },
      readSettings: async () => null,
      readManagedSettings: async () => null,
    });
    assert.equal((await noExecutable.defaults?.(input))?.model.value, null);
    assert.equal((await noExecutable.defaults?.(input))?.model.value, null);
    assert.equal(lookups, 2);
    assert.equal(fake.calls.length, 0);
  });

  it("a probe that does not answer in time is closed and answered without it", async () => {
    const fake = probeQuery(() => new Promise(() => undefined));
    const adapter = createClaudeAdapter({
      query: fake.query,
      resolveExecutable: async () => null,
      readSettings: async () => null,
      readManagedSettings: async () => null,
      modelsProbeTimeoutMs: 10,
    });
    const d = await adapter.defaults?.({ model: null, instanceEnv: {}, instanceDefaults: null });
    assert.equal(d?.model.value, null);
    assert.equal(fake.closed(), 1);
  });

  it("models() answers each account's own list once it has one", async () => {
    const byDir: Record<string, boolean> = { "/accountA": false, "/accountB": true };
    const query = ((params: { prompt: unknown; options?: Options }) =>
      queryFrom(noMessages(), {
        supportedModels: async () => [
          {
            value: "default",
            displayName: "Default",
            description: "",
            resolvedModel: "claude-opus-5-5",
            supportsEffort: byDir[params.options?.env?.CLAUDE_CONFIG_DIR ?? ""],
            supportedEffortLevels: [],
          },
        ],
        close: () => undefined,
      })) satisfies typeof import("@anthropic-ai/claude-agent-sdk").query;
    const adapter = createClaudeAdapter({
      query,
      resolveExecutable: async () => null,
      readSettings: async () => null,
      readManagedSettings: async () => null,
    });
    const envA = { CLAUDE_CONFIG_DIR: "/accountA" };
    const envB = { CLAUDE_CONFIG_DIR: "/accountB" };
    await adapter.defaults?.({ model: null, instanceEnv: envA, instanceDefaults: null });
    await adapter.defaults?.({ model: null, instanceEnv: envB, instanceDefaults: null });
    assert.equal((await adapter.models({ instanceEnv: envA }))[0].supportsEffort, false);
    assert.equal((await adapter.models({ instanceEnv: envB }))[0].supportsEffort, true);
    assert.equal((await adapter.models())[0].supportsEffort, false, "without an account: the first list seen");
  });

  it("defaults() reads the managed tier", async () => {
    const adapter = createClaudeAdapter({
      query: probeQuery(async () => []).query,
      resolveExecutable: async () => null,
      readSettings: async () => ({ model: "sonnet" }),
      readManagedSettings: async () => ({ settings: { model: "claude-opus-4-7" } }),
    });
    const d = await adapter.defaults?.({ model: null, instanceEnv: {}, instanceDefaults: null });
    assert.deepEqual(d?.model, { value: "claude-opus-4-7", source: "managed", detail: null });
    assert.deepEqual(d?.effort, { value: "xhigh", source: "model", detail: null });
  });

  // A run that sets no effort reports, on its turns' hooks, the effort the
  // CLI applied: the organization's default for the model.
  // The fake CLI's messages come in order, one emit() at a time; a hook
  // is answered at once, as the SDK answers a control request.
  function runQuery(model: string, after: SdkMessageFixture[] = []) {
    let options: Options | undefined;
    const queue: Array<{ msg: SDKMessage; consumed: () => void }> = [];
    let wake: (() => void) | null = null;
    let finished = false;
    const emit = (msg: SdkMessageFixture) =>
      new Promise<void>((consumed) => {
        queue.push({ msg: sdkMessage(msg), consumed });
        wake?.();
      });
    const finish = () => {
      finished = true;
      wake?.();
    };
    const list = async (): Promise<ModelInfo[]> => [
      { value: "default", displayName: "Default", description: "", resolvedModel: "claude-opus-5-5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
    ];
    const query = ((params: { prompt: unknown; options?: Options }) => {
      options = params.options;
      async function* gen(): AsyncGenerator<SDKMessage, void> {
        for (;;) {
          const next = queue.shift();
          if (next) {
            yield next.msg;
            next.consumed();
            continue;
          }
          if (finished) return;
          await new Promise<void>((resolve) => (wake = resolve));
          wake = null;
        }
      }
      return queryFrom(gen(), {
        supportedModels: list,
        mcpServerStatus: async () => [],
        setModel: async () => undefined,
        interrupt: async () => undefined,
        close: () => finish(),
      });
    }) satisfies typeof import("@anthropic-ai/claude-agent-sdk").query;
    const initConsumed = (async () => {
      await emit({ type: "system", subtype: "init", session_id: "agent-1", model, tools: [], mcp_servers: [] });
      for (const msg of after) await emit(msg);
    })();
    const hook = async (level: string, extra: Record<string, unknown> = {}) => {
      const stopHook = options?.hooks?.Stop?.[0]?.hooks[0];
      assert.ok(stopHook, "a run registers a Stop hook");
      await stopHook({ hook_event_name: "Stop", effort: { level }, ...extra } as never, undefined, { signal: new AbortController().signal });
    };
    const result = (
      subtype: "success" | "error_during_execution" = "success",
      modelUsage: Record<string, Partial<ModelUsage>> = { [model]: {} },
    ) =>
      emit({ type: "result", subtype, is_error: subtype !== "success", result: "", num_turns: 1, duration_ms: 0, session_id: "agent-1", uuid: "r-1", usage: {}, total_cost_usd: 0, modelUsage });
    // A turn's end: its Stop hook, then its result.
    const stop = async (level: string) => {
      await hook(level);
      await result();
    };
    return { query, initConsumed, finish, stop, hook, result, emit };
  }

  const skillMessage = {
    type: "assistant",
    parent_tool_use_id: null,
    session_id: "agent-1",
    uuid: "u-1",
    message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "t1", name: "Skill", input: { skill: "fast" } }], usage: {} },
  } satisfies SdkMessageFixture;

  function runStart(effort: "low" | null, model: string | null = null, brief = "hi") {
    return {
      sessionId: "S1",
      runId: "R1",
      cwd: "/tmp",
      brief,
      resume: null,
      orientation: "",
      instance: { id: null, env: {} },
      mcp: { url: "http://localhost/mcp", token: "t", homeNodeId: "N1", headers: {} },
      policy: "default" as const,
      portuniRoot: "/tmp",
      mirrors: [],
      model,
      effort,
    };
  }

  it("learns the account's default effort for a model from a run that set none", async () => {
    const fake = runQuery("claude-opus-5-5[1m]");
    const adapter = createClaudeAdapter({
      query: fake.query,
      resolveExecutable: async () => null,
      readSettings: async () => null,
      readManagedSettings: async () => null,
      closeGraceMs: 0,
      closeTermMs: 0,
      closeTimeoutMs: 0,
    });
    const handle = await adapter.start(runStart(null), () => undefined);
    await fake.initConsumed;
    await fake.stop("high");
    fake.finish();
    await handle.close();
    const d = await adapter.defaults?.({ model: null, instanceEnv: {}, instanceDefaults: null });
    assert.deepEqual(d?.effort, { value: "high", source: "organization", detail: null });
  });

  it("a run whose effort was set teaches nothing", async () => {
    const fake = runQuery("claude-opus-5-5");
    const adapter = createClaudeAdapter({
      query: fake.query,
      resolveExecutable: async () => null,
      readSettings: async () => null,
      readManagedSettings: async () => null,
      closeGraceMs: 0,
      closeTermMs: 0,
      closeTimeoutMs: 0,
    });
    const handle = await adapter.start(runStart("low"), () => undefined);
    await fake.initConsumed;
    await fake.stop("low");
    fake.finish();
    await handle.close();
    const d = await adapter.defaults?.({ model: null, instanceEnv: {}, instanceDefaults: null });
    assert.deepEqual(d?.effort, { value: "medium", source: "model", detail: null });
  });

  // #611 Codex review: a run with no model of its own learns which model it
  // runs on only from its init message, so whether its effort is set (per
  // model, or by the top-level key that counts only for some models) is
  // decided then -- a level set for that model is the user's, not the
  // organization's, and must not outlive the setting. Expected values follow
  // Claude Code's model-config page ("Adjust effort level"): a modelSettings
  // entry sets the model's effort; the top-level effortLevel does not count
  // for Opus 5.5 in the user file and applies to every model in managed
  // settings.
  const learning: Array<{
    name: string;
    model: string | null;
    initModel: string;
    settings: Record<string, unknown> | null;
    managed?: Record<string, unknown>;
    learned: boolean;
  }> = [
    { name: "user modelSettings for the init model", model: null, initModel: "claude-opus-5-5", settings: { modelSettings: { "claude-opus-5-5": { effortLevel: "low" } } }, learned: false },
    { name: "managed modelSettings for the init model", model: null, initModel: "claude-opus-5-5", settings: null, managed: { modelSettings: { "claude-opus-5-5": { effortLevel: "low" } } }, learned: false },
    { name: "modelSettings for the init model, init carrying [1m]", model: null, initModel: "claude-opus-5-5[1m]", settings: { modelSettings: { "claude-opus-5-5": { effortLevel: "low" } } }, learned: false },
    { name: "modelSettings under the [1m] id the init message names", model: null, initModel: "claude-opus-5-5[1m]", settings: { modelSettings: { "claude-opus-5-5[1m]": { effortLevel: "low" } } }, learned: false },
    { name: "modelSettings under the thread's alias", model: "opus", initModel: "claude-opus-5-5", settings: { modelSettings: { opus: { effortLevel: "low" } } }, learned: false },
    { name: "top-level effortLevel, an init model it counts for", model: null, initModel: "claude-opus-4-7", settings: { effortLevel: "low" }, learned: false },
    { name: "managed top-level effortLevel, Opus 5.5 (counts for every model)", model: null, initModel: "claude-opus-5-5", settings: null, managed: { effortLevel: "low" }, learned: false },
    { name: "top-level effortLevel, Opus 5.5 (does not count)", model: null, initModel: "claude-opus-5-5", settings: { effortLevel: "low" }, learned: true },
    { name: "modelSettings for another model only", model: null, initModel: "claude-opus-5-5", settings: { modelSettings: { "claude-sonnet-5": { effortLevel: "low" } } }, learned: true },
    { name: "nothing set", model: null, initModel: "claude-opus-5-5", settings: null, learned: true },
    // The CLI matches a modelSettings key "with its dated, [1m], Bedrock and
    // Vertex spellings" (SDK Settings.modelSettings): a run on such an id
    // cannot tell what is set for it, and a key in such a spelling names
    // the model too.
    { name: "Vertex id, modelSettings under the plain id", model: null, initModel: "claude-opus-5-5@20261001", settings: { modelSettings: { "claude-opus-5-5": { effortLevel: "low" } } }, learned: false },
    { name: "Vertex id, nothing set", model: null, initModel: "claude-opus-5-5@20261001", settings: null, learned: false },
    { name: "dated id, modelSettings under the plain id", model: "claude-sonnet-4-5-20250929", initModel: "claude-sonnet-4-5-20250929", settings: { modelSettings: { "claude-sonnet-4-5": { effortLevel: "low" } } }, learned: false },
    { name: "Bedrock id, modelSettings under the plain id", model: null, initModel: "us.anthropic.claude-opus-5-5-v1:0", settings: { modelSettings: { "claude-opus-5-5": { effortLevel: "low" } } }, learned: false },
    { name: "Bedrock id of an older model, top-level effortLevel", model: null, initModel: "us.anthropic.claude-opus-4-7-v1:0", settings: { effortLevel: "low" }, learned: false },
    { name: "plain id, modelSettings under a dated spelling", model: null, initModel: "claude-opus-5-5", settings: { modelSettings: { "claude-opus-5-5-20261001": { effortLevel: "low" } } }, learned: false },
    { name: "plain id, managed modelSettings under a Bedrock spelling", model: null, initModel: "claude-opus-5-5", settings: null, managed: { modelSettings: { "us.anthropic.claude-opus-5-5-v1:0": { effortLevel: "low" } } }, learned: false },
    { name: "top-level effortLevel, Sonnet 5.5 (not exempt by the docs)", model: null, initModel: "claude-sonnet-5-5", settings: { effortLevel: "low" }, learned: false },
    // A cap clamps "a model default" too; an agent, ultracode or a fallback
    // model sets the turn's level or model (SDK Settings).
    { name: "user maxEffortLevel", model: null, initModel: "claude-opus-4-7", settings: { maxEffortLevel: "low" }, learned: false },
    { name: "managed maxEffortLevel", model: null, initModel: "claude-opus-4-7", settings: null, managed: { maxEffortLevel: "low" }, learned: false },
    { name: "per-model maxEffortLevel", model: null, initModel: "claude-opus-4-7", settings: { modelSettings: { "claude-opus-4-7": { maxEffortLevel: "low" } } }, learned: false },
    { name: "a main-thread agent in settings", model: null, initModel: "claude-opus-5-5", settings: { agent: "fast" }, learned: false },
    { name: "ultracode in settings", model: null, initModel: "claude-opus-5-5", settings: { ultracode: true }, learned: false },
    { name: "a fallback model in settings", model: null, initModel: "claude-opus-5-5", settings: { fallbackModel: ["claude-opus-4-7"] }, learned: false },
    { name: "ultracode off and an empty agent", model: null, initModel: "claude-opus-5-5", settings: { ultracode: false, agent: "" }, learned: true },
  ];
  for (const c of learning) {
    it(`learning the organization's effort before any defaults(): ${c.name} -> ${c.learned ? "learned" : "not learned"}`, async () => {
      const fake = runQuery(c.initModel);
      let settings: Record<string, unknown> | null = c.settings;
      let managed: Record<string, unknown> | null = c.managed ?? null;
      const adapter = createClaudeAdapter({
        query: fake.query,
        resolveExecutable: async () => null,
        readSettings: async () => settings,
        readManagedSettings: async () => (managed ? { settings: managed } : null),
        closeGraceMs: 0,
        closeTermMs: 0,
        closeTimeoutMs: 0,
      });
      const handle = await adapter.start(runStart(null, c.model), () => undefined);
      await fake.initConsumed;
      await fake.stop("low");
      fake.finish();
      await handle.close();
      // The setting removed: only a learned value can still say "low".
      settings = null;
      managed = null;
      const base = c.initModel.replace(/\[1m\]$/, "");
      const d = await adapter.defaults?.({ model: base, instanceEnv: {}, instanceDefaults: null });
      if (c.learned) assert.deepEqual(d?.effort, { value: "low", source: "organization", detail: null });
      else assert.notEqual(d?.effort.source, "organization", JSON.stringify(d?.effort));
    });
  }

  function learningAdapter(fake: ReturnType<typeof runQuery>) {
    return createClaudeAdapter({
      query: fake.query,
      resolveExecutable: async () => null,
      readSettings: async () => null,
      readManagedSettings: async () => null,
      closeGraceMs: 0,
      closeTermMs: 0,
      closeTimeoutMs: 0,
    });
  }

  const opusDefault = { model: "claude-opus-5-5", instanceEnv: {}, instanceDefaults: null };

  it("a slash command (/effort, /model, a skill) sets the turn's level: nothing is learned", async () => {
    const fake = runQuery("claude-opus-5-5");
    const adapter = learningAdapter(fake);
    const handle = await adapter.start(runStart(null, null, "/effort low"), () => undefined);
    await fake.initConsumed;
    await fake.stop("low");
    fake.finish();
    await handle.close();
    assert.deepEqual((await adapter.defaults?.(opusDefault))?.effort, { value: "medium", source: "model", detail: null });
  });

  it("a skill the agent runs sets the turn's level: nothing is learned", async () => {
    const fake = runQuery("claude-opus-5-5", [skillMessage]);
    const adapter = learningAdapter(fake);
    const handle = await adapter.start(runStart(null), () => undefined);
    await fake.initConsumed;
    await fake.stop("low");
    fake.finish();
    await handle.close();
    assert.deepEqual((await adapter.defaults?.(opusDefault))?.effort, { value: "medium", source: "model", detail: null });
  });

  it("the Stop hook answered before the turn's messages are read: the result keeps the level only once they are", async () => {
    const fake = runQuery("claude-opus-5-5");
    const adapter = learningAdapter(fake);
    const handle = await adapter.start(runStart(null), () => undefined);
    await fake.initConsumed;
    await fake.hook("low");
    await fake.emit(skillMessage);
    await fake.result();
    fake.finish();
    await handle.close();
    assert.deepEqual((await adapter.defaults?.(opusDefault))?.effort, { value: "medium", source: "model", detail: null });
  });

  const turnEnds: Array<{ name: string; end: (fake: ReturnType<typeof runQuery>) => Promise<void>; resume?: boolean; configDir?: boolean }> = [
    {
      name: "a main-thread agent (agent_type on the Stop hook)",
      end: async (f) => {
        await f.hook("low", { agent_type: "fast" });
        await f.result();
      },
    },
    {
      name: "a fallback model in the turn's usage",
      end: async (f) => {
        await f.hook("low");
        await f.result("success", { "claude-opus-5-5": {}, "claude-sonnet-5": {} });
      },
    },
    {
      name: "an assistant message on another model",
      end: async (f) => {
        await f.emit({ ...skillMessage, message: { ...skillMessage.message, model: "claude-sonnet-5", content: [{ type: "text", text: "hi" }] } });
        await f.stop("low");
      },
    },
    {
      name: "a turn that did not succeed",
      end: async (f) => {
        await f.hook("low");
        await f.result("error_during_execution");
      },
    },
    { name: "a Stop hook with no result", end: async (f) => void (await f.hook("low")) },
    { name: "a resumed session", end: async (f) => f.stop("low"), resume: true },
    {
      name: "a later turn's Stop hook before the first turn's result",
      end: async (f) => {
        await f.hook("high");
        await f.hook("max");
        await f.result();
      },
    },
    {
      name: "a result without per-model usage",
      end: async (f) => {
        await f.hook("low");
        await f.result("success", {});
      },
    },
    { name: "an instance with an account of its own (its remote-managed tier is not read)", end: async (f) => f.stop("low"), configDir: true },
  ];
  for (const t of turnEnds) {
    it(`nothing is learned from ${t.name}`, async () => {
      const fake = runQuery("claude-opus-5-5");
      const adapter = learningAdapter(fake);
      const instanceEnv = t.configDir ? { CLAUDE_CONFIG_DIR: "/home/u/.claude-work" } : {};
      const start = {
        ...runStart(null),
        instance: { id: null, env: instanceEnv },
        ...(t.resume ? { resume: { agentSessionId: "agent-0" } } : {}),
      };
      const handle = await adapter.start(start, () => undefined);
      await fake.initConsumed;
      await t.end(fake);
      fake.finish();
      await handle.close();
      assert.deepEqual((await adapter.defaults?.({ ...opusDefault, instanceEnv }))?.effort, { value: "medium", source: "model", detail: null });
    });
  }

  it("only the first turn's level is kept; a later turn's (after /effort in the chat) is not", async () => {
    const fake = runQuery("claude-opus-5-5");
    const adapter = learningAdapter(fake);
    const handle = await adapter.start(runStart(null), () => undefined);
    await fake.initConsumed;
    await fake.stop("high");
    await handle.send("/effort low");
    await fake.stop("low");
    fake.finish();
    await handle.close();
    assert.deepEqual((await adapter.defaults?.(opusDefault))?.effort, { value: "high", source: "organization", detail: null });
  });

  it("a model switched before the init message teaches nothing", async () => {
    const fake = runQuery("claude-opus-5-5");
    const adapter = createClaudeAdapter({
      query: fake.query,
      resolveExecutable: async () => null,
      readSettings: async () => null,
      readManagedSettings: async () => null,
      closeGraceMs: 0,
      closeTermMs: 0,
      closeTimeoutMs: 0,
    });
    const handle = await adapter.start(runStart(null), () => undefined);
    await handle.setModel("sonnet");
    await fake.initConsumed;
    await fake.stop("low");
    fake.finish();
    await handle.close();
    const d = await adapter.defaults?.({ model: "claude-opus-5-5", instanceEnv: {}, instanceDefaults: null });
    assert.deepEqual(d?.effort, { value: "medium", source: "model", detail: null });
  });
});
