import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getDesktopPlatform } from "../settings/desktop-bridge";
import { formatKeybinding, getKeybinding, isMacOsPlatform, useKeybindings } from "../settings/keybindings";
import { api, type ProjectSummary } from "./model";
import { formatRunElapsed } from "./thumbnails";

export interface QuickSwitcherProps {
  /** 是否运行在 Electron 桌面端，用于展示并提示新窗口打开能力。 */
  isDesktop?: boolean;
  onClose(): void;
  onOpenSettings(): void;
  onNavigateHome?(): void;
  onOpenProject?(project: ProjectSummary): void;
  onOpenProjectNewWindow?(project: ProjectSummary): void;
}

type SwitcherEntry =
  | { kind: "project"; id: string; project: ProjectSummary }
  | { kind: "action"; id: "home" | "settings"; label: string; desc: string; keywords: string; run(): void };

/** 支持子串与按序字符模糊匹配，便于画师用缩写、引擎名或 ID 片段快速定位项目。 */
export function fuzzyMatch(query: string, ...fields: Array<string | null | undefined>): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = fields.filter(Boolean).join(" ").toLowerCase();
  if (!hay) return false;
  if (hay.includes(q)) return true;
  const tokens = q.split(/\s+/).filter(Boolean);
  return tokens.every((tok) => {
    if (hay.includes(tok)) return true;
    let ti = 0;
    for (let hi = 0; hi < hay.length && ti < tok.length; hi++) {
      if (hay[hi] === tok[ti]) ti++;
    }
    return ti === tok.length;
  });
}

/** 解析当前 URL 命中的项目 ID，用于在列表中轻提示当前所在工程。 */
function getCurrentProjectId(): string | null {
  if (typeof window === "undefined") return null;
  const match = window.location.pathname.match(/^\/(?:projects|s)\/([^/]+)/);
  return match?.[1] ?? null;
}

/** 紧凑缩略图：复用项目缩略图地址，缺失或加载失败时展示引擎缩写占位。 */
function QuickProjectThumb({ project }: { project: ProjectSummary }) {
  const [failed, setFailed] = useState(false);
  const isSpine = project.engine === "spine-editor";
  const src = project.thumbnailUrl ?? (project.thumbnail ? `/api/projects/${project.id}/thumbnail` : null);

  useEffect(() => {
    setFailed(false);
  }, [project.id, src]);

  if (src && !failed) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        onError={() => setFailed(true)}
        className="h-9 w-9 shrink-0 rounded-lg bg-secondary object-contain"
      />
    );
  }
  return (
    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-secondary text-[10px] font-semibold tracking-[0.02em] text-muted">
      {isSpine ? "SP" : "L2D"}
    </span>
  );
}

/**
 * 全局 Cmd/Ctrl+K 快速切项目浮层：
 * 通过 Portal 挂载到 document.body，独立于页面布局并在任意路由（首页/Live2D/拆图/Spine）保持一致键盘操控。
 */
