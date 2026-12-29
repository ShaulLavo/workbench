import { expect, test } from '@playwright/test'
import { HARNESS_HOSTS, isTouchProject, openHarness } from './harness'

for (const host of HARNESS_HOSTS) {
  test(`terminal-theme-and-replay on ${host.name}`, async ({ page }, testInfo) => {
    const errors = await openHarness(page, host.path)

    const isTouch = isTouchProject(testInfo)
    if (isTouch) {
      await page.getByTestId('mobile-pane-terminal').tap()
    }

    // Live Ghostty canvas mounts, completes ordered ReplayGate (`ready` -> replay -> `replay-complete` -> first paint).
    const termView = page.locator('[data-wb-terminal][data-session-id="bash-1"]')
    await expect(termView).toHaveAttribute('data-ready', 'true', { timeout: 15000 })
    await expect(termView.locator('canvas').first()).toBeVisible()

    // Verify initial scheme matches host (light for plain CSS, dark for Tailwind).
    const initialScheme = host.path === '/' ? 'light' : 'dark'
    await expect(termView).toHaveAttribute('data-color-scheme', initialScheme)

    // Verify DECCKM hardware key dispatch via TerminalAccessoryBar:
    // First tap Up Arrow in normal mode -> ESC [ A.
    await page.getByTestId('wb-term-key-up').click()
    if (isTouch) {
      await page.getByTestId('mobile-pane-editor').tap()
    }
    await expect(page.getByTestId('terminal-stats-probe')).toContainText('lastInput: <ESC>[A')

    // Enable DECCKM mode, tap Up Arrow again -> ESC O A!
    await page.getByTestId('enable-decckm').click()
    if (isTouch) {
      await page.getByTestId('mobile-pane-terminal').tap()
    }
    await page.getByTestId('wb-term-key-up').click()
    if (isTouch) {
      await page.getByTestId('mobile-pane-editor').tap()
    }
    await expect(page.getByTestId('terminal-stats-probe')).toContainText('lastInput: <ESC>OA')

    // Toggle color scheme live and verify Ghostty canvas theme updates reactively without remount.
    await page.getByTestId('toggle-mode').click()
    const toggledScheme = initialScheme === 'light' ? 'dark' : 'light'
    if (isTouch) await page.getByTestId('mobile-pane-terminal').tap()
    await expect(termView).toHaveAttribute('data-color-scheme', toggledScheme)
    if (isTouch) await page.getByTestId('mobile-pane-editor').tap()
    await expect(page.getByTestId('terminal-appearance-probe')).toContainText(
      `scheme=${toggledScheme}`,
    )
    await expect(page.getByTestId('terminal-stats-probe')).toContainText('detaches: 0')

    // Toggle the transparent palette override (`backgroundOpacity: 0`, `bg=28,28,26`).
    await page.getByTestId('toggle-terminal-override').click()
    await expect(page.getByTestId('terminal-appearance-probe')).toContainText('opacity=0')
    await expect(page.getByTestId('terminal-appearance-probe')).toContainText('bg=28,28,26')

    // Desktop session tabs: switching tabs detaches view without closing session; split renders 2 terminals.
    if (!isTouch) {
      await page.getByTestId('wb-term-tab-logs-2').click()
      await expect(page.locator('[data-wb-terminal][data-session-id="logs-2"]')).toHaveAttribute(
        'data-ready',
        'true',
        { timeout: 15000 },
      )
      await expect(page.getByTestId('terminal-stats-probe')).toContainText('detaches: 1')
      await expect(page.getByTestId('terminal-stats-probe')).toContainText('closes: 0')

      // Collapse button chevron points down (90deg) when expanded and up (-90deg) when collapsed.
      const collapseBtn = page.getByTestId('wb-term-collapse')
      const collapseIcon = collapseBtn.locator('svg')
      await expect(collapseBtn).toHaveAttribute('aria-expanded', 'true')
      await expect(collapseIcon).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')
      await collapseBtn.click()
      await expect(collapseBtn).toHaveAttribute('aria-expanded', 'false')
      await expect(collapseIcon).toHaveCSS('transform', 'matrix(0, -1, 1, 0, 0, 0)')
      await collapseBtn.click()
      await expect(collapseBtn).toHaveAttribute('aria-expanded', 'true')
      await expect(collapseIcon).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)')

      await page.getByTestId('wb-term-split').click()
      await expect(page.locator('[data-wb-terminal]')).toHaveCount(2)
      const splitGroup = page.locator('[data-wb-term-split-group]')
      await expect(splitGroup).toHaveCount(1)
      await expect(splitGroup.locator('[data-testid="wb-term-tab-logs-2"]')).toHaveCount(1)
      await expect(splitGroup.locator('[data-testid="wb-term-tab-bash-1"]')).toHaveCount(1)
      // Clicking the secondary tab inside the split group focuses it without unsplitting.
      await splitGroup.locator('[data-testid="wb-term-tab-bash-1"] button[role="tab"]').click()
      await expect(page.locator('[data-wb-terminal]')).toHaveCount(2)
      await expect(page.locator('[data-wb-terminal][data-session-id="bash-1"]')).toHaveAttribute(
        'data-split-focused',
        'true',
      )

      // Keyboard F2 on focused terminal tab enters inline rename; Escape and Enter both restore focus to the tab.
      const tabButton = page.locator('[data-testid="wb-term-tab-logs-2"] button[role="tab"]')
      await tabButton.focus()
      await page.keyboard.press('F2')
      const renameInput = page.getByTestId('wb-term-rename-input-logs-2')
      await expect(renameInput).toBeVisible()
      await renameInput.press('Escape')
      await expect(renameInput).toHaveCount(0)
      await expect(tabButton).toBeFocused()

      await page.keyboard.press('F2')
      await expect(renameInput).toBeVisible()
      await renameInput.fill('api logs')
      await renameInput.press('Enter')
      await expect(page.getByTestId('wb-term-tab-logs-2')).toContainText('api logs')
      await expect(tabButton).toBeFocused()

      // Blurring inline rename onto another control commits without stealing focus back to the tab.
      await page.keyboard.press('F2')
      await expect(renameInput).toBeVisible()
      await renameInput.fill('server logs')
      const splitBtn = page.getByTestId('wb-term-split')
      await splitBtn.focus()
      await expect(renameInput).toHaveCount(0)
      await expect(page.getByTestId('wb-term-tab-logs-2')).toContainText('server logs')
      await expect(splitBtn).toBeFocused()
    }

    expect(errors).toEqual([])
  })

  test(`preview-bridged-and-remote on ${host.name}`, async ({ page }, testInfo) => {
    const errors = await openHarness(page, host.path)

    const isTouch = isTouchProject(testInfo)
    if (isTouch) {
      await page.getByTestId('mobile-pane-preview').tap()
    }

    // Bridged mode: completes per-document hello handshake inside default opaque sandbox (no allow-same-origin).
    const previewPane = page.locator('[data-wb-preview]')
    const iframeEl = page.getByTestId('wb-preview-iframe')
    await expect(iframeEl).toHaveAttribute('sandbox', /allow-scripts/)
    expect(await iframeEl.getAttribute('sandbox')).not.toContain('allow-same-origin')
    await expect(previewPane).toHaveAttribute('data-bridge-state', 'bridged', { timeout: 10000 })
    await expect(page.getByTestId('wb-preview-back')).toBeDisabled()
    const frame = page.frameLocator('[data-testid="wb-preview-iframe"]')
    await expect(frame.locator('#heading')).toHaveText('Preview route: /')

    // Navigate via URL bar -> bridged postMessage updates route without reloading iframe, then Back/Reload work.
    const urlInput = page.getByTestId('wb-preview-url-input')
    await urlInput.fill('/pricing')
    await urlInput.press('Enter')
    await expect(frame.locator('#heading')).toHaveText('Preview route: /pricing')

    await page.getByTestId('wb-preview-back').click()
    await expect(frame.locator('#heading')).toHaveText('Preview route: /')

    await page.getByTestId('wb-preview-reload').click()
    await expect(frame.locator('#reloads')).toHaveText('1')
    await expect(previewPane).toHaveAttribute('data-bridge-state', 'bridged')
    await expect(page.getByTestId('wb-preview-forward')).toBeDisabled()

    // Viewport preset switches to mobile 390px cleanly.
    await page.getByTestId('wb-preview-viewport-mobile').click()
    await expect(previewPane).toHaveAttribute('data-viewport-preset', 'mobile')

    // Switch to bridge-less Remote preview mode.
    await page.getByTestId('toggle-preview-mode').click()
    await expect(previewPane).toHaveAttribute('data-bridge-state', 'bridgeless', { timeout: 10000 })
    await expect(frame.locator('#remote-heading')).toHaveText('Remote route: /')

    await urlInput.fill('/status')
    await urlInput.press('Enter')
    await expect(frame.locator('#remote-heading')).toHaveText('Remote route: /status')
    await page.getByTestId('wb-preview-back').click()
    await expect(frame.locator('#remote-heading')).toHaveText('Remote route: /')
    await page.getByTestId('wb-preview-forward').click()
    await expect(frame.locator('#remote-heading')).toHaveText('Remote route: /status')

    expect(errors).toEqual([])
  })
}

