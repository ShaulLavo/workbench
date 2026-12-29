import type { ActivationFocusDecision } from '../focus-policy.js'
import type { Subscribable } from '../subscribable.js'

export interface LspLocation {
  readonly path: string
  readonly line: number
  readonly column: number
}

export interface LspServerStatus {
  readonly state: 'idle' | 'starting' | 'ready' | 'restarting' | 'error'
  readonly label?: string
  readonly errorCount: number
  readonly warningCount: number
}

/** The app owns its connection and decides where to open a target. */
export interface LspHostAdapter {
  /** Server state for status UI; hosts without one leave it out. */
  readonly status?: Subscribable<LspServerStatus>
  pathToUri(path: string): string
  uriToPath(uri: string): string | null
  openLocation(location: LspLocation, focus: ActivationFocusDecision): boolean
  dispose?(): void
}

export const ProjectTreeState = {
  Reading: 'reading',
  Current: 'current',
  Incomplete: 'incomplete',
} as const
export type ProjectTreeState = (typeof ProjectTreeState)[keyof typeof ProjectTreeState]
