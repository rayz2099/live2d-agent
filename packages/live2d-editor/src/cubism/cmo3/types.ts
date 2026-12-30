/**
 * CMO3 编解码公共类型定义。
 */

import type { Live2dProject } from '../../core/model';
import type { CaffArchive } from '../caff/types';

/** 待嵌入 `.cmo3` 的单张图集 PNG 页。 */
export interface Cmo3PageInput {
  width: number;
  height: number;
  png: Uint8Array;
}

/** 导出至 `.cmo3` 过程中无法无损表达的字段损耗记录。 */
export interface Cmo3Loss {
  code: string;
  targetId?: string;
  message: string;
}

/** `buildCmo3Archive` 的可选参数。 */
export interface Cmo3WriteOptions {
  /** 模型显示名，写入 `CModelSource.name`。 */
  modelName?: string;
  /** 目标 `fileFormatVersion`，默认按 `project.authoring.runtime` 推导（Cubism 5.3 -> `"503000005"`）。 */
  fileFormatVersion?: string;
  /** CAFF 容器 XOR 混淆密钥，默认使用固定合法 32 位正整数。 */
  obfuscateKey?: number;
  /** 可选 CAFF 头部预览图（PNG）。 */
  previewPng?: Uint8Array;
  previewWidth?: number;
  previewHeight?: number;
  /** 可选的单图层 PNG 映射（key = tileId）。传入时写入 CLayer 独立 PNG，否则引用图集页资源。 */
  tilePngs?: Readonly<Record<string, Uint8Array>>;
}

/** `buildCmo3Archive` 返回结果。 */
export interface Cmo3WriteResult {
  archive: CaffArchive;
  /** 用户部件 ID -> `CPartGuid.uuid` 映射，供 `.can3` 关联部件动画轨道。 */
  partGuids: Record<string, string>;
  fileFormatVersion: string;
  losses: Cmo3Loss[];
}

/** `parseCmo3Archive` 返回的 PNG 条目。 */
export interface Cmo3ExtractedImage {
  filename: string;
  bytes: Uint8Array;
}

/** `parseCmo3Archive` 返回结果。 */
export interface Cmo3ReadResult {
  project: Live2dProject;
  images: Cmo3ExtractedImage[];
  fileFormatVersion: string | null;
  /** 读取阶段遇到的未支持特性/静默忽略项显式损耗报告。 */
  losses: Cmo3Loss[];
}
