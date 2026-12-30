import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { parseCan3 } from "./can3";
import type { CompiledSourceSpec } from "./l2d-preview";

export type AssetKind = "psd" | "live2d" | "spine";
export interface Asset {
  id: string;
  name: string;
  kind: AssetKind;
  entry: string;
  baseUrl: string;
  previewUrl?: string;
  folder: string;
  issues: string[];
  version?: string;
  supported: boolean;
  description?: string;
  difficulty?: number;
  example?: boolean;
  owner?: string;
  editableEntry?: string;
  sourceFormat?: "cmo3" | "can3" | "spine";
  defaultEngine?: "live2d-editor" | "spine-editor";
  compiledPreview?: boolean;
  companionFiles?: string[];
  discoveredMotions?: Array<{ name: string; file: string }>;
  atlas?: string;
  relatedPsdId?: string;
}
export interface RecordAsset {
  asset: Asset;
  files: string[];
  editableSource?: string;
  compiledSource?: CompiledSourceSpec;
  /** 制作后的导出成品仅用于按 ID 预览，不列入示例与资源清单。 */
  output?: boolean;
}

/** 对外提供状态码，避免非法路径被 HTTP 层误报成服务器故障。 */
export class LibraryError extends Error {
  constructor(message: string, public readonly status: 400 | 403 | 404 | 413 | 422 = 400) { super(message); }
}

const formats = new Set([
  ".psd", ".moc3", ".png", ".jpg", ".jpeg", ".webp", ".json", ".skel", ".atlas", ".spine", ".wav", ".mp3", ".ogg",
  ".cmo3", ".can3",
]);

/** 隐藏文件与脚本不属于模型包，即使清单引用它们也不能公开。 */
export function safeName(path: string): boolean {
  if (!path || path.includes("\\") || path.includes("\0") || isAbsolute(path)) return false;
  const parts = path.split("/");
  if (parts.some((p) => /^(?:config|credentials?|secrets?|tokens?|passwords?|sessions?)(?:[.-]|$)/i.test(p))) return false;
  return parts.every((p) => p.length > 0 && !p.startsWith(".") && !/[\x00-\x1f]/.test(p)) && formats.has(extname(path).toLowerCase());
}

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 每次实际读取都重新验证 realpath，避免登记之后替换软链接造成越界。 */
export async function checkedFile(root: string, path: string): Promise<string> {
  if (!safeName(path)) throw new LibraryError("不允许访问该资源路径", 403);
  const target = resolve(root, path);
  if (!inside(root, target)) throw new LibraryError("资源路径越界", 403);
  try {
    const actual = await realpath(target);
    if (!inside(root, actual)) throw new LibraryError("资源软链接越界", 403);
    if (actual !== target) throw new LibraryError("不允许通过软链接读取资源文件", 403);
    const info = await stat(actual);
    if (!info.isFile()) throw new LibraryError("不是资源文件", 404);
    return actual;
  } catch (err) {
    if (err instanceof LibraryError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new LibraryError(`文件不存在: ${path}`, 404);
    throw err;
  }
}

/** 不跟随目录软链接，发现候选不意味着授权整个本机目录。 */
export async function walk(root: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const item of entries) {
      if (item.name.startsWith(".") || item.isSymbolicLink()) continue;
      const path = resolve(dir, item.name);
      if (item.isDirectory()) await visit(path);
      else if (item.isFile()) {
        const rel = relative(root, path).split(sep).join("/");
        if (safeName(rel)) files.push(rel);
      }
    }
  }
  await visit(root);
  return files.sort();
}

