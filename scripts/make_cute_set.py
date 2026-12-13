#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
批量生成三幅画画教程（先线稿、后上色）：
    ai/Penguin.json             小企鹅
    ai/Cactus_pot.json          仙人掌
    ai/Hot_air_balloon.json     热气球

与草莓小熊/向日葵同一套数据约定：
    - 线稿：width>0 的笔画，points（生长动画）+ d（真曲线）+ length
    - 填色：width=0、type='fill' 的封闭多边形，被线条穿过的区域用
      evenodd 多子路径挖洞（洞互不重叠）

用法：
    python make_cute_set.py            # 生成三套 JSON + PNG
    python make_cute_set.py --preview  # 额外输出 768px 预览到脚本目录
"""

import json
import math
import os

from PIL import Image, ImageDraw, ImageChops

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "web", "public", "data")
VIEWBOX = [0, 0, 256, 256]

LINE_COLOR = "#333333"
K = 0.5522847498307936


# ==================== 几何工具 ====================

def _dist(a, b):
    return math.hypot(b[0] - a[0], b[1] - a[1])


def ellipse_segs(cx, cy, rx, ry, rot_deg=0.0):
    rot = math.radians(rot_deg)
    cos_r, sin_r = math.cos(rot), math.sin(rot)

    def tf(x, y):
        return (cx + x * cos_r - y * sin_r, cy + x * sin_r + y * cos_r)

    pts = [tf(rx, 0), tf(0, ry), tf(-rx, 0), tf(0, -ry)]
    ctrl = [
        (tf(rx, ry * K), tf(rx * K, ry)),
        (tf(-rx * K, ry), tf(-rx, ry * K)),
        (tf(-rx, -ry * K), tf(-rx * K, -ry)),
        (tf(rx * K, -ry), tf(rx, -ry * K)),
    ]
    return [(pts[i], ctrl[i][0], ctrl[i][1], pts[(i + 1) % 4]) for i in range(4)]


def catmull_closed(anchors, tension=1.0):
    pts = [(float(x), float(y)) for x, y in anchors]
    n = len(pts)
    segs = []
    for i in range(n):
        p0 = pts[(i - 1) % n]
        p1 = pts[i]
        p2 = pts[(i + 1) % n]
        p3 = pts[(i + 2) % n]
        c1 = (p1[0] + (p2[0] - p0[0]) / (6.0 / tension),
              p1[1] + (p2[1] - p0[1]) / (6.0 / tension))
        c2 = (p2[0] - (p3[0] - p1[0]) / (6.0 / tension),
              p2[1] - (p3[1] - p1[1]) / (6.0 / tension))
        segs.append((p1, c1, c2, p2))
    return segs


def catmull_open(anchors, tension=1.0):
    pts = [(float(x), float(y)) for x, y in anchors]
    ext = [pts[0]] + pts + [pts[-1]]
    segs = []
    for i in range(1, len(ext) - 2):
        p0, p1, p2, p3 = ext[i - 1], ext[i], ext[i + 1], ext[i + 2]
        c1 = (p1[0] + (p2[0] - p0[0]) / (6.0 / tension),
              p1[1] + (p2[1] - p0[1]) / (6.0 / tension))
        c2 = (p2[0] - (p3[0] - p1[0]) / (6.0 / tension),
              p2[1] - (p3[1] - p1[1]) / (6.0 / tension))
        segs.append((p1, c1, c2, p2))
    return segs


def polygon_segs(points):
    pts = [(float(x), float(y)) for x, y in points]
    return [(pts[i], pts[i], pts[i + 1], pts[i + 1]) for i in range(len(pts) - 1)]


def cubic_point(p0, c1, c2, p1, t):
    mt = 1 - t
    x = (mt ** 3) * p0[0] + 3 * (mt ** 2) * t * c1[0] + 3 * mt * (t ** 2) * c2[0] + (t ** 3) * p1[0]
    y = (mt ** 3) * p0[1] + 3 * (mt ** 2) * t * c1[1] + 3 * mt * (t ** 2) * c2[1] + (t ** 3) * p1[1]
    return (x, y)


def segs_dense_points(segs, per_seg=48):
    out = []
    for (p0, c1, c2, p1) in segs:
        for i in range(per_seg):
            out.append(cubic_point(p0, c1, c2, p1, i / per_seg))
    out.append(segs[-1][3])
    return out


def segs_length(segs):
    pts = segs_dense_points(segs, per_seg=24)
    return sum(_dist(pts[i - 1], pts[i]) for i in range(1, len(pts)))


def resample_polyline(pts, spacing, closed):
    if closed and (pts[0] != pts[-1]):
        pts = pts + [pts[0]]
    acc = 0.0
    out = [pts[0]]
    for i in range(1, len(pts)):
        seg = _dist(pts[i - 1], pts[i])
        if seg == 0:
            continue
        start = acc
        acc += seg
        t = math.ceil(start / spacing) if start > 0 else 1
        while t * spacing < acc:
            r = (t * spacing - start) / seg
            out.append((pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * r,
                        pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * r))
            t += 1
    if closed:
        out.append(out[0])
    else:
        if out[-1] != pts[-1]:
            out.append(pts[-1])
    return out


def segs_to_points(segs, closed, spacing=1.4):
    return resample_polyline(segs_dense_points(segs, per_seg=24), spacing, closed)


def fmt(v):
    s = ("%.2f" % v).rstrip("0").rstrip(".")
    return s if s not in ("", "-0") else "0"


def segs_to_d(segs, closed):
    parts = ["M %s %s" % (fmt(segs[0][0][0]), fmt(segs[0][0][1]))]
    for (_, c1, c2, p1) in segs:
        parts.append("C %s %s %s %s %s %s" % (
            fmt(c1[0]), fmt(c1[1]), fmt(c2[0]), fmt(c2[1]), fmt(p1[0]), fmt(p1[1])))
    if closed:
        parts.append("Z")
    return " ".join(parts)


def poly_to_d(pts, closed=True):
    parts = ["M %s %s" % (fmt(pts[0][0]), fmt(pts[0][1]))]
    for p in pts[1:]:
        parts.append("L %s %s" % (fmt(p[0]), fmt(p[1])))
    if closed:
        parts.append("Z")
    return " ".join(parts)


def poly_area(pts):
    s = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return s / 2.0


def offset_poly(pts, dist):
    if dist == 0:
        return list(pts)
    n = len(pts)
    cands = []
    for sign in (1.0, -1.0):
        out = []
        for i in range(n):
            px, py = pts[(i - 1) % n]
            nx, ny = pts[(i + 1) % n]
            tx, ty = nx - px, ny - py
            length = math.hypot(tx, ty) or 1.0
            out.append((pts[i][0] + (-ty / length) * dist * sign,
                        pts[i][1] + (tx / length) * dist * sign))
        cands.append(out)
    a0 = abs(poly_area(pts))
    want = a0 + 1 if dist > 0 else a0 - 1
    return min(cands, key=lambda c: abs(abs(poly_area(c)) - want))


def capsule(stroke_pts, margin):
    n = len(stroke_pts)
    left, right = [], []
    for i in range(n):
        px, py = stroke_pts[max(i - 1, 0)]
        nx, ny = stroke_pts[min(i + 1, n - 1)]
        tx, ty = nx - px, ny - py
        length = math.hypot(tx, ty) or 1.0
        ux, uy = -ty / length, tx / length
        left.append((stroke_pts[i][0] + ux * margin, stroke_pts[i][1] + uy * margin))
        right.append((stroke_pts[i][0] - ux * margin, stroke_pts[i][1] - uy * margin))
    return left + right[::-1]


def round2(v):
    return round(float(v), 2)


def pts_json(pts):
    return [[round2(x), round2(y)] for x, y in pts]


# ==================== 形状构造小工具 ====================

def C(cx, cy, r):
    return dict(segs=ellipse_segs(cx, cy, r, r), closed=True)


def E(cx, cy, rx, ry, rot=0.0):
    return dict(segs=ellipse_segs(cx, cy, rx, ry, rot), closed=True)


def B(anchors):
    return dict(segs=catmull_closed(anchors), closed=True)


def O(anchors):
    return dict(segs=catmull_open(anchors), closed=False)


def P(points):
    return dict(segs=polygon_segs(points), closed=True)


def POLY(dense_pts):
    pts = list(dense_pts)
    if pts[0] != pts[-1]:
        pts.append(pts[0])
    return dict(segs=polygon_segs(pts), closed=True)


# ==================== 通用构建 ====================

def build_asset(cfg):
    shapes = cfg["shapes"]
    line_w = cfg["line_w"]
    steps = []
    step_id = 1

    for tip, names in cfg["line_steps"]:
        strokes = []
        for name in names:
            shp = shapes[name]
            strokes.append({
                "width": line_w[name],
                "color": LINE_COLOR,
                "fill": "none",
                "points": pts_json(segs_to_points(shp["segs"], shp["closed"], spacing=1.4)),
                "d": segs_to_d(shp["segs"], shp["closed"]),
                "length": round2(segs_length(shp["segs"])),
            })
        steps.append({"id": step_id, "tip": tip, "strokes": strokes})
        step_id += 1

    for tip, fills in cfg["fill_steps"]:
        strokes = []
        for spec in fills:
            name, color, opacity, hole_names = spec[:4]
            inset_override = spec[4] if len(spec) > 4 else None
            shp = shapes[name]
            w = line_w.get(name, 0.0)

            outer_pts = segs_dense_points(shp["segs"], per_seg=24)
            if shp["closed"] and outer_pts[0] != outer_pts[-1]:
                outer_pts.append(outer_pts[0])
            outer = resample_polyline(outer_pts, 1.2, closed=True)[:-1]
            inset = inset_override if inset_override is not None else (w / 2.0 + 0.05 if w > 0 else 0.0)
            outer_fill = offset_poly(outer, -inset) if inset > 0 else outer

            d_parts = [poly_to_d(outer_fill, closed=True)]
            fill_rule = "nonzero"
            for hole in hole_names:
                hshp = shapes[hole]
                hline_w = line_w.get(hole, 0.0)
                margin = hline_w / 2.0 + 0.15
                if not hshp["closed"]:
                    hpts = resample_polyline(segs_dense_points(hshp["segs"], per_seg=16),
                                             1.0, closed=False)
                    hole_poly = capsule(hpts, margin + 0.1)
                else:
                    hpts = segs_dense_points(hshp["segs"], per_seg=24)
                    hpts.append(hpts[0])
                    hole_poly = resample_polyline(hpts, 1.2, closed=True)[:-1]
                    hole_poly = offset_poly(hole_poly, margin)
                d_parts.append(poly_to_d(hole_poly, closed=True))
                fill_rule = "evenodd"

            strokes.append({
                "width": 0,
                "color": "none",
                "fill": color,
                "type": "fill",
                "fillRule": fill_rule,
                "points": pts_json(outer_fill + [outer_fill[0]]),
                "d": " ".join(d_parts),
                "length": round2(segs_length(shp["segs"])),
                "opacity": opacity,
            })
        steps.append({"id": step_id, "tip": tip, "strokes": strokes})
        step_id += 1

    return {
        "id": cfg["id"],
        "name": cfg["name"],
        "tags": cfg["tags"],
        "difficulty": cfg.get("difficulty", 2),
        "viewBox": VIEWBOX,
        "thumbnail": "%s/%s.png" % (cfg["dir"], cfg["id"]),
        "steps": steps,
    }


# ==================== 预览渲染 ====================

def _hex_rgba(color, alpha=1.0):
    c = color.lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    return (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16), int(round(alpha * 255)))


def _parse_poly_subpaths(d):
    import re
    subs = []
    for chunk in d.split("Z"):
        chunk = chunk.strip()
        if not chunk:
            continue
        nums = re.findall(r"-?\d+(?:\.\d+)?", chunk)
        poly = [(float(nums[i]), float(nums[i + 1])) for i in range(0, len(nums) - 1, 2)]
        if len(poly) >= 3:
            subs.append(poly)
    return subs


def render_preview(drawing, size=768, with_fills=True):
    scale = size / float(VIEWBOX[2])
    img = Image.new("RGBA", (size, size), (255, 255, 255, 255))
    draw = ImageDraw.Draw(img)

    for step in drawing["steps"]:
        for st in step["strokes"]:
            if st.get("width", 0) <= 0 or st.get("fill") not in (None, "none"):
                continue
            pts = [(x * scale, y * scale) for x, y in st["points"]]
            w = max(1, int(round(st["width"] * scale)))
            draw.line(pts, fill=_hex_rgba(st["color"]), width=w, joint="curve")
            r = w / 2.0
            if len(pts) > 1:
                for (x, y) in (pts[0], pts[-1]):
                    if not st.get("closed"):
                        draw.ellipse([x - r, y - r, x + r, y + r], fill=_hex_rgba(st["color"]))

    if not with_fills:
        return img

    for step in drawing["steps"]:
        for st in step["strokes"]:
            if not (st.get("width", 1) == 0 and st.get("type") == "fill"):
                continue
            pts = [(x * scale, y * scale) for x, y in st["points"]]
            mask = Image.new("L", (size, size), 0)
            ImageDraw.Draw(mask).polygon(pts, fill=255)
            if st.get("fillRule") == "evenodd":
                for sub in _parse_poly_subpaths(st["d"])[1:]:
                    hm = Image.new("L", (size, size), 0)
                    ImageDraw.Draw(hm).polygon([(x * scale, y * scale) for x, y in sub], fill=255)
                    mask = ImageChops.difference(mask, hm)
            layer = Image.new("RGBA", (size, size), _hex_rgba(st["fill"], st.get("opacity", 1)))
            opacity = st.get("opacity", 1)
            layer.putalpha(mask.point(lambda v: int(v * opacity)))
            img.alpha_composite(layer)

    return img


def validate(drawing):
    errors = []
    last_line_step = 0
    first_fill_step = None
    for step in drawing["steps"]:
        for st in step["strokes"]:
            is_fill = st.get("width", 0) == 0 and st.get("type") == "fill"
            if not is_fill:
                last_line_step = step["id"]
            elif first_fill_step is None:
                first_fill_step = step["id"]
            if is_fill:
                if not st["d"].rstrip().endswith("Z"):
                    errors.append("fill not closed at step %d" % step["id"])
                if not st.get("fillRule"):
                    errors.append("fillRule missing at step %d" % step["id"])
            for x, y in st["points"]:
                if not (0 <= x <= 256 and 0 <= y <= 256):
                    errors.append("point out of viewbox at step %d" % step["id"])
                    break
    if first_fill_step is not None and first_fill_step <= last_line_step:
        errors.append("fill step %d before last line step %d" % (first_fill_step, last_line_step))
    return errors


# ==================== 小企鹅 ====================

PENGUIN_DARK = "#33415C"
PENGUIN_SNOW = "#EAF4FB"
PENGUIN_CREAM = "#FFF4E3"
PENGUIN_BEAK = "#F5A22E"
PENGUIN_RED = "#E4574C"
PENGUIN_CHEEK = "#F49C87"
PENGUIN_STAR = "#FFC83D"

PENGUIN = {
    "id": "Penguin", "name": "小企鹅", "dir": "ai",
    "tags": ["动物", "animals", "线稿上色"], "difficulty": 2,
    "shapes": {
        "body": B([(128, 64), (158, 76), (174, 118), (174, 168), (160, 210),
                   (128, 222), (96, 210), (82, 168), (82, 118), (98, 76)]),
        "tuft": O([(124, 66), (118, 54), (126, 49)]),
        "wing_l": E(73, 148, 10, 31, -14),
        "wing_r": E(183, 148, 10, 31, 14),
        "foot_l": E(108, 226, 16, 7),
        "foot_r": E(148, 226, 16, 7),
        "belly": E(128, 156, 37, 60),
        "eye_l": C(112, 114, 4.6),
        "eye_r": C(144, 114, 4.6),
        "gl_l": C(113.4, 112.4, 1.4),
        "gl_r": C(145.4, 112.4, 1.4),
        "beak": P([(120, 125), (136, 125), (128, 137)]),
        "cheek_l": C(103, 133, 6.5),
        "cheek_r": C(153, 133, 6.5),
        "scarf": B([(92, 96), (108, 87), (128, 85), (150, 87), (164, 96),
                    (162, 108), (146, 102), (128, 100), (110, 102), (94, 108)]),
        "scarf_tail": B([(159, 102), (173, 104), (181, 117), (178, 132),
                         (167, 134), (166, 119), (157, 110)]),
        "star1": P([(38, 74), (40.5, 81), (47, 83.5), (40.5, 86), (38, 93),
                    (35.5, 86), (29, 83.5), (35.5, 81)]),
        "star2": P([(214, 170), (216, 175), (221, 177), (216, 179), (214, 184),
                    (212, 179), (207, 177), (212, 175)]),
        "mound": B([(70, 242), (90, 233), (112, 229), (128, 228), (144, 229),
                    (166, 233), (186, 242), (158, 248), (128, 250), (98, 248)]),
    },
    "line_w": {"body": 1.6, "tuft": 1.2, "wing_l": 1.5, "wing_r": 1.5,
               "foot_l": 1.3, "foot_r": 1.3, "belly": 1.3,
               "eye_l": 1.2, "eye_r": 1.2, "beak": 1.2,
               "scarf": 1.4, "scarf_tail": 1.3,
               "star1": 1.1, "star2": 1.1, "mound": 1.3},
    "line_steps": [
        ("先画一个圆滚滚的蛋形身体", ["body"]),
        ("头顶画一撮翘起来的呆毛", ["tuft"]),
        ("身体两侧画出小翅膀", ["wing_l", "wing_r"]),
        ("下面画两只小小的脚丫", ["foot_l", "foot_r"]),
        ("围上一条红红的围巾", ["scarf", "scarf_tail"]),
        ("脸上点两只圆圆的眼睛", ["eye_l", "eye_r"]),
        ("加上三角形的小嘴", ["beak"]),
        ("脚下画一堆软软的雪", ["mound"]),
        ("周围点缀两颗小星星", ["star1", "star2"]),
    ],
    "fill_steps": [
        ("雪堆铺上淡淡的蓝白色", [
            ("mound", PENGUIN_SNOW, 1, []),
        ]),
        ("身体涂成深海蓝色", [
            ("body", PENGUIN_DARK, 1, ["belly"]),
        ]),
        ("小翅膀也涂深海蓝", [
            ("wing_l", PENGUIN_DARK, 1, []),
            ("wing_r", PENGUIN_DARK, 1, []),
        ]),
        ("肚皮和脸涂成奶油白", [
            ("belly", PENGUIN_CREAM, 1, ["eye_l", "eye_r", "beak"]),
        ]),
        ("小脚丫涂成橙色", [
            ("foot_l", PENGUIN_BEAK, 1, []),
            ("foot_r", PENGUIN_BEAK, 1, []),
        ]),
        ("小嘴涂成橙黄色", [
            ("beak", PENGUIN_BEAK, 1, []),
        ]),
        ("眼睛涂黑，点上一点高光", [
            ("eye_l", "#332A26", 1, []),
            ("eye_r", "#332A26", 1, []),
            ("gl_l", "#FFFFFF", 1, []),
            ("gl_r", "#FFFFFF", 1, []),
        ]),
        ("围巾涂成大红色", [
            ("scarf", PENGUIN_RED, 1, []),
            ("scarf_tail", PENGUIN_RED, 1, []),
        ]),
        ("脸颊扫上两团腮红", [
            ("cheek_l", PENGUIN_CHEEK, 0.55, []),
            ("cheek_r", PENGUIN_CHEEK, 0.55, []),
        ]),
        ("星星涂成黄色，完成！", [
            ("star1", PENGUIN_STAR, 1, []),
            ("star2", PENGUIN_STAR, 1, []),
        ]),
    ],
}


# ==================== 仙人掌 ====================

CACTUS_GREEN = "#4E9E4A"
CACTUS_PINK = "#F27E9D"
CACTUS_YELLOW = "#FFD04D"
CACTUS_POT = "#D98C5F"
CACTUS_RIM = "#C5744A"
CACTUS_PEBBLE = "#A9B2BC"
CACTUS_SHADOW = "#E4E4EE"

_SPINE_PAIRS = [
    ((108, 112), (104, 109.5)),
    ((108, 126), (104, 123.5)),
    ((108, 140), (104, 137.5)),
    ((108, 154), (104, 151.5)),
    ((148, 112), (152, 109.5)),
    ((148, 126), (152, 123.5)),
    ((148, 140), (152, 137.5)),
    ((148, 154), (152, 151.5)),
    ((79, 131), (75, 127)),
    ((71, 146), (66, 147)),
    ((177, 138), (181, 134)),
    ((185, 156), (190, 153)),
]

_cactus_shapes = {
    "pot_body": P([(100, 206), (156, 206), (150, 238), (106, 238)]),
    "pot_rim": P([(94, 194), (162, 194), (162, 208), (94, 208)]),
    "column": B([(128, 88), (140, 92), (148, 108), (148, 188), (144, 198),
                 (112, 198), (108, 188), (108, 108), (116, 92)]),
    "arm_l": B([(108, 173), (98, 174), (86, 170), (76, 162), (70, 150),
                (72, 137), (79, 129.5), (87, 131), (89, 141), (86, 153),
                (92, 161), (108, 158)]),
    "arm_r": B([(148, 180), (158, 181), (170, 177), (180, 169), (186, 157),
                (184, 144), (177, 136.5), (169, 138), (167, 148), (170, 160),
                (164, 168), (148, 166)]),
    "eye_l": C(118, 124, 2.1),
    "eye_r": C(138, 124, 2.1),
    "mouth": O([(123, 131), (128, 134), (133, 131)]),
    "center": C(128, 78, 4.2),
    "pebble_l": E(96, 242, 6, 3.5),
    "pebble_r": E(160, 244, 7, 4),
    "shadow": E(128, 246, 52, 4.5),
}
for i, pair in enumerate(_SPINE_PAIRS):
    _cactus_shapes["spine_%d" % i] = O([pair[0], pair[1]])

PETALS6 = []
for i in range(6):
    a = math.radians(-90 + 60 * i)
    PETALS6.append((128 + 9.5 * math.cos(a), 78 + 9.5 * math.sin(a)))
for i, (px, py) in enumerate(PETALS6):
    _cactus_shapes["petal_%d" % i] = C(px, py, 6.2)

CACTUS = {
    "id": "Cactus_pot", "name": "仙人掌", "dir": "ai",
    "tags": ["植物", "plants", "线稿上色"], "difficulty": 2,
    "shapes": _cactus_shapes,
    "line_w": dict(
        {"pot_body": 1.5, "pot_rim": 1.5, "column": 1.5,
         "arm_l": 1.5, "arm_r": 1.5, "eye_l": 1.2, "eye_r": 1.2,
         "mouth": 1.1, "center": 1.2,
         "pebble_l": 1.2, "pebble_r": 1.2},
        **{"spine_%d" % i: 1.0 for i in range(len(_SPINE_PAIRS))},
        **{"petal_%d" % i: 1.2 for i in range(6)}),
    "line_steps": [
        ("先画出花盆的盆口和盆身", ["pot_rim", "pot_body"]),
        ("从花盆里长出粗粗的仙人掌主干", ["column"]),
        ("左边伸出一条小胳膊", ["arm_l"]),
        ("右边也伸出一条小胳膊", ["arm_r"]),
        ("给仙人掌画上一根根小刺", ["spine_%d" % i for i in range(len(_SPINE_PAIRS))]),
        ("脸上点两只圆圆的眼睛", ["eye_l", "eye_r"]),
        ("加上弯弯的微笑", ["mouth"]),
        ("头顶开出一朵小花", ["petal_%d" % i for i in range(6)] + ["center"]),
        ("花盆旁画两颗小石头", ["pebble_l", "pebble_r"]),
    ],
    "fill_steps": [
        ("花盆底下铺一片淡淡的影子", [
            ("shadow", CACTUS_SHADOW, 0.35, []),
        ]),
        ("盆身涂成陶土色", [
            ("pot_body", CACTUS_POT, 1, []),
        ]),
        ("仙人掌主干涂成绿色", [
            ("column", CACTUS_GREEN, 1, ["eye_l", "eye_r", "mouth"]),
        ]),
        ("两条胳膊也涂绿色", [
            ("arm_l", CACTUS_GREEN, 1, []),
            ("arm_r", CACTUS_GREEN, 1, []),
        ]),
        ("小花花瓣涂成粉色", [
            ("petal_%d" % i, CACTUS_PINK, 1, []) for i in range(6)
        ]),
        ("花心涂成黄色", [
            ("center", CACTUS_YELLOW, 1, []),
        ]),
        ("眼睛涂黑", [
            ("eye_l", "#332A26", 1, []),
            ("eye_r", "#332A26", 1, []),
        ]),
        ("小石头涂上灰色", [
            ("pebble_l", CACTUS_PEBBLE, 1, []),
            ("pebble_r", CACTUS_PEBBLE, 1, []),
        ]),
        ("最后把盆口涂深，仙人掌就种进花盆里啦", [
            ("pot_rim", CACTUS_RIM, 1, []),
        ]),
    ],
}


# ==================== 热气球 ====================

BALLOON_ORANGE = "#FF9F43"
BALLOON_CORAL = "#F2726F"
BALLOON_CREAM = "#FFF1D6"
BALLOON_BASKET = "#B5794F"
BALLOON_CLOUD = "#DFF0F8"

_env = B([(128, 38), (100, 44), (82, 64), (78, 94), (88, 118), (106, 136),
          (114, 150), (142, 150), (160, 136), (168, 118), (178, 94),
          (174, 64), (156, 44)])
_seam_l = O([(128, 40), (112, 68), (104, 100), (110, 124), (116, 148)])
_seam_r = O([(128, 40), (146, 68), (156, 100), (150, 124), (140, 148)])

_env_d = segs_dense_points(_env["segs"], per_seg=24)
_ibl = min(range(len(_env_d)), key=lambda i: _dist(_env_d[i], (114, 150)))
_ibr = min(range(len(_env_d)), key=lambda i: _dist(_env_d[i], (142, 150)))
_seam_l_d = segs_dense_points(_seam_l["segs"], per_seg=24)
_seam_r_d = segs_dense_points(_seam_r["segs"], per_seg=24)

_panel_l = POLY(_env_d[:_ibl + 1] + _seam_l_d[::-1])
_panel_r = POLY(_env_d[_ibr:][::-1] + _seam_r_d[::-1])
_panel_m = POLY(_seam_l_d + _env_d[_ibl:_ibr + 1] + _seam_r_d[::-1])

BALLOON = {
    "id": "Hot_air_balloon", "name": "热气球", "dir": "ai",
    "tags": ["风景", "landspace", "线稿上色"], "difficulty": 2,
    "shapes": {
        "envelope": _env,
        "seam_l": _seam_l,
        "seam_r": _seam_r,
        "panel_l": _panel_l,
        "panel_r": _panel_r,
        "panel_m": _panel_m,
        "rope_l": O([(120, 149), (118, 166)]),
        "rope_r": O([(136, 149), (138, 166)]),
        "basket": P([(111, 167), (145, 167), (141, 187), (115, 187)]),
        "weave": O([(113, 175), (143, 175)]),
        "cloud1": B([(34, 92), (36, 83), (45, 79), (53, 82), (57, 73),
                     (68, 73), (74, 81), (80, 84), (79, 93), (69, 97), (43, 96)]),
        "cloud2": B([(186, 66), (188, 59), (195, 56), (201, 59), (205, 53),
                     (212, 54), (216, 61), (220, 64), (219, 70), (211, 72), (192, 71)]),
        "bird1": O([(176, 146), (180, 142), (184, 146)]),
        "bird2": O([(187, 137), (191, 133), (195, 137)]),
    },
    "line_w": {"envelope": 1.5, "seam_l": 1.2, "seam_r": 1.2,
               "rope_l": 1.1, "rope_r": 1.1, "basket": 1.4,
               "weave": 1.1, "cloud1": 1.3, "cloud2": 1.3,
               "bird1": 1.1, "bird2": 1.1},
    "line_steps": [
        ("先画热气球鼓鼓的大球囊", ["envelope"]),
        ("球囊上画两条弯弯的接缝", ["seam_l", "seam_r"]),
        ("下面挂上两根吊绳", ["rope_l", "rope_r"]),
        ("吊绳下画一个方方的吊篮", ["basket"]),
        ("给吊篮画上编织的横线", ["weave"]),
        ("左边飘来一朵软软的云", ["cloud1"]),
        ("右边再飘一朵小云", ["cloud2"]),
        ("远处飞来两只小鸟", ["bird1", "bird2"]),
    ],
    "fill_steps": [
        ("球囊左边的分片涂成橙色", [
            ("panel_l", BALLOON_ORANGE, 1, [], 0.8),
        ]),
        ("右边分片涂成珊瑚红", [
            ("panel_r", BALLOON_CORAL, 1, [], 0.8),
        ]),
        ("中间分片涂成奶油色", [
            ("panel_m", BALLOON_CREAM, 1, [], 0.8),
        ]),
        ("吊篮涂成棕色，留出编织线", [
            ("basket", BALLOON_BASKET, 1, ["weave"]),
        ]),
        ("两朵云涂上淡蓝色，完成！", [
            ("cloud1", BALLOON_CLOUD, 1, []),
            ("cloud2", BALLOON_CLOUD, 1, []),
        ]),
    ],
}

ASSETS = [PENGUIN, CACTUS, BALLOON]


def main():
    import sys
    want_preview = "--preview" in sys.argv
    base = os.path.dirname(os.path.abspath(__file__))

    for cfg in ASSETS:
        drawing = build_asset(cfg)
        out_dir = os.path.join(DATA_DIR, cfg["dir"])
        os.makedirs(out_dir, exist_ok=True)

        json_path = os.path.join(out_dir, cfg["id"] + ".json")
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump(drawing, f, ensure_ascii=False, separators=(",", ":"))

        preview = render_preview(drawing, size=768)
        png_path = os.path.join(out_dir, cfg["id"] + ".png")
        preview.resize((256, 256), Image.LANCZOS).save(png_path, "PNG", optimize=True)

        if want_preview:
            preview.save(os.path.join(base, "_preview_%s.png" % cfg["id"]), "PNG")
            render_preview(drawing, size=768, with_fills=False).save(
                os.path.join(base, "_preview_%s_line.png" % cfg["id"]), "PNG")

        errs = validate(drawing)
        print("%-14s steps=%d lines=%d fills=%d size=%dKB %s" % (
            cfg["id"], len(drawing["steps"]),
            sum(1 for s in drawing["steps"] for st in s["strokes"] if st.get("width", 0) > 0),
            sum(1 for s in drawing["steps"] for st in s["strokes"] if st.get("width", 0) == 0),
            os.path.getsize(json_path) // 1024,
            "OK" if not errs else "ERR " + "; ".join(errs[:3])))


if __name__ == "__main__":
    main()
