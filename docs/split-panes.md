# Resizable workbench panes

## Prior art

[react-resizable-panels](https://github.com/bvaughn/react-resizable-panels) supports nested React
groups. [Split.js](https://github.com/nathancahill/split) sizes adjacent elements, and
[hcg-split-pane](https://github.com/html-code-generator/hcg-split-pane) attaches pointer
handles to existing DOM. Workbench already implements pointer capture, cancellation,
frame scheduling and keyboard commands for the desktop shell. A separate library
would introduce a second gesture owner. The diff editor also needs a synchronous
DOM wrapper before it can mount either side. Keep the existing gestures and use
the adjacent-pair model in both the React and DOM entry points.

## Ownership

The desktop splitter keeps the shell's open and closed states and pixel limits.
Every separator uses one input handler. A content split moves the boundary between
two neighbors, preserving their combined weight. The browser shares the remaining
space according to these weights. Arrow keys move the boundary, Shift takes a
larger step, Home and End go to the limits, and Enter or double-click balances the
two panes. A content pane cannot be dragged shut.

Use `SplitPane` for two React children. Its first panel stays mounted when the second
is absent. Use `createSplitPane` for DOM surfaces such as the diff editor. Use
`createSplitPaneLayout` once per view when the host recreates its content elements.
The layout remembers the last committed proportions. During a drag the separator
shields embedded frames and watches its ancestors for removal to cancel capture.
The recursive editor layout reports committed weights through the existing
`resizeSplit` adapter when supplied. The host owns persistence.

## Threat model and non-goals

Dragging outside the handle, a second pointer, cancellation, unmount, a change
of axis and a nested split must not resize unrelated panes or lose edits. Never
reparent the live editor during a drag. No new storage, tab model, global listeners
or editor-specific sizing protocol.

## Delivery and verification

Ship the shared primitive and both Workbench consumers together. Replace the
static dividers and test both axes, drag, cancellation, keyboard use, editor
state, diff scrolling and the published package. Then update the demo's pin
and check the live diff, collaboration and Markdown surfaces on desktop and
touch layouts. Compare bundle size against the base build.
