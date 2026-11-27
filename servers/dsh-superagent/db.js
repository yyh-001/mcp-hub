import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export class OrchestratorDB {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  initSchema() {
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

      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        mandate TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT,
        pid INTEGER,
        run_count INTEGER NOT NULL DEFAULT 0,
        result_summary TEXT,
        error_message TEXT,
        log_file TEXT,
        timeout_sec INTEGER NOT NULL DEFAULT 300,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS ticket_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        raw_json TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_ticket_events_ticket ON ticket_events(ticket_id, id);
      CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status, updated_at DESC);
    `);

    // Seed pre-registered fallback client
    const existing = this.getClient("gemini-mcp-client");
    if (!existing) {
      this.saveClient({
        client_id: "gemini-mcp-client",
        client_secret: "gemini-mcp-secret",
        client_name: "Pre-registered Gemini Client",
        redirect_uris: [],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_post",
      });
    }
  }

  // ---- OAuth ----
  saveClient(client) {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO oauth_clients
      (client_id, client_secret, client_name, redirect_uris, grant_types, response_types, token_endpoint_auth_method, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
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
    if (row) {
      this.db.prepare("DELETE FROM oauth_codes WHERE code = ?").run(code);
    }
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

  // ---- Tickets ----
  createTicket(ticket) {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO tickets
        (id, title, mandate, workspace_id, workspace_path, permission_mode, status, session_id, pid, run_count, result_summary, error_message, log_file, timeout_sec, created_at, updated_at, started_at, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        ticket.id,
        ticket.title,
        ticket.mandate,
        ticket.workspace_id,
        ticket.workspace_path,
        ticket.permission_mode,
        ticket.status || "queued",
        ticket.session_id || null,
        null,
        0,
        null,
        null,
        ticket.log_file || null,
        ticket.timeout_sec || 300,
        now,
        now,
        null,
        null
      );
    return this.getTicket(ticket.id);
  }

  updateTicket(id, patch) {
    const allowed = [
      "status",
      "session_id",
      "pid",
      "run_count",
      "result_summary",
      "error_message",
      "log_file",
      "started_at",
      "finished_at",
    ];
    const sets = [];
    const vals = [];
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        sets.push(`${key} = ?`);
        vals.push(patch[key]);
      }
    }
    sets.push("updated_at = ?");
    vals.push(Date.now());
    vals.push(id);
    this.db.prepare(`UPDATE tickets SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
    return this.getTicket(id);
  }

  getTicket(id) {
    return this.db.prepare("SELECT * FROM tickets WHERE id = ?").get(id) || null;
  }

  listTickets({ status, limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    if (status) {
      return this.db
        .prepare("SELECT * FROM tickets WHERE status = ? ORDER BY updated_at DESC LIMIT ?")
        .all(status, safeLimit);
    }
    return this.db
      .prepare("SELECT * FROM tickets ORDER BY updated_at DESC LIMIT ?")
      .all(safeLimit);
  }

  appendEvent(ticketId, kind, summary, rawObj = null) {
    const rawJson = rawObj ? JSON.stringify(rawObj).slice(0, 4000) : null;
    this.db
      .prepare(`
        INSERT INTO ticket_events (ticket_id, kind, summary, raw_json, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(ticketId, kind, String(summary).slice(0, 1000), rawJson, Date.now());
  }

  getRecentEvents(ticketId, limit = 20) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    const rows = this.db
      .prepare("SELECT id, kind, summary, created_at FROM ticket_events WHERE ticket_id = ? ORDER BY id DESC LIMIT ?")
      .all(ticketId, safeLimit);
    return rows.reverse();
  }

  markOrphanedRunsInterrupted() {
    const now = Date.now();
    const orphaned = this.db
      .prepare("SELECT id FROM tickets WHERE status IN ('running', 'queued')")
      .all();
    for (const row of orphaned) {
      this.db
        .prepare("UPDATE tickets SET status = 'interrupted', pid = NULL, error_message = ?, updated_at = ?, finished_at = ? WHERE id = ?")
        .run("Orchestrator restarted before worker completed", now, now, row.id);
      this.appendEvent(row.id, "watchdog", "Marked interrupted after orchestrator restart");
    }
    return orphaned.length;
  }
}
