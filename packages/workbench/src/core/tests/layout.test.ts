import { describe, expect, test } from "vitest";
import type { GlobalPaneGeometry } from "../adapters/layout";
import {
  DEFAULT_PANE_GEOMETRY,
  dragPaneGeometry,
  fitPaneGeometry,
  isSplitterOpen,
  loadGlobalPaneGeometry,
  saveGlobalPaneGeometry,
  setSplitterOpen,
} from "../layout";

describe("layout", () => {
  test("fits saved pane sizes while preserving editor minimum width", () => {
    const fitted = fitPaneGeometry(DEFAULT_PANE_GEOMETRY, { width: 1200, height: 800 });
    expect(fitted.explorerPx).toBe(240);
    expect(fitted.editorPx).toBeGreaterThanOrEqual(260);
    expect(fitted.explorerPx + fitted.editorPx + fitted.previewPx).toBe(1200);
    expect(fitted.terminalPx).toBe(220);
  });

  test("fits a wide saved explorer into a narrow viewport while preserving editor and preview minimums", () => {
    const fitted = fitPaneGeometry(
      { ...DEFAULT_PANE_GEOMETRY, explorerWidthPx: 480 },
      { width: 736, height: 700 },
    );
    expect(fitted.editorPx).toBeGreaterThanOrEqual(260);
    expect(fitted.previewPx).toBeGreaterThanOrEqual(220);
    expect(fitted.explorerPx).toBeGreaterThanOrEqual(160);
    expect(fitted.explorerPx + fitted.editorPx + fitted.previewPx).toBe(736);
  });

  test("dragging below half minimum snaps pane closed", () => {
    const collapsed = dragPaneGeometry("explorer", {
      startGeometry: DEFAULT_PANE_GEOMETRY,
      startPx: 240,
      growth: -200,
      space: { width: 1200, height: 800 },
    });
    expect(collapsed.explorerOpen).toBe(false);
  });

  test("dragging back within click threshold restores exact start geometry", () => {
    const restored = dragPaneGeometry("preview", {
      startGeometry: DEFAULT_PANE_GEOMETRY,
      startPx: 417,
      growth: -1,
      space: { width: 1200, height: 800 },
    });
    expect(restored).toBe(DEFAULT_PANE_GEOMETRY);
  });

  test("persists and reloads global pane geometry safely", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };
    const next = { ...DEFAULT_PANE_GEOMETRY, explorerWidthPx: 312, terminalState: "collapsed" as const };
    saveGlobalPaneGeometry(next, storage);
    expect(loadGlobalPaneGeometry(storage)).toEqual(next);
  });

  test("keeps the terminal's three states through fit, toggle and drag", () => {
    const space = { width: 1200, height: 800 };
    const collapsed: GlobalPaneGeometry = { ...DEFAULT_PANE_GEOMETRY, terminalState: "collapsed" };
    expect(fitPaneGeometry(collapsed, space).terminalPx).toBe(0);
    expect(isSplitterOpen(collapsed, "terminal")).toBe(false);
    expect(setSplitterOpen(collapsed, "terminal", true).terminalState).toBe("open");
    expect(setSplitterOpen(collapsed, "terminal", false).terminalState).toBe("collapsed");
    expect(setSplitterOpen(DEFAULT_PANE_GEOMETRY, "terminal", false).terminalState).toBe("hidden");

    const drag = (startGeometry: GlobalPaneGeometry, startPx: number, growth: number) =>
      dragPaneGeometry("terminal", { startGeometry, startPx, growth, space }).terminalState;
    expect(drag(collapsed, 0, 30)).toBe("collapsed");
    expect(drag(collapsed, 0, -10)).toBe("hidden");
    expect(drag(collapsed, 0, 200)).toBe("open");
    expect(drag(DEFAULT_PANE_GEOMETRY, 220, -200)).toBe("hidden");
  });

  test("loads only known terminal states", () => {
    const storage = (value: unknown) => ({ getItem: () => JSON.stringify(value) });
    expect(loadGlobalPaneGeometry(storage({ terminalState: "hidden" })).terminalState).toBe("hidden");
    expect(loadGlobalPaneGeometry(storage({ terminalState: "bogus" })).terminalState).toBe("open");
    expect(loadGlobalPaneGeometry(storage({ terminalOpen: false })).terminalState).toBe("open");
  });
});
