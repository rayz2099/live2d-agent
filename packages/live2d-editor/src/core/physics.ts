/**
 * Cubism 摆链物理仿真引擎（对齐 spec-physics-apply.md 与 vendor/psd2live/runtime/src/physics.rs）。
 *
 * 刻意复现官方兼容行为：
 * - Input 归一化后 reflect=false 取负、reflect=true 保持符号。
 * - 平移旋转与空气阻力方向旋转复用已更新的 x 分量。
 * - 固定步长 (Meta.Fps > 0) 时输入/输出均做帧间线性插值；无固定步长时滞后一帧。
 */

import type { Parameter, Physics, PhysicsGroup, PhysicsOutput } from './model';

export const PHYSICS_AIR_RESISTANCE = 5;
export const PHYSICS_MAX_WEIGHT = 100;
export const PHYSICS_MOVEMENT_THRESHOLD = 0.001;
export const PHYSICS_MAX_DELTA_TIME = 5;

const DEG_TO_RAD = Math.PI / 180;

interface Vec2 {
  x: number;
  y: number;
}

interface Particle {
  radius: number;
  mobility: number;
  delay: number;
  acceleration: number;
  x: number;
  y: number;
  lastX: number;
  lastY: number;
  lastGravityX: number;
  lastGravityY: number;
  vx: number;
  vy: number;
}

interface Strand {
  group: PhysicsGroup;
  particles: Particle[];
  current: number[];
  previous: number[];
}

export interface PhysicsOptions {
  wind?: Vec2;
  gravity?: Vec2;
}

function normalizeVec(x: number, y: number): Vec2 {
  const len = Math.hypot(x, y);
  if (len === 0 || !Number.isFinite(len)) return { x: 0, y: 0 };
  return { x: x / len, y: y / len };
}

function directionToRadian(fx: number, fy: number, tx: number, ty: number): number {
  let r = Math.atan2(ty, tx) - Math.atan2(fy, fx);
  while (r < -Math.PI) r += Math.PI * 2;
  while (r > Math.PI) r -= Math.PI * 2;
  return r;
}

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function normalizeInput(
  value: number,
  min: number,
  max: number,
  normMin: number,
  normMax: number,
  normDefault: number,
  reflect: boolean,
): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  const clamped = clamp(value, lo, hi);
  const nLo = Math.min(normMin, normMax);
  const nHi = Math.max(normMin, normMax);
  const mid = lo + (hi - lo) / 2;
  const offset = clamped - mid;
  let result = normDefault;
  if (offset > 0) {
    const span = hi - mid;
    result = span !== 0 ? offset * ((nHi - normDefault) / span) + normDefault : 0;
  } else if (offset < 0) {
    const span = lo - mid;
    result = span !== 0 ? offset * ((nLo - normDefault) / span) + normDefault : 0;
  }
  // 官方 Cubism 兼容行为：reflect 为 false 时取负。
  return reflect ? result : -result;
}

function writeOutputValue(
  params: Record<string, number>,
  param: Parameter,
  raw: number,
  output: PhysicsOutput,
): void {
  const lo = Math.min(param.min, param.max);
  const hi = Math.max(param.min, param.max);
  // Cubism Physics3 对 ANGLE / X / Y 输出均按 Output.Scale 缩放并按权重写回目标参数。
  const scaled = clamp(raw * output.scale, lo, hi);
  const w = output.weight / PHYSICS_MAX_WEIGHT;
  const cur = params[output.parameter] ?? param.default;
  params[output.parameter] = w >= 1 ? scaled : cur * (1 - w) + scaled * w;
}

function createStrand(group: PhysicsGroup): Strand {
  const particles: Particle[] = [
    {
      radius: 0,
      mobility: 0,
      delay: 0,
      acceleration: 0,
      x: 0,
      y: 0,
      lastX: 0,
      lastY: 0,
      lastGravityX: 0,
      lastGravityY: 1,
      vx: 0,
      vy: 0,
    },
  ];
  for (let i = 0; i < group.segments.length; i++) {
    const s = group.segments[i]!;
    const above = particles[particles.length - 1]!;
    const py = above.y + s.length;
    particles.push({
      radius: s.length,
      mobility: s.mobility,
      delay: s.delay,
      acceleration: s.acceleration,
      x: above.x,
      y: py,
      lastX: above.x,
      lastY: py,
      lastGravityX: 0,
      lastGravityY: 1,
      vx: 0,
      vy: 0,
    });
  }
  return {
    group,
    particles,
    current: new Array<number>(group.outputs.length).fill(0),
    previous: new Array<number>(group.outputs.length).fill(0),
  };
}

