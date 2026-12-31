import { useCallback, useEffect, useRef, useState } from "react";
import { Gauge, HardDrive, Info, Keyboard, KeyRound, Plug, X } from "lucide-react";
import type { AcceleratorConfig } from "../../../src/decompose/types";
import type {
  EffectiveAcceleratorView,
  EffectiveProviderView,
  EffectiveSettingsView,
  EffectiveSpineMcpView,
  UserAgentMcpServer,
  UserProviderEntry,
  UserSettings,
  UserSpineMcpConfig,
} from "../../../src/settings/types";
import { Button } from "../../shared/ui/button";
import { dialogClass } from "../../shared/ui/editor";
import { AboutTab } from "./about-tab";
import {
  fetchDesktopStatus,
  fetchSettings,
  saveSettings,
  type DesktopStatusResponse,
  type HealthInfo,
  type ModelRef,
  type UpdateCheckResponse,
} from "./api";
import { getDesktopBridge } from "./desktop-bridge";
import { EnvironmentTab } from "./environment-tab";
import { KeybindingsTab } from "./keybindings-tab";
import { McpTab } from "./mcp-tab";
import { PerformanceTab } from "./performance-tab";
import {
  buildEntryFromCreateDraft,
  createInitialProviderDraft,
  type ProviderCreateDraft,
} from "./provider-presets";
import { ProvidersTab } from "./providers-tab";

export type SettingsTabId = "providers" | "mcp" | "keybindings" | "performance" | "environment" | "about";

const NAV_ITEMS: Array<{
  id: SettingsTabId;
  label: string;
  icon: typeof KeyRound;
}> = [
  { id: "providers", label: "模型与 Key", icon: KeyRound },
  { id: "mcp", label: "MCP 与本地 Agent", icon: Plug },
  { id: "keybindings", label: "快捷键", icon: Keyboard },
  { id: "performance", label: "性能与渲染", icon: Gauge },
  { id: "environment", label: "环境与数据", icon: HardDrive },
  { id: "about", label: "关于与更新", icon: Info },
];

