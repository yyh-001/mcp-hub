import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";

const TERMINAL_STATUSES = new Set(["done", "failed", "cancelled", "interrupted", "needs_human"]);

/** 默认工作区：有 ~/Desktop 就用桌面，否则用主目录 */
function defaultWorkspaceEntry() {
  const home = os.homedir();
  try {
    const desktop = path.join(home, "Desktop");
    if (fs.statSync(desktop).isDirectory()) {
      return { id: "desktop", path: desktop, description: "桌面（默认工作区）" };
    }
  } catch {
    // 没有 Desktop 目录，退回主目录
  }
  return { id: "home", path: home, description: "主目录（默认工作区）" };
}

/** 首次启动自动生成的默认配置（不含任何写死的本机路径） */
function defaultWorkspacesConfig() {
  return {
    maxConcurrentWorkers: 2,
    defaultTimeoutSec: 300,
    defaultPermissionMode: "read-only",
    allowedPermissionModes: ["read-only", "workspace-write"],
    workspaces: [defaultWorkspaceEntry()],
  };
}

export class WorkerRunner extends EventEmitter {
  constructor({ db, configPath, patchPath, logsDir }) {
    super();
    this.db = db;
    this.configPath = configPath;
    this.patchPath = patchPath;
    this.logsDir = logsDir;
    fs.mkdirSync(this.logsDir, { recursive: true });

    this.activeRuns = new Map(); // ticketId -> { child, timer, cancelled, timedOut }
    this.queue = []; // Array<{ ticketId, promptText, isContinuation, timeoutSec }>
  }

