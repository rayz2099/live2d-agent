import { useEffect, useRef, useState } from "react";
import type { RuntimeMesh } from "../../../src/inspection/types";

/**
 * ArtMesh 详情预览：在所用纹理上裁出该网格的 UV 区域并叠加三角形，
 * 对应 Cubism Editor 里"编辑网格"看到的画面，用来判断网格密度与贴图切割是否合理。
 */
export function MeshPreview({ mesh, texture, flipV = true }: { mesh: RuntimeMesh; texture: string; flipV?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const image = new Image();
    image.onload = () => {
      if (!alive || !ref.current) return;
      const W = image.naturalWidth, H = image.naturalHeight;
      // Cubism V 轴朝上需翻转；Spine atlas UV 原点即左上角，无需翻转。
      const pts: [number, number][] = [];
      for (let i = 0; i < mesh.uvs.length; i += 2) {
        const v = mesh.uvs[i + 1]!;
        pts.push([mesh.uvs[i]! * W, (flipV ? 1 - v : v) * H]);
      }
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]), pad = 8;
      const x0 = Math.max(0, Math.min(...xs) - pad), y0 = Math.max(0, Math.min(...ys) - pad);
      const w = Math.min(W, Math.max(...xs) + pad) - x0, h = Math.min(H, Math.max(...ys) + pad) - y0;
      const c = ref.current, box = 240, dpr = devicePixelRatio || 1, s = box / Math.max(w, h, 1);
      c.style.width = `${w * s}px`; c.style.height = `${h * s}px`;
      c.width = Math.round(w * s * dpr); c.height = Math.round(h * s * dpr);
      const ctx = c.getContext("2d")!;
      ctx.setTransform(s * dpr, 0, 0, s * dpr, -x0 * s * dpr, -y0 * s * dpr);
      ctx.drawImage(image, 0, 0);
      ctx.beginPath();
      const t = mesh.triangles;
      for (let i = 0; i < t.length; i += 3) { ctx.moveTo(...pts[t[i]!]!); ctx.lineTo(...pts[t[i + 1]!]!); ctx.lineTo(...pts[t[i + 2]!]!); ctx.closePath(); }
      ctx.strokeStyle = "#f59e0b"; ctx.lineWidth = 1 / s; ctx.stroke();
      ctx.fillStyle = "#22d3ee";
      for (const p of pts) ctx.fillRect(p[0] - 1.5 / s, p[1] - 1.5 / s, 3 / s, 3 / s);
    };
    image.onerror = () => alive && setError("纹理读取失败");
    image.src = texture;
    return () => { alive = false; };
    // UV 与三角形不随参数变化，拖参数时不必重画纹理。
  }, [mesh.nodeId, texture, flipV]);
  return error ? <p className="psd-error">{error}</p> : <div className="layer-preview bg-checker"><canvas ref={ref} aria-label="网格 UV 预览" /></div>;
}
