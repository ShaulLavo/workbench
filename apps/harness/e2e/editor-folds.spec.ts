import { expect, test } from '@playwright/test'
import { HARNESS_HOSTS, isTouchProject, openHarness } from './harness'

for (const host of HARNESS_HOSTS) {
  test(`fold chevrons follow the region on ${host.name}`, async ({ page }, testInfo) => {
    const errors = await openHarness(page, host.path)
    if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-editor').tap()
    const editor = page.locator('[data-wb-editor][data-document-id="src/App.tsx"]').first()
    await expect(editor).toContainText('Shared Workbench Ready')
    const collapse = editor.getByRole('button', { name: 'Collapse foldable region' }).first()
    if (isTouchProject(testInfo)) {
      await expect(editor.locator('.wb-editor-fold-toggle')).toHaveCount(0)
      expect(errors).toEqual([])
      return
    }
    const down = collapse.locator('svg')
    await expect(down).toBeVisible()
    await expect(down).toHaveCSS('width', '12px')
    await expect(down).toHaveCSS('height', '12px')
    await expect(down).toHaveCSS('fill', 'none')
    await expect(down).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
    await expect(collapse).toHaveCSS('width', '16px')
    const color = await down.evaluate((node) => getComputedStyle(node).stroke)
    expect(color).not.toBe('none')
    await collapse.click()
    const expand = editor.getByRole('button', { name: 'Expand folded region' }).first()
    await expect(expand.locator('svg')).toHaveCSS('transform', 'none')
    await expect(editor).not.toContainText('Shared Workbench Ready')
    await expand.click()
    await expect(down).toBeVisible()
    await expect(editor).toContainText('Shared Workbench Ready')
    expect(errors).toEqual([])
  })
}
