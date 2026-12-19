/**
 * The bot's image library for every module: load a picture (still or animated), change frames, write PNG or GIF.
 * Frames are plain RGBA buffers, so a module never touches sharp and its tests need no image tool.
 */

import sharp from 'sharp';
import type { Metadata, Sharp } from 'sharp';

export type ImageSource = { url: string } | { buffer: Buffer };
export interface Frame { width: number; height: number; rgba: Buffer }
export interface Picture { frames: Frame[]; delaysMs: number[]; animated: boolean }
export type ImageRefusal = 'host-not-allowed' | 'fetch-failed' | 'timeout' | 'too-large-download' | 'not-an-image'
  | 'too-many-pixels' | 'too-many-frames' | 'over-byte-limit' | 'bad-input';
export type ImageAnswer<T> = { ok: true; value: T } | { ok: false; reason: ImageRefusal; message: string };
export interface LoadLimits { maxBytes?: number; timeoutMs?: number; maxPixels?: number; maxFrames?: number }
export interface Colour { r: number; g: number; b: number; alpha?: number }
export type Fit = 'fill' | 'cover' | 'contain';

export const IMAGE_LIMITS = { maxBytes: 8 * 1024 * 1024, timeoutMs: 10_000, maxPixels: 16_777_216, maxFrames: 200 };
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const MIN_DELAY_MS = 20;
const MAX_DELAY_MS = 65_535;
const MAX_JOBS = 2;
const READABLE_FORMATS = new Set(['png', 'jpeg', 'gif', 'webp', 'heif']);
const FITS: ReadonlySet<string> = new Set<Fit>(['fill', 'cover', 'contain']);
// libvips writes a palette of 8, 4, 2 or 1 bits, so 128, 64 or 32 colours give the file of 256; 16 is the next smaller one.
const SCALES = [1, 0.9, 0.81, 0.729];
const GIF_TRIES = [256, 16].flatMap(colours => SCALES.map(scale => ({ colours, scale })));
const PNG_TRIES: Array<{ colours: number | null; scale: number }> = [
  { colours: null, scale: 1 },
  ...SCALES.slice(0, 3).map(scale => ({ colours: 256, scale })),
  ...SCALES.map(scale => ({ colours: 16, scale })),
];

// sharp's default is one libvips thread per core on musl and Windows; the bot shares its machine.
sharp.concurrency(1);
// The operation cache would keep up to 50 MB of decoded pictures between jobs.
sharp.cache(false);

let running = 0;
let peak = 0;
const waiting: Array<() => void> = [];

/** At most MAX_JOBS image jobs run at once in the process; the rest wait their turn in order. */
function runJob<T>(job: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      running += 1;
      peak = Math.max(peak, running);
      Promise.resolve().then(job).then(resolve, reject).finally(() => {
        running -= 1;
        waiting.shift()?.();
      });
    };
    if (running < MAX_JOBS) start();
    else waiting.push(start);
  });
}

/** Tests read how many jobs run and wait, and the most that ran at once. */
export function _imageJobStats(): { running: number; waiting: number; peak: number } {
  return { running, waiting: waiting.length, peak };
}

export function _resetImageJobPeak(): void {
  peak = running;
}

/** Tests run a job of their own through the queue. */
export const _runImageJob = runJob;

const refuse = <T>(reason: ImageRefusal, message: string): ImageAnswer<T> => ({ ok: false, reason, message });

function lowered(given: number | undefined, fallback: number): number {
  return typeof given === 'number' && Number.isFinite(given) && given > 0 ? Math.min(given, fallback) : fallback;
}

function checkFrame(frame: Frame, what = 'frame'): void {
  const ok = !!frame && Number.isInteger(frame.width) && Number.isInteger(frame.height) && frame.width > 0 && frame.height > 0
    && Buffer.isBuffer(frame.rgba) && frame.rgba.length === frame.width * frame.height * 4;
  if (!ok) throw new TypeError(`[Images] The ${what} is not a frame: width and height must be positive integers and rgba hold 4 bytes a pixel.`);
}

function checkSize(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('[Images] Width and height must be positive integers.');
  }
}

const rawOf = (frame: Frame) => sharp(frame.rgba, { raw: { width: frame.width, height: frame.height, channels: 4 } });

async function toFrame(image: Sharp): Promise<Frame> {
  const { data, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, rgba: data };
}

function allowedUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return null;
  return ALLOWED_HOSTS.has(url.hostname.toLowerCase()) ? url : null;
}

function untilAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

const isTimeout = (error: unknown) => !!error && typeof error === 'object' && ((error as Error).name === 'TimeoutError' || (error as Error).name === 'AbortError');

async function download(url: URL, maxBytes: number, timeoutMs: number): Promise<ImageAnswer<Buffer>> {
  const signal = AbortSignal.timeout(timeoutMs);
  const aborted = untilAbort(signal);
  aborted.catch(() => undefined);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const response = await Promise.race([fetch(url, { redirect: 'manual', signal }), aborted]);
    if (response.status < 200 || response.status > 299) {
      return refuse('fetch-failed', `The picture could not be downloaded: the server answered ${response.status}.`);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      return refuse('too-large-download', `The picture is larger than ${maxBytes} bytes.`);
    }
    if (!response.body) return refuse('fetch-failed', 'The picture could not be downloaded: the answer had no body.');
    reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return refuse('too-large-download', `The picture is larger than ${maxBytes} bytes.`);
      }
      chunks.push(Buffer.from(value));
    }
    return { ok: true, value: Buffer.concat(chunks, size) };
  } catch (error) {
    if (reader) void reader.cancel().catch(() => undefined);
    if (signal.aborted || isTimeout(error)) return refuse('timeout', `The picture did not download within ${timeoutMs} ms.`);
    return refuse('fetch-failed', `The picture could not be downloaded: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Reads a picture with all its frames and delays. A URL must be https on Discord's own hosts; redirects are not followed. */
export async function loadImage(source: ImageSource, limits?: LoadLimits | null): Promise<ImageAnswer<Picture>> {
  const maxBytes = lowered(limits?.maxBytes, IMAGE_LIMITS.maxBytes);
  const timeoutMs = lowered(limits?.timeoutMs, IMAGE_LIMITS.timeoutMs);
  const maxPixels = lowered(limits?.maxPixels, IMAGE_LIMITS.maxPixels);
  const maxFrames = lowered(limits?.maxFrames, IMAGE_LIMITS.maxFrames);
  let bytes: Buffer;
  if (source && 'url' in source && typeof source.url === 'string') {
    const url = allowedUrl(source.url);
    if (!url) return refuse('host-not-allowed', `Pictures load only from https on ${[...ALLOWED_HOSTS].join(' or ')}.`);
    const fetched = await download(url, maxBytes, timeoutMs);
    if (!fetched.ok) return fetched;
    bytes = fetched.value;
  } else if (source && 'buffer' in source && Buffer.isBuffer(source.buffer)) {
    bytes = source.buffer;
  } else {
    return refuse('bad-input', 'The source must be { url } or { buffer }.');
  }
  return runJob(() => decode(bytes, maxPixels, maxFrames));
}

async function decode(bytes: Buffer, maxPixels: number, maxFrames: number): Promise<ImageAnswer<Picture>> {
  let meta: Metadata;
  try {
    meta = await sharp(bytes, { animated: true, limitInputPixels: false }).metadata();
  } catch {
    return refuse('not-an-image', 'The file is not a picture this bot can read.');
  }
  if (!meta.format || !READABLE_FORMATS.has(meta.format) || !meta.width || !meta.height) {
    return refuse('not-an-image', 'The file is not a PNG, JPEG, GIF, WebP or AVIF picture.');
  }
  const pages = meta.pages && meta.pages > 0 ? meta.pages : 1;
  const frameHeight = meta.pageHeight && pages > 1 ? meta.pageHeight : meta.height;
  if (pages > maxFrames) return refuse('too-many-frames', `The picture has ${pages} frames; the limit is ${maxFrames}.`);
  const pixels = meta.width * frameHeight * pages;
  if (pixels > maxPixels) return refuse('too-many-pixels', `The picture has ${pixels} pixels over all its frames; the limit is ${maxPixels}.`);
  let data: Buffer;
  let width: number;
  try {
    const out = await sharp(bytes, { animated: true, limitInputPixels: maxPixels }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    data = out.data;
    width = out.info.width;
  } catch {
    return refuse('not-an-image', 'The picture could not be read.');
  }
  const frameBytes = width * frameHeight * 4;
  const frames: Frame[] = [];
  for (let i = 0; i < pages; i++) {
    frames.push({ width, height: frameHeight, rgba: Buffer.from(data.subarray(i * frameBytes, (i + 1) * frameBytes)) });
  }
  const delaysMs = frames.map((_, i) => (pages > 1 ? meta.delay?.[i] ?? 100 : 0));
  return { ok: true, value: { frames, delaysMs, animated: pages > 1 } };
}

/** A frame of one colour; transparent when no colour is given. Alpha runs from 0 to 255. */
export function blank(width: number, height: number, colour: Colour = { r: 0, g: 0, b: 0, alpha: 0 }): Frame {
  checkSize(width, height);
  const rgba = Buffer.alloc(width * height * 4);
  const alpha = colour.alpha ?? 255;
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = colour.r;
    rgba[i + 1] = colour.g;
    rgba[i + 2] = colour.b;
    rgba[i + 3] = alpha;
  }
  return { width, height, rgba };
}

export async function resize(frame: Frame, width: number, height: number, fit: Fit = 'fill'): Promise<Frame> {
  checkFrame(frame);
  checkSize(width, height);
  if (!FITS.has(fit)) throw new TypeError('[Images] fit must be fill, cover or contain.');
  return runJob(() => resizeNow(frame, width, height, fit));
}

function resizeNow(frame: Frame, width: number, height: number, fit: Fit): Promise<Frame> {
  return toFrame(rawOf(frame).resize(width, height, { fit, background: { r: 0, g: 0, b: 0, alpha: 0 } }));
}

export async function crop(frame: Frame, area: { left: number; top: number; width: number; height: number }): Promise<Frame> {
  checkFrame(frame);
  checkSize(area.width, area.height);
  if (!Number.isInteger(area.left) || !Number.isInteger(area.top) || area.left < 0 || area.top < 0
    || area.left + area.width > frame.width || area.top + area.height > frame.height) {
    throw new TypeError('[Images] The crop area must lie inside the frame.');
  }
  return runJob(() => toFrame(rawOf(frame).extract(area)));
}

/** A round mask for avatars: the pixels outside the largest circle that fits the frame become transparent. */
export async function circle(frame: Frame): Promise<Frame> {
  checkFrame(frame);
  return runJob(async () => {
    const rgba = Buffer.from(frame.rgba);
    const cx = frame.width / 2;
    const cy = frame.height / 2;
    const radius = Math.min(frame.width, frame.height) / 2;
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        const dx = x + 0.5 - cx;
        const dy = y + 0.5 - cy;
        if (dx * dx + dy * dy > radius * radius) rgba[(y * frame.width + x) * 4 + 3] = 0;
      }
    }
    return { width: frame.width, height: frame.height, rgba };
  });
}

/** The part of a layer that lies on the base, so a layer may hang over any edge. */
function clip(base: Frame, layer: { frame: Frame; left: number; top: number }): { input: Buffer; raw: { width: number; height: number; channels: 4 }; left: number; top: number } | null {
  const left = Math.max(0, layer.left);
  const top = Math.max(0, layer.top);
  const right = Math.min(base.width, layer.left + layer.frame.width);
  const bottom = Math.min(base.height, layer.top + layer.frame.height);
  if (right <= left || bottom <= top) return null;
  const width = right - left;
  const height = bottom - top;
  const input = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const from = ((top - layer.top + y) * layer.frame.width + (left - layer.left)) * 4;
    layer.frame.rgba.copy(input, y * width * 4, from, from + width * 4);
  }
  return { input, raw: { width, height, channels: 4 }, left, top };
}

/** Draws each layer over the base in order, at its position. */
export async function composite(base: Frame, layers: { frame: Frame; left: number; top: number }[]): Promise<Frame> {
  checkFrame(base, 'base');
  for (const layer of layers) {
    checkFrame(layer.frame, 'layer');
    if (!Number.isInteger(layer.left) || !Number.isInteger(layer.top)) throw new TypeError('[Images] A layer position must be whole pixels.');
  }
  return runJob(async () => {
    const parts = layers.map(layer => clip(base, layer)).filter((part): part is NonNullable<typeof part> => part !== null);
    if (parts.length === 0) return { width: base.width, height: base.height, rgba: Buffer.from(base.rgba) };
    return toFrame(rawOf(base).composite(parts));
  });
}

const scaled = (size: number, scale: number) => Math.max(1, Math.round(size * scale));

function overLimit<T>(smallest: number, maxBytes: number, tries: number): ImageAnswer<T> {
  return refuse('over-byte-limit', `No file fit within ${maxBytes} bytes after ${tries} tries; the smallest was ${smallest} bytes.`);
}

function validLimit(maxBytes: unknown): maxBytes is number {
  return typeof maxBytes === 'number' && Number.isInteger(maxBytes) && maxBytes > 0;
}

/** Writes a PNG within maxBytes: full colour, then a palette of 256 colours at 100%, 90% and 81% of the size, then 16 colours from 100% down to 72.9%; 8 tries. */
export function encodePng(frame: Frame, options: { maxBytes: number }): Promise<ImageAnswer<{ buffer: Buffer; width: number; height: number }>> {
  try {
    checkFrame(frame);
  } catch (error) {
    return Promise.resolve(refuse('bad-input', (error as Error).message));
  }
  if (!validLimit(options?.maxBytes)) return Promise.resolve(refuse('bad-input', 'maxBytes must be a positive whole number.'));
  const maxBytes = options.maxBytes;
  return runJob(async () => {
    const tries = PNG_TRIES;
    let smallest = Infinity;
    for (const attempt of tries) {
      const width = scaled(frame.width, attempt.scale);
      const height = scaled(frame.height, attempt.scale);
      const source = attempt.scale === 1 ? frame : await resizeNow(frame, width, height, 'fill');
      const buffer = await rawOf(source).png(attempt.colours === null
        ? { compressionLevel: 9, adaptiveFiltering: true }
        : { compressionLevel: 9, palette: true, colours: attempt.colours }).toBuffer();
      if (buffer.length <= maxBytes) return { ok: true as const, value: { buffer, width, height } };
      smallest = Math.min(smallest, buffer.length);
    }
    return overLimit(smallest, maxBytes, tries.length);
  });
}

/**
 * Writes an animated GIF within maxBytes: 256 colours with the frames at 100%, 90%, 81% and 72.9% of their size, then
 * 16 colours at the same sizes; 8 tries. Every frame has the size of the first; a delay is 20 ms or more.
 */
export function encodeGif(
  frames: Frame[],
  options: { delayMs: number | number[]; loop?: number; maxBytes: number },
): Promise<ImageAnswer<{ buffer: Buffer; width: number; height: number; colours: number }>> {
  const bad = (message: string) => Promise.resolve(refuse<{ buffer: Buffer; width: number; height: number; colours: number }>('bad-input', message));
  if (!Array.isArray(frames) || frames.length === 0) return bad('There must be at least one frame.');
  try {
    for (const frame of frames) checkFrame(frame);
  } catch (error) {
    return bad((error as Error).message);
  }
  const { width, height } = frames[0];
  if (frames.some(frame => frame.width !== width || frame.height !== height)) return bad('Every frame must have the size of the first.');
  if (!validLimit(options?.maxBytes)) return bad('maxBytes must be a positive whole number.');
  const delays = Array.isArray(options.delayMs) ? options.delayMs : frames.map(() => options.delayMs as number);
  if (delays.length !== frames.length) return bad(`There are ${frames.length} frames and ${delays.length} delays.`);
  if (delays.some(delay => !Number.isInteger(delay) || delay < MIN_DELAY_MS || delay > MAX_DELAY_MS)) {
    return bad(`Each delay must be a whole number of milliseconds from ${MIN_DELAY_MS} to ${MAX_DELAY_MS}.`);
  }
  const loop = options.loop ?? 0;
  if (!Number.isInteger(loop) || loop < 0 || loop > 65_535) return bad('loop must be a whole number from 0 to 65535 (0 plays forever).');
  const maxBytes = options.maxBytes;
  return runJob(async () => {
    const tries = GIF_TRIES;
    let smallest = Infinity;
    for (const attempt of tries) {
      const w = scaled(width, attempt.scale);
      const h = scaled(height, attempt.scale);
      const sized: Frame[] = [];
      for (const frame of frames) sized.push(attempt.scale === 1 ? frame : await resizeNow(frame, w, h, 'fill'));
      const tall = Buffer.concat(sized.map(frame => frame.rgba));
      const buffer = await sharp(tall, { raw: { width: w, height: h * sized.length, channels: 4, pageHeight: h } })
        .gif({ delay: delays, loop, colours: attempt.colours })
        .toBuffer();
      if (buffer.length <= maxBytes) return { ok: true as const, value: { buffer, width: w, height: h, colours: attempt.colours } };
      smallest = Math.min(smallest, buffer.length);
    }
    return overLimit(smallest, maxBytes, tries.length);
  });
}
