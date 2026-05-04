// Auto-generated typed client (Layer 2)
// Wraps RPC layer and unwraps PlexusStreamItem to domain types

import type { RpcClient } from '../rpc';
import { extractData, collectOne } from '../rpc';
import type { TrakEvent } from '../refs/types';

/** Typed client interface for discuss plugin */
export interface DiscussClient {
  /** List comments on a facet */
  list(facetId: string): AsyncGenerator<TrakEvent>;
  /** Post a comment on a facet */
  post(body: string, facetId: string): AsyncGenerator<TrakEvent>;
  /** Get plugin or method schema. Pass {"method": "name"} for a specific method. */
  schema(): Promise<unknown>;
}

/** Typed client implementation for discuss plugin */
class DiscussClientImpl implements DiscussClient {
  private rpc: RpcClient;
  constructor(rpc: RpcClient) { this.rpc = rpc; }

  async *list(facetId: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('discuss.list', { facet_id: facetId });
    yield* extractData<TrakEvent>(stream);
  }

  async *post(body: string, facetId: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('discuss.post', { body, facet_id: facetId });
    yield* extractData<TrakEvent>(stream);
  }

  async schema(): Promise<unknown> {
    const stream = this.rpc.call('discuss.schema', {});
    return collectOne<unknown>(stream);
  }
}

/** Create a typed discuss client from an RPC client */
export function createDiscussClient(rpc: RpcClient): DiscussClient {
  return new DiscussClientImpl(rpc);
}