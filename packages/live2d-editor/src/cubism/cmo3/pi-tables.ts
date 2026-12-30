/**
 * Live2D Cubism .cmo3 main.xml 的 PI 声明表、版本梯队与混合模式双射表。
 *
 * 严格对齐 vendor/psd2live 的 Cmo3PiTables.kt、Cmo3TargetVersion.kt 与 BlendModeMapping.kt：
 * 官方 Cubism Editor 依据 <?import?> 把 XML 标签解析为 Java 类，依据 <?version?> 选择字段布局，
 * 若缺失对应标签或版本低于字段世代，Editor 会回退到 v0 布局并触发反序列化空指针。
 */

import type { AlphaBlend, ColorBlend } from '../../core/model';
import type { Cmo3XmlNode, Cmo3XmlPi } from './xml-codec';

/** Cubism 5.3 与 5.0 写出的标准 fileFormatVersion 常量（官方 5.3 语料库均为 503000005）。 */
export const CMO3_FORMAT_VERSION_5_3 = '503000005';
export const CMO3_FORMAT_VERSION_5_0 = '500000000';
export const CMO3_FORMAT_VERSION_5_0_BLANK = '500000005';
export const CMO3_FORMAT_VERSION_4_0 = '401010000';

/** CModelSource.targetVersionNo 对应的各世代字面量。 */
export const CMO3_TARGET_VERSION_NO: Record<string, number> = {
  Cubism30: 3000,
  Cubism33: 3030,
  Cubism40: 400000,
  Cubism42: 4020000,
  Cubism50: 5000000,
  Cubism53: 5030000,
};

export const CMO3_LATEST_TARGET_VERSION_NO = 9000000;

/** 固定哨兵 UUID：官方语料库所有文件共享同一值。 */
export const ROOT_PARAMETER_GROUP_UUID = 'e9fe6eff-953b-4ce2-be7c-4a7c3913686b';
export const ROOT_PART_ID = '__RootPart__';
export const ROOT_PARAMETER_GROUP_ID = 'ParamGroupRoot';
export const ROOT_DEFORMER_SENTINEL_UUID = '71fae776-e218-4aee-873e-78e8ac0cb48a';

/** 依据运行时目标字符串解析 `<root fileFormatVersion>`。 */
export function fileFormatVersionForRuntime(runtime: string): string {
  if (runtime === 'Cubism53') return CMO3_FORMAT_VERSION_5_3;
  if (runtime === 'Cubism50') return CMO3_FORMAT_VERSION_5_0;
  if (runtime === 'Cubism40') return CMO3_FORMAT_VERSION_4_0;
  if (runtime === 'Cubism42') return '402000000';
  if (runtime === 'Cubism33') return '303000000';
  if (runtime === 'Cubism30') return '300000000';
  return CMO3_FORMAT_VERSION_5_3;
}

/** 依据运行时目标字符串解析 `CModelSource.targetVersionNo`。 */
export function targetVersionNoForRuntime(runtime: string): number {
  return CMO3_TARGET_VERSION_NO[runtime] ?? CMO3_TARGET_VERSION_NO.Cubism53!;
}

/** 依据 `CModelSource.targetVersionNo` 还原编辑器目标世代。 */
export function runtimeForTargetVersionNo(versionNo: number | null): string {
  if (versionNo === null) return 'Cubism53';
  if (versionNo === 3000) return 'Cubism30';
  if (versionNo === 3030 || versionNo === 3030000) return 'Cubism33';
  if (versionNo === 400000 || versionNo === 4000000) return 'Cubism40';
  if (versionNo === 4020000) return 'Cubism42';
  if (versionNo === 5000000) return 'Cubism50';
  if (versionNo === 5030000) return 'Cubism53';
  return 'Cubism53';
}

/** 该 targetVersionNo 或 fileFormatVersion 是否启用 Cubism 5.3 扩展混合模式与离屏合成。 */
export function supportsExtendedBlend(fileFormatVersion: string): boolean {
  return fileFormatVersion.startsWith('503') || fileFormatVersion.startsWith('504');
}

/** 仅 Cubism 5.4+ 才包含 CModelStateSetSet 与 ModelImageEntry:2（autoLayoutLock）字段。 */
export function supportsV54Classes(fileFormatVersion: string): boolean {
  return fileFormatVersion.startsWith('504');
}

/** 序列化器内置标签（结构、基本类型、集合、数组），不生成 <?import?>。 */
export const CMO3_STRUCTURAL_TAGS = new Set<string>([
  'root', 'main', 'shared', 'entry', 'null', 'file',
  'i', 'f', 'd', 'l', 'short', 'byte', 'char', 'b', 's',
  'array_list', 'carray_list', 'hash_map', 'linked_map', 'linked_set',
  'float-array', 'int-array', 'long-array', 'short-array',
  'double-array', 'byte-array', 'char-array', 'bool-array',
]);

