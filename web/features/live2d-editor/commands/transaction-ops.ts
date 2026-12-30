/**
 * 跨工具原子事务与 dryRun previewToken 管理器（l2d_transaction）。
 *
 * 类似于后端数据库的事务 + MVCC 乐观锁：
 * 1) begin 记录 savepoint 深度与基准 revision，允许跨多个 l2d_* 写工具累积操作；
 * 2) commit 在无并发外部改动时折叠为单步共享 Undo 记录；
 * 3) rollback 严格校验 revision 一致性，避免误撤销画师在浏览器并发完成的编辑；
 * 4) previewToken 绑定签发时的 revision 与规范化 args，确保预览与正式提交绝对一致。
 */

import type { Live2dProject } from "../../../../packages/live2d-editor/src/core/model";
import { analyzeClipMotion } from "../../../../packages/live2d-editor/src/core/motionAnalysis";
import { validateProject } from "../../../../packages/live2d-editor/src/core/validate";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";
import { assertAllowedKeys } from "./motion-analysis-ops";

interface ActiveTransaction {
  txId: string;
  projectId: string;
  label: string;
  savepointDepth: number;
  baseRevision: number;
  lastKnownRevision: number;
  /** 保存 begin 时的深拷贝，避免超过 300 步 Undo 栈淘汰后 rollback 静默失效。 */
  baseProject: Live2dProject;
  ops: string[];
  startedAt: number;
  lastValidation: { geometry: boolean; motion: boolean; includePhysics?: boolean; passed: boolean } | null;
}

interface PreviewTokenEntry {
  token: string;
  projectId: string;
  op: string;
  args: Record<string, unknown>;
  baseRevision: number;
  createdAt: number;
  expiresAt: number;
}

export type RpcReplayExecutor = (
  op: string,
  rawArgs: Record<string, unknown>,
  deps: L2dCommandDeps,
) => Promise<L2dRpcOutput>;

const MAX_PREVIEW_TOKENS = 30;
const PREVIEW_TTL_MS = 10 * 60 * 1000;

function makeId(prefix: string): string {
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function stripDryRunFlags(raw: Record<string, unknown>): Record<string, unknown> {
  const cloned = structuredClone(raw);
  if ("dryRun" in cloned) cloned.dryRun = false;
  if (Array.isArray(cloned.ops)) {
    for (const item of cloned.ops) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        if ("dryRun" in obj) obj.dryRun = false;
      }
    }
  }
  return cloned;
}

export class TransactionManager {
  private readonly activeByProject = new Map<string, ActiveTransaction>();
  private readonly previews = new Map<string, PreviewTokenEntry>();

  private pruneExpiredPreviews(now = Date.now()): void {
    for (const [key, entry] of this.previews.entries()) {
      if (entry.expiresAt <= now) this.previews.delete(key);
    }
    while (this.previews.size > MAX_PREVIEW_TOKENS) {
      const oldestKey = this.previews.keys().next().value;
      if (!oldestKey) break;
      this.previews.delete(oldestKey);
    }
  }

  getActive(projectId: string): ActiveTransaction | null {
    return this.activeByProject.get(projectId) ?? null;
  }

  countPreviews(projectId: string): number {
    this.pruneExpiredPreviews();
    let count = 0;
    for (const entry of this.previews.values()) {
      if (entry.projectId === projectId) count++;
    }
    return count;
  }

