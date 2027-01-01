import { expect, test } from '@playwright/test'
import { HARNESS_HOSTS, isTouchProject, openHarness } from './harness'

for (const host of HARNESS_HOSTS) {
  test(`tree-interactions on ${host.name}`, async ({ page }, testInfo) => {
    const errors = await openHarness(page, host.path)

    const isTouch = isTouchProject(testInfo)
    if (isTouch) {
      // Pre-focus editor input on Editor pane, switch to Files, tap CLAUDE.md -> focus=false and editor not focused.
      const editorInput = page.getByTestId('mock-editor-input')
      await editorInput.focus()
      await page.getByTestId('mobile-pane-explorer').tap()
      const claudeRow = page.getByTestId('wb-tree-row-CLAUDE.md')
      await expect(claudeRow).toBeVisible()
      await claudeRow.tap()
      await expect(page.getByTestId('focus-decision')).toContainText('focus=false')
      await expect(editorInput).not.toBeFocused()

      // Switch back to Files pane and exercise Lazy retry on touch.
      await page.getByTestId('mobile-pane-explorer').tap()
      await page.getByTestId('tree-mode-lazy').tap()
      const retryBtn = page.getByTestId('wb-tree-retry-remote-logs')
      await expect(retryBtn).toBeVisible()
      await retryBtn.tap()
      await expect(page.getByTestId('wb-tree-row-remote-logs/server.log')).toBeVisible()
      expect(errors).toEqual([])
      return
    }

    // Populated tree exposes an initial keyboard Tab stop before any click.
    await expect(page.locator('[data-wb-tree-scroller] [tabindex="0"]')).toHaveCount(1)

    // Compact folder chain (features/editor under src) with per-segment drop targets + Git badges & ignored dimming.
    const compactRow = page.getByTestId('wb-tree-row-src/features/editor')
    await expect(compactRow).toBeVisible()
    await expect(page.getByTestId('wb-tree-segment-src/features')).toBeVisible()
    await expect(page.getByTestId('wb-tree-segment-src/features/editor')).toBeVisible()
    await expect(compactRow.locator('[data-wb-git-dot="true"]')).toBeVisible()

    // Dragging src/App.test.tsx onto docs issues exactly one move into docs/ (never a second move to root).
    const appTestRow = page.getByTestId('wb-tree-row-src/App.test.tsx')
    const docsRow = page.getByTestId('wb-tree-row-docs')
    await appTestRow.dragTo(docsRow)
    await expect(page.getByTestId('wb-tree-row-docs/App.test.tsx')).toBeVisible()
    await expect(page.getByTestId('wb-tree-row-App.test.tsx')).toHaveCount(0)

    // ArrowLeft on expanded compact chain collapses src/features and transfers focus to src/features.
    await compactRow.focus()
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByTestId('wb-tree-row-src/features')).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(compactRow).toBeVisible()

    const appRow = page.getByTestId('wb-tree-row-src/features/editor/App.tsx')
    await expect(appRow).toBeVisible()
    await expect(appRow.locator('.wb-tree-git-badge')).toHaveText('M')

    const ignoredRow = page.getByTestId('wb-tree-row-node_modules')
    await expect(ignoredRow).toHaveAttribute('data-ignored', 'true')

    // The first Right opens only the outer folder of this compact row.
    await ignoredRow.focus()
    await page.keyboard.press('ArrowRight')
    await expect(page.getByTestId('wb-tree-row-node_modules/example-pkg')).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(ignoredRow).toBeFocused()
    await expect(ignoredRow).toHaveAttribute('aria-expanded', 'false')

    // Contiguous multi-select pill edges via Shift-click.
    const claudeRow = page.getByTestId('wb-tree-row-CLAUDE.md')
    const licenseRow = page.getByTestId('wb-tree-row-LICENSE')
    const packageRow = page.getByTestId('wb-tree-row-package.json')
    await claudeRow.click()
    await packageRow.click({ modifiers: ['Shift'] })
    await expect(claudeRow).toHaveAttribute('data-selection-edge', 'start')
    await expect(licenseRow).toHaveAttribute('data-selection-edge', 'middle')
    await expect(packageRow).toHaveAttribute('data-selection-edge', 'end')

    // Clicking a file on desktop focuses the editor; focusing the tree and pressing ArrowDown switches to keyboard modality.
    await claudeRow.click()
    await expect(page.getByTestId('mock-editor-input')).toBeFocused()
    await claudeRow.focus()
    await page.keyboard.press('ArrowDown')
    await expect(page.locator('[data-wb-tree-scroller]')).toHaveAttribute(
      'data-focus-modality',
      'keyboard',
    )
    await expect(licenseRow).toBeFocused()

    // F2 inline rename validates duplicates and commits valid renames.
    await page.keyboard.press('F2')
    const renameInput = page.getByTestId('wb-tree-inline-input')
    await expect(renameInput).toBeVisible()
    await renameInput.fill('README.md')
    await expect(renameInput).toHaveAttribute('aria-invalid', 'true')
    await expect(page.locator('.wb-inline-rename-error')).toContainText('already exists')
    await renameInput.fill('LICENSE.txt')
    await renameInput.press('Enter')
    await expect(page.getByTestId('wb-tree-row-LICENSE.txt')).toBeVisible()

    // Inline filter hides ignored node_modules and filters visible entries, Escape clears and restores.
    const filterInput = page.getByLabel('Filter files')
    await filterInput.fill('CLAUDE')
    await expect(claudeRow).toBeVisible()
    await expect(ignoredRow).toBeHidden()
    await filterInput.fill('')

    // Lazy directory error + Retry recovery.
    await page.getByTestId('tree-mode-lazy').click()
    const retryBtn = page.getByTestId('wb-tree-retry-remote-logs')
    await expect(retryBtn).toBeVisible()
    await retryBtn.click()
    await expect(page.getByTestId('wb-tree-row-remote-logs/server.log')).toBeVisible()

    // 50,000-file scale mode: scrolls cleanly and pins sticky ancestor header (`packages`).
    await page.getByTestId('tree-mode-50k').click()
    const scroller = page.locator('[data-wb-tree-scroller]')
    await expect(scroller).toBeVisible()
    await scroller.evaluate((el) => {
      el.scrollTop = 260
      el.dispatchEvent(new Event('scroll'))
    })
    await expect(page.getByTestId('wb-tree-sticky-packages')).toBeVisible()

    expect(errors).toEqual([])
  })
}

