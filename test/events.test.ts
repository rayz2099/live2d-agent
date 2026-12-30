import { expect, test } from "bun:test";
import { displayOp, displayToolName, stripCanvasContextPrefix, toHistory } from "../src/agent/events";

test("工具名去掉 MCP 前缀", () => {
  expect(displayToolName("mcp__psd2live__workspace_overview")).toBe("workspace_overview");
});

test("历史回放：保留文字与图片，跳过纯工具调用的助手消息", () => {
  const h = toHistory([
    { role: "user", content: [{ type: "text", text: "改一下头发" }, { type: "image", data: "AAA", mimeType: "image/jpeg" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "1", name: "mcp__psd2live__view", arguments: { op: "render_layer" } }] },
    { role: "toolResult", toolCallId: "1", toolName: "mcp__psd2live__view", isError: false, content: [{ type: "text", text: "ok" }] },
    { role: "assistant", content: [{ type: "text", text: "好了" }] },
  ]);
  expect(h.map((i) => i.role)).toEqual(["user", "tool", "assistant"]);
  expect(h[0]!.images).toEqual([{ mimeType: "image/jpeg", data: "AAA" }]);
  expect(h[1]!.tool).toEqual({ name: "view_render_layer", isError: false });
  expect(h[1]!.toolInput).toBe(JSON.stringify({ op: "render_layer" }, null, 2));
});

test("历史回放：剥离 [画布上下文] JSON 前缀并保留原始用户 Prompt 与工具空参省略", () => {
  const raw = '[画布上下文] {"mode":"animation","time":1.2}\n\n看下当前交互演绎动作';
  expect(stripCanvasContextPrefix(raw)).toBe("看下当前交互演绎动作");
  const untouched = "[画布上下文] 普通说明文本";
  expect(stripCanvasContextPrefix(untouched)).toBe(untouched);

  const h = toHistory([
    { role: "user", content: [{ type: "text", text: raw }] },
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "l2d_get_context", arguments: {} }] },
    { role: "toolResult", toolCallId: "c1", toolName: "l2d_get_context", isError: false, content: [{ type: "text", text: '{"ok":true}' }] },
    { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "l2d_inspect", arguments: { scope: "showcase" } }] },
    { role: "toolResult", toolCallId: "c2", toolName: "l2d_inspect", isError: false, content: [{ type: "text", text: '{"score":100}' }] },
  ]);
  expect(h[0]!.text).toBe("看下当前交互演绎动作");
  expect(h[1]!.toolInput).toBeUndefined();
  expect(h[2]!.toolInput).toBe(JSON.stringify({ scope: "showcase" }, null, 2));
});

test("操作名还原：workspace_call 取 operation，族工具拼 op", () => {
  expect(displayOp("mcp__psd2live__workspace_call", { operation: "mesh_generate" })).toBe("mesh_generate");
  expect(displayOp("mcp__psd2live__view", { op: "render_model" })).toBe("view_render_model");
  expect(displayOp("mcp__psd2live__workspace_overview", { request: {} })).toBe("workspace_overview");
});
