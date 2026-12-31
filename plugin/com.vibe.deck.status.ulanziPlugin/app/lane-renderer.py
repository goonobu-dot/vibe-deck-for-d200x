#!/usr/bin/env python3
"""Vibe Deck — lane card renderer (Phase B, resident daemon).

Protocol (line oriented, one request per line):
  stdin : {"state": "thinking", "title": "セッション名", "elapsed": 12,
           "detail": "Bash: git push", "frames": "pop"}
  stdout: <base64 PNG or GIF> on success (single line),
          {"error": "..."} JSON on bad input (single line).

The daemon NEVER exits on bad input — every request is answered.
It exits only on EOF / broken stdout (parent died).

Animated states ship as looping 2-frame GIFs (Studio type:3), static
states as PNG (Studio type:1). The caller detects the format from the
base64 prefix ("R0lGOD" = GIF, "iVBORw" = PNG).

Card design follows scripts/generate-icons.py: dark slate card, the
Phase A state palette as a top status bar, Japanese-capable fonts.
"""

from __future__ import annotations

import base64
import io
import json
import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:  # pragma: no cover — install.sh installs Pillow
    sys.stdout.write(json.dumps({"error": "pillow_not_installed"}) + "\n")
    sys.stdout.flush()
    sys.exit(1)

SIZE = 144

# --- palette (matches generate-icons.py THEMES / ANIM_THEMES) ---------------
CARD_BG = (26, 32, 44)          # dark slate card body
CARD_EDGE = (255, 255, 255, 30)
TITLE_FG = (235, 238, 245)
TITLE_FG_DIM = (150, 158, 172)
DETAIL_FG = (253, 230, 138)     # amber — approval detail
DETAIL_FG_DIM = (128, 104, 62)

# Full-card solid color per state (user request): the whole key IS the state
# color, text is knocked out on top. Idle stays white (color language) with
# dark text; every other state uses white text.
STATES = {
    "idle":        {"bar": (224, 227, 234), "bar_fg": (28, 32, 42),    "label": "IDLE"},
    "thinking":    {"bar": (37, 99, 235),   "bar_fg": (255, 255, 255), "label": "THINK"},
    "done":        {"bar": (22, 163, 74),   "bar_fg": (255, 255, 255), "label": "DONE"},
    # 未確認の完了: done のまま 90 秒超えたレーン（深緑・押下で既読）。
    "done_old":    {"bar": (16, 90, 50),    "bar_fg": (255, 255, 255), "label": "DONE"},
    "needs_input": {"bar": (245, 158, 11),  "bar_fg": (255, 255, 255), "label": "INPUT"},
    "error":       {"bar": (239, 68, 68),   "bar_fg": (255, 255, 255), "label": "ERROR"},
    "empty":       {"bar": (58, 58, 62),    "bar_fg": (190, 190, 196), "label": "READY"},
    # bridge 不達: 濃灰・タイトルは維持して表示。
    "offline":     {"bar": (45, 48, 55),    "bar_fg": (255, 255, 255), "label": "OFFLINE"},
}
# Dim variants for the 2nd animation frame (breathing / blink-off).
DIM_BAR = {
    "thinking": (16, 44, 106),
    # 長考アラート: 色相は同じ青のまま明暗差だけ強める。
    "thinking_urgent": (8, 22, 58),
    "needs_input": (128, 82, 6),
}

THINKING_FRAME_MS = 800   # half of the Phase A 1600ms breathing period
THINKING_URGENT_FRAME_MS = 350  # 長考アラート: 呼吸を速める
NEEDS_INPUT_FRAME_MS = 250  # half of the Phase A 500ms blink period
POP_FRAME_MS = 600
POP_REST_MS = 1400

MAX_TITLE_LINES = 2
MAX_DETAIL_LINES = 2
MAX_INPUT_CHARS = 200  # defensive clamp on every incoming string

