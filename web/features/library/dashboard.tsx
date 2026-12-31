import { useEffect, useRef, useState } from "react";
import { BrandIcon } from "../../components/BrandIcon";
import { Button } from "../../shared/ui/button";
import { useAuthSettings } from "../auth/login-gate";
import { getDesktopBridge, isMacDesktop, type DesktopMenuCommand } from "../settings/desktop-bridge";
import { FolderDialog, ProjectDialog, RenameProjectDialog, TrashProjectDialog } from "./dialogs";
import { CreateDialog } from "../workbench/create-dialog";
import { renderLive2dThumbnailBlob } from "../../players/live2d-thumbnail";
import { ProjectContextMenu } from "./project-context-menu";
import { AssetActions, SelectionDetails, SelectionPreview } from "./selection";
import { AssetThumbnail, formatRunElapsed, ProjectThumbnail } from "./thumbnails";
import {
  api,
  assetBadgeLabel,
  filterItems,
  folderForm,
  kindName,
  restoreProject,
  time,
  trashProject,
  type Asset,
  type ProjectSummary,
  type Selection,
  type ProjectAction,
} from "./model";

type Catalog = { projects: ProjectSummary[]; assets: Asset[]; trash: ProjectSummary[] };
type Notice = { text: string; error?: boolean };
type EngineFilter = "all" | "live2d-editor" | "spine-editor";

