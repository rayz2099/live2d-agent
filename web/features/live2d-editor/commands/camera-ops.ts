/**
 * 独立摄影机与取景框管理 RPC 分发器（l2d_camera_ops）。
 *
 * 严格校验分辨率/缩放为正数、关键帧时间单调递增以及字段白名单；
 * 写操作自动通过 docStore.update 写入共享撤销栈，导出 .can3 时同步首帧构图。
 */

import { evaluateCameraAtTime, findCameraTrack } from "../../../../packages/live2d-editor/src/core/camera";
import type { CameraEasing, CameraKeyframe, CameraTrack } from "../../../../packages/live2d-editor/src/core/model";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import type { L2dCommandDeps, L2dRpcOutput } from "../types";
import { assertAllowedKeys } from "./motion-analysis-ops";

const VALID_EASINGS = new Set<CameraEasing>(["linear", "easeInOut", "easeIn", "easeOut", "stepped"]);
const CREATE_ALLOWED = new Set(["action", "id", "name", "width", "height", "clipId", "keyframes"]);
const UPDATE_ALLOWED = new Set(["action", "id", "name", "width", "height", "clipId"]);
const SET_KEYS_ALLOWED = new Set(["action", "id", "keyframes"]);
const DELETE_ALLOWED = new Set(["action", "id"]);
const LIST_ALLOWED = new Set(["action"]);
const PREVIEW_ALLOWED = new Set(["action", "id", "time"]);

function parsePositiveNum(val: unknown, label: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || !(val > 0)) {
    throw new Error(`${label} 必须是大于 0 的有限数字，收到：${String(val)}`);
  }
  return val;
}

function parseKeyframes(raw: unknown, label: string): CameraKeyframe[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${label} 必须是非空关键帧数组`);
  }
  const out: CameraKeyframe[] = [];
  let prevTime = -Infinity;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${label}[${i}] 必须是对象 { time, x, y, zoom, rotation?, easing? }`);
    }
    const o = item as Record<string, unknown>;
    const allowed = new Set(["time", "x", "y", "zoom", "rotation", "easing"]);
    assertAllowedKeys(o, allowed, `${label}[${i}]`);
    const time = o.time;
    const x = o.x;
    const y = o.y;
    const zoom = o.zoom;
    if (typeof time !== "number" || !Number.isFinite(time) || time < 0) {
      throw new Error(`${label}[${i}].time 必须是非负有限数字`);
    }
    if (time <= prevTime) {
      throw new Error(`${label}[${i}].time (${time}) 必须严格大于上一关键帧时间 (${prevTime})`);
    }
    if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
      throw new Error(`${label}[${i}].x/y 必须是有限数字`);
    }
    parsePositiveNum(zoom, `${label}[${i}].zoom`);
    let rotation: number | undefined;
    if (o.rotation !== undefined) {
      if (typeof o.rotation !== "number" || !Number.isFinite(o.rotation)) {
        throw new Error(`${label}[${i}].rotation 必须是有限数字`);
      }
      rotation = o.rotation;
    }
    let easing: CameraEasing | undefined;
    if (o.easing !== undefined) {
      if (typeof o.easing !== "string" || !VALID_EASINGS.has(o.easing as CameraEasing)) {
        throw new Error(`${label}[${i}].easing 不支持 "${String(o.easing)}"（允许：${[...VALID_EASINGS].join("/")}）`);
      }
      easing = o.easing as CameraEasing;
    }
    prevTime = time;
    out.push({
      time,
      x,
      y,
      zoom: zoom as number,
      ...(rotation !== undefined ? { rotation } : {}),
      ...(easing !== undefined ? { easing } : {}),
    });
  }
  return out;
}

