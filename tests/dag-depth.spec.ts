// Playwright journey for TE-12 — execution-DAG depth control in the dossier:
// Direct children by DEFAULT (pinned), an All view down to the leaves on
// demand.
//
// The journey (read-only, live data, no smoke facets):
//   land on `/` → the Workload dossier's Execution DAG defaults to DIRECT
//   (toggle state + node count assert it) → switch to All → a known deep
//   leaf renders, containment hulls exist (and geometrically contain their
//   content), the picture still reads top-to-bottom as execution order
//   (TE-9, checked with the same lift-to-common-cohort projection the
//   layout uses, cycle-aware) → click a deep node → its dossier → return →
//   the choice persisted (session-local, NOT in the URL) → a mid-tree scope
//   with grandchildren shows them in All → ROLES-EXEC (the contract's
//   example — leaf-only children in today's data) renders its cohort in
//   both depths → reload keeps the choice (sessionStorage) while the URL
//   stays clean.
//
// Assumes vite on :3300 (playwright.config.ts) and trak live on :44107.

import { test, expect, type Page } from '@playwright/test'

/** Boot — the default destination is the Workload dossier. */
async function boot(page: Page, path = '/'): Promise<void> {
  await page.goto(path)
  const username = page.getByPlaceholder(/username/i)
  if (await username.isVisible({ timeout: 2000 }).catch(() => false)) {
    await username.fill('ben')
    await page.getByPlaceholder(/password/i).fill('test123')
    await page.getByRole('button', { name: /login/i }).click()
  }
  await page.waitForSelector('.dossier-title', { timeout: 30000 })
}

/** Wait for the background depends_on edge fetch to land. */
async function edgesLoaded(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const s = (window as any).__trakStore
          return s && !s.edgesLoading() && s.edges().length > 0
        }),
      { timeout: 30000 },
    )
    .toBe(true)
}

interface TreeShape {
  rootId: string
  /** Renderable (non-archived) direct children of the Workload root. */
  directCount: number
  /** Leaves / internal scopes across the whole renderable subtree. */
  leafCount: number
  scopeCount: number
  /** A leaf at depth ≥ 2 (a grandchild or deeper) + its parent + title. */
  deepLeafId: string
  deepLeafParentId: string
  deepLeafTitle: string
  /** A mid-tree (depth ≥ 1) scope that HAS grandchildren, + one of them. */
  midScopeId: string
  midScopeTitle: string
  midScopeDirectCount: number
  midScopeGrandchildId: string
  /** ROLES-EXEC — the contract's named example scope. */
  rolesExecId: string | null
  rolesExecDirectCount: number
}

/** Walk the loaded index exactly like the app (archived subtrees pruned). */
function readShape(page: Page): Promise<TreeShape> {
  return page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = (window as any).__trakStore
    const idx = s.index()
    const rootId: string = idx.rootId
    const kidsOf = (id: string): { id: string; title: string; status: string }[] =>
      (idx.childrenOf.get(id) ?? []).filter(
        (n: { status: string }) => n.status.toLowerCase() !== 'archived',
      )

    const direct = kidsOf(rootId)
    let leafCount = 0
    let scopeCount = 0
    let deep: { id: string; parentId: string; title: string } | null = null
    let mid: { id: string; title: string; directCount: number; grandchild: string } | null =
      null
    const walk = (pid: string, depth: number): void => {
      for (const c of kidsOf(pid)) {
        const kids = kidsOf(c.id)
        if (kids.length > 0) {
          scopeCount += 1
          if (!mid && depth >= 1) {
            const g = kids.find((k) => kidsOf(k.id).length > 0)
            if (g) {
              mid = {
                id: c.id,
                title: c.title,
                directCount: kids.length,
                grandchild: kidsOf(g.id)[0]!.id,
              }
            }
          }
          walk(c.id, depth + 1)
        } else {
          leafCount += 1
          if (!deep && depth >= 2) deep = { id: c.id, parentId: pid, title: c.title }
        }
      }
    }
    walk(rootId, 0)
    if (!deep) throw new Error('no leaf at depth ≥ 2 in the Workload tree')
    if (!mid) throw new Error('no mid-tree scope with grandchildren in the Workload tree')
    const d = deep as { id: string; parentId: string; title: string }
    const m = mid as { id: string; title: string; directCount: number; grandchild: string }

    let rolesExecId: string | null = null
    let rolesExecDirectCount = 0
    for (const n of idx.byId.values()) {
      if (/\bROLES-EXEC\b/.test(n.title)) {
        rolesExecId = n.id
        rolesExecDirectCount = kidsOf(n.id).length
        break
      }
    }
    return {
      rootId,
      directCount: direct.length,
      leafCount,
      scopeCount,
      deepLeafId: d.id,
      deepLeafParentId: d.parentId,
      deepLeafTitle: d.title,
      midScopeId: m.id,
      midScopeTitle: m.title,
      midScopeDirectCount: m.directCount,
      midScopeGrandchildId: m.grandchild,
      rolesExecId,
      rolesExecDirectCount,
    }
  })
}

