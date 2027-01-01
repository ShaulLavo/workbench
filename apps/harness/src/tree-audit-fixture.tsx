import { DraftTextTree } from './draft-text-tree'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { useSubscribable } from '@shaulavo/workbench'
import {
  createIndexedTreeSource,
  createSubscribable,
  type DirectoryLoadState,
  type FileSystemAdapter,
  type IndexedTreePatch,
  type IndexedTreeSnapshot,
  type TreeEditResult,
  type TreeOperationId,
  type TreeEditOptions,
  type LazyInvalidationEvent,
} from '@shaulavo/workbench/core'
import { FileTreeModel, FileTreeView, prepareFileTreeInput } from '@shaulavo/workbench/tree'
import { NameFieldTree, ShadowNameFieldTree } from './name-field-fixture'
import { createIndexedFixture } from './tree-fixture'

const WORKSPACE_PATHS = ['dest/', 'shared.txt']

function WorkspaceTrees() {
  const [workspace] = useState(() => ({
    first: createIndexedFixture('tree-audit-first', WORKSPACE_PATHS.concat(['first.txt'])),
    second: createIndexedFixture('tree-audit-second', WORKSPACE_PATHS.concat(['second.txt']), {
      delayed: true,
    }),
    neighbor: createIndexedFixture('tree-audit-neighbor', WORKSPACE_PATHS),
    model: new FileTreeModel(),
  }))
  const [second, setSecond] = useState(false)

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateRows: 'auto minmax(0, 1fr) minmax(0, 1fr)',
        flex: 1,
        minHeight: 0,
      }}
    >
      <div>
        <button type='button' className='harness-btn' onClick={() => setSecond(true)}>
          Switch workspace
        </button>
        <button type='button' className='harness-btn' onClick={workspace.second.publish}>
          Load workspace
        </button>
      </div>
      <FileTreeView
        label='Active workspace'
        model={workspace.model}
        adapter={second ? workspace.second.adapter : workspace.first.adapter}
      />
      <FileTreeView label='Neighbor workspace' adapter={workspace.neighbor.adapter} />
    </div>
  )
}

function DeleteTree({ replaceTarget }: { readonly replaceTarget: boolean }) {
  const [fixture] = useState(() => {
    let failed = false
    return createIndexedFixture('tree-audit-delete', ['alpha.txt', 'beta.txt', 'gamma.txt'], {
      refreshDeleteSnapshot: true,
      beforeRemove(path, recreate) {
        if (replaceTarget && path === 'alpha.txt' && !failed) {
          failed = true
          recreate(path)
          return
        }
        if (path !== 'beta.txt' || failed) return
        failed = true
        recreate('alpha.txt')
        throw new Error('Beta is busy')
      },
    })
  })
  return <FileTreeView label='Delete workspace' adapter={fixture.adapter} />
}

function createLazyDeleteFixture() {
  const path = 'closed/needle.txt'
  const identifiers = new Map([[path, 'needle-id']])
  const root = createSubscribable<DirectoryLoadState>({
    status: 'loaded',
    entries: [{ kind: 'directory', name: 'closed' }],
  })
  const child = createSubscribable<DirectoryLoadState>({ status: 'idle' })
  const invalidations = new Set<(event: LazyInvalidationEvent) => void>()
  const adapter: FileSystemAdapter = {
    workspaceId: 'tree-audit-lazy-delete',
    writable: createSubscribable(true),
    listFiles: async () => ['closed/'].concat(Array.from(identifiers.keys())),
    readText: async (file) => (identifiers.has(file) ? 'needle' : undefined),
    createFile: async () => {},
    createDirectory: async () => {},
    move: async () => ({ status: 'completed' }),
    remove: async () => {},
    checkedDelete: {
      async getIdentities(paths) {
        return new Map(Array.from(identifiers).filter(([file]) => paths.includes(file)))
      },
      async remove(targets, edit) {
        const target = targets[0]
        if (!target || identifiers.get(target.path) !== target.identity) {
          return { status: 'failed', count: 0, error: new Error('Target changed') }
        }
        identifiers.delete(target.path)
        for (const listener of invalidations) {
          listener({
            directories: ['closed'],
            reset: false,
            operations: [{ kind: 'remove', path: target.path }],
            operationId: edit.operationId,
          })
        }
        return { status: 'completed' }
      },
    },
    lazy: {
      getDirectoryState: (dir) => (dir === '' ? root : child),
      async loadDirectory() {
        child.set({
          status: 'loaded',
          entries: identifiers.has(path) ? [{ kind: 'file', name: 'needle.txt' }] : [],
        })
      },
      subscribeInvalidation(listener) {
        invalidations.add(listener)
        return () => void invalidations.delete(listener)
      },
    },
  }
  return { adapter, child, model: new FileTreeModel() }
}

