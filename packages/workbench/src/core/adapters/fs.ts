import type { FileTreeSourceAdapter, TreeOperationId } from "../portable-fs.js";
import type { Subscribable } from "../subscribable.js";

export {
  type DirEntry,
  type DirectoryLoadState,
  type EntryKind,
  type FileTreeGitState,
  type FileTreeSourceAdapter,
  type GitStatusCode,
  type IndexedTreeDelta,
  type IndexedTreePatch,
  type IndexedTreeSnapshot,
  type LazyInvalidationEvent,
  type LazyInvalidationOperation,
  type OptimisticTreeMutation,
  type TreeOperationId,
} from "../portable-fs.js";

export interface FileUploadItem {
  readonly path: string;
  readonly data?: Blob;
}

export interface FileUploadResult {
  readonly written: readonly string[];
  readonly skipped: number;
}

export interface TreeEditOptions {
  /** Echo on matching indexed patches or lazy invalidations to acknowledge committed items. */
  readonly operationId: TreeOperationId;
  /** Stop before the next item if cancellation is observed after a partial commit. */
  readonly signal?: AbortSignal;
}

export interface TreeMoveTarget {
  readonly from: string;
  readonly to: string;
}

export interface TreeDeleteTarget {
  readonly path: string;
  readonly identity: string;
}

/** A failed batch commits exactly the prefix before the first failed item. */
export type TreeEditResult =
  | { readonly status: "completed" }
  | { readonly status: "stopped"; readonly count: number }
  | { readonly status: "failed"; readonly count: number; readonly error: unknown };

export type FileSystemAdapter = FileTreeSourceAdapter & {
  readonly workspaceId: string;
  readonly writable: Subscribable<boolean>;

  readText(path: string): Promise<string | undefined>;
  size?(path: string): Promise<number | undefined>;

  /** Publish the ordered edit confirmation before resolving, including when indexed updates use a snapshot. */
  createFile(path: string, content?: string | Uint8Array, options?: TreeEditOptions): Promise<void>;
  createDirectory(path: string, options?: TreeEditOptions): Promise<void>;
  /** Check destination collisions, honor cancellation between items, and publish the committed prefix once. */
  move(moves: readonly TreeMoveTarget[], options?: TreeEditOptions): Promise<TreeEditResult>;
  remove(path: string, options?: TreeEditOptions): Promise<void>;
  /** Allows tree deletion using authoritative identities, including for unloaded entries. */
  readonly checkedDelete?: {
    /** Identities survive new listings and snapshots, and change when a path is replaced. */
    getIdentities(paths: readonly string[]): Promise<ReadonlyMap<string, string>>;
    /** Compare identity and delete atomically, honor cancellation between targets, and publish once. */
    remove(targets: readonly TreeDeleteTarget[], options: TreeEditOptions): Promise<TreeEditResult>;
  };
  duplicate?(from: string, to: string): Promise<void>;
  upload?(dirPath: string, items: readonly FileUploadItem[]): Promise<FileUploadResult>;
  prefetch?(path: string): void;
};
