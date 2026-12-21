import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test as base, type APIRequestContext, type Page } from "@playwright/test";

export { expect };

// Screenshots are compared by people across runs, so every one is taken in
// the same window size, theme and language (the config pins viewport and
// browser locale; this pins what the app itself stores).
const SCREENSHOT_DIR = join(import.meta.dirname, "screenshots");

export const test = base.extend({
  page: async ({ page }, use) => {
    await page.addInitScript(() => {
      localStorage.setItem("portuni:theme", "light");
      localStorage.setItem("portuni:locale", "en");
    });
    await use(page);
  },
});

export async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(SCREENSHOT_DIR, `${name}.png`), animations: "disabled" });
}

// Tests share one backend, so a thread a test creates carries a name no
// earlier run (or repeat) has used.
export function uniqueName(prefix: string): string {
  return `${prefix} ${randomUUID().slice(0, 8)}`;
}

// The seeded node's id, read from the backend the way the app reads it.
export async function nodeIdByName(request: APIRequestContext, name: string): Promise<string> {
  const res = await request.get("/api/graph");
  expect(res.ok()).toBe(true);
  const graph = (await res.json()) as { nodes: { id: string; name: string }[] };
  const node = graph.nodes.find((n) => n.name === name);
  if (!node) throw new Error(`seeded node "${name}" not found`);
  return node.id;
}

// The sidebar renders only once the graph has loaded, so its view switch is
// the signal that the app is usable.
export async function openApp(page: Page, query = ""): Promise<void> {
  await page.goto(`/${query}`);
  await expect(page.getByRole("group", { name: "View" })).toBeVisible();
}
