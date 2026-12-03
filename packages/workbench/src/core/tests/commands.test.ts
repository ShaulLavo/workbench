import { describe, expect, test } from "vitest";
import { createBrowserDispatcher } from "@shaulavo/hotkeys";
import { createCommandRegistry, createDefaultHotkeyAdapter, createHotkeyAdapter } from "../commands";

describe("commands and default HotkeyAdapter", () => {
  test("registers commands, supports binding overrides, formats hints, and detects EditContext", async () => {
    const registry = createCommandRegistry();
    let ran = 0;
    const adapter = createDefaultHotkeyAdapter({
      registry,
      platform: "mac",
      resolveOverrides: (id) => (id === "workbench.toggleExplorer" ? ["Mod+Shift+E"] : undefined),
    });

    const unregister = adapter.registerCommands([
      {
        id: "workbench.toggleExplorer",
        label: "Toggle Explorer",
        defaultBinding: "Mod+B",
        run: () => {
          ran += 1;
        },
      },
    ]);

    expect(adapter.getBindings("workbench.toggleExplorer")).toEqual(["Mod+Shift+E"]);
    expect(adapter.formatHint("workbench.toggleExplorer")).toContain("E");
    expect(await registry.execute("workbench.toggleExplorer")).toBe(true);
    expect(ran).toBe(1);

    const editContextHost = document.createElement("div");
    Object.defineProperty(editContextHost, "editContext", { value: {}, configurable: true });
    expect(adapter.isTextEntryTarget(editContextHost)).toBe(true);

    unregister();
    expect(registry.get("workbench.toggleExplorer")).toBeUndefined();
  });
});

describe("createHotkeyAdapter", () => {
  function setup() {
    const keymap = [
      { keys: "Mod+B", command: "workbench.toggleExplorer" },
      { keys: "Control+`", command: "workbench.toggleExplorer" },
      { keys: "Mod+K Mod+S", command: "workbench.saveAll" },
      { keys: "Mod+P", command: "workbench.quickOpen" },
      { keys: "Mod+P", unbind: "workbench.quickOpen" },
    ] as const;
    const dispatcher = createBrowserDispatcher({ platform: "mac", keymap, root: document });
    const root = dispatcher.createNode({ context: "Workbench" });
    const detach = dispatcher.attachElement(root, document.body);
    dispatcher.focus(root);
    const adapter = createHotkeyAdapter({ dispatcher, root, keymap, platform: "mac" });
    return { adapter, dispatcher, root, dispose: () => (detach(), dispatcher.dispose()) };
  }

  test("runs registered commands through the dispatcher until they are unregistered", () => {
    const { adapter, dispatcher, dispose } = setup();
    let ran = 0;
    let enabled = true;
    const unregister = adapter.registerCommands([
      {
        id: "workbench.toggleExplorer",
        label: "Toggle Explorer",
        enabled: () => enabled,
        run: () => {
          ran += 1;
        },
      },
    ]);
    expect(dispatcher.dispatchCommand("workbench.toggleExplorer")).toBe(true);
    expect(ran).toBe(1);
    enabled = false;
    expect(dispatcher.dispatchCommand("workbench.toggleExplorer")).toBe(false);
    enabled = true;
    unregister();
    expect(dispatcher.dispatchCommand("workbench.toggleExplorer")).toBe(false);
    expect(ran).toBe(1);
    dispose();
  });

  test("reads bindings and hints from the keymap and exposes the root as terminal parent", () => {
    const { adapter, dispatcher, root, dispose } = setup();
    expect(adapter.getBindings("workbench.toggleExplorer")).toEqual(["Meta+B", "Control+`"]);
    expect(adapter.getBindings("workbench.quickOpen")).toEqual([]);
    expect(adapter.getBindings("missing")).toEqual([]);
    expect(adapter.formatHint("workbench.toggleExplorer")).toBe("⌘ B");
    expect(adapter.formatHint("workbench.saveAll")).toBe("⌘ K ⌘ S");
    expect(adapter.formatHint("missing")).toBeUndefined();
    expect(adapter.getTerminalParentScope?.()).toEqual({ dispatcher, parent: root });
    dispose();
  });
});
