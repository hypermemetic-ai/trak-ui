// The common contract every DAG-LAB layout engine implements.
// trak parent plan: 1301605d-32c9-492d-8fa3-548b728b3b1a (DAG-LAB)

import type { DagIndex, DagEdge } from '../dag'
import type { DagLayout, SizeMap } from '../layout'

export interface LayoutInput {
  index: DagIndex
  open: ReadonlySet<string>
  showArchived: boolean
  edges: readonly DagEdge[]
  sizes: SizeMap
  /** Viewport content budget (scroll container minus canvas padding). */
  viewportW: number
  viewportH: number
}

export interface LayoutMode {
  id: string
  /** Switcher label. */
  name: string
  /** One-line UX thesis (switcher tooltip). */
  blurb: string
  compute: (input: LayoutInput) => DagLayout
}
