import type { DocumentId } from "./adapters/editor.js";

/**
 * Detached document ids name unsaved drafts that lost their path (for example, a dirty buffer
 * displaced when another file was moved onto its path). They start with NUL, which no real path
 * contains, and keep the path they came from after the first `/`.
 */
const DETACHED_PREFIX = "\0";

/** Encodes the detached id of a draft displaced from `path`; `sequence` keeps ids unique. */
export function displacedDocumentId(sequence: number, path: string): DocumentId {
  return `${DETACHED_PREFIX}displaced:${sequence}/${path}`;
}

/** True for detached draft ids, which have no file on disk and no language-server URI. */
export function isDetachedDocumentId(documentId: DocumentId): boolean {
  return documentId.startsWith(DETACHED_PREFIX);
}

/** The path a detached draft came from, or the id itself when it is an ordinary path. */
export function originalDocumentPath(documentId: DocumentId): string {
  if (!isDetachedDocumentId(documentId)) return documentId;
  const slash = documentId.indexOf("/");
  return slash >= 0 ? documentId.slice(slash + 1) : documentId;
}
