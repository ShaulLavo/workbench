import { useState } from "react";
import { createPortal } from "react-dom";
import { MarkdownComposer } from "@shaulavo/workbench/editor/composer";

export function ComposerIframeFixture() {
  const [iframeBody, setIframeBody] = useState<HTMLElement | null>(null);
  const [submitted, setSubmitted] = useState("none");

  function syncIframeBody(frame: HTMLIFrameElement | null): void {
    setIframeBody(frame?.contentDocument?.body ?? null);
  }

  return (
    <div data-testid="harness-ready">
      <iframe
        ref={syncIframeBody}
        onLoad={(event) => syncIframeBody(event.currentTarget)}
        title="Composer iframe"
        data-testid="composer-iframe"
        style={{ width: 640, height: 240, border: "1px solid #888" }}
      />
      {iframeBody
        ? createPortal(
            <MarkdownComposer
              ariaLabel="Iframe Message"
              defaultValue="Hello from iframe"
              mentionItems={[{ id: "app", path: "src/App.tsx" }]}
              promptHistory={["previous iframe prompt"]}
              onSubmit={(payload) => setSubmitted(`${payload.text} [${payload.mentions.join(" | ")}]`)}
            />,
            iframeBody,
          )
        : null}
      <div data-testid="iframe-submit-probe">submitted: {submitted}</div>
    </div>
  );
}
