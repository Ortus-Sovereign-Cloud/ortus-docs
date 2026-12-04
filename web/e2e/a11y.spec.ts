// WCAG 2.2 AA with axe on this app's screens: desktop and phone, light
// and dark. The editor is checked as it opens, with its More menu open
// and with its version history. The page's CSP forbids inline scripts;
// the test bypasses it to put axe in.
import { expect, test } from "@playwright/test";
import en from "../src/locales/en.js";
import { axe } from "./axe.js";

test.use({ bypassCSP: true });

const PAGES = ["/docs"];

for (const [name, size] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  for (const scheme of ["light", "dark"] as const) {
    test(`the docs screens pass axe: ${name}, ${scheme}`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.emulateMedia({ colorScheme: scheme });
      const failures: string[] = [];
      for (const path of PAGES) {
        await page.goto(path);
        // Live streams keep the network busy: wait for the screen instead.
        await page.locator("main#content > *").first().waitFor();
        await page.waitForTimeout(1000);
        failures.push(...(await axe(page)).map((f) => `${path}: ${f}`));
      }
      const made = await page.request.post("/api/v1/docs/documents", { headers: { "X-Requested-With": "ortus" }, data: { name: "Shelter list" } });
      const doc = (await made.json()).path as string;
      await page.goto(doc);
      const editor = page.locator("ortus-docs-editor");
      await editor.locator(".ProseMirror").click();
      await page.keyboard.type("Each district opens at least one shelter.");
      await expect(editor.getByRole("status")).toHaveText(en.saved);
      // A thread folded, one open, a new comment being written, and a
      // suggestion: the page's marks and the cards.
      const comments = `/api/v1/docs/documents/${new URL(doc, "http://x").searchParams.get("doc")}/comments`;
      const first = await (await page.request.post(comments, { headers: { "X-Requested-With": "ortus" }, data: { body: "About districts", quote: "district" } })).json();
      await page.request.post(comments, { headers: { "X-Requested-With": "ortus" }, data: { thread: first.thread, body: "Two in district 4." } });
      await page.request.post(comments, { headers: { "X-Requested-With": "ortus" }, data: { body: "About shelters", quote: "shelter" } });
      await page.reload();
      await expect(editor.locator("button.fold")).toHaveText("1 reply");
      await editor.getByLabel(en.mode).selectOption("suggesting");
      await editor.locator(".ProseMirror").click();
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.type(" Open at six.");
      await expect(editor.locator(".ProseMirror ins")).toContainText("Open at six.");
      await editor.locator(".ProseMirror").getByText("Each", { exact: false }).first().dblclick();
      await editor.getByRole("toolbar").getByRole("button", { name: en.comment, exact: true }).click();
      await expect(editor.getByRole("form", { name: en.newComment })).toBeVisible();
      await page.waitForTimeout(500);
      failures.push(...(await axe(page)).map((f) => `editor: ${f}`));
      // (The new comment goes: the menu would cover its buttons.)
      await editor.getByRole("form", { name: en.newComment }).getByRole("button", { name: en.cancel }).click();
      await editor.getByRole("toolbar").getByRole("button", { name: en.more }).click();
      await expect(editor.getByRole("menu")).toBeVisible();
      failures.push(...(await axe(page)).map((f) => `editor, More: ${f}`));
      await page.keyboard.press("Escape");
      await editor.getByRole("button", { name: en.versionHistory }).click();
      await expect(editor.getByRole("complementary", { name: en.versionHistory }).getByText(en.noVersions)).toBeVisible();
      failures.push(...(await axe(page)).map((f) => `editor, versions: ${f}`));
      expect(failures).toEqual([]);
    });
  }
}
