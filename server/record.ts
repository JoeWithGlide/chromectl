// Turns a session's screencast frames into a shareable video, with a caption for
// each step the agent took.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join } from 'node:path';

export const RECORDINGS_DIR = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'chromectl', 'recordings');
const MAX_FRAMES = 20000;
const MAX_BYTES = 1.5e9;
/** A still stretch longer than this is shortened to it, so the video is not mostly the agent thinking. */
const IDLE_CAP_SECONDS = 2;
/** Each captioned step stays on screen at least this long, so a fast agent is still readable. */
const MIN_STEP_SECONDS = 1.3;

export type Recording = {
  dir: string;
  startedAt: number;
  frames: { file: string; ts: number }[];
  actions: { ts: number; text: string }[];
  bytes: number;
  truncated: boolean;
  size: { width: number; height: number } | null;
  /** While paused, nothing is captured or captioned. */
  paused: boolean;
  /** CSS selectors blurred in the page for the length of the recording. */
  masks: string[];
};

export function newRecording(): Recording {
  const dir = join(RECORDINGS_DIR, `frames-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, startedAt: Date.now(), frames: [], actions: [], bytes: 0, truncated: false, size: null, paused: false, masks: [] };
}

export function discard(rec: Recording) {
  rmSync(rec.dir, { recursive: true, force: true });
}

export function addFrame(rec: Recording, ts: number, base64: string) {
  if (rec.paused) return;
  if (rec.frames.length >= MAX_FRAMES || rec.bytes >= MAX_BYTES) {
    rec.truncated = true;
    return;
  }
  const image = Buffer.from(base64, 'base64');
  const file = `f${String(rec.frames.length + 1).padStart(6, '0')}.jpg`;
  writeFileSync(join(rec.dir, file), image);
  rec.frames.push({ file, ts });
  rec.bytes += image.length;
  rec.size ??= jpegSize(image);
}

function jpegSize(b: Buffer) {
  for (let i = 2; i + 9 < b.length && b[i] === 0xff; ) {
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

// ------------------------------------------------------------- captions

const trunc = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Origin and path only: query strings and fragments are where tokens live. */
function safeUrl(url: unknown) {
  try {
    const u = new URL(String(url));
    return trunc(u.origin + u.pathname, 80);
  } catch {
    return 'page';
  }
}

function where(label: any) {
  if (!label) return 'element';
  return `${label.kind || 'element'}${label.text ? ` "${label.text}"` : ''}`;
}

/** One line describing a command for the viewer, or null for commands that only read the page. */
export function caption(method: string, params: any, result: any): string | null {
  const label = result?.label;
  switch (method) {
    case 'tabs.open':
    case 'page.navigate':
      return `Open ${safeUrl(params.url)}`;
    case 'page.history':
      return params.delta < 0 ? 'Go back' : 'Go forward';
    case 'page.reload':
      return 'Reload the page';
    case 'input.click': {
      const verb = params.count === 2 ? 'Double-click' : params.button === 'right' ? 'Right-click' : 'Click';
      return params.target != null || params.locator != null ? `${verb} ${where(label)}` : `${verb} at ${result.clicked.x}, ${result.clicked.y}`;
    }
    case 'input.hover':
      return `Hover over ${where(label)}`;
    case 'input.fill':
      return label?.secret ? `Type •••••• into ${where(label)}` : `Type "${trunc(String(params.text ?? ''))}" into ${where(label)}`;
    case 'input.type':
      return label?.secret ? 'Type ••••••' : `Type "${trunc(String(params.text ?? ''))}"`;
    case 'input.press':
      return `Press ${params.key}`;
    case 'input.select':
      return `Choose "${result.selected}" in ${where(label)}`;
    case 'input.upload':
      return `Upload ${(result.uploaded ?? []).join(', ')}`;
    case 'page.viewport':
      return null;
    case 'page.dialog':
      return `${params.action === 'dismiss' ? 'Dismiss' : 'Accept'} the dialog`;
    case 'session.use':
      return 'Switch to another tab';
    default:
      return null;
  }
}

// --------------------------------------------------------------- encode

function findFfmpeg(configured?: string) {
  const candidates = [
    configured,
    Bun.which('ffmpeg'),
    join(homedir(), '.local/bin/ffmpeg'),
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/home/linuxbrew/.linuxbrew/bin/ffmpeg',
    '/opt/homebrew/bin/ffmpeg',
  ];
  return candidates.find((c): c is string => !!c && existsSync(c)) ?? null;
}

const run = (bin: string, args: string[], cwd: string) =>
  new Promise<void>((resolve, reject) => {
    execFile(bin, args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (err, _out, stderr) => {
      if (err) reject(new Error(String(stderr).trim().split('\n').slice(-3).join(' | ') || err.message));
      else resolve();
    });
  });

const srtTime = (t: number) => {
  const ms = Math.max(0, Math.round(t * 1000));
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

export async function encode(rec: Recording, outFile: string | undefined, opts: { realTime?: boolean; ffmpeg?: string }) {
  if (!rec.frames.length) throw new Error('Nothing was recorded: no frames arrived from the browser.');
  const ffmpeg = findFfmpeg(opts.ffmpeg);
  if (!ffmpeg) throw new Error(`ffmpeg was not found, so the video cannot be built. The frames are kept in ${rec.dir}.`);

  const stamp = new Date(rec.startedAt).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const out = outFile ?? join(RECORDINGS_DIR, `chromectl-${stamp}.mp4`);
  const ext = extname(out).toLowerCase();
  if (ext !== '.mp4' && ext !== '.webm') throw new Error('The output file must end in .mp4 or .webm.');
  mkdirSync(dirname(out), { recursive: true });

  // Map real time onto video time. Frames and steps are the points of interest;
  // between neighbouring points a long still stretch (the agent thinking) is cut
  // short, and the stretch before each step is padded so its predecessor's
  // caption can be read. With realTime, video time is simply real time.
  const frames = [...rec.frames].sort((a, b) => a.ts - b.ts);
  const first = frames[0].ts;
  const end = frames.at(-1)!.ts + 1500; // hold the final frame
  const clampTs = (ts: number) => Math.min(Math.max(ts, first), end);
  const steps = rec.actions.map((a) => ({ ts: clampTs(a.ts), text: a.text })).sort((a, b) => a.ts - b.ts);
  const points = [...new Set([...frames.map((f) => f.ts), ...steps.map((s) => s.ts), end])].sort((a, b) => a - b);
  const gaps = points.slice(1).map((p, i) => {
    const real = (p - points[i]) / 1000;
    return opts.realTime ? real : Math.min(real, IDLE_CAP_SECONDS);
  });
  if (!opts.realTime) {
    steps.forEach((step, k) => {
      const from = points.indexOf(step.ts);
      const to = k + 1 < steps.length ? points.indexOf(steps[k + 1].ts) : points.length - 1;
      if (to <= from) return; // two steps in the same instant share a caption slot
      const shown = gaps.slice(from, to).reduce((a, b) => a + b, 0);
      if (shown < MIN_STEP_SECONDS) gaps[to - 1] += MIN_STEP_SECONDS - shown;
    });
  }
  const videoTime = new Map<number, number>([[points[0], 0]]);
  let total = 0;
  gaps.forEach((g, i) => videoTime.set(points[i + 1], (total += g)));
  const at = (ts: number) => videoTime.get(ts)!;

  const list = frames.map((f, i) => {
    const until = i + 1 < frames.length ? frames[i + 1].ts : end;
    return `file '${f.file}'\nduration ${Math.max(0.04, at(until) - at(f.ts)).toFixed(3)}`;
  });
  list.push(`file '${frames.at(-1)!.file}'`); // the concat demuxer ignores the last duration unless the file repeats
  writeFileSync(join(rec.dir, 'list.txt'), `${list.join('\n')}\n`);

  const cues = steps.map((s) => ({ at: at(s.ts), text: s.text }));
  const srt = cues.map((c, i) => {
    const end = Math.min(c.at + 4, i + 1 < cues.length ? cues[i + 1].at - 0.05 : total);
    // libass reads {...} and backslashes as styling commands.
    const text = c.text.replace(/[{}]/g, '').replace(/\\/g, '/').replace(/\s+/g, ' ');
    return `${i + 1}\n${srtTime(c.at)} --> ${srtTime(Math.max(end, c.at + 0.3))}\n${text}\n`;
  });
  writeFileSync(join(rec.dir, 'captions.srt'), srt.join('\n'));

  const even = (n: number) => Math.max(2, n - (n % 2));
  const w = even(rec.size?.width ?? 1280);
  const h = even(rec.size?.height ?? 720);
  const fit = `fps=25,scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`;
  const style = 'FontName=Noto Sans,FontSize=11,PrimaryColour=&H00FFFFFF,OutlineColour=&HB0000000,BorderStyle=3,Outline=1,Shadow=0,MarginV=10';
  const codec =
    ext === '.webm'
      ? ['-c:v', 'libvpx-vp9', '-crf', '34', '-b:v', '0', '-row-mt', '1']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-movflags', '+faststart'];
  const args = (vf: string) => ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-vf', vf, ...codec, '-pix_fmt', 'yuv420p', out];

  let captioned = cues.length > 0;
  try {
    await run(ffmpeg, args(captioned ? `${fit},subtitles=captions.srt:force_style='${style}'` : fit), rec.dir);
  } catch (e) {
    if (!captioned) throw e;
    captioned = false; // this ffmpeg cannot draw subtitles; a plain video beats none
    await run(ffmpeg, args(fit), rec.dir);
  }
  discard(rec);
  return {
    file: out,
    seconds: Math.round(total * 10) / 10,
    realSeconds: Math.round((frames.at(-1)!.ts - frames[0].ts) / 100) / 10,
    frames: frames.length,
    steps: cues.length,
    captioned,
    truncated: rec.truncated,
    bytes: statSync(out).size,
  };
}
