import { expect, nodeIdByName, openApp, shot, test, uniqueName } from "./fixtures";

test("the open thread is listed in the left column and highlighted", async ({ page, request }) => {
  const processId = await nodeIdByName(request, "E2E Process");
  const name = uniqueName("Sidebar thread");
  await openApp(page, `?view=graph&node=${processId}`);

  await page.getByRole("button", { name: "New task" }).first().click();
  await page.getByPlaceholder("Write a message…").filter({ visible: true }).fill(name);
  await page.getByRole("main").getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("main").getByText("Hello from the fake runner").filter({ visible: true })).toBeVisible();

  const sidebar = page.getByRole("complementary").filter({ has: page.getByRole("group", { name: "View" }) });
  const highlighted = sidebar.locator('[aria-current="true"]');
  const first = sidebar.getByRole("button", { name });
  await expect(first).toBeVisible();
  await expect(highlighted).toHaveCount(1);
  await expect(first).toHaveAttribute("aria-current", "true");
  await shot(page, "sidebar-thread-active");

  // A second thread of the same node takes the highlight; opening the first
  // from the sidebar gives it back.
  await page.getByRole("button", { name: "New task" }).last().click();
  await expect(first).not.toHaveAttribute("aria-current", "true");
  await expect(highlighted).toHaveCount(1);
  await expect(highlighted).toHaveText("New task");

  await first.click();
  await expect(first).toHaveAttribute("aria-current", "true");
  await expect(highlighted).toHaveCount(1);
  await expect(page.getByRole("main").getByText("Hello from the fake runner").filter({ visible: true })).toBeVisible();
  await shot(page, "sidebar-thread-switched");
});
