"use strict";

/**
 * 桌面启动与运行时引导页逻辑：
 * - 默认以极简 Splash Loading 态呈现，环境完整时全程不展示依赖清单，静候主进程切入工作台；
 * - 仅在缺失必要运行时（或 envRef 不匹配）时平滑切换为完整安装引导卡片；
 * - 后端启动失败或超时时，在启动页下方直接给出错误原因与「重试启动」「打开日志目录」「修复环境」入口。
 */
(function initSetupPage() {
  const api = window.live2dDesktop;
  if (!api) return;

  // 注入当前桌面平台标记，使 macOS hiddenInset 顶部拖拽留白仅在 darwin 生效，避免 Windows 出现无意义顶距。
  if (api.platform) {
    document.documentElement.dataset.desktopPlatform = api.platform;
  }

  // Splash View 元素
  const splashView = document.getElementById("splash-view");
  const splashSpinner = document.getElementById("splash-spinner");
  const splashStatusText = document.getElementById("splash-status-text");
  const splashErrorBox = document.getElementById("splash-error");
  const splashErrorMsg = document.getElementById("splash-error-msg");
  const btnSplashRetry = document.getElementById("btn-splash-retry");
  const btnSplashLogs = document.getElementById("btn-splash-logs");
  const btnSplashRepair = document.getElementById("btn-splash-repair");

  // Setup View 元素
  const setupView = document.getElementById("setup-view");
  const versionMeta = document.getElementById("version-meta");
  const envBadge = document.getElementById("env-badge");
  const statusBanner = document.getElementById("status-banner");
  const statusSpinner = document.getElementById("status-spinner");
  const statusText = document.getElementById("status-text");
  const checklist = document.getElementById("checklist");
  const installerPanel = document.getElementById("installer-panel");
  const mirrorInput = document.getElementById("mirror-input");
  const btnInstall = document.getElementById("btn-install");
  const btnLocal = document.getElementById("btn-local");
  const progressWrap = document.getElementById("progress-wrap");
  const progressFill = document.getElementById("progress-fill");
  const progressMsg = document.getElementById("progress-msg");
  const progressPct = document.getElementById("progress-pct");
  const btnRetry = document.getElementById("btn-retry");
  const btnLogs = document.getElementById("btn-logs");
  const btnRuntime = document.getElementById("btn-runtime");

  versionMeta.textContent = `v${api.appVersion} · ${api.platform}/${api.arch} · 独显高性能模式`;
  envBadge.textContent = api.runtimeEnvRef;
  btnInstall.textContent = `一键下载并安装 Env Pack (${api.runtimeEnvRef})`;

  let currentView = "splash";
  let busy = false;
  let splashStartupFailed = false;

  /** 判断探测到的本地环境是否完整且与当前要求的 envRef 一致。 */
  function isEnvComplete(state) {
    if (!state || !state.ready) return false;
    if (state.envRef && api.runtimeEnvRef && state.envRef !== api.runtimeEnvRef) {
      return false;
    }
    return true;
  }

  /** 切换极简启动态与完整安装引导态，保证互斥展示。 */
  function switchView(nextView) {
    currentView = nextView;
    const isSplash = nextView === "splash";
    splashView.hidden = !isSplash;
    setupView.hidden = isSplash;
  }

  /** 更新极简启动页为加载中状态，清除历史错误面板。 */
  function setSplashLoading(text) {
    splashStartupFailed = false;
    splashView.classList.remove("is-error");
    splashSpinner.classList.remove("hidden");
    splashStatusText.textContent = text;
    splashErrorBox.hidden = true;
    splashErrorMsg.textContent = "";
  }

  /** 在极简启动页下方展示后端启动失败详情与恢复操作，避免把用户突然切走。 */
  function setSplashError(message) {
    splashStartupFailed = true;
    splashView.classList.add("is-error");
    splashSpinner.classList.add("hidden");
    splashStatusText.textContent = "本地工作台启动失败";
    splashErrorMsg.textContent = message || "后端启动超时或异常退出，请重试或查看日志。";
    splashErrorBox.hidden = false;
  }

  function setStatus(text, { loading = false, error = false } = {}) {
    statusText.textContent = text;
    statusSpinner.classList.toggle("hidden", !loading);
    statusBanner.classList.toggle("error", error);
  }

  function setBusy(nextBusy) {
    busy = nextBusy;
    btnInstall.disabled = nextBusy;
    btnLocal.disabled = nextBusy;
    btnRetry.disabled = nextBusy;
    btnSplashRetry.disabled = nextBusy;
    btnSplashRepair.disabled = nextBusy;
  }

  function renderChecklist(state) {
    const c = state.components;
    const rows = [
      {
        name: "Bun 运行时 (>= 1.4)",
        ready: c.bun.ready,
        detail: c.bun.ready
          ? `v${c.bun.version || "?"} (${c.bun.source}) · ${c.bun.path}`
          : "缺失：用于启动本地双编辑器与 /mcp 网关",
      },
      {
        name: "FFmpeg / FFprobe",
        ready: c.ffmpeg.ready && c.ffprobe.ready,
        detail:
          c.ffmpeg.ready && c.ffprobe.ready
            ? `${c.ffmpeg.source} · ${c.ffmpeg.path}`
            : "缺失：用于动作视频导出与硬件加速转码",
      },
      {
        name: "Live2D Cubism Core",
        ready: c.cubismCore.ready,
        detail: c.cubismCore.ready
          ? `${c.cubismCore.source} · ${c.cubismCore.path}`
          : "未安装（Live2D 预览与导出需要，可在 Env Pack 中一并安装）",
      },
    ];

    checklist.innerHTML = "";
    for (const row of rows) {
      const li = document.createElement("li");
      li.className = "check-item";
      li.innerHTML = `
        <div class="check-left">
          <span class="check-name">${row.name}</span>
          <span class="check-detail" title="${row.detail}">${row.detail}</span>
        </div>
        <span class="pill ${row.ready ? "ok" : "missing"}">${row.ready ? "已就绪" : "缺失"}</span>
      `;
      checklist.appendChild(li);
    }
  }

  /**
   * 探测本地运行时环境并按需决定视图：
   * - 环境完整且未处于安装页时，全程停留在极简 Splash 态并平滑更新文案；
   * - 确实缺失依赖或 envRef 不匹配时，再淡入完整安装引导卡片。
   */
  async function refreshState({ forceSetupView = false } = {}) {
    let state;
    try {
      state = await api.getEnvState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (currentView === "splash" && !forceSetupView) {
        setSplashError(`环境检测异常：${msg}`);
      } else {
        setStatus(`环境检测异常：${msg}`, { loading: false, error: true });
      }
      return null;
    }

    const complete = isEnvComplete(state);
    if (complete && !forceSetupView && currentView === "splash") {
      // 若主进程在自检完成前已广播启动失败，则保留错误提示，不被常规加载文案覆盖。
      if (!splashStartupFailed) {
        setSplashLoading("正在启动本地工作台…");
      }
      return state;
    }

    renderChecklist(state);
    if (currentView !== "setup") {
      switchView("setup");
    }

    if (complete) {
      installerPanel.hidden = !forceSetupView;
      setStatus(
        forceSetupView
          ? "当前核心运行时已就绪，如需重新覆盖安装可点击下方按钮。"
          : "本地运行时已就绪，正在启动 SekiLive 工作台...",
        { loading: !forceSetupView },
      );
    } else {
      installerPanel.hidden = false;
      setStatus("检测到必要运行时缺失，点击下方按钮一键完成初始化。", { loading: false });
    }
    return state;
  }

  api.onEnvInstallProgress((evt) => {
    if (!evt) return;
    if (evt.stage === "error") {
      setBusy(false);
      if (currentView === "splash") {
        setSplashError(evt.message || "本地工作台启动失败");
        return;
      }
      setStatus(evt.message || "安装或启动失败", { loading: false, error: true });
      progressWrap.hidden = true;
      installerPanel.hidden = false;
      return;
    }

    if (currentView !== "setup") {
      switchView("setup");
    }
    progressWrap.hidden = false;
    const pct = Math.max(0, Math.min(100, Number(evt.percent || 0)));
    progressFill.style.width = `${pct}%`;
    progressPct.textContent = `${pct}%`;
    progressMsg.textContent = evt.message || evt.stage;
    if (evt.stage === "done") {
      setStatus("Env Pack 安装完成，正在启动工作台...", { loading: true });
    }
  });

  // ================= Splash View 交互 =================

  btnSplashRetry.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    setSplashLoading("正在重新启动本地工作台…");
    try {
      const state = await api.getEnvState();
      if (!isEnvComplete(state)) {
        renderChecklist(state);
        switchView("setup");
        installerPanel.hidden = false;
        setStatus("检测到必要运行时缺失，点击下方按钮一键完成初始化。", { loading: false });
        setBusy(false);
        return;
      }
      const res = await api.restartBackend();
      if (!res || !res.ok) {
        setSplashError((res && res.error) || "重启本地工作台失败，请查看日志排查。");
        setBusy(false);
      }
    } catch (err) {
      setSplashError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  });

  btnSplashLogs.addEventListener("click", () => {
    void api.openPath("logs");
  });

  btnSplashRepair.addEventListener("click", async () => {
    if (busy) return;
    await refreshState({ forceSetupView: true });
  });

  // ================= Setup View 交互 =================

  btnInstall.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    progressWrap.hidden = false;
    setStatus("正在下载并安装 Env Pack...", { loading: true });
    const mirrorUrl = mirrorInput.value.trim();
    const res = await api.installEnvPack(mirrorUrl ? { mirrorUrl } : {});
    if (!res.ok) {
      setStatus(res.error || "安装失败，请检查网络或填写加速镜像", { loading: false, error: true });
      setBusy(false);
    }
    if (res.envState) renderChecklist(res.envState);
  });

  btnLocal.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    setStatus("正在导入本地 Env Pack 压缩包...", { loading: true });
    const res = await api.installEnvPack({ pickLocalFile: true });
    if (!res.ok) {
      setStatus(res.error || "导入失败", { loading: false, error: true });
      setBusy(false);
    }
    if (res.envState) renderChecklist(res.envState);
  });

  btnRetry.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
      const state = await refreshState();
      if (isEnvComplete(state)) {
        setStatus("本地运行时已就绪，正在启动 SekiLive 工作台...", { loading: true });
        const res = await api.restartBackend();
        if (!res || !res.ok) {
          setStatus((res && res.error) || "启动后端失败", { loading: false, error: true });
          setBusy(false);
        }
      } else {
        setBusy(false);
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), { loading: false, error: true });
      setBusy(false);
    }
  });

  btnLogs.addEventListener("click", () => {
    void api.openPath("logs");
  });

  btnRuntime.addEventListener("click", () => {
    void api.openPath("runtime");
  });

  void refreshState();
})();
