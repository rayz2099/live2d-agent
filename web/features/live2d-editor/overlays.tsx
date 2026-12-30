import { Check, Ghost, MessageSquareWarning, ShieldAlert, Sparkles, Square, Trash2 } from "lucide-react";
import type { AgentLockState, EditorLeaseState, L2dCanvasContext } from "./types";

/** 1) 视口顶部非阻塞写锁与单写租约徽章（跟随全局主题令牌）。 */
export function AgentWriteLockBanner({
  agentLock,
  lease,
  onAbortLock,
  onTakeoverLease,
}: {
  agentLock: AgentLockState;
  lease: EditorLeaseState;
  onAbortLock: () => void;
  onTakeoverLease: () => void;
}) {
  if (!agentLock.locked && lease.hasLease) return null;

  return (
    <div
      style={{
        position: "absolute",
        top: 12,
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 40,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 6,
        pointerEvents: "none",
      }}
    >
      {agentLock.locked && (
        <div
          role="status"
          data-testid="l2d-agent-write-lock-badge"
          style={{
            pointerEvents: "auto",
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 12px",
            borderRadius: 999,
            border: "1px solid color-mix(in srgb, var(--warn) 45%, transparent)",
            background: "color-mix(in srgb, var(--warn-soft) 94%, var(--panel))",
            color: "var(--warn)",
            fontSize: 11,
            fontWeight: 500,
            boxShadow: "0 8px 24px rgba(15, 23, 42, 0.12)",
            backdropFilter: "blur(6px)",
          }}
        >
          <Sparkles size={13} color="var(--warn)" />
          <span>助手操作中：{agentLock.label || agentLock.op}</span>
          <button
            type="button"
            onClick={onAbortLock}
            style={{
              marginLeft: 4,
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "2px 8px",
              borderRadius: 999,
              border: "1px solid color-mix(in srgb, var(--danger) 45%, transparent)",
              background: "var(--danger-soft)",
              color: "var(--danger)",
              fontSize: 10,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            <Square size={9} fill="currentColor" />
            中止接管
          </button>
        </div>
      )}

      {!lease.hasLease && (
        <div
          role="alert"
          data-testid="l2d-readonly-lease-badge"
          style={{
            pointerEvents: "auto",
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 12px",
            borderRadius: 999,
            border: "1px solid color-mix(in srgb, var(--danger) 45%, transparent)",
            background: "color-mix(in srgb, var(--danger-soft) 94%, var(--panel))",
            color: "var(--danger)",
            fontSize: 11,
            fontWeight: 500,
            boxShadow: "0 8px 24px rgba(15, 23, 42, 0.12)",
            backdropFilter: "blur(6px)",
          }}
        >
          <ShieldAlert size={13} color="var(--danger)" />
          <span>只读视图 · {lease.reason || "另一标签页持有写入租约"}</span>
          <button
            type="button"
            onClick={onTakeoverLease}
            style={{
              marginLeft: 4,
              padding: "2px 8px",
              borderRadius: 999,
              border: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)",
              background: "var(--accent-soft)",
              color: "var(--accent)",
              fontSize: 10,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            接管编辑权
          </button>
        </div>
      )}
    </div>
  );
}

/** 2) Ghost 残影候选悬浮条：支持一键将候选提交入 Undo 栈或非破坏性丢弃。 */
export function GhostPreviewBar({
  visible,
  onAccept,
  onDiscard,
}: {
  visible: boolean;
  onAccept: () => void;
  onDiscard: () => void;
}) {
  if (!visible) return null;

  return (
    <div
      role="status"
      data-testid="l2d-ghost-preview-bar"
      style={{
        position: "absolute",
        bottom: 16,
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 40,
        pointerEvents: "auto",
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        padding: "6px 12px",
        borderRadius: 999,
        border: "1px solid color-mix(in srgb, var(--primary) 45%, transparent)",
        background: "color-mix(in srgb, var(--primary-soft) 94%, var(--panel))",
        color: "var(--text)",
        fontSize: 11,
        fontWeight: 500,
        boxShadow: "0 8px 24px rgba(15, 23, 42, 0.12)",
        backdropFilter: "blur(6px)",
      }}
    >
      <Ghost size={14} color="var(--primary)" />
      <span>残影候选预览中</span>
      <button
        type="button"
        onClick={onAccept}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          padding: "3px 10px",
          borderRadius: 999,
          border: "1px solid color-mix(in srgb, var(--accent) 50%, transparent)",
          background: "var(--accent-soft)",
          color: "var(--accent)",
          fontSize: 11,
          fontWeight: 600,
          cursor: "pointer",
        }}
      >
        <Check size={12} />
        采纳候选
      </button>
      <button
        type="button"
        onClick={onDiscard}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          padding: "3px 10px",
          borderRadius: 999,
          border: "1px solid var(--border-strong)",
          background: "var(--panel)",
          color: "var(--text-2)",
          fontSize: 11,
          cursor: "pointer",
        }}
      >
        <Trash2 size={12} />
        丢弃候选
      </button>
    </div>
  );
}