function LazyDeleteTree() {
  const [fixture] = useState(createLazyDeleteFixture)
  const [loadStatus, setLoadStatus] = useState('idle')
  useEffect(
    () => fixture.child.subscribe(() => setLoadStatus(fixture.child.getSnapshot().status)),
    [fixture],
  )
  return (
    <>
      <output data-testid='lazy-delete-directory-state'>{loadStatus}</output>
      <FileTreeView label='Lazy delete workspace' model={fixture.model} adapter={fixture.adapter} />
    </>
  )
}

function BulkDeleteTree() {
  const [fixture] = useState(() => ({
    ...createIndexedFixture(
      'tree-audit-bulk',
      Array.from({ length: 500 }, (_, index) => `item-${index}.txt`),
    ),
    model: new FileTreeModel(),
  }))
  const [projections, setProjections] = useState(0)
  const [confirmedCount, setConfirmedCount] = useState(500)
  useEffect(() => {
    const { model } = fixture
    let children = model.index.getChildren('')
    return model.subscribe(() => {
      const next = model.index.getChildren('')
      if (next === children) return
      children = next
      setProjections((count) => count + 1)
      setConfirmedCount(model.index.toConfirmedSnapshot().entries.length)
    })
  }, [fixture])
  return (
    <>
      <output data-testid='bulk-projections'>{projections}</output>
      <output data-testid='bulk-confirmed-entries'>{confirmedCount}</output>
      <FileTreeView label='Bulk delete workspace' model={fixture.model} adapter={fixture.adapter} />
    </>
  )
}

function ScaleTree() {
  const [model] = useState(
    () =>
      new FileTreeModel({
        paths: ['dest/'].concat(
          Array.from(
            { length: 50_000 },
            (_, index) => `file-${String(index).padStart(5, '0')}.txt`,
          ),
        ),
        initialExpanded: ['dest'],
      }),
  )
  return <FileTreeView label='Large workspace' model={model} showFilter={false} />
}

function createPathStateTreeFixture() {
  const paths = ['old.ts', 'folder/child.ts', 'closed/sub/child.ts', 'victim/child.ts']
  const entries = Array.from(prepareFileTreeInput(paths).kindByPath, ([path, kind]) => ({
    path,
    kind,
  }))
  const initial: IndexedTreeSnapshot = {
    revision: 1,
    entries,
    loadedDirectoryPaths: new Set(['', 'folder', 'closed', 'closed/sub', 'victim']),
  }
  const snapshot = createSubscribable(initial)
  const patches = new Set<(patch: IndexedTreePatch) => void>()
  const publishPatch = (patch: IndexedTreePatch): void => {
    for (const listener of patches) listener(patch)
  }
  const provisional = Promise.withResolvers<TreeEditResult>()
  const delayedRename = Promise.withResolvers<TreeEditResult>()
  let delayedRenameId: TreeOperationId | undefined

  function publishRename(from: string, to: string, operationId: TreeOperationId | undefined): void {
    const current = snapshot.getSnapshot()
    snapshot.set({
      ...current,
      revision: current.revision + 1,
      entries: current.entries.map((entry) =>
        entry.path === from ? { ...entry, path: to } : entry,
      ),
      changes: [
        {
          kind: 'move',
          moves: [{ from, to, entryKind: 'file' }],
          baseRevision: current.revision,
          nextRevision: current.revision + 1,
          operationId,
        },
      ],
    })
  }
  const firstResync = Promise.withResolvers<void>()
  const resyncRequests = createSubscribable(0)
  const { adapter: base } = createIndexedFixture('tree-audit-path-state', paths)
  const adapter: FileSystemAdapter = {
    ...base,
    lazy: undefined,
    indexed: {
      snapshot,
      subscribePatches(listener) {
        patches.add(listener)
        return () => {
          patches.delete(listener)
        }
      },
      async requestResync() {
        const count = resyncRequests.getSnapshot() + 1
        resyncRequests.set(count)
        if (count === 1) await firstResync.promise
        else snapshot.set({ ...initial, revision: 3 })
      },
    },
    async move(moves, edit) {
      const move = moves[0]
      if (!move) return { status: 'completed' }
      if (move.from === 'folder') return provisional.promise
      if (move.to === 'during-recovery.ts') {
        delayedRenameId = edit?.operationId
        return delayedRename.promise
      }
      publishRename(move.from, move.to, edit?.operationId)
      return { status: 'completed' }
    },
  }
  return {
    initial,
    snapshot,
    publishPatch,
    provisional,
    adapter,
    firstResync,
    resyncRequests,
    delayedRename,
    publishRecoveredRename: () => publishRename('old.ts', 'during-recovery.ts', delayedRenameId),
    publishLaterMove: () => publishRename('during-recovery.ts', 'after-recovery.ts', undefined),
  }
}

