// DAG-LAB layout registry — twelve ways to read one execution DAG.
// trak parent plan: 1301605d-32c9-492d-8fa3-548b728b3b1a (DAG-LAB)
//
// Every mode is a function over the same store snapshot; the switcher
// re-runs layout live and FLIP carries the cards to their new homes. All
// modes are pure except `stable`, which keeps a skeleton of previous
// positions on purpose (stability needs memory — see core/stable-layout).

import { computeLayout } from '../layout'
import { stableCompute } from '../stable-layout'
import type { LayoutInput, LayoutMode } from './types'
import { computeRadial } from './radial'
import { computeLanes } from './lanes'
import { computeWaves } from './waves'
import { computeTreemap } from './treemap'
import { computeIcicle } from './icicle'
import { computeForce } from './force'
import { computePhysicsFrame } from './physics-sim'
import { computeDiagonal } from './diagonal'
import { computeOutline } from './outline'
import { computeEpics } from './epics'

export type { LayoutInput, LayoutMode } from './types'

export const LAYOUT_MODES: LayoutMode[] = [
  {
    id: 'stable',
    name: 'stable ↓',
    blurb:
      'Anchored mermaid: expand inserts the new cluster locally below its parent; placed cards never reshuffle (use the re-layout button to tidy). [TE-1/stable]',
    compute: stableCompute,
  },
  {
    id: 'dissolve',
    name: 'mermaid ↓',
    blurb:
      'Flat global dagre graph, top-down — the traditional mermaid look (full re-layout on every expand).',
    compute: (i: LayoutInput) =>
      computeLayout(i.index, i.open, i.showArchived, i.edges, i.sizes, i.viewportW, 'TB'),
  },
  {
    id: 'metro',
    name: 'metro →',
    blurb: 'Left-to-right pipeline: upstream west, downstream east. [DAG-LAB/metro]',
    compute: (i: LayoutInput) =>
      computeLayout(i.index, i.open, i.showArchived, i.edges, i.sizes, i.viewportW, 'LR'),
  },
  {
    id: 'radial',
    name: 'radial',
    blurb: 'Orbital hierarchy: depth rings, lineage wedges. [DAG-LAB/radial]',
    compute: computeRadial,
  },
  {
    id: 'lanes',
    name: 'lanes',
    blurb: 'Status swimlanes — kanban × DAG; blocked work visibly crosses lanes. [DAG-LAB/lanes]',
    compute: computeLanes,
  },
  {
    id: 'waves',
    name: 'waves',
    blurb: 'Execution waves: wave 0 is startable NOW; deeper waves are more blocked. [DAG-LAB/waves]',
    compute: computeWaves,
  },
  {
    id: 'treemap',
    name: 'treemap',
    blurb: 'Area = amount of work; expanding a tile reveals its children inside. [DAG-LAB/treemap]',
    compute: computeTreemap,
  },
  {
    id: 'icicle',
    name: 'icicle',
    blurb: 'Proportional partition: width = subtree weight, depth = literal depth. [DAG-LAB/icicle]',
    compute: computeIcicle,
  },
  {
    id: 'force',
    name: 'force',
    blurb: 'Deterministic force-directed: clusters of related work emerge. [DAG-LAB/force]',
    compute: computeForce,
  },
  {
    id: 'physics',
    name: 'physics ✨',
    blurb:
      'Live force simulation — grab a node and fling it; the graph settles organically. [DAG-LAB/physics]',
    compute: computePhysicsFrame,
  },
  {
    id: 'diagonal',
    name: 'diagonal',
    blurb: 'Dependency staircase: matrix-style audit, every dep an explicit elbow. [DAG-LAB/diagonal]',
    compute: computeDiagonal,
  },
  {
    id: 'outline',
    name: 'outline',
    blurb: 'Indented outline with bracket-arc dependencies in the right gutter. [DAG-LAB/outline]',
    compute: computeOutline,
  },
  {
    id: 'epics',
    name: 'epics',
    blurb: 'Ownership columns per epic; cross-epic dependencies become ribbons. [DAG-LAB/epics]',
    compute: computeEpics,
  },
]

export const DEFAULT_LAYOUT_MODE = 'stable'

export function layoutMode(id: string): LayoutMode {
  return LAYOUT_MODES.find((m) => m.id === id) ?? LAYOUT_MODES[0]!
}
