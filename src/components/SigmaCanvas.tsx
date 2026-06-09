import { onMount, onCleanup, createEffect, type Accessor } from 'solid-js'
import {
  mountSigma,
  defaultSigmaTheme,
  type SigmaController,
} from '@canvas/sigma-renderer'
import type { GraphData } from '@core/graph'
import type { LayoutKind } from '@core/layouts'

export interface SigmaCanvasProps {
  graph: Accessor<GraphData | null>
  highlighted: Accessor<Set<string>>
  focused: Accessor<string | null>
  /** When false, the bundled-edge overlay is hidden and Sigma redraws cross-tree edges as straight lines. */
  bundlingEnabled?: Accessor<boolean>
  /** Active layout algorithm. Defaults to 'tree'. */
  layout?: Accessor<LayoutKind>
  onFocus: (id: string | null) => void
  /** Double-click on a node — the drill (re-scope) gesture. */
  onDrill?: (id: string) => void
  /** Hand the parent the controller so overlays (fit-to-view, etc.) can drive Sigma. */
  onController?: (controller: SigmaController | null) => void
}

export function SigmaCanvas(props: SigmaCanvasProps) {
  let containerEl!: HTMLDivElement
  let controller: SigmaController | null = null
  // Track which graph instance the controller was built for so we can detect
  // a real swap (vs. just a highlight/focus reactive read).
  let lastGraph: GraphData | null = null

  const setController = (c: SigmaController | null): void => {
    controller = c
    props.onController?.(c)
  }

  onMount(() => {
    const g = props.graph()
    if (g) {
      setController(
        mountSigma(containerEl, g, defaultSigmaTheme, {
          onClickNode: (id) => props.onFocus(id),
          onClickStage: () => props.onFocus(null),
          onDoubleClickNode: (id) => props.onDrill?.(id),
        }),
      )
      lastGraph = g
    }

    // React to graph data changes — first non-null mount handled above; later
    // swaps go through controller.setData. If the graph arrives after onMount
    // (the common case during loadGraph), this effect will catch it.
    createEffect(() => {
      const next = props.graph()
      if (!next) return
      if (next === lastGraph) return
      if (controller) {
        controller.setData(next)
      } else {
        setController(
          mountSigma(containerEl, next, defaultSigmaTheme, {
            onClickNode: (id) => props.onFocus(id),
            onClickStage: () => props.onFocus(null),
            onDoubleClickNode: (id) => props.onDrill?.(id),
          }),
        )
      }
      lastGraph = next
    })

    createEffect(() => {
      const ids = props.highlighted()
      controller?.setHighlight(ids)
    })

    createEffect(() => {
      const id = props.focused()
      controller?.setFocused(id)
    })

    createEffect(() => {
      const enabled = props.bundlingEnabled?.()
      if (enabled === undefined) return
      controller?.setBundlingEnabled(enabled)
    })

    createEffect(() => {
      const kind = props.layout?.() ?? 'tree'
      controller?.setLayout(kind)
    })
  })

  onCleanup(() => {
    controller?.destroy()
    setController(null)
  })

  return <div ref={containerEl} class="sigma-container" />
}