  begin(projectId: string, opts: { label?: string; expectedRevision?: number }): ActiveTransaction {
    if (this.activeByProject.has(projectId)) {
      const cur = this.activeByProject.get(projectId)!;
      throw new Error(`当前工程已存在活跃事务 ${cur.txId}（"${cur.label}"），请先 commit 或 rollback`);
    }
    if (opts.expectedRevision !== undefined && docStore.revision !== opts.expectedRevision) {
      throw new Error(
        `REVISION_CONFLICT：期望版本 ${opts.expectedRevision}，当前版本 ${docStore.revision}，已阻止开启事务`,
      );
    }
    const sp = docStore.captureSavepoint();
    const tx: ActiveTransaction = {
      txId: makeId("tx"),
      projectId,
      label: opts.label?.trim() || "AI: 跨工具事务",
      savepointDepth: sp.depth,
      baseRevision: sp.revision,
      lastKnownRevision: sp.revision,
      baseProject: structuredClone(docStore.get()),
      ops: [],
      startedAt: Date.now(),
      lastValidation: null,
    };
    this.activeByProject.set(projectId, tx);
    return tx;
  }

  recordMutation(projectId: string, op: string, nextRevision: number): void {
    const tx = this.activeByProject.get(projectId);
    if (!tx) return;
    tx.ops.push(op);
    tx.lastKnownRevision = nextRevision;
    tx.lastValidation = null;
  }

  private requireTx(projectId: string, txId?: string): ActiveTransaction {
    const tx = this.activeByProject.get(projectId);
    if (!tx) throw new Error("当前工程没有活跃事务");
    if (txId && tx.txId !== txId) {
      throw new Error(`事务 ID 不匹配：当前活跃 ${tx.txId}，传入 ${txId}`);
    }
    return tx;
  }

  validate(
    projectId: string,
    opts: { txId?: string; validateGeometry?: boolean; validateMotion?: boolean; clipId?: string; includePhysics?: boolean },
  ) {
    const tx = opts.txId ? this.requireTx(projectId, opts.txId) : this.activeByProject.get(projectId) ?? null;
    const project = docStore.get();
    const doGeom = opts.validateGeometry !== false;
    const doMotion = opts.validateMotion === true;
    const includePhysics = opts.includePhysics !== false;
    const geomReport = doGeom ? validateProject(project) : null;
    const motionReport = doMotion ? analyzeClipMotion(project, { clipId: opts.clipId, includePhysics }) : null;
    const motionErrors = motionReport
      ? motionReport.issues.filter((i) => i.severity === "high").length
      : 0;
    const valid = (geomReport ? geomReport.valid : true) && motionErrors === 0;
    if (tx) tx.lastValidation = { geometry: doGeom, motion: doMotion, includePhysics, passed: valid };
    return {
      ok: true,
      valid,
      revision: docStore.documentRevision,
      documentRevision: docStore.documentRevision,
      ...(tx ? { txId: tx.txId, opCount: tx.ops.length } : {}),
      ...(geomReport ? { geometry: { valid: geomReport.valid, issueCount: geomReport.issues.length, issues: geomReport.issues } } : {}),
      ...(motionReport
        ? {
            motion: {
              includePhysics,
              sampleCount: motionReport.frameCount,
              highIssueCount: motionErrors,
              issueCount: motionReport.issues.length,
              issues: motionReport.issues.slice(0, 20),
            },
          }
        : {}),
    };
  }

