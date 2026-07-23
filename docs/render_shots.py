#!/usr/bin/env python3
"""Render faithful omp-throughput panel PNGs for the README.

Uses omp's real theme colors (sampled from a live omp session):
  accent #00B4FF, dim #6B7280, success #00FF88, bg #0F1216, text #E8ECF4.
DejaVu Sans Mono carries the block / braille glyphs the panel uses.
"""
from PIL import Image, ImageDraw, ImageFont
import os

# --- palette (sampled from omp titanium-dark truecolor escapes) ---
BG    = (15, 18, 22)
ACCENT= (0, 180, 255)
DIM   = (107, 114, 128)
OK    = (0, 255, 136)
WARN  = (229, 192, 123)
ERR   = (255, 83, 112)
TEXT  = (232, 236, 244)
SEC   = (156, 163, 176)

FONT_PATH = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
OUT = os.path.expanduser("~/git/omp-throughput/docs/img")
PX = 2          # supersample factor for crisp output
PAD = 14        # px padding around the panel
FH = 17         # font height (at size below)
FS = 15         # font size

font = ImageFont.truetype(FONT_PATH, FS * PX)
cw = font.getlength("M")     # monospace cell width
ch = FH * PX                 # cell height (line advance)

def speed_col(v):
    return OK if v >= 50 else WARN if v >= 20 else ERR

def gauge(value, scale):
    """▕██████·▏ style gauge, width 9 inner cells."""
    filled = round(max(0, min(1, value / scale)) * 9) if scale > 0 else 0
    segs = [("▕", DIM)]
    segs.append(("█" * filled, speed_col(value)))
    segs.append(("·" * (9 - filled), DIM))
    segs.append(("▏", DIM))
    return segs

def spark(values):
    """Render a 12-wide sparkline; green blocks scaled to the series min/max."""
    bars = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"]
    lo, hi = min(values), max(values)
    out = []
    leading = 12 - len(values)
    if leading > 0:
        out.append(("·" * leading, DIM))
    for v in values:
        lvl = 4 if hi - lo < 1e-6 else min(7, max(0, round((v - lo) / (hi - lo) * 7)))
        out.append((bars[lvl], speed_col(v)))
    return out

def row(segs):
    """A line is a list of (text, color) segments."""
    return segs

# ---- column geometry (matches the live panel) ----
NAMEW, BADGEW, MODEW = 20, 8, 20

def pad(s, w):
    return s[:w].ljust(w)

def badge(name, color):
    return [(pad(name, BADGEW), color)]

def blank_badge():
    return [(" " * BADGEW, DIM)]

def header_idle():
    return row([(" Throughput", ACCENT), (" · ", DIM), ("0 active", TEXT), (" · ", DIM),
                ("0 streaming", TEXT), (" · ", DIM), ("0.0 ", ERR), ("tps total", DIM),
                (" · ", DIM), ("0 ", DIM), ("tok", DIM)])

def header_live(active, streaming, total_tps, total_tok, hist=None):
    segs = [(" Throughput", ACCENT), (" ", DIM)]
    if hist:
        segs += spark(hist)
        segs += [(" ", DIM), (f"{hist[-1]} ", speed_col(hist[-1])), ("tps", DIM), (" · ", DIM),
                 ("μ ", DIM), (f"{round(sum(hist)/len(hist))} ", speed_col(sum(hist)/len(hist))),
                 ("· ", DIM), ("p95 ", DIM), (f"{round(max(hist)*1.05)}", speed_col(max(hist))),
                 (" · ", DIM)]
    else:
        segs += [("· ", DIM)]
    segs += [(f"{active} active", TEXT), (" · ", DIM), (f"{streaming} streaming", TEXT), (" · ", DIM),
             (f"{total_tps} ", speed_col(total_tps)), ("tps total", DIM), (" · ", DIM),
             (f"{total_tok} ", DIM), ("tok", DIM)]
    return row(segs)

