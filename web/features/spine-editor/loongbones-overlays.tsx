import { Eye, EyeOff, Lock, Unlock, Layers, GitBranch, Bone, Image as ImageIcon, RotateCcw, Sparkles, ShieldAlert, Square } from "lucide-react";
import { INHERIT_MODES, type Inherit } from "../../../packages/bone2d/src/core/model";
import { setBoneProps } from "../../../packages/bone2d/src/store/boneActions";
import { docStore, useProject } from "../../../packages/bone2d/src/store/doc";
import { uiStore, useUi } from "../../../packages/bone2d/src/store/ui";
import { showAll } from "../../../packages/bone2d/src/store/visibilityActions";
import type { AgentLockState, EditorCanvasContext, EditorLeaseState } from "./types";

const INHERIT_SHORT: Record<Inherit, string> = {
  normal: "全继承",
  onlyTranslation: "仅平移",
  noRotationOrReflection: "不转",
  noScale: "不缩",
  noScaleOrReflection: "无缩反",
};

/** 1) 视口顶部非阻塞 Agent 写锁与写租约徽章（支持随时点击「中止接管」或「接管编辑权」）。 */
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
    <div className="pointer-events-none absolute top-11 left-1/2 z-40 flex -translate-x-1/2 flex-col items-center gap-1.5">
      {agentLock.locked && (
        <div
          role="status"
          data-testid="agent-write-lock-badge"
          className="pointer-events-auto flex items-center gap-2 rounded-full border border-amber-500/40 bg-white/95 px-3 py-1 text-[11px] font-medium text-amber-900 shadow-md backdrop-blur"
        >
          <Sparkles className="size-3.5 animate-pulse text-amber-600" />
          <span>助手操作中：{agentLock.label || agentLock.op}</span>
          <button
            type="button"
            onClick={onAbortLock}
            className="ml-1 inline-flex cursor-pointer items-center gap-1 rounded-full border border-rose-300 bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-700 hover:bg-rose-100"
          >
            <Square className="size-2.5 fill-current" />
            中止接管
          </button>
        </div>
      )}
      {!lease.hasLease && (
        <div
          role="alert"
          data-testid="readonly-lease-badge"
          className="pointer-events-auto flex items-center gap-2 rounded-full border border-rose-300 bg-white/95 px-3 py-1 text-[11px] font-medium text-rose-800 shadow-md backdrop-blur"
        >
          <ShieldAlert className="size-3.5 text-rose-600" />
          <span>只读视图 · {lease.reason || "另一标签页持有写入租约"}</span>
          <button
            type="button"
            onClick={onTakeoverLease}
            className="ml-1 cursor-pointer rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 hover:bg-emerald-100"
          >
            接管编辑权
          </button>
        </div>
      )}
    </div>
  );
}

/** 2) Chat 输入框上方的实时「画布上下文」联动胶囊，发送消息时自动透传给 Agent。 */
export function CanvasContextPill({ context }: { context: EditorCanvasContext }) {
  const stageText =
    context.stageMode === "decompose"
      ? "图层"
      : context.mode === "animate"
        ? "动画"
        : "装配";

  const selectionText = context.selection.bones.length
    ? `骨骼: ${context.selection.bones.map(b => b.name).join(", ")}`
    : context.selection.constraint
      ? `约束: ${context.selection.constraint.name}`
      : context.selection.slot
        ? `插槽: ${context.selection.slot.name}${context.selection.attachment ? `/${context.selection.attachment}` : ""}`
        : "未选中节点";

  return (
    <div
      data-testid="canvas-context-pill"
      className="mx-3 mb-1.5 flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-secondary px-2.5 py-1 text-[11px] text-muted"
      title="发送对话消息时会自动附带此实时画布上下文"
    >
      <span className="inline-flex items-center gap-1 rounded bg-primary/12 px-1.5 py-0.5 font-medium text-primary">
        画布上下文
      </span>
      <span className="rounded bg-background px-1.5 py-0.5 text-foreground">{stageText}</span>
      <span className="max-w-[160px] truncate text-foreground" title={selectionText}>
        {selectionText}
      </span>
      {context.animation.name && (
        <span className="rounded bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground">
          {context.animation.name} · {context.animation.time.toFixed(2)}秒
        </span>
      )}
      <span className="ml-auto font-mono text-[10px] opacity-70">
        {context.skeleton.boneCount}骨 {context.skeleton.slotCount}槽
      </span>
    </div>
  );
}

