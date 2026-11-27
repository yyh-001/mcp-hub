import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { OAuthDB } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_ROOT = path.resolve(__dirname, "..", "..");
const CONFIG_PATH = path.join(__dirname, "config.json");
const DB_PATH = path.join(HUB_ROOT, "data", "simple", "oauth.db");
const ICON_PNG_PATH = path.join(__dirname, "icon.png");
const ICON_SVG_PATH = path.join(__dirname, "icon.svg");
const ICON_PNG_BUF = fs.existsSync(ICON_PNG_PATH) ? fs.readFileSync(ICON_PNG_PATH) : null;
const ICON_SVG_BUF = fs.existsSync(ICON_SVG_PATH) ? fs.readFileSync(ICON_SVG_PATH) : null;
const ICON_PNG_DATA_URI = ICON_PNG_BUF
  ? `data:image/png;base64,${ICON_PNG_BUF.toString("base64")}`
  : null;
const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__", ".next", "dist", "build", ".venv", "venv"]);

/** 默认工作区：有 ~/Desktop 就用桌面，否则用主目录 */
function defaultWorkspaceEntry() {
  const home = os.homedir();
  try {
    const desktop = path.join(home, "Desktop");
    if (fs.statSync(desktop).isDirectory()) {
      return { id: "desktop", name: "桌面", path: desktop };
    }
  } catch {
    // 没有 Desktop 目录，退回主目录
  }
  return { id: "home", name: "主目录", path: home };
}

/** 首次启动自动生成的默认配置（不含任何写死的本机路径） */
function defaultConfig() {
  const ws = defaultWorkspaceEntry();
  return {
    port: 3334,
    defaultWorkspace: ws.id,
    restrictToWorkspaces: true,
    workspaces: [{ id: ws.id, name: ws.name, path: ws.path }],
    defaultShell: "bash",
    defaultTimeoutSec: 60,
    maxOutputChars: 20000,
  };
}

