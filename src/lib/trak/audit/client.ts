// Auto-generated typed client (Layer 2)
// Wraps RPC layer and unwraps PlexusStreamItem to domain types

import type { RpcClient } from '../rpc';
import { extractData, collectOne } from '../rpc';
import type { TrakEvent } from '../refs/types';

/** Typed client interface for audit plugin */
export interface AuditClient {
  /** Get recent audit events */
  recent(limit?: number | null): AsyncGenerator<TrakEvent>;
  /** Get plugin or method schema. Pass {"method": "name"} for a specific method. */
  schema(): Promise<unknown>;
  /** Get audit trail for a facet */
  trail(facetId: string): AsyncGenerator<TrakEvent>;
}

/** Typed client implementation for audit plugin */
class AuditClientImpl implements AuditClient {
  private rpc: RpcClient;
  constructor(rpc: RpcClient) { this.rpc = rpc; }

  async *recent(limit?: number | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('audit.recent', { limit });
    yield* extractData<TrakEvent>(stream);
  }

  async schema(): Promise<unknown> {
    const stream = this.rpc.call('audit.schema', {});
    return collectOne<unknown>(stream);
  }

  async *trail(facetId: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('audit.trail', { facet_id: facetId });
    yield* extractData<TrakEvent>(stream);
  }
}

/** Create a typed audit client from an RPC client */
export function createAuditClient(rpc: RpcClient): AuditClient {
  return new AuditClientImpl(rpc);
}