// Auto-generated typed client (Layer 2)
// Wraps RPC layer and unwraps PlexusStreamItem to domain types

import type { RpcClient } from '../rpc';
import { extractData, collectOne } from '../rpc';
import type { TrakEvent } from '../refs/types';

/** Typed client interface for identity plugin */
export interface IdentityClient {
  /** Create an API key (requires authentication). The raw key is returned once. */
  createApiKey(name: string, expiresIn?: number | null): AsyncGenerator<TrakEvent>;
  /** List API keys for the current user (requires authentication). Raw keys are never shown. */
  listApiKeys(): AsyncGenerator<TrakEvent>;
  /** List all registered users (requires admin role) */
  listUsers(): AsyncGenerator<TrakEvent>;
  /** Authenticate with username and password, receive JWT tokens */
  login(password: string, username: string): AsyncGenerator<TrakEvent>;
  /** Return current user info from the auth context (requires authentication) */
  me(): AsyncGenerator<TrakEvent>;
  /** Exchange a refresh token for a new access token */
  refresh(refreshToken: string): AsyncGenerator<TrakEvent>;
  /** Register a new user with username and password */
  register(password: string, username: string, displayName?: string | null, email?: string | null, tenant?: string | null): AsyncGenerator<TrakEvent>;
  /** Revoke (delete) an API key by ID (requires authentication) */
  revokeApiKey(keyId: string): AsyncGenerator<TrakEvent>;
  /** Get plugin or method schema. Pass {"method": "name"} for a specific method. */
  schema(): Promise<unknown>;
}

/** Typed client implementation for identity plugin */
class IdentityClientImpl implements IdentityClient {
  private rpc: RpcClient;
  constructor(rpc: RpcClient) { this.rpc = rpc; }

  async *createApiKey(name: string, expiresIn?: number | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('identity.create_api_key', { expires_in: expiresIn, name });
    yield* extractData<TrakEvent>(stream);
  }

  async *listApiKeys(): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('identity.list_api_keys', {});
    yield* extractData<TrakEvent>(stream);
  }

  async *listUsers(): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('identity.list_users', {});
    yield* extractData<TrakEvent>(stream);
  }

  async *login(password: string, username: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('identity.login', { password, username });
    yield* extractData<TrakEvent>(stream);
  }

  async *me(): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('identity.me', {});
    yield* extractData<TrakEvent>(stream);
  }

  async *refresh(refreshToken: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('identity.refresh', { refresh_token: refreshToken });
    yield* extractData<TrakEvent>(stream);
  }

  async *register(password: string, username: string, displayName?: string | null, email?: string | null, tenant?: string | null): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('identity.register', { display_name: displayName, email, password, tenant, username });
    yield* extractData<TrakEvent>(stream);
  }

  async *revokeApiKey(keyId: string): AsyncGenerator<TrakEvent> {
    const stream = this.rpc.call('identity.revoke_api_key', { key_id: keyId });
    yield* extractData<TrakEvent>(stream);
  }

  async schema(): Promise<unknown> {
    const stream = this.rpc.call('identity.schema', {});
    return collectOne<unknown>(stream);
  }
}

/** Create a typed identity client from an RPC client */
export function createIdentityClient(rpc: RpcClient): IdentityClient {
  return new IdentityClientImpl(rpc);
}