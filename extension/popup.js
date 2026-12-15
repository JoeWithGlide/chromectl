const $ = (id) => document.getElementById(id);
let enabled = true;
let filled = false;

async function refresh() {
  let s;
  try {
    s = await chrome.runtime.sendMessage({ type: 'status' });
  } catch {
    return;
  }
  if (!s) return;
  enabled = s.config.enabled;
  const paused = !enabled;
  $('dot').className = `dot ${paused ? 'paused' : s.state === 'connected' ? 'connected' : ''}`;
  $('state').textContent = paused
    ? 'Paused'
    : s.state === 'connected'
      ? 'Connected'
      : s.state === 'connecting'
        ? 'Connecting…'
        : 'Not connected';
  $('detail').textContent = paused
    ? 'The agent cannot do anything until you resume.'
    : s.state === 'connected'
      ? s.attached
        ? `Driving ${s.attached} tab${s.attached === 1 ? '' : 's'}.`
        : 'Idle.'
      : s.lastError;
  $('pause').textContent = paused ? 'Resume' : 'Pause';
  if (!filled) {
    filled = true;
    $('url').value = s.config.url;
    $('token').value = s.config.token;
    $('mode').value = s.config.mode;
  }
}

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    url: $('url').value.trim(),
    token: $('token').value.trim(),
    mode: $('mode').value,
  });
  await chrome.runtime.sendMessage({ type: 'reconnect' });
  refresh();
});

$('mode').addEventListener('change', () => chrome.storage.local.set({ mode: $('mode').value }));

$('pause').addEventListener('click', async () => {
  await chrome.storage.local.set({ enabled: !enabled });
  refresh();
});

refresh();
setInterval(refresh, 1000);