  async commit(
    projectId: string,
    opts: { txId: string; requireValid?: boolean; checkpointLabel?: string },
    deps: L2dCommandDeps,
  ) {
    const tx = this.requireTx(projectId, opts.txId);
    if (docStore.revision !== tx.lastKnownRevision) {
      throw new Error(
        `REVISION_CONFLICT：事务 ${tx.txId} 期望版本 ${tx.lastKnownRevision}，但当前工程已被并发修改至 ${docStore.revision}，已拒绝提交`,
      );
    }
    if (opts.requireValid === true) {
      if (tx.lastValidation && tx.lastValidation.motion && !tx.lastValidation.passed) {
        throw new Error(`事务最近一次动态校验未通过，请修复问题后重新 validate 再提交`);
      }
      if (!tx.lastValidation || !tx.lastValidation.geometry) {
        // 跳过几何校验的 validate 结论不能放行 requireValid，强制现场补跑几何校验。
        const res = this.validate(projectId, { txId: tx.txId, validateGeometry: true });
        if (!res.valid) throw new Error(`事务校验未通过（${res.geometry?.issueCount ?? 0} 个问题），已阻止提交`);
      } else if (!tx.lastValidation.passed) {
        throw new Error(`事务最近一次校验未通过，请修复问题后重新 validate 再提交`);
      }
    }

    const hadMutations = docStore.revision !== tx.baseRevision;
    let foldedSteps = 0;
    if (hadMutations && docStore.undoDepth > tx.savepointDepth) {
      // 把事务内跨工具的多条 undo patch 合并为 1 步共享 Undo 记录，保持画师 Ctrl+Z 体验干净。
      const finalClone = structuredClone(docStore.get());
      foldedSteps = docStore.rollbackToSavepoint(tx.savepointDepth);
      docStore.replaceProject(finalClone, tx.label);
    }

    this.activeByProject.delete(projectId);
    let checkpointSaved = false;
    if (opts.checkpointLabel && opts.checkpointLabel.trim()) {
      checkpointSaved = await deps.flushSnapshot(opts.checkpointLabel.trim());
    }

    return {
      ok: true,
      action: "commit",
      txId: tx.txId,
      label: tx.label,
      opCount: tx.ops.length,
      ops: [...tx.ops],
      foldedUndoSteps: foldedSteps,
      revision: docStore.documentRevision,
      documentRevision: docStore.documentRevision,
      checkpointSaved,
    };
  }

  /** 安全释放事务：保留当前全部工程内容与撤销栈，不因外部冲突回退任何修改。 */
  async closeKeepChanges(
    projectId: string,
    opts: { txId: string; checkpointLabel?: string },
    deps: L2dCommandDeps,
  ) {
    const tx = this.requireTx(projectId, opts.txId);
    const hadExternalChanges = docStore.documentRevision !== tx.lastKnownRevision;
    this.activeByProject.delete(projectId);
    let checkpointSaved = false;
    if (opts.checkpointLabel && opts.checkpointLabel.trim()) {
      checkpointSaved = await deps.flushSnapshot(opts.checkpointLabel.trim());
    }
    return {
      ok: true,
      action: "close_keep_changes",
      txId: tx.txId,
      label: tx.label,
      opCount: tx.ops.length,
      ops: [...tx.ops],
      hadExternalChanges,
      revision: docStore.documentRevision,
      documentRevision: docStore.documentRevision,
      checkpointSaved,
    };
  }

  rollback(projectId: string, opts: { txId: string; force?: boolean }) {
    const tx = this.requireTx(projectId, opts.txId);
    if (!opts.force && docStore.revision !== tx.lastKnownRevision) {
      throw new Error(
        `REVISION_CONFLICT：事务 ${tx.txId} 期间检测到外部并发改动（事务末版本 ${tx.lastKnownRevision}，当前 ${docStore.revision}），已拒绝盲目回滚以防误删画师操作；若确认强制丢弃请传 force=true`,
      );
    }
    let rolledSteps = 0;
    if (docStore.undoDepth > tx.savepointDepth) {
      rolledSteps = docStore.rollbackToSavepoint(tx.savepointDepth);
    } else if (docStore.revision !== tx.baseRevision) {
      docStore.replaceProject(structuredClone(tx.baseProject), `${tx.label} (回滚)`);
      rolledSteps = 1;
    }
    this.activeByProject.delete(projectId);
    return {
      ok: true,
      action: "rollback",
      txId: tx.txId,
      label: tx.label,
      rolledUndoSteps: rolledSteps,
      revision: docStore.documentRevision,
      documentRevision: docStore.documentRevision,
    };
  }

  issuePreviewToken(projectId: string, op: string, rawArgs: Record<string, unknown>): string {
    const now = Date.now();
    this.pruneExpiredPreviews(now);
    const token = makeId("prv");
    this.previews.set(token, {
      token,
      projectId,
      op,
      args: stripDryRunFlags(rawArgs),
      baseRevision: docStore.revision,
      createdAt: now,
      expiresAt: now + PREVIEW_TTL_MS,
    });
    this.pruneExpiredPreviews(now);
    return token;
  }

