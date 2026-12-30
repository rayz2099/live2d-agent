/**
 * 观察现场放在 URL hash：`/?asset=<id>#v=<json>`。
 * 复制地址栏即可分享同一视图；hash 不发往服务器，也不进入浏览历史，避免缩放手势刷满后退栈。
 */
const KEY = "v";
let timer: ReturnType<typeof setTimeout> | null = null;

/** 链接被手改或来自旧版本时只当作没有现场，不阻止打开资源本身。 */
export function readView<T extends object>(): Partial<T> {
  try {
    const raw = new URLSearchParams(location.hash.slice(1)).get(KEY);
    const value = raw ? JSON.parse(raw) : null;
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

/** 合并 300ms 内的连续写入：Safari 对 replaceState 有频率上限，拖拽缩放会触发。 */
export function writeView(view: object): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    const url = new URL(location.href);
    url.hash = `${KEY}=${encodeURIComponent(JSON.stringify(view))}`;
    history.replaceState(history.state, "", url);
  }, 300);
}

/** 复制前立即落盘最后一次状态，保证链接与画面一致。 */
export async function copyLink(view: object): Promise<string> {
  if (timer) { clearTimeout(timer); timer = null; }
  const url = new URL(location.href);
  url.hash = `${KEY}=${encodeURIComponent(JSON.stringify(view))}`;
  history.replaceState(history.state, "", url);
  await navigator.clipboard.writeText(url.href);
  return url.href;
}

/** 数字字段来自 URL，必须是有限数才采用，否则回到默认值。 */
export const num = (value: unknown, fallback: number) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
