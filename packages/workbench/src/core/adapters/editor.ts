import type { ActivationFocusDecision } from '../focus-policy.js'
import type { Subscribable } from '../subscribable.js'

export type DocumentId = string
export type TabId = string
export type GroupId = string
export type SplitId = string

export type WriteOutcome =
  | {
      readonly written: true
      readonly nextRevision: string
      /** False when live storage applied the write (advancing revision) but durable checkpointing failed. */
      readonly durable?: boolean
      readonly durabilityError?: string
      /** New document ID when saving promoted a detached/unsaved draft to a real path. */
      readonly savedDocumentId?: DocumentId
    }
  | {
      readonly written: false
      readonly currentText: string | undefined
      readonly currentRevision: string | undefined
    }

export interface DocumentConflict {
  readonly documentId: DocumentId
  readonly path?: string
  readonly diskText: string | undefined
  /** The observed disk revision, or undefined when the document was removed. */
  readonly diskRevision: string | undefined
}

export interface RecoveredDocumentDraft {
  readonly text: string
  readonly baseRevision: string | undefined
  readonly baseText?: string
  readonly conflictWithDisk?: boolean
  /** Pass through the snapshot warning when a live write still needs a durable save. */
  readonly durabilityError?: string
}

export interface LoadedDocument {
  readonly text: string
  readonly revision: string | undefined
  readonly languageId?: string
  readonly byteLength: number
  readonly readOnly?: boolean
  /** True when the document is absent on disk (for example, deleted or detached with a recovered draft). */
  readonly missing?: boolean
  /** Optional locally recovered unsaved draft overlaid onto the loaded document. */
  readonly recoveredDraft?: RecoveredDocumentDraft
}

export interface EditorTabDescriptor {
  readonly id: TabId
  readonly documentId: DocumentId
  readonly kind: 'file' | 'diff' | 'virtual'
  readonly path?: string
  readonly label: string
  readonly hint?: string
  readonly title: string
  readonly tone?: string
  readonly preview?: boolean
  readonly dirty?: boolean
  readonly missing?: boolean
  readonly readOnly?: boolean
  readonly loading?: boolean
}

export interface EditorGroupNode {
  readonly kind: 'group'
  readonly id: GroupId
  readonly tabs: readonly EditorTabDescriptor[]
  readonly selectedTabId: TabId | null
}

export interface EditorSplitChild {
  readonly node: EditorGroupTreeNode
  readonly size: number
}

export interface EditorSplitNode {
  readonly kind: 'split'
  readonly id: SplitId
  readonly axis: 'horizontal' | 'vertical'
  readonly children: readonly [EditorSplitChild, EditorSplitChild, ...EditorSplitChild[]]
}

export type EditorGroupTreeNode = EditorGroupNode | EditorSplitNode

export interface EditorGroupsSnapshot {
  readonly root: EditorGroupTreeNode
  readonly activeGroupId: GroupId
}

export type TabPlacementTarget =
  | { readonly kind: 'group'; readonly groupId: GroupId }
  | { readonly kind: 'strip'; readonly groupId: GroupId; readonly beforeTabId: TabId | null }
  | {
      readonly kind: 'edge'
      readonly groupId: GroupId
      readonly edge: 'left' | 'right' | 'top' | 'bottom'
    }

export interface TabPlacement {
  readonly tabId: TabId
  readonly mode: 'move' | 'copy'
  readonly target: TabPlacementTarget
}

/** A replacement in the supplied text. Offsets are UTF-16 code units and the end is exclusive. */
export interface DocumentSaveEdit {
  readonly from: number
  readonly to: number
  readonly text: string
}

/** Supply a separate adapter instance for each workspace. */
export interface EditorDocumentAdapter {
  /** Publishes external changes to an open document. Workbench owns conflict decisions. */
  getConflict(documentId: DocumentId): Subscribable<DocumentConflict | undefined>
  loadDocument(documentId: DocumentId): Promise<LoadedDocument | undefined>
  /**
   * Return non-overlapping edits against the supplied text before its save checkpoint.
   * Return an empty list to save unchanged, or reject to leave the draft unsaved.
   * Runs inside the document queue and path lock. Do not wait for another save or
   * rename of the same document. Workbench drops edits if the draft changes.
   */
  prepareSave?(documentId: DocumentId, text: string): Promise<readonly DocumentSaveEdit[]>
  /**
   * Atomically compare and persist the text. An undefined expected revision matches an absent file.
   * If only live storage succeeded, return its new revision with durable: false and a warning
   * in durabilityError. Reject without changing the text or revision if the write failed.
   * On a mismatch, return the current text and revision.
   */
  saveDocument(
    documentId: DocumentId,
    text: string,
    expectedRevision: string | undefined,
  ): Promise<WriteOutcome>
  /** Called once a save succeeds durably so consumers can clear recovery checkpoints up to `savedBufferRevision`. */
  onDurableSave?(documentId: DocumentId, savedBufferRevision: number): void
  /** Called once a conflict is resolved via `take-theirs` and reloaded from disk so consumers can clear recovery drafts. */
  onDocumentReloaded?(documentId: DocumentId): void
  /** Called when saving promotes a detached/unsaved document ID to `toDocumentId` (even if `durable === false`). */
  onDocumentPromoted?(fromDocumentId: DocumentId, toDocumentId: DocumentId): void
  /** Size threshold in bytes (default 2 MiB) above which syntax highlighting and LSP disable cleanly. */
  readonly maxAnalysisBytes?: number
}

export interface OpenDocumentOptions {
  readonly groupId?: GroupId
  readonly preview?: boolean
  readonly line?: number
  readonly column?: number
  readonly focus: ActivationFocusDecision
}

export interface EditorGroupAdapter {
  readonly groups: Subscribable<EditorGroupsSnapshot>

  /** Selects an existing tab (file, diff, or virtual) in its group by TabId. */
  selectTab(groupId: GroupId, tabId: TabId, focus: ActivationFocusDecision): void
  /** Opens a document (or selects its existing tab in target group, defaulting to activeGroupId). */
  openDocument(documentId: DocumentId, options: OpenDocumentOptions): void
  closeTabs(groupId: GroupId, tabIds: readonly TabId[]): void
  pinTab(groupId: GroupId, tabId: TabId): void
  placeTab(placement: TabPlacement): void
  resizeSplit?(
    splitId: SplitId,
    sizes: readonly { readonly id: GroupId | SplitId; readonly size: number }[],
  ): void
  setActiveGroup?(groupId: GroupId): void
}
