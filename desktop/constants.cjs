"use strict";

/**
 * 桌面壳共享常量与高性能 GPU 启动参数配置。
 * 集中维护 envRef 与仓库坐标，避免主进程、打包脚本与前端桥接各自硬编码漂移。
 */
const APP_ID = "top.linran.live2d";
const APP_HOMEPAGE_URL = "https://live2d.linran.top";
const RUNTIME_ENV_REF = "env-v1";
const DEFAULT_GITHUB_REPO = (process.env.LIVE2D_GITHUB_REPO || "rayz2099/live2d-agent").trim();
const DEFAULT_BACKEND_PORT = 10800;
const MIN_BUN_VERSION = [1, 4, 0];

/** 生成与 release-env.yml 严格一致的 Env Pack 压缩包文件名。 */
function buildEnvPackFilename(platform, arch, envRef = RUNTIME_ENV_REF) {
  return `live2d-agent-env-${platform}-${arch}-${envRef}.zip`;
}

/** 构造 GitHub Releases 上对应平台的 Env Pack 默认下载地址。 */
function buildDefaultEnvPackUrl(repo, platform, arch, envRef = RUNTIME_ENV_REF) {
  const cleanRepo = (repo || DEFAULT_GITHUB_REPO).replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "");
  const file = buildEnvPackFilename(platform, arch, envRef);
  return `https://github.com/${cleanRepo}/releases/download/${envRef}/${file}`;
}

/**
 * 在 app.whenReady() 之前注入独显与高性能光栅化参数。
 * Live2D/Spine WebGL2 画布在双显卡笔记本上容易被系统默认调度到集显，需在 Chromium 启动阶段强制声明。
 */
function applyHighPerfGpuFlags(app) {
  app.commandLine.appendSwitch("force_high_performance_gpu");
  app.commandLine.appendSwitch("enable-gpu-rasterization");
  app.commandLine.appendSwitch("ignore-gpu-blocklist");
  if (process.platform === "win32") {
    app.commandLine.appendSwitch("use-angle", "d3d11");
  } else if (process.platform === "darwin") {
    app.commandLine.appendSwitch("use-angle", "metal");
  }
}

module.exports = {
  APP_ID,
  APP_HOMEPAGE_URL,
  RUNTIME_ENV_REF,
  DEFAULT_GITHUB_REPO,
  DEFAULT_BACKEND_PORT,
  MIN_BUN_VERSION,
  buildEnvPackFilename,
  buildDefaultEnvPackUrl,
  applyHighPerfGpuFlags,
};
