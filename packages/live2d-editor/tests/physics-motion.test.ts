import { describe, expect, test } from 'bun:test';
import { easingSine, evaluateClip, evaluateCurve, solveCubicCardano } from '../src/core/motion';
import type { Clip, Parameter, Physics } from '../src/core/model';
import { PhysicsEngine } from '../src/core/physics';

describe('physics engine and motion3 evaluator', () => {
  test('PhysicsEngine stabilizes at rest and reacts to angle step + wind', () => {
    const params: Parameter[] = [
      { id: 'HeadX', name: 'HeadX', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null },
      { id: 'Hair', name: 'Hair', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    ];
    const physics: Physics = {
      fps: 60,
      groups: [
        {
          id: 'HairPhys',
          name: 'HairPhys',
          inputs: [{ parameter: 'HeadX', weight: 100, source: 'ANGLE', reflect: false }],
          outputs: [{ parameter: 'Hair', vertex: 1, scale: 1, weight: 100, source: 'ANGLE', reflect: false }],
          segments: [{ length: 10, mobility: 0.9, delay: 0.8, acceleration: 1.0 }],
          normalization: {
            positionMin: -10,
            positionDefault: 0,
            positionMax: 10,
            angleMin: -30,
            angleDefault: 0,
            angleMax: 30,
          },
        },
      ],
    };
    const engine = new PhysicsEngine(physics, params);
    const bag = { HeadX: 0, Hair: 0 };
    engine.stabilization(bag);
    expect(bag.Hair).toBeCloseTo(0, 5);

    // 施加阶跃角度后推进物理，摆锤应产生非零偏转
    bag.HeadX = 30;
    for (let i = 0; i < 15; i++) engine.evaluate(bag, 1 / 60);
    expect(Math.abs(bag.Hair)).toBeGreaterThan(0.05);

    // 添加强风后稳定落位应向风向倾斜
    engine.setOptions({ wind: { x: 2, y: 0 } });
    bag.HeadX = 0;
    engine.stabilization(bag);
    expect(Math.abs(bag.Hair)).toBeGreaterThan(0.3);
  });

  test('PhysicsEngine respects MaxDeltaTime=5 spiral guard', () => {
    const params: Parameter[] = [
      { id: 'In', name: 'In', min: -10, max: 10, default: 0, blend: false, repeat: false, keys: null },
      { id: 'Out', name: 'Out', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    ];
    const physics: Physics = {
      fps: 60,
      groups: [
        {
          id: 'G',
          name: 'G',
          inputs: [{ parameter: 'In', weight: 100, source: 'X', reflect: true }],
          outputs: [{ parameter: 'Out', vertex: 1, scale: 1, weight: 100, source: 'ANGLE', reflect: true }],
          segments: [{ length: 5, mobility: 0.9, delay: 0.8, acceleration: 1 }],
          normalization: { positionMin: -10, positionDefault: 0, positionMax: 10, angleMin: -10, angleDefault: 0, angleMax: 10 },
        },
      ],
    };
    const engine = new PhysicsEngine(physics, params);
    const bag = { In: 10, Out: 0 };
    engine.evaluate(bag, 10);
    expect(Number.isFinite(bag.Out)).toBe(true);
  });

  test('evaluateCurve covers Linear, Stepped, InverseStepped, Restricted and Cardano Bezier', () => {
    const curve = {
      startTime: 0,
      startValue: 0,
      segments: [
        { kind: 'linear' as const, time: 1, value: 10 },
        { kind: 'stepped' as const, time: 2, value: 20 },
        { kind: 'inverseStepped' as const, time: 3, value: 30 },
        {
          kind: 'bezier' as const,
          c1Time: 3.9,
          c1Value: 30,
          c2Time: 3.95,
          c2Value: 30,
          time: 4,
          value: 130,
        },
      ],
    };
    expect(evaluateCurve(curve, -1)).toBe(0);
    expect(evaluateCurve(curve, 0.5)).toBeCloseTo(5, 5);
    expect(evaluateCurve(curve, 1.5)).toBe(10);
    expect(evaluateCurve(curve, 2.0)).toBe(20);
    expect(evaluateCurve(curve, 2.5)).toBe(30);
    // 非受限 Cardano 路径下控制点靠右，t=3.5 应远低于受限均匀参数值
    const unrestricted = evaluateCurve(curve, 3.5, false);
    const restricted = evaluateCurve(curve, 3.5, true);
    expect(unrestricted).toBeLessThan(35);
    expect(restricted).toBeGreaterThan(unrestricted);

    // 验证 Cardano 直接解三次方程 a*u^3+b*u^2+c*u+d=0
    const root = solveCubicCardano(1, -1.5, 0.5, 0);
    expect(root === 0 || root === 0.5 || root === 1 || Math.abs(root * root * root - 1.5 * root * root + 0.5 * root) < 1e-6).toBe(true);
    expect(easingSine(0)).toBeCloseTo(0, 6);
    expect(easingSine(0.5)).toBeCloseTo(0.5, 6);
    expect(easingSine(1)).toBeCloseTo(1, 6);
  });

  test('evaluateClip handles Model/Parameter/PartOpacity, EyeBlink multiply and LipSync add', () => {
    const clip: Clip = {
      id: 'c1',
      name: 'c1',
      group: 'Idle',
      file: 'c1.motion3.json',
      duration: 2,
      fps: 30,
      loop: true,
      fadeIn: 1,
      fadeOut: 1,
      curves: [
        {
          parameter: 'ParamEyeL',
          startTime: 0,
          startValue: 1,
          segments: [{ kind: 'linear', time: 2, value: 1 }],
          fadeIn: null,
          fadeOut: null,
        },
      ],
      events: [{ time: 0.5, value: 'blink' }],
      targetCurves: [
        {
          target: { kind: 'eyeBlink' },
          startTime: 0,
          startValue: 0.25,
          segments: [{ kind: 'linear', time: 2, value: 0.25 }],
          fadeIn: null,
          fadeOut: null,
        },
        {
          target: { kind: 'lipSync' },
          startTime: 0,
          startValue: 0.4,
          segments: [{ kind: 'linear', time: 2, value: 0.4 }],
          fadeIn: null,
          fadeOut: null,
        },
        {
          target: { kind: 'modelOpacity' },
          startTime: 0,
          startValue: 0.8,
          segments: [{ kind: 'linear', time: 2, value: 0.8 }],
          fadeIn: null,
          fadeOut: null,
        },
        {
          target: { kind: 'partOpacity', part: 'PartArm' },
          startTime: 0,
          startValue: 0.6,
          segments: [{ kind: 'linear', time: 2, value: 0.6 }],
          fadeIn: null,
          fadeOut: null,
        },
      ],
    };

    const res = evaluateClip(
      clip,
      2.5,
      { ParamEyeL: 1, ParamMouthOpen: 0.1 },
      1,
      {
        roles: [
          { role: 'EyeBlink', parameters: ['ParamEyeL'] },
          { role: 'LipSync', parameters: ['ParamMouthOpen'] },
        ],
      },
    );
    expect(res.parameters.ParamEyeL).toBeCloseTo(0.25, 5);
    expect(res.parameters.ParamMouthOpen).toBeCloseTo(0.5, 5);
    expect(res.modelOpacity).toBeCloseTo(0.8, 5);
    expect(res.partOpacity.PartArm).toBeCloseTo(0.6, 5);
  });
});
