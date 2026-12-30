/**
 * RigIR JSON 序列化与反序列化（1:1 对齐 vendor/psd2live Kotlin RigIrJsonWrite/Read）。
 *
 * 约定差异（与内部 Live2dProject）：
 * - lattice / offsets 单元格 form 在 JSON 中为扁平 number[]。
 * - advanced.pose.groups 为 { part, links }[][] 以无损保留 links。
 * - advanced 中的 virtualBones / simulations / colliders 为可选字段，空时可省略。
 */

import { clonePlain } from './clone';
import type {
  AdvancedData,
  ArtMesh,
  Authoring,
  Canvas,
  Channels,
  ChildRef,
  Clip,
  Composite,
  Deformer,
  ExpressionDef,
  Glue,
  HitArea,
  KeyGrid,
  LatticePoints,
  Live2dProject,
  MeshOffsets,
  Parameter,
  ParameterLink,
  ParameterNode,
  ParameterRole,
  Part,
  Physics,
  Pivot,
  PoseDef,
  RenderGroup,
  RenderNode,
  RotationDeformer,
  Textures,
  WarpDeformer,
} from './model';
import { DEFAULT_DRAW_ORDER, createEmptyProject } from './model';

export type RigIrWarp = Omit<WarpDeformer, 'lattice' | 'bezierRows' | 'bezierCols' | 'bezierPoints'> & {
  lattice: KeyGrid<number[]> | null;
};

export type RigIrRotation = RotationDeformer;

export type RigIrDeformer = RigIrWarp | RigIrRotation;

export type RigIrMesh = Omit<ArtMesh, 'offsets'> & {
  offsets: KeyGrid<number[]> | null;
};

export interface RigIrAdvanced {
  expressions: ExpressionDef[];
  pose: PoseDef | null;
  hitAreas: HitArea[];
  virtualBones?: RotationDeformer[];
  simulations?: Record<string, unknown>[];
  colliders?: Record<string, unknown>[];
}

export interface RigIrJson {
  format: 'psd2live-rig-ir';
  version: 1;
  canvas: Canvas;
  parameters: Parameter[];
  parameterLinks: ParameterLink[];
  parameterTree: ParameterNode[];
  parameterRoles: ParameterRole[];
  parts: Part[];
  rootChildren: ChildRef[];
  rootPart: string | null;
  deformers: RigIrDeformer[];
  meshes: RigIrMesh[];
  glues: Glue[];
  renderRoot: RenderGroup;
  textures: Textures;
  physics: Physics;
  clips: Clip[];
  restPose: Record<string, number>;
  authoring: Authoring;
  hitAreas: HitArea[];
  advanced: RigIrAdvanced;
}

function unwrapLattice(grid: KeyGrid<LatticePoints> | null): KeyGrid<number[]> | null {
  if (!grid) return null;
  return {
    axes: grid.axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })),
    cells: grid.cells.map((c) => ({
      coordinate: [...c.coordinate],
      form: [...c.form.points],
    })),
  };
}

function wrapLattice(grid: KeyGrid<number[]> | null): KeyGrid<LatticePoints> | null {
  if (!grid) return null;
  return {
    axes: grid.axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })),
    cells: grid.cells.map((c) => ({
      coordinate: [...c.coordinate],
      form: { points: [...c.form] },
    })),
  };
}

function unwrapOffsets(grid: KeyGrid<MeshOffsets> | null): KeyGrid<number[]> | null {
  if (!grid) return null;
  return {
    axes: grid.axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })),
    cells: grid.cells.map((c) => ({
      coordinate: [...c.coordinate],
      form: [...c.form.deltas],
    })),
  };
}

function wrapOffsets(grid: KeyGrid<number[]> | null): KeyGrid<MeshOffsets> | null {
  if (!grid) return null;
  return {
    axes: grid.axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })),
    cells: grid.cells.map((c) => ({
      coordinate: [...c.coordinate],
      form: { deltas: [...c.form] },
    })),
  };
}

function cloneChannels(channels: Channels): Channels {
  return clonePlain(channels);
}

function cloneComposite(c: Composite): Composite {
  return clonePlain(c);
}

function cloneRenderNode(node: RenderNode): RenderNode {
  if (node.kind === 'mesh') return { kind: 'mesh', id: node.id };
  return {
    kind: 'group',
    part: node.part,
    drawOrder: node.drawOrder,
    children: node.children.map(cloneRenderNode),
    channels: cloneChannels(node.channels),
    composite: node.composite ? cloneComposite(node.composite) : null,
  };
}