export class PhysicsEngine {
  private readonly physics: Physics;
  private readonly paramMap: Map<string, Parameter>;
  private strands: Strand[] = [];
  private inputCaches: Record<string, number> | null = null;
  private caches: Record<string, number> = {};
  private remain = 0;
  private wind: Vec2 = { x: 0, y: 0 };
  private gravity: Vec2 = { x: 0, y: 1 };

  constructor(physics: Physics, parameters: readonly Parameter[], options?: PhysicsOptions) {
    this.physics = physics;
    this.paramMap = new Map(parameters.map((p) => [p.id, p]));
    if (options?.wind) this.wind = { ...options.wind };
    if (options?.gravity) this.gravity = { ...options.gravity };
    this.reset();
  }

  /** 动态更新风力与重力选项。 */
  setOptions(options: PhysicsOptions): void {
    if (options.wind) this.wind = { ...options.wind };
    if (options.gravity) this.gravity = { ...options.gravity };
  }

  getOptions(): { wind: Vec2; gravity: Vec2 } {
    return { wind: { ...this.wind }, gravity: { ...this.gravity } };
  }

  /** 重置摆链到初始垂落状态并清空累积时间。 */
  reset(): void {
    this.strands = this.physics.groups.map(createStrand);
    this.inputCaches = null;
    this.caches = {};
    this.remain = 0;
  }

  private computeInputs(
    group: PhysicsGroup,
    values: Record<string, number>,
  ): { tx: number; ty: number; angle: number } {
    let tx = 0;
    let ty = 0;
    let angle = 0;
    const n = group.normalization;
    for (let i = 0; i < group.inputs.length; i++) {
      const inp = group.inputs[i]!;
      const p = this.paramMap.get(inp.parameter);
      if (!p) continue;
      const val = values[inp.parameter] ?? p.default;
      const w = inp.weight / PHYSICS_MAX_WEIGHT;
      if (inp.source === 'X') {
        tx += normalizeInput(val, p.min, p.max, n.positionMin, n.positionMax, n.positionDefault, inp.reflect) * w;
      } else if (inp.source === 'Y') {
        ty += normalizeInput(val, p.min, p.max, n.positionMin, n.positionMax, n.positionDefault, inp.reflect) * w;
      } else {
        angle += normalizeInput(val, p.min, p.max, n.angleMin, n.angleMax, n.angleDefault, inp.reflect) * w;
      }
    }
    // 复现官方就地更新 tx 后再计算 ty 的行为。
    const r = -angle * DEG_TO_RAD;
    const cosR = Math.cos(r);
    const sinR = Math.sin(r);
    tx = tx * cosR - ty * sinR;
    ty = tx * sinR + ty * cosR;
    return { tx, ty, angle };
  }

  private readOutput(strand: Strand, o: PhysicsOutput): number | null {
    const idx = o.vertex;
    if (idx < 1 || idx >= strand.particles.length) return null;
    const cur = strand.particles[idx]!;
    const prev = strand.particles[idx - 1]!;
    const dx = cur.x - prev.x;
    const dy = cur.y - prev.y;
    let val = 0;
    if (o.source === 'X') {
      val = dx;
    } else if (o.source === 'Y') {
      val = dy;
    } else {
      const parentDx = idx >= 2 ? prev.x - strand.particles[idx - 2]!.x : 0;
      const parentDy = idx >= 2 ? prev.y - strand.particles[idx - 2]!.y : 1;
      val = directionToRadian(parentDx, parentDy, dx, dy);
    }
    return o.reflect ? -val : val;
  }

  private stepStrand(
    strand: Strand,
    tx: number,
    ty: number,
    totalAngle: number,
    threshold: number,
    dt: number,
  ): void {
    const ps = strand.particles;
    ps[0]!.x = tx;
    ps[0]!.y = ty;
    const rad = totalAngle * DEG_TO_RAD;
    const g = normalizeVec(Math.sin(rad), Math.cos(rad));
    for (let i = 1; i < ps.length; i++) {
      const p = ps[i]!;
      const prev = ps[i - 1]!;
      const fx = g.x * p.acceleration + this.wind.x;
      const fy = g.y * p.acceleration + this.wind.y;
      p.lastX = p.x;
      p.lastY = p.y;
      const delay = p.delay * dt * 30;
      let dirX = p.x - prev.x;
      let dirY = p.y - prev.y;
      const r = directionToRadian(p.lastGravityX, p.lastGravityY, g.x, g.y) / PHYSICS_AIR_RESISTANCE;
      const cosR = Math.cos(r);
      const sinR = Math.sin(r);
      // 同官方实现：先就地写入 dirX，再参与 dirY 计算。
      dirX = cosR * dirX - dirY * sinR;
      dirY = sinR * dirX + dirY * cosR;
      const d2 = delay * delay;
      p.x = prev.x + dirX + p.vx * delay + fx * d2;
      p.y = prev.y + dirY + p.vy * delay + fy * d2;
      const nd = normalizeVec(p.x - prev.x, p.y - prev.y);
      p.x = prev.x + nd.x * p.radius;
      p.y = prev.y + nd.y * p.radius;
      if (Math.abs(p.x) < threshold) p.x = 0;
      if (delay !== 0) {
        const invScale = (1 / delay) * p.mobility;
        p.vx = (p.x - p.lastX) * invScale;
        p.vy = (p.y - p.lastY) * invScale;
      }
      p.lastGravityX = g.x;
      p.lastGravityY = g.y;
    }
  }

