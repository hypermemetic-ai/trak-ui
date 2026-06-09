// Unit tests for src/core/ancestry.ts — specifically the resolveChain walker
// added for Browse breadcrumbs (resolveAncestry is covered by inbox.test.ts
// through the inbox re-export).

import { describe, test, expect } from 'bun:test'
import { resolveChain, type AncestryNode } from '../src/core/ancestry'

function node(id: string, title: string, parentId?: string | null): AncestryNode {
  return { id, title, parentId: parentId ?? null }
}

function fetcher(world: Record<string, AncestryNode>) {
  let calls = 0
  const calledWith: string[] = []
  const fetch = async (id: string): Promise<AncestryNode | null> => {
    calls++
    calledWith.push(id)
    return world[id] ?? null
  }
  return { fetch, count: () => calls, calledWith }
}

describe('resolveChain', () => {
  test('returns [self] for a root facet', async () => {
    const world = { a: node('a', 'root A') }
    const f = fetcher(world)
    const chain = await resolveChain('a', f.fetch, new Map())
    expect(chain.map((n) => n.id)).toEqual(['a'])
    expect(f.count()).toBe(1)
  })

  test('returns root-first chain including self', async () => {
    const world = {
      root: node('root', 'the root'),
      mid: node('mid', 'middle', 'root'),
      leaf: node('leaf', 'a leaf', 'mid'),
    }
    const f = fetcher(world)
    const chain = await resolveChain('leaf', f.fetch, new Map())
    expect(chain.map((n) => n.id)).toEqual(['root', 'mid', 'leaf'])
    expect(chain.map((n) => n.title)).toEqual(['the root', 'middle', 'a leaf'])
  })

  test('cache makes the second walk free', async () => {
    const world = {
      root: node('root', 'the root'),
      mid: node('mid', 'middle', 'root'),
      leaf: node('leaf', 'a leaf', 'mid'),
      sib: node('sib', 'sibling', 'mid'),
    }
    const f = fetcher(world)
    const cache = new Map<string, AncestryNode>()
    await resolveChain('leaf', f.fetch, cache)
    expect(f.count()).toBe(3)
    // Same facet again: zero fetches.
    await resolveChain('leaf', f.fetch, cache)
    expect(f.count()).toBe(3)
    // Sibling: only the sibling itself is fetched.
    const chain = await resolveChain('sib', f.fetch, cache)
    expect(chain.map((n) => n.id)).toEqual(['root', 'mid', 'sib'])
    expect(f.count()).toBe(4)
  })

  test('unresolvable id returns []', async () => {
    const f = fetcher({})
    const chain = await resolveChain('ghost', f.fetch, new Map())
    expect(chain).toEqual([])
  })

  test('missing ancestor terminates the chain at the last reachable node', async () => {
    const world = {
      leaf: node('leaf', 'a leaf', 'gone'),
    }
    const f = fetcher(world)
    const chain = await resolveChain('leaf', f.fetch, new Map())
    expect(chain.map((n) => n.id)).toEqual(['leaf'])
  })

  test('cycles terminate instead of looping', async () => {
    const world = {
      a: node('a', 'A', 'b'),
      b: node('b', 'B', 'a'),
    }
    const f = fetcher(world)
    const chain = await resolveChain('a', f.fetch, new Map())
    expect(chain.map((n) => n.id)).toEqual(['b', 'a'])
  })

  test('fetch errors are swallowed (chain truncates)', async () => {
    const world = { leaf: node('leaf', 'a leaf', 'boom') }
    const fetch = async (id: string): Promise<AncestryNode | null> => {
      if (id === 'boom') throw new Error('rpc failed')
      return world[id as keyof typeof world] ?? null
    }
    const chain = await resolveChain('leaf', fetch, new Map())
    expect(chain.map((n) => n.id)).toEqual(['leaf'])
  })
})
