import { expect, test, type Page } from '@playwright/test'

const ADMIN = process.env.E2E_ADMIN ?? 'e2e-admin-secret'

type Ev = { type: string; midi: number; source: string }

async function openPiece(page: Page, title: string) {
  await page.goto('/?e2e#/')
  await page.getByRole('button', { name: new RegExp(title) }).first().click()
  await expect(page.locator('.score svg').first()).toBeVisible({ timeout: 20_000 })
}

/** Plays the keys the on-screen keyboard currently highlights (the expected notes in Wait mode). */
async function playHinted(page: Page, colors: string[]): Promise<number> {
  const keys = page.locator('.kb g[role="button"]')
  const n = await keys.count()
  const hinted: string[] = []
  for (let i = 0; i < n; i++) {
    const fill = await keys.nth(i).locator('rect').getAttribute('fill')
    if (fill && colors.includes(fill)) hinted.push((await keys.nth(i).getAttribute('aria-label'))!)
  }
  for (const name of hinted) {
    const key = page.locator(`.kb g[aria-label="${name}"]`)
    await key.dispatchEvent('pointerdown')
  }
  for (const name of hinted) await page.locator(`.kb g[aria-label="${name}"]`).dispatchEvent('pointerup')
  return hinted.length
}

test('library shows the starter pieces without a token', async ({ page }) => {
  await page.goto('/#/')
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible()
  await expect(page.locator('.list .item')).toHaveCount(12)
  await page.getByPlaceholder('Search title or composer').fill('ode')
  await expect(page.locator('.list .item')).toHaveCount(1)
  await expect(page.getByText('Ode to Joy')).toBeVisible()
})

test('wait mode: play a piece to the end on the screen keyboard and get a review', async ({ page }) => {
  await openPiece(page, 'Hot Cross Buns')
  await page.getByRole('button', { name: 'Screen' }).click()
  await page.getByLabel('Hands').selectOption('R')
  await page.getByRole('button', { name: '1-2-3' }).click() // count-in off
  await page.getByRole('button', { name: /Start/ }).click()
  let played = 0
  for (let i = 0; i < 80; i++) {
    if (await page.getByRole('dialog', { name: 'Review' }).isVisible()) break
    const n = await playHinted(page, ['#2f6fed'])
    played += n
    await page.waitForTimeout(n ? 120 : 250)
  }
  await expect(page.getByRole('dialog', { name: 'Review' })).toBeVisible()
  expect(played).toBeGreaterThan(10)
  await expect(page.getByRole('dialog', { name: 'Review' }).getByText('accuracy')).toBeVisible()
  // The score shows the result colours.
  const green = await page.locator('.score svg [fill="#1f9d55"], .score svg [stroke="#1f9d55"]').count()
  expect(green).toBeGreaterThan(0)
})

test('wait mode blocks on a wrong note and the skip button moves on', async ({ page }) => {
  await openPiece(page, 'Mary Had a Little Lamb')
  await page.getByRole('button', { name: 'Screen' }).click()
  await page.getByLabel('Hands').selectOption('R')
  await page.getByRole('button', { name: '1-2-3' }).click()
  await page.getByRole('button', { name: /Start/ }).click()
  await expect.poll(() => page.locator('.kb rect[fill="#2f6fed"]').count()).toBeGreaterThan(0)
  await page.locator('.kb g[aria-label="F♯2"], .kb g[aria-label="C♯3"]').first().dispatchEvent('pointerdown')
  await expect(page.locator('.feedback')).toContainText('wrong')
  await page.getByRole('button', { name: 'Skip' }).click()
  await page.getByRole('button', { name: /Stop/ }).click()
})

test('token: create with the admin token, practise, stats survive a reload', async ({ page, browser }) => {
  await page.goto('/?e2e#/settings')
  await page.getByPlaceholder(/Admin token/).fill(ADMIN)
  await page.getByRole('button', { name: 'Create new token' }).click()
  await expect(page.getByText(/Access token created/)).toBeVisible()
  const token = (await page.locator('.tokenbox .mono').textContent())!.trim()
  expect(token).toMatch(/^pnt_[a-z2-7-]{60,}$/)
  await expect(page.locator('.tokenbox img')).toBeVisible() // QR code

  await openPiece(page, 'Hot Cross Buns')
  await page.getByRole('button', { name: 'Screen' }).click()
  await page.getByLabel('Hands').selectOption('R')
  await page.getByRole('button', { name: /Start/ }).click()
  for (let i = 0; i < 80; i++) {
    if (await page.getByRole('dialog', { name: 'Review' }).isVisible()) break
    const n = await playHinted(page, ['#2f6fed'])
    await page.waitForTimeout(n ? 120 : 250)
  }
  await page.locator('.rate').getByRole('button', { name: '2', exact: true }).click()
  // Sync and check that the server has the session and the rating.
  await expect.poll(async () => {
    await page.evaluate(async () => (window as unknown as { __piano: { store: { sync(): Promise<void> } } }).__piano.store.sync())
    const body = await (await page.request.get('/api/sync', { headers: { Authorization: `Bearer ${token}` } })).json()
    return [body.sessions.length, (body.ratings as { manual: number | null }[]).map((r) => r.manual)]
  }, { timeout: 15_000 }).toEqual([1, [2]])

  // A fresh device with the sync link sees the same stats and rating.
  const other = await browser.newContext()
  const p2 = await other.newPage()
  await p2.goto(`/#t=${encodeURIComponent(token)}`)
  await expect(p2.getByText('Access token added to this device.')).toBeVisible()
  await expect(p2.locator('.badge.info', { hasText: 'you 2.0' }).first()).toBeVisible()
  await p2.goto('/#/stats')
  await expect(p2.locator('.tile').filter({ hasText: 'sessions' })).toContainText('1')
  await other.close()
})

