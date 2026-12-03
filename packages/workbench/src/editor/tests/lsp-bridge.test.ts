import type { LanguageServerAdapterPluginOptions } from "@singapore-editor/lsp/editor";
import { beforeEach, expect, test, vi } from "vitest";
import type { LspHostAdapter } from "../../core/index";
import { displacedDocumentId } from "../../core/index";

const captured: LanguageServerAdapterPluginOptions[] = [];

vi.mock("@singapore-editor/lsp/editor", () => ({
  createLanguageServerAdapterPlugin: (options: LanguageServerAdapterPluginOptions) => {
    captured.push(options);
    return { name: options.name };
  },
}));

const { createWorkbenchLspPlugin } = await import("../lsp/bridge");

// No `status`: hosts without status UI leave it out.
const adapter: LspHostAdapter & { createTransport(): null } = {
  pathToUri: (path) => `file:///workspace/${path}`,
  uriToPath: (uri) => (uri.startsWith("file:///workspace/") ? uri.slice("file:///workspace/".length) : null),
  openLocation: () => true,
  createTransport: () => null,
};

type UriForDocument = NonNullable<
  NonNullable<LanguageServerAdapterPluginOptions["documentSync"]>["uriForDocument"]
>;

function uriFor(documentId: string | null): string | null {
  const uriForDocument = captured.at(-1)?.documentSync?.uriForDocument as UriForDocument;
  return uriForDocument({ documentId } as Parameters<UriForDocument>[0]);
}

beforeEach(() => {
  captured.length = 0;
});

test("the default document sync gives detached drafts no URI", () => {
  createWorkbenchLspPlugin({ adapter, languageId: "typescript", rootUri: "file:///workspace" });
  expect(uriFor("src/a.ts")).toBe("file:///workspace/src/a.ts");
  expect(uriFor(displacedDocumentId(1, "src/a.ts"))).toBeNull();
  expect(uriFor(null)).toBeNull();
});

test("a custom uriForDocument never sees detached drafts", () => {
  const custom = vi.fn(({ documentId }: { readonly documentId: string | null }) => `custom:${documentId}`);
  createWorkbenchLspPlugin({
    adapter,
    languageId: "typescript",
    rootUri: "file:///workspace",
    documentSync: { uriForDocument: custom as unknown as UriForDocument },
  });
  expect(uriFor("src/a.ts")).toBe("custom:src/a.ts");
  expect(uriFor(displacedDocumentId(2, "src/a.ts"))).toBeNull();
  expect(custom).toHaveBeenCalledTimes(1);
});

test("a custom uriForDocument still names anonymous buffers and keeps its receiver", () => {
  const documentSync = {
    root: "memory://host",
    uriForDocument(this: { readonly root: string }, { documentId }: { readonly documentId: string | null }) {
      return `${this.root}/${documentId ?? "untitled"}`;
    },
  };
  createWorkbenchLspPlugin({
    adapter,
    languageId: "typescript",
    rootUri: "file:///workspace",
    documentSync: documentSync as unknown as NonNullable<LanguageServerAdapterPluginOptions["documentSync"]>,
  });
  expect(uriFor(null)).toBe("memory://host/untitled");
  expect(uriFor("src/a.ts")).toBe("memory://host/src/a.ts");
  expect(uriFor(displacedDocumentId(3, "src/a.ts"))).toBeNull();
});