test('replaces a live preview adapter at the same kind and port', async ({ page }, testInfo) => {
  await page.goto('/?preview-lifecycle')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-preview').tap()
  const pane = page.locator('[data-wb-preview]')
  const iframe = page.getByTestId('wb-preview-iframe')
  const frame = iframe.contentFrame()
  const address = page.getByTestId('wb-preview-url-input')
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridged')
  await address.fill('/old-adapter')
  await address.press('Enter')
  await expect(frame.locator('#heading')).toHaveText('Preview route: /old-adapter')
  await page.getByTestId('replace-preview-adapter').click()
  await expect(iframe).toHaveAttribute('src', /port=5173.*variant=replacement/)
  await expect(frame.locator('#heading')).toHaveText('Preview route: /')
  await expect(address).toHaveValue('/')
  await expect(page.getByTestId('wb-preview-back')).toBeDisabled()
  await expect(page.getByTestId('wb-preview-error')).toHaveCount(0)
})

test('address submission opens the located server and path together', async ({
  page,
}, testInfo) => {
  await page.goto('/')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-preview').tap()
  const address = page.getByTestId('wb-preview-url-input')
  await expect(page.locator('[data-wb-preview]')).toHaveAttribute('data-bridge-state', 'bridged')
  await address.fill('http://preview.test/?port=3000&path=%2Fapi%3Fx%3D1%23top')
  await address.press('Enter')
  const frame = page.getByTestId('wb-preview-iframe').contentFrame()
  await expect(page.getByTestId('wb-preview-port-select')).toHaveValue('3000')
  await expect(frame.locator('#port')).toHaveText('3000')
  await expect(frame.locator('#heading')).toHaveText('Preview route: /api?x=1#top')
  await expect(address).toHaveValue('/api?x=1#top')
})

