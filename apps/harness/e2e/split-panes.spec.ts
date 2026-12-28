import { expect, test } from '@playwright/test'

test('a sandboxed preview releases the pointer and a detached split cancels the drag', async ({
  page,
}) => {
  await page.goto('/?split-preview')
  const handle = page.getByRole('separator', { name: 'Resize sandbox' })
  const frame = page.getByTitle('Sandboxed preview')
  await expect(frame.contentFrame().getByText('Preview')).toBeVisible()
  const start = (await handle.boundingBox())!
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await expect(frame).toHaveCSS('pointer-events', 'none')
  await page.mouse.move(x + 70, y, { steps: 5 })
  await page.mouse.up()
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
