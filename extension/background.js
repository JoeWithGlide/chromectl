// Agent Bridge — MV3 service worker.
//
// Dials out to the chromectl daemon over a WebSocket and runs the commands it
// sends against tabs in this profile, using chrome.debugger (the same DevTools
// protocol Playwright speaks). Nothing listens inside the browser.

const VERSION = chrome.runtime.getManifest().version;
const IDLE_DETACH_MS = 5 * 60 * 1000; // drop debugger sessions (and the banner) after this much quiet
const BUFFER_CAP = 500;
const DEFAULTS = { url: '', token: '', mode: 'agent-window', enabled: true };

let ws = null;
let state = 'disconnected'; // 'connecting' | 'connected' | 'disconnected'
let lastError = '';
let connectPromise = null;
let reconnectTimer = null;
let lastActivity = Date.now();
let bakedConfig = null;

const attached = new Set(); // tabIds we hold a debugger session on
const buffers = new Map(); // tabId -> { console: [], network: Map, dialog }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- config

async function getConfig() {
  if (!bakedConfig) {
    try {
      bakedConfig = await (await fetch(chrome.runtime.getURL('config.json'))).json();
    } catch {
      bakedConfig = {};
    }
  }
  const stored = await chrome.storage.local.get(['url', 'token', 'mode', 'enabled']);
  return { ...DEFAULTS, ...bakedConfig, ...stored };
}

/** Identifies this profile to the daemon, which may have several browsers connected. */
async function getInstanceId() {
  let { instanceId } = await chrome.storage.local.get('instanceId');
  if (!instanceId) {
    instanceId = crypto.randomUUID();
    await chrome.storage.local.set({ instanceId });
  }
  return instanceId;
}

/** The one-time code from the page an isolated browser was started on, if this is one. */
async function findIsolatedNonce(cfg) {
  const stored = (await chrome.storage.local.get('isolatedNonce')).isolatedNonce;
  if (stored) return stored;
  const prefix = `${cfg.url.replace(/^ws/, 'http').replace(/\/ext$/, '')}/isolated/`;
  const urls = (await chrome.tabs.query({})).map((t) => t.url || t.pendingUrl || '');
  const hit = urls.find((u) => u.startsWith(prefix));
  if (!hit) return null;
  const nonce = hit.slice(prefix.length).split(/[/?#]/)[0];
  await chrome.storage.local.set({ isolatedNonce: nonce });
  return nonce;
}

async function updateBadge() {
  const cfg = await getConfig();
  let text = '';
  let color = '#888888';
  if (!cfg.enabled) {
    text = 'II';
    color = '#d97706';
  } else if (state === 'connected') {
    text = 'ON';
    color = '#16a34a';
  }
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
}

function setState(next, error = '') {
  state = next;
  lastError = error;
  updateBadge();
}

// ------------------------------------------------------------ connection

function connect() {
  if (!connectPromise) connectPromise = doConnect().finally(() => (connectPromise = null));
  return connectPromise;
}

async function doConnect() {
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  const cfg = await getConfig();
  if (!cfg.url || !cfg.token) {
    setState('disconnected', 'Not configured: set the server URL and token.');
    return;
  }
  // The policy also installs this extension into headless browsers other tools
  // start; stay out of their way. The exception is an isolated browser the daemon
  // itself started, which opens on a page that says so.
  // (Checked first, and not by user agent: an isolated browser may be given an
  // ordinary one, or run with a window.)
  const isolatedNonce = await findIsolatedNonce(cfg);
  if (!isolatedNonce && /HeadlessChrome/.test(navigator.userAgent) && !cfg.headless) {
    setState('disconnected', 'Dormant: this is a headless browser that chromectl did not start.');
    return;
  }
  setState('connecting');
  // Everything asynchronous happens before the socket exists: a local socket can
  // open before a later await returns, and its open event would be missed.
  const instanceId = await getInstanceId();
  let sock;
  try {
    sock = new WebSocket(cfg.url);
  } catch (e) {
    setState('disconnected', e.message);
    return;
  }
  ws = sock;
  sock.onopen = () => {
    sock.send(
      JSON.stringify({
        type: 'hello',
        token: cfg.token,
        info: { instanceId, version: VERSION, userAgent: navigator.userAgent, ...(isolatedNonce ? { isolated: isolatedNonce } : {}) },
      }),
    );
  };
  sock.onmessage = (ev) => onMessage(sock, ev.data);
  sock.onclose = (ev) => {
    if (ws !== sock) return;
    ws = null;
    const why = ev.reason || (ev.code === 1006 ? `Cannot reach ${cfg.url}` : `Closed (${ev.code})`);
    setState('disconnected', why);
    // A rejected token will not fix itself, and a replaced socket must not fight
    // its replacement; leave both to the slow alarm.
    if (ev.code !== 4401 && ev.code !== 4000 && ev.code !== 4003) scheduleReconnect();
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, 3000);
}

function reconnectNow() {
  clearTimeout(reconnectTimer);
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close(1000, 'reconfigure');
    } catch {}
  }
  setState('disconnected');
  return connect();
}

async function onMessage(sock, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (msg.type === 'welcome') return setState('connected');
  if (msg.type === 'ping') return sock.send('{"type":"pong"}');
  if (msg.id == null || !msg.method) return;
  let reply;
  try {
    reply = { id: msg.id, result: await handle(msg.method, msg.params ?? {}, msg.session || 'default') };
  } catch (e) {
    reply = { id: msg.id, error: errText(e) };
  }
  if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(reply));
}

function errText(e) {
  const m = e?.message ?? String(e);
  try {
    const j = JSON.parse(m); // chrome.debugger reports CDP errors as a JSON string
    if (j?.message) return j.message;
  } catch {}
  return m;
}

// The worker is kept alive by daemon pings while connected. When the daemon is
// down the worker goes to sleep; this alarm wakes it to try again.
chrome.alarms.create('agent-bridge-wake', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  connect();
  detachIfIdle();
  reapIdleSessions();
});
chrome.runtime.onStartup.addListener(() => connect());
// A newer package has been downloaded: switch to it now instead of at the next browser restart.
chrome.runtime.onUpdateAvailable.addListener(() => chrome.runtime.reload());
chrome.runtime.onInstalled.addListener(() => connect());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.enabled?.newValue === false) detachAll();
  if (changes.url || changes.token) reconnectNow();
  else updateBadge();
});
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'status') {
    getConfig().then((cfg) =>
      sendResponse({ state, lastError, attached: attached.size, version: VERSION, config: cfg }),
    );
    return true;
  }
  if (msg?.type === 'reconnect') {
    reconnectNow().then(() => sendResponse({ ok: true }));
    return true;
  }
});
setInterval(detachIfIdle, 30000);
connect();

// --------------------------------------------------------- tab scoping

// Extension pages (this extension's own settings above all) are off limits: a
// page on our origin can rewrite the scope, the token and the pause switch.
const OFF_LIMITS = 'Extension pages cannot be opened or driven by the agent.';

function isExtensionUrl(url) {
  try {
    return new URL(url).protocol === 'chrome-extension:';
  } catch {
    return false;
  }
}

const isOffLimits = (tab) => [tab.url, tab.pendingUrl].some((u) => u && isExtensionUrl(u));

function assertWebUrl(url) {
  if (isExtensionUrl(url)) throw new Error(OFF_LIMITS);
}

function release(tabId) {
  attached.delete(tabId);
  buffers.delete(tabId);
  chrome.debugger.detach({ tabId }).catch(() => {});
}

// Second line of defence: if a driven tab heads for an extension page anyway,
// let go of it before the page loads.
chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  const own = d.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
  if (own || (d.frameId === 0 && isExtensionUrl(d.url))) release(d.tabId);
});

// ------------------------------------------------------------ sessions
//
// Several agents drive this profile at the same time. Each one is a session that
// owns the tabs it opens (and any tabs those open). The tabs sit side by side in
// an ordinary window: focus emulation keeps a background tab painting and
// accepting input, so nobody needs a window of their own.

const sessionSeen = new Map(); // sessionId -> time of its last command
let sessionLock = Promise.resolve();
const GROUP_COLORS = ['blue', 'green', 'purple', 'orange', 'cyan', 'pink', 'yellow', 'red'];

// The table lives in storage.local so that it survives the extension updating
// itself mid-task; tab ids stay valid across that. A browser restart hands out new
// tab ids, so the table is emptied then.
chrome.runtime.onStartup.addListener(() => withSessions((sessions) => {
  for (const id of Object.keys(sessions)) delete sessions[id];
}));

/** Run fn on the session table { id: { tabs, current, groupId } } with exclusive access, then save it. */
function withSessions(fn) {
  const run = sessionLock.then(async () => {
    const { sessions = {} } = await chrome.storage.local.get('sessions');
    const alive = new Set((await chrome.tabs.query({})).map((t) => t.id));
    for (const [id, s] of Object.entries(sessions)) {
      s.tabs = (s.tabs ?? []).filter((t) => alive.has(t));
      if (s.current != null && !alive.has(s.current)) s.current = s.tabs.at(-1) ?? null;
      if (!s.tabs.length && s.current == null) delete sessions[id];
    }
    const result = await fn(sessions);
    await chrome.storage.local.set({ sessions });
    return result;
  });
  sessionLock = run.catch(() => {});
  return run;
}