test('reloads the latest toolbar route when its new document has no bridge', async ({
  page,
}, testInfo) => {
  await page.goto('/?preview-path=%2Fstart')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-preview').tap()
  const pane = page.locator('[data-wb-preview]')
  const iframe = page.getByTestId('wb-preview-iframe')
  const address = page.getByTestId('wb-preview-url-input')
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridged')
  await expect(address).toHaveValue('/start')
  await address.fill('/pricing')
  await address.press('Enter')
  const back = page.getByTestId('wb-preview-back')
  await expect(back).toBeEnabled()
  await address.fill('/earlier')
  await address.press('Enter')
  await expect(iframe.contentFrame().locator('#heading')).toHaveText('Preview route: /earlier')
  await expect(back).toBeDisabled()
  await address.fill('/toolbar-plain')
  await back.evaluate((button) => {
    document
      .querySelector('.wb-preview-url-form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    if (button instanceof HTMLButtonElement) button.click()
  })

  const heading = iframe.contentFrame().locator('#remote-heading')
  await expect(heading).toHaveText('Remote route: /toolbar-plain')
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridgeless')
  await expect(address).toHaveValue('/toolbar-plain')
  await page.getByTestId('wb-preview-reload').click()
  await expect(iframe).toHaveAttribute('src', /preview-remote.html.*path=%2Ftoolbar-plain/)
  await expect(heading).toHaveText('Remote route: /toolbar-plain')
})

test('reload retries the unacknowledged toolbar address', async ({ page }, testInfo) => {
  await page.goto('/')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-preview').tap()
  const pane = page.locator('[data-wb-preview]')
  const iframe = page.getByTestId('wb-preview-iframe')
  const address = page.getByTestId('wb-preview-url-input')
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridged')
  await address.fill('/earlier')
  await address.press('Enter')
  await expect(iframe.contentFrame().locator('#heading')).toHaveText('Preview route: /earlier')
  await expect(pane).toHaveAttribute('data-bridge-state', 'pending')

  await page.getByTestId('wb-preview-reload').click()
  await expect(iframe).toHaveAttribute('src', /path=%2Fearlier/)
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridged')
  await expect(address).toHaveValue('/earlier')
})

test('keeps history usable after two quick Back commands', async ({ page }, testInfo) => {
  await page.goto('/')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-preview').tap()
  await expect(page.locator('[data-wb-preview]')).toHaveAttribute('data-bridge-state', 'bridged')
  const address = page.getByTestId('wb-preview-url-input')
  await address.fill('/pricing')
  await address.press('Enter')
  const back = page.getByTestId('wb-preview-back')
  await expect(back).toBeEnabled()

  await back.evaluate((button) => {
    if (!(button instanceof HTMLButtonElement)) return
    button.click()
    button.click()
  })
  await expect(address).toHaveValue('/')
  await expect(page.getByTestId('wb-preview-forward')).toBeEnabled()
})

test('uses the configured path when returning to a previously selected adapter', async ({
  page,
}, testInfo) => {
  await page.goto('/?preview-lifecycle&preview-path=%2Ffresh')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-preview').tap()
  const pane = page.locator('[data-wb-preview]')
  const address = page.getByTestId('wb-preview-url-input')
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridged')
  await address.fill('http://preview.test/?port=3000&path=%2Fpicked')
  await address.press('Enter')
  await expect(page.getByTestId('wb-preview-port-select')).toHaveValue('3000')
  await expect(address).toHaveValue('/picked')
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridged')
  await address.fill('/latest')
  await address.press('Enter')
  await expect(address).toHaveValue('/latest')

  const swap = page.getByTestId('replace-preview-adapter')
  await swap.click()
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridged')
  await swap.click()
  await expect(page.getByTestId('wb-preview-port-select')).toHaveValue('5173')
  await expect(address).toHaveValue('/fresh')
})

test('rediscovers the bridge after complete document replacements', async ({ page }, testInfo) => {
  await page.goto('/')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-preview').tap()
  const pane = page.locator('[data-wb-preview]')
  const iframe = page.getByTestId('wb-preview-iframe')
  const frame = iframe.contentFrame()
  const address = page.getByTestId('wb-preview-url-input')
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridged')
  await address.fill('/first')
  await address.press('Enter')
  await expect(page.getByTestId('wb-preview-back')).toBeEnabled()

  await frame.locator('#without-bridge').click()
  await expect(frame.locator('#remote-heading')).toHaveText('Remote route: /plain-document')
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridgeless')
  await expect(iframe).toHaveAttribute('title', 'Preview :5173')
  await expect(page.getByTestId('wb-preview-back')).toBeDisabled()
  await expect(page.getByTestId('wb-preview-forward')).toBeDisabled()

  await frame.locator('#with-bridge').click()
  await expect(pane).toHaveAttribute('data-bridge-state', 'bridged')
  await expect(address).toHaveValue('/back-with-bridge')
  await expect(iframe).toHaveAttribute('title', 'Bridged /back-with-bridge')
})

test('keeps terminal input gated until the early replay has an attachment and paints', async ({
  page,
}, testInfo) => {
  await page.goto('/?terminal-lifecycle=deferred')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-terminal').tap()
  const release = page.getByRole('button', { name: 'Release attachment' })
  const terminal = page.locator('[data-wb-terminal][data-session-id="bash-1"]')
  await expect(release).toHaveAttribute('data-replay-delivered', 'true')
  await expect(release).toHaveAttribute('data-terminal-painted', 'true')
  await expect(terminal).toHaveAttribute('data-ready', 'false')

  await release.click()
  await expect(terminal).toHaveAttribute('data-ready', 'true')
  await page.getByTestId('wb-term-key-up').click()
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-editor').tap()
  const stats = page.getByTestId('terminal-stats-probe')
  await expect(stats).toHaveAttribute('data-painted-after-attach', 'true')
  await expect(stats).toContainText('lastInput: <ESC>[A')
})

test('attaches retained terminals on first display and resizes only while visible', async ({
  page,
}, testInfo) => {
  await page.goto('/?terminal-lifecycle=retain')
  const touch = isTouchProject(testInfo)
  const bash = page.locator('[data-wb-terminal][data-session-id="bash-1"]')
  const logs = page.locator('[data-wb-terminal][data-session-id="logs-2"]')
  const stats = page.getByTestId('harness-ready')
  if (touch) {
    await expect(stats).toHaveAttribute('data-terminal-attachments', '[]')
    await page.getByTestId('mobile-pane-terminal').tap()
  }
  await expect(bash).toHaveAttribute('data-ready', 'true')
  await expect(logs).toHaveCount(0)
  await expect(stats).toHaveAttribute(
    'data-terminal-attachments',
    /^\[\{"id":"bash-1","cols":[1-9]\d*,"rows":[1-9]\d*\}\]$/,
  )

  await page.getByRole('tab', { name: 'dev server' }).click()
  await expect(logs).toHaveAttribute('data-ready', 'true')
  await expect(bash).toHaveAttribute('data-position', 'hidden')
  await expect(stats).toHaveAttribute(
    'data-terminal-attachments',
    /"id":"logs-2","cols":[1-9]\d*,"rows":[1-9]\d*/,
  )

  const beforeHide = await stats.getAttribute('data-terminal-resizes')
  const toggle = touch
    ? () => page.getByTestId('wb-term-collapse').tap()
    : () => page.getByRole('separator', { name: 'Resize terminal' }).press('Enter')
  await toggle()
  await expect(logs).toBeHidden()
  await page.setViewportSize(touch ? { width: 360, height: 760 } : { width: 1000, height: 780 })
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
  await expect(stats).toHaveAttribute('data-terminal-resizes', beforeHide ?? '[]')
  await toggle()
  await expect(logs).toBeVisible()
  await expect(stats).not.toHaveAttribute('data-terminal-resizes', beforeHide ?? '[]')
  await expect(stats).toHaveAttribute(
    'data-terminal-resizes',
    /"id":"logs-2","cols":[1-9]\d*,"rows":[1-9]\d*\}\]$/,
  )
  await expect(stats).toHaveAttribute('data-terminal-detaches', '0')
})

