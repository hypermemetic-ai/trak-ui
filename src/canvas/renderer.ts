// Canvas 2D scene-graph renderer (skeleton).
//
// This is the placeholder shipped with the scaffold — full implementation
// (layout algorithms, hit-testing, pan/zoom) lands in TRAK-UI-3 onward.
// The shape of the public API is locked in here so SolidJS bindings can
// compile against it.

export interface Theme {
  bg: string
  text: string
  textMuted: string
  nodeBg: string
  nodeStroke: string
  edge: string
  fonts: {
    body: string
    title: string
    mono: string
  }
}

export const defaultTheme: Theme = {
  bg: '#0d1117',
  text: '#c9d1d9',
  textMuted: '#8b949e',
  nodeBg: '#161b22',
  nodeStroke: '#30363d',
  edge: '#484f58',
  fonts: {
    body: '13px ui-monospace, SFMono-Regular, Menlo, monospace',
    title: '14px system-ui, -apple-system, sans-serif',
    mono: '12px ui-monospace, SFMono-Regular, Menlo, monospace',
  },
}

export interface TreeRenderNode {
  id: string
  title: string
  status: string
  depth: number
  /** Vertical position in canvas pixels (top of node). */
  y: number
}

interface NodeRect {
  id: string
  x: number
  y: number
  w: number
  h: number
}

const NODE_HEIGHT = 28
const ROW_GAP = 4
const INDENT = 18
const PADDING_X = 24
const PADDING_Y = 16

export class TrakRenderer {
  private ctx: CanvasRenderingContext2D
  private theme: Theme
  private dpr = 1
  private width = 0
  private height = 0
  private hits: NodeRect[] = []

  constructor(private canvas: HTMLCanvasElement, theme: Theme = defaultTheme) {
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D context unavailable')
    this.ctx = ctx
    this.theme = theme
    this.dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
  }

  resize(width: number, height: number): void {
    this.width = width
    this.height = height
    this.canvas.width = Math.floor(width * this.dpr)
    this.canvas.height = Math.floor(height * this.dpr)
    this.canvas.style.width = `${width}px`
    this.canvas.style.height = `${height}px`
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    this.clear()
  }

  clear(): void {
    this.ctx.fillStyle = this.theme.bg
    this.ctx.fillRect(0, 0, this.width, this.height)
    this.hits = []
  }

  /** Render a flat list of tree nodes (placeholder layout — no scroll/viewport yet). */
  renderTree(nodes: TreeRenderNode[]): void {
    this.clear()
    const ctx = this.ctx

    if (nodes.length === 0) {
      ctx.fillStyle = this.theme.textMuted
      ctx.font = this.theme.fonts.body
      ctx.textBaseline = 'top'
      ctx.fillText('No facets yet — create one to get started.', PADDING_X, PADDING_Y)
      return
    }

    nodes.forEach((node, i) => {
      const x = PADDING_X + node.depth * INDENT
      const y = PADDING_Y + i * (NODE_HEIGHT + ROW_GAP)
      const w = Math.max(120, this.width - x - PADDING_X)
      this.drawNode({ id: node.id, x, y, w, h: NODE_HEIGHT }, node.title, node.status)
    })
  }

  private drawNode(rect: NodeRect, title: string, status: string): void {
    const ctx = this.ctx
    ctx.fillStyle = this.theme.nodeBg
    ctx.strokeStyle = this.theme.nodeStroke
    ctx.lineWidth = 1
    roundRect(ctx, rect.x, rect.y, rect.w, rect.h, 4)
    ctx.fill()
    ctx.stroke()

    ctx.fillStyle = this.theme.text
    ctx.font = this.theme.fonts.title
    ctx.textBaseline = 'middle'
    ctx.fillText(truncate(ctx, title, rect.w - 80), rect.x + 10, rect.y + rect.h / 2)

    ctx.fillStyle = this.theme.textMuted
    ctx.font = this.theme.fonts.mono
    ctx.textAlign = 'right'
    ctx.fillText(status, rect.x + rect.w - 10, rect.y + rect.h / 2)
    ctx.textAlign = 'left'

    this.hits.push(rect)
  }

  /** Returns the facet ID at (x, y) or null. */
  hitTest(x: number, y: number): string | null {
    for (const r of this.hits) {
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
        return r.id
      }
    }
    return null
  }

  destroy(): void {
    this.hits = []
    // Future: detach interaction listeners installed by the renderer.
  }
}

// ─── helpers ──────────────────────────────────────────────────────────────

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

function truncate(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  const ellipsis = '…'
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (ctx.measureText(text.slice(0, mid) + ellipsis).width <= maxWidth) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return text.slice(0, lo) + ellipsis
}