/**
 * TE-9 in the All view, read off the rendered SVG with the SAME semantics
 * the layout ranks by: every depends_on edge is lifted to the cohort of the
 * endpoints' nearest common ancestor; if the projected pair is not part of
 * a dependency cycle there (dagre must break cycles — no consistent order
 * exists), the prerequisite's center must sit ABOVE the dependent's.
 * Ancestor↔descendant edges are skipped: containment makes above/below
 * meaningless for them.
 */
function te9Violations(
  page: Page,
): Promise<{ total: number; checked: number; violations: number }> {
  return page.evaluate(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = (window as any).__trakStore
    const idx = s.index()
    const parentId = (id: string): string | null => idx.byId.get(id)?.parentId ?? null

    const svg = document.querySelector('svg.dossier-dag')!
    const centers = new Map<string, number>()
    const grab = (sel: string, attr: string, rectSel: string): void => {
      for (const el of svg.querySelectorAll(sel)) {
        const r = el.querySelector(rectSel)!
        centers.set(
          el.getAttribute(attr)!,
          parseFloat(r.getAttribute('y')!) + parseFloat(r.getAttribute('height')!) / 2,
        )
      }
    }
    grab('[data-dag-node]', 'data-dag-node', '.dossier-node-rect')
    grab('[data-hull-id]', 'data-hull-id', '.dossier-hull-rect')

    const edges = [...svg.querySelectorAll('g[data-edge-from]')].map((g) => ({
      from: g.getAttribute('data-edge-from')!,
      to: g.getAttribute('data-edge-to')!,
      kind: g.getAttribute('data-edge-kind')!,
    }))

    // Lift an edge to its NCA cohort (the one cohort where the layout ranks
    // it). Null for ancestor↔descendant pairs.
    const chainUp = (id: string): string[] => {
      const out: string[] = []
      let cur: string | null = id
      const seen = new Set<string>()
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        out.push(cur)
        cur = parentId(cur)
      }
      return out
    }
    const lift = (
      from: string,
      to: string,
    ): { cohort: string; pf: string; pt: string } | null => {
      const cf = chainUp(from)
      const ctSet = new Set(chainUp(to))
      let nca: string | null = null
      for (const a of cf) {
        if (ctSet.has(a)) {
          nca = a
          break
        }
      }
      if (!nca || nca === from || nca === to) return null
      const proj = (id: string): string => {
        let cur = id
        while (parentId(cur) !== nca) cur = parentId(cur)!
        return cur
      }
      return { cohort: nca, pf: proj(from), pt: proj(to) }
    }

    // Per-cohort ranking graphs in DOWNWARD (render) direction — exactly the
    // edges the layout hands dagre: depends_on flipped, blocks as stored,
    // relates/duplicates only when direct siblings.
    const graphs = new Map<string, Map<string, string[]>>()
    const addRank = (cohort: string, up: string, down: string): void => {
      let g = graphs.get(cohort)
      if (!g) {
        g = new Map()
        graphs.set(cohort, g)
      }
      const a = g.get(up) ?? []
      a.push(down)
      g.set(up, a)
    }
    const lifted = new Map<string, { cohort: string; pf: string; pt: string } | null>()
    for (const e of edges) {
      const l = lift(e.from, e.to)
      lifted.set(`${e.kind}:${e.from}->${e.to}`, l)
      if (!l) continue
      const direct = l.pf === e.from && l.pt === e.to
      if (e.kind === 'depends_on') addRank(l.cohort, l.pt, l.pf)
      else if (e.kind === 'blocks') addRank(l.cohort, l.pf, l.pt)
      else if (direct) addRank(l.cohort, l.pf, l.pt)
    }
    const reaches = (cohort: string, src: string, dst: string): boolean => {
      const g = graphs.get(cohort)
      if (!g) return false
      const seen = new Set<string>([src])
      const q = [src]
      while (q.length > 0) {
        const cur = q.shift()!
        for (const nxt of g.get(cur) ?? []) {
          if (nxt === dst) return true
          if (!seen.has(nxt)) {
            seen.add(nxt)
            q.push(nxt)
          }
        }
      }
      return false
    }

    let total = 0
    let checked = 0
    let violations = 0
    for (const e of edges) {
      if (e.kind !== 'depends_on') continue
      total += 1
      if (!centers.has(e.from) || !centers.has(e.to)) continue
      const l = lifted.get(`${e.kind}:${e.from}->${e.to}`)
      if (!l) continue // ancestor↔descendant — containment, not order
      // Cycle at the ranked cohort (downward path dependent-side → prereq-
      // side closes a loop): no consistent vertical order exists.
      if (reaches(l.cohort, l.pf, l.pt)) continue
      checked += 1
      if (!(centers.get(e.to)! < centers.get(e.from)!)) violations += 1
    }
    return { total, checked, violations }
  })
}

