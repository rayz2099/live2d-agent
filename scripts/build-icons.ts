import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";

const ROOT = resolve(import.meta.dir, "..");
const ASSETS_DIR = resolve(ROOT, "desktop/assets");
const ICON_SVG = resolve(ASSETS_DIR, "icon.svg");
const TRAY_SVG = resolve(ASSETS_DIR, "tray-icon.svg");

/** 将多张 PNG buffer 按标准 Windows ICO 容器格式打包（PNG-in-ICO，支持 16~256px 透明通道）。 */
function encodeIco(frames: Array<{ size: number; png: Buffer }>): Buffer {
  const count = frames.length;
  const headerSize = 6;
  const dirEntrySize = 16;
  const dirSize = dirEntrySize * count;
  const header = Buffer.alloc(headerSize + dirSize);

  // ICONDIR: reserved=0, type=1 (ICO), count=N
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  let offset = headerSize + dirSize;
  for (let i = 0; i < count; i++) {
    const { size, png } = frames[i];
    const base = headerSize + i * dirEntrySize;
    header.writeUInt8(size >= 256 ? 0 : size, base + 0); // width (0 表示 256)
    header.writeUInt8(size >= 256 ? 0 : size, base + 1); // height (0 表示 256)
    header.writeUInt8(0, base + 2); // colorCount
    header.writeUInt8(0, base + 3); // reserved
    header.writeUInt16LE(1, base + 4); // planes
    header.writeUInt16LE(32, base + 6); // bitCount (RGBA)
    header.writeUInt32LE(png.length, base + 8); // bytesInRes
    header.writeUInt32LE(offset, base + 12); // imageOffset
    offset += png.length;
  }

  return Buffer.concat([header, ...frames.map((f) => f.png)]);
}

/**
 * 将完整尺寸 PNG 集合按 Apple ICNS 规范封装（支持 16/32/64/128/256/512/1024 及 Retina @2x），
 * 避免依赖系统沙盒受限的外部二进制工具，并保证跨平台 CI 可复现。
 */
function encodeIcns(entries: Array<{ type: string; png: Buffer }>): Buffer {
  const chunks = entries.map(({ type, png }) => {
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.write(type, 0, 4, "ascii");
    chunkHeader.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([chunkHeader, png]);
  });
  const totalLen = 8 + chunks.reduce((sum, c) => sum + c.length, 0);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write("icns", 0, 4, "ascii");
  fileHeader.writeUInt32BE(totalLen, 4);
  return Buffer.concat([fileHeader, ...chunks]);
}

/** 渲染 SVG 为指定尺寸的 RGBA PNG；显式设置输出 DPI 以满足 macOS 图标规范。 */
async function renderSvgPng(svgPath: string, size: number, outDpi = 72): Promise<Buffer> {
  const inputDensity = size >= 512 ? 300 : size >= 128 ? 240 : 192;
  return sharp(svgPath, { density: inputDensity })
    .resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .withMetadata({ density: outDpi })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function main() {
  // 1. 生成 1024x1024 主应用图标 PNG
  const png1024 = await renderSvgPng(ICON_SVG, 1024, 144);
  writeFileSync(resolve(ASSETS_DIR, "icon.png"), png1024);

  // 2. 生成 36x36 状态栏托盘图标 PNG（18pt@2x Retina）
  const trayPng36 = await renderSvgPng(TRAY_SVG, 36, 144);
  writeFileSync(resolve(ASSETS_DIR, "tray-icon.png"), trayPng36);

  // 3. 预渲染各尺寸 PNG 供 ICO 与 ICNS 共用
  const sizes = [16, 32, 48, 64, 128, 256, 512];
  const bySize = new Map<number, Buffer>([[1024, png1024]]);
  await Promise.all(
    sizes.map(async (size) => {
      bySize.set(size, await renderSvgPng(ICON_SVG, size, 72));
    }),
  );

  // 4. 生成 Windows 多尺寸 ICO（16/32/48/64/128/256）
  const icoSizes = [16, 32, 48, 64, 128, 256];
  const icoFrames = icoSizes.map((size) => ({ size, png: bySize.get(size)! }));
  writeFileSync(resolve(ASSETS_DIR, "icon.ico"), encodeIco(icoFrames));

  // 5. 生成 macOS 完整多尺寸 ICNS（16/32/64/128/256/512/1024 + @2x Retina）
  const icnsEntries: Array<{ type: string; png: Buffer }> = [
    { type: "icp4", png: bySize.get(16)! }, // 16x16
    { type: "ic11", png: bySize.get(32)! }, // 16x16@2x
    { type: "icp5", png: bySize.get(32)! }, // 32x32
    { type: "ic12", png: bySize.get(64)! }, // 32x32@2x
    { type: "icp6", png: bySize.get(64)! }, // 64x64
    { type: "ic07", png: bySize.get(128)! }, // 128x128
    { type: "ic13", png: bySize.get(256)! }, // 128x128@2x
    { type: "ic08", png: bySize.get(256)! }, // 256x256
    { type: "ic14", png: bySize.get(512)! }, // 256x256@2x
    { type: "ic09", png: bySize.get(512)! }, // 512x512
    { type: "ic10", png: png1024 }, // 512x512@2x (1024x1024)
  ];
  writeFileSync(resolve(ASSETS_DIR, "icon.icns"), encodeIcns(icnsEntries));

  console.log("Generated icons successfully:", {
    png: "desktop/assets/icon.png (1024x1024)",
    icns: "desktop/assets/icon.icns (16/32/64/128/256/512/1024 + @2x)",
    ico: "desktop/assets/icon.ico (16/32/48/64/128/256)",
    tray: "desktop/assets/tray-icon.png (36x36)",
  });
}

await main();
