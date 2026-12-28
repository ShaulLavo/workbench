import { expect, test } from '@playwright/test'
import { HARNESS_HOSTS, isTouchProject, openHarness } from './harness'

test('saves the shared buffer from both copies of an editor tab', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Split panes require desktop layout')
  await page.goto('/?editor-persistence')
  await page.getByTestId('wb-editor-tab-src/styles.css').getByRole('tab').click()
  await page.getByTestId('editor-split-right').click()

  const copies = page.locator('[data-wb-editor][data-document-id="src/styles.css"]')
  await expect(copies).toHaveCount(2)
  await expect(copies.first()).toHaveAttribute('data-status', 'ready')
  await expect(copies.last()).toHaveAttribute('data-status', 'ready')
  const split = page.getByRole('separator', { name: 'Resize editor groups' })
  const width = () => copies.first().evaluate((element) => element.clientWidth)
  const before = await width()
  await split.press('ArrowRight')
  await expect.poll(width).toBeGreaterThan(before)
  await copies.first().getByTestId('wb-editor-surface').click()
  await page.keyboard.type('/* SHARED_DRAFT */\n')
  await page.keyboard.press('Control+s')

  const disk = page.getByTestId('editor-disk')
  await expect(disk).toContainText('SHARED_DRAFT')
  await expect(copies.last()).toContainText('SHARED_DRAFT')
  await copies.last().getByTestId('wb-editor-surface').click()
  await page.keyboard.press('Control+s')
  await expect(disk).toContainText('"revision":"3"')
  await expect(disk).toContainText('SHARED_DRAFT')
  await expect(copies.first()).toContainText('SHARED_DRAFT')
})

test('retries a failed save and resolves a silent CAS conflict against disk', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop editor keyboard shortcuts')
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('/?editor-persistence')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  await expect(editor).toHaveAttribute('data-status', 'ready')

  await page.getByTestId('editor-reject-save').click()
  await editor.getByTestId('wb-editor-surface').click()
  await page.keyboard.type('// RETRY_DRAFT\n')
  await page.keyboard.press('Control+s')
  await expect(editor.getByTestId('wb-editor-operation-error')).toContainText(
    'Fixture disk is full',
  )
  await page.getByTestId('editor-read-disk').click()
  const disk = page.getByTestId('editor-disk')
  await expect(disk).toContainText('"revision":"1"')
  await expect(disk).not.toContainText('RETRY_DRAFT')
  await expect(editor).toContainText('RETRY_DRAFT')

  await editor.getByRole('button', { name: 'Retry save' }).click()
  await expect(editor.getByTestId('wb-editor-operation-error')).toHaveCount(0)
  await expect(editor.getByLabel('Editor: src/App.tsx')).toBeFocused()
  await expect(disk).toContainText('"revision":"2"')
  await expect(disk).toContainText('RETRY_DRAFT')

  await page.getByTestId('editor-change-disk').click()
  await editor.getByTestId('wb-editor-surface').click()
  await page.keyboard.type('// CONFLICT_DRAFT\n')
  await page.keyboard.press('Control+s')
  await expect(editor.getByTestId('wb-editor-conflict-bar')).toBeVisible()
  await page.getByTestId('editor-read-disk').click()
  await expect(disk).toContainText('changedOnDisk')

  await editor.getByTestId('wb-editor-conflict-keep').click()
  await expect(editor.getByTestId('wb-editor-conflict-bar')).toHaveCount(0)
  await expect(editor.getByLabel('Editor: src/App.tsx')).toBeFocused()
  await expect(disk).toContainText('"revision":"4"')
  await expect(disk).toContainText('CONFLICT_DRAFT')
  expect(errors).toEqual([])
})

test('isolates pending workspace switches and revalidates clean files on tab selection', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop editor keyboard shortcuts')
  await page.goto('/?editor-persistence')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await editor.getByTestId('wb-editor-surface').click()
  await page.keyboard.type('// FIRST_WORKSPACE_DRAFT\n')
  await expect(editor).toContainText('FIRST_WORKSPACE_DRAFT')
  await page.getByTestId('editor-switch-workspace').click()
  await expect(editor).toHaveAttribute('data-status', 'loading')
  await expect(editor).not.toContainText('FIRST_WORKSPACE_DRAFT')

  await page.getByTestId('editor-resume-workspace').click()
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await expect(editor).toContainText('secondWorkspace')
  const stylesTab = page.getByTestId('wb-editor-tab-src/styles.css').getByRole('tab')
  const appTab = page.getByTestId('wb-editor-tab-src/App.tsx').getByRole('tab')
  await stylesTab.click()
  await page.getByTestId('editor-change-disk').click()
  await appTab.click()
  await expect(editor).toContainText('changedOnDisk')
  await stylesTab.click()
  await page.getByTestId('editor-delete-disk').click()
  await appTab.click()
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await expect(editor.getByTestId('wb-editor-missing-draft-bar')).toBeVisible()
  await expect(editor).toContainText('changedOnDisk')
  await expect(editor).not.toContainText('secondWorkspace')
  await editor.getByTestId('wb-editor-missing-save').click()
  await expect(editor.getByTestId('wb-editor-missing-draft-bar')).toHaveCount(0)
  await expect(editor.getByLabel('Editor: src/App.tsx')).toBeFocused()

  await page.getByTestId('editor-switch-workspace').click()
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await expect(editor).toContainText('FIRST_WORKSPACE_DRAFT')
})