/** l2d_camera_ops：独立摄影机轨 CRUD 与构图求值预览。 */
export function execCameraOps(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  const action = typeof args.action === "string" ? args.action.trim() : "";

  switch (action) {
    case "list_cameras": {
      assertAllowedKeys(args, LIST_ALLOWED, "l2d_camera_ops.list_cameras");
      const cams = docStore.get().authoring.cameras ?? [];
      return {
        result: {
          ok: true,
          action,
          count: cams.length,
          cameras: cams.map((c) => ({
            id: c.id,
            name: c.name,
            width: c.width,
            height: c.height,
            clipId: c.clipId ?? null,
            keyframeCount: c.keyframes.length,
            keyframes: c.keyframes,
          })),
        },
      };
    }

    case "preview_pose": {
      assertAllowedKeys(args, PREVIEW_ALLOWED, "l2d_camera_ops.preview_pose");
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) throw new Error("preview_pose 缺少 id");
      if (typeof args.time !== "number" || !Number.isFinite(args.time) || args.time < 0) {
        throw new Error("preview_pose.time 必须是非负有限数字");
      }
      const project = docStore.get();
      const track = findCameraTrack(project, id);
      if (!track) throw new Error(`未找到摄影机：${id}`);
      const evaluated = evaluateCameraAtTime(track, project, args.time, track.width, track.height);
      return {
        result: {
          ok: true,
          action,
          id: track.id,
          name: track.name,
          time: args.time,
          pose: evaluated.pose,
          camera: evaluated.camera,
          rotationDeg: evaluated.rotationDeg,
        },
      };
    }

    case "create_camera": {
      assertAllowedKeys(args, CREATE_ALLOWED, "l2d_camera_ops.create_camera");
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) throw new Error("create_camera 缺少非空 name");
      const width = Math.round(parsePositiveNum(args.width, "create_camera.width"));
      const height = Math.round(parsePositiveNum(args.height, "create_camera.height"));
      const keyframes = parseKeyframes(args.keyframes, "create_camera.keyframes");
      const rawClipId = args.clipId === null ? null : typeof args.clipId === "string" && args.clipId.trim() ? args.clipId.trim() : undefined;
      let clipId: string | null | undefined = rawClipId;
      if (rawClipId) {
        const matchedClip = docStore.get().clips.find((c) => c.id === rawClipId || c.name === rawClipId);
        if (!matchedClip) throw new Error(`绑定的动作片段不存在：${rawClipId}`);
        clipId = matchedClip.id;
      }
      const existing = docStore.get().authoring.cameras ?? [];
      const id = typeof args.id === "string" && args.id.trim()
        ? args.id.trim()
        : `Cam_${existing.length + 1}_${name.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 12) || "Main"}`;
      if (existing.some((c) => c.id === id)) {
        throw new Error(`摄影机 ID 已存在：${id}`);
      }
      const next: CameraTrack = {
        id,
        name,
        width,
        height,
        ...(clipId !== undefined ? { clipId } : {}),
        keyframes,
      };
      docStore.update("AI: 创建摄影机轨", (draft) => {
        if (!draft.authoring.cameras) draft.authoring.cameras = [];
        draft.authoring.cameras.push(next);
      });
      return { result: { ok: true, action, camera: next, revision: docStore.revision } };
    }

    case "update_camera": {
      assertAllowedKeys(args, UPDATE_ALLOWED, "l2d_camera_ops.update_camera");
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) throw new Error("update_camera 缺少 id");
      const width = args.width !== undefined ? Math.round(parsePositiveNum(args.width, "update_camera.width")) : undefined;
      const height = args.height !== undefined ? Math.round(parsePositiveNum(args.height, "update_camera.height")) : undefined;
      const name = typeof args.name === "string" ? args.name.trim() : undefined;
      if (args.name !== undefined && !name) throw new Error("update_camera.name 不能为空字符串");
      const rawClipId = args.clipId === null ? null : typeof args.clipId === "string" && args.clipId.trim() ? args.clipId.trim() : undefined;
      let clipId: string | null | undefined = rawClipId;
      if (rawClipId) {
        const matchedClip = docStore.get().clips.find((c) => c.id === rawClipId || c.name === rawClipId);
        if (!matchedClip) throw new Error(`绑定的动作片段不存在：${rawClipId}`);
        clipId = matchedClip.id;
      }
      let updated: CameraTrack | null = null;
      docStore.update("AI: 更新摄影机轨", (draft) => {
        const list = draft.authoring.cameras ?? [];
        const hit = list.find((c) => c.id === id || c.name === id);
        if (!hit) throw new Error(`未找到摄影机：${id}`);
        if (name !== undefined) hit.name = name;
        if (width !== undefined) hit.width = width;
        if (height !== undefined) hit.height = height;
        if (clipId !== undefined) hit.clipId = clipId;
        updated = structuredClone(hit);
      });
      return { result: { ok: true, action, camera: updated, revision: docStore.revision } };
    }

    case "set_keyframes": {
      assertAllowedKeys(args, SET_KEYS_ALLOWED, "l2d_camera_ops.set_keyframes");
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) throw new Error("set_keyframes 缺少 id");
      const keyframes = parseKeyframes(args.keyframes, "set_keyframes.keyframes");
      let updated: CameraTrack | null = null;
      docStore.update("AI: 设置摄影机关键帧", (draft) => {
        const list = draft.authoring.cameras ?? [];
        const hit = list.find((c) => c.id === id || c.name === id);
        if (!hit) throw new Error(`未找到摄影机：${id}`);
        hit.keyframes = keyframes;
        updated = structuredClone(hit);
      });
      return { result: { ok: true, action, camera: updated, revision: docStore.revision } };
    }

    case "delete_camera": {
      assertAllowedKeys(args, DELETE_ALLOWED, "l2d_camera_ops.delete_camera");
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) throw new Error("delete_camera 缺少 id");
      let deletedId = "";
      let remaining = 0;
      docStore.update("AI: 删除摄影机轨", (draft) => {
        const list = draft.authoring.cameras ?? [];
        const idx = list.findIndex((c) => c.id === id || c.name === id);
        if (idx < 0) throw new Error(`未找到摄影机：${id}`);
        deletedId = list[idx]!.id;
        list.splice(idx, 1);
        remaining = list.length;
      });
      return { result: { ok: true, action, deletedId, remaining, revision: docStore.revision } };
    }

    default:
      throw new Error(
        `不支持的 l2d_camera_ops action："${action}"（仅支持 create_camera/update_camera/set_keyframes/delete_camera/list_cameras/preview_pose）`,
      );
  }
}
