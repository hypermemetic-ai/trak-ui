// Auto-generated typed client (Layer 2)
// Wraps RPC layer and unwraps PlexusStreamItem to domain types

import type { RpcClient } from '../rpc';
import { extractData, collectOne } from '../rpc';
import type { TrakEvent } from '../refs/types';

/** Typed client interface for collab plugin */
export interface CollabClient {
  /** Assign a facet to a collaborator */
  assign(facetId: string, identity: string): AsyncGenerator<TrakEvent>;
  /** Get plugin or method schema. Pass {"method": "name"} for a specific method. */
  schema(): Promise<unknown>;
  /** List active collaborators on a facet */
  who(facetId: string): AsyncGenerator<TrakEvent>;
}

/** Typed client implementation for collab plugin */
class CollabClientImpl implements CollabClient {
  private rpc: RpcClient;
  constructor(rpc: RpcClient) { this.rpc = rpc; }

  async *assign(facetId: string, identity: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('collab.assign', { facet_id: facetId, identity });
    yield* extractData<TrakEvent>(stream);
  }

  async schema(): Promise<unknown> {
    const stream = this.rpc.call('collab.schema', {});
    return collectOne<unknown>(stream);
  }

  async *who(facetId: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('collab.who', { facet_id: facetId });
    yield* extractData<TrakEvent>(stream);
  }
}

/** Create a typed collab client from an RPC client */
export function createCollabClient(rpc: RpcClient): CollabClient {
  return new CollabClientImpl(rpc);
}