test('drills: generates a phrase and adapts the level', async ({ page }) => {
  await page.goto('/?e2e#/drills')
  await expect(page.locator('.score svg').first()).toBeVisible({ timeout: 20_000 })
  await page.evaluate(async () => {
    const p = (window as unknown as { __piano: { inputs: { start(a: string, b: object): Promise<void> } } }).__piano
    await p.inputs.start('keyboard', { selfFilter: false, volume: 0 })
  })
  await page.getByRole('button', { name: /Play/ }).click()
  await page.waitForTimeout(3500) // count-in (one bar)
  for (let i = 0; i < 60; i++) {
    if (await page.locator('.result').isVisible()) break
    const n = await playHinted(page, ['#2f6fed', '#e8762c'])
    await page.waitForTimeout(n ? 120 : 250)
  }
  await expect(page.locator('.result')).toContainText('level up')
})

test('works offline after the first visit', async ({ page, context, browserName }) => {
  test.skip(browserName === 'webkit', 'Playwright WebKit does not run service workers')
  await page.goto('/#/')
  await expect(page.locator('.list .item')).toHaveCount(12)
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
  })
  await page.reload()
  await page.getByRole('button', { name: /Ode to Joy/ }).click()
  await expect(page.locator('.score svg').first()).toBeVisible({ timeout: 20_000 })
  await page.goto('/#/')
  await page.getByRole('button', { name: 'Keep offline' }).first().click()
  await expect(page.locator('.badge.ok', { hasText: 'offline' }).first()).toBeVisible()
  await context.setOffline(true)
  await page.reload()
  await expect(page.getByText('offline', { exact: true }).first()).toBeVisible()
  await expect(page.locator('.list .item')).toHaveCount(12)
  await page.getByRole('button', { name: /Ode to Joy/ }).click()
  await expect(page.locator('.score svg').first()).toBeVisible({ timeout: 20_000 })
  await context.setOffline(false)
})

test('microphone input reaches the note bus (fake mic playing C4)', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'fake microphone only in Chromium')
  await openPiece(page, 'Hot Cross Buns')
  await page.getByRole('button', { name: 'Mic' }).click()
  await expect(page.locator('.badge', { hasText: 'input: mic' })).toBeVisible()
  await expect.poll(async () => page.evaluate(() =>
    ((window as unknown as { __piano: { events: Ev[] } }).__piano.events)
      .filter((e) => e.source === 'mic' && e.type === 'on').map((e) => e.midi)), { timeout: 15_000 }).toContain(60)
  const all = await page.evaluate(() => ((window as unknown as { __piano: { events: Ev[] } }).__piano.events)
    .filter((e) => e.source === 'mic' && e.type === 'on').map((e) => e.midi))
  const wrong = all.filter((m) => m !== 60)
  expect(wrong.length).toBeLessThanOrEqual(Math.max(1, all.length / 4))
})

test('strict security headers, and no request leaves the origin', async ({ page }) => {
  const foreign: string[] = []
  const violations: string[] = []
  page.on('request', (r) => {
    const u = new URL(r.url())
    if (!['127.0.0.1', 'localhost'].includes(u.hostname) && !u.protocol.startsWith('data') && !u.protocol.startsWith('blob')) foreign.push(r.url())
  })
  page.on('console', (m) => m.text().includes('Content Security Policy') && violations.push(m.text()))
  const res = await page.goto('/#/')
  expect(res!.headers()['content-security-policy']).toContain("default-src 'self'")
  expect(res!.headers()['permissions-policy']).toContain('microphone=(self)')
  await page.getByRole('button', { name: /Für Elise/ }).click()
  await expect(page.locator('.score svg').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Screen' }).click()
  await page.getByLabel('Mode').selectOption('listen')
  await page.getByRole('button', { name: /Start/ }).click()
  await page.waitForTimeout(1500)
  await page.getByRole('button', { name: /Stop/ }).click()
  await page.goto('/#/settings')
  await page.goto('/#/stats')
  expect(foreign).toEqual([])
  expect(violations).toEqual([])
})
