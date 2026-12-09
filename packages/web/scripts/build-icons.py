# Draws the app icons in public/icons/ (PWA manifest + iOS home screen). Needs Pillow.
#   python scripts/build-icons.py
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "public" / "icons"
S = 1024  # drawing size; every icon is scaled down from it

BG = (17, 19, 21)
BODY = (58, 63, 66)
BODY_EDGE = (78, 84, 88)
KEY = (24, 27, 29)
SCREEN = (0, 0, 0)
GREEN = (80, 230, 120)


def draw(scale: float) -> Image.Image:
    """The device, centred, taking `scale` of the canvas height (maskable icons need a smaller one)."""
    im = Image.new("RGB", (S, S), BG)
    d = ImageDraw.Draw(im)
    h = S * scale
    w = h * 0.62
    x0, y0 = (S - w) / 2, (S - h) / 2
    d.rounded_rectangle([x0, y0, x0 + w, y0 + h], radius=w * 0.09, fill=BODY, outline=BODY_EDGE, width=int(S * 0.008))

    # Screen: a square in the top half, with a prompt and a cursor.
    m = w * 0.09
    sw = w - 2 * m
    sx, sy = x0 + m, y0 + m
    d.rounded_rectangle([sx, sy, sx + sw, sy + sw], radius=sw * 0.04, fill=SCREEN)
    t = sw * 0.075  # stroke
    px, py = sx + sw * 0.16, sy + sw * 0.22
    d.line([px, py, px + sw * 0.2, py + sw * 0.16, px, py + sw * 0.32], fill=GREEN, width=int(t), joint="curve")
    d.rectangle([px + sw * 0.3, py + sw * 0.32 - t / 2, px + sw * 0.58, py + sw * 0.32 + t / 2], fill=GREEN)

    # Keyboard: a grid of keys under the screen.
    ky = sy + sw + m * 0.9
    kh = y0 + h - m - ky
    cols, rows = 7, 4
    gap = sw * 0.035
    cw = (sw - gap * (cols - 1)) / cols
    ch = (kh - gap * (rows - 1)) / rows
    for r in range(rows):
        for c in range(cols):
            kx = sx + c * (cw + gap)
            kyy = ky + r * (ch + gap)
            d.rounded_rectangle([kx, kyy, kx + cw, kyy + ch], radius=min(cw, ch) * 0.22, fill=KEY)
    return im


def save(name: str, size: int, scale: float) -> None:
    draw(scale).resize((size, size), Image.LANCZOS).save(OUT / name, optimize=True)


OUT.mkdir(parents=True, exist_ok=True)
save("icon-192.png", 192, 0.86)
save("icon-512.png", 512, 0.86)
save("icon-maskable-512.png", 512, 0.66)  # keeps the device inside the maskable safe zone
save("apple-touch-icon.png", 180, 0.80)  # iOS rounds the corners itself
print("icons written to", OUT)
