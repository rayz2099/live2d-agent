import { useEffect, useId, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Eye, EyeOff, PlugZap, Plus, Sparkles } from "lucide-react";
import type { ImageProviderApi, ProviderApi, Reasoning } from "../../../src/config";
import {
  IMAGE_API_DEFAULTS,
  createDefaultImageConfig,
  switchImageConfigApi,
} from "../../../src/settings/image-defaults";
import type { ConfigSource, ModelSelection, UserProviderEntry, UserProviderOverride } from "../../../src/settings/types";
import { Button } from "../../shared/ui/button";
import { fetchProviderModels, type ModelRef, type UpstreamModelItem } from "./api";
import {
  applyGatewayPreset,
  createInitialProviderDraft,
  GATEWAY_PRESETS,
  getGatewayPreset,
  type GatewayPresetKey,
  type ProviderCreateDraft,
} from "./provider-presets";

const SOURCE_BADGE: Record<ConfigSource, { label: string; cls: string }> = {
  system: { label: "系统预设", cls: "bg-secondary text-muted" },
  override: { label: "已覆盖", cls: "bg-primary-soft text-primary-ink" },
  custom: { label: "自定义", cls: "bg-success-soft text-success" },
};

const MODEL_SEP = "\u0000";

const INPUT_CLS =
  "h-8 w-full min-w-0 rounded-md border border-border-strong bg-surface px-2.5 text-foreground outline-none transition-[border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/25";

const COMPACT_INPUT_CLS =
  "h-7 w-full min-w-0 rounded border border-border-strong bg-background px-2 text-foreground outline-none transition-[border-color,box-shadow] focus:border-primary focus:ring-2 focus:ring-primary/25";

function KeyValueEditor({
  entries,
  onChange,
  title,
}: {
  entries: Record<string, string> | undefined;
  onChange(next: Record<string, string> | undefined): void;
  title: string;
}) {
  const rows = Object.entries(entries ?? {});
  return (
    <div className="grid gap-1.5 rounded-lg border border-border bg-surface/60 p-3">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-muted">{title}</span>
        <Button
          type="button"
          variant="outline"
          className="h-6 px-2 text-[11px]"
          onClick={() => onChange({ ...(entries ?? {}), "": "" })}
        >
          + 添加 Header
        </Button>
      </div>
      {rows.length === 0 ? (
        <div className="text-[11px] text-subtle">无额外请求头</div>
      ) : (
        rows.map(([k, v], idx) => (
          <div key={idx} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1.5">
            <input
              placeholder="Header 名"
              className={`${COMPACT_INPUT_CLS} font-mono text-[11px]`}
              value={k}
              onChange={(e) => {
                const nextEntries = rows.map(([rk, rv], i) => (i === idx ? [e.target.value, rv] : [rk, rv]));
                onChange(Object.fromEntries(nextEntries));
              }}
            />
            <input
              placeholder="Header 值"
              className={`${COMPACT_INPUT_CLS} font-mono text-[11px]`}
              value={v}
              onChange={(e) => {
                const nextEntries = rows.map(([rk, rv], i) => (i === idx ? [rk, e.target.value] : [rk, rv]));
                onChange(Object.fromEntries(nextEntries));
              }}
            />
            <Button
              type="button"
              variant="ghost"
              className="h-7 px-2 text-[11px] text-danger"
              onClick={() => {
                const nextEntries = rows.filter((_, i) => i !== idx);
                onChange(nextEntries.length ? Object.fromEntries(nextEntries) : undefined);
              }}
            >
              删
            </Button>
          </div>
        ))
      )}
    </div>
  );
}

