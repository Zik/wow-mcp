import type { OAuthStore, ClientRecord, AuthCodeRecord, TokenRecord } from './types.js';

export class InMemoryStore implements OAuthStore {
  private clients = new Map<string, ClientRecord>();
  private authCodes = new Map<string, AuthCodeRecord>();
  private sessions = new Map<string, { clientId: string; verifier: string; expiresAtMs: number; scope?: string }>();
  private tokens = new Map<string, TokenRecord>();

  async init(): Promise<void> { /* nothing to do */ }

  // ── Clients ────────────────────────────────────────────────────────────────

  async getClient(clientId: string): Promise<ClientRecord | undefined> {
    return this.clients.get(clientId);
  }

  async setClient(clientId: string, record: ClientRecord): Promise<void> {
    this.clients.set(clientId, record);
  }

  // ── Auth codes ─────────────────────────────────────────────────────────────

  async consumeAuthCode(code: string): Promise<AuthCodeRecord | undefined> {
    const record = this.authCodes.get(code);
    this.authCodes.delete(code);
    return record;
  }

  async setAuthCode(code: string, record: AuthCodeRecord): Promise<void> {
    this.authCodes.set(code, record);
  }

  async createSession(id: string, clientId: string, verifier: string, expiresAtMs: number, scope?: string): Promise<void> {
    this.sessions.set(id, { clientId, verifier, expiresAtMs, scope });
  }

  async rotateSession(id: string, clientId: string, verifier: string, next: string, expiresAtMs: number) {
    const session = this.sessions.get(id);
    if (!session || session.clientId !== clientId || session.expiresAtMs <= Date.now()) return;
    if (session.verifier !== verifier) {
      this.sessions.delete(id);
      return;
    }
    session.verifier = next;
    session.expiresAtMs = expiresAtMs;
    return { scope: session.scope };
  }

  // ── Tokens ─────────────────────────────────────────────────────────────────

  async getToken(token: string): Promise<TokenRecord | undefined> {
    return this.tokens.get(token);
  }

  async setToken(token: string, record: TokenRecord): Promise<void> {
    this.tokens.set(token, record);
  }

  async deleteToken(token: string): Promise<void> {
    this.tokens.delete(token);
  }

  // ── Maintenance ────────────────────────────────────────────────────────────

  async cleanup(): Promise<void> {
    const now = Date.now();
    for (const [k, v] of this.sessions) if (v.expiresAtMs <= now) this.sessions.delete(k);
    for (const [k, v] of this.authCodes) if (v.expiresAtMs <= now) this.authCodes.delete(k);
    for (const [k, v] of this.tokens) if (v.expiresAtMs <= now) this.tokens.delete(k);
  }

  async close(): Promise<void> { /* nothing to do */ }
}