// Document bubbling runs after the editor dispatches the action, before its
// asynchronous read completes. A second control can take focus and close.
function moveFocusAfterDispatch(button: Element) {
  const doc = button.ownerDocument
  const other = doc.querySelector<HTMLButtonElement>('[data-testid="editor-trigger-conflict"]')!
  doc.addEventListener(
    'click',
    () => {
      other.focus()
      other.blur()
    },
    { once: true },
  )
}

test('a failed Retry cannot focus the editor when a later conflict removes the button', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop editor keyboard shortcuts')
  await page.goto('/?editor-persistence')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  await expect(editor).toHaveAttribute('data-status', 'ready')
  const fail = page.getByTestId('editor-reject-save')
  await fail.click()
  await editor.getByTestId('wb-editor-surface').click()
  await page.keyboard.insertText('// draft')
  await page.keyboard.press('Control+s')
  const retry = editor.getByRole('button', { name: 'Retry save' })
  await expect(retry).toBeVisible()
  await fail.click()
  await retry.click()
  await expect(editor.getByTestId('wb-editor-operation-error')).toContainText(
    'Fixture disk is full',
  )
  await retry.blur()
  await page.getByTestId('editor-trigger-conflict').dispatchEvent('click')
  await expect(editor.getByTestId('wb-editor-conflict-bar')).toBeVisible()
  await expect(retry).toHaveCount(0)
  await expect(editor.getByLabel('Editor: src/App.tsx')).not.toBeFocused()
})

test('removing the conflict action respects touch and intervening focus', async ({
  page,
}, testInfo) => {
  await page.goto('/')
  const touch = isTouchProject(testInfo)
  if (touch) await page.getByTestId('mobile-pane-editor').tap()
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first()
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('editor-trigger-conflict').click()
  const action = editor.getByTestId('wb-editor-conflict-theirs')
  if (touch) {
    await action.tap()
  } else {
    await action.evaluate(moveFocusAfterDispatch)
    await action.click()
  }
  await expect(action).toHaveCount(0)
  await expect(editor).toContainText('export const fromDisk = true;')
  await expect(editor.getByLabel('Editor: src/App.tsx')).not.toBeFocused()
})

test('shows a conflict published during a workspace load', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop workspace controls')
  await page.goto('/?editor-persistence')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  await expect(editor).toHaveAttribute('data-status', 'ready')

  await page.getByTestId('editor-switch-workspace').click()
  await expect(editor).toHaveAttribute('data-status', 'loading')
  await page.getByTestId('editor-trigger-conflict').click()
  await page.getByTestId('editor-resume-workspace').click()

  await expect(editor).toContainText('secondWorkspace')
  await expect(editor.getByTestId('wb-editor-conflict-bar')).toBeVisible()
  await editor.getByTestId('wb-editor-conflict-theirs').click()
  await expect(editor).toContainText('export const fromDisk = true;')
  await expect(editor.getByTestId('wb-editor-conflict-bar')).toHaveCount(0)
})

test('keeps a creation announced while an absent disk read is pending', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop workspace controls')
  await page.goto('/?editor-persistence=missing')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('editor-switch-workspace').click()
  await expect(editor).toHaveAttribute('data-status', 'loading')
  await page.getByTestId('editor-trigger-conflict').click()
  await page.getByTestId('editor-resume-workspace').click()
  await expect(editor).toHaveAttribute('data-status', 'missing')
  await editor.getByTestId('wb-editor-conflict-theirs').click({ timeout: 5000 })
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await expect(editor).toContainText('export const fromDisk = true;')
})

test('only takes the disk version after a deleted file is recreated', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop editor keyboard shortcuts')
  await page.goto('/?editor-persistence')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await page.getByTestId('editor-delete-disk').click()
  await editor.getByTestId('wb-editor-surface').click()
  await page.keyboard.press('Control+s')
  await editor.getByTestId('wb-editor-conflict-theirs').click()
  await expect(editor).toHaveAttribute('data-status', 'missing')

  await page.getByTestId('editor-trigger-conflict').click()
  await expect(editor.getByTestId('wb-editor-conflict-keep')).toBeDisabled({ timeout: 5000 })
  await editor.getByTestId('wb-editor-conflict-theirs').click()
  await expect(editor).toContainText('export const fromDisk = true;')
  await page.getByTestId('editor-read-disk').click()
  await expect(page.getByTestId('editor-disk')).toContainText('export const fromDisk = true;')
})

test('undoes a saved edit after returning to a tab that stayed open', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop editor keyboard shortcuts')
  await page.goto('/?editor-persistence')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await editor.getByTestId('wb-editor-surface').click()
  await page.keyboard.insertText('// SAVED_UNDO\n')
  await page.keyboard.press('Control+s')
  const disk = page.getByTestId('editor-disk')
  await expect(disk).toContainText('SAVED_UNDO')
  await page.getByTestId('wb-editor-tab-src/styles.css').getByRole('tab').click()
  await page.getByTestId('wb-editor-tab-src/App.tsx').getByRole('tab').click()
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await expect(editor).toContainText('SAVED_UNDO')
  await editor.getByTestId('wb-editor-surface').click()
  const mac = await page.evaluate(() => /mac/i.test(navigator.platform + navigator.userAgent))
  await page.keyboard.press(mac ? 'Meta+z' : 'Control+z')
  await expect(editor).not.toContainText('SAVED_UNDO', { timeout: 5000 })
  await expect(disk).toContainText('SAVED_UNDO')
})

