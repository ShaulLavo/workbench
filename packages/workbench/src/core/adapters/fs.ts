import type { FileTreeSourceAdapter, TreeOperationId } from "../portable-fs.js";
import type { Subscribable } from "../subscribable.js";

export {
  type DirEntry,
  type DirectoryLoadState,
  type EntryKind,
  type FileTreeGitState,
  type FileTreeSourceAdapter,
  type GitStatusCode,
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
  /** Echo on matching indexed patches to avoid projecting the same edit twice. */
  readonly operationId: TreeOperationId;
}

export interface FileSystemAdapter extends FileTreeSourceAdapter {
  readonly workspaceId: string;
  readonly writable: Subscribable<boolean>;

  readText(path: string): Promise<string | undefined>;
  size?(path: string): Promise<number | undefined>;

  /** Publish indexed changes or lazy invalidation before resolving a successful edit. */
  createFile(path: string, content?: string | Uint8Array, options?: TreeEditOptions): Promise<void>;
  createDirectory(path: string, options?: TreeEditOptions): Promise<void>;
  /** Reject an existing destination when moving an entry from the tree. */
  move(from: string, to: string, options?: TreeEditOptions): Promise<void>;
  remove(path: string, options?: TreeEditOptions): Promise<void>;
  /** Optional entry identity check for safe retries, including same-path replacements. */
  readonly checkedDelete?: {
    getIdentities(paths: readonly string[]): Promise<ReadonlyMap<string, string>>;
    remove(path: string, identity: string, options: TreeEditOptions): Promise<"removed" | "changed">;
  };
  duplicate?(from: string, to: string): Promise<void>;
  upload?(dirPath: string, items: readonly FileUploadItem[]): Promise<FileUploadResult>;
  prefetch?(path: string): void;
}