/** 全量标签 -> Cubism Java 类 FQCN（嵌套类以 `$` 拼接）。 */
export const CMO3_TAG_TO_FQCN: Readonly<Record<string, string>> = {
  ACAffecterForm: 'com.live2d.cubism.doc.model.affecter.ACAffecterForm',
  ACAffecterSource: 'com.live2d.cubism.doc.model.affecter.ACAffecterSource',
  ACBlend: 'com.live2d.graphics.psd.blend.ACBlend',
  ACDeformerForm: 'com.live2d.cubism.doc.model.deformer.ACDeformerForm',
  ACDeformerOriginalShape: 'com.live2d.cubism.doc.model.extension.deformerOriginalShape.ACDeformerOriginalShape',
  ACDeformerSource: 'com.live2d.cubism.doc.model.deformer.ACDeformerSource',
  ACDrawableForm: 'com.live2d.cubism.doc.model.drawable.ACDrawableForm',
  ACDrawableSource: 'com.live2d.cubism.doc.model.drawable.ACDrawableSource',
  ACExtension: 'com.live2d.cubism.doc.model.extension.ACExtension',
  ACForm: 'com.live2d.cubism.doc.model.ACForm',
  ACImageLayer: 'com.live2d.cubism.doc.resources.ACImageLayer',
  ACLayerEntry: 'com.live2d.cubism.doc.resources.ACLayerEntry',
  ACLayerGroup: 'com.live2d.cubism.doc.resources.ACLayerGroup',
  ACParameterControllableSource: 'com.live2d.cubism.doc.model.ACParameterControllableSource',
  ACTextureInput: 'com.live2d.cubism.doc.model.extension.textureInput.ACTextureInput',
  AClip: 'com.live2d.graphics.filter.concreteFilter.clip.AClip',
  AFilterDef: 'com.live2d.graphics.filter.AFilterDef',
  AMappingDetail: 'com.live2d.cubism.doc.model.motionSync.data.AMappingDetail',
  AValueConnector: 'com.live2d.graphics.filter.AValueConnector',
  AlphaComposition: 'com.live2d.cubism.doc.model.drawable.AlphaComposition',
  Anisotropy: 'com.live2d.graphics3d.texture.Anisotropy',
  AutoLayoutLock: 'com.live2d.cubism.doc.model.texture.textureAtlas.AutoLayoutLock',
  AutoYureConfig: 'com.live2d.cubism.doc.model.deformer.autoYure.AutoYureConfig',
  BindMethod: 'com.live2d.cubism.doc.model.extension.controller.CControllerExtension$BindMethod',
  CAffecterGuid: 'com.live2d.type.CAffecterGuid',
  CAffecterId: 'com.live2d.cubism.doc.model.id.CAffecterId',
  CAffecterSourceSet: 'com.live2d.cubism.doc.model.affecter.CAffecterSourceSet',
  CAffine: 'com.live2d.type.CAffine',
  CArtMeshForm: 'com.live2d.cubism.doc.model.drawable.artMesh.CArtMeshForm',
  CArtMeshSource: 'com.live2d.cubism.doc.model.drawable.artMesh.CArtMeshSource',
  CArtPathBrush: 'com.live2d.cubism.doc.model.drawable.artPath.Line.CArtPathBrush',
  CArtPathBrushGuid: 'com.live2d.type.CArtPathBrushGuid',
  CArtPathBrushId: 'com.live2d.cubism.doc.model.id.CArtPathBrushId',
  CArtPathBrushSetting: 'com.live2d.cubism.doc.model.drawable.artPath.Line.CArtPathBrushSetting',
  CArtPathBrush_TextureInput: 'com.live2d.cubism.doc.model.drawable.artPath.Line.CArtPathBrush_TextureInput',
  CArtPathDrawingCurveType: 'com.live2d.cubism.doc.model.drawable.artPath.CArtPathDrawingCurveType',
  CAutoYureConfigExtension: 'com.live2d.cubism.doc.model.extension.autoYure.CAutoYureConfigExtension',
  CBlend_Color: 'com.live2d.graphics.psd.blend.CBlend_Color',
  CBlend_LinearDodge: 'com.live2d.graphics.psd.blend.CBlend_LinearDodge',
  CBlend_Multiply: 'com.live2d.graphics.psd.blend.CBlend_Multiply',
  CBlend_Normal: 'com.live2d.graphics.psd.blend.CBlend_Normal',
  CBlend_Normal_Original: 'com.live2d.graphics.psd.blend.CBlend_Normal_Original',
  CBlend_NotSupported: 'com.live2d.graphics.psd.blend.CBlend_NotSupported',
  CCachedImage: 'com.live2d.graphics.cachedImage.CCachedImage',
  CCachedImageManager: 'com.live2d.graphics.cachedImage.CCachedImageManager',
  CColor: 'com.live2d.type.CColor',
  CControllerCurve: 'com.live2d.cubism.doc.model.extension.controller.CControllerCurve',
  CControllerCurveGuid: 'com.live2d.type.CControllerCurveGuid',
  CControllerExtension: 'com.live2d.cubism.doc.model.extension.controller.CControllerExtension',
  CControllerPoint: 'com.live2d.cubism.doc.model.extension.controller.CControllerPoint',
  CControllerPointGuid: 'com.live2d.type.CControllerPointGuid',
  CCurveForRotationDeformerExtension: 'com.live2d.cubism.doc.model.affecter.glue.deformPathSkinning.CCurveForRotationDeformerExtension',
  CDeformerGuid: 'com.live2d.type.CDeformerGuid',
  CDeformerId: 'com.live2d.cubism.doc.model.id.CDeformerId',
  CDeformerOriginalShapeExtension: 'com.live2d.cubism.doc.model.extension.deformerOriginalShape.CDeformerOriginalShapeExtension',
  CDeformerSourceSet: 'com.live2d.cubism.doc.model.deformer.CDeformerSourceSet',
  CDrawableGuid: 'com.live2d.type.CDrawableGuid',
  CDrawableId: 'com.live2d.cubism.doc.model.id.CDrawableId',
  CDrawableSourceSet: 'com.live2d.cubism.doc.model.drawable.CDrawableSourceSet',
  CEditableMeshExtension: 'com.live2d.cubism.doc.model.extension.editableMesh.CEditableMeshExtension',
  CEffectParameterGroups: 'com.live2d.cubism.doc.model.CEffectParameterGroups',
  CExtendedInterpolationExtension: 'com.live2d.cubism.doc.model.interpolator.extendedInterpolation.CExtendedInterpolationExtension',
  CExtensionGuid: 'com.live2d.type.CExtensionGuid',
  CFloatColor: 'com.live2d.type.CFloatColor',
  CFormGuid: 'com.live2d.type.CFormGuid',
  CGameMotionSet: 'com.live2d.cubism.doc.gameData.motions.CGameMotionSet',
  CGlueForm: 'com.live2d.cubism.doc.model.affecter.glue.CGlueForm',
  CGlueSource: 'com.live2d.cubism.doc.model.affecter.glue.CGlueSource',
  CGuideGuid: 'com.live2d.type.CGuideGuid',
  CGuide_Modeling: 'com.live2d.cubism.doc.modeling.ui.guide.CGuide_Modeling',
  CGuidesSetting: 'com.live2d.cubism.doc.modeling.ui.guide.CGuidesSetting',
  CImageCanvas: 'com.live2d.graphics.CImageCanvas',
  CImageIcon: 'com.live2d.type.CImageIcon',
  CImageResource: 'com.live2d.graphics.CImageResource',
  CLabelColor: 'com.live2d.cubism.doc.model.CLabelColor',
  CLabelColorType: 'com.live2d.cubism.doc.model.CLabelColorType',
  CLayer: 'com.live2d.cubism.doc.resources.CLayer',
  CLayerGroup: 'com.live2d.cubism.doc.resources.CLayerGroup',
  CLayerGuid: 'com.live2d.type.CLayerGuid',
  CLayerIdentifier: 'com.live2d.cubism.doc.resources.CLayerIdentifier',
  CLayerInputData: 'com.live2d.cubism.doc.model.extension.textureInput.inputFilter.CLayerInputData',
  CLayerSelectorMap: 'com.live2d.cubism.doc.model.extension.textureInput.inputFilter.CLayerSelectorMap',
  CLayeredImage: 'com.live2d.cubism.doc.resources.CLayeredImage',
  CLayeredImageGuid: 'com.live2d.type.CLayeredImageGuid',
  CMeshGeneratorExtension: 'com.live2d.cubism.doc.model.extension.meshGenerator.CMeshGeneratorExtension',
  CMocExportType: 'com.live2d.cubism.doc.model.exporter.CMocExportType',
  CModelExportSettingDialogData: 'com.live2d.cubism.doc.model.exporter.CModelExportSettingDialogData',
  CModelGuid: 'com.live2d.type.CModelGuid',
  CModelImage: 'com.live2d.cubism.doc.model.texture.modelImage.CModelImage',
  CModelImageGroup: 'com.live2d.cubism.doc.model.texture.modelImage.CModelImageGroup',
  CModelImageGuid: 'com.live2d.type.CModelImageGuid',
  CModelInfo: 'com.live2d.cubism.doc.model.CModelInfo',
  CModelSource: 'com.live2d.cubism.doc.model.CModelSource',
  CModelStateSetSet: 'com.live2d.cubism.doc.model.modelStateSet.CModelStateSetSet',
  CMotionSyncSettingGuid: 'com.live2d.type.CMotionSyncSettingGuid',
  CMotionSyncSettingId: 'com.live2d.cubism.doc.model.id.CMotionSyncSettingId',
  CMotionSyncSettingSource: 'com.live2d.cubism.doc.model.motionSync.CMotionSyncSettingSource',
  CMotionSyncSettingSourceSet: 'com.live2d.cubism.doc.model.motionSync.CMotionSyncSettingSourceSet',
  CParameterGroup: 'com.live2d.cubism.doc.model.param.group.CParameterGroup',
  CParameterGroupGuid: 'com.live2d.type.CParameterGroupGuid',
  CParameterGroupId: 'com.live2d.cubism.doc.model.id.CParameterGroupId',
  CParameterGroupSet: 'com.live2d.cubism.doc.model.param.group.CParameterGroupSet',
  CParameterGuid: 'com.live2d.type.CParameterGuid',
  CParameterId: 'com.live2d.cubism.doc.model.id.CParameterId',
  CParameterSource: 'com.live2d.cubism.doc.model.param.CParameterSource',
  CParameterSourceSet: 'com.live2d.cubism.doc.model.param.CParameterSourceSet',
  CPartForm: 'com.live2d.cubism.doc.model.parts.CPartForm',
  CPartGuid: 'com.live2d.type.CPartGuid',
  CPartId: 'com.live2d.cubism.doc.model.id.CPartId',
  CPartSource: 'com.live2d.cubism.doc.model.parts.CPartSource',
  CPartSourceSet: 'com.live2d.cubism.doc.model.parts.CPartSourceSet',
  CPhysicsDataGuid: 'com.live2d.type.CPhysicsDataGuid',
  CPhysicsInput: 'com.live2d.cubism.doc.gameData.physics.CPhysicsInput',
  CPhysicsOutput: 'com.live2d.cubism.doc.gameData.physics.CPhysicsOutput',
  CPhysicsSettingId: 'com.live2d.cubism.doc.model.id.CPhysicsSettingId',
  CPhysicsSettingsGuid: 'com.live2d.type.CPhysicsSettingsGuid',
  CPhysicsSettingsSource: 'com.live2d.cubism.doc.gameData.physics.CPhysicsSettingsSource',
  CPhysicsSettingsSourceSet: 'com.live2d.cubism.doc.gameData.physics.CPhysicsSettingsSourceSet',
  CPhysicsSourceType: 'com.live2d.cubism.doc.gameData.physics.CPhysicsController$CPhysicsSourceType',
  CPhysicsVertex: 'com.live2d.cubism.doc.gameData.physics.CPhysicsVertex',
  CPoint: 'com.live2d.type.CPoint',
  CRandomPoseGroupData: 'com.live2d.cubism.doc.model.randomPose.CRandomPoseSetting$CRandomPoseGroupData',
  CRandomPoseParamData: 'com.live2d.cubism.doc.model.randomPose.CRandomPoseSetting$CRandomPoseParamData',
  CRandomPoseSetting: 'com.live2d.cubism.doc.model.randomPose.CRandomPoseSetting',
  CRandomPoseSettingManager: 'com.live2d.cubism.doc.model.randomPose.CRandomPoseSettingManager',
  CRect: 'com.live2d.type.CRect',
  CRotationDeformerForm: 'com.live2d.cubism.doc.model.deformer.rotation.CRotationDeformerForm',
  CRotationDeformerSource: 'com.live2d.cubism.doc.model.deformer.rotation.CRotationDeformerSource',
  CSize: 'com.live2d.type.CSize',
  CTextureAtlas: 'com.live2d.cubism.doc.model.texture.textureAtlas.CTextureAtlas',
  CTextureAtlasGuid: 'com.live2d.type.CTextureAtlasGuid',
  CTextureImage: 'com.live2d.cubism.doc.model.texture.CTextureImage',
  CTextureInputExtension: 'com.live2d.cubism.doc.model.extension.textureInput.CTextureInputExtension',
  CTextureInput_ModelImage: 'com.live2d.cubism.doc.model.extension.textureInput.CTextureInput_ModelImage',
  CTextureInput_TextureAtlasRegion: 'com.live2d.cubism.doc.model.extension.textureInput.CTextureInput_TextureAtlasRegion',
  CTextureManager: 'com.live2d.cubism.doc.model.texture.CTextureManager',
  CTopologyObserverExtension: 'com.live2d.cubism.doc.model.extension.structureObserver.CTopologyObserverExtension',
  CWarpDeformerBezierExtension: 'com.live2d.cubism.doc.model.extension.warpBezier.CWarpDeformerBezierExtension',
  CWarpDeformerForm: 'com.live2d.cubism.doc.model.deformer.warp.CWarpDeformerForm',
  CWarpDeformerSource: 'com.live2d.cubism.doc.model.deformer.warp.CWarpDeformerSource',
  CWritableImage: 'com.live2d.graphics.CWritableImage',
  CachedImageType: 'com.live2d.graphics.cachedImage.CachedImageType',
  ClipByMesh: 'com.live2d.graphics.filter.concreteFilter.clip.ClipByMesh',
  ColorComposition: 'com.live2d.cubism.doc.model.drawable.ColorComposition',
  CompatibilityOption_Cubism21to30: 'com.live2d.cubism.doc.model.options.compatibility.CompatibilityOption_Cubism21to30',
  ConstValueConnector: 'com.live2d.graphics.filter.concreteConnector.ConstValueConnector',
  CoordType: 'com.live2d.doc.CoordType',
  CreationMethod: 'com.live2d.cubism.doc.model.extension.deformerOriginalShape.ACDeformerOriginalShape$CreationMethod',
  CurveElement: 'com.live2d.cubism.doc.model.affecter.glue.deformPathSkinning.CCurveForRotationDeformerExtension$CurveElement',
  EditorEdition: 'com.live2d.cubism.doc.model.options.edition.EditorEdition',
  Effect: 'com.live2d.cubism.doc.model.extension.controller.CControllerExtension$Effect',
  EffectParameterType: 'com.live2d.cubism.doc.model.EffectParameterType',
  EmptyFilter: 'com.live2d.graphics.filter.concreteFilter.EmptyFilter',
  EnvConnection: 'com.live2d.graphics.filter.FilterSet$EnvConnection',
  EnvValueConnector: 'com.live2d.graphics.filter.concreteConnector.EnvValueConnector',
  EnvValueSet: 'com.live2d.graphics.filter.FilterEnv$EnvValueSet',
  ExtendedInterpolationSetting: 'com.live2d.cubism.doc.model.morphTarget.extendedInterpolation.ExtendedInterpolationSetting',
  ExtendedInterpolationType: 'com.live2d.cubism.doc.model.interpolator.extendedInterpolation.ExtendedInterpolationType',
  ExtendedKeyFormMorphTarget: 'com.live2d.cubism.doc.model.morphTarget.extendedInterpolation.ExtendedKeyFormMorphTarget',
  ExtendedKeyFormMorphTargetSet: 'com.live2d.cubism.doc.model.morphTarget.extendedInterpolation.ExtendedKeyFormMorphTargetSet',
  FilterDefGuid: 'com.live2d.type.FilterDefGuid',
  FilterEnv: 'com.live2d.graphics.filter.FilterEnv',
  FilterInstance: 'com.live2d.graphics.filter.filterInstance.FilterInstance',
  FilterInstanceId: 'com.live2d.graphics.filter.id.FilterInstanceId',
  FilterMode: 'com.live2d.graphics3d.texture.GTexture$FilterMode',
  FilterOutputValueConnector: 'com.live2d.graphics.filter.concreteConnector.FilterOutputValueConnector',
  FilterSet: 'com.live2d.graphics.filter.FilterSet',
  FilterValue: 'com.live2d.graphics.filter.FilterValue',
  FilterValueId: 'com.live2d.graphics.filter.id.FilterValueId',
  FixWidthData: 'com.live2d.cubism.doc.model.drawable.artPath.Line.FixWidthData',
  FormatVersion: 'com.live2d.cubism.doc.model.exporter.CModelExportSettingDialogData$FormatVersion',
  GEditableMesh2: 'com.live2d.graphics3d.editableMesh.GEditableMesh2',
  GEditableMeshGuid: 'com.live2d.type.GEditableMeshGuid',
  GTexture: 'com.live2d.graphics3d.texture.GTexture',
  GTexture2D: 'com.live2d.graphics3d.texture.GTexture2D',
  GTextureGuid: 'com.live2d.type.GTextureGuid',
  GTransform2: 'com.live2d.graphics3d.component.GTransform2',
  GVector2: 'com.live2d.graphics3d.type.GVector2',
  GuideType: 'com.live2d.cubism.doc.modeling.ui.guide.CGuide_Modeling$GuideType',
  IdSet: 'com.live2d.cubism.doc.model.options.compatibility.CompatibilityOption_Cubism21to30$IdSet',
  InterpolationType: 'com.live2d.cubism.doc.model.interpolator.InterpolationType',
  KeyFormMorphTarget: 'com.live2d.cubism.doc.model.morphTarget.KeyFormMorphTarget',
  KeyFormMorphTargetSet: 'com.live2d.cubism.doc.model.morphTarget.KeyFormMorphTargetSet',
  KeyOnParameter: 'com.live2d.cubism.doc.model.interpolator.KeyOnParameter',
  KeyformBindingSource: 'com.live2d.cubism.doc.model.interpolator.KeyformBindingSource',
  KeyformGridAccessKey: 'com.live2d.cubism.doc.model.interpolator.KeyformGridAccessKey',
  KeyformGridSource: 'com.live2d.cubism.doc.model.interpolator.KeyformGridSource',
  KeyformOnGrid: 'com.live2d.cubism.doc.model.interpolator.KeyformOnGrid',
  LayerSet: 'com.live2d.cubism.doc.resources.LayerSet',
  LayeredImageWrapper: 'com.live2d.cubism.doc.model.texture.LayeredImageWrapper',
  MagFilter: 'com.live2d.graphics3d.texture.MagFilter',
  MappingItem: 'com.live2d.cubism.doc.model.motionSync.data.MappingItem',
  MeshGenerateSetting: 'com.live2d.cubism.doc.model.extension.meshGenerator.MeshGenerateSetting',
  MeshPointRef: 'com.live2d.cubism.doc.model.drawable.artMesh.MeshPointRef',
  MeshPointRefEx: 'com.live2d.cubism.doc.model.drawable.artMesh.MeshPointRefEx',
  MinFilter: 'com.live2d.graphics3d.texture.MinFilter',
  ModelImageEntry: 'com.live2d.cubism.doc.model.texture.textureAtlas.CTextureAtlas$ModelImageEntry',
  ModelImageFilterEnv: 'com.live2d.cubism.doc.model.extension.textureInput.inputFilter.ModelImageFilterEnv',
  ModelImageFilterSet: 'com.live2d.cubism.doc.model.extension.textureInput.inputFilter.ModelImageFilterSet',
  ModelViewerSetting: 'com.live2d.cubism.doc.modeling.ui.viewer.ModelViewerSetting',
  MorphTargetBlendWeightConstraint: 'com.live2d.cubism.doc.model.morphTarget.MorphTargetBlendWeightConstraint',
  MorphTargetBlendWeightConstraintSet: 'com.live2d.cubism.doc.model.morphTarget.MorphTargetBlendWeightConstraintSet',
  MorphTargetEditBaseParameterMap: 'com.live2d.cubism.doc.model.morphTarget.MorphTargetEditBaseParameterMap',
  MotionSyncMappingSetting: 'com.live2d.cubism.doc.model.motionSync.MotionSyncMappingSetting',
  MotionSyncPostProcSetting: 'com.live2d.cubism.doc.model.motionSync.MotionSyncPostProcSetting',
  PointInTriangle: 'com.live2d.cubism.doc.model.drawable.artMesh.PointInTriangle',
  PointOnCurve: 'com.live2d.cubism.doc.model.extension.controller.CControllerExtension$PointOnCurve',
  RotationDeformerOriginalShape: 'com.live2d.cubism.doc.model.extension.deformerOriginalShape.RotationDeformerOriginalShape',
  SettingType: 'com.live2d.cubism.doc.model.motionSync.SettingType',
  ShapeMappingDetail: 'com.live2d.cubism.doc.model.motionSync.data.ShapeMappingDetail',
  SpriteData: 'com.live2d.cubism.doc.model.drawable.artPath.Line.SpriteData',
  StaticFilterDefGuid: 'com.live2d.type.StaticFilterDefGuid',
  SyncAudioParam: 'com.live2d.cubism.doc.model.motionSync.data.SyncAudioParam',
  SyncAudioParamGuid: 'com.live2d.type.SyncAudioParamGuid',
  SyncCubismParam: 'com.live2d.cubism.doc.model.motionSync.data.SyncCubismParam',
  SyncCubismParamGuid: 'com.live2d.type.SyncCubismParamGuid',
  SyncType: 'com.live2d.cubism.doc.model.motionSync.SyncType',
  TargetPoint: 'com.live2d.cubism.doc.model.extension.controller.CControllerExtension$TargetPoint',
  TextureImageGroup: 'com.live2d.cubism.doc.model.texture.TextureImageGroup',
  TextureState: 'com.live2d.cubism.doc.model.drawable.TextureState',
  TextureUvData: 'com.live2d.cubism.doc.model.drawable.artPath.Line.TextureUvData',
  TrackCursorSetting: 'com.live2d.cubism.doc.modeling.ui.viewer.TrackCursorSetting',
  TrackCursorSettingItemType: 'com.live2d.cubism.doc.modeling.ui.viewer.TrackCursorSettingItemType',
  Type: 'com.live2d.cubism.doc.model.param.CParameterSource$Type',
  WarpDeformerOriginalShape: 'com.live2d.cubism.doc.model.extension.deformerOriginalShape.WarpDeformerOriginalShape',
  WrapMode: 'com.live2d.graphics3d.texture.WrapMode',
  YureDeformConfig: 'com.live2d.cubism.doc.model.deformer.autoYure.YureDeformConfig',
  YureRootDirection: 'com.live2d.cubism.doc.model.deformer.autoYure.YureRootDirection',
};

