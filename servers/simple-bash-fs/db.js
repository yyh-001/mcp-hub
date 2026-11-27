import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export class OAuthDB {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret TEXT,
        client_name TEXT,
        redirect_uris TEXT NOT NULL DEFAULT '[]',
        grant_types TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
        response_types TEXT NOT NULL DEFAULT '["code"]',
        token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_codes (
        code TEXT PRIMARY KEY,
        client_id TEXT,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT,
        code_challenge_method TEXT,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        token TEXT PRIMARY KEY,
        token_type TEXT NOT NULL,
        client_id TEXT,
        scope TEXT NOT NULL,
        expires_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pair_requests (
        pair_id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        client_name TEXT NOT NULL,
        status TEXT NOT NULL,
        issued_token TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    if (!this.getClient("gemini-simple-client")) {
      this.saveClient({
        client_id: "gemini-simple-client",
        client_secret: "gemini-simple-secret",
        client_name: "Pre-registered Gemini Simple Client",
        redirect_uris: [],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_post",
      });
    }
  }

  saveClient(client) {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO oauth_clients
        (client_id, client_secret, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        client.client_id,
        client.client_secret || null,
        client.client_name || "MCP Client",
        JSON.stringify(client.redirect_uris || []),
        JSON.stringify(client.grant_types || ["authorization_code", "refresh_token"]),
        JSON.stringify(client.response_types || ["code"]),
        client.token_endpoint_auth_method || "none",
        Date.now()
      );
  }

  getClient(clientId) {
    if (!clientId) return null;
    const row = this.db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId);
    if (!row) return null;
    return {
      ...row,
      redirect_uris: JSON.parse(row.redirect_uris || "[]"),
      grant_types: JSON.parse(row.grant_types || "[]"),
      response_types: JSON.parse(row.response_types || "[]"),
    };
  }

  saveAuthCode(record) {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO oauth_codes
        (code, client_id, redirect_uri, code_challenge, code_challenge_method, scope, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.code,
        record.clientId || null,
        record.redirectUri,
        record.codeChallenge || null,
        record.codeChallengeMethod || null,
        record.scope || "mcp:tools",
        record.expiresAt
      );
  }

  consumeAuthCode(code) {
    const row = this.db.prepare("SELECT * FROM oauth_codes WHERE code = ?").get(code);
    if (row) this.db.prepare("DELETE FROM oauth_codes WHERE code = ?").run(code);
    return row || null;
  }

  saveToken({ token, tokenType, clientId, scope, expiresAt }) {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO oauth_tokens
        (token, token_type, client_id, scope, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(token, tokenType, clientId || null, scope || "mcp:tools", expiresAt ?? null, Date.now());
  }

  getToken(token, tokenType) {
    if (!token) return null;
    const row = this.db
      .prepare("SELECT * FROM oauth_tokens WHERE token = ? AND token_type = ?")
      .get(token, tokenType);
    if (!row) return null;
    if (row.expires_at && row.expires_at < Date.now()) {
      this.db.prepare("DELETE FROM oauth_tokens WHERE token = ?").run(token);
      return null;
    }
    return row;
  }

  createPairRequest({ pairId, code, clientName, expiresAt }) {
    this.db.prepare("DELETE FROM pair_requests WHERE expires_at < ?").run(Date.now());
    const pendingCount = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM pair_requests WHERE status = 'pending' AND expires_at >= ?")
      .get(Date.now()).cnt;
    if (pendingCount >= 8) {
      this.db
        .prepare("DELETE FROM pair_requests WHERE pair_id IN (SELECT pair_id FROM pair_requests WHERE status = 'pending' ORDER BY created_at ASC LIMIT 4)")
        .run();
    }
    this.db
      .prepare(`
        INSERT INTO pair_requests (pair_id, code, client_name, status, issued_token, expires_at, created_at)
        VALUES (?, ?, ?, 'pending', NULL, ?, ?)
      `)
      .run(pairId, code, clientName || "Cloud Terminal", expiresAt, Date.now());
  }

  getPairRequest(pairId) {
    if (!pairId) return null;
    const row = this.db.prepare("SELECT * FROM pair_requests WHERE pair_id = ?").get(pairId);
    if (!row) return null;
    if (row.expires_at < Date.now() && row.status === "pending") {
      this.db.prepare("UPDATE pair_requests SET status = 'expired' WHERE pair_id = ?").run(pairId);
      return { ...row, status: "expired" };
    }
    return row;
  }

  consumeApprovedPair(pairId) {
    const row = this.getPairRequest(pairId);
    if (!row || row.status !== "approved" || !row.issued_token) return null;
    this.db
      .prepare("UPDATE pair_requests SET status = 'consumed', issued_token = NULL WHERE pair_id = ?")
      .run(pairId);
    return row;
  }
}