  /** 将所有摆链按当前受力静止落位，避免首帧弹跳。 */
  stabilization(params: Record<string, number>): void {
    for (let s = 0; s < this.strands.length; s++) {
      const strand = this.strands[s]!;
      const group = strand.group;
      const inp = this.computeInputs(group, params);
      const ps = strand.particles;
      ps[0]!.x = inp.tx;
      ps[0]!.y = inp.ty;
      ps[0]!.lastX = inp.tx;
      ps[0]!.lastY = inp.ty;
      const rad = inp.angle * DEG_TO_RAD;
      const g = normalizeVec(Math.sin(rad), Math.cos(rad));
      const threshold = PHYSICS_MOVEMENT_THRESHOLD * group.normalization.positionMax;
      for (let i = 1; i < ps.length; i++) {
        const p = ps[i]!;
        const prev = ps[i - 1]!;
        const fx = g.x * p.acceleration + this.wind.x;
        const fy = g.y * p.acceleration + this.wind.y;
        const dir = fx === 0 && fy === 0 ? g : normalizeVec(fx, fy);
        p.x = prev.x + dir.x * p.radius;
        p.y = prev.y + dir.y * p.radius;
        if (Math.abs(p.x) < threshold) p.x = 0;
        p.lastX = p.x;
        p.lastY = p.y;
        p.vx = 0;
        p.vy = 0;
        p.lastGravityX = g.x;
        p.lastGravityY = g.y;
      }
      for (let k = 0; k < group.outputs.length; k++) {
        const out = group.outputs[k]!;
        const raw = this.readOutput(strand, out);
        if (raw === null) continue;
        strand.current[k] = raw;
        strand.previous[k] = raw;
        const p = this.paramMap.get(out.parameter);
        if (p) writeOutputValue(params, p, raw, out);
      }
    }
    this.inputCaches = { ...params };
    this.caches = { ...params };
    this.remain = 0;
  }

  /** 推进 dt 秒物理仿真并原地写回输出参数。 */
  evaluate(params: Record<string, number>, dt: number): void {
    if (!(dt > 0) || this.strands.length === 0) return;
    this.remain += dt;
    if (this.remain > PHYSICS_MAX_DELTA_TIME) this.remain = 0;
    if (!this.inputCaches) {
      this.inputCaches = { ...params };
    }
    const fps = this.physics.fps;
    const h = fps !== null && fps > 0 ? 1 / fps : dt;
    while (this.remain >= h) {
      const w = h / this.remain;
      const keys = new Set([...Object.keys(params), ...Object.keys(this.inputCaches)]);
      for (const id of keys) {
        const prev = this.inputCaches[id] ?? params[id] ?? 0;
        const target = params[id] ?? prev;
        const blended = prev * (1 - w) + target * w;
        this.caches[id] = blended;
        this.inputCaches[id] = blended;
      }
      for (let s = 0; s < this.strands.length; s++) {
        const strand = this.strands[s]!;
        const group = strand.group;
        for (let k = 0; k < strand.current.length; k++) {
          strand.previous[k] = strand.current[k]!;
        }
        const inp = this.computeInputs(group, this.caches);
        const threshold = PHYSICS_MOVEMENT_THRESHOLD * group.normalization.positionMax;
        this.stepStrand(strand, inp.tx, inp.ty, inp.angle, threshold, h);
        for (let k = 0; k < group.outputs.length; k++) {
          const out = group.outputs[k]!;
          const raw = this.readOutput(strand, out);
          if (raw === null) continue;
          strand.current[k] = raw;
          const p = this.paramMap.get(out.parameter);
          if (p) writeOutputValue(this.caches, p, raw, out);
        }
      }
      this.remain -= h;
    }
    const alpha = h > 0 ? this.remain / h : 0;
    for (let s = 0; s < this.strands.length; s++) {
      const strand = this.strands[s]!;
      const group = strand.group;
      for (let k = 0; k < group.outputs.length; k++) {
        const out = group.outputs[k]!;
        if (out.vertex < 1 || out.vertex >= strand.particles.length) continue;
        const p = this.paramMap.get(out.parameter);
        if (!p) continue;
        const raw = strand.previous[k]! * (1 - alpha) + strand.current[k]! * alpha;
        writeOutputValue(params, p, raw, out);
      }
    }
  }
}
