import { expect, test } from '@playwright/test'
import { openHarness } from './harness'

test('Problems moves focus to virtual rows and opens the selected location', async ({ page }) => {
  const errors = await openHarness(page, '/?editor-problems')
  await expect(page.getByRole('status')).toHaveText('200 problems')
  const group = page.getByRole('group', { name: 'Project diagnostics' })
  const first = group.getByRole('button', { name: /lib\.ts:1:5$/ })
  const last = group.getByRole('button', { name: /lib\.ts:200:5$/ })
  await expect(first).toBeVisible()
  await expect(last).toHaveCount(0)
  await first.press('End')
  await expect(last).toBeFocused()
  await expect(last).toBeInViewport()
  await page.keyboard.press('Enter')
  const location = page.getByLabel('Editor location')
  await expect(location).toHaveValue('lib.ts:200:5')
  await page.keyboard.press('Escape')
  await expect(location).toBeFocused()
  expect(errors).toEqual([])
})