test('edits two occurrences and undoes both with the keyboard', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop editor shortcuts')
  const errors = await openHarness(page, '/')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  await expect(editor).toContainText('Shared Workbench Ready')
  const mac = await page.evaluate(() => /mac/i.test(navigator.platform + navigator.userAgent))
  await editor.getByLabel('Editor: src/App.tsx').focus()
  await page.keyboard.press(mac ? 'Meta+a' : 'Control+a')
  await page.keyboard.insertText('x x')
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.press(mac ? 'Meta+d' : 'Control+d')
  await page.keyboard.type('z')
  await expect(editor).toContainText('z z')
  await page.keyboard.press(mac ? 'Meta+z' : 'Control+z')
  await expect(editor).toContainText('x x')
  expect(errors).toEqual([])
})

test('keeps Find and Replace open when extra plugins change', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop editor keyboard shortcuts')
  const errors = await openHarness(page, '/?editor-lsp=off')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  await expect(editor).toHaveAttribute('data-status', 'ready')
  await editor.getByTestId('wb-editor-surface').click()
  const mac = await page.evaluate(() => /mac/i.test(navigator.platform + navigator.userAgent))
  await page.keyboard.press(mac ? 'Meta+Alt+f' : 'Control+h')
  const find = editor.getByRole('textbox', { name: 'Find', exact: true })
  const replace = editor.getByRole('textbox', { name: 'Replace', exact: true })
  await find.fill('greeting')
  await replace.fill('salutation')
  const inputs = [await find.elementHandle(), await replace.elementHandle()]
  const plugin = page.getByLabel('Language plugin')
  const events = page.getByTestId('editor-lsp-events')

  for (const [label, uri, field] of [
    ['Workspace', 'file:///workspace/project/src/App.tsx', replace],
    ['Custom', 'file:///overrides/App.tsx', find],
    ['Off', null, replace],
  ] as const) {
    await field.focus()
    // Change the plugin without moving focus to a fixture control.
    await plugin.selectOption({ label })
    if (uri) await expect(events).toContainText(`"method":"textDocument/didOpen","uri":"${uri}"`)
    else await expect(events).toHaveCount(0)
    for (const input of inputs) expect(await input.evaluate((node) => node.isConnected)).toBe(true)
    await expect(field).toBeFocused()
    await expect(find).toHaveValue('greeting')
    await expect(replace).toHaveValue('salutation')
  }

  await editor.getByRole('button', { name: 'Replace All' }).click()
  await expect(editor).toContainText('const salutation =')
  await expect(editor).toContainText('{salutation}')
  expect(errors).toEqual([])
})

test('resolves an LSP URI override with the adapter document ID', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop editor LSP fixture')
  await page.goto('/?editor-lsp=custom')
  const events = page.getByTestId('editor-lsp-events')
  await expect(events).toContainText(
    '"method":"textDocument/didOpen","uri":"file:///overrides/App.tsx"',
    {
      timeout: 5000,
    },
  )
})

test('keeps the protocol URI and diagnostics attached through a conflict reload', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop editor keyboard input')
  await page.goto('/?editor-lsp&editor-persistence')
  const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  const events = page.getByTestId('editor-lsp-events')
  const uri = 'file:///workspace/project/src/App.tsx'
  await expect(events).toContainText(`"method":"textDocument/didOpen","uri":"${uri}","version":0`)

  await editor.getByTestId('wb-editor-surface').click()
  await page.keyboard.insertText('// LOCAL_LSP_EDIT\n')
  await expect(events).toContainText(`"method":"textDocument/didChange","uri":"${uri}"`)

  await expect(events).toContainText('LOCAL_LSP_EDIT')
  await page.keyboard.press('Control+s')
  await expect(page.getByTestId('editor-disk')).toContainText('"revision":"2"')

  await page.getByTestId('editor-trigger-conflict').click()
  await editor.getByTestId('wb-editor-conflict-theirs').click()
  await expect(editor).toContainText('export const fromDisk = true;')
  await expect(events).toContainText('export const fromDisk = true;')
  await page.getByTestId('editor-publish-diagnostic').click()
  await expect(page.getByTestId('editor-lsp-diagnostics')).toHaveText(uri)
  expect(JSON.parse((await events.textContent()) ?? '[]')).toEqual([
    expect.objectContaining({ method: 'textDocument/didOpen', uri, version: 0 }),
    expect.objectContaining({ method: 'textDocument/didChange', uri, version: 1 }),
    expect.objectContaining({ method: 'textDocument/didChange', uri, version: 2 }),
  ])
})

function paintedSyntaxRanges(host: Element, color: string): string[] {
  const ranges: string[] = []
  const collectHighlight = (name: string, highlight: Highlight): void => {
    for (const range of highlight) {
      const element = range.startContainer.parentElement
      if (!element || !host.contains(element)) continue
      if (getComputedStyle(element, `::highlight(${name})`).color !== color) continue
      const text = new Range()
      text.setStart(range.startContainer, range.startOffset)
      text.setEnd(range.endContainer, range.endOffset)
      ranges.push(text.toString())
    }
  }
  for (const [name, highlight] of CSS.highlights) {
    collectHighlight(name, highlight)
  }
  return ranges
}

