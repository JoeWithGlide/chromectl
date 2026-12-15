#!/usr/bin/env bun
// chromectl — drive the user's real Chrome profile through the Agent Bridge extension.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { CONFIG_FILE, EXT_CONFIG_FILE, PROJECT_ROOT, loadConfig, saveConfig, tailscaleIp } from './config';

const HELP = `chromectl — drive the user's real Chrome profile (their logins, their SSO sessions)

Usage: chromectl [-t <tabId>] [-s <session>] [-b <browserId>] [--json] <command> [args]

Many agents can use this at once. Each agent is a session that owns the tabs it
opens; your session is taken from $CHROMECTL_SESSION, else the T3 thread or
Claude session you run in, so you normally do not pass -s.

Most commands act on your current tab: the last one you opened, or one picked
with \`use\`. Pass -t <tabId> to target another.

Tabs
  status                      Is the browser connected? Which session am I?
  browsers                    Every Chrome connected to the daemon (the policy reaches them all)
  pin <browserId> | unpin     Always drive this browser, whatever else connects
  tabs                        List every open tab (> current, M mine, o another agent's, blank the user's)
  open <url>                  Open a tab of your own and make it current
  use <tabId>                 Make an existing tab current
  close [tabId]               Close a tab
  done                        Close every tab you opened (do this when finished)
  activate [--focus]          Bring the tab to the front of its window

Navigate
  nav <url> | back | forward | reload

Read the page
  snapshot [-i] [--filter T] [--max N]
                              Accessibility tree with element refs (e123). -i: interactive elements
                              only. --filter: just the lines mentioning T (for very long pages)
  text [--max N]              Visible text of the page
  screenshot [path] [--full] [--jpeg] [--hidpi] [--of <target>]
                              --of (or --text/--role) captures just that element
  eval <js | ->               Run JavaScript in the page; the result is printed as JSON. Promises
                              are awaited and a function is called (- reads the script from stdin)
  downloads [--wait]          Files downloaded in the last 15 minutes, with their paths
  console [--clear]           Console messages and exceptions since the tab was first driven
  network [--failed] [--clear]

Interact
  A <target> is a ref from snapshot (e123) or a CSS selector. Instead of a target you can
  name the element: --text "Submit"  or  --role button --name "Submit"  [--exact] [--nth N]

  click <target> [--double] [--right] [--then-wait-text T] [--then-wait-url U]
                              Reports what the page did afterwards (navigated, changed, nothing)
  click --xy <x> <y>          Click at screenshot coordinates
  fill <target> <text>        Replace the contents of a field (a split code field is typed box by box)
  type <text> [--into <target>] [--keys]
                              Insert text at the cursor; --keys sends real key presses one by one
  press <key>                 Enter, Tab, Escape, ArrowDown, Control+a, Shift+Tab, ...
  select <target> <option>    Choose a <select> option by value or label
  upload <target> <file>...   Put files into a file input, or into the picker a button opens
  hover <target>
  scroll <dy> | scroll --to <target>
  dialog accept|dismiss [text]    Answer an alert/confirm/prompt
  viewport <W>x<H> [--mobile] | viewport reset
                              Size the page (e.g. 1920x1080 for a video); --mobile emulates a phone

Isolated browser (a private, empty Chrome just for you: no logins, nothing shared)
  --isolated                  Put this on any command to run it in your isolated browser instead of
                              the real one. The first use starts it; \`chromectl --isolated done\` ends it.
  --iso <name>                Same, with a name, when you need more than one (applicant, invitee)
  --fake-media                At start: fake camera and microphone, with permission auto-granted
  --headful                   At start: a real window on this machine's screen instead of headless,
                              for sites whose bot check rejects a headless browser
  --chrome-arg <flag>         At start: any other Chrome launch flag (repeatable)

Record (a video of what you did, to share)
  record start [--fps N]      Start recording your session; it follows your current tab
  record note <text>          Add a caption at this moment
  record pause | resume       Leave a stretch out (a slow load, a detour)
  record mask <selector>...   Blur matching elements until the recording ends (--clear removes)
  record stop [file.mp4] [--real-time]
                              Build the video and print its path. Each step is captioned and
                              clicks are marked. Waits are shortened and quick steps slowed so it
                              reads well; --real-time keeps the true timing
  record cancel               Throw the recording away
  record status

Wait
  wait <ms>
  wait [--text T] [--selector S] [--url U] [--gone] [--timeout ms]

Other
  cdp <Method> [jsonParams]   Raw DevTools Protocol call on the tab
  detach                      Release the debugger from all tabs (removes Chrome's banner)
  setup [--local | --url U] [--mode all-tabs|agent-window]
                              Configure the extension (--local: browser on this machine)
  sessions                    Which agent sessions have used the daemon, and when
  pack                        Build the signed package and policy file for a no-click install
  update-extension            After \`pack\` with a higher version: make Chrome fetch it now
  daemon                      Run the daemon in the foreground
`;

