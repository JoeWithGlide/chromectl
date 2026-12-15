#!/usr/bin/python3
"""Look at / click on the GNOME desktop through Mutter's screen-cast and remote-desktop D-Bus services.
   desk.py shot OUT.png            capture the primary monitor
   desk.py click X Y OUT.png       left-click at X,Y (screenshot pixels), wait, then capture"""
import subprocess, sys, time
import gi
gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib

RD, SC, DC = 'org.gnome.Mutter.RemoteDesktop', 'org.gnome.Mutter.ScreenCast', 'org.gnome.Mutter.DisplayConfig'
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

def call(dest, path, iface, method, args=None):
    return bus.call_sync(dest, path, iface, method, args, None, Gio.DBusCallFlags.NONE, 10000, None)

def primary_connector():
    try:
        _, _, logical, _ = call(DC, '/org/gnome/Mutter/DisplayConfig', DC, 'GetCurrentState').unpack()
        for lm in logical:
            if lm[4]:
                return lm[5][0][0]
        return logical[0][5][0][0]
    except Exception:
        return ''

def start(with_input):
    rd, props = None, {}
    if with_input:
        rd = call(RD, '/org/gnome/Mutter/RemoteDesktop', RD, 'CreateSession').unpack()[0]
        sid = call(RD, rd, 'org.freedesktop.DBus.Properties', 'Get', GLib.Variant('(ss)', (RD + '.Session', 'SessionId'))).unpack()[0]
        props['remote-desktop-session-id'] = GLib.Variant('s', sid)
    sc = call(SC, '/org/gnome/Mutter/ScreenCast', SC, 'CreateSession', GLib.Variant('(a{sv})', (props,))).unpack()[0]
    stream = call(SC, sc, SC + '.Session', 'RecordMonitor',
                  GLib.Variant('(sa{sv})', (primary_connector(), {'cursor-mode': GLib.Variant('u', 1)}))).unpack()[0]
    found, loop = {}, GLib.MainLoop()
    def added(_c, _s, _p, _i, _sig, params):
        found['node'] = params.unpack()[0]
        loop.quit()
    bus.signal_subscribe(SC, SC + '.Stream', 'PipeWireStreamAdded', stream, None, Gio.DBusSignalFlags.NONE, added)
    if with_input:
        call(RD, rd, RD + '.Session', 'Start')
    else:
        call(SC, sc, SC + '.Session', 'Start')
    GLib.timeout_add_seconds(5, loop.quit)
    loop.run()
    if 'node' not in found:
        sys.exit('no PipeWire stream was offered')
    return rd, sc, stream, found['node']

def grab(node, out):
    subprocess.run(['gst-launch-1.0', '-q', 'pipewiresrc', f'path={node}', 'num-buffers=1', '!', 'videoconvert', '!',
                    'pngenc', '!', 'filesink', f'location={out}'], timeout=20, check=True)

def stop(rd, sc):
    try:
        if rd: call(RD, rd, RD + '.Session', 'Stop')
        else: call(SC, sc, SC + '.Session', 'Stop')
    except Exception:
        pass

cmd = sys.argv[1]
if cmd == 'shot':
    rd, sc, stream, node = start(False)
    grab(node, sys.argv[2]); stop(rd, sc); print('saved', sys.argv[2])
elif cmd == 'click':
    x, y, out = float(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
    rd, sc, stream, node = start(True)
    S = RD + '.Session'
    call(RD, rd, S, 'NotifyPointerMotionAbsolute', GLib.Variant('(sdd)', (stream, x, y))); time.sleep(0.3)
    call(RD, rd, S, 'NotifyPointerButton', GLib.Variant('(ib)', (272, True))); time.sleep(0.08)
    call(RD, rd, S, 'NotifyPointerButton', GLib.Variant('(ib)', (272, False)))
    time.sleep(float(sys.argv[5]) if len(sys.argv) > 5 else 3)
    grab(node, out); stop(rd, sc); print('clicked', x, y, 'saved', out)