test("focusPane skips a closed pane and reaches a collapsed terminal's selected tab", async ({
  page,
}, testInfo) => {
  test.skip(
    isTouchProject(testInfo),
    'The desktop grid owns pane geometry; phones show one pane at a time.',
  )
  const errors = await openHarness(page, '/')
  const probes = '/src/theme-probes.tsx'
  const focusPaneIn = (pane: 'explorer' | 'terminal') =>
    page.evaluate(
      async ({ url, target }) => {
        const { focusPane }: typeof import('../src/theme-probes') = await import(url)
        const before = document.activeElement
        const ok = focusPane(target)
        const active = document.activeElement
        return {
          ok,
          moved: active !== before,
          role: active?.getAttribute('role') ?? null,
          selected: active?.getAttribute('aria-selected') ?? null,
          inPane: Boolean(active?.closest(`[data-wb-pane="${target}"]`)),
        }
      },
      { url: probes, target: pane },
    )

  // A closed desktop pane keeps its DOM but must not take focus.
  await page.getByRole('separator', { name: 'Resize explorer' }).press('Enter')
  await expect(page.locator('[data-wb-pane="explorer"]')).toBeHidden()
  expect(await focusPaneIn('explorer')).toMatchObject({ ok: false, moved: false })

  // The header chevron collapses the grid's terminal geometry; the panel follows it.
  const terminalPane = page.locator('[data-wb-pane="terminal"]')
  await expect(
    terminalPane.locator('[data-wb-terminal][data-session-id="bash-1"]'),
  ).toHaveAttribute('data-ready', 'true', { timeout: 15000 })
  await page.getByTestId('wb-term-collapse').click()
  await expect(terminalPane).toHaveAttribute('data-terminal-state', 'collapsed')
  await expect(page.getByTestId('wb-term-collapse')).toHaveAttribute('aria-expanded', 'false')
  await expect(terminalPane.locator('.wb-terminal-stage')).toBeHidden()

  expect(await focusPaneIn('terminal')).toEqual({
    ok: true,
    moved: true,
    role: 'tab',
    selected: 'true',
    inPane: true,
  })

  // Tabbing through the collapsed header never reaches the hidden terminal body.
  const tabStaysInHeader = async () => {
    for (let step = 0; step < 6; step += 1) {
      await page.keyboard.press('Tab')
      const inBody = await page.evaluate(() =>
        Boolean(document.activeElement?.closest('.wb-terminal-body')),
      )
      expect(inBody).toBe(false)
    }
  }
  await tabStaysInHeader()

  await page.getByTestId('wb-term-collapse').click()
  await expect(terminalPane).toHaveAttribute('data-terminal-state', 'open')
  await expect(terminalPane.locator('.wb-terminal-stage')).toBeVisible()

  // With every session closed, the collapsed empty state sits behind the same boundary.
  const sessionTabs = terminalPane.locator('[data-wb-term-session]')
  while ((await sessionTabs.count()) > 0) {
    const tab = sessionTabs.first()
    await tab.hover()
    await tab.getByRole('button', { name: /^Close/ }).click()
  }
  await expect(page.getByTestId('wb-term-empty-new')).toBeVisible()
  await page.getByTestId('wb-term-collapse').click()
  await expect(terminalPane).toHaveAttribute('data-terminal-state', 'collapsed')
  await expect(page.getByTestId('wb-term-empty-new')).toBeHidden()
  await page.getByTestId('wb-term-collapse').focus()
  await tabStaysInHeader()
  expect(errors).toEqual([])
})

test('a late split attachment leaves terminal rename focused', async ({ page }, testInfo) => {
  await page.goto('/?terminal-lifecycle=deferred')
  if (isTouchProject(testInfo)) await page.getByTestId('mobile-pane-terminal').tap()
  const logs = page.getByRole('tab', { name: 'dev server' })
  await logs.click()
  await expect(page.locator('[data-wb-terminal][data-session-id="logs-2"]')).toHaveAttribute(
    'data-ready',
    'true',
  )
  await page.getByTestId('wb-term-split').click()
  const bash = page.locator('[data-wb-terminal][data-session-id="bash-1"]')
  await expect(bash).toHaveAttribute('data-ready', 'false')
  await logs.press('F2')
  const input = page.getByTestId('wb-term-rename-input-logs-2')
  await expect(input).toBeFocused()
  await input.fill('pending name')

  // Finish the attachment without moving focus to the fixture button.
  await page.getByRole('button', { name: 'Release attachment' }).dispatchEvent('click')
  await expect(bash).toHaveAttribute('data-ready', 'true')
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('pending name')
  await input.press('Escape')
  await expect(logs).toBeFocused()
})
