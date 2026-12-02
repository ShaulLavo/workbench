import type {
  DirectoryLoadState,
  FileTreeSourceAdapter,
  IndexedTreeSnapshot,
  IndexedTreePatch,
  LazyInvalidationEvent,
  LazyInvalidationOperation,
} from "../core/portable-fs.js";
import { createPathRebaser, normalizeLazyOperations } from "./index-store.js";
import type { FileTreeModel } from "./tree-model.js";
import { ancestorsOf, isTreePath, normalizeTreePath, parentOf } from "./paths.js";

function applyOpsToFilterPaths(
  paths: readonly string[],
  ops: readonly LazyInvalidationOperation[],
): string[] {
  if (ops.length === 0) return paths.slice();
  const next: string[] = [];
  const seen = new Set<string>();
  const rebase = createPathRebaser(ops);
  for (const rawPath of paths) {
    const isExplicitDir = rawPath.endsWith("/");
    const normalized = normalizeTreePath(rawPath);
    if (!normalized) continue;
    const rebased = rebase(normalized);
    if (!rebased || seen.has(rebased)) continue;
    seen.add(rebased);
    next.push(isExplicitDir ? `${rebased}/` : rebased);
  }
  return next;
}

export interface BoundFileTreeAdapter {
  /** Ensures a lazy directory is subscribed and loaded when expanded or retried. */
  ensureDirectoryLoaded(dirPath: string, options?: { readonly force?: boolean }): Promise<void>;
  /** True when a lazy directory was invalidated while collapsed and has not been reloaded yet. */
  isDirectoryStale(dirPath: string): boolean;
  /** Retries an indexed snapshot resync. */
  requestResync(): Promise<void>;
  /** Releases source subscriptions after the last view and pending edit are gone. */
  dispose(): void;
}

interface SharedBinding {
  readonly adapter: FileTreeSourceAdapter;
  readonly workspaceId: string | undefined;
  readonly binding: BoundFileTreeAdapter;
  references: number;
  stopWaitingForEdits?: () => void;
}

interface LazyDirectory {
  readonly getState: () => DirectoryLoadState;
  unsubscribe: () => void;
  applied?: DirectoryLoadState;
  hasLoaded: boolean;
  generation: number;
  publication: number;
  requested: boolean;
  runningGeneration?: number;
  inFlight?: Promise<void>;
}

const bindings = new WeakMap<FileTreeModel, SharedBinding>();

function closeBinding(model: FileTreeModel, owner: SharedBinding): void {
  bindings.delete(model);
  owner.stopWaitingForEdits?.();
  owner.binding.dispose();
}

function releaseBinding(model: FileTreeModel, owner: SharedBinding): void {
  if (owner.references > 0 || bindings.get(model) !== owner) return;
  if (!model.index.hasPendingOptimistic) {
    closeBinding(model, owner);
    return;
  }
  owner.stopWaitingForEdits ??= model.subscribe(() => releaseBinding(model, owner));
}

export function retryFileTreeSource(model: FileTreeModel, directory: string): void {
  const owner = bindings.get(model);
  if (!owner) return;
  if (owner.adapter.indexed) {
    void owner.binding.requestResync();
    return;
  }
  void owner.binding.ensureDirectoryLoaded(directory, { force: true });
}

/** Binds and shares source subscriptions across views of the same model and workspace. */
export function bindFileSystemAdapter(
  model: FileTreeModel,
  adapter: FileTreeSourceAdapter,
): BoundFileTreeAdapter {
  let current = bindings.get(model);
  if (!current || current.adapter !== adapter || current.workspaceId !== adapter.workspaceId) {
    if (current) closeBinding(model, current);
    model.connectSource(adapter);
    current = {
      adapter,
      workspaceId: adapter.workspaceId,
      binding: connectAdapter(model, adapter),
      references: 0,
    };
    bindings.set(model, current);
  }
  const owner = current;
  owner.references += 1;
  owner.stopWaitingForEdits?.();
  owner.stopWaitingForEdits = undefined;
  let released = false;
  return {
    ...owner.binding,
    dispose() {
      if (released) return;
      released = true;
      owner.references -= 1;
      releaseBinding(model, owner);
    },
  };
}

