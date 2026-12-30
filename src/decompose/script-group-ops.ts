/**
 * 沙箱脚本结果中的 PSD 文件夹分组与图层移动动作编译器（从 script-sandbox.ts 拆出以保持单文件紧凑）。
 */
import type { PsdDocEditOp, PsdDocManifest, PsdDocNode } from "../psd-doc";
import type { ScriptAction, ScriptGroupManifestItem, ScriptLayerManifestItem } from "./script-sdk";
import { DecomposeServiceError, LyidAllocator } from "./service-helpers";

export const MAX_GROUP_DEPTH = 6;
export const MAX_GROUP_NAME_CHARS = 120;

/** 拆分并校验分组路径字符串（如 "面部/眼部" -> ["面部", "眼部"]），拦截空段、越级嵌套与超长名称。 */
export function parseGroupPathSegments(raw: string, label: string): string[] {
  const parts = raw.split("/").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => !p)) {
    throw new DecomposeServiceError(`${label} 包含空分组段: ${raw}`, 400);
  }
  if (parts.length > MAX_GROUP_DEPTH) {
    throw new DecomposeServiceError(`${label} 嵌套深度超过上限 ${MAX_GROUP_DEPTH}: ${raw}`, 400);
  }
  if (parts.some((p) => p.length > MAX_GROUP_NAME_CHARS)) {
    throw new DecomposeServiceError(`${label} 单段名称超过 ${MAX_GROUP_NAME_CHARS} 字符`, 400);
  }
  return parts;
}

/** 递归收集 PSD 节点树中的全部叶子元数据（附 groupPath）与分组清单，供沙箱 manifest.json 导出。 */
export function collectManifestTree(nodes: PsdDocNode[]): {
  layers: Array<Omit<ScriptLayerManifestItem, "file"> & { rawNode: PsdDocNode }>;
  groups: ScriptGroupManifestItem[];
} {
  const layers: Array<Omit<ScriptLayerManifestItem, "file"> & { rawNode: PsdDocNode }> = [];
  const groups: ScriptGroupManifestItem[] = [];

  const walk = (list: PsdDocNode[], path: string[], parentGroupLyid: number | null): void => {
    for (const node of list) {
      if (node.kind === "group") {
        const gPath = [...path, node.name];
        groups.push({
          lyid: node.lyid,
          name: node.name,
          path: gPath,
          parentGroupLyid,
          hidden: node.hidden,
        });
        walk(node.children, gPath, node.lyid);
      } else {
        layers.push({
          lyid: node.lyid,
          name: node.name,
          left: node.left,
          top: node.top,
          width: node.width,
          height: node.height,
          opacity: node.opacity,
          hidden: node.hidden,
          blendMode: node.blendMode,
          clipping: node.clipping,
          groupPath: [...path],
          parentGroupLyid,
          ...(node.variantRole ? { variantRole: node.variantRole } : {}),
          ...(node.tags ? { tags: node.tags } : {}),
          rawNode: node,
        });
      }
    }
  };

  walk(nodes, [], null);
  return { layers, groups };
}

/**
 * 校验并编译脚本 `createGroup` / `move` / `add.group` 相关引用状态：
 * 严格与 `psd-doc/ops.ts` 的 `allocLyid` 锁步，确保同一批次中创建分组、添加新层与移动层零 ID 漂移。
 */
export class ScriptGroupCompiler {
  private readonly alloc: LyidAllocator;
  private readonly groupByPath = new Map<string, number>();
  private readonly groupsByShortName = new Map<string, number[]>();
  private readonly existingByName = new Map<string, number[]>();
  private readonly addedByName = new Map<string, number[]>();
  private readonly validExistingIds = new Set<number>();
  private readonly deletedIds = new Set<number>();

  constructor(manifest: PsdDocManifest, existingGroups: ScriptGroupManifestItem[], existingLayers: Array<{ lyid: number; name: string }>) {
    this.alloc = new LyidAllocator(manifest);
    for (const g of existingGroups) {
      const key = g.path.join("/");
      this.groupByPath.set(key, g.lyid);
      this.registerShortName(g.name, g.lyid);
    }
    for (const l of existingLayers) {
      this.validExistingIds.add(l.lyid);
      this.pushNameRef(this.existingByName, l.name, l.lyid);
    }
  }

  private registerShortName(name: string, lyid: number): void {
    const arr = this.groupsByShortName.get(name) ?? [];
    if (!arr.includes(lyid)) arr.push(lyid);
    this.groupsByShortName.set(name, arr);
  }

