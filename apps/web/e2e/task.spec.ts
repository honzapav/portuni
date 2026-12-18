import { expect, nodeIdByName, openApp, shot, test, uniqueName } from "./fixtures";

test("a task started from a node runs, closes and is listed under Threads", async ({ page, request }) => {
  const projectId = await nodeIdByName(request, "E2E Project");
  const name = uniqueName("Ping");
  await openApp(page, `?view=graph&node=${projectId}`);

  await page.getByRole("button", { name: "New task" }).first().click();
  const composer = page.getByPlaceholder("Write a message…").filter({ visible: true });
  await expect(composer).toBeVisible();
  await shot(page, "task-draft");

  await composer.fill(name);
  await page.getByRole("main").getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("main").getByText("Hello from the fake runner").filter({ visible: true })).toBeVisible();
  await shot(page, "task-reply");

  // The sidebar's thread row has its own close button; this is the chat's.
  await page.getByRole("main").getByRole("button", { name: "Close thread" }).click();
  // A closed thread leaves the chat and the sidebar's list of live threads.
  await expect(page.getByRole("button", { name })).toHaveCount(0);

  await page.getByRole("tab", { name: /^Threads/ }).click();
  // The innermost block holding both the name and a state chip is the row.
  const row = page
    .getByRole("main")
    .locator("div")
    .filter({ hasText: name })
    .filter({ has: page.getByTitle("Done") })
    .last();
  await expect(row).toBeVisible();
  await shot(page, "task-threads-tab");
});