function connectAdapter(model: FileTreeModel, adapter: FileTreeSourceAdapter): BoundFileTreeAdapter {
  const cleanups: (() => void)[] = [];
  const lazyDirs = new Map<string, LazyDirectory>();
  const staleDirs = new Set<string>();
  let handlingInvalidation = false;
  let syncingExpanded = false;
  let syncQueued = false;
  let wasFiltering = false;
  let filterListGen = 0;
  let cachedFilterPaths: readonly string[] | undefined;
  let disposed = false;

  function setFilterPaths(paths: readonly string[] | undefined): void {
    cachedFilterPaths = paths;
    model.setFilterPaths(paths);
  }

  if (adapter.git) {
    model.setGitState(adapter.git.getSnapshot());
    cleanups.push(
      adapter.git.subscribe(() => {
        if (!disposed) model.setGitState(adapter.git?.getSnapshot());
      }),
    );
  }

  function applyIndexedSnapshot(snapshot: IndexedTreeSnapshot | undefined): void {
    if (disposed || !snapshot) return;
    model.replaceSnapshot(snapshot);
  }

  function requestResync(): Promise<void> {
    return disposed ? Promise.resolve() : model.requestIndexedResync(adapter);
  }

  function applyIndexedPatch(patch: IndexedTreePatch): void {
    if (disposed || model.applyPatch(patch).status !== "resync-required") return;
    void model.requestIndexedResync(adapter, patch.nextRevision);
  }

  if (adapter.indexed) {
    const indexed = adapter.indexed;
    applyIndexedSnapshot(indexed.snapshot.getSnapshot());
    cleanups.push(indexed.snapshot.subscribe(() => applyIndexedSnapshot(indexed.snapshot.getSnapshot())));
    cleanups.push(indexed.subscribePatches(applyIndexedPatch));
  }

  function isDirectoryConfirmedAbsent(dirPath: string): boolean {
    const chain = ancestorsOf(dirPath).concat([dirPath]);
    for (const seg of chain) {
      if (!seg) continue;
      const parent = parentOf(seg);
      if (staleDirs.has(parent)) return false;
      if (model.index.getDirectoryLoadState(parent).status !== "loaded") return false;
      if (model.index.getConfirmedKind(seg) !== "directory") return true;
    }
    return false;
  }

  function pruneRetiredLazySubscriptions(parentDir: string): void {
    const prefix = parentDir === "" ? "" : `${parentDir}/`;
    for (const [subDir, slot] of lazyDirs) {
      if (subDir === "" || subDir === parentDir || !subDir.startsWith(prefix)) continue;
      if (!isDirectoryConfirmedAbsent(subDir)) continue;
      slot.unsubscribe();
      lazyDirs.delete(subDir);
      staleDirs.delete(subDir);
    }
    for (const staleDir of staleDirs) {
      if (staleDir === "" || staleDir === parentDir || !staleDir.startsWith(prefix)) continue;
      if (isDirectoryConfirmedAbsent(staleDir)) staleDirs.delete(staleDir);
    }
  }

  function publishLazyState(dir: string, slot: LazyDirectory, state: DirectoryLoadState): void {
    if (disposed || lazyDirs.get(dir) !== slot || slot.applied === state) return;
    slot.applied = state;
    if (state.status === "loaded") slot.hasLoaded = true;
    else if (state.status === "error") slot.hasLoaded = false;
    model.index.setLazyDirectoryState(dir, state);
    if (state.status === "loaded") pruneRetiredLazySubscriptions(dir);
    model.notifyIndexChange();
  }

  function subscribeLazyDir(dir: string, lazy: NonNullable<FileTreeSourceAdapter["lazy"]>): LazyDirectory {
    const existing = lazyDirs.get(dir);
    if (existing) return existing;
    const state = lazy.getDirectoryState(dir);
    const slot: LazyDirectory = {
      getState: () => state.getSnapshot(),
      unsubscribe: () => {},
      hasLoaded: state.getSnapshot().status === "loaded",
      generation: 0,
      publication: 0,
      requested: false,
    };
    lazyDirs.set(dir, slot);
    slot.unsubscribe = state.subscribe(() => {
      slot.publication += 1;
      if (!slot.inFlight && !staleDirs.has(dir)) publishLazyState(dir, slot, slot.getState());
    });
    if (!staleDirs.has(dir)) publishLazyState(dir, slot, slot.getState());
    return slot;
  }

  function markDirectoryStale(dir: string): void {
    const slot = lazyDirs.get(dir);
    staleDirs.add(dir);
    if (!slot) return;
    slot.generation += 1;
    slot.applied = undefined;
  }

  async function loadLazyDirectory(
    lazy: NonNullable<FileTreeSourceAdapter["lazy"]>,
    dir: string,
    slot: LazyDirectory,
    force: boolean,
  ): Promise<void> {
    const generation = slot.generation;
    const publication = slot.publication;
    const before = slot.getState();
    slot.runningGeneration = generation;
    // Keep existing loaded rows visible during background invalidation reloads so the tree does not
    // flash to a single loading row and collapse scrollHeight/scrollTop to 0.
    if (!slot.hasLoaded) {
      publishLazyState(dir, slot, { status: "loading" });
    }
    let next: DirectoryLoadState;
    try {
      await lazy.loadDirectory(dir, force ? { force: true } : undefined);
      next = slot.getState();
      if (next.status === "idle" || next.status === "loading") {
        throw new Error("The directory did not finish loading");
      }
      if (
        staleDirs.has(dir) &&
        next.status === "loaded" &&
        next === before &&
        slot.publication === publication
      ) {
        throw new Error("The directory did not publish an updated listing");
      }
    } catch (error) {
      next = {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      };
    }
    if (disposed || lazyDirs.get(dir) !== slot) return;
    if (generation !== slot.generation) {
      slot.requested ||= (dir === "" || model.isExpanded(dir)) && !hasStaleAncestor(dir);
      return;
    }
    if (next.status === "loaded") {
      staleDirs.delete(dir);
    }
    publishLazyState(dir, slot, next);
  }

  async function runLazyLoads(
    lazy: NonNullable<FileTreeSourceAdapter["lazy"]>,
    dir: string,
    slot: LazyDirectory,
    force: boolean,
  ): Promise<void> {
    while (slot.requested && !disposed && lazyDirs.get(dir) === slot) {
      if (dir !== "" && hasStaleAncestor(dir)) {
        slot.requested = false;
        return;
      }
      slot.requested = false;
      await loadLazyDirectory(lazy, dir, slot, force || staleDirs.has(dir));
    }
  }

  async function waitForStaleAncestors(dir: string): Promise<boolean> {
    const chain = [""].concat(ancestorsOf(dir));
    for (const anc of chain) {
      if (disposed) return false;
      if (anc !== "" && model.index.getConfirmedKind(anc) !== "directory") return false;
      if (!staleDirs.has(anc)) continue;
      await ensureDirectoryLoaded(anc, { force: true });
      if (disposed || staleDirs.has(anc)) return false;
    }
    return model.index.getConfirmedKind(dir) === "directory";
  }

  function ensureDirectoryLoaded(dirPath: string, options?: { readonly force?: boolean }): Promise<void> {
    const lazy = adapter.lazy;
    const dir = normalizeTreePath(dirPath);
    if (!lazy || disposed || !isTreePath(dir)) return Promise.resolve();
    if (dir !== "" && hasStaleAncestor(dir)) {
      return waitForStaleAncestors(dir).then((survives) =>
        survives ? ensureDirectoryLoaded(dir, options) : undefined,
      );
    }
    const slot = subscribeLazyDir(dir, lazy);
    if (slot.inFlight) {
      if (slot.generation !== slot.runningGeneration) slot.requested = true;
      return slot.inFlight;
    }
    if (!options?.force && !staleDirs.has(dir) && slot.getState().status !== "idle") return Promise.resolve();

    const request = Promise.withResolvers<void>();
    slot.inFlight = request.promise;
    slot.requested = true;
    void runLazyLoads(lazy, dir, slot, Boolean(options?.force)).finally(() => {
      if (slot.inFlight === request.promise) {
        slot.inFlight = undefined;
        slot.runningGeneration = undefined;
      }
      request.resolve();
      syncExpandedLazyDirectories();
    });
    return request.promise;
  }

  function refreshFilterFiles(options?: { readonly clearOnError?: boolean }): void {
    if (disposed || !adapter.lazy) return;
    const isFiltering = model.getSnapshot().filter.trim().length > 0;
    if (!isFiltering) {
      filterListGen += 1;
      setFilterPaths(undefined);
      return;
    }
    const gen = ++filterListGen;
    void adapter
      .listFiles()
      .then((paths) => {
        if (disposed || gen !== filterListGen) return;
        if (model.getSnapshot().filter.trim().length === 0) return;
        setFilterPaths(paths);
      })
      .catch(() => {
        if (disposed || gen !== filterListGen) return;
        if (options?.clearOnError) setFilterPaths(undefined);
      });
  }

  function syncLazyFilterSubscription(): void {
    if (disposed) return;
    const isFiltering = model.getSnapshot().filter.trim().length > 0;
    if (isFiltering === wasFiltering) return;
    wasFiltering = isFiltering;
    refreshFilterFiles();
  }

  function syncExpandedLazyDirectories(): void {
    if (disposed || handlingInvalidation) return;
    if (syncingExpanded) {
      if (!syncQueued) {
        syncQueued = true;
        queueMicrotask(() => {
          syncQueued = false;
          syncExpandedLazyDirectories();
        });
      }
      return;
    }
    syncingExpanded = true;
    try {
      syncLazyFilterSubscription();
      loadExpandedDirectories();
    } finally {
      syncingExpanded = false;
    }
  }

  function hasStaleAncestor(dir: string): boolean {
    if (staleDirs.has("")) return true;
    for (const anc of ancestorsOf(dir)) {
      if (staleDirs.has(anc)) return true;
    }
    return false;
  }

  function loadExpandedDirectories(): void {
    for (const dir of model.getSnapshot().expanded) {
      const normalized = normalizeTreePath(dir);
      if (!normalized || model.index.getConfirmedKind(normalized) !== "directory") continue;
      if (hasStaleAncestor(normalized)) continue;
      const slot = lazyDirs.get(normalized);
      if (!slot || (staleDirs.has(normalized) && !slot.applied && !slot.inFlight)) {
        void ensureDirectoryLoaded(normalized);
      }
    }
  }

  function invalidatedDirectories(event: LazyInvalidationEvent): readonly string[] {
    if (event.reset) {
      return Array.from(
        new Set([""].concat(Array.from(lazyDirs.keys()), Array.from(model.getSnapshot().expanded))),
      );
    }
    return event.directories.map(normalizeTreePath);
  }

  function reloadInvalidatedLazyDirs(event: LazyInvalidationEvent, dirs: readonly string[]): void {
    if (event.reset) {
      void ensureDirectoryLoaded("", { force: true });
      return;
    }
    const expanded = model.getSnapshot().expanded;
    for (const dir of dirs) {
      if (dir === "" || expanded.has(dir)) void ensureDirectoryLoaded(dir, { force: true });
    }
  }

  function filterPathsForInvalidation(
    event: LazyInvalidationEvent,
    ops: readonly LazyInvalidationOperation[],
    wasActiveFilter: boolean,
  ): readonly string[] | undefined {
    if (!wasActiveFilter || event.reset || !cachedFilterPaths) return undefined;
    return ops.length > 0 ? applyOpsToFilterPaths(cachedFilterPaths, ops) : cachedFilterPaths;
  }

  function retireChangedDirectories(ops: readonly LazyInvalidationOperation[]): void {
    if (ops.length === 0) return;
    const rebase = createPathRebaser(ops);
    for (const [dir, slot] of lazyDirs) {
      if (rebase(dir) === dir) continue;
      slot.unsubscribe();
      lazyDirs.delete(dir);
      staleDirs.delete(dir);
    }
  }

  function handleLazyInvalidation(event: LazyInvalidationEvent): void {
    if (disposed) return;
    const wasActiveFilter = model.getSnapshot().filter.trim().length > 0;
    const operations = normalizeLazyOperations(event.operations);
    const dirs = invalidatedDirectories(event);
    retireChangedDirectories(operations);
    for (const dir of dirs) markDirectoryStale(dir);
    handlingInvalidation = true;
    try {
      filterListGen += 1;
      cachedFilterPaths = filterPathsForInvalidation(event, operations, wasActiveFilter);
      model.applyLazyInvalidation({ ...event, operations }, cachedFilterPaths);
      reloadInvalidatedLazyDirs(event, dirs);
    } finally {
      handlingInvalidation = false;
    }
    syncExpandedLazyDirectories();
    if (model.getSnapshot().filter.trim().length > 0) {
      refreshFilterFiles({ clearOnError: true });
    }
  }

  if (adapter.lazy) {
    const lazy = adapter.lazy;
    cleanups.push(model.subscribe(syncExpandedLazyDirectories));
    cleanups.push(lazy.subscribeInvalidation(handleLazyInvalidation));
    void ensureDirectoryLoaded("");
    syncExpandedLazyDirectories();
  }

  return {
    ensureDirectoryLoaded,
    requestResync,
    isDirectoryStale(dirPath) {
      return staleDirs.has(normalizeTreePath(dirPath));
    },
    dispose() {
      disposed = true;
      filterListGen += 1;
      setFilterPaths(undefined);
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
      for (const slot of lazyDirs.values()) slot.unsubscribe();
      lazyDirs.clear();
      staleDirs.clear();
    },
  };
}
