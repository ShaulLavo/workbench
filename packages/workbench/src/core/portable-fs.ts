import type { Subscribable } from "./subscribable.js";

export type EntryKind = "file" | "directory";

export interface DirEntry {
  readonly name: string;
  readonly kind: EntryKind;
}

export type DirectoryLoadState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly entries: readonly DirEntry[] }
  | { readonly status: "error"; readonly message: string; readonly retryable: boolean };

export type GitStatusCode =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "untracked"
  | "ignored"
  | "conflict";

export interface FileTreeGitState {
  readonly statusByPath: ReadonlyMap<string, GitStatusCode>;
  readonly directoriesWithChanges: ReadonlySet<string>;
  readonly ignoredDirectories: ReadonlySet<string>;
}

/** Confirmed indexed snapshot for indexed file trees. Preserves empty directories. */
export interface IndexedTreeSnapshot {
  readonly revision: number;
  readonly entries: readonly { readonly path: string; readonly kind: EntryKind }[];
  readonly loadedDirectoryPaths: ReadonlySet<string>;
  /** A contiguous suffix of committed changes when this snapshot replaces unseen patches. */
  readonly changes?: readonly IndexedTreeDelta[];
}

/** Identifies one tree edit batch across a view remount and adapter publication. */
export type TreeOperationId = string;

export type OptimisticTreeMutation =
  | { readonly kind: "create"; readonly path: string; readonly entryKind: EntryKind }
  | {
      readonly kind: "move";
      readonly moves: readonly {
        readonly from: string;
        readonly to: string;
        readonly entryKind: EntryKind;
      }[];
    }
  | {
      readonly kind: "duplicate";
      readonly from: string;
      readonly to: string;
      readonly entryKind: EntryKind;
    }
  | { readonly kind: "delete"; readonly path: string };

/** An ordered commit advances the indexed source and identifies matching optimistic edits. */
export type IndexedTreeDelta = (
  | OptimisticTreeMutation
  | { readonly kind: "batch"; readonly mutations: readonly OptimisticTreeMutation[] }
) & {
  readonly baseRevision: number;
  readonly nextRevision: number;
  readonly operationId?: TreeOperationId;
};

export type IndexedTreePatch = IndexedTreeDelta | { readonly kind: "reset"; readonly nextRevision: number };

export type LazyInvalidationOperation =
  | { readonly kind: "move"; readonly from: string; readonly to: string }
  | { readonly kind: "remove"; readonly path: string };

export interface LazyInvalidationEvent {
  readonly directories: readonly string[];
  readonly reset: boolean;
  /** Move and remove operations in the order they committed. */
  readonly operations: readonly LazyInvalidationOperation[];
  /** Echo the edit's ID for committed operations from that edit. External changes omit it. */
  readonly operationId?: TreeOperationId;
}

interface TreeSourceBase {
  readonly workspaceId?: string;
  readonly git?: Subscribable<FileTreeGitState>;
  listFiles(): Promise<readonly string[]>;
}

interface LazyTreeSource {
  getDirectoryState(dirPath: string): Subscribable<DirectoryLoadState>;
  /** Publish the completed load state before resolving, including a fresh listing for a stale directory. */
  loadDirectory(dirPath: string, options?: { readonly force?: boolean }): Promise<void>;
  subscribeInvalidation(listener: (event: LazyInvalidationEvent) => void): () => void;
}

interface IndexedTreeSource {
  readonly snapshot: Subscribable<IndexedTreeSnapshot | undefined>;
  subscribePatches(listener: (patch: IndexedTreePatch) => void): () => void;
  requestResync(): Promise<void>;
}

/** Portable filesystem source with one authoritative tree publication mode. */
export type FileTreeSourceAdapter = TreeSourceBase &
  (
    | { readonly lazy: LazyTreeSource; readonly indexed?: never }
    | { readonly indexed: IndexedTreeSource; readonly lazy?: never }
    | { readonly lazy?: never; readonly indexed?: never }
  );
