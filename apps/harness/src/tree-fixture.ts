import {
  createSubscribable,
  createIndexedTreeSource,
  type DirectoryLoadState,
  type EntryKind,
  type FileSystemAdapter,
  type FileTreeGitState,
  type IndexedTreeSnapshot,
  type OptimisticTreeMutation,
  type Subscribable,
} from "@shaulavo/workbench/core";
import { FileTreeModel, prepareFileTreeInput, type PreparedFileTreeInput } from "@shaulavo/workbench/tree";

export interface HarnessTreeBundle {
  readonly model: FileTreeModel;
  readonly adapter: FileSystemAdapter;
  readonly entryCountLabel: string;
}

const DEMO_PATHS: readonly string[] = [
  "src/features/editor/App.tsx",
  "src/features/editor/toolbar.tsx",
  "src/components/Button.tsx",
  "src/components/Panel.tsx",
  "src/components/Dialog.tsx",
  "src/styles.css",
  "src/App.test.tsx",
  "src/utils/format.ts",
  "src/utils/paths.ts",
  "docs/getting-started.md",
  "docs/architecture.md",
  "docs/shortcuts.md",
  "packages/core/index.ts",
  "packages/core/theme.ts",
  "packages/ui/shell.tsx",
  "packages/ui/dialog.tsx",
  "packages/tokens/tokens.css",
  "node_modules/example-pkg/index.js",
  "CLAUDE.md",
  "README.md",
  "LICENSE",
  "package.json",
  "tsconfig.json",
  "vite.config.ts",
  ".gitignore",
];

const DEMO_GIT: FileTreeGitState = {
  statusByPath: new Map([
    ["src/features/editor/App.tsx", "modified"],
    ["CLAUDE.md", "added"],
    ["docs/getting-started.md", "untracked"],
  ]),
  directoriesWithChanges: new Set(["src", "src/features", "src/features/editor", "docs"]),
  ignoredDirectories: new Set(["node_modules"]),
};

export function createIndexedFixture(
  workspaceId: string,
  paths: readonly string[],
  options?: {
    readonly delayed?: boolean;
    readonly git?: FileTreeGitState;
    readonly refreshDeleteSnapshot?: boolean;
    readonly beforeSnapshot?: () => void;
    readonly beforeRemove?: (path: string, recreate: (path: string) => void) => void;
  },
) {
  let sequence = 0;
  const entries = new Map(
    Array.from(
      prepareFileTreeInput(paths).kindByPath,
      ([path, kind]) => [path, { kind, identity: String(++sequence) }] as const,
    ),
  );
  const buildSnapshot = (revision: number): IndexedTreeSnapshot => {
    options?.beforeSnapshot?.();
    return {
      revision,
      entries: Array.from(entries, ([path, { kind }]) => ({ path, kind })),
      loadedDirectoryPaths: new Set(
        [""].concat(Array.from(entries).flatMap(([path, { kind }]) => (kind === "directory" ? [path] : []))),
      ),
    };
  };

  const source = createIndexedTreeSource(buildSnapshot, options);

  function create(path: string, kind: EntryKind): OptimisticTreeMutation {
    if (entries.has(path)) throw new Error(`${path} already exists`);
    entries.set(path, { kind, identity: String(++sequence) });
    return { kind: "create", path, entryKind: kind };
  }

  function remove(path: string): OptimisticTreeMutation {
    if (entries.get(path)?.kind === "directory") {
      removeDescendants(path);
    }
    entries.delete(path);
    return { kind: "delete", path };
  }

  function removeDescendants(directoryPath: string): void {
    for (const existing of entries.keys()) {
      if (existing.startsWith(`${directoryPath}/`)) entries.delete(existing);
    }
  }

  function move(from: string, to: string): OptimisticTreeMutation {
    const source = entries.get(from);
    if (!source || entries.has(to)) throw new Error(`Cannot move ${from} to ${to}`);
    for (const [path, entry] of Array.from(entries)) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      entries.delete(path);
      entries.set(to + path.slice(from.length), entry);
    }
    return { kind: "move", moves: [{ from, to, entryKind: source.kind }] };
  }

  const adapter: FileSystemAdapter = {
    workspaceId,
    writable: createSubscribable(true),
    git: options?.git ? createSubscribable(options.git) : undefined,
    indexed: source.indexed,
    async listFiles() {
      return Array.from(entries.keys());
    },
    async readText(path) {
      return entries.has(path) ? `// ${path}\nexport const ok = true;\n` : undefined;
    },
    async createFile(path, _content, edit) {
      source.publishEdits([create(path, "file")], edit);
    },
    async createDirectory(path, edit) {
      source.publishEdits([create(path, "directory")], edit);
    },
    async move(moves, edit) {
      return source.commit(moves, ({ from, to }) => move(from, to), edit);
    },
    async remove(path, edit) {
      source.publishEdits([remove(path)], edit);
    },
    checkedDelete: {
      async getIdentities(paths) {
        return new Map(
          paths.flatMap((path): [string, string][] => {
            const entry = entries.get(path);
            return entry ? [[path, entry.identity]] : [];
          }),
        );
      },
      async remove(targets, edit) {
        const replacements: OptimisticTreeMutation[] = [];
        const recreate = (path: string): void => {
          if (entries.has(path)) replacements.push(remove(path));
          replacements.push(create(path, "file"));
        };
        const result = source.commit(
          targets,
          ({ path, identity }) => {
            options?.beforeRemove?.(path, recreate);
            if (entries.get(path)?.identity !== identity) {
              throw new Error(`${path} changed since it was selected for deletion`);
            }
            return remove(path);
          },
          edit,
        );
        source.publishEdits(replacements);
        if (options?.refreshDeleteSnapshot) source.publishSnapshot();
        return result;
      },
    },
  };
  return { adapter, publish: source.publishSnapshot };
}

