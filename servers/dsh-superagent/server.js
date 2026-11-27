import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { OrchestratorDB } from "./db.js";
import { WorkerRunner } from "./worker-runner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_ROOT = path.resolve(__dirname, "..", "..");
const PORT = Number(process.env.PORT || 3333);
const DATA_DIR = path.join(HUB_ROOT, "data", "superagent");
const DB_PATH = path.join(DATA_DIR, "orchestrator.db");
const LOGS_DIR = path.join(DATA_DIR, "logs");
const WORKSPACES_CONFIG_PATH = path.join(__dirname, "workspaces.json");
const WORKER_PATCH_PATH = path.join(__dirname, "worker-patch.yml");

const db = new OrchestratorDB(DB_PATH);
const interruptedCount = db.markOrphanedRunsInterrupted();
if (interruptedCount > 0) {
  console.log(`[Watchdog] Marked ${interruptedCount} orphaned ticket(s) as interrupted on startup`);
}

const runner = new WorkerRunner({
  db,
  configPath: WORKSPACES_CONFIG_PATH,
  patchPath: WORKER_PATCH_PATH,
  logsDir: LOGS_DIR,
});
// 首次启动没有 workspaces.json 时先生成默认配置，克隆下来即可直接跑
runner.listWorkspaces();

const sessions = new Map();

