// Canvas 2D overlay that renders bundled edges on top of Sigma's WebGL.
//
// Sigma owns nodes + the containment edges (rendered as plain lines via
// graphology). For non-containment edges we pre-compute B-spline polylines
// in graph coordinates (see core/edge-bundling.ts). On every Sigma render
// we re-project each polyline point into viewport coordinates using
// sigma.graphToViewport — this avoids the headaches of mirroring Sigma's
// internal projection matrix.
//
// The overlay canvas is positioned absolute over the Sigma container with
// pointer-events: none so it never interferes with Sigma's mouse handling.

import type { BundledEdge } from '../core/edge-bundling'

export interface OverlayTheme {
  /** Base colour per edge kind (hex like "#cf222e"). */
  edgeColors: Record<string, string>
  /** Default opacity for unhighlighted bundles (0..1). */
  bundleAlpha: number
  /** Opacity for highlighted bundles (0..1). */
  highlightAlpha: number
  /** Opacity for dimmed bundles when a highlight is active (0..1). */
  dimAlpha: number
}

export const defaultOverlayTheme: OverlayTheme = {
  edgeColors: {
    depends_on: '#cf222e',
    blocks: '#fb8500',
    relates_to: '#3b82f6',
    duplicates: '#a371f7',
    contains: '#484f58',
  },
  bundleAlpha: 0.35,
  highlightAlpha: 0.95,
  dimAlpha: 0.06,
}

/** Project a graph-space point into viewport pixel coordinates. */
export type Project = (p: { x: number; y: number }) => { x: number; y: number }

export interface OverlayController {
  /** Replace the bundle list and trigger a redraw. */
  setBundles(bundles: BundledEdge[]): void
  /** Highlight bundles whose endpoint ids are in the set. Empty = no highlight. */
  setHighlight(ids: Set<string>): void
  /** Resize the overlay canvas (call on container resize). */
  resize(width: number, height: number): void
  /** Update the projection function (called when Sigma is re-created). */
  setProject(project: Project): void
  /** Trigger a redraw with current state — call from Sigma's afterRender. */
  redraw(): void
  /** Tear down the canvas + DOM. */
  destroy(): void
}

