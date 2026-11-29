import type {
  DocumentConflict,
  DocumentId,
  EditorDocumentAdapter,
  EditorGroupAdapter,
  EditorGroupsSnapshot,
  EditorGroupTreeNode,
  EditorTabDescriptor,
  GroupId,
  LoadedDocument,
  LspHostAdapter,
  LspServerStatus,
  Subscribable,
  TabId,
} from "@shaulavo/workbench/core";
import type { ComposerMentionItem, ComposerSlashCommand } from "@shaulavo/workbench/editor/composer";
import { applyTabPlacement } from "@shaulavo/workbench/editor/groups";
import { createWorkbenchLspPlugin } from "@shaulavo/workbench/editor/lsp";
import { createHighlightingService, type HighlightingThemeSource } from "@singapore-editor/highlighting";
import type { LspManagedTransport } from "@singapore-editor/lsp";

export const HARNESS_IMPORTED_THEME: HighlightingThemeSource = {
  current: () => ({ format: "vscode", id: "workbench-harness" }),
};

export const HARNESS_IMPORTED_HIGHLIGHTING = createHighlightingService({
  resolveTheme: async (name) => ({
    name,
    type: "dark",
    tokenColors: [
      { scope: "source.css.scss variable", settings: { foreground: "#0397a7" } },
      { scope: "string", settings: { foreground: "#a65b27" } },
    ],
  }),
});

import.meta.hot?.dispose(() => {
  void HARNESS_IMPORTED_HIGHLIGHTING.dispose();
});

