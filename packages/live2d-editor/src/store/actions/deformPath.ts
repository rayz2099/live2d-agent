/**
 * DeformPath 变形路径、多段摇摆与 BlendShape 编辑器 Store 操作。
 *
 * 全部写操作经由 docStore.update 提交，兼容 300 步人机共享撤销栈与 AI 单写锁。
 */

import {
  applyMultiSegmentSway,
  bendMeshByDeformPath,
  bindDeformPathPoints,
  buildDeformPathDragBaseline,
  deleteBlendShape,
  evaluateDeformPathWorld,
  type CurvatureDiagnostics,
  type DeformPathDragBaseline,
  type MultiSegmentSwaySpec,
} from '../../core/curvatureRig';
import type { DeformPath } from '../../core/model';
import { docStore } from '../doc';
import { uiStore } from '../ui';

/** 在指定 ArtMesh 上从世界坐标点序列创建一条 DeformPath 脊线。 */
export function createDeformPath(
  meshId: string,
  worldPoints: readonly [number, number][],
  opts?: { width?: number; hardness?: number; closed?: boolean },
): DeformPath | null {
  let created: DeformPath | null = null;
  docStore.update('创建变形路径', (draft) => {
    created = bindDeformPathPoints(draft, meshId, worldPoints, opts);
  });
  return created;
}

/** 更新路径属性（作用宽度 / 硬度 / 闭合开关 / 编辑层级）。 */
export function updateDeformPath(
  pathId: string,
  patch: Partial<Pick<DeformPath, 'width' | 'hardness' | 'closed' | 'editLevel'>>,
): void {
  docStore.update('更新变形路径属性', (draft) => {
    const target = draft.authoring.paths.find((p) => p.id === pathId);
    if (!target) return;
    if (patch.width !== undefined) target.width = Math.max(4, patch.width);
    if (patch.hardness !== undefined) target.hardness = Math.max(0, Math.min(100, patch.hardness));
    if (patch.closed !== undefined) target.closed = patch.closed;
    if (patch.editLevel === 2 || patch.editLevel === 3) target.editLevel = patch.editLevel;
  });
}

/** 删除指定 DeformPath（不影响已写入网格关键形的顶点偏移）。 */
export function deleteDeformPath(pathId: string): boolean {
  let removed = false;
  docStore.update('删除变形路径', (draft) => {
    const before = draft.authoring.paths.length;
    draft.authoring.paths = draft.authoring.paths.filter((p) => p.id !== pathId);
    removed = draft.authoring.paths.length < before;
  });
  return removed;
}

/** 拖拽路径控制点后相对不可变拖拽起点重算 ArtMesh 平滑弯曲形变，杜绝逐帧自叠加漂移。 */
export function bendByDeformPathAtCurrentPose(
  pathId: string,
  targetWorldPoints: readonly [number, number][],
  opts?: {
    pinRoot?: boolean;
    blendShapeParam?: string;
    blendShapeKey?: number;
    dragBaseline?: DeformPathDragBaseline;
  },
): CurvatureDiagnostics | null {
  let diag: CurvatureDiagnostics | null = null;
  const ui = uiStore.get();
  const refPose = opts?.dragBaseline?.refPose ?? ui.paramValues;
  const targetParams: Record<string, number> = {};
  docStore.update('沿变形路径弯曲网格', (draft) => {
    const path = draft.authoring.paths.find((p) => p.id === pathId);
    if (!path) return;
    const mesh = draft.meshes.find((m) => m.id === path.mesh);
    if (!opts?.blendShapeParam && mesh?.offsets) {
      for (const ax of mesh.offsets.axes) {
        targetParams[ax.parameter] = refPose[ax.parameter] ?? 0;
      }
    }
    diag = bendMeshByDeformPath(draft, pathId, targetWorldPoints, {
      targetParams,
      referencePose: { ...refPose },
      dragBaseline: opts?.dragBaseline,
      pinRoot: opts?.pinRoot,
      blendShapeParam: opts?.blendShapeParam,
      blendShapeKey: opts?.blendShapeKey,
    });
  });
  return diag;
}

export { buildDeformPathDragBaseline };

/** 为 ArtMesh 或 WarpDeformer 一键应用 1~3 段摇摆与多节物理摆链。 */
export function applySwayPreset(spec: MultiSegmentSwaySpec): ReturnType<typeof applyMultiSegmentSway> | null {
  let res: ReturnType<typeof applyMultiSegmentSway> | null = null;
  docStore.update('应用多段摇摆与物理摆链', (draft) => {
    res = applyMultiSegmentSway(draft, spec);
  });
  return res;
}

/** 删除目标对象上的指定 BlendShape 参数绑定。 */
export function removeBlendShapeBinding(
  targetKind: 'mesh' | 'warp' | 'rotation' | 'part',
  targetId: string,
  parameterId: string,
): boolean {
  let removed = false;
  docStore.update('删除 BlendShape 绑定', (draft) => {
    removed = deleteBlendShape(draft, targetKind, targetId, parameterId);
  });
  return removed;
}

/** 查询当前项目在静止态下的全部路径世界坐标（供画布覆盖层绘制）。 */
export function listDeformPathWorlds(
  project = docStore.get(),
  params: Record<string, number> = uiStore.get().paramValues,
): Array<{ path: DeformPath; worldPoints: [number, number][] }> {
  return project.authoring.paths.map((path) => ({
    path,
    worldPoints: evaluateDeformPathWorld(project, path, params),
  }));
}