test('drags the compact ancestor even when its child is selected', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses native drag and drop')
  const errors = await openHarness(page, '/')
  await page.getByTestId('wb-tree-segment-src/features/editor').click()
  const source = page.getByTestId('wb-tree-segment-src/features')
  await source.dragTo(page.getByTestId('wb-tree-row-docs'))
  await expect(page.getByTestId('wb-tree-row-docs/features/editor')).toBeVisible()
  await expect(page.getByTestId('wb-tree-row-docs/editor')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('replaces the workspace before its first indexed snapshot arrives', async ({
  page,
}, testInfo) => {
  await page.goto('/?tree-audit=workspaces')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-explorer').tap()
  const active = page.getByRole('tree', { name: 'Active workspace' })
  const neighbor = page.getByRole('tree', { name: 'Neighbor workspace' })

  await expect(active.getByRole('treeitem', { name: 'first.txt' })).toBeVisible()
  await active.getByRole('treeitem', { name: 'shared.txt' }).click()
  await expect(active.getByRole('treeitem', { name: 'shared.txt' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await page.getByRole('button', { name: 'Switch workspace' }).click()
  await expect(active.getByRole('treeitem')).toHaveCount(0)
  await expect(neighbor.getByRole('treeitem', { name: 'shared.txt' })).toBeVisible()
  await page.getByRole('button', { name: 'Load workspace' }).click()
  await expect(active.getByRole('treeitem', { name: 'second.txt' })).toBeVisible()
  await expect(active.getByRole('treeitem', { name: 'shared.txt' })).toHaveAttribute(
    'aria-selected',
    'false',
  )
})

test('touch drag hit testing is scoped to the source workspace', async ({ page }, testInfo) => {
  test.skip(!isTouchProject(testInfo))
  await page.goto('/?tree-audit=workspaces')
  await page.getByTestId('mobile-pane-explorer').tap()
  const active = page.getByRole('tree', { name: 'Active workspace' })
  const neighbor = page.getByRole('tree', { name: 'Neighbor workspace' })
  const source = active.getByRole('treeitem', { name: 'shared.txt' })

  async function touchDragTo(
    dest: ReturnType<typeof source.getByRole>,
    pointerId: number,
  ): Promise<void> {
    const start = await source.boundingBox()
    const end = await dest.boundingBox()
    if (!start || !end) throw new Error('Expected visible drag endpoints')
    const position = (box: typeof start) => ({
      clientX: box.x + 24,
      clientY: box.y + box.height / 2,
    })
    const pointer = { bubbles: true, cancelable: true, pointerType: 'touch', pointerId }
    await source.dispatchEvent('pointerdown', { ...pointer, ...position(start) })
    await expect(active).toHaveAttribute('data-touch-dragging', 'true')
    await source.dispatchEvent('pointermove', { ...pointer, ...position(end) })
    await source.dispatchEvent('pointerup', { ...pointer, ...position(end) })
    await expect(active).not.toHaveAttribute('data-touch-dragging', 'true')
  }

  await touchDragTo(neighbor.getByRole('treeitem', { name: 'dest' }), 1)
  await expect(source).toBeVisible()
  await expect(neighbor.getByRole('treeitem', { name: 'shared.txt' })).toBeVisible()
  await touchDragTo(active.getByRole('treeitem', { name: 'dest' }), 2)
  await expect(active.getByTestId('wb-tree-row-dest/shared.txt')).toBeVisible()
})

test('context-menu delete uses visible targets and retries only unfinished paths', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo))
  await page.goto('/?tree-audit=delete')
  const tree = page.getByRole('tree', { name: 'Delete workspace' })
  const alpha = tree.getByRole('treeitem', { name: 'alpha.txt' })
  const beta = tree.getByRole('treeitem', { name: 'beta.txt' })
  const gamma = tree.getByRole('treeitem', { name: 'gamma.txt' })
  await alpha.focus()
  await page.keyboard.press('Control+a')
  await page.getByRole('textbox', { name: 'Filter files' }).fill('alpha')
  await alpha.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  const dialog = page.getByRole('alertdialog')
  const paths = dialog.getByLabel('Paths to delete')
  await expect(paths).toHaveText('alpha.txt')
  await dialog.getByRole('button', { name: 'Cancel' }).click()

  await page.getByRole('textbox', { name: 'Filter files' }).fill('')
  await gamma.click({ modifiers: ['Control'] })
  await beta.focus()
  await page.keyboard.press('Delete')
  await expect(paths).toHaveText(/alpha.txt\s+beta.txt/)
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(dialog.getByRole('alert')).toHaveText('Beta is busy')
  await expect(paths).toHaveText('beta.txt')
  await dialog.getByRole('button', { name: 'Retry' }).click()

  await expect(dialog).toBeHidden()
  await expect(beta).toHaveCount(0)
  await expect(alpha).toBeVisible()
  await expect(gamma).toBeVisible()
})

test('checked delete leaves a replacement at the confirmed path intact', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo))
  await page.goto('/?tree-audit=replacement')
  const alpha = page.getByRole('treeitem', { name: 'alpha.txt' })
  await alpha.click()
  await page.keyboard.press('Delete')
  const dialog = page.getByRole('alertdialog')
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(dialog.getByRole('alert')).toHaveText(
    'alpha.txt changed since it was selected for deletion',
  )
  await dialog.getByRole('button', { name: 'Retry' }).click()
  await expect(dialog.getByRole('alert')).toHaveText(
    'alpha.txt changed since it was selected for deletion',
  )
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(alpha).toBeVisible()
})

