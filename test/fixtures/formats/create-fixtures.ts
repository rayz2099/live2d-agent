import { createCanvas } from '@napi-rs/canvas';

/** 两版导出语法分别构造，再由对应官方解析器测试，不把 4.2 数据改版本冒充 4.3。 */
for (const minor of ['42', '43']) {
  const dir = new URL(`spine-${minor}/`, import.meta.url);
  const mesh = { type: 'mesh', path: 'triangle', uvs: [0, 0, 1, 0, 0, 1], triangles: [0, 1, 2],
    // 每顶点只有一个真实 bone influence，便于精确断言 deform 偏移与世界坐标。
    vertices: [1, 1, 0, 0, 1, 1, 1, 16, 0, 1, 1, 1, 0, 16, 1], hull: 3, width: 16, height: 16 };
  const linked = minor === '42'
    ? { type: 'linkedmesh', path: 'triangle', parent: 'triangle', deform: true }
    : { type: 'linkedmesh', path: 'triangle', source: 'triangle', timelines: true };
  const frames = [{ vertices: [0, 0, 0, 0, 0, 0] }, { time: 1, vertices: [4, 0, 4, 0, 4, 0] }];
  // 已锁定的 4.2.120 / 4.3.13 都把附件时间线放在 attachments 下。
  const animation = { attachments: { default: { shape: { triangle: { deform: frames } } } } };
  const skeleton = { skeleton: { spine: minor === '42' ? '4.2.120' : '4.3.13', width: 32, height: 32 },
    bones: [{ name: 'root' }, { name: 'joint', parent: 'root', x: 8, y: 4, length: 16 }],
    slots: [{ name: 'shape', bone: 'joint', attachment: 'triangle' }, { name: 'image', bone: 'root', attachment: 'region' }],
    skins: [{ name: 'default', attachments: { shape: { triangle: mesh, linked }, image: { region: { path: 'triangle', width: 16, height: 16 } } } }],
    animations: { bend: animation } };
  await Bun.write(new URL('skeleton.json', dir), JSON.stringify(skeleton, null, 2) + '\n');
  await Bun.write(new URL('skeleton.atlas', dir), 'texture.png\nsize: 16,16\nfilter: Nearest,Nearest\npma: false\ntriangle\nbounds: 0,0,16,16\n');
  const canvas = createCanvas(16, 16), ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffcc66'; ctx.fillRect(0, 0, 16, 16);
  await Bun.write(new URL('texture.png', dir), canvas.toBuffer('image/png'));
}
