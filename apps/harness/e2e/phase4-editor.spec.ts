import { expect, test } from "@playwright/test";

function paintedSyntaxRanges(host: Element, color: string): string[] {
  const ranges: string[] = [];
  for (const [name, highlight] of CSS.highlights) {
    for (const range of highlight) {
      const element = range.startContainer.parentElement;
      if (!element || !host.contains(element)) continue;
      if (getComputedStyle(element, `::highlight(${name})`).color !== color) continue;
      const text = new Range();
      text.setStart(range.startContainer, range.startOffset);
      text.setEnd(range.endContainer, range.endOffset);
      ranges.push(text.toString());
    }
  }
  return ranges;
}

test("paints TSX and SCSS syntax with an imported VS Code theme", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Computed highlight pseudo-element colors are checked in Chromium");

  await page.goto("/?imported-editor-theme");
  await expect(page.getByTestId("harness-ready")).toBeVisible();
  const tsx = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]');
  await expect(tsx).toHaveAttribute("data-status", "ready");
  await expect
    .poll(() => tsx.evaluate(paintedSyntaxRanges, "rgb(166, 91, 39)"))
    .toContain('"Shared Workbench Ready"');

  await page.getByRole("tab", { name: "card.scss" }).click();
  const scss = page.locator('[data-wb-editor][data-document-id="src/card.scss"]');
  await expect(scss).toHaveAttribute("data-status", "ready");
  await expect
    .poll(async () => {
      const ranges = await scss.evaluate(paintedSyntaxRanges, "rgb(3, 151, 167)");
      return ranges.filter((range) => range === "$accent").length;
    })
    .toBe(2);
});