/** 3) 舞台左下角 2×4 LoongBones 骨骼/插槽显隐/锁定/继承快捷矩阵。 */
export function ViewportQuickMatrix() {
  const view = useUi(s => s.view);
  const sel = useUi(s => s.selection);
  const project = useProject();
  const doc = project.skeleton;

  const selectedBones = doc.bones.filter(b => sel.bones.includes(b.id));
  const primaryBone = selectedBones[0] ?? null;
  const selectedSlot = sel.slot ? doc.slots.find(s => s.id === sel.slot) ?? null : null;
  const anyHidden = doc.bones.some(b => b.hidden) || doc.slots.some(s => s.hidden);
  const anyLocked = doc.bones.some(b => b.locked);

  const toggleSelectedBonesHidden = () => {
    if (!selectedBones.length) {
      if (anyHidden) showAll();
      return;
    }
    const nextHidden = !selectedBones.every(b => b.hidden);
    docStore.update(nextHidden ? "隐藏选中骨骼" : "显示选中骨骼", d => {
      for (const b of d.skeleton.bones) {
        if (sel.bones.includes(b.id)) b.hidden = nextHidden;
      }
    });
  };

  const toggleSelectedBonesLocked = () => {
    if (!selectedBones.length) return;
    const nextLocked = !selectedBones.every(b => b.locked);
    docStore.update(nextLocked ? "锁定选中骨骼" : "解锁选中骨骼", d => {
      for (const b of d.skeleton.bones) {
        if (sel.bones.includes(b.id)) b.locked = nextLocked;
      }
    });
  };

  const cycleBoneInherit = () => {
    if (!primaryBone) return;
    const idx = INHERIT_MODES.indexOf(primaryBone.inherit);
    const next = INHERIT_MODES[(idx + 1) % INHERIT_MODES.length]!;
    setBoneProps(primaryBone.id, { inherit: next }, `切换继承：${INHERIT_SHORT[next]}`);
  };

  const toggleSelectedSlotHidden = () => {
    if (!selectedSlot) {
      if (anyHidden) showAll();
      return;
    }
    docStore.update(selectedSlot.hidden ? "显示插槽" : "隐藏插槽", d => {
      const target = d.skeleton.slots.find(s => s.id === selectedSlot.id);
      if (target) target.hidden = !selectedSlot.hidden;
    });
  };

  const resetAllVisibilityAndLocks = () => {
    docStore.update("全部显示并解锁", d => {
      for (const b of d.skeleton.bones) {
        b.hidden = false;
        b.locked = false;
      }
      for (const s of d.skeleton.slots) {
        s.hidden = false;
      }
    });
    uiStore.patch({ view: { ...view, bones: true, images: true, meshes: true, constraints: true } });
  };

  const cellBase =
    "flex h-6 items-center justify-center gap-1 rounded-md px-1.5 text-[10px] font-medium transition-colors cursor-pointer border";
  const activeCls = "border-emerald-600/35 bg-emerald-50 text-emerald-800 hover:bg-emerald-100";
  const mutedCls = "border-border bg-surface text-muted hover:bg-secondary hover:text-foreground";
  const warnCls = "border-amber-500/40 bg-amber-50 text-amber-800 hover:bg-amber-100";
  const disabledCls = "border-border/60 bg-surface/60 text-subtle cursor-not-allowed";

  const boneHidden = Boolean(selectedBones.length && selectedBones.every(b => b.hidden));
  const boneLocked = Boolean(selectedBones.length && selectedBones.every(b => b.locked));
  const meshAndConstraintOn = view.meshes || view.constraints;

  return (
    <div
      data-testid="viewport-quick-matrix"
      className="pointer-events-auto absolute bottom-3 left-3 z-30 grid grid-cols-4 gap-1 rounded-xl border border-border-strong bg-white/92 p-1.5 shadow-md backdrop-blur"
      title="快捷控制矩阵：第1行骨骼（显隐/隔离/锁定/继承），第2行插槽（贴图/显隐/网格约束/全显解锁）"
    >
      {/* 行 1：骨骼控制 */}
      <button
        type="button"
        className={`${cellBase} ${view.bones ? activeCls : mutedCls}`}
        title="切换视口骨骼显示"
        onClick={() => uiStore.patch({ view: { ...view, bones: !view.bones } })}
      >
        <Bone className="size-3" />
        <span>骨骼</span>
      </button>
      <button
        type="button"
        disabled={!selectedBones.length && !anyHidden}
        className={`${cellBase} ${!selectedBones.length && !anyHidden ? disabledCls : boneHidden ? warnCls : mutedCls}`}
        title={selectedBones.length ? "切换选中骨骼显隐" : "无选中骨骼"}
        onClick={toggleSelectedBonesHidden}
      >
        {boneHidden ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
        <span>骨隐</span>
      </button>
      <button
        type="button"
        disabled={!selectedBones.length}
        className={`${cellBase} ${!selectedBones.length ? disabledCls : boneLocked ? warnCls : mutedCls}`}
        title={selectedBones.length ? "锁定/解锁选中骨骼" : "请先选中骨骼"}
        onClick={toggleSelectedBonesLocked}
      >
        {boneLocked ? <Lock className="size-3" /> : <Unlock className="size-3" />}
        <span>骨锁</span>
      </button>
      <button
        type="button"
        disabled={!primaryBone}
        className={`${cellBase} ${!primaryBone ? disabledCls : primaryBone.inherit !== "normal" ? warnCls : activeCls}`}
        title={primaryBone ? `切换变换继承方式（当前：${INHERIT_SHORT[primaryBone.inherit]}）` : "请先选中骨骼以切换继承"}
        onClick={cycleBoneInherit}
      >
        <GitBranch className="size-3" />
        <span>{primaryBone ? INHERIT_SHORT[primaryBone.inherit] : "继承"}</span>
      </button>

      {/* 行 2：插槽与全局显示 */}
      <button
        type="button"
        className={`${cellBase} ${view.images ? activeCls : mutedCls}`}
        title="切换插槽贴图显示"
        onClick={() => uiStore.patch({ view: { ...view, images: !view.images } })}
      >
        <ImageIcon className="size-3" />
        <span>贴图</span>
      </button>
      <button
        type="button"
        disabled={!selectedSlot && !anyHidden}
        className={`${cellBase} ${!selectedSlot && !anyHidden ? disabledCls : selectedSlot?.hidden ? warnCls : mutedCls}`}
        title={selectedSlot ? "切换选中插槽显隐" : "无选中插槽"}
        onClick={toggleSelectedSlotHidden}
      >
        {selectedSlot?.hidden ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
        <span>槽隐</span>
      </button>
      <button
        type="button"
        className={`${cellBase} ${meshAndConstraintOn ? activeCls : mutedCls}`}
        title="同时切换网格线框与约束辅助线显示"
        onClick={() =>
          uiStore.patch({
            view: { ...view, meshes: !meshAndConstraintOn, constraints: !meshAndConstraintOn },
          })
        }
      >
        <Layers className="size-3" />
        <span>网/约</span>
      </button>
      <button
        type="button"
        className={`${cellBase} ${anyHidden || anyLocked ? warnCls : mutedCls}`}
        title="恢复全部骨骼/插槽显示并全部解锁"
        onClick={resetAllVisibilityAndLocks}
      >
        <RotateCcw className="size-3" />
        <span>全显</span>
      </button>
    </div>
  );
}
