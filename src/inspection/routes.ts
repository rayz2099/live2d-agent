import type { AssetLibrary } from "../library";
import { LibraryError } from "../library";
import type { Logger } from "../log";
import { psdComposite, psdDoc, psdLayer } from "./psd";

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/** 素材检查接口：只读 PSD 图层树、保存合成图与单层像素；不依赖项目会话。 */
export function inspectionRoutes({
  library,
  log,
  resolveOwner,
}: {
  library: AssetLibrary;
  log: Pick<Logger, "warn">;
  resolveOwner?: (req: Request) => string | undefined;
}) {
  type Req = Bun.BunRequest;
  /** 关闭单请求空闲超时，与 PSD 解析 worker 的 60s 预算对齐。 */
  const route = (fn: (req: Req, path: string) => Promise<Response>) => async (
    req: Req,
    srv?: { timeout(req: globalThis.Request, seconds: number): void },
  ) => {
    srv?.timeout(req, 0);
    try {
      const owner = resolveOwner ? resolveOwner(req) : undefined;
      return await fn(req, await library.sourcePath(req.params.id!, owner));
    } catch (err) {
      const status = err instanceof LibraryError ? err.status : 500;
      const error = err instanceof Error ? err.message : String(err);
      log.warn("PSD 检查失败", { status, error });
      return Response.json({ error }, { status, headers });
    }
  };
  const image = (png: Uint8Array) => new Response(Buffer.from(png), { headers: { ...headers, "Content-Type": "image/png" } });
  return {
    "/api/library/assets/:id/psd": { GET: route(async (_, path) => Response.json(await psdDoc(path), { headers })) },
    "/api/library/assets/:id/psd/composite": { GET: route(async (_, path) => image(await psdComposite(path))) },
    "/api/library/assets/:id/psd/layer": { GET: route(async (req, path) => {
      const id = new URL(req.url).searchParams.get("id") ?? "";
      if (!/^\d+(\/\d+)*$/.test(id)) throw new LibraryError("非法图层 ID");
      return image(await psdLayer(path, id));
    }) },
  };
}
