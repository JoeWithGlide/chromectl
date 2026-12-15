# chromectl

Lets coding agents drive the real Chrome profile on this machine: list tabs, open
new ones, and read, click and type in them with the profile's existing logins and
SSO sessions. Built for several agents testing at the same time, each able to
record a captioned video of what it did. An agent can also ask for an isolated
browser: a private, empty Chrome for sandbox sign-ins and two-person flows.

```
agent A ─┐
agent B ─┼─ chromectl (CLI) ── daemon (loopback) ◄── WebSocket ── Agent Bridge extension ── Chrome
agent C ─┘                                                         each agent owns its tabs
```

The extension dials out to the daemon, so Chrome needs no launch flags and nothing
listens inside the browser. It drives tabs through `chrome.debugger`, the same
DevTools protocol Playwright uses, so clicks and keystrokes are real input events.

## Layout

| Path | What it is |
| --- | --- |
| `extension/` | The Chrome extension (plain JS, no build step) |
| `server/daemon.ts` | Daemon: accepts the extension's WebSocket and the CLI's requests |
| `server/cli.ts` | The `chromectl` command |
| `server/pack.ts` | Builds the signed package and the Chrome policy file |
| `server/record.ts` | Turns a session's captured frames into a captioned video |
| `bin/deploy` | Makes this checkout the live tool (see "Developing") |
| `skills/chromectl/` | The agent skill: how to use `chromectl`, plus troubleshooting |
| `skills/chromectl/scripts/desk.py` | Screenshot and click on the GNOME desktop (used to start Chrome from the dock) |
| `skills/install.sh` | Links the skill into `~/.agents/skills` and `~/.claude/skills` |
| `dist/` | Built package, update feed and policy file (generated) |

