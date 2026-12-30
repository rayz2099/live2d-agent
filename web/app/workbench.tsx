import { Component, lazy, StrictMode, Suspense, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { LoginGate } from "../features/auth/login-gate";
import { Live2dEditorWorkbench } from "../features/live2d-editor/Live2dEditorWorkbench";
import type { ProjectEngine, SessionMeta } from "../../src/session/store";

const SpineEditorWorkbench = lazy(() =>
  import("../features/spine-editor/SpineEditorWorkbench").then(m => ({ default: m.SpineEditorWorkbench })),
);

/** 兜底渲染异常，防止画布或编辑器子组件抛错导致整页白屏。 */
class WorkbenchBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <main role="alert" className="flex h-dvh w-screen flex-col items-center justify-center gap-3 bg-surface p-6 text-center text-sm text-foreground">
          <h1 className="text-base font-semibold">工作台加载异常</h1>
          <p className="max-w-lg text-muted">{this.state.error.message}</p>
          <a href="/" className="rounded-md border border-border bg-background px-3 py-1.5 text-xs text-primary-ink no-underline">
            返回项目库
          </a>
        </main>
      );
    }
    return this.props.children;
  }
}

/** 先读取明确引擎身份再装配对应编辑器，仅支持 live2d-editor 与 spine-editor。 */
function EngineWorkbench() {
  const id = /^\/(?:projects|s)\/([\w-]+)\/?$/.exec(location.pathname)?.[1];
  const [engine, setEngine] = useState<ProjectEngine | null>(id ? null : "live2d-editor");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!id) return;
    const ctrl = new AbortController();
    void fetch(`/api/projects/${id}/open`, { method: "POST", signal: ctrl.signal })
      .then(async res => {
        const meta = (await res.json()) as SessionMeta & { error?: string };
        if (!res.ok) throw new Error(meta.error ?? `HTTP ${res.status}`);
        const nextEngine = meta.engine ?? "live2d-editor";
        if (nextEngine !== "live2d-editor" && nextEngine !== "spine-editor") {
          throw new Error(`不支持的项目引擎：${String(nextEngine)}`);
        }
        if (!ctrl.signal.aborted) setEngine(nextEngine);
      })
      .catch(err => {
        if (!ctrl.signal.aborted) setError(err.message);
      });
    return () => ctrl.abort();
  }, [id]);
  // 加载态与错误态居中展示，避免在 macOS hiddenInset 模式下贴近左上角与交通灯重叠。
  if (error) {
    return (
      <main role="alert" className="flex h-dvh w-screen flex-col items-center justify-center gap-3 bg-surface p-6 text-center text-sm text-foreground">
        <p className="m-0 max-w-lg text-danger">{error}</p>
        <a href="/" className="rounded-md border border-border bg-background px-3 py-1.5 text-xs text-primary-ink no-underline">返回首页</a>
      </main>
    );
  }
  if (!id) {
    return (
      <main role="alert" className="flex h-dvh w-screen flex-col items-center justify-center gap-3 bg-surface p-6 text-center text-sm text-foreground">
        <p className="m-0 text-muted">缺少项目 ID</p>
        <a href="/" className="rounded-md border border-border bg-background px-3 py-1.5 text-xs text-primary-ink no-underline">返回首页</a>
      </main>
    );
  }
  if (!engine) {
    return (
      <main role="status" className="flex h-dvh w-screen items-center justify-center bg-surface text-sm text-muted">
        正在读取项目引擎…
      </main>
    );
  }
  if (engine === "spine-editor") {
    return (
      <Suspense fallback={<main role="status" className="flex h-dvh w-screen items-center justify-center bg-surface text-sm text-muted">正在加载骨骼编辑器…</main>}>
        <SpineEditorWorkbench id={id} />
      </Suspense>
    );
  }
  return <Live2dEditorWorkbench id={id} />;
}

const host = document.getElementById("root");
if (!host) throw new Error("工作台挂载节点不存在");
createRoot(host).render(
  <StrictMode>
    <WorkbenchBoundary>
      <LoginGate>
        <EngineWorkbench />
      </LoginGate>
    </WorkbenchBoundary>
  </StrictMode>,
);
