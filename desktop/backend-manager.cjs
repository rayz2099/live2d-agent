"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { DEFAULT_BACKEND_PORT, RUNTIME_ENV_REF } = require("./constants.cjs");

/** 对本地回环地址发起轻量 HTTP 请求，避免引入第三方 HTTP 库。 */
function localRequest(urlStr, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(urlStr, { timeout: options.timeout || 2000, ...options }, (res) => {
      let body = "";
      res.on("data", (d) => {
        body += d.toString();
      });
      res.on("end", () => resolve({ status: res.statusCode || 0, body }));
    });
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/**
 * 管理本地 Bun 后端子进程的完整生命周期：
 * - 注入随机 X-Desktop-Token 与高性能环境变量；
 * - 解析实际监听端口（支持端口占用自动顺延）；
 * - 退出前调用 /internal/shutdown 优雅停机，防止残留孤儿进程。
 */
class BackendManager {
  constructor({ backendRoot, userDataDir }) {
    this.backendRoot = backendRoot;
    this.userDataDir = userDataDir;
    this.dataDir = path.join(userDataDir, "data");
    this.logDir = path.join(userDataDir, "logs");
    this.desktopToken = crypto.randomBytes(24).toString("hex");
    this.child = null;
    this.port = DEFAULT_BACKEND_PORT;
    this.lastActivePort = null;
    this.baseUrl = null;
    this.mcpUrl = null;
    this.logStream = null;
    this.stopping = false;
  }

  getToken() {
    return this.desktopToken;
  }

  getBaseUrl() {
    return this.baseUrl;
  }

  getMcpUrl() {
    return this.mcpUrl;
  }

  /**
   * 返回当前允许自动注入 X-Desktop-Token 的本机后端端口集合。
   * 重启窗口期内 baseUrl 会短暂置空，保留上一活跃端口与新探测端口可消除渲染层请求漏带令牌的 401 竞态。
   */
  getTokenPorts() {
    const ports = new Set();
    if (this.baseUrl && Number.isInteger(this.port)) {
      ports.add(this.port);
    } else if (this.child || this.stopping) {
      if (Number.isInteger(this.port)) ports.add(this.port);
    }
    if (Number.isInteger(this.lastActivePort)) {
      ports.add(this.lastActivePort);
    }
    return [...ports];
  }

  isRunning() {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  /** 启动后端子进程并等待 /api/health 就绪。 */
  async start(envState) {
    if (this.isRunning() && this.baseUrl) {
      return { ok: true, url: this.baseUrl, mcpUrl: this.mcpUrl };
    }
    const bunPath = envState.components.bun.path;
    if (!bunPath) {
      throw new Error("未找到可用的 Bun 运行时，请先安装 Env Pack");
    }

    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.mkdir(this.logDir, { recursive: true });

    const entry = path.join(this.backendRoot, "src", "main.ts");
    if (!fs.existsSync(entry)) {
      throw new Error(`找不到后端入口文件: ${entry}`);
    }

    const logFile = path.join(this.logDir, "desktop-backend.log");
    this.logStream = fs.createWriteStream(logFile, { flags: "a" });
    this.logStream.write(`\n--- [desktop] starting backend at ${new Date().toISOString()} ---\n`);

    const env = {
      ...process.env,
      LIVE2D_HIGH_PERF: "1",
      LIVE2D_RUNTIME_DIR: envState.runtimeDir,
      LIVE2D_DESKTOP_TOKEN: this.desktopToken,
      LIVE2D_ENV_REF: RUNTIME_ENV_REF,
    };
    if (envState.components.ffmpeg.path) {
      env.LIVE2D_ENV_FFMPEG = envState.components.ffmpeg.path;
    }
    if (envState.components.ffprobe.path) {
      env.LIVE2D_ENV_FFPROBE = envState.components.ffprobe.path;
    }

    const args = [
      "run",
      entry,
      "--desktop",
      `--port=${DEFAULT_BACKEND_PORT}`,
      `--data-dir=${this.dataDir}`,
      `--runtime-dir=${envState.runtimeDir}`,
      `--desktop-token=${this.desktopToken}`,
      `--env-ref=${RUNTIME_ENV_REF}`,
    ];

    this.stopping = false;
    this.port = DEFAULT_BACKEND_PORT;
    let detectedPort = null;
    let stdoutLineBuf = "";
    let recentStderr = "";

    const child = spawn(bunPath, args, {
      cwd: this.backendRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    const parseReadyLine = (line) => {
      const marker = "LIVE2D_DESKTOP_READY ";
      const idx = line.indexOf(marker);
      if (idx < 0) return;
      try {
        const payload = JSON.parse(line.slice(idx + marker.length).trim());
        if (payload && Number.isInteger(payload.port) && payload.port >= 1024 && payload.port <= 65535) {
          detectedPort = payload.port;
          this.port = payload.port;
          this.lastActivePort = payload.port;
        }
        if (payload && typeof payload.mcpUrl === "string" && payload.mcpUrl) {
          this.mcpUrl = payload.mcpUrl;
        }
      } catch {
        // 忽略格式不完整的行，等待后续完整行
      }
    };

    const inspectOutput = (chunk, isErr) => {
      const text = chunk.toString();
      if (this.logStream && !this.logStream.destroyed) {
        this.logStream.write(text);
      }
      if (isErr) {
        recentStderr = (recentStderr + text).slice(-2000);
        return;
      }
      // 按行缓冲解析结构化 LIVE2D_DESKTOP_READY JSON，防止分片截断并确保只信任本子进程真实绑定的端口
      stdoutLineBuf += text;
      const lines = stdoutLineBuf.split(/\r?\n/);
      stdoutLineBuf = lines.pop() ?? "";
      for (const line of lines) {
        parseReadyLine(line);
      }
      if (stdoutLineBuf.includes("LIVE2D_DESKTOP_READY ")) {
        parseReadyLine(stdoutLineBuf);
      }
    };

    child.stdout.on("data", (d) => inspectOutput(d, false));
    child.stderr.on("data", (d) => inspectOutput(d, true));
    child.on("exit", (code, signal) => {
      if (this.logStream && !this.logStream.destroyed) {
        this.logStream.write(`\n--- [desktop] backend exited code=${code} signal=${signal} ---\n`);
      }
      if (this.child === child) {
        this.child = null;
        this.baseUrl = null;
        this.mcpUrl = null;
      }
    });

    // 轮询 /api/health，最多等待 30 秒：
    // 必须等本子进程输出 LIVE2D_DESKTOP_READY 拿到真实端口后再探活，
    // 避免 DEFAULT_BACKEND_PORT 被其他进程占用时误连到别人的服务导致 X-Desktop-Token 失配。
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`后端启动异常退出 (code=${child.exitCode}): ${recentStderr.trim() || "请查看日志"}`);
      }
      if (!detectedPort) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      const probePort = detectedPort;
      try {
        const res = await localRequest(`http://127.0.0.1:${probePort}/api/health`, {
          method: "GET",
          timeout: 1200,
        });
        if (res.status === 200) {
          this.port = probePort;
          this.lastActivePort = probePort;
          this.baseUrl = `http://127.0.0.1:${probePort}`;
          this.mcpUrl = `${this.baseUrl}/mcp`;
          try {
            const payload = JSON.parse(res.body);
            if (payload && typeof payload.mcpUrl === "string" && payload.mcpUrl) {
              this.mcpUrl = payload.mcpUrl;
            }
          } catch {
            // 保持默认推导的 mcpUrl
          }
          return { ok: true, url: this.baseUrl, mcpUrl: this.mcpUrl };
        }
      } catch {
        // 后端仍在启动中，短暂等待后重试
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    await this.stop();
    throw new Error("等待本地后端健康检查超时（30s），请查看日志目录中的 desktop-backend.log");
  }

  /** 先通知 /internal/shutdown 优雅停机，超时再强制终止，确保不留僵尸进程。 */
  async stop() {
    const child = this.child;
    if (!child || this.stopping) return;
    this.stopping = true;

    const exitPromise = new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
    });

    if (this.baseUrl) {
      try {
        await localRequest(`${this.baseUrl}/internal/shutdown`, {
          method: "POST",
          timeout: 2000,
          headers: {
            "X-Desktop-Token": this.desktopToken,
          },
        });
      } catch {
        // 若服务尚未监听或已断开，继续走信号回收
      }
    }

    const timedOut = await Promise.race([
      exitPromise.then(() => false),
      new Promise((r) => setTimeout(() => r(true), 4500)),
    ]);

    if (timedOut && child.exitCode === null) {
      if (process.platform === "win32" && child.pid) {
        try {
          execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
        } catch {
          child.kill();
        }
      } else {
        child.kill("SIGTERM");
        await Promise.race([
          exitPromise,
          new Promise((r) => setTimeout(r, 1500)),
        ]);
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }
    }

    if (this.logStream && !this.logStream.destroyed) {
      this.logStream.end();
    }
    this.child = null;
    this.baseUrl = null;
    this.mcpUrl = null;
    this.stopping = false;
  }

  async restart(envState) {
    await this.stop();
    return this.start(envState);
  }
}

module.exports = {
  BackendManager,
};
