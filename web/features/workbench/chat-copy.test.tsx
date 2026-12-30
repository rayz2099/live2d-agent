import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createRef } from "react";
import { Chat, type ChatHandle } from "./chat";

const win = new Window({ url: "http://localhost/projects/a" });
const globals = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  HTMLDialogElement: win.HTMLDialogElement,
  MutationObserver: win.MutationObserver,
  ResizeObserver: win.ResizeObserver,
  location: win.location,
  history: win.history,
  localStorage: win.localStorage,
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
};
const originals = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

const { render, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
const originalFetch = globalThis.fetch;
const originalWs = globalThis.WebSocket;
const originalClipboard = Object.getOwnPropertyDescriptor(win.navigator, "clipboard");

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];
  constructor() { FakeSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; }
  emit(payload: unknown) { this.onmessage?.({ data: JSON.stringify(payload) }); }
}

describe("Chat 输入/输出/Prompt 复制与划词选择", () => {
  let copied: string[] = [];
  let shouldFailClipboard = false;

  beforeEach(() => {
    copied = [];
    shouldFailClipboard = false;
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ skills: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    Object.defineProperty(win.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (shouldFailClipboard) throw new Error("permission denied");
          copied.push(text);
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWs;
    if (originalClipboard) Object.defineProperty(win.navigator, "clipboard", originalClipboard);
    else delete (win.navigator as { clipboard?: unknown }).clipboard;
  });

  afterAll(() => {
    for (const [name, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });

  test("支持复制用户 Prompt、助手 Markdown 回复、报错文本以及工具输入/输出，且 #log 开启 select-text", async () => {
    const ref = createRef<ChatHandle>();
    const view = render(<Chat ref={ref} id="p1" engine="live2d-editor" changed={() => {}} busy={() => {}} />);
    const ws = FakeSocket.instances[0]!;
    const toolInput = JSON.stringify({ scope: "showcase" }, null, 2);

    await act(async () => {
      ws.emit({
        type: "hello",
        busy: false,
        history: [
          { role: "user", text: "看下当前交互演绎这个动作", images: [] },
          {
            role: "tool",
            text: '{"score":100}',
            images: [],
            tool: { name: "l2d_inspect", isError: false },
            toolInput,
          },
          { role: "assistant", text: "## 优化建议\n- 增强头部预备动作", images: [] },
        ],
      });
      ws.emit({ type: "assistant_end", stopReason: "error", error: "Request timed out." });
    });

    const logEl = view.container.querySelector("#log")!;
    expect(logEl.className).toContain("select-text");

    // 1. 复制用户 Prompt
    const copyPromptBtn = view.getByRole("button", { name: "复制提示词" });
    fireEvent.click(copyPromptBtn);
    await waitFor(() => expect(copyPromptBtn.getAttribute("data-copy-state")).toBe("ok"));
    expect(copied.at(-1)).toBe("看下当前交互演绎这个动作");

    // 2. 复制工具输入与输出（头部快捷按钮不误触发展开/折叠，展开区同样支持分别复制输入/输出）
    const toolCard = view.container.querySelector("[data-tool-card='true']")!;
    expect(toolCard.getAttribute("data-open")).toBe("false");
    const copyToolInputBtns = view.getAllByRole("button", { name: "复制工具输入" });
    fireEvent.click(copyToolInputBtns[0]!);
    await waitFor(() => expect(copyToolInputBtns[0]!.getAttribute("data-copy-state")).toBe("ok"));
    expect(copied.at(-1)).toBe(toolInput);
    expect(toolCard.getAttribute("data-open")).toBe("false");

    const copyToolOutputBtns = view.getAllByRole("button", { name: "复制工具输出" });
    fireEvent.click(copyToolOutputBtns[0]!);
    await waitFor(() => expect(copyToolOutputBtns[0]!.getAttribute("data-copy-state")).toBe("ok"));
    expect(copied.at(-1)).toBe('{"score":100}');
    expect(toolCard.getAttribute("data-open")).toBe("false");

    fireEvent.click(view.getByRole("button", { name: /l2d_inspect/ }));
    expect(toolCard.getAttribute("data-open")).toBe("true");
    const expandedInputs = view.getAllByRole("button", { name: "复制工具输入" });
    expect(expandedInputs.length).toBe(2);
    fireEvent.click(expandedInputs[1]!);
    await waitFor(() => expect(expandedInputs[1]!.getAttribute("data-copy-state")).toBe("ok"));
    expect(copied.at(-1)).toBe(toolInput);

    // 3. 复制助手 Markdown 原始回复
    const copyReplyBtn = view.getByRole("button", { name: "复制回复" });
    fireEvent.click(copyReplyBtn);
    await waitFor(() => expect(copyReplyBtn.getAttribute("data-copy-state")).toBe("ok"));
    expect(copied.at(-1)).toBe("## 优化建议\n- 增强头部预备动作");

    // 4. 复制报错信息
    const copyErrBtn = view.getByRole("button", { name: "复制报错" });
    fireEvent.click(copyErrBtn);
    await waitFor(() => expect(copyErrBtn.getAttribute("data-copy-state")).toBe("ok"));
    expect(copied.at(-1)).toBe("出错：Request timed out.");

    // 5. 剪贴板失败时显式反馈 err 状态而非静默吞掉
    shouldFailClipboard = true;
    fireEvent.click(copyPromptBtn);
    await waitFor(() => expect(copyPromptBtn.getAttribute("data-copy-state")).toBe("err"));
    expect(copyPromptBtn.textContent).toContain("复制失败");
  });
});