/** 读配置；缺失或损坏时生成默认配置写盘（父目录不存在则递归创建） */
function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch (err) {
    const missing = err.code === "ENOENT";
    const cfg = defaultConfig();
    try {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
      if (!missing) {
        // 损坏的旧文件留一份备份，别把用户手写的内容直接冲掉
        try {
          fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak`);
        } catch {
          // 备份失败不影响启动
        }
      }
      fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
      console.log(
        missing
          ? "[config] 未找到 config.json，已生成默认配置"
          : `[config] config.json 解析失败（${err.message}），已生成默认配置（旧文件备份为 config.json.bak）`
      );
    } catch (writeErr) {
      console.warn(`[config] 生成默认配置失败：${writeErr.message}，本次使用内存默认值启动`);
    }
    return cfg;
  }
}

function loadConfig() {
  const cfg = readConfigFile();
  const fallbackRoot = defaultWorkspaceEntry().path;
  const rawWorkspaces =
    Array.isArray(cfg.workspaces) && cfg.workspaces.length > 0
      ? cfg.workspaces
      : [{ id: "default", name: "默认目录", path: fallbackRoot }];
  const workspaces = rawWorkspaces
    .filter((w) => w && w.id && w.path)
    .map((w) => ({
      id: String(w.id).trim(),
      name: String(w.name || w.id).trim(),
      path: path.resolve(String(w.path).trim()),
    }));
  const defaultWs =
    workspaces.find((w) => w.id === cfg.defaultWorkspace) || workspaces[0];
  return {
    port: Number(process.env.PORT || cfg.port || 3334),
    defaultWorkspace: defaultWs.id,
    defaultCwd: defaultWs.path,
    workspaces,
    restrictToWorkspaces: Boolean(
      cfg.restrictToWorkspaces ?? cfg.restrictFilesToDefaultCwd
    ),
    defaultShell: cfg.defaultShell || "bash",
    defaultTimeoutSec: Math.max(5, Number(cfg.defaultTimeoutSec) || 60),
    maxOutputChars: Math.max(2000, Number(cfg.maxOutputChars) || 20000),
  };
}

const initialCfg = loadConfig();
const PORT = initialCfg.port;
const db = new OAuthDB(DB_PATH);
const sessions = new Map();

function resolvePath(inputPath = ".", workspaceRef = null) {
  const cfg = loadConfig();
  let baseDir = cfg.defaultCwd;
  if (workspaceRef) {
    const ref = String(workspaceRef).trim();
    const matched = cfg.workspaces.find(
      (w) => w.id.toLowerCase() === ref.toLowerCase() || w.name.toLowerCase() === ref.toLowerCase()
    );
    if (!matched) {
      const avail = cfg.workspaces.map((w) => `${w.id} (${w.path})`).join(", ");
      throw new Error(`Unknown workspace "${ref}". Available workspaces: ${avail}`);
    }
    baseDir = matched.path;
  }

  const target = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(baseDir, inputPath);

  if (cfg.restrictToWorkspaces) {
    const norm = target.toLowerCase();
    const allowed = cfg.workspaces.some((w) => {
      const root = w.path.toLowerCase();
      return norm === root || norm.startsWith(root + path.sep);
    });
    if (!allowed) {
      const roots = cfg.workspaces.map((w) => `${w.id}: ${w.path}`).join("; ");
      throw new Error(`Access denied: path "${target}" is outside whitelisted workspaces (${roots})`);
    }
  }
  return target;
}

function resolveGitBash() {
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return "bash";
}

function runShellCommand({ command, cwd, workspace, shell, timeoutSec, gui = false }) {
  const cfg = loadConfig();
  const workDir = resolvePath(cwd || ".", workspace || null);
  const chosenShell = shell || cfg.defaultShell || "bash";
  const effectiveTimeout = Math.max(5, Math.min(300, Number(timeoutSec) || cfg.defaultTimeoutSec));

  let exe;
  let args;
  if (chosenShell === "bash") {
    exe = resolveGitBash();
    // Use non-login -c (skips slow /etc/profile & ~/.bashrc sourcing on every call)
    args = ["-c", command];
  } else if (chosenShell === "cmd") {
    exe = "cmd.exe";
    args = ["/d", "/s", "/c", `chcp 65001>nul & ${command}`];
  } else {
    exe = "powershell.exe";
    const utf8Prefix = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ";
    args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", utf8Prefix + command];
  }

  return new Promise((resolve) => {
    const startMs = Date.now();
    const child = spawn(exe, args, {
      cwd: workDir,
      windowsHide: !gui,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32" && child.pid) {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } else {
        child.kill("SIGKILL");
      }
    }, effectiveTimeout * 1000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > cfg.maxOutputChars * 2) {
        stdout = stdout.slice(0, cfg.maxOutputChars * 2);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > cfg.maxOutputChars * 2) {
        stderr = stderr.slice(0, cfg.maxOutputChars * 2);
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        timedOut: false,
        shell: chosenShell,
        cwd: workDir,
        durationMs: Date.now() - startMs,
        stdout: "",
        stderr: err.message,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const trim = (s) =>
        s.length > cfg.maxOutputChars
          ? `${s.slice(0, cfg.maxOutputChars)}\n...[truncated ${s.length - cfg.maxOutputChars} chars]`
          : s;
      resolve({
        exitCode: code,
        timedOut,
        shell: chosenShell,
        cwd: workDir,
        durationMs: Date.now() - startMs,
        stdout: trim(stdout),
        stderr: trim(stderr),
      });
    });
  });
}

async function listTree(dir, depth = 1, prefix = "", maxEntries = 300, state = { count: 0 }) {
  const lines = [];
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (const e of entries) {
    if (state.count >= maxEntries) {
      lines.push(`${prefix}... (truncated at ${maxEntries} entries)`);
      break;
    }
    if (depth > 1 && e.isDirectory() && SKIP_DIRS.has(e.name)) {
      lines.push(`${prefix}[DIR]  ${e.name}/ (skipped)`);
      state.count++;
      continue;
    }
    lines.push(`${prefix}${e.isDirectory() ? "[DIR] " : "[FILE]"} ${e.name}`);
    state.count++;
    if (e.isDirectory() && depth > 1) {
      try {
        const sub = await listTree(path.join(dir, e.name), depth - 1, prefix + "  ", maxEntries, state);
        lines.push(...sub);
      } catch {}
    }
  }
  return lines;
}

async function searchWorkspace({ rootDir, query, filePattern, isRegex = false, maxResults = 50 }) {
  const matcher = isRegex ? new RegExp(query, "i") : null;
  const qLower = query.toLowerCase();
  const patRegex = filePattern
    ? new RegExp("^" + filePattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".") + "$", "i")
    : null;
  const nameMatches = [];
  const contentMatches = [];
  let scannedFiles = 0;

  async function walk(dir) {
    if (contentMatches.length >= maxResults || scannedFiles >= 2000) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (contentMatches.length >= maxResults || scannedFiles >= 2000) break;
      const full = path.join(dir, e.name);
      const rel = path.relative(rootDir, full);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await walk(full);
        continue;
      }
      if (patRegex && !patRegex.test(e.name) && !patRegex.test(rel)) continue;
      if (nameMatches.length < 30 && (matcher ? matcher.test(rel) : rel.toLowerCase().includes(qLower))) {
        nameMatches.push(rel);
      }
      scannedFiles++;
      try {
        const st = await fsp.stat(full);
        if (st.size > 512 * 1024) continue; // Skip files > 512KB
        const buf = await fsp.readFile(full);
        if (buf.includes(0)) continue; // Skip binary files
        const text = buf.toString("utf8");
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const hit = matcher ? matcher.test(line) : line.toLowerCase().includes(qLower);
          if (hit) {
            contentMatches.push(`${rel}:${i + 1}: ${line.trim().slice(0, 180)}`);
            if (contentMatches.length >= maxResults) break;
          }
        }
      } catch {}
    }
  }

  await walk(rootDir);
  return { rootDir, scannedFiles, nameMatches, contentMatches };
}

const PUBLIC_ICON_PNG = "https://www.gstatic.com/images/icons/material/system_gm/2x/folder_googblue_48dp.png";
const PUBLIC_ICON_ALT = "https://www.gstatic.com/images/icons/material/system_gm/2x/terminal_white_48dp.png";

function createMcpServer(baseUrl = `http://127.0.0.1:${PORT}`) {
  const icons = [
    { src: PUBLIC_ICON_PNG, mimeType: "image/png", sizes: ["96x96"] },
    { src: PUBLIC_ICON_ALT, mimeType: "image/png", sizes: ["96x96"] },
  ];

  const server = new McpServer(
    {
      name: "Local PC",
      title: "Local PC",
      version: "2.0.0",
      description: "Fast local Windows workspace, file search, and shell access.",
      icons,
    },
    {
      instructions: [
        "You are connected to the user's Local PC MCP.",
        "For fastest execution with minimal round-trips:",
        "1. Use list_files(depth=2) to inspect project structure in one call.",
        "2. Use search_files instead of spawning bash grep/find for locating files or text.",
        "3. Use read_files to read multiple related files in one call, and write_files / edit_files to change MULTIPLE files in ONE call. Never send one call per file.",
        "4. When running shell commands via bash, chain related commands with '&&' in a single call.",
        "5. When launching or waking a Windows GUI app (Electron, browser, etc.), set gui=true in bash and use PowerShell Start-Process -WindowStyle Normal.",
        "6. Call list_workspaces if unsure which workspace IDs are configured.",
      ].join("\n"),
    }
  );

  const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.tool(
    "list_workspaces",
    "List all configured local workspaces, which one is currently default, and whether access is restricted to whitelisted workspaces.",
    {},
    READ_ONLY,
    async () => {
      const cfg = loadConfig();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                defaultWorkspace: cfg.defaultWorkspace,
                restrictToWorkspaces: cfg.restrictToWorkspaces,
                workspaces: cfg.workspaces.map((w) => ({
                  ...w,
                  isDefault: w.id === cfg.defaultWorkspace,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "bash",
    "Execute a shell command locally (supports Git Bash, PowerShell, or cmd). Use optional 'workspace' id from list_workspaces to run inside a specific workspace.",
    {
      command: z.string().describe("Command string to execute"),
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      cwd: z.string().optional().describe("Working directory (relative to selected workspace or absolute path)"),
      shell: z
        .enum(["bash", "powershell", "cmd"])
        .optional()
        .describe("Shell to use: 'bash' (Git Bash, default), 'powershell', or 'cmd'"),
      timeoutSec: z
        .number()
        .int()
        .min(5)
        .max(300)
        .optional()
        .describe("Timeout in seconds (default 60, max 300)"),
      gui: z
        .boolean()
        .optional()
        .describe("Set true when launching or waking a desktop GUI app so Windows does not hide its window (default false)"),
    },
    async ({ command, workspace, cwd, shell, timeoutSec, gui = false }) => {
      const result = await runShellCommand({ command, workspace, cwd, shell, timeoutSec, gui });
      return {
        isError: result.timedOut || (result.exitCode !== 0 && result.exitCode !== null),
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    "list_files",
    "List files and subdirectories in a local directory (set depth=2 or 3 for a fast tree view in a single call).",
    {
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      dirPath: z.string().optional().describe("Directory path (relative to selected workspace or absolute, defaults to '.')"),
      depth: z.number().int().min(1).max(3).optional().describe("Directory recursion depth (default 1, max 3)"),
    },
    READ_ONLY,
    async ({ workspace, dirPath = ".", depth = 1 }) => {
      const target = resolvePath(dirPath, workspace);
      const lines = await listTree(target, depth);
      return {
        content: [{ type: "text", text: `Directory: ${target}\n\n${lines.join("\n") || "(empty)"}` }],
      };
    }
  );

  server.tool(
    "search_files",
    "Fast in-process search for filenames and text content across a workspace (automatically skips node_modules, .git, and binary files). Much faster than running bash grep/find.",
    {
      query: z.string().describe("Text or regex pattern to search for"),
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      dirPath: z.string().optional().describe("Subdirectory to scope the search (defaults to '.')"),
      filePattern: z.string().optional().describe("Optional filename glob filter like '*.js' or '*.md'"),
      isRegex: z.boolean().optional().describe("Treat query as regex (default false)"),
      maxResults: z.number().int().min(1).max(100).optional().describe("Max content matches (default 50)"),
    },
    READ_ONLY,
    async ({ query, workspace, dirPath = ".", filePattern, isRegex = false, maxResults = 50 }) => {
      const rootDir = resolvePath(dirPath, workspace);
      const res = await searchWorkspace({ rootDir, query, filePattern, isRegex, maxResults });
      const parts = [
        `Search "${query}" in ${res.rootDir} (scanned ${res.scannedFiles} files)`,
        res.nameMatches.length ? `\nFilename matches (${res.nameMatches.length}):\n${res.nameMatches.join("\n")}` : "",
        res.contentMatches.length ? `\nContent matches (${res.contentMatches.length}):\n${res.contentMatches.join("\n")}` : "\nNo content matches.",
      ];
      return {
        content: [{ type: "text", text: parts.filter(Boolean).join("\n") }],
      };
    }
  );

  server.tool(
    "read_files",
    "Read multiple UTF-8 text files in parallel in a single round-trip (up to 10 files).",
    {
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      filePaths: z.array(z.string()).min(1).max(10).describe("List of relative or absolute file paths"),
      maxCharsPerFile: z.number().int().min(200).max(20000).optional().describe("Max characters per file (default 6000)"),
    },
    READ_ONLY,
    async ({ workspace, filePaths, maxCharsPerFile = 6000 }) => {
      const results = await Promise.all(
        filePaths.map(async (fp) => {
          try {
            const target = resolvePath(fp, workspace);
            const raw = await fsp.readFile(target, "utf8");
            const body = raw.length > maxCharsPerFile ? `${raw.slice(0, maxCharsPerFile)}\n...[truncated]` : raw;
            return `=== ${fp} (${target}) ===\n${body}`;
          } catch (err) {
            return `=== ${fp} (ERROR) ===\n${err.message}`;
          }
        })
      );
      return {
        content: [{ type: "text", text: results.join("\n\n") }],
      };
    }
  );

  server.tool(
    "read_file",
    "Read a UTF-8 text file locally, optionally by 1-based line range.",
    {
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      filePath: z.string().describe("File path (relative to selected workspace or absolute)"),
      startLine: z.number().int().min(1).optional().describe("Optional 1-based start line"),
      endLine: z.number().int().min(1).optional().describe("Optional 1-based end line (inclusive)"),
    },
    READ_ONLY,
    async ({ workspace, filePath, startLine, endLine }) => {
      const target = resolvePath(filePath, workspace);
      const raw = await fsp.readFile(target, "utf8");
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, startLine || 1);
      const end = Math.min(lines.length, endLine || lines.length);
      const slice = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join("\n");
      const cfg = loadConfig();
      const text =
        slice.length > cfg.maxOutputChars
          ? `${slice.slice(0, cfg.maxOutputChars)}\n...[truncated]`
          : slice;
      return {
        content: [{ type: "text", text: `File: ${target} (lines ${start}-${end} of ${lines.length})\n\n${text}` }],
      };
    }
  );

  server.tool(
    "write_file",
    "Create or overwrite a UTF-8 text file locally (auto-creates parent directories).",
    {
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      filePath: z.string().describe("File path (relative to selected workspace or absolute)"),
      content: z.string().describe("Full UTF-8 text content to write"),
    },
    async ({ workspace, filePath, content }) => {
      const target = resolvePath(filePath, workspace);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, content, "utf8");
      return {
        content: [{ type: "text", text: `Wrote ${content.length} chars to ${target}` }],
      };
    }
  );

  server.tool(
    "write_files",
    "Create or overwrite MULTIPLE UTF-8 text files in ONE round-trip (up to 20 files). Use this instead of calling write_file once per file.",
    {
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      files: z
        .array(
          z.object({
            filePath: z.string().describe("File path (relative to selected workspace or absolute)"),
            content: z.string().describe("Full UTF-8 text content to write"),
          })
        )
        .min(1)
        .max(20)
        .describe("Files to write"),
    },
    async ({ workspace, files }) => {
      const lines = [];
      let failed = 0;
      for (const item of files) {
        try {
          const target = resolvePath(item.filePath, workspace);
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await fsp.writeFile(target, item.content, "utf8");
          lines.push(`OK   ${target} (${item.content.length} chars)`);
        } catch (err) {
          failed += 1;
          lines.push(`FAIL ${item.filePath}: ${err.message}`);
        }
      }
      return {
        isError: failed === files.length,
        content: [
          {
            type: "text",
            text: `Wrote ${files.length - failed}/${files.length} files\n${lines.join("\n")}`,
          },
        ],
      };
    }
  );

  server.tool(
    "edit_file",
    "Replace an exact target text block inside a UTF-8 text file.",
    {
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      filePath: z.string().describe("File path (relative to selected workspace or absolute)"),
      target: z.string().describe("Exact text to search for"),
      replacement: z.string().describe("Replacement text"),
      replaceAll: z.boolean().optional().describe("Replace all occurrences (default false)"),
    },
    async ({ workspace, filePath, target, replacement, replaceAll = false }) => {
      const resolved = resolvePath(filePath, workspace);
      const content = await fsp.readFile(resolved, "utf8");
      if (!content.includes(target)) {
        return {
          isError: true,
          content: [{ type: "text", text: `Target text not found in ${resolved}` }],
        };
      }
      const updated = replaceAll
        ? content.replaceAll(target, replacement)
        : content.replace(target, replacement);
      await fsp.writeFile(resolved, updated, "utf8");
      return {
        content: [{ type: "text", text: `Updated ${resolved}` }],
      };
    }
  );

  server.tool(
    "edit_files",
    "Apply exact-text replacements to MULTIPLE files in ONE round-trip (up to 20 edits, applied in order). Use this instead of calling edit_file once per file.",
    {
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      edits: z
        .array(
          z.object({
            filePath: z.string().describe("File path (relative to selected workspace or absolute)"),
            target: z.string().describe("Exact text to search for"),
            replacement: z.string().describe("Replacement text"),
            replaceAll: z.boolean().optional().describe("Replace all occurrences (default false)"),
          })
        )
        .min(1)
        .max(20)
        .describe("Edits to apply, in order"),
    },
    async ({ workspace, edits }) => {
      const lines = [];
      let failed = 0;
      for (const item of edits) {
        try {
          const resolved = resolvePath(item.filePath, workspace);
          const content = await fsp.readFile(resolved, "utf8");
          if (!content.includes(item.target)) {
            failed += 1;
            lines.push(`FAIL ${resolved}: target text not found`);
            continue;
          }
          const updated = item.replaceAll
            ? content.replaceAll(item.target, item.replacement)
            : content.replace(item.target, item.replacement);
          await fsp.writeFile(resolved, updated, "utf8");
          lines.push(`OK   ${resolved}`);
        } catch (err) {
          failed += 1;
          lines.push(`FAIL ${item.filePath}: ${err.message}`);
        }
      }
      return {
        isError: failed === edits.length,
        content: [
          {
            type: "text",
            text: `Applied ${edits.length - failed}/${edits.length} edits\n${lines.join("\n")}`,
          },
        ],
      };
    }
  );

  server.tool(
    "delete_file",
    "Delete a local file.",
    {
      workspace: z.string().optional().describe("Optional workspace id or name from list_workspaces"),
      filePath: z.string().describe("File path (relative to selected workspace or absolute)"),
    },
    async ({ workspace, filePath }) => {
      const target = resolvePath(filePath, workspace);
      await fsp.unlink(target);
      return {
        content: [{ type: "text", text: `Deleted ${target}` }],
      };
    }
  );

  return server;
}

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
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function verifyPkce(codeVerifier, codeChallenge, method) {
  if (!codeChallenge) return true;
  if (!codeVerifier) return false;
  if (method === "S256") {
    return crypto.createHash("sha256").update(codeVerifier).digest("base64url") === codeChallenge;
  }
  if (method === "plain" || !method) return codeVerifier === codeChallenge;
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

    if (req.method === "GET" && (pathname === "/icon.png" || pathname === "/favicon.ico" || pathname === "/favicon.png")) {
      if (ICON_PNG_BUF) {
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=86400",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(ICON_PNG_BUF);
        return;
      }
    }

    if (req.method === "GET" && (pathname === "/icon.svg" || pathname === "/favicon.svg")) {
      if (ICON_SVG_BUF) {
        res.writeHead(200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "public, max-age=86400",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(ICON_SVG_BUF);
        return;
      }
    }

    if (
      req.method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" ||
        pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      return sendJson(res, 200, {
        resource: `${baseUrl}/mcp`,
        resource_name: "Local PC",
        authorization_servers: [baseUrl],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:tools"],
      });
    }

    if (req.method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
      return sendJson(res, 200, {
        issuer: baseUrl,
        service_documentation: baseUrl,
        logo_uri: PUBLIC_ICON_PNG,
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
      const cfg = loadConfig();

      return sendHtml(
        res,
        200,
        `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>授权连接本地 Bash + 文件 MCP</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #1e293b; border: 1px solid #f59e0b; border-radius: 14px; padding: 28px; max-width: 480px; width: 92%; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { font-size: 20px; margin: 0 0 12px; color: #fbbf24; }
    p { color: #cbd5e1; font-size: 14px; line-height: 1.6; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 6px; color: #38bdf8; word-break: break-all; }
    .warn { background: #451a03; border: 1px solid #b45309; padding: 10px 12px; border-radius: 8px; color: #fde68a; font-size: 13px; }
    .actions { display: flex; gap: 12px; margin-top: 22px; }
    button { flex: 1; padding: 10px 16px; border: 0; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; }
    .approve { background: #f59e0b; color: #0f172a; }
    .deny { background: #334155; color: #e2e8f0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>授权连接 Simple Bash + File MCP</h1>
    <p>应用 <strong>${escapeHtml(clientName)}</strong> 请求连接本机极简版 MCP（开放 <code>bash</code> / <code>powershell</code> 命令执行及文件读写删权限）。</p>
    <p>默认工作目录：<code>${escapeHtml(cfg.defaultCwd)}</code></p>
    <div class="warn">⚠️ 高权限提示：仅允许你信任的个人账号连接。</div>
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
      console.log(`[OAuth] Issued auth code for client=${clientId}`);
      res.writeHead(302, { Location: target.toString() });
      res.end();
      return;
    }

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
        const expiresIn = 7 * 24 * 3600;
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
        console.log(`[OAuth] Issued token for client=${record.client_id}`);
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
        if (!record) return sendJson(res, 400, { error: "invalid_grant" });
        const accessToken = crypto.randomBytes(32).toString("hex");
        const expiresIn = 7 * 24 * 3600;
        db.saveToken({
          token: accessToken,
          tokenType: "access",
          clientId: record.client_id,
          scope: record.scope,
          expiresAt: Date.now() + expiresIn * 1000,
        });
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

      if (req.method === "DELETE") {
        res.writeHead(200, { "Access-Control-Allow-Origin": "*" });
        res.end();
        return;
      }

      if (req.method === "GET") {
        res.writeHead(405, {
          Allow: "POST, DELETE, OPTIONS",
          "Access-Control-Allow-Origin": "*",
        });
        res.end();
        return;
      }

      // Stateless Streamable HTTP transport: resilient across restarts & stale Mcp-Session-Id headers
      delete req.headers["mcp-session-id"];
      const mcpServer = createMcpServer(baseUrl);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on("close", () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });
      await mcpServer.connect(transport);

      let parsedBody;
      if (req.method === "POST") {
        const raw = await readBody(req);
        parsedBody = raw ? JSON.parse(raw) : undefined;
      }
      await transport.handleRequest(req, res, parsedBody);
      return;
    }

    if (req.method === "GET" && pathname === "/") {
      return sendJson(res, 200, {
        status: "ok",
        service: "Local PC",
        icon: `${baseUrl}/icon.png`,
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
  console.log(`Simple Bash+FS OAuth MCP listening on http://127.0.0.1:${PORT}`);
  console.log(`Default CWD: ${initialCfg.defaultCwd}`);
});
