import { describe, expect, test, vi } from "vitest";
import { createSubscribable } from "../../core/subscribable";
import { observeWorkbenchTheme, parseCssColor, resolveColorScheme } from "../index";
import { bindWorkbenchThemeVersion } from "../theme";

function flushAnimationFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

describe("parseCssColor", () => {
  test("parses rgb, rgba, color(srgb), and hex formats", () => {
    expect(parseCssColor("rgb(26, 75, 224)")).toEqual({ r: 26, g: 75, b: 224 });
    expect(parseCssColor("rgba(10, 13, 20, 0.8)")).toEqual({ r: 10, g: 13, b: 20 });
    expect(parseCssColor("color(srgb 1 0.5 0)")).toEqual({ r: 255, g: 128, b: 0 });
    expect(parseCssColor("#1a4be0")).toEqual({ r: 26, g: 75, b: 224 });
    expect(parseCssColor("#0af")).toEqual({ r: 0, g: 170, b: 255 });
    expect(parseCssColor("color(srgb 1.6e0 -0.1 .5 / 0.01)")).toEqual({ r: 255, g: 0, b: 128 });
    expect(parseCssColor("rgb(1 2 3 broken")).toBeUndefined();
    expect(parseCssColor("color(srgb 1 2 3) broken")).toBeUndefined();
    expect(parseCssColor("not-a-color")).toBeUndefined();
  });
});

describe("resolveColorScheme & observeWorkbenchTheme", () => {
  test("a scope publishes one synchronous revision to each of its subscribed hosts", () => {
    const scope = document.body.appendChild(document.createElement("div"));
    const child = scope.appendChild(document.createElement("div"));
    const revision = createSubscribable(0);
    const onScope = vi.fn();
    const onChild = vi.fn();
    const onOutside = vi.fn();
    const stops = [
      bindWorkbenchThemeVersion(scope, revision),
      observeWorkbenchTheme(scope, onScope),
      observeWorkbenchTheme(child, onChild),
      observeWorkbenchTheme(document.body, onOutside),
    ];

    try {
      revision.set(1);
      expect(onScope).toHaveBeenCalledTimes(1);
      expect(onChild).toHaveBeenCalledTimes(1);
      expect(onOutside).not.toHaveBeenCalled();
    } finally {
      stops.forEach((stop) => stop());
      scope.remove();
    }
  });

  test("coalesces multiple documentElement and [data-wb-theme-scope] attribute mutations to 1 rAF notification", async () => {
    const scope = document.body.appendChild(document.createElement("div"));
    scope.dataset.wbThemeScope = "";
    const inside = scope.appendChild(document.createElement("div"));
    const outside = document.body.appendChild(document.createElement("div"));

    const onInside = vi.fn();
    const onOutside = vi.fn();
    const stopInside = observeWorkbenchTheme(inside, onInside);
    const stopOutside = observeWorkbenchTheme(outside, onOutside);

    try {
      scope.dataset.wbColorScheme = "dark";
      scope.dataset.wbTheme = "midnight";
      scope.className = "custom-scope";
      await flushAnimationFrames();
      expect(onInside).toHaveBeenCalledTimes(1);
      expect(onOutside).toHaveBeenCalledTimes(0);

      document.documentElement.dataset.wbColorScheme = "dark";
      document.documentElement.dataset.wbTheme = "high-contrast";
      document.documentElement.classList.add("wb-test-root");
      await flushAnimationFrames();
      expect(onInside).toHaveBeenCalledTimes(2);
      expect(onOutside).toHaveBeenCalledTimes(1);
    } finally {
      stopInside();
      stopOutside();
      scope.remove();
      outside.remove();
      delete document.documentElement.dataset.wbColorScheme;
      delete document.documentElement.dataset.wbTheme;
      document.documentElement.classList.remove("wb-test-root");
    }
  });

  test("ignores unmarked ancestors, inline style on [data-wb-theme-scope], DOM churn, and window resize", async () => {
    const unmarked = document.body.appendChild(document.createElement("div"));
    const scope = unmarked.appendChild(document.createElement("div"));
    scope.dataset.wbThemeScope = "";
    const host = scope.appendChild(document.createElement("div"));

    const onChange = vi.fn();
    const stop = observeWorkbenchTheme(host, onChange);

    try {
      unmarked.style.colorScheme = "dark";
      unmarked.className = "unrelated-ancestor";
      scope.style.setProperty("--explorer-col", "320px");
      scope.style.colorScheme = "dark";

      const churn = document.body.appendChild(document.createElement("div"));
      for (let i = 0; i < 100; i += 1) {
        churn.appendChild(document.createElement("span"));
      }
      churn.remove();

      window.dispatchEvent(new Event("resize"));
      await flushAnimationFrames();
      expect(onChange).toHaveBeenCalledTimes(0);
    } finally {
      stop();
      unmarked.remove();
    }
  });

  test("cancels pending rAF and cleans up subscriptions when the last listener unsubscribes", async () => {
    const scope = document.body.appendChild(document.createElement("div"));
    scope.dataset.wbThemeScope = "";
    const host = scope.appendChild(document.createElement("div"));

    const rafCallbacks: FrameRequestCallback[] = [];
    const cancelledIds: number[] = [];
    let nextId = 1;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++;
      rafCallbacks.push(cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      cancelledIds.push(id);
    });

    const first = vi.fn();
    const second = vi.fn();
    const listeners = new Set<() => void>();
    const stopFirst = observeWorkbenchTheme(host, first, {
      themeVersion: {
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const stopSecond = observeWorkbenchTheme(host, second);

    try {
      for (const listener of listeners) listener();
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(0);
      stopFirst();
      expect(listeners.size).toBe(0);

      // Mutate scope to queue a MutationObserver callback, wait for microtask to schedule rAF, then unsubscribe before rAF runs.
      scope.dataset.wbColorScheme = "dark";
      await Promise.resolve();
      await Promise.resolve();
      expect(rafCallbacks.length).toBe(1);

      stopSecond();
      expect(cancelledIds).toEqual([1]);

      // Even if a stale rAF callback were invoked after unsubscribe, it must not fire listeners.
      for (const cb of rafCallbacks) cb(performance.now());
      expect(second).toHaveBeenCalledTimes(0);
      expect(resolveColorScheme(document.documentElement)).toBe("light");
    } finally {
      stopFirst();
      stopSecond();
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
      scope.remove();
    }
  });
});