/** Map of tabId -> the session that owns it. */
async function tabOwners() {
  return withSessions((sessions) => {
    const owners = new Map();
    for (const [id, s] of Object.entries(sessions)) for (const t of s.tabs) owners.set(t, id);
    return owners;
  });
}

const currentTabOf = (session) => withSessions((sessions) => sessions[session]?.current ?? null);

function claimTab(session, tabId, makeCurrent) {
  return withSessions((sessions) => {
    const s = (sessions[session] ??= { tabs: [], current: null });
    if (!s.tabs.includes(tabId)) s.tabs.push(tabId);
    if (makeCurrent) s.current = tabId;
  });
}

/** Put the tab in the session's tab group, so a person looking at the browser can tell whose it is. Cosmetic. */
async function labelTab(session, tabId) {
  try {
    const groupId = await withSessions((sessions) => sessions[session]?.groupId ?? null);
    if (groupId != null) {
      try {
        await chrome.tabs.group({ groupId, tabIds: [tabId] });
        return;
      } catch {
        // the group is gone; make a new one
      }
    }
    const id = await chrome.tabs.group({ tabIds: [tabId] });
    let hash = 0;
    for (const ch of session) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    await chrome.tabGroups.update(id, { title: `agent ${session.slice(0, 8)}`, color: GROUP_COLORS[hash % GROUP_COLORS.length] });
    await withSessions((sessions) => {
      if (sessions[session]) sessions[session].groupId = id;
    });
  } catch {}
}

/** The window new agent tabs go into: next to the session's other tabs, else the user's window. */
async function homeWindowId(session) {
  const current = await currentTabOf(session);
  if (current != null) {
    const tab = await chrome.tabs.get(current).catch(() => null);
    if (tab) return tab.windowId;
  }
  const wins = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter((w) => !w.incognito);
  const win = wins.find((w) => w.focused) ?? wins[0];
  return win ? win.id : (await chrome.windows.create({ focused: false })).id;
}

// A tab opened by an agent's page (a popup, a target=_blank link) belongs to that
// agent too. Chrome reports the parent in two ways, neither of them always.
async function inheritOwner(parentTabId, tabId) {
  if (parentTabId == null) return;
  const owners = await tabOwners();
  const owner = owners.get(parentTabId);
  if (!owner || owners.has(tabId)) return;
  await claimTab(owner, tabId, false);
  labelTab(owner, tabId);
}
chrome.tabs.onCreated.addListener((tab) => inheritOwner(tab.openerTabId, tab.id));
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => inheritOwner(d.sourceTabId, d.tabId));

async function endSession(session) {
  const tabs = await withSessions((sessions) => {
    const mine = sessions[session]?.tabs ?? [];
    delete sessions[session];
    return mine;
  });
  sessionSeen.delete(session);
  await stopCast(session);
  if (tabs.length) await chrome.tabs.remove(tabs).catch(() => {});
  return tabs.length;
}

/** Close the tabs of sessions nobody has used for a while, so they do not pile up. */
async function reapIdleSessions() {
  const cfg = await getConfig();
  const limit = (cfg.sessionIdleMinutes ?? 120) * 60000;
  const now = Date.now();
  const idle = await withSessions((sessions) =>
    Object.keys(sessions).filter((id) => {
      if (!sessionSeen.has(id)) sessionSeen.set(id, now); // the worker restarted; start its clock again
      return now - sessionSeen.get(id) > limit;
    }),
  );
  for (const id of idle) await endSession(id);
}

async function requireTab(tabId, ctx, closing = false) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new Error(`No tab with id ${tabId}. Run \`chromectl tabs\` to list tabs.`);
  }
  if (isOffLimits(tab) && !closing) throw new Error(OFF_LIMITS); // closing a stranded tab is harmless
  const owner = (await tabOwners()).get(tabId);
  if (owner === ctx.session) return tab;
  if (owner != null) {
    throw new Error(
      `Tab ${tabId} belongs to another agent's session. Another agent's tabs are off limits; ` +
        'open your own copy of the page with `chromectl open <url>`.',
    );
  }
  if (ctx.cfg.mode !== 'all-tabs') {
    throw new Error(
      `Tab ${tabId} is one of the user's own tabs, and the extension is set to "agent tabs only". ` +
        'Open the page yourself with `chromectl open <url>`.',
    );
  }
  return tab;
}

function describeTab(tab, owners, session, current) {
  const owner = owners?.get(tab.id);
  return {
    id: tab.id,
    windowId: tab.windowId,
    active: tab.active,
    title: tab.title ?? '',
    url: tab.url || tab.pendingUrl || '',
    owner: owner == null ? 'user' : owner === session ? 'me' : 'other',
    current: tab.id === current,
    attached: attached.has(tab.id),
  };
}

async function tabInfo(tabId) {
  return describeTab(await chrome.tabs.get(tabId));
}

// ----------------------------------------------------------- recording
//
// A recording follows one session: the tab it is acting on is screencast through
// the debugger and the frames are streamed to the daemon, which turns them into a
// video. Nothing is captured from other tabs or from the screen.

const recordings = new Map(); // session -> { tabId, fps, quality, maxWidth, maxHeight, lastSent, pending, timer }

async function startCast(session, tabId) {
  const rec = recordings.get(session);
  if (!rec) return;
  if (rec.tabId != null && rec.tabId !== tabId) {
    await chrome.debugger.sendCommand({ tabId: rec.tabId }, 'Page.stopScreencast').catch(() => {});
  }
  rec.tabId = tabId;
  await applyMasks(rec, tabId);
  await cdp(tabId, 'Page.startScreencast', {
    format: 'jpeg',
    quality: rec.quality,
    maxWidth: rec.maxWidth,
    maxHeight: rec.maxHeight,
    everyNthFrame: 1,
  });
}

// Masks blur parts of the page while a recording runs, so personal data on screen
// stays out of the video. The rule is re-applied on every page the tab loads.
const maskCss = (rec) => `${rec.masks.join(', ')} { filter: blur(9px) !important; }`;
const MASK_INSTALL = (css) =>
  `(() => { let s = document.getElementById('__chromectl_mask'); if (!s) { s = document.createElement('style'); s.id = '__chromectl_mask'; (document.head || document.documentElement).appendChild(s); } s.textContent = ${JSON.stringify(css)}; })()`;

async function applyMasks(rec, tabId) {
  const old = rec.maskScripts.get(tabId);
  if (old) await chrome.debugger.sendCommand({ tabId }, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: old }).catch(() => {});
  rec.maskScripts.delete(tabId);
  if (!rec.masks.length) return;
  const install = MASK_INSTALL(maskCss(rec));
  const onLoad = `addEventListener('DOMContentLoaded', () => ${install}); ${install}`;
  const r = await cdp(tabId, 'Page.addScriptToEvaluateOnNewDocument', { source: onLoad }).catch(() => null);
  if (r?.identifier) rec.maskScripts.set(tabId, r.identifier);
  await evaluate(tabId, install).catch(() => {});
}

async function removeMasks(rec) {
  for (const [tabId, identifier] of rec.maskScripts) {
    await chrome.debugger.sendCommand({ tabId }, 'Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
    await chrome.debugger
      .sendCommand({ tabId }, 'Runtime.evaluate', { expression: "document.getElementById('__chromectl_mask')?.remove()" })
      .catch(() => {});
  }
  rec.maskScripts.clear();
}

async function stopCast(session) {
  const rec = recordings.get(session);
  if (!rec) return false;
  recordings.delete(session);
  await removeMasks(rec);
  clearTimeout(rec.timer);
  if (rec.pending) sendFrame(session, rec.pending);
  if (rec.tabId != null) await chrome.debugger.sendCommand({ tabId: rec.tabId }, 'Page.stopScreencast').catch(() => {});
  return true;
}

function sendFrame(session, frame) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'frame', session, ts: frame.ts, data: frame.data }));
}

