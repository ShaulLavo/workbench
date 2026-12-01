import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createEditorTextBuffer, createStringTextSnapshot } from "@singapore-editor/core/document";
import type {
  EditorInlineReplacementProvider,
  EditorInlineReplacementProviderOptions,
  EditorPlugin,
} from "@singapore-editor/core/extensions";
import { createInlineMap, inlineRowForBufferRow, revealInlineMap } from "@singapore-editor/core/rendering";
import { createTestPluginContext } from "@singapore-editor/core/testing";
import type { HighlightingService, HighlightingThemeSource } from "@singapore-editor/highlighting";
import { afterEach, describe, expect, it, vi } from "vitest";

interface FakeEditorRecord {
  documentId: string;
  languageId: string | null;
  text: string;
  cursor: { row: number; column: number };
  materializeCalls: number;
  setProviderCalls: number;
  provider: EditorInlineReplacementProvider | null;
  plugins: readonly EditorPlugin[];
  onChange?: (state: { cursor: { row: number; column: number }; selectionCount: number }) => void;
  snapshot: ReturnType<typeof createStringTextSnapshot>;
  emitChange(): void;
  setText(next: string, cursor?: { row: number; column: number }): void;
  readonly editor: {
    getSelections: () => readonly { readonly anchorOffset: number; readonly headOffset: number }[];
    setInlineReplacementProvider: (
      provider: EditorInlineReplacementProvider | null,
      options?: { readonly trigger?: string },
    ) => void;
  };
}

const fakeEditors: FakeEditorRecord[] = [];
const controllerToRecord = new WeakMap<object, FakeEditorRecord>();

function cursorAtEnd(text: string): { row: number; column: number } {
  const lines = text.split("\n");
  return { row: lines.length - 1, column: (lines.at(-1) ?? "").length };
}

function offsetForCursor(text: string, cursor: { readonly row: number; readonly column: number }): number {
  const lines = text.split("\n");
  let offset = 0;
  for (let row = 0; row < cursor.row && row < lines.length; row += 1) {
    offset += (lines[row] ?? "").length + 1;
  }
  return Math.min(text.length, offset + cursor.column);
}

vi.mock("@singapore-editor/react", () => ({
  useEditor(options: {
    readonly document: {
      readonly documentId: string;
      readonly defaultText?: string;
      readonly languageId?: string | null;
    };
    readonly plugins?: readonly EditorPlugin[];
    readonly onChange?: (state: { cursor: { row: number; column: number }; selectionCount: number }) => void;
  }) {
    let record = fakeEditors.find((entry) => entry.documentId === options.document.documentId);
    if (!record) {
      const initial = options.document.defaultText ?? "";
      const created: FakeEditorRecord = {
        documentId: options.document.documentId,
        languageId: options.document.languageId ?? null,
        text: initial,
        cursor: cursorAtEnd(initial),
        materializeCalls: 0,
        setProviderCalls: 0,
        provider: null,
        plugins: options.plugins ?? [],
        onChange: options.onChange,
        snapshot: createStringTextSnapshot(initial),
        emitChange() {
          this.onChange?.({ cursor: this.cursor, selectionCount: 1 });
        },
        setText(next: string, cursor?: { row: number; column: number }) {
          this.text = next;
          this.snapshot = createStringTextSnapshot(next);
          this.cursor = cursor ?? cursorAtEnd(next);
          this.emitChange();
        },
        editor: {
          getSelections() {
            const offset = offsetForCursor(created.text, created.cursor);
            return [{ anchorOffset: offset, headOffset: offset }];
          },
          setInlineReplacementProvider(provider) {
            created.setProviderCalls += 1;
            created.provider = provider;
          },
        },
      };
      fakeEditors.push(created);
      record = created;
    }
    record.onChange = options.onChange;
    record.plugins = options.plugins ?? [];

    const controller = {
      ref: () => {},
      getState: () => ({ cursor: record.cursor, selectionCount: 1 }),
      getTextSnapshot: () => record.snapshot,
      materializeFullText: () => {
        record.materializeCalls += 1;
        return record.text;
      },
      commands: {
        focus: () => {},
        edit(
          change: { readonly from: number; readonly to: number; readonly text: string },
          opts?: { readonly selection?: { readonly anchor: number } },
        ) {
          const next = record.text.slice(0, change.from) + change.text + record.text.slice(change.to);
          const anchor = opts?.selection?.anchor ?? change.from + change.text.length;
          const prefix = next.slice(0, anchor);
          record.setText(next, cursorAtEnd(prefix));
        },
        setText(next: string, opts?: { readonly languageId?: string | null }) {
          record.languageId = opts?.languageId ?? null;
          record.setText(next);
        },
        setSelection(anchor: number) {
          const prefix = record.text.slice(0, Math.max(0, Math.min(anchor, record.text.length)));
          record.cursor = cursorAtEnd(prefix);
        },
      },
    };
    controllerToRecord.set(controller, record);
    return controller;
  },
  useEditorSelector(controller: object, selector: (snapshot: { readonly editor: unknown }) => unknown) {
    const record = controllerToRecord.get(controller);
    return selector({ editor: record?.editor ?? null });
  },
}));

