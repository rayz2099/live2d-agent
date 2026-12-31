import { useCallback, useEffect, useRef, useState } from "react";
import { Download, ExternalLink, FolderOpen, Info, RefreshCw } from "lucide-react";
import { Button } from "../../shared/ui/button";
import {
  fetchUpdateCheck,
  type DesktopStatusResponse,
  type HealthInfo,
  type UpdateCheckResponse,
} from "./api";
import {
  getDesktopBridge,
  openExternalSafe,
  type DesktopUpdateProgress,
} from "./desktop-bridge";

const UPDATE_STAGE_LABELS: Record<DesktopUpdateProgress["stage"], string> = {
  idle: "准备更新",
  downloading: "下载安装包",
  extracting: "解压新版本",
  installing: "签名与安装",
  restarting: "即将重启",
  error: "更新失败",
};

/** 关于与更新分区：展示应用版本、环境包标识、GitHub Release 更新检查与日志目录快捷入口。 */
export function AboutTab({
  status,
  health,
  updateInfo,
  autoCheckUpdate = false,
  autoCheckUpdateSeq = 0,
  onUpdateChecked,
}: {
  status: DesktopStatusResponse | null;
  health: HealthInfo | null;
  updateInfo: UpdateCheckResponse | null;
  autoCheckUpdate?: boolean;
  autoCheckUpdateSeq?: number;
  onUpdateChecked(info: UpdateCheckResponse): void;
}) {
  const bridge = getDesktopBridge();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState("");
  const [updateProgress, setUpdateProgress] = useState<DesktopUpdateProgress | null>(null);
  const checkingRef = useRef(false);
  const installingRef = useRef(false);
  const lastAutoSeqRef = useRef(-1);

  const canInPlaceUpdate = Boolean(
    bridge && typeof bridge.installUpdate === "function" && updateInfo?.hasUpdate && updateInfo.downloadUrl,
  );

  const rawVersion = bridge?.appVersion || status?.version || health?.version || "0.0.0";
  const displayVersion = rawVersion.startsWith("v") ? rawVersion : `v${rawVersion}`;
  const envRef = status?.runtimeEnvRef || bridge?.runtimeEnvRef || health?.runtimeEnvRef || "env-v1";
  const modeLabel =
    bridge || status?.mode === "desktop" || health?.mode === "desktop"
      ? "桌面客户端模式"
      : "Web 服务模式";

  const handleCheckUpdate = useCallback(async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    setCheckError("");
    try {
      const info = bridge ? await bridge.checkUpdate() : await fetchUpdateCheck();
      onUpdateChecked(info);
      if (info.error) setCheckError(info.error);
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : String(err));
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }, [bridge, onUpdateChecked]);

  // 订阅桌面端应用内更新实时进度，组件卸载时自动释放监听。
  useEffect(() => {
    if (!bridge || typeof bridge.onUpdateProgress !== "function") return;
    return bridge.onUpdateProgress((progress) => {
      setUpdateProgress(progress);
      if (progress.stage === "error") {
        setInstallError(progress.message || "更新失败");
        installingRef.current = false;
        setInstalling(false);
      }
    });
  }, [bridge]);

  const handleInstallUpdate = useCallback(async () => {
    if (!bridge || typeof bridge.installUpdate !== "function" || !updateInfo?.downloadUrl) return;
    if (installingRef.current) return;
    installingRef.current = true;
    setInstalling(true);
    setInstallError("");
    setUpdateProgress({
      stage: "downloading",
      percent: 0,
      message: updateInfo.latestVersion ? `正在准备下载 v${updateInfo.latestVersion}…` : "正在准备下载新版本…",
    });
    try {
      const res = await bridge.installUpdate({
        downloadUrl: updateInfo.downloadUrl,
        version: updateInfo.latestVersion ?? undefined,
      });
      if (!res?.ok) {
        setInstallError(res?.error || "应用内更新失败，请尝试手动下载");
        setUpdateProgress(null);
        installingRef.current = false;
        setInstalling(false);
      }
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : String(err));
      setUpdateProgress(null);
      installingRef.current = false;
      setInstalling(false);
    }
  }, [bridge, updateInfo]);

  // 响应原生菜单「检查更新…」命令，避免 StrictMode 重复触发并在后续菜单点击时可再次检查。
  useEffect(() => {
    if (!autoCheckUpdate) return;
    if (lastAutoSeqRef.current === autoCheckUpdateSeq) return;
    lastAutoSeqRef.current = autoCheckUpdateSeq;
    void handleCheckUpdate();
  }, [autoCheckUpdate, autoCheckUpdateSeq, handleCheckUpdate]);

  return (
    <div className="grid gap-3.5 text-xs">
      <section className="rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
              <Info className="h-4 w-4" />
            </div>
            <div className="flex items-center gap-2">
              <h4 className="m-0 text-sm font-semibold text-foreground">SekiLive</h4>
              <span className="rounded-full bg-secondary px-2 py-0.5 font-mono text-[11px] font-medium text-foreground">
                {displayVersion}
              </span>
            </div>
          </div>

          <Button
            type="button"
            className="h-8 gap-1.5 px-3 text-xs"
            disabled={checking}
            onClick={() => void handleCheckUpdate()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checking ? "animate-spin" : ""}`} />
            {checking ? "检查中…" : "检查更新"}
          </Button>
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2.5 max-[680px]:grid-cols-1">
          <div className="rounded-lg border border-border bg-background px-3 py-2.5">
            <div className="text-[10.5px] text-muted">运行模式</div>
            <div className="mt-1 font-medium text-foreground">{modeLabel}</div>
          </div>
          <div className="rounded-lg border border-border bg-background px-3 py-2.5">
            <div className="text-[10.5px] text-muted">环境包版本</div>
            <div className="mt-1 font-mono font-medium text-foreground">{envRef}</div>
          </div>
          <div className="rounded-lg border border-border bg-background px-3 py-2.5">
            <div className="text-[10.5px] text-muted">平台架构</div>
            <div className="mt-1 font-mono font-medium text-foreground">
              {bridge ? `${bridge.platform} / ${bridge.arch}` : "Browser"}
            </div>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="m-0 text-[13px] font-semibold text-foreground">版本更新</h4>
          {updateInfo?.hasUpdate && (updateInfo.downloadUrl || updateInfo.releaseUrl) && (
            <div className="flex flex-wrap items-center gap-2">
              {canInPlaceUpdate ? (
                <>
                  <Button
                    type="button"
                    className="h-8 gap-1.5 px-3 text-xs"
                    title={updateInfo.assetName || undefined}
                    disabled={installing}
                    onClick={() => void handleInstallUpdate()}
                  >
                    {installing ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                    {installing
                      ? updateProgress?.stage === "restarting"
                        ? "即将重启…"
                        : "正在更新…"
                      : "一键更新并重启"}
                  </Button>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[11px] text-muted hover:text-foreground hover:underline"
                    onClick={() => void openExternalSafe(updateInfo.downloadUrl!)}
                  >
                    手动下载
                    <ExternalLink className="h-3 w-3" />
                  </button>
                  {updateInfo.releaseUrl && (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[11px] text-primary hover:underline"
                      onClick={() => void openExternalSafe(updateInfo.releaseUrl!)}
                    >
                      Release 说明
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  )}
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    className="h-8 gap-1.5 px-3 text-xs"
                    title={updateInfo.assetName || undefined}
                    onClick={() => void openExternalSafe((updateInfo.downloadUrl || updateInfo.releaseUrl)!)}
                  >
                    <Download className="h-3.5 w-3.5" />
                    {updateInfo.downloadUrl ? "下载当前平台安装包" : "下载最新 GitHub Release"}
                    <ExternalLink className="h-3 w-3 opacity-75" />
                  </Button>
                  {updateInfo.downloadUrl && updateInfo.releaseUrl && (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[11px] text-primary hover:underline"
                      onClick={() => void openExternalSafe(updateInfo.releaseUrl!)}
                    >
                      Release 说明
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {updateProgress && updateProgress.stage !== "idle" && updateProgress.stage !== "error" && (
          <div className="mt-3 grid gap-1.5 rounded-lg border border-primary/30 bg-primary-soft/30 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-medium text-foreground">
                {UPDATE_STAGE_LABELS[updateProgress.stage]}
                {updateProgress.message ? ` · ${updateProgress.message}` : ""}
              </span>
              <span className="font-mono text-muted">
                {typeof updateProgress.percent === "number" ? `${Math.round(updateProgress.percent)}%` : ""}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label="应用更新进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.max(0, Math.min(100, Math.round(updateProgress.percent ?? 0)))}
              className="h-1.5 w-full overflow-hidden rounded-full bg-secondary"
            >
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-150"
                style={{ width: `${Math.max(4, Math.min(100, Math.round(updateProgress.percent ?? 0)))}%` }}
              />
            </div>
          </div>
        )}

        {installError && (
          <div role="alert" className="mt-3 rounded-lg bg-danger-soft px-3 py-2 text-[11px] text-danger">
            更新失败：{installError}
          </div>
        )}

        {checkError && (
          <div role="alert" className="mt-3 rounded-lg bg-danger-soft px-3 py-2 text-[11px] text-danger">
            检查更新失败：{checkError}
          </div>
        )}

        {updateInfo ? (
          <div className="mt-3 grid gap-2.5 rounded-lg border border-border bg-background p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {updateInfo.hasUpdate ? (
                  <span className="rounded-full bg-danger-soft px-2 py-0.5 text-[11px] font-medium text-danger">
                    发现新版本 {updateInfo.latestVersion}
                  </span>
                ) : (
                  <span className="rounded-full bg-success-soft px-2 py-0.5 text-[11px] font-medium text-success">
                    当前已是最新版本
                  </span>
                )}
                {updateInfo.checkedAt && (
                  <span className="text-[10.5px] text-subtle">检查于 {updateInfo.checkedAt}</span>
                )}
              </div>
              {!updateInfo.hasUpdate && updateInfo.releaseUrl && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[11px] text-primary hover:underline"
                  onClick={() => void openExternalSafe(updateInfo.releaseUrl!)}
                >
                  查看 GitHub Release
                  <ExternalLink className="h-3 w-3" />
                </button>
              )}
            </div>

            {updateInfo.notes && (
              <pre className="m-0 max-h-48 overflow-auto rounded-md border border-border/70 bg-surface p-2.5 font-sans text-[11.5px] leading-relaxed whitespace-pre-wrap text-foreground">
                {updateInfo.notes}
              </pre>
            )}
          </div>
        ) : (
          <div className="mt-3 rounded-lg border border-dashed border-border bg-background/60 px-3 py-2.5 text-[11px] text-muted">
            点击「检查更新」获取最新版本。
          </div>
        )}
      </section>

      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface/60 p-3.5">
        <h4 className="m-0 text-[13px] font-semibold text-foreground">运行日志</h4>
        {bridge ? (
          <Button
            type="button"
            variant="outline"
            className="h-8 gap-1.5 px-3 text-xs"
            onClick={() => void bridge.openPath("logs")}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            打开日志目录
          </Button>
        ) : (
          <span className="font-mono text-[11px] text-muted">
            {status?.logDir || "桌面客户端支持一键打开日志目录"}
          </span>
        )}
      </section>
    </div>
  );
}
