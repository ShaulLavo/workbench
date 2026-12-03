import { expect } from "@playwright/test";
import { HARNESS_HOSTS, isTouchProject, test } from "./harness";

const probes = "/src/theme-probes.tsx";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("harness-ready")).toBeVisible();
});

test("both consumers of a derived store render after a synchronous read", async ({ page }) => {
  const values = await page.evaluate(async (url) => {
    const { createSubscribable, createDerivedSubscribable }: typeof import("../src/theme-probes") =
      await import(url);
    const source = createSubscribable(1);
    const derived = createDerivedSubscribable(source, (value) => value * 2);
    const left = document.body.appendChild(document.createElement("output"));
    const right = document.body.appendChild(document.createElement("output"));
    const stops = [
      source.subscribe(derived.getSnapshot),
      derived.subscribe(() => (left.value = String(derived.getSnapshot()))),
      derived.subscribe(() => (right.value = String(derived.getSnapshot()))),
    ];
    source.set(3);
    stops.forEach((stop) => stop());
    return [left.value, right.value];
  }, probes);
  expect(values).toEqual(["6", "6"]);
});

test("scoped theme observations react to [data-wb-theme-scope] attributes and ignore unmarked style churn", async ({
  page,
}) => {
  await page.evaluate(async (url) => {
    const { observeWorkbenchTheme, resolveColorScheme }: typeof import("../src/theme-probes") = await import(
      url
    );
    const unmarked = document.body.appendChild(document.createElement("div"));
    unmarked.id = "unmarked-ancestor";
    const scope = unmarked.appendChild(document.createElement("div"));
    scope.id = "scoped-theme-host";
    scope.dataset.wbThemeScope = "";
    scope.dataset.wbColorScheme = "dark";
    const output = scope.appendChild(document.createElement("output"));
    output.id = "nested-theme-result";
    const count = document.body.appendChild(document.createElement("output"));
    count.id = "nested-theme-count";
    let calls = 0;
    const showScheme = () => {
      output.value = resolveColorScheme(output);
    };
    observeWorkbenchTheme(output, () => {
      calls += 1;
      count.value = String(calls);
      showScheme();
    });
    count.value = "0";
    showScheme();
  }, probes);

  const output = page.locator("#nested-theme-result");
  const count = page.locator("#nested-theme-count");
  await expect(output).toHaveText("dark");
  await expect(count).toHaveText("0");

  // Inline style changes on unmarked ancestors and on [data-wb-theme-scope] must NOT fire theme notifications.
  await page.evaluate(async () => {
    const unmarked = document.getElementById("unmarked-ancestor")!;
    const scope = document.getElementById("scoped-theme-host")!;
    unmarked.style.setProperty("--explorer-col", "320px");
    scope.style.setProperty("--explorer-col", "320px");
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await expect(count).toHaveText("0");

  // Changing data-wb-color-scheme on the marked scope notifies descendants inside that scope.
  await page.locator("#scoped-theme-host").evaluate((el) => {
    el.dataset.wbColorScheme = "light";
  });
  await expect(output).toHaveText("light");
  await expect(count).toHaveText("1");
});

test("theme observation uses the embedded document and its media queries", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.evaluate(async (url) => {
    const { observeWorkbenchTheme, resolveColorScheme }: typeof import("../src/theme-probes") = await import(
      url
    );
    const frame = document.createElement("iframe");
    frame.title = "theme fixture";
    frame.srcdoc = '<html style="color-scheme: light dark"><body><output></output></body></html>';
    await new Promise<void>((resolve) => {
      frame.addEventListener("load", () => resolve(), { once: true });
      document.body.appendChild(frame);
    });
    const output = frame.contentDocument!.querySelector("output")!;
    const showScheme = () => (output.value = resolveColorScheme(output));
    observeWorkbenchTheme(output, showScheme);
    showScheme();
  }, probes);
  const output = page.frameLocator('iframe[title="theme fixture"]').locator("output");
  await expect(output).toHaveText("light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(output).toHaveText("dark");
  await output.evaluate((el) => (el.ownerDocument.documentElement.style.colorScheme = "light"));
  await expect(output).toHaveText("light");
});

test("theme callbacks settle when they reflect the current scheme onto their host", async ({ page }) => {
  const result = await page.evaluate(async (url) => {
    const { observeWorkbenchTheme, resolveColorScheme }: typeof import("../src/theme-probes") = await import(
      url
    );
    const host = document.body.appendChild(document.createElement("div"));
    host.dataset.wbThemeScope = "";
    host.dataset.wbColorScheme = "light";
    let notifications = 0;
    const stop = observeWorkbenchTheme(host, () => {
      notifications += 1;
      if (notifications >= 6) stop();
      host.dataset.observedScheme = resolveColorScheme(host);
    });
    host.dataset.wbColorScheme = "dark";
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    stop();
    host.remove();
    return { notifications, scheme: host.dataset.observedScheme };
  }, probes);
  expect(result).toEqual({ notifications: 1, scheme: "dark" });
});

test("terminal colors resolve CSS aliases, wide gamut and missing tokens", async ({ page }) => {
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning") warnings.push(message.text());
  });
  const colors = await page.evaluate(async (url) => {
    const { readTerminalTokenColors }: typeof import("../src/theme-probes") = await import(url);
    const host = document.body.appendChild(document.createElement("div"));
    host.style.setProperty("color-scheme", "light");
    host.style.setProperty("--accent", "oklch(0.75 0.2 145)");
    host.style.setProperty("--wb-term-bg", "var(--accent)");
    host.style.setProperty("--wb-term-ansi-0", "color(display-p3 0.22 0.4 0.6 / 0.01)");
    host.style.setProperty("--wb-term-ansi-1", "color(display-p3 1 0 0)");
    host.style.setProperty("--wb-term-fg", "var(--missing)");
    host.style.setProperty("--wb-term-cursor", "invalid");
    return readTerminalTokenColors(host);
  }, probes);

  expect(colors.background).toEqual({ r: 69, g: 205, b: 85 });
  expect(colors.ansi[0]).toEqual({ r: 37, g: 103, b: 157 });
  expect(colors.ansi[1]).toEqual({ r: 255, g: 0, b: 0 });
  expect(colors.foreground).toEqual({ r: 17, g: 19, b: 24 });
  expect(colors.cursor).toEqual({ r: 26, g: 75, b: 224 });
  expect(warnings).toEqual(
    expect.arrayContaining([
      expect.stringContaining("--wb-term-fg"),
      expect.stringContaining("--wb-term-cursor"),
    ]),
  );
});

