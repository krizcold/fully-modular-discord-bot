import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  _imageJobStats,
  _resetImageJobPeak,
  _runImageJob,
  blank,
  circle,
  composite,
  crop,
  encodeGif,
  encodePng,
  loadImage,
  resize,
  type Frame,
} from '@internal/utils/images';

// NB86 section 1 (design.md): the image library modules call, entered through its own functions.

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const RED = { r: 255, g: 0, b: 0 };
const GREEN = { r: 0, g: 255, b: 0 };
const BLUE = { r: 0, g: 0, b: 255 };

function pixel(frame: Frame, x: number, y: number): number[] {
  const o = (y * frame.width + x) * 4;
  return [...frame.rgba.subarray(o, o + 4)];
}

/** A 3-frame GIF made with sharp itself, so the library's reader is checked against another writer's file. */
async function threeFrameGif(delays: number[]): Promise<Buffer> {
  const w = 4;
  const h = 3;
  const frames = [RED, GREEN, BLUE].map(c => blank(w, h, c).rgba);
  return sharp(Buffer.concat(frames), { raw: { width: w, height: h * 3, channels: 4, pageHeight: h } }).gif({ delay: delays, loop: 0 }).toBuffer();
}

/** Random noise compresses badly, so a small byte limit needs more than one try. */
function noise(width: number, height: number, seed: number): Frame {
  const rgba = Buffer.alloc(width * height * 4);
  let x = seed;
  for (let i = 0; i < rgba.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      rgba[i + c] = (x >> 16) & 0xff;
    }
    rgba[i + 3] = 255;
  }
  return { width, height, rgba };
}

