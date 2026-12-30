import { describe, expect, test } from 'bun:test';
import {
  applyBlendBindings,
  evaluateBlendLimit,
  evaluateChannelGrid,
  findSegment,
  interpolateFlag,
  interpolateFloat,
  interpolateNumberArray,
  interpolateRgb,
  normalizeParameterValue,
  resolveKeyGridWeights,
} from '../src/core/keyform';
import type { BlendBinding, ChannelValue, KeyGrid, Parameter } from '../src/core/model';

const paramX: Parameter = {
  id: 'PX',
  name: 'PX',
  min: -30,
  max: 30,
  default: 0,
  blend: false,
  repeat: false,
  keys: null,
};

const paramY: Parameter = { ...paramX, id: 'PY', name: 'PY' };
const paramZ: Parameter = { ...paramX, id: 'PZ', name: 'PZ' };

const paramRepeat: Parameter = {
  id: 'PR',
  name: 'PR',
  min: 0,
  max: 360,
  default: 0,
  blend: false,
  repeat: true,
  keys: null,
};

describe('keyform interpolation', () => {
  test('normalizeParameterValue clamps normal params and wraps repeat params outside range', () => {
    expect(normalizeParameterValue(paramX, -50)).toBe(-30);
    expect(normalizeParameterValue(paramX, 45)).toBe(30);
    expect(normalizeParameterValue(paramX, 12)).toBe(12);
    expect(normalizeParameterValue(paramRepeat, 0)).toBe(0);
    expect(normalizeParameterValue(paramRepeat, 360)).toBe(360);
    expect(normalizeParameterValue(paramRepeat, 370)).toBeCloseTo(10, 6);
    expect(normalizeParameterValue(paramRepeat, -15)).toBeCloseTo(345, 6);
  });

  test('findSegment snaps within KEY_SNAP and disables snap for blend shapes', () => {
    const snapped = findSegment([-30, 0, 30], 0.0005, true);
    expect(snapped).toEqual({ i0: 1, i1: 1, t: 0 });
    const exact = findSegment([-30, 0, 30], 0.0005, false);
    expect(exact.i0).toBe(1);
    expect(exact.i1).toBe(2);
    expect(exact.t).toBeCloseTo(0.0005 / 30, 8);
  });

  test('1D / 2D / 3D cartesian product weights sum to 1', () => {
    const map = new Map([
      ['PX', paramX],
      ['PY', paramY],
      ['PZ', paramZ],
    ]);
    const grid1d: KeyGrid<number> = {
      axes: [{ parameter: 'PX', keys: [-30, 0, 30] }],
      cells: [
        { coordinate: [0], form: -10 },
        { coordinate: [1], form: 0 },
        { coordinate: [2], form: 20 },
      ],
    };
    const w1 = resolveKeyGridWeights(grid1d, { PX: 15 }, map);
    expect(interpolateFloat(w1.map((c) => ({ value: c.cell.form, weight: c.weight })))).toBeCloseTo(10, 5);

    const grid2d: KeyGrid<number[]> = {
      axes: [
        { parameter: 'PX', keys: [-10, 10] },
        { parameter: 'PY', keys: [-10, 10] },
      ],
      cells: [
        { coordinate: [0, 0], form: [0, 0] },
        { coordinate: [1, 0], form: [10, 0] },
        { coordinate: [0, 1], form: [0, 20] },
        { coordinate: [1, 1], form: [10, 20] },
      ],
    };
    const w2 = resolveKeyGridWeights(grid2d, { PX: 0, PY: 5 }, map);
    expect(w2.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1, 6);
    const arr = interpolateNumberArray(w2.map((c) => ({ values: c.cell.form, weight: c.weight })));
    expect(arr[0]).toBeCloseTo(5, 5);
    expect(arr[1]).toBeCloseTo(15, 5);

    const grid3d: KeyGrid<number> = {
      axes: [
        { parameter: 'PX', keys: [0, 1] },
        { parameter: 'PY', keys: [0, 1] },
        { parameter: 'PZ', keys: [0, 1] },
      ],
      cells: [],
    };
    for (let x = 0; x <= 1; x++) {
      for (let y = 0; y <= 1; y++) {
        for (let z = 0; z <= 1; z++) {
          grid3d.cells.push({ coordinate: [x, y, z], form: x + 2 * y + 4 * z });
        }
      }
    }
    const w3 = resolveKeyGridWeights(grid3d, { PX: 0.25, PY: 0.5, PZ: 0.75 }, map);
    expect(w3.length).toBe(8);
    expect(interpolateFloat(w3.map((c) => ({ value: c.cell.form, weight: c.weight })))).toBeCloseTo(
      0.25 + 1.0 + 3.0,
      5,
    );
  });

  test('sparse grid omits missing cells without renormalizing weights', () => {
    const grid: KeyGrid<number> = {
      axes: [{ parameter: 'PX', keys: [0, 10] }],
      cells: [{ coordinate: [1], form: 100 }],
    };
    const w = resolveKeyGridWeights(grid, { PX: 5 });
    expect(w.length).toBe(1);
    expect(w[0]!.weight).toBeCloseTo(0.5, 6);
    expect(interpolateFloat(w.map((c) => ({ value: c.cell.form, weight: c.weight })))).toBeCloseTo(50, 5);
  });

  test('channel grid handles scalar, color and floor flag interpolation', () => {
    const colorGrid: KeyGrid<ChannelValue> = {
      axes: [{ parameter: 'PX', keys: [0, 10] }],
      cells: [
        { coordinate: [0], form: { kind: 'color', color: { red: 0, green: 1, blue: 0 } } },
        { coordinate: [1], form: { kind: 'color', color: { red: 1, green: 0, blue: 0 } } },
      ],
    };
    const cv = evaluateChannelGrid('MULTIPLY_COLOR', colorGrid, { PX: 2.5 });
    expect(cv.kind).toBe('color');
    if (cv.kind === 'color') {
      expect(cv.color.red).toBeCloseTo(0.25, 6);
      expect(cv.color.green).toBeCloseTo(0.75, 6);
    }
    const flagGrid: KeyGrid<ChannelValue> = {
      axes: [{ parameter: 'PX', keys: [0, 5, 10] }],
      cells: [
        { coordinate: [0], form: { kind: 'flag', value: false } },
        { coordinate: [1], form: { kind: 'flag', value: true } },
        { coordinate: [2], form: { kind: 'flag', value: false } },
      ],
    };
    expect(interpolateFlag(flagGrid, { PX: 7.9 })).toBe(true);
    expect(interpolateFlag(flagGrid, { PX: 4.9 })).toBe(false);
    expect(interpolateRgb([{ color: { red: 1, green: 0.5, blue: 0 }, weight: 0.5 }]).green).toBeCloseTo(0.25, 6);
  });

  test('applyBlendBindings multiplies piecewise limit weights and ignores neutral key', () => {
    const bindings: BlendBinding<string>[] = [
      {
        parameter: 'PX',
        keys: [0, 1],
        neutralIndex: 0,
        shapes: [null, 'smile'],
        limits: [
          {
            parameter: 'PY',
            points: [
              { value: 0, weight: 0 },
              { value: 10, weight: 0.5 },
            ],
          },
        ],
      },
    ];
    expect(evaluateBlendLimit(bindings[0]!.limits[0]!, 5)).toBeCloseTo(0.25, 6);
    const active = applyBlendBindings(bindings, { PX: 0.8, PY: 5 });
    expect(active).toEqual([{ shape: 'smile', weight: 0.2 }]);
  });
});
