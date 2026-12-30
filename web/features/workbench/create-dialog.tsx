import { useEffect, useRef, useState, type ReactNode } from "react";
import type { RigStrategyId } from "../../../src/rig-strategy/catalog";
import type { ProjectEngine, ProjectSummary } from "../../../src/session/store";
import { Button } from "../../shared/ui/button";
import { dialogClass, FormField } from "../../shared/ui/editor";
import { useAuthSettings } from "../auth/login-gate";
import type { ModelRef } from "../settings/api";
import { ModelPicker } from "../settings/model-picker";
import { RigStrategyPicker } from "./rig-strategy-selector";

export type CreateEngine = ProjectEngine;

/** 根据目标编辑器给出默认推荐策略；仅在画师未手动调整前随切换更新。 */
function defaultStrategyForCreateEngine(engine: CreateEngine): RigStrategyId {
  return engine === "spine-editor" ? "three-quarter-sd" : "front-25d";
}

const DROPZONE_CLS =
  "flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-[10px] border-[1.5px] border-dashed border-border-strong p-5 text-center text-muted transition-colors hover:border-primary hover:bg-primary-soft";

/** 统一解析上传接口返回的 JSON 错误字段，避免把整段序列化 JSON 原始文本直接暴露给画师。 */
export function parseUploadError(status: number, responseText: string): string {
  const trimmed = responseText.trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
  } catch {
    // 非 JSON 文本保留原始响应内容用于定位网关或代理报错。
  }
  return trimmed;
}

function Dropzone({
  title,
  hint,
  accept,
  multiple,
  ariaLabel,
  onFiles,
  children,
}: {
  title: string;
  hint: string;
  accept: string;
  multiple?: boolean;
  ariaLabel: string;
  onFiles(files: File[]): void;
  children?: ReactNode;
}) {
  return (
    <label
      className={DROPZONE_CLS}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const dropped = Array.from(e.dataTransfer.files ?? []);
        if (dropped.length) onFiles(dropped);
      }}
    >
      <span className="font-medium text-foreground">{title}</span>
      <small className="text-[11px] leading-relaxed text-muted">{hint}</small>
      {children}
      <input
        aria-label={ariaLabel}
        type="file"
        accept={accept}
        multiple={multiple}
        hidden
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (picked.length) onFiles(picked);
        }}
      />
    </label>
  );
}