type Obj = Record<string, unknown>;
function object(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 非候选 JSON 不读取；Spine 必须含骨骼与明确版本标识，避免把普通配置误认成骨架。 */
export function isSpine(value: unknown): value is Obj {
  return object(value) && object(value.skeleton) && typeof value.skeleton.spine === "string" && Array.isArray(value.bones);
}

export async function json(root: string, path: string): Promise<unknown> {
  const file = await checkedFile(root, path);
  const text = await readFile(file, "utf8");
  return JSON.parse(text);
}

/** 去除 Spine 工程或导出名末尾的 -pro/-ess 变体标记，用于确定性主干配对。 */
function spineBaseStem(stem: string): string {
  return stem.replace(/-(?:pro|ess)$/i, "");
}

/** 按确定性优先级查找 Spine 同目录图集：优先匹配 -pma 预乘图集，其次剥离 -pro/-ess 后缀精确配对。 */
function resolveSpineAtlas(entry: string, atlases: string[]): string | undefined {
  const stem = entry.replace(/\.(json|skel)$/i, "");
  const baseStem = spineBaseStem(stem);
  const candidates = [`${stem}-pma.atlas`, `${stem}.atlas`];
  if (baseStem !== stem) {
    candidates.push(`${baseStem}-pma.atlas`, `${baseStem}.atlas`);
  }
  for (const candidate of candidates) {
    if (atlases.includes(candidate)) return candidate;
  }
  if (atlases.length === 1) return atlases[0];
  return undefined;
}

/** 每个入口单独建资源，不能因同一文件夹下有多个成品而只返回第一个。 */
export async function inspect(root: string, path: string, kind: AssetKind, data?: unknown): Promise<RecordAsset> {
  const folder = dirname(resolve(root, path));
  const entry = basename(path);
  const key = `${folder}\0${entry}`;
  const id = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const asset: Asset = {
    id, name: entry.replace(/\.model3\.json$|\.(psd|json|skel|spine)$/i, ""), kind,
    entry, folder, baseUrl: `/api/library/assets/${id}/files/`, issues: [], supported: true,
  };
  const files = new Set<string>();
  async function add(ref: unknown, allowed: string[], label: string) {
    if (typeof ref !== "string" || !allowed.includes(extname(ref).toLowerCase()) || !safeName(ref)) {
      asset.issues.push(`${label}: 非法引用 ${String(ref)}`);
      return;
    }
    try { await checkedFile(folder, ref); files.add(ref); }
    catch (err) {
      if (!(err instanceof LibraryError)) throw err;
      asset.issues.push(`${label}: ${err.message}`);
    }
  }
  await add(entry, [extname(entry).toLowerCase()], "入口");
  if (kind === "live2d") {
    if (!object(data) || !object(data.FileReferences)) asset.issues.push("model3 缺少 FileReferences");
    else {
      const refs = data.FileReferences;
      if (typeof data.Version === "number") asset.version = String(data.Version);
      await add(refs.Moc, [".moc3"], "Moc");
      if (!Array.isArray(refs.Textures) || refs.Textures.length === 0) asset.issues.push("Textures 缺失或为空");
      else for (const ref of refs.Textures) await add(ref, [".png", ".jpg", ".jpeg", ".webp"], "Texture");
      for (const key of ["Physics", "Pose", "UserData", "DisplayInfo"]) {
        if (refs[key] !== undefined) await add(refs[key], [".json"], key);
      }
      if (refs.Expressions !== undefined) {
        if (!Array.isArray(refs.Expressions)) asset.issues.push("Expressions 必须是数组");
        else for (const exp of refs.Expressions) await add(object(exp) ? exp.File : undefined, [".json"], "Expression");
      }
      if (refs.Motions !== undefined) {
        if (!object(refs.Motions)) asset.issues.push("Motions 必须是对象");
        else for (const motions of Object.values(refs.Motions)) {
          if (!Array.isArray(motions)) { asset.issues.push("Motion 分组必须是数组"); continue; }
          for (const motion of motions) {
            await add(object(motion) ? motion.File : undefined, [".json"], "Motion");
            if (object(motion) && motion.Sound !== undefined) await add(motion.Sound, [".wav", ".mp3", ".ogg"], "Sound");
          }
        }
      }
    }
  } else if (kind === "spine") {
    if (entry.toLowerCase().endsWith(".spine")) {
      asset.supported = false;
      asset.sourceFormat = "spine";
      asset.issues.push("Spine 原生工程仅登记导入，不支持播放；请导出 JSON 或 skel 与 atlas、贴图");
    } else {
      if (isSpine(data)) asset.version = (data.skeleton as Obj).spine as string;
      const neighbors = await readdir(folder);
      const atlases = neighbors.filter((s) => s.toLowerCase().endsWith(".atlas")).sort();
      const atlas = resolveSpineAtlas(entry, atlases);
      if (!atlas) {
        asset.issues.push(atlases.length ? "多个 atlas 且无同名匹配，无法确定关联" : "缺少 atlas");
      } else {
        asset.atlas = atlas;
        await add(atlas, [".atlas"], "Atlas");
        if (files.has(atlas)) {
          const file = await checkedFile(folder, atlas);
          const text = await readFile(file, "utf8");
          // atlas 每页以非缩进行开始，后接 size/format/filter 等页属性；区域名不可当作贴图。
          const lines = text.replace(/\r/g, "").split("\n");
          let pageCount = 0;
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            if (line && !/^\s/.test(line) && !line.includes(":") && (i === 0 || lines[i - 1]!.trim() === "")) {
              pageCount++;
              await add(line.trim(), [".png", ".jpg", ".jpeg", ".webp"], "Atlas texture");
            }
          }
          if (pageCount === 0) asset.issues.push("Atlas 不包含贴图页");
        }
      }
    }
  }
  if (kind === "live2d") {
    // 只声明确定存在的同名工程，不用附近任意工程推测编辑源或 PSD 关系。
    const source = entry.replace(/\.model3\.json$/i, ".cmo3");
    try { await checkedFile(folder, source); asset.editableEntry = source; }
    catch (err) {
      if (!(err instanceof LibraryError) || err.status !== 404) {
        if (err instanceof LibraryError) asset.issues.push(`Editable source: ${err.message}`);
        else throw err;
      }
    }
  }
  const preview = "preview.png";
  try {
    await checkedFile(folder, preview);
    files.add(preview);
    asset.previewUrl = asset.baseUrl + preview;
  } catch (err) {
    if (!(err instanceof LibraryError) || err.status !== 404) {
      if (err instanceof LibraryError) asset.issues.push(`Preview: ${err.message}`);
      else throw err;
    }
  }
  return { asset, files: [...files] };
}