test('deletes a lazy search result without loading its directory', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo))
  await page.goto('/?tree-audit=lazy-delete')
  await page.getByRole('textbox', { name: 'Filter files' }).fill('needle')
  const needle = page.getByRole('treeitem', { name: 'needle.txt' })
  await needle.click()
  await page.keyboard.press('Delete')
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.getByLabel('Paths to delete')).toHaveText('closed/needle.txt')
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(needle).toHaveCount(0)
  await expect(page.getByTestId('lazy-delete-directory-state')).toHaveText('idle')
})

test('confirms 500 deletes through the adapter with bounded projections', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo))
  await page.goto('/?tree-audit=bulk')
  const projections = page.getByTestId('bulk-projections')
  await page.getByRole('treeitem', { name: 'item-0.txt' }).focus()
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Delete')
  const dialog = page.getByRole('alertdialog', { name: 'Delete 500 items?' })
  await expect(dialog).toBeVisible()
  const before = Number(await projections.textContent())
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('bulk-confirmed-entries')).toHaveText('0')
  const rebuilds = Number(await projections.textContent()) - before
  expect(rebuilds).toBeGreaterThan(0)
  expect(rebuilds).toBeLessThanOrEqual(3)
})

test('keeps a 50,000-row selection windowed during a bulk drag', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop')
  await page.goto('/?tree-audit=scale')
  const tree = page.getByRole('tree', { name: 'Large workspace' })
  const source = tree.getByTestId('wb-tree-row-file-00000.txt')
  const dest = tree.getByTestId('wb-tree-row-dest')
  await source.focus()
  await page.keyboard.press('Control+a')
  await dest.click({ modifiers: ['Control'] })
  await expect(source).toHaveAttribute('aria-selected', 'true')
  await expect(dest).toHaveAttribute('aria-selected', 'false')

  const dataTransfer = await page.evaluateHandle(() => new DataTransfer())
  try {
    await source.dispatchEvent('dragstart', { dataTransfer })
    await dest.dispatchEvent('dragover', { dataTransfer })
    await expect(dest).toHaveAttribute('data-drop-target', 'true')
    expect(await tree.getByRole('treeitem').count()).toBeLessThan(120)
    await tree.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await expect(tree.getByTestId('wb-tree-row-file-49999.txt')).toBeInViewport()
    await expect(source).toHaveCount(1)
    expect(await tree.getByRole('treeitem').count()).toBeLessThan(120)
    await tree.evaluate((element) => {
      element.scrollTop = 0
    })
    await dest.dispatchEvent('drop', { dataTransfer })
  } finally {
    await dataTransfer.dispose()
  }
  await expect(tree.getByTestId('wb-tree-row-dest/file-00000.txt')).toBeVisible()
  await expect(source).toHaveCount(0)
  expect(await tree.getByRole('treeitem').count()).toBeLessThan(120)
})