function response(body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Response {
  return new Response(body, { status: 200, headers });
}

describe('loadImage', () => {
  it('1: a 3-frame GIF loads as 3 frames with its delays', async () => {
    const answer = await loadImage({ buffer: await threeFrameGif([50, 60, 70]) });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.value.animated).toBe(true);
    expect(answer.value.frames).toHaveLength(3);
    expect(answer.value.delaysMs).toEqual([50, 60, 70]);
    expect(answer.value.frames.map(f => [f.width, f.height])).toEqual([[4, 3], [4, 3], [4, 3]]);
    expect(pixel(answer.value.frames[0], 1, 1)).toEqual([255, 0, 0, 255]);
    expect(pixel(answer.value.frames[1], 1, 1)).toEqual([0, 255, 0, 255]);
    expect(pixel(answer.value.frames[2], 1, 1)).toEqual([0, 0, 255, 255]);
  });

  it('a still PNG loads as one frame, not animated', async () => {
    const png = await sharp(blank(2, 2, BLUE).rgba, { raw: { width: 2, height: 2, channels: 4 } }).png().toBuffer();
    const answer = await loadImage({ buffer: png });
    expect(answer).toMatchObject({ ok: true, value: { animated: false, delaysMs: [0] } });
  });

  it('a null limits counts as no limits, and a wrong source shape answers bad-input', async () => {
    const png = await sharp(blank(2, 2, BLUE).rgba, { raw: { width: 2, height: 2, channels: 4 } }).png().toBuffer();
    expect(await loadImage({ buffer: png }, null)).toMatchObject({ ok: true, value: { animated: false } });
    expect(await loadImage({ buffer: 'not a buffer' } as never, null)).toMatchObject({ ok: false, reason: 'bad-input' });
  });

  it('a buffer that is no picture answers not-an-image', async () => {
    expect(await loadImage({ buffer: Buffer.from('plain text, no picture') })).toMatchObject({ ok: false, reason: 'not-an-image' });
  });

  it('2: a URL off Discord\'s hosts answers host-not-allowed and fetch is never called', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const url of [
      'https://example.com/a.png',
      'http://cdn.discordapp.com/a.png',
      'https://cdn.discordapp.com:8443/a.png',
      'https://user:pw@cdn.discordapp.com/a.png',
      'https://cdn.discordapp.com.example.com/a.png',
      'https://127.0.0.1/a.png',
      'not a url',
    ]) {
      expect(await loadImage({ url })).toMatchObject({ ok: false, reason: 'host-not-allowed' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a Discord URL is fetched with redirects not followed and the picture loads', async () => {
    const gif = await threeFrameGif([50, 50, 50]);
    const fetch = vi.fn(async () => new Response(new Uint8Array(gif), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const answer = await loadImage({ url: 'https://cdn.discordapp.com/emojis/1.gif' });
    expect(answer).toMatchObject({ ok: true, value: { animated: true } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: 'manual' });
  });

  it('a redirect answer is not followed: fetch-failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } })));
    expect(await loadImage({ url: 'https://media.discordapp.net/a.png' })).toMatchObject({ ok: false, reason: 'fetch-failed' });
  });

  it('3: a stream past maxBytes answers too-large-download and reading stops at the limit', async () => {
    let reads = 0;
    const chunk = new Uint8Array(1000);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        controller.enqueue(chunk);
      },
    }, { highWaterMark: 0 });
    vi.stubGlobal('fetch', vi.fn(async () => response(body)));
    const answer = await loadImage({ url: 'https://cdn.discordapp.com/a.png' }, { maxBytes: 5000 });
    expect(answer).toMatchObject({ ok: false, reason: 'too-large-download' });
    expect(reads).toBeLessThanOrEqual(7);
    expect(reads).toBeGreaterThanOrEqual(6);
  });

  it('a declared length past maxBytes answers too-large-download before the body is read', async () => {
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({ pull(controller) { reads += 1; controller.enqueue(new Uint8Array(10)); } }, { highWaterMark: 0 });
    vi.stubGlobal('fetch', vi.fn(async () => response(body, { 'content-length': '999999' })));
    expect(await loadImage({ url: 'https://cdn.discordapp.com/a.png' }, { maxBytes: 5000 })).toMatchObject({ ok: false, reason: 'too-large-download' });
    expect(reads).toBe(0);
  });

  it('4: a fetch that never answers ends in timeout within timeoutMs', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)));
    const started = Date.now();
    const answer = await loadImage({ url: 'https://cdn.discordapp.com/a.png' }, { timeoutMs: 200 });
    expect(answer).toMatchObject({ ok: false, reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a body that stalls after the answer ends in timeout too', async () => {
    const body = new ReadableStream<Uint8Array>({ pull() { return new Promise(() => undefined); } }, { highWaterMark: 0 });
    vi.stubGlobal('fetch', vi.fn(async () => response(body)));
    expect(await loadImage({ url: 'https://cdn.discordapp.com/a.png' }, { timeoutMs: 200 })).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('a limit above the default is not taken: the default stays', async () => {
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({ pull(controller) { reads += 1; controller.enqueue(new Uint8Array(1024 * 1024)); } }, { highWaterMark: 0 });
    vi.stubGlobal('fetch', vi.fn(async () => response(body)));
    expect(await loadImage({ url: 'https://cdn.discordapp.com/a.png' }, { maxBytes: 100 * 1024 * 1024 })).toMatchObject({ ok: false, reason: 'too-large-download' });
    expect(reads).toBe(9);
  });

  it('5: pixels or frames over the limit answer too-many-pixels / too-many-frames', async () => {
    const gif = await threeFrameGif([50, 50, 50]);
    expect(await loadImage({ buffer: gif }, { maxFrames: 2 })).toMatchObject({ ok: false, reason: 'too-many-frames' });
    expect(await loadImage({ buffer: gif }, { maxPixels: 35 })).toMatchObject({ ok: false, reason: 'too-many-pixels' });
    expect(await loadImage({ buffer: gif }, { maxPixels: 36, maxFrames: 3 })).toMatchObject({ ok: true });
  });
});

