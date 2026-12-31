import { Check, Copy, RefreshCw, Settings2 } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
  type Ref,
} from "react";
import type { ProjectSummary } from "../../../src/session/store";
import { PanelHeading } from "../../shared/ui/editor";
import { Button } from "../../shared/ui/button";
import { compressImage, dataUrl, type ImageOut } from "../../shared/images";
import { useAuthSettings } from "../auth/login-gate";
import { patchSessionModel, type ModelRef } from "../settings/api";
import { ModelPicker } from "../settings/model-picker";
import { ChatController, type Message } from "./chat-model";
import { RewindMessageButton } from "./chat-rewind-button";
import { renderMarkdown } from "./markdown";
import { assessModelBaseline, buildBaselineAckKey, resolveActiveModelInfo } from "./model-baseline";
import { ModelBaselinePrompt } from "./model-baseline-prompt";
import type { BusyNotice } from "./project-helpers";
export interface Attachment { text?: string; image?: ImageOut }
export interface ChatHandle { attach(value: Attachment): void; focus(): void; abort(): void; }

export const MAX_CHAT_VIDEO_BYTES = 10 * 1024 * 1024;
const DEFAULT_VIDEO2RIG_PROMPTS: Record<"live2d-editor" | "spine-editor", string> = {
  "live2d-editor":
    "请结合当前工程与这段参考视频的动作时序、头身摆动与物理规律，通过 Live2D 编辑器工具搭建变形器、关键形与动作曲线，并执行 3×3 九宫格自检。",
  "spine-editor":
    "请结合当前工程与这段参考视频的动作节拍、骨骼层级与物理摆动，直接通过编辑器工具完成对应的骨骼搭建、约束与动画制作，并渲染关键帧检查。",
};

export interface PendingVideo {
  videoId: string;
  fileName: string;
  bytes: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  videoUrl: string;
  contactSheet: ImageOut;
  keyframes: ImageOut[];
}

export interface GlobalSkillItem {
  name: string;
  description: string;
}

const BUILTIN_SLASH_COMMANDS: readonly GlobalSkillItem[] = [
  {
    name: "clear",
    description: "清空当前对话上下文并保留项目长期记忆（自动提炼未沉淀的目标与纠偏，防止后续建模漂移）",
  },
  {
    name: "reset",
    description: "清空当前对话上下文并重置项目长期记忆，彻底从零开始",
  },
  {
    name: "memory",
    description: "查看当前项目已沉淀的长期记忆（核心目标、风格锚点与避坑记录）",
  },
  {
    name: "compact",
    description: "手动压缩当前对话上下文，折叠旧轮次工具输出与截图以提升推理速度（可附带保留重点）",
  },
];

const SLASH_QUERY_RE = /^\/([a-z0-9_-]*)$/i;

/** 按斜杠命令前缀优先匹配全局技能，供聊天输入框 / 自动补全使用。 */
function filterGlobalSkills(skills: readonly GlobalSkillItem[], query: string): GlobalSkillItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...skills];
  const prefix = skills.filter((s) => s.name.toLowerCase().startsWith(q));
  const rest = skills.filter(
    (s) => !s.name.toLowerCase().startsWith(q) && (s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)),
  );
  return [...prefix, ...rest];
}

function isVideoFile(file: File): boolean {
  return file.type.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(file.name);
}

/** 提取消息内携带的同源视频地址（支持参考视频附件或双编辑器导出 .mp4/.webm 链接，跳过 .mov ProRes 4444），在气泡中内联渲染可播放视频。 */
function extractVideoUrls(text: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const explicitRe =
    /video_url=(\/api\/sessions\/[^\s）)\]"'`,<>]+|\/api\/(?:live2d-editor\/|spine-editor\/)?projects\/[^\s）)\]"'`,<>]+\.(?:mp4|webm))/g;
  const directRe =
    /(\/api\/(?:sessions\/[^\s）)\]"'`,<>]+\/video-attachments\/[^\s）)\]"'`,<>]+|(?:live2d-editor\/|spine-editor\/)?projects\/[^\s）)\]"'`,<>]+\/exports\/download\?file=[^\s）)\]"'`,<>]+\.(?:mp4|webm)))/g;
  for (const re of [explicitRe, directRe]) {
    for (const m of text.matchAll(re)) {
      const url = m[1];
      if (url && !seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
    }
  }
  return urls;
}

/** 计时器限制在小型叶子节点内，不让 200ms 心跳重绘聊天与整个工作台。 */
function Clock({ start }: { start: number }) {
  const [now, setNow] = useState(performance.now());
  useEffect(() => { const timer = setInterval(() => setNow(performance.now()), 200); return () => clearInterval(timer); }, []);
  return <span className="ml-auto font-mono tabular-nums text-subtle">{(Math.max(0, now - start) / 1000).toFixed(1)} 秒</span>;
}

