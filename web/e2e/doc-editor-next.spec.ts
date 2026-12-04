// The editor as the Next UI board draws it (DocEditor): the way back to
// the folder, the Saved pill, who is here editing or viewing, the
// bulleted list, the version history, folded comment threads, and the
// More menu that holds the rest of the editor's actions.
import {
  expect,
  test,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import en from "../src/locales/en.js";

const headers = { "X-Requested-With": "ortus" };
const editor = (page: Page) => page.locator("ortus-docs-editor");

/** A new document, by the API; its address. */
async function newDoc(page: Page, name: string): Promise<string> {
  const r = await page.request.post("/api/v1/docs/documents", {
    headers,
    data: { name },
  });
  expect(r.ok()).toBeTruthy();
  return (await r.json()).path as string;
}

/** A colleague the owner adds, signed in in a browser of their own. */
async function newcomer(
  owner: Page,
  browser: Browser,
  name: string,
): Promise<Page> {
  const email = `${name.split(" ")[0]!.toLowerCase()}-${Date.now()}@ministry.example`;
  const r = await owner.request.post("/api/v1/admin/users", {
    headers,
    data: { email, name },
  });
  expect(r.status()).toBe(200);
  const link = new URL((await r.json()).link);
  const page = await (
    await browser.newContext({ storageState: { cookies: [], origins: [] } })
  ).newPage();
  await page.goto(link.pathname + link.hash);
  await expect(page).toHaveURL(/\/welcome$/);
  return page;
}

async function write(page: Page, lines: string[]): Promise<Locator> {
  const text = editor(page).locator(".ProseMirror");
  await text.click();
  for (const [i, line] of lines.entries()) {
    if (i) await page.keyboard.press("Enter");
    await page.keyboard.type(line);
  }
  await expect(editor(page).getByRole("status")).toHaveText(en.saved);
  return text;
}

async function comment(page: Page, words: string, body: string): Promise<void> {
  await editor(page)
    .locator(".ProseMirror")
    .getByText(words, { exact: false })
    .dblclick();
  await editor(page)
    .getByRole("toolbar")
    .getByRole("button", { name: en.comment, exact: true })
    .click();
  const form = editor(page).getByRole("form", { name: en.newComment });
  await form.getByRole("textbox", { name: en.comment }).fill(body);
  await form.getByRole("button", { name: en.comment }).click();
  await expect(form).toBeHidden();
}

async function reply(thread: Locator, body: string): Promise<void> {
  await thread.getByRole("textbox", { name: en.reply }).fill(body);
  await thread.getByRole("button", { name: en.reply, exact: true }).click();
  await expect(thread).toContainText(body);
}

test("the header: the folder, the name, Saved, who is here, versions and sharing", async ({
  page,
}) => {
  await page.goto(await newDoc(page, "Shelter list"));
  const header = editor(page).locator("header");
  // The way back is the folder the document is in, in Drive.
  const crumb = header.getByRole("link", { name: "Plans" });
  await expect(crumb).toHaveAttribute("href", "/drive?folder=plans");
  await expect(header.getByLabel(en.docName)).toHaveValue("Shelter list");
  await expect(header.getByRole("status")).toHaveText(en.saved);
  await expect(
    header.getByRole("img", { name: "Olena Hrytsenko is editing" }),
  ).toBeVisible();
  await expect(
    header.getByRole("button", { name: en.versionHistory }),
  ).toBeVisible();
  await expect(header.getByRole("button", { name: en.share })).toBeVisible();
  // The old way back is gone.
  await expect(
    editor(page).getByRole("button", { name: en.back, exact: true }),
  ).toBeHidden();
});

test("the Saved pill: saving while a change goes up, a warning while it cannot", async ({
  page,
}) => {
  await page.goto(await newDoc(page, "Pill"));
  const pill = editor(page).getByRole("status");
  await expect(pill).toHaveText(en.saved);
  await page.route("**/updates?client=*", async (route) => {
    await new Promise((done) => setTimeout(done, 1500));
    await route.continue();
  });
  await editor(page).locator(".ProseMirror").click();
  await page.keyboard.type("Sandbags at the depot.");
  await expect(pill).toHaveText(en.saving);
  await expect(pill).toHaveText(en.saved, { timeout: 10_000 });
  await page.unroute("**/updates?client=*");
  // Offline: the change waits and is tried again until it goes.
  await page.route("**/updates?client=*", (route) => route.abort());
  await page.keyboard.type(" Pumps too.");
  await expect(pill).toHaveText(en.notSaved);
  await page.unroute("**/updates?client=*");
  await expect(pill).toHaveText(en.saved, { timeout: 10_000 });
  await page.reload();
  await expect(editor(page).locator(".ProseMirror")).toContainText(
    "Pumps too.",
  );
});

test("two people: each sees who is editing and who is viewing", async ({
  page,
  browser,
}) => {
  const address = await newDoc(page, "Rota");
  const marek = await newcomer(page, browser, "Marek Nowak");
  await page.goto(address);
  await marek.goto(address);
  const olenaSees = editor(page).getByRole("group", { name: en.hereNow });
  const marekSees = editor(marek).getByRole("group", { name: en.hereNow });
  await expect(
    olenaSees.getByRole("img", { name: "Marek Nowak is editing" }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(
    marekSees.getByRole("img", { name: "Olena Hrytsenko is editing" }),
  ).toBeVisible({ timeout: 15_000 });
  await editor(marek).getByLabel(en.mode).selectOption("viewing");
  await expect(
    olenaSees.getByRole("img", { name: "Marek Nowak is viewing" }),
  ).toBeVisible({ timeout: 15_000 });
  await editor(page).getByLabel(en.mode).selectOption("suggesting");
  await expect(
    marekSees.getByRole("img", { name: "Olena Hrytsenko is suggesting" }),
  ).toBeVisible({ timeout: 15_000 });
  await marek.context().close();
});

test("a bulleted list from the toolbar and from the keyboard", async ({
  page,
}) => {
  await page.goto(await newDoc(page, "Kit"));
  const text = editor(page).locator(".ProseMirror");
  const list = editor(page)
    .getByRole("toolbar")
    .getByRole("button", { name: en.bulletList });
  await text.click();
  await page.keyboard.type("Bring:");
  await page.keyboard.press("Enter");
  await expect(list).toHaveAttribute("aria-pressed", "false");
  await list.click();
  await expect(list).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.type("Sandbags");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Pumps");
  await expect(text.locator("ul > li")).toHaveText(["Sandbags", "Pumps"]);
  // The shortcut takes the item out of the list again.
  await page.keyboard.press("ControlOrMeta+Shift+8");
  await expect(text.locator("ul > li")).toHaveText(["Sandbags"]);
  await expect(list).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("ControlOrMeta+Shift+8");
  await expect(text.locator("ul > li")).toHaveText(["Sandbags", "Pumps"]);
  await expect(editor(page).getByRole("status")).toHaveText(en.saved);
  await page.reload();
  // The editor just left may still show its cursor (a name label, maybe
  // inside a word): the items' own text.
  await expect
    .poll(() =>
      editor(page)
        .locator(".ProseMirror ul > li")
        .evaluateAll((items) =>
          items.map((li) => {
            const copy = li.cloneNode(true) as HTMLElement;
            copy
              .querySelectorAll(".ProseMirror-yjs-cursor")
              .forEach((c) => c.remove());
            return copy.textContent ?? "";
          }),
        ),
    )
    .toEqual(["Sandbags", "Pumps"]);
  await expect(editor(page).locator(".ProseMirror ul > li")).toHaveCount(2);
});

test("version history: a version is named, listed and read as it was", async ({
  page,
}) => {
  await page.goto(await newDoc(page, "Council briefing"));
  await write(page, ["Shelters open at 18:00."]);
  const button = editor(page).getByRole("button", { name: en.versionHistory });
  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  const panel = editor(page).getByRole("complementary", {
    name: en.versionHistory,
  });
  await expect(panel.getByText(en.noVersions)).toBeVisible();
  await panel.getByLabel(en.versionName).fill("Before the council");
  await panel.getByRole("button", { name: en.saveVersion }).click();
  const listed = panel.getByRole("listitem");
  await expect(listed).toHaveCount(1);
  await expect(listed).toContainText("Before the council");
  await expect(listed).toContainText("Olena Hrytsenko");
  await expect(listed).toContainText(/\d{2}:\d{2}/);

  // Changed after: the version still has the text as it was.
  await editor(page).locator(".ProseMirror").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Buses at 19:00.");
  await expect(editor(page).getByRole("status")).toHaveText(en.saved);
  await panel.getByRole("button", { name: "View Before the council" }).click();
  const shown = panel.getByRole("document", {
    name: "The text of Before the council",
  });
  await expect(shown).toContainText("Shelters open at 18:00.");
  await expect(shown).not.toContainText("Buses");
  await expect(shown).toBeFocused();
  await panel.getByRole("button", { name: en.allVersions }).click();
  await expect(listed).toHaveCount(1);
  await panel.getByRole("button", { name: en.close }).click();
  await expect(panel).toBeHidden();
  await expect(button).toBeFocused();
  await expect(
    editor(page).getByRole("complementary", { name: en.notes }),
  ).toBeAttached();
});

test("comment threads: the quote first; replies folded until opened", async ({
  page,
}) => {
  await page.goto(await newDoc(page, "Routes"));
  await write(page, ["Route A runs along the ring road to the stadium."]);
  await comment(page, "stadium", "Which car park?");
  const thread = editor(page).getByRole("region", { name: /Comment by/ });
  await expect(thread.locator(".quote")).toHaveText("“stadium”");
  await reply(thread, "The north one.");
  await reply(thread, "Agreed.");
  await expect(thread.locator("p.post")).toHaveCount(3);

  // Opened again: the first comment and "2 replies", folded.
  await page.reload();
  const folded = editor(page).getByRole("region", { name: /Comment by/ });
  await expect(folded).toContainText("Which car park?");
  await expect(folded).not.toContainText("The north one.");
  await expect(folded.getByRole("textbox", { name: en.reply })).toHaveCount(0);
  const more = folded.getByRole("button", { name: "2 replies" });
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await more.click();
  await expect(folded.locator("p.post")).toHaveCount(3);
  await expect(folded).toContainText("Agreed.");
  await expect(folded.getByRole("button", { name: en.resolve })).toBeVisible();
  await expect(
    folded.getByRole("button", { name: en.reply, exact: true }),
  ).toBeVisible();
  // A reply's notification names the thread: it opens unfolded.
  await page.goto(
    `${page.url()}&comment=${await editor(page).locator(".ProseMirror mark.comment").getAttribute("data-id")}`,
  );
  const named = editor(page).getByRole("region", { name: /Comment by/ });
  await expect(named.locator("p.post")).toHaveCount(3);
  await named.getByRole("button", { name: en.resolve }).click();
  await expect(named).toHaveCount(0);
});

test("More holds the rest: suggesting, a row, Word, PDF, approval, must-read", async ({
  page,
}) => {
  // An owner with the records app may publish a must-read; this server has
  // none, so the list of apps says it has.
  await page.route("**/api/v1/apps", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.apps.push({ id: "records" });
    await route.fulfill({ response, json: body });
  });
  await page.goto(await newDoc(page, "More"));
  await write(page, ["Totals"]);
  await page.keyboard.press("Enter");
  await editor(page)
    .getByRole("toolbar")
    .getByRole("button", { name: en.insertTable })
    .click();
  const tools = editor(page).getByRole("toolbar");
  const more = tools.getByRole("button", { name: en.more });
  await more.click();
  const menu = editor(page).getByRole("menu", { name: en.more });
  await expect(
    menu.getByRole("menuitemcheckbox", { name: en.suggestChanges }),
  ).toHaveAttribute("aria-checked", "false");
  for (const name of [
    en.addRow,
    en.downloadWord,
    en.pdf,
    en.sendForApproval,
    en.publishMustRead,
  ])
    await expect(menu.getByRole("menuitem", { name })).toBeVisible();
  // Keys: the first item has focus, the arrows move, Escape goes back.
  await expect(menu.getByRole("menuitemcheckbox")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: en.addRow })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();

  // A row added to the table the cursor is in.
  await editor(page).locator(".ProseMirror td").first().click();
  await more.click();
  await menu.getByRole("menuitem", { name: en.addRow }).click();
  await expect(menu).toBeHidden();
  await expect(editor(page).locator(".ProseMirror tr")).toHaveCount(4);

  // Suggesting, on and off.
  await more.click();
  await menu.getByRole("menuitemcheckbox", { name: en.suggestChanges }).click();
  await expect(editor(page).getByLabel(en.mode)).toHaveValue("suggesting");
  await more.click();
  await expect(
    menu.getByRole("menuitemcheckbox", { name: en.suggestChanges }),
  ).toHaveAttribute("aria-checked", "true");
  await menu.getByRole("menuitemcheckbox", { name: en.suggestChanges }).click();
  await expect(editor(page).getByLabel(en.mode)).toHaveValue("editing");

  // The must-read dialog opens from it.
  await more.click();
  await menu.getByRole("menuitem", { name: en.publishMustRead }).click();
  const dialog = editor(page).getByRole("dialog", { name: en.publishMustRead });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: en.cancel }).click();
  await expect(dialog).toBeHidden();
});