/** Pass frames on at no more than the recording's frame rate, never dropping the last one of a burst. */
function onScreencastFrame(tabId, p) {
  chrome.debugger.sendCommand({ tabId }, 'Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
  for (const [session, rec] of recordings) {
    if (rec.tabId !== tabId) continue;
    const frame = { ts: Date.now(), data: p.data };
    const wait = rec.lastSent + 1000 / rec.fps - frame.ts;
    clearTimeout(rec.timer);
    if (wait <= 0) {
      rec.pending = null;
      rec.lastSent = frame.ts;
      sendFrame(session, frame);
    } else {
      rec.pending = frame;
      rec.timer = setTimeout(() => {
        rec.pending = null;
        rec.lastSent = Date.now();
        sendFrame(session, frame);
      }, wait);
    }
  }
}

// Screenshots of a tab that is not the visible one in its window. Chrome's normal
// capture waits on a frame being shown and takes many seconds or never returns
// for a background tab; a screencast hands over its first frame at once.
const frameWaiters = new Map(); // tabId -> resolve(base64)

async function captureViaScreencast(tabId, { format, quality, width, height }) {
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no frame arrived')), 5000);
      frameWaiters.set(tabId, (data) => {
        clearTimeout(timer);
        resolve(data);
      });
      cdp(tabId, 'Page.startScreencast', { format, quality, maxWidth: width, maxHeight: height, everyNthFrame: 1 }).catch(reject);
    });
  } finally {
    frameWaiters.delete(tabId);
    // Hand the tab's screencast back to a recording that was using it, else stop it.
    const recording = [...recordings.entries()].find(([, rec]) => rec.tabId === tabId);
    if (recording) await startCast(recording[0], tabId).catch(() => {});
    else await chrome.debugger.sendCommand({ tabId }, 'Page.stopScreencast').catch(() => {});
  }
}

// Last resort for a background tab: show it for a moment, capture, and put the
// window back. One at a time, so two agents do not swap tabs under each other.
let showLock = Promise.resolve();
function withTabShown(tabId, fn) {
  const run = showLock.then(async () => {
    const tab = await chrome.tabs.get(tabId);
    const [previous] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
    await chrome.tabs.update(tabId, { active: true });
    try {
      await sleep(150);
      return await fn();
    } finally {
      if (previous && previous.id !== tabId) await chrome.tabs.update(previous.id, { active: true }).catch(() => {});
    }
  });
  showLock = run.catch(() => {});
  return run;
}

/** A dot where the click lands, so a viewer of the recording can see what was clicked. Removes itself. */
async function showClickMarker(tabId, pt) {
  const css =
    `position:fixed;left:${pt.x}px;top:${pt.y}px;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;` +
    'background:rgba(255,64,64,.45);border:2px solid #fff;box-shadow:0 0 0 2px rgba(255,64,64,.9);' +
    'z-index:2147483647;pointer-events:none;';
  await evaluate(
    tabId,
    `(() => { const d = document.createElement('div'); d.setAttribute('aria-hidden', 'true'); d.style.cssText = ${JSON.stringify(css)};
      document.documentElement.appendChild(d); setTimeout(() => d.remove(), 600);
      addEventListener('pagehide', () => d.remove(), { once: true }); })()`,
  ).catch(() => {});
  await sleep(300);
}

/** What an element is, for captions. Never returns a field's value, which may be a secret. */
async function describeTarget(tabId, target) {
  try {
    return await callOn(
      tabId,
      target,
      `function () {
        const tag = (this.tagName || '').toLowerCase();
        const field = tag === 'input' || tag === 'textarea' || tag === 'select';
        // A wrapping <label> also contains the control itself; keep only its words.
        let labelText = '';
        if (this.labels && this.labels[0]) {
          const copy = this.labels[0].cloneNode(true);
          copy.querySelectorAll('input, select, textarea, button').forEach((n) => n.remove());
          labelText = copy.textContent;
        }
        const text = this.getAttribute('aria-label') || labelText || (field ? this.placeholder || this.name : this.innerText) || '';
        const type = (this.type || '').toLowerCase();
        let kind = this.getAttribute('role') || tag;
        if (tag === 'a') kind = 'link';
        else if (tag === 'select') kind = 'dropdown';
        else if (tag === 'textarea') kind = 'field';
        else if (tag === 'input') {
          kind = ['checkbox', 'radio'].includes(type) ? type : ['submit', 'button', 'reset'].includes(type) ? 'button'
            : type === 'text' || !type ? 'field' : type + ' field';
        }
        return { kind, text: String(text).replace(/\\s+/g, ' ').trim().slice(0, 60), secret: tag === 'input' && type === 'password' };
      }`,
    );
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ debugger

function newBuffer() {
  return { console: [], network: new Map(), dialog: null };
}

async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  if (isOffLimits(await chrome.tabs.get(tabId))) throw new Error(OFF_LIMITS);
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    // Our own session survives a service-worker restart; that is fine.
    if (!/already attached/i.test(e.message)) throw new Error(`Cannot attach to tab ${tabId}: ${errText(e)}`);
  }
  attached.add(tabId);
  if (!buffers.has(tabId)) buffers.set(tabId, newBuffer());
  for (const m of ['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable']) {
    await chrome.debugger.sendCommand({ tabId }, m).catch(() => {});
  }
  // Only one window has real focus. Each driven page is told it is focused, so
  // autofocus, focus/blur handlers and typing behave the same for every agent.
  await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  if (tabViewports.has(tabId)) await applyViewport(tabId, tabViewports.get(tabId)).catch(() => {});
}

async function cdp(tabId, method, params = {}) {
  await ensureAttached(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    if (!/not attached|detached/i.test(e.message)) throw e;
    attached.delete(tabId);
    await ensureAttached(tabId);
    return chrome.debugger.sendCommand({ tabId }, method, params);
  }
}

async function detachAll() {
  const ids = [...attached];
  attached.clear();
  buffers.clear();
  await Promise.all(ids.map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
  return ids.length;
}

function detachIfIdle() {
  if (recordings.size) return; // a recording needs its debugger session
  if (attached.size && Date.now() - lastActivity > IDLE_DETACH_MS) detachAll();
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId != null) {
    attached.delete(source.tabId);
    buffers.delete(source.tabId);
  }
  // "Cancel" on Chrome's debugging banner is the user's stop button.
  if (reason === 'canceled_by_user') chrome.storage.local.set({ enabled: false });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  buffers.delete(tabId);
  tabViewports.delete(tabId);
});

function pushCapped(list, item) {
  list.push(item);
  if (list.length > BUFFER_CAP) list.shift();
}

function remoteToText(arg) {
  if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  const pv = arg.preview;
  if (pv?.properties && (!arg.subtype || arg.subtype === 'array')) {
    const isArray = arg.subtype === 'array';
    const body = pv.properties.map((p) => (isArray ? p.value : `${p.name}: ${p.value}`)).join(', ');
    const more = pv.overflow ? ', …' : '';
    return isArray ? `[${body}${more}]` : `{${body}${more}}`;
  }
  return arg.description ?? arg.unserializableValue ?? arg.type;
}

const eventWaiters = new Map(); // `${tabId}:${method}` -> resolve(params)
function waitForEvent(tabId, method, timeoutMs) {
  return new Promise((resolve) => {
    const key = `${tabId}:${method}`;
    const timer = setTimeout(() => {
      eventWaiters.delete(key);
      resolve(null);
    }, timeoutMs);
    eventWaiters.set(key, (params) => {
      clearTimeout(timer);
      eventWaiters.delete(key);
      resolve(params);
    });
  });
}

let lastDownloadAt = 0; // so a click can say it started a download
chrome.downloads.onCreated.addListener(() => {
  lastDownloadAt = Date.now();
});

const tabsOpened = []; // { id, opener, at } of recently created tabs, to tell a click that it opened one
chrome.tabs.onCreated.addListener((tab) => {
  tabsOpened.push({ id: tab.id, opener: tab.openerTabId ?? null, at: Date.now() });
  if (tabsOpened.length > 50) tabsOpened.shift();
});
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => {
  const known = tabsOpened.find((t) => t.id === d.tabId);
  if (known) known.opener = d.sourceTabId;
  else tabsOpened.push({ id: d.tabId, opener: d.sourceTabId, at: Date.now() });
});

chrome.debugger.onEvent.addListener((source, method, p) => {
  eventWaiters.get(`${source.tabId}:${method}`)?.(p);
  const buf = buffers.get(source.tabId);
  if (!buf) return;
  switch (method) {
    case 'Runtime.consoleAPICalled':
      pushCapped(buf.console, { level: p.type, text: p.args.map(remoteToText).join(' ') });
      break;
    case 'Runtime.exceptionThrown': {
      const d = p.exceptionDetails;
      pushCapped(buf.console, {
        level: 'exception',
        text: d.exception?.description ?? d.text,
        url: d.url,
        line: d.lineNumber,
      });
      break;
    }
    case 'Log.entryAdded':
      pushCapped(buf.console, { level: p.entry.level, text: p.entry.text, url: p.entry.url, source: p.entry.source });
      break;
    case 'Network.requestWillBeSent':
      buf.network.set(p.requestId, { method: p.request.method, url: p.request.url, type: p.type });
      if (buf.network.size > BUFFER_CAP) buf.network.delete(buf.network.keys().next().value);
      break;
    case 'Network.responseReceived': {
      const r = buf.network.get(p.requestId);
      if (r) r.status = p.response.status;
      break;
    }
    case 'Network.loadingFailed': {
      const r = buf.network.get(p.requestId);
      if (r) r.failed = p.canceled ? 'canceled' : p.errorText;
      break;
    }
    case 'Page.screencastFrame':
      if (frameWaiters.has(source.tabId)) {
        // A one-off capture is waiting for this tab's next frame; it is not part of any recording.
        chrome.debugger.sendCommand({ tabId: source.tabId }, 'Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
        frameWaiters.get(source.tabId)(p.data);
      } else onScreencastFrame(source.tabId, p);
      break;
    case 'Page.javascriptDialogOpening':
      buf.dialog = { type: p.type, message: p.message, defaultPrompt: p.defaultPrompt };
      break;
    case 'Page.javascriptDialogClosed':
      buf.dialog = null;
      break;
  }
});

// ------------------------------------------------------------- helpers

async function evaluate(tabId, expression, opts = {}) {
  const r = await cdp(tabId, 'Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
    replMode: true,
    ...opts,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(d.exception?.description ?? d.text ?? 'Evaluation failed');
  }
  return r.result;
}

async function waitReady(tabId, timeoutMs, extra = 'true') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await evaluate(tabId, `document.readyState === 'complete' && (${extra})`);
      if (r.value === true) return true;
    } catch {
      // execution context torn down mid-navigation; try again
    }
    await sleep(150);
  }
  return false;
}

