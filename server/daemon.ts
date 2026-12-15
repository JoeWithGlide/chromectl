// chromectl daemon: the meeting point between the CLI (loopback HTTP) and the
// browser extension (WebSocket, dialled from the browser).
//
// Many agents use it at once. Each request names its session; the extension keeps
// track of which tabs each session owns. The daemon keeps a session's recording:
// the frames the browser streams in and a caption for each step.
//
// The install policy is machine-wide, so more than one Chrome may connect.
// Commands go to one "selected" browser, the real one, unless a session asks for
// an isolated browser: a throwaway Chrome the daemon starts just for it.

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Config, loadConfig, saveConfig, tailscaleIp } from './config';
import { DIST } from './pack';
import { type Recording, addFrame, caption, discard, encode, newRecording } from './record';

type Browser = {
  id: string;
  ws: any;
  info: { version?: string; userAgent?: string };
  remote: string;
  since: string;
  headless: boolean;
  /** Set when this is an isolated browser the daemon started: the name its session gave it. */
  isolated?: string;
};
type Isolated = {
  key: string;
  name: string;
  session: string;
  nonce: string;
  dir: string;
  proc: ChildProcess;
  browser: Browser | null;
  waiters: ((b: Browser | null) => void)[];
  lastUsed: number;
};
type Pending = {
  browser: Browser;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
type SocketData = { authed: boolean; remote: string; browser?: Browser; authTimer?: ReturnType<typeof setTimeout> };

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
// Chrome on this machine fetches the force-installed extension from here.
const DOWNLOADS: Record<string, string> = {
  '/update.xml': 'application/xml',
  '/agent-bridge.crx': 'application/x-chrome-extension',
};
const sameSecret = (a: string, b: string) =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);

