import type { RgbaImage } from "./image";

/**
 * 边缘色彩外延（Color Bleed / Edge Extrusion）。
 * 算法原理与 live2d-agent-kit/scripts/AtlasAlpha.java 对齐：
 * 将不透明边缘像素（alpha > 0）的 RGB 向透明区域（alpha == 0）进行广度优先泛洪（BFS）。
 *
 * 核心价值：
 * 消除 Live2D 动作变形拉伸与 WebGL 双线性插值时因透明黑底（0x00000000）混入而产生的脏黑边与白边。
 */
export function applyColorBleed(image: RgbaImage, maxDepth = 32): RgbaImage {
  const { width, height } = image;
  const total = width * height;
  const owner = new Int32Array(total).fill(-1);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  // 1. 收集所有具有可见不透明度的像素作为泛洪源
  for (let i = 0; i < total; i++) {
    const alpha = image.data[i * 4 + 3]!;
    if (alpha > 0) {
      owner[i] = i;
      queue[tail++] = i;
    }
  }

  // 2. BFS 向周围透明像素泛洪最近邻有效 RGB 拥有者
  for (let depth = 0; depth < maxDepth && head < tail; depth++) {
    const end = tail;
    while (head < end) {
      const idx = queue[head++]!;
      const x = idx % width;
      const y = Math.floor(idx / width);

      // 4-邻域搜索
      if (x > 0 && owner[idx - 1]! < 0) {
        owner[idx - 1] = owner[idx]!;
        queue[tail++] = idx - 1;
      }
      if (x + 1 < width && owner[idx + 1]! < 0) {
        owner[idx + 1] = owner[idx]!;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && owner[idx - width]! < 0) {
        owner[idx - width] = owner[idx]!;
        queue[tail++] = idx - width;
      }
      if (y + 1 < height && owner[idx + width]! < 0) {
        owner[idx + width] = owner[idx]!;
        queue[tail++] = idx + width;
      }
    }
  }

  // 3. 克隆结果并更新 RGB，Alpha 通道严格保持原样
  const result = image.clone();
  for (let i = 0; i < total; i++) {
    const srcIdx = owner[i]!;
    if (srcIdx >= 0) {
      result.data[i * 4] = image.data[srcIdx * 4]!;
      result.data[i * 4 + 1] = image.data[srcIdx * 4 + 1]!;
      result.data[i * 4 + 2] = image.data[srcIdx * 4 + 2]!;
      // alpha 保留
    }
  }

  return result;
}
