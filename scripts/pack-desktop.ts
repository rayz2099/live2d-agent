import { existsSync, statSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * Lite App 桌面端组装与打包脚本：
 * 1) 按目标平台（darwin-arm64 / win32-x64）独立组装精简的 resources/app-backend/；
 * 2) 仅安装后端运行时依赖，剔除前端构建期依赖、无关平台 prebuilds 与 doom.wasm 等垃圾；
 * 3) 强制校验零禁入文件（bun / ffmpeg / ffprobe / live2dcubismcore.min.js / .venv-decompose / 密钥）；
 * 4) 调用 electron-builder 产出轻量桌面安装包。
 */

interface TargetSpec {
  id: "mac-arm64" | "win-x64";
  os: "darwin" | "win32";
  arch: "arm64" | "x64";
  ebArgs: string[];
}

const ROOT = resolve(import.meta.dir, "..");
const DESKTOP_DIR = join(ROOT, "desktop");
const RELEASE_DIR = join(ROOT, "dist-desktop", "release");
const PRODUCT_NAME = "SekiLive";

/** 仅保留后端运行时真正需要的 npm 依赖，前端依赖已打包进 web/build 与 web/vendor。 */
const BACKEND_RUNTIME_DEPS = [
  "@anthropic-ai/sandbox-runtime",
  "@earendil-works/pi-coding-agent",
  "@napi-rs/canvas",
  "@techstark/opencv-js",
  "ag-psd",
  "delaunator",
  "sharp",
  "spine-core-42",
  "spine-core-43",
] as const;

const TARGETS: Record<TargetSpec["id"], TargetSpec> = {
  "mac-arm64": {
    id: "mac-arm64",
    os: "darwin",
    arch: "arm64",
    // macOS 本机支持直接产出 dmg + zip；Linux 交叉构建（ubuntu-latest）无 hdiutil，自动切换为 zip 产物。
    ebArgs: process.platform === "darwin" ? ["--mac", "--arm64"] : ["--mac", "zip", "--arm64"],
  },
  "win-x64": {
    id: "win-x64",
    os: "win32",
    arch: "x64",
    ebArgs: ["--win", "--x64"],
  },
};