function getBaseUrl(req) {
  const proto = req.headers["x-forwarded-proto"]?.toString().split(",")[0].trim() || "http";
  const host =
    req.headers["x-forwarded-host"]?.toString().split(",")[0].trim() ||
    req.headers.host ||
    `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Expose-Headers": "Mcp-Session-Id",
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function verifyPkce(codeVerifier, codeChallenge, method) {
  if (!codeChallenge) return true;
  if (!codeVerifier) return false;
  if (method === "S256") {
    const hash = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
    return hash === codeChallenge;
  }
  if (method === "plain" || !method) {
    return codeVerifier === codeChallenge;
  }
  return false;
}

function escapeHtml(str = "") {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatTicketBrief(t) {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    workspace_id: t.workspace_id,
    workspace_path: t.workspace_path,
    permission_mode: t.permission_mode,
    session_id: t.session_id,
    run_count: t.run_count,
    updated_at: new Date(t.updated_at).toISOString(),
    error_message: t.error_message || undefined,
  };
}

function createMcpServer() {
  const server = new McpServer({
    name: "dsh-superagent-orchestrator",
    version: "2.0.0",
  });

  // 1. List whitelisted workspaces & policy
  server.tool(
    "dsh_list_workspaces",
    "List local whitelisted workspaces, permission presets, and worker concurrency limits available to DSH workers.",
    {},
    async () => {
      const info = runner.listWorkspaces();
      return {
        content: [{ type: "text", text: JSON.stringify(info, null, 2) }],
      };
    }
  );

  // 2. Dispatch async ticket to local dsh headless worker
  server.tool(
    "dsh_dispatch_ticket",
    "Create a durable ticket with an immutable mandate and asynchronously dispatch it to a local DSH headless worker. Returns immediately with ticket_id; call dsh_wait_ticket(ticketId, maxWaitSec=45) right after to wait for completion in the same turn, or dsh_read_ticket to inspect immediately.",
    {
      title: z.string().describe("Short descriptive title for the ticket"),
      mandate: z
        .string()
        .describe("Immutable scope, boundaries, and acceptance criteria that the worker must strictly obey"),
      task: z.string().describe("Detailed task instructions for the local DSH worker"),
      workspace: z
        .string()
        .optional()
        .describe("Whitelisted workspace id (e.g. 'test') or path inside a whitelisted workspace. Defaults to 'test'."),
      subPath: z
        .string()
        .optional()
        .describe("Optional relative subdirectory inside the chosen workspace"),
      permissionMode: z
        .enum(["read-only", "workspace-write"])
        .optional()
        .describe("Sandbox preset: 'read-only' (default, safest) or 'workspace-write'"),
      timeoutSec: z
        .number()
        .int()
        .min(30)
        .max(1800)
        .optional()
        .describe("Max run duration in seconds (default 300)"),
    },
    async (args) => {
      const ticket = runner.dispatchTicket(args);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                message: "Ticket queued/dispatched to local DSH worker",
                ticket: formatTicketBrief(ticket),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 3. List tickets
  server.tool(
    "dsh_list_tickets",
    "List recent DSH worker tickets and their statuses for global situational awareness.",
    {
      status: z
        .enum(["queued", "running", "done", "failed", "cancelled", "interrupted", "needs_human"])
        .optional()
        .describe("Optional status filter"),
      limit: z.number().int().min(1).max(50).optional().describe("Max tickets to return (default 20)"),
    },
    async ({ status, limit }) => {
      const tickets = db.listTickets({ status, limit: limit || 20 }).map(formatTicketBrief);
      return {
        content: [{ type: "text", text: JSON.stringify({ count: tickets.length, tickets }, null, 2) }],
      };
    }
  );

  // 4. Read ticket detail + events + output
  server.tool(
    "dsh_read_ticket",
    "Read detailed status, recent progress events, final result summary, error info, and resumable session_id for a DSH ticket.",
    {
      ticketId: z.string().describe("Ticket ID returned by dsh_dispatch_ticket"),
      eventLimit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Number of recent events to include (default 20)"),
    },
    async ({ ticketId, eventLimit }) => {
      const ticket = db.getTicket(ticketId);
      if (!ticket) {
        return {
          isError: true,
          content: [{ type: "text", text: `Ticket not found: ${ticketId}` }],
        };
      }
      const events = db.getRecentEvents(ticketId, eventLimit || 20).map((e) => ({
        at: new Date(e.created_at).toISOString(),
        kind: e.kind,
        summary: e.summary,
      }));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...formatTicketBrief(ticket),
                mandate: ticket.mandate,
                started_at: ticket.started_at ? new Date(ticket.started_at).toISOString() : null,
                finished_at: ticket.finished_at ? new Date(ticket.finished_at).toISOString() : null,
                result_summary: ticket.result_summary,
                log_file: ticket.log_file,
                recent_events: events,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 4b. Blocking wait for ticket completion (long-poll)
  server.tool(
    "dsh_wait_ticket",
    "Block and wait locally until a DSH ticket finishes (done/failed/needs_human/cancelled) or maxWaitSec elapses, then return the full ticket status, progress events, and result_summary. Recommended maxWaitSec is 30-55 seconds to stay safely within HTTP client timeouts; if still running when returned, you may call dsh_wait_ticket again.",
    {
      ticketId: z.string().describe("Ticket ID returned by dsh_dispatch_ticket or dsh_continue_ticket"),
      maxWaitSec: z
        .number()
        .int()
        .min(5)
        .max(120)
        .optional()
        .describe("Maximum seconds to wait before returning current state (default 45, recommended 30-55)"),
      eventLimit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Number of recent events to include (default 20)"),
    },
    async ({ ticketId, maxWaitSec = 45, eventLimit = 20 }) => {
      const { ticket, waitedSec, timedOutWaiting } = await runner.waitForTicket(ticketId, maxWaitSec);
      const events = db.getRecentEvents(ticketId, eventLimit).map((e) => ({
        at: new Date(e.created_at).toISOString(),
        kind: e.kind,
        summary: e.summary,
      }));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...formatTicketBrief(ticket),
                waited_sec: waitedSec,
                timed_out_waiting: timedOutWaiting,
                hint: timedOutWaiting
                  ? "Worker is still running. Call dsh_wait_ticket again to keep waiting, or report current progress to the user."
                  : "Worker reached a terminal state.",
                mandate: ticket.mandate,
                started_at: ticket.started_at ? new Date(ticket.started_at).toISOString() : null,
                finished_at: ticket.finished_at ? new Date(ticket.finished_at).toISOString() : null,
                result_summary: ticket.result_summary,
                log_file: ticket.log_file,
                recent_events: events,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 5. Continue an existing ticket's DSH session
  server.tool(
    "dsh_continue_ticket",
    "Resume an existing DSH ticket using its persisted session_id with follow-up instructions.",
    {
      ticketId: z.string().describe("Existing ticket ID to continue"),
      instruction: z.string().describe("Follow-up instruction for the resumed DSH session"),
      timeoutSec: z.number().int().min(30).max(1800).optional(),
    },
    async ({ ticketId, instruction, timeoutSec }) => {
      const ticket = runner.continueTicket({ ticketId, instruction, timeoutSec });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                message: "Continuation queued for existing DSH session",
                ticket: formatTicketBrief(ticket),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // 6. Cancel queued/running ticket
  server.tool(
    "dsh_cancel_ticket",
    "Cancel a queued or running DSH worker ticket.",
    {
      ticketId: z.string().describe("Ticket ID to cancel"),
    },
    async ({ ticketId }) => {
      const ticket = runner.cancelTicket(ticketId);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ message: "Cancel processed", ticket: formatTicketBrief(ticket) }, null, 2),
          },
        ],
      };
    }
  );

  // 7. Quick read-only workspace inspection helpers for Router
  server.tool(
    "workspace_list_files",
    "Quick read-only directory listing inside a whitelisted workspace without spawning a DSH worker.",
    {
      workspace: z.string().optional().describe("Whitelisted workspace id (default 'test')"),
      relativePath: z.string().optional().describe("Relative path inside workspace (default '.')"),
    },
    async ({ workspace = "test", relativePath = "." }) => {
      const { targetPath } = runner.resolveWorkspace(workspace, relativePath);
      const entries = await fs.readdir(targetPath, { withFileTypes: true });
      const lines = entries.map((e) => `${e.isDirectory() ? "[DIR] " : "[FILE]"} ${e.name}`);
      return {
        content: [{ type: "text", text: lines.join("\n") || "(empty directory)" }],
      };
    }
  );

  server.tool(
    "workspace_read_file",
    "Quick read-only peek at a UTF-8 text file inside a whitelisted workspace without spawning a DSH worker.",
    {
      workspace: z.string().optional().describe("Whitelisted workspace id (default 'test')"),
      relativePath: z.string().describe("Relative file path inside workspace"),
      maxChars: z.number().int().min(200).max(50000).optional().describe("Max characters to return (default 12000)"),
    },
    async ({ workspace = "test", relativePath, maxChars = 12000 }) => {
      const { targetPath } = runner.resolveWorkspace(workspace, relativePath);
      const text = await fs.readFile(targetPath, "utf8");
      const out =
        text.length > maxChars
          ? `${text.slice(0, maxChars)}\n\n...[truncated ${text.length - maxChars} chars]`
          : text;
      return {
        content: [{ type: "text", text: out }],
      };
    }
  );

  return server;
}

const httpServer = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Expose-Headers": "Mcp-Session-Id",
      });
      res.end();
      return;
    }

    const baseUrl = getBaseUrl(req);
    const url = new URL(req.url || "/", baseUrl);
    const pathname = url.pathname;

    // 1. OAuth Protected Resource Metadata (RFC 9728)
    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" ||
        pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      return sendJson(res, 200, {
        resource: `${baseUrl}/mcp`,
        authorization_servers: [baseUrl],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:tools"],
      });
    }

    // 2. OAuth Authorization Server Metadata (RFC 8414)
    if (req.method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
      return sendJson(res, 200, {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth/authorize`,
        token_endpoint: `${baseUrl}/oauth/token`,
        registration_endpoint: `${baseUrl}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256", "plain"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: ["mcp:tools"],
      });
    }

    // 3. Dynamic Client Registration (RFC 7591) - persisted in SQLite
    if (req.method === "POST" && pathname === "/oauth/register") {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const clientId = `mcp_${crypto.randomBytes(12).toString("hex")}`;
      const clientSecret = crypto.randomBytes(24).toString("hex");
      const client = {
        client_id: clientId,
        client_secret: clientSecret,
        client_name: body.client_name || "MCP Client",
        redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris : [],
        grant_types: body.grant_types || ["authorization_code", "refresh_token"],
        response_types: body.response_types || ["code"],
        token_endpoint_auth_method: body.token_endpoint_auth_method || "none",
      };
      db.saveClient(client);
      console.log(`[OAuth] Registered dynamic client: ${client.client_name} (${clientId})`);
      return sendJson(res, 201, {
        client_id: client.client_id,
        client_secret: client.client_secret,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        redirect_uris: client.redirect_uris,
        grant_types: client.grant_types,
        response_types: client.response_types,
        token_endpoint_auth_method: client.token_endpoint_auth_method,
      });
    }

    // 4. OAuth Authorization Endpoint (Consent Page)
    if (req.method === "GET" && pathname === "/oauth/authorize") {
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "S256";
      const scope = url.searchParams.get("scope") || "mcp:tools";

      if (!redirectUri) {
        return sendJson(res, 400, { error: "invalid_request", error_description: "Missing redirect_uri" });
      }

      const client = db.getClient(clientId);
      const clientName = client?.client_name || clientId || "Unknown App";
      const wsInfo = runner.listWorkspaces();
      const wsListHtml = wsInfo.workspaces
        .map((w) => `<li><code>${escapeHtml(w.id)}</code>: <code>${escapeHtml(w.path)}</code></li>`)
        .join("");

      return sendHtml(
        res,
        200,
        `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>授权连接本地 DSH Super-agent</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 28px; max-width: 480px; width: 92%; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { font-size: 20px; margin: 0 0 12px; }
    p, li { color: #cbd5e1; font-size: 14px; line-height: 1.6; }
    ul { padding-left: 18px; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 6px; color: #38bdf8; word-break: break-all; }
    .actions { display: flex; gap: 12px; margin-top: 22px; }
    button { flex: 1; padding: 10px 16px; border: 0; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; }
    .approve { background: #3b82f6; color: white; }
    .approve:hover { background: #2563eb; }
    .deny { background: #334155; color: #e2e8f0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>授权连接本地 DSH Orchestrator</h1>
    <p>应用 <strong>${escapeHtml(clientName)}</strong> 请求通过 OAuth 调度你本机的 DSH Headless Worker：</p>
    <ul>${wsListHtml}</ul>
    <p>允许的权限预设：<code>${escapeHtml(wsInfo.allowedPermissionModes.join(", "))}</code></p>
    <form method="POST" action="/oauth/authorize" class="actions">
      <input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}" />
      <input type="hidden" name="scope" value="${escapeHtml(scope)}" />
      <button type="submit" name="decision" value="deny" class="deny">拒绝</button>
      <button type="submit" name="decision" value="approve" class="approve">允许连接</button>
    </form>
  </div>
</body>
</html>`
      );
    }

    if (req.method === "POST" && pathname === "/oauth/authorize") {
      const raw = await readBody(req);
      const params = new URLSearchParams(raw);
      const decision = params.get("decision");
      const redirectUri = params.get("redirect_uri") || "";
      const state = params.get("state") || "";
      const clientId = params.get("client_id") || "";
      const codeChallenge = params.get("code_challenge") || "";
      const codeChallengeMethod = params.get("code_challenge_method") || "S256";
      const scope = params.get("scope") || "mcp:tools";

      const target = new URL(redirectUri);
      if (decision !== "approve") {
        target.searchParams.set("error", "access_denied");
        if (state) target.searchParams.set("state", state);
        res.writeHead(302, { Location: target.toString() });
        res.end();
        return;
      }

      const code = crypto.randomBytes(24).toString("hex");
      db.saveAuthCode({
        code,
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });

      target.searchParams.set("code", code);
      if (state) target.searchParams.set("state", state);
      console.log(`[OAuth] Issued authorization code for client=${clientId}`);
      res.writeHead(302, { Location: target.toString() });
      res.end();
      return;
    }

    // 5. OAuth Token Endpoint (persisted in SQLite)
    if (req.method === "POST" && pathname === "/oauth/token") {
      const raw = await readBody(req);
      const contentType = req.headers["content-type"] || "";
      const params = contentType.includes("application/json")
        ? new URLSearchParams(Object.entries(JSON.parse(raw || "{}")))
        : new URLSearchParams(raw);

      const grantType = params.get("grant_type");
      if (grantType === "authorization_code") {
        const code = params.get("code") || "";
        const codeVerifier = params.get("code_verifier") || "";
        const redirectUri = params.get("redirect_uri") || "";
        const record = db.consumeAuthCode(code);

        if (!record || record.expires_at < Date.now()) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired code" });
        }
        if (redirectUri && record.redirect_uri !== redirectUri) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
        }
        if (!verifyPkce(codeVerifier, record.code_challenge, record.code_challenge_method)) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
        }

        const accessToken = crypto.randomBytes(32).toString("hex");
        const refreshToken = crypto.randomBytes(32).toString("hex");
        const expiresIn = 7 * 24 * 3600; // 7 days
        db.saveToken({
          token: accessToken,
          tokenType: "access",
          clientId: record.client_id,
          scope: record.scope,
          expiresAt: Date.now() + expiresIn * 1000,
        });
        db.saveToken({
          token: refreshToken,
          tokenType: "refresh",
          clientId: record.client_id,
          scope: record.scope,
          expiresAt: null,
        });

        console.log(`[OAuth] Issued persistent access+refresh token for client=${record.client_id}`);
        return sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: expiresIn,
          refresh_token: refreshToken,
          scope: record.scope,
        });
      }

      if (grantType === "refresh_token") {
        const rt = params.get("refresh_token") || "";
        const record = db.getToken(rt, "refresh");
        if (!record) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid refresh_token" });
        }
        const accessToken = crypto.randomBytes(32).toString("hex");
        const expiresIn = 7 * 24 * 3600;
        db.saveToken({
          token: accessToken,
          tokenType: "access",
          clientId: record.client_id,
          scope: record.scope,
          expiresAt: Date.now() + expiresIn * 1000,
        });
        console.log(`[OAuth] Refreshed access token for client=${record.client_id}`);
        return sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: expiresIn,
          refresh_token: rt,
          scope: record.scope,
        });
      }

      return sendJson(res, 400, { error: "unsupported_grant_type" });
    }

    // 6. Protected MCP Streamable HTTP Endpoint (/mcp)
    if (pathname === "/mcp") {
      const authHeader = req.headers.authorization || "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const tokenInfo = token ? db.getToken(token, "access") : null;

      if (!tokenInfo) {
        return sendJson(
          res,
          401,
          { error: "unauthorized", error_description: "Valid Bearer OAuth token required" },
          {
            "WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
          }
        );
      }

      const sessionId = req.headers["mcp-session-id"]?.toString();
      let entry = sessionId ? sessions.get(sessionId) : null;

      if (!entry) {
        const mcpServer = createMcpServer();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (newSessionId) => {
            sessions.set(newSessionId, { mcpServer, transport });
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
        };
        await mcpServer.connect(transport);
        entry = { mcpServer, transport };
      }

      let parsedBody;
      if (req.method === "POST") {
        const raw = await readBody(req);
        parsedBody = raw ? JSON.parse(raw) : undefined;
      }

      await entry.transport.handleRequest(req, res, parsedBody);
      return;
    }

    if (req.method === "GET" && pathname === "/") {
      return sendJson(res, 200, {
        status: "ok",
        service: "dsh-superagent-orchestrator",
        mcp_endpoint: `${baseUrl}/mcp`,
      });
    }

    sendJson(res, 404, { error: "not_found" });
  } catch (err) {
    console.error("[Server Error]", err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: "internal_error", message: err?.message || String(err) });
    }
  }
});

httpServer.listen(PORT, "127.0.0.1", () => {
  console.log(`DSH Super-agent Orchestrator MCP listening on http://127.0.0.1:${PORT}`);
  console.log(`SQLite DB: ${DB_PATH}`);
  console.log(`Workspaces config: ${WORKSPACES_CONFIG_PATH}`);
});
