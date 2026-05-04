// Buchheim O(n) tidy tree layout for the trak containment forest.
//
// Implements "Improving Walker's Algorithm to Run in Linear Time" (Buchheim,
// Jünger, Leipert 2002). Two passes: firstWalk sets preliminary positions
// post-order, secondWalk computes final positions pre-order by accumulating
// modifiers. apportion() resolves contour conflicts between sibling subtrees
// using threaded leftmost / rightmost contour traversal.
//
// Forest support: each root is laid out independently then offset
// horizontally so subtrees don't overlap.
//
// Mutates GraphNode.x / GraphNode.y in place. Pure TS, no DOM.
//
// Sigma's coordinate system has y growing downward visually but graphology /
// sigma treat (x, y) as plain Cartesian and Sigma flips y for screen
// rendering. We emit y growing positive for deeper levels; that comes out
// looking like a top-down tree in Sigma's default camera.

import type { GraphData, GraphNode } from './graph'

export interface TreeLayoutOptions {
  /** Horizontal distance between adjacent sibling nodes. */
  siblingDistance: number
  /** Vertical distance between successive tree levels. */
  levelDistance: number
  /** Extra horizontal padding between non-sibling subtrees. */
  subtreeDistance: number
  /** Layout orientation. Only 'top-down' is supported in v1. */
  orientation?: 'top-down' | 'left-right' | 'radial'
}

const DEFAULTS: TreeLayoutOptions = {
  siblingDistance: 60,
  levelDistance: 100,
  subtreeDistance: 80,
  orientation: 'top-down',
}

/** Internal per-node bookkeeping for Buchheim's algorithm. */
interface BNode {
  id: string
  parent: BNode | null
  children: BNode[]
  /** Index of this node among its siblings (0-based). */
  number: number
  /** Preliminary x set during firstWalk. */
  prelim: number
  /** Modifier added to all descendants' prelim during secondWalk. */
  mod: number
  /** Threaded contour pointer (leftmost or rightmost), for apportion. */
  thread: BNode | null
  /** Default ancestor used by apportion to resolve conflicts. */
  ancestor: BNode
  /** Shift accumulator for executeShifts. */
  shift: number
  change: number
  /** Final coordinates assigned in secondWalk. */
  x: number
  y: number
}

/**
 * Build the parent/children structure from `parent_id` fields.
 * Children are kept in insertion order (which matches graph load order).
 */
export function buildTreeStructure(graph: GraphData): {
  roots: GraphNode[]
  children: Map<string, GraphNode[]>
} {
  const children = new Map<string, GraphNode[]>()
  const roots: GraphNode[] = []
  for (const node of graph.nodes) {
    const parentId = node.parentId
    if (parentId !== null && graph.byId.has(parentId)) {
      let bucket = children.get(parentId)
      if (!bucket) {
        bucket = []
        children.set(parentId, bucket)
      }
      bucket.push(node)
    } else {
      roots.push(node)
    }
  }
  return { roots, children }
}

/**
 * Lay out the containment forest using Buchheim's algorithm.
 *
 * Mutates `node.x` and `node.y` for every node reachable from a root.
 * Disconnected nodes (orphan: parent_id points to a node we don't have)
 * are treated as additional roots so they still get coordinates.
 */
export function layoutTree(
  graph: GraphData,
  opts?: Partial<TreeLayoutOptions>,
): void {
  const o: TreeLayoutOptions = { ...DEFAULTS, ...opts }

  // Roots include nodes whose declared parent isn't loaded — otherwise they
  // would be laid out into limbo. buildTreeStructure already does this.
  const { roots, children } = buildTreeStructure(graph)

  // Collect every BNode keyed by id so we can also handle nodes never
  // reached from a root (shouldn't happen given the construction above, but
  // we guard so unreachable nodes still get x/y values).
  const placed = new Set<string>()
  let cursorX = 0

  for (const rootNode of roots) {
    const root = toBNode(rootNode, null, 0, children)
    firstWalk(root, o)
    // After firstWalk, root.prelim is the leftmost extent's offset; shift
    // so the leftmost x in this subtree is >= 0 by setting initial mod.
    secondWalk(root, -root.prelim + cursorX, 0, o)

    // Determine the rightmost x reached in this subtree to advance cursor.
    let maxX = -Infinity
    visit(root, (n) => {
      const gn = graph.byId.get(n.id)
      if (gn) {
        gn.x = n.x
        gn.y = n.y
        placed.add(n.id)
        if (n.x > maxX) maxX = n.x
      }
    })
    cursorX = (maxX === -Infinity ? cursorX : maxX) + o.subtreeDistance
  }

  // Any orphans (e.g. cycles in parent_id, or load races) still need
  // coordinates so Sigma can render them. Park them in a row below.
  let orphanX = 0
  let orphanY = -o.levelDistance
  for (const node of graph.nodes) {
    if (placed.has(node.id)) continue
    node.x = orphanX
    node.y = orphanY
    orphanX += o.siblingDistance
  }
}

// ─── Buchheim core ────────────────────────────────────────────────────────

function toBNode(
  node: GraphNode,
  parent: BNode | null,
  number: number,
  children: Map<string, GraphNode[]>,
): BNode {
  const b: BNode = {
    id: node.id,
    parent,
    children: [],
    number,
    prelim: 0,
    mod: 0,
    thread: null,
    ancestor: null as unknown as BNode,
    shift: 0,
    change: 0,
    x: 0,
    y: 0,
  }
  b.ancestor = b
  const kids = children.get(node.id) ?? []
  for (let i = 0; i < kids.length; i++) {
    b.children.push(toBNode(kids[i]!, b, i, children))
  }
  return b
}

