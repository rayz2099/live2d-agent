/**
 * Live2D Cubism CAFF 容器共享数据结构（.cmo3 与 .can3 共用）。
 *
 * 严格对齐 reverse/live2d/tools/caff_unpack.py 与 Cubism ArchiveFormat：
 * 文件头与预览块明文大端存储，文件表与标记 obfuscated 的 payload 经 obfuscateKey 按字段/字节异或。
 */

/** CAFF 压缩枚举：raw=16、fast=33、small=37（ZIP 单文件 `contents`）。 */
export type CaffCompressOption = 'raw' | 'fast' | 'small';

export const CAFF_COMPRESS_NO: Record<CaffCompressOption, number> = {
  raw: 16,
  fast: 33,
  small: 37,
};

export const CAFF_MAGIC = 'CAFF';
export const CAFF_IMAGE_TYPE_NOT_INIT = 0;
export const CAFF_IMAGE_TYPE_PNG = 1;
export const CAFF_IMAGE_TYPE_NONE = 127;
export const CAFF_COLOR_TYPE_NOT_INIT = 0;
export const CAFF_COLOR_TYPE_ARGB = 1;
export const CAFF_COLOR_TYPE_RGB = 2;
export const CAFF_COLOR_TYPE_NONE = 127;

/** 单个 CAFF 归档条目（content 为解密且解压后的明文字节）。 */
export interface CaffEntry {
  /** 归档内相对路径（例如 `main.xml` 或 `files/image_0.png`）。 */
  path: string;
  /** Cubism 条目标签（例如 `main_xml`、`image`、空串）。 */
  tag: string;
  /** 条目明文内容字节。 */
  content: Uint8Array;
  /** 写出时采用的压缩策略。 */
  compression: CaffCompressOption;
  /** 写出时是否使用 obfuscateKey 对 payload 异或混淆。 */
  obfuscated: boolean;
}

/** CAFF 头部内嵌缩略预览元数据（明文存储，不经异或混淆）。 */
export interface CaffPreview {
  imageType: number;
  colorType: number;
  width: number;
  height: number;
  png: Uint8Array | null;
}

/** 完整解析或待写出的 CAFF 容器对象。 */
export interface CaffArchive {
  archiveVersion: [number, number, number];
  formatIdentifier: string;
  formatVersion: [number, number, number];
  obfuscateKey: number;
  preview: CaffPreview;
  entries: CaffEntry[];
}
