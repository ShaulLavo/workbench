import {
  ProjectTreeState,
  createSubscribable,
  type LoadedDocument,
  type Subscribable,
} from '../../core'
import { hasByteOrderMark } from '@singapore-editor/textbuffer'
import { documentAnalysisAllowed as eligible } from '../utils/large-file'
import {
  DraftChangeKind,
  getDocumentDraft,
  isDraftEntryDirty,
  isDocumentOnDisk,
  subscribeDraftStore,
  type DraftStoreChangeEvent,
} from '../utils/draft-store'
import type {
  LanguageServerDefinitionTarget,
  LanguageServerNavigationKind,
} from '@singapore-editor/lsp/editor'
import {
  type ProjectDocuments,
  type ProjectFileStore,
  type ProjectSourceFile,
} from './project-host'
import { isProjectPath, ProjectPaths } from './paths'
import type { ProjectFilePolicy, ProjectOverride } from './policy'

const scanSliceMs = 8
const fileRefreshMs = 80
const definition = 'definition'
const noOverrides: ReadonlyMap<string, ProjectOverride> = new Map()

function withoutByteOrderMark(text: string) {
  return hasByteOrderMark(text) ? text.slice(1) : text
}

function emptyIndex(policy: ProjectFilePolicy) {
  return {
    text: new Map<string, string>(),
    skipped: new Set<string>(),
    unreadable: false,
    projection: policy.createProjection?.(),
  }
}
type Index = ReturnType<typeof emptyIndex>

function include(next: Index, path: string, text: string | undefined) {
  if (text === undefined) {
    next.text.delete(path)
    next.skipped.add(path)
    return
  }
  next.text.set(path, text)
  next.skipped.delete(path)
}

function draftText(docs: ProjectDocuments, path: string) {
  const entry = getDocumentDraft(docs.adapter, path)
  if (!entry?.hasBuffer || !eligible(entry.byteLength, docs.adapter.maxAnalysisBytes)) return
  if (entry.missing && !isDraftEntryDirty(entry)) return
  return entry.buffer.materializeFullText()
}

interface DraftChange {
  readonly path: string
  readonly previous: string | undefined
}

// A handoff visits its own path and any changed projections. Only scans walk
// the entire text index, without allocating a second list of all filenames.
function compareKeys<T>(
  previous: ReadonlyMap<string, T>,
  current: ReadonlyMap<string, T>,
  compare: (path: string) => void,
) {
  for (const path of current.keys()) compare(path)
  for (const path of previous.keys()) if (!current.has(path)) compare(path)
}

export class ProjectFiles {
  private index: Index
  private overrides = noOverrides
  private readonly paths: ProjectPaths
  private seeded = false
  private readonly first = Promise.withResolvers<void>()
  private stopped = false
  private scan = 0
  private timer?: ReturnType<typeof setTimeout>
  private metadataTimer?: ReturnType<typeof setTimeout>
  private readonly pending = new Set<string>()
  private readonly release: (() => void)[]
  private readonly generation = createSubscribable(0)
  readonly changed: Subscribable<number> = this.generation
  private completed = 0
  get incomplete() {
    return (
      this.docs.treeState.getSnapshot() === ProjectTreeState.Incomplete || this.index.unreadable
    )
  }
  private get reading() {
    return this.docs.treeState.getSnapshot() === ProjectTreeState.Reading
  }
  get reconciling() {
    return this.reading || this.scan !== this.completed || this.metadataTimer !== undefined
  }

  constructor(
    private readonly docs: ProjectDocuments,
    private readonly policy: ProjectFilePolicy,
    root: string,
    private readonly workspace?: ProjectFileStore,
  ) {
    this.paths = new ProjectPaths(root)
    this.index = emptyIndex(policy)
    this.release = [
      docs.changed.subscribe(this.refresh),
      docs.treeState.subscribe(() => {
        if (this.reading) this.refresh()
      }),
      subscribeDraftStore(docs.adapter, ({ kind, documentId }) =>
        this.draftChanged(kind, documentId),
      ),
    ]
  }

  uri(path: string) {
    return this.paths.uri(path)
  }

  liveUri(path: string) {
    if (!this.includes(path) || !this.policy.isSource(path)) return null
    return this.uri(path)
  }