function firstWalk(v: BNode, o: TreeLayoutOptions): void {
  if (v.children.length === 0) {
    // Leaf: position immediately to the right of its left sibling, if any.
    const left = leftSibling(v)
    v.prelim = left ? left.prelim + o.siblingDistance : 0
    return
  }
  let defaultAncestor = v.children[0]!
  for (const child of v.children) {
    firstWalk(child, o)
    defaultAncestor = apportion(child, defaultAncestor, o)
  }
  executeShifts(v)
  const first = v.children[0]!
  const last = v.children[v.children.length - 1]!
  const midpoint = (first.prelim + last.prelim) / 2
  const left = leftSibling(v)
  if (left) {
    v.prelim = left.prelim + o.siblingDistance
    v.mod = v.prelim - midpoint
  } else {
    v.prelim = midpoint
  }
}

function secondWalk(v: BNode, m: number, depth: number, o: TreeLayoutOptions): void {
  v.x = v.prelim + m
  v.y = depth * o.levelDistance
  for (const child of v.children) {
    secondWalk(child, m + v.mod, depth + 1, o)
  }
}

/**
 * apportion: when v has been positioned, walk the contours between v and its
 * leftmost-sibling subtree, shifting subtrees right whenever they collide.
 * Threads (the `.thread` field) let us follow contours of subtrees with
 * differing depths in O(1) per step, giving the algorithm linear time.
 */
function apportion(
  v: BNode,
  defaultAncestor: BNode,
  o: TreeLayoutOptions,
): BNode {
  const w = leftSibling(v)
  if (!w) return defaultAncestor

  // vIP: v's inner parent (going up the right contour of v's subtree)
  // vOP: v's outer parent (going up the left contour of v's subtree)
  // vIM: w's inner ... etc. Here I/O = inside/outside, P/M = plus/minus side.
  let vIP: BNode | null = v
  let vOP: BNode | null = v
  let vIM: BNode | null = w
  let vOM: BNode | null = leftmostSibling(v)!

  let sIP = vIP.mod
  let sOP = vOP.mod
  let sIM = vIM.mod
  let sOM = vOM.mod

  while (nextRight(vIM) !== null && nextLeft(vIP) !== null) {
    vIM = nextRight(vIM)
    vIP = nextLeft(vIP)
    vOM = nextLeft(vOM)
    vOP = nextRight(vOP)
    if (vOP) vOP.ancestor = v

    const shift = vIM!.prelim + sIM - (vIP!.prelim + sIP) + o.siblingDistance
    if (shift > 0) {
      const ancestorNode = ancestor(vIM!, v, defaultAncestor)
      moveSubtree(ancestorNode, v, shift)
      sIP += shift
      sOP += shift
    }
    sIM += vIM!.mod
    sIP += vIP!.mod
    sOM += vOM!.mod
    sOP += vOP!.mod
  }

  // Set up thread links from outside contours of taller subtree to leftover
  // shorter subtree's contour, so the next apportion can keep walking.
  if (nextRight(vIM) !== null && nextRight(vOP) === null) {
    vOP!.thread = nextRight(vIM)!
    vOP!.mod += sIM - sOP
  }
  if (nextLeft(vIP) !== null && nextLeft(vOM) === null) {
    vOM!.thread = nextLeft(vIP)!
    vOM!.mod += sIP - sOM
    return v
  }

  return defaultAncestor
}

function moveSubtree(wm: BNode, wp: BNode, shift: number): void {
  const subtrees = wp.number - wm.number
  if (subtrees === 0) return
  wp.change -= shift / subtrees
  wp.shift += shift
  wm.change += shift / subtrees
  wp.prelim += shift
  wp.mod += shift
}

function executeShifts(v: BNode): void {
  let shift = 0
  let change = 0
  for (let i = v.children.length - 1; i >= 0; i--) {
    const child = v.children[i]!
    child.prelim += shift
    child.mod += shift
    change += child.change
    shift += child.shift + change
  }
}

function ancestor(vIM: BNode, v: BNode, defaultAncestor: BNode): BNode {
  if (v.parent && v.parent.children.includes(vIM.ancestor)) return vIM.ancestor
  return defaultAncestor
}

function nextLeft(v: BNode | null): BNode | null {
  if (!v) return null
  return v.children.length ? v.children[0]! : v.thread
}

function nextRight(v: BNode | null): BNode | null {
  if (!v) return null
  return v.children.length ? v.children[v.children.length - 1]! : v.thread
}

function leftSibling(v: BNode): BNode | null {
  if (!v.parent) return null
  const idx = v.number
  if (idx === 0) return null
  return v.parent.children[idx - 1] ?? null
}

function leftmostSibling(v: BNode): BNode | null {
  if (!v.parent) return null
  if (v.number === 0) return null
  return v.parent.children[0] ?? null
}

function visit(root: BNode, fn: (n: BNode) => void): void {
  // Iterative DFS so we don't blow the stack on deep trees.
  const stack: BNode[] = [root]
  while (stack.length) {
    const n = stack.pop()!
    fn(n)
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]!)
  }
}
