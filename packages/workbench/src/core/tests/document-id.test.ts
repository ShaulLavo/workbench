import { expect, test } from "vitest";
import { displacedDocumentId, isDetachedDocumentId, originalDocumentPath } from "../document-id";

test("detached ids decode back to the path they were displaced from", () => {
  const id = displacedDocumentId(7, "src/nested/a.ts");
  expect(isDetachedDocumentId(id)).toBe(true);
  expect(originalDocumentPath(id)).toBe("src/nested/a.ts");
  expect(displacedDocumentId(8, "src/nested/a.ts")).not.toBe(id);
});

test("ordinary paths are not detached and decode to themselves", () => {
  expect(isDetachedDocumentId("src/a.ts")).toBe(false);
  expect(originalDocumentPath("src/a.ts")).toBe("src/a.ts");
  expect(originalDocumentPath("/abs/a.ts")).toBe("/abs/a.ts");
});