import { MarkdownComposer, type MarkdownComposerHandle } from "../composer/markdown-composer";
import {
  buildMentionReplacementSpecs,
  planVisualMarkerDelete,
  planVisualSelectionDelete,
} from "../composer/projection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(element: React.ReactElement): HTMLDivElement {
  activeHost = document.createElement("div");
  document.body.appendChild(activeHost);
  activeRoot = createRoot(activeHost);
  act(() => {
    activeRoot?.render(element);
  });
  return activeHost;
}

afterEach(() => {
  act(() => {
    activeRoot?.unmount();
  });
  activeRoot = null;
  activeHost?.remove();
  activeHost = null;
  fakeEditors.length = 0;
});

describe("MarkdownComposer Phase 1A contracts", () => {
  it("assigns distinct documentIds to two independent composer instances", () => {
    mount(
      <>
        <MarkdownComposer defaultValue="First" />
        <MarkdownComposer defaultValue="Second" />
      </>,
    );
    expect(fakeEditors).toHaveLength(2);
    expect(fakeEditors[0]!.documentId).not.toBe(fakeEditors[1]!.documentId);
  });

  it("handles line-2+ @mention and /slash triggers with exact document offsets and multiline bracketed submit round-trips", () => {
    const submitted: { readonly text: string; readonly mentions: readonly string[] }[] = [];
    const selectedCommands: string[] = [];
    const ref = createRef<MarkdownComposerHandle>();
    const mentionItems = [
      { id: "1", path: "docs/closing ] bracket.md" },
      { id: "2", path: "src/App.tsx" },
    ];
    const slashCommands = [{ id: "fix", name: "fix", description: "Fix issue", insertText: "/fix " }];

    const host = mount(
      <MarkdownComposer
        ref={ref}
        defaultValue={"Line 1 intro\nInspect @clos"}
        mentionItems={mentionItems}
        slashCommands={slashCommands}
        onSubmit={(payload) => submitted.push(payload)}
        onSelectCommand={(cmd) => selectedCommands.push(cmd.name)}
      />,
    );
    const editorRec = fakeEditors[0]!;
    act(() => {
      editorRec.emitChange();
    });

    // Mention popup opens on line 2 and replaces only "@clos", leaving line 1 untouched.
    const mentionOpt = host.querySelector<HTMLButtonElement>('[data-testid="wb-composer-mention-option-1"]');
    expect(mentionOpt).not.toBeNull();
    act(() => {
      mentionOpt!.click();
    });
    expect(editorRec.text).toBe("Line 1 intro\nInspect @[docs/closing \\] bracket.md] ");

    // Trigger /slash on line 3 and select it via popup.
    act(() => {
      editorRec.setText(`${editorRec.text}\n/fi`);
    });
    const slashOpt = host.querySelector<HTMLButtonElement>('[data-testid="wb-composer-slash-option-fix"]');
    expect(slashOpt).not.toBeNull();
    act(() => {
      slashOpt!.click();
    });
    expect(selectedCommands).toEqual(["fix"]);
    expect(editorRec.text).toBe("Line 1 intro\nInspect @[docs/closing \\] bracket.md] \n/fix ");

    // Submit preserves multiline text and decodes the bracketed mention path cleanly.
    const surface = host.querySelector<HTMLDivElement>(".wb-composer-surface")!;
    act(() => {
      surface.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(submitted).toEqual([
      {
        text: "Line 1 intro\nInspect @[docs/closing \\] bracket.md] \n/fix",
        mentions: ["docs/closing ] bracket.md"],
      },
    ]);
  });

  it("caches inline replacement scans by (textSnapshot, knownPathsVersion) and distinguishes mentionItems=[] from undefined", () => {
    const host = mount(
      <MarkdownComposer
        defaultValue="Check @src/a.ts and @src/b.ts"
        mentionItems={[{ id: "a", path: "src/a.ts" }]}
      />,
    );
    const editorRec = fakeEditors[0]!;
    expect(editorRec.setProviderCalls).toBe(1);
    expect(editorRec.provider).not.toBeNull();

    // Wrap snapshot.readRange to count full-text scans.
    let readCalls = 0;
    const baseSnap = createStringTextSnapshot("Check @src/a.ts and @src/b.ts");
    const countedSnap = {
      ...baseSnap,
      readRange(start: number, end: number) {
        readCalls += 1;
        return baseSnap.readRange(start, end);
      },
    };

    const specs1 = editorRec.provider!({
      textSnapshot: countedSnap,
      languageId: "markdown",
      captures: [],
      selections: [],
    });
    expect(specs1).toHaveLength(1);
    expect(specs1[0]?.key).toContain("src/a.ts");
    expect(readCalls).toBe(1);

    // Repeated calls on the same snapshot (syntax captures / inline suggestion ticks) hit O(1) cache.
    const specs2 = editorRec.provider!({
      textSnapshot: countedSnap,
      languageId: "markdown",
      captures: [],
      selections: [],
    });
    expect(specs2).toBe(specs1);
    expect(readCalls).toBe(1);

    // Re-rendering with a fresh but set-equal mentionItems array neither re-registers nor invalidates cache.
    act(() => {
      activeRoot?.render(
        <MarkdownComposer
          defaultValue="Check @src/a.ts and @src/b.ts"
          mentionItems={[{ id: "a-copy", path: "src/a.ts" }]}
        />,
      );
    });
    expect(editorRec.setProviderCalls).toBe(1);
    const specs3 = editorRec.provider!({
      textSnapshot: countedSnap,
      languageId: "markdown",
      captures: [],
      selections: [],
    });
    expect(specs3).toBe(specs1);
    expect(readCalls).toBe(1);

    // Adding src/b.ts refreshes provider immediately and includes both chips.
    act(() => {
      activeRoot?.render(
        <MarkdownComposer
          defaultValue="Check @src/a.ts and @src/b.ts"
          mentionItems={[
            { id: "a", path: "src/a.ts" },
            { id: "b", path: "src/b.ts" },
          ]}
        />,
      );
    });
    const specsBoth = editorRec.provider!({
      textSnapshot: countedSnap,
      languageId: "markdown",
      captures: [],
      selections: [],
    });
    expect(specsBoth).toHaveLength(2);
    expect(readCalls).toBe(2);

    // Passing explicit empty mentionItems={[]} un-chips @src/a.ts instead of falling back to heuristic matching.
    act(() => {
      activeRoot?.render(<MarkdownComposer defaultValue="Check @src/a.ts and @src/b.ts" mentionItems={[]} />);
    });
    const specsEmpty = editorRec.provider!({
      textSnapshot: countedSnap,
      languageId: "markdown",
      captures: [],
      selections: [],
    });
    expect(specsEmpty).toHaveLength(0);

    // Passing mentionItems={undefined} restores heuristic matching for both paths.
    act(() => {
      activeRoot?.render(
        <MarkdownComposer defaultValue="Check @src/a.ts and @src/b.ts" mentionItems={undefined} />,
      );
    });
    const specsHeuristic = editorRec.provider!({
      textSnapshot: countedSnap,
      languageId: "markdown",
      captures: [],
      selections: [],
    });
    expect(specsHeuristic).toHaveLength(2);
    expect(host).not.toBeNull();
  });

  it("never calls materializeFullText during typing without onChange even when promptHistory is configured", () => {
    const host = mount(<MarkdownComposer defaultValue="" promptHistory={["previous prompt"]} />);
    const editorRec = fakeEditors[0]!;
    const surface = host.querySelector<HTMLDivElement>(".wb-composer-surface")!;

    act(() => {
      editorRec.setText("hello world");
      surface.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      surface.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(editorRec.materializeCalls).toBe(0);
  });

  it("wires Markdown syntax highlighting (shared service or default fallback) and keeps it stable across presentation switches", () => {
    const syntaxProvider = {
      name: "stub-syntax",
      supports: () => true,
      createSession: () => ({ update() {}, dispose() {} }),
    };
    const highlighterProvider = {
      name: "stub-highlighter",
      supports: () => true,
      createSession: () => ({ update() {}, dispose() {} }),
    };
    const disposeSpy = vi.fn();
    const syntaxProviderSpy = vi.fn(() => syntaxProvider);
    const highlighterProviderSpy = vi.fn(() => highlighterProvider);
    const usesHighlighterSpy = vi.fn(() => true);
    const sharedService = {
      syntaxProvider: syntaxProviderSpy,
      highlighterProvider: highlighterProviderSpy,
      usesHighlighter: usesHighlighterSpy,
      dispose: disposeSpy,
    } as unknown as HighlightingService;
    const sharedTheme: HighlightingThemeSource = {
      current: () => ({ format: "vscode", id: "composer-test" }),
    };

    mount(
      <MarkdownComposer
        defaultValue="# Title\n**bold** @src/App.tsx"
        presentation="reveal"
        highlightingService={sharedService}
        highlightingTheme={sharedTheme}
      />,
    );
    const editorRec = fakeEditors[0]!;
    expect(editorRec.plugins.map((plugin) => plugin.name)).toEqual([
      "workbench.composer.syntax",
      "markdown.authoring",
      "workbench.composer.markdown-reveal",
    ]);

    const syntaxPlugin = editorRec.plugins[0]!;
    const authoringPlugin = editorRec.plugins[1]!;

    // Activating the syntax plugin borrows the shared service and registers both structure + imported colors.
    let registeredSyntax = 0;
    let registeredHighlighters = 0;
    const syntaxContext = {
      ...createTestPluginContext(),
      registerSyntaxProvider: () => {
        registeredSyntax += 1;
        return { dispose() {} };
      },
      registerHighlighter: () => {
        registeredHighlighters += 1;
        return { dispose() {} };
      },
    };
    const activation = syntaxPlugin.activate(syntaxContext);
    expect(syntaxProviderSpy).toHaveBeenCalledTimes(1);
    expect(usesHighlighterSpy).toHaveBeenCalledWith(sharedTheme);
    expect(highlighterProviderSpy).toHaveBeenCalledWith(sharedTheme);
    expect(registeredSyntax).toBe(1);
    expect(registeredHighlighters).toBe(1);
    if (activation && "dispose" in activation) {
      activation.dispose();
    }
    expect(disposeSpy).not.toHaveBeenCalled();

    // Switching across reveal -> visual -> source keeps syntax + authoring plugin identities intact.
    act(() => {
      activeRoot?.render(
        <MarkdownComposer
          defaultValue="# Title\n**bold** @src/App.tsx"
          presentation="visual"
          highlightingService={sharedService}
          highlightingTheme={sharedTheme}
        />,
      );
    });
    expect(editorRec.plugins[0]).toBe(syntaxPlugin);
    expect(editorRec.plugins[1]).toBe(authoringPlugin);
    expect(editorRec.plugins[2]?.name).toBe("workbench.composer.markdown-visual");

    act(() => {
      activeRoot?.render(
        <MarkdownComposer
          defaultValue="# Title\n**bold** @src/App.tsx"
          presentation="source"
          highlightingService={sharedService}
          highlightingTheme={sharedTheme}
        />,
      );
    });
    expect(editorRec.plugins).toEqual([syntaxPlugin, authoringPlugin]);
  });

  it("toggles Markdown projection and @file mention chips across reveal, visual, and source modes", () => {
    const sample = "# Heading\nCheck **bold** and @src/App.tsx";
    const boldStart = sample.indexOf("**bold**");
    const boldEnd = boldStart + "**bold**".length;
    // tree-sitter-md Kind constants: Heading=2, Strong=13, HeadingMark=32.
    const markdownRecords = new Uint32Array([0, 9, 2, 1, 0, 1, 32, 1, boldStart, boldEnd, 13, 0]);
    const buffer = createEditorTextBuffer(sample);
    const pieceSnapshot = buffer.getSnapshot();
    const textSnapshot = createStringTextSnapshot(sample);

    function activateProjection(plugin: EditorPlugin) {
      let registeredProvider: EditorInlineReplacementProvider | null = null;
      let registeredOptions: EditorInlineReplacementProviderOptions | undefined;
      let viewContributions = 0;
      const context = {
        ...createTestPluginContext(),
        registerInlineReplacementProvider(
          provider: EditorInlineReplacementProvider,
          options?: EditorInlineReplacementProviderOptions,
        ) {
          registeredProvider = provider;
          registeredOptions = options;
          return { dispose() {} };
        },
        registerViewContribution() {
          viewContributions += 1;
          return { dispose() {} };
        },
      };
      plugin.activate(context);
      return {
        provider: registeredProvider as EditorInlineReplacementProvider | null,
        options: registeredOptions,
        viewContributions,
      };
    }

    const replacementContext = {
      textSnapshot,
      languageId: "markdown",
      captures: [],
      records: { languageId: "markdown", data: markdownRecords },
      selections: [],
    };

    // 1. Default "reveal" mode: Markdown markers hide when untouched, reveal when touched, and @file chips stay active.
    mount(
      <MarkdownComposer
        defaultValue={sample}
        presentation="reveal"
        mentionItems={[{ id: "app", path: "src/App.tsx" }]}
      />,
    );
    const editorRec = fakeEditors[0]!;
    expect(editorRec.setProviderCalls).toBe(1);
    expect(editorRec.provider).not.toBeNull();

    const revealProjection = activateProjection(editorRec.plugins[2]!);
    expect(revealProjection.options).toEqual({ trigger: "edit", requiresSyntax: true });
    expect(revealProjection.viewContributions).toBe(1);

    const revealMdSpecs = revealProjection.provider!(replacementContext);
    const mentionSpecs = editorRec.provider!(replacementContext);
    expect(revealMdSpecs.length).toBeGreaterThan(0);
    expect(revealMdSpecs.every((spec) => spec.reveal !== "never")).toBe(true);
    expect(mentionSpecs).toHaveLength(1);

    const revealMap = createInlineMap(pieceSnapshot, mentionSpecs.concat(revealMdSpecs));
    const untouchedReveal = revealInlineMap(revealMap, [{ start: sample.length, end: sample.length }]);
    expect(inlineRowForBufferRow(untouchedReveal, 0, "# Heading").text).toBe("Heading");
    expect(inlineRowForBufferRow(untouchedReveal, 1, "Check **bold** and @src/App.tsx").text).toBe(
      "Check bold and @App.tsx",
    );

    const caretInsideBold = boldStart + 3;
    const touchedReveal = revealInlineMap(revealMap, [{ start: caretInsideBold, end: caretInsideBold }]);
    expect(inlineRowForBufferRow(touchedReveal, 1, "Check **bold** and @src/App.tsx").text).toBe(
      "Check **bold** and @App.tsx",
    );

    // 2. "visual" mode: Markdown markers stay hidden even under the caret, and mention provider does not churn.
    act(() => {
      activeRoot?.render(
        <MarkdownComposer
          defaultValue={sample}
          presentation="visual"
          mentionItems={[{ id: "app", path: "src/App.tsx" }]}
        />,
      );
    });
    expect(editorRec.setProviderCalls).toBe(1);
    expect(editorRec.provider).not.toBeNull();

    const visualProjection = activateProjection(editorRec.plugins[2]!);
    expect(visualProjection.options).toEqual({ trigger: "edit", requiresSyntax: true });
    expect(visualProjection.viewContributions).toBe(1);

    const visualMdSpecs = visualProjection.provider!(replacementContext);
    expect(visualMdSpecs.length).toBe(revealMdSpecs.length);
    expect(visualMdSpecs.every((spec) => spec.reveal === "never")).toBe(true);

    const visualMap = createInlineMap(pieceSnapshot, mentionSpecs.concat(visualMdSpecs));
    const touchedVisual = revealInlineMap(visualMap, [
      { start: 3, end: 3 },
      { start: caretInsideBold, end: caretInsideBold },
    ]);
    expect(inlineRowForBufferRow(touchedVisual, 0, "# Heading").text).toBe("Heading");
    expect(inlineRowForBufferRow(touchedVisual, 1, "Check **bold** and @src/App.tsx").text).toBe(
      "Check bold and @App.tsx",
    );

    // 3. "source" mode: removes Markdown projection plugin AND unregisters @file mention chips.
    act(() => {
      activeRoot?.render(
        <MarkdownComposer
          defaultValue={sample}
          presentation="source"
          mentionItems={[{ id: "app", path: "src/App.tsx" }]}
        />,
      );
    });
    expect(editorRec.plugins).toHaveLength(2);
    expect(editorRec.provider).toBeNull();

    // 4. Switching back to "reveal" restores both Markdown projection and @file mention chips.
    act(() => {
      activeRoot?.render(
        <MarkdownComposer
          defaultValue={sample}
          presentation="reveal"
          mentionItems={[{ id: "app", path: "src/App.tsx" }]}
        />,
      );
    });
    expect(editorRec.plugins).toHaveLength(3);
    expect(editorRec.plugins[2]?.name).toBe("workbench.composer.markdown-reveal");
    expect(editorRec.provider).not.toBeNull();
  });

  it("mounts cleanly in source mode with no mention chips while preserving @mention insertion, /slash, history, and submit", () => {
    const submitted: { readonly text: string; readonly mentions: readonly string[] }[] = [];
    const selectedCommands: string[] = [];
    const host = mount(
      <MarkdownComposer
        defaultValue=""
        presentation="source"
        mentionItems={[{ id: "app", path: "src/App.tsx" }]}
        slashCommands={[{ id: "fix", name: "fix", description: "Fix issue", insertText: "/fix " }]}
        promptHistory={["older prompt", "latest prompt"]}
        onSubmit={(payload) => submitted.push(payload)}
        onSelectCommand={(cmd) => selectedCommands.push(cmd.name)}
      />,
    );
    const editorRec = fakeEditors[0]!;
    expect(editorRec.setProviderCalls).toBe(0);
    expect(editorRec.provider).toBeNull();
    expect(editorRec.plugins).toHaveLength(2);

    const surface = host.querySelector<HTMLDivElement>(".wb-composer-surface")!;

    // Prompt history ArrowUp / ArrowDown works in source mode and preserves languageId="markdown".
    act(() => {
      surface.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
      );
    });
    expect(editorRec.text).toBe("latest prompt");
    expect(editorRec.languageId).toBe("markdown");
    act(() => {
      surface.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(editorRec.text).toBe("");
    expect(editorRec.languageId).toBe("markdown");

    // Mention popup, slash popup, and submit still work cleanly in source mode.
    act(() => {
      editorRec.setText("Inspect @app");
    });
    const mentionOpt = host.querySelector<HTMLButtonElement>(
      '[data-testid="wb-composer-mention-option-app"]',
    );
    expect(mentionOpt).not.toBeNull();
    act(() => {
      mentionOpt!.click();
    });
    expect(editorRec.text).toBe("Inspect @src/App.tsx ");

    act(() => {
      editorRec.setText(`${editorRec.text}/fi`);
    });
    const slashOpt = host.querySelector<HTMLButtonElement>('[data-testid="wb-composer-slash-option-fix"]');
    expect(slashOpt).not.toBeNull();
    act(() => {
      slashOpt!.click();
    });
    expect(selectedCommands).toEqual(["fix"]);
    expect(editorRec.text).toBe("Inspect @src/App.tsx /fix ");

    act(() => {
      surface.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(submitted).toEqual([
      {
        text: "Inspect @src/App.tsx /fix",
        mentions: ["src/App.tsx"],
      },
    ]);
    expect(editorRec.languageId).toBe("markdown");
  });

  it("does not submit the prompt when Enter is pressed on a focused Markdown link inside the surface", () => {
    const submitted: { readonly text: string; readonly mentions: readonly string[] }[] = [];
    const host = mount(
      <MarkdownComposer
        defaultValue="Read [docs](https://example.com)"
        onSubmit={(payload) => submitted.push(payload)}
      />,
    );
    const editorRec = fakeEditors[0]!;
    const surface = host.querySelector<HTMLDivElement>(".wb-composer-surface")!;
    const anchor = document.createElement("a");
    anchor.href = "https://example.com";
    anchor.className = "editor-markdown-link";
    anchor.textContent = "docs";
    surface.append(anchor);

    const enterOnLink = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      anchor.dispatchEvent(enterOnLink);
    });
    expect(enterOnLink.defaultPrevented).toBe(false);
    expect(submitted).toHaveLength(0);
    expect(editorRec.text).toBe("Read [docs](https://example.com)");

    // Enter on the editor surface itself still submits cleanly.
    const enterOnSurface = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      surface.dispatchEvent(enterOnSurface);
    });
    expect(enterOnSurface.defaultPrevented).toBe(true);
    expect(submitted).toEqual([{ text: "Read [docs](https://example.com)", mentions: [] }]);
  });

  it("keeps @file mention chips intact when overlapping Markdown links and avoids deleting hidden delimiters on visual Backspace", () => {
    const text = "See [docs](https://example.com) and [Open @src/App.tsx](https://example.com)";
    const docsLinkStart = text.indexOf("[docs]");
    const docsLinkEnd = text.indexOf(" and ");
    const mentionLinkStart = text.indexOf("[Open ");
    const mentionLinkEnd = text.length;
    // tree-sitter-md Kind constants: Link=16, LinkText=39.
    const linkRecords = new Uint32Array([
      docsLinkStart,
      docsLinkEnd,
      16,
      0,
      docsLinkStart + 1,
      docsLinkStart + 5,
      39,
      0,
      mentionLinkStart,
      mentionLinkEnd,
      16,
      0,
      mentionLinkStart + 1,
      mentionLinkStart + "Open @src/App.tsx".length + 1,
      39,
      0,
    ]);
    const buffer = createEditorTextBuffer(text);
    const pieceSnapshot = buffer.getSnapshot();
    const textSnapshot = createStringTextSnapshot(text);

    mount(
      <MarkdownComposer
        defaultValue={text}
        presentation="reveal"
        mentionItems={[{ id: "app", path: "src/App.tsx" }]}
      />,
    );
    const editorRec = fakeEditors[0]!;
    let mdProvider: EditorInlineReplacementProvider | null = null;
    editorRec.plugins[2]!.activate({
      ...createTestPluginContext(),
      registerInlineReplacementProvider(provider) {
        mdProvider = provider;
        return { dispose() {} };
      },
    });
    const ctx = {
      textSnapshot,
      languageId: "markdown",
      captures: [],
      records: { languageId: "markdown", data: linkRecords },
      selections: [],
    };
    const mdSpecs = mdProvider!(ctx);
    const mentionSpecs = editorRec.provider!(ctx);
    const combined = createInlineMap(pieceSnapshot, mentionSpecs.concat(mdSpecs));
    const rendered = inlineRowForBufferRow(combined, 0, text).text;
    // Non-overlapping [docs](...) renders as "docs", while overlapping [Open @src/App.tsx](...) keeps @App.tsx chip.
    expect(rendered).toBe("See docs and [Open @App.tsx](https://example.com)");

    // Visual mode Backspace at the end of "Done **bold**" removes "d", not an invisible "*".
    const boldSample = "Done **bold**";
    const boldStart = boldSample.indexOf("**bold**");
    const boldRecords = new Uint32Array([boldStart, boldSample.length, 13, 0]);
    act(() => {
      activeRoot?.render(<MarkdownComposer defaultValue={boldSample} presentation="visual" />);
    });
    act(() => {
      editorRec.setText(boldSample);
    });
    let visualProvider: EditorInlineReplacementProvider | null = null;
    editorRec.plugins[2]!.activate({
      ...createTestPluginContext(),
      registerInlineReplacementProvider(provider) {
        visualProvider = provider;
        return { dispose() {} };
      },
    });
    visualProvider!({
      textSnapshot: editorRec.snapshot,
      languageId: "markdown",
      captures: [],
      records: { languageId: "markdown", data: boldRecords },
      selections: [],
    });

    const surface = activeHost!.querySelector<HTMLDivElement>(".wb-composer-surface")!;
    act(() => {
      surface.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }),
      );
    });
    expect(editorRec.text).toBe("Done **bol**");
  });

  it("handles nested visual delimiters, atomic mentions inside formatting, and non-collapsed visual selections without corrupting markup", () => {
    // 1. Nested **bold *italics***: Backspace at the end deletes "s", leaving **bold *italic***.
    const nested = "Done **bold *italics***";
    const nestedSnap = createStringTextSnapshot(nested);
    const nestedSpecs = [
      {
        id: "m1",
        startIndex: 5,
        endIndex: 7,
        text: "",
        kind: "marker",
        groupId: "strong",
        reveal: "never" as const,
      },
      {
        id: "m2",
        startIndex: 21,
        endIndex: 23,
        text: "",
        kind: "marker",
        groupId: "strong",
        reveal: "never" as const,
      },
      {
        id: "m3",
        startIndex: 12,
        endIndex: 13,
        text: "",
        kind: "marker",
        groupId: "em",
        reveal: "never" as const,
      },
      {
        id: "m4",
        startIndex: 20,
        endIndex: 21,
        text: "",
        kind: "marker",
        groupId: "em",
        reveal: "never" as const,
      },
    ];
    const nestedPlan = planVisualMarkerDelete(nestedSnap, nestedSpecs, [], nested.length, "backward");
    expect(nestedPlan).toEqual({ from: 19, to: 20, text: "", selectionAnchor: 19 });
    expect(nested.slice(0, nestedPlan!.from) + nestedPlan!.text + nested.slice(nestedPlan!.to)).toBe(
      "Done **bold *italic***",
    );

    // 2. Atomic mention inside **Look @[src/App.tsx]**: Backspace at end removes the entire mention atomically.
    const withMention = "Done **Look @[src/App.tsx]**";
    const mentionSnap = createStringTextSnapshot(withMention);
    const mentionSpecs = buildMentionReplacementSpecs(withMention, new Set(["src/App.tsx"]));
    const boldMentionSpecs = [
      {
        id: "m1",
        startIndex: 5,
        endIndex: 7,
        text: "",
        kind: "marker",
        groupId: "strong",
        reveal: "never" as const,
      },
      {
        id: "m2",
        startIndex: 26,
        endIndex: 28,
        text: "",
        kind: "marker",
        groupId: "strong",
        reveal: "never" as const,
      },
    ];
    const mentionPlan = planVisualMarkerDelete(
      mentionSnap,
      boldMentionSpecs,
      mentionSpecs,
      withMention.length,
      "backward",
    );
    expect(mentionPlan).toEqual({ from: 11, to: 28, text: "** ", selectionAnchor: 14 });
    expect(
      withMention.slice(0, mentionPlan!.from) + mentionPlan!.text + withMention.slice(mentionPlan!.to),
    ).toBe("Done **Look** ");

    // 3. Single visible character inside **a**: Backspace cleans up the emptied **...** pair too.
    const soleChar = "Done **a**";
    const soleSnap = createStringTextSnapshot(soleChar);
    const soleBoldSpecs = [
      {
        id: "m1",
        startIndex: 5,
        endIndex: 7,
        text: "",
        kind: "marker",
        groupId: "strong",
        reveal: "never" as const,
      },
      {
        id: "m2",
        startIndex: 8,
        endIndex: 10,
        text: "",
        kind: "marker",
        groupId: "strong",
        reveal: "never" as const,
      },
    ];
    const solePlan = planVisualMarkerDelete(soleSnap, soleBoldSpecs, [], soleChar.length, "backward");
    expect(solePlan).toEqual({ from: 5, to: 10, text: "", selectionAnchor: 5 });
    expect(soleChar.slice(0, solePlan!.from) + soleChar.slice(solePlan!.to)).toBe("Done ");

    // 4. Non-collapsed Shift+ArrowLeft selection at end of Done **bold** preserves the closing **.
    const boldText = "Done **bold**";
    const boldSnap = createStringTextSnapshot(boldText);
    const boldSpecs = [
      {
        id: "m1",
        startIndex: 5,
        endIndex: 7,
        text: "",
        kind: "marker",
        groupId: "strong",
        reveal: "never" as const,
      },
      {
        id: "m2",
        startIndex: 11,
        endIndex: 13,
        text: "",
        kind: "marker",
        groupId: "strong",
        reveal: "never" as const,
      },
    ];
    const selPlan = planVisualSelectionDelete(boldSnap, boldSpecs, [], 13, 10, "backward");
    expect(selPlan).toEqual({ from: 10, to: 11, text: "", selectionAnchor: 10 });
    expect(boldText.slice(0, selPlan!.from) + selPlan!.text + boldText.slice(selPlan!.to)).toBe(
      "Done **bol**",
    );

    // 4b. Selection wholly inside a hidden closing marker ([12, 13)) never produces an inverted range.
    const hiddenOnlyPlan = planVisualSelectionDelete(boldSnap, boldSpecs, [], 13, 12, "backward");
    expect(hiddenOnlyPlan).toEqual({ from: 10, to: 11, text: "", selectionAnchor: 10 });

    // 5. Cross-boundary selection across Done **bold** tail preserves closing ** cleanly.
    const crossText = "Done **bold** tail";
    const crossSnap = createStringTextSnapshot(crossText);
    const crossPlan = planVisualSelectionDelete(crossSnap, boldSpecs, [], 9, 16);
    expect(crossPlan).toEqual({ from: 9, to: 16, text: "**", selectionAnchor: 9 });
    expect(crossText.slice(0, crossPlan!.from) + crossPlan!.text + crossText.slice(crossPlan!.to)).toBe(
      "Done **bo**il",
    );
  });
});
