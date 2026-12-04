#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
彩色位图 → 分层矢量化 → 涂色 JSON（+ SVG + 分层调试图）
输出结构与 convert_cocomaterial.py 完全一致。

依赖：pip install opencv-python numpy pillow
可选：pip install cairosvg（缩略图抗锯齿更好，没装自动降级 PIL）

本版修复：
  1. 强制上采样（thumbnail 只缩不放，是之前细节全丢的根因）
  2. 背景 = 近白 且 与边界连通（不再靠面积阈值，不再出八边形黑框）
  3. 线稿只用绝对暗度（local 模式会把所有色界当线稿 → 块间灰边）
  4. 线稿像素也参与量化（valid = ~bg，抗锯齿过渡带不再被挖走）
  5. 小簇合并（干掉几十个"中间灰"过渡色簇）
  6. 中值预滤波（吃掉 1~2px 抗锯齿过渡带）
  7. 相邻色块微量重叠（消缝，但不胀胖细节）
  8. 轮廓滑动平均削毛刺 → 再 RDP（顺序反了会把毛刺尖当特征点保留）
  9. 画布面积 + 厚度双过滤（干掉亚像素碎片）
 10. 所有容差改用"画布单位"定义，随 TARGET_SIZE / WORK_SIZE 自动换算
"""

import os
import re
import sys
import json
import math

from PIL import Image, ImageDraw

try:
    import cv2
    import numpy as np
except ImportError:
    print("缺少依赖，请先执行：pip install opencv-python numpy pillow")
    sys.exit(1)

# ==================== 路径 ====================
SRC_ROOT = r"C:\Users\epro\Downloads\hiroshima\painting_in\vroid"
OUT_ROOT = r"C:\Users\epro\Downloads\hiroshima\painting\vroid"
SVG_OUT_ROOT = r"C:\Users\epro\Downloads\hiroshima\painting\vroid_svg"

EXPORT_SVG = True
EXPORT_DEBUG = True          # ★ 调参只看 _layers.png，它对了 JSON 就一定对
OVERWRITE = True
THUMBNAIL_PREFIX = ""        # 留空 = 自动取 OUT_ROOT 文件夹名（vroid）
IMG_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".bmp")

# ==================== 画布（★ 最大收益项） ====================
# 前端按 JSON 的 viewBox 渲染 → 用 512，细节直接翻倍
# 前端硬编码 256 → 改回 256，下面所有容差会自动换算，不用手动调
TARGET_SIZE = 512
PADDING = 8
THUMB_SIZE = 512
EXPORT_SVG_SIZE = 512

# ==================== 工作分辨率 ====================
WORK_SIZE = 1280             # 约 2.5x 超采样，轮廓才提得准
UPSCALE_SMALL = True         # ★ 必须 True

# ==================== 分层 ====================
BG_WHITE_THRESHOLD = 240     # min(R,G,B) >= 此值 且 贴边 → 背景
LINE_MODE = "global"         # ★ global=绝对暗度 / local=局部对比 / both
LINE_DARK_THRESHOLD = 110    # global 阈值。淡彩图可提到 125
LINE_LOCAL_DELTA = 30        # 若用 local，必须 >= 25，否则色界全被当线稿
LINE_MEDIAN_KSIZE = 15
LINE_CLOSE_SIZE = 2
LINE_DARK_PERCENTILE = 0.2   # 线条取最暗 20% 的中位色（更黑更锐）
SOLID_DARK_THICKNESS = 2.0   # 画布px：厚度超此值=实心物体，走正常图层顺序

# ==================== 量化 ====================
NUM_COLORS = 22
MEDIAN_PREFILTER = 5         # ★ 中值预滤波，吃掉抗锯齿过渡带。0=关闭
MIN_CLUSTER_RATIO = 0.012    # ★ 占比低于此值的簇并入主色（干掉中间灰）
KMEANS_SAMPLE = 40000
BILATERAL_D = 5
BILATERAL_SIGMA_COLOR = 30
BILATERAL_SIGMA_SPACE = 40

# ==================== 无缝拼接 ====================
OVERLAP_CANVAS_PX = 0.3      # 相邻块重叠量。够压缝即可，别胀胖细节
MORPH_CLOSE_SIZE = 3
MORPH_OPEN_SIZE = 1          # ★ 必须 1，开运算会擦掉所有细结构

# ==================== 轮廓（全部用画布单位） ====================
APPROX_EPS_CANVAS = 0.5      # 源头简化容差
LINE_APPROX_EPS_CANVAS = 0.3
SMOOTH_WIN = 2               # ★ 滑动平均窗口，削 1~4px 针状毛刺
SMOOTH_ITERS = 1
SIMPLIFY_EPS = 0.45          # ★ RDP 容差，清亚像素抖动
MIN_AREA_BASE = 2.0          # 256 画布下的最小面积基准（自动缩放）
MIN_THICK_BASE = 0.9         # 256 画布下的最小厚度基准（自动缩放）
MIN_AREA_RATIO = 0.00004
MAX_REGIONS_PER_COLOR = 60
MAX_REGIONS_TOTAL = 260      # 压步数主要调这个
MAX_LINE_REGIONS = 350
MIN_LINE_PERIMETER_CANVAS = 2.5
ADD_BASE_LAYER = True        # 主体底色垫底，被丢弃的小块不露白
SMOOTH_D = False             # ★ Q 曲线会内缩开缝，默认关

# ==================== 描边 ====================
ADD_OUTLINE = False          # 淡彩插画不要给每块加黑边
OUTLINE_COLOR = ""
STROKE_WIDTH = 1.6
LINE_DRAW_ORDER = "last"     # last=线压色上（视觉正确）/ first=先勾线
MIN_STROKE_LENGTH = 2.0

BG_COLOR = (255, 255, 255, 255)
OUTLINE_ON_TOP = True
DIFFICULTY_EASY_MAX = 6
DIFFICULTY_MEDIUM_MAX = 12

TAG_NAME_MAP = {
    "others": "精选", "animals": "动物", "plants": "植物", "food": "食物",
    "people": "人物", "objects": "物品", "nature": "自然", "vroid": "人物",
    "transport": "交通", "sports": "运动", "weather": "天气", "Buildings": "建筑",
}

_k = TARGET_SIZE / 256.0
MIN_CANVAS_AREA = MIN_AREA_BASE * _k * _k
MIN_CANVAS_THICKNESS = MIN_THICK_BASE * _k

try:
    RESAMPLE = Image.Resampling.LANCZOS
except AttributeError:
    RESAMPLE = Image.LANCZOS


# ==================== 几何 ====================
def dist_point_seg(p, a, b):
    x, y = p; x1, y1 = a; x2, y2 = b
    dx, dy = x2 - x1, y2 - y1
    if dx == 0 and dy == 0:
        return math.hypot(x - x1, y - y1)
    t = ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)
    t = max(0.0, min(1.0, t))
    return math.hypot(x - (x1 + t * dx), y - (y1 + t * dy))


def rdp(points, eps):
    if eps <= 0 or len(points) < 3:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        md, idx = 0.0, -1
        for k in range(i + 1, j):
            d = dist_point_seg(points[k], points[i], points[j])
            if d > md:
                md, idx = d, k
        if idx != -1 and md > eps:
            keep[idx] = True
            stack.append((i, idx)); stack.append((idx, j))
    return [p for p, f in zip(points, keep) if f]


def smooth_polygon(pts, win=2, iters=1):
    """★ 闭合多边形滑动平均：压平针状毛刺，不改拓扑、不擦细结构"""
    if iters <= 0 or win <= 0:
        return pts
    p = pts[:-1] if (len(pts) >= 2 and pts[0] == pts[-1]) else list(pts)
    n = len(p)
    if n < 2 * win + 3:
        return pts
    for _ in range(iters):
        q = []
        for i in range(n):
            sx = sy = 0.0
            for k in range(-win, win + 1):
                x, y = p[(i + k) % n]
                sx += x; sy += y
            q.append([sx / (2 * win + 1), sy / (2 * win + 1)])
        p = q
    return p + [p[0]]


def polyline_length(pts):
    return sum(math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
               for i in range(1, len(pts)))


def polygon_area(pts):
    n = len(pts)
    if n < 3:
        return 0.0
    s = 0.0
    for i in range(n):
        x1, y1 = pts[i]; x2, y2 = pts[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return abs(s) * 0.5


def _mid(a, b):
    return ((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5)


def points_to_d(pts, closed=True, smooth=False):
    if not pts:
        return ""
    plain = "M " + " L ".join(f"{x:.2f},{y:.2f}" for x, y in pts) + (" Z" if closed else "")
    if not smooth:
        return plain
    if closed:
        p = pts[:-1] if (len(pts) >= 2 and pts[0] == pts[-1]) else list(pts)
        if len(p) < 3:
            return plain
        m0 = _mid(p[-1], p[0])
        d = f"M {m0[0]:.2f},{m0[1]:.2f}"
        for i in range(len(p)):
            m = _mid(p[i], p[(i + 1) % len(p)])
            d += f" Q {p[i][0]:.2f},{p[i][1]:.2f} {m[0]:.2f},{m[1]:.2f}"
        return d + " Z"
    if len(pts) < 3:
        return plain
    d = f"M {pts[0][0]:.2f},{pts[0][1]:.2f}"
    for i in range(1, len(pts) - 1):
        m = _mid(pts[i], pts[i + 1])
        d += f" Q {pts[i][0]:.2f},{pts[i][1]:.2f} {m[0]:.2f},{m[1]:.2f}"
    return d + f" L {pts[-1][0]:.2f},{pts[-1][1]:.2f}"


# ==================== 图像 IO 与分层 ====================
def load_image_rgb(path, work_size):
    im = Image.open(path)
    if im.mode in ("RGBA", "LA", "P"):
        im = im.convert("RGBA")
        im = Image.alpha_composite(Image.new("RGBA", im.size, (255, 255, 255, 255)), im)
    im = im.convert("RGB")
    w, h = im.size
    s = work_size / float(max(w, h))
    if s > 1.0 and not UPSCALE_SMALL:
        s = 1.0
    if abs(s - 1.0) > 1e-3:
        im = im.resize((max(1, int(round(w * s))), max(1, int(round(h * s)))), RESAMPLE)
    return np.array(im)


def analyze_layers(arr):
    nw = np.uint8(arr.min(axis=2) >= BG_WHITE_THRESHOLD)
    _, lab = cv2.connectedComponents(nw, connectivity=4)
    border = set(lab[0, :].tolist()) | set(lab[-1, :].tolist()) | \
             set(lab[:, 0].tolist()) | set(lab[:, -1].tolist())
    border.discard(0)
    bg = np.isin(lab, list(border)) if border else np.zeros(arr.shape[:2], dtype=bool)

    gray = cv2.cvtColor(arr, cv2.COLOR_RGB2GRAY)
    if LINE_MODE == "local":
        base = cv2.medianBlur(gray, LINE_MEDIAN_KSIZE)
        line = (base.astype(np.int16) - gray.astype(np.int16)) > LINE_LOCAL_DELTA
    elif LINE_MODE == "both":
        base = cv2.medianBlur(gray, LINE_MEDIAN_KSIZE)
        line = ((base.astype(np.int16) - gray.astype(np.int16)) > LINE_LOCAL_DELTA) | \
               (gray < LINE_DARK_THRESHOLD)
    else:
        line = gray < LINE_DARK_THRESHOLD
    line = line & (~bg)
    if LINE_CLOSE_SIZE > 1:
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (LINE_CLOSE_SIZE,) * 2)
        line = cv2.morphologyEx(np.uint8(line) * 255, cv2.MORPH_CLOSE, k) > 0
    return bg, line, (~bg)      # ★ 线稿像素也参与量化，色块铺满不挖洞


def _assign_labels(Z, centers):
    out = np.empty(Z.shape[0], dtype=np.int32)
    c2 = (centers ** 2).sum(axis=1)
    for i in range(0, Z.shape[0], 65536):
        ch = Z[i:i + 65536]
        out[i:i + 65536] = (c2[None, :] - 2.0 * ch.dot(centers.T)).argmin(axis=1)
    return out


def quantize_colors(arr, k, valid):
    work = arr
    if MEDIAN_PREFILTER >= 3:                      # ★ 先吃掉抗锯齿过渡带
        work = cv2.medianBlur(work, MEDIAN_PREFILTER | 1)
    if BILATERAL_D > 0:
        work = cv2.bilateralFilter(work, BILATERAL_D, BILATERAL_SIGMA_COLOR, BILATERAL_SIGMA_SPACE)
    Z = work[valid].astype(np.float32)
    if Z.shape[0] < 100:
        return None
    labels = np.full(arr.shape[:2], -1, dtype=np.int32)
    p = Z.astype(np.uint32)
    uniq = int(np.unique(p[:, 0] * 65536 + p[:, 1] * 256 + p[:, 2]).size)
    if uniq < 2:
        labels[valid] = 0
        return labels, Z.mean(axis=0, keepdims=True).astype(np.float32)
    k = max(2, min(k, uniq))
    n = min(KMEANS_SAMPLE, Z.shape[0])
    samp = Z[np.random.default_rng(0).choice(Z.shape[0], n, replace=False)]
    crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 25, 1.0)
    _, _, cen = cv2.kmeans(samp, k, None, crit, 2, cv2.KMEANS_PP_CENTERS)
    cen = np.clip(cen, 0, 255).astype(np.float32)
    labels[valid] = _assign_labels(Z, cen)
    return labels, cen


def merge_small_clusters(arr, labels, centers, valid, min_ratio):
    """★ 把占比过小的过渡色簇并入最近的主色，消灭中间灰细带"""
    n = int(valid.sum())
    if n == 0 or len(centers) == 0:
        return labels, centers
    flat = labels[valid]
    counts = np.bincount(flat[flat >= 0], minlength=len(centers))
    keep = np.where(counts >= n * min_ratio)[0]
    if len(keep) == 0 or len(keep) == len(centers):
        return labels, centers
    drop = np.where(counts < n * min_ratio)[0]
    kc = centers[keep]
    m = np.isin(labels, drop) & valid
    if m.any():
        labels[m] = keep[_assign_labels(arr[m].astype(np.float32), kc)]
    new = np.full_like(labels, -1)
    for i, k in enumerate(keep):
        new[labels == k] = i
    return new, kc


# ==================== 区域提取 ====================
def _pts(c, eps):
    return [[float(p[0][0]), float(p[0][1])] for p in cv2.approxPolyDP(c, eps, True)]


def _hex(col):
    return "#%02x%02x%02x" % tuple(int(max(0, min(255, v))) for v in col)


def extract_base_region(bg, labels, centers, c2w):
    body = cv2.morphologyEx(np.uint8(~bg) * 255, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    cnts = cv2.findContours(body, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[-2]
    if not cnts:
        return None
    c = max(cnts, key=cv2.contourArea)
    pts = _pts(c, APPROX_EPS_CANVAS * c2w)
    if len(pts) < 3:
        return None
    if labels is not None and len(centers):
        v, n = np.unique(labels[labels >= 0], return_counts=True)
        col = centers[int(v[n.argmax()])] if len(v) else (230, 230, 235)
    else:
        col = (230, 230, 235)
    return {"area": float(cv2.contourArea(c)) * 1.05, "color": _hex(col),
            "points": pts, "kind": "fill"}


def extract_color_regions(labels, centers, h, w, c2w):
    total = float(h * w)
    dil = max(1, int(round(OVERLAP_CANVAS_PX * c2w)))
    k_dil = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * dil + 1,) * 2)
    k_cl = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (max(1, MORPH_CLOSE_SIZE),) * 2)
    k_op = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (max(1, MORPH_OPEN_SIZE),) * 2)
    eps = APPROX_EPS_CANVAS * c2w
    out = []
    for ci in range(len(centers)):
        mask = np.uint8(labels == ci) * 255
        if not mask.any():
            continue
        if MORPH_OPEN_SIZE > 1:
            mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, k_op)
        if MORPH_CLOSE_SIZE > 1:
            mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, k_cl)
        if OVERLAP_CANVAS_PX > 0:
            mask = cv2.dilate(mask, k_dil)
        cnts = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[-2]
        cnts = sorted(cnts, key=cv2.contourArea, reverse=True)[:MAX_REGIONS_PER_COLOR]
        col = _hex(centers[ci])
        for c in cnts:
            area = float(cv2.contourArea(c))
            if area < total * MIN_AREA_RATIO or cv2.arcLength(c, True) <= 0:
                continue
            pts = _pts(c, eps)
            if len(pts) >= 3:
                out.append({"area": area, "color": col, "points": pts, "kind": "fill"})
    out.sort(key=lambda r: -r["area"])
    return out[:MAX_REGIONS_TOTAL] if MAX_REGIONS_TOTAL > 0 else out


def extract_dark_regions(arr, line_mask, c2w):
    solid, thin = [], []
    if not line_mask.any():
        return solid, thin
    total = float(arr.shape[0] * arr.shape[1])
    eps = LINE_APPROX_EPS_CANVAS * c2w
    min_peri = MIN_LINE_PERIMETER_CANVAS * c2w
    solid_th = SOLID_DARK_THICKNESS * c2w
    cnts = cv2.findContours(np.uint8(line_mask) * 255,
                            cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[-2]
    for c in sorted(cnts, key=cv2.contourArea, reverse=True):
        peri = float(cv2.arcLength(c, True))
        area = float(cv2.contourArea(c))
        if peri < min_peri:
            continue
        pts = _pts(c, eps)
        if len(pts) < 2:
            continue
        x, y, bw, bh = cv2.boundingRect(c)
        pix = arr[y:y + bh, x:x + bw][line_mask[y:y + bh, x:x + bw]]
        if len(pix):
            k = max(1, int(len(pix) * LINE_DARK_PERCENTILE))
            dark = pix[np.argsort(pix.mean(axis=1))[:k]]     # ★ 取最暗部分，线条更锐
            col = _hex(np.median(dark, axis=0))
        else:
            col = "#2d2d37"
        th = (2.0 * area / peri) if peri > 0 else 0.0
        if th >= solid_th and area >= total * MIN_AREA_RATIO and len(pts) >= 3:
            solid.append({"area": area, "color": col, "points": pts, "kind": "fill"})
        elif len(pts) >= 3:
            thin.append({"area": area, "color": col, "points": pts, "kind": "fill"})
        else:
            thin.append({"area": area, "color": col, "points": pts, "kind": "stroke",
                         "width": round(max(0.8, min(4.0, (th or 1.2) / c2w)), 2)})
    solid.sort(key=lambda r: -r["area"])
    thin.sort(key=lambda r: -r["area"])
    return solid, thin[:MAX_LINE_REGIONS]


def build_items(regions):
    items = []
    for r in regions:
        pts = r["points"]
        if r.get("kind") == "stroke":
            items.append({"points": list(pts), "d": points_to_d(pts, False),
                          "length": round(polyline_length(pts), 2), "opacity": 1.0,
                          "fillRule": "nonzero", "closed": False,
                          "type": "stroke", "color": r["color"], "width": r.get("width")})
            continue
        cl = pts + [pts[0]]
        base = {"points": cl, "d": points_to_d(cl, True),
                "length": round(polyline_length(cl), 2),
                "opacity": 1.0, "fillRule": "nonzero", "closed": True}
        if ADD_OUTLINE:
            items.append({**base, "points": list(cl), "type": "stroke",
                          "color": OUTLINE_COLOR or r["color"], "width": None})
        items.append({**base, "points": list(cl), "type": "fill", "color": r["color"]})
    return items


# ==================== 归一化 ====================
def normalize_items(items, eps):
    allp = [p for it in items for p in it["points"]]
    if not allp:
        return []
    xs = [p[0] for p in allp]; ys = [p[1] for p in allp]
    minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
    w, h = maxx - minx, maxy - miny
    if w <= 0 or h <= 0:
        return []
    inner = TARGET_SIZE - 2 * PADDING
    sc = inner / max(w, h)
    ox = (TARGET_SIZE - w * sc) / 2 - minx * sc
    oy = (TARGET_SIZE - h * sc) / 2 - miny * sc

    res = []
    for it in items:
        pts = [[x * sc + ox, y * sc + oy] for x, y in it["points"]]
        isf = it["type"] == "fill"
        if isf:
            pts = smooth_polygon(pts, SMOOTH_WIN, SMOOTH_ITERS)   # ★ 先削毛刺
        pts = [[round(x, 2), round(y, 2)] for x, y in pts]
        pts = rdp(pts, eps)                                       # ★ 再抽稀
        if not pts:
            continue
        dd = [pts[0]]
        for p in pts[1:]:
            if p != dd[-1]:
                dd.append(p)
        cl = it.get("closed", isf)
        if isf and len(dd) >= 3 and dd[0] != dd[-1]:
            dd.append(dd[0])
        if isf:
            a = polygon_area(dd)
            if len(dd) < 3 or a < MIN_CANVAS_AREA:
                continue
            per = polyline_length(dd)
            if per > 0 and (2.0 * a / per) < MIN_CANVAS_THICKNESS:
                continue        # ★ 亚像素细条，画出来就是一道灰糊
        elif len(dd) < 2:
            continue
        ni = {**it, "points": dd,
              "d": points_to_d(dd, cl and len(dd) >= 3, SMOOTH_D),
              "length": round(polyline_length(dd), 2)}
        if ni.get("width") is not None:
            ni["width"] = round(ni["width"] * sc, 2)
        res.append(ni)
    return res


def build_steps(items):
    steps = []
    for it in items:
        if it["type"] == "stroke":
            if it.get("length", 0) < MIN_STROKE_LENGTH:
                continue
            steps.append({"id": 0, "tip": "", "strokes": [{
                "width": it.get("width") or STROKE_WIDTH,
                "color": it["color"], "fill": "none",
                "points": it["points"], "d": it.get("d", ""),
                "length": it.get("length", 0.0), "opacity": it.get("opacity", 1.0)}]})
        else:
            steps.append({"id": 0, "tip": "", "strokes": [{
                "width": 0, "color": "none", "fill": it["color"],
                "points": it["points"], "d": it.get("d", ""),
                "length": it.get("length", 0.0), "opacity": it.get("opacity", 1.0),
                "fillRule": it.get("fillRule", "nonzero")}]})
    for i, s in enumerate(steps, 1):
        s["id"] = i
    return steps


# ==================== 渲染 ====================
def build_svg_document(steps, size):
    fills, strokes, ordered = [], [], []
    for st in steps:
        for s in st.get("strokes", []):
            d = s.get("d", "")
            if not d:
                continue
            op = s.get("opacity", 1.0)
            fc = s.get("fill", "none"); lc = s.get("color", "none")
            if fc and fc != "none":
                e = f'<path d="{d}" fill="{fc}" fill-rule="{s.get("fillRule", "nonzero")}" opacity="{op}"/>'
                fills.append(e); ordered.append(e)
            if lc and lc != "none":
                e = (f'<path d="{d}" fill="none" stroke="{lc}" stroke-width="{s.get("width", STROKE_WIDTH)}" '
                     f'stroke-linecap="round" stroke-linejoin="round" opacity="{op}"/>')
                strokes.append(e); ordered.append(e)
    body = (fills + strokes) if OUTLINE_ON_TOP else ordered
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {TARGET_SIZE} {TARGET_SIZE}" '
            f'width="{size}" height="{size}"><rect width="100%" height="100%" fill="#ffffff"/>'
            + "".join(body) + '</svg>')


def draw_thumbnail(steps, out_png):
    try:
        import cairosvg
        cairosvg.svg2png(bytestring=build_svg_document(steps, THUMB_SIZE).encode("utf-8"),
                         write_to=out_png, output_width=THUMB_SIZE, output_height=THUMB_SIZE)
        return
    except Exception:
        pass
    SS = 3
    R = THUMB_SIZE * SS
    img = Image.new("RGBA", (R, R), BG_COLOR)
    dr = ImageDraw.Draw(img)
    sc = R / float(TARGET_SIZE)
    fills, strokes, ordered = [], [], []
    for st in steps:
        for s in st.get("strokes", []):
            pts = [(x * sc, y * sc) for x, y in s["points"]]
            if len(pts) < 2:
                continue
            fc = s.get("fill", "none"); lc = s.get("color", "none")
            if fc and fc != "none" and len(pts) >= 3:
                o = ("fill", pts, fc, 0); fills.append(o); ordered.append(o)
            if lc and lc != "none":
                o = ("line", pts, lc, max(1, int(round(s.get("width", STROKE_WIDTH) * sc))))
                strokes.append(o); ordered.append(o)
    for kind, pts, c, w in ((fills + strokes) if OUTLINE_ON_TOP else ordered):
        try:
            if kind == "fill":
                dr.polygon(pts, fill=c)
            else:
                dr.line(pts, fill=c, width=w, joint="curve")
        except Exception:
            pass
    img.resize((THUMB_SIZE, THUMB_SIZE), RESAMPLE).save(out_png, "PNG", optimize=True)


def save_debug(arr, labels, centers, line_mask, out_png):
    out = np.full_like(arr, 255)
    if labels is not None:
        for ci in range(len(centers)):
            out[labels == ci] = centers[ci].astype(np.uint8)
    out[line_mask] = arr[line_mask]
    im = Image.fromarray(out)
    im.thumbnail((768, 768), RESAMPLE)
    im.save(out_png, "PNG")


# ==================== 流程 ====================
def process_image(p, cid, base, tag, out_dir, svg_dir, prefix):
    arr = load_image_rgb(p, WORK_SIZE)
    h, w = arr.shape[:2]
    c2w = max(h, w) / float(TARGET_SIZE - 2 * PADDING)   # 画布单位 → 工作像素

    bg, line, valid = analyze_layers(arr)
    q = quantize_colors(arr, NUM_COLORS, valid)
    if q:
        labels, centers = merge_small_clusters(arr, q[0], q[1], valid, MIN_CLUSTER_RATIO)
    else:
        labels, centers = None, []

    cr = extract_color_regions(labels, centers, h, w, c2w) if q else []
    solid, thin = extract_dark_regions(arr, line, c2w)

    body = cr + solid
    if ADD_BASE_LAYER:
        b = extract_base_region(bg, labels, centers, c2w)
        if b:
            body.append(b)
    body.sort(key=lambda r: -r["area"])
    regions = (thin + body) if LINE_DRAW_ORDER == "first" else (body + thin)
    if not regions:
        return None, "无有效区域"

    norm = normalize_items(build_items(regions), SIMPLIFY_EPS)
    if not norm:
        return None, "归一化后无路径"
    steps = build_steps(norm)
    if not steps:
        return None, "无有效步骤"

    n = len(steps)
    diff = 1 if n <= DIFFICULTY_EASY_MAX else (2 if n <= DIFFICULTY_MEDIUM_MAX else 3)
    cj = {"id": cid, "name": base, "tags": [TAG_NAME_MAP.get(tag, tag), tag],
          "difficulty": diff, "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE],
          "thumbnail": f"{prefix}/{cid}.png", "steps": steps}
    with open(os.path.join(out_dir, f"{cid}.json"), "w", encoding="utf-8") as f:
        json.dump(cj, f, ensure_ascii=False, separators=(",", ":"))
    draw_thumbnail(steps, os.path.join(out_dir, f"{cid}.png"))

    if svg_dir:
        os.makedirs(svg_dir, exist_ok=True)
        if EXPORT_SVG:
            with open(os.path.join(svg_dir, f"{cid}.svg"), "w", encoding="utf-8") as f:
                f.write(build_svg_document(steps, EXPORT_SVG_SIZE))
        if EXPORT_DEBUG:
            save_debug(arr, labels, centers, line, os.path.join(svg_dir, f"{cid}_layers.png"))

    nc = len(centers)
    return cj, f"{w}x{h} | 色簇{nc} 色块{len(cr)} 深色{len(solid)} 线条{len(thin)} → {n}步"


def process_tag(tag, src, out, svg, prefix):
    os.makedirs(out, exist_ok=True)
    files = sorted(f for f in os.listdir(src)
                   if f.lower().endswith(IMG_EXTS) and os.path.isfile(os.path.join(src, f)))
    if not files:
        print(f"[跳过] {tag}: 无图片")
        return
    items, done, skip, fail = [], 0, 0, 0
    for i, fn in enumerate(files, 1):
        base = os.path.splitext(fn)[0]
        cid = re.sub(r"[^\w-]", "_", base).strip("_") or "case"
        cp = os.path.join(out, f"{cid}.json")
        if not OVERWRITE and os.path.exists(cp):
            skip += 1
            try:
                with open(cp, "r", encoding="utf-8") as f:
                    ec = json.load(f)
                items.append({"id": ec.get("id", cid), "name": ec.get("name", cid),
                              "thumbnail": ec.get("thumbnail", f"{prefix}/{cid}.png"),
                              "difficulty": ec.get("difficulty", 1),
                              "stepCount": len(ec.get("steps", []))})
            except Exception as e:
                print(f"  [{i}/{len(files)}] 警告 {cid}: {e}")
            continue
        try:
            cj, info = process_image(os.path.join(src, fn), cid, base, tag, out, svg, prefix)
            if cj is None:
                print(f"  [{i}/{len(files)}] 跳过 {fn}: {info}"); fail += 1; continue
            items.append({"id": cid, "name": cj["name"], "thumbnail": cj["thumbnail"],
                          "difficulty": cj["difficulty"], "stepCount": len(cj["steps"])})
            done += 1
            print(f"  [{i}/{len(files)}] {cid}: {info}")
        except Exception as e:
            print(f"  [{i}/{len(files)}] 失败 {fn}: {e}"); fail += 1

    idx = {"category": tag, "name": TAG_NAME_MAP.get(tag, tag),
           "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE], "count": len(items), "items": items}
    with open(os.path.join(out, "index.json"), "w", encoding="utf-8") as f:
        json.dump(idx, f, ensure_ascii=False, separators=(",", ":"))
    print(f"[{tag}] 转换{done} 跳过{skip} 失败{fail} 共{len(items)}\n")


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    if not os.path.isdir(SRC_ROOT):
        print(f"源目录不存在：{SRC_ROOT}")
        return
    os.makedirs(OUT_ROOT, exist_ok=True)
    prefix = THUMBNAIL_PREFIX.strip("/") if THUMBNAIL_PREFIX else os.path.basename(os.path.normpath(OUT_ROOT))
    use_svg = SVG_OUT_ROOT if (EXPORT_SVG or EXPORT_DEBUG) else None
    print(f"画布 {TARGET_SIZE} | 工作分辨率 {WORK_SIZE} | 最小面积 {MIN_CANVAS_AREA:.1f} 最小厚度 {MIN_CANVAS_THICKNESS:.2f}")

    roots = [f for f in os.listdir(SRC_ROOT)
             if f.lower().endswith(IMG_EXTS) and os.path.isfile(os.path.join(SRC_ROOT, f))]
    if roots:
        tag = os.path.basename(os.path.normpath(SRC_ROOT)) or "others"
        process_tag(tag, SRC_ROOT, OUT_ROOT, use_svg, prefix)

    for d in sorted(os.listdir(SRC_ROOT)):
        sub = os.path.join(SRC_ROOT, d)
        if not os.path.isdir(sub):
            continue
        if not any(f.lower().endswith(IMG_EXTS) for f in os.listdir(sub)):
            continue
        process_tag(d, sub, os.path.join(OUT_ROOT, d),
                    os.path.join(use_svg, d) if use_svg else None, f"{prefix}/{d}")

    print("=" * 50)
    print("转换结束。")


if __name__ == "__main__":
    main()