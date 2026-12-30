import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createEmptyProject } from "../../../packages/live2d-editor/src/core/model";
import { assets } from "../../../packages/live2d-editor/src/store/assets";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { uiStore } from "../../../packages/live2d-editor/src/store/ui";
import {
  buildAgentHotkeyGroups,
  DEFAULT_AGENT_HOTKEYS,
  findAgentHotkeyOwner,
  formatShortcut,
  getAgentHotkeys,
  matchAgentHotkey,
  resetAllAgentHotkeys,
  setAgentHotkey,
} from "./agent-hotkeys";
import { executeL2dRpc } from "./commands";
import { AgentWriteLockBanner, GhostPreviewBar, L2dCanvasContextPill } from "./overlays";
import type { L2dCommandDeps } from "./types";

const win = new Window({ url: "http://localhost/projects/proj-1" });
const GLOBAL_NAMES = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLDialogElement",
  "MutationObserver",
  "location",
  "localStorage",
  "sessionStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const originals = new Map(GLOBAL_NAMES.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
const globals: Record<string, unknown> = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  HTMLDialogElement: win.HTMLDialogElement,
  MutationObserver: win.MutationObserver,
  location: win.location,
  localStorage: win.localStorage,
  sessionStorage: win.sessionStorage,
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
};
for (const k of GLOBAL_NAMES) {
  Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: globals[k] });
}

const { render, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
const { Live2dEditorWorkbench } = await import("./Live2dEditorWorkbench");
const originalFetch = globalThis.fetch;
const originalWs = globalThis.WebSocket;

function makeDeps(overrides: Partial<L2dCommandDeps> = {}): L2dCommandDeps {
  let assetMap: Record<string, { assetId: string; filename: string; width: number; height: number }> = {};
  let psdRev: string | undefined;
  return {
    projectId: "proj-1",
    signal: new AbortController().signal,
    stageMode: "editor",
    imagesBaseUrl: "/api/live2d-editor/projects/proj-1/images",
    getAssetMap: () => assetMap,
    setAssetMap: (next) => { assetMap = next; },
    getPsdRevision: () => psdRev,
    setPsdRevision: (rev) => { psdRev = rev; },
    setStageMode: () => {},
    flushSnapshot: async () => true,
    getLeaseId: () => "lease-1",
    getAgentLock: () => false,
    ...overrides,
  };
}

class StubWebSocket {
  static OPEN = 1;
  static instances: StubWebSocket[] = [];
  readyState = StubWebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    StubWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: "hello", history: [], busy: false }) });
    });
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

beforeEach(() => {
  docStore.replaceProject(createEmptyProject(1024, 1024));
  assets.clear();
  uiStore.patch({
    mode: "modeling",
    tool: "select",
    ghostProject: null,
    annotations: [],
    paramValues: {},
    selection: {
      meshIds: [],
      deformerIds: [],
      partIds: [],
      glueId: null,
      parameterId: null,
      vertices: {},
      latticeIndices: {},
      highlightedIds: [],
    },
  });
  resetAllAgentHotkeys();
  StubWebSocket.instances = [];
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWs;
});

afterAll(() => {
  for (const k of GLOBAL_NAMES) {
    const desc = originals.get(k);
    if (desc) Object.defineProperty(globalThis, k, desc);
    else Reflect.deleteProperty(globalThis, k);
  }
  void win.happyDOM.close();
});