async function probeComposerHeadingResize(composerEl: HTMLElement): Promise<{
  readonly widthChanged: boolean
  readonly stillConnected: boolean
  readonly mutations: readonly string[]
}> {
  const headingEl = composerEl.querySelector<HTMLElement>('[role="heading"][aria-level="1"]')
  const surfaceEl = composerEl.querySelector<HTMLElement>('[data-testid="wb-composer-surface"]')
  if (!headingEl || !surfaceEl) {
    return { widthChanged: false, stillConnected: false, mutations: ['missing-elements'] }
  }
  const beforeWidth = surfaceEl.getBoundingClientRect().width
  const records: string[] = []
  const observer = new MutationObserver((list) => {
    records.push(
      ...list.map(
        (mutation) =>
          `${mutation.attributeName}:${headingEl.getAttribute(mutation.attributeName ?? '') ?? ''}`,
      ),
    )
  })
  observer.observe(headingEl, { attributes: true, attributeFilter: ['aria-label', 'id'] })
  const previousWidth = composerEl.style.width
  composerEl.style.width = `${Math.max(220, Math.round(beforeWidth) - 120)}px`
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const resizedWidth = surfaceEl.getBoundingClientRect().width
  const stillConnected = headingEl.isConnected
  composerEl.style.width = previousWidth
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  observer.disconnect()
  return { widthChanged: resizedWidth < beforeWidth - 20, stillConnected, mutations: records }
}

test('paints TSX and SCSS syntax with an imported VS Code theme', async ({ page, browserName }) => {
  test.skip(
    browserName !== 'chromium',
    'Computed highlight pseudo-element colors are checked in Chromium',
  )

  const release = Promise.withResolvers<void>()
  let heldWorkers = 0
  await page.route('**/treeSitter.worker-*', async (route) => {
    heldWorkers++
    await release.promise
    await route.continue()
  })
  const tsx = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]')
  const greeting = '"Shared Workbench Ready"'
  try {
    await page.goto('/?imported-editor-theme', { waitUntil: 'domcontentloaded' })
    await expect(tsx).toHaveAttribute('data-status', 'ready')
    await expect.poll(() => heldWorkers).toBeGreaterThan(0)
    await expect
      .poll(() => tsx.evaluate(paintedSyntaxRanges, 'rgb(11, 122, 75)'))
      .toContain(greeting)
    await page.getByTestId('toggle-mode').click()
    await expect
      .poll(() => tsx.evaluate(paintedSyntaxRanges, 'rgb(157, 224, 154)'))
      .toContain(greeting)
  } finally {
    release.resolve()
  }
  await expect.poll(() => tsx.evaluate(paintedSyntaxRanges, 'rgb(166, 91, 39)')).toContain(greeting)

  await page.getByRole('tab', { name: 'card.scss' }).click()
  const scss = page.locator('[data-wb-editor][data-document-id="src/card.scss"]')
  await expect(scss).toHaveAttribute('data-status', 'ready')
  await expect
    .poll(async () => {
      const ranges = await scss.evaluate(paintedSyntaxRanges, 'rgb(3, 151, 167)')
      return ranges.filter((range) => range === '$accent').length
    })
    .toBe(2)
})

