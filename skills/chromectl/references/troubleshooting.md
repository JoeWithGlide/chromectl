# chromectl troubleshooting

## How the pieces fit

```
you ── chromectl (CLI) ── daemon (systemd user service, loopback :9737) ◄── WebSocket ── Agent Bridge extension ── Chrome
```

The extension is installed by Chrome policy and dials out to the daemon. The
project lives in the repository this skill came from; its README has the install
and maintenance details.

## `browser: NOT connected`

Check, in order:

1. Is the daemon up? `systemctl --user is-active chromectl`. If not:
   `systemctl --user start chromectl`, then `journalctl --user -u chromectl -n 20`.
2. Is Chrome running? `pgrep -x chrome`. If not, it has to be started **from the
   desktop**, not from your shell; see "Everything looks signed out" for why and
   how. Tell the user before starting or restarting their browser.
3. Several browsers connected, wrong one selected? `chromectl browsers`, then
   `chromectl pin <id>` for the non-headless one.

The extension reconnects by itself within about 30 seconds of the daemon coming
back.

## A command fails with `PAUSED`

Someone pressed Pause in the extension's popup, or Cancel on Chrome's debugging
banner. That is the user's stop button. Tell them and wait; you cannot resume it
yourself and should not try to work around it.

## Everything looks signed out

**Symptom:** Google, the dashboard and other unrelated sites all show sign-in
pages at once, in a profile that is normally logged in.

**Cause:** Chrome encrypts cookies with a key kept in the desktop keyring. A
Chrome started from outside the GNOME session (an SSH shell, a service, or a tool
that opened a URL while Chrome was closed) cannot reach the keyring, falls back
to a different key, and cannot read the saved logins. It is the right profile and
the extension connects normally, so nothing else looks off.

**Check:** a correctly started Chrome has `gnome-shell` as its parent:

```sh
ps -o pid,ppid,lstart,args -p "$(pgrep -o -x chrome)"
ps -o comm= -p "$(ps -o ppid= -p "$(pgrep -o -x chrome)")"     # want: gnome-shell
```

**Fix:** quit Chrome and start it from the dock. Do not sign in to the sites
instead; the logins are still there, just unreadable to this process. Restarting
the user's browser closes their windows (Chrome restores the tabs), so tell the
user first unless they have already asked for it.

Nobody sits at this machine, so use `scripts/desk.py` (next to this skill), which
looks at and clicks on the GNOME desktop through GNOME's own screen-cast and
remote-desktop services (no sudo, nothing to install):

```sh
export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus XDG_RUNTIME_DIR=/run/user/1000
pkill -TERM -x chrome                                          # graceful; tabs come back
desk=~/.agents/skills/chromectl/scripts/desk.py
/usr/bin/python3 $desk shot /tmp/desk.png                      # look first
/usr/bin/python3 $desk click X Y /tmp/after.png                # click the Chrome icon on the dock
chromectl status                                               # reconnects within seconds
```

Read the first screenshot to find the Chrome icon and pass its position in
screenshot pixels as `X Y`; the screenshot is full resolution, so if you view it
scaled down, scale the coordinates back up. Use the system Python
(`/usr/bin/python3`); it has the GNOME bindings the script needs.

## One site shows a login form

That site's session has expired, which is normal. Tell the user. If they want you
to sign in, ask for the password and any one-time code through the secure prompt,
and tell them plainly that signing in gives every agent using chromectl access to
that account.

## Screenshots are slow or time out

A normal screenshot of your background tab takes well under a second. `--full`
takes several seconds. If plain screenshots time out, check
`chromectl eval "document.visibilityState"`; anything but `visible` means the tab
is not being rendered, which is worth reporting rather than retrying around.

## A JavaScript dialog is blocking the tab

Commands fail with a message quoting the dialog. Answer it:
`chromectl dialog accept` or `chromectl dialog dismiss` (add text for a prompt).

## The page changed and my refs stopped working

Expected. Take a new `snapshot` after every action that changes the page.

## I cannot see inside an embedded frame

`snapshot` skips cross-origin iframes. Take a `screenshot`, find the point you
need in the image, and use `chromectl click --xy X Y` and `chromectl type "text"`.
