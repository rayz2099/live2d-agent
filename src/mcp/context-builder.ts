/** 支持按需展开的 project_context 分区白名单。 */
export const CONTEXT_INCLUDES = new Set([
  "layers",
  "layers_with_bounds",
  "parameters",
  "ops",
  "prompt",
] as const);

export type ContextInclude = "layers" | "layers_with_bounds" | "parameters" | "ops" | "prompt";

const MAX_SCHEMA_DESC_CHARS = 240;
const MAX_UNION_VARIANTS = 8;

/**
 * 裁剪超大 JSON Schema（如超大联合体与深层嵌套），
 * 防止单次 tool_schema 吐出数万行把外部 Agent 上下文撑爆。
 */
export function compactJsonSchema(node: unknown, depth = 4): unknown {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => compactJsonSchema(item, depth));
  }
  const src = node as Record<string, unknown>;
  if (depth <= 0) {
    const summary: Record<string, unknown> = {};
    if (typeof src.type === "string") summary.type = src.type;
    if (typeof src.$ref === "string") summary.$ref = src.$ref;
    if (Array.isArray(src.enum)) summary.enum = src.enum;
    summary.truncated = true;
    return summary;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "description" && typeof v === "string" && v.length > MAX_SCHEMA_DESC_CHARS) {
      out[k] = `${v.slice(0, MAX_SCHEMA_DESC_CHARS)}…`;
      continue;
    }
    if ((k === "oneOf" || k === "anyOf") && Array.isArray(v) && v.length > MAX_UNION_VARIANTS) {
      out[k] = v.slice(0, 5).map((item) => compactJsonSchema(item, depth - 1));
      out[`${k}Total`] = v.length;
      out[`${k}TruncatedNote`] = `已截断其余 ${v.length - 5} 个分支；如需完整定义请传 compact:false 或直接查单个子操作`;
      continue;
    }
    if (k === "$defs" || k === "definitions") {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const defKeys = Object.keys(v as Record<string, unknown>);
        if (defKeys.length > 12) {
          out[k] = { keys: defKeys, truncated: true };
          continue;
        }
      }
    }
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = compactJsonSchema(pv, depth - 1);
      }
      out[k] = props;
      continue;
    }
    if (k === "items") {
      out[k] = compactJsonSchema(v, depth - 1);
      continue;
    }
    out[k] = compactJsonSchema(v, depth - 1);
  }
  return out;
}