/**
 * Screenshot the embedded DAG panel with the WHOLE svg visible: CSS-zoom
 * the svg to fit a sane raster (zoom participates in layout, so the panel
 * grows to match), capture, then restore the live styles.
 */
async function dagShot(page: Page, path: string): Promise<void> {
  const dims = await page.evaluate(() => {
    const svg = document.querySelector('svg.dossier-dag') as SVGSVGElement
    const panel = document.querySelector('.dossier-dag-panel') as HTMLElement
    const w = parseFloat(svg.getAttribute('width') ?? '0')
    const h = parseFloat(svg.getAttribute('height') ?? '0')
    const k = Math.min(1500 / Math.max(w, 1), 2600 / Math.max(h, 1), 1)
    ;(svg.style as CSSStyleDeclaration & { zoom: string }).zoom = String(k)
    panel.style.maxHeight = 'none'
    return { w: Math.ceil(w * k), h: Math.ceil(h * k) }
  })
  // The viewport must hold the scaled panel — element shots only paint
  // what the renderer painted.
  await page.setViewportSize({
    width: Math.max(800, Math.min(1700, dims.w + 120)),
    height: Math.max(600, Math.min(2900, dims.h + 160)),
  })
  await page.locator('.dossier-dag-panel').screenshot({ path, timeout: 60000 })
  await page.evaluate(() => {
    const svg = document.querySelector('svg.dossier-dag') as SVGSVGElement
    const panel = document.querySelector('.dossier-dag-panel') as HTMLElement
    ;(svg.style as CSSStyleDeclaration & { zoom: string }).zoom = ''
    panel.style.maxHeight = ''
  })
  await page.setViewportSize({ width: 1600, height: 1000 })
}

const toggleBtn = (page: Page, depth: 'direct' | 'all') =>
  page.locator(`#dossier-sec-dag .dossier-depth-toggle button[data-depth="${depth}"]`)
const dagNodes = (page: Page) => page.locator('.dossier-dag [data-dag-node]')
const dagNode = (page: Page, id: string) =>
  page.locator(`.dossier-dag [data-dag-node="${id}"]`)
const hulls = (page: Page) => page.locator('.dossier-dag .dossier-hull')