function PathStateTree() {
  const [fixture] = useState(createPathStateTreeFixture)
  const [model] = useState(
    () =>
      new FileTreeModel({
        compactFolders: false,
        initialExpanded: ['closed/sub', 'victim'],
      }),
  )
  const [mounted, setMounted] = useState(true)
  const resyncRequests = useSubscribable(fixture.resyncRequests)
  return (
    <>
      <div>
        <button
          type='button'
          onClick={() => fixture.publishPatch({ kind: 'reset', nextRevision: 3 })}
        >
          Force indexed gap
        </button>
        <button
          type='button'
          onClick={() => fixture.firstResync.reject(new Error('Indexed snapshot unavailable'))}
        >
          Fail indexed recovery
        </button>
        <output data-testid='indexed-resync-requests'>{resyncRequests}</output>
        <button type='button' onClick={fixture.publishRecoveredRename}>
          Recover pending rename
        </button>
        <button type='button' onClick={fixture.publishLaterMove}>
          Publish later move
        </button>
        <button
          type='button'
          onClick={() => fixture.delayedRename.resolve({ status: 'completed' })}
        >
          Finish recovered rename
        </button>
        <button type='button' onClick={() => setMounted((value) => !value)}>
          Toggle observed tree
        </button>
        <button
          type='button'
          onClick={() => fixture.snapshot.set({ ...fixture.initial, revision: 2 })}
        >
          Publish stale snapshot
        </button>
        <button
          type='button'
          onClick={() => {
            const revision = fixture.snapshot.getSnapshot().revision
            fixture.publishPatch({
              kind: 'delete',
              baseRevision: revision,
              nextRevision: revision + 1,
              path: 'victim',
            })
          }}
        >
          Delete unrelated folder
        </button>
        <button
          type='button'
          onClick={() => {
            model.setExpanded('temporary', true)
            model.select('temporary/child.ts', 'replace', 'keyboard')
            model.setDraft({ mode: 'create', kind: 'file', parent: 'temporary', text: '' })
          }}
        >
          Start provisional draft
        </button>
        <button
          type='button'
          onClick={() =>
            fixture.provisional.resolve({
              status: 'failed',
              count: 0,
              error: new Error('Move rejected'),
            })
          }
        >
          Reject provisional rename
        </button>
      </div>
      {mounted ? (
        <FileTreeView label='Path state workspace' model={model} adapter={fixture.adapter} />
      ) : null}
    </>
  )
}

type FixtureMove = Parameters<FileSystemAdapter['move']>[0][number]

function createMoveConfirmationFixture(lazy: boolean) {
  const paths = new Set(lazy ? ['alpha.ts'] : ['alpha.ts', 'beta.ts', 'dest/'])
  const source = createIndexedTreeSource((revision) => ({
    revision,
    entries: Array.from(prepareFileTreeInput(Array.from(paths)).kindByPath, ([path, kind]) => ({
      path,
      kind,
    })),
    loadedDirectoryPaths: new Set(['', 'dest']),
  }))
  const root = createSubscribable<DirectoryLoadState>({
    status: 'loaded',
    entries: [{ name: 'alpha.ts', kind: 'file' }],
  })
  const invalidations = new Set<(event: LazyInvalidationEvent) => void>()
  const settlement = Promise.withResolvers<TreeEditResult>()
  let firstMove: FixtureMove | undefined

  function publishMoves(moves: readonly FixtureMove[], edit?: TreeEditOptions) {
    for (const { from, to } of moves) {
      paths.delete(from)
      paths.add(to)
    }
    if (!lazy) {
      source.publishEdits(
        [{ kind: 'move', moves: moves.map((move) => ({ ...move, entryKind: 'file' })) }],
        edit,
      )
      return
    }
    const event: LazyInvalidationEvent = {
      directories: [''],
      reset: false,
      operations: moves.map((move) => ({ ...move, kind: 'move' })),
      operationId: edit?.operationId,
    }
    for (const listener of invalidations) listener(event)
  }

  const { adapter: base } = createIndexedFixture('tree-audit-move-confirmation', [])
  const lazySource: NonNullable<FileSystemAdapter['lazy']> = {
    getDirectoryState: () => root,
    async loadDirectory() {
      root.set({ status: 'loaded', entries: Array.from(paths, (name) => ({ name, kind: 'file' })) })
    },
    subscribeInvalidation(listener) {
      invalidations.add(listener)
      return () => void invalidations.delete(listener)
    },
  }
  const adapter: FileSystemAdapter = {
    ...base,
    ...(lazy
      ? { indexed: undefined, lazy: lazySource }
      : { indexed: source.indexed, lazy: undefined }),
    listFiles: async () => Array.from(paths),
    move(moves, edit) {
      firstMove = moves[0]
      publishMoves(moves, edit)
      return settlement.promise
    },
  }
  const model = new FileTreeModel()
  return {
    adapter,
    model,
    getPendingCount: () => model.index.getPendingOptimistic().length,
    reverseFirstMove() {
      if (firstMove) publishMoves([{ from: firstMove.to, to: firstMove.from }])
    },
    finishMove() {
      settlement.resolve({ status: 'completed' })
    },
  }
}