def wrow(icon, icon_col, name, name_col, badg, badg_col, model, gauge_segs, rate, tok, phase_label=None):
    segs = [(" ", DIM), (icon, icon_col), (" ", DIM), (pad(name, NAMEW), name_col), ("  ", DIM)]
    segs += badge(badg, badg_col) if badg else blank_badge()
    segs += [("  ", DIM), (pad(model, MODEW), DIM), ("  ", DIM)]
    if gauge_segs:
        segs += gauge_segs
    if phase_label == "done":
        segs += [("done", DIM), (" · ", DIM), (f"{rate} tps", DIM), (" · ", DIM), (f"{tok} tok", DIM)]
    elif phase_label == "waiting":
        segs += [("waiting", DIM), (" · ", DIM), (f"last {rate} tps", DIM), (" · ", DIM), (f"{tok} tok", DIM)]
    else:
        segs += [(" ", DIM), (f"{rate} tps", speed_col(rate)), (" · ", DIM), (f"{tok} tok", DIM)]
    return row(segs)

MODEL = "zai/glm-5.2:max"

_ASC, _DESC = font.getmetrics()
_EM_H = _ASC + _DESC

def _draw_braille(d, x, y, code, col):
    """Draw a braille pattern (U+2800..U+28FF) as a 2x4 dot grid."""
    cols = [x + 0.27 * cw, x + 0.62 * cw]
    rows = [y + _EM_H * 0.16, y + _EM_H * 0.40, y + _EM_H * 0.64, y + _EM_H * 0.88]
    pos = {1: (0, 0), 2: (0, 1), 3: (0, 2), 4: (1, 0), 5: (1, 1), 6: (1, 2), 7: (0, 3), 8: (1, 3)}
    bits = code - 0x2800
    r = max(1.0, 0.15 * cw)
    for i in range(8):
        if bits & (1 << i):
            ci, ri = pos[i + 1]
            cx, cy = cols[ci], rows[ri]
            d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=col)

def _draw_cell(d, x, y, ch_, col):
    """Render one cell: braille as dots, block bars as rects, everything else via font."""
    o = ord(ch_)
    if 0x2800 <= o <= 0x28FF:
        _draw_braille(d, x, y, o, col)
    elif 0x2581 <= o <= 0x2588:          # lower blocks ▁..█
        eighths = o - 0x2580            # 1..8
        h = _EM_H * eighths / 8
        d.rectangle([x, y + _EM_H - h, x + cw, y + _EM_H], fill=col)
    else:
        d.text((x, y), ch_, font=font, fill=col)

def render(name, lines):
    width = int(max(sum(len(t) for t, _ in ln) for ln in lines) * cw) + PAD * 2 * PX
    height = len(lines) * ch + PAD * 2 * PX
    img = Image.new("RGB", (width, height), BG)
    d = ImageDraw.Draw(img)
    y = PAD * PX
    for ln in lines:
        x = PAD * PX
        for text, col in ln:
            for ch_ in text:
                _draw_cell(d, x, y, ch_, col)
                x += cw
        y += ch
    # downscale for anti-aliasing
    img = img.resize((width // PX, height // PX), Image.LANCZOS)
    path = os.path.join(OUT, name)
    img.save(path)
    print("wrote", path, img.size)

# 1) idle
render("throughput-idle.png", [header_idle()])

# 2) main streaming
render("throughput-main.png", [
    header_live(active=1, streaming=1, total_tps=76, total_tok=502),
    wrow("⠋", ACCENT, "main", ACCENT, None, DIM, MODEL, gauge(76, 80), 76, "502"),
])

# 3) subagents running (header has history; mixed worker states)
render("throughput-subagents.png", [
    header_live(active=3, streaming=2, total_tps=90, total_tok="1.7k", hist=[88, 72, 95, 60, 80, 70, 92, 65, 85, 75, 90, 77]),
    wrow("⠴", ACCENT, "IndexPools", ACCENT, "task", DIM, MODEL, gauge(42, 90), 42, "780"),
    wrow("⠸", ACCENT, "AuditEvents", TEXT, "scout", ACCENT, MODEL, gauge(31, 90), 31, "410"),
    wrow("✓", OK, "RenderPreview", DIM, "design", WARN, MODEL, None, 51, "492", phase_label="done"),
])

# 4) pi (vanilla) — main only, no subagent rows / badges
render("throughput-pi.png", [
    header_live(active=1, streaming=1, total_tps=68, total_tok="1.1k", hist=[95, 60, 80, 72, 88, 65, 90, 70, 82, 68]),
    wrow("⠙", ACCENT, "main", ACCENT, None, DIM, MODEL, gauge(68, 95), 68, "1.1k"),
])