test('TE-12 depth control: Direct by default (pinned) → All to the leaves (hulls, TE-9) → deep descend → session persistence → mid-tree grandchildren → ROLES-EXEC', async ({
  page,
}) => {
  page.on('pageerror', (err) => console.log('[browser/error]', err.message))

  // ── 1. land on "/" → Workload dossier, edges ranked ─────────────────────
  await boot(page)
  await edgesLoaded(page)
  const doc = page.locator('.dossier-doc')
  await expect(doc.locator('.dossier-title')).toContainText('Workload')
  const shape = await readShape(page)
  console.log('[shape]', JSON.stringify(shape))

  // ── 2. the DEFAULT is Direct — pinned explicitly ─────────────────────────
  await expect(toggleBtn(page, 'direct')).toHaveClass(/\bon\b/)
  await expect(toggleBtn(page, 'all')).not.toHaveClass(/\bon\b/)
  // Count-asserted: only the root's scopes render, nothing deeper, no hulls.
  await expect(dagNodes(page)).toHaveCount(shape.directCount)
  await expect(dagNode(page, shape.deepLeafId)).toHaveCount(0)
  await expect(hulls(page)).toHaveCount(0)
  await dagShot(page, '/tmp/te12-workload-direct.png')

  // ── 3. switch to All → the full subtree, to the leaves ──────────────────
  await toggleBtn(page, 'all').click()
  await expect(toggleBtn(page, 'all')).toHaveClass(/\bon\b/)
  // The known deep leaf is rendered…
  await expect(dagNode(page, shape.deepLeafId)).toBeVisible({ timeout: 15000 })
  // …every renderable leaf is a node, every internal scope a hull.
  await expect(dagNodes(page)).toHaveCount(shape.leafCount)
  await expect(hulls(page)).toHaveCount(shape.scopeCount)

  // Grouping is geometric: the deep leaf sits INSIDE its parent's hull.
  const leafBox = (await dagNode(page, shape.deepLeafId).boundingBox())!
  const hullBox = (await page
    .locator(`.dossier-dag .dossier-hull[data-hull-id="${shape.deepLeafParentId}"]`)
    .boundingBox())!
  expect(leafBox.x).toBeGreaterThanOrEqual(hullBox.x)
  expect(leafBox.y).toBeGreaterThanOrEqual(hullBox.y)
  expect(leafBox.x + leafBox.width).toBeLessThanOrEqual(hullBox.x + hullBox.width + 1)
  expect(leafBox.y + leafBox.height).toBeLessThanOrEqual(hullBox.y + hullBox.height + 1)

  // TE-9 still holds across the whole subtree (projection- & cycle-aware).
  const te9 = await te9Violations(page)
  console.log('[te9]', JSON.stringify(te9))
  expect(te9.checked).toBeGreaterThan(0)
  expect(te9.violations).toBe(0)

  // Session-local by contract: the URL carries nothing new.
  expect(new URL(page.url()).search).toBe('')
  await dagShot(page, '/tmp/te12-workload-all.png')

  // ── 4. deep nodes still click-to-descend ─────────────────────────────────
  await dagNode(page, shape.deepLeafId).click()
  expect(new URL(page.url()).pathname).toBe(`/f/${shape.deepLeafId}`)
  await expect(doc.locator('.dossier-title')).toContainText(
    shape.deepLeafTitle.slice(0, 24),
  )

  // ── 5. return → the choice persisted within the session ──────────────────
  await page.goBack()
  await expect(doc.locator('.dossier-title')).toContainText('Workload')
  await expect(toggleBtn(page, 'all')).toHaveClass(/\bon\b/)
  await expect(hulls(page).first()).toBeVisible()

  // ── 6. a mid-tree scope in All shows its grandchildren ───────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate((id) => (window as any).__trakStore.openDossier(id), shape.midScopeId)
  await expect(doc.locator('.dossier-title')).toContainText(
    shape.midScopeTitle.slice(0, 24),
  )
  await expect(toggleBtn(page, 'all')).toHaveClass(/\bon\b/) // still sticky
  const grandSel =
    `.dossier-dag [data-dag-node="${shape.midScopeGrandchildId}"], ` +
    `.dossier-dag .dossier-hull[data-hull-id="${shape.midScopeGrandchildId}"]`
  await expect(page.locator(grandSel)).toHaveCount(1, { timeout: 15000 })
  await expect(hulls(page).first()).toBeVisible()
  await dagShot(page, '/tmp/te12-mid-scope-all.png')
  // Direct hides them again — and only the scope's own children remain.
  await toggleBtn(page, 'direct').click()
  await expect(dagNodes(page)).toHaveCount(shape.midScopeDirectCount)
  await expect(page.locator(grandSel)).toHaveCount(0)
  await expect(hulls(page)).toHaveCount(0)
  await toggleBtn(page, 'all').click()

  // ── 7. ROLES-EXEC (the contract's example; leaf-only children today) ────
  expect(shape.rolesExecId, 'the ROLES-EXEC scope exists in the Workload tree').toBeTruthy()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate((id) => (window as any).__trakStore.openDossier(id), shape.rolesExecId)
  await expect(doc.locator('.dossier-title')).toContainText('ROLES-EXEC')
  // All (sticky): every descendant — in today's data its children ARE the
  // leaves, so the cohort renders hull-free with the full child count.
  await expect(toggleBtn(page, 'all')).toHaveClass(/\bon\b/)
  await expect(dagNodes(page)).toHaveCount(shape.rolesExecDirectCount)
  await expect(hulls(page)).toHaveCount(0)
  await dagShot(page, '/tmp/te12-roles-exec-all.png')
  await toggleBtn(page, 'direct').click()
  await expect(dagNodes(page)).toHaveCount(shape.rolesExecDirectCount)
  await dagShot(page, '/tmp/te12-roles-exec-direct.png')
  await toggleBtn(page, 'all').click()

  // ── 8. reload: sessionStorage keeps the choice; the deep link is clean ───
  expect(new URL(page.url()).search).toBe('')
  await page.reload()
  await page.waitForSelector('.dossier-title', { timeout: 30000 })
  await expect(doc.locator('.dossier-title')).toContainText('ROLES-EXEC', {
    timeout: 15000,
  })
  await expect(toggleBtn(page, 'all')).toHaveClass(/\bon\b/)
  await expect(dagNodes(page)).toHaveCount(shape.rolesExecDirectCount, { timeout: 30000 })
})
