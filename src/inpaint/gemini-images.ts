import type { ImageConfig } from "../config";
import type { Logger } from "../log";
import { RgbaImage } from "./image";
import type { ImageEditProvider, ImageEditReq, ImageEditRes } from "./provider";
import { decodeImageBytes, encodePngBytes, resizeImage } from "./raster-ops";

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
}

interface GeminiResp {
  candidates?: { content?: { parts?: GeminiPart[] } }[];
  error?: { message?: string };
}

/**
 * 为不具备独立 mask 字段的多模态生图模型合成品红色半透明重绘引导图，显式标定待补全区域。
 */
function buildMaskGuide(target: RgbaImage, editMask: RgbaImage): RgbaImage {
  const out = target.clone();
  const total = out.width * out.height;
  for (let i = 0; i < total; i++) {
    const idx = i * 4;
    const m = editMask.data[idx + 3]!;
    if (m < 16) continue;
    out.data[idx] = 255;
    out.data[idx + 1] = 0;
    out.data[idx + 2] = 160;
    out.data[idx + 3] = 220;
  }
  return out;
}

function inlinePng(img: RgbaImage): GeminiPart {
  const png = encodePngBytes(img);
  return { inlineData: { mimeType: "image/png", data: png.toString("base64") } };
}

/**
 * Gemini 原生多模态生图适配器（generateContent + IMAGE 模态）。
 * 将 Few-Shot 样本、角色上下文与品红掩码引导图编排为原生图文交错序列，按候选数并发采样。
 */
export class GeminiImagesProvider implements ImageEditProvider {
  readonly id = "gemini-native";
  readonly defaultModel: string;

  constructor(
    private readonly cfg: ImageConfig,
    private readonly log: Logger,
  ) {
    this.defaultModel = cfg.model;
  }

  async edit(req: ImageEditReq, signal?: AbortSignal): Promise<ImageEditRes> {
    const model = req.modelOverride?.trim() || this.cfg.model;
    const guide = buildMaskGuide(req.target, req.editMask);
    const parts: GeminiPart[] = [];

    for (const ex of req.exemplars) {
      parts.push({ text: `Few-shot example (${ex.label}) - occluded composite before layer separation:` });
      parts.push(inlinePng(ex.occluded));
      parts.push({ text: `Few-shot example (${ex.label}) - clean completed underlying Live2D layer:` });
      parts.push(inlinePng(ex.clean));
    }

    if (req.context) {
      parts.push({ text: "Current character assembled context (with upper occluders visible):" });
      parts.push(inlinePng(req.context));
    }

    for (let i = 0; i < req.references.length; i++) {
      parts.push({ text: `Artist reference image #${i + 1}:` });
      parts.push(inlinePng(req.references[i]!));
    }

    parts.push({ text: "Target Live2D layer to complete:" });
    parts.push(inlinePng(req.target));
    parts.push({ text: "Edit region guide (magenta highlights the exact area to reconstruct; keep all non-magenta regions strictly unchanged):" });
    parts.push(inlinePng(guide));
    parts.push({ text: `${req.prompt}\nReturn the completed target layer image at the exact framing of the target layer.` });

    const base = this.cfg.baseUrl.replace(/\/+$/, "");
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    const headers: Record<string, string> = {
      ...this.cfg.headers,
      "Content-Type": "application/json",
      "x-goog-api-key": this.cfg.apiKey,
      Authorization: `Bearer ${this.cfg.apiKey}`,
    };
    const body = JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
    });

    const t0 = performance.now();
    const tasks = Array.from({ length: req.count }, () => this.requestSingle(url, headers, body, req.target.width, req.target.height, signal));
    const candidates = await Promise.all(tasks);
    const ms = Math.round(performance.now() - t0);
    this.log.info("Gemini 局部生图完成", { model, count: candidates.length, ms });
    return { provider: this.id, model, candidates };
  }

  private async requestSingle(
    url: string,
    headers: Record<string, string>,
    body: string,
    outW: number,
    outH: number,
    signal?: AbortSignal,
  ): Promise<RgbaImage> {
    // 禁用 Bun 默认 300s socket 空闲超时，统一由调用方 signal 控制。
    const res = await fetch(url, { method: "POST", headers, body, timeout: false, signal });
    const rawText = await res.text();
    let payload: GeminiResp = {};
    try {
      payload = rawText ? (JSON.parse(rawText) as GeminiResp) : {};
    } catch {
      if (!res.ok) throw new Error(`Gemini 生图网关 HTTP ${res.status}: ${rawText.slice(0, 240)}`);
      throw new Error("Gemini 生图网关返回了非 JSON 响应");
    }
    if (!res.ok) {
      const detail = payload.error?.message ?? rawText.slice(0, 240);
      throw new Error(`Gemini 生图请求失败（HTTP ${res.status}）：${detail}`);
    }
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const imgPart = parts.find((p) => p.inlineData?.data);
    if (!imgPart?.inlineData?.data) throw new Error("Gemini 响应未包含生成图像数据");
    const bytes = Buffer.from(imgPart.inlineData.data, "base64");
    const decoded = await decodeImageBytes(bytes);
    return resizeImage(decoded, outW, outH);
  }
}
