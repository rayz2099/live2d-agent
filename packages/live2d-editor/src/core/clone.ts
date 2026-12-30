/**
 * 兼容 Immer Draft Proxy 的纯数据深拷贝工具。
 *
 * structuredClone 遇到 Proxy（如 Immer produce 回调内的 draft）会抛 DataCloneError；
 * 此处仅遍历普通对象与数组生成独立 JSON 兼容副本，供 keyformSynth / rigIr / psdSync 复用。
 */

export function clonePlain<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) {
      out[i] = clonePlain(value[i]);
    }
    return out as unknown as T;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const keys = Object.keys(src);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    out[k] = clonePlain(src[k]);
  }
  return out as T;
}
