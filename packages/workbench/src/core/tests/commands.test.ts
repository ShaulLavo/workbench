import { describe, expect, test } from "vitest";
import { createBrowserDispatcher, keyInputFromKeyboardEvent } from "@shaulavo/hotkeys";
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
  const keymap = [
    { keys: "Control+B", command: "workbench.toggleExplorer" },
    { keys: "Control+`", command: "workbench.toggleExplorer" },
    // A user override that turns Control+B into a no-op.
    { keys: "Control+B", command: null, source: "user" as const },
    { keys: "Control+S", command: "workbench.save" },
    // Only the terminal gives Control+S back to the shell.
    { keys: "Control+S", unbind: "workbench.save", context: "Terminal" },
    { keys: "Control+K Control+S", command: "workbench.saveAll" },
    { keys: "Control+P", command: "workbench.quickOpen" },
    { keys: "Control+P", unbind: "workbench.quickOpen" },
  ];

  function setup() {
    const dispatcher = createBrowserDispatcher({ platform: "linux", keymap, root: document });
    const root = dispatcher.createNode({ context: "Workbench" });
    dispatcher.focus(root);
    const adapter = createHotkeyAdapter({ dispatcher, root, keymap, platform: "linux" });
    const ran: string[] = [];
    const unregister = adapter.registerCommands(
      ["workbench.toggleExplorer", "workbench.save", "workbench.saveAll", "workbench.quickOpen"].map(
        (id) => ({
          id,
          label: id,
          run: () => void ran.push(id),
        }),
      ),
    );
    const press = (...strokes: readonly { readonly key: string; readonly ctrlKey?: boolean }[]): void => {
      for (const stroke of strokes) {
        const event = new KeyboardEvent("keydown", { ...stroke, bubbles: true, cancelable: true });
        dispatcher.handleKey(keyInputFromKeyboardEvent(event), event);
      }
    };
    return { adapter, dispatcher, root, ran, unregister, press };
  }

  test("hints list exactly the chords that dispatch the command from the root", () => {
    const { adapter, ran, press, dispatcher } = setup();

    press({ key: "b", ctrlKey: true });
    press({ key: "`", ctrlKey: true });
    press({ key: "s", ctrlKey: true });
    press({ key: "k", ctrlKey: true }, { key: "s", ctrlKey: true });
    press({ key: "p", ctrlKey: true });
    expect(ran).toEqual(["workbench.toggleExplorer", "workbench.save", "workbench.saveAll"]);

    expect(adapter.getBindings("workbench.toggleExplorer")).toEqual(["Control+`"]);
    expect(adapter.getBindings("workbench.save")).toEqual(["Control+S"]);
    expect(adapter.getBindings("workbench.saveAll")).toEqual(["Control+K Control+S"]);
    expect(adapter.getBindings("workbench.quickOpen")).toEqual([]);
    expect(adapter.formatHint("workbench.save")).toBe("Ctrl+S");
    expect(adapter.formatHint("workbench.quickOpen")).toBeUndefined();
    dispatcher.dispose();
  });

  test("unregistering stops key dispatch, and the root is the terminal parent scope", () => {
    const { adapter, ran, press, unregister, dispatcher, root } = setup();
    unregister();
    press({ key: "s", ctrlKey: true });
    expect(ran).toEqual([]);
    expect(adapter.getTerminalParentScope?.()).toEqual({ dispatcher, parent: root });
    dispatcher.dispose();
  });
});