/** 首页状态以浏览业务为边界，保持工作台与播放器的独立生命周期。 */
export function Dashboard() {
  const authSettings = useAuthSettings();
  const [catalog, setCatalog] = useState<Catalog>({ projects: [], assets: [], trash: [] });
  const [tab, setTab] = useState<"recent" | "library" | "trash">("recent");
  const [query, setQuery] = useState("");
  const [format, setFormat] = useState("all");
  const [projectEngine, setProjectEngine] = useState<EngineFilter>("all");
  const [selected, setSelected] = useState<Selection | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [project, setProject] = useState<{ action: ProjectAction; name: string } | null>(null);
  const [renaming, setRenaming] = useState<ProjectSummary | null>(null);
  const [trashing, setTrashing] = useState<ProjectSummary | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    project: ProjectSummary;
    trashed: boolean;
    x: number;
    y: number;
  } | null>(null);
  const [showExports, setShowExports] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const psd = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const importMenuRef = useRef<HTMLDivElement>(null);
  const uploadingRef = useRef(uploading);
  uploadingRef.current = uploading;
  const request = useRef<AbortController | null>(null);
  const initialized = useRef(false);
  const attemptedThumbsRef = useRef(new Set<string>());
  const thumbQueueRef = useRef<Promise<void>>(Promise.resolve());
  const thumbAbortRef = useRef<AbortController | null>(null);

  /** 同时刷新列表，主动取消旧请求，避免较慢的旧目录覆盖新登记结果。 */
  async function refresh() {
    request.current?.abort();
    const ctrl = new AbortController();
    request.current = ctrl;
    setLoading(true);
    try {
      const options = { signal: ctrl.signal };
      const [projects, assets, trash] = await Promise.all([
        api<ProjectSummary[]>("/api/projects", options),
        api<Asset[]>("/api/library", options),
        api<ProjectSummary[]>("/api/projects/trash", options),
      ]);
      if (ctrl.signal.aborted) return;
      setCatalog({ projects, assets, trash });
      if (!initialized.current) {
        initialized.current = true;
        const id = new URLSearchParams(location.search).get("asset");
        const asset = assets.find((a) => a.id === id);
        if (asset) {
          setTab("library");
          setSelected({ type: "asset", value: asset });
        } else if (id) {
          // 制作后的输出文件不列入示例与资源列表，但仍可通过 ?asset=<id> 按 ID 直接预览。
          try {
            const fetched = await api<Asset>(`/api/library/assets/${encodeURIComponent(id)}`, options);
            if (!ctrl.signal.aborted) setSelected({ type: "asset", value: fetched });
          } catch {
            if (!ctrl.signal.aborted) setNotice({ text: "链接中的资源未登记或已移除。", error: true });
          }
        }
      }
    } catch (err) {
      if (!ctrl.signal.aborted) setNotice({ text: (err as Error).message, error: true });
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
    return () => request.current?.abort();
  }, []);

  // 点击外部或按 Escape 时关闭左侧「导入」下拉菜单，避免遮挡列表浏览。
  useEffect(() => {
    if (!importMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (importMenuRef.current && !importMenuRef.current.contains(ev.target as Node)) {
        setImportMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setImportMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [importMenuOpen]);

  // 承接 Electron 原生「文件」菜单派发的新建与导入命令；未包裹 LoginGate 的独立单测直接订阅 bridge。
  useEffect(() => {
    const handleCommand = (cmd: DesktopMenuCommand) => {
      if (cmd.type === "new-project") {
        setImportMenuOpen(false);
        setCreateOpen(true);
        return;
      }
      if (cmd.type === "import-files") {
        setImportMenuOpen(false);
        if (!uploadingRef.current) fileInput.current?.click();
        return;
      }
      if (cmd.type === "import-folder") {
        setImportMenuOpen(false);
        if (!uploadingRef.current) folder.current?.click();
        return;
      }
      if (cmd.type === "open-local-folder") {
        setImportMenuOpen(false);
        setFolderOpen(true);
      }
    };
    if (authSettings?.subscribeDesktopCommand) {
      return authSettings.subscribeDesktopCommand(handleCommand);
    }
    const bridge = getDesktopBridge();
    return bridge?.onCommand?.(handleCommand);
  }, [authSettings]);

  /** 定时静默同步项目运行态，便于画师在首页实时监控多个并行运行的 AI 任务。 */
  useEffect(() => {
    let active = true;
    let ctrl: AbortController | null = null;
    const poll = async () => {
      if (document.hidden) return;
      ctrl?.abort();
      ctrl = new AbortController();
      try {
        const projects = await api<ProjectSummary[]>("/api/projects", { signal: ctrl.signal });
        if (!active || ctrl.signal.aborted) return;
        setCatalog((prev) => ({ ...prev, projects }));
        setSelected((prev) => {
          if (prev?.type !== "project" || prev.trashed) return prev;
          const fresh = projects.find((item) => item.id === prev.value.id);
          return fresh ? { ...prev, value: fresh } : prev;
        });
      } catch {
        // 静默忽略轮询中止或瞬时网络抖动，避免干扰画师浏览。
      }
    };
    const timer = window.setInterval(() => void poll(), 4000);
    return () => {
      active = false;
      window.clearInterval(timer);
      ctrl?.abort();
    };
  }, []);

  /** 选择仅更新浏览状态并同步 URL 定位，后退键可回到上一个查看的资源。 */
  function syncUrl(value: Selection | null) {
    const url = new URL(location.href);
    if (value?.type === "asset") url.searchParams.set("asset", value.value.id);
    else url.searchParams.delete("asset");
    url.hash = "";
    if (url.href !== location.href) history.pushState(null, "", url);
  }
  function select(value: Selection, push = true) {
    if (push) syncUrl(value);
    setSelected(value);
    setShowExports(false);
    setNotice(null);
    if (value.type === "project") {
      const p = value.value;
      if (p.savedAt && p.lastExportAt && p.savedAt > p.lastExportAt) {
        setNotice({ text: "工作状态保存时间晚于最后导出；两者可能不同，请重新导出后检查。" });
      }
    }
  }
  useEffect(() => {
    const ctrl = new AbortController();
    const onPop = () => {
      const id = new URLSearchParams(location.search).get("asset");
      const asset = catalog.assets.find((a) => a.id === id);
      if (asset) {
        setTab("library");
        select({ type: "asset", value: asset }, false);
      } else if (id) {
        void api<Asset>(`/api/library/assets/${encodeURIComponent(id)}`, { signal: ctrl.signal })
          .then((fetched) => {
            if (!ctrl.signal.aborted) select({ type: "asset", value: fetched }, false);
          })
          .catch(() => {
            if (!ctrl.signal.aborted) setNotice({ text: "链接中的资源未登记或已移除。", error: true });
          });
      } else setSelected((prev) => (prev?.type === "asset" ? null : prev));
    };
    window.addEventListener("popstate", onPop);
    return () => {
      ctrl.abort();
      window.removeEventListener("popstate", onPop);
    };
  }, [catalog.assets]);

  useEffect(() => {
    const ctrl = new AbortController();
    thumbAbortRef.current = ctrl;
    return () => ctrl.abort();
  }, []);

  /** 为缺少静态 preview.png 的 Live2D 资源在后台串行离屏渲染首帧并回传服务端缓存。 */
  useEffect(() => {
    const signal = thumbAbortRef.current?.signal;
    if (!signal || signal.aborted) return;
    const pending = catalog.assets
      .filter((a) => a.kind === "live2d" && a.supported && !a.previewUrl && !attemptedThumbsRef.current.has(a.id))
      .sort((a, b) => Number(Boolean(a.compiledPreview)) - Number(Boolean(b.compiledPreview)));
    if (!pending.length) return;
    for (const asset of pending) {
      attemptedThumbsRef.current.add(asset.id);
      thumbQueueRef.current = thumbQueueRef.current.then(async () => {
        if (signal.aborted) return;
        try {
          const blob = await renderLive2dThumbnailBlob(asset, signal);
          if (signal.aborted) return;
          const res = await fetch(`/api/library/assets/${asset.id}/preview`, {
            method: "POST",
            headers: { "Content-Type": "image/png" },
            body: blob,
            signal,
          });
          if (!res.ok) return;
          const data = (await res.json()) as { previewUrl?: string };
          const previewUrl = data.previewUrl;
          if (!previewUrl || signal.aborted) return;
          setCatalog((prev) => ({
            ...prev,
            assets: prev.assets.map((item) => (item.id === asset.id ? { ...item, previewUrl } : item)),
          }));
          setSelected((prev) =>
            prev?.type === "asset" && prev.value.id === asset.id
              ? { ...prev, value: { ...prev.value, previewUrl } }
              : prev,
          );
        } catch {
          // 忽略无 WebGL2 环境、测试桩或损坏模型的缩略图生成失败，保留文字占位符。
        }
      });
    }
  }, [catalog.assets]);
  const create = (action: ProjectAction, name: string) => setProject({ action, name });

  const filterProjects = (list: ProjectSummary[]) =>
    filterItems(list, query, "all").filter(
      (item) => projectEngine === "all" || (item.engine ?? "live2d") === projectEngine,
    );

  const runningProjects = catalog.projects.filter((item) => item.running);
  const items =
    tab === "recent"
      ? filterProjects(catalog.projects)
      : tab === "trash"
        ? filterProjects(catalog.trash)
        : filterItems(catalog.assets, query, format);
  const selectAsset = (asset: Asset) => select({ type: "asset", value: asset });

  async function handleTrash(target: ProjectSummary) {
    try {
      await trashProject(target.id);
      setSelected((prev) => (prev?.type === "project" && prev.value.id === target.id ? null : prev));
      setShowExports(false);
      await refresh();
      setNotice({ text: `已将「${target.name}」移入回收站，可在回收站页签随时恢复。` });
    } catch (err) {
      setNotice({ text: (err as Error).message, error: true });
      throw err;
    }
  }

  /** 重命名成功后立即同步列表与当前选中快照，并刷新服务端列表保持排序一致。 */
  function handleRenamed(updated: ProjectSummary) {
    setCatalog((prev) => ({
      ...prev,
      projects: prev.projects.map((item) => (item.id === updated.id ? updated : item)),
    }));
    setSelected((prev) =>
      prev?.type === "project" && prev.value.id === updated.id ? { ...prev, value: updated } : prev,
    );
    setNotice({ text: `已重命名为「${updated.name}」` });
    void refresh();
  }

  async function handleRestore(sel: Selection & { type: "project" }) {
    try {
      const res = await restoreProject(sel.value.id);
      setTab("recent");
      await refresh();
      select({ type: "project", value: res.project });
      setNotice({ text: `已恢复项目「${res.project.name}」。` });
    } catch (err) {
      setNotice({ text: (err as Error).message, error: true });
    }
  }

  /** 文件选择器清空后可重试同一目录或文件组合，上传数量与排除数量均明确报告。 */
  async function uploadSelection(files: File[], label = "导入") {
    if (uploading) return;
    setUploading(true);
    try {
      const upload = folderForm(files);
      setNotice({ text: `正在${label}：${upload.count} 个文件。文件将复制到工作台输入目录，原文件不变。` });
      const assets = await api<Asset[]>("/api/library/upload", { method: "POST", body: upload.form });
      await refresh();
      setTab("library");
      const first = assets.length === 1 ? assets[0] : undefined;
      if (first) selectAsset(first);
      const skipMsg = upload.skipped ? `；未导入 ${upload.skipped} 个不相关或隐藏文件` : "";
      setNotice({ text: `${label}完成，发现 ${assets.length} 项资源${skipMsg}。${first ? "已自动打开预览。" : "请选择要预览的模型。"}` });
    } catch (err) {
      setNotice({ text: (err as Error).message, error: true });
    } finally {
      setUploading(false);
    }
  }

  const mainGridClass = sidebarCollapsed
    ? selected?.type === "asset"
      ? "grid-cols-[minmax(0,1fr)]"
      : "grid-cols-[minmax(320px,1fr)_268px] max-[1100px]:grid-cols-[minmax(280px,1fr)]"
    : selected?.type === "asset"
      ? "grid-cols-[272px_minmax(0,1fr)] max-[960px]:grid-cols-[236px_minmax(0,1fr)]"
      : "grid-cols-[288px_minmax(320px,1fr)_268px] max-[1100px]:grid-cols-[260px_minmax(280px,1fr)]";

  // 桌面模式采用通顶双栏（Full-Height Sidebar），彻底移除横贯全窗的网页式顶栏与侧栏新建/导入按钮（改由原生「文件」菜单承载）；Web/Server 模式保留原有入口。
  const isDesktop = authSettings?.appMode === "desktop" || Boolean(getDesktopBridge());
  const macDesktop = isMacDesktop();

  // Web/Server 模式侧栏顶部工具按钮：桌面端不渲染，避免与原生菜单栏重复。
  const sidebarActions = !isDesktop ? (
    <div className="flex shrink-0 items-center gap-1">
      <button
        type="button"
        title="新建项目"
        onClick={() => setCreateOpen(true)}
        className="inline-flex h-7 items-center gap-1 rounded-md bg-foreground/[0.06] px-2 text-[12px] font-medium text-foreground transition-colors hover:bg-foreground/[0.11] focus-visible:outline-2 focus-visible:outline-primary"
      >
        <svg className="size-3.5 text-muted" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
          <path d="M8 3.4v9.2M3.4 8h9.2" strokeLinecap="round" />
        </svg>
        <span>新建</span>
      </button>
      <div ref={importMenuRef} className="relative">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={importMenuOpen}
          disabled={uploading}
          onClick={() => setImportMenuOpen((v) => !v)}
          className="inline-flex h-7 items-center gap-0.5 rounded-md px-2 text-[12px] font-medium text-muted transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-45"
        >
          <span>导入</span>
          <svg
            className={`size-3 transition-transform ${importMenuOpen ? "rotate-180" : ""}`}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            aria-hidden="true"
          >
            <path d="m4.5 6.5 3.5 3.5 3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        {importMenuOpen && (
          <div
            role="menu"
            aria-label="导入操作"
            className="absolute top-[calc(100%+6px)] right-0 z-30 w-52 rounded-xl border border-border bg-background p-1 shadow-[0_12px_32px_rgb(15_23_42/0.14)]"
          >
            <button
              type="button"
              role="menuitem"
              disabled={uploading}
              className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-45"
              onClick={() => {
                setImportMenuOpen(false);
                fileInput.current?.click();
              }}
            >
              <span>导入文件</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={uploading}
              className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-45"
              onClick={() => {
                setImportMenuOpen(false);
                folder.current?.click();
              }}
            >
              <span>导入文件夹</span>
            </button>
            <div className="my-1 h-px bg-border/80" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
              onClick={() => {
                setImportMenuOpen(false);
                setFolderOpen(true);
              }}
            >
              <span>打开本机文件夹</span>
            </button>
          </div>
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      {!isDesktop && (
        <header className="flex min-h-[48px] shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border/80 bg-background px-4 py-1.5">
          <div className="flex shrink-0 items-center gap-2.5 whitespace-nowrap">
            <a className="flex items-center gap-2 text-[13px] font-semibold text-primary-ink no-underline [&_span]:font-medium [&_span]:text-muted" href="/">
              <BrandIcon size={22} className="shrink-0" />
              <span>SekiLive</span>
            </a>
            <span className="h-3.5 w-px shrink-0 bg-border max-[520px]:hidden" />
            <strong className="text-[12.5px] font-medium text-muted max-[520px]:hidden">项目与资源</strong>
            {(() => {
              const ver = (globalThis as { __APP_VERSION__?: string }).__APP_VERSION__;
              const hash = (globalThis as { __APP_GIT_HASH__?: string }).__APP_GIT_HASH__;
              if (!ver && !hash) return null;
              return (
                <span
                  data-testid="app-version-badge"
                  className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted"
                  title={`当前部署版本：${ver ? `v${ver}` : ""}${ver && hash ? ` (${hash})` : hash || ""}`}
                >
                  {ver ? `v${ver}` : hash}
                </span>
              );
            })()}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {authSettings && (
              <>
                <span className="rounded-full bg-secondary px-2.5 py-0.5 font-mono text-[11px] text-foreground" title="当前登录用户">
                  {authSettings.username}
                </span>
                <Button
                  variant="outline"
                  className="relative h-7 px-2.5 text-xs"
                  onClick={() => authSettings.openSettings()}
                >
                  设置
                  {authSettings.hasUpdate && (
                    <span
                      aria-label="有可用更新"
                      title="检测到新版本，可在设置-关于与更新中查看"
                      className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-danger ring-2 ring-background"
                    />
                  )}
                </Button>
                {authSettings.authEnabled && (
                  <Button variant="ghost" className="h-7 px-2 text-xs text-muted hover:text-foreground" onClick={() => void authSettings.logout()}>
                    退出
                  </Button>
                )}
              </>
            )}
          </div>
        </header>
      )}
      {/* 隐藏文件选择器挂在顶层，确保桌面模式无全局顶栏或侧边栏折叠时仍可响应原生菜单导入命令。 */}
      <input
        ref={fileInput}
        type="file"
        accept=".psd,.cmo3,.can3,.json,.skel,.atlas,.png,.webp"
        multiple
        hidden
        onChange={(ev) => {
          const files = Array.from(ev.target.files || []);
          ev.target.value = "";
          if (files.length) void uploadSelection(files, "导入文件");
        }}
      />
      <input
        ref={folder}
        type="file"
        {...{ webkitdirectory: "" }}
        multiple
        hidden
        onChange={(ev) => {
          const files = Array.from(ev.target.files || []);
          ev.target.value = "";
          if (files.length) void uploadSelection(files, "导入文件夹");
        }}
      />
      <input
        ref={psd}
        type="file"
        accept=".psd,.cmo3,.png,.jpg,.jpeg,.webp"
        hidden
        onChange={(ev) => {
          const file = ev.target.files?.[0];
          if (file) create({ type: "upload", file }, file.name.replace(/\.(psd|cmo3|png|jpe?g|webp)$/i, ""));
          ev.target.value = "";
        }}
      />
      <main
        onDragOver={(ev) => ev.preventDefault()}
        onDrop={(ev) => {
          ev.preventDefault();
          const files = Array.from(ev.dataTransfer.files || []);
          if (files.length) void uploadSelection(files, "拖入导入");
        }}
        className={`${mainGridClass} grid min-h-0 flex-1 overflow-x-hidden max-[700px]:flex max-[700px]:min-h-[calc(100dvh-80px)] max-[700px]:flex-none max-[700px]:flex-col`}
      >
        {!sidebarCollapsed && (
        <aside
          className={`flex min-h-0 min-w-0 flex-col border-r max-[700px]:max-h-[290px] max-[700px]:flex-none max-[700px]:border-r-0 max-[700px]:border-b ${
            isDesktop ? "border-border/80 bg-sidebar" : "border-border bg-background"
          }`}
        >
          {/* 侧栏顶部：macOS 桌面端保持 38px 纯洁拖拽区承接交通灯；Windows 桌面端保持紧凑留白；Web 模式保留新建/导入入口。 */}
          {isDesktop && macDesktop ? (
            <div
              data-mac-titlebar="true"
              data-testid="desktop-sidebar-drag"
              className="desktop-titlebar-drag h-[38px] shrink-0 pl-[78px] pr-2.5"
              aria-hidden="true"
            />
          ) : isDesktop ? (
            <div className="h-2 shrink-0" aria-hidden="true" />
          ) : (
            <div className="flex shrink-0 items-center justify-end border-b border-border/75 px-3 py-2">
              {sidebarActions}
            </div>
          )}
          <nav className="grid grid-cols-3 border-b border-border px-2 pt-1 [&_button]:h-9 [&_button]:min-w-0 [&_button]:px-1.5 [&_button]:text-[11.5px]" aria-label="浏览范围">
            {(["recent", "library", "trash"] as const).map((value) => {
              return (
                <Button key={value} variant="tab" aria-pressed={tab === value} onClick={() => setTab(value)}>
                  {value === "recent" && (
                    <span className="inline-flex min-w-0 items-center gap-1 truncate">
                      <span className="truncate">最近项目</span>
                      {runningProjects.length > 0 && (
                        <span
                          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-1.5 py-0.5 text-[10px] font-semibold leading-none text-warning"
                          title={`${runningProjects.length} 个项目正在运行`}
                        >
                          <span className="size-1.5 animate-pulse rounded-full bg-warning" />
                          {runningProjects.length}
                        </span>
                      )}
                    </span>
                  )}
                  {value === "library" && <span className="truncate">示例与资源</span>}
                  {value === "trash" && (
                    <span className="inline-flex min-w-0 items-center gap-1 truncate">
                      <span className="truncate">回收站</span>
                      {catalog.trash.length > 0 && (
                        <span className="shrink-0 text-[10px] font-normal text-muted">({catalog.trash.length})</span>
                      )}
                    </span>
                  )}
                </Button>
              );
            })}
          </nav>
          <div className="grid grid-cols-[minmax(0,1fr)_104px] gap-x-2.5 gap-y-[5px] px-4 pt-4 pb-2 text-muted max-[700px]:pt-2 [&_label[for=format]]:col-start-2 [&_label[for=format]]:row-start-1 [&_input]:h-8 [&_input]:min-w-0 [&_input]:rounded-md [&_input]:border [&_input]:border-border-strong [&_input]:bg-surface [&_input]:px-2 [&_select]:h-8 [&_select]:min-w-0 [&_select]:rounded-md [&_select]:border [&_select]:border-border-strong [&_select]:bg-surface [&_select]:px-2">
            <label htmlFor="search">搜索</label>
            <input
              id="search"
              type="search"
              placeholder="项目或资源名称"
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
            />
            <label htmlFor="format">{tab === "library" ? "格式" : "引擎"}</label>
            {tab === "library" ? (
              <select id="format" value={format} onChange={(ev) => setFormat(ev.target.value)}>
                <option value="all">所有格式</option>
                <option value="psd">PSD</option>
                <option value="live2d">Live2D</option>
                <option value="spine">Spine</option>
              </select>
            ) : (
              <select
                id="format"
                value={projectEngine}
                onChange={(ev) => setProjectEngine(ev.target.value as EngineFilter)}
              >
                <option value="all">全部引擎</option>
                <option value="live2d-editor">Live2D 编辑器</option>
                <option value="live2d">Live2D</option>
                <option value="spine-editor">骨骼编辑器</option>
                <option value="spine">Spine 4.2</option>
              </select>
            )}
          </div>
          <p className="px-4 text-[11px] text-muted max-[700px]:my-1">
            {tab === "recent"
              ? "最近打开或保存的项目。点击预览，双击打开，右键管理项目。"
              : tab === "trash"
                ? "已移入回收站的项目仍保留工程文件，右键或选择后可随时恢复。"
                : "同一文件夹中的模型分别列出。先预览，再选择制作起点。"}
          </p>
          {tab === "recent" && runningProjects.length > 0 && (
            <div
              className="mx-3 mb-2 rounded-lg border border-warning/35 bg-warning-soft px-2.5 py-2 text-[11px]"
              role="status"
              aria-label="正在运行的项目"
            >
              <div className="mb-1 flex items-center gap-1.5 font-semibold text-warning">
                <span className="size-2 shrink-0 animate-pulse rounded-full bg-warning" />
                <span>正在运行 ({runningProjects.length})</span>
              </div>
              <div className="flex flex-col gap-1">
                {runningProjects.map((rp) => {
                  const elapsed = formatRunElapsed(rp.runElapsedMs);
                  return (
                    <button
                      key={rp.id}
                      type="button"
                      className="flex w-full items-center gap-1.5 rounded bg-background/70 px-2 py-1 text-left text-foreground hover:bg-background"
                      onClick={() => select({ type: "project", value: rp, trashed: false })}
                    >
                      <span className="min-w-0 flex-1 truncate font-medium">{rp.name}</span>
                      <span className="shrink-0 truncate max-w-[110px] text-[10px] text-muted">{rp.runPhase ?? "思考中"}</span>
                      {elapsed && <span className="shrink-0 font-mono text-[10px] text-warning">{elapsed}</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-auto px-2 pb-3 max-[700px]:min-h-[100px]" aria-live="polite" aria-busy={loading}>
            {loading && !items.length ? (
              <p className="px-3 py-6 leading-[1.8] text-muted">正在读取项目与资源…</p>
            ) : !items.length ? (
              <p className="px-3 py-6 leading-[1.8] text-muted">
                {tab === "recent"
                  ? "暂无匹配项目。可新建项目，或从示例与资源选择素材。"
                  : tab === "trash"
                    ? "回收站为空。"
                    : "暂无匹配资源。请打开或导入一个文件夹。"}
              </p>
            ) : (
              items.map((item) => {
                const asset = "kind" in item ? item : null;
                const p = "thumbnail" in item ? item : null;
                const isTrashTab = tab === "trash";
                const isSpineEditorProject = p?.engine === "spine-editor";
                const isSelected = selected?.type === (asset ? "asset" : "project") && selected.value.id === item.id;
                return (
                  <button
                    key={item.id}
                    className="grid h-auto min-h-[82px] w-full grid-cols-[52px_minmax(0,1fr)] items-center gap-3 rounded-md border border-transparent bg-transparent px-2 py-3 text-left hover:bg-accent aria-pressed:border-primary aria-pressed:bg-primary-soft focus-visible:outline-2 focus-visible:outline-primary"
                    aria-pressed={isSelected}
                    onClick={() => (asset ? selectAsset(asset) : p && select({ type: "project", value: p, trashed: isTrashTab }))}
                    onDoubleClick={() => {
                      if (p && !isTrashTab) {
                        window.location.assign(`/projects/${p.id}`);
                      }
                    }}
                    onContextMenu={(ev) => {
                      if (!p) return;
                      ev.preventDefault();
                      select({ type: "project", value: p, trashed: isTrashTab });
                      setContextMenu({ project: p, trashed: isTrashTab, x: ev.clientX, y: ev.clientY });
                    }}
                  >
                    {p ? (
                      <ProjectThumbnail project={p} trashed={isTrashTab} />
                    ) : asset ? (
                      <AssetThumbnail asset={asset} />
                    ) : (
                      <span className="grid h-[62px] w-[52px] shrink-0 content-center justify-center rounded-md bg-secondary text-[10px] font-medium tracking-[0.03em] text-muted">
                        项目
                      </span>
                    )}
                    <span className="flex min-w-0 flex-col gap-1 [&_b]:truncate [&_b]:text-xs [&_b]:font-semibold [&_small]:leading-[1.4] [&_small]:whitespace-normal [&_small]:text-muted">
                      <span className="flex items-center gap-1.5 min-w-0">
                        <b className="min-w-0 flex-1 truncate">{item.name}</b>
                        {p ? (
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              isSpineEditorProject
                                ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                                : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                            }`}
                          >
                            {isSpineEditorProject ? "骨骼编辑器" : "Live2D 编辑器"}
                          </span>
                        ) : (
                          asset && (
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                asset.kind === "psd" && asset.defaultEngine === "spine-editor"
                                  ? "bg-success-soft text-success"
                                  : "bg-secondary text-muted"
                              }`}
                            >
                              {assetBadgeLabel(asset)}
                            </span>
                          )
                        )}
                      </span>
                      <small>
                        {asset
                          ? `${kindName(asset.kind)}${asset.compiledPreview ? " / 源工程预览" : ""}${asset.example ? " / 示例" : ""}`
                          : isTrashTab
                            ? `移入回收站：${time(p?.trashedAt)}`
                            : `保存：${time(p?.savedAt)}`}
                      </small>
                      {p?.running && !isTrashTab && (
                        <small className="flex items-center gap-1 font-medium !text-warning">
                          <span className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-warning" />
                          <span className="truncate">
                            运行中 · {p.runPhase ?? "思考中"}
                            {formatRunElapsed(p.runElapsedMs) ? ` (${formatRunElapsed(p.runElapsedMs)})` : ""}
                          </span>
                        </small>
                      )}
                      {asset?.difficulty && <small>{"★".repeat(asset.difficulty)}{"☆".repeat(5 - asset.difficulty)}</small>}
                      {asset?.description && <small>{asset.description}</small>}
                      {!!asset?.issues.length && <small className="!text-warning">{asset.issues.length} 项资源提示</small>}
                    </span>
                  </button>
                );
              })
            )}
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-border/80 px-3 py-2">
            <Button
              variant="ghost"
              className="h-7 gap-1.5 px-2 text-xs text-muted hover:text-foreground"
              disabled={loading}
              onClick={() => void refresh()}
            >
              <svg className="size-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <path d="M13 8a5 5 0 1 1-1.35-3.42" strokeLinecap="round" />
                <path d="M13 3.5v2.75h-2.75" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span>刷新列表</span>
            </Button>
            {isDesktop && authSettings && (
              <Button
                type="button"
                variant="ghost"
                className="relative size-7 px-0 text-muted hover:text-foreground"
                aria-label="设置"
                title={macDesktop ? "设置 (⌘,)" : "设置 (Ctrl+,)"}
                onClick={() => authSettings.openSettings()}
              >
                <svg className="size-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" aria-hidden="true">
                  <circle cx="8" cy="8" r="2.2" />
                  <path
                    d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.95.95M11.15 11.15l.95.95M12.1 3.9l-.95.95M4.85 11.15l-.95.95"
                    strokeLinecap="round"
                  />
                </svg>
                {authSettings.hasUpdate && (
                  <span
                    aria-label="有可用更新"
                    title="检测到新版本，可在设置-关于与更新中查看"
                    className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-danger ring-2 ring-background"
                  />
                )}
              </Button>
            )}
          </div>
        </aside>
        )}
        <section className="flex min-h-0 min-w-0 flex-col max-[700px]:min-h-[480px] max-[700px]:flex-none" aria-label="资源预览">
          {/* macOS 桌面模式在右侧主内容区顶部保留无边框透明拖拽带，与下方标题区自然融合，消除横贯全宽顶栏。 */}
          {isDesktop && macDesktop && (
            <div
              data-testid="desktop-main-drag"
              className={`desktop-titlebar-drag h-[38px] shrink-0 bg-background ${sidebarCollapsed ? "pl-[78px]" : ""}`}
              aria-hidden="true"
            />
          )}
          <header
            className={`flex flex-wrap items-center justify-between gap-3 border-b border-border bg-background px-5 max-[700px]:min-h-16 max-[700px]:p-4 [&_h1]:m-0 [&_h1]:text-[16px] [&_h1]:font-semibold [&_p]:m-0 [&_p]:max-w-[65ch] [&_p]:text-muted ${
              isDesktop && macDesktop ? "min-h-[60px] pt-0 pb-3.5" : isDesktop ? "min-h-[64px] py-3" : "min-h-[76px] py-3.5"
            }`}
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <Button
                type="button"
                variant="outline"
                className="mt-0.5 size-7 shrink-0 px-0 text-muted hover:text-foreground max-[700px]:hidden"
                aria-label={sidebarCollapsed ? "展开左侧列表" : "收起左侧列表"}
                title={sidebarCollapsed ? "展开左侧列表" : "收起左侧列表"}
                onClick={() => setSidebarCollapsed((v) => !v)}
              >
                <svg className="size-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                  <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
                  <path d="M6 2.5v11" />
                  {sidebarCollapsed ? <path d="m9 6 2 2-2 2" /> : <path d="m11 6-2 2 2 2" />}
                </svg>
              </Button>
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <h1 className="!mb-0 min-w-0 break-words">{selected?.value.name || "先看看，再开始制作"}</h1>
                </div>
                <p>
                  {selected?.type === "asset"
                    ? "只读预览与结构检查，不会修改源文件。"
                    : selected?.trashed
                      ? "项目已移入回收站，恢复后可继续打开编辑。"
                      : selected
                        ? "工作状态快照，不是原生成品播放。打开项目后恢复编辑。"
                        : "选择项目或文件夹中的资源。浏览参考不会启动制作，也不会自动发送给 AI 助手。"}
                </p>
              </div>
            </div>
            {selected?.type === "asset" && (
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                <span className="rounded bg-secondary px-2 py-1 text-[11px] font-medium text-muted">
                  {assetBadgeLabel(selected.value)}
                </span>
                <AssetActions asset={selected.value} assets={catalog.assets} create={create} />
              </div>
            )}
          </header>
          <div className="relative flex min-h-0 flex-1 flex-col overflow-auto bg-canvas max-[700px]:min-h-[380px]">
            <SelectionPreview selected={selected} showExports={showExports} select={selectAsset} />
          </div>
          {notice && (
            <div
              className="border-t border-border bg-primary-soft px-5 py-3 whitespace-pre-wrap text-primary-ink data-[error=true]:bg-danger-soft data-[error=true]:text-danger"
              data-error={notice.error}
              role="status"
              aria-live="polite"
            >
              {notice.text}
            </div>
          )}
        </section>
        {selected?.type !== "asset" && (
          <SelectionDetails
            selected={selected}
            assets={catalog.assets}
            create={create}
            onRestore={handleRestore}
            macDesktop={isDesktop && macDesktop}
          />
        )}
      </main>
      {contextMenu && (
        <ProjectContextMenu
          project={contextMenu.project}
          trashed={contextMenu.trashed}
          x={contextMenu.x}
          y={contextMenu.y}
          isDesktop={isDesktop}
          onClose={() => setContextMenu(null)}
          onOpen={(proj) => {
            window.location.assign(`/projects/${proj.id}`);
          }}
          onOpenNewWindow={(proj) => {
            window.open(`/projects/${proj.id}`, "_blank", "noopener,noreferrer");
          }}
          onViewExports={(proj) => {
            select({ type: "project", value: proj, trashed: false });
            setShowExports(true);
          }}
          onCopy={(proj) => {
            create({ type: "copy-project", id: proj.id }, `${proj.name} 副本`);
          }}
          onRename={(proj) => {
            setRenaming(proj);
          }}
          onTrash={(proj) => {
            setTrashing(proj);
          }}
          onRestore={(proj) => {
            void handleRestore({ type: "project", value: proj, trashed: true });
          }}
        />
      )}
      {createOpen && (
        <CreateDialog
          close={() => setCreateOpen(false)}
          opened={(meta) => {
            window.location.assign(`/projects/${meta.id}`);
          }}
        />
      )}
      {folderOpen && (
        <FolderDialog
          close={() => setFolderOpen(false)}
          registered={async (count) => {
            await refresh();
            setTab("library");
            setNotice({ text: `已读取文件夹，发现 ${count} 项资源。请选择需要预览的入口。` });
          }}
        />
      )}
      {project && <ProjectDialog action={project.action} initialName={project.name} close={() => setProject(null)} />}
      {renaming && (
        <RenameProjectDialog
          project={renaming}
          close={() => setRenaming(null)}
          renamed={handleRenamed}
        />
      )}
      {trashing && (
        <TrashProjectDialog
          project={trashing}
          close={() => setTrashing(null)}
          confirm={handleTrash}
        />
      )}
    </>
  );
}
