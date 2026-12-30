import type { RuntimeSnapshot } from "../../src/inspection/types";
import type { CubismMeta, SpineSkeleton } from "./inspect-snapshot";

/** 隔离 Cubism 源码的非严格内部类型，同时保持对真实 SDK 方法名的双向静态校验。 */
export interface CubismIdRef {
  getString(): string;
}

/** 仅暴露结构快照读取所需的只读方法，与官方 CubismModel 保持逐方法对齐。 */
export interface CubismModelRef {
  getPartCount(): number;
  getPartId(index: number): CubismIdRef;
  getPartParentPartIndices(): Int32Array;
  getPartOpacityByIndex(index: number): number;
  getDrawableCount(): number;
  getDrawableId(index: number): CubismIdRef;
  getDrawableParentPartIndex(index: number): number;
  getDrawableMasks(): Int32Array[];
  getDrawableMaskCounts(): Int32Array;
  getRenderOrders(): Int32Array;
  getDrawableTextureIndex(index: number): number;
  getDrawableVertexCount(index: number): number;
  getDrawableVertexIndexCount(index: number): number;
  getDrawableVertexIndices(index: number): Uint16Array;
  getDrawableVertexPositions(index: number): Float32Array;
  getDrawableVertexUvs(index: number): Float32Array;
  getDrawableOpacity(index: number): number;
  getDrawableDynamicFlagIsVisible(index: number): boolean;
  getParameterCount(): number;
  getParameterId(index: number): CubismIdRef;
  getParameterValueByIndex(index: number): number;
  getParameterMinimumValue(index: number): number;
  getParameterMaximumValue(index: number): number;
  getParameterDefaultValue(index: number): number;
}

/** 约束 WebGL 渲染器调用面，避免播放器直接触碰 Framework 私有字段。 */
export interface CubismMatrixRef {
  getArray(): Float32Array;
  scale(x: number, y: number): void;
  multiplyByMatrix(matrix: unknown): void;
}

export interface CubismRendererRef {
  startUp(gl: WebGLRenderingContext | WebGL2RenderingContext): void;
  setIsPremultipliedAlpha(enable: boolean): void;
  bindTexture(modelAssignTextureNo: number, glTexture: WebGLTexture): void;
  setMvpMatrix(matrix: CubismMatrixRef): void;
  setModelColor(red: number, green: number, blue: number, alpha: number): void;
  setRenderState(fbo: WebGLFramebuffer | null, viewport: number[]): void;
  drawModel(shaderPath?: string): void;
}

export interface OfficialModelRef<TSetting = unknown> {
  readonly motions: ReadonlyMap<string, unknown>;
  readonly expressions: ReadonlyMap<string, unknown>;
  readonly matrix: unknown;
  readonly valid: boolean;
  loadModel(buffer: ArrayBuffer, shouldCheckMocConsistency?: boolean): void;
  configure(settings: TSetting): void;
  loadPhysics(buffer: ArrayBuffer, size: number): void;
  loadPose(buffer: ArrayBuffer, size: number): void;
  addMotion(key: string, bytes: ArrayBuffer, group?: string, index?: number): void;
  addExpression(name: string, bytes: ArrayBuffer): void;
  play(key: string, loop: boolean, durationSec?: number): void;
  seek(timeSec: number): number;
  getMotionTime(): number;
  getMotionDuration(): number;
  getActiveParameters(): Record<string, number>;
  expression(name: string): void;
  update(dt: number): void;
  inspectionSnapshot(textures?: string[], meta?: CubismMeta): RuntimeSnapshot;
  setParameter(index: number, value: number): void;
  resetParameters(): void;
  setPartOpacity(index: number, opacity: number): void;
  createRenderer(width: number, height: number): void;
  getRenderer(): CubismRendererRef;
  deleteRenderer(): void;
  getOpacity(): number;
  release(): void;
}

/** 保持 /vendor/live2d-runtime.js 按需加载边界的同时保留编译期类型契约。 */
export interface Live2DRuntimeModule<TSetting = unknown> {
  acquireFramework(): () => void;
  CubismModelSettingJson: new (buffer: ArrayBuffer, size: number) => TSetting;
  CubismMatrix44: new () => CubismMatrixRef;
  OfficialModel: new () => OfficialModelRef<TSetting>;
}

/** 统一 Spine 4.2 / 4.3 官方 Player 的公共宿主接口，版本差异收敛在快照适配层。 */
export interface SpinePlayerInstance {
  canvas: HTMLCanvasElement | null;
  context: { gl: WebGLRenderingContext } | null;
  sceneRenderer: { camera: { projectionView: { values: Float32Array } } } | null;
  skeleton: (SpineSkeleton & {
    setSkinByName(skinName: string): void;
    setupPose?(): void;
    setToSetupPose?(): void;
    setupPoseSlots?(): void;
    setSlotsToSetupPose?(): void;
    updateWorldTransform(physics: number): void;
  }) | null;
  animationState: {
    tracks?: Array<{ trackTime?: number } | null>;
    clearTracks(): void;
    apply(skeleton: unknown): boolean;
  } | null;
  paused: boolean;
  speed: number;
  play(): void;
  pause(): void;
  setAnimation(name: string, loop?: boolean): unknown;
  drawFrame?(requestNext?: boolean): void;
  dispose(): void;
}

export interface SpinePlayerConfigBase {
  skeleton: string;
  atlas: string;
  showControls: boolean;
  showLoading: boolean;
  alpha: boolean;
  backgroundColor: string;
  preserveDrawingBuffer: boolean;
  viewport?: { transitionTime?: number };
  draw?(player: SpinePlayerInstance, delta: number): void;
  success(player: SpinePlayerInstance): void;
  error(player: SpinePlayerInstance, msg: string): void;
}

/** 4.2必须明确全局PMA；4.3禁止注入已删除的字段，由纹理级设置决定。 */
export type SpineAlphaConfig = { premultipliedAlpha: boolean } | { premultipliedAlpha?: never };
export type SpinePlayerConfig42 = SpinePlayerConfigBase & { premultipliedAlpha: boolean };
export type SpinePlayerConfig43 = SpinePlayerConfigBase & { premultipliedAlpha?: never };
export type SpinePlayerConfig = SpinePlayerConfig42 | SpinePlayerConfig43;

export interface SpinePlayerModule {
  SpinePlayer: new (parent: HTMLElement, config: SpinePlayerConfig) => SpinePlayerInstance;
}

/** 按需动态加载已编译的本地官方 runtime，保持打包隔离与静态类型契约。 */
export function loadLive2dRuntime(): Promise<Live2DRuntimeModule> {
  const url = "/vendor/live2d-runtime.js";
  return import(url) as Promise<Live2DRuntimeModule>;
}

export function loadSpinePlayer(version: "4.2" | "4.3"): Promise<SpinePlayerModule> {
  const url = version === "4.2" ? "/vendor/spine-player-42.js" : "/vendor/spine-player-43.js";
  return import(url) as Promise<SpinePlayerModule>;
}
