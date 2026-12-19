// The composer's / menu, pure part (apps/web/src/lib/slash-menu.ts): when
// it opens, what it offers in which group, how typing filters it, and when
// the runner's list is read again (client traffic contract: one read per
// window and account, again only when the answer is old).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CAPABILITIES_REFRESH_MS,
  CAPABILITIES_RETRY_MS,
  capabilitiesNeedRefresh,
  initialSlashHighlight,
  moveSlashHighlight,
  portuniSlashActions,
  slashInsertText,
  slashEnterSends,
  slashMenuItems,
  slashQuery,
} from "../apps/web/src/lib/slash-menu.js";
import { createRunnerResources, runnerCapabilitiesKey } from "../apps/web/src/lib/runner-resources.js";
import type { RunnerCapabilitiesInfo, RunnerCommandInfo } from "../apps/server/shared/api-types.js";

const cmd = (name: string, kind: "command" | "skill" = "command"): RunnerCommandInfo => ({
  name,
  description: "",
  argument_hint: "",
  kind,
});
const COMMANDS = [cmd("compact"), cmd("context"), cmd("usage"), cmd("code-review", "skill"), cmd("dataviz", "skill")];
const PORTUNI = [
  { action: "rename" as const, label: "Rename" },
  { action: "continue" as const, label: "Continue in a new thread" },
  { action: "close" as const, label: "Close thread" },
];

describe("slashQuery", () => {
  it("opens on a leading slash and closes once arguments follow", () => {
    assert.equal(slashQuery("/"), "");
    assert.equal(slashQuery("/con"), "con");
    assert.equal(slashQuery("/compact keep the tests"), null);
    assert.equal(slashQuery("/compact "), null);
    assert.equal(slashQuery("see /usage"), null);
    assert.equal(slashQuery(" /usage"), null);
    assert.equal(slashQuery(""), null);
  });
});

describe("slashMenuItems", () => {
  it("groups Portuni, CLI commands, skills, in that order", () => {
    assert.deepEqual(
      slashMenuItems("", PORTUNI, COMMANDS).map((i) => i.key),
      [
        "portuni:rename",
        "portuni:continue",
        "portuni:close",
        "command:compact",
        "command:context",
        "command:usage",
        "skill:code-review",
        "skill:dataviz",
      ],
    );
  });

  it("filters by typing: prefix matches first, then matches inside, case-insensitive; empty groups vanish", () => {
    assert.deepEqual(
      slashMenuItems("co", PORTUNI, COMMANDS).map((i) => i.key),
      ["portuni:continue", "command:compact", "command:context", "skill:code-review"],
    );
    assert.deepEqual(
      slashMenuItems("VIEW", PORTUNI, COMMANDS).map((i) => i.key),
      ["skill:code-review"],
    );
    assert.deepEqual(
      slashMenuItems("ag", PORTUNI, COMMANDS).map((i) => i.key),
      ["command:usage"],
    );
    assert.deepEqual(slashMenuItems("zzz", PORTUNI, COMMANDS), []);
  });

  it("matches Portuni's commands by their label too", () => {
    assert.deepEqual(
      slashMenuItems("thread", PORTUNI, []).map((i) => i.key),
      ["portuni:continue", "portuni:close"],
    );
  });

  it("a runner without commands shows only Portuni's group", () => {
    assert.deepEqual(
      slashMenuItems("", PORTUNI, []).map((i) => i.group),
      ["portuni", "portuni", "portuni"],
    );
  });
});