  async applyPreview(
    projectId: string,
    previewToken: string,
    deps: L2dCommandDeps,
    replay: RpcReplayExecutor,
  ): Promise<L2dRpcOutput> {
    this.pruneExpiredPreviews();
    const entry = this.previews.get(previewToken);
    if (!entry || entry.projectId !== projectId) {
      throw new Error(`previewToken 无效或已过期：${previewToken}`);
    }
    if (docStore.revision !== entry.baseRevision) {
      this.previews.delete(previewToken);
      throw new Error(
        `REVISION_CONFLICT：previewToken ${previewToken} 基于版本 ${entry.baseRevision} 生成，当前版本已变更为 ${docStore.revision}，请重新执行 dryRun 预览`,
      );
    }
    this.previews.delete(previewToken);
    const replayOut = await replay(entry.op, entry.args, deps);
    const baseObj = replayOut.result && typeof replayOut.result === "object" && !Array.isArray(replayOut.result)
      ? (replayOut.result as Record<string, unknown>)
      : { ok: true, value: replayOut.result };
    return {
      ...replayOut,
      result: {
        ...baseObj,
        appliedFromPreviewToken: previewToken,
        replayedOp: entry.op,
        revision: docStore.documentRevision,
        documentRevision: docStore.documentRevision,
      },
    };
  }

  clearProject(projectId: string): void {
    this.activeByProject.delete(projectId);
    for (const [token, entry] of this.previews.entries()) {
      if (entry.projectId === projectId) this.previews.delete(token);
    }
  }
}

export const txManager = new TransactionManager();

const TX_BEGIN_ALLOWED = new Set(["action", "label", "expectedRevision"]);
const TX_STATUS_ALLOWED = new Set(["action", "txId"]);
const TX_VALIDATE_ALLOWED = new Set(["action", "txId", "validateGeometry", "validateMotion", "clipId", "clip", "includePhysics"]);
const TX_COMMIT_ALLOWED = new Set(["action", "txId", "requireValid", "checkpointLabel"]);
const TX_ROLLBACK_ALLOWED = new Set(["action", "txId", "force"]);
const TX_CLOSE_KEEP_ALLOWED = new Set(["action", "txId", "checkpointLabel"]);
const TX_APPLY_ALLOWED = new Set(["action", "previewToken"]);