test('keeps the first indexed recovery across a remount and makes it retryable', async ({
  page,
}, testInfo) => {
  await page.goto('/?tree-audit=path-state')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-explorer').tap()
  await expect(page.getByTestId('wb-tree-row-old.ts')).toBeVisible()
  await page.getByRole('button', { name: 'Force indexed gap' }).click()
  const requests = page.getByTestId('indexed-resync-requests')
  await expect(requests).toHaveText('1')
  const retry = page.getByTestId('wb-tree-retry-root')
  await expect(retry).toHaveCount(0)
  const toggle = page.getByRole('button', { name: 'Toggle observed tree' })
  await toggle.click()
  await expect(retry).toHaveCount(0)
  await toggle.click()
  await expect(page.getByTestId('wb-tree-row-old.ts')).toBeVisible()
  await page.getByRole('button', { name: 'Force indexed gap' }).click()
  await expect(requests).toHaveText('1')
  await page.getByRole('button', { name: 'Fail indexed recovery' }).click()
  await expect(retry).toBeVisible()

  await page.getByRole('button', { name: 'Publish stale snapshot' }).click()
  await expect(retry).toBeVisible()
  await retry.click()
  await expect(requests).toHaveText('2')
  await expect(retry).toHaveCount(0)
})

test('keeps an external move after a grouped indexed confirmation', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses desktop multiselect and drag events')
  await page.goto('/?tree-audit=indexed-confirmation')
  const alpha = page.getByTestId('wb-tree-row-alpha.ts')
  const beta = page.getByTestId('wb-tree-row-beta.ts')
  const dest = page.getByTestId('wb-tree-row-dest')
  await alpha.click()
  await beta.click({ modifiers: ['Control'] })
  await expect(alpha).toHaveAttribute('aria-selected', 'true')
  await expect(beta).toHaveAttribute('aria-selected', 'true')
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer())
  try {
    await alpha.dispatchEvent('dragstart', { dataTransfer })
    await dest.dispatchEvent('dragover', { dataTransfer })
    await dest.dispatchEvent('drop', { dataTransfer })
  } finally {
    await dataTransfer.dispose()
  }
  const movedAlpha = page.getByTestId('wb-tree-row-dest/alpha.ts')
  const movedBeta = page.getByTestId('wb-tree-row-dest/beta.ts')
  await expect(movedAlpha).toHaveAttribute('aria-selected', 'true')
  await expect(movedBeta).toHaveAttribute('aria-selected', 'true')
  const pending = page.getByTestId('pending-moves')
  await expect(pending).toHaveText('1')
  await page.getByRole('button', { name: 'Reverse first move externally' }).click()
  await page.getByRole('button', { name: 'Finish original move' }).click()
  await expect(pending).toHaveText('0')
  await expect(alpha).toHaveAttribute('aria-selected', 'true')
  await expect(movedAlpha).toHaveCount(0)
  await expect(movedBeta).toHaveAttribute('aria-selected', 'true')
})

