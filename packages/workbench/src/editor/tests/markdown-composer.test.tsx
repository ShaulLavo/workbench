import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createEditorTextBuffer,
  createStringTextSnapshot,
  type EditorDisposable,
} from "@singapore-editor/core";
import {
  createInlineMap,
  inlineRowForBufferRow,
  revealInlineMap,
  type EditorInlineReplacementProvider,
  type EditorInlineReplacementProviderOptions,
  type EditorPlugin,
  type EditorPluginContext,
} from "@singapore-editor/dom";
import {
  createHighlightingService,
  type HighlightingService,
  type HighlightingThemeSource,
} from "@singapore-editor/highlighting";
import { afterEach, describe, expect, it, vi } from "vitest";

const noDisposal: EditorDisposable = { dispose: () => undefined };

function createTestPluginContext(overrides: Partial<EditorPluginContext> = {}): EditorPluginContext {
  const defaults: EditorPluginContext = {
    acquireViewResource: (create) => {
      const created = create(context);
      return { value: created, dispose: () => created.dispose() };
    },
    log: () => undefined,
    registerLogger: () => noDisposal,
    registerHighlighter: () => noDisposal,
    registerSyntaxProvider: () => ({ ...noDisposal, registrationId: Symbol() }),
    getEffectiveSyntaxRegistration: () => null,
    onDidChangeSyntaxProviders: () => noDisposal,
    registerViewContribution: () => noDisposal,
    registerCommandContribution: () => noDisposal,
    registerCapabilityContribution: () => noDisposal,
    registerEditContribution: () => noDisposal,
    registerDecorationContribution: () => noDisposal,
    registerGutterContribution: () => noDisposal,
    registerInjectedTextRowProvider: () => noDisposal,
    registerInlineReplacementProvider: () => ({ ...noDisposal, invalidate: () => undefined }),
    registerSelectionRangeProvider: () => noDisposal,
  };
  const context = { ...defaults, ...overrides };
  return context;
}