const VERSIONS_BY_TAG_5_4: Readonly<Record<string, readonly [string, number]>> = {
  CModelStateSetSet: ['ModelStateSet', 1],
  ACDeformerOriginalShape: ['ACDeformerOriginalShape', 1],
  CArtMeshSource: ['CArtMeshSource', 5],
  CArtPathBrush: ['CArtPathBrush', 1],
  CArtPathBrush_TextureInput: ['CArtPathBrush_TextureInput', 1],
  CFloatColor: ['CFloatColor', 1],
  CGuide_Modeling: ['CGuide_Modeling', 1],
  CLabelColor: ['CLabelColor', 0],
  CModelImage: ['CModelImage', 3],
  CModelSource: ['CModelSource', 16],
  CParameterGroup: ['CParameterGroup', 4],
  CPartForm: ['CPartForm', 2],
  CPartSource: ['CPartSource', 2],
  CRotationDeformerForm: ['CRotationDeformerForm', 1],
  FixWidthData: ['FixWidthData', 1],
  KeyFormMorphTarget: ['KeyFormMorphTarget', 2],
  KeyformGridSource: ['KeyformGridSource', 1],
  ModelImageEntry: ['com.live2d.cubism.doc.model.texture.textureAtlas.ModelImageEntry', 2],
  RotationDeformerOriginalShape: ['RotationDeformerOriginalShape', 1],
  SpriteData: ['SpriteData', 1],
  TextureUvData: ['TextureUvData', 1],
  WarpDeformerOriginalShape: ['WarpDeformerOriginalShape', 1],
};