test('keeps selection after an external move follows a tagged lazy confirmation', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop rename shortcut')
  await page.goto('/?tree-audit=lazy-confirmation')
  const alpha = page.getByTestId('wb-tree-row-alpha.ts')
  await alpha.focus()
  await page.keyboard.press('F2')
  const input = page.getByTestId('wb-tree-inline-input')
  await input.fill('renamed.ts')
  await input.press('Enter')
  const renamed = page.getByTestId('wb-tree-row-renamed.ts')
  await expect(renamed).toHaveAttribute('aria-selected', 'true')
  const pending = page.getByTestId('pending-moves')
  await expect(pending).toHaveText('1')
  await page.getByRole('button', { name: 'Reverse first move externally' }).click()
  await page.getByRole('button', { name: 'Finish original move' }).click()
  await expect(pending).toHaveText('0')
  await expect(alpha).toHaveAttribute('aria-selected', 'true')
  await expect(renamed).toHaveCount(0)
})

test('preserves tree path state through snapshot confirmation, rollback, and an unrelated delete', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop rename shortcut')
  await page.goto('/?tree-audit=path-state')
  const rename = async (from: string, to: string) => {
    await page.getByTestId(`wb-tree-row-${from}`).focus()
    await page.keyboard.press('F2')
    const input = page.getByTestId('wb-tree-inline-input')
    await input.fill(to)
    await input.press('Enter')
  }

  await rename('old.ts', 'new.ts')
  const renamed = page.getByTestId('wb-tree-row-new.ts')
  await expect(renamed).toHaveAttribute('aria-selected', 'true')
  await expect(renamed).toBeFocused()

  await rename('folder', 'temporary')
  await expect(page.getByTestId('wb-tree-row-temporary')).toBeVisible()
  await page.getByRole('button', { name: 'Start provisional draft' }).click()
  await expect(page.getByTestId('wb-tree-row-temporary/child.ts')).toHaveAttribute(
    'aria-selected',
    'true',
  )
  const draft = page.getByTestId('wb-tree-inline-input')
  await expect(draft).toBeVisible()
  await page.getByRole('button', { name: 'Reject provisional rename' }).evaluate((button) => {
    if (button instanceof HTMLButtonElement) button.click()
  })
  await expect(page.getByTestId('wb-tree-row-folder/child.ts')).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(draft).toBeVisible()

  await expect(page.getByTestId('wb-tree-row-closed/sub')).toHaveCount(0)
  await page.getByRole('button', { name: 'Delete unrelated folder' }).click()
  await expect(page.getByTestId('wb-tree-row-victim')).toHaveCount(0)
  await expect(page.getByTestId('wb-tree-row-closed/sub')).toHaveCount(0)
})

test('preserves a recovered rename and a later move across view remount', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop rename shortcut')
  await page.goto('/?tree-audit=path-state')
  const row = (path: string) => page.getByTestId(`wb-tree-row-${path}`)
  await row('old.ts').focus()
  await page.keyboard.press('F2')
  const input = page.getByTestId('wb-tree-inline-input')
  await input.fill('during-recovery.ts')
  await input.press('Enter')
  await expect(row('during-recovery.ts')).toBeVisible()

  const toggle = page.getByRole('button', { name: 'Toggle observed tree' })
  await toggle.click()
  await expect(row('during-recovery.ts')).toHaveCount(0)
  await page.getByRole('button', { name: 'Recover pending rename' }).click()
  await toggle.click()
  await expect(row('during-recovery.ts')).toHaveAttribute('aria-selected', 'true')

  await page.getByRole('button', { name: 'Publish later move' }).click()
  await page.getByRole('button', { name: 'Finish recovered rename' }).click()
  await expect(row('old.ts')).toHaveCount(0)
  await expect(row('during-recovery.ts')).toHaveCount(0)
  await expect(row('after-recovery.ts')).toHaveAttribute('aria-selected', 'true')
  await expect(row('after-recovery.ts')).toHaveAttribute('tabindex', '0')
})

test('keeps selection and focus after the first delayed indexed edit', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop rename shortcut')
  await page.goto('/?tree-audit=delayed-edit')
  const original = page.getByTestId('wb-tree-row-a.ts')
  await expect(page.getByTestId('wb-tree-row-untouched.ts')).toHaveCount(0)
  await original.focus()
  await page.keyboard.press('F2')
  const input = page.getByTestId('wb-tree-inline-input')
  await input.fill('b.ts')
  await input.press('Enter')

  const renamed = page.getByTestId('wb-tree-row-b.ts')
  await expect(original).toHaveCount(0)
  await expect(page.getByTestId('wb-tree-row-untouched.ts')).toBeVisible()
  await expect(renamed).toHaveAttribute('aria-selected', 'true')
  await expect(renamed).toBeFocused()
})