/** 构造稳定资源 ID，确保同一目录下的源工程与运行包不会碰撞。 */
function assetIdOf(folder: string, entry: string): string {
  const key = `${folder}\0${entry}`;
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

/** 根据独立 .cmo3 源工程构造纯 TS 按需编译预览记录，原工程文件本身仍禁止直接下载。 */
function buildSourceRecord(
  root: string,
  relPath: string,
  sourceFormat: "cmo3",
  can3Files: string[],
  description: string,
): RecordAsset {
  const full = resolve(root, relPath);
  const folder = dirname(full);
  const sourceFile = basename(full);
  const id = assetIdOf(folder, sourceFile);
  const stem = sourceFile.replace(/\.cmo3$/i, "");
  const asset: Asset = {
    id,
    name: stem,
    kind: "live2d",
    entry: "model.model3.json",
    folder,
    baseUrl: `/api/library/assets/${id}/files/`,
    issues: [],
    supported: true,
    editableEntry: sourceFile,
    sourceFormat,
    compiledPreview: true,
    description,
    ...(can3Files.length ? { companionFiles: can3Files } : {}),
  };
  return {
    asset,
    files: [],
    compiledSource: { kind: sourceFormat, sourceFile, can3Files },
  };
}

/** 为无法唯一配对或损坏的 .can3 生成显式诊断条目，绝不静默丢弃或盲猜目标模型。 */
function buildDiagnosticCan3Record(root: string, relPath: string, issue: string): RecordAsset {
  const full = resolve(root, relPath);
  const folder = dirname(full);
  const entry = basename(full);
  const id = assetIdOf(folder, entry);
  const asset: Asset = {
    id,
    name: entry.replace(/\.can3$/i, ""),
    kind: "live2d",
    entry,
    folder,
    baseUrl: `/api/library/assets/${id}/files/`,
    issues: [issue],
    supported: false,
    sourceFormat: "can3",
    description: "独立 CAN3 动画文件（需搭配对应 CMO3 建模工程）",
  };
  return { asset, files: [] };
}

/** 按同目录精确匹配优先、单模型兜底配对的规则关联 can3 与 cmo3，多模型歧义时明确报错。 */
async function pairDirCan3(
  root: string,
  cmo3List: string[],
  can3List: string[],
  pairedByCmo3: Map<string, string[]>,
  results: RecordAsset[],
): Promise<void> {
  const byBase = new Map<string, string>();
  for (const cmo3 of cmo3List) byBase.set(basename(cmo3).toLowerCase(), cmo3);

  for (const can3Rel of can3List) {
    let linkedModel: string | undefined;
    try {
      const actual = await checkedFile(root, can3Rel);
      const bytes = await readFile(actual);
      const doc = parseCan3(bytes);
      linkedModel = doc.linkedModel;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push(buildDiagnosticCan3Record(root, can3Rel, `CAN3 无法解析: ${msg}`));
      continue;
    }

    const exact = linkedModel ? byBase.get(linkedModel.toLowerCase()) : undefined;
    if (exact) {
      const list = pairedByCmo3.get(exact) ?? [];
      list.push(basename(can3Rel));
      pairedByCmo3.set(exact, list);
      continue;
    }

    if (cmo3List.length === 1) {
      const only = cmo3List[0]!;
      const list = pairedByCmo3.get(only) ?? [];
      list.push(basename(can3Rel));
      pairedByCmo3.set(only, list);
      continue;
    }

    const hint = linkedModel ? `（原关联：${linkedModel}）` : "";
    const issue = cmo3List.length === 0
      ? `缺少同目录 .cmo3 建模文件${hint}，无法单独预览 .can3 动画`
      : `同目录存在多个 .cmo3 且未匹配关联文件名${hint}，拒绝猜测关联`;
    results.push(buildDiagnosticCan3Record(root, can3Rel, issue));
  }
}

interface SpineRuntimeEntry {
  rel: string;
  stem: string;
  record: RecordAsset;
}

/** 合并同目录同名 .json 与 .skel，并将 .spine 源工程关联到对应运行包以消除孤立报错卡片。 */
async function pairDirSpine(
  root: string,
  skelList: string[],
  spineList: string[],
  spineByDir: Map<string, SpineRuntimeEntry[]>,
  results: RecordAsset[],
): Promise<void> {
  const pushRuntime = (dir: string, rel: string, stem: string, record: RecordAsset) => {
    const list = spineByDir.get(dir) ?? [];
    list.push({ rel, stem, record });
    spineByDir.set(dir, list);
  };

  for (const skelRel of skelList) {
    const dir = dirname(skelRel);
    const stem = basename(skelRel).replace(/\.skel$/i, "");
    const siblings = spineByDir.get(dir) ?? [];
    const sameStemJson = siblings.find((item) => item.stem === stem);
    if (sameStemJson) {
      const companions = new Set(sameStemJson.record.asset.companionFiles ?? []);
      companions.add(basename(skelRel));
      sameStemJson.record.asset.companionFiles = [...companions].sort();
      continue;
    }
    const record = await inspect(root, skelRel, "spine");
    results.push(record);
    pushRuntime(dir, skelRel, stem, record);
  }

  const spinesByDir = new Map<string, string[]>();
  for (const spineRel of spineList) {
    const dir = dirname(spineRel);
    const list = spinesByDir.get(dir) ?? [];
    list.push(spineRel);
    spinesByDir.set(dir, list);
  }

  const bindEditable = async (target: SpineRuntimeEntry, spineRel: string) => {
    const actualSpine = await checkedFile(root, spineRel);
    const spineName = basename(spineRel);
    target.record.editableSource = actualSpine;
    target.record.asset.editableEntry = spineName;
    target.record.asset.sourceFormat = "spine";
  };

  for (const [dir, group] of spinesByDir) {
    const exportDir = dir === "." ? "export" : `${dir}/export`;
    const sameDirEntries = spineByDir.get(dir) ?? [];
    const exportEntries = spineByDir.get(exportDir) ?? [];
    const candidates = [...sameDirEntries, ...exportEntries];
    const unmatched: string[] = [];

    for (const spineRel of group) {
      const stem = basename(spineRel).replace(/\.spine$/i, "");
      const exact = candidates.find((item) => item.stem === stem && !item.record.editableSource);
      if (exact) {
        await bindEditable(exact, spineRel);
      } else {
        unmatched.push(spineRel);
      }
    }

    // 精确同名未命中时，按剥离 -pro/-ess 后的唯一主干匹配（防止同目录存在其他角色变体时误关联）。
    const baseCounts = new Map<string, number>();
    for (const spineRel of unmatched) {
      const stem = basename(spineRel).replace(/\.spine$/i, "");
      const base = spineBaseStem(stem);
      const prevCount = baseCounts.get(base) ?? 0;
      baseCounts.set(base, prevCount + 1);
    }

    const stillUnmatched: string[] = [];
    for (const spineRel of unmatched) {
      const stem = basename(spineRel).replace(/\.spine$/i, "");
      const base = spineBaseStem(stem);
      const baseMatches = candidates.filter((item) => {
        if (item.record.editableSource) return false;
        return spineBaseStem(item.stem) === base;
      });
      if (baseCounts.get(base) === 1 && baseMatches.length === 1) {
        const matched = baseMatches[0]!;
        await bindEditable(matched, spineRel);
      } else {
        stillUnmatched.push(spineRel);
      }
    }

    const unbound = candidates.filter((item) => !item.record.editableSource);
    if (stillUnmatched.length === 1 && unbound.length === 1) {
      const onlyUnbound = unbound[0]!;
      const onlySpine = stillUnmatched[0]!;
      await bindEditable(onlyUnbound, onlySpine);
      continue;
    }

    for (const spineRel of stillUnmatched) {
      const diag = await inspect(root, spineRel, "spine");
      results.push(diag);
    }
  }
}

/** 格式错误的明确入口仍应展示诊断，而非悄悄消失。 */
export async function discover(root: string): Promise<RecordAsset[]> {
  const files = await walk(root);
  const results: RecordAsset[] = [];
  const claimedCmo3 = new Map<string, RecordAsset>();
  const cmo3ByDir = new Map<string, string[]>();
  const can3ByDir = new Map<string, string[]>();
  const model3ByDir = new Map<string, Array<{ record: RecordAsset; hasDeclaredMotions: boolean }>>();
  const motion3ByDir = new Map<string, Array<{ name: string; file: string }>>();
  const spineByDir = new Map<string, SpineRuntimeEntry[]>();
  const skelList: string[] = [];
  const spineList: string[] = [];

  for (const path of files) {
    const ext = extname(path).toLowerCase();
    const model = path.toLowerCase().endsWith(".model3.json");
    if (ext === ".psd") {
      const psdRec = await inspect(root, path, "psd");
      results.push(psdRec);
    } else if (ext === ".skel") {
      skelList.push(path);
    } else if (ext === ".spine") {
      spineList.push(path);
    } else if (ext === ".json") {
      // 敏感配置不会被读取；只检查有模型命名或骨架语义的 JSON，其他配置不是资源。
      if (/(?:^|\/)(?:config|catalog|session|credentials|secrets?|package|provenance|layers|tsconfig)(?:[.-]|$)/i.test(path)) continue;
      let data: unknown;
      try { data = await json(root, path); }
      catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        if (model) {
          const record = await inspect(root, path, "live2d");
          record.asset.issues.push("model3 JSON 无法解析");
          results.push(record);
        }
        continue;
      }
      if (model || isSpine(data)) {
        const kind: AssetKind = model ? "live2d" : "spine";
        const record = await inspect(root, path, kind, data);
        if (model) {
          const dir = dirname(path);
          const refs = object(data) && object(data.FileReferences) ? data.FileReferences : undefined;
          const motions = refs && object(refs.Motions) ? Object.values(refs.Motions) : [];
          const hasDeclaredMotions = motions.some((list) => Array.isArray(list) && list.length > 0);
          const mList = model3ByDir.get(dir) ?? [];
          mList.push({ record, hasDeclaredMotions });
          model3ByDir.set(dir, mList);
          if (record.asset.editableEntry) {
            const cmo3Rel = dir === "." ? record.asset.editableEntry : `${dir}/${record.asset.editableEntry}`;
            claimedCmo3.set(cmo3Rel, record);
          }
        } else if (kind === "spine") {
          const dir = dirname(path);
          const stem = basename(path).replace(/\.json$/i, "");
          const list = spineByDir.get(dir) ?? [];
          list.push({ rel: path, stem, record });
          spineByDir.set(dir, list);
        }
        results.push(record);
      } else if (path.toLowerCase().endsWith(".motion3.json") && object(data) && Array.isArray(data.Curves)) {
        const dir = dirname(path);
        const file = basename(path);
        const list = motion3ByDir.get(dir) ?? [];
        list.push({ name: file.replace(/\.motion3\.json$/i, ""), file });
        motion3ByDir.set(dir, list);
      }
    } else if (ext === ".cmo3") {
      const dir = dirname(path);
      const list = cmo3ByDir.get(dir) ?? [];
      list.push(path);
      cmo3ByDir.set(dir, list);
    } else if (ext === ".can3") {
      const dir = dirname(path);
      const list = can3ByDir.get(dir) ?? [];
      list.push(path);
      can3ByDir.set(dir, list);
    }
  }

  await pairDirSpine(root, skelList, spineList, spineByDir, results);

  for (const [dir, entries] of model3ByDir) {
    if (entries.length !== 1) continue;
    const only = entries[0]!;
    if (only.hasDeclaredMotions) continue;
    const siblings = motion3ByDir.get(dir);
    if (!siblings?.length) continue;
    const sorted = [...siblings].sort((a, b) => a.name.localeCompare(b.name));
    only.record.asset.discoveredMotions = sorted;
    for (const item of sorted) {
      if (!only.record.files.includes(item.file)) only.record.files.push(item.file);
    }
  }

  const allDirs = new Set([...cmo3ByDir.keys(), ...can3ByDir.keys()]);
  const pairedByCmo3 = new Map<string, string[]>();
  for (const dir of allDirs) {
    const cmo3List = cmo3ByDir.get(dir) ?? [];
    const can3List = can3ByDir.get(dir) ?? [];
    await pairDirCan3(root, cmo3List, can3List, pairedByCmo3, results);
    for (const cmo3Rel of cmo3List) {
      const can3Files = (pairedByCmo3.get(cmo3Rel) ?? []).sort();
      const modelRec = claimedCmo3.get(cmo3Rel);
      if (modelRec) {
        if (can3Files.length) modelRec.asset.companionFiles = can3Files;
        continue;
      }
      const desc = can3Files.length ? `CMO3 源工程编译预览（已关联 ${can3Files.join("、")}）` : "CMO3 源工程编译预览";
      results.push(buildSourceRecord(root, cmo3Rel, "cmo3", can3Files, desc));
    }
  }

  return results;
}
