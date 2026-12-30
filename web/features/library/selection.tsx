import { useEffect, useState, type ReactNode } from "react";
import { Button } from "../../shared/ui/button";
import { Inspector } from "../inspector";
import { api, kindName, time, type Asset, type Selection, type ProjectAction, type ProjectSummary } from "./model";

/** 空选择、缺少快照和导出结果共享说明层级，不把占位说明混入播放器宿主。 */
function PreviewMessage({ children }: { children: ReactNode }) {
  return (
    <div className="m-auto max-w-[560px] px-6 py-10 text-center leading-[1.9] text-muted [&_b]:block [&_b]:text-[17px] [&_b]:font-medium [&_b]:text-foreground [&_small]:mt-5 [&_small]:block">
      {children}
    </div>
  );
}

/** 检查器与普通详情共用显式制作动作，隐藏重复详情栏不能让原有入口消失；.spine 原工程不可直接复制，需经对应 PSD 起步。 */
export function AssetActions({
  asset,
  assets,
  create,
}: {
  asset: Asset;
  assets?: Asset[];
  create(action: ProjectAction, name: string): void;
}) {
  const defaultEngine = asset.defaultEngine;
  const isSpineSource = asset.sourceFormat === "spine" || /\.spine$/i.test(asset.editableEntry ?? "");
  const canCopyEditable = Boolean(asset.editableEntry) && !isSpineSource;
  const matchedPsd = asset.relatedPsdId && assets
    ? assets.find((item) => item.id === asset.relatedPsdId && item.kind === "psd")
    : undefined;
  const isSpineAsset = asset.kind === "spine" || asset.defaultEngine === "spine-editor";
  const showRelatedSpine = Boolean(asset.relatedPsdId) && isSpineAsset && (!assets || Boolean(matchedPsd));
  const targetPsdId = matchedPsd?.id ?? asset.relatedPsdId;
  const targetPsdName = matchedPsd?.name ?? asset.name;

  return (
    <>
      {asset.kind === "psd" && (
        <Button
          onClick={() => {
            const action: ProjectAction = defaultEngine
              ? { type: "asset", assetId: asset.id, mode: "input", engine: defaultEngine }
              : { type: "asset", assetId: asset.id, mode: "input" };
            create(action, asset.name);
          }}
        >
          用素材新建
        </Button>
      )}
      {showRelatedSpine && targetPsdId && (
        <Button
          onClick={() => {
            const action: ProjectAction = {
              type: "asset",
              assetId: targetPsdId,
              mode: "input",
              engine: "spine-editor",
            };
            create(action, targetPsdName);
          }}
        >
          用对应 PSD 新建 Spine 工程
        </Button>
      )}
      {canCopyEditable && (
        <Button variant="outline" onClick={() => create({ type: "asset", assetId: asset.id, mode: "copy" }, `${asset.name} 副本`)}>
          复制工程
        </Button>
      )}
    </>
  );
}

