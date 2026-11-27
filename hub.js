import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_PORT = Number(process.env.HUB_PORT || 3300);
const UI_INDEX = path.join(__dirname, "ui", "index.html");
const TUNNEL_CONFIG_PATH = path.join(__dirname, "data", "tunnel-config.json");

const PROFILES = {
  simple: {
    id: "simple",
    name: "Local PC",
    badge: "主力常用",
    description: "本机终端、快速全文检索与多工作区文件读写 MCP。",
    script: path.join(__dirname, "servers", "simple-bash-fs", "server.js"),
    cwd: path.join(__dirname, "servers", "simple-bash-fs"),
    configPath: path.join(__dirname, "servers", "simple-bash-fs", "config.json"),
    dbPath: path.join(__dirname, "data", "simple", "oauth.db"),
    defaultPort: 3334,
    tools: ["list_workspaces", "list_files", "search_files", "read_file", "read_files", "write_file", "write_files", "edit_file", "edit_files", "delete_file", "bash"],
    hasTickets: false,
  },
  superagent: {
    id: "superagent",
    name: "DSH Super-agent 调度版",
    badge: "归档 / 按需",
    description: "Router-Worker 异步工单架构，派发本地 dsh --profile headless 隔离执行并支持断点续跑。",
    script: path.join(__dirname, "servers", "dsh-superagent", "server.js"),
    cwd: path.join(__dirname, "servers", "dsh-superagent"),
    configPath: path.join(__dirname, "servers", "dsh-superagent", "workspaces.json"),
    dbPath: path.join(__dirname, "data", "superagent", "orchestrator.db"),
    defaultPort: 3333,
    tools: [
      "dsh_list_workspaces",
      "dsh_dispatch_ticket",
      "dsh_wait_ticket",
      "dsh_list_tickets",
      "dsh_read_ticket",
      "dsh_continue_ticket",
      "dsh_cancel_ticket",
      "workspace_list_files",
      "workspace_read_file",
    ],
    hasTickets: true,
  },
};

function loadTunnelConfig() {
  const fallback = {
    mode: "quick",
    tunnelId: "",
    token: "",
    fixedUrls: { simple: "", superagent: "" },
    ngrokAuthToken: "",
    ngrokDomain: "",
  };
  if (!fs.existsSync(TUNNEL_CONFIG_PATH)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(TUNNEL_CONFIG_PATH, "utf8"));
    const mode = ["named", "ngrok", "quick"].includes(parsed.mode) ? parsed.mode : "quick";
    return {
      mode,
      tunnelId: parsed.tunnelId || "",
      token: parsed.token || "",
      fixedUrls: {
        simple: parsed.fixedUrls?.simple || "",
        superagent: parsed.fixedUrls?.superagent || "",
      },
      ngrokAuthToken: parsed.ngrokAuthToken || "",
      ngrokDomain: parsed.ngrokDomain || "",
    };
  } catch {
    return fallback;
  }
}

