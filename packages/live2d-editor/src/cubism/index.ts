/**
 * 纯 TypeScript Live2D Cubism 5.3 / 5.0 编解码统一入口（服务端专用）。
 *
 * 注意：CAFF 与 CAN3 模块依赖 `node:zlib` / `node:crypto`，
 * 严禁从浏览器端入口 `packages/live2d-editor/src/index.ts` 重导出本文件。
 */

import { isCaff, readCaff } from './caff/caff';
import { parseCmo3Archive } from './cmo3/cmo3-reader';
import type { Cmo3ReadResult } from './cmo3/types';

export * from './caff/types';
export { isCaff, readCaff, writeCaff } from './caff/caff';
export * from './moc3';
export * from './cmo3';
export * from './can3';
export * from './roundtrip';

/** 校验 CAFF 魔数并解析 `.cmo3` 字节流为内存 Live2dProject 与内嵌 PNG 列表。 */
export function importCmo3Bytes(bytes: Uint8Array): Cmo3ReadResult {
  if (!isCaff(bytes)) {
    throw new Error('输入文件缺少有效的 CAFF 魔数，无法按 .cmo3 解析');
  }
  const archive = readCaff(bytes);
  return parseCmo3Archive(archive);
}
