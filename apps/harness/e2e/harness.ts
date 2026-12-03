import { test as base, expect, type Page, type Request, type TestInfo } from "@playwright/test";

const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";

type FailedRequest = Pick<Request, "failure" | "url">;

/** The parts of a browser context the network-change guard listens to and closes. */
export interface GuardedContext {
  on(event: "requestfailed", listener: (request: FailedRequest) => void): unknown;
  off(event: "requestfailed", listener: (request: FailedRequest) => void): unknown;
  close(options: { reason: string }): Promise<void>;
}

function networkChangedMessage(url: string): string {
  return [
    `Chromium aborted ${url} with ${NETWORK_CHANGED}.`,
    "A network interface on this host changed (another job's Docker container, a VPN), and",
    "Chromium cancels every in-flight request when that happens, localhost ones included.",
    "Run browser tests in a network namespace that holds only loopback, for example with the",
    "heavy runner's `--net loopback`.",
  ].join(" ");
}

/**
 * Fails the test as soon as Chromium aborts a request because the host's network changed, instead
 * of letting it time out later on whatever the lost module was going to render. Returns the
 * teardown check, which also fails a test that finished before the close interrupted it. A close
 * that rejects (the browser is already shutting down) is kept as the error's cause, never left
 * unhandled.
 */
export function guardNetworkChanges(context: GuardedContext): () => Promise<void> {
  let message: string | undefined;
  let closeError: Promise<unknown> = Promise.resolve(undefined);
  const onRequestFailed = (request: FailedRequest) => {
    if (message !== undefined || request.failure()?.errorText !== NETWORK_CHANGED) return;
    message = networkChangedMessage(request.url());
    closeError = context.close({ reason: message }).then(
      () => undefined,
      (error: unknown) => error,
    );
  };
  context.on("requestfailed", onRequestFailed);
  return async () => {
    context.off("requestfailed", onRequestFailed);
    if (message === undefined) return;
    const cause = await closeError;
    if (cause === undefined) throw new Error(message);
    throw new Error(message, { cause });
  };
}

/** Playwright's `test` with every browser context guarded against host network changes. */
export const test = base.extend({
  context: async ({ context }, use) => {
    const check = guardNetworkChanges(context);
    await use(context);
    await check();
  },
});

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