  private pushNameRef(map: Map<string, number[]>, name: string, lyid: number): void {
    const arr = map.get(name) ?? [];
    arr.push(lyid);
    map.set(name, arr);
  }

  private removeNameRef(map: Map<string, number[]>, lyid: number): void {
    for (const [k, list] of map.entries()) {
      const next = list.filter((id) => id !== lyid);
      if (next.length === 0) map.delete(k);
      else if (next.length !== list.length) map.set(k, next);
    }
  }

  /** 预占即将执行 `add_layer` 的 lyid，供后续 `moveLayers` 按名称引用同脚本刚新增的图层（同名不劫持既有图层）。 */
  registerAddedLayer(rawName: string, claimedName: string): number {
    const lyid = this.alloc.alloc();
    this.pushNameRef(this.addedByName, claimedName, lyid);
    // 仅在原名未与既有图层重名时登记别名，防止新增同名层（去重为 _2）后劫持 moveLayers([原名])。
    if (rawName !== claimedName && !this.existingByName.has(rawName)) {
      this.pushNameRef(this.addedByName, rawName, lyid);
    }
    return lyid;
  }

  /** 同步重命名引用映射，避免 `renameLayer` 后同脚本 `moveLayers` 仍查旧名。 */
  recordRename(lyid: number, newName: string): void {
    this.removeNameRef(this.existingByName, lyid);
    this.pushNameRef(this.existingByName, newName, lyid);
  }

  /** 标记被删除的 lyid，拦截同脚本后续 `moveLayers` 误引用已删节点。 */
  recordDeleted(lyids: number[]): void {
    for (const id of lyids) {
      this.deletedIds.add(id);
      this.removeNameRef(this.existingByName, id);
    }
  }

  /** 幂等解析并按需创建多级分组路径；`exactOnly=true` 时禁止单段短名劫持根目录新建组。 */
  ensureGroupPath(
    ops: PsdDocEditOp[],
    rawPath: string | null | undefined,
    opts?: { index?: number; hidden?: boolean; exactOnly?: boolean; parentGroupLyid?: number | null },
  ): number | null {
    if (rawPath === null || rawPath === undefined) return null;
    const segments = parseGroupPathSegments(rawPath, "分组路径");

    // 显式指定了已解析父分组 lyid 时，仅在其直接子节点下按精确名称查找或创建（供 createGroup 使用）。
    if (opts?.exactOnly && segments.length === 1) {
      const parentKeyPrefix = opts.parentGroupLyid !== undefined && opts.parentGroupLyid !== null
        ? [...this.groupByPath.entries()].find(([, id]) => id === opts.parentGroupLyid)?.[0]
        : undefined;
      if (opts.parentGroupLyid !== undefined && opts.parentGroupLyid !== null && parentKeyPrefix === undefined) {
        throw new DecomposeServiceError(`未找到父分组 lyid=${opts.parentGroupLyid}`, 400);
      }
      const targetKey = parentKeyPrefix ? `${parentKeyPrefix}/${segments[0]!}` : segments[0]!;
      const hit = this.groupByPath.get(targetKey);
      if (hit !== undefined) return hit;
      const newLyid = this.alloc.alloc();
      ops.push({
        op: "create_group",
        name: segments[0]!,
        parentGroupLyid: opts.parentGroupLyid ?? null,
        ...(opts.index !== undefined ? { index: opts.index } : {}),
        ...(opts.hidden !== undefined ? { hidden: opts.hidden } : {}),
      });
      this.groupByPath.set(targetKey, newLyid);
      this.registerShortName(segments[0]!, newLyid);
      return newLyid;
    }

    const joined = segments.join("/");
    const exactHit = this.groupByPath.get(joined);
    if (exactHit !== undefined) return exactHit;

    // 仅传单段名称且无精确根路径时，允许匹配全局唯一的已有嵌套分组短名。
    if (!opts?.exactOnly && segments.length === 1) {
      const shortMatches = this.groupsByShortName.get(segments[0]!) ?? [];
      if (shortMatches.length === 1) return shortMatches[0]!;
      if (shortMatches.length > 1) {
        throw new DecomposeServiceError(`分组名 "${segments[0]}" 存在多处同名歧义，请使用完整 "/" 路径`, 400);
      }
    }

    let parentLyid: number | null = null;
    const accPath: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      accPath.push(seg);
      const curKey = accPath.join("/");
      const existing = this.groupByPath.get(curKey);
      if (existing !== undefined) {
        parentLyid = existing;
        continue;
      }
      const newLyid = this.alloc.alloc();
      const isLeaf = i === segments.length - 1;
      ops.push({
        op: "create_group",
        name: seg,
        parentGroupLyid: parentLyid,
        ...(isLeaf && opts?.index !== undefined ? { index: opts.index } : {}),
        ...(isLeaf && opts?.hidden !== undefined ? { hidden: opts.hidden } : {}),
      });
      this.groupByPath.set(curKey, newLyid);
      this.registerShortName(seg, newLyid);
      parentLyid = newLyid;
    }
    return parentLyid;
  }

  /** 解析 `move` 的单个引用（支持数字 lyid、已有图层名与同脚本新增图层名）。 */
  resolveMoveRef(ref: number | string): number {
    if (typeof ref === "number") {
      if (!this.validExistingIds.has(ref) && ![...this.addedByName.values()].some((ids) => ids.includes(ref))) {
        throw new DecomposeServiceError(`move 引用了不存在的 lyid=${ref}`, 400);
      }
      if (this.deletedIds.has(ref)) {
        throw new DecomposeServiceError(`move 引用了已删除的 lyid=${ref}`, 400);
      }
      return ref;
    }
    const added = this.addedByName.get(ref) ?? [];
    if (added.length === 1) return added[0]!;
    if (added.length > 1) {
      throw new DecomposeServiceError(`move 引用的新增图层名 "${ref}" 存在歧义`, 400);
    }
    const existing = (this.existingByName.get(ref) ?? []).filter((id) => !this.deletedIds.has(id));
    if (existing.length === 1) return existing[0]!;
    if (existing.length > 1) {
      throw new DecomposeServiceError(`move 引用的图层名 "${ref}" 存在多处同名歧义，请改传数字 lyid`, 400);
    }
    throw new DecomposeServiceError(`move 未找到目标图层: "${ref}"`, 400);
  }
}