interface FakeEditorRecord {
  documentId: string;
  languageId: string | null;
  text: string;
  cursor: { row: number; column: number };
  materializeCalls: number;
  setProviderCalls: number;
  mountRefCalls: number;
  unmountRefCalls: number;
  mountRef: (element: HTMLElement | null) => void;
  provider: EditorInlineReplacementProvider | null;
  plugins: readonly EditorPlugin[];
  onChange?: (state: { cursor: { row: number; column: number }; selectionCount: number }) => void;
  snapshot: ReturnType<typeof createStringTextSnapshot>;
  emitChange(): void;
  setText(next: string, cursor?: { row: number; column: number }): void;
  readonly editor: {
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
        mountRefCalls: 0,
        unmountRefCalls: 0,
        mountRef(element: HTMLElement | null) {
          if (element) {
            created.mountRefCalls += 1;
          } else {
            created.unmountRefCalls += 1;
          }
        },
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
      ref: record.mountRef,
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
  excludeOverlappingMarkdownGroups,
  isComposerEditorKeyTarget,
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
    const backingService = createHighlightingService();
    const syntaxProvider = backingService.syntaxProvider();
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

    try {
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
      const syntaxContext = createTestPluginContext({
        registerSyntaxProvider: () => {
          registeredSyntax += 1;
          return { dispose() {}, registrationId: Symbol() };
        },
        registerHighlighter: () => {
          registeredHighlighters += 1;
          return { dispose() {} };
        },
      });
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
    } finally {
      void backingService.dispose();
    }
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
          return { dispose() {}, invalidate() {} };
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
    expect(revealProjection.options).toEqual({ trigger: "edit", requiresSyntax: true, priority: -10 });
    expect(revealProjection.viewContributions).toBe(1);

    const revealMdSpecs = revealProjection.provider!(replacementContext);
    const mentionSpecs = editorRec.provider!(replacementContext);
    const revealMarkerSpecs = revealMdSpecs.filter((spec) => !spec.id.startsWith("md-style:"));
    expect(revealMarkerSpecs.length).toBeGreaterThan(0);
    expect(revealMarkerSpecs.every((spec) => spec.reveal !== "never")).toBe(true);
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
    expect(visualProjection.options).toEqual({ trigger: "edit", requiresSyntax: true, priority: -10 });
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

  it("supports arrow navigation and Escape dismissal on focused popup options while keeping dismissed menus closed across syntax ticks", () => {
    const host = mount(
      <MarkdownComposer
        defaultValue="Check @app"
        mentionItems={[
          { id: "app", path: "src/App.tsx" },
          { id: "app-test", path: "src/App.test.tsx" },
        ]}
      />,
    );
    const editorRec = fakeEditors[0]!;
    act(() => {
      editorRec.emitChange();
    });
    const firstOption = host.querySelector<HTMLButtonElement>(
      '[data-testid="wb-composer-mention-option-app"]',
    );
    const secondOption = host.querySelector<HTMLButtonElement>(
      '[data-testid="wb-composer-mention-option-app-test"]',
    );
    expect(firstOption).not.toBeNull();
    expect(secondOption).not.toBeNull();
    expect(firstOption!.getAttribute("aria-selected")).toBe("true");
    firstOption!.focus();

    // ArrowDown and ArrowUp move both aria-selected and DOM focus when a suggestion option holds focus.
    const downEvent = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    act(() => {
      firstOption!.dispatchEvent(downEvent);
    });
    expect(downEvent.defaultPrevented).toBe(true);
    expect(secondOption!.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(secondOption);

    const upEvent = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
    act(() => {
      secondOption!.dispatchEvent(upEvent);
    });
    expect(upEvent.defaultPrevented).toBe(true);
    expect(firstOption!.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(firstOption);

    // ArrowDown followed by activating the focused button inserts the second suggestion, not the first.
    act(() => {
      firstOption!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(secondOption);
    const enterOnSecond = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      secondOption!.dispatchEvent(enterOnSecond);
    });
    expect(enterOnSecond.defaultPrevented).toBe(false);
    act(() => {
      (document.activeElement as HTMLButtonElement).click();
    });
    expect(editorRec.text).toBe("Check @src/App.test.tsx ");

    // Re-open mention popup and verify Escape dismissal stays closed across same-snapshot syntax ticks.
    act(() => {
      editorRec.setText("Check @app");
    });
    const reopenedFirst = host.querySelector<HTMLButtonElement>(
      '[data-testid="wb-composer-mention-option-app"]',
    );
    expect(reopenedFirst).not.toBeNull();
    reopenedFirst!.focus();

    const escapeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      reopenedFirst!.dispatchEvent(escapeEvent);
    });
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-testid="wb-composer-mention-menu"]')).toBeNull();

    // A delayed syntax or focus tick on the same snapshot + cursor must NOT reopen the dismissed popup.
    act(() => {
      editorRec.emitChange();
    });
    expect(host.querySelector('[data-testid="wb-composer-mention-menu"]')).toBeNull();

    // Subsequent text edits clear the dismissal and reopen the popup normally.
    act(() => {
      editorRec.setText("Check @ap");
    });
    expect(host.querySelector('[data-testid="wb-composer-mention-menu"]')).not.toBeNull();
  });

