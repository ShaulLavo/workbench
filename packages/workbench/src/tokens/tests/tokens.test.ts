import { describe, expect, test, vi } from "vitest";
import { createSubscribable } from "../../core/subscribable";
import { observeWorkbenchTheme, parseCssColor, resolveColorScheme } from "../index";
import { bindWorkbenchThemeVersion } from "../theme";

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
  test("a scope publishes one explicit revision to each of its subscribed hosts", () => {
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

  test("observes ancestors of each host and stops when the last listener unsubscribes", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    container.style.colorScheme = "light";
    const child = container.appendChild(document.createElement("div"));
    child.dataset.wbThemeScope = "";
    expect(resolveColorScheme(child)).toBe("light");

    const first = vi.fn();
    const second = vi.fn();
    const listeners = new Set<() => void>();
    const stopFirst = observeWorkbenchTheme(child, first, {
      themeVersion: {
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const stopSecond = observeWorkbenchTheme(child, second);
    try {
      container.style.colorScheme = "dark";
      await vi.waitFor(() => {
        expect(first).toHaveBeenCalledTimes(1);
        expect(second).toHaveBeenCalledTimes(1);
      });

      for (const listener of listeners) listener();
      expect(first).toHaveBeenCalledTimes(2);
      stopFirst();
      expect(listeners.size).toBe(0);

      container.className = "updated";
      await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(2));
      expect(first).toHaveBeenCalledTimes(2);
    } finally {
      stopFirst();
      stopSecond();
      container.remove();
    }
  });
});
