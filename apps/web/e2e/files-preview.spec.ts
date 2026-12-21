import { expect, nodeIdByName, openApp, shot, test } from "./fixtures";

test("a node's Files tab previews Markdown and HTML", async ({ page, request }) => {
  const projectId = await nodeIdByName(request, "E2E Project");
  await openApp(page, `?view=graph&node=${projectId}`);

  const detail = page.getByRole("complementary").filter({ has: page.getByRole("tablist") });
  await detail.getByRole("tab", { name: /^Files/ }).click();
  await expect(detail.getByRole("button", { name: "notes.md" })).toBeVisible();
  await shot(page, "files-tab");

  await detail.getByRole("button", { name: "notes.md" }).click();
  const markdown = page.locator(".md-preview");
  await expect(markdown.getByRole("heading", { name: "E2E notes" })).toBeVisible();
  await expect(markdown.locator("ul > li")).toHaveText(["first bullet", "second bullet"]);
  await expect(markdown.locator("ol > li")).toHaveText(["step one", "step two"]);
  await expect(markdown.getByRole("link", { name: "the Portuni site" })).toHaveAttribute(
    "href",
    "https://portuni.com/",
  );
  await shot(page, "files-markdown-preview");

  await page.getByTitle("Back to details").click();
  await detail.getByRole("tab", { name: /^Files/ }).click();
  await detail.getByRole("button", { name: "page.html" }).click();
  const frame = page.frameLocator('iframe[title="HTML preview"]');
  await expect(frame.getByRole("heading", { name: "E2E HTML heading" })).toBeVisible();
  await expect(frame.locator("#para")).toHaveText("Rendered by the HTML preview.");
  await shot(page, "files-html-preview");
});