describe("Live2D 视频导出与横幅弹窗集成", () => {
  test("bridge.exportVideo 默认导出 webm 透明预览，并支持 mov 透明母版与 mp4 分享视频", async () => {
    const { Live2dEditorBridge } = await import("./bridge");
    const { ChatController } = await import("../workbench/chat-model");
    const { videoJobManager } = await import("./video-jobs");
    const proj = createEmptyProject(512, 512);
    proj.clips.push({
      id: "Clip_Idle",
      name: "待机动作",
      group: "Default",
      file: "idle.motion3.json",
      duration: 0.5,
      fps: 10,
      loop: true,
      fadeIn: 0,
      fadeOut: 0,
      curves: [],
      events: [],
      targetCurves: [],
    });
    docStore.replaceProject(proj);
    uiStore.patch({ mode: "animation", activeClipId: "Clip_Idle", playing: false, time: 0, view: { ...uiStore.get().view, backdrop: "dark" } });

    const origStart = videoJobManager.startJob.bind(videoJobManager);
    const origWait = videoJobManager.waitJob.bind(videoJobManager);
    const origClick = win.HTMLAnchorElement.prototype.click;
    const clicks: Array<{ href: string; download: string }> = [];
    const startedCalls: Array<{ projectId: string; opts: Record<string, unknown> }> = [];
    let nextStatus: "completed" | "failed" = "completed";
    let nextResult: Record<string, unknown> | undefined;

    const webmFileName = "DemoCharacter-待机动作.webm";
    const okResult = {
      exportedAt: "2026-12-21T00:00:00Z",
      target: "webm" as const,
      motion: "待机动作",
      outputDir: "/tmp/out",
      fileName: webmFileName,
      filePath: `/tmp/out/${webmFileName}`,
      downloadUrl: `/api/live2d-editor/projects/proj-1/exports/download?file=${encodeURIComponent(webmFileName)}`,
      files: [{ path: `/tmp/out/${webmFileName}`, bytes: 2048 }],
      assets: [],
    };
    nextResult = okResult;

    const baseSnap = {
      jobId: "vid-bridge-1",
      projectId: "proj-1",
      format: "webm" as const,
      status: "running" as const,
      phase: "rendering" as const,
      motion: "待机动作",
      width: 1080,
      height: 1080,
      fps: 10,
      startTime: 0,
      endTime: 0.5,
      renderedFrames: 0,
      totalFrames: 5,
      uploadedBytes: 0,
      progressPct: 0,
      startedAt: Date.now(),
      finishedAt: null,
      elapsedMs: 0,
      estimatedRemainingMs: null,
    };
    videoJobManager.startJob = (projectId, opts) => {
      startedCalls.push({ projectId, opts: opts as unknown as Record<string, unknown> });
      return baseSnap;
    };
    videoJobManager.waitJob = async () => ({
      ...baseSnap,
      status: nextStatus,
      phase: "done",
      ...(nextStatus === "completed" && nextResult ? { result: nextResult as unknown as typeof okResult } : {}),
      ...(nextStatus === "failed" ? { error: "FFmpeg 转码失败" } : {}),
    });
    win.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      clicks.push({ href: this.getAttribute("href") ?? "", download: this.getAttribute("download") ?? "" });
    };

    const chat = new ChatController(() => {}, () => {}, "live2d-editor");
    const bridge = new Live2dEditorBridge("proj-1", chat);
    try {
      const out = await bridge.exportVideo();
      expect(startedCalls).toHaveLength(1);
      expect(startedCalls[0]?.projectId).toBe("proj-1");
      expect(startedCalls[0]?.opts.format).toBe("webm");
      expect(startedCalls[0]?.opts.background).toBe("transparent");
      expect(startedCalls[0]?.opts.clipId).toBe("Clip_Idle");
      expect(startedCalls[0]?.opts.includePhysics).toBe(true);
      expect(startedCalls[0]?.opts.endTime).toBe(0.5);
      expect(Number(startedCalls[0]?.opts.width) % 2).toBe(0);
      expect(Number(startedCalls[0]?.opts.height) % 2).toBe(0);
      expect(out.fileName).toBe(webmFileName);
      expect(clicks).toHaveLength(1);
      expect(clicks[0]?.download).toBe(webmFileName);
      expect(clicks[0]?.href).toContain(encodeURIComponent(webmFileName));

      nextResult = undefined;
      await expect(bridge.exportVideo()).rejects.toThrow(/视频导出未完成/);

      nextStatus = "failed";
      await expect(bridge.exportVideo()).rejects.toThrow(/FFmpeg 转码失败/);

      // 验证 MOV 透明母版模式传入 format="mov" 与 background="transparent" 并下载 .mov 文件
      const movFileName = "DemoCharacter-待机动作.mov";
      nextStatus = "completed";
      nextResult = {
        ...okResult,
        target: "mov" as const,
        fileName: movFileName,
        filePath: `/tmp/out/${movFileName}`,
        downloadUrl: `/api/live2d-editor/projects/proj-1/exports/download?file=${encodeURIComponent(movFileName)}`,
        files: [{ path: `/tmp/out/${movFileName}`, bytes: 4096 }],
      };
      const movOut = await bridge.exportVideo(undefined, "mov");
      expect(startedCalls[3]?.opts.format).toBe("mov");
      expect(startedCalls[3]?.opts.background).toBe("transparent");
      expect(movOut.target).toBe("mov");
      expect(clicks[1]?.download).toBe(movFileName);

      // 验证 MP4 分享模式传入 format="mp4" 与不透明 backdrop 并下载 .mp4 文件
      const mp4FileName = "DemoCharacter-待机动作.mp4";
      nextResult = {
        ...okResult,
        target: "mp4" as const,
        fileName: mp4FileName,
        filePath: `/tmp/out/${mp4FileName}`,
        downloadUrl: `/api/live2d-editor/projects/proj-1/exports/download?file=${encodeURIComponent(mp4FileName)}`,
        files: [{ path: `/tmp/out/${mp4FileName}`, bytes: 3072 }],
      };
      const mp4Out = await bridge.exportVideo(undefined, "mp4");
      expect(startedCalls[4]?.opts.format).toBe("mp4");
      expect(startedCalls[4]?.opts.backdrop).toBe("dark");
      expect(mp4Out.target).toBe("mp4");
      expect(clicks[2]?.download).toBe(mp4FileName);
    } finally {
      bridge.dispose();
      videoJobManager.startJob = origStart;
      videoJobManager.waitJob = origWait;
      win.HTMLAnchorElement.prototype.click = origClick;
    }
  });

  test("VideoExportBanner 与导出弹窗快捷视频入口正常联动", async () => {
    const { VideoExportBanner } = await import("./workbench-bars");
    const { ExportCubism53Dialog } = await import("../../../packages/live2d-editor/src/editor/ExportCubism53Dialog");
    let closedBanner = 0;
    let closedDialog = 0;
    const dialogPicked: Array<string | undefined> = [];
    const banner = render(
      <VideoExportBanner
        report={{
          exportedAt: "2026-12-21T00:00:00Z",
          target: "webm",
          motion: "待机动作",
          outputDir: "/tmp/out",
          fileName: "DemoCharacter-待机动作.webm",
          filePath: "/tmp/out/DemoCharacter-待机动作.webm",
          downloadUrl: "/api/live2d-editor/projects/proj-1/exports/download?file=a.webm",
          files: [{ path: "/tmp/out/DemoCharacter-待机动作.webm", bytes: 1048576 }],
          assets: [],
        }}
        onClose={() => { closedBanner += 1; }}
      />,
    );
    expect(banner.container.textContent).toContain("WebM 透明视频已导出");
    const link = banner.getByRole("link", { name: /下载 DemoCharacter-待机动作\.webm/ });
    expect(link.getAttribute("download")).toBe("DemoCharacter-待机动作.webm");
    fireEvent.click(banner.getByTestId("l2d-video-banner-preview"));
    const player = banner.getByTestId("l2d-video-banner-player");
    expect(player.getAttribute("src")).toContain("a.webm");
    expect(player.parentElement?.className ?? "").toContain("checker-image");
    fireEvent.click(banner.getByTestId("l2d-video-banner-close"));
    expect(closedBanner).toBe(1);

    const dlg = render(
      <ExportCubism53Dialog
        defaultOutputName="DemoCharacter"
        onClose={() => { closedDialog += 1; }}
        onExportVideo={(fmt) => {
          dialogPicked.push(fmt);
        }}
      />,
    );
    fireEvent.click(dlg.getByTestId("l2d-dialog-export-webm-btn"));
    fireEvent.click(dlg.getByTestId("l2d-dialog-export-mov-btn"));
    fireEvent.click(dlg.getByTestId("l2d-dialog-export-video-btn"));
    expect(closedDialog).toBe(3);
    expect(dialogPicked).toEqual(["webm", "mov", "mp4"]);

    const movBanner = render(
      <VideoExportBanner
        report={{
          exportedAt: "2026-12-21T00:00:00Z",
          target: "mov",
          motion: "待机动作",
          outputDir: "/tmp/out",
          fileName: "DemoCharacter-待机动作.mov",
          filePath: "/tmp/out/DemoCharacter-待机动作.mov",
          downloadUrl: "/api/live2d-editor/projects/proj-1/exports/download?file=a.mov",
          files: [{ path: "/tmp/out/DemoCharacter-待机动作.mov", bytes: 2097152 }],
          assets: [],
        }}
        onClose={() => {}}
      />,
    );
    expect(movBanner.container.textContent).toContain("MOV 透明母版已导出");

    const { WorkbenchTopBarRight } = await import("./workbench-bars");
    const pickedFmts: Array<string | undefined> = [];
    const topRight = render(
      <WorkbenchTopBarRight
        importInputRef={{ current: null }}
        bridgeState={{
          loading: false,
          hydrated: true,
          error: "",
          stageMode: "editor",
          lease: { activeLeaseId: "l1", holderClientId: "c1", clientId: "c1", hasLease: true },
          agentLock: { locked: false },
          canvasContext: {} as never,
          checkpoints: [],
          psdSyncAvailable: false,
          saving: false,
          dirty: false,
          lastSavedAt: null,
          lastExport: null,
        }}
        agentLocked={false}
        actionBusy=""
        chatOpen={false}
        agentBusy={false}
        toggleKeyLabel="⌘K"
        captureKeyLabel="⌥/"
        onImportFile={() => {}}
        onSaveCheckpoint={() => {}}
        onExportVideo={(fmt) => pickedFmts.push(fmt)}
        onCapture={() => {}}
        onToggleChat={() => {}}
      />,
    );
    fireEvent.click(topRight.getByTestId("l2d-export-video-btn"));
    fireEvent.click(topRight.getByTestId("l2d-export-video-menu-btn"));
    fireEvent.click(topRight.getByTestId("l2d-export-video-mov"));
    fireEvent.click(topRight.getByTestId("l2d-export-video-menu-btn"));
    fireEvent.click(topRight.getByTestId("l2d-export-video-mp4"));
    expect(pickedFmts).toEqual(["webm", "mov", "mp4"]);

    const { VideoRenderProgressBanner } = await import("./workbench-bars");
    let cancelledJobId = "";
    const prog = render(
      <VideoRenderProgressBanner
        job={{
          jobId: "vid-ui-9",
          motion: "商业宣传演绎",
          phase: "rendering",
          renderedFrames: 150,
          totalFrames: 450,
          progressPct: 30,
          estimatedRemainingMs: 12500,
        }}
        onCancel={(jid) => { cancelledJobId = jid; }}
      />,
    );
    expect(prog.getByTestId("l2d-video-progress-banner").textContent).toContain("150/450 帧 (30%)");
    expect(prog.getByTestId("l2d-video-progress-banner").textContent).toContain("约剩 13s");
    fireEvent.click(prog.getByTestId("l2d-video-progress-cancel"));
    expect(cancelledJobId).toBe("vid-ui-9");
  });

});
