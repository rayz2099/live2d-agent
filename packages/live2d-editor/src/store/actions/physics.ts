import type { PhysicsGroup, PhysicsInput, PhysicsNormalization, PhysicsOutput, PhysicsSegment } from '../../core/model';
import { docStore } from '../doc';

/** 新增物理摇摆组。 */
export function addPhysicsGroup(name: string): string {
  let id = '';
  docStore.update('新增物理组', (draft) => {
    id = `Physics_${draft.physics.groups.length + 1}`;
    const group: PhysicsGroup = {
      id,
      name,
      inputs: [],
      outputs: [],
      segments: [{ length: 12, mobility: 0.9, delay: 0.9, acceleration: 1.5 }],
      normalization: {
        positionMin: -10,
        positionDefault: 0,
        positionMax: 10,
        angleMin: -10,
        angleDefault: 0,
        angleMax: 10,
      },
    };
    draft.physics.groups.push(group);
  });
  return id;
}

/** 更新物理组配置（含输入/输出/摆链段与归一化区间）。 */
export function updatePhysicsGroup(
  groupId: string,
  patch: Partial<{
    name: string;
    inputs: PhysicsInput[];
    outputs: PhysicsOutput[];
    segments: PhysicsSegment[];
    normalization: PhysicsNormalization;
  }>,
): void {
  docStore.update('更新物理组', (draft) => {
    const group = draft.physics.groups.find((item) => item.id === groupId);
    if (!group) return;
    if (patch.name !== undefined) group.name = patch.name;
    if (patch.inputs !== undefined) group.inputs = patch.inputs;
    if (patch.outputs !== undefined) group.outputs = patch.outputs;
    if (patch.segments !== undefined) group.segments = patch.segments;
    if (patch.normalization !== undefined) group.normalization = { ...group.normalization, ...patch.normalization };
  });
}

/** 设置全局物理计算帧率（null 表示随渲染帧变步长）。 */
export function setPhysicsFps(fps: number | null): void {
  docStore.update('设置物理计算帧率', (draft) => {
    draft.physics.fps = fps !== null && Number.isFinite(fps) && fps > 0 ? Math.round(fps) : null;
  });
}

/** 删除物理组。 */
export function deletePhysicsGroup(groupId: string): void {
  docStore.update('删除物理组', (draft) => {
    draft.physics.groups = draft.physics.groups.filter((item) => item.id !== groupId);
  });
}
