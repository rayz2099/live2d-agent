/**
 * Code Mode 拆图脚本执行工具：将多区域像素修补、差分重抠、蒙版重分配、切分、去晕与预览验证
 * 统一收敛为单次沙箱脚本调用（TS / Python 双语言），彻底消灭 N+1 零散 JSON 工具循环。
 */
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DecomposeService } from "../decompose/service";
import type { DecomposeScriptLang } from "../decompose/types";

const SCRIPT_TOOL_DESCRIPTION = [
  "在 OS 级断网沙箱（@anthropic-ai/sandbox-runtime，macOS Seatbelt / Linux bwrap）中运行 TS 或 Python 拆图脚本，一次批处理多个区域/图层并仅在显式调用 `ctx.commit(summary)` 后原子追加 1 条不可变 PSD 修订。",
  "TS SDK `ctx.ops` 已内置：擦除/还原/克隆/去晕/接缝柔化/色度键/针孔自愈/残差打捞/差分重抠/遮罩重分配/污点巡检（`applyAffineClonePatch`、`fillClosedInteriorHoles`、`eraseLayerRegion`、`restoreLayerFromSource`、`defringeRgba`、`inspectArtifacts`、`polishSeam`、`chromaKey`、`healEnclosedPinholes`、`computeMaskReassignment`、`diffMatteFromUnderlay`、`extractResidualAccessories`、`sharp`、`loadOpenCv`）；同时提供 PSD 目录分组原语 `ctx.groups`、`ctx.createGroup(name, { parentGroup?, index?, hidden? })`、`ctx.addLayer(name, rgba, { group?, ... })` 与 `ctx.moveLayers(refs, targetGroup, { index? })`（`targetGroup=null` 移回根目录，支持 \"面部/眼部\" 嵌套路径）。TS 函数体内如需额外模块请用 `await import(...)` 而非顶层 `import`。Python SDK 提供 `ctx` 读写/合成/轻量 `diff_matte`、分组原语（`ctx.groups` / `ctx.create_group` / `ctx.add_layer(..., group=...)` / `ctx.move_layers(refs, target_group)`）与 `np` / `cv2` / `PIL.Image`。",
  "不限制循环逻辑与 `ctx.preview` 张数，默认超时 120s（上限 300s）。注意：传入局部 `loadLayer()` 结果并设 `trim: true` 时保留原 `(left, top)`，传入 `loadLayerFull()` 全画布结果并设 `trim: true` 时按 `(0, 0)` 计算裁切偏移。",
  "",
  "TS 示例（`lang: \"ts\"`，已注入 `ctx` / `ctx.ops` / `canvas` / `layers` / `revId`）：",
  "```ts",
  "const orig = await ctx.loadOriginal();",
  "const { rgba: face } = await ctx.loadLayerFull('脸底');",
  "const { rgba: nm, meta } = await ctx.loadLayerFull('鼻口');",
  "const { rgba, afterRmse } = ctx.ops.diffMatteFromUnderlay({ orig, underlay: face, proposal: nm });",
  "await ctx.replaceLayer(meta.lyid, rgba, { trim: true, bleedDepth: 4 });",
  "await ctx.preview(rgba, `mouth-diff-${afterRmse}`);",
  "ctx.commit('按 |原画 - 脸底| 差分重抠鼻口');",
  "```",
  "",
  "Python 示例（`lang: \"py\"`，已注入 `ctx` / `np` / `cv2` / `Image`）：",
  "```py",
  "orig = ctx.load_original()",
  "meta, face = ctx.load_layer_full('脸底')",
  "nm_meta, nm = ctx.load_layer_full('鼻口')",
  "res = ctx.diff_matte(orig, face, support_mask=(nm[:,:,3] >= 16))",
  "ctx.replace_layer(nm_meta.lyid, res, trim=True)",
  "ctx.preview(res, 'mouth-diff-py')",
  "ctx.commit('Python 差分重抠鼻口')",
  "```",
].join("\n");

/** 向 pi 扩展注册双语言沙箱拆图脚本执行工具 `decompose_run_script`。 */
export function registerDecomposeScriptTool(
  pi: ExtensionAPI,
  service: DecomposeService,
  ensureInitialized: (svc: DecomposeService) => Promise<void>,
): void {
  const runScriptTool = defineTool({
    name: "decompose_run_script",
    label: "在沙箱中运行 TS/Python 拆图脚本（Code Mode）",
    description: SCRIPT_TOOL_DESCRIPTION,
    parameters: Type.Object({
      lang: Type.Union([Type.Literal("ts"), Type.Literal("py")], {
        description: "脚本语言：ts=Bun/TypeScript（共享 sharp/opencv-js/全部 C 层原语）；py=Python CV（pillow/numpy/opencv-python-headless）",
      }),
      code: Type.String({
        minLength: 1,
        description: "运行在 async 函数 `run(ctx)`（TS）或 `_run_user(ctx)`（Python）内的脚本正文",
      }),
      timeout_ms: Type.Optional(
        Type.Integer({
          minimum: 1000,
          maximum: 300000,
          description: "执行超时毫秒数，默认 120000，最高 300000",
        }),
      ),
    }),
    async execute(_id, params, signal) {
      await ensureInitialized(service);
      const res = await service.runScript(
        {
          lang: params.lang as DecomposeScriptLang,
          code: params.code,
          timeoutMs: params.timeout_ms,
        },
        signal,
      );
      const lines = [
        `沙箱脚本执行完成（lang=${res.lang}, ${res.elapsedMs}ms, committed=${res.committed}, revId=${res.revId ?? "无"}, ops=${res.actionsCount}, previews=${res.previews.length}）。`,
        ...(res.summary ? [`修订摘要：${res.summary}`] : []),
        ...(res.stdout ? [`stdout:\n${res.stdout}`] : []),
        ...(res.stderr ? [`stderr:\n${res.stderr}`] : []),
      ];
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text" as const, text: lines.join("\n") },
      ];
      for (const pv of res.previews) {
        content.push({ type: "image" as const, data: pv.dataBase64, mimeType: pv.mimeType });
      }
      return {
        content,
        details: {
          lang: res.lang,
          committed: res.committed,
          revId: res.revId,
          summary: res.summary,
          actionsCount: res.actionsCount,
          elapsedMs: res.elapsedMs,
          previewCount: res.previews.length,
        },
      };
    },
  });

  pi.registerTool(runScriptTool);
}
