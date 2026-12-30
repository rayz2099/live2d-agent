export type {
  AcceleratorJobView,
  AcceleratorConfig,
  AcceleratorInput,
  AcceleratorLayerOutput,
  AcceleratorOutput,
  AcceleratorPostProcessMetrics,
  AcceleratorPostProcessOptions,
  AcceleratorEngineInfo,
  AcceleratorProgress,
  CanvasRect,
  CharacterFacing,
  CleanupEditResult,
  CleanupMagicWandOptions,
  CleanupMaskStroke,
  DecomposeAcceleratorPort,
  DecomposeEngineCategory,
  DefringeLayerEdgeInput,
  EdgeHaloClusterSummary,
  EraseLayerRegionInput,
  InspectArtifactsInput,
  InspectArtifactsResult,
  LayerIslandKind,
  LayerIslandSummary,
  LayerOrderMove,
  LocalBleedLayerInput,
  ReassignMaskInput,
  RegenerateLayerInput,
  RestoreSourceRegionInput,
  DecomposeMotionBudget,
  DecomposePartKind,
  DecomposePartSpec,
  DecomposePartStatus,
  DecomposePlan,
  PartDeformMode,
  PeelInput,
  PeelMetrics,
  PeelOptions,
  PeelResult,
  RgbaBuffer,
  RsiArtifacts,
  RsiLayerInput,
  RsiMetrics,
  RsiReport,
  RsiVariantRole,
} from "./types";

export { compositeSourceOver, peelMaterial } from "./material-peel";

export {
  renderRsiArtifacts,
  renderStripComparison,
  type RsiMaskFreezeCheck,
  type RsiRenderOptions,
  type StripPanel,
} from "./rsi";

export {
  autoOrderLayersBottomToTop,
  classifyLayerZTier,
} from "./layer-order";

export {
  analyzeLayerIslands,
  defringeLayerEdge,
  eraseLayerRegion,
  inspectLayerArtifacts,
  restoreLayerFromSource,
  type AnalyzeIslandsOptions,
  type AnalyzeIslandsResult,
  type DefringeEdgeOptions,
  type DefringeEdgeResult,
  type EraseRegionOptions,
  type EraseRegionResult,
  type InspectArtifactsOptions,
  type InspectArtifactsRenderResult,
  type RestoreSourceOptions,
  type RestoreSourceResult,
} from "./layer-cleanup";

export {
  applyAcceleratorPostProcess,
  assertValidPostProcessOptions,
  buildSelectionMask,
  computeLayerAlphaIou,
  computeMaskReassignment,
} from "./layer-postprocess";

export {
  convertBbox1000ToCanvasRect,
  DecomposeAccelJobStore,
  globalDecomposeAccelJobs,
} from "./accel-jobs";

export {
  createDecomposeAccelerator,
  DecomposeAcceleratorError,
  McpHttpDecomposeAccelerator,
  type AcceleratorHealthStatus,
} from "./mcp-accelerator";

export {
  alignCandidateToUnmaskedAnchors,
  createDecomposeInpaintAdapter,
  DecomposeInpaintAdapter,
  dilateByteMask,
  featherByteMask,
  generateAttachmentVariant,
  generateRemovedUnderlay,
  inpaintOccludedLayer,
  type AttachmentVariantInput,
  type AttachmentVariantResult,
  type InpaintLayerCandidate,
  type InpaintOccludedInput,
  type InpaintOccludedResult,
  type RemovedUnderlayInput,
  type RemovedUnderlayResult,
  type UnderlayCandidate,
  type VariantCandidate,
} from "./inpaint-adapter";

export { pngToRgbaBuffer, rgbaBufferToPng } from "./rgba-utils";

export {
  DecomposeService,
  DecomposeServiceError,
  type ApplyBatchInput,
  type ChromaKeySummary,
  type DecomposeBatch,
  type DecomposeBatchCandidate,
  type DecomposeLayerItem,
  type DecomposePoseStressSummary,
  type DecomposeRevisionItem,
  type DecomposeRsiSummary,
  type DecomposeServiceOptions,
  type DecomposeStateFile,
  type DecomposeStateView,
  type ExtractChromaKeyInput,
  type GenerateVariantInput,
  type InpaintLayerInput,
  type JointsAuditSummary,
  type PeelPartInput,
  type PolishLayerSeamInput,
  type PoseStressStateRecord,
  type RunAcceleratorInput,
  type RunPoseStressRsiInput,
} from "./service";

export { decomposeRoutes, type DecomposeRoutesDeps } from "./routes";

export {
  detectBackdropKind,
  extractChromaKey,
  type BackdropDetection,
  type BackdropKind,
  type ChromaKeyOptions,
  type ChromaKeyResult,
} from "./chroma-key";

export {
  featherSeamEdge,
  labToRgb,
  matchGrainAndTone,
  measureTextureGrain,
  rgbToLab,
  type FeatherSeamOptions,
  type GrainProfile,
  type MatchGrainOptions,
  type SeamEdge,
  type TextureKind,
} from "./seam-polish";

export {
  runArtworkPreflight,
  type ArtworkMargins,
  type ArtworkPreflightOptions,
  type ArtworkPreflightReport,
  type PreflightCheckItem,
  type PreflightCheckStatus,
  type PreflightReadiness,
} from "./preflight";

export {
  renderPoseStressRsi,
  type PoseStressLayerInput,
  type PoseStressMetrics,
  type PoseStressRsiOptions,
  type PoseStressRsiReport,
} from "./pose-stress-rsi";

export {
  auditStandaloneJointParts,
  isAuditableJointLayer,
  measureInteriorSeamBarPx,
  scanContourVNotches,
  traceLargestOuterContour,
  type ContourNotchHit,
  type ContourNotchScanOptions,
  type JointPartAuditItem,
  type JointsAuditOptions,
  type JointsAuditReport,
} from "./part-audit";
