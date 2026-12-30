import { cp, mkdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

interface Sample { psd: string | null; reference?: { entry: string; editable?: string } }
const root = resolve(import.meta.dir, "..");
const doc = await Bun.file(join(root, "config/examples.json")).json() as { samples: Sample[] };
const jobs = new Map<string, string>();
for (const sample of doc.samples) {
  if (sample.psd) {
    if (!sample.psd.startsWith("data/input/examples/")) throw new Error("示例输入必须位于 data/input/examples");
    const dest = dirname(sample.psd);
    const source = dest.replace("data/input/examples/", "data/examples/");
    jobs.set(dest, source);
  }
  if (sample.reference) {
    if (!sample.reference.entry.startsWith("data/example/")) throw new Error("参考运行包必须位于 data/example");
    // 有独立编辑源时整包复制其所在目录以携带 export；仅登记运行包时只复制运行包所在目录。
    if (sample.reference.editable) {
      if (!sample.reference.editable.startsWith("data/example/")) throw new Error("参考工程必须位于 data/example");
      const dest = dirname(sample.reference.editable);
      const source = dest.replace("data/example/", "data/examples/");
      jobs.set(dest, source);
    } else {
      const dest = dirname(sample.reference.entry);
      const source = dest.replace("data/example/", "data/examples/");
      jobs.set(dest, source);
    }
  }
}

/** 先验证全部目录，再复制；保留解压归档，不覆盖已开始制作的任何素材。 */
for (const [dest, source] of jobs) {
  const input = await stat(join(root, source));
  if (!input.isDirectory()) throw new Error(`缺少已解压的示例目录: ${source}`);
  try {
    await stat(join(root, dest));
    throw new Error(`目标已存在，拒绝覆盖: ${dest}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}
for (const [dest, source] of jobs) {
  const to = join(root, dest);
  await mkdir(dirname(to), { recursive: true });
  const from = join(root, source);
  // 参考目录只保留原包内容，派生原画由 input 独立持有。
  await cp(from, to, { recursive: true, force: false, errorOnExist: true,
    filter: (src) => !relative(from, src).split(sep).includes("derived") });
  console.log(`${source} -> ${dest}`);
}
await mkdir(join(root, "data/output"), { recursive: true });
console.log("开发素材已分为 input / example / output；产品层仍统一称为项目。");
