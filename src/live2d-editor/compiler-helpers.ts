import { basename, extname } from "node:path";
import { Live2dEditorError } from "./types";

const CUBISM_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;
const CAFF_MAGIC = [0x43, 0x41, 0x46, 0x46]; // "CAFF"
const MOC3_MAGIC = [0x4d, 0x4f, 0x43, 0x33]; // "MOC3"
const VALID_MOC3_VERSIONS = new Set([5, 6]);

/** 校验 Cubism 标识符规范，阻止非法字符写入 CAFF/MOC3 产物。 */
export function isValidCubismId(id: string): boolean {
  return CUBISM_ID_RE.test(id);
}

/** 遍历 RigIR 关键命名空间收集非法 Cubism ID，在编译打包前快速阻断脏数据。 */
export function validateRigIrCubismIds(rigIr: Record<string, unknown>): string[] {
  const invalid: string[] = [];
  const checkId = (scope: string, raw: unknown) => {
    if (typeof raw !== "string" || !isValidCubismId(raw)) {
      invalid.push(`${scope}:${String(raw)}`);
    }
  };
  const checkList = (scope: string, list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item && typeof item === "object") {
        checkId(scope, (item as Record<string, unknown>).id);
      }
    }
  };
  checkList("parameter", rigIr.parameters);
  checkList("part", rigIr.parts);
  checkList("deformer", rigIr.deformers);
  checkList("mesh", rigIr.meshes);
  checkList("hitArea", rigIr.hitAreas);
  if (Array.isArray(rigIr.glues)) {
    for (const glue of rigIr.glues) {
      if (glue && typeof glue === "object") {
        const gid = (glue as Record<string, unknown>).id;
        if (gid !== null && gid !== undefined) checkId("glue", gid);
      }
    }
  }
  const physics = rigIr.physics as { groups?: unknown } | undefined;
  checkList("physicsGroup", physics?.groups);
  const walkTree = (nodes: unknown) => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const n = node as Record<string, unknown>;
      if (n.kind === "group") {
        checkId("paramGroup", n.id);
        walkTree(n.children);
      }
    }
  };
  walkTree(rigIr.parameterTree);
  return invalid;
}

/** 校验导出二进制魔数：.cmo3/.can3 须为 CAFF；.moc3 须为 MOC3 且版本字节为 5 或 6。 */
export async function validateCubismArtifactMagic(
  filePath: string,
): Promise<{ kind: "caff" | "moc3"; moc3Version?: number }> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    throw new Live2dEditorError(`导出产物缺失: ${filePath}`, 500, "ARTIFACT_MISSING");
  }
  const bytes = await file.bytes();
  const ext = extname(filePath).toLowerCase();
  if (ext === ".cmo3" || ext === ".can3") {
    if (bytes.byteLength < 8) {
      throw new Live2dEditorError(`Cubism 工程文件过短或已损坏: ${basename(filePath)}`, 500, "INVALID_CAFF");
    }
    for (let i = 0; i < CAFF_MAGIC.length; i++) {
      if (bytes[i] !== CAFF_MAGIC[i]) {
        throw new Live2dEditorError(`导出文件缺少 CAFF 魔数: ${basename(filePath)}`, 500, "INVALID_CAFF");
      }
    }
    return { kind: "caff" };
  }
  if (ext === ".moc3") {
    if (bytes.byteLength < 64) {
      throw new Live2dEditorError(`MOC3 二进制文件过短或已损坏: ${basename(filePath)}`, 500, "INVALID_MOC3");
    }
    for (let i = 0; i < MOC3_MAGIC.length; i++) {
      if (bytes[i] !== MOC3_MAGIC[i]) {
        throw new Live2dEditorError(`导出文件缺少 MOC3 魔数: ${basename(filePath)}`, 500, "INVALID_MOC3");
      }
    }
    const ver = bytes[4]!;
    if (!VALID_MOC3_VERSIONS.has(ver)) {
      throw new Live2dEditorError(
        `MOC3 版本字节非法（期望 5 或 6，实际 ${ver}）: ${basename(filePath)}`,
        500,
        "INVALID_MOC3_VERSION",
      );
    }
    return { kind: "moc3", moc3Version: ver };
  }
  throw new Live2dEditorError(`不支持校验的 Cubism 产物后缀: ${ext}`, 500, "UNSUPPORTED_ARTIFACT");
}