  waitForTicket(ticketId, maxWaitSec = 45, signal = null) {
    const startMs = Date.now();
    const clampedSec = Math.max(1, Math.min(120, Number(maxWaitSec) || 45));
    const initial = this.db.getTicket(ticketId);
    if (!initial) {
      throw new Error(`Ticket not found: ${ticketId}`);
    }
    if (TERMINAL_STATUSES.has(initial.status)) {
      return Promise.resolve({
        ticket: initial,
        waitedSec: 0,
        timedOutWaiting: false,
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (timedOutWaiting) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poller);
        this.off("ticket_settled", onSettled);
        if (signal) signal.removeEventListener("abort", onAbort);
        const latest = this.db.getTicket(ticketId);
        resolve({
          ticket: latest,
          waitedSec: Number(((Date.now() - startMs) / 1000).toFixed(1)),
          timedOutWaiting,
        });
      };

      const onSettled = (settledId) => {
        if (settledId === ticketId) {
          finish(false);
        }
      };

      const onAbort = () => finish(true);

      this.on("ticket_settled", onSettled);
      if (signal) {
        if (signal.aborted) return finish(true);
        signal.addEventListener("abort", onAbort, { once: true });
      }

      // Fallback poller in case status changed via another path
      const poller = setInterval(() => {
        const cur = this.db.getTicket(ticketId);
        if (!cur || TERMINAL_STATUSES.has(cur.status)) {
          finish(false);
        }
      }, 500);

      const timer = setTimeout(() => finish(true), clampedSec * 1000);
    });
  }

  /** 读配置；缺失或损坏时生成默认 workspaces.json 写盘 */
  readConfigFile() {
    try {
      return JSON.parse(fs.readFileSync(this.configPath, "utf8"));
    } catch (err) {
      const missing = err.code === "ENOENT";
      const cfg = defaultWorkspacesConfig();
      try {
        fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
        if (!missing) {
          // 损坏的旧文件留一份备份
          try {
            fs.copyFileSync(this.configPath, `${this.configPath}.bak`);
          } catch {
            // 备份失败不影响启动
          }
        }
        fs.writeFileSync(this.configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
        console.log(
          missing
            ? "[config] 未找到 workspaces.json，已生成默认配置"
            : `[config] workspaces.json 解析失败（${err.message}），已生成默认配置（旧文件备份为 workspaces.json.bak）`
        );
      } catch (writeErr) {
        console.warn(`[config] 生成默认配置失败：${writeErr.message}，本次使用内存默认值启动`);
      }
      return cfg;
    }
  }

  loadConfig() {
    const cfg = this.readConfigFile();
    return {
      maxConcurrentWorkers: Math.max(1, Number(cfg.maxConcurrentWorkers) || 2),
      defaultTimeoutSec: Math.max(30, Number(cfg.defaultTimeoutSec) || 300),
      defaultPermissionMode: cfg.defaultPermissionMode || "read-only",
      allowedPermissionModes: Array.isArray(cfg.allowedPermissionModes)
        ? cfg.allowedPermissionModes
        : ["read-only", "workspace-write"],
      workspaces: Array.isArray(cfg.workspaces) ? cfg.workspaces : [],
    };
  }

  listWorkspaces() {
    const cfg = this.loadConfig();
    return {
      maxConcurrentWorkers: cfg.maxConcurrentWorkers,
      defaultTimeoutSec: cfg.defaultTimeoutSec,
      defaultPermissionMode: cfg.defaultPermissionMode,
      allowedPermissionModes: cfg.allowedPermissionModes,
      workspaces: cfg.workspaces.map((w) => ({
        id: w.id,
        path: path.resolve(w.path),
        description: w.description || "",
      })),
    };
  }

  resolveWorkspace(workspaceRef, subPath = ".") {
    const cfg = this.loadConfig();
    const byId = cfg.workspaces.find((w) => w.id === workspaceRef);
    const resolvedInput = workspaceRef ? path.resolve(workspaceRef) : null;
    const matched =
      byId ||
      cfg.workspaces.find((w) => {
        const root = path.resolve(w.path).toLowerCase();
        const candidate = resolvedInput?.toLowerCase();
        return candidate && (candidate === root || candidate.startsWith(root + path.sep));
      });

    if (!matched) {
      const allowed = cfg.workspaces.map((w) => `${w.id} (${w.path})`).join(", ");
      throw new Error(`Workspace "${workspaceRef}" is not in whitelist. Allowed: ${allowed}`);
    }

    const rootPath = path.resolve(matched.path);
    const targetPath = byId
      ? path.resolve(rootPath, subPath || ".")
      : path.resolve(resolvedInput, subPath || ".");

    const normRoot = rootPath.toLowerCase();
    const normTarget = targetPath.toLowerCase();
    if (normTarget !== normRoot && !normTarget.startsWith(normRoot + path.sep)) {
      throw new Error(`Path escapes allowed workspace "${matched.id}" (${rootPath})`);
    }
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Target path does not exist: ${targetPath}`);
    }

    return {
      workspaceId: matched.id,
      rootPath,
      targetPath,
    };
  }

  dispatchTicket({ title, mandate, task, workspace = "test", subPath = ".", permissionMode, timeoutSec }) {
    const cfg = this.loadConfig();
    const resolved = this.resolveWorkspace(workspace, subPath);
    const mode = permissionMode || cfg.defaultPermissionMode;
    if (!cfg.allowedPermissionModes.includes(mode)) {
      throw new Error(
        `Permission mode "${mode}" is not allowed. Allowed: ${cfg.allowedPermissionModes.join(", ")}`
      );
    }

    const effectiveTimeout = Math.max(
      30,
      Math.min(1800, Number(timeoutSec) || cfg.defaultTimeoutSec)
    );
    const ticketId = `tkt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const logFile = path.join(this.logsDir, `${ticketId}.log`);

    const ticket = this.db.createTicket({
      id: ticketId,
      title: String(title).trim(),
      mandate: String(mandate).trim(),
      workspace_id: resolved.workspaceId,
      workspace_path: resolved.targetPath,
      permission_mode: mode,
      status: "queued",
      log_file: logFile,
      timeout_sec: effectiveTimeout,
    });

    this.db.appendEvent(
      ticketId,
      "dispatch",
      `Queued ticket in ${resolved.targetPath} (mode=${mode}, timeout=${effectiveTimeout}s)`
    );

    const promptText = [
      "=== IMMUTABLE MANDATE (STRICTLY FOLLOW) ===",
      ticket.mandate,
      "=== END MANDATE ===",
      "",
      "=== TASK ===",
      String(task || title).trim(),
      "=== END TASK ===",
      "",
      "Respond concisely with concrete evidence (files inspected/changed, commands run, and verification results). If you hit a blocker requiring human approval or missing credentials, state it clearly.",
    ].join("\n");

    this.queue.push({
      ticketId,
      promptText,
      isContinuation: false,
      timeoutSec: effectiveTimeout,
    });
    this.pumpQueue();

    return this.db.getTicket(ticketId);
  }

  continueTicket({ ticketId, instruction, timeoutSec }) {
    const ticket = this.db.getTicket(ticketId);
    if (!ticket) {
      throw new Error(`Ticket not found: ${ticketId}`);
    }
    if (this.activeRuns.has(ticketId) || this.queue.some((q) => q.ticketId === ticketId)) {
      throw new Error(`Ticket ${ticketId} is currently active or queued`);
    }
    if (!ticket.session_id) {
      throw new Error(`Ticket ${ticketId} has no persisted dsh session_id to resume`);
    }

    const cfg = this.loadConfig();
    const effectiveTimeout = Math.max(
      30,
      Math.min(1800, Number(timeoutSec) || ticket.timeout_sec || cfg.defaultTimeoutSec)
    );

    this.db.updateTicket(ticketId, {
      status: "queued",
      error_message: null,
      finished_at: null,
    });
    this.db.appendEvent(ticketId, "continue", `Queued continuation for session ${ticket.session_id}`);

    const promptText = [
      "=== FOLLOW-UP INSTRUCTION (STILL BOUND BY ORIGINAL MANDATE) ===",
      String(instruction).trim(),
      "=== END FOLLOW-UP ===",
    ].join("\n");

    this.queue.push({
      ticketId,
      promptText,
      isContinuation: true,
      timeoutSec: effectiveTimeout,
    });
    this.pumpQueue();

    return this.db.getTicket(ticketId);
  }

  cancelTicket(ticketId) {
    const ticket = this.db.getTicket(ticketId);
    if (!ticket) {
      throw new Error(`Ticket not found: ${ticketId}`);
    }

    const qIndex = this.queue.findIndex((q) => q.ticketId === ticketId);
    if (qIndex >= 0) {
      this.queue.splice(qIndex, 1);
      this.db.updateTicket(ticketId, {
        status: "cancelled",
        pid: null,
        finished_at: Date.now(),
        error_message: "Cancelled while queued",
      });
      this.db.appendEvent(ticketId, "cancel", "Cancelled while queued");
      this.emit("ticket_settled", ticketId);
      return this.db.getTicket(ticketId);
    }

    const active = this.activeRuns.get(ticketId);
    if (active) {
      active.cancelled = true;
      clearTimeout(active.timer);
      this.killProcessTree(active.child);
      this.db.updateTicket(ticketId, {
        status: "cancelled",
        pid: null,
        finished_at: Date.now(),
        error_message: "Cancelled by router",
      });
      this.db.appendEvent(ticketId, "cancel", "Termination signal sent to running worker");
      this.emit("ticket_settled", ticketId);
      return this.db.getTicket(ticketId);
    }

    return ticket;
  }

  killProcessTree(child) {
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

  pumpQueue() {
    const cfg = this.loadConfig();
    while (this.activeRuns.size < cfg.maxConcurrentWorkers && this.queue.length > 0) {
      const job = this.queue.shift();
      this.startJob(job);
    }
  }

  startJob(job) {
    const ticket = this.db.getTicket(job.ticketId);
    if (!ticket) return;

    const runNumber = (ticket.run_count || 0) + 1;
    const args = [
      "--profile",
      "headless",
      "--patch",
      this.patchPath,
      "--json",
      "--permission-mode",
      ticket.permission_mode,
      "--approval-policy",
      "never",
    ];
    if (job.isContinuation && ticket.session_id) {
      args.push("--session-id", ticket.session_id);
    }
    args.push("-");

    const logStream = fs.createWriteStream(ticket.log_file, { flags: "a" });
    logStream.write(`\n--- RUN #${runNumber} @ ${new Date().toISOString()} ---\n`);
    logStream.write(`CMD: dsh ${args.join(" ")}\nCWD: ${ticket.workspace_path}\n\n`);

    const child = spawn("dsh", args, {
      cwd: ticket.workspace_path,
      shell: true,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const state = {
      child,
      timer: null,
      cancelled: false,
      timedOut: false,
      finalText: "",
      accumulatedText: "",
      finalReason: null,
      stderrText: "",
      stdoutBuffer: "",
    };

    state.timer = setTimeout(() => {
      state.timedOut = true;
      this.db.appendEvent(ticket.id, "watchdog", `Timeout exceeded (${job.timeoutSec}s); terminating worker`);
      this.killProcessTree(child);
    }, job.timeoutSec * 1000);

    this.activeRuns.set(ticket.id, state);
    this.db.updateTicket(ticket.id, {
      status: "running",
      pid: child.pid || null,
      run_count: runNumber,
      started_at: ticket.started_at || Date.now(),
      finished_at: null,
      error_message: null,
    });
    this.db.appendEvent(ticket.id, "worker_start", `Started run #${runNumber} (pid=${child.pid || "unknown"})`);

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      logStream.write(text);
      state.stdoutBuffer += text;
      let idx;
      while ((idx = state.stdoutBuffer.indexOf("\n")) >= 0) {
        const line = state.stdoutBuffer.slice(0, idx).trim();
        state.stdoutBuffer = state.stdoutBuffer.slice(idx + 1);
        if (line) this.handleNdjsonLine(ticket.id, state, line);
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      logStream.write(`[STDERR] ${text}`);
      state.stderrText = (state.stderrText + text).slice(-4000);
    });

    child.on("error", (err) => {
      logStream.write(`[SPAWN ERROR] ${err.message}\n`);
      state.stderrText = (state.stderrText + `\n${err.message}`).slice(-4000);
    });

    child.on("close", (code) => {
      clearTimeout(state.timer);
      if (state.stdoutBuffer.trim()) {
        this.handleNdjsonLine(ticket.id, state, state.stdoutBuffer.trim());
      }
      logStream.write(`\n--- EXIT CODE ${code} @ ${new Date().toISOString()} ---\n`);
      logStream.end();
      this.activeRuns.delete(ticket.id);

      const now = Date.now();
      if (state.cancelled) {
        this.emit("ticket_settled", ticket.id);
        this.pumpQueue();
        return;
      }

      if (state.timedOut) {
        this.db.updateTicket(ticket.id, {
          status: "failed",
          pid: null,
          finished_at: now,
          error_message: `Worker timed out after ${job.timeoutSec}s`,
          result_summary: (state.finalText || state.accumulatedText || "").slice(0, 12000) || null,
        });
        this.emit("ticket_settled", ticket.id);
        this.pumpQueue();
        return;
      }

      const reason = state.finalReason;
      const errObj = reason?.kind === "error" ? reason.error : null;
      const summary = (state.finalText || state.accumulatedText || "").trim().slice(0, 16000);

      if (code === 0 && !errObj) {
        this.db.updateTicket(ticket.id, {
          status: "done",
          pid: null,
          finished_at: now,
          result_summary: summary || "(Completed with empty text output)",
          error_message: null,
        });
        this.db.appendEvent(ticket.id, "worker_done", `Completed run #${runNumber}`);
      } else {
        const errCode = errObj?.code || "";
        const errMsg = errObj?.message || state.stderrText.trim() || `Worker exited with code ${code}`;
        const needsHuman =
          /CREDENTIAL|SIGN_IN|APPROVAL|PERMISSION|AUTH/i.test(errCode) ||
          /approval|permission denied|credential|sign in/i.test(errMsg);
        this.db.updateTicket(ticket.id, {
          status: needsHuman ? "needs_human" : "failed",
          pid: null,
          finished_at: now,
          result_summary: summary || null,
          error_message: errMsg.slice(0, 2000),
        });
        this.db.appendEvent(
          ticket.id,
          needsHuman ? "needs_human" : "worker_failed",
          `Run #${runNumber} ended (${errCode || `exit ${code}`}): ${errMsg.slice(0, 240)}`
        );
      }

      this.emit("ticket_settled", ticket.id);
      this.pumpQueue();
    });

    // Feed task via stdin so multiline prompts & Windows quoting never break
    child.stdin.write(job.promptText);
    child.stdin.end();
  }

  handleNdjsonLine(ticketId, state, line) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }

    if (ev.type === "session" && ev.sessionId) {
      this.db.updateTicket(ticketId, { session_id: ev.sessionId });
      this.db.appendEvent(ticketId, "session", `Attached dsh session ${ev.sessionId}`);
      return;
    }

    if (ev.type === "text" && typeof ev.text === "string") {
      state.accumulatedText += ev.text;
      return;
    }

    if (ev.type === "status") {
      if (ev.phase === "turn_end" && ev.reason?.kind === "error") {
        this.db.appendEvent(
          ticketId,
          "error",
          ev.reason.error?.message || "Turn ended with error",
          ev
        );
      } else if (ev.phase === "step_end" && ev.usage?.totalTokens) {
        this.db.appendEvent(
          ticketId,
          "step",
          `Step ${ev.turn}.${ev.step} finished (${ev.usage.totalTokens} tokens)`
        );
      }
      return;
    }

    if (ev.type === "final") {
      if (ev.sessionId) {
        this.db.updateTicket(ticketId, { session_id: ev.sessionId });
      }
      if (typeof ev.text === "string") {
        state.finalText = ev.text;
      }
      state.finalReason = ev.reason || null;
      return;
    }

    // Record tool calls / other structured events concisely
    if (ev.type === "tool_call") {
      const toolName = ev.tool || ev.toolName || ev.name || "unknown";
      this.db.appendEvent(ticketId, "tool_call", `Calling tool: ${toolName}`, ev);
      return;
    }
    if (ev.type === "tool_result") {
      const st = ev.status || "done";
      this.db.appendEvent(ticketId, "tool_result", `Tool result: ${st}`, ev);
      return;
    }
    if (ev.type === "thinking") {
      return; // Skip noisy thinking events in progress log
    }
    const label = ev.tool || ev.toolName || ev.name || ev.type || "event";
    this.db.appendEvent(ticketId, ev.type || "event", `Worker event: ${label}`, ev);
  }
}