const BOOL_FLAGS = new Set([
  'json', 'full', 'jpeg', 'hidpi', 'double', 'right', 'clear', 'failed', 'interactive', 'gone', 'focus', 'local', 'help',
  'real-time', 'exact', 'keys', 'mobile', 'wait', 'isolated', 'fake-media', 'headful',
]);
const VALUE_FLAGS = new Set(['tab', 'max', 'timeout', 'text', 'selector', 'url', 'into', 'to', 'mode', 'browser', 'session', 'fps',
  'role', 'name', 'nth', 'filter', 'of', 'scale', 'then-wait-text', 'then-wait-url', 'iso',
]);
const SHORT: Record<string, string> = { t: 'tab', i: 'interactive', h: 'help', b: 'browser', s: 'session' };

const chromeArgs: string[] = [];

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a === '--chrome-arg') {
      chromeArgs.push(argv[++i] ?? '');
      continue;
    }
    if (a === '--xy') {
      flags.x = argv[++i];
      flags.y = argv[++i];
      continue;
    }
    const name = a.startsWith('--') ? a.slice(2) : /^-[a-z]$/.test(a) ? SHORT[a[1]] : undefined;
    if (name && BOOL_FLAGS.has(name)) flags[name] = true;
    else if (name && VALUE_FLAGS.has(name)) {
      if (i + 1 >= argv.length) fail(`--${name} needs a value.`);
      flags[name] = argv[++i];
    } else pos.push(a); // includes negative numbers and text that happens to start with a dash
  }
  return { flags, pos };
}

function fail(message: string): never {
  console.error(`chromectl: ${message}`);
  process.exit(1);
}

const { flags, pos } = parseArgs(process.argv.slice(2));
const [command, ...args] = pos;

// One session per agent. A T3 thread or Claude session id is stable across the
// separate shell invocations an agent makes, which a process id would not be.
const SESSION = String(
  flags.session ?? process.env.CHROMECTL_SESSION ?? process.env.T3CODE_THREAD_ID ?? process.env.CLAUDE_CODE_SESSION_ID ?? 'default',
);

async function call(method: string, params: Record<string, unknown> = {}) {
  const cfg = loadConfig();
  const tab = flags.tab ?? process.env.CHROMECTL_TAB;
  if (tab != null && params.tabId == null && method !== 'tabs.open') params.tabId = Number(tab);
  if (flags.timeout != null) params.timeoutMs = Number(flags.timeout);
  const iso = flags.iso ?? (flags.isolated ? 'default' : process.env.CHROMECTL_ISO);
  const isoArgs = [...(flags['fake-media'] ? ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] : []), ...chromeArgs];
  const request = JSON.stringify({
    method,
    params,
    session: SESSION,
    ...(flags.browser ? { browser: flags.browser } : {}),
    ...(iso ? { iso: String(iso), isoArgs, isoHeadful: !!flags.headful } : {}),
  });
  let res: Response | undefined;
  // The daemon restarts when it is upgraded. A refused connection means the
  // request was never sent, so trying again for a few seconds is safe.
  for (let attempt = 0; attempt < 12 && !res; attempt++) {
    try {
      res = await fetch(`http://127.0.0.1:${cfg.port}/cmd`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.cliToken}`, 'content-type': 'application/json' },
        body: request,
      });
    } catch (e) {
      const refused = /refused|ECONNREFUSED|Unable to connect/i.test(String((e as any)?.code ?? '') + String((e as Error)?.message ?? ''));
      if (!refused) fail(`the request to the daemon failed part-way (${(e as Error).message}). It may or may not have run; check before repeating it.`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!res) {
    fail(
      `the daemon is not running on port ${cfg.port}. Start it with \`systemctl --user start chromectl\` ` +
        'or `chromectl daemon`.',
    );
  }
  const body = (await res.json()) as { result?: any; error?: string };
  if (body.error != null) fail(body.error);
  return body.result;
}

