import { expect, test } from '@playwright/test'
import { openHarness } from './harness'

test('releasing a moving mouse beside the editor divider keeps the last drag position', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Send a buttonless mouse move before mouseup through CDP')
  const errors = await openHarness(page, '/')
  const handle = page.getByRole('separator', { name: 'Resize preview' })
  const grid = page.locator('[data-wb-split-grid]')
  const start = (await handle.boundingBox())!
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  const distance = 108
  const position = async () => (await handle.boundingBox())!.x
  const session = await page.context().newCDPSession(page)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - distance, y, { steps: 5 })
  await expect.poll(position).toBeCloseTo(start.x - distance, 0)
  await expect(grid).toHaveAttribute('data-wb-dragging', 'true')

  // Chromium on macOS can release capture before sending pointerup to a different target.
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    buttons: 0,
    x: x - distance - 20,
    y,
  })
  await expect(grid).not.toHaveAttribute('data-wb-dragging', 'true')
  await page.mouse.up()
  await session.detach()
  await expect.poll(position).toBeCloseTo(start.x - distance, 0)
  expect(errors).toEqual([])
})

test('a sandboxed preview releases the pointer and a detached split cancels the drag', async ({
  page,
}) => {
  await page.goto('/?split-preview')
  const handle = page.getByRole('separator', { name: 'Resize sandbox' })
  const frame = page.getByTitle('Sandboxed preview')
  const neighbor = page.getByTitle('Neighbor preview')
  await expect(frame.contentFrame().getByText('Preview')).toBeVisible()
  const start = (await handle.boundingBox())!
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await expect(frame).toHaveCSS('pointer-events', 'none')
  await expect(neighbor).toHaveCSS('pointer-events', 'none')
  await page.mouse.move(x + 70, y, { steps: 5 })
  await page.mouse.up()
  await expect(neighbor).toHaveCSS('pointer-events', 'auto')
  await expect(frame).toHaveCSS('pointer-events', 'auto')
  await expect.poll(async () => (await handle.boundingBox())!.x).toBeCloseTo(start.x + 70, 0)
  await handle.press('Enter')

  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 60, y, { steps: 5 })
  await expect(handle).not.toHaveAttribute('aria-valuenow', '50')
  const root = page.locator('#root')
  const detached = await root.evaluateHandle((element) =>
    element.removeChild(element.firstElementChild!),
  )
  await page.mouse.up()
  await root.evaluate((element, split) => element.append(split), detached)
  await expect(handle).toHaveAttribute('aria-valuenow', '50')
  await handle.press('End')
  await expect(handle).toHaveAttribute('aria-valuenow', '85')
  await expect(frame).toHaveCSS('pointer-events', 'auto')
})

test('hiding a preview fills the available space and restores the previous split on reopen', async ({
  page,
}) => {
  await page.goto('/?optional-preview')
  const handle = page.getByRole('separator', { name: 'Resize optional preview' })
  const toggle = page.getByRole('button', { name: 'Toggle preview' })
  const width = () => page.getByRole('article').evaluate((element) => element.clientWidth)
  await handle.press('Home')
  const narrow = await width()
  const full = await page.locator('#root').evaluate((element) => element.clientWidth)
  expect(narrow).toBeLessThan(full / 2)
  await toggle.click()
  await expect.poll(width).toBe(full)
  await toggle.click()
  await expect.poll(width).toBe(narrow)
})