  private includes(path: string) {
    return isProjectPath(path) && (this.policy.include?.(path) ?? this.policy.isSource(path))
  }

  private draftChanged(kind: DraftStoreChangeEvent['kind'], path: string) {
    if (this.stopped || !this.includes(path)) return
    if (kind === DraftChangeKind.Reload) return this.refresh()
    if (kind === DraftChangeKind.Recover) {
      if (!this.workspace || !this.seeded) return this.invalidate()
      this.pending.add(path)
      return this.flush(path)
    }
    if (kind === DraftChangeKind.Edit) {
      if (!this.workspace) return this.invalidate()
      this.pending.add(path)
      // Workbench changes language eligibility on the same buffer without a
      // detach. Only crossing that boundary needs a backing copy while typing.
      const entry = getDocumentDraft(this.docs.adapter, path)
      if (
        this.seeded &&
        entry &&
        eligible(entry.byteLength, this.docs.adapter.maxAnalysisBytes) !== this.index.text.has(path)
      )
        return this.flush(path)
      if (!this.policy.isSource(path)) {
        clearTimeout(this.metadataTimer)
        this.metadataTimer = setTimeout(this.flushMetadata, fileRefreshMs)
      }
      this.invalidate()
      return
    }
    if (getDocumentDraft(this.docs.adapter, path)) return
    this.pending.delete(path)
    this.refresh()
  }

  // Metadata has no open-document stream.
  private flushMetadata = () => {
    this.metadataTimer = undefined
    for (const path of this.pending) {
      if (!this.policy.isSource(path)) this.flush(path)
    }
    this.invalidate()
  }
  start() {
    if (!this.seeded && !this.scan) this.requestScan()
    return this.first.promise
  }
  private requestScan = () => {
    void this.load().catch((error) => {
      if (!this.seeded) return this.first.reject(error)
      if (!this.stopped) this.docs.error(error)
    })
  }

  indexed = (path: string) => this.index.text.get(path)

  /** The current texts. Later refreshes and edits leave the copy alone. */
  copyTexts(): ReadonlyMap<string, string> {
    return new Map(this.index.text)
  }

  // Disk previews use editor columns. Keep the full index for unversioned edits.
  referenceText(path: string, texts: ReadonlyMap<string, string> = this.index.text) {
    const text = texts.get(path)
    if (this.workspace || text === undefined) return text
    return withoutByteOrderMark(text)
  }

  private addressable(path: string) {
    return this.index.text.has(path) && !this.overrides.has(path)
  }
  path = (uri: string) => {
    const path = this.paths.path(uri)
    if (path && this.addressable(path)) return path
  }

  navigation(
    { uri, range }: LanguageServerDefinitionTarget,
    kind: LanguageServerNavigationKind = definition,
  ) {
    const path = this.paths.path(uri)
    if (!path) return
    if (this.addressable(path))
      return { path, line: range.start.line + 1, column: range.start.character + 1 }
    if (kind !== definition) return
    const original = this.overrides.get(path)?.definitionPath
    if (original && this.docs.paths.getSnapshot().includes(original))
      return { path: original, line: 1, column: 1 }
  }
  get skipped() {
    return this.index.skipped.size
  }
  sources() {
    return Array.from(this.index.text.keys()).filter(
      (path) => this.policy.isSource(path) && (this.policy.shouldCheck?.(path) ?? true),
    )
  }

  invalidate() {
    this.generation.set((version) => version + 1)
  }

  private refresh = () => {
    if (this.stopped) return
    this.scan++
    this.invalidate()
    clearTimeout(this.timer)
    if (!this.reading) this.timer = setTimeout(this.requestScan, fileRefreshMs)
  }

  private sourceText(path: string, file: LoadedDocument) {
    const limit = this.docs.adapter.maxAnalysisBytes
    // Match the editor's first column in the mirror. Disk servers read their own source.
    const source = this.workspace ? withoutByteOrderMark(file.text) : file.text
    // Each CRLF pair becomes one byte. Skip files that cannot fit even at that minimum.
    if (!eligible(Math.ceil(source.length / 2), limit)) return
    // Unicode separators may be literal data. Only the mirror controls how lone CR is read.
    const mirroredSource = this.workspace && this.policy.isSource(path)
    const text = source.replace(mirroredSource ? /\r\n?/g : /\r\n/g, '\n')
    if (eligible(file.byteLength, limit)) return text
    if (!eligible(text.length, limit)) return
    if (eligible(new TextEncoder().encode(text).byteLength, limit)) return text
  }

