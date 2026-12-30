import { mkdir, cp } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const out = join(root, 'web/vendor');
await mkdir(out, { recursive: true });

/** 所有浏览器依赖本地打包；逐个版本重定向底层依赖，防止 npm 提升导致 Spine 跨版本求值。 */
async function build(entry: string, name: string, version?: string) {
  const result = await Bun.build({
    entrypoints: [entry], outdir: out, naming: `${name}.js`,
    target: 'browser', format: 'esm', minify: true,
    plugins: version ? [{
      name: `official-spine-${version}`,
      setup(builder) {
        builder.onResolve({ filter: /^@esotericsoftware\/spine-(core|webgl)$/ }, (args) => {
          const part = args.path.endsWith('core') ? 'core' : 'webgl';
          const alias = `spine-${part}-${version}`;
          const path = Bun.resolveSync(alias, root);
          return { path };
        });
      },
    }] : [],
  });
  if (!result.success) throw new AggregateError(result.logs, `播放器构建失败：${name}`);
  console.log(`${name}: ${result.outputs[0]?.size} bytes`);
}

const onlyArg = Bun.argv.slice(2).find((a) => a.startsWith('--only='))?.slice(7);
if (onlyArg !== undefined && onlyArg !== 'l2d' && onlyArg !== 'spine') {
  throw new Error(`--only 仅支持 l2d 或 spine，收到: ${onlyArg}`);
}
const buildL2d = onlyArg === undefined || onlyArg === 'l2d';
const buildSpine = onlyArg === undefined || onlyArg === 'spine';

if (buildL2d) {
  await build(join(root, 'web/players/live2d-runtime.ts'), 'live2d-runtime');
  // 官方 Framework 新版从外部加载 GLSL，随 JS 一并本地托管；不接触专有 Core。
  const fw = dirname(Bun.resolveSync('cubism-framework/package.json', root));
  await cp(join(fw, 'Shaders/WebGL'), join(out, 'cubism-shaders'), { recursive: true });
  await cp(join(fw, 'LICENSE.md'), join(out, 'cubism-framework.LICENSE'));
}
if (buildSpine) {
  for (const version of ['42', '43']) {
    const name = `spine-player-${version}`;
    const entry = Bun.resolveSync(name, root);
    await build(entry, name, version);
    const dist = dirname(entry);
    await cp(join(dist, 'spine-player.css'), join(out, `${name}.css`));
    const pkg = dirname(dist);
    await cp(join(pkg, 'LICENSE'), join(out, `${name}.LICENSE`));
  }
}
console.log(
  `已构建官方运行时（mode=${onlyArg ?? 'all'}）；${buildL2d ? 'Core 需按官方使用协议从 SDK 独立安装（非付费激活），本次构建保留本地 Core，发行授权另行判断。' : '已跳过 Cubism / Live2D runtime，仅构建 Spine 播放器。'}`,
);
