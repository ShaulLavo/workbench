import { expect, test, type Page } from '@playwright/test'
import { isTouchProject } from './harness'

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isTouchProject(testInfo), 'Uses the desktop rename shortcut')
  await page.goto('/?tree-audit=name-field')
})

const row = (page: Page, path: string) => page.getByTestId(`wb-tree-row-${path}`)
const field = (page: Page) => page.getByTestId('wb-tree-inline-input')
const submitted = (page: Page) => page.getByTestId('submitted-names')

async function rename(page: Page, path: string, name: string): Promise<void> {
  await row(page, path).focus()
  await page.keyboard.press('F2')
  await expect(field(page)).toBeFocused()
  await field(page).fill(name)
}

/** The host acts on its own, so its button must not take focus. */
async function hostDoes(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name }).evaluate((button: HTMLButtonElement) => button.click())
}

/** Focus alone is not enough. F2 acts on the row the tree calls current. */
async function expectCurrentRow(page: Page, path: string): Promise<void> {
  await expect(row(page, path)).toBeFocused()
  await page.keyboard.press('F2')
  await expect(field(page)).toHaveAccessibleName(`Rename ${path.split('/').at(-1)}`)
  await expect(field(page)).toBeFocused()
}

for (const scenario of ['name-field', 'name-field-shadow']) {
  for (const steps of [
    ['Publish renames', 'Accept first rename'],
    ['Accept first rename', 'Publish renames'],
    ['Refuse first rename'],
  ]) {
    const title = `${scenario}: ${steps.join(', ')}`

    test(`a slow rename leaves a newer name field alone, ${title}`, async ({ page }) => {
      await page.goto(`/?tree-audit=${scenario}`)
      await rename(page, 'a.txt', 'b.txt')
      await page.keyboard.press('Enter')
      await rename(page, 'c.txt', 'partial')
      for (const step of steps) await hostDoes(page, step)
      await page.keyboard.type('-more')
      await expect(field(page)).toBeFocused()
      await expect(field(page)).toHaveValue('partial-more')
      await expect(submitted(page)).toHaveText('b.txt')
    })

    test(`a slow rename leaves the filter alone, ${title}`, async ({ page }) => {
      await page.goto(`/?tree-audit=${scenario}`)
      await rename(page, 'a.txt', 'b.txt')
      await page.keyboard.press('Enter')
      await page.getByRole('textbox', { name: 'Filter files' }).click()
      for (const step of steps) await hostDoes(page, step)
      const shown = steps.length === 1 ? 'a.txt' : 'b.txt'
      await expect(row(page, shown)).toBeVisible()
      await expect(page.getByRole('textbox', { name: 'Filter files' })).toBeFocused()
    })

    test(`a slow rename returns the keyboard to its row, ${title}`, async ({ page }) => {
      await page.goto(`/?tree-audit=${scenario}`)
      await rename(page, 'a.txt', 'b.txt')
      await page.keyboard.press('Enter')
      for (const step of steps) await hostDoes(page, step)
      await expectCurrentRow(page, steps.length === 1 ? 'a.txt' : 'b.txt')
    })
  }

  test(`a rename refused at once returns focus to its row, ${scenario}`, async ({ page }) => {
    await page.goto(`/?tree-audit=${scenario}`)
    await rename(page, 'a.txt', 'taken.txt')
    await page.keyboard.press('Enter')
    await expectCurrentRow(page, 'a.txt')
  })
}

for (const steps of [
  ['Publish renames', 'Accept first rename'],
  ['Accept first rename', 'Publish renames'],
]) {
  const order = steps.join(', ')

  test(`the last folder of a compact row keeps the keyboard: ${order}`, async ({ page }) => {
    await rename(page, 'deep/nested', 'new')
    await page.keyboard.press('Enter')
    for (const step of steps) await hostDoes(page, step)
    await expectCurrentRow(page, 'deep/new')
  })

  test(`a click on a compact row follows its renamed folder when it splits: ${order}`, async ({
    page,
  }) => {
    await rename(page, 'deep/nested', 'new')
    await page.keyboard.press('Enter')
    await row(page, 'deep/nested').click()
    await expect(row(page, 'deep/nested')).toBeFocused()
    for (const step of steps) {
      await hostDoes(page, step === 'Publish renames' ? 'Publish with sibling' : step)
    }
    await expectCurrentRow(page, 'deep/new')
  })

  test(`a refused second name keeps the first rename: ${order}`, async ({ page }) => {
    await rename(page, 'a.txt', 'b.txt')
    await page.keyboard.press('Enter')
    await rename(page, 'a.txt', 'taken.txt')
    await page.keyboard.press('Enter')
    for (const step of steps) await hostDoes(page, step)
    await expectCurrentRow(page, 'b.txt')
  })

  for (const scenario of ['name-field', 'name-field-shadow']) {
    test(`${scenario} finds a new name after a filter hid it: ${order}`, async ({ page }) => {
      await page.goto(`/?tree-audit=${scenario}`)
      await rename(page, 'a.txt', 'b.txt')
      await page.keyboard.press('Enter')
      await hostDoes(page, 'Show only c.txt')
      for (const step of steps) await hostDoes(page, step)
      await expect(row(page, 'b.txt')).toHaveCount(0)
      await hostDoes(page, 'Show every file')
      await expectCurrentRow(page, 'b.txt')
    })
  }
}
