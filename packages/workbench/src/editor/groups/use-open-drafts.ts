import { useLayoutEffect, useState } from "react";
import type {
  ActivationFocusDecision,
  EditorDocumentAdapter,
  EditorGroupsSnapshot,
  Subscribable,
} from "../../core/index";
import { trackOpenDocumentDrafts } from "../utils/draft-store";
import { listGroupNodes } from "./model";

export function useOpenDocumentDrafts(
  adapter: EditorDocumentAdapter,
  groups: Subscribable<EditorGroupsSnapshot>,
): void {
  useLayoutEffect(() => {
    const updateDrafts = trackOpenDocumentDrafts(adapter);
    const sync = () => {
      const leaves = listGroupNodes(groups.getSnapshot().root);
      updateDrafts(new Set(leaves.flatMap((group) => group.tabs.map((tab) => tab.documentId))));
    };
    const stop = groups.subscribe(sync);
    sync();
    return () => {
      stop();
      updateDrafts(new Set());
    };
  }, [adapter, groups]);
}

export function useDocumentFocusRequest(documents: EditorDocumentAdapter) {
  const [focusRequest, setFocusRequest] = useState<{
    readonly documents: EditorDocumentAdapter;
    readonly decision: ActivationFocusDecision | undefined;
    readonly seq: number;
  }>({ documents, decision: undefined, seq: 0 });
  if (focusRequest.documents !== documents) {
    setFocusRequest({ documents, decision: undefined, seq: 0 });
  }
  return [focusRequest, setFocusRequest] as const;
}