/** 桌面级 6 分区设置弹窗：左侧固定导航栏 + 右侧内容区，兼顾桌面客户端与 Web 服务端配置。 */
export function SettingsDialog({
  initialView,
  initialTab = "providers",
  autoCheckUpdate = false,
  autoCheckUpdateSeq = 0,
  health = null,
  updateInfo: initialUpdateInfo = null,
  onUpdateChecked,
  close,
  onSaved,
}: {
  initialView?: EffectiveSettingsView | null;
  initialTab?: SettingsTabId;
  autoCheckUpdate?: boolean;
  autoCheckUpdateSeq?: number;
  health?: HealthInfo | null;
  updateInfo?: UpdateCheckResponse | null;
  onUpdateChecked?(info: UpdateCheckResponse): void;
  close(): void;
  onSaved(view: EffectiveSettingsView): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<SettingsTabId>(initialTab);

  // 允许弹窗已打开时继续响应原生菜单的分区切换命令。
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  const [loading, setLoading] = useState(!initialView);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [baseView, setBaseView] = useState<EffectiveSettingsView | null>(initialView ?? null);
  const [draft, setDraft] = useState<UserSettings>(() =>
    initialView
      ? structuredClone(initialView.settings)
      : { providers: {}, mcp: { agentServers: [] } },
  );
  // 新建网关草稿提升到弹窗层，切换其他设置分区或点底部总保存时均不丢失。
  const [providerCreateDraft, setProviderCreateDraft] = useState<ProviderCreateDraft>(() =>
    createInitialProviderDraft("openai"),
  );
  const [isCreatingProvider, setIsCreatingProvider] = useState(false);

  const [desktopStatus, setDesktopStatus] = useState<DesktopStatusResponse | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [localUpdateInfo, setLocalUpdateInfo] = useState<UpdateCheckResponse | null>(initialUpdateInfo);

  useEffect(() => {
    setLocalUpdateInfo(initialUpdateInfo);
  }, [initialUpdateInfo]);

  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);

  const refreshDesktopStatus = useCallback((signal?: AbortSignal) => {
    setStatusLoading(true);
    setStatusError("");
    void fetchDesktopStatus(signal)
      .then((data) => {
        if (!signal?.aborted && data && typeof data === "object" && "mode" in data) {
          setDesktopStatus(data);
        }
      })
      .catch((err) => {
        if (!signal?.aborted) {
          setStatusError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!signal?.aborted) setStatusLoading(false);
      });
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    fetchSettings(ctrl.signal)
      .then((view) => {
        if (ctrl.signal.aborted) return;
        setBaseView(view);
        setDraft(structuredClone(view.settings));
        setError("");
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    refreshDesktopStatus(ctrl.signal);
    return () => ctrl.abort();
  }, [refreshDesktopStatus]);

  // 将系统基底与当前草稿实时合成，便于在保存前直接预览效果。
  const effectiveProviders: Record<string, EffectiveProviderView> = {};
  if (baseView) {
    for (const [id, p] of Object.entries(baseView.effective.providers)) {
      if (p.source === "system" || p.source === "override") {
        const sysFromDraft = !Object.hasOwn(draft.providers, id) && p.source === "system";
        if (sysFromDraft) effectiveProviders[id] = p;
        else if (!Object.hasOwn(draft.providers, id) && p.source === "override") {
          effectiveProviders[id] = { ...p, source: "system" };
        }
      }
    }
  }
  for (const [id, p] of Object.entries(draft.providers)) {
    const sys = baseView?.effective.providers[id];
    const hadSys = Boolean(sys && sys.source !== "custom");
    if (hadSys && sys) {
      effectiveProviders[id] = {
        ...sys,
        ...p,
        id,
        label: p.label ?? sys.label,
        api: p.api ?? sys.api,
        baseUrl: p.baseUrl ?? sys.baseUrl,
        apiKey: p.apiKey ?? sys.apiKey,
        headers: p.headers ?? sys.headers,
        reasoning: p.reasoning ?? sys.reasoning,
        contextWindow: p.contextWindow ?? sys.contextWindow,
        maxTokens: p.maxTokens ?? sys.maxTokens,
        image: p.image ?? sys.image,
        models: p.models,
        source: "override",
      };
    } else if (
      p.api !== undefined &&
      p.baseUrl !== undefined &&
      p.apiKey !== undefined &&
      p.reasoning !== undefined &&
      p.contextWindow !== undefined &&
      p.maxTokens !== undefined
    ) {
      effectiveProviders[id] = {
        ...p,
        api: p.api,
        baseUrl: p.baseUrl,
        apiKey: p.apiKey,
        reasoning: p.reasoning,
        contextWindow: p.contextWindow,
        maxTokens: p.maxTokens,
        source: "custom",
      };
    }
  }

  const effectiveAccelerators: Record<string, EffectiveAcceleratorView> = {};
  if (baseView) {
    for (const [id, a] of Object.entries(baseView.effective.mcp.decomposeAccelerators)) {
      if (a.source !== "custom" && !Object.hasOwn(draft.mcp.decomposeAccelerators ?? {}, id)) {
        effectiveAccelerators[id] = { ...a, source: "system" };
      }
    }
  }
  for (const [id, a] of Object.entries(draft.mcp.decomposeAccelerators ?? {})) {
    const hadSys = Boolean(
      baseView?.effective.mcp.decomposeAccelerators[id] &&
        baseView.effective.mcp.decomposeAccelerators[id]!.source !== "custom",
    );
    effectiveAccelerators[id] = { ...a, source: hadSys ? "override" : "custom" };
  }

  const effectiveSpine: EffectiveSpineMcpView | null = (() => {
    if (draft.mcp.spine === null) return null;
    if (draft.mcp.spine !== undefined) {
      return {
        ...draft.mcp.spine,
        source: baseView?.effective.mcp.spine?.source === "system" ? "override" : "custom",
      };
    }
    return baseView?.effective.mcp.spine ?? null;
  })();

  const effectiveDefaultModel = draft.defaultModel ?? baseView?.effective.defaultModel;
  const bridge = getDesktopBridge();
  const isDesktopMode = Boolean(bridge || desktopStatus?.mode === "desktop" || health?.mode === "desktop");
  const activeNav = NAV_ITEMS.find((item) => item.id === tab) ?? NAV_ITEMS[0]!;
  const showSaveControls = tab === "providers" || tab === "mcp";
  const envRef = desktopStatus?.runtimeEnvRef || bridge?.runtimeEnvRef || health?.runtimeEnvRef || "env-v1";
  const versionText = bridge?.appVersion || desktopStatus?.version || health?.version;
  const hasUpdate = Boolean(localUpdateInfo?.hasUpdate);

  /** 将新建网关草稿合入 UserSettings；首个网关自动设为默认对话模型。 */
  function mergeCreatedProvider(
    baseDraft: UserSettings,
    entry: UserProviderEntry,
  ): UserSettings {
    const isFirstOrUnset = !effectiveDefaultModel || Object.keys(effectiveProviders).length === 0;
    const autoDefault =
      isFirstOrUnset && entry.models.length > 0
        ? { providerId: entry.id, modelId: entry.models[0]!.id }
        : baseDraft.defaultModel;
    return {
      ...baseDraft,
      ...(autoDefault ? { defaultModel: autoDefault } : {}),
      providers: { ...baseDraft.providers, [entry.id]: entry },
    };
  }

  async function handleCreateAndSaveProvider(
    pending: ProviderCreateDraft,
  ): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
    if (saving) return { ok: false, error: "正在保存中，请稍候" };
    const built = buildEntryFromCreateDraft(pending, Object.keys(effectiveProviders));
    if (!built.ok) return built;
    setSaving(true);
    setError("");
    const nextDraft = mergeCreatedProvider(draft, built.entry);
    try {
      const saved = await saveSettings(nextDraft);
      setBaseView(saved);
      setDraft(structuredClone(saved.settings));
      setProviderCreateDraft(createInitialProviderDraft("openai"));
      setIsCreatingProvider(false);
      onSaved(saved);
      return { ok: true, id: built.entry.id };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      return { ok: false, error: msg };
    } finally {
      setSaving(false);
    }
  }

  async function handleSave() {
    if (saving) return;
    let payload = draft;
    const hasPendingCreate =
      (isCreatingProvider || Object.keys(effectiveProviders).length === 0) && providerCreateDraft.dirty;
    if (hasPendingCreate) {
      const built = buildEntryFromCreateDraft(providerCreateDraft, Object.keys(effectiveProviders));
      if (!built.ok) {
        setError(built.error);
        return;
      }
      payload = mergeCreatedProvider(draft, built.entry);
    }
    setSaving(true);
    setError("");
    try {
      const saved = await saveSettings(payload);
      setBaseView(saved);
      setDraft(structuredClone(saved.settings));
      if (hasPendingCreate) {
        setProviderCreateDraft(createInitialProviderDraft("openai"));
        setIsCreatingProvider(false);
      }
      onSaved(saved);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby="settings-title"
      className={`${dialogClass} flex h-[min(86dvh,680px)] max-h-[calc(100dvh-24px)] min-h-[min(480px,calc(100dvh-24px))] w-[960px] max-w-[95vw] overflow-hidden outline-none max-[780px]:flex-col`}
      onCancel={close}
    >
      <aside className="flex w-[204px] shrink-0 flex-col justify-between overflow-y-auto border-r border-border bg-surface/80 p-3 max-[780px]:w-full max-[780px]:overflow-visible max-[780px]:border-r-0 max-[780px]:border-b">
        <div>
          <div className="px-2.5 pt-1 pb-2.5">
            <h3 id="settings-title" className="m-0 text-[14px] font-semibold tracking-tight text-foreground">
              设置
            </h3>
          </div>

          <nav className="flex flex-col gap-0.5 max-[780px]:flex-row max-[780px]:overflow-x-auto" aria-label="设置分组">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => setTab(item.id)}
                  className={`flex items-center gap-2.5 rounded-lg border border-transparent px-2.5 py-2 text-left text-xs transition-colors outline-none focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 max-[780px]:shrink-0 ${
                    isActive
                      ? "bg-primary-soft/80 font-medium text-primary-ink"
                      : "bg-transparent text-muted hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <Icon className={`h-3.5 w-3.5 shrink-0 ${isActive ? "text-primary" : "text-muted"}`} />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.id === "about" && hasUpdate && (
                    <span
                      aria-label="有可用更新"
                      className="h-2 w-2 shrink-0 rounded-full bg-danger"
                    />
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="mt-3 flex items-center justify-between border-t border-border/80 px-2 pt-2.5 text-[10.5px] text-subtle max-[780px]:hidden">
          <span className="font-mono">{versionText ? (versionText.startsWith("v") ? versionText : `v${versionText}`) : "SekiLive"}</span>
          <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted">{envRef}</span>
        </div>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3">
          <div className="min-w-0 truncate text-[14px] font-semibold text-foreground">{activeNav.label}</div>
          <Button
            type="button"
            variant="ghost"
            aria-label="关闭设置"
            className="h-7 w-7 shrink-0 p-0 text-muted hover:text-foreground"
            onClick={close}
          >
            <X className="h-4 w-4" />
          </Button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col overflow-auto p-5 [scrollbar-gutter:stable]">
          {tab === "providers" &&
            (loading && !baseView ? (
              <div className="p-6 text-xs text-muted">正在加载模型配置…</div>
            ) : (
              <ProvidersTab
                effectiveProviders={effectiveProviders}
                userProviders={draft.providers}
                defaultModel={effectiveDefaultModel}
                createDraft={providerCreateDraft}
                isCreating={isCreatingProvider}
                saving={saving}
                onChangeCreateDraft={setProviderCreateDraft}
                onSetCreating={setIsCreatingProvider}
                onCreateAndSave={handleCreateAndSaveProvider}
                onChangeProvider={(entry: UserProviderEntry) =>
                  setDraft((prev) => ({
                    ...prev,
                    providers: { ...prev.providers, [entry.id]: entry },
                  }))
                }
                onDeleteProvider={(id: string) =>
                  setDraft((prev) => {
                    const nextProviders = { ...prev.providers };
                    delete nextProviders[id];
                    const nextDefault =
                      prev.defaultModel?.providerId === id ? undefined : prev.defaultModel;
                    return { ...prev, defaultModel: nextDefault, providers: nextProviders };
                  })
                }
                onSetDefaultModel={(nextRef: ModelRef) =>
                  setDraft((prev) => ({ ...prev, defaultModel: nextRef }))
                }
              />
            ))}

          {tab === "mcp" &&
            (loading && !baseView ? (
              <div className="p-6 text-xs text-muted">正在加载 MCP 配置…</div>
            ) : (
              <McpTab
                mcpUrl={desktopStatus?.mcpUrl || health?.mcpUrl}
                isDesktopMode={isDesktopMode}
                agentServers={draft.mcp.agentServers}
                effectiveAccelerators={effectiveAccelerators}
                userAccelerators={draft.mcp.decomposeAccelerators ?? {}}
                decomposeImage={draft.decomposeImage}
                effectiveDecomposeImage={baseView?.effective.decomposeImage}
                effectiveSpine={effectiveSpine}
                hasUserSpineOverride={draft.mcp.spine !== undefined}
                onChangeAgentServers={(agentServers: UserAgentMcpServer[]) =>
                  setDraft((prev) => ({ ...prev, mcp: { ...prev.mcp, agentServers } }))
                }
                onChangeAccelerator={(name: string, next: AcceleratorConfig) =>
                  setDraft((prev) => ({
                    ...prev,
                    mcp: {
                      ...prev.mcp,
                      decomposeAccelerators: { ...(prev.mcp.decomposeAccelerators ?? {}), [name]: next },
                    },
                  }))
                }
                onDeleteAccelerator={(name: string) =>
                  setDraft((prev) => {
                    const nextAcc = { ...(prev.mcp.decomposeAccelerators ?? {}) };
                    delete nextAcc[name];
                    return {
                      ...prev,
                      mcp: {
                        ...prev.mcp,
                        decomposeAccelerators: Object.keys(nextAcc).length ? nextAcc : undefined,
                      },
                    };
                  })
                }
                onChangeDecomposeImage={(next) =>
                  setDraft((prev) => ({ ...prev, decomposeImage: next }))
                }
                onChangeSpine={(spine: UserSpineMcpConfig | null) =>
                  setDraft((prev) => ({ ...prev, mcp: { ...prev.mcp, spine } }))
                }
                onResetSpine={() =>
                  setDraft((prev) => {
                    const { spine: _s, ...restMcp } = prev.mcp;
                    return { ...prev, mcp: restMcp };
                  })
                }
              />
            ))}

          {tab === "keybindings" && <KeybindingsTab />}

          {tab === "performance" && (
            <PerformanceTab
              status={desktopStatus}
              loading={statusLoading}
              error={statusError}
              onRefresh={() => refreshDesktopStatus()}
            />
          )}

          {tab === "environment" && (
            <EnvironmentTab
              status={desktopStatus}
              health={health}
              loading={statusLoading}
              error={statusError}
              onRefresh={() => refreshDesktopStatus()}
              onLanShareChanged={(enabled) =>
                setDesktopStatus((prev) => (prev ? { ...prev, lanShare: enabled } : prev))
              }
            />
          )}

          {tab === "about" && (
            <AboutTab
              status={desktopStatus}
              health={health}
              updateInfo={localUpdateInfo}
              autoCheckUpdate={autoCheckUpdate}
              autoCheckUpdateSeq={autoCheckUpdateSeq}
              onUpdateChecked={(info) => {
                setLocalUpdateInfo(info);
                onUpdateChecked?.(info);
              }}
            />
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-surface/50 px-5 py-2.5">
          <div className="min-w-0 flex-1 text-xs">
            {error && (
              <span role="alert" className="text-danger">
                {error}
              </span>
            )}
          </div>
          <div className="flex shrink-0 gap-2">
            {showSaveControls ? (
              <>
                <Button type="button" variant="ghost" disabled={saving} onClick={close}>
                  取消
                </Button>
                <Button type="button" disabled={saving || loading} onClick={() => void handleSave()}>
                  {saving ? "保存中…" : "保存设置"}
                </Button>
              </>
            ) : (
              <Button type="button" variant="outline" onClick={close}>
                关闭
              </Button>
            )}
          </div>
        </footer>
      </div>
    </dialog>
  );
}