  async load() {
    if (this.stopped || this.reading) return
    clearTimeout(this.timer)
    const ticket = ++this.scan
    const next = emptyIndex(this.policy)
    let start = performance.now()
    for (const path of this.docs.paths.getSnapshot()) {
      if (!isProjectPath(path)) continue
      next.projection?.track(path)
      if (!(this.policy.include?.(path) ?? this.policy.isSource(path))) continue
      if (ticket !== this.scan) return
      const file = await this.docs.workspace.read(path).catch(() => undefined)
      const present = isDocumentOnDisk(file)
      if (!present) next.unreadable = true
      include(next, path, present ? this.sourceText(path, file) : undefined)
      if (performance.now() - start < scanSliceMs) continue
      await new Promise<void>((resolve) => setTimeout(resolve))
      start = performance.now()
    }
    if (ticket !== this.scan) return
    // A disk-backed server forgets the live text at didClose. Its unversioned
    // edits must be checked against disk, even when we still retain a draft.
    if (this.workspace) this.overlayDrafts(next)
    this.completed = ticket
    this.replace(next)
  }

  private overlayDrafts(next: Index) {
    for (const path of this.docs.dirty.getSnapshot()) {
      if (!this.includes(path)) continue
      next.projection?.track(path)
      include(next, path, draftText(this.docs, path))
    }
  }

  private replace(next: Index) {
    const previous = this.index.text
    this.index = next
    clearTimeout(this.metadataTimer)
    this.metadataTimer = undefined
    this.pending.clear()
    if (this.workspace) this.publish(previous)
    else this.ready()
    this.invalidate()
  }

  private ready() {
    this.seeded = true
    this.first.resolve()
  }

  private publish(previous: ReadonlyMap<string, string>, draft?: DraftChange) {
    const { text, projection } = this.index
    const old = this.overrides
    this.overrides = projection?.project(text) ?? noOverrides
    const changed: ProjectSourceFile[] = []
    const removed: string[] = []
    const compare = (path: string) => {
      const original = draft?.path === path ? draft.previous : previous.get(path)
      const before = old.get(path)?.text ?? original
      const after = this.overrides.get(path)?.text ?? text.get(path)
      if (before === after) return
      const absolute = this.paths.absolute(path)
      if (after === undefined) removed.push(absolute)
      else changed.push({ path: absolute, text: after })
    }

    if (draft) compare(draft.path)
    else compareKeys(previous, text, compare)
    if (old !== this.overrides) {
      compareKeys(old, this.overrides, (path) => {
        const visited = draft ? path === draft.path : text.has(path) || previous.has(path)
        if (!visited) compare(path)
      })
    }
    if (!this.seeded) {
      this.workspace?.setWorkspaceFiles(changed)
      this.ready()
      return
    }
    if (removed.length) this.workspace?.deleteWorkspaceFiles(removed)
    if (changed.length) this.workspace?.upsertWorkspaceFiles(changed)
  }

  // Opening or closing even a clean, excluded source changes the worker's
  // inferred project. Recheck Problems without rescanning the folder.
  attachmentChanged(path?: string) {
    if (this.stopped || !path) return
    if (this.publishDraft(path) || this.policy.isSource(path)) this.invalidate()
  }

  flush(path: string) {
    if (!this.stopped && this.publishDraft(path)) this.invalidate()
  }

  // Singapore streams live changes. Refresh the backing copy at handoff,
  // before the plugin releases an open document with unsaved text.
  private publishDraft(path: string) {
    if (!this.seeded || !this.pending.delete(path)) return false
    const text = draftText(this.docs, path)
    const previous = this.index.text.get(path)
    if (previous === text) return false
    include(this.index, path, text)
    if (previous === undefined) this.index.projection?.track(path)
    this.publish(this.index.text, { path, previous })
    return true
  }

  dispose() {
    this.stopped = true
    this.first.resolve()
    this.scan++
    clearTimeout(this.timer)
    clearTimeout(this.metadataTimer)
    for (const stop of this.release) stop()
    this.pending.clear()
    this.index = emptyIndex(this.policy)
    this.overrides = noOverrides
  }
}