/** 将脚本 `createGroup` / `move` 动作在静态结构上做完整白名单校验。 */
export function validateGroupAction(a: Record<string, unknown>, assertFiniteInt: (v: unknown, lbl: string) => number): ScriptAction {
  if (a.type === "createGroup") {
    if (typeof a.name !== "string" || !a.name.trim()) {
      throw new DecomposeServiceError("createGroup.name 必须是非空字符串", 400);
    }
    const cleanName = a.name.trim();
    if (cleanName.includes("/") || cleanName.length > MAX_GROUP_NAME_CHARS) {
      throw new DecomposeServiceError(`createGroup.name 非法（不能含 "/" 或超过 ${MAX_GROUP_NAME_CHARS} 字符）`, 400);
    }
    let parentGroup: string | null | undefined;
    if (a.parentGroup === null) parentGroup = null;
    else if (typeof a.parentGroup === "string") {
      parseGroupPathSegments(a.parentGroup, "createGroup.parentGroup");
      parentGroup = a.parentGroup.trim();
    } else if (a.parentGroup !== undefined) {
      throw new DecomposeServiceError("createGroup.parentGroup 必须是字符串或 null", 400);
    }
    return {
      type: "createGroup",
      name: cleanName,
      ...(parentGroup !== undefined ? { parentGroup } : {}),
      ...(a.index !== undefined ? { index: Math.max(0, assertFiniteInt(a.index, "createGroup.index")) } : {}),
      ...(typeof a.hidden === "boolean" ? { hidden: a.hidden } : {}),
    };
  }
  if (!Array.isArray(a.refs) || a.refs.length === 0) {
    throw new DecomposeServiceError("move.refs 必须是非空数组", 400);
  }
  const refs: Array<number | string> = a.refs.map((r) => {
    if (typeof r === "number") {
      if (!Number.isInteger(r) || r < 1) {
        throw new DecomposeServiceError(`move.refs 数字引用必须为正整数 lyid（收到 ${String(r)}）`, 400);
      }
      return r;
    }
    if (typeof r === "string" && r.trim()) return r.trim();
    throw new DecomposeServiceError("move.refs 仅允许正整数 lyid 或非空图层名", 400);
  });
  let targetGroup: string | null;
  if (a.targetGroup === null) targetGroup = null;
  else if (typeof a.targetGroup === "string" && a.targetGroup.trim()) {
    parseGroupPathSegments(a.targetGroup, "move.targetGroup");
    targetGroup = a.targetGroup.trim();
  } else {
    throw new DecomposeServiceError("move.targetGroup 必须是非空分组路径字符串或 null", 400);
  }
  return {
    type: "move",
    refs,
    targetGroup,
    ...(a.index !== undefined ? { index: Math.max(0, assertFiniteInt(a.index, "move.index")) } : {}),
  };
}