function createSubscribable<T>(initial: T): Subscribable<T> & { set(next: T): void } {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: T) {
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

interface StoredDoc {
  text: string;
  revision: number;
  languageId?: string;
}

export interface HarnessEditorBundle {
  readonly documents: EditorDocumentAdapter;
  readonly groups: EditorGroupAdapter;
  readonly lsp: LspHostAdapter;
  readonly mentionItems: readonly ComposerMentionItem[];
  readonly slashCommands: readonly ComposerSlashCommand[];
  failNextSave(): void;
  setLoadsPaused(paused: boolean): void;
  setDiskText(documentId: DocumentId, text: string | undefined): void;
  splitActiveRight(): void;
  openLargeFile(): void;
  triggerConflict(documentId: DocumentId): void;
}

interface DocumentProtocolEvent {
  readonly method: string;
  readonly uri: string;
  readonly version?: number;
  readonly text?: string;
}

export function createHarnessEditorLspProbe(adapter: LspHostAdapter, useUriOverride: boolean) {
  const events = createSubscribable<readonly DocumentProtocolEvent[]>([]);
  const diagnostics = createSubscribable<string | null>(null);
  const receivers = new Set<(message: string) => void>();

  function receive(message: object): void {
    const text = JSON.stringify({ jsonrpc: "2.0", ...message });
    for (const receiver of receivers) receiver(text);
  }

  const transport: LspManagedTransport = {
    send(message) {
      const packet = JSON.parse(message) as {
        readonly id?: number;
        readonly method: string;
        readonly params?: {
          readonly textDocument?: { readonly uri: string; readonly version?: number; readonly text?: string };
          readonly contentChanges?: readonly { readonly text: string }[];
        };
      };
      if (packet.method === "initialize") {
        queueMicrotask(() =>
          receive({
            id: packet.id,
            result: { capabilities: { textDocumentSync: { openClose: true, change: 2 } } },
          }),
        );
      }
      if (
        !["textDocument/didOpen", "textDocument/didChange", "textDocument/didClose"].includes(packet.method)
      )
        return;
      const doc = packet.params?.textDocument;
      if (doc)
        events.set(
          events.getSnapshot().concat([
            {
              method: packet.method,
              uri: doc.uri,
              version: doc.version,
              text: doc.text ?? packet.params?.contentChanges?.at(-1)?.text,
            },
          ]),
        );
    },
    subscribe: (listener) => {
      receivers.add(listener);
    },
    unsubscribe: (listener) => {
      receivers.delete(listener);
    },
    onDidClose: () => () => {},
    close: () => receivers.clear(),
  };

  const plugin = createWorkbenchLspPlugin({
    adapter: { ...adapter, createTransport: () => transport },
    languageId: "typescript",
    rootUri: "file:///workspace/",
    documentSync: useUriOverride
      ? {
          uriForDocument: ({ documentId }) =>
            documentId === "src/App.tsx" ? "file:///overrides/App.tsx" : null,
        }
      : undefined,
    onDiagnostics: (summary) => {
      if (summary.counts.error > 0) diagnostics.set(summary.uri);
    },
  });

  return {
    plugins: [plugin],
    events,
    diagnostics,
    publishDiagnostic() {
      const doc = events.getSnapshot().findLast((event) => event.version !== undefined);
      if (!doc) return;
      const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
      receive({
        method: "textDocument/publishDiagnostics",
        params: {
          uri: doc.uri,
          version: doc.version,
          diagnostics: [{ range, severity: 1, message: "Fixture diagnostic" }],
        },
      });
    },
  };
}

function harnessDiffLine(index: number, line4: string, line43: string): string {
  if (index === 3) return line4;
  if (index === 42) return line43;
  return `  const line${index + 1} = ${index + 1};`;
}

export const HARNESS_DIFF_ORIGINAL = Array.from({ length: 70 }, (_, i) =>
  harnessDiffLine(i, '  const greeting = "Old Workbench";', '  return "Legacy line 42";'),
).join("\n");

export const HARNESS_DIFF_MODIFIED = Array.from({ length: 70 }, (_, i) =>
  harnessDiffLine(i, '  const greeting = "Shared Workbench Ready";', '  return "Updated line 42";'),
).join("\n");

const INITIAL_DOCS: Readonly<Record<string, { readonly text: string; readonly languageId: string }>> = {
  "src/App.tsx": {
    languageId: "tsx",
    text: [
      'import { WorkbenchShell } from "@shaulavo/workbench";',
      "",
      "export function App() {",
      '  const greeting = "Shared Workbench Ready";',
      "  return <WorkbenchShell>{greeting}</WorkbenchShell>;",
      "}",
      "",
    ].join("\n"),
  },
  "src/styles.css": {
    languageId: "css",
    text: [
      "@layer workbench-app {",
      "  .hero {",
      "    color: var(--wb-fg);",
      "    background: var(--wb-bg-well);",
      "  }",
      "}",
      "",
    ].join("\n"),
  },
  "src/card.scss": {
    languageId: "scss",
    text: "$accent: red;\n.card { color: $accent; }\n",
  },
  "package.json": {
    languageId: "json",
    text: JSON.stringify({ name: "demo-app", version: "0.1.0", private: true }, null, 2) + "\n",
  },
  "CLAUDE.md": {
    languageId: "markdown",
    text: "# Project notes\n\nUse `@shaulavo/workbench-editor` for shared editing.\n",
  },
};

function updateGroupTree(
  node: EditorGroupTreeNode,
  groupId: GroupId,
  fn: (
    tabs: readonly EditorTabDescriptor[],
    selectedTabId: TabId | null,
  ) => {
    readonly tabs: readonly EditorTabDescriptor[];
    readonly selectedTabId: TabId | null;
  },
): EditorGroupTreeNode {
  if (node.kind === "group") {
    if (node.id !== groupId) return node;
    const next = fn(node.tabs, node.selectedTabId);
    return { ...node, tabs: next.tabs, selectedTabId: next.selectedTabId };
  }
  const children = node.children.map((child) => ({
    ...child,
    node: updateGroupTree(child.node, groupId, fn),
  }));
  const [first, second, ...rest] = children;
  return { ...node, children: [first!, second!, ...rest] };
}

function findFirstGroup(node: EditorGroupTreeNode): GroupId {
  return node.kind === "group" ? node.id : findFirstGroup(node.children[0].node);
}

/** In-memory Phase 4 editor fixture supporting Singapore, split groups, large files, conflicts, and LSP status. */
export function createHarnessEditorBundle({
  appText = INITIAL_DOCS["src/App.tsx"]!.text,
  appPath = "src/App.tsx",
}: { readonly appText?: string | null; readonly appPath?: string } = {}): HarnessEditorBundle {
  const docs = new Map<string, StoredDoc>();
  for (const [id, spec] of Object.entries(INITIAL_DOCS)) {
    docs.set(id, { text: spec.text, revision: 1, languageId: spec.languageId });
  }
  if (appText === null) docs.delete("src/App.tsx");
  else docs.get("src/App.tsx")!.text = appText;
  // 2.1 MiB synthetic file to exercise large-file tiering (> DEFAULT_MAX_ANALYSIS_BYTES).
  const largeText = `${"const line = 'large-file-payload-0123456789';\n".repeat(48_000)}`;
  docs.set("logs/large.log", { text: largeText, revision: 1, languageId: "typescript" });

  const conflicts = new Map<string, ReturnType<typeof createSubscribable<DocumentConflict | undefined>>>();
  let revision = 1;
  let rejectSave = false;
  let loadBarrier: Promise<void> | undefined;
  let releaseLoad: (() => void) | undefined;

  function setDiskText(documentId: DocumentId, text: string | undefined): void {
    if (text === undefined) {
      docs.delete(documentId);
      return;
    }
    docs.set(documentId, {
      text,
      revision: ++revision,
      languageId: docs.get(documentId)?.languageId,
    });
  }

  function conflictCell(documentId: DocumentId) {
    let cell = conflicts.get(documentId);
    if (!cell) {
      cell = createSubscribable<DocumentConflict | undefined>(undefined);
      conflicts.set(documentId, cell);
    }
    return cell;
  }

  const initialTabs: readonly EditorTabDescriptor[] = [
    {
      id: "src/App.tsx",
      documentId: "src/App.tsx",
      kind: "file",
      path: appPath,
      label: "App.tsx",
      title: "src/App.tsx",
    },
    {
      id: "src/styles.css",
      documentId: "src/styles.css",
      kind: "file",
      path: "src/styles.css",
      label: "styles.css",
      title: "src/styles.css",
      preview: true,
    },
    {
      id: "package.json",
      documentId: "package.json",
      kind: "file",
      path: "package.json",
      label: "package.json",
      title: "package.json",
    },
    {
      id: "CLAUDE.md",
      documentId: "CLAUDE.md",
      kind: "file",
      path: "CLAUDE.md",
      label: "CLAUDE.md",
      title: "CLAUDE.md",
    },
    {
      id: "src/card.scss",
      documentId: "src/card.scss",
      kind: "file",
      path: "src/card.scss",
      label: "card.scss",
      title: "src/card.scss",
    },
  ];

  const groupsSub = createSubscribable<EditorGroupsSnapshot>({
    activeGroupId: "main",
    root: {
      kind: "group",
      id: "main",
      tabs: initialTabs,
      selectedTabId: "src/App.tsx",
    },
  });

  const documents: EditorDocumentAdapter = {
    getConflict: (documentId) => conflictCell(documentId),
    async loadDocument(documentId): Promise<LoadedDocument | undefined> {
      const entry = docs.get(documentId);
      await loadBarrier;
      if (!entry) return undefined;
      return {
        text: entry.text,
        revision: String(entry.revision),
        languageId: entry.languageId,
        byteLength: new TextEncoder().encode(entry.text).byteLength,
      };
    },
    async saveDocument(documentId, text, expectedRevision) {
      const entry = docs.get(documentId);
      const currentRevision = entry && String(entry.revision);
      if (expectedRevision !== currentRevision) {
        return { written: false, currentText: entry?.text, currentRevision };
      }
      if (rejectSave) {
        rejectSave = false;
        throw new Error("Fixture disk is full.");
      }
      setDiskText(documentId, text);
      conflictCell(documentId).set(undefined);
      return { written: true, nextRevision: String(revision) };
    },
  };

  const groups: EditorGroupAdapter = {
    groups: groupsSub,
    selectTab(groupId, tabId) {
      const cur = groupsSub.getSnapshot();
      groupsSub.set({
        activeGroupId: groupId,
        root: updateGroupTree(cur.root, groupId, (tabs) => ({ tabs, selectedTabId: tabId })),
      });
    },
    openDocument(documentId, options) {
      const cur = groupsSub.getSnapshot();
      const groupId = options.groupId ?? cur.activeGroupId;
      const label = documentId.slice(documentId.lastIndexOf("/") + 1);
      groupsSub.set({
        activeGroupId: groupId,
        root: updateGroupTree(cur.root, groupId, (tabs) => {
          const existing = tabs.find((t) => t.documentId === documentId);
          if (existing) return { tabs, selectedTabId: existing.id };
          const tab: EditorTabDescriptor = {
            id: documentId,
            documentId,
            kind: "file",
            path: documentId,
            label,
            title: documentId,
            preview: options.preview,
          };
          return { tabs: tabs.concat([tab]), selectedTabId: tab.id };
        }),
      });
    },
    closeTabs(groupId, tabIds) {
      const drop = new Set(tabIds);
      const cur = groupsSub.getSnapshot();
      const nextRoot = updateGroupTree(cur.root, groupId, (tabs, selectedTabId) => {
        const remaining = tabs.filter((t) => !drop.has(t.id));
        const nextSel = selectedTabId && drop.has(selectedTabId) ? (remaining[0]?.id ?? null) : selectedTabId;
        return { tabs: remaining, selectedTabId: nextSel };
      });
      groupsSub.set({ activeGroupId: findFirstGroup(nextRoot), root: nextRoot });
    },
    pinTab(groupId, tabId) {
      const cur = groupsSub.getSnapshot();
      groupsSub.set({
        ...cur,
        root: updateGroupTree(cur.root, groupId, (tabs, selectedTabId) => ({
          tabs: tabs.map((t) => (t.id === tabId ? { ...t, preview: false } : t)),
          selectedTabId,
        })),
      });
    },
    placeTab(placement) {
      groupsSub.set(applyTabPlacement(groupsSub.getSnapshot(), placement));
    },
    setActiveGroup(groupId) {
      const cur = groupsSub.getSnapshot();
      if (cur.activeGroupId !== groupId) groupsSub.set({ ...cur, activeGroupId: groupId });
    },
  };

  const lspStatus = createSubscribable<LspServerStatus>({
    state: "ready",
    label: "TypeScript",
    errorCount: 1,
    warningCount: 0,
  });

  const lsp: LspHostAdapter = {
    status: lspStatus,
    pathToUri: (p) => `file:///workspace/${p}`,
    uriToPath: (u) => (u.startsWith("file:///workspace/") ? u.slice("file:///workspace/".length) : null),
    openLocation(loc, focus) {
      groups.openDocument(loc.path, { line: loc.line, column: loc.column, focus });
      return true;
    },
  };

  const mentionItems: readonly ComposerMentionItem[] = [
    { id: "app", path: "src/App.tsx", label: "App.tsx", detail: "src/App.tsx" },
    { id: "styles", path: "src/styles.css", label: "styles.css", detail: "src/styles.css" },
    { id: "pkg", path: "package.json", label: "package.json", detail: "package.json" },
    { id: "claude", path: "CLAUDE.md", label: "CLAUDE.md", detail: "CLAUDE.md" },
    { id: "comma", path: "src/a,b.ts", label: "a,b.ts", detail: "src/a,b.ts" },
    {
      id: "bracket",
      path: "docs/closing ] bracket.md",
      label: "closing ] bracket.md",
      detail: "docs/closing ] bracket.md",
    },
  ];

  const slashCommands: readonly ComposerSlashCommand[] = [
    { id: "fix", name: "fix", description: "Fix TypeScript diagnostics", insertText: "Fix diagnostics in " },
    { id: "explain", name: "explain", description: "Explain active selection", insertText: "Explain " },
    { id: "test", name: "test", description: "Write unit tests", insertText: "Add tests for " },
  ];

  return {
    documents,
    groups,
    lsp,
    mentionItems,
    slashCommands,
    failNextSave() {
      rejectSave = true;
    },
    setLoadsPaused(paused) {
      if (paused) {
        if (loadBarrier) return;
        loadBarrier = new Promise((resolve) => {
          releaseLoad = resolve;
        });
        return;
      }
      releaseLoad?.();
      loadBarrier = undefined;
      releaseLoad = undefined;
    },
    setDiskText,
    splitActiveRight() {
      const cur = groupsSub.getSnapshot();
      const targetTab =
        cur.root.kind === "group" ? (cur.root.tabs[1]?.id ?? cur.root.tabs[0]?.id) : "src/styles.css";
      if (!targetTab) return;
      groups.placeTab({
        tabId: targetTab,
        mode: "copy",
        target: { kind: "edge", groupId: cur.activeGroupId, edge: "right" },
      });
    },
    openLargeFile() {
      groups.openDocument("logs/large.log", {
        focus: { shouldFocusEditor: false, origin: "programmatic" },
      });
    },
    triggerConflict(documentId) {
      const diskText = "// Updated externally on disk\nexport const fromDisk = true;\n";
      setDiskText(documentId, diskText);
      conflictCell(documentId).set({
        documentId,
        path: documentId,
        diskText,
        diskRevision: String(revision),
      });
    },
  };
}