describe("the highlighted row", () => {
  const DRAFT = [
    { action: "rename" as const, label: "Rename" },
    { action: "close" as const, label: "Close thread" },
  ];
  it("a half-typed command highlights the runner's command, never a Portuni action that ends the thread", () => {
    const items = slashMenuItems("c", DRAFT, COMMANDS);
    assert.equal(items[0].key, "portuni:close", "Portuni's group stays first in the list");
    assert.equal(items[initialSlashHighlight("c", items)].key, "command:compact");
    const inside = slashMenuItems("in", PORTUNI, [cmd("init")]);
    assert.equal(inside[initialSlashHighlight("in", inside)].key, "command:init", "a prefix match beats a match inside a label");
  });

  it("Portuni's action is highlighted when it is the best match", () => {
    const items = slashMenuItems("close", DRAFT, COMMANDS);
    assert.equal(items[initialSlashHighlight("close", items)].key, "portuni:close");
    const all = slashMenuItems("", PORTUNI, COMMANDS);
    assert.equal(initialSlashHighlight("", all), 0);
  });

  // What Enter does on the first keystroke, for every state the runner's
  // list can be in: not there yet (loading, failed probe, a runner that
  // cannot tell: `[]`) or there. Expected: a Portuni action that acts at
  // once (handoff, continue, close) runs only when its name is typed in full (#706, the
  // review of PR #729); otherwise Enter chooses the runner's command, a
  // harmless row, or nothing (null: no highlight, Enter does nothing).
  const RUNNING = [
    { action: "rename" as const, label: "Rename" },
    { action: "handoff" as const, label: "Hand off to another device" },
    { action: "continue" as const, label: "Continue in a new thread" },
    { action: "close" as const, label: "Close thread" },
  ];
  const RUNNING_CS = [
    { action: "rename" as const, label: "Přejmenovat" },
    { action: "continue" as const, label: "Pokračovat v nové session" },
    { action: "close" as const, label: "Uzavřít" },
  ];
  const LOADED = [cmd("clear"), cmd("compact"), cmd("usage")];
  const cases: { typed: string; portuni: typeof RUNNING | typeof DRAFT; commands: RunnerCommandInfo[]; key: string | null }[] = [
    { typed: "c", portuni: DRAFT, commands: [], key: null },
    { typed: "cl", portuni: DRAFT, commands: [], key: null },
    { typed: "clos", portuni: DRAFT, commands: [], key: null },
    { typed: "c", portuni: RUNNING, commands: [], key: null },
    { typed: "co", portuni: RUNNING, commands: [], key: null },
    { typed: "cont", portuni: RUNNING, commands: [], key: null },
    { typed: "cl", portuni: RUNNING, commands: [], key: null },
    { typed: "thread", portuni: RUNNING, commands: [], key: null },
    { typed: "new", portuni: RUNNING, commands: [], key: null },
    { typed: "e", portuni: RUNNING, commands: [], key: "portuni:rename" },
    { typed: "h", portuni: RUNNING, commands: [], key: null },
    { typed: "handoff", portuni: RUNNING, commands: [], key: "portuni:handoff" },
    { typed: "hand", portuni: RUNNING, commands: [], key: null },
    { typed: "close", portuni: DRAFT, commands: [], key: "portuni:close" },
    { typed: "CLOSE", portuni: RUNNING, commands: [], key: "portuni:close" },
    { typed: "continue", portuni: RUNNING, commands: [], key: "portuni:continue" },
    { typed: "u", portuni: RUNNING_CS, commands: [], key: null },
    { typed: "uzavřít", portuni: RUNNING_CS, commands: [], key: "portuni:close" },
    { typed: "pokr", portuni: RUNNING_CS, commands: [], key: null },
    { typed: "pokračovat", portuni: RUNNING_CS, commands: [], key: null },
    { typed: "přejm", portuni: RUNNING_CS, commands: [], key: "portuni:rename" },
    { typed: "c", portuni: DRAFT, commands: LOADED, key: "command:clear" },
    { typed: "cl", portuni: DRAFT, commands: LOADED, key: "command:clear" },
    { typed: "co", portuni: RUNNING, commands: LOADED, key: "command:compact" },
    { typed: "clo", portuni: RUNNING, commands: LOADED, key: null },
    { typed: "close", portuni: RUNNING, commands: LOADED, key: "portuni:close" },
    { typed: "", portuni: RUNNING, commands: [], key: "portuni:rename" },
    { typed: "", portuni: DRAFT.filter((p) => p.action === "close"), commands: [], key: null },
  ];
  for (const c of cases) {
    it(`/${c.typed} with ${c.commands.length === 0 ? "no runner list" : "the runner's list"} (${c.portuni.map((p) => p.action).join(",")}) -> ${c.key ?? "nothing"}`, () => {
      const items = slashMenuItems(c.typed, c.portuni, c.commands);
      const index = initialSlashHighlight(c.typed, items);
      assert.equal(index < 0 ? null : items[index].key, c.key);
    });
  }

  it("from no highlight, Down goes to the first row and Up to the last", () => {
    assert.equal(moveSlashHighlight(-1, 3, 1), 0);
    assert.equal(moveSlashHighlight(-1, 3, -1), 2);
  });

  it("Enter sends a command typed out in full, and chooses anything else", () => {
    const items = slashMenuItems("usage", PORTUNI, COMMANDS);
    assert.equal(slashEnterSends("usage", items[initialSlashHighlight("usage", items)]), true);
    const partial = slashMenuItems("us", PORTUNI, COMMANDS);
    assert.equal(slashEnterSends("us", partial[initialSlashHighlight("us", partial)]), false);
    assert.equal(slashEnterSends("rename", slashMenuItems("rename", PORTUNI, [])[0]), false);
  });

  it("an alias finds its command", () => {
    const items = slashMenuItems("cost", [], [{ ...cmd("usage"), aliases: ["cost"] }]);
    assert.deepEqual(items.map((i) => i.key), ["command:usage"]);
  });
});