function saveTunnelConfig(cfg) {
  fs.mkdirSync(path.dirname(TUNNEL_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(TUNNEL_CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

const runtime = {};
for (const id of Object.keys(PROFILES)) {
  runtime[id] = {
    server: { child: null, pid: null, status: "stopped", startedAt: null, logs: [] },
    tunnel: { child: null, pid: null, status: "stopped", startedAt: null, publicUrl: null, logs: [] },
  };
}

const namedTunnel = {
  child: null,
  pid: null,
  status: "stopped",
  startedAt: null,
  discoveredIngress: [], // Array<{ hostname, service }>
  logs: [],
};

function pushLog(buf, line, max = 200) {
  const clean = line.replace(/\r/g, "").trimEnd();
  if (!clean) return;
  buf.push(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${clean}`);
  if (buf.length > max) buf.splice(0, buf.length - max);
}

function getProfilePort(profile) {
  try {
    const cfg = JSON.parse(fs.readFileSync(profile.configPath, "utf8"));
    if (cfg.port) return Number(cfg.port);
  } catch {}
  return profile.defaultPort;
}

function resolveCloudflaredExe() {
  const candidates = [
    "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
    "C:\\Program Files\\cloudflared\\cloudflared.exe",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return "cloudflared";
}

function resolveNgrokExe() {
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    path.join(localAppData, "Microsoft", "WinGet", "Links", "ngrok.exe"),
    path.join(localAppData, "Microsoft", "WinGet", "Packages", "Ngrok.Ngrok_Microsoft.Winget.Source_8wekyb3d8bbwe", "ngrok.exe"),
    path.join(localAppData, "ngrok", "ngrok.exe"),
    "C:\\Program Files\\ngrok\\ngrok.exe",
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return "ngrok";
}

function killProcTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      child.kill("SIGKILL");
    }
  } else {
    child.kill("SIGTERM");
  }
}

function startServer(id) {
  const profile = PROFILES[id];
  const st = runtime[id].server;
  if (st.child && st.status === "running") return;

  const port = getProfilePort(profile);
  const child = spawn(process.execPath, [profile.script], {
    cwd: profile.cwd,
    env: { ...process.env, PORT: String(port) },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  st.child = child;
  st.pid = child.pid;
  st.status = "running";
  st.startedAt = Date.now();
  pushLog(st.logs, `Started ${profile.name} (pid=${child.pid}, port=${port})`);

  const handleChunk = (chunk) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      pushLog(st.logs, line);
    }
  };
  child.stdout.on("data", handleChunk);
  child.stderr.on("data", handleChunk);

  child.on("close", (code) => {
    pushLog(st.logs, `Process exited with code ${code}`);
    if (st.child === child) {
      st.child = null;
      st.pid = null;
      st.status = "stopped";
      st.startedAt = null;
    }
  });
}

function stopServer(id) {
  const st = runtime[id].server;
  if (!st.child) {
    st.status = "stopped";
    return;
  }
  const child = st.child;
  st.child = null;
  st.pid = null;
  st.status = "stopped";
  st.startedAt = null;
  pushLog(st.logs, "Stopping MCP server...");
  killProcTree(child);
}

function parseNamedTunnelConfigLine(line) {
  const idx = line.indexOf('config="');
  if (idx < 0) {
    const idx2 = line.indexOf("config={");
    if (idx2 < 0) return;
    const jsonPart = line.slice(idx2 + 7);
    tryExtractIngress(jsonPart);
    return;
  }
  // Handle escaped JSON inside config="..."
  const raw = line.slice(idx + 8);
  const endIdx = raw.lastIndexOf('"');
  if (endIdx <= 0) return;
  const unescaped = raw.slice(0, endIdx).replaceAll('\\"', '"');
  tryExtractIngress(unescaped);
}

function tryExtractIngress(jsonStr) {
  try {
    const obj = JSON.parse(jsonStr);
    if (Array.isArray(obj.ingress)) {
      const routes = obj.ingress
        .filter((r) => r && r.hostname && r.service)
        .map((r) => ({ hostname: r.hostname, service: r.service }));
      namedTunnel.discoveredIngress = routes;
      if (routes.length > 0) {
        pushLog(
          namedTunnel.logs,
          `Discovered Public Hostnames: ${routes.map((r) => `https://${r.hostname} -> ${r.service}`).join(", ")}`,
          160
        );
      }
    }
  } catch {}
}

function startNamedTunnel() {
  const cfg = loadTunnelConfig();
  if (!cfg.token) {
    throw new Error("未配置 Cloudflare Named Tunnel Token");
  }
  if (namedTunnel.child && (namedTunnel.status === "running" || namedTunnel.status === "starting")) {
    return;
  }

  const exe = resolveCloudflaredExe();
  const child = spawn(exe, ["tunnel", "run", "--token", cfg.token], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  namedTunnel.child = child;
  namedTunnel.pid = child.pid;
  namedTunnel.status = "starting";
  namedTunnel.startedAt = Date.now();
  namedTunnel.discoveredIngress = [];
  pushLog(namedTunnel.logs, `Starting Cloudflare Named Tunnel (id=${cfg.tunnelId || "from-token"}, pid=${child.pid})`, 160);

  const handleChunk = (chunk) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      const safeLine = line.replace(cfg.token, "***");
      pushLog(namedTunnel.logs, safeLine, 160);
      if (safeLine.includes("Registered tunnel connection")) {
        namedTunnel.status = "running";
      }
      if (safeLine.includes("ingress")) {
        parseNamedTunnelConfigLine(safeLine);
      }
    }
  };
  child.stdout.on("data", handleChunk);
  child.stderr.on("data", handleChunk);

  child.on("error", (err) => {
    pushLog(namedTunnel.logs, `Named tunnel error: ${err.message}`, 160);
  });

  child.on("close", (code) => {
    pushLog(namedTunnel.logs, `Named tunnel exited with code ${code}`, 160);
    if (namedTunnel.child === child) {
      namedTunnel.child = null;
      namedTunnel.pid = null;
      namedTunnel.status = "stopped";
      namedTunnel.startedAt = null;
    }
  });
}

function stopNamedTunnel() {
  if (!namedTunnel.child) {
    namedTunnel.status = "stopped";
    return;
  }
  const child = namedTunnel.child;
  namedTunnel.child = null;
  namedTunnel.pid = null;
  namedTunnel.status = "stopped";
  namedTunnel.startedAt = null;
  pushLog(namedTunnel.logs, "Stopping Cloudflare Named Tunnel...", 160);
  killProcTree(child);
}

function startQuickTunnel(id) {
  const profile = PROFILES[id];
  const st = runtime[id].tunnel;
  if (st.child && (st.status === "running" || st.status === "starting")) return;

  const port = getProfilePort(profile);
  const exe = resolveCloudflaredExe();
  const child = spawn(exe, ["tunnel", "--url", `http://127.0.0.1:${port}`], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  st.child = child;
  st.pid = child.pid;
  st.status = "starting";
  st.startedAt = Date.now();
  st.publicUrl = null;
  pushLog(st.logs, `Starting Quick Tunnel -> http://127.0.0.1:${port}`);

  const urlRe = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
  const handleChunk = (chunk) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      pushLog(st.logs, line, 120);
      const m = line.match(urlRe);
      if (m && !st.publicUrl) {
        st.publicUrl = m[0];
        st.status = "running";
        pushLog(st.logs, `Tunnel ready: ${st.publicUrl}/mcp`, 120);
      }
    }
  };
  child.stdout.on("data", handleChunk);
  child.stderr.on("data", handleChunk);

  child.on("close", (code) => {
    pushLog(st.logs, `Quick tunnel exited with code ${code}`, 120);
    if (st.child === child) {
      st.child = null;
      st.pid = null;
      st.status = "stopped";
      st.startedAt = null;
      st.publicUrl = null;
    }
  });
}

function stopQuickTunnel(id) {
  const st = runtime[id].tunnel;
  if (!st.child) {
    st.status = "stopped";
    st.publicUrl = null;
    return;
  }
  const child = st.child;
  st.child = null;
  st.pid = null;
  st.status = "stopped";
  st.startedAt = null;
  st.publicUrl = null;
  pushLog(st.logs, "Stopping Quick Tunnel...", 120);
  killProcTree(child);
}

function startNgrokTunnel(id) {
  const profile = PROFILES[id];
  const st = runtime[id].tunnel;
  const tcfg = loadTunnelConfig();
  if (!tcfg.ngrokAuthToken) {
    throw new Error("未配置 ngrok Authtoken");
  }
  if (!tcfg.ngrokDomain) {
    throw new Error("未配置 ngrok 固定域名（例如 xxx.ngrok-free.app）");
  }
  if (st.child && (st.status === "running" || st.status === "starting")) return;

  const port = getProfilePort(profile);
  const cleanDomain = tcfg.ngrokDomain.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").trim();
  const exe = resolveNgrokExe();
  const args = [
    "http",
    `--domain=${cleanDomain}`,
    `http://127.0.0.1:${port}`,
    "--log",
    "stdout",
  ];

  const child = spawn(exe, args, {
    env: { ...process.env, NGROK_AUTHTOKEN: tcfg.ngrokAuthToken },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  st.child = child;
  st.pid = child.pid;
  st.status = "starting";
  st.startedAt = Date.now();
  st.publicUrl = `https://${cleanDomain}`;
  pushLog(st.logs, `Starting ngrok fixed tunnel: https://${cleanDomain} -> http://127.0.0.1:${port}`, 120);

  const handleChunk = (chunk) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      const safe = line.replace(tcfg.ngrokAuthToken, "***");
      pushLog(st.logs, safe, 120);
      if (safe.includes("started tunnel") || safe.includes("client session established")) {
        st.status = "running";
      }
    }
  };
  child.stdout.on("data", handleChunk);
  child.stderr.on("data", handleChunk);

  child.on("error", (err) => {
    pushLog(st.logs, `ngrok error: ${err.message}`, 120);
  });

  child.on("close", (code) => {
    pushLog(st.logs, `ngrok exited with code ${code}`, 120);
    if (st.child === child) {
      st.child = null;
      st.pid = null;
      st.status = "stopped";
      st.startedAt = null;
    }
  });
}

function startTunnelForProfile(id) {
  stopNamedTunnel();
  stopQuickTunnel(id);
  const tcfg = loadTunnelConfig();
  if (tcfg.mode === "named" && tcfg.token) {
    startNamedTunnel();
  } else if (tcfg.mode === "ngrok") {
    startNgrokTunnel(id);
  } else {
    startQuickTunnel(id);
  }
}

function stopTunnelForProfile(id) {
  stopNamedTunnel();
  stopQuickTunnel(id);
}

function resolveNamedPublicUrlForProfile(id, port, tcfg) {
  // 1. Check discovered ingress matching this profile's port
  const match = namedTunnel.discoveredIngress.find((r) =>
    String(r.service).includes(`:${port}`)
  );
  if (match?.hostname) {
    return `https://${match.hostname}`;
  }
  // 2. Fallback to user-configured fixedUrl
  const manual = (tcfg.fixedUrls?.[id] || "").trim().replace(/\/mcp\/?$/, "").replace(/\/$/, "");
  if (manual) {
    return manual.startsWith("http") ? manual : `https://${manual}`;
  }
  return null;
}

function readOAuthInfo(dbPath) {
  if (!fs.existsSync(dbPath)) return { clients: [], tokens: [] };
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const clients = db
      .prepare("SELECT client_id, client_name, created_at FROM oauth_clients ORDER BY created_at DESC LIMIT 30")
      .all();
    const tokens = db
      .prepare("SELECT token, token_type, client_id, scope, expires_at, created_at FROM oauth_tokens ORDER BY created_at DESC LIMIT 50")
      .all()
      .map((t) => ({
        token_prefix: `${t.token.slice(0, 8)}...${t.token.slice(-4)}`,
        token_id: t.token,
        token_type: t.token_type,
        client_id: t.client_id,
        scope: t.scope,
        expires_at: t.expires_at,
        created_at: t.created_at,
        expired: Boolean(t.expires_at && t.expires_at < Date.now()),
      }));
    return { clients, tokens };
  } catch (err) {
    return { clients: [], tokens: [], error: err.message };
  } finally {
    try { db?.close(); } catch {}
  }
}

function revokeOAuth(dbPath, tokenId = null) {
  if (!fs.existsSync(dbPath)) return { deleted: 0 };
  let db;
  try {
    db = new DatabaseSync(dbPath);
    if (tokenId) {
      const res = db.prepare("DELETE FROM oauth_tokens WHERE token = ?").run(tokenId);
      return { deleted: Number(res.changes || 0) };
    }
    const res = db.prepare("DELETE FROM oauth_tokens").run();
    return { deleted: Number(res.changes || 0) };
  } finally {
    try { db?.close(); } catch {}
  }
}

function readPendingPairs(dbPath) {
  if (!fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return db
      .prepare("SELECT pair_id, code, client_name, status, expires_at, created_at FROM pair_requests WHERE status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 10")
      .all(Date.now());
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

async function approvePair(dbPath, pairId) {
  const cryptoMod = await import("node:crypto");
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare("SELECT * FROM pair_requests WHERE pair_id = ?").get(pairId);
    if (!row || row.status !== "pending" || row.expires_at < Date.now()) {
      throw new Error("配对请求不存在或已过期");
    }
    const token = `mcpp_${cryptoMod.randomBytes(28).toString("hex")}`;
    const expiresAt = Date.now() + 7 * 24 * 3600 * 1000;
    db.prepare(`
      INSERT INTO oauth_tokens (token, token_type, client_id, scope, expires_at, created_at)
      VALUES (?, 'access', ?, 'api:direct', ?, ?)
    `).run(token, `paired:${row.client_name}`, expiresAt, Date.now());
    db.prepare("UPDATE pair_requests SET status = 'approved', issued_token = ? WHERE pair_id = ?")
      .run(token, pairId);
    return { code: row.code, clientName: row.client_name };
  } finally {
    try { db.close(); } catch {}
  }
}

function denyPair(dbPath, pairId) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE pair_requests SET status = 'denied' WHERE pair_id = ?").run(pairId);
  } finally {
    try { db.close(); } catch {}
  }
}

function readTickets(dbPath) {
  if (!fs.existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return db
      .prepare("SELECT id, title, status, workspace_path, permission_mode, session_id, run_count, result_summary, error_message, created_at, updated_at FROM tickets ORDER BY updated_at DESC LIMIT 30")
      .all();
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

function buildStateSnapshot() {
  const tcfg = loadTunnelConfig();
  const result = {};
  for (const [id, profile] of Object.entries(PROFILES)) {
    const rt = runtime[id];
    const port = getProfilePort(profile);
    let config = {};
    try {
      config = JSON.parse(fs.readFileSync(profile.configPath, "utf8"));
    } catch {}
    const oauth = readOAuthInfo(profile.dbPath);
    const activeTokenCount = oauth.tokens.filter((t) => t.token_type === "access" && !t.expired).length;

    const isNamed = tcfg.mode === "named";
    const tunStatus = isNamed ? namedTunnel.status : rt.tunnel.status;
    const tunPid = isNamed ? namedTunnel.pid : rt.tunnel.pid;
    const pubUrl = isNamed
      ? resolveNamedPublicUrlForProfile(id, port, tcfg)
      : rt.tunnel.publicUrl;
    const tunLogs = isNamed ? namedTunnel.logs : rt.tunnel.logs;

    result[id] = {
      id: profile.id,
      name: profile.name,
      badge: profile.badge,
      description: profile.description,
      port,
      tools: profile.tools,
      hasTickets: profile.hasTickets,
      configPath: profile.configPath,
      config,
      server: {
        status: rt.server.status,
        pid: rt.server.pid,
        startedAt: rt.server.startedAt,
        logs: rt.server.logs,
      },
      tunnel: {
        mode: tcfg.mode,
        status: tunStatus,
        pid: tunPid,
        publicUrl: pubUrl,
        mcpUrl: pubUrl ? `${pubUrl}/mcp` : null,
        logs: tunLogs,
      },
      oauth: {
        clientCount: oauth.clients.length,
        activeTokenCount,
        clients: oauth.clients,
        tokens: oauth.tokens,
      },
      pendingPairs: id === "simple" ? readPendingPairs(profile.dbPath) : [],
      tickets: profile.hasTickets ? readTickets(profile.dbPath) : [],
    };
  }
  return {
    hubPort: HUB_PORT,
    now: Date.now(),
    tunnelConfig: {
      mode: tcfg.mode,
      tunnelId: tcfg.tunnelId,
      hasToken: Boolean(tcfg.token),
      tokenPreview: tcfg.token ? `${tcfg.token.slice(0, 12)}...${tcfg.token.slice(-6)}` : "",
      fixedUrls: tcfg.fixedUrls,
      namedStatus: namedTunnel.status,
      namedPid: namedTunnel.pid,
      discoveredIngress: namedTunnel.discoveredIngress,
      hasNgrokAuthToken: Boolean(tcfg.ngrokAuthToken),
      ngrokAuthTokenPreview: tcfg.ngrokAuthToken
        ? `${tcfg.ngrokAuthToken.slice(0, 8)}...${tcfg.ngrokAuthToken.slice(-4)}`
        : "",
      ngrokDomain: tcfg.ngrokDomain || "",
    },
    profiles: result,
  };
}

function listWindowsDrives() {
  const drives = [];
  for (let code = 67; code <= 90; code++) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    try {
      if (fs.existsSync(root)) drives.push(root);
    } catch {}
  }
  return drives;
}

function browseLocalDir(dirPath) {
  const home = os.homedir();
  const desktop = path.join(home, "Desktop");
  const target = path.resolve(dirPath || (fs.existsSync(desktop) ? desktop : home));
  const parent = path.dirname(target);
  const dirs = [];
  try {
    const entries = fs.readdirSync(target, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith("$") || e.name === "System Volume Information") continue;
      dirs.push({
        name: e.name,
        path: path.join(target, e.name),
      });
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  } catch (err) {
    return {
      current: target,
      parent: parent !== target ? parent : null,
      drives: listWindowsDrives(),
      shortcuts: [
        { label: "桌面", path: desktop },
        { label: "用户目录", path: home },
      ].filter((s) => fs.existsSync(s.path)),
      dirs: [],
      error: err.message,
    };
  }
  return {
    current: target,
    parent: parent !== target ? parent : null,
    drives: listWindowsDrives(),
    shortcuts: [
      { label: "桌面", path: desktop },
      { label: "用户目录", path: home },
    ].filter((s) => fs.existsSync(s.path)),
    dirs,
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://127.0.0.1:${HUB_PORT}`);
    const pathname = url.pathname;

    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = fs.readFileSync(UI_INDEX, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && pathname === "/api/state") {
      return sendJson(res, 200, buildStateSnapshot());
    }

    if (req.method === "GET" && pathname === "/api/browse") {
      const target = url.searchParams.get("path") || "";
      return sendJson(res, 200, browseLocalDir(target));
    }

    if (req.method === "PUT" && pathname === "/api/tunnel-config") {
      const body = await readJsonBody(req);
      const cur = loadTunnelConfig();
      const mode = ["named", "ngrok", "quick"].includes(body.mode) ? body.mode : "quick";
      const next = {
        mode,
        tunnelId: typeof body.tunnelId === "string" ? body.tunnelId.trim() : cur.tunnelId,
        token: typeof body.token === "string" && body.token.trim() ? body.token.trim() : cur.token,
        fixedUrls: {
          simple: typeof body.fixedUrls?.simple === "string" ? body.fixedUrls.simple.trim() : cur.fixedUrls.simple,
          superagent: typeof body.fixedUrls?.superagent === "string" ? body.fixedUrls.superagent.trim() : cur.fixedUrls.superagent,
        },
        ngrokAuthToken:
          typeof body.ngrokAuthToken === "string" && body.ngrokAuthToken.trim()
            ? body.ngrokAuthToken.trim()
            : cur.ngrokAuthToken,
        ngrokDomain:
          typeof body.ngrokDomain === "string" ? body.ngrokDomain.trim() : cur.ngrokDomain,
      };
      saveTunnelConfig(next);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && pathname === "/api/named-tunnel/restart") {
      stopNamedTunnel();
      setTimeout(() => startNamedTunnel(), 400);
      return sendJson(res, 200, { ok: true });
    }

    const match = pathname.match(/^\/api\/profile\/([a-z0-9_-]+)\/(.+)$/);
    if (match) {
      const [, id, action] = match;
      const profile = PROFILES[id];
      if (!profile) return sendJson(res, 404, { error: "Unknown profile" });

      if (req.method === "POST" && action === "server/start") {
        startServer(id);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && action === "server/stop") {
        stopServer(id);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && action === "server/restart") {
        stopServer(id);
        setTimeout(() => startServer(id), 400);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && action === "tunnel/start") {
        startTunnelForProfile(id);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && action === "tunnel/stop") {
        stopTunnelForProfile(id);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && action === "all/start") {
        startServer(id);
        startTunnelForProfile(id);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && action === "all/stop") {
        stopTunnelForProfile(id);
        stopServer(id);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && action === "logs/clear") {
        runtime[id].server.logs = [];
        runtime[id].tunnel.logs = [];
        namedTunnel.logs = [];
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "PUT" && action === "config") {
        const body = await readJsonBody(req);
        fs.writeFileSync(profile.configPath, JSON.stringify(body, null, 2) + "\n", "utf8");
        pushLog(runtime[id].server.logs, `Config saved to ${path.basename(profile.configPath)}`);
        return sendJson(res, 200, { ok: true, config: body });
      }
      if (req.method === "POST" && action === "oauth/revoke") {
        const body = await readJsonBody(req);
        const out = revokeOAuth(profile.dbPath, body.tokenId || null);
        pushLog(runtime[id].server.logs, `Revoked ${out.deleted} OAuth token(s)`);
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (req.method === "POST" && action === "apikey/rotate") {
        const cur = JSON.parse(fs.readFileSync(profile.configPath, "utf8"));
        const cryptoMod = await import("node:crypto");
        cur.apiKey = `mcpk_${cryptoMod.randomBytes(24).toString("hex")}`;
        fs.writeFileSync(profile.configPath, JSON.stringify(cur, null, 2) + "\n", "utf8");
        pushLog(runtime[id].server.logs, "Rotated Direct HTTP API Key");
        return sendJson(res, 200, { ok: true, apiKey: cur.apiKey });
      }
      if (req.method === "POST" && action === "pair/approve") {
        const body = await readJsonBody(req);
        const info = await approvePair(profile.dbPath, body.pairId);
        pushLog(runtime[id].server.logs, `Approved pairing ${info.code} (${info.clientName})`);
        return sendJson(res, 200, { ok: true, ...info });
      }
      if (req.method === "POST" && action === "pair/deny") {
        const body = await readJsonBody(req);
        denyPair(profile.dbPath, body.pairId);
        pushLog(runtime[id].server.logs, `Denied pairing request ${body.pairId}`);
        return sendJson(res, 200, { ok: true });
      }
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    console.error("[Hub Error]", err);
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

function shutdown() {
  stopNamedTunnel();
  for (const id of Object.keys(PROFILES)) {
    stopQuickTunnel(id);
    stopServer(id);
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(HUB_PORT, "127.0.0.1", () => {
  console.log(`DeskPort Control Panel listening on http://127.0.0.1:${HUB_PORT}`);
  const autoIdx = process.argv.indexOf("--autostart");
  if (autoIdx >= 0) {
    const target = process.argv[autoIdx + 1];
    if (target && PROFILES[target]) {
      console.log(`Auto-starting profile: ${target}`);
      startServer(target);
      startTunnelForProfile(target);
    }
  }
});
