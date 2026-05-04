// Auto-generated typed client (Layer 2)
// Wraps RPC layer and unwraps PlexusStreamItem to domain types

import type { RpcClient } from '../rpc';
import { extractData, collectOne } from '../rpc';
import type { TrakEvent } from '../refs/types';

/** Typed client interface for access plugin */
export interface AccessClient {
  /** Check access for an identity on a facet */
  check(facetId: string, identity: string): AsyncGenerator<TrakEvent>;
  /** Grant a role to an identity on a facet */
  grant(facetId: string, identity: string, role: string): AsyncGenerator<TrakEvent>;
  /** Get plugin or method schema. Pass {"method": "name"} for a specific method. */
  schema(): Promise<unknown>;
}

/** Typed client implementation for access plugin */
class AccessClientImpl implements AccessClient {
  private rpc: RpcClient;
  constructor(rpc: RpcClient) { this.rpc = rpc; }

  async *check(facetId: string, identity: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('access.check', { facet_id: facetId, identity });
    yield* extractData<TrakEvent>(stream);
  }

  async *grant(facetId: string, identity: string, role: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('access.grant', { facet_id: facetId, identity, role });
    yield* extractData<TrakEvent>(stream);
  }

  async schema(): Promise<unknown> {
    const stream = this.rpc.call('access.schema', {});
    return collectOne<unknown>(stream);
  }
}

/** Create a typed access client from an RPC client */
export function createAccessClient(rpc: RpcClient): AccessClient {
  return new AccessClientImpl(rpc);
}