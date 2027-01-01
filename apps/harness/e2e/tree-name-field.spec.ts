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

for (const steps of [
  ['Publish renames', 'Accept first rename'],
  ['Accept first rename', 'Publish renames'],
  ['Refuse first rename'],
]) {
  test(`a slow rename leaves a newer name field alone: ${steps.join(', ')}`, async ({ page }) => {
    await rename(page, 'a.txt', 'b.txt')
    await page.keyboard.press('Enter')
    await rename(page, 'c.txt', 'partial')
    for (const step of steps) await hostDoes(page, step)
    await page.keyboard.type('-more')
    await expect(field(page)).toBeFocused()
    await expect(field(page)).toHaveValue('partial-more')
    await expect(submitted(page)).toHaveText('b.txt')
  })

  test(`a slow rename keeps the keyboard in the tree: ${steps.join(', ')}`, async ({ page }) => {
    await rename(page, 'a.txt', 'b.txt')
    await page.keyboard.press('Enter')
    await expect(row(page, 'a.txt')).toBeFocused()
    for (const step of steps) await hostDoes(page, step)
    const refused = steps.length === 1
    await expect(row(page, refused ? 'a.txt' : 'b.txt')).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(row(page, 'c.txt')).toBeFocused()
  })
}

test('a rename refused at once returns focus to its row', async ({ page }) => {
  await rename(page, 'a.txt', 'taken.txt')
  await page.keyboard.press('Enter')
  await expect(row(page, 'a.txt')).toBeFocused()
})

/** Focus alone is not enough. F2 acts on the row the tree calls current. */
async function expectCurrentRow(page: Page, path: string): Promise<void> {
  await expect(row(page, path)).toBeFocused()
  await page.keyboard.press('F2')
  await expect(field(page)).toHaveAccessibleName(`Rename ${path.split('/').at(-1)}`)
  await expect(field(page)).toBeFocused()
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

for (const action of ['new-file', 'new-folder', 'rename']) {
  test(`Escape after ${action} from the menu returns focus to its row`, async ({ page }) => {
    await row(page, 'src').click({ button: 'right' })
    await page.getByTestId(`wb-tree-ctx-${action}`).click()
    await expect(field(page)).toBeFocused()
    await field(page).fill('name')
    await page.keyboard.press('Escape')
    await expect(row(page, 'src')).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(row(page, 'src')).not.toBeFocused()
    await expect(submitted(page)).toBeEmpty()
  })
}

test('clicking another control from an unchanged name keeps focus there', async ({ page }) => {
  await rename(page, 'a.txt', 'a.txt')
  await page.getByRole('textbox', { name: 'Filter files' }).click()
  await expect(field(page)).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Filter files' })).toBeFocused()
  await expect(submitted(page)).toBeEmpty()
})