/** 明细只表达选中对象，不把运行包伪装成可编辑工程。 */
export function SelectionDetails({
  selected,
  assets,
  create,
  exports,
  onRename,
  onTrash,
  onRestore,
  macDesktop = false,
}: {
  selected: Selection | null;
  assets?: Asset[];
  create(action: ProjectAction, name: string): void;
  exports(): void;
  onRename?(project: ProjectSummary): void;
  onTrash?(project: Selection & { type: "project" }): Promise<void>;
  onRestore?(project: Selection & { type: "project" }): Promise<void>;
  macDesktop?: boolean;
}) {
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [busy, setBusy] = useState(false);
  const selectedId = selected?.type === "project" ? selected.value.id : null;
  useEffect(() => {
    setConfirmTrash(false);
    setBusy(false);
  }, [selectedId]);

  let rows: (readonly [string, string])[] = [];
  const isSpineEditor = selected?.type === "project" && selected.value.engine === "spine-editor";
  if (selected?.type === "asset") {
    const a = selected.value;
    const entryLabel = a.editableEntry || a.entry;
    rows = [
      ["格式", kindName(a.kind)],
      ["来源文件夹", a.folder],
      ["入口", entryLabel],
      ["版本", a.version || (a.compiledPreview ? "源工程自动编译预览（Cubism Runtime）" : "由运行包读取")],
      ["可编辑工程", a.editableEntry || "未关联，仅可预览"],
    ];
    if (a.companionFiles?.length) {
      const label = a.kind === "spine" ? "伴随文件" : "关联动画";
      rows.push([label, a.companionFiles.join(", ")]);
    }
  } else if (selected?.type === "project") {
    const p = selected.value;
    rows = [
      ["引擎", p.engine === "spine-editor" ? "骨骼编辑器 (Spine 4.2)" : "Live2D 交互编辑器（Cubism 5.3）"],
      ["输入", p.psdName],
      ["创建时间", time(p.createdAt)],
      ["最近打开", time(p.lastOpenedAt)],
      ["工作状态保存", time(p.savedAt)],
      ["最后导出", time(p.lastExportAt)],
    ];
    if (selected.trashed && p.trashedAt) rows.push(["移入回收站", time(p.trashedAt)]);
  }
  const isTrashed = selected?.type === "project" && Boolean(selected.trashed);

  return (
    <aside
      className={`flex flex-col overflow-auto border-l border-border/85 bg-background px-4 ${
        macDesktop ? "pt-0 pb-5" : "py-5"
      } max-[1100px]:col-span-full max-[1100px]:max-h-[220px] max-[1100px]:flex-row max-[1100px]:items-start max-[1100px]:gap-5 max-[1100px]:border-t max-[1100px]:border-l-0 max-[1100px]:py-3.5 max-[700px]:flex-col max-[700px]:max-h-none`}
    >
      {/* macOS 桌面通顶模式下延续顶部 38px 无边框透明拖拽带，确保窗口右上角同样可直接拖动。 */}
      {macDesktop && <div className="-mx-4 h-[38px] shrink-0 desktop-titlebar-drag max-[1100px]:hidden" aria-hidden="true" />}
      <div className="mb-4 flex items-center justify-between gap-2 max-[1100px]:hidden">
        <h2 className="m-0 text-[12px] font-semibold tracking-[0.02em] text-foreground">当前选择</h2>
        {selected?.type === "project" && (
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
              isSpineEditor
                ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
            }`}
          >
            {isSpineEditor ? "骨骼编辑器" : "Live2D 编辑器"}
          </span>
        )}
      </div>
      {!selected ? (
        <div className="rounded-xl border border-dashed border-border-strong/80 bg-surface/60 px-4 py-6 text-center max-[1100px]:flex-1 max-[1100px]:py-4">
          <div className="mx-auto mb-2.5 flex size-9 items-center justify-center rounded-lg bg-secondary/80 text-muted">
            <svg className="size-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" aria-hidden="true">
              <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
              <path d="M5.5 6.2h5M5.5 9.2h3.2" strokeLinecap="round" />
            </svg>
          </div>
          <div className="text-xs font-semibold text-foreground">尚未选择</div>
          <p className="mt-1.5 mb-0 text-[11.5px] leading-[1.65] text-muted">
            从左侧选择最近项目或示例资源，在这里查看属性详情与快捷操作。
          </p>
        </div>
      ) : (
        <dl className="m-0 divide-y divide-border/60 rounded-xl border border-border/80 bg-surface/55 px-3.5 py-1 max-[1100px]:grid max-[1100px]:flex-1 max-[1100px]:grid-cols-2 max-[1100px]:gap-x-4 max-[1100px]:divide-y-0 max-[1100px]:py-2">
          {rows.map(([key, value]) => (
            <div key={key} className="py-2.5 max-[1100px]:py-1">
              <dt className="text-[11px] font-medium text-muted">{key}</dt>
              <dd className="m-0 mt-0.5 text-xs leading-[1.5] text-foreground [overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {selected && (
        <div className="mt-4 flex flex-col gap-2 [&_small]:leading-[1.7] [&_small]:text-muted max-[1100px]:mt-0 max-[1100px]:min-w-44 max-[700px]:mt-4">
          {selected.type === "project" && !isTrashed && (
            <>
              <Button asChild className="h-8.5">
                <a href={`/projects/${selected.value.id}`}>打开项目</a>
              </Button>
              <Button variant="outline" className="h-8" onClick={exports}>
                查看最后导出
              </Button>
              <div className={`grid gap-2 ${onRename ? "grid-cols-2" : "grid-cols-1"}`}>
                <Button
                  variant="outline"
                  className="h-8"
                  onClick={() => create({ type: "copy-project", id: selected.value.id }, `${selected.value.name} 副本`)}
                >
                  复制项目
                </Button>
                {onRename && (
                  <Button variant="outline" className="h-8" onClick={() => onRename(selected.value)}>
                    重命名
                  </Button>
                )}
              </div>
              {onTrash &&
                (!confirmTrash ? (
                  <Button
                    variant="ghost"
                    className="mt-0.5 h-8 text-danger hover:bg-danger-soft hover:text-danger"
                    onClick={() => setConfirmTrash(true)}
                  >
                    移入回收站
                  </Button>
                ) : (
                  <div className="mt-1 rounded-lg border border-danger/30 bg-danger-soft/60 p-3 text-xs">
                    <div className="mb-2.5 leading-relaxed text-foreground">移入回收站不会删除工程文件，可随时恢复。</div>
                    <div className="flex justify-end gap-1.5">
                      <Button
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        disabled={busy}
                        onClick={() => setConfirmTrash(false)}
                      >
                        取消
                      </Button>
                      <Button
                        className="h-7 bg-danger px-2.5 text-xs text-white hover:bg-danger/90"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await onTrash(selected);
                            setConfirmTrash(false);
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        {busy ? "处理中…" : "确认移入回收站"}
                      </Button>
                    </div>
                  </div>
                ))}
            </>
          )}
          {selected.type === "project" && isTrashed && (
            <>
              {onRestore && (
                <Button
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await onRestore(selected);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {busy ? "恢复中…" : "恢复项目"}
                </Button>
              )}
              <small>项目当前在回收站中，恢复后即可重新打开编辑。</small>
            </>
          )}
          {selected.type === "asset" && (
            <>
              <AssetActions asset={selected.value} assets={assets} create={create} />
              {selected.value.kind !== "psd" && !selected.value.editableEntry && (
                <small>
                  {selected.value.kind === "spine"
                    ? "当前只关联 Spine 运行包，可预览骨骼与动作，或从新建弹窗导入制作动作。"
                    : "当前只关联运行包。要继续编辑，请提供对应 CMO3 或可移植工程。"}
                </small>
              )}
              {selected.value.kind === "spine" && (selected.value.sourceFormat === "spine" || /\.spine$/i.test(selected.value.editableEntry ?? "")) && (
                <small>已关联 .spine 原工程（仅供登记对照与预览参考；从零建模请使用对应分层 PSD 新建 Spine 工程）。</small>
              )}
            </>
          )}
        </div>
      )}
      <section className="mt-auto pt-5 max-[1100px]:hidden">
        <div className="rounded-xl border border-border/65 bg-surface/45 px-3.5 py-3 text-[11px] leading-[1.7] text-muted">
          <h3 className="m-0 text-[11.5px] font-medium text-foreground/90">预览与制作分开</h3>
          <p className="mt-1.5 mb-0">参考只在这里浏览，不默认进入对话上下文。用素材新建从 PSD 开始；复制工程保留已有制作状态。</p>
          <p className="mt-1.5 mb-0">只有运行包时可以预览，但不等于拥有可继续编辑的工程。</p>
        </div>
      </section>
    </aside>
  );
}

interface ExportSummaryRes {
  assets?: string[];
  exportedAt: string | null;
  downloadUrl?: string;
  fileName?: string;
  outputDir?: string;
  files?: Array<{ path: string; bytes: number }>;
}

/** 导出请求随选中项目一起卸载，迟到响应不能覆盖当前资源预览。 */
function ExportPreview({ id, select }: { id: string; select(asset: Asset): void }) {
  const [record, setRecord] = useState<{
    assets: Asset[];
    exportedAt: string | null;
    downloadUrl?: string;
    fileName?: string;
    outputDir?: string;
    fileCount: number;
  } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const ctrl = new AbortController();
    const options = { signal: ctrl.signal };
    const load = async () => {
      const data = await api<ExportSummaryRes>(`/api/projects/${id}/exports`, options);
      const assetIds = Array.isArray(data.assets) ? data.assets : [];
      const assets = await Promise.all(assetIds.map((key) => api<Asset>(`/api/library/assets/${key}`, options)));
      if (!ctrl.signal.aborted) {
        setRecord({
          assets,
          exportedAt: data.exportedAt,
          downloadUrl: data.downloadUrl,
          fileName: data.fileName,
          outputDir: data.outputDir,
          fileCount: Array.isArray(data.files) ? data.files.length : 0,
        });
      }
    };
    void load().catch((err) => {
      if (!ctrl.signal.aborted) setError(err.message);
    });
    return () => ctrl.abort();
  }, [id]);

  return (
    <PreviewMessage>
      {error ? (
        <p role="alert">{error}</p>
      ) : !record ? (
        "正在读取导出记录…"
      ) : record.assets.length ? (
        <>
          <b>选择最后一次导出的运行包</b>
          <p>导出时间：{time(record.exportedAt)}</p>
          <div className="mt-3 flex flex-wrap justify-center gap-2">
            {record.assets.map((asset) => (
              <Button key={asset.id} variant="outline" onClick={() => select(asset)}>
                {kindName(asset.kind)} / {asset.name}
              </Button>
            ))}
            {record.downloadUrl && (
              <Button asChild>
                <a href={record.downloadUrl} download={record.fileName}>
                  ⬇ 下载导出包
                </a>
              </Button>
            )}
          </div>
        </>
      ) : record.downloadUrl && record.exportedAt ? (
        <>
          <b>最近一次导出交付</b>
          <p>导出时间：{time(record.exportedAt)}</p>
          {record.fileName && <p className="font-mono text-xs text-foreground">{record.fileName}</p>}
          {record.fileCount > 0 && <p className="text-xs">包含 {record.fileCount} 个产物文件</p>}
          <div className="mt-3 flex justify-center">
            <Button asChild>
              <a href={record.downloadUrl} download={record.fileName}>
                ⬇ 下载导出包
              </a>
            </Button>
          </div>
        </>
      ) : (
        "尚未登记导出成品。打开项目导出后，可在这里用官方运行时检查。"
      )}
    </PreviewMessage>
  );
}

/** 工程快照与原生播放器独立呈现，不为了查看快照激活制作进程。 */
export function SelectionPreview({
  selected,
  showExports,
  select,
}: {
  selected: Selection | null;
  showExports: boolean;
  select(asset: Asset): void;
}) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const projectId = selected?.type === "project" ? selected.value.id : null;
  const projectThumb = selected?.type === "project" ? selected.value.thumbnail : false;
  useEffect(() => {
    setThumbFailed(false);
  }, [projectId, projectThumb]);

  if (!selected) {
    return (
      <PreviewMessage>
        <b>打开文件或文件夹，查看原生效果</b>
        <p>
          支持预览 .psd、Live2D（.cmo3 + .can3 / .model3.json）与 Spine 资源。
          <br />
          可从左侧点击「新建项目」或「导入」，或直接拖入文件到此处。
        </p>
        <small>单文件 .cmo3（可选配对 .can3）会由纯 TS 引擎编译为运行时预览；运行包需包含模型与纹理。</small>
      </PreviewMessage>
    );
  }
  if (selected.type === "asset") return <Inspector asset={selected.value} />;
  const project = selected.value;
  if (showExports && !selected.trashed) return <ExportPreview key={project.id} id={project.id} select={select} />;
  const thumbUrl = selected.trashed ? `/api/projects/${project.id}/thumbnail?trash=1` : `/api/projects/${project.id}/thumbnail`;
  const canShowThumb = (project.thumbnail || project.engine === "spine-editor") && !thumbFailed;
  return canShowThumb ? (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6 [&_img]:h-full [&_img]:max-h-[70dvh] [&_img]:w-full [&_img]:rounded-xl [&_img]:object-contain">
      <img src={thumbUrl} alt={`${project.name} 最近编辑快照`} onError={() => setThumbFailed(true)} />
    </div>
  ) : (
    <PreviewMessage>
      <b>该项目还没有工作状态快照</b>
      <p>{selected.trashed ? "恢复项目后即可打开继续编辑。" : "打开项目后查看原画、参数与制作状态。"}</p>
    </PreviewMessage>
  );
}