export function mountOverlay(
  parent: HTMLElement,
  theme: OverlayTheme = defaultOverlayTheme,
): OverlayController {
  const canvas = document.createElement('canvas')
  canvas.style.position = 'absolute'
  canvas.style.inset = '0'
  canvas.style.width = '100%'
  canvas.style.height = '100%'
  canvas.style.pointerEvents = 'none'
  canvas.style.zIndex = '5' // above Sigma's WebGL canvas, below DOM overlays
  parent.appendChild(canvas)

  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('bundle-overlay: 2d context unavailable')

  let dpr = window.devicePixelRatio || 1
  let cssW = parent.clientWidth
  let cssH = parent.clientHeight
  setCanvasSize(canvas, ctx, cssW, cssH, dpr)

  let bundles: BundledEdge[] = []
  let highlighted: Set<string> = new Set()
  let project: Project = (p) => p // identity until Sigma is wired up

  // Edge kinds in render order: dimmer kinds drawn first, brighter on top.
  // This puts depends_on / blocks above relates_to so the most important
  // signal isn't washed out by background noise.
  const KIND_ORDER = ['relates_to', 'duplicates', 'blocks', 'depends_on']
  const orderedKindsFor = (set: Set<string>): string[] => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const k of KIND_ORDER) {
      if (set.has(k)) {
        out.push(k)
        seen.add(k)
      }
    }
    for (const k of set) if (!seen.has(k)) out.push(k)
    return out
  }

  const draw = (): void => {
    ctx.save()
    // Reset to identity: we draw in viewport pixels, then scale back so the
    // canvas-pixel buffer matches the high-DPI backing store.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cssW, cssH)

    if (bundles.length === 0) {
      ctx.restore()
      return
    }

    // Group by kind so we minimise strokeStyle changes.
    const byKind = new Map<string, BundledEdge[]>()
    for (const b of bundles) {
      let arr = byKind.get(b.kind)
      if (!arr) {
        arr = []
        byKind.set(b.kind, arr)
      }
      arr.push(b)
    }

    const kinds = orderedKindsFor(new Set(byKind.keys()))
    const hasHighlight = highlighted.size > 0

    for (const kind of kinds) {
      const list = byKind.get(kind)!
      const colour = theme.edgeColors[kind] ?? '#888'
      ctx.lineWidth = kind === 'depends_on' || kind === 'blocks' ? 1.6 : 1.1
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'

      for (const b of list) {
        if (b.points.length < 2) continue
        const isHit =
          hasHighlight &&
          (highlighted.has(b.fromId) || highlighted.has(b.toId))
        const alpha = !hasHighlight
          ? theme.bundleAlpha
          : isHit
            ? theme.highlightAlpha
            : theme.dimAlpha

        ctx.strokeStyle = applyAlpha(colour, alpha)
        ctx.beginPath()
        const first = project(b.points[0]!)
        ctx.moveTo(first.x, first.y)
        for (let i = 1; i < b.points.length; i++) {
          const p = project(b.points[i]!)
          ctx.lineTo(p.x, p.y)
        }
        ctx.stroke()
      }
    }

    ctx.restore()
  }

  const handleResize = (): void => {
    const nextDpr = window.devicePixelRatio || 1
    const nextW = parent.clientWidth
    const nextH = parent.clientHeight
    if (nextDpr === dpr && nextW === cssW && nextH === cssH) return
    dpr = nextDpr
    cssW = nextW
    cssH = nextH
    setCanvasSize(canvas, ctx, cssW, cssH, dpr)
    draw()
  }

  // ResizeObserver is the cleanest way to track the container's box.
  const ro = new ResizeObserver(() => handleResize())
  ro.observe(parent)

  return {
    setBundles(b: BundledEdge[]): void {
      bundles = b
      draw()
    },
    setHighlight(ids: Set<string>): void {
      highlighted = ids
      draw()
    },
    resize(w: number, h: number): void {
      cssW = w
      cssH = h
      setCanvasSize(canvas, ctx, w, h, dpr)
      draw()
    },
    setProject(p: Project): void {
      project = p
      draw()
    },
    redraw(): void {
      draw()
    },
    destroy(): void {
      ro.disconnect()
      canvas.remove()
    },
  }
}

function setCanvasSize(
  canvas: HTMLCanvasElement,
  _ctx: CanvasRenderingContext2D,
  cssW: number,
  cssH: number,
  dpr: number,
): void {
  // Backing store at device pixels for crisp lines on retina.
  canvas.width = Math.max(1, Math.round(cssW * dpr))
  canvas.height = Math.max(1, Math.round(cssH * dpr))
  canvas.style.width = `${cssW}px`
  canvas.style.height = `${cssH}px`
}

/**
 * Multiply a hex colour by an alpha value, returning an rgba() string.
 * Accepts #rgb and #rrggbb. Falls back to the input on parse failure.
 */
function applyAlpha(hex: string, alpha: number): string {
  if (!hex.startsWith('#')) return hex
  let r = 0
  let g = 0
  let b = 0
  if (hex.length === 4) {
    r = parseInt(hex[1]! + hex[1]!, 16)
    g = parseInt(hex[2]! + hex[2]!, 16)
    b = parseInt(hex[3]! + hex[3]!, 16)
  } else if (hex.length === 7) {
    r = parseInt(hex.slice(1, 3), 16)
    g = parseInt(hex.slice(3, 5), 16)
    b = parseInt(hex.slice(5, 7), 16)
  } else {
    return hex
  }
  const a = Math.max(0, Math.min(1, alpha))
  return `rgba(${r}, ${g}, ${b}, ${a})`
}
