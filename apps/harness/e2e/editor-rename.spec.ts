import { expect, test } from '@playwright/test'
import { openHarness } from './harness'

for (const version of [6, 7]) {
  test(`TypeScript ${version} renames an unopened import after a BOM and U+FEFF`, async ({
    page,
  }) => {
    const errors = await openHarness(page, `/?editor-rename=${version}`)
    await page.getByRole('button', { name: 'Rename' }).click()
    await expect(page.getByTestId('open-before-rename')).toHaveText(
      JSON.stringify({ drafts: ['main.ts'], documents: ['main.ts'] }),
    )
    const prompt = page.getByRole('textbox', { name: 'New name' })
    await expect(prompt).toHaveValue('old', { timeout: 15_000 })
    await prompt.fill('fresh')
    await prompt.press('Enter')

    const result = page.getByTestId('rename-result')
    await expect(result).not.toBeEmpty({ timeout: 15_000 })
    expect(JSON.parse((await result.textContent()) ?? 'null')).toEqual({
      text: {
        'main.ts': 'export function fresh() { return 1 }\n',
        'calls.ts': '\uFEFFimport { fresh } from "./main"\nfresh()\n',
      },
      file: '\uFEFF\uFEFFimport { fresh } from "./main"\r\nfresh()\r\n',
    })
    expect(errors).toEqual([])
  })
}