for (const host of HARNESS_HOSTS) {
  test(`editor-theme-and-groups on ${host.name}`, async ({ page }, testInfo) => {
    const errors = await openHarness(page, host.path)

    const isTouch = isTouchProject(testInfo)
    if (isTouch) {
      await page.getByTestId('mobile-pane-editor').tap()
    }

    // Live Singapore editor mounts inside EditorGroupLayout and shows App.tsx.
    const editorView = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first()
    await expect(editorView).toHaveAttribute('data-status', 'ready', { timeout: 10000 })
    await expect(editorView).toHaveAttribute('data-analysis-allowed', 'true')
    await expect(page.getByTestId('wb-lsp-status')).toContainText('1E · 0W')

    // Toggle theme and verify Singapore editor stays healthy with zero errors.
    await page.getByTestId('toggle-mode').click()

    if (!isTouch) {
      // Unsaved draft preservation across tab switches (without clobbering sibling tabs).
      await editorView.getByTestId('wb-editor-surface').click()
      await page.keyboard.type('// UNSAVED_DRAFT_MARKER\n')
      await expect(editorView).toContainText('UNSAVED_DRAFT_MARKER')
      await page.locator('[data-testid="wb-editor-tab-src/styles.css"] button[role="tab"]').click()
      const stylesView = page.locator('[data-wb-editor][data-document-id="src/styles.css"]').first()
      await expect(stylesView).toHaveAttribute('data-status', 'ready', { timeout: 10000 })
      await expect(stylesView).toContainText('@layer workbench-app')
      await page.locator('[data-testid="wb-editor-tab-src/App.tsx"] button[role="tab"]').click()
      await expect(
        page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first(),
      ).toContainText('UNSAVED_DRAFT_MARKER')

      // Dragging a tab shows edge drop overlay and Escape cancels cleanly without leaving overlay behind.
      const dragTab = page
        .locator('[data-testid="wb-editor-tab-src/App.tsx"] button[role="tab"]')
        .first()
      const dragBox = await dragTab.boundingBox()
      expect(dragBox).not.toBeNull()
      await page.mouse.move(dragBox!.x + 8, dragBox!.y + dragBox!.height / 2)
      await page.mouse.down()
      await page.mouse.move(dragBox!.x + 18, dragBox!.y + dragBox!.height / 2, {
        steps: 4,
      })
      await expect(page.getByTestId('wb-group-drop-overlay-main')).toBeVisible()
      await page.keyboard.press('Escape')
      await page.mouse.up()
      await expect(page.getByTestId('wb-group-drop-overlay-main')).toHaveCount(0)

      // Split groups: clicking Split editor creates a second group side-by-side and preserves both drafts.
      await expect(page.locator('[data-wb-editor-group]')).toHaveCount(1)
      await expect(async () => {
        await page.getByTestId('editor-split-right').click()
        await expect(page.locator('[data-wb-editor-group]')).toHaveCount(2, { timeout: 250 })
      }).toPass({ timeout: 5000 })
      await expect(
        page
          .locator('[data-wb-editor-group="main"] [data-wb-editor][data-document-id="src/App.tsx"]')
          .first(),
      ).toContainText('UNSAVED_DRAFT_MARKER')
      await expect(
        page
          .locator(
            '[data-wb-editor-group]:not([data-wb-editor-group="main"]) [data-wb-editor][data-document-id="src/styles.css"]',
          )
          .first(),
      ).toContainText('@layer workbench-app')

      // DiagnosticPeek opens, focuses dialog, and closes cleanly on Escape.
      await page.getByTestId('editor-toggle-peek').click()
      const peek = page.getByTestId('wb-diagnostic-peek')
      await expect(peek).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(peek).toHaveCount(0)

      // Conflict bar appears and Take theirs replaces buffer with disk text.
      await page.getByTestId('editor-trigger-conflict').click()
      await expect(page.getByTestId('wb-editor-conflict-bar')).toBeVisible()
      await page.getByTestId('wb-editor-conflict-theirs').click()
      await expect(page.getByTestId('wb-editor-conflict-bar')).toHaveCount(0)
      await expect(
        page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first(),
      ).toContainText('export const fromDisk = true;')

      // Large file (>2 MiB) disables analysis and displays the large-file tier notice.
      await page.getByTestId('editor-open-large').click()
      await expect(page.getByTestId('wb-editor-large-file-notice')).toBeVisible({ timeout: 10000 })
      await expect(
        page.locator('[data-wb-editor][data-document-id="logs/large.log"]').first(),
      ).toHaveAttribute('data-analysis-allowed', 'false')

      // Diff view toggles on, synchronizes split scroll via onDidScroll, and supports stacked mode.
      await page.getByTestId('editor-toggle-diff').click()
      await expect(page.getByTestId('wb-diff-view')).toBeVisible()
      const oldPane = page.getByTestId('wb-diff-pane-old')
      const newPane = page.getByTestId('wb-diff-pane-new')
      await expect(oldPane).toBeVisible()
      await expect(newPane).toBeVisible()
      const originalInput = oldPane.getByLabel('Diff old: src/App.tsx')
      const modifiedInput = newPane.getByLabel('Diff split: src/App.tsx')
      await expect(originalInput).toBeAttached()
      await expect(modifiedInput).toBeAttached()
      const originalNode = await originalInput.elementHandle()
      await expect(oldPane).toContainText('Old Workbench')
      await expect(newPane).toContainText('Shared Workbench Ready')

      const divider = page.getByRole('separator', { name: 'Resize diff panes' })
      const start = (await divider.boundingBox())!
      const originalWidth = () => oldPane.evaluate((pane) => pane.clientWidth)
      const before = await originalWidth()
      await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
      await page.mouse.down()
      await page.mouse.move(start.x + 40, start.y + start.height / 2)
      await page.mouse.up()
      await expect.poll(originalWidth).toBeGreaterThan(before + 35)

      const resized = await originalWidth()
      const oldColor = await oldPane.evaluate((pane) => getComputedStyle(pane).color)
      await page.getByTestId('toggle-mode').click()
      await expect
        .poll(() => oldPane.evaluate((pane) => getComputedStyle(pane).color))
        .not.toBe(oldColor)
      await expect.poll(originalWidth).toBe(resized)
      expect(await originalNode.evaluate((node) => node.isConnected)).toBe(true)

      const readPaneScrollTop = async (paneLocator: typeof oldPane): Promise<number> => {
        return await paneLocator.evaluate((pane) => {
          const candidates = [pane, ...Array.from(pane.querySelectorAll<HTMLElement>('*'))]
          return Math.max(...candidates.map((el) => el.scrollTop))
        })
      }

      const oldBox = await oldPane.boundingBox()
      const newBox = await newPane.boundingBox()
      expect(oldBox).not.toBeNull()
      expect(newBox).not.toBeNull()
      await page.mouse.move(oldBox!.x + oldBox!.width / 2, oldBox!.y + oldBox!.height / 2)
      await page.mouse.wheel(0, 320)
      await expect.poll(() => readPaneScrollTop(newPane)).toBeGreaterThan(40)

      // Reverse direction: scrolling `new` back to top syncs `old` back to top (no dropped scroll).
      await page.mouse.move(newBox!.x + newBox!.width / 2, newBox!.y + newBox!.height / 2)
      await page.mouse.wheel(0, -400)
      await expect.poll(() => readPaneScrollTop(oldPane)).toBeLessThan(10)

      // Scroll `new` down again to the same area to confirm no stale echo suppression blocks re-entry.
      await page.mouse.wheel(0, 320)
      await expect.poll(() => readPaneScrollTop(oldPane)).toBeGreaterThan(40)

      await page.getByTestId('editor-diff-mode').click()
      await expect(page.getByTestId('wb-diff-pane-stacked')).toBeVisible()
      await expect(page.getByLabel('Diff stacked: src/App.tsx')).toBeAttached()
      await page.getByTestId('editor-diff-mode').click()
      await expect.poll(originalWidth).toBe(resized)
      await page.getByTestId('editor-toggle-diff').click()
    }

    expect(errors).toEqual([])
  })

  test(`markdown-composer on ${host.name}`, async ({ page }, testInfo) => {
    const errors = await openHarness(page, host.path)

    if (isTouchProject(testInfo)) {
      await page.getByTestId('mobile-pane-editor').tap()
    }

    const composer = page.getByTestId('wb-markdown-composer')
    await expect(composer).toBeVisible()
    await expect(page.getByTestId('wb-composer-placeholder')).toBeVisible()

    // Accessible name "Message" is wired to Singapore's prose input.
    const messageInput = composer.getByLabel('Message')
    await expect(messageInput).toBeAttached()

    // Focus composer, type @app -> mention popup opens; focusing an option and pressing Escape dismisses it.
    await composer.getByTestId('wb-composer-surface').click()
    await page.keyboard.type('Inspect @app')
    const mentionMenu = page.getByTestId('wb-composer-mention-menu')
    await expect(mentionMenu).toBeVisible()
    const firstMentionOption = mentionMenu.locator('[role="option"]').first()
    await firstMentionOption.focus()
    await expect(firstMentionOption).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(mentionMenu).toHaveCount(0)

    // Re-open mention popup and press Enter to insert atomic @src/App.tsx chip.
    await page.keyboard.press('Backspace')
    await page.keyboard.type('p')
    await expect(mentionMenu).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(composer.locator('[data-wb-mention-chip="src/App.tsx"]')).toBeVisible()

    // Atomic single-Backspace deletes the entire @src/App.tsx token with zero partial residue.
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Backspace')
    await expect(composer.locator('[data-wb-mention-chip="src/App.tsx"]')).toHaveCount(0)
    await expect(page.getByTestId('composer-text-probe')).toHaveText('"Inspect "')

    // Select comma-containing path via @ popup AND drop bracket-containing path; both render atomic chips and submit intact.
    await page.keyboard.type('@a,b')
    await expect(page.getByTestId('wb-composer-mention-menu')).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(composer.locator('[data-wb-mention-chip="src/a,b.ts"]')).toBeVisible()

    await composer.evaluate((el) => {
      const dt = new DataTransfer()
      dt.setData('application/x-workbench-paths', JSON.stringify(['docs/closing ] bracket.md']))
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
    })
    await expect(
      composer.locator('[data-wb-mention-chip="docs/closing ] bracket.md"]'),
    ).toBeVisible()

    // Slash command popup inserts command text.
    await page.keyboard.type('/fi')
    await expect(page.getByTestId('wb-composer-slash-menu')).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('composer-command-probe')).toContainText('fix')

    // IME composition Enter on the editor input must NOT submit or prevent default.
    const imeDefaultPrevented = await messageInput.evaluate((el) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      })
      el.dispatchEvent(event)
      return event.defaultPrevented
    })
    expect(imeDefaultPrevented).toBe(false)
    await expect(page.getByTestId('composer-submit-probe')).toContainText('submitted: none')

    // Submit prompt on Enter -> emits both tricky mention paths intact and clears composer.
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('composer-submit-probe')).toContainText(
      '[src/a,b.ts | docs/closing ] bracket.md]',
    )
    await expect(page.getByTestId('wb-composer-placeholder')).toBeVisible()

    if (!isTouchProject(testInfo)) {
      // Presentation mode switching: reveal -> visual -> source -> reveal toggles Markdown projection and @file chips.
      const surface = composer.getByTestId('wb-composer-surface')
      await surface.click()
      await page.keyboard.type('# Heading')
      await page.keyboard.press('Shift+Enter')
      await page.keyboard.type('Check **bold** and @app')
      await expect(page.getByTestId('wb-composer-mention-menu')).toBeVisible()
      await page.keyboard.press('Enter')

      const headingRow = composer.locator('[role="heading"][aria-level="1"]')
      const appChip = composer.locator('[data-wb-mention-chip="src/App.tsx"]')

      // In reveal mode with caret at end of line 2: # and ** are hidden, chip is rendered.
      await expect(composer).toHaveAttribute('data-presentation', 'reveal')
      await expect(headingRow).toBeVisible({ timeout: 10000 })
      await expect(headingRow).toHaveText('Heading')
      await expect(surface).not.toContainText('**bold**')
      await expect(surface).toContainText('bold')
      await expect(appChip).toBeVisible()

      // Move caret inside **bold** (ArrowLeft past trailing space, atomic chip, " and ", and "**" + "d").
      for (let i = 0; i < 8; i += 1) {
        await page.keyboard.press('ArrowLeft')
      }
      await expect(surface).toContainText('**bold**')
      await expect(appChip).toBeVisible()

      // Switch to visual mode: Markdown markers stay hidden even while caret is inside bold, chip stays visible.
      await page.getByTestId('composer-mode-visual').click()
      await expect(composer).toHaveAttribute('data-presentation', 'visual')
      await expect(surface).not.toContainText('**bold**')
      await expect(headingRow).toHaveText('Heading')
      await expect(appChip).toBeVisible()

      // Switch to source mode: raw Markdown + raw @src/App.tsx text appear, heading role and chip disappear.
      await page.getByTestId('composer-mode-source').click()
      await expect(composer).toHaveAttribute('data-presentation', 'source')
      await expect(headingRow).toHaveCount(0)
      await expect(appChip).toHaveCount(0)
      await expect(surface).toContainText('# Heading')
      await expect(surface).toContainText('**bold**')
      await expect(surface).toContainText('@src/App.tsx')

      // Switch back to reveal mode: Markdown projection and @file chip both return.
      await page.getByTestId('composer-mode-reveal').click()
      await expect(composer).toHaveAttribute('data-presentation', 'reveal')
      await expect(headingRow).toBeVisible()
      await expect(appChip).toBeVisible()

      // Submit and verify prompt history ArrowUp recalls the submitted Markdown prompt intact.
      await surface.click()
      await page.keyboard.press('Enter')
      await expect(page.getByTestId('composer-submit-probe')).toContainText(
        'Check **bold** and @src/App.tsx',
      )
      await expect(page.getByTestId('composer-submit-probe')).toContainText('[src/App.tsx]')
      await page.keyboard.press('ArrowUp')
      await expect(page.getByTestId('composer-text-probe')).toContainText('# Heading')
      await expect(appChip).toBeVisible()
      await page.keyboard.press('Escape')
      await page.keyboard.press('ArrowDown')
      await expect(page.getByTestId('wb-composer-placeholder')).toBeVisible()

      // Heading containing a mention inside a Markdown link preserves the visible mention in its accessible heading name
      // without double-writing attributes during layout updates.
      await page.getByTestId('composer-mode-visual').click()
      await surface.click()
      await page.keyboard.insertText('# [docs](@src/App.tsx)')
      await expect(appChip).toBeVisible()
      await expect(headingRow).toHaveText('[docs](@App.tsx)')
      await expect(headingRow).toHaveAttribute('aria-label', '[docs](@App.tsx)')

      const layoutProbe = await composer.evaluate(probeComposerHeadingResize)
      expect(layoutProbe).toEqual({ widthChanged: true, stillConnected: true, mutations: [] })

      // Multiline Setext headings preserve both lines and mention chip labels whether the mention is on line 1 or line 2.
      await page.keyboard.press('Enter')
      await page.keyboard.insertText('First @src/App.tsx\nsecond line\n===')
      await expect(page.getByTestId('composer-text-probe')).toHaveText(
        '"First @src/App.tsx\\nsecond line\\n==="',
      )
      await expect(appChip).toBeVisible()
      await expect(headingRow).toHaveAttribute('aria-label', 'First @App.tsx second line')

      await page.keyboard.press('Enter')
      await page.keyboard.insertText('First line\nsecond @src/App.tsx\n===')
      await expect(page.getByTestId('composer-text-probe')).toHaveText(
        '"First line\\nsecond @src/App.tsx\\n==="',
      )
      await expect(appChip).toBeVisible()
      await expect(headingRow).toHaveAttribute('aria-label', 'First line second @App.tsx')

      // Markdown-wrapped mention renders as a chip while inline-code mention stays literal code, and
      // completing **@App|** inside bold delimiters inserts **@src/App.tsx** with no trailing space.
      await page.keyboard.press('Enter')
      await page.keyboard.insertText('Review **@src/App.tsx** and `@src/App.tsx`.')
      await expect(appChip).toHaveCount(1)
      await expect(surface).not.toContainText('**')
      await page.keyboard.press('Enter')
      await expect(page.getByTestId('composer-submit-probe')).toContainText('[src/App.tsx]')

      await page.getByTestId('composer-mode-reveal').click()
      await surface.click()
      // Place the caret by typing the query before the closing markers. A rendered
      // delimiter and its two source characters can take different numbers of arrow presses.
      await page.keyboard.insertText('**')
      await page.keyboard.press('Home')
      await page.keyboard.type('**@App')
      await expect(page.getByTestId('composer-text-probe')).toHaveText('"**@App**"')
      await expect(page.getByTestId('wb-composer-mention-menu')).toBeVisible()
      await page.keyboard.press('Enter')
      await expect(page.getByTestId('composer-text-probe')).toHaveText('"**@src/App.tsx**"')
      await expect(appChip).toHaveCount(1)

      // Quoted tilde fence suppresses mention chip and submit mention extraction.
      await page.keyboard.press('Enter')
      await page.keyboard.insertText('> ~~~ts\n> @src/App.tsx\n> ~~~')
      await expect(appChip).toHaveCount(0)
      await page.keyboard.press('Enter')
      await expect(page.getByTestId('composer-submit-probe')).toContainText('[]')

      // 4-space indented backticks do not become an unclosed fence on submit; chip and payload agree.
      await page.keyboard.insertText('    ```\n@src/App.tsx ')
      await expect(appChip).toHaveCount(1)
      await page.keyboard.press('Enter')
      await expect(page.getByTestId('composer-submit-probe')).toContainText(
        '    ```\n@src/App.tsx [src/App.tsx]',
      )

      // List continuation fence, padded list-marker fence, quote-in-list fence, and escaped
      // first-of-two backticks each exclude the inside mention and emit only the outside mention.
      const cssChip = composer.locator('[data-wb-mention-chip="src/styles.css"]')
      for (const sample of [
        '- Item\n  ~~~ts\n  @src/styles.css\n- @src/App.tsx outside',
        '-   Item\n    ~~~ts\n    @src/styles.css\n  @src/App.tsx outside',
        '> -   Item\n>\n>     ~~~ts\n>     @src/styles.css\n> @src/App.tsx outside',
        '- -\tItem\n    ~~~ts\n    @src/styles.css\n  @src/App.tsx outside',
        '- > ~~~ts\n  > @src/styles.css\n  > ~~~\n@src/App.tsx outside',
        'See \\``read @src/styles.css` then @src/App.tsx outside',
      ]) {
        await page.keyboard.insertText(sample)
        await expect(cssChip).toHaveCount(0)
        await expect(appChip).toHaveCount(1)
        await page.keyboard.press('Enter')
        await expect(page.getByTestId('composer-submit-probe')).toHaveText(
          `submitted: ${sample} [src/App.tsx]`,
        )
      }
    }

    expect(errors).toEqual([])
  })

  test(`markdown-composer link activation and suggestion navigation on ${host.name}`, async ({
    page,
  }, testInfo) => {
    test.skip(isTouchProject(testInfo), 'Uses desktop keyboard navigation and popup focus')
    const errors = await openHarness(page, host.path)

    const composer = page.getByTestId('wb-markdown-composer')
    const surface = composer.getByTestId('wb-composer-surface')
    const appChip = composer.locator('[data-wb-mention-chip="src/App.tsx"]')

    // Focused popup option: ArrowDown moves both highlight and focus, so native Enter inserts the second suggestion.
    await surface.click()
    await page.keyboard.type('@')
    const mentionMenu = page.getByTestId('wb-composer-mention-menu')
    await expect(mentionMenu).toBeVisible()
    const firstOption = mentionMenu.locator('[role="option"]').nth(0)
    const secondOption = mentionMenu.locator('[role="option"]').nth(1)
    await firstOption.focus()
    await expect(firstOption).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(secondOption).toBeFocused()
    await expect(secondOption).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.press('Enter')
    await expect(composer.locator('[data-wb-mention-chip="src/styles.css"]')).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('composer-submit-probe')).toContainText(
      '@src/styles.css [src/styles.css]',
    )

    // Markdown link + overlapping mention in visual mode: [docs](...) renders an anchor,
    // [Open @src/App.tsx](...) keeps its atomic chip, and Enter on the focused anchor opens the link
    // without submitting or clearing the composer.
    await page.getByTestId('composer-mode-visual').click()
    await page
      .context()
      .route('https://example.com/**', (route) =>
        route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Docs</title>' }),
      )
    await surface.click()
    await page.keyboard.insertText(
      'See [docs](https://example.com) and [Open @src/App.tsx](https://example.com)',
    )
    const link = composer.locator('a.editor-markdown-link', { hasText: 'docs' })
    await expect(link).toBeVisible({ timeout: 10000 })
    await expect(appChip).toBeVisible()
    await expect(page.getByTestId('composer-text-probe')).toContainText(
      'See [docs](https://example.com)',
    )

    await link.focus()
    await expect(link).toBeFocused()
    const focusedBeforeEnter = await link.evaluate((el) => document.activeElement === el)
    expect(focusedBeforeEnter, 'Markdown link lost focus before Enter was dispatched').toBe(true)

    const popupPromise = page.waitForEvent('popup')
    await link.press('Enter')
    const popup = await popupPromise
    await expect(popup).toHaveTitle('Docs')
    await popup.close()
    await expect(page.getByTestId('composer-submit-probe')).toContainText(
      '@src/styles.css [src/styles.css]',
    )
    await expect(page.getByTestId('composer-text-probe')).toContainText(
      'See [docs](https://example.com)',
    )
    expect(errors).toEqual([])
  })
}

