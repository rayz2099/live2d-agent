/**
 * 服务端 Cubism 5.3 / 5.0 往返验证编排服务。
 *
 * 将浏览器传回的 RigIrJson 还原为 Live2dProject，在内存中执行 .cmo3 / .moc3 / .can3 往返比对；
 * 仅在 includeVisualDiff=true 且 .cmo3 往返成功时回传精简 roundtripRigIr 供浏览器 WebGL2 渲染视觉差分三联图。
 */

import { projectToRigIr, rigIrToProject, type RigIrJson } from "../../packages/live2d-editor/src/core/rigIr";
import {
  ROUNDTRIP_FORMATS,
  verifyCubismRoundtrip,
  type RoundtripFormat,
  type RoundtripVerifyResult,
} from "../../packages/live2d-editor/src/cubism/roundtrip";
import { Live2dEditorError } from "./types";

export interface RoundtripRequestOptions {
  formats?: RoundtripFormat[];
  runtime?: "Cubism53" | "Cubism50";
  poses?: Record<string, number>[];
  vertexTolPx?: number;
  opacityTol?: number;
  drawOrderTol?: number;
  includeVisualDiff?: boolean;
}

export interface RoundtripServiceOutput {
  report: RoundtripVerifyResult;
  roundtripRigIr?: RigIrJson;
  visualDiffSkipped?: string;
}

function assertValidRigIr(raw: unknown): RigIrJson {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Live2dEditorError("l2d_roundtrip_compare 未收到有效 RigIR 对象", 400, "INVALID_RIG_IR");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== "psd2live-rig-ir" || obj.version !== 1) {
    throw new Live2dEditorError(
      `RigIR 格式非法（期望 psd2live-rig-ir v1，收到 ${String(obj.format)} v${String(obj.version)}）`,
      400,
      "INVALID_RIG_IR",
    );
  }
  return obj as unknown as RigIrJson;
}

function assertValidPoses(poses: unknown): void {
  if (poses === undefined) return;
  if (!Array.isArray(poses) || poses.length === 0 || poses.length > 16) {
    throw new Live2dEditorError("roundtrip poses 必须是长度 1..16 的姿态数组", 400, "INVALID_ROUNDTRIP_POSES");
  }
  for (let i = 0; i < poses.length; i++) {
    const p = poses[i];
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      throw new Live2dEditorError(`roundtrip poses[${i}] 必须是非数组对象`, 400, "INVALID_ROUNDTRIP_POSES");
    }
    for (const [k, v] of Object.entries(p)) {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Live2dEditorError(`roundtrip poses[${i}]["${k}"] 必须是有限数字`, 400, "INVALID_ROUNDTRIP_POSES");
      }
    }
  }
}

/** 对浏览器快照导出的 RigIR 执行纯 TS Cubism 往返一致性校验。 */
export function runCubismRoundtripCheck(
  rawRigIr: unknown,
  opts: RoundtripRequestOptions = {},
): RoundtripServiceOutput {
  const rigIr = assertValidRigIr(rawRigIr);
  const formats: RoundtripFormat[] = opts.formats ? [...new Set(opts.formats)] : ["cmo3", "moc3"];
  if (formats.length === 0 || formats.some((f) => !ROUNDTRIP_FORMATS.includes(f))) {
    throw new Live2dEditorError(
      `roundtrip formats 仅支持非空子集：${ROUNDTRIP_FORMATS.join("/")}`,
      400,
      "INVALID_ROUNDTRIP_FORMATS",
    );
  }
  if (opts.runtime !== undefined && opts.runtime !== "Cubism53" && opts.runtime !== "Cubism50") {
    throw new Live2dEditorError(`roundtrip runtime 仅支持 Cubism53/Cubism50`, 400, "INVALID_ROUNDTRIP_RUNTIME");
  }
  if (opts.includeVisualDiff === true && !formats.includes("cmo3")) {
    throw new Live2dEditorError("includeVisualDiff=true 要求 formats 包含 cmo3", 400, "INVALID_ROUNDTRIP_OPTIONS");
  }
  assertValidPoses(opts.poses);

  const project = rigIrToProject(rigIr);
  const full = verifyCubismRoundtrip(project, {
    formats,
    runtime: opts.runtime,
    poses: opts.poses,
    vertexTolPx: opts.vertexTolPx,
    opacityTol: opts.opacityTol,
    drawOrderTol: opts.drawOrderTol,
  });

  const canDiff = opts.includeVisualDiff === true && full.cmo3?.ok === true && Boolean(full.cmo3.reimportedProject);
  const roundtripRigIr = canDiff ? projectToRigIr(full.cmo3!.reimportedProject!) : undefined;
  const visualDiffSkipped =
    opts.includeVisualDiff === true && !canDiff
      ? (full.cmo3?.error ?? "cmo3 往返校验未通过，已跳过视觉差分")
      : undefined;

  // 剥离内存 reimportedProject，确保返回 JSON 紧凑可序列化。
  const cleanCmo3 = full.cmo3 ? (() => {
    const { reimportedProject: _rm, ...rest } = full.cmo3;
    return rest;
  })() : undefined;

  const report: RoundtripVerifyResult = {
    ...full,
    ...(cleanCmo3 ? { cmo3: cleanCmo3 } : {}),
  };

  return {
    report,
    ...(roundtripRigIr ? { roundtripRigIr } : {}),
    ...(visualDiffSkipped ? { visualDiffSkipped } : {}),
  };
}
