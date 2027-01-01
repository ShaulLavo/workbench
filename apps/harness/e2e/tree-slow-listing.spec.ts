import { expect, test, type Page } from '@playwright/test'
import { isTouchProject } from './harness'

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop rename shortcut')
  await page.goto('/?tree-audit=slow-listing')
})

const row = (page: Page, path: string) => page.getByTestId(`wb-tree-row-${path}`)
const field = (page: Page) => page.getByTestId('wb-tree-inline-input')

/** The host acts on its own, so its button must not take focus. */
async function hostDoes(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name }).evaluate((button: HTMLButtonElement) => button.click())
}

/** Filters for a file in a closed folder and asks to rename it. The tree lists the folder first. */
async function renameSearchResult(page: Page, scenario: string): Promise<void> {
  await page.goto(`/?tree-audit=${scenario}`)
  await page.getByRole('textbox', { name: 'Filter files' }).fill('a.txt')
  await row(page, 'src/a.txt').focus()
  await page.keyboard.press('F2')
}

for (const scenario of ['slow-listing', 'slow-listing-shadow']) {
  for (const control of ['Notes', 'Filter files']) {
    test(`${scenario} leaves focus in ${control}`, async ({ page }) => {
      await renameSearchResult(page, scenario)
      await page.getByRole('textbox', { name: control }).focus()
      await hostDoes(page, 'Finish listing')
      await page.keyboard.press('x')
      await expect(page.getByRole('textbox', { name: control })).toBeFocused()
      await expect(field(page)).toHaveCount(0)
    })
  }

  test(`${scenario} opens the field when focus stayed in the tree`, async ({ page }) => {
    await renameSearchResult(page, scenario)
    await hostDoes(page, 'Finish listing')
    await expect(field(page)).toBeFocused()
  })
}

test('a slow listing opens no field after a click on the page', async ({ page }) => {
  await renameSearchResult(page, 'slow-listing')
  await page.evaluate(() => {
    const blank = document.createElement('p')
    blank.textContent = 'Blank space'
    document.body.append(blank)
    blank.style.cssText = 'position: fixed; inset: auto 0 0 auto; z-index: 9999'
  })
  await page.getByText('Blank space').click()
  await expect(row(page, 'src/a.txt')).not.toBeFocused()
  await hostDoes(page, 'Finish listing')
  await expect(row(page, 'src/a.txt')).toBeVisible()
  await expect(field(page)).toHaveCount(0)
})

for (const closed of [false, true]) {
  test(`Rename from the menu opens after a slow listing (menu gone: ${closed})`, async ({
    page,
  }) => {
    await page.goto('/?tree-audit=slow-listing')
    await page.getByRole('textbox', { name: 'Filter files' }).fill('a.txt')
    await row(page, 'src/a.txt').click({ button: 'right' })
    await page.getByTestId('wb-tree-ctx-rename').click()
    if (closed) await expect(page.getByTestId('wb-tree-ctx-rename')).toHaveCount(0)
    await hostDoes(page, 'Finish listing')
    await expect(field(page)).toBeFocused()
  })
}
