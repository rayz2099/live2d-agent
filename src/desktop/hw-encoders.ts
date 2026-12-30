/**
 * 硬件视频编码器干跑探测模块。
 *
 * 为何必须执行真实 1 帧干跑而不只读 `ffmpeg -encoders`：
 * 静态编译的 FFmpeg 常自带硬件编码器符号，但宿主机可能缺少对应 GPU/驱动或被沙箱拦截；
 * 1 帧真实编码验证能准确区分「硬件加速可用」与「仅 CPU 软件编码」，避免向画师展示虚假状态。
 */
import { tryResolveFfmpegBin } from "../export-delivery";

export interface EncoderProbeResult {
  encoder: string;
  hardware: boolean;
  label: string;
  probedAt: string;
  reason?: string;
}

export interface HardwareEncodersStatus {
  h264: EncoderProbeResult;
  prores: EncoderProbeResult;
  vp9: EncoderProbeResult;
}

interface CandidateSpec {
  encoder: string;
  label: string;
  extraArgs: string[];
}

const DRY_RUN_TIMEOUT_MS = 5000;

/** 按操作系统返回待探测的硬件编码候选列表。 */
function getCandidates(platform: NodeJS.Platform): {
  h264: CandidateSpec[];
  prores: CandidateSpec[];
  vp9: CandidateSpec[];
} {
  if (platform === "darwin") {
    return {
      h264: [
        {
          encoder: "h264_videotoolbox",
          label: "VideoToolbox 硬件编码 (h264_videotoolbox)",
          extraArgs: ["-pix_fmt", "yuv420p"],
        },
      ],
      prores: [
        {
          encoder: "prores_videotoolbox",
          label: "VideoToolbox 硬件编码 (prores_videotoolbox)",
          extraArgs: ["-profile:v", "4444", "-pix_fmt", "bgra"],
        },
      ],
      vp9: [],
    };
  }
  if (platform === "win32") {
    return {
      h264: [
        {
          encoder: "h264_nvenc",
          label: "NVIDIA NVENC 硬件编码 (h264_nvenc)",
          extraArgs: ["-pix_fmt", "yuv420p"],
        },
        {
          encoder: "h264_qsv",
          label: "Intel QuickSync 硬件编码 (h264_qsv)",
          extraArgs: ["-pix_fmt", "nv12"],
        },
        {
          encoder: "h264_amf",
          label: "AMD AMF 硬件编码 (h264_amf)",
          extraArgs: ["-pix_fmt", "yuv420p"],
        },
      ],
      prores: [],
      vp9: [],
    };
  }
  return {
    h264: [
      {
        encoder: "h264_nvenc",
        label: "NVIDIA NVENC 硬件编码 (h264_nvenc)",
        extraArgs: ["-pix_fmt", "yuv420p"],
      },
      {
        encoder: "h264_qsv",
        label: "Intel QuickSync 硬件编码 (h264_qsv)",
        extraArgs: ["-pix_fmt", "nv12"],
      },
    ],
    prores: [],
    vp9: [],
  };
}

/** 对单个硬件编码器执行 1 帧 256x256 黑帧干跑，超时或返回非 0 均判定不可用。 */
async function dryRunEncoder(
  ffmpegPath: string,
  spec: CandidateSpec,
): Promise<{ ok: boolean; err?: string }> {
  const args = [
    ffmpegPath,
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=256x256:d=0.04:r=25",
    "-frames:v",
    "1",
    "-c:v",
    spec.encoder,
    ...spec.extraArgs,
    "-f",
    "null",
    "-",
  ];
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(args, { stdout: "ignore", stderr: "pipe" });
  } catch (err) {
    return { ok: false, err: err instanceof Error ? err.message : String(err) };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      /* 子进程可能已结束 */
    }
  }, DRY_RUN_TIMEOUT_MS);
  try {
    const [code, stderrText] = await Promise.all([
      proc.exited,
      proc.stderr && typeof proc.stderr !== "number" ? new Response(proc.stderr).text() : Promise.resolve(""),
    ]);
    if (timedOut) {
      return { ok: false, err: "硬件编码干跑超时" };
    }
    if (code === 0) {
      return { ok: true };
    }
    const brief = stderrText.trim().split(/\r?\n/)[0]?.slice(0, 160) || `exit ${code}`;
    return { ok: false, err: brief };
  } finally {
    clearTimeout(timer);
  }
}