function MoveConfirmationTree({ lazy }: { readonly lazy: boolean }) {
  const [fixture] = useState(() => createMoveConfirmationFixture(lazy))
  const pendingCount = useSyncExternalStore(fixture.model.subscribe, fixture.getPendingCount)
  return (
    <>
      <div>
        <button type='button' onClick={fixture.reverseFirstMove}>
          Reverse first move externally
        </button>
        <button type='button' onClick={fixture.finishMove}>
          Finish original move
        </button>
        <output data-testid='pending-moves'>{pendingCount}</output>
      </div>
      <FileTreeView
        label='Move confirmation workspace'
        model={fixture.model}
        adapter={fixture.adapter}
      />
    </>
  )
}

function DelayedIndexedEditTree({
  failSnapshot,
  shared,
  lateRecovery,
}: {
  readonly failSnapshot: boolean
  readonly shared: boolean
  readonly lateRecovery: boolean
}) {
  const [fixture] = useState(() => {
    let blocked = failSnapshot
    const snapshotBuilds = createSubscribable(0)
    return {
      snapshotBuilds,
      ...createIndexedFixture('tree-audit-delayed-edit', ['a.ts', 'untouched.ts'], {
        delayed: true,
        beforeSnapshot() {
          const builds = snapshotBuilds.getSnapshot() + 1
          snapshotBuilds.set(builds)
          if (blocked || (shared && !lateRecovery && (builds === 1 || builds === 3))) {
            throw new Error('Snapshot unavailable')
          }
        },
      }),
      allowSnapshot: () => {
        blocked = false
      },
    }
  })
  const [model] = useState(() => new FileTreeModel({ paths: ['a.ts'] }))
  const [other] = useState(() => new FileTreeModel({ paths: ['a.ts'] }))
  const builds = useSubscribable(fixture.snapshotBuilds)
  return (
    <>
      {failSnapshot ? (
        <button type='button' onClick={fixture.allowSnapshot}>
          Allow indexed snapshot
        </button>
      ) : null}
      {lateRecovery ? (
        <button
          type='button'
          onClick={() => {
            const first = model.requestIndexedResync(fixture.adapter)
            const second = Promise.resolve().then(() => other.requestIndexedResync(fixture.adapter))
            void Promise.all([first, second])
          }}
        >
          Refresh both indexed trees
        </button>
      ) : null}
      <FileTreeView label='Delayed indexed workspace' model={model} adapter={fixture.adapter} />
      {shared ? (
        <>
          <output data-testid='delayed-snapshot-builds'>{builds}</output>
          <FileTreeView label='Second delayed workspace' model={other} adapter={fixture.adapter} />
        </>
      ) : null}
    </>
  )
}

export function TreeAuditFixture({ scenario }: { readonly scenario: string }) {
  if (scenario === 'workspaces') return <WorkspaceTrees />
  if (scenario === 'delete' || scenario === 'replacement') {
    return <DeleteTree replaceTarget={scenario === 'replacement'} />
  }
  if (scenario === 'lazy-delete') return <LazyDeleteTree />
  if (scenario === 'name-field') return <NameFieldTree />
  if (scenario === 'name-field-shadow') return <ShadowNameFieldTree />
  if (scenario === 'bulk') return <BulkDeleteTree />
  if (scenario === 'path-state') return <PathStateTree />
  if (
    scenario === 'delayed-edit' ||
    scenario === 'delayed-edit-retry' ||
    scenario === 'delayed-edit-shared' ||
    scenario === 'delayed-edit-late'
  ) {
    return (
      <DelayedIndexedEditTree
        failSnapshot={scenario === 'delayed-edit-retry'}
        shared={scenario === 'delayed-edit-shared' || scenario === 'delayed-edit-late'}
        lateRecovery={scenario === 'delayed-edit-late'}
      />
    )
  }
  if (scenario === 'indexed-confirmation' || scenario === 'lazy-confirmation') {
    return <MoveConfirmationTree lazy={scenario === 'lazy-confirmation'} />
  }
  if (scenario === 'draft-text') return <DraftTextTree />
  return <ScaleTree />
}
