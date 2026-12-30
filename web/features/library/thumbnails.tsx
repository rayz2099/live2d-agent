import { useEffect, useState } from "react";
import { kindName, type Asset, type ProjectSummary } from "./model";

/** 格式化项目运行已耗时，供首页并行运行态卡片与列表展示。 */
export function formatRunElapsed(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}m${String(sec).padStart(2, "0")}s`;
}

/** 列表缩略图：Spine 工程不写根目录 thumbnail.png，允许按服务端回退接口异步探测加载。 */
export function ProjectThumbnail({ project, trashed }: { project: ProjectSummary; trashed: boolean }) {
  const [failed, setFailed] = useState(false);
  const isSpineEditor = project.engine === "spine-editor";
  const canTryThumb = project.thumbnail || isSpineEditor;
  useEffect(() => {
    setFailed(false);
  }, [project.id, project.thumbnail, trashed]);

  if (canTryThumb && !failed) {
    const src = `/api/projects/${project.id}/thumbnail${trashed ? "?trash=1" : ""}`;
    return (
      <img
        className="h-[62px] w-[52px] rounded bg-secondary object-contain"
        src={src}
        alt=""
        loading="lazy"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span className="grid h-[62px] w-[52px] shrink-0 content-center justify-center rounded-md bg-secondary text-[10px] font-medium tracking-[0.03em] text-muted">
      {isSpineEditor ? "骨骼" : "项目"}
    </span>
  );
}

/** 资源缩略图：图片缺失或加载失败时回退为格式标签，避免显示浏览器裂图图标。 */
export function AssetThumbnail({ asset }: { asset: Asset }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [asset.id, asset.previewUrl]);

  if (asset.previewUrl && !failed) {
    return (
      <img
        className="h-[62px] w-[52px] shrink-0 rounded-md bg-secondary object-contain"
        src={asset.previewUrl}
        alt=""
        loading="lazy"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span className="grid h-[62px] w-[52px] shrink-0 content-center justify-center rounded-md bg-secondary text-[10px] font-medium tracking-[0.03em] text-muted">
      {kindName(asset.kind)}
    </span>
  );
}
