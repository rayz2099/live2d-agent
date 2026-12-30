import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * 独立构建平台运行时 Env Pack（live2d-agent-env-<os>-<arch>-<envRef>.zip）。
 * 与 Lite App 彻底解耦：App 发版不重复打包 Bun / FFmpeg / Cubism Core，
 * 仅当运行时版本升级时才发布新的 env-v* 标签。
 */

type TargetPlatform = "darwin" | "win32";
type TargetArch = "arm64" | "x64";

const ROOT = resolve(import.meta.dir, "..");
const DEFAULT_ENV_REF = "env-v1";
const DEFAULT_BUN_VERSION = "1.4.5";

function parseFlag(argv: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const eq = argv.find((a) => a.startsWith(prefix));
  if (eq) return eq.slice(prefix.length);
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) {
    return argv[idx + 1];
  }
  return undefined;
}

async function runCmd(cmd: string[], cwd?: string): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`命令执行失败 (${code}): ${cmd.join(" ")}`);
  }
}

async function downloadFile(url: string, dest: string): Promise<void> {
  console.log(`下载: ${url}`);
  const res = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "live2d-agent-pack-env" },
  });
  if (!res.ok) {
    throw new Error(`下载失败 HTTP ${res.status}: ${url}`);
  }
  await Bun.write(dest, res);
}

/** 递归查找目录中指定文件名的第一个匹配项，用于兼容上游 zip 多一层目录的结构。 */
async function findFileRecursive(dir: string, filename: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name === filename) return full;
    if (entry.isDirectory()) {
      const hit = await findFileRecursive(full, filename);
      if (hit) return hit;
    }
  }
  return null;
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const buf = await Bun.file(filePath).arrayBuffer();
  hash.update(new Uint8Array(buf));
  return hash.digest("hex");
}

function formatMb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

async function stageBun(
  platform: TargetPlatform,
  arch: TargetArch,
  stageDir: string,
  cacheDir: string,
  bunVersion: string,
  useLocal: boolean,
): Promise<{ path: string; version: string }> {
  const isWin = platform === "win32";
  const binName = isWin ? "bun.exe" : "bun";
  const dest = join(stageDir, binName);

  if (useLocal && platform === process.platform && arch === process.arch) {
    await copyFile(process.execPath, dest);
    if (!isWin) await chmod(dest, 0o755);
    return { path: binName, version: Bun.version };
  }

  const assetName =
    platform === "darwin" && arch === "arm64"
      ? "bun-darwin-aarch64.zip"
      : platform === "win32" && arch === "x64"
        ? "bun-windows-x64.zip"
        : null;
  if (!assetName) {
    throw new Error(`暂不支持的 Bun 目标平台: ${platform}/${arch}`);
  }

  const zipPath = join(cacheDir, `${bunVersion}-${assetName}`);
  const url = `https://github.com/oven-sh/bun/releases/download/bun-v${bunVersion}/${assetName}`;
  if (!existsSync(zipPath)) {
    await downloadFile(url, zipPath);
  }
  const extractDir = join(cacheDir, `extract-bun-${platform}-${arch}`);
  await rm(extractDir, { recursive: true, force: true });
  await mkdir(extractDir, { recursive: true });
  await runCmd(["unzip", "-oq", zipPath, "-d", extractDir]);
  const found = await findFileRecursive(extractDir, binName);
  if (!found) throw new Error(`在 ${assetName} 中未找到 ${binName}`);
  await copyFile(found, dest);
  if (!isWin) await chmod(dest, 0o755);
  return { path: binName, version: bunVersion };
}

async function stageFfmpeg(
  platform: TargetPlatform,
  arch: TargetArch,
  stageDir: string,
  cacheDir: string,
  useLocal: boolean,
): Promise<{ ffmpeg: string; ffprobe: string }> {
  const isWin = platform === "win32";
  const binDir = join(stageDir, "bin");
  await mkdir(binDir, { recursive: true });
  const ffmpegName = isWin ? "ffmpeg.exe" : "ffmpeg";
  const ffprobeName = isWin ? "ffprobe.exe" : "ffprobe";
  const ffmpegDest = join(binDir, ffmpegName);
  const ffprobeDest = join(binDir, ffprobeName);

  if (useLocal && platform === process.platform && arch === process.arch) {
    const localFfmpeg = join(ROOT, "bin", ffmpegName);
    const localFfprobe = join(ROOT, "bin", ffprobeName);
    if (existsSync(localFfmpeg) && existsSync(localFfprobe)) {
      await copyFile(localFfmpeg, ffmpegDest);
      await copyFile(localFfprobe, ffprobeDest);
      if (!isWin) {
        await chmod(ffmpegDest, 0o755);
        await chmod(ffprobeDest, 0o755);
      }
      return { ffmpeg: `bin/${ffmpegName}`, ffprobe: `bin/${ffprobeName}` };
    }
  }

  if (platform === "darwin" && arch === "arm64") {
    for (const tool of ["ffmpeg", "ffprobe"] as const) {
      const zipPath = join(cacheDir, `darwin-arm64-${tool}.zip`);
      if (!existsSync(zipPath)) {
        await downloadFile(
          `https://ffmpeg.martin-riedl.de/redirect/latest/macos/arm64/release/${tool}.zip`,
          zipPath,
        );
      }
      const extractDir = join(cacheDir, `extract-mac-${tool}`);
      await rm(extractDir, { recursive: true, force: true });
      await mkdir(extractDir, { recursive: true });
      await runCmd(["unzip", "-oq", zipPath, "-d", extractDir]);
      const found = await findFileRecursive(extractDir, tool);
      if (!found) throw new Error(`未找到解压后的 ${tool}`);
      const target = tool === "ffmpeg" ? ffmpegDest : ffprobeDest;
      await copyFile(found, target);
      await chmod(target, 0o755);
    }
    return { ffmpeg: "bin/ffmpeg", ffprobe: "bin/ffprobe" };
  }

  if (platform === "win32" && arch === "x64") {
    const zipPath = join(cacheDir, "win32-x64-ffmpeg.zip");
    if (!existsSync(zipPath)) {
      // 使用 gyan.dev 官方稳定版 essentials 静态包（永久重定向至最新 release），避免 BtbN nightly 重建窗口期 404 且减小体积。
      await downloadFile(
        "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
        zipPath,
      );
    }
    const extractDir = join(cacheDir, "extract-win-ffmpeg");
    await rm(extractDir, { recursive: true, force: true });
    await mkdir(extractDir, { recursive: true });
    await runCmd(["unzip", "-oq", zipPath, "-d", extractDir]);
    const foundFfmpeg = await findFileRecursive(extractDir, "ffmpeg.exe");
    const foundFfprobe = await findFileRecursive(extractDir, "ffprobe.exe");
    if (!foundFfmpeg || !foundFfprobe) {
      throw new Error("Windows FFmpeg 压缩包中缺少 ffmpeg.exe 或 ffprobe.exe");
    }
    await copyFile(foundFfmpeg, ffmpegDest);
    await copyFile(foundFfprobe, ffprobeDest);
    return { ffmpeg: "bin/ffmpeg.exe", ffprobe: "bin/ffprobe.exe" };
  }

  throw new Error(`暂不支持的 FFmpeg 目标平台: ${platform}/${arch}`);
}

