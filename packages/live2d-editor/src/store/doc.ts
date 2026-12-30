import { applyPatches, enablePatches, produceWithPatches, setAutoFreeze } from 'immer';
import type { Draft, Patch } from 'immer';
import { createEmptyProject } from '../core/model';
import type { Live2dProject } from '../core/model';
import { useStore } from './store';
import type { Store } from './store';

enablePatches();
// 大型 4K Live2D 工程递归冻结会阻塞首笔编辑 ~99ms；由 DocStore/Immer 协议保证不可变性。
setAutoFreeze(false);

const MAX_UNDO_STEPS = 300;

interface HistoryEntry {
  label: string;
  patches: Patch[];
  inverse: Patch[];
}

/**
 * 可撤销的 Live2D 文档存储。
 * 所有文档修改均经 Immer patch 记录，单次拖拽通过 beginGesture/endGesture 合并为一条历史记录。
 */
export class DocStore implements Store<Live2dProject> {
  private state: Live2dProject = createEmptyProject();
  private listeners = new Set<() => void>();
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private gesture: { entry: HistoryEntry | null; label: string } | null = null;
  private gestureDepth = 0;

  /** 工程内容修订号：仅在模型、动画、摄影机、参数、物理等实际文档内容变动（含撤销/重做/替换）时递增。 */
  revision = 0;
  /** 保存状态修订号：仅在落盘标记 markSaved() 时递增，与文档内容版本解耦。 */
  saveRevision = 0;
  /** 每次切换整个工程时递增，让外部面板清理旧工程的临时引用。 */
  epoch = 0;
  dirty = false;

  /** 文档内容修订号语义化别名（恒等于 revision）。 */
  get documentRevision(): number {
    return this.revision;
  }

  get = (): Live2dProject => this.state;

  set = (next: Live2dProject | ((prev: Live2dProject) => Live2dProject)): void => {
    const target = typeof next === 'function' ? next(this.state) : next;
    this.replaceProject(target);
  };

  patch = (partial: Partial<Live2dProject>): void => {
    this.update('更新工程属性', (draft) => {
      Object.assign(draft, partial);
    });
  };

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  private emit(contentChanged = true): void {
    if (contentChanged) this.revision++;
    for (const listener of this.listeners) listener();
  }

  /** 替换当前工程；默认清空历史，传入 label 时可保留并作为一次可撤销导入。 */
  replaceProject(project: Live2dProject, label?: string): void {
    if (label) {
      const [next, patches, inverse] = produceWithPatches(this.state, () => project);
      if (patches.length === 0) return;
      this.state = next;
      this.dirty = true;
      this.redoStack = [];
      this.undoStack.push({ label, patches, inverse });
      if (this.undoStack.length > MAX_UNDO_STEPS) this.undoStack.shift();
      this.gesture = null;
      this.gestureDepth = 0;
      this.emit();
      return;
    }
    this.state = project;
    this.epoch++;
    this.undoStack = [];
    this.redoStack = [];
    this.gesture = null;
    this.gestureDepth = 0;
    this.dirty = false;
    this.emit();
  }

  /** 外部单一数据源（如 psd-doc 实时热刷）增量合并：递增修订号驱动重绘，但不污染 Undo/Redo 栈。 */
  syncExternal(recipe: (draft: Draft<Live2dProject>) => void, markDirty = true): boolean {
    const [next, patches] = produceWithPatches(this.state, recipe);
    if (patches.length === 0) return false;
    this.state = next;
    if (markDirty) this.dirty = true;
    this.emit(true);
    return true;
  }

  /** 使用 Immer recipe 提交一次文档变更并记录 undo/redo patch。 */
  update(label: string, recipe: (draft: Draft<Live2dProject>) => void): void {
    const [next, patches, inverse] = produceWithPatches(this.state, recipe);
    if (patches.length === 0) return;
    this.state = next;
    this.dirty = true;
    this.redoStack = [];
    if (this.gesture) {
      if (this.gesture.entry) {
        this.gesture.entry.patches.push(...patches);
        this.gesture.entry.inverse = [...inverse, ...this.gesture.entry.inverse];
      } else {
        const entry: HistoryEntry = {
          label: this.gesture.label,
          patches: [...patches],
          inverse: [...inverse],
        };
        this.gesture.entry = entry;
        this.undoStack.push(entry);
      }
    } else {
      this.undoStack.push({ label, patches, inverse });
    }
    if (this.undoStack.length > MAX_UNDO_STEPS) this.undoStack.shift();
    this.emit();
  }

  /** 标记一段连续交互手势的开始（如拖动顶点/滑块），直至匹配的 endGesture 提交为单条历史。 */
  beginGesture(label: string): void {
    if (!this.gesture) {
      this.gesture = { entry: null, label };
    }
    this.gestureDepth++;
  }

  endGesture(): void {
    if (this.gestureDepth > 0) this.gestureDepth--;
    if (this.gestureDepth === 0) this.gesture = null;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get undoLabel(): string | undefined {
    return this.undoStack[this.undoStack.length - 1]?.label;
  }

  get redoLabel(): string | undefined {
    return this.redoStack[this.redoStack.length - 1]?.label;
  }

  /** 当前可撤销历史深度，供 Turn 级 Savepoint 记录 AI 写入前基准。 */
  get undoDepth(): number {
    return this.undoStack.length;
  }

  /** 捕获当前撤销深度与修订号，用于 AI 本轮修改结束后一键回滚。 */
  captureSavepoint(): { depth: number; revision: number } {
    return { depth: this.undoStack.length, revision: this.revision };
  }

  /** 连续执行 undo 直至撤销深度回退至目标基准，返回实际回滚步数。 */
  rollbackToSavepoint(targetDepth: number): number {
    if (!Number.isInteger(targetDepth) || targetDepth < 0) return 0;
    let rolled = 0;
    while (this.undoStack.length > targetDepth) {
      this.undo();
      rolled++;
    }
    return rolled;
  }

  /** 只读预览撤销 N 步后的工程快照：克隆后逆向应用 patches，不改动当前 state/revision/历史栈。 */
  peekUndoProject(steps: number): Live2dProject {
    if (!Number.isInteger(steps) || steps < 1 || steps > this.undoStack.length) {
      throw new Error(`peekUndoProject 步数非法：${String(steps)}（当前可撤销步数 ${this.undoStack.length}）`);
    }
    let cur = structuredClone(this.state);
    for (let i = 0; i < steps; i++) {
      const entry = this.undoStack[this.undoStack.length - 1 - i]!;
      cur = applyPatches(cur, entry.inverse);
    }
    return cur;
  }

  markSaved(): void {
    if (!this.dirty) return;
    // 保存状态变化仅递增 saveRevision 并通知订阅者刷新 dirty，严禁推进 documentRevision 触发自动保存死循环。
    this.dirty = false;
    this.saveRevision++;
    this.emit(false);
  }

  undo(): void {
    this.gesture = null;
    this.gestureDepth = 0;
    const entry = this.undoStack.pop();
    if (!entry) return;
    this.state = applyPatches(this.state, entry.inverse);
    this.redoStack.push(entry);
    this.dirty = true;
    this.emit();
  }

  redo(): void {
    this.gesture = null;
    this.gestureDepth = 0;
    const entry = this.redoStack.pop();
    if (!entry) return;
    this.state = applyPatches(this.state, entry.patches);
    this.undoStack.push(entry);
    this.dirty = true;
    this.emit();
  }
}

export const docStore = new DocStore();

export function useProject(): Live2dProject {
  return useStore(docStore, (proj) => proj);
}