for (const host of [
  { name: "plain-CSS (Sprockt)", path: "/" },
  { name: "Tailwind v4 (Fregat)", path: "/tailwind.html" },
] as const) {
  test(`editor-theme-and-groups on ${host.name}`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });

    await page.goto(host.path);
    await expect(page.getByTestId("harness-ready")).toBeVisible();

    const isTouch = testInfo.project.name === "webkit-touch";
    if (isTouch) {
      await page.getByTestId("mobile-pane-editor").tap();
    }

    // Live Singapore editor mounts inside EditorGroupLayout and shows App.tsx.
    const editorView = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first();
    await expect(editorView).toHaveAttribute("data-status", "ready", { timeout: 10000 });
    await expect(editorView).toHaveAttribute("data-analysis-allowed", "true");
    await expect(page.getByTestId("wb-lsp-status")).toContainText("1E · 0W");

    // Toggle theme and verify Singapore editor stays healthy with zero errors.
    await page.getByTestId("toggle-mode").click();

    if (!isTouch) {
      // Unsaved draft preservation across tab switches (without clobbering sibling tabs).
      await editorView.getByTestId("wb-editor-surface").click();
      await page.keyboard.type("// UNSAVED_DRAFT_MARKER\n");
      await expect(editorView).toContainText("UNSAVED_DRAFT_MARKER");
      await page.locator('[data-testid="wb-editor-tab-src/styles.css"] button[role="tab"]').click();
      const stylesView = page.locator('[data-wb-editor][data-document-id="src/styles.css"]').first();
      await expect(stylesView).toHaveAttribute("data-status", "ready", { timeout: 10000 });
      await expect(stylesView).toContainText("@layer workbench-app");
      await page.locator('[data-testid="wb-editor-tab-src/App.tsx"] button[role="tab"]').click();
      await expect(page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first()).toContainText(
        "UNSAVED_DRAFT_MARKER",
      );

      // Dragging a tab shows edge drop overlay and Escape cancels cleanly without leaving overlay behind.
      const dragTab = page.locator('[data-testid="wb-editor-tab-src/App.tsx"] button[role="tab"]').first();
      const dragBox = await dragTab.boundingBox();
      expect(dragBox).not.toBeNull();
      await page.mouse.move(dragBox!.x + 8, dragBox!.y + dragBox!.height / 2);
      await page.mouse.down();
      await page.mouse.move(dragBox!.x + 18, dragBox!.y + dragBox!.height / 2, {
        steps: 4,
      });
      await expect(page.getByTestId("wb-group-drop-overlay-main")).toBeVisible();
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect(page.getByTestId("wb-group-drop-overlay-main")).toHaveCount(0);

      // Split groups: clicking Split editor creates a second group side-by-side and preserves both drafts.
      await expect(page.locator("[data-wb-editor-group]")).toHaveCount(1);
      await expect(async () => {
        await page.getByTestId("editor-split-right").click();
        await expect(page.locator("[data-wb-editor-group]")).toHaveCount(2, { timeout: 250 });
      }).toPass({ timeout: 5000 });
      await expect(
        page
          .locator('[data-wb-editor-group="main"] [data-wb-editor][data-document-id="src/App.tsx"]')
          .first(),
      ).toContainText("UNSAVED_DRAFT_MARKER");
      await expect(
        page
          .locator(
            '[data-wb-editor-group]:not([data-wb-editor-group="main"]) [data-wb-editor][data-document-id="src/styles.css"]',
          )
          .first(),
      ).toContainText("@layer workbench-app");

      // DiagnosticPeek opens, focuses dialog, and closes cleanly on Escape.
      await page.getByTestId("editor-toggle-peek").click();
      const peek = page.getByTestId("wb-diagnostic-peek");
      await expect(peek).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(peek).toHaveCount(0);

      // Conflict bar appears and Take theirs replaces buffer with disk text.
      await page.getByTestId("editor-trigger-conflict").click();
      await expect(page.getByTestId("wb-editor-conflict-bar")).toBeVisible();
      await page.getByTestId("wb-editor-conflict-theirs").click();
      await expect(page.getByTestId("wb-editor-conflict-bar")).toHaveCount(0);
      await expect(page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first()).toContainText(
        "export const fromDisk = true;",
      );

      // Large file (>2 MiB) disables analysis and displays the large-file tier notice.
      await page.getByTestId("editor-open-large").click();
      await expect(page.getByTestId("wb-editor-large-file-notice")).toBeVisible({ timeout: 10000 });
      await expect(
        page.locator('[data-wb-editor][data-document-id="logs/large.log"]').first(),
      ).toHaveAttribute("data-analysis-allowed", "false");

      // Diff view toggles on, synchronizes split scroll via onDidScroll, and supports stacked mode.
      await page.getByTestId("editor-toggle-diff").click();
      await expect(page.getByTestId("wb-diff-view")).toBeVisible();
      const oldPane = page.getByTestId("wb-diff-pane-old");
      const newPane = page.getByTestId("wb-diff-pane-new");
      await expect(oldPane).toBeVisible();
      await expect(newPane).toBeVisible();

      const readPaneScrollTop = async (paneLocator: typeof oldPane): Promise<number> => {
        return await paneLocator.evaluate((pane) => {
          const candidates = [pane, ...Array.from(pane.querySelectorAll<HTMLElement>("*"))];
          return Math.max(...candidates.map((el) => el.scrollTop));
        });
      };

      const oldBox = await oldPane.boundingBox();
      const newBox = await newPane.boundingBox();
      expect(oldBox).not.toBeNull();
      expect(newBox).not.toBeNull();
      await page.mouse.move(oldBox!.x + oldBox!.width / 2, oldBox!.y + oldBox!.height / 2);
      await page.mouse.wheel(0, 320);
      await expect.poll(() => readPaneScrollTop(newPane)).toBeGreaterThan(40);

      // Reverse direction: scrolling `new` back to top syncs `old` back to top (no dropped scroll).
      await page.mouse.move(newBox!.x + newBox!.width / 2, newBox!.y + newBox!.height / 2);
      await page.mouse.wheel(0, -400);
      await expect.poll(() => readPaneScrollTop(oldPane)).toBeLessThan(10);

      // Scroll `new` down again to the same area to confirm no stale echo suppression blocks re-entry.
      await page.mouse.wheel(0, 320);
      await expect.poll(() => readPaneScrollTop(oldPane)).toBeGreaterThan(40);

      await page.getByTestId("editor-diff-mode").click();
      await expect(page.getByTestId("wb-diff-pane-stacked")).toBeVisible();
      await page.getByTestId("editor-toggle-diff").click();
    }

    expect(errors).toEqual([]);
  });

  test(`markdown-composer on ${host.name}`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });

    await page.goto(host.path);
    await expect(page.getByTestId("harness-ready")).toBeVisible();

    if (testInfo.project.name === "webkit-touch") {
      await page.getByTestId("mobile-pane-editor").tap();
    }

    const composer = page.getByTestId("wb-markdown-composer");
    await expect(composer).toBeVisible();
    await expect(page.getByTestId("wb-composer-placeholder")).toBeVisible();

    // Accessible name "Message" is wired to Singapore's prose input.
    const messageInput = composer.getByLabel("Message");
    await expect(messageInput).toBeAttached();

    // Focus composer, type @app -> mention popup opens -> Enter inserts atomic @src/App.tsx chip.
    await composer.getByTestId("wb-composer-surface").click();
    await page.keyboard.type("Inspect @app");
    await expect(page.getByTestId("wb-composer-mention-menu")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(composer.locator('[data-wb-mention-chip="src/App.tsx"]')).toBeVisible();

    // Atomic single-Backspace deletes the entire @src/App.tsx token with zero partial residue.
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await expect(composer.locator('[data-wb-mention-chip="src/App.tsx"]')).toHaveCount(0);
    await expect(page.getByTestId("composer-text-probe")).toHaveText('"Inspect "');

    // Select comma-containing path via @ popup AND drop bracket-containing path; both render atomic chips and submit intact.
    await page.keyboard.type("@a,b");
    await expect(page.getByTestId("wb-composer-mention-menu")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(composer.locator('[data-wb-mention-chip="src/a,b.ts"]')).toBeVisible();

    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData("application/x-workbench-paths", JSON.stringify(["docs/closing ] bracket.md"]));
      el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await expect(composer.locator('[data-wb-mention-chip="docs/closing ] bracket.md"]')).toBeVisible();

    // Slash command popup inserts command text.
    await page.keyboard.type("/fi");
    await expect(page.getByTestId("wb-composer-slash-menu")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("composer-command-probe")).toContainText("fix");

    // IME composition Enter must NOT submit the prompt.
    await composer.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }),
      );
    });
    await expect(page.getByTestId("composer-submit-probe")).toContainText("submitted: none");

    // Submit prompt on Enter -> emits both tricky mention paths intact and clears composer.
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("composer-submit-probe")).toContainText(
      "[src/a,b.ts | docs/closing ] bracket.md]",
    );
    await expect(page.getByTestId("wb-composer-placeholder")).toBeVisible();

    expect(errors).toEqual([]);
  });
}

