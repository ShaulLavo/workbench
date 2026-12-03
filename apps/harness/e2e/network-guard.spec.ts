import { expect, type Browser } from "@playwright/test";
import { guardNetworkChanges, test, type GuardedContext } from "./harness";

type RequestFailedListener = Parameters<GuardedContext["on"]>[1];

function failedRequest(errorText: string): Parameters<RequestFailedListener>[0] {
  return { failure: () => ({ errorText }), url: () => "http://127.0.0.1:4173/src/main.tsx" };
}

/** Guards a real context but lets the test deliver `requestfailed` events itself. */
async function guardedPage(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  let deliver: RequestFailedListener = () => {};
  const check = guardNetworkChanges({
    on: (_event, listener) => {
      deliver = listener;
    },
    off: () => {},
    close: (options) => context.close(options),
  });
  return { context, page, check, deliver: (errorText: string) => deliver(failedRequest(errorText)) };
}

test("a network change fails the waiting step at once and names the cause", async ({ browser }) => {
  const { page, check, deliver } = await guardedPage(browser);
  await page.setContent("<p>blank harness</p>");
  const waiting = page.getByTestId("harness-ready").waitFor();

  deliver("net::ERR_NETWORK_CHANGED");

  await expect(waiting).rejects.toThrow(/ERR_NETWORK_CHANGED[\s\S]*--net loopback/);
  expect(check).toThrow(/aborted http:\/\/127\.0\.0\.1:4173\/src\/main\.tsx with net::ERR_NETWORK_CHANGED/);
});

test("other request failures leave the test running", async ({ browser }) => {
  const { context, page, check, deliver } = await guardedPage(browser);
  await page.setContent("<p>harness</p>");

  deliver("net::ERR_ABORTED");

  await expect(page.locator("p")).toHaveText("harness");
  expect(check).not.toThrow();
  await context.close();
});
