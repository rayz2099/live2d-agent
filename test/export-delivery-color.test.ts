/**
 * 校验 MJPEG 离屏帧转码至 MP4 时的 BT.709 limited(tv) 色彩空间标签，
 * 防止回退为 yuvj420p/pc 或缺失 VUI 导致跨播放器色偏。
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transcodeWebglVideoFile, validateRawVideoHeaderBytes } from '../src/export-delivery';

describe('transcodeWebglVideoFile color metadata', () => {
  test('MJPEG -> MP4 输出 yuv420p + BT.709 TV range', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'l2d-color-test-'));
    try {
      const framePath = join(dir, 'frame.jpg');
      const mjpegPath = join(dir, 'frames.mjpeg');
      const outPath = join(dir, 'out.mp4');

      // 先生成单帧合法 JPEG，再拼接 6 帧构造最小 MJPEG 流。
      const gen = Bun.spawnSync(
        ['ffmpeg', '-y', '-f', 'lavfi', '-i', 'color=c=#e8b4c8:s=64x64:d=1', '-frames:v', '1', '-q:v', '4', framePath],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      expect(gen.exitCode).toBe(0);
      const jpeg = readFileSync(framePath);
      const stream = new Uint8Array(jpeg.byteLength * 6);
      for (let i = 0; i < 6; i++) stream.set(jpeg, i * jpeg.byteLength);
      writeFileSync(mjpegPath, stream);

      const res = await transcodeWebglVideoFile({
        inputFilePath: mjpegPath,
        inputExt: 'mjpeg',
        format: 'mp4',
        outFilePath: outPath,
        fps: 15,
      });
      expect(res.bytes).toBeGreaterThan(0);

      const probe = Bun.spawnSync(
        [
          'ffprobe',
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=pix_fmt,color_range,color_space,color_primaries,color_transfer',
          '-of',
          'json',
          outPath,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      expect(probe.exitCode).toBe(0);
      const parsed = JSON.parse(new TextDecoder().decode(probe.stdout)) as {
        streams: Array<Record<string, string>>;
      };
      const st = parsed.streams[0]!;
      expect(st.pix_fmt).toBe('yuv420p');
      expect(st.color_range).toBe('tv');
      expect(st.color_space).toBe('bt709');
      expect(st.color_primaries).toBe('bt709');
      expect(st.color_transfer).toBe('bt709');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('MPNG -> MOV (ProRes 4444) 保留透明通道与 BT.709 TV 标签', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'l2d-mov-alpha-'));
    try {
      const framePath = join(dir, 'frame.png');
      const mpngPath = join(dir, 'frames.mpng');
      const outPath = join(dir, 'out.mov');
      const ffmpegBin = join(import.meta.dir, '..', 'bin', 'ffmpeg');
      const ffprobeBin = join(import.meta.dir, '..', 'bin', 'ffprobe');
      const prevFfmpeg = process.env.LIVE2D_ENV_FFMPEG;
      const prevFfprobe = process.env.LIVE2D_ENV_FFPROBE;
      process.env.LIVE2D_ENV_FFMPEG = ffmpegBin;
      process.env.LIVE2D_ENV_FFPROBE = ffprobeBin;

      try {
        // 构造含透明底 (0,0,0,0) 与半透明色块 (220,60,140,128) 的 PNG 序列流（奇数宽 65 验证黑边防护）。
        const gen = Bun.spawnSync(
          [
            ffmpegBin,
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-f',
            'lavfi',
            '-i',
            "nullsrc=s=65x64:d=0.1:r=10,format=rgba,geq=r='if(between(X,16,47)*between(Y,16,47),220,0)':g='if(between(X,16,47)*between(Y,16,47),60,0)':b='if(between(X,16,47)*between(Y,16,47),140,0)':a='if(between(X,16,47)*between(Y,16,47),128,0)'",
            '-frames:v',
            '1',
            framePath,
          ],
          { stdout: 'pipe', stderr: 'pipe' },
        );
        expect(gen.exitCode).toBe(0);
        const png = readFileSync(framePath);
        const stream = new Uint8Array(png.byteLength * 4);
        for (let i = 0; i < 4; i++) stream.set(png, i * png.byteLength);
        writeFileSync(mpngPath, stream);

        const res = await transcodeWebglVideoFile({
          inputFilePath: mpngPath,
          inputExt: 'mpng',
          format: 'mov',
          outFilePath: outPath,
          fps: 10,
        });
        expect(res.bytes).toBeGreaterThan(0);
        expect(res.codec).toBe('prores');
        expect(res.pixFmt).toContain('yuva');
        expect(res.hasAlpha).toBe(true);
        expect(res.width).toBe(66);
        expect(res.height).toBe(64);

        const probe = Bun.spawnSync(
          [
            ffprobeBin,
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=codec_name,codec_tag_string,pix_fmt,color_range,color_space,color_primaries,color_transfer',
            '-of',
            'json',
            outPath,
          ],
          { stdout: 'pipe', stderr: 'pipe' },
        );
        expect(probe.exitCode).toBe(0);
        const st = (JSON.parse(new TextDecoder().decode(probe.stdout)) as { streams: Array<Record<string, string>> }).streams[0]!;
        expect(st.codec_name).toBe('prores');
        expect(st.codec_tag_string).toBe('ap4h');
        expect(st.pix_fmt).toContain('yuva');
        expect(st.color_range).toBe('tv');
        expect(st.color_space).toBe('bt709');
        expect(st.color_primaries).toBe('bt709');
        expect(st.color_transfer).toBe('bt709');

        const decoded = Bun.spawnSync(
          [ffmpegBin, '-hide_banner', '-loglevel', 'error', '-i', outPath, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
          { stdout: 'pipe', stderr: 'pipe' },
        );
        expect(decoded.exitCode).toBe(0);
        const raw = new Uint8Array(decoded.stdout);
        const alphaAt = (x: number, y: number) => raw[(y * 66 + x) * 4 + 3]!;
        expect(alphaAt(0, 0)).toBe(0);
        expect(alphaAt(65, 32)).toBe(0);
        expect(alphaAt(24, 24)).toBeGreaterThanOrEqual(124);
        expect(alphaAt(24, 24)).toBeLessThanOrEqual(132);
      } finally {
        if (prevFfmpeg === undefined) delete process.env.LIVE2D_ENV_FFMPEG;
        else process.env.LIVE2D_ENV_FFMPEG = prevFfmpeg;
        if (prevFfprobe === undefined) delete process.env.LIVE2D_ENV_FFPROBE;
        else process.env.LIVE2D_ENV_FFPROBE = prevFfprobe;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('VP9 Alpha WebM -> MOV (ProRes 4444) 显式使用 libvpx-vp9 保留透明通道', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'l2d-vp9-mov-'));
    try {
      const webmPath = join(dir, 'alpha.webm');
      const outPath = join(dir, 'out.mov');
      const ffmpegBin = join(import.meta.dir, '..', 'bin', 'ffmpeg');
      const ffprobeBin = join(import.meta.dir, '..', 'bin', 'ffprobe');
      const prevFfmpeg = process.env.LIVE2D_ENV_FFMPEG;
      const prevFfprobe = process.env.LIVE2D_ENV_FFPROBE;
      process.env.LIVE2D_ENV_FFMPEG = ffmpegBin;
      process.env.LIVE2D_ENV_FFPROBE = ffprobeBin;

      try {
        const gen = Bun.spawnSync(
          [
            ffmpegBin,
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-f',
            'lavfi',
            '-i',
            "nullsrc=s=64x64:d=0.3:r=10,format=rgba,geq=r='if(between(X,16,47)*between(Y,16,47),220,0)':g='if(between(X,16,47)*between(Y,16,47),60,0)':b='if(between(X,16,47)*between(Y,16,47),140,0)':a='if(between(X,16,47)*between(Y,16,47),128,0)'",
            '-c:v',
            'libvpx-vp9',
            '-pix_fmt',
            'yuva420p',
            '-auto-alt-ref',
            '0',
            webmPath,
          ],
          { stdout: 'pipe', stderr: 'pipe' },
        );
        expect(gen.exitCode).toBe(0);

        const res = await transcodeWebglVideoFile({
          inputFilePath: webmPath,
          inputExt: 'webm',
          format: 'mov',
          outFilePath: outPath,
        });
        expect(res.codec).toBe('prores');
        expect(res.hasAlpha).toBe(true);

        const decoded = Bun.spawnSync(
          [ffmpegBin, '-hide_banner', '-loglevel', 'error', '-i', outPath, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
          { stdout: 'pipe', stderr: 'pipe' },
        );
        expect(decoded.exitCode).toBe(0);
        const raw = new Uint8Array(decoded.stdout);
        expect(raw[3]).toBe(0);
        const fgAlpha = raw[(24 * 64 + 24) * 4 + 3]!;
        expect(fgAlpha).toBeGreaterThanOrEqual(120);
        expect(fgAlpha).toBeLessThanOrEqual(136);
      } finally {
        if (prevFfmpeg === undefined) delete process.env.LIVE2D_ENV_FFMPEG;
        else process.env.LIVE2D_ENV_FFMPEG = prevFfmpeg;
        if (prevFfprobe === undefined) delete process.env.LIVE2D_ENV_FFPROBE;
        else process.env.LIVE2D_ENV_FFPROBE = prevFfprobe;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('非法 MPNG 魔数抛 400 校验错误', () => {
    const fake = new Uint8Array(80);
    expect(() => validateRawVideoHeaderBytes(fake, fake.byteLength, 'mpng')).toThrow(/PNG 魔数/);
  });
});
