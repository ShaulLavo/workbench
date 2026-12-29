/** Distinguish live documents from metadata read only by the backing store. */
export interface ProjectFilePolicy {
  isSource(path: string): boolean
  include?(path: string): boolean
  canEdit?(path: string): boolean
  shouldCheck?(path: string): boolean
  createProjection?(): ProjectProjection
}

/** Overrides are for the language service only. Their ranges never address a draft. */
export interface ProjectProjection {
  track(path: string): void
  project(text: ReadonlyMap<string, string>): ReadonlyMap<string, ProjectOverride>
}
export interface ProjectOverride {
  readonly text: string
  readonly definitionPath?: string
}
