// Auto-generated typed client (Layer 2)
// Wraps RPC layer and unwraps PlexusStreamItem to domain types

import type { RpcClient } from '../rpc';
import { extractData, collectOne } from '../rpc';
import type { TrakEvent } from '../refs/types';

/** Typed client interface for discuss plugin */
export interface DiscussClient {
  /** Post a comment on a facet (markdown supported). Anyone may comment; only the author may later edit/delete. */
  comment(body: string, facetId: string, parentCommentId?: string | null): AsyncGenerator<TrakEvent>;
  /** Delete a comment. Only the original author may delete. */
  delete(id: string): AsyncGenerator<TrakEvent>;
  /** Retrieve a single comment by UUID */
  get(id: string): AsyncGenerator<TrakEvent>;
  /** List comments on a facet, oldest first (chronological). Supports pagination. */
  list(facetId: string, limit?: number | null, offset?: number | null): AsyncGenerator<TrakEvent>;
  /** Get plugin or method schema. Pass {"method": "name"} for a specific method. */
  schema(): Promise<unknown>;
  /** Edit a comment's body. Only the original author may edit. */
  update(body: string, id: string): AsyncGenerator<TrakEvent>;
}

/** Typed client implementation for discuss plugin */
class DiscussClientImpl implements DiscussClient {
  private rpc: RpcClient;
  constructor(rpc: RpcClient) { this.rpc = rpc; }

  async *comment(body: string, facetId: string, parentCommentId?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('discuss.comment', { body, facet_id: facetId, parent_comment_id: parentCommentId });
    yield* extractData<TrakEvent>(stream);
  }

  async *delete(id: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('discuss.delete', { id });
    yield* extractData<TrakEvent>(stream);
  }

  async *get(id: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('discuss.get', { id });
    yield* extractData<TrakEvent>(stream);
  }

  async *list(facetId: string, limit?: number | null, offset?: number | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('discuss.list', { facet_id: facetId, limit, offset });
    yield* extractData<TrakEvent>(stream);
  }

  async schema(): Promise<unknown> {
    const stream = this.rpc.call('discuss.schema', {});
    return collectOne<unknown>(stream);
  }

  async *update(body: string, id: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('discuss.update', { body, id });
    yield* extractData<TrakEvent>(stream);
  }
}

/** Create a typed discuss client from an RPC client */
export function createDiscussClient(rpc: RpcClient): DiscussClient {
  return new DiscussClientImpl(rpc);
}