import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveFfmpegBin } from "../src/export-delivery";
import { measureVideoMotion } from "../src/video/motion-track";

describe("video_measure_motion 定量测轨与相位滞后", () => {
  test("使用 ffmpeg 合成已知周期与滞后的双亮块视频并精确测出周期与正 lagSec", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-vtrack-"));
    try {
      const videoPath = join(dir, "synth.mp4");
      const ffmpeg = resolveFfmpegBin();
      // 主亮块（上方 y=60）周期 1.5s 正弦横摆；滞后亮块（下方 y=180）延迟 0.25s 跟随
      const proc = Bun.spawn(
        [
          ffmpeg,
          "-y",
          "-v", "error",
          "-f", "lavfi",
          "-i", "color=c=0x101018:s=240x240:r=12:d=3",
          "-f", "lavfi",
          "-i", "color=c=0xf0f4ff:s=28x28:r=12:d=3",
          "-f", "lavfi",
          "-i", "color=c=0xe8eeff:s=28x28:r=12:d=3",
          "-filter_complex",
          "[0:v][1:v]overlay=x='106+28*sin(2*PI*t/1.5)':y=46[tmp];[tmp][2:v]overlay=x='106+28*sin(2*PI*(t-0.25)/1.5)':y=166[out]",
          "-map", "[out]",
          "-c:v", "libx264",
          "-pix_fmt", "yuv420p",
          videoPath,
        ],
        { stdout: "ignore", stderr: "pipe" },
      );
      const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(code, err).toBe(0);

      const out = await measureVideoMotion({
        videoPath,
        sampleFps: 12,
        maxFrames: 36,
        rois: [
          { id: "lead", bbox1000: [380, 150, 620, 350], mode: "flow_xy" },
          { id: "lag", bbox1000: [380, 650, 620, 850], mode: "flow_xy" },
        ],
      });
      expect(out.frameCount).toBeGreaterThanOrEqual(30);
      expect(out.rois.length).toBe(2);
      const lead = out.rois[0]!;
      const lag = out.rois[1]!;
      expect(lead.reversals.length).toBeGreaterThanOrEqual(3);
      expect(lead.dominantCycleSec).not.toBeNull();
      expect(Math.abs(lead.dominantCycleSec! - 1.5)).toBeLessThan(0.35);
      expect(lag.lagSec).toBeGreaterThan(0.08);
      expect(lag.lagSec).toBeLessThan(0.5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