FONT_PATHS = [
    Path("/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc"),
    Path("/System/Library/Fonts/Hiragino Sans GB.ttc"),
    Path("/System/Library/Fonts/Supplemental/Arial Unicode.ttf"),
]
# Latin labels/elapsed get SF Compact Rounded for the friendly look (design A).
ROUNDED_FONT = Path("/System/Library/Fonts/SFCompactRounded.ttf")

_font_cache: dict[tuple[int, bool], ImageFont.FreeTypeFont | ImageFont.ImageFont] = {}


def load_font(size: int, rounded: bool = False):
    cached = _font_cache.get((size, rounded))
    if cached is not None:
        return cached
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont | None = None
    paths = ([ROUNDED_FONT] if rounded else []) + FONT_PATHS
    for path in paths:
        if path.exists():
            try:
                font = ImageFont.truetype(str(path), size=size, index=0)
                break
            except OSError:
                continue
    if font is None:
        font = ImageFont.load_default()
    _font_cache[(size, rounded)] = font
    return font


def draw_state_glyph(draw, state: str, cx: float, cy: float, k: float, fg, soft):
    """Design-A badge glyph (ports the original cute icon set, scaled by k)."""
    if state == "thinking":
        w = max(3, int(5 * k))
        draw.ellipse((cx - 26 * k, cy - 26 * k, cx + 26 * k, cy + 26 * k), outline=soft, width=w)
        draw.ellipse((cx - 9 * k, cy - 9 * k, cx + 9 * k, cy + 9 * k), fill=fg)
        draw.ellipse((cx + 16 * k, cy - 20 * k, cx + 26 * k, cy - 10 * k), fill=fg)
    elif state == "needs_input":
        draw.rounded_rectangle(
            (cx - 30 * k, cy - 26 * k, cx + 30 * k, cy + 12 * k), radius=int(16 * k), fill=fg
        )
        draw.polygon(
            [(cx - 8 * k, cy + 10 * k), (cx + 10 * k, cy + 10 * k), (cx - 2 * k, cy + 28 * k)],
            fill=fg,
        )
        qfont = load_font(max(12, int(36 * k)), rounded=True)
        qb = draw.textbbox((0, 0), "?", font=qfont)
        draw.text(
            (cx - (qb[2] - qb[0]) / 2, cy - 18 * k - (qb[3] - qb[1]) / 2 - 2),
            "?",
            font=qfont,
            fill=soft,
        )
    elif state in ("done", "done_old"):
        pts = [(cx - 24 * k, cy), (cx - 6 * k, cy + 16 * k), (cx + 28 * k, cy - 18 * k)]
        draw.line(pts, fill=fg, width=max(5, int(9 * k)), joint="curve")
    elif state == "idle":
        draw.rounded_rectangle(
            (cx - 18 * k, cy - 16 * k, cx - 6 * k, cy + 16 * k), radius=int(4 * k), fill=fg
        )
        draw.rounded_rectangle(
            (cx + 6 * k, cy - 16 * k, cx + 18 * k, cy + 16 * k), radius=int(4 * k), fill=fg
        )
    elif state == "error":
        draw.polygon(
            [(cx, cy - 26 * k), (cx + 28 * k, cy + 20 * k), (cx - 28 * k, cy + 20 * k)], fill=fg
        )
        draw.rectangle((cx - 4 * k, cy - 10 * k, cx + 4 * k, cy + 6 * k), fill=soft)
        draw.ellipse((cx - 4 * k, cy + 9 * k, cx + 4 * k, cy + 17 * k), fill=soft)
    elif state in ("empty", "offline"):
        draw.ellipse(
            (cx - 22 * k, cy - 22 * k, cx + 22 * k, cy + 22 * k), outline=fg, width=max(3, int(4 * k))
        )
        draw.line((cx - 11 * k, cy, cx + 11 * k, cy), fill=fg, width=max(3, int(4 * k)))