/** Interactive indexed workspace fixture with compact chains, git badges, and mutations. */
export function createDemoIndexedTree(): HarnessTreeBundle {
  const { adapter } = createIndexedFixture("harness-demo", DEMO_PATHS, { git: DEMO_GIT });
  const model = new FileTreeModel({
    initialExpanded: ["src", "src/features", "src/features/editor", "docs"],
  });
  return { model, adapter, entryCountLabel: "25 files" };
}

let cached50kPrepared: PreparedFileTreeInput | null = null;

function get50kPrepared(): PreparedFileTreeInput {
  if (cached50kPrepared) return cached50kPrepared;
  const paths: string[] = [];
  for (let i = 0; i < 50_000; i += 1) {
    const group = `pkg-${String(i % 250).padStart(3, "0")}`;
    const feature = `feature-${String(Math.floor(i / 250) % 40).padStart(2, "0")}`;
    const leaf =
      i % 11 === 0 ? `nested-${String(i).padStart(5, "0")}/` : `file-${String(i).padStart(5, "0")}.ts`;
    paths.push(`packages/${group}/src/${feature}/${leaf}`);
  }
  cached50kPrepared = prepareFileTreeInput(paths, { revision: 1 });
  return cached50kPrepared;
}

const READ_ONLY_FS_OPS: Pick<
  FileSystemAdapter,
  "listFiles" | "readText" | "createFile" | "createDirectory" | "move" | "remove"
> = {
  listFiles: async () => [],
  readText: async (path) => `// ${path}\n`,
  createFile: async () => {},
  createDirectory: async () => {},
  move: async () => ({ status: "completed" }),
  remove: async () => {},
};

/** 50,000-path prepared tree fixture verifying smooth windowing and sticky ancestor headers. */
export function create50kScaleTree(): HarnessTreeBundle {
  const prepared = get50kPrepared();
  const model = new FileTreeModel({
    preparedInput: prepared,
    initialExpanded: [
      "packages",
      "packages/pkg-000",
      "packages/pkg-000/src",
      "packages/pkg-000/src/feature-00",
      "packages/pkg-001",
      "packages/pkg-001/src",
    ],
  });
  const adapter: FileSystemAdapter = {
    workspaceId: "harness-50k",
    writable: createSubscribable(false),
    ...READ_ONLY_FS_OPS,
  };
  return { model, adapter, entryCountLabel: "50,000 files" };
}

/** Lazy per-directory fixture whose `remote-logs` folder fails once, then succeeds on Retry. */
export function createLazyDemoTree(): HarnessTreeBundle {
  const states = new Map<
    string,
    Subscribable<DirectoryLoadState> & { set(next: DirectoryLoadState): void }
  >();
  const getState = (dir: string) => {
    let sub = states.get(dir);
    if (!sub) {
      sub = createSubscribable<DirectoryLoadState>(
        dir === ""
          ? {
              status: "loaded",
              entries: [
                { name: "remote-logs", kind: "directory" },
                { name: "CLAUDE.md", kind: "file" },
                { name: "README.md", kind: "file" },
              ],
            }
          : { status: "idle" },
      );
      states.set(dir, sub);
    }
    return sub;
  };

  let remoteAttempts = 0;

  const adapter: FileSystemAdapter = {
    workspaceId: "harness-lazy",
    writable: createSubscribable(true),
    lazy: {
      getDirectoryState: (dir) => getState(dir),
      async loadDirectory(dir) {
        if (dir !== "remote-logs") return;
        remoteAttempts += 1;
        const sub = getState(dir);
        if (remoteAttempts === 1) {
          throw new Error("Connection timed out");
        }
        sub.set({
          status: "loaded",
          entries: [
            { name: "metrics.json", kind: "file" },
            { name: "server.log", kind: "file" },
          ],
        });
      },
      subscribeInvalidation: () => () => {},
    },
    ...READ_ONLY_FS_OPS,
  };

  const model = new FileTreeModel({ initialExpanded: ["remote-logs"] });
  return { model, adapter, entryCountLabel: "Lazy mode" };
}
