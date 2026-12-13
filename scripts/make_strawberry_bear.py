#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成「草莓小熊」画画教程数据（先线稿、后上色）。

输出（项目标准图案格式）：
    web/public/data/ai/Strawberry_bear.json
    web/public/data/ai/Strawberry_bear.png   # 封面，同时用于本地预览

数据结构与详情页/放映页兼容：
    - 线稿步骤：width>0 的笔画，points（生长动画用折线）+ d（真曲线）+ length
    - 填色步骤：width=0、type='fill' 的封闭多边形；被内部线条穿过的区域用
      evenodd 多子路径（外轮廓 + 挖洞），保证"先画好的线"不会被色块盖掉

用法：
    python make_strawberry_bear.py            # 生成 JSON + PNG
    python make_strawberry_bear.py --preview  # 额外输出 768px 预览图到脚本目录
"""

import json
import math
import os

from PIL import Image, ImageDraw, ImageChops

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "web", "public", "data", "ai")
ASSET_ID = "Strawberry_bear"
ASSET_NAME = "草莓小熊"
VIEWBOX = [0, 0, 256, 256]

LINE_COLOR = "#333333"
LINE_WIDTH = 1.5      # 主轮廓
DETAIL_WIDTH = 1.3    # 五官等细节

FUR = "#EFBF87"
FUR_DARK = "#E3A96C"
INNER_EAR = "#F4C3A4"
CREAM = "#FFF3DE"
NOSE = "#5E4034"
EYE = "#332A26"
CHEEK = "#F49C87"
BERRY = "#E4564D"
BERRY_LIGHT = "#FFFFFF"
SEED = "#FFD266"
LEAF = "#57B35B"
STAR = "#FFC83D"
SHADOW = "#E4E4EE"

K = 0.5522847498307936


# ==================== 几何工具 ====================

def _dist(a, b):
    return math.hypot(b[0] - a[0], b[1] - a[1])


def ellipse_segs(cx, cy, rx, ry, rot_deg=0.0):
    """旋转椭圆 -> 4 段三次贝塞尔 [(p0,c1,c2,p1), ...]"""
    rot = math.radians(rot_deg)
    cos_r, sin_r = math.cos(rot), math.sin(rot)

    def tf(x, y):
        return (cx + x * cos_r - y * sin_r, cy + x * sin_r + y * cos_r)

    pts = [
        tf(rx, 0), tf(0, ry), tf(-rx, 0), tf(0, -ry),
    ]
    ctrl = [
        (tf(rx, ry * K), tf(rx * K, ry)),
        (tf(-rx * K, ry), tf(-rx, ry * K)),
        (tf(-rx, -ry * K), tf(-rx * K, -ry)),
        (tf(rx * K, -ry), tf(rx, -ry * K)),
    ]
    segs = []
    for i in range(4):
        p0 = pts[i]
        p1 = pts[(i + 1) % 4]
        c1, c2 = ctrl[i]
        if i == 3:
            c1, c2 = ctrl[3][0], ctrl[3][1]
        segs.append((p0, c1, c2, p1))
    return segs


def catmull_closed(anchors, tension=1.0):
    """闭合 Catmull-Rom -> 三次贝塞尔段"""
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
    """开放 Catmull-Rom：两端点复制，转三次贝塞尔段"""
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
    segs = []
    for i in range(len(pts) - 1):
        segs.append((pts[i], pts[i], pts[i + 1], pts[i + 1]))
    return segs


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
            # 两条相邻边法线的平均，近似角平分方向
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
    poly = left + right[::-1]
    return poly


def round2(v):
    return round(float(v), 2)


def pts_json(pts):
    return [[round2(x), round2(y)] for x, y in pts]


# ==================== 图案定义 ====================
# 线稿先画：叶子→草莓→耳朵→脑袋→五官→身体→手脚→星星
# 上色步骤在最后：色块用 evenodd 挖洞，避免盖住已画好的线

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


def P(points):
    return dict(segs=polygon_segs(points), closed=True)


SHAPES = {
    # —— 草莓（帽子）——
    "stem": O([(130, 27), (133, 19), (137, 12)]),
    "leaf": B([(96, 38), (103, 27), (111, 34), (118, 17), (128, 29),
               (138, 17), (145, 34), (153, 27), (160, 38),
               (148, 45), (128, 42), (108, 45)]),
    "berry": B([(101, 37), (112, 29), (128, 26), (144, 29), (155, 37),
                (159, 51), (153, 65), (143, 79), (128, 91),
                (113, 79), (103, 65), (97, 51)]),
    # —— 耳朵 / 头 ——
    "ear_l": C(74, 76, 19),
    "ear_r": C(182, 76, 19),
    "inner_l": C(74, 80, 9),
    "inner_r": C(182, 80, 9),
    "head": E(128, 120, 64, 54),
    # —— 五官 ——
    "eye_l": E(106, 112, 4.6, 5.6),
    "eye_r": E(150, 112, 4.6, 5.6),
    "muzzle": E(128, 146, 29, 20),
    "nose": B([(118, 130), (138, 130), (134, 142), (128, 145), (122, 142)]),
    "mouth": O([(116, 147), (128, 154), (140, 147)]),
    # —— 身体 / 四肢 ——
    "body": E(128, 196, 45, 30),
    "arm_l": E(80, 206, 12, 18, -30),
    "arm_r": E(176, 206, 12, 18, 30),
    "foot_l": E(106, 230, 17, 11),
    "foot_r": E(150, 230, 17, 11),
    # —— 装饰星星 ——
    "star1": P([(44, 97), (47, 106), (56, 109), (47, 112), (44, 121),
                (41, 112), (32, 109), (41, 106)]),
    "star2": P([(211, 150), (213.5, 156.5), (220, 159), (213.5, 161.5),
                (211, 168), (208.5, 161.5), (202, 159), (208.5, 156.5)]),
    # —— 无色线的纯色区域 ——
    "cheek_l": C(89, 146, 8.5),
    "cheek_r": C(167, 146, 8.5),
    "belly": E(128, 204, 27, 19),
    "shadow": E(128, 244, 55, 4.5),
    "gl_l": C(107.3, 110.2, 1.3),
    "gl_r": C(151.3, 110.2, 1.3),
    "nose_hl": C(125, 133, 1.1),
    "berry_hl": E(111, 46, 5, 8, -25),
}

SEEDS = [(108, 52), (118, 48), (128, 51), (138, 48), (148, 52),
         (108, 64), (119, 61), (137, 61), (148, 64), (122, 74), (134, 74)]

# 线稿步骤：(tip, [形状名, ...])
LINE_STEPS = [
    ("先画草莓的叶子和果柄，像一顶小皇冠", ["stem", "leaf"]),
    ("画出上宽下尖的草莓果身", ["berry"]),
    ("在脑袋两侧画一对圆耳朵", ["ear_l", "ear_r"]),
    ("耳朵里再画一个小圈，是内耳", ["inner_l", "inner_r"]),
    ("画一个大大的圆脑袋", ["head"]),
    ("点上两只圆圆的眼睛", ["eye_l", "eye_r"]),
    ("画出口鼻区域", ["muzzle"]),
    ("加上三角形的小鼻子", ["nose"]),
    ("添一个弯弯的微笑", ["mouth"]),
    ("画出圆滚滚的身体", ["body"]),
    ("身体两侧加上小手臂", ["arm_l", "arm_r"]),
    ("再画两只小脚丫", ["foot_l", "foot_r"]),
    ("周围点缀两颗小星星", ["star1", "star2"]),
]

# 线稿宽度
LINE_W = {
    "stem": DETAIL_WIDTH, "leaf": LINE_WIDTH, "berry": LINE_WIDTH,
    "ear_l": LINE_WIDTH, "ear_r": LINE_WIDTH,
    "inner_l": DETAIL_WIDTH, "inner_r": DETAIL_WIDTH,
    "head": LINE_WIDTH,
    "eye_l": DETAIL_WIDTH, "eye_r": DETAIL_WIDTH,
    "muzzle": LINE_WIDTH - 0.1, "nose": DETAIL_WIDTH, "mouth": DETAIL_WIDTH,
    "body": LINE_WIDTH, "arm_l": LINE_WIDTH, "arm_r": LINE_WIDTH,
    "foot_l": LINE_WIDTH, "foot_r": LINE_WIDTH,
    "star1": DETAIL_WIDTH, "star2": DETAIL_WIDTH,
}

# 填色步骤：(tip, [(形状名, 颜色, 不透明度, [挖洞形状名...]), ...])
FILL_STEPS = [
    ("上色：先在地面铺一层淡淡的影子", [
        ("shadow", SHADOW, 0.5, []),
    ]),
    ("耳朵涂成暖棕色", [
        ("ear_l", FUR, 1, ["inner_l"]),
        ("ear_r", FUR, 1, ["inner_r"]),
    ]),
    ("内耳涂上浅粉色", [
        ("inner_l", INNER_EAR, 1, []),
        ("inner_r", INNER_EAR, 1, []),
    ]),
    ("小手臂和小脚丫也涂暖棕色", [
        ("arm_l", FUR_DARK, 1, []),
        ("arm_r", FUR_DARK, 1, []),
        ("foot_l", FUR_DARK, 1, []),
        ("foot_r", FUR_DARK, 1, []),
    ]),
    ("身体涂暖棕色，肚皮留一块奶油色", [
        ("body", FUR, 1, []),
        ("belly", CREAM, 1, []),
    ]),
    ("脑袋涂成暖棕色", [
        ("head", FUR, 1, ["muzzle", "eye_l", "eye_r", "berry"]),
    ]),
    ("草莓果身涂得红红的", [
        ("berry", BERRY, 1, []),
        ("berry_hl", BERRY_LIGHT, 0.35, []),
    ]),
    ("草莓叶涂上绿色", [
        ("leaf", LEAF, 1, []),
    ]),
    ("点上一颗颗金黄的草莓籽", [
        ("seed_%d" % i, SEED, 1, []) for i in range(len(SEEDS))
    ]),
    ("口鼻涂奶油色", [
        ("muzzle", CREAM, 1, ["nose", "__mouth_capsule__"]),
    ]),
    ("鼻子涂深棕色，点上一点高光", [
        ("nose", NOSE, 1, []),
        ("nose_hl", "#FFFFFF", 0.75, []),
    ]),
    ("眼睛涂黑，点上白色高光", [
        ("eye_l", EYE, 1, []),
        ("eye_r", EYE, 1, []),
        ("gl_l", "#FFFFFF", 1, []),
        ("gl_r", "#FFFFFF", 1, []),
    ]),
    ("脸颊扫上两团腮红", [
        ("cheek_l", CHEEK, 0.55, []),
        ("cheek_r", CHEEK, 0.55, []),
    ]),
    ("星星涂成黄色，完成！", [
        ("star1", STAR, 1, []),
        ("star2", STAR, 1, []),
    ]),
]

TIP_LINE_PREFIX = ""


def build_drawing():
    steps = []
    step_id = 1

    for tip, names in LINE_STEPS:
        strokes = []
        for name in names:
            shp = SHAPES[name]
            w = LINE_W[name]
            length = segs_length(shp["segs"])
            pts = segs_to_points(shp["segs"], shp["closed"], spacing=1.4)
            strokes.append({
                "width": w,
                "color": LINE_COLOR,
                "fill": "none",
                "points": pts_json(pts),
                "d": segs_to_d(shp["segs"], shp["closed"]),
                "length": round2(length),
            })
        steps.append({"id": step_id, "tip": tip, "strokes": strokes})
        step_id += 1

    for tip, fills in FILL_STEPS:
        strokes = []
        for (name, color, opacity, hole_names) in fills:
            if name.startswith("seed_"):
                idx = int(name.split("_")[1])
                cx, cy = SEEDS[idx]
                shp = dict(segs=circle_segs(cx, cy, 1.8), closed=True)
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
                margin = 0.55
                if hole == "__mouth_capsule__":
                    mouth_pts = segs_dense_points(SHAPES["mouth"]["segs"], per_seg=16)
                    mouth_pts = resample_polyline(mouth_pts, 1.0, closed=False)
                    hole_poly = capsule(mouth_pts, LINE_W["mouth"] / 2.0 + 0.25)
                else:
                    hshp = SHAPES[hole]
                    hline_w = LINE_W.get(hole, 0.0)
                    margin = hline_w / 2.0 + 0.15
                    hpts = segs_dense_points(hshp["segs"], per_seg=24)
                    if hshp["closed"] and hpts[0] != hpts[-1]:
                        hpts.append(hpts[0])
                    hole_poly = resample_polyline(hpts, 1.2, closed=True)[:-1]
                    hole_poly = offset_poly(hole_poly, margin) if margin > 0 else hole_poly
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
                "length": round2(segs_length(shp["segs"]) if not name.startswith("seed_") else 11.3),
                "opacity": opacity,
            })
        steps.append({"id": step_id, "tip": tip, "strokes": strokes})
        step_id += 1

    return {
        "id": ASSET_ID,
        "name": ASSET_NAME,
        "tags": ["动物", "animals", "线稿上色"],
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

    # 线稿（全部先画）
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

    # 色块（带洞 -> 遮罩 XOR）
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
                    # 0/255 掩码下 abs(a-b) 即异或
                    mask = ImageChops.difference(mask, hm)
            layer = Image.new("RGBA", (size, size), _hex_rgba(st["fill"], st.get("opacity", 1)))
            opacity = st.get("opacity", 1)
            layer.putalpha(mask.point(lambda v: int(v * opacity)))
            img.alpha_composite(layer)

    return img


def _parse_poly_subpaths(d):
    """从 'M x y L x y ... Z' 字符串解析多边形列表（用于预览挖洞）。"""
    subs = []
    import re
    for chunk in d.split("Z"):
        chunk = chunk.strip()
        if not chunk:
            continue
        nums = re.findall(r"-?\d+(?:\.\d+)?", chunk)
        poly = [(float(nums[i]), float(nums[i + 1])) for i in range(0, len(nums) - 1, 2)]
        if len(poly) >= 3:
            subs.append(poly)
    return subs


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
        preview.save(os.path.join(base, "_preview_strawberry_bear.png"), "PNG")
        line_only = render_preview(drawing, size=768, with_fills=False)
        line_only.save(os.path.join(base, "_preview_strawberry_bear_line.png"), "PNG")
        print("preview:", os.path.join(base, "_preview_strawberry_bear.png"))

    print("json:", json_path)
    print("png :", png_path)
    total_len = sum(st.get("length", 0) for step in drawing["steps"] for st in step["strokes"]
                    if st.get("width", 0) > 0)
    print("steps:", len(drawing["steps"]),
          "line strokes:", sum(1 for step in drawing["steps"] for st in step["strokes"] if st.get("width", 0) > 0),
          "fills:", sum(1 for step in drawing["steps"] for st in step["strokes"] if st.get("width", 0) == 0),
          "total line length:", round(total_len, 1))


if __name__ == "__main__":
    main()