const VERSIONS_5_0_KEYS = new Set<string>([
  'CArtMeshSource', 'CArtPathBrush', 'CArtPathBrush_TextureInput', 'CFloatColor',
  'CLabelColor', 'CModelImage', 'CModelSource', 'CParameterGroup',
  'CRotationDeformerForm', 'FixWidthData', 'KeyFormMorphTarget', 'KeyformGridSource',
  'ModelImageEntry', 'SpriteData', 'TextureUvData',
]);

const VERSIONS_4_0_KEYS = new Set<string>([
  'CArtMeshSource', 'CModelImage', 'CModelSource', 'CParameterGroup',
  'CRotationDeformerForm', 'KeyformGridSource', 'ModelImageEntry',
]);

/** 按 fileFormatVersion 返回某 XML 标签所需的 `<?version Name:N?>` 项。 */
export function cmo3VersionForTag(
  tag: string,
  fileFormatVersion: string,
): readonly [string, number] | null {
  if (fileFormatVersion.startsWith('500')) {
    if (!VERSIONS_5_0_KEYS.has(tag)) return null;
    if (tag === 'CModelSource') return ['CModelSource', 14];
    if (tag === 'CArtMeshSource') return ['CArtMeshSource', 4];
    return VERSIONS_BY_TAG_5_4[tag] ?? null;
  }
  if (fileFormatVersion.startsWith('503')) {
    if (tag === 'CModelStateSetSet' || tag === 'ModelImageEntry') return null;
    if (tag === 'CModelSource') return ['CModelSource', 15];
    return VERSIONS_BY_TAG_5_4[tag] ?? null;
  }
  if (fileFormatVersion.startsWith('4')) {
    if (!VERSIONS_4_0_KEYS.has(tag)) return null;
    if (tag === 'CModelSource') return ['CModelSource', 13];
    if (tag === 'CParameterGroup') return ['CParameterGroup', 3];
    return VERSIONS_BY_TAG_5_4[tag] ?? null;
  }
  if (fileFormatVersion.startsWith('5')) {
    return VERSIONS_BY_TAG_5_4[tag] ?? null;
  }
  return null;
}

