import '../../styles/tokens.css'
import '../../styles/icons.css'
import '../../styles/ui.css'
import '../../styles/editor.css'

export {
  createWorkbenchLspPlugin,
  type WorkbenchLspBindings,
  type WorkbenchLspPluginOptions,
} from './bridge'
export {
  copyDiagnosticPeekClientRect,
  DiagnosticPeek,
  diagnosticPeekPlacement,
  LspStatusBadge,
  type DiagnosticPeekClientRect,
  type DiagnosticPeekModel,
  type DiagnosticPeekPlacement,
  type DiagnosticPeekProps,
  type DiagnosticPeekRelatedInfo,
} from './diagnostic-peek'
export { LanguageProject, type LanguageProjectOptions } from './project'
export {
  type ProjectDocuments,
  type ProjectFileStore,
  type ProjectSourceFile,
  type LanguageProjectHost,
  type ProjectReference,
} from './project-host'
export type { ProjectFilePolicy, ProjectProjection, ProjectOverride } from './policy'
export { typeScriptProjectPolicy } from './typescript'
export { notifyProjectFileChanges, type ProjectFileChange } from './watched-files'
export { Problems, type ProblemsProps } from './problems'
export type { Problem, ProjectProgress, ProjectDiagnostics } from './diagnostics'
export type { ProjectClient } from './open-files'