function out(result: unknown, text: string) {
  console.log(flags.json ? JSON.stringify(result, null, 2) : text);
}

/** Accept "example.com" and "localhost:3000" the way an address bar would. */
function toUrl(input: string) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input) || /^(about|data|blob|view-source):/i.test(input)) return input;
  return /^(localhost|127\.|10\.|192\.168\.|\[)/i.test(input) ? `http://${input}` : `https://${input}`;
}

const hasLocator = () => flags.text != null || flags.role != null || flags.name != null;
const locator = () => ({
  ...(flags.text != null ? { text: flags.text } : {}),
  ...(flags.role != null ? { role: flags.role } : {}),
  ...(flags.name != null ? { name: flags.name } : {}),
  ...(flags.nth != null ? { nth: num(String(flags.nth), '--nth') } : {}),
  exact: !!flags.exact,
});

/** The element a command acts on: named with --text/--role/--name, or else the first argument (a ref or selector). */
function pickTarget(positional: string[]): { params: Record<string, unknown>; rest: string[] } {
  if (hasLocator()) return { params: { locator: locator() }, rest: positional };
  return {
    params: { target: need(positional[0], 'target (a ref like e123, a CSS selector, or --text "…" / --role … --name "…")') },
    rest: positional.slice(1),
  };
}

const matchedNote = (r: any) => (r.matched ? ` ${r.matched}` : '');

/** What the page did in the moment after a click. Silence here used to hide clicks that missed. */
function effectLine(r: any) {
  if (!r.effect) return ''; // an extension too old to report it
  const cover = r.coveredBy ? ` Note: ${r.coveredBy} is on top of the target at that point.` : '';
  const e = r.effect;
  switch (e.kind) {
    case 'navigated':
      return `→ navigated${e.url ? ` to ${e.url}` : ''}${cover}`;
    case 'changed':
      return `→ page changed${cover}`;
    case 'focused':
      return `→ only focus moved (expected for a field; on a button or link it means nothing else happened).${cover}`;
    case 'popup':
      return `→ opened tab ${e.tabId} (yours; \`chromectl use ${e.tabId}\` to drive it)`;
    case 'dialog':
      return `→ a dialog opened: ${JSON.stringify(e.message)}`;
    case 'download':
      return '→ a download started (`chromectl downloads --wait` gives its path)';
    default:
      return `→ NO CHANGE DETECTED: the click may not have taken effect. Check with snapshot before moving on.${cover}`;
  }
}