async function main() {
  const argv = Bun.argv.slice(2);
  const platform = (parseFlag(argv, "platform") ?? process.platform) as TargetPlatform;
  const arch = (parseFlag(argv, "arch") ?? process.arch) as TargetArch;
  const envRef = parseFlag(argv, "env-ref") ?? DEFAULT_ENV_REF;
  const bunVersion = parseFlag(argv, "bun-version") ?? DEFAULT_BUN_VERSION;
  const outDir = resolve(ROOT, parseFlag(argv, "out-dir") ?? "dist-desktop/env");
  const cubismArg = parseFlag(argv, "cubism-core") ?? process.env.LIVE2D_CUBISM_CORE_PATH;
  const forceDownload = argv.includes("--download");
  const useLocal = !forceDownload && platform === process.platform && arch === process.arch;

  if (platform !== "darwin" && platform !== "win32") {
    throw new Error(`--platform 仅支持 darwin 或 win32，收到: ${platform}`);
  }
  if (arch !== "arm64" && arch !== "x64") {
    throw new Error(`--arch 仅支持 arm64 或 x64，收到: ${arch}`);
  }

  const stageDir = join(ROOT, "tmp", "env-pack-stage", `${platform}-${arch}-${envRef}`);
  const cacheDir = join(ROOT, "tmp", "env-pack-cache");
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(stageDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  console.log(`开始构建 Env Pack: platform=${platform} arch=${arch} envRef=${envRef} useLocal=${useLocal}`);
  const bunMeta = await stageBun(platform, arch, stageDir, cacheDir, bunVersion, useLocal);
  const ffmpegMeta = await stageFfmpeg(platform, arch, stageDir, cacheDir, useLocal);

  // 若本地或环境变量提供了 live2dcubismcore.min.js，则一并打入 Env Pack 的 vendor/ 目录
  let cubismRel: string | null = null;
  const cubismCandidates = [
    cubismArg ? resolve(cubismArg) : null,
    join(ROOT, "web", "vendor", "live2dcubismcore.min.js"),
  ].filter(Boolean) as string[];
  for (const src of cubismCandidates) {
    if (existsSync(src)) {
      const vendorDir = join(stageDir, "vendor");
      await mkdir(vendorDir, { recursive: true });
      await copyFile(src, join(vendorDir, "live2dcubismcore.min.js"));
      cubismRel = "vendor/live2dcubismcore.min.js";
      break;
    }
  }

  const manifest = {
    envRef,
    platform,
    arch,
    createdAt: new Date().toISOString(),
    components: {
      bun: bunMeta,
      ffmpeg: { path: ffmpegMeta.ffmpeg },
      ffprobe: { path: ffmpegMeta.ffprobe },
      cubismCore: cubismRel ? { path: cubismRel } : null,
    },
  };
  await writeFile(join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const zipName = `live2d-agent-env-${platform}-${arch}-${envRef}.zip`;
  const zipPath = join(outDir, zipName);
  await rm(zipPath, { force: true });
  await runCmd(["zip", "-rq", zipPath, "."], stageDir);

  const sha = await sha256File(zipPath);
  await writeFile(`${zipPath}.sha256`, `${sha}  ${zipName}\n`, "utf8");
  const size = statSync(zipPath).size;
  console.log(`Env Pack 构建完成: ${zipPath} (${formatMb(size)})`);
  console.log(`SHA256: ${sha}`);
  console.log(`包含组件: bun=${bunMeta.version}, ffmpeg=ok, ffprobe=ok, cubismCore=${cubismRel ? "included" : "omitted"}`);
}

await main();