async function runCmd(cmd: string[], cwd = ROOT, extraEnv?: Record<string, string>): Promise<void> {
  console.log(`$ ${cmd.join(" ")}`);
  const proc = Bun.spawn(cmd, {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`命令执行失败 (${code}): ${cmd.join(" ")}`);
  }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const REQUIRED_PNG_ASSETS = ["icon.png", "tray-icon.png"] as const;

/**
 * 打包前校验桌面端关键 PNG 图标的魔数，防止 CI 未开启 Git LFS 拉取时把 130 字节指针文本打进安装包，
 * 导致打包后引导页 Logo 裂图及托盘/图标加载异常。
 */
async function assertValidPngAssets(): Promise<void> {
  for (const name of REQUIRED_PNG_ASSETS) {
    const filePath = join(DESKTOP_DIR, "assets", name);
    if (!existsSync(filePath)) {
      throw new Error(`桌面图标校验失败：缺少必需资源 ${filePath}`);
    }
    const buf = await readFile(filePath);
    if (buf.length < PNG_MAGIC.length || !buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
      const preview = buf.subarray(0, 64).toString("utf8").replaceAll("\n", " ");
      const lfsHint = preview.startsWith("version https://git-lfs.github.com/spec/")
        ? "（检测到 Git LFS 指针文件，请执行 git lfs pull 或在 CI checkout 中启用 lfs: true）"
        : "";
      throw new Error(
        `桌面图标校验失败：${filePath} 不是合法 PNG 文件（前 8 字节魔数不匹配，size=${buf.length}）${lfsHint}`,
      );
    }
  }
}

/** 同步 desktop/package.json 版本号与根 package.json 保持单一事实源。 */
async function syncDesktopVersion(): Promise<{ version: string; rootDeps: Record<string, string> }> {
  const rootPkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as {
    version: string;
    dependencies?: Record<string, string>;
  };
  const deskPkgPath = join(DESKTOP_DIR, "package.json");
  const deskPkg = JSON.parse(await readFile(deskPkgPath, "utf8")) as Record<string, unknown>;
  if (deskPkg.version !== rootPkg.version) {
    deskPkg.version = rootPkg.version;
    await writeFile(deskPkgPath, `${JSON.stringify(deskPkg, null, 2)}\n`, "utf8");
  }
  return { version: rootPkg.version, rootDeps: rootPkg.dependencies ?? {} };
}

/** 递归清理 node_modules 中的无关平台二进制、示例、sourcemap 与 doom.wasm 等冗余文件。 */
async function pruneNodeModules(nmDir: string, target: TargetSpec): Promise<void> {
  // 1. 删除已知重型垃圾（如 pi-coding-agent 示例中的 doom.wasm）
  const knownJunk = [
    join(nmDir, "@earendil-works", "pi-coding-agent", "examples"),
    join(nmDir, "@earendil-works", "pi-coding-agent", "docs"),
  ];
  for (const p of knownJunk) {
    await rm(p, { recursive: true, force: true });
  }

  // 2. 清理 pi-tui 中非当前目标 OS/Arch 的 native prebuilds
  const tuiNativeDir = join(nmDir, "@earendil-works", "pi-tui", "native");
  if (existsSync(tuiNativeDir)) {
    const osDirs = await readdir(tuiNativeDir);
    for (const osName of osDirs) {
      const osPath = join(tuiNativeDir, osName);
      if (osName !== target.os) {
        await rm(osPath, { recursive: true, force: true });
        continue;
      }
      const prebuildsDir = join(osPath, "prebuilds");
      if (existsSync(prebuildsDir)) {
        const expected = `${target.os}-${target.arch}`;
        for (const sub of await readdir(prebuildsDir)) {
          if (sub !== expected) {
            await rm(join(prebuildsDir, sub), { recursive: true, force: true });
          }
        }
      }
    }
  }

  // 3. 递归删除 .map、doom.wasm 以及其他平台的 *.node prebuild 目录
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__" || entry.name === "examples") {
          await rm(full, { recursive: true, force: true });
          continue;
        }
        await walk(full);
      } else if (entry.isFile()) {
        if (entry.name.endsWith(".map") || entry.name === "doom.wasm") {
          await rm(full, { force: true });
        }
      }
    }
  }
  await walk(nmDir);
}

/** 强制验收 staged app-backend 不包含 Env Pack 专属文件或本地敏感配置。 */
async function assertLiteBackendClean(backendDir: string): Promise<void> {
  const forbiddenPaths = [
    join(backendDir, "bun"),
    join(backendDir, "bun.exe"),
    join(backendDir, "bin", "ffmpeg"),
    join(backendDir, "bin", "ffmpeg.exe"),
    join(backendDir, "bin", "ffprobe"),
    join(backendDir, "bin", "ffprobe.exe"),
    join(backendDir, "web", "vendor", "live2dcubismcore.min.js"),
    join(backendDir, ".venv-decompose"),
    join(backendDir, "data"),
    join(backendDir, "config.yaml"),
    join(backendDir, ".env"),
    join(backendDir, ".mcp.json"),
    join(
      backendDir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "examples",
      "extensions",
      "doom-overlay",
      "doom",
      "build",
      "doom.wasm",
    ),
  ];
  for (const p of forbiddenPaths) {
    if (existsSync(p)) {
      throw new Error(`Lite App 校验失败：检测到禁入文件 ${p}`);
    }
  }
}

/** 计算目录总大小（字节），用于打包完成后打印精简效果。 */
async function dirSizeBytes(dir: string): Promise<number> {
  let total = 0;
  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        total += statSync(full).size;
      }
    }
  }
  await walk(dir);
  return total;
}

function formatMb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