/** 轻量剪贴板复制按钮：阻止冒泡避免折叠详情卡，失败时显式反馈而非静默忽略。 */
function CopyTextButton({
  text,
  label = "复制",
  ariaLabel,
  className = "",
}: {
  text: string;
  label?: string;
  ariaLabel: string;
  className?: string;
}) {
  const [status, setStatus] = useState<"idle" | "ok" | "err">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  async function handleCopy(e: React.MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (timer.current) clearTimeout(timer.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("剪贴板不可用");
      await navigator.clipboard.writeText(text);
      setStatus("ok");
    } catch {
      setStatus("err");
    }
    timer.current = setTimeout(() => { timer.current = null; setStatus("idle"); }, 1500);
  }
  const textLabel = status === "ok" ? "已复制" : status === "err" ? "复制失败" : label;
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      title={ariaLabel}
      data-copy-state={status}
      onClick={(e) => { void handleCopy(e); }}
      className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 text-[11px] leading-none transition-colors hover:bg-accent hover:text-foreground ${status === "ok" ? "text-success" : status === "err" ? "text-danger" : "text-muted"} ${className}`}
    >
      {status === "ok" ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
      <span>{textLabel}</span>
    </button>
  );
}

/** 工具调用卡片：采用独立展开按钮与右侧复制操作区，避免原生 <summary> 内嵌按钮的折叠误触发。 */
const ToolMessageCard = memo(function ToolMessageCard({
  item,
  videos,
  images,
}: {
  item: Message;
  videos: ReactNode[];
  images: ReactNode[];
}) {
  const hasMedia = images.length > 0 || videos.length > 0;
  const hasInput = Boolean(item.toolInput);
  const hasOutput = Boolean(item.text);
  const [open, setOpen] = useState(hasMedia);
  useEffect(() => {
    if (hasMedia) setOpen(true);
  }, [hasMedia]);

  return (
    <div
      className="group rounded-md border border-border bg-surface text-xs [&_img]:mx-2 [&_img]:mb-2 [&_img]:max-w-[calc(100%-16px)]"
      data-state={item.state}
      data-tool-card="true"
      data-open={open ? "true" : "false"}
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-muted">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left"
        >
          <span className="inline-flex text-success group-data-[state=err]:text-danger group-data-[state=run]:animate-pulse group-data-[state=run]:text-warning">
            {item.state === "run" ? "◌" : item.state === "err" ? "×" : "✓"}
          </span>
          <span className="min-w-0 truncate font-mono text-foreground">{item.op}</span>
        </button>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {hasInput && <CopyTextButton text={item.toolInput!} label="复制输入" ariaLabel="复制工具输入" className="opacity-70 hover:opacity-100" />}
          {hasOutput && <CopyTextButton text={item.text} label="复制输出" ariaLabel="复制工具输出" className="opacity-70 hover:opacity-100" />}
          {item.state === "run" && item.t0 !== undefined ? <Clock start={item.t0} /> : item.ms !== undefined && <span className="font-mono text-subtle">{(item.ms / 1000).toFixed(2)} 秒</span>}
        </span>
      </div>
      {open && (
        <>
          {hasInput && (
            <div className="border-t border-border">
              <div className="flex items-center justify-between px-2 pt-1 text-[10px] font-medium text-subtle">
                <span>输入</span>
                <CopyTextButton text={item.toolInput!} label="复制输入" ariaLabel="复制工具输入" />
              </div>
              <pre className="m-0 max-h-[160px] overflow-auto px-2 pt-0.5 pb-1.5 font-mono text-[11px] leading-normal whitespace-pre-wrap text-muted [word-break:break-all]">{item.toolInput}</pre>
            </div>
          )}
          {hasOutput && (
            <div className="border-t border-border">
              <div className="flex items-center justify-between px-2 pt-1 text-[10px] font-medium text-subtle">
                <span>输出</span>
                <CopyTextButton text={item.text} label="复制输出" ariaLabel="复制工具输出" />
              </div>
              <pre className="m-0 max-h-[200px] overflow-auto px-2 pt-0.5 pb-1.5 font-mono text-[11px] leading-normal whitespace-pre-wrap text-muted [word-break:break-all]">{item.text}</pre>
            </div>
          )}
          {videos}
          {images}
        </>
      )}
    </div>
  );
});

export interface ParsedModelError {
  summary: string;
  detail: string;
}

/** 从当前会话用户消息中提取可回溯的 prompt 历史，按发送顺序合并连续重复项。 */
export function extractPromptHistory(messages: readonly Message[]): string[] {
  const list: string[] = [];
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const trimmed = msg.text.trim();
    if (!trimmed) continue;
    if (list[list.length - 1] === trimmed) continue;
    list.push(trimmed);
  }
  return list;
}

function isCursorOnFirstLine(value: string, selectionStart: number): boolean {
  if (!value) return true;
  return !value.slice(0, Math.max(0, selectionStart)).includes("\n");
}

/**
 * 识别上游模型 403/禁用/鉴权失败/未配置/提供方缺失/项目启动失败类报错，提炼简洁中文原因并保留关键原始提示，
 * 让聊天报错气泡可以直接引导画师一键跳转设置面板更换模型。
 */
export function parseChatModelError(rawText: string): ParsedModelError | null {
  const trimmed = rawText.trim();
  const isStartupFailure = /^项目启动失败[:：]/.test(trimmed);
  const body = trimmed.replace(/^(?:出错|项目启动失败)[:：]\s*/, "").trim();
  if (!body) return null;

  let detail = body;
  const jsonStart = body.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(body.slice(jsonStart)) as {
        error?: { message?: unknown; type?: unknown } | string;
        message?: unknown;
      };
      const nestedMsg =
        typeof parsed.error === "object" && parsed.error && typeof parsed.error.message === "string"
          ? parsed.error.message
          : typeof parsed.error === "string"
            ? parsed.error
            : typeof parsed.message === "string"
              ? parsed.message
              : null;
      if (nestedMsg?.trim()) {
        const prefix = body.slice(0, jsonStart).replace(/[:：\s]+$/, "");
        detail = prefix ? `${prefix}：${nestedMsg.trim()}` : nestedMsg.trim();
      }
    } catch {
      // 非合法 JSON 时保留原始报错文本，便于画师排查
    }
  }

  const lower = body.toLowerCase();
  const isForbiddenOrDisabled =
    /\b403\b/.test(lower) ||
    lower.includes("permission_error") ||
    lower.includes("forbidden") ||
    lower.includes("access denied") ||
    /\bdisabled\b/.test(lower) ||
    body.includes("已禁用") ||
    body.includes("无权");

  if (isForbiddenOrDisabled) {
    return {
      summary: "当前模型不可用或已被禁用（403 权限受限），请切换其他可用模型或检查网关权限。",
      detail,
    };
  }

  const isAuthError =
    /\b401\b/.test(lower) ||
    lower.includes("authentication_error") ||
    lower.includes("invalid_api_key") ||
    lower.includes("incorrect api key") ||
    lower.includes("invalid api key") ||
    lower.includes("unauthorized") ||
    body.includes("鉴权失败") ||
    body.includes("密钥无效");

  if (isAuthError) {
    return {
      summary: "模型 API Key 鉴权失败（401），请打开设置检查或更新网关密钥。",
      detail,
    };
  }

  const isProviderMissing =
    body.includes("未找到模型提供方") ||
    body.includes("模型提供方不存在") ||
    lower.includes("provider not found") ||
    lower.includes("unknown provider");

  if (isProviderMissing) {
    return {
      summary: "当前项目绑定的模型提供方不可用或已移除，请打开模型设置重新选择模型。",
      detail,
    };
  }

  const isModelNotFound =
    lower.includes("model_not_found") ||
    (lower.includes("model") && (lower.includes("not found") || lower.includes("does not exist"))) ||
    body.includes("模型不存在");

  if (isModelNotFound) {
    return {
      summary: "当前选中的模型在网关中不存在或已下线，请切换其他可用模型。",
      detail,
    };
  }

  const isUnconfigured =
    body.includes("未配置内置模型") ||
    body.includes("未配置模型") ||
    body.includes("未配置 API Key") ||
    body.includes("缺少 API Key") ||
    lower.includes("no provider configured") ||
    lower.includes("missing api key");

  if (isUnconfigured) {
    return {
      summary: "尚未配置可用的模型网关或 API Key，请先在设置中完成配置。",
      detail,
    };
  }

  if (isStartupFailure || body.includes("项目启动失败")) {
    return {
      summary: "项目启动失败，请检查模型配置或网关连接后重试。",
      detail,
    };
  }

  return null;
}

/** 消息引用不变时保持 Markdown 与工具详情不动，仅重绘正在流式变化的消息。 */
const MessageView = memo(function MessageView({
  item,
  enlarge,
  onOpenModelSettings,
  userIndex,
  rewindDisabled = false,
  onRewind,
}: {
  item: Message;
  enlarge(src: string): void;
  onOpenModelSettings?: () => void;
  userIndex?: number;
  rewindDisabled?: boolean;
  onRewind?: (userIndex: number) => void;
}) {
  const videoUrls = extractVideoUrls(item.text);
  const videos = videoUrls.map((url, i) => {
    const isWebm = /\.webm(?:$|[?#&])/i.test(url);
    return (
      <video
        key={`vid-${i}-${url}`}
        controls
        preload="metadata"
        playsInline
        src={url}
        className={`mt-1.5 block max-h-[240px] max-w-full rounded-md border border-border ${isWebm ? "checker-image" : "bg-black/20"}`}
      />
    );
  });
  const images = item.images.map((image, i) => <img className="checker-image mt-1.5 block max-w-full cursor-zoom-in rounded-md border border-border" key={i} src={dataUrl(image)} alt="对话图片" onClick={() => enlarge(dataUrl(image))} />);
  if (item.role === "tool") return <ToolMessageCard item={item} videos={videos} images={images} />;
  const isMultilineNote = item.kind === "note" && item.text.includes("\n");
  const markdown = (item.role === "assistant" && !item.kind) || isMultilineNote;
  const modelError = item.kind === "error" ? parseChatModelError(item.text) : null;
  const bubble = <div className={`whitespace-pre-wrap text-foreground leading-[1.6] [overflow-wrap:anywhere] data-[role=user]:rounded-[10px_10px_2px_10px] data-[role=user]:bg-primary-soft data-[role=user]:px-3 data-[role=user]:py-2 data-[role=user]:text-primary-ink data-[markdown=true]:whitespace-normal data-[kind=thinking]:max-h-[120px] data-[kind=thinking]:overflow-auto data-[kind=thinking]:border-l-2 data-[kind=thinking]:border-border data-[kind=thinking]:pl-2 data-[kind=thinking]:text-xs data-[kind=thinking]:text-subtle data-[kind=error]:rounded-md data-[kind=error]:bg-danger-soft data-[kind=error]:px-2.5 data-[kind=error]:py-2 data-[kind=error]:text-danger ${isMultilineNote ? "rounded-lg border border-border bg-surface px-3 py-2 text-xs text-muted" : "data-[kind=note]:self-center data-[kind=note]:rounded-full data-[kind=note]:bg-secondary data-[kind=note]:px-2.5 data-[kind=note]:py-0.5 data-[kind=note]:text-[11px] data-[kind=note]:text-muted"}`} data-role={item.role} data-kind={item.kind} data-markdown={markdown}>
    {markdown ? (
      <div className="md-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(item.text) }} />
    ) : modelError ? (
      <div className="flex flex-col gap-1">
        <div className="font-medium">{modelError.summary}</div>
        <div className="font-mono text-[11px] leading-snug opacity-85">{modelError.detail}</div>
        {onOpenModelSettings && (
          <div className="mt-1 flex items-center gap-2">
            <button
              type="button"
              onClick={onOpenModelSettings}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-danger/35 bg-background/90 px-2.5 py-1 text-xs font-medium text-danger transition-colors hover:bg-background"
            >
              <Settings2 size={12} aria-hidden="true" />
              <span>切换模型 / 打开设置</span>
            </button>
          </div>
        )}
      </div>
    ) : (
      item.text
    )}{videos}{images}
  </div>;
  const copyable = Boolean(item.text.trim()) && (item.role === "user" || item.kind !== "note" || isMultilineNote) && item.kind !== "hint";
  if (item.role === "user") {
    return (
      <div className="group/msg flex max-w-[88%] flex-col items-end gap-0.5 self-end">
        {bubble}
        <div className="flex items-center gap-1">
          {onRewind && userIndex !== undefined && (
            <RewindMessageButton disabled={rewindDisabled} onConfirm={() => onRewind(userIndex)} />
          )}
          {copyable && (
            <CopyTextButton text={item.text} label="复制" ariaLabel="复制提示词" className="opacity-70 transition-opacity group-hover/msg:opacity-100 focus-visible:opacity-100" />
          )}
        </div>
      </div>
    );
  }
  if (!copyable) return bubble;
  const copyAria = item.kind === "error" ? "复制报错" : item.kind === "thinking" ? "复制思考过程" : "复制回复";
  return (
    <div className="group/msg flex w-full flex-col items-start gap-0.5">
      {bubble}
      <CopyTextButton text={item.text} label="复制" ariaLabel={copyAria} className="opacity-70 transition-opacity group-hover/msg:opacity-100 focus-visible:opacity-100" />
    </div>
  );
});

/** 连接和异步图片/视频转换随项目卸载释放，引用通过明确的组件接口进入输入区。 */
export function Chat({
  id,
  changed,
  busy,
  ref,
  engine = "live2d-editor",
  providerConfigured = true,
  modelRef,
  onModelChanged,
  composerTop,
  headerRight,
  composerExtra,
  headerClassName,
  headerTitle,
  onHeaderPointerDown,
  onHeaderDoubleClick,
  handleEscape = true,
  onControllerReady,
}: {
  id: string;
  changed(): void;
  busy(value: boolean, info?: BusyNotice): void;
  ref: Ref<ChatHandle>;
  engine?: "live2d-editor" | "spine-editor";
  providerConfigured?: boolean;
  modelRef?: ModelRef | null;
  onModelChanged?(meta: ProjectSummary): void;
  composerTop?: ReactNode;
  headerRight?: ReactNode;
  composerExtra?: ReactNode;
  headerClassName?: string;
  headerTitle?: string;
  onHeaderPointerDown?: PointerEventHandler<HTMLDivElement>;
  onHeaderDoubleClick?: MouseEventHandler<HTMLDivElement>;
  handleEscape?: boolean;
  onControllerReady?(ctrl: ChatController | null): void;
}) {
  const authSettings = useAuthSettings();
  const openModelSettings = useCallback(() => {
    authSettings?.openSettings("providers");
  }, [authSettings]);
  // 通过 ref 透传最新回调，避免首帧构造 ChatController 后永久冻结初始 stageMode 闭包导致拆图页无法自动刷新。
  const changedRef = useRef(changed);
  changedRef.current = changed;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [chat] = useState(
    () =>
      new ChatController(
        () => changedRef.current(),
        (value, info) => busyRef.current(value, info),
        engine,
      ),
  );
  useEffect(() => {
    onControllerReady?.(chat);
    return () => onControllerReady?.(null);
  }, [chat, onControllerReady]);
  const state = useSyncExternalStore(chat.subscribe, chat.getSnapshot);
  const [text, setText] = useState(""); const [pending, setPending] = useState<ImageOut[]>([]);
  const [pendingVideos, setPendingVideos] = useState<PendingVideo[]>([]);
  const [videoBusy, setVideoBusy] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelNote, setModelNote] = useState("");
  const [ackedBaselineKeys, setAckedBaselineKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingBaseline, setPendingBaseline] = useState<{ key: string; reason: string; bodyText: string; images: ImageOut[] } | null>(null);
  const modelPickerWrapRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(""); const [image, enlarge] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [skills, setSkills] = useState<GlobalSkillItem[]>(() => [...BUILTIN_SLASH_COMMANDS]);
  const [slashIdx, setSlashIdx] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [historyIdx, setHistoryIdx] = useState<number | null>(null);
  const draftRef = useRef("");
  const pendingRewindRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const input = useRef<HTMLTextAreaElement>(null); const log = useRef<HTMLDivElement>(null);
  const modal = useRef<HTMLDialogElement>(null); const generation = useRef(0);
  const promptHistory = useMemo(() => extractPromptHistory(state.messages), [state.messages]);
  useEffect(() => {
    let active = true;
    fetch("/api/skills")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { skills?: GlobalSkillItem[] } | null) => {
        if (!active || !data || !Array.isArray(data.skills)) return;
        const remote = data.skills.filter((s) => typeof s?.name === "string" && typeof s?.description === "string");
        const merged = [...remote, ...BUILTIN_SLASH_COMMANDS.filter((b) => !remote.some((r) => r.name === b.name))];
        setSkills(merged);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);
  const slashMatch = SLASH_QUERY_RE.exec(text);
  const slashQuery = slashMatch ? slashMatch[1]! : null;
  const matchedSkills = slashQuery !== null ? filterGlobalSkills(skills, slashQuery) : [];
  const activeModel = resolveActiveModelInfo(
    modelRef,
    authSettings?.settingsView?.effective.defaultModel,
    authSettings?.settingsView?.effective.availableModels,
  );
  const baselineAckKey = buildBaselineAckKey(activeModel.providerId, activeModel.modelId, activeModel.reasoning);
  const baselineCheck = assessModelBaseline(activeModel.modelId, activeModel.reasoning);
  // 切换会话、模型或思考强度后收起旧确认条，避免展示过期的风险提示。
  useEffect(() => { setPendingBaseline(null); }, [baselineAckKey, id]);
  const sendLocked = !state.connected || !providerConfigured || state.externalBusy;
  const showSlashMenu = !slashDismissed && slashQuery !== null && matchedSkills.length > 0;
  const activeSlashIdx = showSlashMenu ? Math.min(slashIdx, matchedSkills.length - 1) : 0;
  const exactSlashSkill = slashQuery ? matchedSkills.find((s) => s.name.toLowerCase() === slashQuery.toLowerCase()) : undefined;

  function applySlashSkill(skill: GlobalSkillItem) {
    const next = `/${skill.name} `;
    setText(next);
    setHistoryIdx(null);
    setSlashIdx(0);
    setSlashDismissed(false);
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(next.length, next.length);
    });
  }
  const handleRewind = useCallback((userIndex: number) => {
    if (chat.rewind(userIndex)) {
      pendingRewindRef.current = true;
      setError("");
    }
  }, [chat]);
  useEffect(() => {
    chat.setOnRewind((rewoundText) => {
      const shouldFill = pendingRewindRef.current || !textRef.current.trim();
      pendingRewindRef.current = false;
      if (!shouldFill) return;
      setText(rewoundText);
      setHistoryIdx(null);
      draftRef.current = "";
      requestAnimationFrame(() => {
        const el = input.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        el.setSelectionRange(rewoundText.length, rewoundText.length);
      });
    });
    return () => chat.setOnRewind(null);
  }, [chat]);
  const handleReconnect = useCallback(() => {
    generation.current++;
    setError("");
    chat.connect(id);
  }, [chat, id]);
  useEffect(() => {
    generation.current++; chat.connect(id);
    setPending([]); setPendingVideos([]); setError("");
    setHistoryIdx(null); draftRef.current = "";
    const hide = () => { generation.current++; chat.disconnect(); };
    window.addEventListener("pagehide", hide);
    return () => { hide(); window.removeEventListener("pagehide", hide); };
  }, [chat, id]);
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [state.messages]);
  useEffect(() => {
    if (!image) return;
    const el = modal.current!; el.showModal(); return () => el.close();
  }, [image]);
  useEffect(() => {
    if (!handleEscape) return;
    const esc = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog[open]")) chat.abort();
    };
    document.addEventListener("keydown", esc); return () => document.removeEventListener("keydown", esc);
  }, [chat, handleEscape]);
  useImperativeHandle(ref, () => ({
    attach(value) {
      if (value.image) setPending(images => [...images, value.image!]);
      const el = input.current!;
      if (value.text) {
        const at = el.selectionStart; const end = el.selectionEnd; const pad = at > 0 && !/\s$/.test(text.slice(0, at)) ? " " : "";
        const insert = `${pad}${value.text} `;
        setText(text.slice(0, at) + insert + text.slice(end));
        setHistoryIdx(null);
        requestAnimationFrame(() => { if (input.current) input.current.setSelectionRange(at + insert.length, at + insert.length); });
      }
      el.focus({ preventScroll: true });
    },
    focus() {
      input.current?.focus({ preventScroll: true });
    },
    abort() {
      chat.abort();
    },
  }), [chat, text]);
  async function files(fileList: File[], fromVideo2Rig = false) {
    const gen = generation.current;
    try {
      const images: ImageOut[] = [];
      const videos: File[] = [];
      for (const file of fileList) {
        if (isVideoFile(file)) {
          videos.push(file);
        } else if (file.type.startsWith("image/")) images.push(await compressImage(file));
      }
      if (gen === generation.current && images.length) {
        setPending(prev => [...prev, ...images]);
        setError("");
      }
      for (const video of videos) {
        if (video.size > MAX_CHAT_VIDEO_BYTES) {
          if (gen === generation.current) {
            setError(`视频大小不能超过 10 MB（当前 ${(video.size / 1048576).toFixed(2)} MB）`);
          }
          continue;
        }
        if (gen === generation.current) { setVideoBusy(true); setError(""); }
        const fd = new FormData();
        fd.append("video", video);
        const res = await fetch(`/api/sessions/${id}/video-attachments`, { method: "POST", body: fd });
        const data = await res.json() as PendingVideo & { error?: string };
        if (!res.ok) throw new Error(data.error ?? `视频上传失败 HTTP ${res.status}`);
        if (gen !== generation.current) return;
        setPendingVideos(prev => [...prev, data]);
        if (fromVideo2Rig) {
          const defaultPrompt = DEFAULT_VIDEO2RIG_PROMPTS[engine];
          setText(cur => (cur.trim() ? cur : defaultPrompt));
        }
      }
    } catch (err) {
      if (gen === generation.current) setError(`附件处理失败：${(err as Error).message}`);
    } finally {
      if (gen === generation.current) setVideoBusy(false);
    }
  }
  function dispatchSend(bodyText: string, allImages: ImageOut[]) {
    if (!chat.send(bodyText, allImages)) return;
    setText(""); setPending([]); setPendingVideos([]); setError(""); setHistoryIdx(null); draftRef.current = "";
  }
  function send() {
    if (videoBusy || sendLocked) return;
    const videoNotes = pendingVideos.map(
      v => `［参考视频：${v.fileName}（video_id=${v.videoId}，时长 ${v.duration.toFixed(1)}s，分辨率 ${v.width}×${v.height}，帧率 ${v.fps}fps，video_url=${v.videoUrl}）］`,
    );
    const bodyText = [...videoNotes, text.trim()].filter(Boolean).join("\n");
    const allImages = [...pending, ...pendingVideos.flatMap(v => [v.contactSheet, ...v.keyframes.slice(0, 2)])];
    if (!bodyText && !allImages.length) return;
    if (!baselineCheck.recommended && !ackedBaselineKeys.has(baselineAckKey)) {
      setPendingBaseline({ key: baselineAckKey, reason: baselineCheck.reason ?? "", bodyText, images: allImages });
      return;
    }
    dispatchSend(bodyText, allImages);
  }
  function handleContinueBaseline() {
    if (!pendingBaseline) return;
    const target = pendingBaseline;
    setAckedBaselineKeys((prev) => new Set(prev).add(target.key));
    setPendingBaseline(null);
    dispatchSend(target.bodyText, target.images);
  }
  function handleAdjustModel() {
    setPendingBaseline(null);
    const picker = modelPickerWrapRef.current?.querySelector("select");
    if (picker instanceof HTMLSelectElement && !picker.disabled) picker.focus();
    else if (authSettings) openModelSettings();
  }
  const agentStateText = state.externalBusy
    ? "外部忙碌"
    : state.busy
      ? "工作中"
      : !providerConfigured && state.connected
        ? "外部模式"
        : state.connection;
  const inputPlaceholder = !providerConfigured
    ? "未配置内置模型：可先编辑草稿，或在设置中配置模型后发送"
    : !state.connected
      ? "连接已断开：可继续编辑草稿，恢复连接后发送（↑↓ 翻看历史）"
      : state.externalBusy
        ? "外部智能助手执行中：可先编辑草稿，待完成后发送"
        : state.busy
          ? "AI 执行中：现在发送的内容会插入当前任务，用来纠偏或补充要求"
          : engine === "spine-editor"
            ? "描述绑定或动作需求，输入 / 调用技能，↑↓ 翻历史，回车发送"
            : "描述变形器/关键形/动作需求，输入 / 调用技能，↑↓ 翻历史（回车发送）";
  const hasAvailableModels = Boolean(authSettings?.settingsView?.effective.availableModels.length);
  const showDisconnectedActions = (!state.connected && state.connection !== "连接中…") || !providerConfigured;
  return <>
    <PanelHeading
      className={headerClassName}
      title={headerTitle}
      onPointerDown={onHeaderPointerDown}
      onDoubleClick={onHeaderDoubleClick}
    >
      <b className="whitespace-nowrap shrink-0">{engine === "spine-editor" ? "智能助手" : "AI 助手"}</b>
      <span id="agent-state" className="whitespace-nowrap shrink-0 text-[11px] text-muted">{agentStateText}</span>
      {(hasAvailableModels || headerRight) && (
        <div ref={modelPickerWrapRef} data-no-drag="true" className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-1.5">
          {hasAvailableModels && (
            <ModelPicker
              compact
              ariaLabel="切换对话模型"
              value={modelRef ?? null}
              disabled={modelBusy || state.busy || state.externalBusy}
              onChange={async (next) => {
                if (!next || modelBusy) return;
                setModelBusy(true);
                setError("");
                setModelNote("");
                try {
                  const updated = await patchSessionModel(id, next);
                  onModelChanged?.(updated);
                  setModelNote(`已切换模型为 ${next.modelId}（保留当前上下文）`);
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                } finally {
                  setModelBusy(false);
                }
              }}
            />
          )}
          {headerRight && (
            <div data-no-drag="true" className="relative z-10 flex shrink-0 items-center">
              {headerRight}
            </div>
          )}
        </div>
      )}
    </PanelHeading>
    {modelNote && (
      <div className="mx-3 mt-2 rounded-md border border-border bg-secondary px-2.5 py-1 text-[11px] text-muted" role="status">
        {modelNote}
      </div>
    )}
    <div id="log" className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-auto p-3 text-[13px] select-text" ref={log}>{(() => {
      let userIdx = 0;
      const rewindDisabled = state.busy || state.externalBusy || !state.connected || !providerConfigured;
      return state.messages.map((item) => {
        const currentUserIdx = item.role === "user" ? userIdx++ : undefined;
        return (
          <MessageView
            key={item.id}
            item={item}
            enlarge={enlarge}
            onOpenModelSettings={authSettings ? openModelSettings : undefined}
            userIndex={currentUserIdx}
            rewindDisabled={rewindDisabled}
            onRewind={handleRewind}
          />
        );
      });
    })()}</div>
    {state.busy && <div id="run-bar" className="mx-3 mb-2 flex shrink-0 items-center gap-2 rounded-lg border border-warning/30 bg-warning-soft py-1.5 pr-1.5 pl-2.5 text-xs text-warning data-[stopping=true]:border-border-strong data-[stopping=true]:bg-secondary data-[stopping=true]:text-muted" data-stopping={state.stopping} data-external={state.externalBusy} role="status" aria-live="polite"><span className="size-3 shrink-0 animate-spin rounded-full border-2 border-warning/40 border-t-warning" /><span id="run-text" className="min-w-0 truncate font-medium">{state.phase}</span><Clock start={state.t0} />{!state.externalBusy && <span className="text-muted">{state.queue ? `· ${state.queue} 条待处理` : ""}</span>}<div className="flex-1" />{state.externalBusy ? <span className="shrink-0 rounded bg-warning/20 px-1.5 py-0.5 text-[10px] font-medium">外部 MCP</span> : <Button variant="stop" disabled={state.stopping} onClick={chat.abort}>{state.stopping ? "正在停止…" : "停止"}</Button>}</div>}
    {!providerConfigured && (
      <div id="external-mode-banner" role="status" className="mx-3 mb-2 rounded-lg border border-primary/25 bg-primary-soft/60 px-2.5 py-1.5 text-[11px] leading-snug text-primary-ink">
        未配置内置模型 · 当前为外部 Agent（MCP）模式，外部工具变更将自动同步到画布与面板。
      </div>
    )}
    {composerTop}
    {pendingBaseline && (
      <ModelBaselinePrompt reason={pendingBaseline.reason} onAdjustModel={handleAdjustModel} onContinue={handleContinueBaseline} />
    )}
    <div className="relative mx-3 mb-3 shrink-0 rounded-[10px] border border-border-strong bg-background transition-[border-color,box-shadow] focus-within:border-primary focus-within:ring-[3px] focus-within:ring-primary/12 data-[over=true]:border-primary data-[over=true]:bg-primary-soft" data-over={over} onDragOver={e => { if (sendLocked) return; e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={e => { e.preventDefault(); setOver(false); if (sendLocked) return; void files([...e.dataTransfer.files]); }}>
      {showSlashMenu && (
        <div
          id="slash-skills-menu"
          role="listbox"
          aria-label="全局技能命令"
          className="absolute inset-x-0 bottom-full z-20 mb-1.5 max-h-56 overflow-auto rounded-xl border border-border-strong bg-background p-1 shadow-lg"
        >
          <div className="px-2 py-1 text-[10px] text-muted">全局技能 · ↑↓ 切换 · Tab/回车 补全</div>
          {matchedSkills.map((skill, idx) => {
            const active = idx === activeSlashIdx;
            return (
              <button
                key={skill.name}
                type="button"
                role="option"
                aria-selected={active}
                className={`flex w-full flex-col gap-0.5 rounded-md border-0 px-2 py-1.5 text-left transition-colors ${active ? "bg-primary-soft text-foreground" : "bg-transparent text-foreground hover:bg-accent"}`}
                onMouseEnter={() => setSlashIdx(idx)}
                onMouseDown={(e) => { e.preventDefault(); applySlashSkill(skill); }}
              >
                <span className="font-mono text-xs font-semibold text-primary">/{skill.name}</span>
                <span className="line-clamp-2 text-[11px] leading-snug text-muted">{skill.description}</span>
              </button>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap gap-1.5 px-2 not-empty:pt-2">
        {pending.map((item, i) => <div className="relative [&_img]:size-14 [&_img]:rounded-md [&_img]:border [&_img]:border-border [&_img]:object-cover [&_button]:absolute [&_button]:-top-1.5 [&_button]:-right-1.5 [&_button]:size-[18px] [&_button]:rounded-full [&_button]:bg-foreground [&_button]:p-0 [&_button]:text-[10px] [&_button]:text-surface" key={`img-${i}`}><img src={dataUrl(item)} alt="待发送图片" onClick={() => enlarge(dataUrl(item))} /><button title="移除" onClick={() => setPending(p => p.filter((_, j) => j !== i))}>×</button></div>)}
        {pendingVideos.map((v, i) => (
          <div key={v.videoId} className="relative flex items-center gap-1.5 rounded-md border border-border bg-surface p-1 pr-2">
            <video src={v.videoUrl} muted playsInline className="h-12 w-16 rounded object-cover bg-black/20" />
            <div className="min-w-0 max-w-[130px] text-[10px] leading-tight">
              <div className="truncate font-medium text-foreground" title={v.fileName}>{v.fileName}</div>
              <div className="font-mono text-muted">{v.duration.toFixed(1)}s · {(v.bytes / 1048576).toFixed(1)}MB</div>
            </div>
            <button type="button" title="移除参考视频" className="absolute -top-1.5 -right-1.5 size-[18px] rounded-full border-0 bg-foreground p-0 text-[10px] text-surface" onClick={() => setPendingVideos(list => list.filter((_, j) => j !== i))}>×</button>
          </div>
        ))}
      </div>
      <textarea
        className="block w-full resize-none border-0 bg-transparent px-3 pt-2.5 pb-1 text-[13px] outline-none placeholder:text-subtle focus-visible:outline-none"
        id="input"
        ref={input}
        rows={3}
        value={text}
        onChange={e => {
          setText(e.target.value);
          setHistoryIdx(null);
          setSlashIdx(0);
          setSlashDismissed(false);
        }}
        placeholder={inputPlaceholder}
        onKeyDown={e => {
          if (showSlashMenu && !e.nativeEvent.isComposing) {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSlashIdx((i) => (i + 1) % matchedSkills.length);
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setSlashIdx((i) => (i - 1 + matchedSkills.length) % matchedSkills.length);
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setSlashDismissed(true);
              return;
            }
            if (e.key === "Tab") {
              e.preventDefault();
              applySlashSkill(matchedSkills[activeSlashIdx]!);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !exactSlashSkill) {
              e.preventDefault();
              applySlashSkill(matchedSkills[activeSlashIdx]!);
              return;
            }
          }
          if (!showSlashMenu && !e.nativeEvent.isComposing && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            const el = e.currentTarget;
            if (e.key === "ArrowUp" && promptHistory.length > 0) {
              const canStepUp = historyIdx !== null || text.length === 0 || isCursorOnFirstLine(text, el.selectionStart ?? 0);
              if (canStepUp) {
                e.preventDefault();
                if (historyIdx === null) {
                  draftRef.current = text;
                }
                const baseIdx = historyIdx === null ? promptHistory.length : Math.min(historyIdx, promptHistory.length - 1);
                const nextIdx = Math.max(0, baseIdx - 1);
                const nextText = promptHistory[nextIdx]!;
                setHistoryIdx(nextIdx);
                setText(nextText);
                requestAnimationFrame(() => input.current?.setSelectionRange(nextText.length, nextText.length));
                return;
              }
            }
            if (e.key === "ArrowDown" && historyIdx !== null) {
              e.preventDefault();
              if (historyIdx < promptHistory.length - 1) {
                const nextIdx = historyIdx + 1;
                const nextText = promptHistory[nextIdx]!;
                setHistoryIdx(nextIdx);
                setText(nextText);
                requestAnimationFrame(() => input.current?.setSelectionRange(nextText.length, nextText.length));
              } else {
                const restored = draftRef.current;
                setHistoryIdx(null);
                setText(restored);
                requestAnimationFrame(() => input.current?.setSelectionRange(restored.length, restored.length));
              }
              return;
            }
          }
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
        }}
        onPaste={e => { const list = [...e.clipboardData.files]; if (list.length) { e.preventDefault(); void files(list); } }}
      />
      {videoBusy && <p className="px-3 pb-1 text-[11px] text-primary">正在解析视频时序与关键帧…</p>}
      {error && <p role="alert" className="px-3 pb-1 text-[11px] text-danger">{error}</p>}
      {showDisconnectedActions && (
        <div
          data-testid="chat-composer-recovery"
          className="mx-2 mb-1.5 flex flex-wrap items-center gap-1.5 rounded-md border border-danger/25 bg-danger-soft/70 px-2 py-1 text-[11px] text-danger"
        >
          <span className="min-w-0 flex-1 truncate">
            {!state.connected ? "连接已断开，可继续编辑草稿" : "未配置可用模型，暂无法发送"}
          </span>
          {authSettings && (
            <button
              type="button"
              onClick={openModelSettings}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border border-danger/35 bg-background/90 px-2 py-0.5 text-[11px] font-medium text-danger transition-colors hover:bg-background"
            >
              <Settings2 size={11} aria-hidden="true" />
              <span>切换模型 / 打开设置</span>
            </button>
          )}
          {!state.connected && (
            <button
              type="button"
              onClick={handleReconnect}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border border-border-strong bg-background/90 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
            >
              <RefreshCw size={11} aria-hidden="true" />
              <span>重试连接</span>
            </button>
          )}
        </div>
      )}
      <div className="flex items-center gap-1.5 px-1.5 pt-1 pb-1.5">
        <label className={`inline-flex size-7 items-center justify-center rounded-md bg-transparent p-0 text-muted focus-within:outline-2 focus-within:outline-primary ${sendLocked ? "pointer-events-none opacity-45" : "cursor-pointer hover:bg-accent hover:text-foreground"}`} title="添加图片或参考视频（<=10MB）">＋<input aria-label="添加图片或视频" type="file" accept="image/*,video/mp4,video/webm,video/quicktime" multiple hidden disabled={sendLocked} onChange={e => { void files([...e.target.files!]); e.target.value = ""; }} /></label>
        <label className={`inline-flex h-7 items-center gap-1 rounded-md border border-border bg-surface px-2 text-[11px] font-medium text-foreground focus-within:outline-2 focus-within:outline-primary ${sendLocked ? "pointer-events-none opacity-45" : "cursor-pointer hover:bg-accent"}`} title="上传 10MB 以内参考视频，驱动骨骼与动作制作">{engine === "spine-editor" ? "🎞 参考视频" : "🎬 Video2建模"}<input aria-label="Video2建模" type="file" accept="video/mp4,video/webm,video/quicktime" hidden disabled={sendLocked} onChange={e => { void files([...e.target.files!], true); e.target.value = ""; }} /></label>
        {skills.length > 0 && (
          <button
            type="button"
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 font-mono text-[11px] font-medium text-foreground hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
            title="查看并插入技能命令"
            onClick={() => {
              setText("/");
              setHistoryIdx(null);
              setSlashIdx(0);
              setSlashDismissed(false);
              input.current?.focus({ preventScroll: true });
            }}
          >
            / 技能
          </button>
        )}
        {composerExtra}
        <div className="flex-1" />
        <Button id="send" disabled={sendLocked || videoBusy} onClick={send}>发送</Button>
      </div>
    </div>
    {image && <dialog ref={modal} className="m-auto max-h-[96vh] max-w-[96vw] cursor-zoom-out border-0 bg-transparent p-0 backdrop:bg-slate-900/60 [&_img]:block [&_img]:max-h-[92vh] [&_img]:max-w-[92vw] [&_img]:rounded-xl [&_img]:shadow-2xl" aria-label="对话大图" onCancel={() => enlarge(null)} onClick={() => enlarge(null)}><img src={image} alt="对话大图" /></dialog>}
  </>;
}