test('retries a failed first snapshot without losing the committed rename', async ({
  page,
}, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop rename shortcut')
  await page.goto('/?tree-audit=delayed-edit-retry')
  const original = page.getByTestId('wb-tree-row-a.ts')
  await original.focus()
  await page.keyboard.press('F2')
  const input = page.getByTestId('wb-tree-inline-input')
  await input.fill('b.ts')
  await input.press('Enter')

  const retry = page.getByTestId('wb-tree-retry-root')
  await expect(retry).toBeVisible()
  await page.getByRole('button', { name: 'Allow indexed snapshot' }).click()
  await retry.click()
  await expect(retry).toHaveCount(0)
  await expect(original).toHaveCount(0)
  const renamed = page.getByTestId('wb-tree-row-b.ts')
  await expect(renamed).toHaveAttribute('aria-selected', 'true')
  await expect(renamed).toHaveAttribute('tabindex', '0')
})

test('shares failed snapshot recovery across two indexed trees', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop rename shortcut')
  await page.goto('/?tree-audit=delayed-edit-shared')
  const first = page.getByRole('tree', { name: 'Delayed indexed workspace' })
  const second = page.getByRole('tree', { name: 'Second delayed workspace' })
  await first.getByTestId('wb-tree-row-a.ts').focus()
  await page.keyboard.press('F2')
  const input = first.getByTestId('wb-tree-inline-input')
  await input.fill('b.ts')
  await input.press('Enter')

  await expect(first.getByTestId('wb-tree-row-b.ts')).toHaveAttribute('aria-selected', 'true')
  await expect(second.getByTestId('wb-tree-row-b.ts')).toBeVisible()
  await expect(page.getByTestId('wb-tree-retry-root')).toHaveCount(0)
  await expect(page.getByTestId('delayed-snapshot-builds')).toHaveText('2')
})

test('refreshes a second tree after the first recovery snapshot is delivered', async ({
  page,
}, testInfo) => {
  await page.goto('/?tree-audit=delayed-edit-late')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-explorer').tap()
  await page.getByRole('button', { name: 'Refresh both indexed trees' }).click()
  await expect(page.getByTestId('delayed-snapshot-builds')).toHaveText('2')
  await expect(
    page
      .getByRole('tree', { name: 'Delayed indexed workspace' })
      .getByTestId('wb-tree-row-untouched.ts'),
  ).toBeVisible()
  await expect(
    page
      .getByRole('tree', { name: 'Second delayed workspace' })
      .getByTestId('wb-tree-row-untouched.ts'),
  ).toBeVisible()
  await expect(page.getByTestId('wb-tree-retry-root')).toHaveCount(0)
})

for (const action of ['F2', 'double click', 'menu']) {
  test(`replaces a returned lazy rename using ${action}`, async ({ page }, testInfo) => {
    test.skip(isTouchProject(testInfo), 'Uses desktop rename commands')
    await openHarness(page, '/')
    await page.getByTestId('tree-mode-lazy').click()
    await page.getByTestId('wb-tree-retry-remote-logs').click()
    await page.getByTestId('wb-tree-row-remote-logs/server.log').press('F2')
    const field = page.getByTestId('wb-tree-inline-input')
    await expect(field).toBeFocused()
    await field.fill('unfinished.log')

    // Toggle without moving focus to the folder and committing the edit on blur.
    const folder = page.getByTestId('wb-tree-row-remote-logs')
    const toggle = () => folder.evaluate((row: HTMLElement) => row.click())
    await toggle()
    await expect(field).toHaveCount(0)
    const editor = page.getByTestId('mock-editor-input')
    await editor.click()
    await toggle()
    await expect(field).toHaveValue('unfinished.log')
    await expect(editor).toBeFocused()

    const other = page.getByTestId('wb-tree-row-README.md')
    if (action === 'F2') await other.press('F2')
    if (action === 'double click') await other.dblclick()
    if (action === 'menu') {
      await other.click({ button: 'right' })
      await page.getByTestId('wb-tree-ctx-rename').click()
    }
    await expect(field).toHaveValue('README.md')
    await expect(field).toBeFocused()
  })
}