test('submits and recalls history in MarkdownComposer when mounted inside a same-origin iframe', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop keyboard shortcuts')
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))

  await page.goto('/?composer-iframe')
  await expect(page.getByTestId('harness-ready')).toBeVisible()

  const frame = page.frameLocator('[data-testid="composer-iframe"]')
  const composer = frame.getByTestId('wb-markdown-composer')
  const messageInput = composer.getByLabel('Iframe Message')
  await expect(composer).toBeVisible()
  await expect(messageInput).toBeAttached()

  await composer.getByTestId('wb-composer-surface').click()
  await expect(messageInput).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('iframe-submit-probe')).toHaveText(
    'submitted: Hello from iframe []',
  )
  await expect(frame.getByTestId('wb-composer-placeholder')).toBeVisible()

  await page.keyboard.press('ArrowUp')
  await expect(composer.getByTestId('wb-composer-surface')).toContainText('previous iframe prompt')

  // With mentionItems omitted (heuristic matching) in visual mode, multiline bracket syntax @[\n# Heading\n]
  // must not suppress Markdown heading projection inside it.
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('Start @[\n# Heading\n]')
  const iframeHeading = composer.locator('[role="heading"][aria-level="1"]')
  await expect(iframeHeading).toBeVisible({ timeout: 10000 })
  await expect(iframeHeading).toHaveText('Heading')
  expect(errors).toEqual([])
})

