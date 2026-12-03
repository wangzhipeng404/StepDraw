#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
将 cocomaterial_svg/<tag>/ 下的 SVG 转成本项目结构。

★ 本版修复：
0. ★ PIL 坐标类型：所有传入 ImageDraw 的坐标统一转为 (x, y) 元组，
   杜绝 ValueError: incorrect coordinate type（list-of-lists 不被接受）。
1. 图层顺序：严格按 SVG 文档顺序（paint order）绘制，删除"隐式/显式 + 先彩后黑"重排。
2. 复合路径：一条原始 path 的所有 subpath 保留为 contours + fillRule，
   缩略图用 winding-number（nonzero）/ 奇偶（evenodd）光栅化，洞正确。
3. transform：取未变换 segment + 手动乘一次矩阵，杜绝双重变换。
4. 不再把白色/近白填充当背景丢弃。
5. 采样包含 Move 起点、Close 闭合边。
6. 填充水平切片默认关闭；开启时仅对"单 contour 且扫描线干净"的填充切。
7. JSON 兼容：stroke 对象除 points 外新增 contours / fillRule；points 为桥接(keyhole)合并单环。
"""
import json
import os
import re
import sys
import math
import xml.etree.ElementTree as ET

from svgelements import SVG, Path, Shape, Move, Close, Line, Color
from PIL import Image, ImageDraw, ImageChops

try:
    import numpy as np
except Exception:
    np = None

# ==================== 配置 ====================
SRC_ROOT = r"C:\Users\epro\Downloads\hiroshima\cocomaterial_svg"
OUT_ROOT = r"C:\Users\epro\Downloads\hiroshima\cocomaterial"
OVERWRITE = True

TARGET_SIZE = 256
SAMPLES_PER_SEG = 10
SIMPLIFY_EPS = 1
FILL_SIMPLIFY_EPS = 0.5
STROKE_WIDTH = 1.5
PADDING = 8
BG_COLOR = (255, 255, 255, 255)
THUMB_SIZE = 256
JSON_STROKE_COLOR = "#333333"
LINE_ART_THRESHOLD = 30

SPLIT_LONG_PATHS = True
MAX_SEGMENT_LENGTH = 40

SPLIT_FILL = False          # ★ 默认关闭，保证正确性；需要更多步数再开
FILL_SLICE_HEIGHT = 15
KEYHOLE = True              # 用桥接把洞合并进单环 points（兼容旧渲染器）

TAG_NAME_MAP = {
    "others": "精选", "animals": "动物", "plants": "植物", "food": "食物",
    "people": "人物", "objects": "物品", "nature": "自然",
    "transport": "交通", "sports": "运动", "weather": "天气",
    "family": "家庭", "Buildings": "建筑", "Read": "阅读",
}
SHAPE_TAGS = {"path", "rect", "circle", "ellipse", "line", "polyline", "polygon"}
# =============================================


# ==================== 几何 ====================
def as_tuples(ring):
    """★ PIL 只认元组/扁平序列：统一转 (x, y) 元组列表。"""
    return [(float(p[0]), float(p[1])) for p in ring]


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
    keep = [False] * len(points); keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        max_d, idx = 0.0, -1
        for k in range(i + 1, j):
            d = dist_point_seg(points[k], points[i], points[j])
            if d > max_d:
                max_d, idx = d, k
        if idx != -1 and max_d > eps:
            keep[idx] = True
            stack.append((i, idx)); stack.append((idx, j))
    return [p for p, k in zip(points, keep) if k]


def shoelace(ring):
    s = 0.0
    n = len(ring)
    for i in range(n):
        x1, y1 = ring[i]; x2, y2 = ring[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return s / 2.0


def open_ring(r):
    if len(r) >= 2 and r[0] == r[-1]:
        return r[:-1]
    return list(r)


def close_ring(r):
    r = list(r)
    if len(r) >= 2 and r[0] != r[-1]:
        r.append(r[0])
    return r


def dedup(r):
    if not r:
        return r
    out = [r[0]]
    for p in r[1:]:
        if p != out[-1]:
            out.append(p)
    return out


# ==================== 颜色 ====================
def color_to_hex(val, default):
    if val is None:
        return default
    if isinstance(val, Color):
        return val.hex
    if isinstance(val, str):
        v = val.strip().lower()
        return "none" if v == "none" else v
    return default


def hex_to_rgba(h):
    h = h.lstrip('#')
    if len(h) == 3:
        h = ''.join(c * 2 for c in h)
    if len(h) != 6:
        return (0, 0, 0, 255)
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), 255)


def is_dark_color(hex_color):
    if not hex_color or hex_color == "none":
        return False
    try:
        r, g, b, _ = hex_to_rgba(hex_color)
        return r < LINE_ART_THRESHOLD and g < LINE_ART_THRESHOLD and b < LINE_ART_THRESHOLD
    except Exception:
        return False


# ==================== 原始属性 / Transform ====================
def load_original_attrs(svg_path):
    """按文档顺序收集所有 shape 标签的显式 fill/stroke（与 svgelements Shape 顺序对齐）。"""
    try:
        root = ET.parse(svg_path).getroot()
    except Exception:
        return None
    out = []
    for el in root.iter():
        tag = el.tag.split('}')[-1]
        if tag in SHAPE_TAGS:
            out.append({'fill': el.get('fill'), 'stroke': el.get('stroke')})
    return out


def get_transform_matrix(element):
    t = getattr(element, 'transform', None)
    if t is None:
        return (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)
    try:
        return (float(t.a), float(t.b), float(t.c), float(t.d), float(t.e), float(t.f))
    except Exception:
        pass
    try:
        a, b, c, d, e, f = t
        return (float(a), float(b), float(c), float(d), float(e), float(f))
    except Exception:
        return (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


def apply_transform(m, x, y):
    a, b, c, d, e, f = m
    return (a * x + c * y + e, b * x + d * y + f)


def get_raw_segments_and_matrix(path_obj):
    """★ 取未变换 segment + 矩阵，之后只乘一次，避免双重变换。"""
    try:
        segs = list(path_obj.segments(transformed=False))
        return segs, get_transform_matrix(path_obj)
    except Exception:
        # 兜底：认为迭代已带变换，则不再乘矩阵
        return list(path_obj), (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


# ==================== 采样 / 子路径 ====================
def split_subpaths(segs):
    subs, cur = [], []
    for s in segs:
        if isinstance(s, Move):
            if cur:
                subs.append(cur)
            cur = [s]
        else:
            cur.append(s)
    if cur:
        subs.append(cur)
    return subs


def sample_subpath(segs, m, samples):
    pts = []
    start = None
    for seg in segs:
        if isinstance(seg, Move):
            if seg.end is not None:
                start = (float(seg.end.x), float(seg.end.y))
                pts.append(apply_transform(m, *start))
        elif isinstance(seg, Close):
            if start is not None:
                p = apply_transform(m, *start)
                if not pts or pts[-1] != p:
                    pts.append(p)
        elif isinstance(seg, Line):
            if seg.end is not None:
                pts.append(apply_transform(m, float(seg.end.x), float(seg.end.y)))
        else:
            for i in range(1, samples + 1):
                try:
                    pt = seg.point(i / float(samples))
                    pts.append(apply_transform(m, float(pt.x), float(pt.y)))
                except Exception:
                    pass
    return pts


# ==================== 提取 ====================
def extract_paths_semantic(svg_path):
    try:
        svg = SVG.parse(svg_path)
    except Exception as e:
        raise RuntimeError(f"解析 SVG 失败：{e}")

    orig_attrs = load_original_attrs(svg_path)
    raw_items = []
    shape_idx = 0

    for element in svg.elements():
        if not isinstance(element, Shape):
            continue

        if orig_attrs is not None and shape_idx < len(orig_attrs):
            oa = orig_attrs[shape_idx]
            has_explicit_fill = oa['fill'] is not None
            has_explicit_stroke = oa['stroke'] is not None
        else:
            has_explicit_fill = True
            has_explicit_stroke = False
        shape_idx += 1

        fill_color = color_to_hex(element.values.get('fill', getattr(element, 'fill', None)), "none")
        stroke_color = color_to_hex(element.values.get('stroke', getattr(element, 'stroke', None)), "none")
        fill_rule = (element.values.get('fill-rule') or 'nonzero').lower()
        if fill_rule not in ("nonzero", "evenodd"):
            fill_rule = "nonzero"

        # ★ 不再丢弃白色填充
        if fill_color == "none" and stroke_color == "none":
            continue

        try:
            path_obj = element if isinstance(element, Path) else Path(element)
            segs, m = get_raw_segments_and_matrix(path_obj)
        except Exception:
            continue

        rings, strokes = [], []
        for sub in split_subpaths(segs):
            pts = sample_subpath(sub, m, SAMPLES_PER_SEG)
            pts = dedup(pts)
            if len(pts) < 2:
                continue
            if fill_color != "none" and len(pts) >= 3:
                rings.append(close_ring(pts))
            if stroke_color != "none":
                strokes.append(pts)

        # 文档顺序：同元素先 fill 后 stroke；元素间保持原顺序
        if fill_color != "none" and rings:
            raw_items.append({
                "type": "fill", "color": fill_color, "contours": rings,
                "fillRule": fill_rule,
                "has_explicit_fill": has_explicit_fill,
                "has_explicit_stroke": has_explicit_stroke,
            })
        for pts in strokes:
            raw_items.append({
                "type": "stroke", "color": stroke_color, "points": pts,
                "has_explicit_fill": has_explicit_fill,
                "has_explicit_stroke": has_explicit_stroke,
            })
    return raw_items


# ==================== 归一化 ====================
def normalize_ordered_paths(raw_items, eps):
    if not raw_items:
        return []
    all_points = []
    for it in raw_items:
        if it["type"] == "fill":
            for r in it["contours"]:
                all_points.extend(r)
        else:
            all_points.extend(it["points"])
    if not all_points:
        return []
    xs = [p[0] for p in all_points]; ys = [p[1] for p in all_points]
    minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
    w, h = maxx - minx, maxy - miny
    if w <= 0 or h <= 0:
        return []
    inner = TARGET_SIZE - 2 * PADDING
    scale = inner / max(w, h)
    ox = (TARGET_SIZE - w * scale) / 2 - minx * scale
    oy = (TARGET_SIZE - h * scale) / 2 - miny * scale

    def mp(p):
        return [round(p[0] * scale + ox, 2), round(p[1] * scale + oy, 2)]

    result = []
    for it in raw_items:
        if it["type"] == "fill":
            contours = []
            for r in it["contours"]:
                nr = dedup(rdp([mp(p) for p in r], FILL_SIMPLIFY_EPS))
                nr = close_ring(nr)
                if len(nr) >= 4:
                    contours.append(nr)
            if contours:
                result.append({**it, "contours": contours})
        else:
            nr = dedup(rdp([mp(p) for p in it["points"]], eps))
            if len(nr) >= 2:
                result.append({**it, "points": nr})
    return result


# ==================== 拆分 ====================
def split_long_path(points, max_seg_len=MAX_SEGMENT_LENGTH):
    if len(points) < 2:
        return [points]
    cum = [0.0]
    for i in range(1, len(points)):
        cum.append(cum[-1] + math.hypot(points[i][0] - points[i-1][0], points[i][1] - points[i-1][1]))
    total = cum[-1]
    if total <= max_seg_len:
        return [points]
    segs = []; start = 0
    n = max(2, int(math.ceil(total / max_seg_len))); sl = total / n
    for k in range(1, n):
        target = k * sl; cut = start
        for i in range(start, len(points)):
            if cum[i] >= target:
                cut = i; break
        s = points[start:cut+1]
        if len(s) >= 2:
            segs.append(s)
        start = cut
    last = points[start:]
    if len(last) >= 2:
        segs.append(last)
    return segs


def split_fill_simple(points, step_h=FILL_SLICE_HEIGHT):
    """★ 安全版水平切片：仅当上下扫描线交点数均为偶数且相等时才切，否则整块返回。"""
    points = close_ring(points)
    if len(points) < 4:
        return [points]
    ys = [p[1] for p in points]; ymin, ymax = min(ys), max(ys)
    if ymax - ymin < step_h:
        return [points]
    n = max(2, int(math.ceil((ymax - ymin) / step_h))); sh = (ymax - ymin) / n

    def crossings(yt):
        xs = []
        for j in range(len(points) - 1):
            a, b = points[j], points[j+1]
            ya, yb = a[1], b[1]
            if (ya <= yt < yb) or (yb <= yt < ya):
                t = (yt - ya) / (yb - ya)
                xs.append(a[0] + t * (b[0] - a[0]))
        return sorted(xs)

    out = []
    for i in range(n):
        y0 = ymin + i * sh; y1 = ymin + (i + 1) * sh
        x0 = crossings(y0); x1 = crossings(y1)
        if not x0 or len(x0) % 2 or len(x1) % 2 or len(x0) != len(x1):
            return [points]
        for k in range(len(x0) // 2):
            out.append([[x0[2*k], y0], [x0[2*k+1], y0],
                        [x1[2*k+1], y1], [x1[2*k], y1], [x0[2*k], y0]])
    return out or [points]


def keyhole_merge(contours):
    """把洞用零宽桥接进外环，得到单环（兼容只读 points 的渲染器）。失败返回外环。"""
    rings = [open_ring(r) for r in contours if len(r) >= 3]
    if not rings:
        return []
    rings.sort(key=lambda r: abs(shoelace(r)), reverse=True)
    poly = rings[0][:]
    holes = rings[1:]
    for hole in sorted(holes, key=lambda h: max(p[0] for p in h), reverse=True):
        i = max(range(len(hole)), key=lambda k: hole[k][0])
        hx, hy = hole[i]
        best = None
        for j in range(len(poly)):
            a, b = poly[j], poly[(j + 1) % len(poly)]
            if (a[1] > hy) != (b[1] > hy):
                x = a[0] + (hy - a[1]) * (b[0] - a[0]) / (b[1] - a[1])
                if x >= hx and (best is None or x < best[0]):
                    best = (x, j)
        if best is None:
            continue
        x, j = best
        bp = [x, hy]
        rot = hole[i:] + hole[:i+1]
        poly = poly[:j+1] + [bp] + rot + [bp] + poly[j+1:]
    return close_ring(poly)


# ==================== 缩略图（精确带洞渲染） ====================
def fill_mask(rings, rule, size):
    W, H = size
    tup_rings = [as_tuples(r) for r in rings if len(r) >= 3]
    if not tup_rings:
        return None
    if np is not None:
        acc = np.zeros((H, W), np.int32)
        for r in tup_rings:
            m = Image.new("L", (W, H), 0)
            ImageDraw.Draw(m).polygon(r, fill=1)          # ★ 元组坐标
            a = np.asarray(m, np.int32)
            if rule == "evenodd":
                acc += a
            else:
                acc += a if shoelace(r) > 0 else -a
        mask = (acc % 2 != 0) if rule == "evenodd" else (acc != 0)
        return Image.fromarray((mask * 255).astype(np.uint8), "L")
    # 无 numpy 兜底：奇偶 XOR（对常见反向绕洞等价）
    acc = Image.new("1", (W, H), 0)
    for r in tup_rings:
        m = Image.new("1", (W, H), 0)
        ImageDraw.Draw(m).polygon(r, fill=1)              # ★ 元组坐标
        acc = ImageChops.logical_xor(acc, m)
    return acc.convert("L")


def draw_thumbnail(steps, out_png):
    size = (THUMB_SIZE, THUMB_SIZE)
    img = Image.new("RGBA", size, BG_COLOR)
    draw = ImageDraw.Draw(img)
    # 归一化坐标已含 PADDING，缩略图同尺寸 → 恒等映射
    for step in steps:
        for s in step.get("strokes", []):
            fc = s.get("fill", "none")
            lc = s.get("color", "none")
            if fc and fc != "none":
                rings = s.get("contours") or [s.get("points", [])]
                mask = fill_mask(rings, s.get("fillRule", "nonzero"), size)
                if mask is not None:
                    img.paste(Image.new("RGBA", size, hex_to_rgba(fc)), (0, 0), mask)
            if lc and lc != "none":
                pts = s.get("points", [])
                if len(pts) >= 2:
                    w = max(1, int(round(s.get("width", STROKE_WIDTH))))
                    draw.line(as_tuples(pts), fill=lc, width=w, joint="curve")  # ★ 元组坐标
    img.save(out_png, "PNG", optimize=True)


# ==================== 步骤构建（★ 文档顺序） ====================
def build_steps_in_order(norm_items):
    steps = []

    def add_stroke(it):
        segs = split_long_path(it["points"]) if SPLIT_LONG_PATHS else [it["points"]]
        for seg in segs:
            steps.append({"id": 0, "tip": "", "strokes": [{
                "width": STROKE_WIDTH, "color": it["color"], "fill": "none", "points": seg}]})

    def add_fill(it):
        contours = it["contours"]
        rule = it.get("fillRule", "nonzero")
        # 仅单 contour、非深色、且开启时才切片
        if SPLIT_FILL and len(contours) == 1 and not is_dark_color(it["color"]):
            for sub in split_fill_simple(contours[0]):
                steps.append({"id": 0, "tip": "", "strokes": [{
                    "width": 0, "color": "none", "fill": it["color"],
                    "points": sub, "contours": [sub], "fillRule": "nonzero"}]})
            return
        if KEYHOLE and len(contours) > 1:
            try:
                points = keyhole_merge(contours)
            except Exception:
                points = contours[0]
        else:
            points = contours[0]
        steps.append({"id": 0, "tip": "", "strokes": [{
            "width": 0, "color": "none", "fill": it["color"],
            "points": points, "contours": contours, "fillRule": rule}]})

    # ★ 直接按文档顺序，不再重排
    for it in norm_items:
        if it["type"] == "stroke":
            add_stroke(it)
        else:
            add_fill(it)

    for idx, st in enumerate(steps, 1):
        st["id"] = idx
    return steps


# ==================== 流程 ====================
def process_svg(svg_path, case_id, fn_base, tag, out_dir):
    case_path = os.path.join(out_dir, f"{case_id}.json")
    png_path = os.path.join(out_dir, f"{case_id}.png")

    raw_items = extract_paths_semantic(svg_path)
    if not raw_items:
        return None, "无有效路径"
    norm_items = normalize_ordered_paths(raw_items, SIMPLIFY_EPS)
    if not norm_items:
        return None, "归一化后无有效路径"
    steps = build_steps_in_order(norm_items)
    if not steps:
        return None, "无有效步骤"

    n = len(steps)
    difficulty = 1 if n <= 6 else (2 if n <= 12 else 3)
    case_json = {
        "id": case_id, "name": fn_base,
        "tags": [TAG_NAME_MAP.get(tag, tag), tag],
        "difficulty": difficulty, "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE],
        "thumbnail": f"{tag}/{case_id}.png", "steps": steps,
    }
    with open(case_path, "w", encoding="utf-8") as f:
        json.dump(case_json, f, ensure_ascii=False, separators=(",", ":"))
    draw_thumbnail(steps, png_path)

    counts = {
        "隐式描边": sum(1 for it in norm_items if it["type"] == "stroke" and not it["has_explicit_stroke"]),
        "显式描边": sum(1 for it in norm_items if it["type"] == "stroke" and it["has_explicit_stroke"]),
        "隐式填充": sum(1 for it in norm_items if it["type"] == "fill" and not it["has_explicit_fill"]),
        "显式填充": sum(1 for it in norm_items if it["type"] == "fill" and it["has_explicit_fill"]),
    }
    info = " + ".join(f"{k} {v}" for k, v in counts.items())
    return case_json, f"{info} = {len(steps)} 步"


def process_tag(tag, tag_src_dir):
    out_dir = os.path.join(OUT_ROOT, tag)
    os.makedirs(out_dir, exist_ok=True)
    line_dir = os.path.join(tag_src_dir, "line")
    color_dir = os.path.join(tag_src_dir, "color")
    if os.path.isdir(color_dir):
        svg_dir, mode_label = color_dir, "color 目录"
    elif os.path.isdir(line_dir):
        svg_dir, mode_label = line_dir, "line 目录"
    else:
        svg_dir, mode_label = tag_src_dir, "直接 svg"

    svg_files = sorted(f for f in os.listdir(svg_dir)
                       if f.lower().endswith(".svg") and os.path.isfile(os.path.join(svg_dir, f)))
    if not svg_files:
        print(f"[跳过] {tag}: 没有可处理的 SVG 文件")
        return

    items, done, skip, fail = [], 0, 0, 0
    for i, fn in enumerate(svg_files, 1):
        case_id = re.sub(r"[^\w-]", "_", os.path.splitext(fn)[0]).strip("_") or "case"
        fn_base = os.path.splitext(fn)[0]
        case_path = os.path.join(out_dir, f"{case_id}.json")
        if not OVERWRITE and os.path.exists(case_path):
            skip += 1
            try:
                with open(case_path, "r", encoding="utf-8") as f:
                    ec = json.load(f)
                items.append({"id": ec.get("id", case_id), "name": ec.get("name", case_id),
                              "thumbnail": f"{tag}/{case_id}.png",
                              "difficulty": ec.get("difficulty", 1),
                              "stepCount": len(ec.get("steps", []))})
            except Exception as e:
                print(f"  [{i}/{len(svg_files)}] [警告] 读取失败 {case_id}: {e}")
            continue
        try:
            case_json, info = process_svg(os.path.join(svg_dir, fn), case_id, fn_base, tag, out_dir)
            if case_json is None:
                print(f"  [{i}/{len(svg_files)}] [跳过] {fn}: {info}")
                fail += 1
                continue
            items.append({"id": case_id, "name": case_json["name"],
                          "thumbnail": f"{tag}/{case_id}.png",
                          "difficulty": case_json["difficulty"],
                          "stepCount": len(case_json["steps"])})
            done += 1
            print(f"  [{i}/{len(svg_files)}] {case_id}: {info}")
        except Exception as e:
            print(f"  [{i}/{len(svg_files)}] [失败] {fn}: {e}")
            fail += 1

    cat_index = {"category": tag, "name": TAG_NAME_MAP.get(tag, tag),
                 "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE],
                 "count": len(items), "items": items}
    with open(os.path.join(out_dir, "index.json"), "w", encoding="utf-8") as f:
        json.dump(cat_index, f, ensure_ascii=False, separators=(",", ":"))
    print(f"[{tag}] 模式={mode_label} | 转换 {done}, 跳过 {skip}, 失败 {fail}, 共 {len(items)} 条\n")


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    if not os.path.isdir(SRC_ROOT):
        return
    tags = sorted(d for d in os.listdir(SRC_ROOT) if os.path.isdir(os.path.join(SRC_ROOT, d)))
    if not tags:
        return
    os.makedirs(OUT_ROOT, exist_ok=True)
    for tag in tags:
        process_tag(tag, os.path.join(SRC_ROOT, tag))
    print("=" * 50)
    print("转换结束。")


if __name__ == "__main__":
    main()