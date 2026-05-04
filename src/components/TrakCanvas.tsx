import { onMount, onCleanup } from 'solid-js'
import { TrakRenderer, defaultTheme, type TreeRenderNode } from '@canvas/renderer'
import type { TrakConnection } from '@core/connection'

export interface TrakCanvasProps {
  conn: TrakConnection
}

export function TrakCanvas(props: TrakCanvasProps) {
  let canvasEl!: HTMLCanvasElement

  onMount(() => {
    const renderer = new TrakRenderer(canvasEl, defaultTheme)

    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      renderer.resize(entry.contentRect.width, entry.contentRect.height)
      // Re-render placeholder content on resize.
      renderer.renderTree(placeholder)
    })
    observer.observe(canvasEl)

    // TODO(TRAK-UI-4): wire to TrakStore — load roots via props.conn.facet.list()
    // and render the actual tree. For now just paint a stub so the canvas mounts.
    void props.conn // keep ref so unused-prop lint is silent

    const placeholder: TreeRenderNode[] = [
      { id: 'stub-1', title: 'Welcome to trak', status: 'open', depth: 0, y: 0 },
      { id: 'stub-2', title: 'Loading facets…', status: 'open', depth: 1, y: 0 },
    ]
    renderer.renderTree(placeholder)

    onCleanup(() => {
      renderer.destroy()
      observer.disconnect()
    })
  })

  return <canvas ref={canvasEl} class="trak-canvas" />
}
