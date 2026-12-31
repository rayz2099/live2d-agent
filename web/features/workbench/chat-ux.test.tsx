import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createRef } from "react";
import { LoginGate } from "../auth/login-gate";
import { Chat, extractPromptHistory, parseChatModelError, type ChatHandle } from "./chat";
import { isEditableOrChatTarget } from "./layer-ps-hotkeys";

const win = new Window({ url: "http://localhost/projects/p-ux" });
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

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];
  constructor() {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
  triggerClose() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const sampleSettings = {
  settings: { providers: {}, mcp: { agentServers: [] } },
  effective: {
    defaultModel: { providerId: "work", modelId: "gpt-work" },
    providers: {
      work: {
        id: "work",
        label: "work",
        api: "openai-responses",
        baseUrl: "https://work.example.com/v1",
        apiKey: "k",
        reasoning: "medium",
        contextWindow: 1000000,
        maxTokens: 128000,
        models: [{ id: "gpt-work", name: "gpt-work" }],
        source: "system",
      },
    },
    availableModels: [
      {
        providerId: "work",
        providerLabel: "work",
        modelId: "gpt-work",
        modelName: "gpt-work",
        api: "openai-responses",
        reasoning: "medium",
        contextWindow: 1000000,
        maxTokens: 128000,
        source: "system",
      },
    ],
    mcp: { agentServers: [], decomposeAccelerators: {}, spine: null },
  },
};

describe("Chat 顶栏防折行、断连可编辑草稿、错误引导与历史 Prompt 切换", () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const path = String(input);
      if (path === "/api/health") return Response.json({ mode: "web", version: "0.0.10" });
      if (path === "/api/auth/me") return Response.json({ username: "local", authEnabled: false });
      if (path === "/api/settings") return Response.json(sampleSettings);
      if (path === "/api/skills") return Response.json({ skills: [] });
      return Response.json({});
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWs;
  });

  afterAll(() => {
    for (const [name, desc] of originals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });

  test("ArrowUp / ArrowDown 浏览历史 Prompt、暂存与恢复草稿、手动编辑退出浏览、多行非首行不误触发", async () => {
    expect(
      extractPromptHistory([
        { id: 1, role: "user", text: "第一条", images: [] },
        { id: 2, role: "assistant", text: "收到", images: [] },
        { id: 3, role: "user", text: "第二条", images: [] },
        { id: 4, role: "user", text: "第二条", images: [] },
        { id: 5, role: "user", text: "   ", images: [] },
        { id: 6, role: "user", text: "第三条", images: [] },
      ]),
    ).toEqual(["第一条", "第二条", "第三条"]);

    const ref = createRef<ChatHandle>();
    const view = render(<Chat ref={ref} id="p-hist" engine="live2d-editor" changed={() => {}} busy={() => {}} />);
    const ws = FakeSocket.instances[0]!;

    await act(async () => {
      ws.emit({
        type: "hello",
        busy: false,
        history: [
          { role: "user", text: "先做呼吸参数", images: [] },
          { role: "assistant", text: "好的", images: [] },
          { role: "user", text: "再做眨眼", images: [] },
          { role: "user", text: "再做眨眼", images: [] },
          { role: "user", text: "加个转头", images: [] },
        ],
      });
    });

    const textarea = view.container.querySelector("#input") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "未发送草稿" } });
    textarea.setSelectionRange(5, 5);

    // 连续按 ArrowUp 依次回溯并停在最早一条
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(textarea.value).toBe("加个转头");
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(textarea.value).toBe("再做眨眼");
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(textarea.value).toBe("先做呼吸参数");
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(textarea.value).toBe("先做呼吸参数");

    // 连续按 ArrowDown 依次前翻，翻到末尾自动恢复草稿
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(textarea.value).toBe("再做眨眼");
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(textarea.value).toBe("加个转头");
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(textarea.value).toBe("未发送草稿");

    // 浏览中手动修改内容后退出历史浏览索引，再按 ArrowDown 不覆盖用户输入
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(textarea.value).toBe("加个转头");
    fireEvent.change(textarea, { target: { value: "加个转头（已微调）" } });
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(textarea.value).toBe("加个转头（已微调）");

    // 多行输入且光标不在首行时，ArrowUp 不触发历史回溯；移回首行后再触发
    fireEvent.change(textarea, { target: { value: "第一行\n第二行" } });
    textarea.setSelectionRange(7, 7);
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(textarea.value).toBe("第一行\n第二行");

    textarea.setSelectionRange(2, 2);
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(textarea.value).toBe("加个转头");
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(textarea.value).toBe("第一行\n第二行");
  });

  test("连接断开与未找到模型提供方报错时：顶栏不折行、输入框可编辑草稿、仅禁发送并可一键打开模型设置与重试连接", async () => {
    const providerErr = parseChatModelError("项目启动失败：未找到模型提供方 openai-deleted");
    expect(providerErr?.summary).toContain("模型提供方");
    const startupErr = parseChatModelError("项目启动失败：后端初始化超时");
    expect(startupErr?.summary).toContain("项目启动失败");

    const ref = createRef<ChatHandle>();
    const view = render(
      <LoginGate>
        <Chat ref={ref} id="p-disc" engine="live2d-editor" changed={() => {}} busy={() => {}} />
      </LoginGate>,
    );

    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
    const ws1 = FakeSocket.instances.at(-1)!;

    await act(async () => {
      ws1.emit({ type: "fatal", error: "未找到模型提供方 openai-deleted" });
      ws1.triggerClose();
    });

    // 1. 顶栏标题与状态标签均带 whitespace-nowrap shrink-0，状态文案精简为「已断开」
    const titleEl = view.getByText("AI 助手");
    const stateEl = view.container.querySelector("#agent-state")!;
    expect(titleEl.className).toContain("whitespace-nowrap");
    expect(titleEl.className).toContain("shrink-0");
    expect(stateEl.className).toContain("whitespace-nowrap");
    expect(stateEl.className).toContain("shrink-0");
    expect(stateEl.textContent).toBe("已断开");

    // 2. 断开态输入框未 disabled，可继续输入草稿，仅禁用发送按钮
    const textarea = view.container.querySelector("#input") as HTMLTextAreaElement;
    const sendBtn = view.container.querySelector("#send") as HTMLButtonElement;
    expect(textarea.disabled).toBe(false);
    expect(sendBtn.disabled).toBe(true);
    fireEvent.change(textarea, { target: { value: "断连期间先写好草稿" } });
    expect(textarea.value).toBe("断连期间先写好草稿");

    // 3. 报错气泡识别「未找到模型提供方」并展示「切换模型 / 打开设置」按钮，点击打开 providers 设置
    await view.findByText(/当前项目绑定的模型提供方不可用或已移除/);
    const recoveryBar = view.getByTestId("chat-composer-recovery");
    expect(recoveryBar.textContent).toContain("重试连接");

    const openSettingsBtns = view.getAllByRole("button", { name: "切换模型 / 打开设置" });
    expect(openSettingsBtns.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(openSettingsBtns[0]!);
    await view.findByRole("heading", { name: "设置" });

    // 4. 点击「重试连接」发起新连接，恢复后发送按钮解锁且草稿保留
    const prevSocketCount = FakeSocket.instances.length;
    fireEvent.click(view.getByRole("button", { name: "重试连接" }));
    expect(FakeSocket.instances.length).toBe(prevSocketCount + 1);
    const ws2 = FakeSocket.instances.at(-1)!;
    await act(async () => {
      ws2.emit({ type: "hello", busy: false, history: [] });
    });
    expect(sendBtn.disabled).toBe(false);
    expect(textarea.value).toBe("断连期间先写好草稿");
    expect(stateEl.textContent).toBe("空闲");
  });

  test("用户消息旁渲染极简回退图标：二次确认后发送 rewind 协议，收到广播同步截断历史并回填原文至输入框", async () => {
    const ref = createRef<ChatHandle>();
    const view = render(<Chat ref={ref} id="p-rewind" engine="live2d-editor" changed={() => {}} busy={() => {}} />);
    const ws = FakeSocket.instances[0]!;

    await act(async () => {
      ws.emit({
        type: "hello",
        busy: false,
        history: [
          { role: "user", text: "第一轮：做基础呼吸", images: [] },
          { role: "assistant", text: "已完成基础呼吸", images: [] },
          { role: "user", text: "第二轮：发错的提示词", images: [] },
          { role: "assistant", text: "执行了错误修改", images: [] },
        ],
      });
    });

    const rewindBtns = view.getAllByRole("button", { name: "回退到此消息前" });
    expect(rewindBtns).toHaveLength(2);
    expect(rewindBtns[1]!.getAttribute("title")).toBe("回退到此消息前（撤销该消息及后续上下文）");

    // 第一次点击进入二次确认态，尚未发送 WS rewind
    fireEvent.click(rewindBtns[1]!);
    expect(ws.sent).toHaveLength(0);
    const confirmBtn = view.getByRole("button", { name: "确认回退" });
    expect(confirmBtn.textContent).toContain("确认回退？");

    // 确认后发送 { type: "rewind", userIndex: 1 }
    fireEvent.click(confirmBtn);
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([{ type: "rewind", userIndex: 1 }]);

    // 收到服务端 history_rewound 广播后：立即截断消息列表并将被撤销文本回填至输入框
    await act(async () => {
      ws.emit({
        type: "history_rewound",
        userIndex: 1,
        rewoundText: "第二轮：发错的提示词",
        history: [
          { role: "user", text: "第一轮：做基础呼吸", images: [] },
          { role: "assistant", text: "已完成基础呼吸", images: [] },
        ],
      });
    });

    const textarea = view.container.querySelector("#input") as HTMLTextAreaElement;
    const logText = view.container.querySelector("#log")!.textContent ?? "";
    expect(textarea.value).toBe("第二轮：发错的提示词");
    expect(logText).not.toContain("第二轮：发错的提示词");
    expect(logText).not.toContain("执行了错误修改");
    expect(logText).toContain("第一轮：做基础呼吸");

    // 运行态下禁用回退按钮
    await act(async () => {
      ws.emit({ type: "status", busy: true, phase: "思考中" });
    });
    const busyRewindBtn = view.getByRole("button", { name: "回退到此消息前" }) as HTMLButtonElement;
    expect(busyRewindBtn.disabled).toBe(true);
  });

  test("isEditableOrChatTarget 在 document.activeElement 为可编辑元素时保护输入与方向键", () => {
    const view = render(<textarea data-testid="focus-textarea" />);
    const textarea = view.getByTestId("focus-textarea") as HTMLTextAreaElement;
    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    expect(isEditableOrChatTarget(document.body)).toBe(true);
  });
});
