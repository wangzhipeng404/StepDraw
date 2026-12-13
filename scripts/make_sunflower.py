#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成「向日葵」画画教程数据（先线稿、后上色）。

输出（项目标准图案格式）：
    web/public/data/ai/Sunflower.json
    web/public/data/ai/Sunflower.png   # 封面，同时用于本地预览

与草莓小熊同一套管线：
    - 线稿步骤：width>0 的笔画，points（生长动画用折线）+ d（真曲线）+ length
    - 填色步骤：width=0、type='fill' 的封闭多边形；被内部线条穿过的区域用
      evenodd 多子路径（外轮廓 + 挖洞）。挖洞多边形互不重叠，否则 evenodd
      的交叠处会重新填上颜色。

用法：
    python make_sunflower.py            # 生成 JSON + PNG
    python make_sunflower.py --preview  # 额外输出 768px 预览图到脚本目录
"""

import json
import math
import os

from PIL import Image, ImageDraw, ImageChops

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "web", "public", "data", "ai")
ASSET_ID = "Sunflower"
ASSET_NAME = "向日葵"
VIEWBOX = [0, 0, 256, 256]

LINE_COLOR = "#333333"
LINE_WIDTH = 1.5
DETAIL_WIDTH = 1.2

PETAL = "#FFC63E"
PETAL_HL = "#FFE08A"
DISC_OUT = "#B07A3C"
DISC_IN = "#6B4423"
SEED = "#E2A64C"
STEM = "#4E9E3D"
LEAF = "#5FB44A"
GRASS = "#6FBF54"
MOUND = "#B9855C"
SHADOW = "#E4E4EE"
BEE_YELLOW = "#FFC93C"
BEE_HEAD = "#4A3427"
WING = "#DDF2FF"

K = 0.5522847498307936
CENTER = (128.0, 100.0)


# ==================== 几何工具 ====================

def _dist(a, b):
    return math.hypot(b[0] - a[0], b[1] - a[1])


def ellipse_segs(cx, cy, rx, ry, rot_deg=0.0):
    """旋转椭圆 -> 4 段三次贝塞尔"""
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
    total = 0.0
    for i in range(1, len(pts)):
        total += _dist(pts[i - 1], pts[i])
    return total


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
    dense = segs_dense_points(segs, per_seg=24)
    return resample_polyline(dense, spacing, closed)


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
    """稠密闭合多边形沿法线整体偏移 |dist|；正=向外，负=向内（按面积自动判定）。"""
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
    best = min(cands, key=lambda c: abs(abs(poly_area(c)) - want))
    return best


def capsule(stroke_pts, margin):
    """开放折线 -> 外扩 margin 的胶囊多边形（填色区域挖洞用）。"""
    pts = stroke_pts
    n = len(pts)
    left, right = [], []
    for i in range(n):
        px, py = pts[max(i - 1, 0)]
        nx, ny = pts[min(i + 1, n - 1)]
        tx, ty = nx - px, ny - py
        length = math.hypot(tx, ty) or 1.0
        ux, uy = -ty / length, tx / length
        left.append((pts[i][0] + ux * margin, pts[i][1] + uy * margin))
        right.append((pts[i][0] - ux * margin, pts[i][1] - uy * margin))
    return left + right[::-1]


def round2(v):
    return round(float(v), 2)


def pts_json(pts):
    return [[round2(x), round2(y)] for x, y in pts]


# ==================== 图案定义 ====================

def circle_segs(cx, cy, r):
    return ellipse_segs(cx, cy, r, r)


def C(cx, cy, r):
    return dict(segs=circle_segs(cx, cy, r), closed=True)


def E(cx, cy, rx, ry, rot=0.0):
    return dict(segs=ellipse_segs(cx, cy, rx, ry, rot), closed=True)


def B(anchors):
    return dict(segs=catmull_closed(anchors), closed=True)


def O(anchors):
    return dict(segs=catmull_open(anchors), closed=False)


SHAPES = {
    "disc": C(CENTER[0], CENTER[1], 23),
    "inner_ring": C(CENTER[0], CENTER[1], 15),
    # 花茎：封闭细长形，可直接填绿（顶端收在花盘外，避免线稿里出现内圈线头）
    "stem": B([(125, 125), (131, 125), (134, 158), (131, 191), (133, 226),
               (127, 226), (125, 191), (122, 158)]),
    # 两片叶子
    "leaf_l": B([(126, 171), (108, 158), (86, 155), (66, 163),
                 (76, 179), (96, 187), (117, 183)]),
    "leaf_r": B([(132, 194), (150, 181), (172, 178), (192, 186),
                 (182, 202), (160, 210), (141, 204)]),
    # 叶脉：侧脉从主脉旁 2.3 处起笔，和主脉的挖洞胶囊保持间隙（evenodd 不能重叠）
    "vein_l": O([(121, 174), (102, 170), (84, 166), (70, 164)]),
    "vein_l1": O([(103, 167.4), (96, 162), (92, 158.5)]),
    "vein_l2": O([(103, 172.2), (96, 178), (92, 182.5)]),
    "vein_r": O([(137, 200), (156, 194), (174, 190), (188, 188)]),
    "vein_r1": O([(156, 191.6), (164, 185), (168, 182)]),
    "vein_r2": O([(156, 196.4), (166, 202.5), (170, 205)]),
    # 地面土堆
    "mound": B([(48, 239), (70, 231), (96, 227), (128, 225), (160, 227),
                (188, 231), (210, 239), (170, 245), (128, 247), (86, 245)]),
    "grass_l": B([(84, 232), (87, 222), (90, 229), (94, 218),
                  (97, 228), (101, 221), (103, 232)]),
    "grass_r": B([(155, 231), (158, 222), (161, 228), (165, 217),
                  (168, 227), (172, 220), (174, 231)]),
    # 小蜜蜂
    "bee_body": E(209, 65, 9, 6.5, -20),
    "bee_head": C(198, 58, 4.4),
    "wing1": E(205.5, 52.5, 7.5, 4.8, -30),
    "wing2": E(214.5, 55.5, 6.2, 4.2, -8),
    "stripe1": O([(204, 60), (202.8, 70.6)]),
    "stripe2": O([(211, 58.6), (209.8, 71.2)]),
    "antenna1": O([(196, 54), (194, 48)]),
    "antenna2": O([(199.5, 53.5), (200, 47)]),
    # 纯色无轮廓区域
    "shadow": E(128, 249, 70, 5),
}

# 12 片花瓣（顶部一片朝正上）
PETAL_COUNT = 12
petal_names = []
petal_shapes = {}
petal_hls = {}
for i in range(PETAL_COUNT):
    a = math.radians(-90 + i * 30)
    u = (math.cos(a), math.sin(a))
    n = (-math.sin(a), math.cos(a))
    c = CENTER

    def at(r, w):
        return (c[0] + u[0] * r + n[0] * w, c[1] + u[1] * r + n[1] * w)

    anchors = [at(22.6, 4.6), at(30.5, 7.4), at(41, 4.9), at(48.3, 0),
               at(41, -4.9), at(30.5, -7.4), at(22.6, -4.6)]
    name = "petal_%d" % i
    petal_names.append(name)
    petal_shapes[name] = dict(segs=catmull_closed(anchors), closed=True)
    hl = "phl_%d" % i
    hlx, hly = c[0] + u[0] * 37, c[1] + u[1] * 37
    petal_hls[hl] = dict(segs=ellipse_segs(hlx, hly, 2.4, 5.5, math.degrees(a) - 90), closed=True)
SHAPES.update(petal_shapes)
SHAPES.update(petal_hls)

# 瓜子：三圈 (半径, 数量)
SEED_RINGS = [(4.0, 1), (8.3, 6), (12.1, 11)]
SEEDS = []
for ring_r, count in SEED_RINGS:
    for k in range(count):
        ang = math.radians(-90 + 360.0 * k / count + (17 if len(SEEDS) > 0 else 0))
        SEEDS.append((CENTER[0] + ring_r * math.cos(ang),
                      CENTER[1] + ring_r * math.sin(ang)))

LINE_STEPS = [
    ("先画出花盘中间的大圆圈", ["disc"]),
    ("围着花盘画一圈尖尖的花瓣", petal_names),
    ("花盘里再画一个小圆圈", ["inner_ring"]),
    ("从花盘下面画出粗粗的花茎", ["stem"]),
    ("花茎左边长出一片大叶子", ["leaf_l"]),
    ("花茎右边再长出一片叶子", ["leaf_r"]),
    ("给两片叶子画上叶脉", ["vein_l", "vein_l1", "vein_l2",
                            "vein_r", "vein_r1", "vein_r2"]),
    ("花茎脚下画一个圆圆的土堆", ["mound"]),
    ("土堆上冒出几丛小草", ["grass_l", "grass_r"]),
    ("一只小蜜蜂飞过来，先画身体和脑袋", ["bee_body", "bee_head"]),
    ("再画上它的两片翅膀", ["wing1", "wing2"]),
    ("蜜蜂身上画上条纹和触角", ["stripe1", "stripe2", "antenna1", "antenna2"]),
]

LINE_W = {
    "disc": LINE_WIDTH, "inner_ring": DETAIL_WIDTH,
    "stem": 1.7,
    "leaf_l": LINE_WIDTH, "leaf_r": LINE_WIDTH,
    "vein_l": 1.1, "vein_l1": 1.1, "vein_l2": 1.1,
    "vein_r": 1.1, "vein_r1": 1.1, "vein_r2": 1.1,
    "mound": LINE_WIDTH,
    "grass_l": DETAIL_WIDTH, "grass_r": DETAIL_WIDTH,
    "bee_body": 1.4, "bee_head": 1.3,
    "wing1": 1.3, "wing2": 1.3,
    "stripe1": 1.1, "stripe2": 1.1,
    "antenna1": 1.0, "antenna2": 1.0,
}
for pn in petal_names:
    LINE_W[pn] = 1.4

FILL_STEPS = [
    ("先在地上铺一层淡淡的影子", [
        ("shadow", SHADOW, 0.4, []),
    ]),
    ("土堆涂成泥土色", [
        ("mound", MOUND, 1, []),
    ]),
    ("小草涂上嫩绿色", [
        ("grass_l", GRASS, 1, []),
        ("grass_r", GRASS, 1, []),
    ]),
    ("花茎涂成绿色", [
        ("stem", STEM, 1, []),
    ]),
    ("两片叶子涂绿，叶脉留白", [
        ("leaf_l", LEAF, 1, ["vein_l", "vein_l1", "vein_l2"]),
        ("leaf_r", LEAF, 1, ["vein_r", "vein_r1", "vein_r2"]),
    ]),
    ("花瓣涂上金黄的橙色", [
        (pn, PETAL, 1, []) for pn in petal_names
    ]),
    ("花盘涂成浅棕色", [
        ("disc", DISC_OUT, 1, ["inner_ring"]),
    ]),
    ("花盘中心涂成深棕色", [
        ("inner_ring", DISC_IN, 1, []),
    ]),
    ("花盘里点上一颗颗金黄的瓜子", [
        ("seed_%d" % i, SEED, 1, []) for i in range(len(SEEDS))
    ]),
    ("蜜蜂身体涂黄", [
        ("bee_body", BEE_YELLOW, 1, ["stripe1", "stripe2"]),
    ]),
    ("蜜蜂脑袋涂深棕，翅膀透着天蓝", [
        ("bee_head", BEE_HEAD, 1, []),
        ("wing1", WING, 0.9, []),
        ("wing2", WING, 0.9, []),
    ]),
    ("最后给每片花瓣点上浅黄高光，完成！", [
        (hl, PETAL_HL, 0.5, []) for hl in petal_hls
    ]),
]


def build_drawing():
    steps = []
    step_id = 1

    for tip, names in LINE_STEPS:
        strokes = []
        for name in names:
            shp = SHAPES[name]
            w = LINE_W[name]
            strokes.append({
                "width": w,
                "color": LINE_COLOR,
                "fill": "none",
                "points": pts_json(segs_to_points(shp["segs"], shp["closed"], spacing=1.4)),
                "d": segs_to_d(shp["segs"], shp["closed"]),
                "length": round2(segs_length(shp["segs"])),
            })
        steps.append({"id": step_id, "tip": tip, "strokes": strokes})
        step_id += 1

    for tip, fills in FILL_STEPS:
        strokes = []
        for (name, color, opacity, hole_names) in fills:
            if name.startswith("seed_"):
                idx = int(name.split("_")[1])
                cx, cy = SEEDS[idx]
                shp = dict(segs=circle_segs(cx, cy, 1.55), closed=True)
                line_w = 0.0
            else:
                shp = SHAPES[name]
                line_w = LINE_W.get(name, 0.0)

            outer_pts = segs_dense_points(shp["segs"], per_seg=24)
            if shp["closed"] and outer_pts[0] != outer_pts[-1]:
                outer_pts.append(outer_pts[0])
            outer = resample_polyline(outer_pts, 1.2, closed=True)[:-1]
            inset = (line_w / 2.0 + 0.05) if line_w > 0 else 0.0
            outer_fill = offset_poly(outer, -inset) if inset > 0 else outer

            d_parts = [poly_to_d(outer_fill, closed=True)]
            fill_rule = "nonzero"
            for hole in hole_names:
                if hole == "inner_ring":
                    # 让浅棕圆环比中心深棕正好接住内圈线条
                    hshp = SHAPES[hole]
                    hpts = segs_dense_points(hshp["segs"], per_seg=24)
                    hpts.append(hpts[0])
                    hole_poly = resample_polyline(hpts, 1.2, closed=True)[:-1]
                    hole_poly = offset_poly(hole_poly, LINE_W[hole] / 2.0 + 0.6)
                else:
                    hshp = SHAPES[hole]
                    hline_w = LINE_W.get(hole, 0.0)
                    margin = hline_w / 2.0 + 0.15
                    hpts = segs_dense_points(hshp["segs"], per_seg=24)
                    if hshp["closed"] and hpts[0] != hpts[-1]:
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
        "id": ASSET_ID,
        "name": ASSET_NAME,
        "tags": ["植物", "plants", "线稿上色"],
        "difficulty": 2,
        "viewBox": VIEWBOX,
        "thumbnail": "ai/%s.png" % ASSET_ID,
        "steps": steps,
    }


# ==================== 预览 / 封面渲染 ====================

def _hex_rgba(color, alpha=1.0):
    c = color.lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    return (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16), int(round(alpha * 255)))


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
                subpaths = _parse_poly_subpaths(st["d"])
                for sub in subpaths[1:]:
                    hm = Image.new("L", (size, size), 0)
                    ImageDraw.Draw(hm).polygon([(x * scale, y * scale) for x, y in sub], fill=255)
                    mask = ImageChops.difference(mask, hm)
            layer = Image.new("RGBA", (size, size), _hex_rgba(st["fill"], st.get("opacity", 1)))
            opacity = st.get("opacity", 1)
            layer.putalpha(mask.point(lambda v: int(v * opacity)))
            img.alpha_composite(layer)

    return img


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


def main():
    import sys
    drawing = build_drawing()

    os.makedirs(OUT_DIR, exist_ok=True)
    json_path = os.path.join(OUT_DIR, ASSET_ID + ".json")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(drawing, f, ensure_ascii=False, separators=(",", ":"))

    png_path = os.path.join(OUT_DIR, ASSET_ID + ".png")
    preview = render_preview(drawing, size=768)
    preview.resize((256, 256), Image.LANCZOS).save(png_path, "PNG", optimize=True)

    if "--preview" in sys.argv:
        base = os.path.dirname(os.path.abspath(__file__))
        preview.save(os.path.join(base, "_preview_sunflower.png"), "PNG")
        line_only = render_preview(drawing, size=768, with_fills=False)
        line_only.save(os.path.join(base, "_preview_sunflower_line.png"), "PNG")
        print("preview:", os.path.join(base, "_preview_sunflower.png"))

    errs = validate(drawing)
    if errs:
        print("VALIDATION ERRORS:")
        for e in errs:
            print("  -", e)
    print("json:", json_path)
    print("png :", png_path)
    print("steps:", len(drawing["steps"]),
          "line strokes:", sum(1 for s in drawing["steps"] for st in s["strokes"] if st.get("width", 0) > 0),
          "fills:", sum(1 for s in drawing["steps"] for st in s["strokes"] if st.get("width", 0) == 0))
    print("size:", os.path.getsize(json_path), "bytes")


if __name__ == "__main__":
    main()
