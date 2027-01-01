import { expect, test } from '@playwright/test'
import { isTouchProject, openHarness } from './harness'

function visualOrder(tabs: readonly Element[]) {
  return tabs
    .toSorted((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
    .map((tab) => tab.textContent)
}

for (const [from, to] of [
  [0, 1],
  [0, 4],
  [2, 1],
] as const) {
  test(`dropping editor tab ${from} onto ${to} keeps the preview order`, async ({
    page,
  }, testInfo) => {
    test.skip(isTouchProject(testInfo), 'Touch scrolls the tab strip')
    await page.setViewportSize({ width: 1920, height: 1080 })
    const errors = await openHarness(page, '/')
    const tabs = page.getByRole('tablist', { name: 'Editors in main' }).getByRole('tab')
    await expect(tabs).toHaveCount(5)
    const expected = await tabs.allTextContents()
    expected.splice(to, 0, ...expected.splice(from, 1))

    const source = tabs.nth(from)
    const target = tabs.nth(to)
    await source.hover()
    const start = (await source.boundingBox())!
    const end = (await target.boundingBox())!
    const y = start.y + start.height / 2
    await page.mouse.move(start.x + start.width / 2, y)
    await page.mouse.down()
    await page.mouse.move(start.x + start.width / 2 + 10, y)
    await expect(page.getByTestId('wb-group-drop-overlay-main')).toBeVisible()
    await page.mouse.move(end.x + end.width / 2, y)
    // The pointer can cross the target before the other tabs start to shift.
    const shift = async () => Math.abs((await target.boundingBox())!.x - end.x)
    await expect.poll(shift).toBeGreaterThan(start.width / 2)
    await expect.poll(() => tabs.evaluateAll(visualOrder)).toEqual(expected)
    await page.mouse.up()
    await expect(tabs).toHaveText(expected)
    const next = expected[to + 1]
    const place = next ? `before ${next}` : 'at the end of the current group'
    const speech = page.locator('[id^="DndLiveRegion"]')
    await expect(speech).toHaveText(`Dropped ${expected[to]} ${place}.`)
    expect(errors).toEqual([])
  })
}