describe("portuniSlashActions", () => {
  it("offers the header's actions under the header's conditions", () => {
    assert.deepEqual(portuniSlashActions({ state: "draft", elsewhere: false, handoffUnavailable: false }), ["rename", "close"]);
    assert.deepEqual(portuniSlashActions({ state: "running", elsewhere: false, handoffUnavailable: false }), [
      "rename",
      "handoff",
      "continue",
      "close",
    ]);
    assert.deepEqual(portuniSlashActions({ state: "suspended", elsewhere: false, handoffUnavailable: true }), [
      "rename",
      "continue",
      "close",
    ]);
    assert.deepEqual(portuniSlashActions({ state: "closed", elsewhere: false, handoffUnavailable: false }), ["rename", "continue"]);
    assert.deepEqual(portuniSlashActions({ state: "running", elsewhere: true, handoffUnavailable: false }), ["rename", "close"]);
  });
});

describe("slash menu helpers", () => {
  it("a chosen command goes in with a space for its arguments", () => {
    assert.equal(slashInsertText(cmd("compact")), "/compact ");
  });

  it("the highlight wraps around", () => {
    assert.equal(moveSlashHighlight(0, 3, -1), 2);
    assert.equal(moveSlashHighlight(2, 3, 1), 0);
    assert.equal(moveSlashHighlight(0, 0, 1), 0);
  });
});

describe("capabilitiesNeedRefresh", () => {
  it("reads again only an old answer; one without a probe sooner", () => {
    const at = 1_000_000;
    assert.equal(capabilitiesNeedRefresh(null, at), false, "nothing yet: the first read is the resource's own");
    assert.equal(capabilitiesNeedRefresh({ probed_at: "x", fetched_at: at }, at + CAPABILITIES_REFRESH_MS - 1), false);
    assert.equal(capabilitiesNeedRefresh({ probed_at: "x", fetched_at: at }, at + CAPABILITIES_REFRESH_MS), true);
    assert.equal(capabilitiesNeedRefresh({ probed_at: null, fetched_at: at }, at + CAPABILITIES_RETRY_MS - 1), false);
    assert.equal(capabilitiesNeedRefresh({ probed_at: null, fetched_at: at }, at + CAPABILITIES_RETRY_MS), true);
  });
});

describe("runnerCapabilities resource", () => {
  it("one read per runner and account; a refresh keeps the older list until the new one is there", async () => {
    const calls: string[] = [];
    let answer: RunnerCapabilitiesInfo = { commands: [cmd("usage")], account: null, limits: null, probed_at: "p1" };
    let clock = 5;
    let release: () => void = () => undefined;
    let gate: Promise<void> = Promise.resolve();
    const res = createRunnerResources({
      fetchRunnerModels: async () => [],
      fetchRunnerDefaults: async () => null,
      fetchRunnerCapabilities: async (runner, instance) => {
        calls.push(`${runner}/${instance ?? ""}`);
        await gate;
        return answer;
      },
      now: () => clock,
    });
    const key = runnerCapabilitiesKey("claude", "I1");
    await res.runnerCapabilities.get(key);
    await res.runnerCapabilities.get(key);
    assert.deepEqual(calls, ["claude/I1"]);
    assert.equal(res.runnerCapabilities.peek(key)?.fetched_at, 5);

    answer = { ...answer, commands: [cmd("usage"), cmd("context")], probed_at: "p2" };
    clock = 9;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshing = res.refreshRunnerCapabilities(key);
    const again = res.refreshRunnerCapabilities(key);
    assert.deepEqual(res.runnerCapabilities.peek(key)?.commands.map((c) => c.name), ["usage"], "the older list stays");
    release();
    await Promise.all([refreshing, again]);
    assert.deepEqual(calls, ["claude/I1", "claude/I1"], "one request per refresh");
    assert.deepEqual(res.runnerCapabilities.peek(key)?.commands.map((c) => c.name), ["usage", "context"]);
    assert.equal(res.runnerCapabilities.peek(key)?.fetched_at, 9);
  });
});
