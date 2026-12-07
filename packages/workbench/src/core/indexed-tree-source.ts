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
  let unpublished: IndexedTreeDelta[] = [];
  let recovery: Promise<void> | undefined;
  const snapshotListeners = new Set<() => void>();
  const patchListeners = new Set<(patch: IndexedTreePatch) => void>();

  function notifySnapshot(next: IndexedTreeSnapshot): void {
    available = true;
    revision = next.revision;
    snapshot = next;
    unpublished = [];
    recovery = undefined;
    for (const listener of snapshotListeners) listener();
  }

  function buildPublicationSnapshot(): IndexedTreeSnapshot {
    const nextRevision = unpublished.at(-1)?.nextRevision ?? (available ? revision : 1);
    const next = buildSnapshot(nextRevision);
    const changes = unpublished.length > 0 ? unpublished : snapshot?.changes;
    return changes ? { ...next, changes } : next;
  }

  function publishSnapshot(): void {
    notifySnapshot(buildPublicationSnapshot());
  }

  function publishPatch(patch: IndexedTreePatch): void {
    for (const listener of patchListeners) listener(patch);
  }

  function publishEdits(mutations: readonly OptimisticTreeMutation[], edit?: TreeEditOptions): void {
    if (mutations.length === 0) return;
    const baseRevision = unpublished.at(-1)?.nextRevision ?? revision;
    const patch: IndexedTreeDelta = {
      kind: "batch",
      baseRevision,
      nextRevision: baseRevision + 1,
      operationId: edit?.operationId,
      mutations,
    };
    if (available) {
      revision = patch.nextRevision;
      snapshot = undefined;
      publishPatch(patch);
      return;
    }

    unpublished.push(patch);
    let next: IndexedTreeSnapshot;
    try {
      next = buildPublicationSnapshot();
    } catch {
      publishPatch({ kind: "reset", nextRevision: patch.nextRevision });
      return;
    }
    notifySnapshot(next);
  }

  function commit<T>(
    targets: readonly T[],
    apply: (target: T) => OptimisticTreeMutation,
    edit?: TreeEditOptions,
  ): TreeEditResult {
    const mutations: OptimisticTreeMutation[] = [];
    let count = 0;
    const applyAll = (): TreeEditResult => {
      for (const target of targets) {
        if (edit?.signal?.aborted) return { status: "stopped", count };
        mutations.push(apply(target));
        count += 1;
      }
      return { status: "completed" };
    };
    let result: TreeEditResult;
    try {
      result = applyAll();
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
      requestResync() {
        if (recovery) return recovery;
        const pending: Promise<void> = Promise.resolve().then(() => {
          if (recovery !== pending) return;
          try {
            publishSnapshot();
          } finally {
            if (recovery === pending) recovery = undefined;
          }
        });
        recovery = pending;
        return pending;
      },
    },
    publishSnapshot,
    publishEdits,
    commit,
  };
}
