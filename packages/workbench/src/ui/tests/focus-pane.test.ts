import { afterEach, expect, test } from "vitest";
import { focusPane } from "../focus-pane";

afterEach(() => {
  document.body.innerHTML = "";
});

function mount(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

test("focuses the active editor group's surface", () => {
  mount(`
    <div data-wb-pane="editor">
      <button>Tab</button>
      <div data-active-group="false"><div class="wb-editor-surface"><textarea id="left"></textarea></div></div>
      <div data-active-group="true"><div class="wb-editor-surface"><textarea id="right"></textarea></div></div>
    </div>`);
  expect(focusPane("editor")).toBe(true);
  expect(document.activeElement?.id).toBe("right");
});

test("focuses the visible terminal, skipping hidden views", () => {
  mount(`
    <section data-wb-pane="terminal">
      <div class="wb-terminal-view" data-position="hidden"><textarea id="hidden"></textarea></div>
      <div class="wb-terminal-view" data-position="primary"><textarea id="shown"></textarea></div>
    </section>`);
  expect(focusPane("terminal")).toBe(true);
  expect(document.activeElement?.id).toBe("shown");
});

test("focuses the roving tree row before other explorer controls", () => {
  mount(`
    <aside data-wb-pane="explorer">
      <input id="filter" />
      <div data-wb-tree-row="" tabindex="-1" id="first"></div>
      <div data-wb-tree-row="" tabindex="0" id="current"></div>
    </aside>`);
  expect(focusPane("explorer")).toBe(true);
  expect(document.activeElement?.id).toBe("current");
});

test("falls back to the first control, scopes to root, and reports a missing pane", () => {
  mount(`<section data-wb-pane="preview"><button id="outside"></button></section>`);
  const scoped = mount(
    `<section data-wb-pane="preview"><button disabled></button><button id="inside"></button></section>`,
  );
  expect(focusPane("preview", scoped)).toBe(true);
  expect(document.activeElement?.id).toBe("inside");
  expect(focusPane("terminal")).toBe(false);
});
