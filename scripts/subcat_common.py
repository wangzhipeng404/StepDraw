#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""子分类批量产出的公共工具：胶囊茎、星星、矩形、旋转、落盘与拼图预览。"""

import json
import math
import os

from PIL import Image

from make_cute_set import (
    O, P, POLY, capsule, segs_dense_points,
    build_asset, render_preview, validate, DATA_DIR,
)


def tube(anchors, radius, per=12):
    line = O(anchors)
    return POLY(capsule(segs_dense_points(line["segs"], per_seg=per), radius))


def star(cx, cy, r_out, r_in, n=4):
    pts = []
    for i in range(n * 2):
        a = math.radians(-90 + i * 180.0 / n)
        r = r_out if i % 2 == 0 else r_in
        pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return P(pts)


def rect(x1, y1, x2, y2):
    return P([(x1, y1), (x2, y1), (x2, y2), (x1, y2)])


def rot_pts(pts, cx, cy, deg):
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return [(cx + (x - cx) * c - (y - cy) * s,
             cy + (x - cx) * s + (y - cy) * c) for x, y in pts]


def blade(cx, cy, deg, length=58, w0=11, w1=7):
    pts = [(cx + 6, cy - w0 / 2), (cx + length, cy - w1 / 2),
           (cx + length + 8, cy), (cx + length, cy + w1 / 2),
           (cx + 6, cy + w0 / 2)]
    return P(rot_pts(pts, cx, cy, deg))


def run_assets(assets, preview=False, sheet_name=None):
    base = os.path.dirname(os.path.abspath(__file__))
    previews = []
    for cfg in assets:
        drawing = build_asset(cfg)
        out_dir = os.path.join(DATA_DIR, cfg["dir"])
        os.makedirs(out_dir, exist_ok=True)

        json_path = os.path.join(out_dir, cfg["id"] + ".json")
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump(drawing, f, ensure_ascii=False, separators=(",", ":"))

        preview_img = render_preview(drawing, size=768)
        preview_img.resize((256, 256), Image.LANCZOS).save(
            os.path.join(out_dir, cfg["id"] + ".png"), "PNG", optimize=True)

        if preview:
            preview_img.save(os.path.join(base, "_preview_%s.png" % cfg["id"]), "PNG")
            render_preview(drawing, size=768, with_fills=False).save(
                os.path.join(base, "_preview_%s_line.png" % cfg["id"]), "PNG")

        previews.append((cfg["id"], preview_img))
        errs = validate(drawing)
        print("%-16s steps=%2d %s" % (
            cfg["id"], len(drawing["steps"]),
            "OK" if not errs else "ERR " + "; ".join(errs[:3])))

    if preview:
        cols, cw = 5, 300
        rows = (len(previews) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * cw, rows * cw), "white")
        for i, (_, im) in enumerate(previews):
            sheet.paste(im.convert("RGB").resize((cw, cw), Image.LANCZOS),
                        ((i % cols) * cw, (i // cols) * cw))
        sheet_path = os.path.join(base, sheet_name or "_sheet.png")
        sheet.save(sheet_path, "PNG")
        print("sheet:", sheet_path)

    return previews
