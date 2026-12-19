import { expect, openApp, shot, test } from "./fixtures";
import { fireTauriEvent, installTauriFake, tauriCalls, waitForTauriListener } from "./tauri-fake";

// The quit guard exists only in the desktop shell and only in a team
// workspace (the sync surfaces); both are faked here: the Tauri boundary by
// tauri-fake.ts, the unsynced files by the server's /sync/pending answer.
// React's dev StrictMode registers the close listener twice, so a call is
// counted as "made", not "made once".
const PENDING = {
  nodes: [
    {
      node_id: "E2E0000000000000000000NODE",
      node_name: "E2E Project",
      node_type: "project",
      push: 2,
      conflict: 0,
      untracked: 0,
      remote_missing: 0,
      deleted_local: 0,
      pull: 0,
      total: 2,
      decisions: 0,
    },
  ],
  total: 2,
  decisions: 0,
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/sync/pending", (route) => route.fulfill({ json: PENDING }));
});

test("closing a team workspace with unsynced files asks first", async ({ page }) => {
  await installTauriFake(page, { dataMode: "central" });
  await openApp(page);
  await expect(page.getByRole("contentinfo").getByText("↑ 2 unsynced")).toBeVisible();
  await waitForTauriListener(page, "tauri://close-requested");

  await fireTauriEvent(page, "tauri://close-requested");
  const dialog = page.getByRole("dialog", { name: "Unsynced work" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("You have 2 files");
  await shot(page, "quit-dialog");

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tauriCalls(page, "decline_exit")).length).toBeGreaterThan(0);
  expect(await tauriCalls(page, "plugin:window|destroy")).toHaveLength(0);

  await fireTauriEvent(page, "tauri://close-requested");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close without syncing" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await tauriCalls(page, "plugin:window|destroy")).length).toBeGreaterThan(0);
});

test("closing a personal workspace never asks about syncing", async ({ page }) => {
  await installTauriFake(page, { dataMode: "local" });
  await openApp(page);
  await waitForTauriListener(page, "tauri://close-requested");

  await fireTauriEvent(page, "tauri://close-requested");
  await expect.poll(async () => (await tauriCalls(page, "plugin:window|destroy")).length).toBeGreaterThan(0);
  await expect(page.getByRole("dialog", { name: "Unsynced work" })).toHaveCount(0);
});
