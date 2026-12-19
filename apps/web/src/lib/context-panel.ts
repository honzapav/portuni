// The context ring's panel (GET /sessions/:id/context): pure derivation of
// what the panel renders from the device's answer. Dependency-free so
// test/context-panel.test.ts covers every state the answer can be in.

import type { TFunction } from "i18next";
import type {
  RunnerContextCategoryInfo,
  RunnerLimitWindowInfo,
  SessionContextInfo,
} from "../../../server/shared/api-types";
import { formatDateTime, formatNumber, formatTokens } from "./format";

export type ContextPanelCategory = {
  key: string;
  label: string;
  tokens: string;
  // Share of the window, 0..1; null for a row outside the window (deferred)
  // or when the window is unknown.
  fraction: number | null;
  kind: RunnerContextCategoryInfo["kind"];
};

export type ContextPanelLimit = {
  id: string;
  label: string;
  // "42%"; null when the provider did not say.
  percent: string | null;
  fraction: number | null;
  resets: string | null;
};

export type ContextPanelView = {
  // null: no breakdown to show; `breakdownNote` says why.
  categories: ContextPanelCategory[] | null;
  breakdownNote: string | null;
  // null: the limits part is not shown at all (no plan limits apply, or the
  // thread's account is another device's and the breakdown note says so).
  limits: ContextPanelLimit[] | null;
  limitsNote: string | null;
};

function categoryLabel(c: RunnerContextCategoryInfo, t: TFunction<"chat">): string {
  switch (c.kind) {
    case "free":
      return t(($) => $.context.breakdown.free, { ns: "chat" });
    case "buffer":
      return t(($) => $.context.breakdown.buffer, { ns: "chat" });
    case "deferred":
      return t(($) => $.context.breakdown.deferred, { ns: "chat", name: c.name });
    default:
      // The runner's own label: its categories are its own and change with
      // its releases, so they are shown as it names them.
      return c.name;
  }
}

export function limitLabel(id: string, t: TFunction<"chat">): string {
  switch (id) {
    case "five_hour":
      return t(($) => $.context.limits.five_hour, { ns: "chat" });
    case "seven_day":
      return t(($) => $.context.limits.seven_day, { ns: "chat" });
    case "seven_day_opus":
      return t(($) => $.context.limits.seven_day_opus, { ns: "chat" });
    case "seven_day_sonnet":
      return t(($) => $.context.limits.seven_day_sonnet, { ns: "chat" });
    case "seven_day_oauth_apps":
      return t(($) => $.context.limits.seven_day_oauth_apps, { ns: "chat" });
    default:
      if (id.startsWith("model:")) {
        return t(($) => $.context.limits.model, { ns: "chat", model: id.slice("model:".length) });
      }
      return id;
  }
}

function limitRow(w: RunnerLimitWindowInfo, locale: string, t: TFunction<"chat">): ContextPanelLimit {
  const utilization = typeof w.utilization === "number" && Number.isFinite(w.utilization) ? w.utilization : null;
  // The provider's percentage, 0..100; above 100 is an overrun the bar
  // cannot draw, the text still says it.
  const percent =
    utilization === null
      ? null
      : t(($) => $.context.percent, { ns: "chat", percent: formatNumber(locale, Math.round(utilization)) });
  return {
    id: w.id,
    label: limitLabel(w.id, t),
    percent,
    fraction: utilization === null ? null : Math.max(0, Math.min(1, utilization / 100)),
    resets: w.resets_at ? t(($) => $.context.limits.resets, { ns: "chat", time: formatDateTime(locale, w.resets_at) }) : null,
  };
}

export function contextPanelView(info: SessionContextInfo, locale: string, t: TFunction<"chat">): ContextPanelView {
  let categories: ContextPanelCategory[] | null = null;
  let breakdownNote: string | null = null;
  switch (info.breakdown_status) {
    case "live": {
      const b = info.breakdown;
      const max = b?.max_tokens ?? null;
      categories = (b?.categories ?? []).map((c, i) => ({
        key: `${i}:${c.name}`,
        label: categoryLabel(c, t),
        tokens: formatTokens(locale, c.tokens),
        fraction: c.kind === "deferred" || max === null ? null : Math.min(1, c.tokens / max),
        kind: c.kind,
      }));
      break;
    }
    case "elsewhere":
      breakdownNote = t(($) => $.context.breakdown.elsewhere, { ns: "chat", host: info.host ?? "" });
      break;
    case "unsupported":
      breakdownNote = t(($) => $.context.breakdown.unsupported, { ns: "chat" });
      break;
    case "failed":
      breakdownNote = t(($) => $.context.breakdown.failed, { ns: "chat" });
      break;
    case "skipped":
      break;
    default:
      breakdownNote = t(($) => $.context.breakdown.no_run, { ns: "chat" });
  }

  let limits: ContextPanelLimit[] | null = null;
  let limitsNote: string | null = null;
  if (info.limits_status === "ok") {
    limits = info.limits.map((w) => limitRow(w, locale, t));
    // An account whose plan reported no window has nothing to show.
    if (limits.length === 0) limits = null;
  } else if (info.limits_status === "failed") {
    limitsNote = t(($) => $.context.limits.failed, { ns: "chat" });
  }
  return { categories, breakdownNote, limits, limitsNote };
}