async function probeCodecFamily(
  ffmpegPath: string,
  candidates: CandidateSpec[],
  swEncoder: string,
  swLabel: string,
  nowIso: string,
): Promise<EncoderProbeResult> {
  if (candidates.length === 0) {
    return {
      encoder: swEncoder,
      hardware: false,
      label: swLabel,
      probedAt: nowIso,
      reason: "当前平台无内置硬件编码候选，使用 CPU 软件编码",
    };
  }
  const errors: string[] = [];
  for (const cand of candidates) {
    const res = await dryRunEncoder(ffmpegPath, cand);
    if (res.ok) {
      return {
        encoder: cand.encoder,
        hardware: true,
        label: cand.label,
        probedAt: nowIso,
      };
    }
    errors.push(`${cand.encoder}: ${res.err ?? "不可用"}`);
  }
  return {
    encoder: swEncoder,
    hardware: false,
    label: swLabel,
    probedAt: nowIso,
    reason: `硬件编码不可用（${errors.join("; ")}），已明确标注使用 CPU 软件编码`,
  };
}

let cachedKey: string | null = null;
let cachedResult: HardwareEncodersStatus | null = null;
let inflightProbe: Promise<HardwareEncodersStatus> | null = null;

/** 重置硬件编码探测缓存（便于单元测试或运行时目录变更后重新探测）。 */
export function resetHardwareEncoderProbeCache(): void {
  cachedKey = null;
  cachedResult = null;
  inflightProbe = null;
}

/**
 * 按需探测当前机器的 H.264 / ProRes / VP9 编码能力并缓存结果。
 * 若未安装 FFmpeg，明确返回不可用状态而非虚报软件编码。
 */
export async function probeHardwareEncoders(opts?: {
  runtimeDir?: string | null;
  forceRefresh?: boolean;
  platform?: NodeJS.Platform;
}): Promise<HardwareEncodersStatus> {
  const ffmpegInfo = tryResolveFfmpegBin(opts?.runtimeDir);
  const nowIso = new Date().toISOString();
  if (!ffmpegInfo.available || !ffmpegInfo.path) {
    const missing = (codecName: string): EncoderProbeResult => ({
      encoder: "unavailable",
      hardware: false,
      label: `未检测到 FFmpeg（${codecName} 不可用）`,
      probedAt: nowIso,
      reason: "未检测到 ffmpeg 可执行文件，请先安装桌面环境包 env-v1",
    });
    return {
      h264: missing("H.264"),
      prores: missing("ProRes"),
      vp9: missing("VP9"),
    };
  }

  const platform = opts?.platform ?? process.platform;
  const cacheKey = `${platform}:${ffmpegInfo.path}`;
  if (!opts?.forceRefresh && cachedKey === cacheKey && cachedResult) {
    return cachedResult;
  }
  if (!opts?.forceRefresh && inflightProbe && cachedKey === cacheKey) {
    return inflightProbe;
  }

  cachedKey = cacheKey;
  const run = async (): Promise<HardwareEncodersStatus> => {
    const cands = getCandidates(platform);
    const [h264, prores, vp9] = await Promise.all([
      probeCodecFamily(ffmpegInfo.path!, cands.h264, "libx264", "CPU 软件编码 (libx264)", nowIso),
      probeCodecFamily(ffmpegInfo.path!, cands.prores, "prores_ks", "CPU 软件编码 (prores_ks)", nowIso),
      probeCodecFamily(ffmpegInfo.path!, cands.vp9, "libvpx-vp9", "CPU 软件编码 (libvpx-vp9)", nowIso),
    ]);
    const result: HardwareEncodersStatus = { h264, prores, vp9 };
    cachedResult = result;
    return result;
  };

  inflightProbe = run().finally(() => {
    inflightProbe = null;
  });
  return inflightProbe;
}