/** l2d_transaction：分发 begin/status/validate/commit/rollback/close_keep_changes/apply_preview 操作。 */
export async function execTransaction(
  args: Record<string, unknown>,
  deps: L2dCommandDeps,
  replay: RpcReplayExecutor,
): Promise<L2dRpcOutput> {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  switch (action) {
    case "begin": {
      assertAllowedKeys(args, TX_BEGIN_ALLOWED, "l2d_transaction.begin");
      let expectedRevision: number | undefined;
      if (args.expectedRevision !== undefined) {
        if (typeof args.expectedRevision !== "number" || !Number.isInteger(args.expectedRevision)) {
          throw new Error("l2d_transaction.begin.expectedRevision 必须是整数");
        }
        expectedRevision = args.expectedRevision;
      }
      const tx = txManager.begin(deps.projectId, {
        label: typeof args.label === "string" ? args.label : undefined,
        expectedRevision,
      });
      return {
        result: {
          ok: true,
          action: "begin",
          txId: tx.txId,
          label: tx.label,
          baseRevision: tx.baseRevision,
          revision: docStore.documentRevision,
          documentRevision: docStore.documentRevision,
        },
      };
    }
    case "status": {
      assertAllowedKeys(args, TX_STATUS_ALLOWED, "l2d_transaction.status");
      const tx = txManager.getActive(deps.projectId);
      if (typeof args.txId === "string" && args.txId && tx && tx.txId !== args.txId) {
        throw new Error(`事务 ID 不匹配：当前活跃 ${tx.txId}，传入 ${args.txId}`);
      }
      return {
        result: {
          ok: true,
          action: "status",
          active: Boolean(tx),
          revision: docStore.documentRevision,
          documentRevision: docStore.documentRevision,
          pendingPreviews: txManager.countPreviews(deps.projectId),
          ...(tx
            ? {
                txId: tx.txId,
                label: tx.label,
                baseRevision: tx.baseRevision,
                lastKnownRevision: tx.lastKnownRevision,
                opCount: tx.ops.length,
                ops: [...tx.ops],
                lastValidation: tx.lastValidation,
                lastValidationPassed: tx.lastValidation?.passed ?? null,
                externalConflict: docStore.revision !== tx.lastKnownRevision,
              }
            : {}),
        },
      };
    }
    case "validate": {
      assertAllowedKeys(args, TX_VALIDATE_ALLOWED, "l2d_transaction.validate");
      if (args.includePhysics !== undefined && typeof args.includePhysics !== "boolean") {
        throw new Error(`l2d_transaction.validate.includePhysics 必须是 boolean（收到 ${typeof args.includePhysics}）`);
      }
      const clipId =
        typeof args.clipId === "string" ? args.clipId : typeof args.clip === "string" ? args.clip : undefined;
      return {
        result: txManager.validate(deps.projectId, {
          txId: typeof args.txId === "string" ? args.txId : undefined,
          validateGeometry: typeof args.validateGeometry === "boolean" ? args.validateGeometry : undefined,
          validateMotion: typeof args.validateMotion === "boolean" ? args.validateMotion : undefined,
          clipId,
          includePhysics: typeof args.includePhysics === "boolean" ? args.includePhysics : undefined,
        }),
      };
    }
    case "commit": {
      assertAllowedKeys(args, TX_COMMIT_ALLOWED, "l2d_transaction.commit");
      const txId = typeof args.txId === "string" ? args.txId.trim() : "";
      if (!txId) throw new Error("l2d_transaction.commit 缺少 txId");
      return {
        result: await txManager.commit(
          deps.projectId,
          {
            txId,
            requireValid: args.requireValid === true,
            checkpointLabel: typeof args.checkpointLabel === "string" ? args.checkpointLabel : undefined,
          },
          deps,
        ),
      };
    }
    case "rollback": {
      assertAllowedKeys(args, TX_ROLLBACK_ALLOWED, "l2d_transaction.rollback");
      const txId = typeof args.txId === "string" ? args.txId.trim() : "";
      if (!txId) throw new Error("l2d_transaction.rollback 缺少 txId");
      return {
        result: txManager.rollback(deps.projectId, {
          txId,
          force: args.force === true,
        }),
      };
    }
    case "close_keep_changes": {
      assertAllowedKeys(args, TX_CLOSE_KEEP_ALLOWED, "l2d_transaction.close_keep_changes");
      const txId = typeof args.txId === "string" ? args.txId.trim() : "";
      if (!txId) throw new Error("l2d_transaction.close_keep_changes 缺少 txId");
      return {
        result: await txManager.closeKeepChanges(
          deps.projectId,
          {
            txId,
            checkpointLabel: typeof args.checkpointLabel === "string" ? args.checkpointLabel : undefined,
          },
          deps,
        ),
      };
    }
    case "apply_preview": {
      assertAllowedKeys(args, TX_APPLY_ALLOWED, "l2d_transaction.apply_preview");
      const previewToken = typeof args.previewToken === "string" ? args.previewToken.trim() : "";
      if (!previewToken) throw new Error("l2d_transaction.apply_preview 缺少 previewToken");
      return txManager.applyPreview(deps.projectId, previewToken, deps, replay);
    }
    default:
      throw new Error(
        `不支持的 l2d_transaction action："${action}"（仅支持 begin/status/validate/commit/rollback/close_keep_changes/apply_preview）`,
      );
  }
}
