import { afterEach, describe, expect, test } from 'bun:test';
import { createEmptyProject } from '../src/core/model';
import { docStore } from '../src/store/doc';
import { resetPhysicsClock, resolveActiveParameters } from '../src/store/scene';
import { uiStore } from '../src/store/ui';

afterEach(() => {
  resetPhysicsClock();
  uiStore.patch({
    mode: 'modeling',
    activeClipId: null,
    time: 0,
    physicsEnabled: true,
    physicsWind: 0,
    paramValues: {},
  });
});

describe('scene 物理与动画曲线协同隔离', () => {
  test('动画模式下实时物理不会覆写已编排曲线参数，且 dt=0 暂停不污染非物理参数', () => {
    const project = createEmptyProject(1000, 1000);
    project.parameters.push(
      { id: 'ParamAngleX', name: '角度X', min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamHairAuthored', name: '已编排发丝', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
      { id: 'ParamHairFree', name: '自由物理发丝', min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    );
    project.physics.groups.push({
      id: 'PhysHair',
      name: '头发物理',
      normalization: {
        positionMin: -10,
        positionDefault: 0,
        positionMax: 10,
        angleMin: -10,
        angleDefault: 0,
        angleMax: 10,
      },
      inputs: [{ source: 'X', parameter: 'ParamAngleX', weight: 100, reflect: false }],
      outputs: [
        { source: 'ANGLE', vertex: 1, parameter: 'ParamHairAuthored', scale: 20, weight: 100, reflect: false },
        { source: 'ANGLE', vertex: 1, parameter: 'ParamHairFree', scale: 20, weight: 100, reflect: false },
      ],
      segments: [{ length: 8, mobility: 0.9, delay: 0.8, acceleration: 1 }],
    });
    project.clips.push({
      id: 'ClipDemo',
      name: '演示',
      group: 'Idle',
      file: 'Demo.motion3.json',
      duration: 2,
      fps: 30,
      loop: true,
      fadeIn: 0,
      fadeOut: 0,
      curves: [
        {
          parameter: 'ParamAngleX',
          startTime: 0,
          startValue: 0,
          segments: [{ kind: 'linear', time: 2, value: 30 }],
          fadeIn: null,
          fadeOut: null,
        },
        {
          parameter: 'ParamHairAuthored',
          startTime: 0,
          startValue: 0.85,
          segments: [{ kind: 'linear', time: 2, value: 0.85 }],
          fadeIn: null,
          fadeOut: null,
        },
      ],
      events: [],
      targetCurves: [],
    });

    docStore.replaceProject(project, 'test');
    resetPhysicsClock();
    uiStore.patch({
      mode: 'animation',
      activeClipId: 'ClipDemo',
      time: 1.0,
      physicsEnabled: true,
      physicsWind: 0.8,
      view: { ...uiStore.get().view, physics: true },
    });

    const running = resolveActiveParameters(project, 0.03);
    // 已编排曲线必须严格保持 0.85，不被实时物理覆盖。
    expect(running.params.ParamHairAuthored).toBeCloseTo(0.85, 4);
    expect(running.params.ParamAngleX).toBeCloseTo(15, 3);
    // 未编排的物理输出参数应被风力/转头驱动离开默认值 0。
    expect(Math.abs(running.params.ParamHairFree ?? 0)).toBeGreaterThan(0.01);

    // 暂停拖到 t=0（dt=0），非物理参数 ParamAngleX 必须立刻回到 0，绝不被旧缓存污染。
    uiStore.patch({ time: 0 });
    const paused = resolveActiveParameters(project, 0);
    expect(paused.params.ParamAngleX).toBeCloseTo(0, 4);
    expect(paused.params.ParamHairAuthored).toBeCloseTo(0.85, 4);
    expect(paused.params.ParamHairFree).toBeCloseTo(running.params.ParamHairFree ?? 0, 4);
  });
});