test("terminal tokens use the host's registered properties and current color", async ({ page }) => {
  const colors = await page.evaluate(async (url) => {
    const { readTerminalTokenColors }: typeof import("../src/theme-probes") = await import(url);
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = `
      @property --wb-term-bg {
        syntax: "<color>";
        inherits: false;
        initial-value: red;
      }
      #terminal-color-host span { color: red; }
    `;
    const host = document.body.appendChild(document.createElement("div"));
    host.id = "terminal-color-host";
    host.style.color = "lime";
    host.style.setProperty("--wb-term-bg", "lime");
    host.style.setProperty("--wb-term-cursor", "currentColor");
    return readTerminalTokenColors(host);
  }, probes);

  const lime = { r: 0, g: 255, b: 0 };
  expect(colors.background).toEqual(lime);
  expect(colors.cursor).toEqual(lime);
});

test("a shell revision applies a CSSOM row height change to both lists", async ({ page }) => {
  await page.evaluate(async (url) => {
    const { mountThemeListProbes }: typeof import("../src/theme-probes") = await import(url);
    mountThemeListProbes();
  }, probes);

  const selectors = ["#theme-list-probes [data-wb-virtual-list]", '[data-testid="theme-tree-probe"]'];
  const rowSpacing = () =>
    page.evaluate(
      (lists) =>
        lists.map((list) => {
          const first = document.querySelector(`${list} [data-index="0"]`);
          const second = document.querySelector(`${list} [data-index="1"]`);
          if (!first || !second) return 0;
          return second.getBoundingClientRect().top - first.getBoundingClientRect().top;
        }),
      selectors,
    );

  await expect.poll(rowSpacing).toEqual([28, 28]);
  await page.getByRole("button", { name: "Update row height" }).evaluate((button) => {
    if (button instanceof HTMLButtonElement) button.click();
  });
  await expect.poll(rowSpacing).toEqual([42, 42]);
});

test("a mounted Ghostty terminal applies a wide-gamut token from an intervening host", async ({
  page,
}, testInfo) => {
  const touch = isTouchProject(testInfo);
  if (touch) await page.getByTestId("mobile-pane-terminal").tap();
  const terminal = page.locator('[data-wb-terminal][data-session-id="bash-1"]');
  await expect(terminal).toHaveAttribute("data-ready", "true");
  await terminal.evaluate(async (element) => {
    const host = element.parentElement!;
    host.style.setProperty("--custom-terminal-background", "color(display-p3 0.22 0.4 0.6)");
    host.style.setProperty("--wb-term-bg", "var(--custom-terminal-background)");
    element.closest("[data-wb-theme-scope]")?.classList.add("wb-wide-gamut-probe");
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  if (touch) await page.getByTestId("mobile-pane-editor").tap();
  await expect(page.getByTestId("terminal-appearance-probe")).toContainText("bg=37,103,157");
});

for (const { path } of HARNESS_HOSTS) {
  test(`editor syntax and warning colors on ${path}`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByTestId("harness-ready")).toBeVisible();
    const colors = await page.evaluate(async (url) => {
      const { buildWorkbenchEditorTheme }: typeof import("../src/theme-probes") = await import(url);
      const host = document.body.appendChild(document.createElement("div"));
      host.style.setProperty("--wb-syn-function", "rgb(12 34 56)");
      host.style.setProperty("--wb-syn-property", "rgb(77 88 99)");
      host.style.setProperty("--wb-syn-attr", "rgb(99 88 77)");
      host.style.setProperty("--wb-syn-punct", "rgb(99 9 9)");
      host.style.setProperty("--wb-warn", "rgb(90 80 70)");

      const probe = host.appendChild(document.createElement("span"));
      const reference = host.appendChild(document.createElement("span"));
      reference.style.backgroundColor = "color-mix(in oklab, rgb(90 80 70) 20%, transparent)";
      const expectedWarning = getComputedStyle(reference).backgroundColor;

      return [buildWorkbenchEditorTheme(host), buildWorkbenchEditorTheme(null)].map((theme) => {
        const ink = [
          theme.syntax?.function,
          theme.syntax?.property,
          theme.syntax?.attribute,
          theme.syntax?.bracket,
        ].map((color) => {
          probe.style.color = color ?? "";
          return getComputedStyle(probe).color;
        });
        probe.style.backgroundColor = theme.colors?.["lsp.diagnostic.warningBackground"] ?? "";
        return { ink, warningMatches: getComputedStyle(probe).backgroundColor === expectedWarning };
      });
    }, probes);
    const expected = {
      ink: ["rgb(12, 34, 56)", "rgb(77, 88, 99)", "rgb(99, 88, 77)", "rgb(99, 9, 9)"],
      warningMatches: true,
    };
    expect(colors).toEqual([expected, expected]);
  });
}
