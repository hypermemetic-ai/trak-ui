// Auto-generated typed client (Layer 2)
// Wraps RPC layer and unwraps PlexusStreamItem to domain types

import type { RpcClient } from '../rpc';
import { extractData, collectOne } from '../rpc';
import type { TrakEvent } from './types';

/** Typed client interface for refs plugin */
export interface RefsClient {
  /** Attach an external reference (URL, file, commit) to a facet */
  attach(facetId: string, uri: string, label?: string | null): AsyncGenerator<TrakEvent>;
  /** List external references attached to a facet */
  list(facetId: string): AsyncGenerator<TrakEvent>;
  /** Get plugin or method schema. Pass {"method": "name"} for a specific method. */
  schema(): Promise<unknown>;
}

/** Typed client implementation for refs plugin */
class RefsClientImpl implements RefsClient {
  private rpc: RpcClient;
  constructor(rpc: RpcClient) { this.rpc = rpc; }

  async *attach(facetId: string, uri: string, label?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('refs.attach', { facet_id: facetId, label, uri });
    yield* extractData<TrakEvent>(stream);
  }

  async *list(facetId: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('refs.list', { facet_id: facetId });
    yield* extractData<TrakEvent>(stream);
  }

  async schema(): Promise<unknown> {
    const stream = this.rpc.call('refs.schema', {});
    return collectOne<unknown>(stream);
  }
}

/** Create a typed refs client from an RPC client */
export function createRefsClient(rpc: RpcClient): RefsClient {
  return new RefsClientImpl(rpc);
}