/** 为指定目标平台组装独立的 resources/app-backend 目录。 */
async function stageBackend(
  target: TargetSpec,
  version: string,
  rootDeps: Record<string, string>,
): Promise<string> {
  // 统一写入固定路径 active/app-backend，供 electron-builder.yml 静态引用，避免环境变量模板在部分版本不展开。
  const stageDir = join(ROOT, "tmp", "desktop-stage", "active", "app-backend");
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(stageDir, { recursive: true });

  // 1. 拷贝后端源码与配置
  await cp(join(ROOT, "src"), join(stageDir, "src"), { recursive: true });
  await cp(join(ROOT, "config"), join(stageDir, "config"), { recursive: true });

  // 2. 仅拷贝 packages 的运行时源码（排除 tests/e2e/docs）
  await mkdir(join(stageDir, "packages", "live2d-editor"), { recursive: true });
  await cp(
    join(ROOT, "packages", "live2d-editor", "src"),
    join(stageDir, "packages", "live2d-editor", "src"),
    { recursive: true },
  );
  await mkdir(join(stageDir, "packages", "bone2d"), { recursive: true });
  await cp(
    join(ROOT, "packages", "bone2d", "src"),
    join(stageDir, "packages", "bone2d", "src"),
    { recursive: true },
  );
  if (existsSync(join(ROOT, "packages", "bone2d", "package.json"))) {
    await cp(
      join(ROOT, "packages", "bone2d", "package.json"),
      join(stageDir, "packages", "bone2d", "package.json"),
    );
  }

  // 3. 拷贝编译后的前端静态产物（排除 .map 与 Env Pack 专属的 live2dcubismcore.min.js）
  const stageWeb = join(stageDir, "web");
  await mkdir(stageWeb, { recursive: true });
  for (const file of ["index.html", "dashboard.html", "robots.txt"]) {
    const src = join(ROOT, "web", file);
    if (existsSync(src)) await cp(src, join(stageWeb, file));
  }
  if (existsSync(join(ROOT, "web", "css"))) {
    await cp(join(ROOT, "web", "css"), join(stageWeb, "css"), { recursive: true });
  }
  await cp(join(ROOT, "web", "build"), join(stageWeb, "build"), {
    recursive: true,
    filter: (src) => !src.endsWith(".map"),
  });
  await cp(join(ROOT, "web", "vendor"), join(stageWeb, "vendor"), {
    recursive: true,
    filter: (src) => {
      const norm = src.replaceAll("\\", "/");
      return !norm.endsWith("/live2dcubismcore.min.js") && !norm.includes("/cubism-core.");
    },
  });

  // 4. 生成精简后的后端生产 package.json 并按目标 OS/Arch 安装精简 node_modules
  const backendDeps: Record<string, string> = {};
  for (const dep of BACKEND_RUNTIME_DEPS) {
    if (rootDeps[dep]) backendDeps[dep] = rootDeps[dep];
  }
  const backendPkg = {
    name: "sekilive-backend",
    version,
    private: true,
    type: "module",
    dependencies: backendDeps,
  };
  await writeFile(join(stageDir, "package.json"), `${JSON.stringify(backendPkg, null, 2)}\n`, "utf8");

  await runCmd(
    [
      process.execPath,
      "install",
      "--production",
      `--os=${target.os}`,
      `--cpu=${target.arch}`,
      "--no-save",
    ],
    stageDir,
  );

  await pruneNodeModules(join(stageDir, "node_modules"), target);
  await assertLiteBackendClean(stageDir);

  const totalSize = await dirSizeBytes(stageDir);
  console.log(`[${target.id}] staged app-backend 完成: ${stageDir} (${formatMb(totalSize)})`);
  return stageDir;
}