Requires [Bun](https://bun.sh) and Chrome 125 or later; recording also needs
`ffmpeg` (set `"ffmpeg"` in `~/.config/chromectl/config.json` if the daemon cannot
find it).

## How it is installed here

Nobody sits at this machine, so the extension is force-installed by Chrome policy
instead of being loaded by hand:

```sh
bin/chromectl setup --local --mode all-tabs   # extension settings; daemon on loopback only
bin/deploy                                    # install, start the daemon, build the package
sudo install -D -m 644 ~/.local/share/chromectl/app/dist/agent-bridge-policy.json \
  /etc/opt/chrome/policies/managed/agent-bridge.json
```

Chrome notices the policy within seconds, downloads the package from the daemon
and connects. No restart, no clicks. The sudo step is needed once; after that
`bin/deploy` is all it takes.

## Developing

Agents use `chromectl` while it is being worked on, so the live tool never runs
from this repository. `bin/deploy` copies the checkout to
`~/.local/share/chromectl/app` and points everything there: the `chromectl`
command, the daemon's service, the packaged extension and the agent skill. Edit
freely; nothing changes for anyone until you deploy.

```sh
bin/deploy                    # copy, restart the daemon, update the browser's extension
bin/deploy --keep-extension   # same, but leave the extension the browser is running
```

What a deploy costs agents that are mid-task:

- The daemon restarts. Commands issued in that second or two wait and retry by
  themselves. A recording in progress is lost.
- If `"version"` in `extension/manifest.json` was raised, the extension reloads.
  Sessions keep their tabs, and a command in flight at that instant fails once.

So raise the extension version only when the extension changed, and check
`chromectl sessions` for someone recording before you deploy.

To test changes before deploying, run a second daemon on another port with its
own settings folder (`CHROMECTL_HOME=/some/dir bin/chromectl daemon`) and load
`extension/` unpacked into a throwaway Chrome.

Settings live outside both copies, in `~/.config/chromectl/`: `config.json`
(port, tokens), `extension.json` (what the packaged extension is told) and the
package signing key.

To remove everything: `sudo rm /etc/opt/chrome/policies/managed/agent-bridge.json`
(Chrome uninstalls the extension), then `systemctl --user disable --now chromectl`.

### Side effects of the policy

- It is machine-wide. Every Google Chrome started on this box installs the
  extension, including throwaway headless ones other tools launch. In a headless
  browser the extension stays dormant and never connects, unless it is an
  isolated browser the daemon itself started.
- Chrome shows "Managed by your organization" in its menu.

### Browser on another machine

Run `bin/chromectl setup` without `--local` (the daemon then also listens on the
Tailscale address; it writes `extension/config.json`), copy `extension/` to that
machine and load it unpacked from `chrome://extensions`. Uploads and isolated
browsers assume the browser is on the daemon's machine.

## Use

```sh
chromectl status
chromectl tabs
chromectl open https://app.example.com/dashboard
chromectl snapshot -i                                  # interactive elements, each with a ref
chromectl fill --role textbox --name "Name" "hello"    # name the element...
chromectl click e52                                    # ...or use a ref or a CSS selector
chromectl click --text "Save" --then-wait-text "Saved"
chromectl screenshot
chromectl console
chromectl network --failed
chromectl done                                         # close your tabs
```

`chromectl --help` lists every command; `skills/chromectl/SKILL.md` is the guide
agents read. Things worth knowing:

- An element can be named (`--text`, or `--role` with `--name`), given as a ref
  from the latest `snapshot`, or given as a CSS selector. Names are matched
  against the accessibility tree, the same one `snapshot` prints.
- `click` waits for the element to stop moving, then reports what the page did in
  the next half second: navigated, changed, opened a tab or dialog, started a
  download, or nothing. It also says when something else is on top of the target.
- `eval` awaits promises, calls a function it is given, and prints the result as
  JSON, including things like a `DOMRect` or a list of elements.
- `fill` types a code split across one-character boxes key by key;
  `type --keys` does that for any text.
- `upload` sets a file input, or catches the picker a button opens. `downloads`
  lists recent downloads with their paths.
- `screenshot --of <element>` captures one element. `viewport 1920x1080` fixes
  the page size; `--mobile` emulates a phone.
- `snapshot --filter <text>` shows only matching lines on very long pages.

## Many agents at once

- Each agent is a **session**. The CLI takes the id from `$CHROMECTL_SESSION`,
  else `$T3CODE_THREAD_ID`, else `$CLAUDE_CODE_SESSION_ID`; `-s <name>` overrides.
- A session owns the tabs it opens, plus any tabs those pages open. They are
  ordinary background tabs in the user's window, grouped under an
  `agent <id>` tab group so a person can see whose they are.
- A session's current tab is the last one it opened, or one chosen with `use`.
- A session cannot drive or close another session's tabs.
- Every driven page is told it is focused and visible, so background tabs keep
  rendering, and typing and focus handlers behave the same in all of them at once.
- `chromectl done` closes a session's tabs. Tabs of a session idle for two hours
  are closed automatically (`sessionIdleMinutes` in `~/.config/chromectl/extension.json`).

All sessions share one profile, so they share cookies and logins. Two agents
signed in as the same user see each other's server-side changes, and one agent
logging out logs everyone out.

## Isolated browsers

```sh
chromectl --isolated open https://sandbox.example.com/login
chromectl --iso invitee --fake-media open https://sandbox.example.com/invite/abc
chromectl --isolated done
```

`--isolated` (or `--iso <name>`) runs a command in a private Chrome that the
daemon starts for that session: headless, with an empty profile under
`$XDG_RUNTIME_DIR/chromectl-isolated`, deleted when the session ends it or after
two idle hours. It is for sign-ins that must not land in the real profile, for
flows with two people, and for anything needing launch flags (`--fake-media`,
`--chrome-arg <flag>`).

A headless Chrome announces itself as "HeadlessChrome", which bot checks on
sign-in pages reject, so isolated browsers are started with an ordinary user
agent. `--headful` starts one with a real window on the machine's display
instead, for sites that still refuse.

It works because the install policy puts the extension into every Chrome on the
machine. The daemon starts the browser on a page whose address carries a one-time
code; the extension, which otherwise stays dormant in headless browsers, finds
that page, connects, and presents the code, which tells the daemon whose browser
it is. At most six run at once.

## Recording

```sh
chromectl record start
chromectl open https://app.example.com/checkout
chromectl fill e41 "4 widgets"
chromectl click e52
chromectl record note "Total should now read $40"
chromectl record stop ~/checkout-test.mp4
```

- The recording follows the session's current tab. Frames come from that tab
  through the debugger, so nothing else on screen is captured and several agents
  can record at once.
- Each action is captioned ("Click button "Save"") and each click is marked with
  a dot. The dot is a temporary element added to the page; nothing else in the
  page is changed.
- Text typed into password fields is shown as dots in captions. The page itself
  is recorded as rendered, so a secret a page displays in clear text will be in
  the video. Captioned URLs drop their query string.
- The video is retimed to read well: still stretches are cut to two seconds and
  each step stays up at least 1.3 seconds. `--real-time` keeps the true timing.
- Output is H.264 `.mp4` (or `.webm` if the name ends that way), by default in
  `~/.cache/chromectl/recordings/`. Capture stops at 20,000 frames or 1.5 GB.
- `record pause` and `record resume` leave a stretch out. `record mask <selector>`
  blurs matching elements for the rest of the recording, on every page the tab
  loads, by adding one style rule to the page.
- `chromectl done` during a recording stops it and saves the video.
  `record cancel` throws it away.

## What agents may touch

- They can always list every tab's title and URL.
- `mode` in `~/.config/chromectl/extension.json` decides whether they may drive the user's own
  tabs (`all-tabs`, the setting here) or only tabs they opened
  (`agent-window`).
- Extension pages, this extension's settings included, are off limits.
- The popup has a **Pause** button. While paused every command fails until
  someone presses **Resume**; agents cannot resume themselves.
- Debugger sessions are released after five idle minutes; `chromectl detach`
  releases them immediately.

Pages agents read can contain text written to manipulate them.

## Security

- The extension presents a token before the daemon accepts it; the CLI uses a
  second token and is only accepted from loopback. Both live in
  `~/.config/chromectl/config.json` (mode 600), next to the package signing key.
- With `setup --local` the daemon listens on loopback only.
- Any process running as this user can read the CLI token and act as the user in
  the browser. That is the point, and also the risk.

## Limits

- Contents of cross-origin iframes are not in `snapshot`, and names and refs do
  not reach into them; use `screenshot` and `click --xy`.
- Uploads over about 40 MB only work when Chrome may read local files itself.
- The real profile is shared: there is no per-tab cookie isolation. Use an
  isolated browser when two identities are needed.
- A daemon restart loses recordings in progress.
- `chrome://` pages and the Chrome Web Store cannot be driven.
- `console` and `network` only record while a tab is being driven.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Sites that should be logged in show sign-in pages | Chrome was started outside the desktop session; see below |
| `browser: NOT connected` | Chrome is running; `chromectl browsers`; `journalctl --user -u chromectl` |
| Extension missing after a Chrome reinstall | The policy file still exists and the daemon is up to serve the package |
| Wrong browser is being driven | `chromectl browsers`, then `chromectl pin <id>` |
| Commands fail with `PAUSED` | Press **Resume** in the extension popup |
| `update-extension` says `throttled` | Chrome rate-limits update checks; wait a minute and retry |

### Chrome must be started from the desktop

Chrome encrypts cookies with a key held in the desktop keyring. A Chrome started
from outside the GNOME session (an SSH shell, a service, or a tool that opens a
URL while Chrome is closed) cannot reach the keyring, falls back to a different
key, and so cannot read the saved logins: every site looks signed out. It is the
same profile and the extension connects as usual, so nothing else looks wrong.

The fix is to quit Chrome and start it from the dock. With nobody at the screen,
`skills/chromectl/scripts/desk.py` does that through GNOME's own screen-cast and
remote-desktop services (no extra packages, no sudo):

```sh
export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus XDG_RUNTIME_DIR=/run/user/1000
pkill -TERM -x chrome                                  # quit Chrome; it restores its tabs next start
/usr/bin/python3 skills/chromectl/scripts/desk.py shot /tmp/desk.png           # look at the desktop
/usr/bin/python3 skills/chromectl/scripts/desk.py click 33 322 /tmp/after.png  # click the Chrome icon on the dock
```

The click position is in screenshot pixels; check it against the screenshot
first. Chrome started this way has `gnome-shell` as its parent process.
