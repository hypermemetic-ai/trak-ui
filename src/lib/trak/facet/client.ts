// Auto-generated typed client (Layer 2)
// Wraps RPC layer and unwraps PlexusStreamItem to domain types

import type { RpcClient } from '../rpc';
import { extractData, collectOne } from '../rpc';
import type { TrakEvent } from '../refs/types';

/** Typed client interface for facet plugin */
export interface FacetClient {
  /** Find facets that are blocked by non-done dependencies */
  blocked(parentId?: string | null): AsyncGenerator<TrakEvent>;
  /** Write facet subtree to disk as markdown for editing */
  checkout(id: string, path: string): AsyncGenerator<TrakEvent>;
  /** Create a new facet (task / epic / note / anything). If authenticated, sets owner from auth context. */
  create(title: string, body?: string | null, parentId?: string | null, status?: string | null): AsyncGenerator<TrakEvent>;
  /** Delete a facet by UUID */
  delete(id: string): AsyncGenerator<TrakEvent>;
  /** Show diff between checked-out files and trak state */
  diff(path: string): AsyncGenerator<TrakEvent>;
  /** Sync local file changes back into trak */
  flush(path: string, force?: boolean | null): AsyncGenerator<TrakEvent>;
  /** Retrieve a single facet by UUID */
  get(id: string): AsyncGenerator<TrakEvent>;
  /** Search facets by regex pattern against title and body. Returns all matches. */
  grep(pattern: string, parentId?: string | null, status?: string | null): AsyncGenerator<TrakEvent>;
  /** Import plan epics from a workspace directory into trak facets.

Scans for `plans/` directories across all repos in the workspace,
parses markdown tickets (frontmatter and inline formats), creates
a facet hierarchy (repo → epic → ticket), and wires dependency edges. */
  importPlans(path: string, dryRun?: boolean | null): AsyncGenerator<TrakEvent>;
  /** Create a typed link between two facets */
  link(fromId: string, kind: string, toId: string): AsyncGenerator<TrakEvent>;
  /** List edges connected to a facet */
  links(id: string, direction?: string | null, kind?: string | null): AsyncGenerator<TrakEvent>;
  /** List child facets under a parent, or list roots */
  list(parentId?: string | null): AsyncGenerator<TrakEvent>;
  /** Move a facet under a different parent (or to root) */
  moveTo(id: string, newParentId?: string | null): AsyncGenerator<TrakEvent>;
  /** Get plugin or method schema. Pass {"method": "name"} for a specific method. */
  schema(): Promise<unknown>;
  /** Full-text search across facet titles and bodies */
  search(query: string): AsyncGenerator<TrakEvent>;
  /** Recursively walk the subtree rooted at a facet */
  tree(id: string): AsyncGenerator<TrakEvent>;
  /** Remove a typed link between two facets */
  unlink(fromId: string, kind: string, toId: string): AsyncGenerator<TrakEvent>;
  /** Update a facet's title, body, or status */
  update(id: string, body?: string | null, status?: string | null, title?: string | null): AsyncGenerator<TrakEvent>;
}

/** Typed client implementation for facet plugin */
class FacetClientImpl implements FacetClient {
  private rpc: RpcClient;
  constructor(rpc: RpcClient) { this.rpc = rpc; }

  async *blocked(parentId?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.blocked', { parent_id: parentId });
    yield* extractData<TrakEvent>(stream);
  }

  async *checkout(id: string, path: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.checkout', { id, path });
    yield* extractData<TrakEvent>(stream);
  }

  async *create(title: string, body?: string | null, parentId?: string | null, status?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.create', { body, parent_id: parentId, status, title });
    yield* extractData<TrakEvent>(stream);
  }

  async *delete(id: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.delete', { id });
    yield* extractData<TrakEvent>(stream);
  }

  async *diff(path: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.diff', { path });
    yield* extractData<TrakEvent>(stream);
  }

  async *flush(path: string, force?: boolean | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.flush', { force, path });
    yield* extractData<TrakEvent>(stream);
  }

  async *get(id: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.get', { id });
    yield* extractData<TrakEvent>(stream);
  }

  async *grep(pattern: string, parentId?: string | null, status?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.grep', { parent_id: parentId, pattern, status });
    yield* extractData<TrakEvent>(stream);
  }

  async *importPlans(path: string, dryRun?: boolean | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.import_plans', { dry_run: dryRun, path });
    yield* extractData<TrakEvent>(stream);
  }

  async *link(fromId: string, kind: string, toId: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.link', { from_id: fromId, kind, to_id: toId });
    yield* extractData<TrakEvent>(stream);
  }

  async *links(id: string, direction?: string | null, kind?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.links', { direction, id, kind });
    yield* extractData<TrakEvent>(stream);
  }

  async *list(parentId?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.list', { parent_id: parentId });
    yield* extractData<TrakEvent>(stream);
  }

  async *moveTo(id: string, newParentId?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.move_to', { id, new_parent_id: newParentId });
    yield* extractData<TrakEvent>(stream);
  }

  async schema(): Promise<unknown> {
    const stream = this.rpc.call('facet.schema', {});
    return collectOne<unknown>(stream);
  }

  async *search(query: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.search', { query });
    yield* extractData<TrakEvent>(stream);
  }

  async *tree(id: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.tree', { id });
    yield* extractData<TrakEvent>(stream);
  }

  async *unlink(fromId: string, kind: string, toId: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.unlink', { from_id: fromId, kind, to_id: toId });
    yield* extractData<TrakEvent>(stream);
  }

  async *update(id: string, body?: string | null, status?: string | null, title?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('facet.update', { body, id, status, title });
    yield* extractData<TrakEvent>(stream);
  }
}

/** Create a typed facet client from an RPC client */
export function createFacetClient(rpc: RpcClient): FacetClient {
  return new FacetClientImpl(rpc);
}