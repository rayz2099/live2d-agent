/**
 * 分级 DAG 拆层与 L2D 静态审计 Agent 工具注册模块（针孔自愈已收敛至流水线与 decompose_run_script SDK）。
 * 严格守住阶段边界：所有工具仅操作拆图层与质检报告，严禁触发建模/绑骨工具。
 */
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DecomposeService } from "../decompose";
import type { PipelineBackend, PipelineTier } from "../decompose/dag-presets";

/** 向 pi 扩展注册分级 DAG 拆层、L2D 5 项审计与蒙版针孔自愈工具。 */
export function registerDecomposePipelineTools(
  pi: ExtensionAPI,
  service: DecomposeService,
  ensureInitialized: (svc: DecomposeService) => Promise<void>,
): void {
  const autoPipelineTool = defineTool({
    name: "decompose_auto_pipeline",
    label: "执行 L2D 分级 DAG 自动拆层流水线",
    description:
      "一键执行分级 DAG 拆层（默认优先级：gemini-interactions / Nano Banana 原生多层 RGBA > ming-image 加速器[当前默认禁用]；流程：P1 全身 -> P2 五官 ∥ P3 头发 -> 后发覆盖专检衬底 -> P4 眼部精拆与左右劈分 -> 眼白针孔自愈 -> 回填前漂移审计 -> 鼻口差分重抠 -> 原画回填与假描边抑制 -> 保守重影去重 -> 残差无损打捞 -> L2D 质检）。全程保留原图全分辨率并走 SHA-256 磁盘缓存；完成后停在图层视图汇报结果，严禁擅自调用 l2d_auto_rig。",
    parameters: Type.Object({
      tier: Type.Optional(
        Type.Union([Type.Literal("standard"), Type.Literal("commercial")], {
          description: "standard=L2D实战(18-28层默认)；commercial=商业精修(追加两步口腔4件套与闭眼变体)",
        }),
      ),
      backend: Type.Optional(
        Type.Union(
          [
            Type.Literal("auto"),
            Type.Literal("ming-image"),
            Type.Literal("gemini-interactions"),
            Type.Literal("hybrid"),
          ],
          { description: "拆层后端（优先级：gemini-interactions / Nano Banana > ming-image[默认禁用]）：auto 默认优先走 Nano Banana；hybrid=P1 本地 Ming-Image + P2/P3/P4 云端并发原生 RGBA" },
        ),
      ),
      accelerator_name: Type.Optional(Type.String({ description: "可选指定 MCP 加速器名称" })),
      custom_parts: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), { description: "可选自定义部件清单（非人形/道具插画使用）" }),
      ),
      bypass_cache: Type.Optional(Type.Boolean({ description: "设为 true 强制忽略本地 SHA-256 磁盘缓存重新推理" })),
    }),
    async execute(_id, params, signal) {
      await ensureInitialized(service);
      const res = await service.runPipelineSync(
        {
          tier: (params.tier ?? "standard") as PipelineTier,
          backend: (params.backend ?? "auto") as PipelineBackend,
          ...(params.accelerator_name ? { acceleratorName: params.accelerator_name } : {}),
          ...(params.custom_parts ? { customParts: params.custom_parts } : {}),
          ...(params.bypass_cache !== undefined ? { bypassCache: params.bypass_cache } : {}),
        },
        signal,
      );
      const text = [
        `已完成 L2D 分级拆层：修订 ${res.revId}，共 ${res.layerCount} 层（档位 ${res.tier} / 后端 ${res.backendUsed}）。`,
        res.cacheHits.length > 0 ? `缓存命中阶段：${res.cacheHits.join(", ")}` : "缓存命中：无（已写入本地 SHA-256 缓存）",
        `各阶段耗时(ms)：${JSON.stringify(res.stageTimings)}`,
        ...(res.notes.length > 0 ? [`自动修复/说明：${res.notes.join("；")}`] : []),
        ...(res.l2dAudit.driftFindings && res.l2dAudit.driftFindings.length > 0
          ? [`回填前语义漂移审计（${res.l2dAudit.driftFindings.length}）：\n${res.l2dAudit.driftFindings.map((d) => `- [${d.severity}] ${d.summary}`).join("\n")}`]
          : []),
        ...(res.l2dAudit.selfHeals && res.l2dAudit.selfHeals.length > 0
          ? [`C 层确定性自愈记录（${res.l2dAudit.selfHeals.length}）：\n${res.l2dAudit.selfHeals.map((s) => `- [${s.kind}] ${s.summary}`).join("\n")}`]
          : []),
        res.l2dAudit.remediations.length > 0
          ? `待处理质检项（${res.l2dAudit.remediations.length}）：\n${res.l2dAudit.remediations.map((r) => {
              const toolHint =
                r.suggestedAction === "smart_inpaint"
                  ? "decompose_smart_inpaint"
                  : r.suggestedAction === "regenerate_layer"
                    ? "decompose_inpaint_layer"
                    : "decompose_run_script";
              return `- [${r.severity}] ${toolHint} (${r.suggestedAction}, lyid=${r.lyid}): ${r.summary}`;
            }).join("\n")}`
          : "L2D 静态质检：全部通过（无双影重叠、无后发缺口、无蒙版撕裂）。",
        "请向画师汇报上述图层与质检摘要并停下等待确认后再进入建模。",
      ].join("\n");
      return { content: [{ type: "text" as const, text }], details: res };
    },
  });

  const auditL2dTool = defineTool({
    name: "decompose_audit_l2d",
    label: "执行 L2D 防穿帮静态审计",
    description:
      "运行跨层双影重叠巡检（256 网格）、脸后后发覆盖专检（含青绿底左右移位 4 联图）与蒙版层（眼白/口腔）封闭针孔检测，返回带真实 lyid 枚举的结构化修复建议。",
    parameters: Type.Object({}),
    async execute() {
      await ensureInitialized(service);
      const res = await service.auditL2d();
      const blocks: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text" as const, text: JSON.stringify(res, null, 2) },
      ];
      if (res.rearHairDiagPath) {
        const f = Bun.file(res.rearHairDiagPath);
        if (await f.exists()) {
          blocks.push({
            type: "image" as const,
            data: Buffer.from(await f.bytes()).toString("base64"),
            mimeType: "image/png",
          });
        }
      }
      return { content: blocks, details: res };
    },
  });

  pi.registerTool(autoPipelineTool);
  pi.registerTool(auditL2dTool);
}