export function QuickSwitcher({
  isDesktop = false,
  onClose,
  onOpenSettings,
  onNavigateHome,
  onOpenProject,
  onOpenProjectNewWindow,
}: QuickSwitcherProps) {
  const overrides = useKeybindings();
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const platform = getDesktopPlatform();
  const isMac = platform ? platform === "darwin" : isMacOsPlatform();
  const currentProjectId = getCurrentProjectId();
  const quickSwitchLabel = formatKeybinding(getKeybinding("general.quickSwitch", overrides), isMac);

  // 打开浮层时自动拉取最新项目列表并立即聚焦搜索框。
  useEffect(() => {
    inputRef.current?.focus();
    const ctrl = new AbortController();
    setLoading(true);
    setError("");
    void api<ProjectSummary[]>("/api/projects", { signal: ctrl.signal })
      .then((list) => {
        if (ctrl.signal.aborted) return;
        setProjects(Array.isArray(list) ? list : []);
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : "加载项目列表失败");
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, []);

  const openProject = useCallback(
    (project: ProjectSummary) => {
      onClose();
      if (onOpenProject) {
        onOpenProject(project);
        return;
      }
      window.location.assign(`/projects/${project.id}`);
    },
    [onClose, onOpenProject],
  );

  const openProjectNewWindow = useCallback(
    (project: ProjectSummary) => {
      onClose();
      if (onOpenProjectNewWindow) {
        onOpenProjectNewWindow(project);
        return;
      }
      window.open(`/projects/${project.id}`, "_blank", "noopener,noreferrer");
    },
    [onClose, onOpenProjectNewWindow],
  );

  const navigateHome = useCallback(() => {
    onClose();
    if (onNavigateHome) {
      onNavigateHome();
      return;
    }
    if (window.location.pathname !== "/" || window.location.search !== "") {
      window.location.assign("/");
    }
  }, [onClose, onNavigateHome]);

  const filteredProjects = useMemo(() => {
    return projects.filter((p) => {
      const engineKeywords = p.engine === "spine-editor" ? "spine 骨骼 骨骼编辑器" : "live2d l2d 建模";
      return fuzzyMatch(query, p.name, p.id, p.engine ?? "live2d-editor", engineKeywords, p.psdName);
    });
  }, [projects, query]);

  const quickActions = useMemo<Extract<SwitcherEntry, { kind: "action" }>[]>(() => {
    const all: Extract<SwitcherEntry, { kind: "action" }>[] = [
      {
        kind: "action",
        id: "home",
        label: "返回项目库",
        desc: "回到项目与素材首页",
        keywords: "返回项目库 首页 项目列表 home library",
        run: navigateHome,
      },
      {
        kind: "action",
        id: "settings",
        label: "打开设置",
        desc: "模型、MCP、快捷键与环境依赖",
        keywords: "打开设置 设置 偏好 快捷键 settings preferences",
        run: () => {
          onClose();
          onOpenSettings();
        },
      },
    ];
    return all.filter((act) => fuzzyMatch(query, act.label, act.desc, act.keywords));
  }, [navigateHome, onClose, onOpenSettings, query]);

  const entries = useMemo<SwitcherEntry[]>(() => {
    const list: SwitcherEntry[] = filteredProjects.map((p) => ({
      kind: "project",
      id: `project:${p.id}`,
      project: p,
    }));
    for (const act of quickActions) list.push(act);
    return list;
  }, [filteredProjects, quickActions]);

  // 搜索词或条目数变化时重置/钳位高亮索引，确保首项始终可直接回车打开。
  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (entries.length === 0) return;
    if (activeIndex >= entries.length) {
      setActiveIndex(entries.length - 1);
    }
  }, [activeIndex, entries.length]);

  useEffect(() => {
    const el = itemRefs.current[activeIndex];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  const executeEntry = useCallback(
    (entry: SwitcherEntry | undefined, openInNewWindow: boolean) => {
      if (!entry) return;
      if (entry.kind === "project") {
        if (openInNewWindow) {
          openProjectNewWindow(entry.project);
        } else {
          openProject(entry.project);
        }
        return;
      }
      entry.run();
    },
    [openProject, openProjectNewWindow],
  );

  // 兜底监听全局 Escape，避免焦点移出输入框后无法按 Esc 关闭浮层。
  useEffect(() => {
    const onWinKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onWinKeyDown, true);
    return () => window.removeEventListener("keydown", onWinKeyDown, true);
  }, [onClose]);

  const handleKeyDown = (ev: React.KeyboardEvent) => {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (entries.length > 0) setActiveIndex((prev) => (prev + 1) % entries.length);
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (entries.length > 0) setActiveIndex((prev) => (prev - 1 + entries.length) % entries.length);
      return;
    }
    if (ev.key === "Enter") {
      ev.preventDefault();
      executeEntry(entries[activeIndex], Boolean(ev.metaKey || ev.ctrlKey));
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      onClose();
    }
  };

  const projectCount = filteredProjects.length;
  const newWindowShortcut = isMac ? "⌘↵" : "Ctrl+Enter";

  const overlay = (
    <div
      data-testid="quick-switcher-backdrop"
      data-no-drag="true"
      onMouseDown={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[120] box-border flex items-start justify-center bg-slate-950/38 px-4 pt-[12vh] backdrop-blur-[2px] [&_*]:box-border"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="快速切换项目"
        data-testid="quick-switcher-dialog"
        data-no-drag="true"
        onKeyDown={handleKeyDown}
        className="box-border flex w-full max-w-[560px] flex-col overflow-hidden rounded-2xl border border-solid border-border bg-background text-foreground shadow-[0_24px_64px_rgba(15,23,42,0.22),0_4px_14px_rgba(15,23,42,0.08)]"
      >
        <div className="flex items-center gap-2.5 border-0 border-b border-solid border-border/80 px-4 py-3">
          <svg
            className="size-4 shrink-0 text-muted"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            aria-hidden="true"
          >
            <circle cx="7.2" cy="7.2" r="4.6" />
            <path d="m10.8 10.8 2.8 2.8" strokeLinecap="round" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
            placeholder="搜索项目名称、引擎或 ID…"
            aria-label="搜索项目或快捷操作"
            className="min-w-0 flex-1 border-0 bg-transparent p-0 font-[inherit] text-[13.5px] text-foreground outline-none placeholder:text-subtle focus-visible:outline-none"
          />
          <kbd className="shrink-0 rounded-md border border-solid border-border bg-secondary px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-muted">
            {quickSwitchLabel}
          </kbd>
        </div>

        <div
          role="listbox"
          aria-label="项目与快捷操作"
          className="max-h-[380px] overflow-y-auto p-1.5"
        >
          {loading ? (
            <div className="px-3 py-8 text-center text-xs text-muted">正在加载项目列表…</div>
          ) : error ? (
            <div role="alert" className="px-3 py-6 text-center text-xs text-danger">
              {error}
            </div>
          ) : entries.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-muted">未找到匹配的项目或快捷操作</div>
          ) : (
            <>
              {projectCount > 0 && (
                <div className="px-2.5 pt-1.5 pb-1 text-[10.5px] font-medium tracking-[0.04em] text-subtle">
                  项目 ({projectCount})
                </div>
              )}
              {filteredProjects.map((project, idx) => {
                const isActive = idx === activeIndex;
                const isSpine = project.engine === "spine-editor";
                const isCurrent = currentProjectId === project.id;
                const elapsed = formatRunElapsed(project.runElapsedMs);
                return (
                  <button
                    key={project.id}
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={(ev) => {
                      executeEntry(entries[idx], Boolean(ev.metaKey || ev.ctrlKey));
                    }}
                    className={`flex w-full cursor-pointer items-center gap-3 rounded-xl border-0 px-2.5 py-2 text-left font-[inherit] text-inherit transition-colors focus-visible:outline-none ${
                      isActive ? "bg-accent text-foreground" : "bg-transparent text-foreground hover:bg-accent/60"
                    }`}
                  >
                    <QuickProjectThumb project={project} />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-foreground">{project.name}</span>
                        {isCurrent && (
                          <span className="shrink-0 rounded bg-primary-soft px-1.5 py-0.25 text-[10px] font-medium text-primary-ink">
                            当前
                          </span>
                        )}
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.25 text-[10px] font-medium ${
                            isSpine
                              ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                              : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                          }`}
                        >
                          {isSpine ? "Spine" : "Live2D"}
                        </span>
                        {project.running && (
                          <span
                            data-testid={`quick-running-${project.id}`}
                            className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-warning"
                          >
                            <span className="inline-block size-1.5 animate-pulse rounded-full bg-warning" />
                            <span>
                              {project.runPhase ?? "运行中"}
                              {elapsed ? ` (${elapsed})` : ""}
                            </span>
                          </span>
                        )}
                      </span>
                      <span className="truncate font-mono text-[11px] text-muted">{project.id}</span>
                    </span>
                    {isActive && (
                      <span className="shrink-0 font-mono text-[11px] text-subtle" aria-hidden="true">
                        ↵
                      </span>
                    )}
                  </button>
                );
              })}

              {quickActions.length > 0 && (
                <>
                  <div className="mt-1 px-2.5 pt-1.5 pb-1 text-[10.5px] font-medium tracking-[0.04em] text-subtle">
                    快捷操作
                  </div>
                  {quickActions.map((act, offset) => {
                    const idx = projectCount + offset;
                    const isActive = idx === activeIndex;
                    return (
                      <button
                        key={act.id}
                        ref={(el) => {
                          itemRefs.current[idx] = el;
                        }}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => executeEntry(entries[idx], false)}
                        className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl border-0 px-2.5 py-2 text-left font-[inherit] text-inherit transition-colors focus-visible:outline-none ${
                          isActive ? "bg-accent text-foreground" : "bg-transparent text-foreground hover:bg-accent/60"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-secondary text-muted">
                            {act.id === "home" ? (
                              <svg className="size-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                                <path d="M2.5 7.4 8 3l5.5 4.4V13a.8.8 0 0 1-.8.8H3.3a.8.8 0 0 1-.8-.8V7.4Z" strokeLinejoin="round" />
                              </svg>
                            ) : (
                              <svg className="size-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" aria-hidden="true">
                                <circle cx="8" cy="8" r="2.2" />
                                <path d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.95.95M11.15 11.15l.95.95M12.1 3.9l-.95.95M4.85 11.15l-.95.95" strokeLinecap="round" />
                              </svg>
                            )}
                          </span>
                          <span className="flex min-w-0 flex-col">
                            <span className="truncate text-[12.5px] font-medium text-foreground">{act.label}</span>
                            <span className="truncate text-[11px] text-muted">{act.desc}</span>
                          </span>
                        </span>
                        {isActive && (
                          <span className="shrink-0 font-mono text-[11px] text-subtle" aria-hidden="true">
                            ↵
                          </span>
                        )}
                      </button>
                    );
                  })}
                </>
              )}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-0 border-t border-solid border-border/80 bg-secondary/50 px-4 py-2 text-[11px] text-muted">
          <div className="flex flex-wrap items-center gap-3">
            <span>↑↓ 选择</span>
            <span>↵ 打开</span>
            {isDesktop && <span>{newWindowShortcut} 新窗口</span>}
            <span>Esc 关闭</span>
          </div>
          <span className="font-mono text-[10.5px] text-subtle">SekiLive</span>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" && document.body ? createPortal(overlay, document.body) : overlay;
}
