import { Cpu, Gauge, RefreshCw, Sparkles, Video } from "lucide-react";
import { Button } from "../../shared/ui/button";
import type { DesktopStatusResponse, HardwareEncoderStatus } from "./api";
import { getDesktopBridge } from "./desktop-bridge";

interface NormalizedEncoder {
  name: string;
  hardware: boolean;
  detail: string;
}

/** 将后端返回的硬件编码器字段（字符串或结构化对象）归一为展示模型，避免界面猜测硬件状态。 */
function normalizeEncoder(raw: string | HardwareEncoderStatus | null | undefined, cpuLabel: string): NormalizedEncoder {
  if (!raw) {
    return { name: cpuLabel, hardware: false, detail: "未检测到硬件编码器，当前使用软件编码" };
  }
  if (typeof raw === "string") {
    const lower = raw.toLowerCase();
    const isHw =
      lower.includes("videotoolbox") ||
      lower.includes("nvenc") ||
      lower.includes("qsv") ||
      lower.includes("amf") ||
      lower.includes("vaapi");
    return {
      name: raw,
      hardware: isHw,
      detail: isHw ? "硬件编码干跑通过" : "软件编码回退",
    };
  }
  const encoderName = raw.encoder || raw.label || raw.codec || cpuLabel;
  const isHw =
    typeof raw.hardware === "boolean"
      ? raw.hardware
      : Boolean(
          raw.available &&
            /videotoolbox|nvenc|qsv|amf|vaapi/i.test(encoderName),
        );
  return {
    name: isHw ? encoderName : raw.fallback || encoderName || cpuLabel,
    hardware: isHw,
    detail: raw.reason || (isHw ? "硬件编码探测已通过" : "当前环境回退为 CPU 软编"),
  };
}

/** 性能与渲染分区：展示默认高性能 GPU 模式、硬件视频编码探测结果与 Sharp 并发缓存配置。 */
export function PerformanceTab({
  status,
  loading,
  error,
  onRefresh,
}: {
  status: DesktopStatusResponse | null;
  loading: boolean;
  error: string;
  onRefresh(): void;
}) {
  const bridge = getDesktopBridge();
  const highPerf = status ? status.highPerformance !== false : true;
  const gpuBackend =
    bridge?.platform === "darwin"
      ? "ANGLE Metal"
      : bridge?.platform === "win32"
        ? "ANGLE D3D11"
        : "WebGL2 High-Performance";

  const encoders: Array<{ id: string; title: string; info: NormalizedEncoder }> = [
    {
      id: "h264",
      title: "H.264 / MP4",
      info: normalizeEncoder(status?.hardwareEncoders?.h264, "libx264 (CPU 软编)"),
    },
    {
      id: "prores",
      title: "ProRes 4444 (透明通道)",
      info: normalizeEncoder(status?.hardwareEncoders?.prores, "prores_ks (CPU 软编)"),
    },
    {
      id: "vp9",
      title: "VP9 / WebM (透明通道)",
      info: normalizeEncoder(status?.hardwareEncoders?.vp9, "libvpx-vp9 (CPU 软编)"),
    },
  ];

  return (
    <div className="grid gap-3.5 text-xs">
      <section className="rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <h4 className="m-0 text-[13px] font-semibold text-foreground">GPU 渲染</h4>
            <span
              className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                highPerf ? "bg-success-soft text-success" : "bg-secondary text-muted"
              }`}
            >
              {highPerf ? "默认高性能模式 · 独显加速已开启" : "标准模式"}
            </span>
          </div>
          <Button
            type="button"
            variant="outline"
            className="h-7 gap-1.5 px-2.5 text-[11px]"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            {loading ? "探测中…" : "重新探测"}
          </Button>
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2.5 max-[680px]:grid-cols-1">
          <div className="rounded-lg border border-border bg-background px-3 py-2.5">
            <div className="text-[10.5px] text-muted">图形后端</div>
            <div className="mt-1 font-mono text-[12px] font-medium text-foreground">{gpuBackend}</div>
          </div>
          <div className="rounded-lg border border-border bg-background px-3 py-2.5">
            <div className="text-[10.5px] text-muted">运行档位</div>
            <div className="mt-1 font-mono text-[12px] font-medium text-foreground">
              {highPerf ? "High Performance" : "Balanced"}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-background px-3 py-2.5">
            <div className="text-[10.5px] text-muted">宿主环境</div>
            <div className="mt-1 font-mono text-[12px] font-medium text-foreground">
              {bridge ? `${bridge.platform} / ${bridge.arch}` : status?.mode === "desktop" ? "桌面后端" : "浏览器模式"}
            </div>
          </div>
        </div>
      </section>

      {error && (
        <div role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[11.5px] text-danger">
          状态探测失败：{error}
        </div>
      )}

      <section className="rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="mb-2.5 flex items-center gap-2">
          <Video className="h-4 w-4 text-primary" />
          <h4 className="m-0 text-[13px] font-semibold text-foreground">硬件视频编码</h4>
        </div>

        <div className="grid gap-1.5">
          {encoders.map(({ id, title, info }) => (
            <div
              key={id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2"
            >
              <div className="min-w-0 font-medium text-foreground">{title}</div>
              <div className="flex items-center gap-2">
                <code className="rounded bg-secondary px-2 py-0.5 font-mono text-[11px] text-foreground">
                  {info.name}
                </code>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                    info.hardware ? "bg-success-soft text-success" : "bg-warning-soft text-warning"
                  }`}
                >
                  {info.hardware ? "硬件加速" : "CPU 软编"}
                </span>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="mb-2.5 flex items-center gap-2">
          <Cpu className="h-4 w-4 text-primary" />
          <h4 className="m-0 text-[13px] font-semibold text-foreground">图像处理（Sharp）</h4>
        </div>

        <div className="grid grid-cols-3 gap-2.5 max-[680px]:grid-cols-1">
          <div className="rounded-lg border border-border bg-background px-3 py-2.5">
            <div className="flex items-center gap-1.5 text-[10.5px] text-muted">
              <Gauge className="h-3 w-3" />
              <span>内存缓存上限</span>
            </div>
            <div className="mt-1 font-mono text-sm font-semibold text-foreground">
              {status?.sharp ? `${status.sharp.cacheMemoryMb} MB` : "—"}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-background px-3 py-2.5">
            <div className="text-[10.5px] text-muted">并发工作线程</div>
            <div className="mt-1 font-mono text-sm font-semibold text-foreground">
              {status?.sharp ? `${status.sharp.concurrency} 线程` : "—"}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-background px-3 py-2.5">
            <div className="text-[10.5px] text-muted">缓存条目上限</div>
            <div className="mt-1 font-mono text-sm font-semibold text-foreground">
              {status?.sharp?.cacheItems ? `${status.sharp.cacheItems} 项` : "默认"}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
