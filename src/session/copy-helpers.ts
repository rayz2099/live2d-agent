import { cp, stat } from "node:fs/promises";
import { join } from "node:path";

const EDITOR_AUXILIARY_DIRS = ["psd-doc", "decompose", "attachments"] as const;

/** 复制交互式编辑器工程的附属可编辑状态与附件目录（psd-doc、decompose、attachments），保留完整可编辑上下文。 */
export async function copyEditorAuxiliaryDirs(srcRoot: string, dstRoot: string): Promise<void> {
  for (const dirName of EDITOR_AUXILIARY_DIRS) {
    const srcDir = join(srcRoot, dirName);
    let isDir = false;
    try {
      isDir = (await stat(srcDir)).isDirectory();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (isDir) {
      await cp(srcDir, join(dstRoot, dirName), { recursive: true });
    }
  }
}