function collectTags(node: Cmo3XmlNode, into: Set<string>): void {
  into.add(node.tag);
  for (let i = 0; i < node.children.length; i++) {
    collectTags(node.children[i]!, into);
  }
}

/** 扫描整棵 XML 树并构造有序 `<?version?>` 与排序后的 `<?import?>` 处理指令。 */
export function buildCmo3Prologue(root: Cmo3XmlNode, fileFormatVersion: string): Cmo3XmlPi[] {
  const allTags = new Set<string>();
  collectTags(root, allTags);
  const modelTags: string[] = [];
  for (const tag of allTags) {
    if (!CMO3_STRUCTURAL_TAGS.has(tag)) modelTags.push(tag);
  }
  modelTags.sort();

  const pis: Cmo3XmlPi[] = [{ target: 'version', data: 'SerializeFormatVersion:2' }];
  const seenVersions = new Set<string>(['SerializeFormatVersion']);
  const imports: string[] = [];

  for (const tag of modelTags) {
    const fqcn = CMO3_TAG_TO_FQCN[tag];
    if (!fqcn) {
      throw new Error(`XML 标签 <${tag}> 在 CMO3_TAG_TO_FQCN 中缺少 FQCN 映射`);
    }
    imports.push(fqcn);
    const ver = cmo3VersionForTag(tag, fileFormatVersion);
    if (ver && !seenVersions.has(ver[0])) {
      seenVersions.add(ver[0]);
      pis.push({ target: 'version', data: `${ver[0]}:${ver[1]}` });
    }
  }

  imports.sort();
  for (const fqcn of imports) {
    pis.push({ target: 'import', data: fqcn });
  }
  return pis;
}

