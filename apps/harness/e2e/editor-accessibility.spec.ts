import { expect, test } from '@playwright/test'
import { isTouchProject } from './harness'

test('the retained editor input follows the selected file', async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop editor tab strip')
  await page.goto('/?editor-persistence')
  const input = page.locator('[data-wb-editor]').getByRole('textbox')
  await expect(input).toHaveAccessibleName('Editor: src/App.tsx')
  const original = await input.elementHandle()

  await page.getByTestId('wb-editor-tab-src/styles.css').getByRole('tab').click()
  await expect(input).toHaveAccessibleName('Editor: src/styles.css')
  expect(await input.evaluate((node, first) => node === first, original)).toBe(true)

  await page.getByTestId('wb-editor-tab-src/App.tsx').getByRole('tab').click()
  await expect(input).toHaveAccessibleName('Editor: src/App.tsx')
  expect(await input.evaluate((node, first) => node === first, original)).toBe(true)
})
