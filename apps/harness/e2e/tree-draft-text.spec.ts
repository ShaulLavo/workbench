import { expect, test, type Page } from '@playwright/test'
import { isTouchProject, openHarness } from './harness'

test.beforeEach(async ({ page }, testInfo) => {
  await openHarness(page, '/?tree-audit=draft-text')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-explorer').tap()
})

// Invoke the host without moving focus to a button and submitting the name first.
async function command(page: Page, name: string) {
  await page
    .getByRole('button', { name, exact: true })
    .evaluate((button: HTMLButtonElement) => button.click())
}

for (const action of ['Rename file', 'New file', 'New folder']) {
  test(`${action} keeps the typed name while the editor has focus`, async ({ page }) => {
    await command(page, action)
    const field = page.getByTestId('wb-tree-inline-input')
    await expect(field).toBeFocused()
    await field.fill('unfinished.ts')
    await command(page, 'Hide source')
    await expect(field).toHaveCount(0)
    const editor = page.getByRole('textbox', { name: 'Editor buffer' })
    await editor.fill('working')
    await command(page, 'Show source')
    await expect(field).toHaveValue('unfinished.ts')
    await expect(editor).toBeFocused()
    await page.keyboard.type(' here')
    await expect(editor).toHaveValue('working here')
    await expect(page.getByTestId('submitted-name')).toBeEmpty()
    await field.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('submitted-name')).toHaveText('src/unfinished.ts')
  })
}

test('opening a folder resumes an interrupted rename at the same selection', async ({ page }) => {
  await command(page, 'Rename file')
  const field = page.getByTestId('wb-tree-inline-input')
  await expect(field).toBeFocused()
  await page.keyboard.type('draft')
  await expect(field).toHaveValue('draft.ts')
  await page.keyboard.press('Shift+ArrowLeft')
  await command(page, 'Close folders')
  await expect(field).toHaveCount(0)
  await command(page, 'Open source')
  await expect(field).toBeFocused()
  await page.keyboard.type('g')
  await expect(field).toHaveValue('drafg.ts')
  await page.keyboard.press('Escape')
  await expect(field).toHaveCount(0)
  await expect(page.getByTestId('submitted-name')).toBeEmpty()
})