test('mobile-touch-webkit never focuses Singapore editor on file-tab tap', async ({
  page,
}, testInfo) => {
  test.skip(!isTouchProject(testInfo), 'Touch focus assertion runs on webkit-touch')

  await page.goto('/')
  await expect(page.getByTestId('harness-ready')).toBeVisible()

  const editorView = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first()
  await expect(editorView).toHaveAttribute('data-status', 'ready', { timeout: 10000 })

  // Focus Singapore editor explicitly via tap on the editor surface first.
  await editorView.getByTestId('wb-editor-surface').tap()
  const activeBeforeTabTap = await page.evaluate(() => {
    const active = document.activeElement
    return Boolean(active?.closest('[data-wb-editor]'))
  })
  expect(activeBeforeTabTap).toBe(true)

  // Tapping another Singapore file tab blurs the editor input and NEVER focuses the new editor!
  await page.locator('[data-testid="wb-editor-tab-src/styles.css"] button[role="tab"]').tap()
  await expect(
    page.locator('[data-wb-editor][data-document-id="src/styles.css"]').first(),
  ).toHaveAttribute('data-status', 'ready', { timeout: 10000 })

  const focusedInsideEditorAfterTap = await page.evaluate(() => {
    const active = document.activeElement
    return Boolean(active?.closest('.wb-editor-surface'))
  })
  expect(focusedInsideEditorAfterTap).toBe(false)
})
