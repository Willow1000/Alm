"""Sends one Ctrl+V to the focused X11 window, using the XTEST extension.

Standard library only. Waits for the keys of the shortcut that triggered it to
be released first, as they would otherwise combine with the Ctrl+V.
"""
import ctypes
import sys
import time

# Shift, Control, Alt, Super, AltGr. Not Caps Lock or Num Lock, which stay on.
HELD = 1 | 4 | 8 | 64 | 128

try:
    x = ctypes.CDLL("libX11.so.6")
    xtst = ctypes.CDLL("libXtst.so.6")
except OSError as err:
    sys.exit(f"missing library: {err}")

x.XOpenDisplay.restype = ctypes.c_void_p
x.XOpenDisplay.argtypes = [ctypes.c_char_p]
x.XDefaultRootWindow.restype = ctypes.c_ulong
x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x.XKeysymToKeycode.restype = ctypes.c_ubyte
x.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
x.XCloseDisplay.argtypes = [ctypes.c_void_p]
x.XQueryPointer.argtypes = [ctypes.c_void_p, ctypes.c_ulong] + [ctypes.c_void_p] * 7
xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestQueryExtension.argtypes = [ctypes.c_void_p] + [ctypes.c_void_p] * 4

display = x.XOpenDisplay(None)
if not display:
    sys.exit("cannot open the X display")
ints = [ctypes.c_int() for _ in range(4)]
if not xtst.XTestQueryExtension(display, *[ctypes.byref(i) for i in ints]):
    sys.exit("the X server has no XTEST extension")

root = x.XDefaultRootWindow(display)


def modifiers():
    r, c = ctypes.c_ulong(), ctypes.c_ulong()
    pos = [ctypes.c_int() for _ in range(4)]
    mask = ctypes.c_uint()
    x.XQueryPointer(display, root, ctypes.byref(r), ctypes.byref(c),
                    *[ctypes.byref(p) for p in pos], ctypes.byref(mask))
    return mask.value & HELD


deadline = time.time() + 3
while modifiers():
    if time.time() > deadline:
        sys.exit("let go of the shortcut keys and try again")
    time.sleep(0.02)

control = x.XKeysymToKeycode(display, 0xFFE3)
v = x.XKeysymToKeycode(display, 0x76)
if not control or not v:
    sys.exit("the keyboard layout has no Ctrl+V")
for key, down in ((control, 1), (v, 1), (v, 0), (control, 0)):
    xtst.XTestFakeKeyEvent(display, key, down, 0)
x.XSync(display, 0)
x.XCloseDisplay(display)