/** 校验 electron-builder 产出的目录与安装包名称已对齐 SekiLive 品牌，避免产物漂移。 */
async function assertPackagedArtifacts(target: TargetSpec, dirOnly: boolean, version: string): Promise<void> {
  if (target.id === "mac-arm64") {
    const appPath = join(RELEASE_DIR, "mac-arm64", `${PRODUCT_NAME}.app`);
    if (!existsSync(appPath)) {
      throw new Error(`macOS 打包校验失败：未找到预期应用包 ${appPath}`);
    }
    if (!dirOnly) {
      const entries = await readdir(RELEASE_DIR);
      const prefix = `${PRODUCT_NAME}-${version}-mac-${target.arch}.`;
      const matched = entries.some((name) => name.startsWith(prefix) && (name.endsWith(".dmg") || name.endsWith(".zip")));
      if (!matched) {
        throw new Error(`macOS 打包校验失败：未找到前缀为 ${prefix} 的安装包产物`);
      }
    }
    return;
  }

  const exePath = join(RELEASE_DIR, "win-unpacked", `${PRODUCT_NAME}.exe`);
  if (!existsSync(exePath)) {
    throw new Error(`Windows 打包校验失败：未找到预期可执行文件 ${exePath}`);
  }
  if (!dirOnly) {
    const entries = await readdir(RELEASE_DIR);
    const matched = entries.some(
      (name) =>
        name.startsWith(`${PRODUCT_NAME}-`) &&
        name.includes(`-${version}-win-${target.arch}.`) &&
        (name.endsWith(".exe") || name.endsWith(".zip")),
    );
    if (!matched) {
      throw new Error(`Windows 打包校验失败：未找到 ${PRODUCT_NAME} v${version} win-${target.arch} 安装包产物`);
    }
  }
}

async function buildTarget(target: TargetSpec, dirOnly: boolean, version: string, rootDeps: Record<string, string>) {
  const stagedBackend = await stageBackend(target, version, rootDeps);
  const ebBin = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "electron-builder.cmd" : "electron-builder");
  if (!existsSync(ebBin)) {
    throw new Error("未找到 electron-builder，请先运行 bun install");
  }

  // 显式关闭 electron-builder 隐式发布（GitHub Release 上传由 CI workflow 统一接管），避免 git tag 触发 GH_TOKEN 校验失败。
  const args = [
    ebBin,
    "--projectDir",
    DESKTOP_DIR,
    "--config",
    join(DESKTOP_DIR, "electron-builder.yml"),
    "--publish",
    "never",
    ...target.ebArgs,
    ...(dirOnly ? ["--dir"] : []),
  ];
  await runCmd(args, ROOT, {
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
    LIVE2D_STAGED_BACKEND: stagedBackend,
  });
  await assertPackagedArtifacts(target, dirOnly, version);
}

async function main() {
  const argv = Bun.argv.slice(2);
  const wantMac = argv.includes("--mac") || argv.includes("--all");
  const wantWin = argv.includes("--win") || argv.includes("--all");
  const dirOnly = argv.includes("--dir-only");
  const skipWebBuild = argv.includes("--skip-web-build");

  const targets: TargetSpec[] = [];
  if (wantMac) targets.push(TARGETS["mac-arm64"]);
  if (wantWin) targets.push(TARGETS["win-x64"]);
  if (targets.length === 0) {
    targets.push(process.platform === "win32" ? TARGETS["win-x64"] : TARGETS["mac-arm64"]);
  }

  await assertValidPngAssets();
  const { version, rootDeps } = await syncDesktopVersion();
  if (!skipWebBuild) {
    await runCmd([process.execPath, "run", "build"], ROOT);
  }

  await mkdir(RELEASE_DIR, { recursive: true });
  for (const target of targets) {
    await buildTarget(target, dirOnly, version, rootDeps);
  }

  console.log(`\n${PRODUCT_NAME} 桌面端打包完成，产物目录: ${RELEASE_DIR}`);
  for (const name of await readdir(RELEASE_DIR)) {
    const full = join(RELEASE_DIR, name);
    const st = statSync(full);
    if (st.isFile()) {
      console.log(`  - ${name} (${formatMb(st.size)})`);
    } else if (st.isDirectory()) {
      console.log(`  - ${name}/ (${formatMb(await dirSizeBytes(full))})`);
    }
  }
}

await main();
