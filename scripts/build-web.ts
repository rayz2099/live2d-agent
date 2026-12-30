import { readFileSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const bone2dSrc = resolve(root, "packages/bone2d/src");
const output = resolve(root, "web/build");
const entries = ["dashboard", "workbench"].map(name => resolve(root, `web/app/${name}.tsx`));
const css = resolve(root, "web/app/styles.css");
const style = resolve(output, "app.css");
const dev = Bun.argv.includes("--development");

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 仅解析 packages/bone2d 内部使用的 `@/...` 别名，避免污染仓内其余前端模块语义。 */
function resolveBone2dAlias(specifier: string): string | null {
  const rel = specifier.slice(2);
  const candidates = ["", ".ts", ".tsx", ".css", "/index.ts", "/index.tsx"];
  for (const suffix of candidates) {
    const candidate = resolve(bone2dSrc, `${rel}${suffix}`);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/** 优先读取部署注入的提交哈希，本地构建时直接读取当前仓库短 hash。 */
function resolveGitShortHash(): string {
  const injected = process.env.LIVE2D_GIT_HASH?.trim();
  if (injected) return injected;
  const git = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: root });
  if (git.exitCode === 0) return new TextDecoder().decode(git.stdout).trim();
  return "";
}
const gitHash = resolveGitShortHash();
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version?: string };
const appVersion = typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.0.0";

// 与现有静态托管根保持一致，避免改变示例索引和本地 runtime 的路径语义。
rmSync(output, { recursive: true, force: true });
const result = await Bun.build({
  entrypoints: entries, outdir: output, target: "browser", format: "esm",
  splitting: true,
  naming: { entry: "[name].js", chunk: "[name]-[hash].js", asset: "[name]-[hash].[ext]" },
  minify: !dev, sourcemap: "linked",
  define: {
    "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production"),
    "globalThis.__APP_GIT_HASH__": JSON.stringify(gitHash),
    "globalThis.__APP_VERSION__": JSON.stringify(appVersion),
  },
  // 重型官方 runtime 保持从 /vendor 按需加载，播放器与检查器 TS 封装随前端统一编译校验。
  plugins: [
    {
      name: "vendor-runtime-boundary",
      setup(build) {
        build.onResolve({ filter: /^\/vendor\// }, args => ({ path: args.path, external: true }));
      },
    },
    {
      name: "bone2d-alias-and-i18n-jsx",
      setup(build) {
        build.onResolve({ filter: /^@\// }, args => {
          const importer = args.importer.replaceAll("\\", "/");
          if (!importer.includes("/packages/bone2d/")) return undefined;
          const resolved = resolveBone2dAlias(args.path);
          return resolved ? { path: resolved } : undefined;
        });
        build.onLoad({ filter: /[\\/]packages[\\/]bone2d[\\/]src[\\/].*\.tsx$/ }, async args => {
          const norm = args.path.replaceAll("\\", "/");
          if (norm.endsWith("/packages/bone2d/src/main.tsx")) return undefined;
          const code = await Bun.file(args.path).text();
          if (/@jsxImportSource\b/.test(code)) return { contents: code, loader: "tsx" };
          return { contents: `/** @jsxImportSource @/i18n */\n${code}`, loader: "tsx" };
        });
      },
    },
  ],
});
if (!result.success) throw new AggregateError(result.logs, "前端构建失败");
const cli = resolve(root, "node_modules/@tailwindcss/cli/dist/index.mjs");
const args = [process.execPath, cli, "-i", css, "-o", style, "--minify"];
const task = Bun.spawn(args, { cwd: root, stdout: "inherit", stderr: "inherit" });
if (await task.exited !== 0) throw new Error("前端样式构建失败");
console.info(`前端构建完成：${output}`);