def text_width(draw: ImageDraw.ImageDraw, text: str, font) -> float:
    try:
        return draw.textlength(text, font=font)
    except (AttributeError, TypeError):  # very old Pillow / bitmap font
        bbox = draw.textbbox((0, 0), text, font=font)
        return bbox[2] - bbox[0]


def wrap_text(
    draw: ImageDraw.ImageDraw, text: str, font, max_width: int, max_lines: int
) -> list[str]:
    """Greedy per-character wrap (works for CJK, no word boundaries needed)."""
    lines: list[str] = []
    current = ""
    for ch in text:
        if ch in "\r\n":
            ch = " "
        candidate = current + ch
        if text_width(draw, candidate, font) <= max_width:
            current = candidate
            continue
        lines.append(current)
        current = ch
        if len(lines) == max_lines:
            break
    if len(lines) < max_lines and current:
        lines.append(current)
    if not lines:
        return []
    # Did everything fit? If not, ellipsize the last kept line.
    consumed = sum(len(l) for l in lines)
    if consumed < len(text.replace("\r", " ").replace("\n", " ")) or len(lines) > max_lines:
        lines = lines[:max_lines]
        last = lines[-1]
        while last and text_width(draw, last + "…", font) > max_width:
            last = last[:-1]
        lines[-1] = last + "…"
    return lines[:max_lines]


def format_elapsed(minutes: int) -> str:
    if minutes < 60:
        return f"{minutes}m"
    hours, rest = divmod(minutes, 60)
    return f"{hours}h{rest:02d}m"


def draw_card(
    state: str,
    title: str,
    elapsed_min: int,
    detail: str,
    *,
    bar_override: tuple[int, int, int] | None = None,
    dim_body: bool = False,
    pop_check: bool = False,
    tool: str = "",
) -> Image.Image:
    """Render one card frame. Flattened to RGB (opaque, GIF-safe)."""
    spec = STATES[state]
    bg = bar_override or spec["bar"]
    fg = spec["bar_fg"]

    def scale(color, k):
        return tuple(max(0, min(255, int(c * k))) for c in color)

    img = Image.new("RGB", (SIZE, SIZE), (0, 0, 0))
    draw = ImageDraw.Draw(img)
    # the whole card is the state color
    draw.rounded_rectangle((0, 0, SIZE - 1, SIZE - 1), radius=22, fill=bg)

    if tool in TOOL_TAGS:
        # Mixed board: the top-right corner names the tool (a color would
        # clash with the state palette — Cursor blue vs THINK blue, etc.).
        draw_tool_tag(img, TOOL_TAGS[tool])
        draw = ImageDraw.Draw(img)
    else:
        # design A: glyph badge top-right — the cute icon set, kept small
        glyph_fg = scale(fg, 0.8) if dim_body else fg
        glyph_soft = scale(spec["bar"], 0.55) if state != "idle" else (150, 156, 170)
        draw_state_glyph(draw, state, SIZE - 30, 30, 0.55, glyph_fg, glyph_soft)

    bar_font = load_font(16, rounded=True)
    draw.text((10, 10), spec["label"], font=bar_font, fill=fg)
    elapsed_font = load_font(15, rounded=True)
    draw.text((10, 32), format_elapsed(elapsed_min), font=elapsed_font, fill=scale(fg, 0.9))

    # session title — up to 2 lines, Japanese OK, knocked out on the color
    title_font = load_font(20)
    title_fg = scale(fg, 0.75) if dim_body else fg
    y = 58
    for line in wrap_text(draw, title, title_font, SIZE - 20, MAX_TITLE_LINES):
        draw.text((10, y), line, font=title_font, fill=title_fg)
        y += 25

    # approval detail — needs_input only (dark on orange for contrast)
    if state == "needs_input" and detail:
        detail_font = load_font(14)
        detail_fg = (70, 45, 0) if not dim_body else (46, 30, 0)
        y = 108
        for line in wrap_text(draw, detail, detail_font, SIZE - 20, MAX_DETAIL_LINES):
            draw.text((10, y), line, font=detail_font, fill=detail_fg)
            y += 17

    if pop_check:
        # done-pop: oversized white check across the green body
        base = [(40, 78), (64, 100), (112, 52)]
        draw.line(base, fill=(255, 255, 255), width=13, joint="curve")

    # subtle outer edge
    edge = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    ed = ImageDraw.Draw(edge)
    ed.rounded_rectangle((1, 1, SIZE - 2, SIZE - 2), radius=21, outline=CARD_EDGE, width=2)
    return Image.alpha_composite(img.convert("RGBA"), edge).convert("RGB")



