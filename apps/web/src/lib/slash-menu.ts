// The composer's / menu (pure part; SessionChat renders it): what is
// offered after a `/` at the start of the message, in which group, and
// when the runner's list is read again. Tested in test/web-slash-menu.test.ts.

import type { SessionState } from "../types";
import { threadCanContinue, threadCloseAction } from "./session-views";
import type { RunnerCommandInfo } from "../../../server/shared/api-types";

// Portuni's own commands: today's thread actions of the chat header.
export type SlashPortuniAction = "rename" | "handoff" | "continue" | "close";

// `rank`: 0 the query is a prefix of a name, 1 it is inside one.
export type SlashMenuItem =
  | { group: "portuni"; key: string; rank: number; action: SlashPortuniAction; label: string }
  | { group: "command" | "skill"; key: string; rank: number; command: RunnerCommandInfo };

// What is typed after the slash while the message is still only a command
// name; null when the menu is not wanted (no leading slash, or the name is
// done and arguments follow).
export function slashQuery(text: string): string | null {
  if (!text.startsWith("/")) return null;
  const rest = text.slice(1);
  return /\s/.test(rest) ? null : rest;
}

// The header's thread actions under the header's own conditions.
export function portuniSlashActions(input: {
  state: SessionState;
  elsewhere: boolean;
  handoffUnavailable: boolean;
}): SlashPortuniAction[] {
  const actions: SlashPortuniAction[] = ["rename"];
  if ((input.state === "running" || input.state === "suspended") && !input.elsewhere && !input.handoffUnavailable) {
    actions.push("handoff");
  }
  if (threadCanContinue(input.state) && !input.elsewhere) actions.push("continue");
  if (threadCloseAction(input.state) !== null) actions.push("close");
  return actions;
}

// How well `query` matches: 0 a prefix of one of the words, 1 anywhere,
// null not at all. Case-insensitive.
function matchRank(query: string, words: readonly string[]): number | null {
  const q = query.toLowerCase();
  if (q === "") return 0;
  let best: number | null = null;
  for (const word of words) {
    const w = word.toLowerCase();
    if (w.startsWith(q)) return 0;
    if (w.includes(q)) best = 1;
  }
  return best;
}

function ranked<T>(items: readonly T[], words: (item: T) => readonly string[], query: string): { item: T; rank: number }[] {
  const kept: { item: T; rank: number; index: number }[] = [];
  items.forEach((item, index) => {
    const rank = matchRank(query, words(item));
    if (rank !== null) kept.push({ item, rank, index });
  });
  return kept.sort((a, b) => a.rank - b.rank || a.index - b.index);
}

// The menu's rows in display order: Portuni's commands, the runner's
// commands, its skills; a group with nothing left is absent.
export function slashMenuItems(
  query: string,
  portuni: readonly { action: SlashPortuniAction; label: string }[],
  commands: readonly RunnerCommandInfo[],
): SlashMenuItem[] {
  const items: SlashMenuItem[] = [];
  for (const { item: p, rank } of ranked(portuni, (p) => [p.action, p.label], query)) {
    items.push({ group: "portuni", key: `portuni:${p.action}`, rank, action: p.action, label: p.label });
  }
  for (const group of ["command", "skill"] as const) {
    const own = commands.filter((c) => c.kind === group);
    for (const { item: c, rank } of ranked(own, (c) => [c.name, ...(c.aliases ?? [])], query)) {
      items.push({ group, key: `${group}:${c.name}`, rank, command: c });
    }
  }
  return items;
}

// Portuni's actions that act on the thread at once: Předat hands it to
// another device, Pokračovat closes it and starts a new one, Uzavřít
// closes it (and deletes a draft). Přejmenovat only opens the name.
const ACTS_AT_ONCE: ReadonlySet<SlashPortuniAction> = new Set(["handoff", "continue", "close"]);

// Whether `query` names Portuni's action in full: its id, or its whole
// label with the spaces left out (Uzavřít). Not a word of a longer label:
// "Hand off ..." would make the half-typed /hand a full name. Case-
// insensitive.
function namesPortuniAction(query: string, item: { action: SlashPortuniAction; label: string }): boolean {
  const q = query.toLowerCase();
  return q === item.action || q === item.label.replace(/\s+/g, "").toLowerCase();
}

// Whether a row may carry the highlight before an arrow key or the mouse
// put it there. A Portuni action that acts at once only when the query
// names it in full: a half-typed /c may be on the way to a runner's command
// whose list has not arrived (still loading, the probe failed, a runner
// that cannot tell) or that the list does not have, and Enter there must
// not end or hand off the thread.
function highlightableByDefault(query: string, item: SlashMenuItem): boolean {
  if (item.group !== "portuni" || !ACTS_AT_ONCE.has(item.action)) return true;
  return namesPortuniAction(query, item);
}

// The row highlighted when the list changes, -1 for none: the best match
// among the rows `highlightableByDefault` allows, a runner's command before
// Portuni's at the same rank. A bare slash highlights the first such row
// (Přejmenovat, which only opens the name for editing).
export function initialSlashHighlight(query: string, items: readonly SlashMenuItem[]): number {
  let best = -1;
  items.forEach((item, index) => {
    if (!highlightableByDefault(query, item)) return;
    if (best === -1) {
      best = index;
      return;
    }
    if (query === "") return;
    const current = items[best];
    const better =
      item.rank < current.rank || (item.rank === current.rank && current.group === "portuni" && item.group !== "portuni");
    if (better) best = index;
  });
  return best;
}

// Enter on a runner's command typed out in full sends it as it is; any
// other highlighted row is chosen instead.
export function slashEnterSends(query: string, item: SlashMenuItem | undefined): boolean {
  return item !== undefined && item.group !== "portuni" && item.command.name === query;
}

// What choosing a runner's command puts into the composer: the command and
// a space, ready for its arguments.
export function slashInsertText(command: RunnerCommandInfo): string {
  return `/${command.name} `;
}

// The highlighted row after an arrow key, wrapping around; from no
// highlight (-1), Down goes to the first row and Up to the last.
export function moveSlashHighlight(index: number, count: number, step: 1 | -1): number {
  if (count === 0) return 0;
  if (index < 0) return step === 1 ? 0 : count - 1;
  return (index + step + count) % count;
}

// The runner's list is read once per window and again when the menu opens
// on an answer older than this; an answer without a probe (a runner that
// cannot tell, or a probe that failed) is asked again sooner.
export const CAPABILITIES_REFRESH_MS = 10 * 60_000;
export const CAPABILITIES_RETRY_MS = 60_000;

export function capabilitiesNeedRefresh(
  answer: { probed_at: string | null; fetched_at: number } | null,
  now: number,
): boolean {
  if (answer === null) return false;
  const age = now - answer.fetched_at;
  return age >= (answer.probed_at === null ? CAPABILITIES_RETRY_MS : CAPABILITIES_REFRESH_MS);
}
