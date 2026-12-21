import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { contextPanelView, limitLabel } from "../apps/web/src/lib/context-panel.js";
import { createI18n } from "../apps/server/shared/i18n/create.js";
import { RESOURCES } from "../apps/server/shared/i18n/resources.js";
import type { SessionContextInfo } from "../apps/server/shared/api-types.js";

const { i18n } = createI18n({
  lng: "en",
  resources: { en: RESOURCES.en, cs: RESOURCES.cs },
  escapeValue: false,
  initAsync: false,
});
const t = i18n.getFixedT("en", "chat");
const tCs = i18n.getFixedT("cs", "chat");

const base: SessionContextInfo = {
  session_id: "S1",
  breakdown_status: "live",
  breakdown: {
    categories: [
      { name: "System prompt", tokens: 3_000, kind: "used" },
      { name: "Messages", tokens: 47_000, kind: "used" },
      { name: "Deferred tools", tokens: 900, kind: "deferred" },
      { name: "Free space", tokens: 117_000, kind: "free" },
      { name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
    ],
    total_tokens: 50_000,
    max_tokens: 200_000,
    model: "m",
  },
  used_tokens: 50_000,
  max_tokens: 200_000,
  limits_status: "ok",
  limits: [
    { id: "five_hour", utilization: 42.5, resets_at: "2026-12-19T15:00:00Z" },
    { id: "seven_day", utilization: null, resets_at: null },
    { id: "model:Opus", utilization: 130, resets_at: null },
  ],
  host: null,
};

describe("contextPanelView", () => {
  it("a live run lists its categories with the runner's names and the catalog's for free space and the buffer", () => {
    const v = contextPanelView(base, "en", t);
    assert.deepEqual(
      v.categories?.map((c) => [c.label, c.tokens, c.fraction]),
      [
        ["System prompt", "3 k", 0.015],
        ["Messages", "47 k", 0.235],
        ["Deferred tools (not loaded)", "900", null],
        ["Free space", "117 k", 0.585],
        ["Autocompact buffer", "33 k", 0.165],
      ],
    );
    assert.equal(v.breakdownNote, null);
    assert.equal(contextPanelView(base, "cs", tCs).categories?.[3].label, "Volné místo");
  });

  it("the plan limits read as a percentage, a bar and the reset time", () => {
    const v = contextPanelView(base, "en", t);
    assert.deepEqual(
      v.limits?.map((w) => [w.label, w.percent, w.fraction]),
      [
        ["5-hour window", "43%", 0.425],
        ["7-day window", null, null],
        ["7 days, Opus", "130%", 1],
      ],
    );
    assert.match(v.limits?.[0].resets ?? "", /^Resets /);
    assert.equal(v.limits?.[1].resets, null);
    assert.equal(v.limitsNote, null);
  });

  it("without a live run the panel says the numbers are the last known ones", () => {
    const v = contextPanelView({ ...base, breakdown_status: "no_run", breakdown: null }, "en", t);
    assert.equal(v.categories, null);
    assert.match(v.breakdownNote ?? "", /last known numbers/);
    assert.equal(v.limits?.length, 3, "the limits stay");
  });

  it("an account without plan limits hides the part; limits that failed say so", () => {
    const none = contextPanelView({ ...base, limits_status: "none", limits: [] }, "en", t);
    assert.equal(none.limits, null);
    assert.equal(none.limitsNote, null);
    assert.ok(none.categories, "the breakdown stays");
    const failed = contextPanelView({ ...base, limits_status: "failed", limits: [] }, "en", t);
    assert.equal(failed.limits, null);
    assert.equal(failed.limitsNote, "The plan limits could not be loaded.");
    assert.ok(failed.categories, "the breakdown stays");
    const empty = contextPanelView({ ...base, limits: [] }, "en", t);
    assert.equal(empty.limits, null);
  });

  it("a thread on another device names it; a runner that cannot tell or did not answer says so", () => {
    const elsewhere = contextPanelView(
      { ...base, breakdown_status: "elsewhere", breakdown: null, limits_status: "elsewhere", limits: [], host: "Mac" },
      "en",
      t,
    );
    assert.match(elsewhere.breakdownNote ?? "", /device Mac/);
    assert.equal(elsewhere.limits, null);
    assert.equal(elsewhere.limitsNote, null);
    assert.match(
      contextPanelView({ ...base, breakdown_status: "unsupported", breakdown: null }, "en", t).breakdownNote ?? "",
      /does not report/,
    );
    assert.match(
      contextPanelView({ ...base, breakdown_status: "failed", breakdown: null }, "en", t).breakdownNote ?? "",
      /did not report/,
    );
  });

  it("an unknown window id shows as it came", () => {
    assert.equal(limitLabel("ten_day", t), "ten_day");
    assert.equal(limitLabel("seven_day_sonnet", tCs), "7 dní, Sonnet");
  });
});
