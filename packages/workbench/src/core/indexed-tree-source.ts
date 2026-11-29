import type { TreeEditOptions, TreeEditResult } from "./adapters/fs.js";
import type {
  IndexedTreeDelta,
  IndexedTreePatch,
  IndexedTreeSnapshot,
  OptimisticTreeMutation,
} from "./portable-fs.js";

/** Publishes ordered transactions from an in-memory indexed workspace. */
export function createIndexedTreeSource(
  buildSnapshot: (revision: number) => IndexedTreeSnapshot,
  options?: { readonly delayed?: boolean },
) {
  let available = !options?.delayed;
  let revision = available ? 1 : 0;
  let snapshot: IndexedTreeSnapshot | undefined;
  const snapshotListeners = new Set<() => void>();
  const patchListeners = new Set<(patch: IndexedTreePatch) => void>();

  function notifySnapshot(next: IndexedTreeSnapshot): void {
    available = true;
    snapshot = next;
    for (const listener of snapshotListeners) listener();
  }

  function publishSnapshot(): void {
    if (!available) revision += 1;
    const next = buildSnapshot(revision);
    const changes = snapshot?.changes;
    notifySnapshot(changes ? { ...next, changes } : next);
  }

  function publishEdits(mutations: readonly OptimisticTreeMutation[], edit?: TreeEditOptions): void {
    if (mutations.length === 0) return;
    const patch: IndexedTreeDelta = {
      kind: "batch",
      baseRevision: revision,
      nextRevision: ++revision,
      operationId: edit?.operationId,
      mutations,
    };
    if (!available) {
      notifySnapshot({ ...buildSnapshot(revision), changes: [patch] });
      return;
    }
    snapshot = undefined;
    for (const listener of patchListeners) listener(patch);
  }

  function commit<T>(
    targets: readonly T[],
    apply: (target: T) => OptimisticTreeMutation,
    edit?: TreeEditOptions,
  ): TreeEditResult {
    const mutations: OptimisticTreeMutation[] = [];
    let count = 0;
    let result: TreeEditResult = { status: "completed" };
    try {
      for (const target of targets) {
        if (edit?.signal?.aborted) break;
        mutations.push(apply(target));
        count += 1;
      }
      if (count < targets.length) result = { status: "stopped", count };
    } catch (error) {
      result = { status: "failed", count, error };
    }
    publishEdits(mutations, edit);
    return result;
  }

  return {
    indexed: {
      snapshot: {
        getSnapshot() {
          if (!available) return undefined;
          snapshot ??= buildSnapshot(revision);
          return snapshot;
        },
        subscribe(listener: () => void) {
          snapshotListeners.add(listener);
          return () => void snapshotListeners.delete(listener);
        },
      },
      subscribePatches(listener: (patch: IndexedTreePatch) => void) {
        patchListeners.add(listener);
        return () => void patchListeners.delete(listener);
      },
      async requestResync() {
        publishSnapshot();
      },
    },
    publishSnapshot,
    publishEdits,
    commit,
  };
}
