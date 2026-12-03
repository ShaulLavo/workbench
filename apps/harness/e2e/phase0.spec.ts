import { expect, type Page } from "@playwright/test";
import { collectPageErrors, guardNetworkChanges, isTouchProject, test } from "./harness";

/** Token checks also fail on any failed request (fonts, CSS chunks), on top of page errors. */
function collectPageAndRequestErrors(page: Page, errors: string[]): void {
  collectPageErrors(page, errors);
  page.on("requestfailed", (req) => {
    errors.push(`requestfailed: ${req.url()} (${req.failure()?.errorText ?? "unknown"})`);
  });
}

test("default tokens on plain CSS and Tailwind v4 hosts", async ({ page, context }, testInfo) => {
  const errors: string[] = [];
  collectPageAndRequestErrors(page, errors);

  await page.goto("/");
  await expect(page.getByTestId("harness-ready")).toHaveAttribute("data-host-kind", "plain");
  await expect(page.getByTestId("root-theme-probe")).toContainText("observedScheme: light");
  await expect(page.getByTestId("root-theme-probe")).toContainText("terminalBg: rgb(255, 255, 255)");

  await page.getByTestId("toggle-mode").click();
  await expect(page.getByTestId("root-theme-probe")).toContainText("observedScheme: dark");
  await expect(page.getByTestId("root-theme-probe")).toContainText("terminalBg: rgb(15, 17, 23)");

  // Scoped embedded theme updates independently of root, sets matching text ink color,
  // and inherits live --wb-keyboard-inset from <html> without shadowing it.
  const scopedCard = page.getByTestId("scoped-theme-card");
  const scopedProbe = page.getByTestId("scoped-theme-probe");
  await expect(scopedProbe).toContainText("scopedObserved: dark");
  await expect(scopedProbe).toHaveCSS("color", "rgb(238, 241, 246)");
  await page.evaluate(() => document.documentElement.style.setProperty("--wb-keyboard-inset", "280px"));
  const inheritedInset = await scopedCard.evaluate((el) =>
    getComputedStyle(el).getPropertyValue("--wb-keyboard-inset").trim(),
  );
  expect(inheritedInset).toBe("280px");
  await page.evaluate(() => document.documentElement.style.removeProperty("--wb-keyboard-inset"));

  await page.getByTestId("toggle-scoped-mode").click();
  await expect(scopedProbe).toContainText("scopedObserved: light");
  await expect(scopedProbe).toHaveCSS("color", "rgb(17, 19, 24)");

  // Compact density reduces desktop rows, while coarse pointers keep 44px touch targets.
  const expectedCompactRow = isTouchProject(testInfo) ? "2.75rem" : "1.375rem";
  await page.getByTestId("toggle-density").click();
  await expect(page.locator("html")).toHaveCSS("--wb-tree-row-height", expectedCompactRow);
  await expect(page.getByTestId("harness-ready")).toHaveCSS("--wb-tree-row-height", expectedCompactRow);

  const tailwind = await context.newPage();
  collectPageAndRequestErrors(tailwind, errors);
  await tailwind.goto("/tailwind.html");
  await expect(tailwind.getByTestId("harness-ready")).toHaveAttribute("data-host-kind", "tailwind");
  await expect(tailwind.getByTestId("root-theme-probe")).toContainText("observedScheme: dark");
  await expect(tailwind.getByTestId("root-theme-probe")).toContainText("terminalBg: rgb(15, 17, 23)");

  const bridgeProbe = tailwind.getByTestId("tailwind-bridge-probe");
  await expect(bridgeProbe).toBeVisible();
  const bridgeCheck = await bridgeProbe.evaluate((el) => {
    const style = getComputedStyle(el);
    const expectedProbe = document.createElement("span");
    expectedProbe.style.color = "var(--wb-fg)";
    expectedProbe.style.backgroundColor = "var(--wb-bg-well)";
    document.body.appendChild(expectedProbe);
    const expectedStyle = getComputedStyle(expectedProbe);
    const result = {
      actualBg: style.backgroundColor,
      expectedBg: expectedStyle.backgroundColor,
      actualColor: style.color,
      expectedColor: expectedStyle.color,
    };
    expectedProbe.remove();
    return result;
  });
  expect(bridgeCheck.actualBg).toBe(bridgeCheck.expectedBg);
  expect(bridgeCheck.actualColor).toBe(bridgeCheck.expectedColor);
  expect(bridgeCheck.actualColor).not.toBe("rgb(255, 0, 255)");

  expect(errors).toEqual([]);
});

test("a themed desktop shell keeps touch-sized tree rows on coarse pointers", async ({
  browser,
  baseURL,
}) => {
  const page = await browser.newPage({ baseURL, hasTouch: true, viewport: { width: 900, height: 800 } });
  const checkNetwork = guardNetworkChanges(page.context());
  try {
    await page.goto("/");
    const shell = page.getByTestId("harness-ready");
    await expect(shell).toHaveAttribute("data-wb-shell", "desktop");
    await page.evaluate(() => {
      document.documentElement.dataset.wbTheme = "custom";
    });
    await shell.evaluate((element) => element.setAttribute("data-wb-theme", "custom"));
    await page.addStyleTag({
      content: '@layer workbench { [data-wb-theme="custom"] { --wb-tree-row-height: 26px; } }',
    });
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await expect(shell).toHaveCSS("--wb-tree-row-height", "2.75rem");
    await expect(page.locator("html")).toHaveCSS("--wb-tree-row-height", "2.75rem");
  } finally {
    await page.close();
  }
  await checkNetwork();
});

test("per-activation touch focus never focuses editor on file-tab tap", async ({ page }, testInfo) => {
  await page.goto("/");
  const editorInput = page.getByTestId("mock-editor-input");
  const stylesTab = page.getByTestId("sample-tab-src/styles.css");

  // Pre-focus the editor input (simulating an open soft keyboard).
  await editorInput.focus();
  await expect(editorInput).toBeFocused();

  if (isTouchProject(testInfo)) {
    await stylesTab.tap();
    await expect(page.getByTestId("focus-decision")).toContainText("focus=false");
    await expect(editorInput).not.toBeFocused();
  } else {
    await stylesTab.click();
    await expect(page.getByTestId("focus-decision")).toContainText("focus=true");
    await expect(editorInput).toBeFocused();
  }
});
