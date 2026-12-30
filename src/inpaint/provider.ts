import type { ImageConfig } from "../config";
import type { Logger } from "../log";
import { GeminiImagesProvider } from "./gemini-images";
import { GeminiInteractionsProvider } from "./gemini-interactions";
import type { RgbaImage } from "./image";
import { OpenAiImagesProvider } from "./openai-images";

/**
 * Few-Shot 视觉对照样本对：
 * 用成对的「遮挡前合成图 → 移开遮挡物后的干净拆层底片」向生图模型示范解剖延续规则，
 * 防止通用生图模型在挖空处重画眼睛、刘海或服饰遮挡物。
 */
export interface ExemplarPair {
  label: string;
  occluded: RgbaImage;
  clean: RgbaImage;
}

/**
 * 厂商无关的局部遮挡补全请求契约。
 * 上层服务只表达目标裁剪块、重绘权重遮罩（alpha > 0 为重绘区）与参考样本，
 * 具体网关协议差异（OpenAI 透明反转 mask / 画幅信箱垫边 vs Gemini 多模态图文序列）下沉至适配器实现。
 */
export interface ImageEditReq {
  target: RgbaImage;
  editMask: RgbaImage;
  context?: RgbaImage;
  exemplars: ExemplarPair[];
  references: RgbaImage[];
  prompt: string;
  count: number;
  quality: "medium" | "high";
  modelOverride?: string;
}

export interface ImageEditRes {
  provider: string;
  model: string;
  candidates: RgbaImage[];
}

/**
 * 生图补全网关抽象端口（Strategy Port）。
 * 隔离 OpenAI Images 与后续 Gemini Native Image 等不同生图模型的协议细节。
 */
export interface ImageEditProvider {
  readonly id: string;
  readonly defaultModel: string;
  edit(req: ImageEditReq, signal?: AbortSignal): Promise<ImageEditRes>;
}

/** 未配置生图网关时的显式占位实现：仅在真正触发补图生成时抛错，避免无 provider 模式无法启动。 */
export class DisabledImageProvider implements ImageEditProvider {
  readonly id = "disabled";
  readonly defaultModel = "disabled";

  async edit(): Promise<ImageEditRes> {
    throw new Error("当前服务未配置生图模型（config.yaml 缺少 image 配置），无法执行补图生成");
  }
}

/**
 * 根据配置装配对应的生图适配器；配置与协议一一对应，不做跨网关隐式回退。
 */
export function createImageProvider(cfg: ImageConfig | undefined, log: Logger): ImageEditProvider {
  if (!cfg) return new DisabledImageProvider();
  if (cfg.api === "openai-images") return new OpenAiImagesProvider(cfg, log);
  if (cfg.api === "gemini-native") return new GeminiImagesProvider(cfg, log);
  if (cfg.api === "gemini-interactions") return new GeminiInteractionsProvider(cfg, log);
  throw new Error(`不支持的生图接口类型: ${String(cfg.api)}`);
}
