import { useEffect, useState } from "react";
import {
  Check,
  Copy,
  Download,
  FolderOpen,
  HardDrive,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  Wifi,
} from "lucide-react";
import { Button } from "../../shared/ui/button";
import {
  setLanShare,
  type DesktopStatusResponse,
  type EnvDepStatus,
  type HealthInfo,
} from "./api";
import {
  copyTextSafe,
  getDesktopBridge,
  type DesktopEnvState,
  type EnvInstallProgress,
} from "./desktop-bridge";

const DEP_ROWS: Array<{ key: string; label: string; optional?: boolean }> = [
  { key: "bun", label: "Bun" },
  { key: "ffmpeg", label: "FFmpeg" },
  { key: "ffprobe", label: "FFprobe" },
  { key: "cubismCore", label: "Cubism Core" },
  { key: "pythonCv", label: "Python CV（可选）", optional: true },
];

function isDepReady(dep: EnvDepStatus | undefined): boolean {
  if (!dep) return false;
  if (typeof dep.available === "boolean") return dep.available;
  if (typeof dep.installed === "boolean") return dep.installed;
  return Boolean(dep.path);
}

/** 环境与数据分区：展示运行环境包清单、一键安装修复、目录入口、局域网共享与 Windows 沙箱引导。 */
export function EnvironmentTab({
  status,
  health,
  loading,
  error,
  onRefresh,
  onLanShareChanged,
}: {
  status: DesktopStatusResponse | null;
  health: HealthInfo | null;
  loading: boolean;
  error: string;
  onRefresh(): void;
  onLanShareChanged(enabled: boolean): void;
}) {
  const bridge = getDesktopBridge();
  const envRef = status?.runtimeEnvRef || bridge?.runtimeEnvRef || health?.runtimeEnvRef || "env-v1";

  const [mirrorUrl, setMirrorUrl] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installProgress, setInstallProgress] = useState<EnvInstallProgress | null>(null);
  const [installError, setInstallError] = useState("");
  const [desktopEnvState, setDesktopEnvState] = useState<DesktopEnvState | null>(null);

  const [lanBusy, setLanBusy] = useState(false);
  const [lanNotice, setLanNotice] = useState("");
  const [lanError, setLanError] = useState("");
  const [restarting, setRestarting] = useState(false);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void bridge
      .getEnvState()
      .then((state) => {
        if (active) setDesktopEnvState(state);
      })
      .catch(() => undefined);
    const unsub = bridge.onEnvInstallProgress((progress) => {
      if (!active) return;
      setInstallProgress(progress);
      if (progress.stage === "done" || progress.stage === "error") {
        setInstalling(false);
      }
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [bridge]);

  async function handleInstallEnvPack() {
    if (!bridge || installing) return;
    setInstalling(true);
    setInstallError("");
    setInstallProgress({ stage: "checking", percent: 0, message: `准备安装环境包 (${envRef})…` });
    try {
      const res = await bridge.installEnvPack({
        mirrorUrl: mirrorUrl.trim() || undefined,
      });
      if (res && res.ok === false) {
        throw new Error(res.error || "环境包安装失败");
      }
      if (res?.state) setDesktopEnvState(res.state);
      setInstallProgress({ stage: "done", percent: 100, message: `环境包 ${envRef} 已就绪` });
      onRefresh();
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstalling(false);
    }
  }

  async function handleToggleLanShare(nextEnabled: boolean) {
    if (lanBusy) return;
    setLanBusy(true);
    setLanError("");
    setLanNotice("");
    try {
      const res = await setLanShare(nextEnabled);
      onLanShareChanged(res.enabled);
      setLanNotice(
        res.message ||
          (res.restartRequired !== false
            ? "局域网共享配置已保存，重启后端后生效。"
            : "局域网共享状态已更新。"),
      );
      onRefresh();
    } catch (err) {
      setLanError(err instanceof Error ? err.message : String(err));
    } finally {
      setLanBusy(false);
    }
  }

  async function handleRestartBackend() {
    if (!bridge || restarting) return;
    setRestarting(true);
    try {
      await bridge.restartBackend();
      onRefresh();
    } catch (err) {
      setLanError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestarting(false);
    }
  }

  async function handleCopy(label: string, text: string) {
    const ok = await copyTextSafe(text);
    if (!ok) return;
    setCopiedPath(label);
    window.setTimeout(() => setCopiedPath((prev) => (prev === label ? null : prev)), 1800);
  }

  const lanEnabled = status?.lanShare ?? health?.lanShare ?? false;
  const dataDir = status?.dataDir || desktopEnvState?.dataDir || "—";
  const runtimeDir = status?.runtimeDir || desktopEnvState?.runtimeDir || "—";
  const showWinSandbox = Boolean(status?.windowsSandbox || bridge?.platform === "win32");

  return (
    <div className="grid gap-3.5 text-xs">
      <section className="rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <HardDrive className="h-4 w-4 shrink-0 text-primary" />
            <h4 className="m-0 text-[13px] font-semibold text-foreground">运行时环境包</h4>
            <code className="rounded-full bg-primary-soft px-2 py-0.5 font-mono text-[10.5px] font-medium text-primary-ink">
              {envRef}
            </code>
          </div>
          <Button
            type="button"
            variant="outline"
            className="h-7 gap-1.5 px-2.5 text-[11px]"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            刷新
          </Button>
        </div>

        {error && (
          <div role="alert" className="mt-3 rounded-lg bg-danger-soft px-3 py-2 text-[11px] text-danger">
            环境状态读取失败：{error}
          </div>
        )}

        <div className="mt-3 grid gap-1.5">
          {DEP_ROWS.map((row) => {
            const dep = status?.env?.[row.key] ?? desktopEnvState?.items?.[row.key];
            const ready = isDepReady(dep);
            const optional = row.optional ?? dep?.optional ?? false;
            return (
              <div
                key={row.key}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-foreground">{row.label}</span>
                    {dep?.version && (
                      <span className="font-mono text-[10.5px] text-muted">{dep.version}</span>
                    )}
                  </div>
                  {dep?.path && (
                    <div className="mt-0.5 truncate font-mono text-[10.5px] text-subtle" title={dep.path}>
                      {dep.path}
                    </div>
                  )}
                </div>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                    ready
                      ? "bg-success-soft text-success"
                      : optional
                        ? "bg-secondary text-muted"
                        : "bg-danger-soft text-danger"
                  }`}
                >
                  {ready ? "已安装" : optional ? "未安装" : "缺失"}
                </span>
              </div>
            );
          })}
        </div>

        {bridge ? (
          <div className="mt-3 grid gap-2 rounded-lg border border-border bg-background p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label="环境包镜像或代理地址"
                placeholder="镜像地址（可选，留空走 GitHub Release）"
                className="h-8 min-w-[200px] flex-1 rounded-md border border-border-strong bg-surface px-2.5 font-mono text-[11px] text-foreground"
                value={mirrorUrl}
                onChange={(e) => setMirrorUrl(e.target.value)}
                disabled={installing}
              />
              <Button
                type="button"
                className="h-8 gap-1.5 px-3 text-xs"
                disabled={installing}
                onClick={() => void handleInstallEnvPack()}
              >
                <Download className="h-3.5 w-3.5" />
                {installing ? "安装中…" : `一键下载/修复环境包（${envRef}）`}
              </Button>
            </div>

            {installProgress && (
              <div className="grid gap-1.5" role="status">
                <div className="flex items-center justify-between text-[11px] text-muted">
                  <span>{installProgress.message || installProgress.stage}</span>
                  {typeof installProgress.percent === "number" && (
                    <span className="font-mono">{Math.round(installProgress.percent)}%</span>
                  )}
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-200"
                    style={{ width: `${Math.max(0, Math.min(100, installProgress.percent ?? 0))}%` }}
                  />
                </div>
              </div>
            )}

            {installError && (
              <div role="alert" className="rounded bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger">
                {installError}
              </div>
            )}
          </div>
        ) : (
          <div className="mt-3 rounded-lg border border-dashed border-border bg-background/60 px-3 py-2 text-[11px] text-muted">
            仅桌面客户端支持一键安装与打开本地目录。
          </div>
        )}
      </section>

      <section className="rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FolderOpen className="h-4 w-4 text-primary" />
            <h4 className="m-0 text-[13px] font-semibold text-foreground">数据目录与运行时路径</h4>
          </div>
          {bridge && (
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                variant="outline"
                className="h-7 gap-1 px-2.5 text-[11px]"
                onClick={() => void bridge.openPath("data")}
              >
                <FolderOpen className="h-3 w-3" />
                打开数据目录
              </Button>
              <Button
                type="button"
                variant="outline"
                className="h-7 gap-1 px-2.5 text-[11px]"
                onClick={() => void bridge.openPath("runtime")}
              >
                <FolderOpen className="h-3 w-3" />
                打开运行时目录
              </Button>
            </div>
          )}
        </div>

        <div className="grid gap-2">
          {[
            { id: "data", label: "数据目录 (dataDir)", value: dataDir },
            { id: "runtime", label: "运行时目录 (runtimeDir)", value: runtimeDir },
          ].map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[10.5px] text-muted">{item.label}</div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-foreground" title={item.value}>
                  {item.value}
                </div>
              </div>
              {item.value !== "—" && (
                <Button
                  type="button"
                  variant="ghost"
                  className="h-7 shrink-0 gap-1 px-2 text-[11px]"
                  onClick={() => void handleCopy(item.id, item.value)}
                >
                  {copiedPath === item.id ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
                  {copiedPath === item.id ? "已复制" : "复制"}
                </Button>
              )}
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Wifi className="h-4 w-4 shrink-0 text-primary" />
            <div>
              <h4 className="m-0 text-[13px] font-semibold text-foreground">局域网共享</h4>
              <p className="mt-0.5 mb-0 text-[11px] text-muted">允许局域网设备访问工作台（默认仅 127.0.0.1）</p>
            </div>
          </div>
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground">
            <input
              type="checkbox"
              aria-label="开启局域网共享"
              checked={lanEnabled}
              disabled={lanBusy}
              onChange={(e) => void handleToggleLanShare(e.target.checked)}
            />
            <span>{lanEnabled ? "已开启" : "仅本机"}</span>
          </label>
        </div>

        {(lanNotice || lanError) && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
            {lanError ? (
              <span role="alert" className="text-[11px] text-danger">
                {lanError}
              </span>
            ) : (
              <span className="text-[11px] text-muted">{lanNotice}</span>
            )}
            {bridge && lanNotice && (
              <Button
                type="button"
                variant="outline"
                className="h-7 gap-1 px-2.5 text-[11px]"
                disabled={restarting}
                onClick={() => void handleRestartBackend()}
              >
                <RotateCw className={`h-3 w-3 ${restarting ? "animate-spin" : ""}`} />
                {restarting ? "正在重启…" : "立即重启后端"}
              </Button>
            )}
          </div>
        )}
      </section>

      {showWinSandbox && (
        <section className="rounded-xl border border-warning/35 bg-warning-soft/70 p-4">
          <div className="flex items-start gap-2.5">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <div className="grid gap-1">
              <div className="font-semibold text-foreground">Windows 拆图沙箱管理员权限引导</div>
              <p className="m-0 text-[11.5px] leading-relaxed text-muted">
                {status?.windowsSandbox?.message ||
                  "Windows 端使用本地拆图隔离沙箱时，首次初始化需要管理员权限完成工作区权限配置；若未授予管理员权限，基础编辑与远程拆图 MCP 仍可正常使用。"}
              </p>
              {status?.windowsSandbox && (
                <div className="mt-1 flex flex-wrap gap-2 text-[11px]">
                  <span className="rounded bg-background/80 px-2 py-0.5 font-mono text-foreground">
                    状态：{status.windowsSandbox.provisioned ? "已就绪" : "待初始化"}
                  </span>
                  {status.windowsSandbox.needsAdminHint && (
                    <span className="rounded bg-background/80 px-2 py-0.5 text-warning">
                      建议以管理员身份运行一次初始化
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