export function runDaemon() {
  const cfg: Config = loadConfig();
  const pending = new Map<number, Pending>();
  const browsers = new Map<string, Browser>();
  const listening = new Set<string>();
  const recordings = new Map<string, Recording>(); // "<browser id>\n<session>" -> recording in progress
  const isolated = new Map<string, Isolated>(); // "<session>\n<name>" -> its private browser
  const seen = new Map<string, { session: string; iso: string | null; commands: number; last: number }>();
  let nextId = 1;
  let anon = 1;

  // ---------------------------------------------------- isolated browsers
  //
  // A private Chrome with an empty profile, for sign-ins that must not touch the
  // user's real accounts and for flows that need two people at once. The install
  // policy puts the extension into it like any other Chrome; the page it opens on
  // carries a one-time code, which is how the extension knows to connect and how
  // the daemon knows whose browser it is.

  const ISOLATED_ROOT = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), 'chromectl-isolated');
  const MAX_ISOLATED = 6;
  const ISOLATED_IDLE_MS = 2 * 60 * 60 * 1000;

  function closeIsolated(iso: Isolated) {
    if (isolated.get(iso.key) === iso) isolated.delete(iso.key);
    try {
      iso.proc.kill('SIGTERM');
    } catch {}
    setTimeout(() => rmSync(iso.dir, { recursive: true, force: true }), 2000);
    for (const w of iso.waiters.splice(0)) w(null);
  }

  /** An ordinary user agent for a headless browser: sites treat "HeadlessChrome" as a bot. */
  let plainUserAgent: string | null | undefined;
  function ordinaryUserAgent(chrome: string) {
    if (plainUserAgent === undefined) {
      try {
        const major = /(\d+)\./.exec(execFileSync(chrome, ['--version'], { encoding: 'utf8', timeout: 5000 }))?.[1];
        plainUserAgent = major ? `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36` : null;
      } catch {
        plainUserAgent = null;
      }
    }
    return plainUserAgent;
  }

  async function ensureIsolated(session: string, name: string, extraArgs: string[], headful = false): Promise<Browser> {
    const key = `${session}\n${name}`;
    let iso = isolated.get(key);
    if (!iso) {
      if (isolated.size >= MAX_ISOLATED) throw new Error(`${MAX_ISOLATED} isolated browsers are already running. Close one with \`chromectl --isolated done\`.`);
      const bad = extraArgs.find((a) => !a.startsWith('--'));
      if (bad !== undefined) throw new Error(`Chrome launch flags start with "--"; got ${JSON.stringify(bad)}.`);
      const nonce = randomBytes(12).toString('hex');
      const dir = join(ISOLATED_ROOT, nonce);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const chrome = cfg.chrome ?? Bun.which('google-chrome') ?? Bun.which('google-chrome-stable') ?? '/usr/bin/google-chrome';
      const ua = !headful && !extraArgs.some((a) => a.startsWith('--user-agent=')) ? ordinaryUserAgent(chrome) : null;
      const proc = spawn(
        chrome,
        [
          `--user-data-dir=${dir}`,
          ...(headful ? [] : ['--headless=new']),
          ...(ua ? [`--user-agent=${ua}`] : []),
          '--no-first-run',
          '--no-default-browser-check',
          '--noerrdialogs',
          '--window-size=1440,900',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding',
          '--disable-background-timer-throttling',
          ...extraArgs,
          `http://127.0.0.1:${cfg.port}/isolated/${nonce}`,
        ],
        { stdio: 'ignore' },
      );
      const started: Isolated = { key, name, session, nonce, dir, proc, browser: null, waiters: [], lastUsed: Date.now() };
      iso = started;
      isolated.set(key, started);
      proc.on('error', () => closeIsolated(started));
      proc.on('exit', () => closeIsolated(started));
      log(`isolated browser "${name}" starting for session ${session.slice(0, 8)}`);
    } else if (extraArgs.length || headful) {
      throw new Error('Launch flags only apply when an isolated browser starts, and this one is already running. Close it with `chromectl --isolated done` first.');
    }
    iso.lastUsed = Date.now();
    if (iso.browser) return iso.browser;
    const waiting = iso;
    const browser = await new Promise<Browser | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 60000);
      waiting.waiters.push((b) => {
        clearTimeout(timer);
        resolve(b);
      });
    });
    if (!browser) {
      closeIsolated(waiting);
      throw new Error('The isolated browser did not connect within 60 seconds. Is Chrome installed, and is the install policy in place?');
    }
    return browser;
  }

  setInterval(() => {
    for (const iso of isolated.values()) if (Date.now() - iso.lastUsed > ISOLATED_IDLE_MS) closeIsolated(iso);
  }, 5 * 60 * 1000);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      for (const iso of [...isolated.values()]) closeIsolated(iso);
      process.exit(0);
    });
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const describe = (b: Browser, chosen: Browser | null) => ({
    id: b.id,
    selected: b === chosen,
    pinned: b.id === cfg.browserId,
    headless: b.headless,
    isolated: b.isolated ?? null,
    since: b.since,
    remote: b.remote,
    version: b.info.version ?? null,
    userAgent: b.info.userAgent ?? null,
  });

  /** The pinned browser if one is pinned; otherwise a real (non-headless) one; otherwise the newest. */
  function selected(): Browser | null {
    if (cfg.browserId) return browsers.get(cfg.browserId) ?? null;
    const all = [...browsers.values()].filter((b) => !b.isolated);
    return all.find((b) => !b.headless) ?? all.at(-1) ?? null;
  }

  function find(prefix: string): Browser {
    const hits = [...browsers.values()].filter((b) => b.id.startsWith(prefix));
    if (hits.length === 1) return hits[0];
    throw new Error(hits.length ? `"${prefix}" matches several browsers.` : `No connected browser has an id starting with "${prefix}". See \`chromectl browsers\`.`);
  }

  function notConnected() {
    if (cfg.browserId && browsers.size) {
      return `The pinned browser (${cfg.browserId.slice(0, 8)}) is not connected, though ${browsers.size} other(s) are. See \`chromectl browsers\`.`;
    }
    return 'No browser is connected to the daemon. Chrome must be running with the Agent Bridge extension installed.';
  }

  function callExtension(browser: Browser, session: string, method: string, params: Record<string, unknown>, timeoutMs: number) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} got no answer from the browser within ${timeoutMs}ms.`));
      }, timeoutMs);
      pending.set(id, { browser, resolve, reject, timer });
      browser.ws.send(JSON.stringify({ id, method, params, session }));
    });
  }

  /** Stop the browser's screencast and build the video. */
  async function finishRecording(browser: Browser, session: string, key: string, params: Record<string, unknown>) {
    const rec = recordings.get(key);
    if (!rec) throw new Error('This session is not recording. Start with `chromectl record start`.');
    await callExtension(browser, session, 'record.stop', {}, 10000).catch(() => {});
    await new Promise((r) => setTimeout(r, 250)); // let the last frames arrive
    recordings.delete(key);
    return encode(rec, typeof params.out === 'string' ? params.out : undefined, { realTime: params.realTime === true, ffmpeg: cfg.ffmpeg });
  }

  async function handleCommand(req: Request) {
    let body: { method?: string; params?: Record<string, unknown>; browser?: string; session?: string; iso?: string; isoArgs?: string[]; isoHeadful?: boolean };
    try {
      body = await req.json();
    } catch {
      return json({ error: 'Body must be JSON.' }, 400);
    }
    const method = body.method ?? '';
    const params = { ...(body.params ?? {}) };
    const session = body.session || 'default';
    const isoName = typeof body.iso === 'string' && body.iso ? body.iso : null;
    const isoKey = `${session}\n${isoName}`;
    if (!method.startsWith('daemon.')) {
      const s = seen.get(isoKey) ?? { session, iso: isoName, commands: 0, last: 0 };
      s.commands++;
      s.last = Date.now();
      seen.set(isoKey, s);
    }

    try {
      const chosen = isoName ? (isolated.get(isoKey)?.browser ?? null) : selected();
      if (method === 'daemon.sessions') {
        const recordingSessions = new Set([...recordings.keys()].map((k) => k.split('\n')[1]));
        return json({ result: [...seen.values()].sort((a, b) => b.last - a.last).map((s) => ({ ...s, recording: recordingSessions.has(s.session) })) });
      }
      if (method === 'daemon.status') {
        return json({
          result: {
            connected: !!chosen,
            browser: chosen ? describe(chosen, chosen) : null,
            session,
            others: browsers.size - (chosen ? 1 : 0),
            pinned: cfg.browserId ?? null,
            listening: [...listening],
          },
        });
      }
      if (method === 'daemon.browsers') {
        return json({ result: [...browsers.values()].map((b) => describe(b, chosen)) });
      }
      if (method === 'daemon.pin') {
        if (params.id == null) delete cfg.browserId;
        else cfg.browserId = find(String(params.id)).id;
        saveConfig(cfg);
        return json({ result: { pinned: cfg.browserId ?? null } });
      }

      // Ending an isolated session that never started is a no-op, not a reason to start a browser.
      if (isoName && method === 'session.end' && !isolated.has(isoKey)) return json({ result: { closedTabs: 0 } });
      const browser = isoName ? await ensureIsolated(session, isoName, Array.isArray(body.isoArgs) ? body.isoArgs.map(String) : [], body.isoHeadful === true) : body.browser ? find(body.browser) : chosen;
      if (!browser) return json({ error: notConnected() }, 503);

      const key = `${browser.id}\n${session}`;
      const budget = (typeof params.timeoutMs === 'number' ? params.timeoutMs : 30000) + 8000;

      if (method === 'record.start') {
        if (recordings.has(key)) throw new Error('This session is already recording. Finish with `chromectl record stop`.');
        const rec = newRecording();
        if (Array.isArray(params.masks)) rec.masks = params.masks.map(String);
        recordings.set(key, rec); // registered first: frames can arrive before the browser's reply does
        try {
          await callExtension(browser, session, method, { ...params, masks: rec.masks }, budget);
        } catch (e) {
          recordings.delete(key);
          discard(rec);
          throw e;
        }
        return json({ result: { recording: true } });
      }
      if (method === 'record.stop') return json({ result: await finishRecording(browser, session, key, params) });
      if (method === 'record.cancel') {
        const rec = recordings.get(key);
        if (!rec) throw new Error('This session is not recording.');
        await callExtension(browser, session, 'record.stop', {}, 10000).catch(() => {});
        recordings.delete(key);
        discard(rec);
        return json({ result: { cancelled: true } });
      }
      if (method === 'record.pause' || method === 'record.resume') {
        const rec = recordings.get(key);
        if (!rec) throw new Error('This session is not recording.');
        // Pausing stops the browser's capture; resuming restarts it, which also
        // delivers a fresh frame of whatever the page looks like by then.
        if (method === 'record.pause') {
          await callExtension(browser, session, 'record.stop', {}, 10000).catch(() => {});
          await new Promise((r) => setTimeout(r, 150));
          rec.paused = true;
        } else {
          rec.paused = false;
          await callExtension(browser, session, 'record.start', { masks: rec.masks }, budget);
        }
        return json({ result: { paused: rec.paused } });
      }
      if (method === 'record.mask') {
        const rec = recordings.get(key);
        if (!rec) throw new Error('This session is not recording. Start with `chromectl record start`, or pass --mask to it.');
        rec.masks = params.clear ? [] : [...new Set([...rec.masks, ...((params.selectors as string[]) ?? [])])];
        if (!rec.paused) await callExtension(browser, session, method, params, budget);
        return json({ result: { masks: rec.masks } });
      }
      if (method === 'record.status') {
        const rec = recordings.get(key);
        return json({
          result: rec
            ? { recording: true, paused: rec.paused, masks: rec.masks, frames: rec.frames.length, steps: rec.actions.length, seconds: Math.round((Date.now() - rec.startedAt) / 1000), truncated: rec.truncated }
            : { recording: false },
        });
      }
      if (method === 'record.note') {
        const rec = recordings.get(key);
        if (!rec) throw new Error('This session is not recording.');
        rec.actions.push({ ts: Date.now(), text: String(params.text ?? '') });
        return json({ result: { noted: true } });
      }

      // Ending a session ends its recording too, rather than losing it.
      const video = method === 'session.end' && recordings.has(key) ? await finishRecording(browser, session, key, {}) : null;
      const startedAt = Date.now();
      const result = (await callExtension(browser, session, method, params, budget)) as any;
      const rec = recordings.get(key);
      if (rec && !rec.paused) {
        const text = caption(method, params, result);
        if (text) rec.actions.push({ ts: startedAt, text });
      }
      // The end of an isolated session is the end of its browser.
      const iso = isoName && method === 'session.end' ? isolated.get(isoKey) : undefined;
      if (iso) closeIsolated(iso);
      const extras = { ...(video ? { video } : {}), ...(iso ? { isolatedClosed: true } : {}) };
      return json({ result: Object.keys(extras).length ? { ...result, ...extras } : result }); // a list result must stay a list
    } catch (e) {
      return json({ error: (e as Error).message }, 502);
    }
  }

  const options = (hostname: string) => ({
    hostname,
    port: cfg.port,
    async fetch(req: Request, server: any) {
      const url = new URL(req.url);
      const remote = server.requestIP(req)?.address ?? '';
      if (req.method === 'GET' && url.pathname in DOWNLOADS) {
        // The package carries the extension's token, so it never leaves loopback.
        if (!LOOPBACK.has(remote)) return json({ error: 'Forbidden.' }, 403);
        const file = Bun.file(join(DIST, url.pathname.slice(1)));
        log(`serving ${url.pathname} to Chrome`);
        if (!(await file.exists())) return new Response('Not packed yet; run `chromectl pack`.', { status: 404 });
        return new Response(file, { headers: { 'content-type': DOWNLOADS[url.pathname], 'cache-control': 'no-store' } });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/isolated/')) {
        // The page an isolated browser opens on. Its address is what identifies the browser.
        if (!LOOPBACK.has(remote)) return json({ error: 'Forbidden.' }, 403);
        return new Response('<!doctype html><title>chromectl isolated browser</title><p>This is a private browser started by chromectl. It closes when its session ends.</p>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url.pathname === '/ext') {
        const data: SocketData = { authed: false, remote };
        return server.upgrade(req, { data }) ? undefined : new Response('Expected a WebSocket.', { status: 426 });
      }
      if (url.pathname === '/cmd' && req.method === 'POST') {
        const auth = req.headers.get('authorization') ?? '';
        if (!LOOPBACK.has(remote) || !sameSecret(auth, `Bearer ${cfg.cliToken}`)) {
          return json({ error: 'Forbidden.' }, 403);
        }
        return handleCommand(req);
      }
      return new Response('Not found.', { status: 404 });
    },
    websocket: {
      maxPayloadLength: 64 * 1024 * 1024,
      idleTimeout: 120,
      open(ws: any) {
        ws.data.authTimer = setTimeout(() => ws.close(4401, 'No hello received.'), 5000);
      },
      message(ws: any, raw: string | Buffer) {
        let msg: any;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (!ws.data.authed) {
          clearTimeout(ws.data.authTimer);
          if (msg?.type !== 'hello' || typeof msg.token !== 'string' || !sameSecret(msg.token, cfg.extToken)) {
            log(`rejected extension from ${ws.data.remote}: bad token`);
            return ws.close(4401, 'Token rejected by the daemon.');
          }
          ws.data.authed = true;
          const info = msg.info ?? {};
          // Each profile reports a stable id; a copy too old to have one gets a per-connection name.
          const id = typeof info.instanceId === 'string' && info.instanceId ? info.instanceId : `anon-${anon++}`;
          const previous = browsers.get(id);
          const browser: Browser = {
            id,
            ws,
            info,
            remote: ws.data.remote,
            since: new Date().toISOString(),
            headless: /HeadlessChrome/.test(info.userAgent ?? ''),
          };
          if (typeof info.isolated === 'string') {
            const owner = [...isolated.values()].find((i) => i.nonce === info.isolated);
            if (!owner) return ws.close(4003, 'This isolated browser is not one the daemon is running.');
            browser.isolated = owner.name;
            owner.browser = browser;
            for (const w of owner.waiters.splice(0)) w(browser);
          }
          browsers.set(id, browser);
          ws.data.browser = browser;
          previous?.ws.close(4000, 'Replaced by a newer connection from the same profile.');
          ws.send('{"type":"welcome"}');
          log(`browser ${id.slice(0, 8)} connected from ${ws.data.remote}${browser.headless ? ' (headless)' : ''}`);
          // An extension that just reloaded (it updates itself) has forgotten what it was recording.
          for (const [key, rec] of recordings) {
            const [browserId, session] = key.split('\n');
            if (browserId === id && !rec.paused) callExtension(browser, session, 'record.start', { masks: rec.masks }, 15000).catch(() => {});
          }
          return;
        }
        if (msg.type === 'frame') {
          const rec = recordings.get(`${ws.data.browser.id}\n${msg.session}`);
          if (rec && typeof msg.data === 'string') addFrame(rec, Number(msg.ts) || Date.now(), msg.data);
          return;
        }
        if (msg.id == null) return; // pong
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error != null) p.reject(new Error(String(msg.error)));
        else p.resolve(msg.result);
      },
      close(ws: any) {
        clearTimeout(ws.data.authTimer);
        const browser: Browser | undefined = ws.data.browser;
        if (!browser) return;
        if (browsers.get(browser.id) === browser) {
          browsers.delete(browser.id);
          log(`browser ${browser.id.slice(0, 8)} disconnected`);
          for (const iso of isolated.values()) if (iso.browser === browser) iso.browser = null;
        }
        for (const [id, p] of pending) {
          if (p.browser !== browser) continue;
          clearTimeout(p.timer);
          p.reject(new Error('The browser disconnected before answering.'));
          pending.delete(id);
        }
      },
    },
  });

  // The Tailscale interface may come up after this service does, so keep trying.
  let tsIp: string | null = null;
  const wanted = () => {
    if (cfg.bind) return cfg.bind;
    tsIp ??= tailscaleIp();
    return tsIp ? ['127.0.0.1', tsIp] : ['127.0.0.1'];
  };
  const bindAll = () => {
    for (const host of wanted()) {
      if (listening.has(host)) continue;
      try {
        Bun.serve(options(host) as any);
        listening.add(host);
        log(`listening on ${host}:${cfg.port}`);
      } catch (e) {
        log(`cannot listen on ${host}:${cfg.port}: ${(e as Error).message}`);
      }
    }
  };
  bindAll();
  if (!listening.has('127.0.0.1') && !cfg.bind) {
    console.error(`chromectl daemon: port ${cfg.port} is unavailable on loopback. Is another daemon running?`);
    process.exit(1);
  }
  setInterval(bindAll, 15000);

  // Traffic on the socket is what keeps each extension's service worker awake.
  setInterval(() => {
    for (const b of browsers.values()) b.ws.send('{"type":"ping"}');
  }, 20000);
}