/** 3) AI 输入框上方的 Live2D 实时画布上下文胶囊。 */
export function L2dCanvasContextPill({ context }: { context: L2dCanvasContext }) {
  const stageText = context.stageMode === "decompose" ? "图层" : context.mode === "animation" ? "动画" : "建模";

  const selectionText = context.selectedDeformerNames.length
    ? `变形器: ${context.selectedDeformerNames.slice(0, 2).join(", ")}`
    : context.selectedMeshNames.length
      ? `网格: ${context.selectedMeshNames.slice(0, 2).join(", ")}`
      : context.selectedPartNames.length
        ? `部件: ${context.selectedPartNames.slice(0, 2).join(", ")}`
        : "未选中节点";

  return (
    <div
      data-testid="l2d-canvas-context-pill"
      title="发送消息时会自动附带实时 Live2D 画布上下文"
      style={{
        margin: "0 12px 6px",
        padding: "5px 9px",
        borderRadius: 8,
        border: "1px solid var(--border)",
        background: "var(--panel-2)",
        color: "var(--text-2)",
        fontSize: 11,
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 6,
      }}
    >
      <span
        style={{
          padding: "1px 6px",
          borderRadius: 4,
          background: "var(--primary-soft)",
          color: "var(--primary)",
          fontWeight: 600,
        }}
      >
        画布
      </span>
      <span
        style={{
          padding: "1px 6px",
          borderRadius: 4,
          background: "var(--panel)",
          border: "1px solid var(--border)",
          color: "var(--text)",
        }}
      >
        {stageText}
      </span>
      <span
        style={{
          maxWidth: 148,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          color: "var(--text)",
        }}
        title={selectionText}
      >
        {selectionText}
      </span>
      {context.selectedParameterName && (
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            padding: "1px 6px",
            borderRadius: 4,
            background: "var(--panel)",
            border: "1px solid var(--border)",
            color: "var(--text)",
            fontFamily: "var(--mono, monospace)",
            fontSize: 10,
          }}
        >
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              background: context.selectedParameterOnKey ? "var(--accent)" : "var(--l2d-key-active, #ea580c)",
            }}
            title={context.selectedParameterOnKey ? "当前值位于关键点上" : "当前值未命中关键点"}
          />
          {context.selectedParameterName}:{" "}
          {context.selectedParameterValue !== null ? context.selectedParameterValue.toFixed(1) : "—"}
        </span>
      )}
      {context.annotationCount > 0 && (
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 3,
            padding: "1px 6px",
            borderRadius: 4,
            background: "var(--danger-soft)",
            color: "var(--danger)",
            fontSize: 10,
          }}
        >
          <MessageSquareWarning size={10} />
          {context.annotationCount} 标注
        </span>
      )}
      <span
        style={{
          marginLeft: "auto",
          fontFamily: "var(--mono, monospace)",
          fontSize: 10,
          color: "var(--text-2)",
        }}
      >
        {context.counts.meshCount}网格 {context.counts.deformerCount}变形
      </span>
    </div>
  );
}