TOOL_TAGS = {"claude": "Claude", "codex": "Codex", "cursor": "Cursor", "gemini": "Gemini"}
SLATE = (26, 32, 44)
WHITE = (255, 255, 255)
SOFT = (200, 206, 218)
NIGHT_DIM = 0.42


def draw_tool_tag(img: Image.Image, text: str) -> None:
    """Dark pill with the tool name, top-right."""
    font = load_font(13, rounded=True)
    probe = ImageDraw.Draw(img)
    w = text_width(probe, text, font)
    x1, y0 = SIZE - 8, 8
    x0, y1 = x1 - w - 14, y0 + 21
    layer = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle((x0, y0, x1, y1), radius=10, fill=(0, 0, 0, 120))
    d.text((x0 + 7, y0 + 2), text, font=font, fill=(255, 255, 255, 255))
    img.paste(Image.alpha_composite(img.convert("RGBA"), layer).convert("RGB"))


def dim_image(img: Image.Image, k: float = NIGHT_DIM) -> Image.Image:
    return img.point(lambda v: int(v * k))


def card_base(bg) -> tuple[Image.Image, ImageDraw.ImageDraw]:
    img = Image.new("RGB", (SIZE, SIZE), (0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle((0, 0, SIZE - 1, SIZE - 1), radius=22, fill=bg)
    return img, draw


def fit_line(draw, text: str, font, max_width: int) -> str:
    lines = wrap_text(draw, text, font, max_width, 1)
    return lines[0] if lines else ""


def as_int(v, lo=0, hi=100000) -> int:
    try:
        n = int(v)
    except (TypeError, ValueError):
        return lo
    return max(lo, min(hi, n))


def widget_inbox(data: dict) -> Image.Image:
    count = as_int(data.get("count"), 0, 999)
    severity = clamp_str(data.get("severity"))
    bg = {
        "needs_input": (245, 158, 11),
        "error": (239, 68, 68),
        "done": (22, 163, 74),
    }.get(severity, (44, 48, 58))
    img, draw = card_base(bg)
    draw.text((10, 10), "INBOX", font=load_font(16, rounded=True), fill=WHITE)
    big = load_font(56, rounded=True)
    draw.text((10, 30), str(count), font=big, fill=WHITE)
    tool = clamp_str(data.get("tool"))
    if tool in TOOL_TAGS:
        draw_tool_tag(img, TOOL_TAGS[tool])
        draw = ImageDraw.Draw(img)
    title = clamp_str(data.get("title"))
    small = load_font(14)
    if count == 0:
        draw.text((10, 108), "all clear", font=load_font(15, rounded=True), fill=SOFT)
    else:
        for i, line in enumerate(wrap_text(draw, title, small, SIZE - 20, 2)):
            draw.text((10, 100 + i * 18), line, font=small, fill=WHITE)
    return img


PLAN_LOW = 15
TUBE_BG = (60, 66, 80)
AMBER = (245, 158, 11)


def remain_color(rem: int):
    """Colour by what is LEFT: red < 15 %, amber < 40 %, green otherwise."""
    if rem < PLAN_LOW:
        return (239, 68, 68)
    if rem < 40:
        return AMBER
    return (34, 197, 94)


def draw_tube(draw, x0: int, y0: int, w: int, h: int, rem: int, color, pace=None) -> None:
    """Vertical fuel tube filled from the bottom; `pace` = even-pace tick (0..100)."""
    r = min(4, w // 2)
    draw.rounded_rectangle((x0, y0, x0 + w, y0 + h), radius=r, fill=TUBE_BG)
    fill_h = int(round(h * max(0, min(100, rem)) / 100))
    if fill_h > 0:
        draw.rounded_rectangle((x0, y0 + h - fill_h, x0 + w, y0 + h), radius=r, fill=color)
    if isinstance(pace, int):
        ty = y0 + h - int(round(h * max(0, min(100, pace)) / 100))
        draw.rectangle((x0 - 2, ty - 1, x0 + w + 2, ty + 1), fill=WHITE)


def draw_hbar(draw, x0: int, y0: int, w: int, h: int, rem: int, color, pace=None) -> None:
    draw.rounded_rectangle((x0, y0, x0 + w, y0 + h), radius=h // 2, fill=TUBE_BG)
    fill_w = int(round(w * max(0, min(100, rem)) / 100))
    if fill_w > 0:
        draw.rounded_rectangle((x0, y0, x0 + max(h, fill_w), y0 + h), radius=h // 2, fill=color)
    if isinstance(pace, int):
        tx = x0 + int(round(w * max(0, min(100, pace)) / 100))
        draw.rectangle((tx - 1, y0 - 3, tx + 1, y0 + h + 3), fill=WHITE)


def opt_pct(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    return max(0, min(100, int(round(v))))


def fuel_summary(data: dict) -> Image.Image:
    img, draw = card_base(SLATE)
    cols = [c for c in (data.get("cols") or []) if isinstance(c, dict)][:3]
    if not cols:
        draw.text((10, 10), "PLAN", font=load_font(16, rounded=True), fill=WHITE)
        draw.text((10, 64), "読み込み中…", font=load_font(14), fill=SOFT)
        return img
    label_font = load_font(12, rounded=True)
    big_font = load_font(24, rounded=True)
    small = load_font(11)
    n = len(cols)
    cw = (SIZE - 12) // n
    for i, c in enumerate(cols):
        x0 = 6 + i * cw
        cx = x0 + cw // 2
        stale = c.get("stale") is True
        label = clamp_str(c.get("label"))[:8]
        lw = text_width(draw, label, label_font)
        draw.text((cx - lw / 2, 9), label, font=label_font, fill=SOFT)
        big = opt_pct(c.get("big"))
        btxt = "—" if big is None else str(big)
        bcol = SOFT if (big is None or stale) else remain_color(big)
        bw = text_width(draw, btxt, big_font)
        draw.text((cx - bw / 2, 23), btxt, font=big_font, fill=bcol)
        h5 = c.get("h5") if isinstance(c.get("h5"), dict) else None
        wk = c.get("week") if isinstance(c.get("week"), dict) else None
        ty, th = 56, 62
        over = c.get("over") is True
        if wk is not None:
            wrem = opt_pct(wk.get("rem")) or 0
            wcol = remain_color(wrem)
            if over and wrem >= PLAN_LOW:
                wcol = AMBER
            pace = opt_pct(wk.get("pace"))
        if h5 is not None and wk is not None:
            hrem = opt_pct(h5.get("rem")) or 0
            draw_tube(draw, cx - 12, ty, 13, th, hrem, remain_color(hrem))
            draw_tube(draw, cx + 5, ty, 7, th, wrem, wcol, pace)
        elif wk is not None:
            draw_tube(draw, cx - 6, ty, 12, th, wrem, wcol, pace)
        elif h5 is not None:
            hrem = opt_pct(h5.get("rem")) or 0
            draw_tube(draw, cx - 6, ty, 12, th, hrem, remain_color(hrem))
        short = "?" if stale else clamp_str(c.get("short"))[:6]
        sw = text_width(draw, short, small)
        draw.text((cx - sw / 2, 123), short, font=small, fill=SOFT)
    return img


def fuel_detail(data: dict) -> Image.Image:
    img, draw = card_base(SLATE)
    draw.text((10, 8), clamp_str(data.get("label"))[:10].upper(), font=load_font(15, rounded=True), fill=WHITE)
    rows = [r for r in (data.get("rows") or []) if isinstance(r, dict)][:4]
    if not rows:
        draw.text((10, 64), "データなし", font=load_font(14), fill=SOFT)
        return img
    compact = len(rows) > 2
    f_label = load_font(11 if compact else 13)
    # Compact rows carry "13%·42分" — the rounded face has no kana/kanji.
    f_pct = load_font(12) if compact else load_font(15, rounded=True)
    f_sub = load_font(11)
    y = 32
    step = 27 if compact else 52
    for r in rows:
        rem = opt_pct(r.get("rem")) or 0
        over = r.get("over") is True
        col = remain_color(rem)
        if over and rem >= PLAN_LOW:
            col = AMBER
        label = clamp_str(r.get("label"))[:16]
        right = f"{rem}%"
        rw = text_width(draw, right, f_pct)
        # Compact rows put the refill time just left of the %: "41分 13%".
        short = clamp_str(r.get("short"))[:5] if compact else ""
        sw = text_width(draw, short + " ", f_sub) if short else 0
        draw.text((10, y), fit_line(draw, label, f_label, SIZE - 24 - int(rw + sw)), font=f_label, fill=SOFT)
        if short:
            draw.text((SIZE - 10 - rw - sw, y), short, font=f_sub, fill=SOFT)
        draw.text((SIZE - 10 - rw, y - 1), right, font=f_pct, fill=col)
        by = y + (14 if compact else 19)
        bar_w = SIZE - 20
        draw_hbar(draw, 10, by, bar_w, 5 if compact else 7, rem, col, opt_pct(r.get("pace")))
        if not compact:
            runs = clamp_str(r.get("runsOut"))
            reset = clamp_str(r.get("reset"))
            if runs:
                draw.text((10, by + 11), fit_line(draw, f"尽きる {runs}", f_sub, SIZE - 20), font=f_sub, fill=AMBER)
            elif reset:
                draw.text((10, by + 11), fit_line(draw, f"回復 {reset}", f_sub, SIZE - 20), font=f_sub, fill=SOFT)
        y += step
    return img


def widget_fuel(data: dict) -> Image.Image:
    if data.get("mode") == "detail":
        return fuel_detail(data)
    return fuel_summary(data)


def widget_health(data: dict) -> Image.Image:
    total = as_int(data.get("total"), 0, 99)
    failing = data.get("failing") if isinstance(data.get("failing"), list) else []
    known = data.get("known") is True
    if not known:
        bg = (44, 48, 58)
    elif failing:
        bg = (185, 28, 28)
    else:
        bg = (21, 112, 62)
    img, draw = card_base(bg)
    draw.text((10, 10), "HEALTH", font=load_font(16, rounded=True), fill=WHITE)
    big = load_font(40, rounded=True)
    small = load_font(14)
    if not known:
        draw.text((10, 44), "…", font=big, fill=WHITE)
        return img
    if not failing:
        draw.text((10, 40), "OK", font=big, fill=WHITE)
        draw.text((10, 108), f"{total}/{total} jobs", font=load_font(15, rounded=True), fill=WHITE)
        return img
    draw.text((10, 40), f"NG {len(failing)}", font=big, fill=WHITE)
    first = failing[0] if isinstance(failing[0], dict) else {}
    name = clamp_str(first.get("name"))
    reason = clamp_str(first.get("reason"))
    draw.text((10, 92), fit_line(draw, name, small, SIZE - 20), font=small, fill=WHITE)
    draw.text((10, 112), fit_line(draw, reason, small, SIZE - 20), font=small, fill=(254, 202, 202))
    return img


WIDGETS = {"inbox": widget_inbox, "fuel": widget_fuel, "health": widget_health}


def render_widget(req: dict) -> str:
    name = clamp_str(req.get("widget"))
    fn = WIDGETS.get(name)
    if fn is None:
        raise ValueError(f"unknown widget: {name or '(empty)'}")
    data = req.get("data") if isinstance(req.get("data"), dict) else {}
    img = fn(data)
    if req.get("dim") is True:
        img = dim_image(img)
    return encode_png(img)


def maybe_dim(frames: list[Image.Image], dim: bool) -> list[Image.Image]:
    return [dim_image(f) for f in frames] if dim else frames


def blank_png() -> str:
    return encode_png(Image.new("RGB", (SIZE, SIZE), (0, 0, 0)))


def encode_png(img: Image.Image) -> str:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def encode_gif(frames: list[Image.Image], durations: list[int]) -> str:
    buf = io.BytesIO()
    frames[0].save(
        buf,
        format="GIF",
        save_all=True,
        append_images=frames[1:],
        duration=durations,
        loop=0,
        disposal=1,
    )
    return base64.b64encode(buf.getvalue()).decode("ascii")


def clamp_str(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:MAX_INPUT_CHARS]


def clamp_elapsed(value: object) -> int:
    try:
        n = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0
    return max(0, min(n, 99 * 60 + 59))


def render_request(req: dict) -> str:
    kind = clamp_str(req.get("kind"))
    if kind == "blank":
        return blank_png()
    if kind == "widget":
        return render_widget(req)
    tool = clamp_str(req.get("tool"))
    if tool not in TOOL_TAGS:
        tool = ""
    dim = req.get("dim") is True
    state = clamp_str(req.get("state"))
    if state not in STATES:
        raise ValueError(f"unknown state: {state or '(empty)'}")
    title = clamp_str(req.get("title"))
    detail = clamp_str(req.get("detail"))
    elapsed = clamp_elapsed(req.get("elapsed"))
    frames_hint = clamp_str(req.get("frames"))
    urgent = req.get("urgent") is True  # hostile / missing → False

    if state == "thinking":
        frame_ms = THINKING_URGENT_FRAME_MS if urgent else THINKING_FRAME_MS
        dim_bar = DIM_BAR["thinking_urgent"] if urgent else DIM_BAR["thinking"]
        bright = draw_card(state, title, elapsed, detail, tool=tool)
        dim_frame = draw_card(
            state, title, elapsed, detail,
            bar_override=dim_bar, dim_body=True, tool=tool,
        )
        return encode_gif(maybe_dim([bright, dim_frame], dim), [frame_ms, frame_ms])

    if state == "needs_input":
        on = draw_card(state, title, elapsed, detail, tool=tool)
        off = draw_card(
            state, title, elapsed, detail,
            bar_override=DIM_BAR["needs_input"], dim_body=True, tool=tool,
        )
        return encode_gif(maybe_dim([on, off], dim), [NEEDS_INPUT_FRAME_MS, NEEDS_INPUT_FRAME_MS])

    if state == "done" and frames_hint == "pop":
        pop = draw_card(state, title, elapsed, detail, pop_check=True, tool=tool)
        rest = draw_card(state, title, elapsed, detail, tool=tool)
        return encode_gif(maybe_dim([pop, rest], dim), [POP_FRAME_MS, POP_REST_MS])

    return encode_png(maybe_dim([draw_card(state, title, elapsed, detail, tool=tool)], dim)[0])


def respond(line: str) -> None:
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def main() -> int:
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
            if not isinstance(req, dict):
                raise ValueError("request must be a JSON object")
            respond(render_request(req))
        except BrokenPipeError:
            return 0  # parent is gone — nothing left to serve
        except Exception as exc:  # noqa: BLE001 — daemon must never die on input
            try:
                respond(json.dumps({"error": str(exc)[:200]}, ensure_ascii=False))
            except BrokenPipeError:
                return 0
            except Exception:  # noqa: BLE001 — last-resort: keep serving
                print("lane-renderer: failed to write error", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