const COLOR_BLEND_TO_TOKEN: Readonly<Record<ColorBlend, string>> = {
  NORMAL: 'NORMAL',
  ADD_PREMULTIPLIED: 'ADD',
  MULTIPLY_PREMULTIPLIED: 'MULTIPLY',
  ADD: 'ADD_R2_TSL',
  ADD_GLOW: 'ADD_R2',
  DARKEN: 'DARKEN',
  MULTIPLY: 'MULTIPLY_R2',
  COLOR_BURN: 'COLORBURN_TSL',
  LINEAR_BURN: 'LINEARBURN_TSL',
  LIGHTEN: 'LIGHTEN',
  SCREEN: 'SCREEN',
  COLOR_DODGE: 'COLORDODGE_TSL',
  OVERLAY: 'OVERLAY',
  SOFT_LIGHT: 'SOFTLIGHT',
  HARD_LIGHT: 'HARDLIGHT',
  LINEAR_LIGHT: 'LINEARLIGHT_TSL',
  HUE: 'HSL_HUE',
  COLOR: 'HSL_COLOR',
};

const TOKEN_TO_COLOR_BLEND: Readonly<Record<string, ColorBlend>> = Object.fromEntries(
  Object.entries(COLOR_BLEND_TO_TOKEN).map(([k, v]) => [v, k as ColorBlend]),
) as Record<string, ColorBlend>;