/** A target is a snapshot ref ("e123") or a CSS selector. */
async function resolveTarget(tabId, target) {
  if (typeof target !== 'string' || !target) throw new Error('Missing element target (a ref like e123, or a CSS selector).');
  if (/^e\d+$/.test(target)) return { backendNodeId: Number(target.slice(1)) };
  const r = await evaluate(tabId, `document.querySelector(${JSON.stringify(target)})`, { returnByValue: false });
  if (!r.objectId) throw new Error(`No element matches selector ${JSON.stringify(target)}.`);
  return { objectId: r.objectId };
}

function staleHint(e, target) {
  if (/No node with given id|Could not find node|does not belong to the document/i.test(e.message)) {
    return new Error(`Element ${target} no longer exists (the page changed). Take a new snapshot.`);
  }
  return new Error(errText(e));
}

async function toObjectId(tabId, node, target) {
  if (node.objectId) return node.objectId;
  try {
    return (await cdp(tabId, 'DOM.resolveNode', node)).object.objectId;
  } catch (e) {
    throw staleHint(e, target);
  }
}

async function elementPoint(tabId, target) {
  const node = await resolveTarget(tabId, target);
  try {
    await cdp(tabId, 'DOM.scrollIntoViewIfNeeded', node);
    const { quads } = await cdp(tabId, 'DOM.getContentQuads', node);
    if (!quads?.length) throw new Error(`Element ${target} is not visible (it has no layout box).`);
    const q = quads[0];
    return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
  } catch (e) {
    throw staleHint(e, target);
  }
}

/** Wait until the element has stopped moving (an animation, a layout shift), then give its centre. */
async function stablePoint(tabId, target) {
  let last = await elementPoint(tabId, target);
  for (let i = 0; i < 10; i++) {
    await sleep(60);
    const now = await elementPoint(tabId, target);
    if (Math.abs(now.x - last.x) < 1 && Math.abs(now.y - last.y) < 1) return now;
    last = now;
  }
  return last;
}

// ------------------------------------------------------------- locators
//
// `--text` / `--role` / `--name` find an element by what a person would call it,
// using the same accessibility tree as `snapshot`, so the names match.

const LOCATOR_SKIP = new Set(['StaticText', 'InlineTextBox', 'LineBreak', 'ListMarker', 'RootWebArea', 'none', 'generic', 'presentation']);

async function allAxNodes(tabId) {
  const out = [];
  const walk = async (node) => {
    try {
      out.push(...(await cdp(tabId, 'Accessibility.getFullAXTree', { frameId: node.frame.id })).nodes);
    } catch {
      // a frame that went away mid-walk
    }
    for (const child of node.childFrames ?? []) await walk(child);
  };
  await walk((await cdp(tabId, 'Page.getFrameTree')).frameTree);
  return out;
}

async function locate(tabId, loc) {
  const want = clean(String(loc.name ?? loc.text ?? '')).toLowerCase();
  const role = loc.role ? String(loc.role).toLowerCase() : null;
  if (!want && !role) throw new Error('A locator needs --text, or --role with an optional --name.');
  const what = [role && `role ${role}`, want && `name ${JSON.stringify(loc.name ?? loc.text)}`].filter(Boolean).join(' with ');
  const describe = (n) => `${n.role.value}${n.name?.value ? ` ${quote(clean(n.name.value))}` : ''} [e${n.backendDOMNodeId}]`;

  const seen = new Set();
  const pool = (await allAxNodes(tabId)).filter((n) => {
    const r = n.role?.value ?? '';
    if (n.ignored || !n.backendDOMNodeId || LOCATOR_SKIP.has(r) || seen.has(n.backendDOMNodeId)) return false;
    if (role && r.toLowerCase() !== role) return false;
    seen.add(n.backendDOMNodeId);
    return true;
  });
  let hits = pool;
  if (want) {
    const named = pool.map((n) => [n, clean(n.name?.value).toLowerCase()]);
    const exact = named.filter(([, name]) => name === want).map(([n]) => n);
    hits = exact.length || loc.exact ? exact : named.filter(([, name]) => name.includes(want)).map(([n]) => n);
    // Without a role, "the thing called X" means the control, not a container that happens to share its name.
    if (!role) {
      const controls = hits.filter((n) => INTERACTIVE.has(n.role.value));
      if (controls.length) hits = controls;
    }
  }
  if (!hits.length) {
    throw new Error(`No element matches ${what}. Run \`chromectl snapshot -i --filter "<part of its name>"\` to see what is there.`);
  }
  if (loc.nth != null) {
    const pick = hits[loc.nth - 1];
    if (!pick) throw new Error(`--nth ${loc.nth} is out of range: ${hits.length} element(s) match ${what}.`);
    return pick;
  }
  if (hits.length > 1) {
    const more = hits.length > 8 ? `, and ${hits.length - 8} more` : '';
    throw new Error(
      `${hits.length} elements match ${what}: ${hits.slice(0, 8).map(describe).join(', ')}${more}. ` +
        'Use one of those refs, add --nth N, or narrow it with --role or --exact.',
    );
  }
  return hits[0];
}

// --------------------------------------------------------- click effect
//
// A click that lands on nothing looks exactly like one that worked. So each click
// reports what the page did in the moment after it.

const PROBE_ARM = `(() => {
  const s = { n: 0, url: location.href, focus: document.activeElement };
  const o = new MutationObserver((m) => { s.n += m.length; });
  const watch = (doc) => { try { o.observe(doc, { subtree: true, childList: true, attributes: true, characterData: true }); } catch {} };
  watch(document);
  for (const f of document.querySelectorAll('iframe, frame')) { try { if (f.contentDocument) watch(f.contentDocument); } catch {} }
  window.__chromectlProbe = { s, o };
})()`;
const PROBE_READ = (final) => `(() => {
  const p = window.__chromectlProbe;
  if (!p) return { navigated: true, url: location.href };
  const r = { mutations: p.s.n, urlChanged: location.href !== p.s.url, url: location.href, focusChanged: document.activeElement !== p.s.focus };
  if (${final}) { p.o.disconnect(); delete window.__chromectlProbe; }
  return r;
})()`;

async function clickEffect(tabId, startedAt) {
  let seen = null;
  for (let i = 0; i < 6; i++) {
    await sleep(100);
    try {
      seen = (await evaluate(tabId, PROBE_READ(i === 5))).value;
    } catch {
      return { kind: 'navigated' }; // the page went away under us
    }
    if (seen?.navigated || seen?.urlChanged) break;
  }
  if (seen && !seen.navigated) await evaluate(tabId, PROBE_READ(true)).catch(() => {});
  const popup = tabsOpened.find((t) => t.opener === tabId && t.at >= startedAt);
  const dialog = buffers.get(tabId)?.dialog;
  if (dialog) return { kind: 'dialog', message: dialog.message };
  if (popup) return { kind: 'popup', tabId: popup.id };
  if (lastDownloadAt >= startedAt) return { kind: 'download' };
  if (!seen || seen.navigated || seen.urlChanged) return { kind: 'navigated', url: seen?.url };
  if (seen.mutations > 0) return { kind: 'changed' };
  if (seen.focusChanged) return { kind: 'focused' };
  return { kind: 'none' };
}