test("mobile-touch-webkit never focuses Singapore editor on file-tab tap", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "webkit-touch", "Touch focus assertion runs on webkit-touch");

  await page.goto("/");
  await expect(page.getByTestId("harness-ready")).toBeVisible();

  const editorView = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first();
  await expect(editorView).toHaveAttribute("data-status", "ready", { timeout: 10000 });

  // Focus Singapore editor explicitly via tap on the editor surface first.
  await editorView.getByTestId("wb-editor-surface").tap();
  const activeBeforeTabTap = await page.evaluate(() => {
    const active = document.activeElement;
    return Boolean(active?.closest("[data-wb-editor]"));
  });
  expect(activeBeforeTabTap).toBe(true);

  // Tapping another Singapore file tab blurs the editor input and NEVER focuses the new editor!
  await page.locator('[data-testid="wb-editor-tab-src/styles.css"] button[role="tab"]').tap();
  await expect(page.locator('[data-wb-editor][data-document-id="src/styles.css"]').first()).toHaveAttribute(
    "data-status",
    "ready",
    { timeout: 10000 },
  );

  const focusedInsideEditorAfterTap = await page.evaluate(() => {
    const active = document.activeElement;
    return Boolean(active?.closest(".wb-editor-surface"));
  });
  expect(focusedInsideEditorAfterTap).toBe(false);
});