test("the board's screen, at 1440 x 900", async ({ page, browser }) => {
  await page.clock.setFixedTime(new Date("2026-12-04T15:00:00Z"));
  const address = await newDoc(page, "Competition brief");
  await page.goto(address);
  const text = editor(page).locator(".ProseMirror");
  const tools = editor(page).getByRole("toolbar");
  await text.click();
  await tools.getByLabel(en.style).selectOption("1");
  await page.keyboard.type("Competition brief, Wola Courtyards");
  await page.keyboard.press("Enter");
  await tools.getByLabel(en.style).selectOption("p");
  await page.keyboard.type(
    "Housing for 140 households around three linked courtyards. The jury reads entries on 18 December.",
  );
  await page.keyboard.press("Enter");
  await tools.getByLabel(en.style).selectOption("2");
  await page.keyboard.type("What we lead with");
  await page.keyboard.press("Enter");
  await tools.getByLabel(en.style).selectOption("p");
  await page.keyboard.type(
    "Each courtyard has a different use: play, gardening and quiet. Ground floors stay open to the street.",
  );
  await page.keyboard.press("Enter");
  await tools.getByRole("button", { name: en.bulletList }).click();
  await page.keyboard.type("Play");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Gardening");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await tools.getByLabel(en.style).selectOption("2");
  await page.keyboard.type("Areas");
  await page.keyboard.press("Enter");
  await tools.getByLabel(en.style).selectOption("p");
  await tools.getByRole("button", { name: en.insertTable }).click();
  for (const cell of [
    "Use",
    "Area",
    "",
    "Flats",
    "9,800 m²",
    "",
    "Courtyards",
    "2,400 m²",
  ]) {
    await page.keyboard.type(cell);
    await page.keyboard.press("Tab");
  }
  await expect(editor(page).getByRole("status")).toHaveText(en.saved);

  await comment(
    page,
    "Wola",
    "Should we lead with the courtyard or with the street edge?",
  );
  let thread = editor(page).getByRole("region", { name: /Comment by/ });
  await reply(thread, "Courtyard. The jury asked for shared outdoor space.");
  await comment(page, "Areas", "Flats area is from rev B. Can you update?");
  thread = editor(page)
    .getByRole("region", { name: /Comment by/ })
    .last();
  await reply(thread, "Updated.");

  // A colleague reads along.
  const maja = await newcomer(page, browser, "Maja Nowak");
  await maja.goto(address);
  await editor(maja).getByLabel(en.mode).selectOption("viewing");

  await page.reload();
  await expect(
    editor(page).getByRole("img", { name: "Maja Nowak is viewing" }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(
    editor(page).getByRole("button", { name: "1 reply" }),
  ).toHaveCount(2);
  // The first thread open, as on the board.
  await editor(page).getByRole("button", { name: "1 reply" }).first().click();
  await editor(page).getByLabel(en.docName).blur();
  await page.screenshot({
    path: "test-results/screens/next-ui-doc-editor.png",
  });
  await maja.context().close();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  async function fits(page: Page): Promise<void> {
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
    const [scroll, client] = await editor(page).evaluate((el) => [
      el.scrollWidth,
      el.clientWidth,
    ]);
    expect(scroll).toBeLessThanOrEqual(client);
  }

  test("the header, More and the version history fit; targets are 44px", async ({
    page,
  }) => {
    await page.goto(
      await newDoc(page, "Evacuation routes for the river districts"),
    );
    await write(page, ["Route A runs along the ring road."]);
    await fits(page);
    for (const control of [
      editor(page).getByRole("link", { name: "Plans" }),
      editor(page).getByRole("button", { name: en.versionHistory }),
      editor(page).getByRole("button", { name: en.share }),
      editor(page).getByLabel(en.mode),
      editor(page)
        .getByRole("toolbar")
        .getByRole("button", { name: en.bulletList }),
      editor(page).getByRole("toolbar").getByRole("button", { name: en.more }),
    ]) {
      const box = (await control.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await editor(page)
      .getByRole("toolbar")
      .getByRole("button", { name: en.more })
      .click();
    const menu = editor(page).getByRole("menu", { name: en.more });
    await expect(menu).toBeVisible();
    await fits(page);
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    for (const item of await menu.getByRole("menuitem").all())
      expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.keyboard.press("Escape");

    await editor(page).getByRole("button", { name: en.versionHistory }).click();
    const panel = editor(page).getByRole("complementary", {
      name: en.versionHistory,
    });
    await expect(panel).toBeVisible();
    await expect(editor(page).locator(".page")).toBeHidden();
    await panel.getByLabel(en.versionName).fill("First draft");
    await panel.getByRole("button", { name: en.saveVersion }).click();
    await expect(panel.getByRole("listitem")).toContainText("First draft");
    await fits(page);
    await page.screenshot({
      path: "test-results/screens/next-ui-doc-editor-phone.png",
    });
    await panel.getByRole("button", { name: en.close }).click();
    await expect(editor(page).locator(".page")).toBeVisible();
  });
});
