import type {
  ApplyWorkspaceEditRequest,
  ApplyWorkspaceEditResult,
} from '@singapore-editor/lsp/editor'
import { bindLanguagePlugin, type WorkbenchLspPluginOptions } from './bridge'
import { checkProject, type ProjectProgress } from './diagnostics'
import { applyWorkspaceEdit, Status } from './edits'
import { ProjectFiles } from './files'
import { referenceSources, references, type ReferenceSources } from './locations'
import type { ProjectClient } from './open-files'
import { onReferenceRequest, whenRequestSent } from './reference-request'
import { semanticCapabilities, semanticRanges } from './semantic'
import type { ProjectFilePolicy } from './policy'
import type { LanguageProjectHost, ProjectFileStore } from './project-host'

const Rename = 'rename'
const UnsupportedAction = 'unsupported-code-action'
const ProjectChanged = 'The project changed. Check the source and try renaming again.'

export interface LanguageProjectOptions<View> {
  readonly host: LanguageProjectHost<View>
  readonly root: string
  readonly policy: ProjectFilePolicy
  readonly store?: ProjectFileStore
}

interface RenamePrompt<View> {
  readonly view: View
  readonly path: string
  readonly generation: number
}

/** One folder and one borrowed, initialized client shared by the folder's views. */
export class LanguageProject<View> {
  readonly files: ProjectFiles
  private readonly host: LanguageProjectHost<View>
  private readonly policy: ProjectFilePolicy
  private client?: ProjectClient
  private prompt?: RenamePrompt<View>
  private disposed = false

  constructor({ host, root, policy, store }: LanguageProjectOptions<View>) {
    this.host = host
    this.policy = policy
    this.files = new ProjectFiles(host.docs, policy, root, store)
  }

  /** Supply the ready client, or clear it on disconnection. The app owns its lifetime. */
  setClient(client: ProjectClient | undefined) {
    if (this.disposed || this.client === client) return
    this.client = client
    this.prompt = undefined
    this.files.invalidate()
  }

  plugin(view: View, plugin: WorkbenchLspPluginOptions['plugin']) {
    const active = () => !this.disposed && view === this.host.activeView()
    let asked: ReferenceSources | undefined
    let searches = 0
    const requested = () => {
      const search = ++searches
      const workspace = this.client?.workspace
      asked = undefined
      whenRequestSent(workspace, this.files.uri(this.host.currentPath() ?? ''), () => {
        if (search === searches) asked = referenceSources(this.files, workspace)
      })
    }
    return bindLanguagePlugin(
      (bindings) => onReferenceRequest(plugin(bindings), requested),
      (sourceUri) => ({
        capabilities: semanticCapabilities,
        semanticTokens: semanticRanges({
          connectedClient: () => this.client,
          files: this.files,
          visible: this.visibleUris,
          sourceUri,
        }),
        onOpenDefinition: (target, options) => {
          if (!active()) return true
          const location = this.files.navigation(target, options?.kind)
          if (location) this.host.openLocation(location, options)
          else this.host.docs.error('The definition is outside this folder.')
          return true
        },
        onOpenReferences: ({ targets }) => {
          const sources = asked
          asked = undefined
          if (!active()) return true
          this.host.showReferences(
            references(this.host.docs, this.files, targets, this.client?.workspace, sources),
          )
          return true
        },
        onApplyWorkspaceEdit: (request) => this.apply(view, request),
      }),
      (path) => this.files.liveUri(path),
    )
  }

  private readonly visibleUris = () => {
    const visible: string[] = []
    for (const path of this.host.visiblePaths()) {
      const uri = this.files.liveUri(path)
      if (uri) visible.push(uri)
    }
    return visible
  }

  async check(signal: AbortSignal, progress?: ProjectProgress) {
    const client = this.client
    if (!client) throw new Error('Open a source file to check this folder.')
    const generation = this.files.changed.getSnapshot()
    const result = await checkProject(this.files, client, signal, progress, this.visibleUris())
    if (generation !== this.files.changed.getSnapshot() || this.disposed)
      throw new DOMException('The project changed during the check.', 'AbortError')
    return result
  }

  /** Capture the folder before dispatching Singapore's rename command. */
  beginRename(): boolean {
    const { files, host } = this
    this.prompt = undefined
    const path = host.currentPath()
    if (!path || this.disposed || !this.client) return false
    if (files.reconciling || host.docs.switching.getSnapshot()) {
      host.docs.error('The project is refreshing. Try renaming the symbol again when it finishes.')
      return false
    }
    if (files.incomplete) {
      host.docs.error(
        'Some files could not be read. Run Refresh Files after fixing them to enable rename.',
      )
      return false
    }
    this.prompt = { view: host.activeView(), path, generation: files.changed.getSnapshot() }
    return true
  }

  private editablePath = (uri: string) => {
    const path = this.files.path(uri)
    if (path && this.policy.isSource(path) && (this.policy.canEdit?.(path) ?? true)) return path
  }

  private async apply(
    view: View,
    request: ApplyWorkspaceEditRequest,
  ): Promise<ApplyWorkspaceEditResult> {
    const { files, host, prompt } = this
    if (this.disposed || request.signal.aborted) return { status: Status.Cancelled }
    if (request.source !== Rename) {
      if (!this.client || host.activeView() !== view || !request.guard.isCurrent(request.originUri))
        return { status: Status.Cancelled }
      return {
        status: Status.Failed,
        code: UnsupportedAction,
        message: 'This project does not support applying code actions.',
      }
    }
    const current = () =>
      prompt !== undefined &&
      this.prompt === prompt &&
      prompt.view === view &&
      host.activeView() === view &&
      host.currentPath() === prompt.path &&
      this.editablePath(request.originUri) === prompt.path &&
      !files.reconciling &&
      !files.incomplete &&
      files.changed.getSnapshot() === prompt.generation

    const result = await applyWorkspaceEdit(request, {
      docs: host.docs,
      path: this.editablePath,
      indexed: files.indexed,
      session: (path) => host.sessionFor(path),
      current,
      changed: (paths) => {
        for (const path of paths) files.flush(path)
        host.showDrafts(paths)
      },
    })
    if (!this.disposed && result.status === Status.Cancelled && !request.signal.aborted)
      host.docs.error(ProjectChanged)
    return result
  }

  dispose() {
    this.setClient(undefined)
    this.disposed = true
    this.prompt = undefined
    this.files.dispose()
  }
}
