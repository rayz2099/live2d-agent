import { useEffect, useRef, useState, type ReactNode } from "react";
import { dialogClass, FormField } from "../../shared/ui/editor";
import { Button } from "../../shared/ui/button";
import { useAuthSettings } from "../auth/login-gate";
import { ModelPicker } from "../settings/model-picker";
import { createProject, post, renameProject, type Asset, type ModelRef, type ProjectAction, type ProjectSummary } from "./model";

/** 原生模态保留焦点约束与 Esc 行为，不引入全局弹窗状态平台。 */
function Modal({ title, children, close }: { title: string; children: ReactNode; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = "library-dialog-title";
  useEffect(() => {
    const el = ref.current!;
    // 输入框不使用 React 的自动聚焦，避免在记录触发按钮前抢走焦点。
    const trigger = document.activeElement;
    el.showModal();
    return () => {
      el.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  return <dialog ref={ref} className={dialogClass} aria-labelledby={id} onCancel={close}>
    <h3 id={id} className="px-5 pt-5">{title}</h3>{children}
  </dialog>;
}

/** 本机路径登记不等同于上传，操作失败时保留路径供用户修正。 */
export function FolderDialog({ close, registered }: { close(): void; registered(count: number): Promise<void> }) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <Modal title="打开本机文件夹" close={close}><form onSubmit={async ev => {
    ev.preventDefault(); if (busy) return; setBusy(true); setError("");
    try {
      const assets = await post<Asset[]>("/api/library/folders", { path: path.trim() });
      await registered(assets.length); close();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }}>
    <p>读取运行此工作台的机器上的文件夹，不上传、不修改原文件。目录中有多个模型时会全部列出供你选择。</p>
    <FormField><span>文件夹绝对路径</span><input required value={path} onChange={ev => setPath(ev.target.value)} placeholder="/Users/…/model" autoComplete="off" /></FormField>
    {error && <p className="rounded-md bg-danger-soft p-2 !text-danger" role="alert">{error}</p>}
    <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={close}>取消</Button><Button disabled={busy}>读取文件夹</Button></div>
  </form></Modal>;
}

/** 创建必须显式确认，浏览素材本身不会建立项目或聊天身份。 */
export function ProjectDialog({ action, initialName, close }: { action: ProjectAction; initialName: string; close(): void }) {
  const authSettings = useAuthSettings();
  const hasModels = Boolean(authSettings?.settingsView?.effective.availableModels.length);
  const inputMode = action.type === "asset" && action.mode === "input";
  const initialEngine = action.type === "asset" && action.engine ? action.engine : "live2d-editor";
  const [name, setName] = useState(initialName);
  const [engine, setEngine] = useState<"live2d-editor" | "spine-editor">(initialEngine);
  const [modelRef, setModelRef] = useState<ModelRef | null>(() => authSettings?.settingsView?.effective.defaultModel ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    // 关闭弹窗并不撤销服务端创建，只让迟到响应失去导航和状态更新的资格。
    return () => { active.current = false; };
  }, []);
  const copy = action.type === "copy-project" || (action.type === "asset" && action.mode === "copy");
  return <Modal title={copy ? "复制项目" : "从素材新建项目"} close={close}><form onSubmit={async ev => {
    ev.preventDefault(); if (busy || !name.trim()) return; setBusy(true); setError("");
    try {
      const nextAction: ProjectAction = inputMode ? { ...action, engine } : action;
      const trimmedName = name.trim();
      const project = await createProject(nextAction, trimmedName, !copy ? modelRef : undefined);
      if (active.current) location.href = `/projects/${project.id}`;
    } catch (err) {
      if (active.current) { setError((err as Error).message); setBusy(false); }
    }
  }}>
    <FormField><span>项目名称</span><input required maxLength={120} value={name} onChange={ev => setName(ev.target.value)} /></FormField>
    {inputMode && (
      <FormField>
        <span>建模引擎</span>
        <select
          aria-label="建模引擎"
          className="h-9 rounded-md border border-border-strong bg-surface px-2.5 text-foreground"
          value={engine}
          disabled={busy}
          onChange={ev => setEngine(ev.target.value as "live2d-editor" | "spine-editor")}
        >
          <option value="live2d-editor">Live2D 交互编辑器（Cubism 5.3）</option>
          <option value="spine-editor">骨骼编辑器 (Spine 4.2)</option>
        </select>
      </FormField>
    )}
    {!copy && hasModels && (
      <FormField>
        <span>对话模型</span>
        <ModelPicker value={modelRef} onChange={setModelRef} disabled={busy} />
      </FormField>
    )}
    <p>{copy ? "已有制作状态会复制到新项目；原工程保持不变，新项目从新的对话开始。" : "仅复制所选 PSD。预览的参考成品不会自动加入对话上下文。"}</p>
    {error && <p className="rounded-md bg-danger-soft p-2 !text-danger" role="alert">{error}</p>}
    <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={close}>取消</Button><Button disabled={busy}>创建并打开</Button></div>
  </form></Modal>;
}

/** 重命名仅更新项目展示标题；弹窗关闭后丢弃迟到响应，防止污染后续界面状态。 */
export function RenameProjectDialog({
  project,
  close,
  renamed,
}: {
  project: ProjectSummary;
  close(): void;
  renamed(project: ProjectSummary): Promise<void> | void;
}) {
  const [name, setName] = useState(project.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    // 关闭弹窗并不撤销已发出的 PATCH，只阻断迟到响应写回已卸载组件。
    return () => { active.current = false; };
  }, []);

  return (
    <Modal title="重命名项目" close={close}>
      <form
        onSubmit={async (ev) => {
          ev.preventDefault();
          if (busy) return;
          const trimmed = name.trim();
          if (!trimmed || trimmed.length > 120) {
            setError("请输入 1~120 字的项目名称");
            return;
          }
          setBusy(true);
          setError("");
          try {
            const res = await renameProject(project.id, trimmed);
            if (active.current) {
              await renamed(res.project);
              close();
            }
          } catch (err) {
            if (active.current) {
              const msg = err instanceof Error ? err.message : String(err);
              setError(msg);
              setBusy(false);
            }
          }
        }}
      >
        <FormField>
          <span>项目名称</span>
          <input
            required
            maxLength={120}
            value={name}
            disabled={busy}
            onChange={(ev) => setName(ev.target.value)}
          />
        </FormField>
        <p>仅更新项目展示名称，保留原会话目录与全部制作进度。</p>
        {error && (
          <p className="rounded-md bg-danger-soft p-2 !text-danger" role="alert">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button disabled={busy}>{busy ? "保存中…" : "保存名称"}</Button>
        </div>
      </form>
    </Modal>
  );
}

/** 移入回收站前二次确认，避免画师在右键菜单中误点触发列表移除。 */
export function TrashProjectDialog({
  project,
  close,
  confirm,
}: {
  project: ProjectSummary;
  close(): void;
  confirm(project: ProjectSummary): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  return (
    <Modal title="移入回收站" close={close}>
      <div className="flex flex-col gap-4 px-5 pt-3 pb-5 text-xs leading-relaxed text-muted">
        <p className="m-0 text-foreground">
          确定将「<b>{project.name}</b>」移入回收站吗？
        </p>
        <p className="m-0">移入回收站不会删除工程文件，可在回收站页签随时恢复。</p>
        {error && (
          <p className="m-0 rounded-md bg-danger-soft p-2 !text-danger" role="alert">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            type="button"
            className="bg-danger text-white hover:bg-danger/90"
            disabled={busy}
            onClick={async () => {
              if (busy) return;
              setBusy(true);
              setError("");
              try {
                await confirm(project);
                if (active.current) close();
              } catch (err) {
                if (active.current) {
                  setError(err instanceof Error ? err.message : String(err));
                  setBusy(false);
                }
              }
            }}
          >
            {busy ? "处理中…" : "确认移入回收站"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