/** 将 Live2dProject 转换为可与 Kotlin 端互换的 RigIrJson。 */
export function projectToRigIr(project: Live2dProject): RigIrJson {
  const deformers: RigIrDeformer[] = project.deformers.map((d) => {
    if (d.kind === 'warp') {
      const warpOut: RigIrWarp = {
        kind: 'warp',
        id: d.id,
        name: d.name,
        parent: d.parent,
        part: d.part,
        rows: d.rows,
        columns: d.columns,
        bilinear: d.bilinear,
        lattice: unwrapLattice(d.lattice),
        channels: cloneChannels(d.channels),
        opacity: d.opacity,
        multiply: { ...d.multiply },
        screen: { ...d.screen },
        selectable: d.selectable,
        visible: d.visible,
        enabled: d.enabled,
        shapes: clonePlain(d.shapes),
      };
      return warpOut;
    }
    return clonePlain(d);
  });

  const meshes: RigIrMesh[] = project.meshes.map((m) => ({
    ...clonePlain(m),
    offsets: unwrapOffsets(m.offsets),
  }));

  const advanced: RigIrAdvanced = {
    expressions: clonePlain(project.advanced.expressions),
    pose: project.advanced.pose ? clonePlain(project.advanced.pose) : null,
    hitAreas: clonePlain(project.advanced.hitAreas),
  };
  if (project.advanced.virtualBones.length > 0) {
    advanced.virtualBones = clonePlain(project.advanced.virtualBones);
  }
  if (project.advanced.simulations.length > 0) {
    advanced.simulations = clonePlain(project.advanced.simulations);
  }
  if (project.advanced.colliders.length > 0) {
    advanced.colliders = clonePlain(project.advanced.colliders);
  }

  return {
    format: 'psd2live-rig-ir',
    version: 1,
    canvas: { ...project.canvas },
    parameters: clonePlain(project.parameters),
    parameterLinks: clonePlain(project.parameterLinks),
    parameterTree: clonePlain(project.parameterTree),
    parameterRoles: clonePlain(project.parameterRoles),
    parts: clonePlain(project.parts),
    rootChildren: clonePlain(project.rootChildren),
    rootPart: project.rootPart,
    deformers,
    meshes,
    glues: clonePlain(project.glues),
    renderRoot: cloneRenderNode(project.renderRoot) as RenderGroup,
    textures: clonePlain(project.textures),
    physics: clonePlain(project.physics),
    clips: clonePlain(project.clips),
    restPose: { ...project.restPose },
    authoring: clonePlain(project.authoring),
    hitAreas: clonePlain(project.hitAreas),
    advanced,
  };
}

export interface RigIrImportOptions {
  /** 保留既有项目中的编辑器专属字段（annotations/assets 等）。 */
  existing?: Live2dProject;
}

/** 将 RigIrJson 校验并反序列化为 Live2dProject。 */
export function rigIrToProject(ir: RigIrJson, opts?: RigIrImportOptions): Live2dProject {
  if (ir.format !== 'psd2live-rig-ir' || ir.version !== 1) {
    throw new Error(`不支持的 RigIR 格式或版本: ${String(ir.format)} v${String(ir.version)}`);
  }
  const base = createEmptyProject(ir.canvas.width, ir.canvas.height);
  const deformers: Deformer[] = ir.deformers.map((d) => {
    if (d.kind === 'warp') {
      const warp: WarpDeformer = {
        kind: 'warp',
        id: d.id,
        name: d.name,
        parent: d.parent,
        part: d.part,
        rows: d.rows,
        columns: d.columns,
        bilinear: d.bilinear,
        lattice: wrapLattice(d.lattice),
        channels: cloneChannels(d.channels),
        opacity: d.opacity,
        multiply: { ...d.multiply },
        screen: { ...d.screen },
        selectable: d.selectable,
        visible: d.visible,
        enabled: d.enabled,
        shapes: clonePlain(d.shapes),
      };
      return warp;
    }
    return clonePlain(d) as RotationDeformer;
  });

  const meshes: ArtMesh[] = ir.meshes.map((m) => ({
    ...clonePlain(m),
    offsets: wrapOffsets(m.offsets),
  }));

  const advanced: AdvancedData = {
    virtualBones: ir.advanced?.virtualBones ? clonePlain(ir.advanced.virtualBones) : [],
    simulations: ir.advanced?.simulations ? clonePlain(ir.advanced.simulations) : [],
    colliders: ir.advanced?.colliders ? clonePlain(ir.advanced.colliders) : [],
    expressions: clonePlain(ir.advanced?.expressions ?? []),
    hitAreas: clonePlain(ir.advanced?.hitAreas ?? []),
    pose: ir.advanced?.pose ? clonePlain(ir.advanced.pose) : null,
  };

  return {
    ...base,
    canvas: { ...ir.canvas },
    parameters: clonePlain(ir.parameters),
    parameterLinks: clonePlain(ir.parameterLinks ?? []),
    parameterTree: clonePlain(ir.parameterTree ?? []),
    parameterRoles: clonePlain(ir.parameterRoles ?? []),
    parts: clonePlain(ir.parts ?? []),
    rootChildren: clonePlain(ir.rootChildren ?? []),
    rootPart: ir.rootPart ?? null,
    deformers,
    meshes,
    glues: clonePlain(ir.glues ?? []),
    renderRoot: ir.renderRoot
      ? (cloneRenderNode(ir.renderRoot) as RenderGroup)
      : {
          kind: 'group',
          part: null,
          drawOrder: DEFAULT_DRAW_ORDER,
          children: [],
          channels: {},
          composite: null,
        },
    textures: clonePlain(ir.textures ?? base.textures),
    physics: clonePlain(ir.physics ?? base.physics),
    clips: clonePlain(ir.clips ?? []),
    restPose: { ...(ir.restPose ?? {}) },
    authoring: clonePlain(ir.authoring ?? base.authoring),
    advanced,
    hitAreas: clonePlain(ir.hitAreas ?? []),
    annotations: opts?.existing ? clonePlain(opts.existing.annotations) : [],
    assets: opts?.existing ? clonePlain(opts.existing.assets) : [],
  };
}

export function extractPivotGrid(d: RotationDeformer): KeyGrid<Pivot> | null {
  return d.pivot;
}
