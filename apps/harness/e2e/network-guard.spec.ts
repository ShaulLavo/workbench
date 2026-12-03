import { expect, type Browser, type BrowserContext } from "@playwright/test";
import { guardNetworkChanges, test, type GuardedContext } from "./harness";

type RequestFailedListener = Parameters<GuardedContext["on"]>[1];

function failedRequest(errorText: string): Parameters<RequestFailedListener>[0] {
  return { failure: () => ({ errorText }), url: () => "http://127.0.0.1:4173/src/main.tsx" };
}

/**
 * Guards a real context but lets the test deliver `requestfailed` events itself. `close` defaults
 * to closing that context.
 */
async function guardedPage(
  browser: Browser,
  close: (context: BrowserContext, options: { reason: string }) => Promise<void> = (context, options) =>
    context.close(options),
) {
  const context = await browser.newContext();
  const page = await context.newPage();
  let deliver: RequestFailedListener = () => {};
  const check = guardNetworkChanges({
    on: (_event, listener) => {
      deliver = listener;
    },
    off: () => {},
    close: (options) => close(context, options),
  });
  return { context, page, check, deliver: (errorText: string) => deliver(failedRequest(errorText)) };
}

/** Collects unhandled rejections until the returned function is called. */
function recordUnhandledRejections(): () => unknown[] {
  const rejections: unknown[] = [];
  const record = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", record);
  return () => {
    process.off("unhandledRejection", record);
    return rejections;
  };
}

test("a network change fails the waiting step at once and names the cause", async ({ browser }) => {
  const { page, check, deliver } = await guardedPage(browser);
  await page.setContent("<p>blank harness</p>");
  const waiting = page.getByTestId("harness-ready").waitFor();

  deliver("net::ERR_NETWORK_CHANGED");

  await expect(waiting).rejects.toThrow(/ERR_NETWORK_CHANGED[\s\S]*--net loopback/);
  await expect(check()).rejects.toThrow(
    /aborted http:\/\/127\.0\.0\.1:4173\/src\/main\.tsx with net::ERR_NETWORK_CHANGED/,
  );
});

test("a close that fails during browser shutdown stays handled and becomes the cause", async ({
  browser,
}) => {
  const shutdown = new Error("browserContext.close: Target.disposeBrowserContext: Browser has been closed");
  const { context, check, deliver } = await guardedPage(browser, () => Promise.reject(shutdown));
  const stopRecording = recordUnhandledRejections();

  deliver("net::ERR_NETWORK_CHANGED");
  // Node reports unhandled rejections once the microtask queue drains, before immediates run.
  await new Promise((resolve) => setImmediate(resolve));

  expect(stopRecording()).toEqual([]);
  const reported = await check().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(reported).toBeInstanceOf(Error);
  expect((reported as Error).message).toContain("net::ERR_NETWORK_CHANGED");
  expect((reported as Error).cause).toBe(shutdown);
  await context.close();
});

test("other request failures leave the test running", async ({ browser }) => {
  const { context, page, check, deliver } = await guardedPage(browser);
  await page.setContent("<p>harness</p>");

  deliver("net::ERR_ABORTED");

  await expect(page.locator("p")).toHaveText("harness");
  await check();
  await context.close();
});