/** 模型与 Key 配置页：空态或点击添加时直接进入整体新建表单，自动生成内部 ID 并默认折叠低频高级选项。 */
export function ProvidersTab({
  effectiveProviders,
  userProviders,
  defaultModel,
  createDraft,
  isCreating,
  saving,
  onChangeCreateDraft,
  onSetCreating,
  onCreateAndSave,
  onChangeProvider,
  onDeleteProvider,
  onSetDefaultModel,
}: {
  effectiveProviders: Record<string, UserProviderEntry & { source: ConfigSource }>;
  userProviders: Record<string, UserProviderEntry | UserProviderOverride>;
  defaultModel?: ModelRef;
  createDraft: ProviderCreateDraft;
  isCreating: boolean;
  saving?: boolean;
  onChangeCreateDraft(next: ProviderCreateDraft): void;
  onSetCreating(next: boolean): void;
  onCreateAndSave(draft: ProviderCreateDraft): Promise<{ ok: true; id: string } | { ok: false; error: string }>;
  onChangeProvider(entry: UserProviderEntry): void;
  onDeleteProvider(id: string): void;
  onSetDefaultModel(ref: ModelRef): void;
}) {
  const ids = Object.keys(effectiveProviders);
  const apiKeyInputId = useId();
  const [selectedId, setSelectedId] = useState<string>(() => ids[0] ?? "");
  const activeId = effectiveProviders[selectedId] ? selectedId : (ids[0] ?? "");
  const inCreateMode = isCreating || ids.length === 0;
  const current = !inCreateMode && activeId ? effectiveProviders[activeId] : undefined;

  const [showKey, setShowKey] = useState(false);
  const [editManualModel, setEditManualModel] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchErr, setFetchErr] = useState("");
  const [fetchedModels, setFetchedModels] = useState<UpstreamModelItem[] | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [expandedModel, setExpandedModel] = useState<string | null>(null);

  // 底部操作栏触发连通性测试或保存提示后，若结果超出滚动视口下沿则自动滚入可见区域。
  useEffect(() => {
    if (!feedback) return;
    const el = feedbackRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [feedback]);

  const allChatModels: Array<{ providerId: string; providerLabel: string; modelId: string }> = [];
  for (const p of Object.values(effectiveProviders)) {
    for (const m of p.models) {
      allChatModels.push({
        providerId: p.id,
        providerLabel: p.label || p.id,
        modelId: m.id,
      });
    }
  }
  const activeImageProvider =
    (defaultModel ? effectiveProviders[defaultModel.providerId]?.image : undefined) ??
    Object.values(effectiveProviders).find((p) => p.image)?.image;

  // 统一当前正在编辑的表单数据视图（新建草稿 vs 已存在网关），避免两套重复 JSX。
  const form = inCreateMode
    ? {
        label: createDraft.label,
        api: createDraft.api,
        baseUrl: createDraft.baseUrl,
        apiKey: createDraft.apiKey,
        reasoning: createDraft.reasoning,
        contextWindow: createDraft.contextWindow,
        maxTokens: createDraft.maxTokens,
        headers: createDraft.headers,
        models: createDraft.models,
        image: createDraft.image,
      }
    : current!;

  const manualModel = inCreateMode ? createDraft.pendingModelInput : editManualModel;
  const activePreset = getGatewayPreset(createDraft.presetKey);

  function resetTransientState() {
    setFetchedModels(null);
    setFetchErr("");
    setFeedback(null);
    setModelFilter("");
    setExpandedModel(null);
  }

  function updateForm(patch: Partial<UserProviderEntry>) {
    if (inCreateMode) {
      onChangeCreateDraft({ ...createDraft, ...patch, dirty: true });
      return;
    }
    if (!current) return;
    const { source: _s, ...plain } = current;
    onChangeProvider({ ...plain, ...patch });
  }

  function setManualModelValue(val: string) {
    if (inCreateMode) {
      onChangeCreateDraft({
        ...createDraft,
        pendingModelInput: val,
        dirty: createDraft.dirty || val.trim().length > 0,
      });
    } else {
      setEditManualModel(val);
    }
  }

  function handleSelectPreset(key: GatewayPresetKey) {
    onChangeCreateDraft(applyGatewayPreset(createDraft, key));
    resetTransientState();
  }

  function handleStartCreate() {
    if (!inCreateMode) {
      onChangeCreateDraft(createInitialProviderDraft("openai"));
      onSetCreating(true);
      resetTransientState();
      setAdvancedOpen(false);
    }
  }

  function handleSelectExisting(id: string) {
    setSelectedId(id);
    onSetCreating(false);
    resetTransientState();
  }

  function toggleModel(modelId: string) {
    const exists = form.models.some((m) => m.id === modelId);
    const nextModels = exists
      ? form.models.filter((m) => m.id !== modelId)
      : [...form.models, { id: modelId, name: modelId }];
    updateForm({ models: nextModels });
  }

  function addManualModel() {
    const mid = manualModel.trim();
    if (!mid) return;
    const exists = form.models.some((m) => m.id === mid);
    const nextModels = exists ? form.models : [...form.models, { id: mid, name: mid }];
    if (inCreateMode) {
      onChangeCreateDraft({ ...createDraft, models: nextModels, pendingModelInput: "", dirty: true });
    } else {
      updateForm({ models: nextModels });
      setEditManualModel("");
    }
  }

  function updateModelItem(modelId: string, patch: Partial<ModelSelection>) {
    const nextModels = form.models.map((m) => (m.id === modelId ? { ...m, ...patch } : m));
    updateForm({ models: nextModels });
  }

  async function pullModels(isConnectivityTest = false) {
    if (fetching) return;
    if (!form.baseUrl.trim()) {
      const msg = "请先填写 Base URL";
      if (isConnectivityTest) {
        setFeedback({ ok: false, message: msg });
      } else {
        setFetchErr(msg);
      }
      return;
    }
    setFetching(true);
    setFetchErr("");
    if (isConnectivityTest) setFeedback(null);
    try {
      const list = await fetchProviderModels({
        ...(current ? { providerId: current.id } : {}),
        baseUrl: form.baseUrl.trim(),
        apiKey: form.apiKey,
        headers: form.headers,
      });
      setFetchedModels(list);
      if (isConnectivityTest) {
        setFeedback({ ok: true, message: `连通正常 · 检测到 ${list.length} 个可用模型` });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isConnectivityTest) {
        setFeedback({ ok: false, message: msg });
      } else {
        setFetchErr(msg);
      }
    } finally {
      setFetching(false);
    }
  }

  async function handleCreateSubmit() {
    setFeedback(null);
    const result = await onCreateAndSave(createDraft);
    if (!result.ok) {
      setFeedback({ ok: false, message: result.error });
      return;
    }
    setSelectedId(result.id);
    resetTransientState();
    setFeedback({ ok: true, message: "网关已创建并保存" });
  }

  const filteredUpstream = (fetchedModels ?? []).filter((m) =>
    m.id.toLowerCase().includes(modelFilter.trim().toLowerCase()),
  );
  const defaultModelValue = defaultModel ? `${defaultModel.providerId}${MODEL_SEP}${defaultModel.modelId}` : "";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 text-xs">
      <section className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-surface/70 px-3 py-2">
        <label className="flex min-w-0 items-center gap-2 text-[11px] text-muted">
          <span className="shrink-0">默认对话模型</span>
          <select
            aria-label="快速切换默认对话模型"
            className="h-7 max-w-[260px] min-w-0 rounded-md border border-border-strong bg-background px-2 font-mono text-[11px] text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
            value={defaultModelValue}
            disabled={allChatModels.length === 0}
            onChange={(e) => {
              const val = e.target.value;
              const sepIdx = val.indexOf(MODEL_SEP);
              if (sepIdx <= 0) return;
              onSetDefaultModel({
                providerId: val.slice(0, sepIdx),
                modelId: val.slice(sepIdx + 1),
              });
            }}
          >
            {allChatModels.length === 0 ? (
              <option value="">未配置</option>
            ) : (
              allChatModels.map((item) => {
                const key = `${item.providerId}${MODEL_SEP}${item.modelId}`;
                return (
                  <option key={key} value={key}>
                    {item.providerLabel} / {item.modelId}
                  </option>
                );
              })
            )}
          </select>
        </label>
        <span className="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-1 text-[10.5px] text-muted">
          <Sparkles className="h-3 w-3 text-primary" />
          生图：{activeImageProvider ? activeImageProvider.model : "未配置"}
        </span>
      </section>

      <div className="grid min-h-0 flex-1 grid-cols-[196px_minmax(0,1fr)] gap-4 max-[760px]:grid-cols-1">
        <aside className="flex min-h-0 flex-col gap-2 overflow-y-auto border-r border-border p-1 pr-3 max-[760px]:border-r-0 max-[760px]:border-b max-[760px]:pb-3">
          <Button
            type="button"
            variant={inCreateMode ? "default" : "outline"}
            className="h-8 w-full justify-center gap-1.5 text-xs"
            onClick={handleStartCreate}
          >
            <Plus className="h-3.5 w-3.5" />
            添加网关
          </Button>

          <div className="flex flex-col gap-1">
            {ids.map((id) => {
              const p = effectiveProviders[id]!;
              const badge = SOURCE_BADGE[p.source];
              const isSelected = !inCreateMode && id === activeId;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleSelectExisting(id)}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/35 ${
                    isSelected
                      ? "border-primary/40 bg-primary-soft font-medium text-primary-ink"
                      : "border-transparent bg-transparent text-foreground hover:bg-accent"
                  }`}
                >
                  <span className="min-w-0 truncate">{p.label || p.id}</span>
                  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${badge.cls}`}>{badge.label}</span>
                </button>
              );
            })}
            {ids.length === 0 && (
              <div className="px-2 py-3 text-center text-[11px] text-subtle">暂无已保存网关</div>
            )}
          </div>
        </aside>

        <div className="min-h-0 overflow-y-auto p-1 pr-2">
          <div className="grid gap-3.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
              {inCreateMode ? (
                <strong className="text-sm font-semibold text-foreground">新建网关</strong>
              ) : (
                <div className="flex min-w-0 items-center gap-2">
                  <strong className="truncate text-sm font-semibold text-foreground">
                    {current!.label || current!.id}
                  </strong>
                  {current!.label && current!.label !== current!.id && (
                    <span className="font-mono text-[11px] text-subtle">{current!.id}</span>
                  )}
                  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${SOURCE_BADGE[current!.source].cls}`}>
                    {SOURCE_BADGE[current!.source].label}
                  </span>
                </div>
              )}
            </div>

            {inCreateMode && (
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="快速模板">
                {GATEWAY_PRESETS.map((preset) => {
                  const active = createDraft.presetKey === preset.key;
                  return (
                    <button
                      key={preset.key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => handleSelectPreset(preset.key)}
                      className={`rounded-full border px-2.5 py-1 text-[11px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/35 ${
                        active
                          ? "border-primary/50 bg-primary-soft font-medium text-primary-ink"
                          : "border-border bg-surface text-muted hover:bg-accent hover:text-foreground"
                      }`}
                    >
                      {preset.name}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="grid gap-3">
              <label className="grid min-w-0 gap-1 text-muted">
                <span>名称</span>
                <input
                  className={INPUT_CLS}
                  placeholder="例如 OpenAI / DeepSeek"
                  value={form.label ?? ""}
                  onChange={(e) => updateForm({ label: e.target.value })}
                />
              </label>

              <label className="grid min-w-0 gap-1 text-muted">
                <span>Base URL</span>
                <input
                  className={`${INPUT_CLS} font-mono`}
                  placeholder="https://api.openai.com/v1"
                  value={form.baseUrl}
                  onChange={(e) => updateForm({ baseUrl: e.target.value })}
                />
              </label>

              <div className="grid min-w-0 gap-1 text-muted">
                <div className="flex items-center justify-between">
                  <label htmlFor={apiKeyInputId}>API Key</label>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded border-0 bg-transparent px-1 py-0.5 text-[11px] text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-primary/35"
                    onClick={() => setShowKey((v) => !v)}
                  >
                    {showKey ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                    {showKey ? "隐藏" : "显示"}
                  </button>
                </div>
                <input
                  id={apiKeyInputId}
                  type={showKey ? "text" : "password"}
                  className={`${INPUT_CLS} font-mono`}
                  placeholder="sk-..."
                  value={form.apiKey}
                  onChange={(e) => updateForm({ apiKey: e.target.value })}
                />
              </div>

              <div className="grid gap-2.5 rounded-lg border border-border bg-surface/60 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">模型</span>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-7 px-2.5 text-[11px]"
                    disabled={fetching}
                    onClick={() => void pullModels(false)}
                  >
                    {fetching ? "拉取中…" : "拉取 /models"}
                  </Button>
                </div>

                {fetchErr && (
                  <div className="rounded bg-danger-soft px-2 py-1 text-[11px] text-danger">{fetchErr}</div>
                )}

                {fetchedModels && (
                  <div className="grid gap-2 rounded-md border border-border bg-background p-2">
                    <div className="flex items-center justify-between gap-2">
                      <input
                        aria-label="筛选上游模型"
                        placeholder={`搜索 ${fetchedModels.length} 个模型…`}
                        className={`${COMPACT_INPUT_CLS} flex-1 text-xs`}
                        value={modelFilter}
                        onChange={(e) => setModelFilter(e.target.value)}
                      />
                      <span className="shrink-0 text-[11px] text-muted">勾选加入</span>
                    </div>
                    <div className="max-h-40 divide-y divide-border/60 overflow-auto">
                      {filteredUpstream.map((item) => {
                        const checked = form.models.some((m) => m.id === item.id);
                        return (
                          <label key={item.id} className="flex cursor-pointer items-center gap-2 px-1 py-1.5 hover:bg-accent">
                            <input type="checkbox" checked={checked} onChange={() => toggleModel(item.id)} />
                            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">{item.id}</span>
                            {item.ownedBy && <span className="text-[10px] text-muted">{item.ownedBy}</span>}
                          </label>
                        );
                      })}
                      {filteredUpstream.length === 0 && <div className="p-2 text-[11px] text-muted">无匹配模型</div>}
                    </div>
                  </div>
                )}

                <div className="flex gap-1.5">
                  <input
                    aria-label="手动添加模型 ID"
                    placeholder={`手动输入模型 ID（如 ${inCreateMode ? activePreset.modelPlaceholder : "gpt-6.3"}）`}
                    className={`${COMPACT_INPUT_CLS} flex-1 font-mono text-xs`}
                    value={manualModel}
                    onChange={(e) => setManualModelValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addManualModel();
                      }
                    }}
                  />
                  <Button type="button" variant="outline" className="h-7 px-2.5 text-[11px]" onClick={addManualModel}>
                    添加
                  </Button>
                </div>

                {form.models.length > 0 && (
                  <div className="grid gap-1.5">
                    {form.models.map((m) => {
                      const isDefault =
                        !inCreateMode && defaultModel?.providerId === current?.id && defaultModel?.modelId === m.id;
                      const isOpen = expandedModel === m.id;
                      return (
                        <div key={m.id} className="rounded-md border border-border bg-background px-2.5 py-1.5">
                          <div className="flex items-center gap-2">
                            <span className="min-w-0 flex-1 truncate font-mono text-[11px] font-medium text-foreground">
                              {m.id}
                            </span>
                            {!inCreateMode &&
                              (isDefault ? (
                                <span className="rounded bg-primary-soft px-1.5 py-0.5 text-[10px] font-medium text-primary-ink">
                                  默认
                                </span>
                              ) : (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  className="h-6 px-1.5 text-[10px]"
                                  onClick={() => onSetDefaultModel({ providerId: current!.id, modelId: m.id })}
                                >
                                  设为默认
                                </Button>
                              ))}
                            <Button
                              type="button"
                              variant="ghost"
                              className="h-6 px-1.5 text-[10px]"
                              onClick={() => setExpandedModel(isOpen ? null : m.id)}
                            >
                              {isOpen ? "收起" : "参数"}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              className="h-6 px-1.5 text-[10px] text-danger"
                              onClick={() =>
                                updateForm({ models: form.models.filter((item) => item.id !== m.id) })
                              }
                            >
                              移除
                            </Button>
                          </div>
                          {isOpen && (
                            <div className="mt-2 grid grid-cols-3 gap-2 border-t border-border/60 pt-2 max-[560px]:grid-cols-1">
                              <label className="grid gap-1 text-[10px] text-muted">
                                <span>推理强度</span>
                                <select
                                  className={`${COMPACT_INPUT_CLS} bg-surface text-[11px]`}
                                  value={m.reasoning ?? ""}
                                  onChange={(e) =>
                                    updateModelItem(m.id, {
                                      reasoning: e.target.value ? (e.target.value as Reasoning) : undefined,
                                    })
                                  }
                                >
                                  <option value="">继承网关</option>
                                  {(["minimal", "low", "medium", "high", "xhigh"] as const).map((r) => (
                                    <option key={r} value={r}>
                                      {r}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="grid gap-1 text-[10px] text-muted">
                                <span>Context Window</span>
                                <input
                                  type="number"
                                  placeholder={String(form.contextWindow)}
                                  className={`${COMPACT_INPUT_CLS} bg-surface font-mono text-[11px]`}
                                  value={m.contextWindow ?? ""}
                                  onChange={(e) =>
                                    updateModelItem(m.id, {
                                      contextWindow: e.target.value ? Number(e.target.value) : undefined,
                                    })
                                  }
                                />
                              </label>
                              <label className="grid gap-1 text-[10px] text-muted">
                                <span>Max Tokens</span>
                                <input
                                  type="number"
                                  placeholder={String(form.maxTokens)}
                                  className={`${COMPACT_INPUT_CLS} bg-surface font-mono text-[11px]`}
                                  value={m.maxTokens ?? ""}
                                  onChange={(e) =>
                                    updateModelItem(m.id, {
                                      maxTokens: e.target.value ? Number(e.target.value) : undefined,
                                    })
                                  }
                                />
                              </label>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="border-t border-border/70 pt-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] text-muted">生图模型（可选）</span>
                    {form.image ? (
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-6 px-2 text-[11px] text-danger"
                        onClick={() => updateForm({ image: undefined })}
                      >
                        清除
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-6 px-2 text-[11px] text-primary"
                        onClick={() =>
                          updateForm({
                            image: createDefaultImageConfig("openai-images"),
                          })
                        }
                      >
                        + 添加生图模型
                      </Button>
                    )}
                  </div>
                  {form.image && (
                    <div className="mt-2 grid grid-cols-2 gap-2 max-[600px]:grid-cols-1">
                      <label className="grid gap-1 text-[11px] text-muted">
                        <span>生图协议</span>
                        <select
                          className={COMPACT_INPUT_CLS}
                          value={form.image.api}
                          onChange={(e) =>
                            updateForm({
                              image: switchImageConfigApi(form.image!, e.target.value as ImageProviderApi),
                            })
                          }
                        >
                          <option value="gemini-interactions">{IMAGE_API_DEFAULTS["gemini-interactions"].label}</option>
                          <option value="openai-images">{IMAGE_API_DEFAULTS["openai-images"].label}</option>
                          <option value="gemini-native">{IMAGE_API_DEFAULTS["gemini-native"].label}</option>
                        </select>
                      </label>
                      <label className="grid gap-1 text-[11px] text-muted">
                        <span>生图模型 ID</span>
                        <input
                          placeholder={IMAGE_API_DEFAULTS[form.image.api].modelPlaceholder}
                          className={`${COMPACT_INPUT_CLS} font-mono`}
                          value={form.image.model}
                          onChange={(e) =>
                            updateForm({
                              image: { ...form.image!, model: e.target.value },
                            })
                          }
                        />
                      </label>
                      <label className="grid gap-1 text-[11px] text-muted">
                        <span>独立 Base URL（留空继承）</span>
                        <input
                          className={`${COMPACT_INPUT_CLS} font-mono`}
                          value={form.image.baseUrl ?? ""}
                          onChange={(e) =>
                            updateForm({
                              image: { ...form.image!, baseUrl: e.target.value || undefined },
                            })
                          }
                        />
                      </label>
                      <label className="grid gap-1 text-[11px] text-muted">
                        <span>独立 API Key（留空继承）</span>
                        <input
                          type={showKey ? "text" : "password"}
                          className={`${COMPACT_INPUT_CLS} font-mono`}
                          value={form.image.apiKey ?? ""}
                          onChange={(e) =>
                            updateForm({
                              image: { ...form.image!, apiKey: e.target.value || undefined },
                            })
                          }
                        />
                      </label>
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="rounded-lg border border-border bg-surface/40">
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs text-muted outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/35"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  {advancedOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  高级选项
                </span>
                <span className="font-mono text-[10.5px] text-subtle">{form.api}</span>
              </button>

              {advancedOpen && (
                <div className="grid gap-3 border-t border-border/70 p-3">
                  <div className="grid grid-cols-2 gap-2.5 max-[600px]:grid-cols-1">
                    <label className="grid min-w-0 gap-1 text-muted">
                      <span>协议格式</span>
                      <select
                        className={INPUT_CLS}
                        value={form.api}
                        onChange={(e) => updateForm({ api: e.target.value as ProviderApi })}
                      >
                        <option value="openai-responses">openai-responses</option>
                        <option value="openai-completions">openai-completions</option>
                      </select>
                    </label>
                    <label className="grid min-w-0 gap-1 text-muted">
                      <span>默认推理强度</span>
                      <select
                        className={INPUT_CLS}
                        value={form.reasoning}
                        onChange={(e) => updateForm({ reasoning: e.target.value as Reasoning })}
                      >
                        {(["minimal", "low", "medium", "high", "xhigh"] as const).map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="grid min-w-0 gap-1 text-muted">
                      <span>Context Window</span>
                      <input
                        type="number"
                        min={1024}
                        className={`${INPUT_CLS} font-mono`}
                        value={form.contextWindow}
                        onChange={(e) => updateForm({ contextWindow: Number(e.target.value) || 128000 })}
                      />
                    </label>
                    <label className="grid min-w-0 gap-1 text-muted">
                      <span>Max Tokens</span>
                      <input
                        type="number"
                        min={256}
                        className={`${INPUT_CLS} font-mono`}
                        value={form.maxTokens}
                        onChange={(e) => updateForm({ maxTokens: Number(e.target.value) || 16384 })}
                      />
                    </label>
                  </div>

                  <KeyValueEditor
                    title="自定义 Headers"
                    entries={form.headers}
                    onChange={(headers) => updateForm({ headers })}
                  />
                </div>
              )}
            </div>

            <div className="grid gap-2 border-t border-border pt-3" data-testid="provider-form-footer">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="h-8 gap-1.5 px-3 text-xs"
                  disabled={fetching}
                  onClick={() => void pullModels(true)}
                >
                  <PlugZap className="h-3.5 w-3.5" />
                  {fetching ? "测试中…" : "测试连通性"}
                </Button>

                <div className="flex items-center gap-2">
                  {inCreateMode ? (
                    <>
                      {ids.length > 0 && (
                        <Button
                          type="button"
                          variant="ghost"
                          className="h-8 px-3 text-xs"
                          disabled={saving}
                          onClick={() => {
                            onChangeCreateDraft(createInitialProviderDraft("openai"));
                            onSetCreating(false);
                            resetTransientState();
                          }}
                        >
                          取消
                        </Button>
                      )}
                      <Button
                        type="button"
                        className="h-8 px-3.5 text-xs"
                        disabled={saving}
                        onClick={() => void handleCreateSubmit()}
                      >
                        {saving ? "保存中…" : "创建并保存"}
                      </Button>
                    </>
                  ) : (
                    current &&
                    Object.hasOwn(userProviders, current.id) && (
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-8 px-3 text-xs text-danger"
                        onClick={() => {
                          onDeleteProvider(current.id);
                          resetTransientState();
                        }}
                      >
                        {current.source === "override" ? "恢复系统预设" : "删除"}
                      </Button>
                    )
                  )}
                </div>
              </div>

              {feedback && (
                <div
                  ref={feedbackRef}
                  role={feedback.ok ? "status" : "alert"}
                  className={`flex items-start gap-1.5 rounded-lg px-3 py-2 text-[11px] break-words ${
                    feedback.ok ? "bg-success-soft text-success" : "bg-danger-soft text-danger"
                  }`}
                >
                  {feedback.ok ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1">{feedback.message}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