/** What is on top at the point about to be clicked, if it is not the target itself. */
async function whatCovers(tabId, target, pt) {
  try {
    return await callOn(
      tabId,
      target,
      `function (x, y) {
        if (window.top !== window) return null; // coordinates are the top page's; skip elements inside frames
        const top = document.elementFromPoint(x, y);
        if (!top || top === this || this.contains(top) || top.contains(this)) return null;
        if (top.tagName === 'LABEL' && top.control === this) return null;
        const id = top.id ? '#' + top.id : '';
        const cls = typeof top.className === 'string' && top.className.trim() ? '.' + top.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
        return '<' + top.tagName.toLowerCase() + id + cls + '>';
      }`,
      [pt.x, pt.y],
    );
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------- eval

// Turns whatever a script returned into plain JSON-safe data. Objects like a
// DOMRect keep their numbers in getters, which a plain copy loses.
const SERIALIZE = `function () {
  const seen = new WeakSet();
  const plain = (v, depth) => {
    if (v === null || v === undefined) return null;
    const t = typeof v;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'number') return Number.isFinite(v) ? v : String(v);
    if (t === 'bigint') return v.toString() + 'n';
    if (t === 'symbol') return v.toString();
    if (t === 'function') return '[Function' + (v.name ? ' ' + v.name : '') + ']';
    if (seen.has(v)) return '[Circular]';
    if (depth > 6) return '[Object]';
    seen.add(v);
    if (v instanceof Date) return isNaN(v) ? 'Invalid Date' : v.toISOString();
    if (v instanceof RegExp) return v.toString();
    if (v instanceof Error) return { name: v.name, message: v.message };
    if (typeof Node !== 'undefined' && v instanceof Node) {
      if (v.nodeType !== 1) return v.nodeName + (v.textContent ? ' ' + JSON.stringify(v.textContent.trim().slice(0, 80)) : '');
      const text = (v.innerText || v.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      const cls = typeof v.className === 'string' && v.className.trim() ? '.' + v.className.trim().split(/\\s+/).slice(0, 3).join('.') : '';
      return '<' + v.tagName.toLowerCase() + (v.id ? '#' + v.id : '') + cls + '>' + (text ? ' ' + JSON.stringify(text) : '');
    }
    if (typeof Window !== 'undefined' && v instanceof Window) return '[Window]';
    if (v instanceof Map) return [...v].slice(0, 500).map(([k, x]) => [plain(k, depth + 1), plain(x, depth + 1)]);
    if (Array.isArray(v) || v instanceof Set || (typeof v.length === 'number' && typeof v.item === 'function') || ArrayBuffer.isView(v)) {
      return Array.from(v).slice(0, 2000).map((x) => plain(x, depth + 1));
    }
    if (typeof v.toJSON === 'function') { try { return plain(v.toJSON(), depth + 1); } catch {} }
    const out = {};
    let n = 0;
    for (const k of Object.keys(v)) { if (n++ >= 500) { out['…'] = 'more keys omitted'; break; } try { out[k] = plain(v[k], depth + 1); } catch (e) { out[k] = '[Throws]'; } }
    return out;
  };
  return plain(this, 0);
}`;

function evalError(details) {
  return new Error(details.exception?.description ?? details.text ?? 'Evaluation failed');
}

// ------------------------------------------------------------- viewport

const tabViewports = new Map(); // tabId -> { width, height, mobile, scale }

async function applyViewport(tabId, v) {
  const send = (method, params) => chrome.debugger.sendCommand({ tabId }, method, params);
  if (!v) {
    await send('Emulation.clearDeviceMetricsOverride');
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await send('Emulation.setUserAgentOverride', { userAgent: '' });
    return;
  }
  await send('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: v.scale ?? 0, mobile: !!v.mobile });
  await send('Emulation.setTouchEmulationEnabled', { enabled: !!v.mobile, maxTouchPoints: 5 });
  if (v.mobile) {
    // A phone is more than a small window: sites also ask the browser what it is.
    const version = /Chrome\/(\d+)/.exec(navigator.userAgent)?.[1] ?? '120';
    await send('Emulation.setUserAgentOverride', {
      userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Mobile Safari/537.36`,
      platform: 'Linux armv81',
      userAgentMetadata: {
        brands: [{ brand: 'Chromium', version }, { brand: 'Google Chrome', version }, { brand: 'Not?A_Brand', version: '99' }],
        fullVersion: `${version}.0.0.0`,
        platform: 'Android',
        platformVersion: '14.0.0',
        architecture: '',
        model: 'Pixel 8',
        mobile: true,
      },
    });
  } else {
    await send('Emulation.setUserAgentOverride', { userAgent: '' });
  }
}

/** Cut a rectangle out of a base64 image. */
async function cropImage(data, format, rect, quality) {
  const blob = await (await fetch(`data:image/${format};base64,${data}`)).blob();
  const bitmap = await createImageBitmap(blob, rect.x, rect.y, rect.width, rect.height);
  const canvas = new OffscreenCanvas(rect.width, rect.height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  const out = await canvas.convertToBlob({ type: `image/${format}`, quality: (quality ?? 80) / 100 });
  const bytes = new Uint8Array(await out.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function callOn(tabId, target, fn, args = []) {
  const objectId = await toObjectId(tabId, await resolveTarget(tabId, target), target);
  const r = await cdp(tabId, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: fn,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    const text = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'Failed';
    throw new Error(text.split('\n')[0].replace(/^Error: /, '')); // our own message, without the stack
  }
  return r.result.value;
}

// ------------------------------------------------------------ keyboard

const MODIFIERS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Shift: 8 };
const NAMED_KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
};
for (let i = 1; i <= 12; i++) NAMED_KEYS[`F${i}`] = { code: `F${i}`, keyCode: 111 + i };

function parseKey(combo) {
  const parts = combo === '+' ? ['+'] : combo.split('+').map((s) => s || '+');
  const name = parts.pop();
  let modifiers = 0;
  for (const m of parts) {
    if (!(m in MODIFIERS)) throw new Error(`Unknown modifier "${m}". Use Control, Shift, Alt or Meta.`);
    modifiers |= MODIFIERS[m];
  }
  const named = NAMED_KEYS[name] ?? NAMED_KEYS[name === 'Esc' ? 'Escape' : name === 'Return' ? 'Enter' : ''];
  if (named) return { modifiers, key: named.key ?? name, ...named };
  if ([...name].length !== 1) throw new Error(`Unknown key "${name}".`);
  const upper = name.toUpperCase();
  const code = /[A-Z]/.test(upper) ? `Key${upper}` : /\d/.test(name) ? `Digit${name}` : '';
  const plain = (modifiers & ~MODIFIERS.Shift) === 0;
  return { modifiers, key: name, code, keyCode: upper.charCodeAt(0), text: plain ? name : undefined };
}

/** Type text as real key presses, one character at a time, for widgets that listen to keys rather than to input. */
async function typeKeys(tabId, text) {
  for (const ch of text) {
    if (ch === '\n') await pressKey(tabId, 'Enter');
    else {
      const upper = ch.toUpperCase();
      const code = /[A-Z]/.test(upper) ? `Key${upper}` : /\d/.test(ch) ? `Digit${ch}` : ch === ' ' ? 'Space' : '';
      const base = { key: ch, code, windowsVirtualKeyCode: upper.charCodeAt(0), nativeVirtualKeyCode: upper.charCodeAt(0) };
      await cdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: ch, unmodifiedText: ch });
      await cdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    }
    await sleep(25);
  }
}

async function pressKey(tabId, combo) {
  const k = parseKey(combo);
  const base = {
    modifiers: k.modifiers,
    key: k.key,
    code: k.code,
    windowsVirtualKeyCode: k.keyCode,
    nativeVirtualKeyCode: k.keyCode,
  };
  await cdp(tabId, 'Input.dispatchKeyEvent', {
    ...base,
    type: k.text ? 'keyDown' : 'rawKeyDown',
    ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}),
  });
  await cdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

// ------------------------------------------------------------ snapshot

const DROP = new Set(['InlineTextBox', 'LineBreak', 'ListMarker']);
const FLATTEN = new Set([
  'none', 'generic', 'presentation', 'paragraph', 'RootWebArea', 'LabelText', 'LayoutTable', 'LayoutTableRow',
  'LayoutTableCell', 'emphasis', 'strong', 'mark', 'time', 'superscript', 'subscript', 'Abbr', 'code',
]);
const FLATTEN_IF_UNNAMED = new Set(['group', 'Section', 'Pre', 'Figcaption', 'DescriptionListDetail']);
const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio', 'switch',
  'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'PopUpButton',
  'ComboBoxSelect', 'DisclosureTriangle', 'ColorWell', 'Date', 'DateTime', 'InputTime', 'TextField',
]);
const FLAG_PROPS = ['disabled', 'focused', 'required', 'selected', 'readonly'];

const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const quote = (s) => JSON.stringify(s.length > 200 ? `${s.slice(0, 200)}…` : s);

async function snapshot({ tabId, interactive = false, maxLines = 1500, filter }) {
  // A filter keeps only the lines mentioning it, as a flat list: the way to find
  // one control on a page with thousands.
  const st = { tabId, interactive, maxLines, lines: [], dropped: 0, filter: filter ? String(filter).toLowerCase() : null };
  await renderFrame(st, undefined, 0, 0);
  const tab = await chrome.tabs.get(tabId);
  return { url: tab.url, title: tab.title, tree: st.lines.join('\n'), dropped: st.dropped };
}

function emit(st, indent, line) {
  if (st.lines.length >= st.maxLines) st.dropped++;
  else st.lines.push('  '.repeat(st.interactive || st.filter ? 0 : indent) + line);
}

async function renderFrame(st, frameId, indent, depth) {
  const { nodes } = await cdp(st.tabId, 'Accessibility.getFullAXTree', frameId ? { frameId } : {});
  if (!nodes?.length) return;
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId) ?? nodes[0];

  const render = async (node, ind, covered) => {
    const role = node.role?.value ?? '';
    if (DROP.has(role)) return;
    const name = clean(node.name?.value);
    const kids = (node.childIds ?? []).map((id) => byId.get(id)).filter(Boolean);
    const passThrough = async () => {
      for (const k of kids) await render(k, ind, covered);
    };

    if (node.ignored || FLATTEN.has(role) || (!name && FLATTEN_IF_UNNAMED.has(role))) return passThrough();
    if (role === 'StaticText') {
      const wanted = !st.filter || name.toLowerCase().includes(st.filter);
      if (!st.interactive && name && wanted && !covered.includes(name)) emit(st, ind, `- text ${quote(name)}`);
      return;
    }
    // In interactive mode non-interactive nodes are skipped, but still walked.
    const rawValue = node.value?.value == null ? '' : clean(String(node.value.value));
    const matches = !st.filter || `${role} ${name} ${rawValue}`.toLowerCase().includes(st.filter);
    const shown = (!st.interactive || INTERACTIVE.has(role)) && matches;
    let childInd = ind;
    let childCovered = covered;
    if (shown) {
      let line = `- ${role}`;
      if (name) line += ` ${quote(name)}`;
      if (node.backendDOMNodeId) line += ` [ref=e${node.backendDOMNodeId}]`;
      const props = Object.fromEntries((node.properties ?? []).map((p) => [p.name, p.value?.value]));
      if (props.level != null) line += ` [level=${props.level}]`;
      if (props.checked === 'true' || props.checked === true) line += ' [checked]';
      if (props.checked === 'mixed') line += ' [mixed]';
      if (props.pressed === 'true' || props.pressed === true) line += ' [pressed]';
      if (props.expanded === true) line += ' [expanded]';
      if (props.expanded === false) line += ' [collapsed]';
      if (props.invalid && props.invalid !== 'false') line += ' [invalid]';
      for (const f of FLAG_PROPS) if (props[f] === true) line += ` [${f}]`;
      const value = node.value?.value == null ? '' : clean(String(node.value.value));
      if (value && value !== name) line += ` value=${quote(value)}`;
      emit(st, ind, line);
      childInd = ind + 1;
      childCovered = `${name}\n${value}`; // text already said by this line is not repeated below it
    }

    if (role === 'Iframe' || role === 'IframePresentational') {
      if (depth >= 5 || !node.backendDOMNodeId) return;
      try {
        const d = await cdp(st.tabId, 'DOM.describeNode', { backendNodeId: node.backendDOMNodeId });
        if (!d.node.frameId) throw new Error('no frame');
        await renderFrame(st, d.node.frameId, childInd, depth + 1);
      } catch {
        if (!st.interactive) emit(st, childInd, '- text "(cross-origin frame: contents not captured; use screenshot + click --xy)"');
      }
      return;
    }
    for (const k of kids) await render(k, childInd, childCovered);
  };

  await render(root, indent, '');
}

// ------------------------------------------------------------- handlers

const handlers = {
  async info(_p, { cfg, session }) {
    const mine = await withSessions((sessions) => ({ count: Object.keys(sessions).length, me: sessions[session] }));
    return {
      version: VERSION,
      userAgent: navigator.userAgent,
      mode: cfg.mode,
      enabled: cfg.enabled,
      attached: attached.size,
      sessions: mine.count,
      tabs: mine.me?.tabs.length ?? 0,
      current: mine.me?.current ?? null,
      recording: recordings.has(session),
    };
  },

  async 'tabs.list'(_p, { session }) {
    const [owners, current] = [await tabOwners(), await currentTabOf(session)];
    return (await chrome.tabs.query({})).map((t) => describeTab(t, owners, session, current));
  },

  async 'tabs.open'({ url = 'about:blank', timeoutMs = 20000 }, { session }) {
    assertWebUrl(url);
    // Opened in the background: it must not take over whatever the window is showing.
    const tab = await chrome.tabs.create({ windowId: await homeWindowId(session), url: 'about:blank', active: false });
    await claimTab(session, tab.id, true);
    await labelTab(session, tab.id);
    if (recordings.has(session)) await startCast(session, tab.id).catch(() => {});
    if (url === 'about:blank') return { ...(await tabInfo(tab.id)), loaded: true };
    // Start blank and attach first, so console and network are recorded from the very first request.
    try {
      return await handlers['page.navigate']({ tabId: tab.id, url, timeoutMs });
    } catch (e) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      throw e;
    }
  },

  async 'session.use'({ tabId }, { session }) {
    await withSessions((sessions) => {
      (sessions[session] ??= { tabs: [], current: null }).current = tabId;
    });
    return tabInfo(tabId);
  },

  async 'tabs.close'({ tabId }) {
    await chrome.tabs.remove(tabId);
    return { closed: tabId };
  },

  async 'tabs.activate'({ tabId, focus = false }) {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (focus) await chrome.windows.update(tab.windowId, { focused: true });
    return tabInfo(tabId);
  },

  async 'page.navigate'({ tabId, url, timeoutMs = 20000 }) {
    assertWebUrl(url);
    const r = await cdp(tabId, 'Page.navigate', { url });
    if (r.errorText) throw new Error(`Navigation to ${url} failed: ${r.errorText}`);
    const loaded = r.loaderId ? await waitReady(tabId, timeoutMs) : true;
    return { ...(await tabInfo(tabId)), loaded };
  },

  async 'page.history'({ tabId, delta, timeoutMs = 20000 }) {
    const h = await cdp(tabId, 'Page.getNavigationHistory');
    const entry = h.entries[h.currentIndex + delta];
    if (!entry) throw new Error(delta < 0 ? 'No earlier history entry.' : 'No later history entry.');
    assertWebUrl(entry.url);
    await cdp(tabId, 'Page.navigateToHistoryEntry', { entryId: entry.id });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const now = await cdp(tabId, 'Page.getNavigationHistory').catch(() => null);
      if (now && now.entries[now.currentIndex]?.id === entry.id) break;
      await sleep(100);
    }
    const loaded = await waitReady(tabId, timeoutMs);
    return { ...(await tabInfo(tabId)), loaded };
  },

  async 'page.reload'({ tabId, timeoutMs = 20000 }) {
    await evaluate(tabId, 'window.__agentBridgeReloading = true').catch(() => {});
    await cdp(tabId, 'Page.reload');
    const loaded = await waitReady(tabId, timeoutMs, '!window.__agentBridgeReloading');
    return { ...(await tabInfo(tabId)), loaded };
  },

  'page.snapshot': snapshot,

  async 'page.text'({ tabId, maxChars = 20000 }) {
    const r = await evaluate(tabId, "document.body ? document.body.innerText : ''");
    const text = r.value ?? '';
    const tab = await chrome.tabs.get(tabId);
    return { url: tab.url, title: tab.title, text: text.slice(0, maxChars), dropped: Math.max(0, text.length - maxChars) };
  },

  async 'page.screenshot'({ tabId, fullPage = false, format = 'png', quality, hidpi = false, target }) {
    if (target != null) {
      // One element: bring it into view, capture the viewport, cut it out.
      const node = await resolveTarget(tabId, target);
      await cdp(tabId, 'DOM.scrollIntoViewIfNeeded', node).catch(() => {});
      await sleep(120);
      const { quads } = await cdp(tabId, 'DOM.getContentQuads', node);
      if (!quads?.length) throw new Error(`Element ${target} is not visible (it has no layout box).`);
      const xs = quads.flatMap((q) => [q[0], q[2], q[4], q[6]]);
      const ys = quads.flatMap((q) => [q[1], q[3], q[5], q[7]]);
      const view = await handlers['page.screenshot']({ tabId, format, quality, hidpi });
      const k = hidpi ? (await evaluate(tabId, 'window.devicePixelRatio')).value || 1 : 1;
      const left = Math.max(0, Math.floor(Math.min(...xs)));
      const top = Math.max(0, Math.floor(Math.min(...ys)));
      const right = Math.min(view.width, Math.ceil(Math.max(...xs)));
      const bottom = Math.min(view.height, Math.ceil(Math.max(...ys)));
      if (right <= left || bottom <= top) throw new Error(`Element ${target} is outside the visible page.`);
      const rect = { x: Math.round(left * k), y: Math.round(top * k), width: Math.round((right - left) * k), height: Math.round((bottom - top) * k) };
      const clipped = Math.max(...xs) - Math.min(...xs) > right - left + 1 || Math.max(...ys) - Math.min(...ys) > bottom - top + 1;
      return { data: await cropImage(view.data, format, rect, quality), format, width: right - left, height: bottom - top, clipped };
    }
    const m = await cdp(tabId, 'Page.getLayoutMetrics');
    const dpr = (await evaluate(tabId, 'window.devicePixelRatio')).value || 1;
    const vv = m.cssVisualViewport;
    const clip = fullPage
      ? { x: 0, y: 0, width: m.cssContentSize.width, height: Math.min(m.cssContentSize.height, 16000) }
      : { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight };
    // Default to one image pixel per CSS pixel so screenshot coordinates can be
    // passed straight to `click --xy` (and Retina captures stay small).
    clip.scale = hidpi ? 1 : 1 / dpr;
    const size = { width: Math.round(clip.width), height: Math.round(clip.height) };
    const jpegQuality = quality ?? 80;
    const direct = () =>
      cdp(tabId, 'Page.captureScreenshot', {
        format,
        ...(format === 'jpeg' ? { quality: jpegQuality } : {}),
        clip,
        captureBeyondViewport: fullPage,
      }).then((r) => r.data);

    const tab = await chrome.tabs.get(tabId);
    if (tab.active) return { data: await direct(), format, ...size };

    // Background tab (the normal case for an agent's tab).
    if (!fullPage) {
      const scale = hidpi ? dpr : 1;
      const data = await captureViaScreencast(tabId, {
        format,
        quality: jpegQuality,
        width: Math.round(vv.clientWidth * scale),
        height: Math.round(vv.clientHeight * scale),
      }).catch(() => null);
      if (data) return { data, format, ...size };
    }
    // Whole-page captures need the direct route. Give it a few seconds in the
    // background, then show the tab briefly rather than fail.
    const quick = await Promise.race([direct().catch(() => null), sleep(6000).then(() => null)]);
    if (quick) return { data: quick, format, ...size };
    return { data: await withTabShown(tabId, direct), format, ...size };
  },

  async 'page.eval'({ tabId, expression }) {
    let r = await cdp(tabId, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: false, userGesture: true, replMode: true });
    if (r.exceptionDetails) throw evalError(r.exceptionDetails);
    let obj = r.result;
    // Given a function, run it: `eval "async () => { ... }"` means "do this", not "show me the source".
    if (obj.type === 'function') {
      r = await cdp(tabId, 'Runtime.callFunctionOn', { objectId: obj.objectId, functionDeclaration: 'function () { return this(); }', awaitPromise: true, returnByValue: false, userGesture: true });
      if (r.exceptionDetails) throw evalError(r.exceptionDetails);
      obj = r.result;
    }
    // In console mode a returned promise comes back as a promise; wait for it.
    if (obj.subtype === 'promise') {
      r = await cdp(tabId, 'Runtime.awaitPromise', { promiseObjectId: obj.objectId, returnByValue: false });
      if (r.exceptionDetails) throw evalError(r.exceptionDetails);
      obj = r.result;
    }
    if (obj.type === 'undefined') return { type: 'undefined' };
    if (!obj.objectId) return { type: obj.type, value: 'value' in obj ? obj.value : (obj.unserializableValue ?? obj.description ?? null) };
    const plain = await cdp(tabId, 'Runtime.callFunctionOn', { objectId: obj.objectId, functionDeclaration: SERIALIZE, returnByValue: true });
    if (plain.exceptionDetails) return { type: obj.type, value: obj.description ?? null };
    return { type: obj.subtype ?? obj.type, value: plain.result.value };
  },

  async 'page.wait'({ tabId, text, selector, url, gone = false, timeoutMs = 15000 }) {
    const checks = [];
    if (text != null) checks.push(`(document.body ? document.body.innerText : '').includes(${JSON.stringify(text)})`);
    if (selector != null) checks.push(`!!document.querySelector(${JSON.stringify(selector)})`);
    if (url != null) checks.push(`location.href.includes(${JSON.stringify(url)})`);
    if (!checks.length) throw new Error('wait needs --text, --selector or --url (or a number of milliseconds).');
    const expr = `(${checks.join(' && ')}) === ${!gone}`;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if ((await evaluate(tabId, expr)).value === true) return tabInfo(tabId);
      } catch {}
      await sleep(200);
    }
    const tab = await chrome.tabs.get(tabId);
    throw new Error(`Condition not met after ${timeoutMs}ms. The tab is at ${tab.url}`);
  },

  async 'page.console'({ tabId, clear = false }) {
    const fresh = !attached.has(tabId);
    await ensureAttached(tabId);
    const buf = buffers.get(tabId);
    const entries = [...buf.console];
    if (clear) buf.console.length = 0;
    return { entries, fresh };
  },

  async 'page.network'({ tabId, clear = false }) {
    const fresh = !attached.has(tabId);
    await ensureAttached(tabId);
    const buf = buffers.get(tabId);
    const entries = [...buf.network.values()];
    if (clear) buf.network.clear();
    return { entries, fresh };
  },

  async 'page.dialog'({ tabId, action = 'accept', text }) {
    const buf = buffers.get(tabId);
    if (!buf?.dialog) throw new Error('No JavaScript dialog is open on this tab.');
    const dialog = buf.dialog;
    await cdp(tabId, 'Page.handleJavaScriptDialog', {
      accept: action === 'accept',
      ...(text != null ? { promptText: text } : {}),
    });
    buf.dialog = null;
    return { handled: dialog, action };
  },

  async 'input.click'({ tabId, target, x, y, button = 'left', count = 1 }, ctx) {
    const pt = target != null ? await stablePoint(tabId, target) : { x, y };
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) throw new Error('click needs a ref, a selector, --text/--role, or --xy X Y.');
    const coveredBy = target != null ? await whatCovers(tabId, target, pt) : null;
    if (ctx && recordings.has(ctx.session)) await showClickMarker(tabId, pt);
    const startedAt = Date.now();
    await evaluate(tabId, PROBE_ARM).catch(() => {});
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt });
    for (let i = 1; i <= count; i++) {
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...pt, button, clickCount: i });
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...pt, button, clickCount: i });
    }
    const effect = await clickEffect(tabId, startedAt);
    return { clicked: { x: Math.round(pt.x), y: Math.round(pt.y) }, effect, ...(coveredBy ? { coveredBy } : {}) };
  },

  async 'input.hover'({ tabId, target, x, y }) {
    const pt = target != null ? await elementPoint(tabId, target) : { x, y };
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt });
    return { hovered: { x: Math.round(pt.x), y: Math.round(pt.y) } };
  },

  async 'input.fill'({ tabId, target, text = '' }) {
    const how = await callOn(
      tabId,
      target,
      `function (value) {
        this.scrollIntoView({ block: 'center', inline: 'nearest' });
        const tag = this.tagName;
        if (tag === 'SELECT') throw new Error('This is a <select>; use the select command.');
        const picker = ['date','time','datetime-local','month','week','color','range'];
        if (tag === 'INPUT' && picker.includes(this.type)) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, value);
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return 'set';
        }
        this.focus();
        if (typeof this.select === 'function') this.select();
        else if (this.isContentEditable) getSelection().selectAllChildren(this);
        else throw new Error('Element is not editable.');
        // One box of a split code field (an OTP): the widget moves on after each key.
        if (tag === 'INPUT' && this.maxLength === 1 && value.length > 1) return 'keys';
        return 'typed';
      }`,
      [text],
    );
    if (how === 'keys') await typeKeys(tabId, text);
    else if (how === 'typed') {
      if (text === '') await pressKey(tabId, 'Delete');
      else await cdp(tabId, 'Input.insertText', { text });
    }
    return { filled: target, ...(how === 'keys' ? { how: 'typed one key at a time across the boxes' } : {}) };
  },

  async 'input.type'({ tabId, target, text = '', keys = false }) {
    if (target != null) await handlers['input.click']({ tabId, target });
    if (keys) await typeKeys(tabId, text);
    else await cdp(tabId, 'Input.insertText', { text });
    return { typed: text.length };
  },

  async 'input.press'({ tabId, key }) {
    await pressKey(tabId, key);
    return { pressed: key };
  },

  async 'input.select'({ tabId, target, value }) {
    const chosen = await callOn(
      tabId,
      target,
      `function (wanted) {
        if (this.tagName !== 'SELECT') throw new Error('Element is not a <select>.');
        const opts = [...this.options];
        const opt = opts.find((o) => o.value === wanted) || opts.find((o) => o.label.trim() === wanted.trim());
        if (!opt) throw new Error('No option matches. Options: ' + opts.map((o) => JSON.stringify(o.label.trim())).join(', '));
        this.value = opt.value;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return opt.label.trim();
      }`,
      [value],
    );
    return { selected: chosen };
  },

  async 'input.scroll'({ tabId, target, dx = 0, dy = 0 }) {
    if (target != null) {
      await elementPoint(tabId, target);
      return { scrolledTo: target };
    }
    const m = await cdp(tabId, 'Page.getLayoutMetrics');
    const vv = m.cssVisualViewport;
    await cdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: vv.clientWidth / 2,
      y: vv.clientHeight / 2,
      deltaX: dx,
      deltaY: dy,
    });
    return { scrolled: { dx, dy } };
  },

  async 'debug.cdp'({ tabId, method, params = {} }) {
    // Raw calls stay inside the tab: nothing that reaches other targets, and no
    // route onto an extension page.
    if (/^(Target|Browser)\./.test(method) || method === 'Page.navigateToHistoryEntry') {
      throw new Error(`${method} is not available through \`chromectl cdp\`.`);
    }
    const strings = [];
    (function walk(v) {
      if (typeof v === 'string') strings.push(v);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    })(params);
    if (strings.some(isExtensionUrl)) throw new Error(OFF_LIMITS);
    return cdp(tabId, method, params);
  },

  async 'input.upload'({ tabId, target, files }) {
    const isInput = await callOn(tabId, target, "function () { return this.tagName === 'INPUT' && this.type === 'file'; }");
    let node;
    if (isInput) node = await resolveTarget(tabId, target);
    else {
      // A button or drop zone that opens the file picker: catch the picker instead of letting it open.
      await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
      try {
        const opened = waitForEvent(tabId, 'Page.fileChooserOpened', 5000);
        await handlers['input.click']({ tabId, target });
        const chooser = await opened;
        if (!chooser?.backendNodeId) throw new Error(`Clicking ${target} did not open a file picker. Target the <input type="file"> itself (try \`chromectl eval "document.querySelectorAll('input[type=file]').length"\`).`);
        node = { backendNodeId: chooser.backendNodeId };
      } finally {
        await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
      }
    }
    // The browser can read the files itself when it is allowed to; otherwise hand it the bytes.
    try {
      await cdp(tabId, 'DOM.setFileInputFiles', { ...node, files: files.map((f) => f.path) });
      return { uploaded: files.map((f) => f.name), how: 'native' };
    } catch {
      if (files.some((f) => f.data == null)) throw new Error('This browser cannot read local files directly, and a file was too large to send through the page.');
    }
    const objectId = await toObjectId(tabId, node, target);
    const r = await cdp(tabId, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function (files) {
        const dt = new DataTransfer();
        for (const f of files) {
          const bin = atob(f.data);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], f.name, { type: f.type }));
        }
        this.files = dt.files;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return this.files.length;
      }`,
      arguments: [{ value: files.map(({ name, type, data }) => ({ name, type, data })) }],
      returnByValue: true,
    });
    if (r.exceptionDetails) throw evalError(r.exceptionDetails);
    return { uploaded: files.map((f) => f.name), how: 'in-page' };
  },

  async 'downloads.list'({ wait = false, sinceMs = 15 * 60000, timeoutMs = 30000 }) {
    // Only recent ones: this is the user's real download history.
    const recent = async () =>
      (await chrome.downloads.search({ orderBy: ['-startTime'], limit: 10 }))
        .filter((d) => Date.now() - new Date(d.startTime).getTime() < sinceMs)
        .map((d) => ({ id: d.id, file: d.filename, state: d.state, bytes: d.bytesReceived, total: d.totalBytes, started: d.startTime, error: d.error ?? null }));
    if (!wait) return recent();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const list = await recent();
      if (list.length && list[0].state !== 'in_progress') return list;
      await sleep(300);
    }
    throw new Error(`No download finished within ${timeoutMs}ms.`);
  },

  async 'page.viewport'({ tabId, width, height, mobile = false, scale, reset = false }) {
    await ensureAttached(tabId);
    if (reset) {
      tabViewports.delete(tabId);
      await applyViewport(tabId, null);
    } else {
      const v = { width, height, mobile, scale };
      tabViewports.set(tabId, v);
      await applyViewport(tabId, v);
    }
    const size = (await evaluate(tabId, "innerWidth + 'x' + innerHeight")).value;
    return { viewport: reset ? size : `${width}x${height}`, layout: size, mobile: !reset && mobile, reset };
  },

  async 'record.mask'({ selectors = [], clear = false }, { session }) {
    const rec = recordings.get(session);
    if (!rec) throw new Error('This session is not recording.');
    rec.masks = clear ? [] : [...new Set([...rec.masks, ...selectors])];
    if (rec.tabId != null) await applyMasks(rec, rec.tabId);
    if (clear && rec.tabId != null) await evaluate(rec.tabId, "document.getElementById('__chromectl_mask')?.remove()").catch(() => {});
    return { masks: rec.masks };
  },

  async 'session.end'(_p, { session }) {
    return { closedTabs: await endSession(session) };
  },

  async 'record.start'({ tabId, fps = 12, quality = 70, maxWidth = 1920, maxHeight = 1200, masks = [] }, { session }) {
    await stopCast(session); // a restart (after a pause, or after this extension updated) replaces the old one
    recordings.set(session, { tabId: null, fps, quality, maxWidth, maxHeight, lastSent: 0, pending: null, timer: null, masks, maskScripts: new Map() });
    try {
      if (tabId != null) await startCast(session, tabId);
    } catch (e) {
      recordings.delete(session);
      throw e;
    }
    return { tabId: tabId ?? null };
  },

  async 'record.stop'(_p, { session }) {
    return { stopped: await stopCast(session) };
  },

  async 'ext.update'() {
    const r = await chrome.runtime.requestUpdateCheck();
    return { status: r.status, version: r.version ?? null, current: VERSION };
  },

  async 'debug.detach'() {
    return { detached: await detachAll() };
  },
};

// Commands that must still work while a JavaScript dialog blocks the page.
const DIALOG_SAFE = new Set(['page.dialog', 'tabs.close', 'tabs.activate', 'debug.cdp', 'page.console', 'page.network']);

// Commands that act on a tab; without an explicit one they use the session's current tab.
const NEEDS_TAB = /^(page\.|input\.|debug\.cdp$|tabs\.close$|tabs\.activate$)/;

async function handle(method, params, session = 'default') {
  const fn = handlers[method];
  if (!fn) throw new Error(`Unknown method: ${method}`);
  lastActivity = Date.now();
  sessionSeen.set(session, lastActivity);
  const cfg = await getConfig();
  const ctx = { cfg, session };
  if (!cfg.enabled && method !== 'info') {
    throw new Error(
      'PAUSED: the user paused Agent Bridge in the browser (popup toggle, or "Cancel" on the debugging banner). ' +
        'Ask them to click Resume in the extension popup. Do not retry until they have.',
    );
  }
  // A recording may start before the session has any tab; it begins with the first one opened.
  if (method === 'record.start') params.tabId ??= (await currentTabOf(session)) ?? undefined;
  if (params.tabId == null && NEEDS_TAB.test(method)) {
    params.tabId = await currentTabOf(session);
    if (params.tabId == null) {
      throw new Error('No current tab. Open one with `chromectl open <url>`, or pick one with `chromectl use <tabId>`.');
    }
  }
  if (params.tabId != null) {
    await requireTab(params.tabId, ctx, method === 'tabs.close');
    const dialog = buffers.get(params.tabId)?.dialog;
    if (dialog && !DIALOG_SAFE.has(method)) {
      throw new Error(
        `A JavaScript ${dialog.type} dialog is blocking this tab: ${JSON.stringify(dialog.message)}. ` +
          'Handle it with `chromectl dialog accept` or `chromectl dialog dismiss`.',
      );
    }
  }
  // A locator (--text / --role / --name) becomes an ordinary ref before the command runs.
  let matched;
  if (params.locator && params.tabId != null) {
    const node = await locate(params.tabId, params.locator);
    params.target = `e${node.backendDOMNodeId}`;
    matched = `${node.role.value}${node.name?.value ? ` ${quote(clean(node.name.value))}` : ''} [${params.target}]`;
  }
  // While recording: follow the session to whichever tab it acts on, and note what
  // the target is so the daemon can caption the step.
  let label;
  const rec = recordings.get(session);
  if (rec && params.tabId != null && /^(page|input)\./.test(method)) {
    if (rec.tabId !== params.tabId || !attached.has(params.tabId)) await startCast(session, params.tabId).catch(() => {});
    if (params.target != null) label = await describeTarget(params.tabId, params.target);
    else if (method === 'input.type') {
      const secret = await evaluate(params.tabId, "document.activeElement?.type === 'password'").catch(() => null);
      label = { secret: secret?.value === true };
    }
  }
  const budget = (params.timeoutMs ?? 30000) + 5000;
  let timer;
  try {
    const result = await Promise.race([
      fn(params, ctx),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${method} timed out after ${budget}ms.`)), budget);
      }),
    ]);
    if (label && result && typeof result === 'object') result.label = label;
    if (matched && result && typeof result === 'object') result.matched = matched;
    return result;
  } finally {
    clearTimeout(timer);
    lastActivity = Date.now();
  }
}
