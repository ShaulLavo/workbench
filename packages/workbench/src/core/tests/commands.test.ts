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
    // The host page suppresses the palette key for everything under its own context.
    { keys: "Control+Shift+P", command: "workbench.palette" },
    { keys: "Control+Shift+P", command: null, context: "Ancestor", source: "user" as const },
  ];
  const commandIds = [
    "workbench.toggleExplorer",
    "workbench.save",
    "workbench.saveAll",
    "workbench.quickOpen",
    "workbench.palette",
  ];

  function setup() {
    const dispatcher = createBrowserDispatcher({ platform: "linux", keymap, root: document });
    const ancestor = dispatcher.createNode({ context: "Ancestor" });
    // The workbench root carries no context of its own; dispatch skips empty contexts.
    const root = dispatcher.createNode({ parent: ancestor });
    const terminal = dispatcher.createNode({ parent: root, context: "Terminal" });
    dispatcher.focus(root);
    const adapter = createHotkeyAdapter({ dispatcher, root, keymap, platform: "linux" });
    const ran: string[] = [];
    const unregister = adapter.registerCommands(
      commandIds.map((id) => ({ id, label: id, run: () => void ran.push(id) })),
    );
    const press = (
      ...strokes: readonly { readonly key: string; readonly ctrlKey?: boolean; readonly shiftKey?: boolean }[]
    ) => {
      for (const stroke of strokes) {
        const event = new KeyboardEvent("keydown", { ...stroke, bubbles: true, cancelable: true });
        dispatcher.handleKey(keyInputFromKeyboardEvent(event), event);
      }
    };
    const hinted = () => commandIds.filter((id) => adapter.getBindings(id).length > 0);
    return { adapter, dispatcher, ancestor, root, terminal, ran, unregister, press, hinted };
  }

  const ALL_KEYS = [
    [{ key: "b", ctrlKey: true }],
    [{ key: "`", ctrlKey: true }],
    [{ key: "s", ctrlKey: true }],
    [
      { key: "k", ctrlKey: true },
      { key: "s", ctrlKey: true },
    ],
    [{ key: "p", ctrlKey: true }],
    [{ key: "P", ctrlKey: true, shiftKey: true }],
  ];

  test("hints list exactly the chords that dispatch the command from the focused root", () => {
    const { adapter, ran, press, dispatcher, hinted } = setup();
    for (const strokes of ALL_KEYS) press(...strokes);
    expect(ran).toEqual(["workbench.toggleExplorer", "workbench.save", "workbench.saveAll"]);
    expect(hinted()).toEqual(ran);

    expect(adapter.getBindings("workbench.toggleExplorer")).toEqual(["Control+`"]);
    expect(adapter.getBindings("workbench.save")).toEqual(["Control+S"]);
    expect(adapter.getBindings("workbench.saveAll")).toEqual(["Control+K Control+S"]);
    expect(adapter.getBindings("workbench.palette")).toEqual([]);
    expect(adapter.formatHint("workbench.save")).toBe("Ctrl+S");
    expect(adapter.formatHint("workbench.quickOpen")).toBeUndefined();
    dispatcher.dispose();
  });

  test("hints follow focus into a context that unbinds a key", () => {
    const { adapter, ran, press, dispatcher, terminal, root } = setup();
    dispatcher.focus(terminal);
    press({ key: "s", ctrlKey: true });
    expect(ran).toEqual([]);
    expect(adapter.getBindings("workbench.save")).toEqual([]);

    dispatcher.focus(root);
    press({ key: "s", ctrlKey: true });
    expect(ran).toEqual(["workbench.save"]);
    expect(adapter.getBindings("workbench.save")).toEqual(["Control+S"]);
    dispatcher.dispose();
  });

  test("focus outside the root's subtree runs nothing and advertises nothing", () => {
    const { ran, press, dispatcher, ancestor, hinted } = setup();
    dispatcher.focus(ancestor);
    for (const strokes of ALL_KEYS) press(...strokes);
    expect(ran).toEqual([]);
    expect(hinted()).toEqual([]);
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