const ALPHA_BLEND_TO_TOKEN: Readonly<Record<AlphaBlend, string>> = {
  OVER: 'OVER',
  ATOP: 'ATOP',
  OUT: 'OUT',
  CONJOINT: 'CONJOINT',
  DISJOINT: 'DISJOINT',
};

const TOKEN_TO_ALPHA_BLEND: Readonly<Record<string, AlphaBlend>> = Object.fromEntries(
  Object.entries(ALPHA_BLEND_TO_TOKEN).map(([k, v]) => [v, k as AlphaBlend]),
) as Record<string, AlphaBlend>;

export function colorBlendToToken(mode: ColorBlend): string {
  const token = COLOR_BLEND_TO_TOKEN[mode];
  if (!token) throw new Error(`未知 ColorBlend: ${String(mode)}`);
  return token;
}

export function tokenToColorBlend(token: string | undefined): ColorBlend {
  // 旧版 Cubism 工程可能省略该字段，此时语义固定为 NORMAL。
  if (token === undefined || token === '') return 'NORMAL';
  const mode = TOKEN_TO_COLOR_BLEND[token];
  if (!mode) throw new Error(`未知 CMO3 ColorComposition token: ${token}`);
  return mode;
}

export function alphaBlendToToken(mode: AlphaBlend): string {
  const token = ALPHA_BLEND_TO_TOKEN[mode];
  if (!token) throw new Error(`未知 AlphaBlend: ${String(mode)}`);
  return token;
}

export function tokenToAlphaBlend(token: string | undefined): AlphaBlend {
  // pre-5.3 工程无 alphaComposition 元素，语义固定为 OVER。
  if (token === undefined || token === '') return 'OVER';
  const mode = TOKEN_TO_ALPHA_BLEND[token];
  if (!mode) throw new Error(`未知 CMO3 AlphaComposition token: ${token}`);
  return mode;
}