describe('frames', () => {
  it('6: resize, crop, circle and composite give the expected pixel at named coordinates', async () => {
    const base = blank(4, 4, BLUE);
    const layered = await composite(base, [{ frame: blank(1, 1, RED), left: 1, top: 1 }]);
    expect(pixel(layered, 1, 1)).toEqual([255, 0, 0, 255]);
    expect(pixel(layered, 0, 0)).toEqual([0, 0, 255, 255]);
    expect(pixel(layered, 2, 1)).toEqual([0, 0, 255, 255]);

    const hanging = await composite(base, [{ frame: blank(3, 3, RED), left: -2, top: 3 }]);
    expect(pixel(hanging, 0, 3)).toEqual([255, 0, 0, 255]);
    expect(pixel(hanging, 1, 3)).toEqual([0, 0, 255, 255]);
    expect(pixel(hanging, 0, 2)).toEqual([0, 0, 255, 255]);

    const cropped = await crop(layered, { left: 1, top: 1, width: 2, height: 2 });
    expect([cropped.width, cropped.height]).toEqual([2, 2]);
    expect(pixel(cropped, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(pixel(cropped, 1, 1)).toEqual([0, 0, 255, 255]);

    const halves = await composite(blank(8, 8, BLUE), [{ frame: blank(4, 8, RED), left: 0, top: 0 }]);
    const big = await resize(halves, 16, 16);
    expect([big.width, big.height]).toEqual([16, 16]);
    expect(pixel(big, 2, 8)).toEqual([255, 0, 0, 255]);
    expect(pixel(big, 13, 8)).toEqual([0, 0, 255, 255]);
    const wide = await resize(blank(4, 2, GREEN), 4, 4, 'contain');
    expect(pixel(wide, 1, 0)[3]).toBe(0);
    expect(pixel(wide, 1, 2)).toEqual([0, 255, 0, 255]);

    const round = await circle(blank(10, 10, RED));
    expect(pixel(round, 0, 0)[3]).toBe(0);
    expect(pixel(round, 9, 9)[3]).toBe(0);
    expect(pixel(round, 5, 5)).toEqual([255, 0, 0, 255]);
    expect(pixel(round, 0, 5)).toEqual([255, 0, 0, 255]);
  });

  it('a crop outside the frame is refused', async () => {
    await expect(crop(blank(2, 2, RED), { left: 1, top: 1, width: 2, height: 2 })).rejects.toThrow(/inside the frame/);
  });
});

describe('encoding', () => {
  it('7: encodeGif of 3 frames at 50 ms reads back as 3 pages with delays 50, 50, 50 and loop 0', async () => {
    const answer = await encodeGif([blank(4, 4, RED), blank(4, 4, GREEN), blank(4, 4, BLUE)], { delayMs: 50, maxBytes: 10_000 });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const meta = await sharp(answer.value.buffer, { animated: true }).metadata();
    expect(meta.format).toBe('gif');
    expect(meta.pages).toBe(3);
    expect(meta.delay).toEqual([50, 50, 50]);
    expect(meta.loop).toBe(0);
    expect(answer.value).toMatchObject({ width: 4, height: 4, colours: 256 });
  });

  it('8: encodeGif with a small maxBytes fits after more than one try; with 100 bytes it answers over-byte-limit with the smallest size', async () => {
    const frames = [noise(48, 48, 1), noise(48, 48, 2), noise(48, 48, 3)];
    const first = await encodeGif(frames, { delayMs: 50, maxBytes: 10 * 1024 * 1024 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const limit = first.value.buffer.length - 1;
    const fitted = await encodeGif(frames, { delayMs: 50, maxBytes: limit });
    expect(fitted.ok).toBe(true);
    if (!fitted.ok) return;
    expect(fitted.value.buffer.length).toBeLessThanOrEqual(limit);
    expect(fitted.value.width < 48 || fitted.value.colours < 256).toBe(true);

    const tiny = await encodeGif(frames, { delayMs: 50, maxBytes: 100 });
    expect(tiny).toMatchObject({ ok: false, reason: 'over-byte-limit' });
    if (tiny.ok) return;
    const smallest = Number(/smallest was (\d+) bytes/.exec(tiny.message)?.[1]);
    expect(smallest).toBeGreaterThan(100);
    expect(smallest).toBeLessThanOrEqual(fitted.value.buffer.length);
    expect(tiny.message).toMatch(/after 8 tries/);
  });

  it('8: the same two for encodePng', async () => {
    const frame = noise(64, 64, 7);
    const first = await encodePng(frame, { maxBytes: 10 * 1024 * 1024 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const limit = first.value.buffer.length - 1;
    const fitted = await encodePng(frame, { maxBytes: limit });
    expect(fitted.ok).toBe(true);
    if (!fitted.ok) return;
    expect(fitted.value.buffer.length).toBeLessThanOrEqual(limit);
    expect((await sharp(fitted.value.buffer).metadata()).format).toBe('png');
    expect(fitted.value.buffer.equals(first.value.buffer)).toBe(false);

    const tiny = await encodePng(frame, { maxBytes: 100 });
    expect(tiny).toMatchObject({ ok: false, reason: 'over-byte-limit' });
    if (tiny.ok) return;
    const smallest = Number(/smallest was (\d+) bytes/.exec(tiny.message)?.[1]);
    expect(smallest).toBeGreaterThan(100);
    expect(smallest).toBeLessThan(fitted.value.buffer.length);
  });

  it('9: a delay of 10 ms answers bad-input', async () => {
    const frames = [blank(2, 2, RED), blank(2, 2, BLUE)];
    expect(await encodeGif(frames, { delayMs: 10, maxBytes: 10_000 })).toMatchObject({ ok: false, reason: 'bad-input' });
    expect(await encodeGif(frames, { delayMs: [50, 10], maxBytes: 10_000 })).toMatchObject({ ok: false, reason: 'bad-input' });
    expect(await encodeGif(frames, { delayMs: 20, maxBytes: 10_000 })).toMatchObject({ ok: true });
    expect(await encodeGif([blank(2, 2, RED), blank(3, 2, RED)], { delayMs: 50, maxBytes: 10_000 })).toMatchObject({ ok: false, reason: 'bad-input' });
  });

  it('10: three jobs at once run at most two at a time, and sharp.concurrency() reads 1', async () => {
    expect(sharp.concurrency()).toBe(1);
    _resetImageJobPeak();
    const frames = [noise(96, 96, 4), noise(96, 96, 5)];
    const jobs = [1, 2, 3].map(() => encodeGif(frames, { delayMs: 50, maxBytes: 10 * 1024 * 1024 }));
    expect(_imageJobStats()).toMatchObject({ running: 2, waiting: 1 });
    const answers = await Promise.all(jobs);
    expect(answers.every(answer => answer.ok)).toBe(true);
    expect(_imageJobStats()).toEqual({ running: 0, waiting: 0, peak: 2 });
  });

  it('a job that throws at once, started or queued, rejects its own call and gives its slot back', async () => {
    const boom = () => {
      throw new Error('sync throw');
    };
    await expect(_runImageJob(boom)).rejects.toThrow('sync throw');
    await expect(_runImageJob(boom)).rejects.toThrow('sync throw');
    expect(_imageJobStats()).toMatchObject({ running: 0, waiting: 0 });

    const release: Array<() => void> = [];
    const held = [1, 2].map(n => _runImageJob(() => new Promise<number>(resolve => release.push(() => resolve(n)))));
    const queued = _runImageJob(boom);
    const after = _runImageJob(async () => 'after');
    await Promise.resolve();
    expect(_imageJobStats()).toMatchObject({ running: 2, waiting: 2 });
    for (const go of release) go();
    expect(await Promise.all(held)).toEqual([1, 2]);
    await expect(queued).rejects.toThrow('sync throw');
    expect(await after).toBe('after');
    expect(_imageJobStats()).toMatchObject({ running: 0, waiting: 0 });
  });

  it('an unknown fit is refused before it takes a slot, and later image calls still run', async () => {
    const frame = blank(4, 4, RED);
    for (let i = 0; i < 3; i++) await expect(resize(frame, 2, 2, 'stretch' as any)).rejects.toThrow(TypeError);
    expect(_imageJobStats()).toMatchObject({ running: 0, waiting: 0 });
    expect((await resize(frame, 2, 2)).width).toBe(2);
  });

  it('sharp keeps no operation cache between jobs', () => {
    const stats = sharp.cache();
    expect([stats.memory.max, stats.files.max, stats.items.max]).toEqual([0, 0, 0]);
  });
});
