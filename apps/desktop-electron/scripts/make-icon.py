#!/usr/bin/env python3
"""Generate the TuGPT Desktop icon: an original, simple brand mark.

Yellow rounded square (TuGPT brand yellow #F5C518) with a bold dark "T"
on a transparent background. No external assets. Rendered at 512x512;
electron-builder derives the platform icon sets from build/icon.png.
"""
from PIL import Image, ImageDraw, ImageFont

SIZE = 512
YELLOW = (245, 197, 24, 255)
DARK = (16, 16, 20, 255)

img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
d.rounded_rectangle([16, 16, SIZE - 16, SIZE - 16], radius=96, fill=YELLOW)

# Bold "T": horizontal bar + vertical stem, drawn as rectangles so the
# mark is identical on every platform (no font dependency).
bar_w, bar_h = 300, 74
stem_w, stem_h = 74, 300
cx = SIZE // 2
top = 106
d.rectangle([cx - bar_w // 2, top, cx + bar_w // 2, top + bar_h], fill=DARK)
d.rectangle([cx - stem_w // 2, top, cx + stem_w // 2, top + stem_h], fill=DARK)

img.save("assets/icon.png")
print("wrote assets/icon.png", img.size)
