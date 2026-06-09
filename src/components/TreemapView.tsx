// Canvas 2D treemap view. Shows the full subtree under the current scope as
// nested rectangles, areas proportional to subtree weight (leaf = 1).
//
// Why canvas: ~900 nodes is too many DOM elements; Canvas is one element and
// repaints in a few ms. We re-layout on resize, scope change, or data change,
// and re-paint on query change (search dims non-matching rectangles).

import { onMount, onCleanup, createEffect, Show } from 'solid-js'
import type { ScopeStore } from '@core/scope-store'
import { layoutTreemap, type TreemapRect } from '@core/treemap'

const STATUS_COLORS: Record<string, string> = {
  done: '#1a7f37',
  in_progress: '#bf8700',
  blocked: '#cf222e',
  open: '#30363d',
  active: '#3fb950',
  decided: '#58a6ff',
  epic: '#a371f7',
  candidate: '#6e7681',
  complete: '#1a7f37',
}

const BG = '#0d1117'
const BORDER = '#0d1117'
const TEXT = '#c9d1d9'
const TEXT_DIM = '#c9d1d955'
const PAD = 4
const TITLE_H = 18

export function TreemapView(props: { store: ScopeStore }) {
  let canvasEl!: HTMLCanvasElement
  let containerEl!: HTMLDivElement
  let rects: TreemapRect[] = []
  // Cache device pixel ratio at mount; if the user moves windows between
  // displays we'd need to listen for changes, but this is good enough for now.
  const dpr = window.devicePixelRatio || 1

  const draw = (): void => {
    if (!canvasEl) return
    const ctx = canvasEl.getContext('2d')
    if (!ctx) return
    const w = canvasEl.width / dpr
    const h = canvasEl.height / dpr
    ctx.clearRect(0, 0, w, h)
    ctx.fillStyle = BG
    ctx.fillRect(0, 0, w, h)

    const q = props.store.query().toLowerCase().trim()
    const matches = (r: TreemapRect): boolean =>
      !q || r.title.toLowerCase().includes(q)

    // Render in depth order so children paint over their containers.
    for (const r of rects) {
      if (r.w < 0.5 || r.h < 0.5) continue
      const m = matches(r)
      const base = STATUS_COLORS[r.status] ?? '#30363d'
      ctx.fillStyle = m ? base : `${base}33` // ~20% alpha when not matching
      ctx.fillRect(r.x, r.y, r.w, r.h)
      // 1px border to separate adjacent siblings.
      ctx.strokeStyle = BORDER
      ctx.lineWidth = 1
      ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1)

      // Label only if the rect is big enough to read it.
      if (r.w >= 40 && r.h >= 16) {
        ctx.fillStyle = m ? TEXT : TEXT_DIM
        const fontSize = r.depth <= 1 ? 13 : 11
        ctx.font = `${fontSize}px system-ui, -apple-system, sans-serif`
        ctx.textBaseline = 'top'
        const padding = 4
        // Rough char-width estimate for truncation. Avoids the cost of
        // measureText on every rect.
        const charW = fontSize * 0.55
        const maxChars = Math.max(1, Math.floor((r.w - 2 * padding) / charW))
        const label =
          r.title.length > maxChars
            ? r.title.slice(0, Math.max(1, maxChars - 1)) + '…'
            : r.title
        ctx.fillText(label, r.x + padding, r.y + padding, r.w - 2 * padding)
      }
    }
  }

  const relayout = (): void => {
    const g = props.store.treemapGraph()
    if (!g || !containerEl) {
      rects = []
      draw()
      return
    }
    const rect = containerEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      rects = []
      draw()
      return
    }
    rects = layoutTreemap(g, props.store.current().rootId, {
      width: rect.width,
      height: rect.height,
      padding: PAD,
      titleHeight: TITLE_H,
    })
    draw()
  }

  const resize = (): void => {
    if (!canvasEl || !containerEl) return
    const rect = containerEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    canvasEl.width = Math.round(rect.width * dpr)
    canvasEl.height = Math.round(rect.height * dpr)
    canvasEl.style.width = `${rect.width}px`
    canvasEl.style.height = `${rect.height}px`
    const ctx = canvasEl.getContext('2d')
    // Reset transform before scaling so repeated resizes don't compound.
    if (ctx) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.scale(dpr, dpr)
    }
    relayout()
  }

  /** Hit-test the topmost rect at the event position. rects are sorted
   *  shallowest first, so iterate backwards. */
  const hitTest = (e: MouseEvent): TreemapRect | null => {
    const bounds = canvasEl.getBoundingClientRect()
    const x = e.clientX - bounds.left
    const y = e.clientY - bounds.top
    for (let i = rects.length - 1; i >= 0; i--) {
      const r = rects[i]
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r
    }
    return null
  }

  // One click idiom: click = select (detail panel), double-click = drill.
  const onClick = (e: MouseEvent): void => {
    const r = hitTest(e)
    if (r) props.store.setSelected(r.id)
  }

  const onDoubleClick = (e: MouseEvent): void => {
    const r = hitTest(e)
    if (!r) return
    const node = props.store.treemapGraph()?.byId.get(r.id)
    if (node && (node.childCount ?? 0) > 0) {
      props.store.drill(r.id, r.title)
    }
  }

  onMount(() => {
    const observer = new ResizeObserver(() => resize())
    observer.observe(containerEl)
    resize()
    canvasEl.addEventListener('click', onClick)
    canvasEl.addEventListener('dblclick', onDoubleClick)
    onCleanup(() => {
      observer.disconnect()
      canvasEl.removeEventListener('click', onClick)
      canvasEl.removeEventListener('dblclick', onDoubleClick)
    })
  })

  // Re-layout on data changes; re-paint on query changes (relayout also paints
  // so this single effect covers both).
  createEffect(() => {
    props.store.treemapGraph()
    props.store.query()
    relayout()
  })

  return (
    <div ref={containerEl!} class="treemap-view">
      <canvas ref={canvasEl!} />
      <Show when={props.store.treemapLoading()}>
        <div class="overlay">loading full subtree…</div>
      </Show>
    </div>
  )
}
