import { expect, type Page, type TestInfo } from "@playwright/test";

/** The two harness host pages every cross-host spec runs against. */
export const HARNESS_HOSTS = [
  { name: "plain CSS", path: "/" },
  { name: "Tailwind v4", path: "/tailwind.html" },
] as const;

/**
 * Appends uncaught page exceptions and `console.error` calls to `errors` (a fresh list by default)
 * and returns it; specs assert the list stays empty.
 */
export function collectPageErrors(page: Page, errors: string[] = []): string[] {
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });
  return errors;
}

/** Starts collecting page errors, loads a harness host page and waits for the harness shell. */
export async function openHarness(page: Page, path: string): Promise<string[]> {
  const errors = collectPageErrors(page);
  await page.goto(path);
  await expect(page.getByTestId("harness-ready")).toBeVisible();
  return errors;
}

/** True for the phone-layout Playwright project, which shows one mobile pane at a time. */
export function isTouchProject(testInfo: TestInfo): boolean {
  return testInfo.project.name === "webkit-touch";
}