  it("preserves the selected suggestion index when a syntax tick fires without changing the active trigger", () => {
    const host = mount(
      <MarkdownComposer
        defaultValue="@"
        mentionItems={[
          { id: "app", path: "src/App.tsx" },
          { id: "styles", path: "src/styles.css" },
        ]}
      />,
    );
    const editorRec = fakeEditors[0]!;
    const surface = host.querySelector<HTMLDivElement>(".wb-composer-surface")!;
    act(() => {
      editorRec.emitChange();
    });

    // Move selection to src/styles.css while editor owns focus.
    act(() => {
      surface.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    const stylesOpt = host.querySelector<HTMLButtonElement>(
      '[data-testid="wb-composer-mention-option-styles"]',
    );
    expect(stylesOpt?.getAttribute("aria-selected")).toBe("true");

    // Delayed syntax update with the same trigger must keep src/styles.css selected.
    act(() => {
      editorRec.emitChange();
    });
    expect(stylesOpt?.getAttribute("aria-selected")).toBe("true");

    // Enter inserts src/styles.css, not src/App.tsx.
    act(() => {
      surface.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(editorRec.text).toBe("@src/styles.css ");
  });

  it("keeps a completed slash command without trailing space dismissed across syntax ticks so the next Enter submits", () => {
    const selectedCommands: string[] = [];
    const submitted: { readonly text: string; readonly mentions: readonly string[] }[] = [];
    const host = mount(
      <MarkdownComposer
        defaultValue="/fi"
        slashCommands={[{ id: "fix", name: "fix", description: "Fix issue", insertText: "/fix" }]}
        onSelectCommand={(cmd) => selectedCommands.push(cmd.name)}
        onSubmit={(payload) => submitted.push(payload)}
      />,
    );
    const editorRec = fakeEditors[0]!;
    const surface = host.querySelector<HTMLDivElement>(".wb-composer-surface")!;
    act(() => {
      editorRec.emitChange();
    });
    expect(host.querySelector('[data-testid="wb-composer-slash-menu"]')).not.toBeNull();

    // Accept /fix (no trailing space) -> popup closes and records dismissal at the resulting snapshot + caret.
    act(() => {
      surface.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(editorRec.text).toBe("/fix");
    expect(selectedCommands).toEqual(["fix"]);
    expect(host.querySelector('[data-testid="wb-composer-slash-menu"]')).toBeNull();

    // Delayed syntax notification on the unchanged /fix snapshot must NOT reopen the slash menu.
    act(() => {
      editorRec.emitChange();
    });
    expect(host.querySelector('[data-testid="wb-composer-slash-menu"]')).toBeNull();

    // Next Enter submits "/fix" instead of re-selecting the slash command.
    act(() => {
      surface.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(selectedCommands).toEqual(["fix"]);
    expect(submitted).toEqual([{ text: "/fix", mentions: [] }]);
  });

  it("emits onChange only when the text snapshot changes while still updating triggers on caret moves", () => {
    const changes: string[] = [];
    const host = mount(
      <MarkdownComposer
        defaultValue=""
        mentionItems={[{ id: "app", path: "src/App.tsx" }]}
        onChange={(text) => changes.push(text)}
      />,
    );
    const editorRec = fakeEditors[0]!;

    // Single edit emits once; repeated unchanged-snapshot notifications (e.g. syntax ticks) do not re-emit or materialize.
    act(() => {
      editorRec.setText("Draft @app end", { row: 0, column: 14 });
    });
    expect(changes).toEqual(["Draft @app end"]);
    const readsAfterEdit = editorRec.materializeCalls;

    act(() => {
      editorRec.emitChange();
    });
    expect(changes).toEqual(["Draft @app end"]);
    expect(editorRec.materializeCalls).toBe(readsAfterEdit);

    // Moving the caret back onto "@app" with the same snapshot still opens the mention popup without re-emitting onChange.
    act(() => {
      editorRec.cursor = { row: 0, column: 10 };
      editorRec.emitChange();
    });
    expect(changes).toEqual(["Draft @app end"]);
    expect(editorRec.materializeCalls).toBe(readsAfterEdit);
    expect(host.querySelector('[data-testid="wb-composer-mention-menu"]')).not.toBeNull();
  });

  it("keeps the surface ref stable across ordinary rerenders without detaching Singapore", () => {
    const ref = createRef<MarkdownComposerHandle>();
    mount(<MarkdownComposer ref={ref} defaultValue="Keep this draft" placeholder="First" />);
    const editorRec = fakeEditors[0]!;
    expect(editorRec.mountRefCalls).toBe(1);
    expect(editorRec.unmountRefCalls).toBe(0);
    expect(ref.current?.getText()).toBe("Keep this draft");

    act(() => {
      activeRoot?.render(<MarkdownComposer ref={ref} defaultValue="Keep this draft" placeholder="Second" />);
    });
    expect(editorRec.mountRefCalls).toBe(1);
    expect(editorRec.unmountRefCalls).toBe(0);
    expect(ref.current?.getText()).toBe("Keep this draft");
  });

  it("validates keyboard targets against the surface owner document realm for same-origin iframe mounts", () => {
    class ForeignElement {
      readonly nodeType = 1;
      readonly tagName: string;
      constructor(tagName: string) {
        this.tagName = tagName;
      }
      closest(selector: string): ForeignElement | null {
        if (this.tagName === "A" && selector.includes("a")) return this;
        return null;
      }
    }

    const inputEl = new ForeignElement("TEXTAREA");
    const linkEl = new ForeignElement("A");
    const outsideEl = new ForeignElement("DIV");
    expect(inputEl instanceof Element).toBe(false);

    const contained = new Set<unknown>([inputEl, linkEl]);
    const foreignSurface = {
      ownerDocument: { defaultView: { Element: ForeignElement } },
      contains(node: unknown) {
        return contained.has(node);
      },
    } as unknown as HTMLElement;

    expect(isComposerEditorKeyTarget(inputEl as unknown as EventTarget, foreignSurface)).toBe(true);
    expect(isComposerEditorKeyTarget(linkEl as unknown as EventTarget, foreignSurface)).toBe(false);
    expect(isComposerEditorKeyTarget(outsideEl as unknown as EventTarget, foreignSurface)).toBe(false);
    expect(isComposerEditorKeyTarget(null, foreignSurface)).toBe(false);
  });

  it("keeps @file mention chips intact when overlapping Markdown links in both reveal and visual modes", () => {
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

    for (const mode of ["reveal", "visual"] as const) {
      mount(
        <MarkdownComposer
          defaultValue={text}
          presentation={mode}
          mentionItems={[{ id: "app", path: "src/App.tsx" }]}
        />,
      );
      const editorRec = fakeEditors[0]!;
      let mdProvider: EditorInlineReplacementProvider | null = null;
      editorRec.plugins[2]!.activate({
        ...createTestPluginContext(),
        registerInlineReplacementProvider(provider) {
          mdProvider = provider;
          return { dispose() {}, invalidate() {} };
        },
      });
      const ctx = {
        textSnapshot,
        languageId: "markdown",
        captures: [],
        records: {
          languageId: "markdown",
          data: linkRecords,
          linkTargets: [
            {
              start: docsLinkStart,
              end: docsLinkEnd,
              labelStart: docsLinkStart + 1,
              labelEnd: docsLinkStart + 5,
              url: "https://example.com",
            },
            {
              start: mentionLinkStart,
              end: mentionLinkEnd,
              labelStart: mentionLinkStart + 1,
              labelEnd: mentionLinkStart + "Open @src/App.tsx".length + 1,
              url: "https://example.com",
            },
          ],
        },
        selections: [],
      };
      const mdSpecs = mdProvider!(ctx);
      const mentionSpecs = editorRec.provider!(ctx);
      const combined = createInlineMap(pieceSnapshot, mentionSpecs.concat(mdSpecs));
      const rendered = inlineRowForBufferRow(combined, 0, text).text;
      // Non-overlapping [docs](...) renders as "docs", while overlapping [Open @src/App.tsx](...) keeps @App.tsx chip.
      expect(rendered).toBe("See docs and [Open @App.tsx](https://example.com)");
      act(() => {
        activeRoot?.unmount();
      });
      activeRoot = null;
      activeHost?.remove();
      activeHost = null;
      fakeEditors.length = 0;
    }
  });

  it("derives heading accessible names from effective replacements when a heading contains a mention inside a link", () => {
    const text = "# [docs](@src/App.tsx)\n## Plain heading";
    const line0End = text.indexOf("\n");
    const linkStart = 2;
    const linkEnd = line0End;
    const line1Start = line0End + 1;
    // tree-sitter-md Kind constants: Heading=2, Link=16, HeadingMark=32, LinkText=39.
    const records = new Uint32Array([
      0,
      line0End,
      2,
      1,
      0,
      1,
      32,
      1,
      linkStart,
      linkEnd,
      16,
      0,
      linkStart + 1,
      linkStart + 5,
      39,
      0,
      line1Start,
      text.length,
      2,
      2,
      line1Start,
      line1Start + 2,
      32,
      2,
    ]);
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
    let headingProvider: { createContribution: (view: unknown) => unknown } | null = null;
    editorRec.plugins[2]!.activate({
      ...createTestPluginContext(),
      registerInlineReplacementProvider(provider) {
        mdProvider = provider;
        return { dispose() {}, invalidate() {} };
      },
      registerViewContribution(provider) {
        headingProvider = provider as unknown as { createContribution: (view: unknown) => unknown };
        return { dispose() {} };
      },
    });
    expect(mdProvider).not.toBeNull();
    expect(headingProvider).not.toBeNull();

    const headingCtx = {
      textSnapshot,
      languageId: "markdown",
      captures: [],
      records: {
        languageId: "markdown",
        data: records,
        linkTargets: [
          {
            start: linkStart,
            end: linkEnd,
            labelStart: linkStart + 1,
            labelEnd: linkStart + 5,
            url: "@src/App.tsx",
          },
        ],
      },
      recordsRange: { start: 0, end: text.length },
      selections: [],
    };
    const mdSpecs = mdProvider!(headingCtx);
    const mentionSpecs = editorRec.provider!(headingCtx);
    let activeTextSnapshot = textSnapshot;
    let activeInlineMap = createInlineMap(
      createEditorTextBuffer(text).getSnapshot(),
      mentionSpecs.concat(mdSpecs),
    );

    const row0El = document.createElement("div");
    const row1El = document.createElement("div");
    let allowRow0Presentation = true;
    const setAttrSpy = vi.spyOn(row0El, "setAttribute");
    const controller = new AbortController();
    const contribution = headingProvider!.createContribution({
      getSyntaxCaptures: () => [],
      getBaseInlineRowText(row: number) {
        const range = activeTextSnapshot.lineRange(row);
        const lineText = activeTextSnapshot.readRange(range.start, range.end);
        return inlineRowForBufferRow(activeInlineMap, row, lineText).text;
      },
      getRowPresentation(rowIndex: number) {
        if (rowIndex === 0 && !allowRow0Presentation) return null;
        const element = rowIndex === 0 ? row0El : row1El;
        return { element, signal: controller.signal, dispose() {} };
      },
    }) as {
      captureDocumentHeadings: (
        source: ReturnType<typeof createStringTextSnapshot>,
      ) => ReadonlyMap<number, { readonly level: number; readonly name: string; readonly id: string }> | null;
      update: (snapshot: unknown, kind: string) => void;
      dispose: () => void;
    };

    const viewSnapshot = {
      textSnapshot,
      baseInlineMapVersion: 1,
      visibleRows: [
        { index: 0, bufferRow: 0, primaryText: true, firstWrapSegment: true },
        { index: 1, bufferRow: 1, primaryText: true, firstWrapSegment: true },
      ],
    };
    contribution.update(viewSnapshot, "content");
    const headings = contribution.captureDocumentHeadings(textSnapshot);
    expect(headings?.get(0)?.name).toBe("[docs](@App.tsx)");
    expect(headings?.get(1)?.name).toBe("Plain heading");
    expect(row0El.getAttribute("role")).toBe("heading");
    expect(row0El.getAttribute("aria-label")).toBe("[docs](@App.tsx)");
    expect(row1El.getAttribute("aria-label")).toBe("Plain heading");
    // Single-pass write: aria-label is written once directly with the reconciled name, never "docs".
    const ariaLabelWrites = setAttrSpy.mock.calls.filter(([name]) => name === "aria-label");
    expect(ariaLabelWrites).toEqual([["aria-label", "[docs](@App.tsx)"]]);

    // Subsequent layout pass performs zero attribute writes on already-reconciled heading rows.
    setAttrSpy.mockClear();
    contribution.update(viewSnapshot, "layout");
    expect(setAttrSpy).not.toHaveBeenCalled();

    // When a heading row is edited into plain text, explicit presentation disposal removes the stale row entry
    // even if its AbortSignal is not aborted.
    const plainText = "Plain line\n## Plain heading";
    const plainSnap = createStringTextSnapshot(plainText);
    const plainLine1Start = plainText.indexOf("##");
    const plainCtx = {
      textSnapshot: plainSnap,
      languageId: "markdown",
      captures: [],
      records: {
        languageId: "markdown",
        data: new Uint32Array([
          plainLine1Start,
          plainText.length,
          2,
          2,
          plainLine1Start,
          plainLine1Start + 2,
          32,
          2,
        ]),
      },
      recordsRange: { start: 0, end: plainText.length },
      selections: [],
    };
    const plainMdSpecs = mdProvider!(plainCtx);
    activeTextSnapshot = plainSnap;
    activeInlineMap = createInlineMap(createEditorTextBuffer(plainText).getSnapshot(), plainMdSpecs);
    contribution.update(
      {
        textSnapshot: plainSnap,
        baseInlineMapVersion: 2,
        visibleRows: [
          { index: 0, bufferRow: 0, primaryText: true, firstWrapSegment: true },
          { index: 1, bufferRow: 1, primaryText: true, firstWrapSegment: true },
        ],
      },
      "content",
    );
    expect(row0El.getAttribute("role")).toBeNull();
    expect(row0El.getAttribute("aria-label")).toBeNull();

    // If row 0 becomes a heading again while getRowPresentation(0) returns null, the explicitly disposed
    // row0El must NOT still be tracked or mutated by applyHeadingRowAttributes.
    allowRow0Presentation = false;
    mdProvider!(headingCtx);
    activeTextSnapshot = textSnapshot;
    activeInlineMap = createInlineMap(
      createEditorTextBuffer(text).getSnapshot(),
      mentionSpecs.concat(mdSpecs),
    );
    contribution.update({ ...viewSnapshot, baseInlineMapVersion: 3 }, "content");
    expect(row0El.getAttribute("aria-label")).toBeNull();
    expect(row0El.id).toBe("");
    contribution.dispose();
  });

  it("reconciles multiline Setext heading names across mentions on either line and deduplicates repeated mention slugs", () => {
    const firstHeading = "First @src/a/App.tsx\nsecond line\n===";
    const secondHeading = "First line\nsecond @src/b/App.tsx\n===";
    const thirdHeading = "# @src/c/App.tsx";
    const fourthHeading = "# apptsx-1";
    const fifthHeading = "# @src/d/App.tsx";
    const text = [firstHeading, secondHeading, thirdHeading, fourthHeading, fifthHeading].join("\n\n");

    const h1Start = 0;
    const h1End = firstHeading.length;
    const h1MarkStart = firstHeading.indexOf("===");

    const h2Start = text.indexOf(secondHeading);
    const h2End = h2Start + secondHeading.length;
    const h2MarkStart = h2Start + secondHeading.indexOf("===");

    const h3Start = text.indexOf(thirdHeading);
    const h3End = h3Start + thirdHeading.length;

    const h4Start = text.indexOf(fourthHeading);
    const h4End = h4Start + fourthHeading.length;

    const h5Start = text.indexOf(fifthHeading);
    const h5End = h5Start + fifthHeading.length;

    // tree-sitter-md Kind constants: Heading=2, HeadingMark=32.
    const records = new Uint32Array([
      h1Start,
      h1End,
      2,
      1,
      h1MarkStart,
      h1End,
      32,
      1,
      h2Start,
      h2End,
      2,
      1,
      h2MarkStart,
      h2End,
      32,
      1,
      h3Start,
      h3End,
      2,
      1,
      h3Start,
      h3Start + 1,
      32,
      1,
      h4Start,
      h4End,
      2,
      1,
      h4Start,
      h4Start + 1,
      32,
      1,
      h5Start,
      h5End,
      2,
      1,
      h5Start,
      h5Start + 1,
      32,
      1,
    ]);
    const textSnapshot = createStringTextSnapshot(text);

    mount(
      <MarkdownComposer
        defaultValue={text}
        presentation="reveal"
        mentionItems={[
          { id: "a", path: "src/a/App.tsx" },
          { id: "b", path: "src/b/App.tsx" },
          { id: "c", path: "src/c/App.tsx" },
          { id: "d", path: "src/d/App.tsx" },
        ]}
      />,
    );
    const editorRec = fakeEditors[0]!;
    let mdProvider: EditorInlineReplacementProvider | null = null;
    let headingProvider: { createContribution: (view: unknown) => unknown } | null = null;
    editorRec.plugins[2]!.activate({
      ...createTestPluginContext(),
      registerInlineReplacementProvider(provider) {
        mdProvider = provider;
        return { dispose() {}, invalidate() {} };
      },
      registerViewContribution(provider) {
        headingProvider = provider as unknown as { createContribution: (view: unknown) => unknown };
        return { dispose() {} };
      },
    });
    const setextCtx = {
      textSnapshot,
      languageId: "markdown",
      captures: [],
      records: { languageId: "markdown", data: records },
      recordsRange: { start: 0, end: text.length },
      selections: [],
    };
    const mdSpecs = mdProvider!(setextCtx);
    const mentionSpecs = editorRec.provider!(setextCtx);
    const inlineMap = createInlineMap(
      createEditorTextBuffer(text).getSnapshot(),
      mentionSpecs.concat(mdSpecs),
    );

    const controller = new AbortController();
    const rowElements = new Map<number, HTMLDivElement>();
    const contribution = headingProvider!.createContribution({
      getSyntaxCaptures: () => [],
      getBaseInlineRowText(row: number) {
        const range = textSnapshot.lineRange(row);
        const lineText = textSnapshot.readRange(range.start, range.end);
        return inlineRowForBufferRow(inlineMap, row, lineText).text;
      },
      getRowPresentation(rowIndex: number) {
        let element = rowElements.get(rowIndex);
        if (!element) {
          element = document.createElement("div");
          rowElements.set(rowIndex, element);
        }
        return { element, signal: controller.signal, dispose() {} };
      },
    }) as {
      captureDocumentHeadings: (
        source: ReturnType<typeof createStringTextSnapshot>,
      ) => ReadonlyMap<number, { readonly level: number; readonly name: string; readonly id: string }> | null;
      update: (snapshot: unknown, kind: string) => void;
      dispose: () => void;
    };

    const h1Row = textSnapshot.lineAt(h1Start);
    const h2Row = textSnapshot.lineAt(h2Start);
    const h3Row = textSnapshot.lineAt(h3Start);
    const h4Row = textSnapshot.lineAt(h4Start);
    const h5Row = textSnapshot.lineAt(h5Start);

    contribution.update(
      {
        textSnapshot,
        baseInlineMapVersion: 1,
        visibleRows: [
          { index: 0, bufferRow: h1Row, primaryText: true, firstWrapSegment: true },
          { index: 1, bufferRow: h2Row, primaryText: true, firstWrapSegment: true },
        ],
      },
      "content",
    );
    const headings = contribution.captureDocumentHeadings(textSnapshot);

    expect(headings?.get(h1Row)?.name).toBe("First @App.tsx second line");
    expect(headings?.get(h2Row)?.name).toBe("First line second @App.tsx");
    expect(headings?.get(h3Row)).toMatchObject({ name: "@App.tsx", id: "apptsx" });
    expect(headings?.get(h4Row)).toMatchObject({ name: "apptsx-1", id: "apptsx-1" });
    // Collision check skips already-assigned "apptsx-1" and assigns "apptsx-2".
    expect(headings?.get(h5Row)).toMatchObject({ name: "@App.tsx", id: "apptsx-2" });
    expect(rowElements.get(0)?.getAttribute("aria-label")).toBe("First @App.tsx second line");
    expect(rowElements.get(1)?.getAttribute("aria-label")).toBe("First line second @App.tsx");
    contribution.dispose();
  });

  it("filters overlapping Markdown groups cleanly across large sorted mention lists", () => {
    const count = 2000;
    const mentions = Array.from({ length: count }, (_, idx) => ({
      id: `m-${idx}`,
      startIndex: idx * 20 + 2,
      endIndex: idx * 20 + 12,
      text: `@f${idx}`,
      reveal: "never" as const,
      atomic: true,
    }));
    const specs = Array.from({ length: count }, (_, idx) => {
      const overlaps = idx % 2 === 0;
      const startIndex = overlaps ? idx * 20 + 1 : idx * 20 + 14;
      const endIndex = overlaps ? idx * 20 + 13 : idx * 20 + 18;
      return {
        id: `s-${idx}`,
        groupId: `g-${idx}`,
        startIndex,
        endIndex,
        text: "",
      };
    });

    const filtered = excludeOverlappingMarkdownGroups(specs, mentions);
    expect(filtered).toHaveLength(count / 2);
    expect(filtered[0]?.id).toBe("s-1");
    expect(filtered.at(-1)?.id).toBe(`s-${count - 1}`);
  });

  it("ignores unrenderable multiline bracket mentions so Markdown formatting inside them is not suppressed", () => {
    const text = "Start @[\n# Heading\n]";
    const headingLineStart = text.indexOf("# Heading");
    const headingLineEnd = headingLineStart + "# Heading".length;
    // tree-sitter-md Kind constants: Heading=2, HeadingMark=32.
    const records = new Uint32Array([
      headingLineStart,
      headingLineEnd,
      2,
      1,
      headingLineStart,
      headingLineStart + 1,
      32,
      1,
    ]);
    const textSnapshot = createStringTextSnapshot(text);

    // Without mentionItems, findMentionRanges matches @[\n# Heading\n], but Singapore cannot render multiline replacements.
    expect(buildMentionReplacementSpecs(text, undefined)).toEqual([]);

    mount(<MarkdownComposer defaultValue={text} presentation="visual" />);
    const editorRec = fakeEditors[0]!;
    let mdProvider: EditorInlineReplacementProvider | null = null;
    editorRec.plugins[2]!.activate({
      ...createTestPluginContext(),
      registerInlineReplacementProvider(provider) {
        mdProvider = provider;
        return { dispose() {}, invalidate() {} };
      },
    });
    const mdSpecs = mdProvider!({
      textSnapshot,
      languageId: "markdown",
      captures: [],
      records: { languageId: "markdown", data: records },
      selections: [],
    });
    expect(mdSpecs.some((spec) => spec.kind === "heading-marker-1")).toBe(true);
  });
});
