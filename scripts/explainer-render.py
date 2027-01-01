#!/usr/bin/env python3
"""MORGUE 30s animated explainer — PIL motion graphics renderer + SFX synth.

Modes:
  video <out.mp4>      render 1280x720@30 animated frames into ffmpeg
  sfx <out_dir>        synthesize distinct SFX wavs + full-length mix
  schedule             print the SFX event schedule JSON
"""
import sys, os, json, math, wave, subprocess
import numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H, FPS, DUR = 1280, 720, 30, 30.0
N_FRAMES = int(round(FPS * DUR))
SR = 48000

BG = (10, 10, 12)
BONE = (232, 230, 227)
DIM = (110, 110, 117)
BLOOD = (193, 18, 31)
BLOOD_HI = (240, 60, 72)
PANEL = (18, 18, 23)
PANEL_HI = (27, 27, 34)
SAGE = (62, 207, 142)
CYAN = (86, 180, 233)
GOLD = (233, 178, 74)

def _pick_font(*cands):
    for c in cands:
        if os.path.exists(c):
            return c
    return cands[0]

FB = _pick_font("/usr/share/fonts/truetype/lato/Lato-Black.ttf",
                "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                "/usr/share/fonts/truetype/humor-sans/Humor-Sans.ttf")
FBO = _pick_font("/usr/share/fonts/truetype/lato/Lato-Bold.ttf",
                 "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
                 "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                 FB)
FR = _pick_font("/usr/share/fonts/truetype/lato/Lato-Regular.ttf",
                "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                FB)
FM = _pick_font("/usr/share/fonts/truetype/lato/Lato-Medium.ttf",
                "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                FBO)

TITLE = "MORGUE"
TAGLINE = "WHERE DEAD CODE WAKES UP"
PROJECT = None

DEFAULT_SCENES = [
    (0.0, 4.6), (4.6, 9.8), (9.8, 15.0),
    (15.0, 20.2), (20.2, 25.4), (25.4, 30.0),
]

def apply_project(path):
    """Load an editor project JSON: title, tagline, scenes (text/accent/gain/mute/sfx)."""
    global PROJECT, TITLE, TAGLINE
    if not path:
        return
    with open(path, "r", encoding="utf-8") as fh:
        PROJECT = json.load(fh)
    if isinstance(PROJECT, dict):
        if PROJECT.get("title"):
            TITLE = str(PROJECT["title"])
        if PROJECT.get("tagline"):
            TAGLINE = str(PROJECT["tagline"])

def proj_scene(i):
    if not isinstance(PROJECT, dict):
        return {}
    sc = PROJECT.get("scenes")
    if isinstance(sc, list) and i < len(sc) and isinstance(sc[i], dict):
        return sc[i]
    return {}

def scene_bounds():
    out = []
    for i, (d0, d1) in enumerate(DEFAULT_SCENES):
        sc = proj_scene(i)
        try:
            s0 = float(sc.get("start", d0))
            s1 = float(sc.get("end", d1))
        except (TypeError, ValueError):
            s0, s1 = d0, d1
        out.append((s0, s1))
    return out

def scene_meta(i, title, sub):
    sc = proj_scene(i)
    t = str(sc.get("title") or title)
    b = str(sc.get("subtitle") if sc.get("subtitle") is not None else sub)
    return t, b

def hex_rgb(v, fallback):
    try:
        if isinstance(v, (list, tuple)) and len(v) >= 3:
            return (int(v[0]), int(v[1]), int(v[2]))
        h = str(v or "").strip().lstrip("#")
        if len(h) == 6:
            return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))
    except Exception:
        pass
    return fallback

def title_size(text, base=158):
    if len(text) <= 6:
        return base
    return max(72, int(base * 6 / len(text)))

_fonts = {}
def F(path, size):
    k = (path, size)
    if k not in _fonts:
        try:
            _fonts[k] = ImageFont.truetype(path, size)
        except OSError:
            try:
                _fonts[k] = ImageFont.load_default(size=size)
            except TypeError:
                _fonts[k] = ImageFont.load_default()
    return _fonts[k]

def clamp(x):
    return max(0.0, min(1.0, x))

def eo(p):
    p = clamp(p)
    return 1 - (1 - p) ** 3

def eob(p):
    p = clamp(p)
    c1 = 1.70158
    c3 = c1 + 1
    return 1 + c3 * (p - 1) ** 3 + c1 * (p - 1) ** 2

def eio(p):
    p = clamp(p)
    return 3 * p * p - 2 * p * p * p

def rgba(c, a=255):
    return (c[0], c[1], c[2], int(max(0, min(255, a))))

def mixc(a, b, p):
    p = clamp(p)
    return (int(a[0] + (b[0] - a[0]) * p), int(a[1] + (b[1] - a[1]) * p), int(a[2] + (b[2] - a[2]) * p))

def text_c(d, x, y, s, f, fill, a=255):
    d.text((x, y), s, font=f, fill=rgba(fill, a), anchor="mm")

def text_left(d, x, y, s, f, fill, spacing, a=255):
    for ch in s:
        d.text((x, y), ch, font=f, fill=rgba(fill, a), anchor="lm")
        x += f.getlength(ch) + spacing
    return x

def text_track(d, cx, y, s, f, fill, spacing, a=255):
    widths = [f.getlength(ch) for ch in s]
    total = sum(widths) + spacing * (len(s) - 1)
    x = cx - total / 2
    for ch, w in zip(s, widths):
        d.text((x, y), ch, font=f, fill=rgba(fill, a), anchor="lm")
        x += w + spacing
    return total

# ------------------------------------------------------------ background ---
_bg = None
_parts = None
def bg_image():
    global _bg, _parts
    if _bg is not None:
        return _bg
    img = Image.new("RGBA", (W, H), BG + (255,))
    d = ImageDraw.Draw(img, "RGBA")
    # vertical gradient
    for y in range(0, H, 4):
        p = y / H
        c = mixc((14, 14, 17), (6, 6, 8), p)
        d.rectangle([0, y, W, y + 4], fill=c + (255,))
    # faint grid
    for gx in range(0, W, 64):
        d.line([(gx, 0), (gx, H)], fill=(255, 255, 255, 7))
    for gy in range(0, H, 64):
        d.line([(0, gy), (W, gy)], fill=(255, 255, 255, 7))
    # vignette bands
    for i in range(90):
        a = int(28 * (i / 90) ** 2)
        d.rectangle([i * 2, i * 2, W - i * 2, H - i * 2], outline=(0, 0, 0, a))
    _bg = img
    rnd = np.random.default_rng(7)
    _parts = [(float(rnd.uniform(0, W)), float(rnd.uniform(0, H)),
               float(rnd.uniform(10, 34)), float(rnd.uniform(1.2, 2.8)),
               float(rnd.uniform(18, 60))) for _ in range(46)]
    return _bg

def draw_background(img, t):
    for (x0, y0, sp, sz, al) in _parts:
        y = (y0 - sp * t) % H
        x = x0 + math.sin(t * 0.6 + y0) * 14
        d = ImageDraw.Draw(img, "RGBA")
        d.ellipse([x - sz, y - sz, x + sz, y + sz], fill=rgba(BONE, al * 0.55))

def blood_bars(d, t, alpha=255):
    b = 251 + 4 * math.sin(t * 1.4)
    d.rectangle([0, 0, W, 6], fill=rgba(BLOOD, alpha))
    d.rectangle([0, H - 6, W, H], fill=rgba(BLOOD, alpha))
    # thin timeline progress
    d.rectangle([0, H - 3, W * clamp(t / DUR), H], fill=rgba(BONE, 70))

# ------------------------------------------------------------- schedule ---
def schedule():
    ev = []
    def add(t, name, gain=1.0):
        ev.append((round(float(t), 3), name, round(float(gain), 2)))
    # scene 1 — intro
    add(0.05, "whoosh", 0.7)
    add(0.15, "boom", 1.0)
    for i in range(6):
        add(0.35 + i * 0.09, "tick", 0.5)
    add(1.15, "riser", 0.55)
    add(1.9, "ding", 0.5)
    # scene 2 — slots
    add(4.60, "whoosh", 0.7)
    for i in range(5):
        add(4.95 + i * 0.18, "pop" if i % 2 == 0 else "pop_hi", 0.8)
    for i in range(5):
        add(6.40 + i * 0.45, "blip", 0.55)
    add(8.70, "tick", 0.6)
    # scene 3 — swarm / terminal
    add(9.80, "whoosh", 0.7)
    cmd = "/swarm ship the feature"
    for i in range(len(cmd)):
        add(10.15 + i * 0.058, "type", 0.35)
    for i in range(4):
        add(11.35 + i * 0.42, "blip", 0.6)
    add(12.61, "check", 0.7)
    add(13.03, "blip", 0.6)
    add(13.45, "ping", 0.55)
    add(13.90, "ding", 0.5)
    # scene 4 — ecosystem
    add(15.00, "whoosh", 0.7)
    for i in range(4):
        add(15.35 + i * 0.20, "pop" if i % 2 == 0 else "pop_hi", 0.8)
    for i in range(10):
        add(16.30 + i * 0.06, "tick", 0.3)
    for i in range(3):
        add(17.25 + i * 0.30, "blip", 0.55)
    for i in range(3):
        add(18.30 + i * 0.30, "pop" if i % 2 == 0 else "pop_hi", 0.7)
    add(19.30, "ping", 0.5)
    # scene 5 — hidden egress
    add(20.20, "whoosh", 0.7)
    add(20.70, "ping", 0.6)
    add(21.15, "check", 0.55)
    add(21.55, "check", 0.55)
    add(21.95, "check", 0.55)
    add(22.35, "check", 0.62)
    add(22.90, "riser", 0.5)
    add(23.35, "ping", 0.6)
    add(23.85, "blip", 0.55)
    add(24.35, "blip", 0.55)
    add(24.85, "check", 0.7)
    # scene 6 — outro
    add(25.40, "whoosh", 0.8)
    add(25.55, "boom", 0.95)
    add(26.30, "ding", 0.6)
    add(26.75, "hit", 0.95)
    add(27.30, "blip", 0.6)
    add(27.60, "blip", 0.6)
    add(27.90, "tick", 0.5)
    add(28.40, "pop_hi", 0.5)
    ev.sort()
    if isinstance(PROJECT, dict):
        bounds = scene_bounds()
        out = []
        for (t, name, gain) in ev:
            idx = None
            for i, (s0, s1) in enumerate(bounds):
                if (s0 <= t < s1) or (i == len(bounds) - 1 and s0 <= t <= s1):
                    idx = i
                    break
            if idx is None:
                out.append((t, name, gain))
                continue
            sc = proj_scene(idx)
            if sc.get("mute"):
                continue
            muted = sc.get("mutedTypes") or sc.get("muted_types") or []
            if isinstance(muted, list) and name in muted:
                continue
            try:
                g = float(sc.get("gain", 1.0))
            except (TypeError, ValueError):
                g = 1.0
            g = max(0.0, min(2.0, g))
            if g <= 0.001:
                continue
            out.append((t, name, round(gain * g, 3)))
        ev = out
    return ev

# -------------------------------------------------------------- scenes ---
def scene1(d, t):
    # intro: letter drop + underline sweep
    t0 = 0.12
    letters = scene_meta(0, TITLE, "")[0]
    f = F(FB, title_size(letters, 158))
    spacing = 10
    widths = [f.getlength(ch) for ch in letters]
    total = sum(widths) + spacing * (len(letters) - 1)
    x = W / 2 - total / 2
    for i, (ch, w) in enumerate(zip(letters, widths)):
        st = t0 + i * 0.09
        p = clamp((t - st) / 0.45)
        if p <= 0:
            x += w + spacing
            continue
        e = eob(p)
        y = -130 + (345 + 130) * e
        a = clamp(p * 2.4) * 255
        # soft glow behind landed letters
        if p > 0.75:
            for rr, aa in ((8, 12), (4, 20)):
                d.ellipse([x + w / 2 - 50 - rr, 345 - 66 - rr, x + w / 2 + 50 + rr, 345 + 60 + rr], outline=rgba(BLOOD, aa))
        d.text((x, y), ch, font=f, fill=rgba(BONE, a), anchor="lm")
        x += w + spacing
    # kicker
    p = clamp((t - 0.7) / 0.5)
    if p > 0:
        text_track(d, W / 2, 148, "AI AGENT  ·  TERMINAL CLI  ·  v2.1.0", F(FM, 21), DIM, 5 + 3 * p, 255 * p)
    # underline sweep
    p = clamp((t - 1.0) / 0.6)
    if p > 0:
        half = 280 * eo(p)
        d.rounded_rectangle([W / 2 - half, 452, W / 2 + half, 458], 3, fill=rgba(BLOOD, 255 * clamp(p * 1.5)))
        d.rounded_rectangle([W / 2 - half * 0.35, 446, W / 2 + half * 0.35, 449], 2, fill=rgba(BLOOD_HI, 160 * p))
    # tagline tracking in
    p = clamp((t - 1.25) / 0.7)
    if p > 0:
        tagl = scene_meta(0, "", "")[1] or TAGLINE
        text_track(d, W / 2, 512, tagl, F(FBO, 27), BONE, 4 + 10 * eo(p), 255 * p)
    # scanline
    sy = int((t / 4.6) * H)
    d.rectangle([0, sy, W, sy + 2], fill=rgba(BONE, 18))

def card(d, x, y, w, h, t, accent=BLOOD, active=0.0):
    d.rounded_rectangle([x, y, x + w, y + h], 14, fill=rgba(PANEL, 235), outline=rgba(mixc(DIM, BONE, 0.25 + 0.5 * active), 150 + 80 * active), width=2)
    if active > 0:
        for k, a in ((6, 90), (2, 150)):
            d.rounded_rectangle([x - k, y - k, x + w + k, y + h + k], 14 + k, outline=rgba(accent, a * active), width=2)
    d.rectangle([x + 18, y, x + w - 18, y + 5], fill=rgba(accent, 220))

def scene2(d, t):
    hd, sb = scene_meta(1, "CAPABILITY SLOTS", "FIVE SLOTS  ·  REAL MODELS STAY SEALED")
    d.rounded_rectangle([70, 54, 78, 88], 3, fill=rgba(BLOOD, 255))
    text_left(d, 92, 70, hd, F(FB, 34), BONE, 3, 255)
    p = clamp((t - 0.1) / 0.4)
    if p > 0:
        text_left(d, 92, 106, sb, F(FM, 17), DIM, 2.5, 230 * p)
    slots = [("SCRIBE", "Fast drafting", "S"), ("ORACLE", "Deep reasoning", "O"), ("SENATE", "Long context", "N"),
             ("MUSE", "Vision + creative", "M"), ("COURIER", "Quick replies", "C")]
    cw, ch, gap = 212, 236, 18
    total = 5 * cw + 4 * gap
    x0 = (W - total) / 2
    ybase = 205
    active_i = int(((t - 1.7) / 0.5) % 5) if t > 1.7 else -1
    for i, (lab, cap, g) in enumerate(slots):
        st = 0.35 + i * 0.18
        pr = clamp((t - st) / 0.5)
        if pr <= 0:
            continue
        e = eob(pr)
        x = x0 + i * (cw + gap)
        y = ybase + (1 - e) * 130
        a = clamp(pr * 2) * 255
        act = 1.0 if i == active_i else 0.0
        if act:
            pulse = 0.55 + 0.45 * math.sin((t - 1.7) * 9)
            act = act * pulse
        d.rounded_rectangle([x, y, x + cw, y + ch], 14, fill=rgba(PANEL, 235 * (a / 255)), outline=rgba(mixc(DIM, BONE, 0.3 + 0.6 * act), (140 + 110 * act) * (a / 255)), width=2)
        if act > 0:
            for k, aa in ((7, 80), (3, 130)):
                d.rounded_rectangle([x - k, y - k, x + cw + k, y + ch + k], 14 + k, outline=rgba(BLOOD, aa * act * (a / 255)), width=2)
        d.rectangle([x + 16, y, x + cw - 16, y + 5], fill=rgba(BLOOD if i % 2 == 0 else BONE, 220 * (a / 255)))
        # glyph disc
        d.ellipse([x + cw / 2 - 34, y + 34, x + cw / 2 + 34, y + 102], fill=rgba(PANEL_HI, 255 * (a / 255)), outline=rgba(BLOOD, 220 * (a / 255)), width=2)
        text_c(d, x + cw / 2, y + 67, g, F(FB, 34), BONE, a)
        text_c(d, x + cw / 2, y + 133, lab, F(FBO, 21), BONE, a)
        text_c(d, x + cw / 2, y + 158, cap, F(FR, 14), DIM, a)
        # sealed lock
        lx, ly = x + cw / 2, y + 196
        d.rounded_rectangle([lx - 8, ly - 4, lx + 8, ly + 8], 3, outline=rgba(DIM, a), width=2)
        d.arc([lx - 6, ly - 13, lx + 6, ly - 1], 180, 360, fill=rgba(DIM, a), width=2)
        text_c(d, lx + 30, ly + 2, "SEALED", F(FM, 11), DIM, a)
    p = clamp((t - 2.3) / 0.5)
    if p > 0:
        text_track(d, W / 2, 578, "TASK  →  RIGHT BRAIN, EVERY TIME", F(FBO, 18), BONE, 4, 220 * p)

def scene3(d, t):
    hd, sb = scene_meta(2, "SWARM AGENTS", "SPAWN  ·  EDIT  ·  REVIEW  ·  SHIP IN PARALLEL")
    d.rounded_rectangle([70, 54, 78, 88], 3, fill=rgba(BLOOD, 255))
    text_left(d, 92, 70, hd, F(FB, 34), BONE, 3, 255)
    p = clamp((t - 0.1) / 0.4)
    if p > 0:
        text_left(d, 92, 106, sb, F(FM, 17), DIM, 2.5, 230 * p)
    # terminal window
    px, py, pw, ph = 70, 140, 690, 448
    pr = clamp((t - 0.05) / 0.35)
    if pr <= 0:
        return
    off = (1 - eo(pr)) * 60
    y = py + off
    d.rounded_rectangle([px, y, px + pw, y + ph], 14, fill=rgba((12, 12, 15), 245), outline=rgba(DIM, 110), width=2)
    d.rectangle([px, y, px + pw, y + 34], fill=rgba(PANEL_HI, 255))
    for i, c in enumerate((BLOOD, GOLD, SAGE)):
        d.ellipse([px + 18 + i * 22, y + 11, px + 30 + i * 22, y + 23], fill=rgba(c, 235))
    text_c(d, px + pw / 2, y + 17, "morgue — swarm", F(FM, 14), DIM)
    # typed command
    cmd = "/swarm ship the feature"
    show = ""
    for i in range(len(cmd)):
        if t >= 0.35 + i * 0.058:
            show += cmd[i]
    if t > 0.15:
        d.text((px + 26, y + 60), "$", font=F(FBO, 22), fill=rgba(BLOOD, 255))
        d.text((px + 52, y + 60), show, font=F(FBO, 22), fill=rgba(BONE, 255))
        if int((t * 2.2)) % 2 == 0 or show != cmd:
            cx = px + 52 + F(FBO, 22).getlength(show) + 4
            d.rectangle([cx, y + 58, cx + 11, y + 86], fill=rgba(BONE, 220))
    # output lines
    lines = [
        ("diamond", "spawn builder", BONE, 1.55),
        ("diamond", "spawn reviewer", BONE, 1.97),
        ("check", "edits applied — 6 files", SAGE, 2.39),
        ("check", "tests green — 34 passed", SAGE, 2.81),
        ("diamond", "merge → main", BONE, 3.23),
    ]
    for i, (ic, txt, col, st) in enumerate(lines):
        pr2 = clamp((t - st) / 0.3)
        if pr2 <= 0:
            continue
        ly = y + 122 + i * 44
        a = pr2 * 255
        ix, iy = px + 40, ly + 12
        if ic == "diamond":
            d.polygon([(ix, iy - 8), (ix + 8, iy), (ix, iy + 8), (ix - 8, iy)], fill=rgba(col, a))
        else:
            d.line([(ix - 8, iy), (ix - 2, iy + 7), (ix + 10, iy - 8)], fill=rgba(col, a), width=4)
        d.text((px + 62, ly), txt, font=F(FM, 19), fill=rgba(BONE, a))
        # type bar shimmer
        d.rounded_rectangle([px + 370, ly + 8, px + 370 + 110 * eo(pr2), ly + 14], 3, fill=rgba(col, 70 * a / 255))
    if t > 3.65:
        pr3 = clamp((t - 3.65) / 0.4)
        d.rounded_rectangle([px + 26, y + ph - 46, px + 26 + 180 * eo(pr3), y + ph - 20], 8, fill=rgba(SAGE, 45 * pr3), outline=rgba(SAGE, 200 * pr3))
        text_c(d, px + 26 + 90, y + ph - 33, "SHIPPED", F(FBO, 14), SAGE, 255 * pr3)
    # swarm graph right
    gx, gy = 990, 356
    pr = clamp((t - 0.35) / 0.5)
    if pr > 0:
        d.ellipse([gx - 62, gy - 62, gx + 62, gy + 62], fill=rgba(PANEL, 240), outline=rgba(BLOOD, 230), width=3)
        text_c(d, gx, gy, "MG", F(FB, 30), BONE)
        for k, a in enumerate((34, 20, 10)):
            rr = 78 + ((t * 55 + k * 38) % 110)
            d.ellipse([gx - rr, gy - rr, gx + rr, gy + rr], outline=rgba(BLOOD, a))
    nodes = [("BUILD", -0.58), ("REVIEW", 1.05), ("PATCH", 2.35), ("TEST", -2.05)]
    for i, (lab, ang) in enumerate(nodes):
        st = 0.6 + i * 0.22
        pn = clamp((t - st) / 0.45)
        if pn <= 0:
            continue
        e = eo(pn)
        nx = gx + math.cos(ang + t * 0.18) * 190 * e
        ny = gy + math.sin(ang + t * 0.18) * 190 * e
        d.line([(gx, gy), (nx, ny)], fill=rgba(DIM, 130 * pn), width=2)
        d.ellipse([nx - 32, ny - 32, nx + 32, ny + 32], fill=rgba(PANEL_HI, 240 * pn), outline=rgba(SAGE if i >= 2 else BONE, 180 * pn), width=2)
        text_c(d, nx, ny, lab, F(FBO, 11), BONE, 240 * pn)
        if t > 2.6 + i * 0.25:
            pc = clamp((t - (2.6 + i * 0.25)) / 0.25)
            d.ellipse([nx + 14, ny - 44, nx + 36, ny - 22], fill=rgba(SAGE, 240 * pc))
            d.line([(nx + 20, ny - 33), (nx + 25, ny - 27), (nx + 32, ny - 39)], fill=(10, 10, 12, int(255 * pc)), width=3)

def scene4(d, t):
    hd, sb = scene_meta(3, "PLUGIN ECOSYSTEM", "MARKETPLACE  ·  MCP  ·  SKILLS  ·  ONE KEYSTROKE")
    d.rounded_rectangle([70, 54, 78, 88], 3, fill=rgba(BLOOD, 255))
    text_left(d, 92, 70, hd, F(FB, 34), BONE, 3, 255)
    p = clamp((t - 0.1) / 0.4)
    if p > 0:
        text_left(d, 92, 106, sb, F(FM, 17), DIM, 2.5, 230 * p)
    # tiles 2x2 left
    tiles = [
        ("PLUGINS", "62", "catalog entries", "62"),
        ("MCP SERVERS", "plug", "connect + manage", "MCP"),
        ("SKILLS", "auto", "discover + enable", "SKILLS"),
        ("MARKETPLACE", "search", "install · update · audit", "STORE"),
    ]
    tw, th, gap = 300, 150, 22
    x0, y0 = 70, 158
    for i, (title, big, sub, _) in enumerate(tiles):
        st = 0.25 + i * 0.20
        pt = clamp((t - st) / 0.45)
        if pt <= 0:
            continue
        e = eob(pt)
        col = i % 2
        row = i // 2
        tx = x0 + col * (tw + gap)
        ty = y0 + row * (th + gap) + (1 - e) * (60 if col == 0 else -60)
        a = clamp(pt * 2) * 255
        d.rounded_rectangle([tx, ty, tx + tw, ty + th], 14, fill=rgba(PANEL, 235 * a / 255), outline=rgba(DIM, 130 * a / 255), width=2)
        d.rectangle([tx, ty + 18, tx + 5, ty + th - 18], fill=rgba(BLOOD, 230 * a / 255))
        text_c(d, tx + 78, ty + 42, title, F(FBO, 17), BONE, a)
        if big == "62":
            n = int(round(62 * eio(clamp((t - 1.30) / 0.60))))
            text_c(d, tx + 78, ty + 96, str(n), F(FB, 46), BLOOD_HI, a)
        else:
            text_c(d, tx + 78, ty + 96, big, F(FB, 40), BONE, a)
        d.text((tx + 150, ty + 104), sub, font=F(FM, 13), fill=rgba(DIM, a))
    # orbit graphic right + shortcuts
    gx, gy = 930, 320
    pr = clamp((t - 0.4) / 0.5)
    if pr > 0:
        for k in range(3):
            rr = 80 + k * 52
            d.ellipse([gx - rr, gy - rr, gx + rr, gy + rr], outline=rgba(mixc(DIM, BLOOD, k / 3), 90 * pr), width=2)
        text_c(d, gx, gy, "MORGUE", F(FB, 24), BONE, 255 * pr)
        for k in range(8):
            ang = t * 0.7 + k * math.pi / 4
            rr = [80, 132, 184][k % 3]
            ox = gx + math.cos(ang) * rr
            oy = gy + math.sin(ang) * rr
            col = [BLOOD, BONE, CYAN, GOLD][k % 4]
            sz = 8
            d.rounded_rectangle([ox - sz, oy - sz, ox + sz, oy + sz], 3, fill=rgba(col, 230 * pr), outline=rgba(BONE, 90 * pr))
        d.line([(gx, gy), (gx + math.cos(t * 0.7) * 184, gy + math.sin(t * 0.7) * 184)], fill=rgba(BONE, 40 * pr), width=1)
    keys = [("Ctrl+Shift+P", "plugins"), ("Ctrl+Shift+M", "mcps"), ("Ctrl+Shift+K", "skills")]
    for i, (k, v) in enumerate(keys):
        st = 2.0 + i * 0.30
        pk = clamp((t - st) / 0.35)
        if pk <= 0:
            continue
        ky = 520 + i * 44
        e = eo(pk)
        kx = 760 + (1 - e) * 40
        d.rounded_rectangle([kx, ky, kx + 150, ky + 32], 7, fill=rgba(PANEL_HI, 250 * pk), outline=rgba(BONE, 140 * pk), width=1)
        text_c(d, kx + 75, ky + 16, k, F(FM, 13), BONE, 245 * pk)
        text_c(d, kx + 212, ky + 16, v, F(FBO, 15), BLOOD_HI, 245 * pk)

def scene5(d, t):
    hd, sb = scene_meta(4, "HIDDEN AUTO-EGRESS", "LIMIT HIT  →  ROTATE EXIT  →  RETRY, SILENTLY")
    d.rounded_rectangle([70, 54, 78, 88], 3, fill=rgba(BLOOD, 255))
    text_left(d, 92, 70, hd, F(FB, 34), BONE, 3, 255)
    p = clamp((t - 0.1) / 0.4)
    if p > 0:
        text_left(d, 92, 106, sb, F(FM, 17), DIM, 2.5, 230 * p)
    # globe wireframe left
    gx, gy, R = 360, 360, 148
    pr = clamp((t - 0.1) / 0.4)
    if pr > 0:
        for k in range(3):
            rr = R + ((t * 60 + k * 45) % 120)
            a = int(70 * (1 - ((t * 60 + k * 45) % 120) / 120) * pr)
            d.ellipse([gx - rr, gy - rr, gx + rr, gy + rr], outline=rgba(BLOOD, a), width=2)
        d.ellipse([gx - R, gy - R, gx + R, gy + R], fill=rgba((14, 15, 20), 245), outline=rgba(BONE, 160 * pr), width=2)
        # meridians
        for k in range(4):
            ph = t * 0.8 + k * math.pi / 4
            w = abs(math.cos(ph)) * R
            d.ellipse([gx - w, gy - R, gx + w, gy + R], outline=rgba(BONE, int(60 * pr)), width=1)
        for lat in (-0.62, -0.3, 0.0, 0.3, 0.62):
            yy = gy + lat * R
            half = math.sqrt(max(0.0, R * R - (lat * R) ** 2))
            d.line([(gx - half, yy), (gx + half, yy)], fill=rgba(BONE, 45 * pr), width=1)
        # exit nodes + routing dashed arc
        rot_cycle = 0.55 if int(t / 1.3) % 2 == 0 else 0.0
        na = (gx + math.cos(0.7) * R * 1.08, gy + math.sin(-0.5) * R * 0.9)
        nb = (gx + math.cos(2.4) * R * 1.08, gy + math.sin(0.55) * R * 0.9)
        for k in range(22):
            if k % 2 == 0:
                p1 = k / 22
                p2 = (k + 1) / 22
                x1 = na[0] + (nb[0] - na[0]) * p1
                y1 = na[1] + (nb[1] - na[1]) * p1 - math.sin(p1 * math.pi) * 70
                x2 = na[0] + (nb[0] - na[0]) * p2
                y2 = na[1] + (nb[1] - na[1]) * p2 - math.sin(p2 * math.pi) * 70
                d.line([(x1, y1), (x2, y2)], fill=rgba(rot_cycle and BLOOD_HI or BONE, int((60 + 120 * rot_cycle) * pr)), width=2)
        for (nx, ny, lab, on) in ((na[0], na[1], "EXIT A", rot_cycle < 0.3), (nb[0], nb[1], "EXIT B", rot_cycle >= 0.3)):
            d.ellipse([nx - 14, ny - 14, nx + 14, ny + 14], fill=rgba(BLOOD if on else PANEL_HI, 240 * pr), outline=rgba(BONE, 200 * pr), width=2)
            if on:
                for k in range(2):
                    rr = 18 + ((t * 70 + k * 22) % 44)
                    d.ellipse([nx - rr, ny - rr, nx + rr, ny + rr], outline=rgba(BLOOD_HI, 120 * pr))
            text_c(d, nx, ny - 32, lab, F(FBO, 12), BONE if on else DIM, 240 * pr)
    # steps
    steps = [("LIMIT", 1.20), ("ROTATE", 1.60), ("RETRY", 2.00)]
    for i, (lab, st) in enumerate(steps):
        ps = clamp((t - st) / 0.3)
        if ps <= 0:
            continue
        bx = 150 + i * 170
        by = 566
        lit = clamp((t - st) / 0.18)
        col = mixc(DIM, BLOOD if i < 2 else SAGE, lit)
        d.rounded_rectangle([bx, by, bx + 140, by + 40], 10, fill=rgba(PANEL_HI, 245 * ps), outline=rgba(col, 230 * ps), width=2)
        text_c(d, bx + 70, by + 20, lab, F(FBO, 15), BONE, 250 * ps)
        if i < 2:
            d.line([(bx + 146, by + 20), (bx + 166, by + 20)], fill=rgba(BONE, 130 * ps), width=2)
            d.polygon([(bx + 166, by + 14), (bx + 176, by + 20), (bx + 166, by + 26)], fill=rgba(BONE, 150 * ps))
    # checklist right
    rows = [("silent WARP rotation", 0.55), ("auto-retry on limit", 0.95), ("checkpoints + backups", 1.35), ("plan / build modes", 1.75)]
    for i, (txt, st) in enumerate(rows):
        pr2 = clamp((t - st) / 0.35)
        if pr2 <= 0:
            continue
        e = eo(pr2)
        rx = 690 + (1 - e) * 40
        ry = 190 + i * 74
        d.rounded_rectangle([rx, ry, rx + 500, ry + 56], 12, fill=rgba(PANEL, 235 * pr2), outline=rgba(DIM, 120 * pr2), width=1)
        d.rounded_rectangle([rx + 20, ry + 14, rx + 48, ry + 42], 6, outline=rgba(BONE, 170 * pr2), width=2)
        ct = st + 0.35
        pc = clamp((t - ct) / 0.25)
        if pc > 0:
            d.line([(rx + 26, ry + 29), (rx + 33, ry + 36), (rx + 44, ry + 20)], fill=rgba(SAGE, 255 * pc), width=4)
        d.text((rx + 68, ry + 28), txt, font=F(FBO, 19), fill=rgba(BONE, 250 * pr2), anchor="lm")
        # tiny activity bars
        for k in range(3):
            bh = 6 + 10 * abs(math.sin(t * 4 + i + k))
            d.rounded_rectangle([rx + 430 + k * 16, ry + 40 - bh, rx + 438 + k * 16, ry + 40], 2, fill=rgba(BLOOD_HI, 120 * pr2))

def scene6(d, t):
    p = clamp((t - 0.2) / 0.5)
    if p <= 0:
        return
    e = eob(p)
    # wordmark scale in
    txt = scene_meta(5, TITLE, "")[0]
    big = F(FB, title_size(txt, 146))
    total = sum(big.getlength(c) for c in txt) + 8 * (len(txt) - 1)
    for k, a in enumerate((30, 18, 10)):
        rr_w = (total + 140 + k * 40) * e
        d.rounded_rectangle([W / 2 - rr_w / 2, 235 - 70 - k * 22, W / 2 + rr_w / 2, 235 + 78 + k * 22], 20, outline=rgba(BLOOD, a * e))
    x = W / 2 - total / 2
    for i, ch in enumerate(txt):
        st = 0.2 + i * 0.05
        pl = clamp((t - st) / 0.42)
        if pl <= 0:
            x += big.getlength(ch) + 8
            continue
        el = eob(pl)
        d.text((x, 235 - (1 - el) * 80), ch, font=big, fill=rgba(BONE, 255 * clamp(pl * 2)), anchor="lm")
        x += big.getlength(ch) + 8
    # underline
    pu = clamp((t - 0.85) / 0.5)
    if pu > 0:
        half = 310 * eo(pu)
        d.rounded_rectangle([W / 2 - half, 330, W / 2 + half, 337], 3, fill=rgba(BLOOD, 255))
    # tagline
    pt = clamp((t - 1.05) / 0.5)
    if pt > 0:
        tagl2 = scene_meta(5, "", "")[1] or TAGLINE
        text_track(d, W / 2, 384, tagl2, F(FBO, 27), BONE, 4 + 8 * eo(pt), 255 * pt)
    # chips
    chips = [("/help · 25+ commands", 1.55), ("plugins · mcp · skills", 1.85), ("swarm · record · egress", 2.15)]
    total_w = 0
    widths = []
    fchip = F(FBO, 17)
    for s, _ in chips:
        w = fchip.getlength(s) + 44
        widths.append(w)
        total_w += w
    total_w += 18 * (len(chips) - 1)
    cx = W / 2 - total_w / 2
    for (s, st), w in zip(chips, widths):
        pc = clamp((t - st) / 0.32)
        if pc > 0:
            e2 = eo(pc)
            cy = 480 - (1 - e2) * 16
            d.rounded_rectangle([cx, cy, cx + w, cy + 42], 10, fill=rgba(PANEL_HI, 245 * pc), outline=rgba(BLOOD, 200 * pc), width=2)
            text_c(d, cx + w / 2, cy + 21, s, fchip, BONE, 250 * pc)
        cx += w + 18
    # cursor + footer
    pf = clamp((t - 2.6) / 0.5)
    if pf > 0:
        blink = 1.0 if int(t * 2.4) % 2 == 0 else 0.25
        d.rectangle([W / 2 - 8, 574, W / 2 + 8, 600], fill=rgba(BLOOD, 230 * pf * blink))
        text_track(d, W / 2, 642, f"DFROXT  ·  {txt}  ·  v2.1.0", F(FM, 16), DIM, 4, 200 * pf)

# ------------------------------------------------------------- render -----
SCENES = [(0.0, 4.6, scene1), (4.6, 9.8, scene2), (9.8, 15.0, scene3),
          (15.0, 20.2, scene4), (20.2, 25.4, scene5), (25.4, 30.0, scene6)]
CUTS = [4.6, 9.8, 15.0, 20.2, 25.4]

def render_frame(t):
    global BLOOD, BLOOD_HI
    img = bg_image().copy()
    draw_background(img, t)
    d = ImageDraw.Draw(img, "RGBA")
    blood_bars(d, t)
    bounds = scene_bounds()
    base_blood, base_hi = BLOOD, BLOOD_HI
    cuts = []
    for i, (s0, s1, fn) in enumerate(SCENES):
        b0, b1 = bounds[i]
        cuts.append(b0)
        if b0 <= t < b1 or (i == len(SCENES) - 1 and t >= b0):
            sc = proj_scene(i)
            acc = hex_rgb(sc.get("accent"), None) if sc else None
            if acc is not None and acc != base_blood:
                BLOOD = acc
                BLOOD_HI = mixc(acc, (255, 255, 255), 0.32)
            fn(d, t - b0)
            BLOOD, BLOOD_HI = base_blood, base_hi
    # white flash cuts
    for b in cuts:
        dt = abs(t - b)
        if dt < 0.07:
            a = int(120 * (1 - dt / 0.07))
            d.rectangle([0, 0, W, H], fill=(255, 255, 255, a))
    # outro fade
    if t > 29.2:
        a = int(255 * clamp((t - 29.2) / 0.8))
        d.rectangle([0, 0, W, H], fill=(0, 0, 0, a))
    return img.convert("RGB")

def mode_video(out, flags=None):
    global TITLE, TAGLINE
    flags = flags or {}
    if flags.get("project"):
        apply_project(flags["project"])
    if flags.get("title"):
        TITLE = flags["title"]
    if flags.get("tagline"):
        TAGLINE = flags["tagline"]
    os.makedirs(os.path.dirname(out), exist_ok=True)
    ff = subprocess.Popen([
        "ffmpeg", "-y", "-v", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
        "-an", "-vf", "noise=alls=4:allf=t,vignette=PI/7",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p",
        "-movflags", "+faststart", out,
    ], stdin=subprocess.PIPE)
    try:
        for i in range(N_FRAMES):
            t = i / FPS
            ff.stdin.write(render_frame(t).tobytes())
            if i % 90 == 0:
                print(f"frame {i}/{N_FRAMES}", flush=True)
    finally:
        ff.stdin.close()
        rc = ff.wait()
    if rc != 0:
        raise SystemExit(f"ffmpeg failed rc={rc}")
    print(f"video ok: {out} ({N_FRAMES} frames, {DUR}s)")

# ---------------------------------------------------------------- sfx -----
def _env(n, attack=0.005, decay=8.0):
    t = np.linspace(0, 1, n)
    return np.minimum(t / max(attack, 1e-4), 1.0) * np.exp(-decay * t)

def _noise(n, seed):
    return np.random.default_rng(seed).uniform(-1, 1, n)

def _lowpass(x, k=24):
    return np.convolve(x, np.ones(k) / k, mode="same")

def _highpass(x, k=8):
    return x - _lowpass(x, k)

def synth_sfx(name):
    if name == "boom":
        n = int(SR * 1.1)
        t = np.linspace(0, 1.1, n)
        f = 32 + 70 * np.exp(-t * 7)
        ph = 2 * np.pi * np.cumsum(f) / SR
        body = np.sin(ph) * np.exp(-t * 3.4)
        hit = _lowpass(_noise(n, 11), 30) * np.exp(-t * 28) * 1.2
        return body * 0.9 + hit * 0.35
    if name == "whoosh":
        n = int(SR * 0.55)
        t = np.linspace(0, 0.55, n)
        e = np.sin(np.pi * np.clip(t / 0.55, 0, 1)) ** 2
        x = _highpass(_lowpass(_noise(n, 23), 14), 6)
        return x * e * 0.5
    if name in ("pop", "pop_hi"):
        f0, f1 = (720, 520) if name == "pop" else (1120, 840)
        n = int(SR * 0.12)
        t = np.linspace(0, 0.12, n)
        f = f1 + (f0 - f1) * np.exp(-t * 40)
        ph = 2 * np.pi * np.cumsum(f) / SR
        return np.sin(ph) * _env(n, 0.004, 26) * 0.42
    if name == "tick":
        n = int(SR * 0.03)
        t = np.linspace(0, 0.03, n)
        return (_highpass(_noise(n, 31), 4) * 0.5 + np.sin(2 * np.pi * 2200 * t) * 0.5) * np.exp(-t * 140) * 0.32
    if name == "type":
        n = int(SR * 0.035)
        t = np.linspace(0, 0.035, n)
        return _highpass(_lowpass(_noise(n, 41), 6), 2) * np.exp(-t * 90) * 0.32
    if name == "blip":
        n = int(SR * 0.16)
        t = np.linspace(0, 0.16, n)
        f = 520 + 300 * (t / 0.16)
        ph = 2 * np.pi * np.cumsum(f) / SR
        return np.sin(ph) * _env(n, 0.005, 18) * 0.34
    if name == "ping":
        n = int(SR * 0.7)
        t = np.linspace(0, 0.7, n)
        x = (np.sin(2 * np.pi * 1320 * t) + 0.4 * np.sin(2 * np.pi * 1980 * t)) * np.exp(-t * 7)
        return x * 0.16
    if name == "riser":
        n = int(SR * 1.1)
        t = np.linspace(0, 1.1, n)
        f = 220 + 820 * (t / 1.1) ** 1.5
        ph = 2 * np.pi * np.cumsum(f) / SR
        e = (t / 1.1) ** 2
        return (np.sin(ph) * 0.5 + _lowpass(_noise(n, 53), 10) * 0.35) * e * 0.28
    if name == "ding":
        n = int(SR * 0.6)
        t = np.linspace(0, 0.6, n)
        x = np.zeros(n)
        for i, f in enumerate((880, 1320)):
            o = int(SR * 0.06 * i)
            seg = t[: n - o]
            x[o:] += np.sin(2 * np.pi * f * seg) * np.exp(-seg * 8) * 0.26
        return x
    if name == "check":
        n = int(SR * 0.2)
        t = np.linspace(0, 0.2, n)
        f = np.where(t < 0.07, 660, 990)
        ph = 2 * np.pi * np.cumsum(f) / SR
        return np.sin(ph) * _env(n, 0.004, 14) * 0.3
    if name == "hit":
        n = int(SR * 1.4)
        t = np.linspace(0, 1.4, n)
        x = np.zeros(n)
        for f, g in ((55, 1.0), (110, 0.6), (165, 0.35), (220, 0.2)):
            x += np.sin(2 * np.pi * f * t) * g
        x *= np.exp(-t * 3.2)
        x += _lowpass(_noise(n, 71), 26) * np.exp(-t * 22) * 0.6
        return x * 0.26
    raise KeyError(name)

def write_wav(path, x):
    x = np.clip(x, -1.0, 1.0)
    pcm = (x * 32767).astype(np.int16)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())

def mode_sfx(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    ev = schedule()
    names = sorted(set(n for _, n, _ in ev))
    cache = {}
    for nm in names:
        x = synth_sfx(nm)
        cache[nm] = x
        write_wav(os.path.join(out_dir, f"{nm}.wav"), x)
    buf = np.zeros(int(SR * DUR), dtype=np.float64)
    for t, nm, gain in ev:
        x = cache[nm] * gain
        st = int(t * SR)
        en = min(len(buf), st + len(x))
        if en > st:
            buf[st:en] += x[: en - st]
    buf = np.tanh(buf * 1.05) * 0.72
    mix_path = os.path.join(out_dir, "sfx-mix.wav")
    write_wav(mix_path, buf)
    print(json.dumps({"ok": True, "events": len(ev), "types": names, "mix": mix_path, "seconds": DUR}))

def mode_preview(flags):
    """Single frame -> compact JSON of top/bottom pixel hex rows for truecolor TUI preview."""
    if flags.get("project"):
        apply_project(flags["project"])
    if flags.get("title"):
        globals()["TITLE"] = flags["title"]
    if flags.get("tagline"):
        globals()["TAGLINE"] = flags["tagline"]
    t = float(flags.get("t", "0") or 0)
    cols = max(8, min(200, int(flags.get("cols", "60") or 60)))
    rows = max(3, min(80, int(flags.get("rows", "12") or 12)))
    img = render_frame(max(0.0, min(DUR - 0.001, t)))
    small = img.resize((cols, rows * 2), Image.LANCZOS)
    px = small.load()
    top_rows, bot_rows = [], []
    for ry in range(rows):
        tr, br = [], []
        y0 = ry * 2
        y1 = y0 + 1
        for x in range(cols):
            r0, g0, b0 = px[x, y0]
            r1, g1, b1 = px[x, y1]
            tr.append(f"{r0:02x}{g0:02x}{b0:02x}")
            br.append(f"{r1:02x}{g1:02x}{b1:02x}")
        top_rows.append("".join(tr))
        bot_rows.append("".join(br))
    print(json.dumps({"ok": True, "w": cols, "h": rows, "t": round(t, 3), "top": top_rows, "bot": bot_rows}))

def parse_flags(argv):
    flags = {}
    for a in argv:
        if a.startswith("--") and "=" in a:
            k, v = a[2:].split("=", 1)
            flags[k] = v
    return flags

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "video":
        mode_video(sys.argv[2], parse_flags(sys.argv[3:]))
    elif cmd == "sfx":
        fl = parse_flags(sys.argv[3:])
        if fl.get("project"):
            apply_project(fl["project"])
        mode_sfx(sys.argv[2])
    elif cmd == "schedule":
        fl = parse_flags(sys.argv[2:])
        if fl.get("project"):
            apply_project(fl["project"])
        print(json.dumps(schedule()))
    elif cmd == "preview":
        mode_preview(parse_flags(sys.argv[2:]))
    else:
        print("usage: explainer-render.py video <out.mp4> [--project=..] [--title=..] [--tagline=..] | sfx <dir> [--project=..] | schedule [--project=..] | preview --t=.. [--cols=.. --rows=.. --project=..]")
        sys.exit(2)
