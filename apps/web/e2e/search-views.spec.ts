import { expect, openApp, shot, test } from "./fixtures";

test("search finds a node, and Overview / Graph / Work switch the view", async ({ page }) => {
  await openApp(page);
  const views = page.getByRole("group", { name: "View" });
  await expect(views.getByRole("button", { name: "Overview" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await shot(page, "view-overview");

  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog");
  await palette.getByPlaceholder("Search nodes…").fill("E2E Proj");
  await expect(palette.getByRole("option")).toHaveCount(1);
  await expect(palette.getByRole("option")).toContainText("E2E Project");
  await shot(page, "search-palette");
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();

  // Picking a result outside the Graph view opens the node in Work.
  await expect(views.getByRole("button", { name: /^Work/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("main").getByRole("heading", { name: "E2E Project" })).toBeVisible();
  await shot(page, "view-work");

  await views.getByRole("button", { name: "Graph" }).click();
  await expect(views.getByRole("button", { name: "Graph" })).toHaveAttribute("aria-pressed", "true");
  await page.waitForFunction(() => window.__cy?.nodes().length === 3);
  await expect(page.locator("canvas").first()).toBeVisible();
  await shot(page, "view-graph");

  await views.getByRole("button", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await expect(views.getByRole("button", { name: "Graph" })).toHaveAttribute("aria-pressed", "false");
});
