import { initializeCanvas, writePsdBuffer, type Layer, type Psd } from "ag-psd";
import { createCanvas } from "@napi-rs/canvas";

initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);
/** 小尺寸真实 PSD 文件可反复生成，像素颜色与保存合成分别指定，不依赖私有原画。 */
export function plane(width: number, height: number, color: number[]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(color, i);
  return { width, height, data };
}
/** 同名、隐藏、负坐标、normal 组与半透明蒙版共同检验稳定下标及精确 alpha。 */
export function inspectionFixture(extra?: Partial<Layer>): Buffer {
  const psd: Psd = { width: 64, height: 48, imageData: plane(64, 48, [24, 48, 96, 255]), children: [
    { name: "same", left: -2, top: 0, imageData: plane(24, 24, [255, 0, 0, 255]) },
    { name: "group", blendMode: "normal", opacity: .5, children: [
      { name: "same", left: 8, top: 8, imageData: plane(24, 24, [0, 255, 0, 255]), ...extra },
      { name: "masked", left: 16, top: 12, imageData: plane(24, 24, [0, 0, 255, 128]),
        mask: { left: 20, top: 16, defaultColor: 0, imageData: plane(8, 8, [128, 128, 128, 255]) } },
      { name: "hidden", hidden: true, left: 0, top: 0, imageData: plane(8, 8, [255, 255, 0, 255]) },
    ] },
  ] };
  return writePsdBuffer(psd);
}