/** 新建项目弹窗：围绕 live2d-editor 与 spine-editor 双交互式编辑器统一支持 PSD、散图、原画与空白建项。 */
export function CreateDialog({
  initial,
  close,
  opened,
}: {
  initial?: File;
  close(): void;
  opened(meta: ProjectSummary): void;
}) {
  const authSettings = useAuthSettings();
  const hasModels = Boolean(authSettings?.settingsView?.effective.availableModels.length);
  const [file, setFile] = useState<File | undefined>(initial);
  const [name, setName] = useState("");
  const [engine, setEngine] = useState<CreateEngine>("live2d-editor");
  const [editorEmpty, setEditorEmpty] = useState(false);
  const [rigStrategy, setRigStrategy] = useState<RigStrategyId | "">(() => defaultStrategyForCreateEngine("live2d-editor"));
  const [strategyManual, setStrategyManual] = useState(false);
  const [modelRef, setModelRef] = useState<ModelRef | null>(() => authSettings?.settingsView?.effective.defaultModel ?? null);
  const [resources, setResources] = useState<File[]>([]);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => {
      el.close();
      const req = xhr.current;
      xhr.current = null;
      if (req) {
        req.onload = req.onerror = null;
        req.abort();
      }
    };
  }, []);

  function handleEngineChange(next: CreateEngine) {
    setEngine(next);
    setError("");
    if (!strategyManual) {
      setRigStrategy(defaultStrategyForCreateEngine(next));
    }
    if (next === "spine-editor" && !resources.length && initial && /\.(psd|png|jpe?g|webp)$/i.test(initial.name)) {
      setResources([initial]);
    }
  }

  const canSubmit = (() => {
    if (progress !== null) return false;
    if (engine === "live2d-editor") return editorEmpty || Boolean(file) || resources.length > 0;
    return true;
  })();

  function submit() {
    if (progress !== null) return;
    const flatImgRe = /\.(png|jpe?g|webp)$/i;
    if (engine === "live2d-editor") {
      if (!editorEmpty && !file && resources.length === 0) {
        setError("请选择空白工程，或拖入 .psd / .cmo3 / 图片文件");
        return;
      }
      if (!editorEmpty && file && !/\.(psd|cmo3|png|jpe?g|webp)$/i.test(file.name)) {
        setError("仅支持 .psd、.cmo3 或 .png/.jpg/.webp 文件");
        return;
      }
    }
    if (engine === "spine-editor" && resources.length === 1 && !/\.(psd|png|jpe?g|webp)$/i.test(resources[0]!.name)) {
      setError("骨骼编辑器支持 .psd、.png/.jpg/.webp 散图，或留空创建空白工程");
      return;
    }
    if (engine === "spine-editor" && resources.length > 1 && resources.some((item) => !flatImgRe.test(item.name))) {
      setError("骨骼编辑器多文件上传仅支持 .png/.jpg/.webp 散图文件");
      return;
    }

    const form = new FormData();
    form.append("name", name);
    form.append("engine", engine);
    if (engine === "live2d-editor") {
      if (editorEmpty && !file && resources.length === 0) {
        form.append("empty", "true");
      } else if (resources.length > 1) {
        for (const item of resources) form.append("files", item);
      } else if (file) {
        form.append("psd", file);
      } else if (resources[0]) {
        form.append("psd", resources[0]);
      }
    } else {
      for (const item of resources) form.append("files", item);
    }
    if (rigStrategy) form.append("rigStrategy", rigStrategy);
    if (modelRef) {
      form.append("modelProviderId", modelRef.providerId);
      form.append("modelId", modelRef.modelId);
    }

    setError("");
    setProgress(0);
    const req = new XMLHttpRequest();
    xhr.current = req;
    req.open("POST", "/api/sessions");
    req.upload.onprogress = (event) => {
      if (xhr.current === req && event.lengthComputable) {
        setProgress((event.loaded / event.total) * 100);
      }
    };
    req.onload = () => {
      if (xhr.current !== req) return;
      xhr.current = null;
      if (req.status !== 201) {
        setError(`创建失败：${parseUploadError(req.status, req.responseText)}`);
        setProgress(null);
        return;
      }
      try {
        const meta = JSON.parse(req.responseText) as ProjectSummary;
        opened(meta);
        close();
      } catch (err) {
        setError((err as Error).message);
        setProgress(null);
      }
    };
    req.onerror = () => {
      if (xhr.current === req) {
        setError("上传失败：网络错误");
        setProgress(null);
        xhr.current = null;
      }
    };
    req.send(form);
  }

  const totalResMb = (resources.reduce((sum, item) => sum + item.size, 0) / 1048576).toFixed(1);

  return (
    <dialog
      ref={dialog}
      className={`${dialogClass} w-[480px] max-h-[90vh] overflow-auto`}
      aria-labelledby="create-title"
      onCancel={close}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h3 id="create-title">新建项目</h3>
        <FormField>
          <span>名称</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="默认使用文件名" autoFocus />
        </FormField>
        <FormField>
          <span>建模引擎</span>
          <select
            aria-label="建模引擎"
            className="h-9 rounded-md border border-border-strong bg-surface px-2.5 text-foreground"
            value={engine}
            disabled={progress !== null}
            onChange={(e) => handleEngineChange(e.target.value as CreateEngine)}
          >
            <option value="live2d-editor">Live2D 交互编辑器（Cubism 5.3）</option>
            <option value="spine-editor">骨骼编辑器 (Spine 4.2)</option>
          </select>
        </FormField>

        <RigStrategyPicker
          engine={engine}
          value={rigStrategy}
          disabled={progress !== null}
          onChange={(next) => {
            setStrategyManual(true);
            setRigStrategy(next);
          }}
        />
        {hasModels && (
          <FormField>
            <span>对话模型</span>
            <ModelPicker value={modelRef} onChange={setModelRef} disabled={progress !== null} />
          </FormField>
        )}

        {engine === "live2d-editor" ? (
          <div className="grid gap-2">
            <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-2 text-xs text-foreground">
              <input
                type="checkbox"
                checked={editorEmpty}
                onChange={(e) => {
                  setEditorEmpty(e.target.checked);
                  if (e.target.checked) {
                    setFile(undefined);
                    setResources([]);
                    setError("");
                  }
                }}
              />
              <span>创建空白 Live2D 交互工程（从零搭建部件、变形器与参数）</span>
            </label>
            {!editorEmpty && (
              <Dropzone
                title={
                  resources.length > 1
                    ? `已选 ${resources.length} 张图片`
                    : file
                      ? `${file.name}（${(file.size / 1048576).toFixed(1)} MB）`
                      : "选择或拖入 PSD / .cmo3 / 图片"
                }
                hint="支持分层 .psd、.cmo3 或单/多张 .png/.jpg/.webp（单图可进入拆图）"
                accept=".psd,.cmo3,.png,.jpg,.jpeg,.webp"
                multiple
                ariaLabel="Live2D 交互编辑器工程文件"
                onFiles={(files) => {
                  if (files.length > 1) {
                    setFile(undefined);
                    setResources(files);
                  } else {
                    setResources([]);
                    setFile(files[0]);
                  }
                  setError("");
                }}
              />
            )}
          </div>
        ) : (
          <div className="grid gap-2">
            <Dropzone
              title={
                resources.length
                  ? `已选 ${resources.length} 个文件（共 ${totalResMb} MB）`
                  : "可选：拖入分层 PSD / 散图 PNG（留空即建空白工程）"
              }
              hint="支持 .psd（进入拆层与骨骼编辑器）、多张 .png/.jpg/.webp 散图，或直接点击创建空白工程"
              accept=".psd,.png,.jpg,.jpeg,.webp"
              multiple
              ariaLabel="PSD 或 PNG/JPG/WebP 图片（可选）"
              onFiles={(files) => {
                setResources(files);
                setError("");
              }}
            >
              {resources.length > 0 && (
                <div className="mt-1 max-w-full truncate text-[11px] text-primary-ink">
                  {resources
                    .slice(0, 4)
                    .map((item) => item.name)
                    .join("、")}
                  {resources.length > 4 ? ` 等 ${resources.length} 项` : ""}
                </div>
              )}
            </Dropzone>
          </div>
        )}

        {progress !== null && (
          <progress className="h-1.5 w-full accent-primary" max={100} value={progress} aria-label="上传进度" />
        )}
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={close}>
            取消
          </Button>
          <Button disabled={!canSubmit}>上传并导入</Button>
        </div>
      </form>
    </dialog>
  );
}