function mimeType(path: string) {
  const types: Record<string, string> = {
    pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    svg: 'image/svg+xml', txt: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html', xml: 'application/xml',
    zip: 'application/zip', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', mp4: 'video/mp4',
  };
  return types[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

function videoLine(v: any) {
  const size = v.bytes > 1e6 ? `${(v.bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(v.bytes / 1000)} kB`;
  const cut = Math.abs(v.realSeconds - v.seconds) > 1 ? `, retimed from ${v.realSeconds}s of real time` : '';
  const notes = [v.captioned ? `${v.steps} captioned steps` : 'no captions', ...(v.truncated ? ['stopped capturing at the size limit'] : [])];
  return `${v.file} (${v.seconds}s${cut}, ${size}, ${notes.join(', ')})`;
}

function browserKind(b: any) {
  const chrome = /Chrome\/[\d.]+/.exec(b.userAgent ?? '')?.[0] ?? 'Chrome';
  return `${chrome}${b.headless ? ' headless' : ''}`;
}

const tabLine = (t: any) => `tab ${t.id} | ${t.title || '(untitled)'} | ${t.url}${t.loaded === false ? ' | still loading' : ''}`;
const need = (value: string | undefined, what: string) => value ?? fail(`missing ${what}. See \`chromectl --help\`.`);
const num = (value: string | undefined, what: string) => {
  const n = Number(need(value, what));
  return Number.isFinite(n) ? n : fail(`${what} must be a number.`);
};

async function main() {
  if (!command || flags.help || command === 'help') return console.log(HELP);

  switch (command) {
    case 'daemon': {
      const { runDaemon } = await import('./daemon');
      return runDaemon();
    }

    case 'setup': {
      const cfg = loadConfig();
      const ip = tailscaleIp();
      const url =
        typeof flags.url === 'string'
          ? flags.url
          : flags.local || !ip
            ? `ws://127.0.0.1:${cfg.port}/ext`
            : `ws://${ip}:${cfg.port}/ext`;
      const mode = flags.mode ?? 'agent-window';
      if (mode !== 'agent-window' && mode !== 'all-tabs') fail('--mode takes agent-window or all-tabs.');
      const extConfig = `${JSON.stringify({ url, token: cfg.extToken, mode }, null, 2)}\n`;
      // `pack` reads this one. A hand-loaded (unpacked) extension reads the copy next to its code.
      writeFileSync(EXT_CONFIG_FILE, extConfig, { mode: 0o600 });
      const file = flags.local ? EXT_CONFIG_FILE : join(PROJECT_ROOT, 'extension', 'config.json');
      if (!flags.local) writeFileSync(file, extConfig, { mode: 0o600 });
      // A browser on this machine needs nothing but loopback; otherwise listen on Tailscale too.
      if (flags.local) cfg.bind = ['127.0.0.1'];
      else delete cfg.bind;
      saveConfig(cfg);
      return console.log(
        `Wrote ${file}\n  server URL: ${url}\n  scope: ${mode}\n  daemon config: ${CONFIG_FILE}\n\n` +
          (flags.local
            ? 'Next: `chromectl pack`, then install the policy file it prints. Restart the daemon to apply the bind change.'
            : 'Copy the extension folder to the machine that runs the browser, then in Chrome:\n' +
              '  chrome://extensions -> Developer mode -> Load unpacked -> pick the folder.'),
      );
    }

    case 'pack': {
      const { pack, POLICY_TARGET } = await import('./pack');
      const r = pack();
      return out(
        r,
        `Packed version ${r.version} as extension ${r.id}\n  ${r.crxFile}\n\n` +
          `First install (needs root):\n  sudo install -D -m 644 ${r.policyFile} ${POLICY_TARGET}\n` +
          'Later versions: bump "version" in extension/manifest.json, `chromectl pack`, `chromectl update-extension`.',
      );
    }

    case 'update-extension': {
      const r = await call('ext.update');
      return out(
        r,
        r.status === 'update_available'
          ? `updating ${r.current} -> ${r.version}; the extension will reconnect in a few seconds`
          : `no update applied (${r.status}); running ${r.current}`,
      );
    }

    case 'status': {
      const s = await call('daemon.status');
      const head = `daemon: running (listening on ${s.listening.join(', ')})`;
      if (!s.connected) {
        const why = s.others ? ` (the pinned one is absent; ${s.others} other(s) connected, see \`chromectl browsers\`)` : '';
        return out(s, `${head}\nbrowser: NOT connected${why}`);
      }
      const info = await call('info');
      const b = s.browser;
      return out(
        { ...s, info },
        [
          head,
          `browser: ${b.id.slice(0, 8)} ${browserKind(b)}, extension ${b.version ?? '?'}, connected since ${b.since}${b.pinned ? ' (pinned)' : ''}`,
          ...(s.others ? [`other browsers connected: ${s.others} (see \`chromectl browsers\`)`] : []),
          `scope: own tabs${info.mode === 'all-tabs' ? " and the user's tabs" : ' only'}; never another agent's${info.enabled ? '' : ' | PAUSED by the user'}`,
          `session: ${SESSION} (${info.tabs} tab(s) of its own, current ${info.current ?? 'none'}; ${info.sessions} session(s) active)${info.recording ? ' | RECORDING' : ''}`,
        ].join('\n'),
      );
    }

    case 'sessions': {
      const list = await call('daemon.sessions');
      const ago = (t: number) => `${Math.round((Date.now() - t) / 1000)}s ago`;
      const lines = list.map((s: any) => `${s.session === SESSION ? '>' : ' '} ${s.session}${s.iso ? ` [isolated: ${s.iso}]` : ''}  ${s.commands} commands, last ${ago(s.last)}${s.recording ? '  RECORDING' : ''}`);
      return out(list, lines.join('\n') || '(no sessions since the daemon started)');
    }
    case 'browsers': {
      const list = await call('daemon.browsers');
      const lines = list.map(
        (b: any) => `${b.selected ? '>' : ' '} ${b.id.slice(0, 8)}  ${browserKind(b)}${b.isolated ? `  isolated "${b.isolated}"` : ''}  extension ${b.version ?? '?'}  since ${b.since}${b.pinned ? '  (pinned)' : ''}`,
      );
      return out(list, lines.join('\n') || '(no browsers connected)');
    }
    case 'pin': {
      const r = await call('daemon.pin', { id: need(args[0], 'browser id (see `chromectl browsers`)') });
      return out(r, `pinned ${r.pinned}`);
    }
    case 'unpin': {
      const r = await call('daemon.pin', { id: null });
      return out(r, 'unpinned; a non-headless browser is preferred');
    }

    case 'tabs': {
      const tabs = await call('tabs.list');
      const mark: Record<string, string> = { me: 'M', other: 'o', user: ' ' };
      const lines = tabs.map(
        (t: any) => `${t.current ? '>' : ' '}${mark[t.owner] ?? ' '} ${t.id}  ${t.title || '(untitled)'}  ${t.url}`,
      );
      return out(tabs, lines.join('\n') || '(no tabs)');
    }

    case 'open': {
      const r = await call('tabs.open', { url: toUrl(need(args[0], 'URL')) });
      return out(r, tabLine(r));
    }
    case 'use': {
      const r = await call('session.use', { tabId: num(args[0], 'tab id') });
      return out(r, `current ${tabLine(r)}`);
    }
    case 'close': {
      const r = await call('tabs.close', args[0] ? { tabId: num(args[0], 'tab id') } : {});
      return out(r, `closed tab ${r.closed}`);
    }
    case 'done': {
      const r = await call('session.end');
      const video = r.video ? `\nrecording saved: ${videoLine(r.video)}` : '';
      const what = r.isolatedClosed ? 'closed your isolated browser' : r.closedTabs ? `closed ${r.closedTabs} tab${r.closedTabs === 1 ? '' : 's'}` : 'nothing to close';
      return out(r, what + video);
    }

    case 'record': {
      const sub = need(args[0], 'start, stop, cancel, pause, resume, mask, note or status');
      if (sub === 'pause' || sub === 'resume') {
        const r = await call(`record.${sub}`);
        return console.log(r.paused ? 'paused; nothing is captured until `chromectl record resume`' : 'recording again');
      }
      if (sub === 'mask') {
        if (!flags.clear && args.length < 2) fail('record mask needs one or more CSS selectors (or --clear).');
        const r = await call('record.mask', flags.clear ? { clear: true } : { selectors: args.slice(1) });
        return console.log(r.masks.length ? `blurring: ${r.masks.join(', ')}` : 'no masks');
      }
      if (sub === 'start') {
        await call('record.start', flags.fps ? { fps: num(String(flags.fps), '--fps') } : {});
        return console.log('recording; finish with `chromectl record stop`');
      }
      if (sub === 'stop') {
        const r = await call('record.stop', { ...(args[1] ? { out: resolve(args[1]) } : {}), realTime: !!flags['real-time'], timeoutMs: 300000 });
        return out(r, videoLine(r));
      }
      if (sub === 'cancel') {
        await call('record.cancel');
        return console.log('recording discarded');
      }
      if (sub === 'note') {
        await call('record.note', { text: need(args.slice(1).join(' ') || undefined, 'caption text') });
        return console.log('noted');
      }
      if (sub === 'status') {
        const r = await call('record.status');
        return out(r, r.recording ? `${r.paused ? 'PAUSED' : 'recording'}: ${r.seconds}s, ${r.frames} frames, ${r.steps} captioned steps${r.masks.length ? `, blurring ${r.masks.join(', ')}` : ''}${r.truncated ? ' (size limit reached; no longer capturing)' : ''}` : 'not recording');
      }
      fail('record takes start, stop, cancel, pause, resume, mask, note or status.');
    }
    case 'activate': {
      const r = await call('tabs.activate', { focus: !!flags.focus });
      return out(r, tabLine(r));
    }

    case 'nav':
    case 'goto': {
      const r = await call('page.navigate', { url: toUrl(need(args[0], 'URL')) });
      return out(r, tabLine(r));
    }
    case 'back':
    case 'forward': {
      const r = await call('page.history', { delta: command === 'back' ? -1 : 1 });
      return out(r, tabLine(r));
    }
    case 'reload': {
      const r = await call('page.reload');
      return out(r, tabLine(r));
    }

    case 'snapshot': {
      const r = await call('page.snapshot', {
        interactive: !!flags.interactive,
        ...(flags.max ? { maxLines: Number(flags.max) } : {}),
        ...(flags.filter != null ? { filter: flags.filter } : {}),
      });
      const tail = r.dropped ? `\n… ${r.dropped} more lines not shown. Use -i for interactive elements only, --filter <text>, or --max N.` : '';
      if (flags.filter != null && !r.tree) return out(r, `${r.title} | ${r.url}\n\n(nothing on the page mentions ${JSON.stringify(flags.filter)})`);
      return out(r, `${r.title} | ${r.url}\n\n${r.tree || '(empty page)'}${tail}`);
    }
    case 'text': {
      const r = await call('page.text', flags.max ? { maxChars: Number(flags.max) } : {});
      const tail = r.dropped ? `\n… ${r.dropped} more characters not shown (--max N).` : '';
      return out(r, `${r.title} | ${r.url}\n\n${r.text}${tail}`);
    }
    case 'screenshot': {
      const format = flags.jpeg ? 'jpeg' : 'png';
      const element = flags.of != null ? { target: flags.of } : hasLocator() ? { locator: locator() } : {};
      const r = await call('page.screenshot', { fullPage: !!flags.full, hidpi: !!flags.hidpi, format, ...element });
      const file = resolve(
        args[0] ?? join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), 'chromectl', `shot-${Date.now()}.${flags.jpeg ? 'jpg' : 'png'}`),
      );
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(r.data, 'base64'));
      const note = r.clipped ? ', cut off at the edge of the visible page' : '';
      return out({ file, width: r.width, height: r.height }, `${file} (${r.width}x${r.height} CSS px${note})`);
    }
    case 'eval': {
      const expression = args[0] === '-' ? readFileSync(0, 'utf8') : need(args.join(' ') || undefined, 'JavaScript expression');
      const r = await call('page.eval', { expression });
      if (flags.json) return console.log(JSON.stringify(r, null, 2));
      if (r.type === 'undefined') return console.log('undefined');
      return console.log(typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2));
    }
    case 'console': {
      const r = await call('page.console', { clear: !!flags.clear });
      const note = r.fresh ? '(recording starts now; this tab was not being watched before)\n' : '';
      const lines = r.entries.map((e: any) => `[${e.level}] ${e.text}${e.url ? `  (${e.url}${e.line != null ? `:${e.line}` : ''})` : ''}`);
      return out(r, note + (lines.join('\n') || '(no console messages)'));
    }
    case 'network': {
      const r = await call('page.network', { clear: !!flags.clear });
      const note = r.fresh ? '(recording starts now; this tab was not being watched before)\n' : '';
      const rows = r.entries.filter((e: any) => !flags.failed || e.failed || e.status >= 400);
      const lines = rows.map((e: any) => `${e.failed ? `FAILED ${e.failed}` : (e.status ?? 'pending')}  ${e.method}  ${e.url}`);
      return out({ ...r, entries: rows }, note + (lines.join('\n') || '(no matching requests)'));
    }

    case 'click': {
      const params: Record<string, unknown> = { button: flags.right ? 'right' : 'left', count: flags.double ? 2 : 1 };
      if (flags.x != null) Object.assign(params, { x: num(flags.x as string, 'x'), y: num(flags.y as string, 'y') });
      else Object.assign(params, pickTarget(args).params);
      const r = await call('input.click', params);
      const lines = [`clicked${matchedNote(r)} at ${r.clicked.x},${r.clicked.y} ${effectLine(r)}`];
      if (flags['then-wait-text'] != null || flags['then-wait-url'] != null) {
        const w = await call('page.wait', {
          ...(flags['then-wait-text'] != null ? { text: flags['then-wait-text'] } : {}),
          ...(flags['then-wait-url'] != null ? { url: flags['then-wait-url'] } : {}),
        });
        lines.push(`then: ${tabLine(w)}`);
      }
      return out(r, lines.join('\n'));
    }
    case 'hover': {
      const r = await call('input.hover', pickTarget(args).params);
      return out(r, `hovering${matchedNote(r)} at ${r.hovered.x},${r.hovered.y}`);
    }
    case 'fill': {
      const t = pickTarget(args);
      const r = await call('input.fill', { ...t.params, text: need(t.rest[0], 'text') });
      return out(r, `filled ${r.matched ?? r.filled}${r.how ? ` (${r.how})` : ''}`);
    }
    case 'type': {
      const r = await call('input.type', { text: need(args[0], 'text'), keys: !!flags.keys, ...(flags.into ? { target: flags.into } : {}) });
      return out(r, `typed ${r.typed} characters${flags.keys ? ' as key presses' : ''}`);
    }
    case 'upload': {
      const t = pickTarget(args);
      if (!t.rest.length) fail('upload needs at least one file path.');
      const files = t.rest.map((f) => {
        const path = resolve(f);
        if (!existsSync(path)) fail(`no such file: ${path}`);
        const size = statSync(path).size;
        // Sent along as a fallback for browsers that may not read local files themselves.
        return { path, name: basename(path), type: mimeType(path), ...(size <= 40e6 ? { data: readFileSync(path).toString('base64') } : {}) };
      });
      const r = await call('input.upload', { ...t.params, files });
      return out(r, `uploaded ${r.uploaded.join(', ')}`);
    }
    case 'downloads': {
      const list = await call('downloads.list', { wait: !!flags.wait });
      const lines = list.map((d: any) => `${d.state === 'complete' ? 'done   ' : d.state === 'in_progress' ? 'running' : 'FAILED '}  ${d.file}${d.error ? `  (${d.error})` : ''}`);
      return out(list, lines.join('\n') || '(no downloads in the last 15 minutes)');
    }
    case 'viewport': {
      const arg = need(args[0], 'a size like 1920x1080, or reset');
      if (arg === 'reset') {
        const r = await call('page.viewport', { reset: true });
        return out(r, `viewport reset (${r.viewport})`);
      }
      const m = /^(\d+)x(\d+)$/.exec(arg) ?? fail('viewport takes a size like 1920x1080, or reset.');
      const r = await call('page.viewport', { width: Number(m[1]), height: Number(m[2]), mobile: !!flags.mobile, ...(flags.scale ? { scale: Number(flags.scale) } : {}) });
      const laidOut = r.layout !== r.viewport ? `; the page lays out at ${r.layout}` : '';
      return out(r, `viewport ${r.viewport}${r.mobile ? ' (phone emulation: touch, mobile user agent)' : ''}${laidOut}`);
    }
    case 'press': {
      const r = await call('input.press', { key: need(args[0], 'key') });
      return out(r, `pressed ${r.pressed}`);
    }
    case 'select': {
      const t = pickTarget(args);
      const r = await call('input.select', { ...t.params, value: need(t.rest[0], 'option value or label') });
      return out(r, `selected ${JSON.stringify(r.selected)}`);
    }
    case 'scroll': {
      const r = await call('input.scroll', flags.to ? { target: flags.to } : { dy: num(args[0], 'scroll distance in pixels') });
      return out(r, r.scrolledTo ? `scrolled to ${r.scrolledTo}` : `scrolled by ${r.scrolled.dy}px`);
    }
    case 'dialog': {
      const action = need(args[0], 'accept or dismiss');
      if (action !== 'accept' && action !== 'dismiss') fail('dialog takes accept or dismiss.');
      const r = await call('page.dialog', { action, ...(args[1] != null ? { text: args[1] } : {}) });
      return out(r, `${action === 'accept' ? 'accepted' : 'dismissed'} ${r.handled.type}: ${JSON.stringify(r.handled.message)}`);
    }

    case 'wait': {
      if (args[0] != null && /^\d+$/.test(args[0])) {
        await new Promise((r) => setTimeout(r, Number(args[0])));
        return console.log(`waited ${args[0]}ms`);
      }
      const r = await call('page.wait', {
        ...(flags.text != null ? { text: flags.text } : {}),
        ...(flags.selector != null ? { selector: flags.selector } : {}),
        ...(flags.url != null ? { url: flags.url } : {}),
        gone: !!flags.gone,
      });
      return out(r, tabLine(r));
    }

    case 'cdp': {
      let params = {};
      if (args[1]) {
        try {
          params = JSON.parse(args[1]);
        } catch {
          fail('the second argument to cdp must be a JSON object.');
        }
      }
      const r = await call('debug.cdp', { method: need(args[0], 'CDP method'), params });
      return console.log(JSON.stringify(r, null, 2));
    }
    case 'detach': {
      const r = await call('debug.detach');
      return out(r, `released ${r.detached} tab${r.detached === 1 ? '' : 's'}`);
    }

    default:
      fail(`unknown command "${command}". See \`chromectl --help\`.`);
  }
}

await main();
