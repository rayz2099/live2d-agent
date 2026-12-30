import type { Asset } from "../../../src/library/inspect";
import { PsdView } from "./psd-view";
import { RuntimeView } from "./runtime-view";

/** 资源检查入口：PSD 走素材检查，Live2D / Spine 走运行包播放与结构检查。 */
export function Inspector({ asset }: { asset: Asset }) {
  return asset.kind === "psd" ? <PsdView key={asset.id} asset={asset} /> : <RuntimeView key={asset.id} asset={asset} />;
}
