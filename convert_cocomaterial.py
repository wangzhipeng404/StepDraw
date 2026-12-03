#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
将 cocomaterial_svg/<tag>/ 下的 SVG 转成本项目结构。
兼容两种目录结构：
  A. <tag>/line/*.svg + <tag>/color/*.svg  → line 生成轮廓步骤，color 生成填色步骤
  B. <tag>/*.svg（直接放在 tag 目录下）    → 当作 color SVG，深色路径=线稿，彩色路径=填色

★ 新增：长路径按弧长拆分（参考 2.py 的分段绘制思路），回放时逐段生长而非瞬间画完。
"""
import json
import os
import re
import sys
import math
from collections import defaultdict
from svgelements import SVG, Path, Shape, Move, Close, Line, Color
from PIL import Image, ImageDraw

# ==================== 配置 ====================
SRC_ROOT = r"C:\Users\epro\Downloads\hiroshima\cocomaterial_svg"
OUT_ROOT = r"C:\Users\epro\Downloads\hiroshima\cocomaterial"
OVERWRITE = True
TARGET_SIZE = 256
SAMPLES_PER_SEG = 10
SIMPLIFY_EPS = 1
FILL_SIMPLIFY_EPS = 0.5
STROKE_WIDTH = 1.5
PATHS_PER_STEP = 1
PADDING = 8
BG_COLOR = (255, 255, 255, 255)
THUMB_SIZE = 256
JSON_STROKE_COLOR = "#333333"
JSON_FILL = "none"
DARK_THRESHOLD = 80  # RGB 三分量都 < 此值视为深色（线稿）

# ★ 长路径拆分配置
SPLIT_LONG_PATHS = True      # 是否启用长路径拆分
MAX_SEGMENT_LENGTH = 40      # 每段最大弧长（画布像素），越小切得越碎，回放越细腻

TAG_NAME_MAP = {
    "others": "精选",
    "animals": "动物", "plants": "植物", "food": "食物",
    "people": "人物", "objects": "物品", "nature": "自然",
    "transport": "交通", "sports": "运动", "weather": "天气",
    "family": "家庭", "Buildings": "建筑", "Read": "阅读",
}
# =============================================

def dist_point_seg(p, a, b):
    x, y = p; x1, y1 = a; x2, y2 = b
    dx, dy = x2 - x1, y2 - y1
    if dx == 0 and dy == 0: return math.hypot(x - x1, y - y1)
    t = ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)
    t = max(0.0, min(1.0, t))
    return math.hypot(x - (x1 + t * dx), y - (y1 + t * dy))

def rdp(points, eps):
    if eps <= 0 or len(points) < 3: return points
    keep = [False] * len(points); keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1: continue
        max_d, idx = 0.0, -1
        for k in range(i + 1, j):
            d = dist_point_seg(points[k], points[i], points[j])
            if d > max_d: max_d, idx = d, k
        if idx != -1 and max_d > eps:
            keep[idx] = True
            stack.append((i, idx)); stack.append((idx, j))
    return [p for p, k in zip(points, keep) if k]

def color_to_hex(val, default):
    if val is None: return default
    if isinstance(val, Color):
        return val.hex
    if isinstance(val, str):
        v = val.strip().lower()
        if v == "none": return "none"
        return v
    return default

def is_dark_color(hex_color):
    """RGB 三分量都 < DARK_THRESHOLD → 深色（线稿）"""
    if not hex_color or hex_color == "none":
        return False
    try:
        h = hex_color.lstrip('#')
        if len(h) == 3:
            h = ''.join(c * 2 for c in h)
        if len(h) != 6:
            return False
        r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
        return r < DARK_THRESHOLD and g < DARK_THRESHOLD and b < DARK_THRESHOLD
    except Exception:
        return False

def _normalize_paths(raw_paths, simplify_eps):
    """包围盒归一化 + RDP 简化 + 去重"""
    if not raw_paths: return []
    xs = [p[0] for path in raw_paths for p in path["points"]]
    ys = [p[1] for path in raw_paths for p in path["points"]]
    minx, maxx = min(xs), max(xs)
    miny, maxy = min(ys), max(ys)
    w, h = maxx - minx, maxy - miny
    if w <= 0 or h <= 0: return []
    inner = TARGET_SIZE - 2 * PADDING
    scale = inner / max(w, h)
    ox = (TARGET_SIZE - w * scale) / 2 - minx * scale
    oy = (TARGET_SIZE - h * scale) / 2 - miny * scale
    result = []
    for path in raw_paths:
        norm = [[round(x * scale + ox, 2), round(y * scale + oy, 2)] for x, y in path["points"]]
        norm = rdp(norm, simplify_eps)
        dedup = [norm[0]]
        for p in norm[1:]:
            if p != dedup[-1]: dedup.append(p)
        path["points"] = dedup
        result.append(path)
    return result

def split_long_path(points, max_seg_len=MAX_SEGMENT_LENGTH):
    """
    ★ 把一条路径按弧长切分成多段。
    - 每段长度不超过 max_seg_len（画布像素）
    - 相邻段共享端点（避免回放时出现缺口）
    - 短路径（总长 <= max_seg_len）原样返回
    """
    if len(points) < 2:
        return [points]
    
    # 计算累积弧长
    cum_len = [0.0]
    for i in range(1, len(points)):
        d = math.hypot(points[i][0] - points[i-1][0], points[i][1] - points[i-1][1])
        cum_len.append(cum_len[-1] + d)
    total = cum_len[-1]
    
    if total <= max_seg_len:
        return [points]
    
    segments = []
    seg_start_idx = 0
    
    # 按 max_seg_len 的整数倍切分
    n_segs = max(2, int(math.ceil(total / max_seg_len)))
    seg_len = total / n_segs
    
    for k in range(1, n_segs):
        target = k * seg_len
        # 找到累积弧长首次 >= target 的点
        cut_idx = seg_start_idx
        for i in range(seg_start_idx, len(points)):
            if cum_len[i] >= target:
                cut_idx = i
                break
        
        # 切出一段：[seg_start_idx, cut_idx]（含两端）
        seg = points[seg_start_idx:cut_idx + 1]
        if len(seg) >= 2:
            segments.append(seg)
        seg_start_idx = cut_idx  # 下一段从切点开始（共享端点）
    
    # 最后一段
    last_seg = points[seg_start_idx:]
    if len(last_seg) >= 2:
        segments.append(last_seg)
    
    return segments

def extract_line_paths(svg_path):
    """提取线稿路径（开放路径，用于轮廓步骤）"""
    try:
        svg = SVG.parse(svg_path)
    except Exception as e:
        raise RuntimeError(f"解析 SVG 失败: {e}")
    raw_paths = []
    for element in svg.elements():
        if not isinstance(element, Shape): continue
        try:
            path_obj = element if isinstance(element, Path) else Path(element)
            subpaths = list(path_obj.as_subpaths())
        except Exception:
            continue
        for sub in subpaths:
            pts = []
            for seg in sub:
                if isinstance(seg, (Move, Close)): continue
                if isinstance(seg, Line):
                    try: pts.append([float(seg.end.x), float(seg.end.y)])
                    except Exception: pass
                else:
                    for i in range(1, SAMPLES_PER_SEG + 1):
                        t = i / float(SAMPLES_PER_SEG)
                        try:
                            pt = seg.point(t)
                            pts.append([float(pt.x), float(pt.y)])
                        except Exception: pass
            if len(pts) >= 2:
                raw_paths.append({"points": pts})
    
    normalized = _normalize_paths(raw_paths, SIMPLIFY_EPS)
    
    # ★ 拆分长路径
    if SPLIT_LONG_PATHS:
        result = []
        for p in normalized:
            segs = split_long_path(p["points"])
            for seg in segs:
                result.append({"points": seg})
        return result
    
    return normalized

def extract_fill_paths(svg_path):
    """提取填色路径（封闭多边形，用于填色步骤）"""
    try:
        svg = SVG.parse(svg_path)
    except Exception as e:
        raise RuntimeError(f"解析 SVG 失败: {e}")
    raw_paths = []
    for element in svg.elements():
        if not isinstance(element, Shape): continue
        fill_val = element.values.get('fill', getattr(element, 'fill', None))
        fill_color = color_to_hex(fill_val, "none")
        if fill_color == "none":
            continue
        try:
            path_obj = element if isinstance(element, Path) else Path(element)
            subpaths = list(path_obj.as_subpaths())
        except Exception:
            continue
        for sub in subpaths:
            pts = []
            start_pt = None
            for seg in sub:
                if isinstance(seg, Move):
                    try: start_pt = [float(seg.end.x), float(seg.end.y)]
                    except Exception: start_pt = None
                    continue
                if isinstance(seg, Close):
                    if start_pt is not None and pts and pts[-1] != start_pt:
                        pts.append(start_pt)
                    continue
                if isinstance(seg, Line):
                    try: pts.append([float(seg.end.x), float(seg.end.y)])
                    except Exception: pass
                else:
                    for i in range(1, SAMPLES_PER_SEG + 1):
                        t = i / float(SAMPLES_PER_SEG)
                        try:
                            pt = seg.point(t)
                            pts.append([float(pt.x), float(pt.y)])
                        except Exception: pass
            if len(pts) >= 3:
                if pts[0] != pts[-1]:
                    pts.append(pts[0])
                raw_paths.append({"points": pts, "fill": fill_color})
    # ★ 填色路径不拆分（多边形填充一次性出现）
    return _normalize_paths(raw_paths, FILL_SIMPLIFY_EPS)

def extract_paths_from_color_svg(svg_path):
    """
    从 color SVG 提取路径，并按颜色分类：
    - 深色路径（线稿）→ line_paths
    - 彩色路径（填色）→ fill_paths
    """
    try:
        svg = SVG.parse(svg_path)
    except Exception as e:
        raise RuntimeError(f"解析 SVG 失败: {e}")
    line_raw = []
    fill_raw = []
    for element in svg.elements():
        if not isinstance(element, Shape): continue
        fill_val = element.values.get('fill', getattr(element, 'fill', None))
        fill_color = color_to_hex(fill_val, "none")
        if fill_color == "none":
            continue
        try:
            path_obj = element if isinstance(element, Path) else Path(element)
            subpaths = list(path_obj.as_subpaths())
        except Exception:
            continue
        for sub in subpaths:
            pts = []
            start_pt = None
            for seg in sub:
                if isinstance(seg, Move):
                    try: start_pt = [float(seg.end.x), float(seg.end.y)]
                    except Exception: start_pt = None
                    continue
                if isinstance(seg, Close):
                    if start_pt is not None and pts and pts[-1] != start_pt:
                        pts.append(start_pt)
                    continue
                if isinstance(seg, Line):
                    try: pts.append([float(seg.end.x), float(seg.end.y)])
                    except Exception: pass
                else:
                    for i in range(1, SAMPLES_PER_SEG + 1):
                        t = i / float(SAMPLES_PER_SEG)
                        try:
                            pt = seg.point(t)
                            pts.append([float(pt.x), float(pt.y)])
                        except Exception: pass
            if len(pts) >= 2:
                if len(pts) >= 3 and pts[0] != pts[-1]:
                    pts.append(pts[0])
                path_data = {"points": pts, "fill": fill_color}
                if is_dark_color(fill_color):
                    line_raw.append(path_data)
                else:
                    fill_raw.append(path_data)
    
    line_paths = _normalize_paths(line_raw, SIMPLIFY_EPS)
    fill_paths = _normalize_paths(fill_raw, FILL_SIMPLIFY_EPS)
    
    # ★ 只拆分线稿路径，填色路径不拆
    if SPLIT_LONG_PATHS:
        split_line = []
        for p in line_paths:
            segs = split_long_path(p["points"])
            for seg in segs:
                split_line.append({"points": seg, "fill": p.get("fill", "none")})
        line_paths = split_line
    
    return line_paths, fill_paths

def draw_thumbnail(case, out_png):
    img = Image.new("RGBA", (THUMB_SIZE, THUMB_SIZE), BG_COLOR)
    draw = ImageDraw.Draw(img)
    scale = (THUMB_SIZE - 2 * PADDING) / TARGET_SIZE
    ox = oy = PADDING
    for step in case.get("steps", []):
        for stroke in step.get("strokes", []):
            pts = [(x * scale + ox, y * scale + oy) for x, y in stroke["points"]]
            if len(pts) < 2: continue
            fill_color = stroke.get("fill", "none")
            line_color = stroke.get("color", "#333333")
            w = max(1, int(round(stroke.get("width", STROKE_WIDTH) * scale)))
            if fill_color and fill_color != "none" and len(pts) >= 3:
                try: draw.polygon(pts, fill=fill_color)
                except Exception: pass
            if line_color and line_color != "none":
                draw.line(pts, fill=line_color, width=w, joint="curve")
    img.save(out_png, "PNG", optimize=True)

def build_fill_steps(fill_paths):
    """按颜色分组，一色一步"""
    if not fill_paths:
        return []
    by_color = defaultdict(list)
    for p in fill_paths:
        by_color[p["fill"]].append(p)
    steps = []
    for color, paths in by_color.items():
        strokes = []
        for p in paths:
            strokes.append({
                "width": 0,
                "color": "none",
                "fill": color,
                "points": p["points"]
            })
        steps.append({"id": 0, "tip": "", "strokes": strokes})
    return steps

def build_outline_steps(line_paths):
    """每条路径一步"""
    steps = []
    for j in range(0, len(line_paths), PATHS_PER_STEP):
        group = line_paths[j:j + PATHS_PER_STEP]
        steps.append({
            "id": len(steps) + 1, "tip": "",
            "strokes": [{
                "width": STROKE_WIDTH,
                "color": JSON_STROKE_COLOR,
                "fill": JSON_FILL,
                "points": p["points"]
            } for p in group]
        })
    return steps

# ==================== 模式 A：双目录（line + color）====================
def process_case_dual(line_svg, color_svg, case_id, fn_base, tag, out_dir):
    """line 生成轮廓步骤，color 生成填色步骤"""
    case_path = os.path.join(out_dir, f"{case_id}.json")
    png_path = os.path.join(out_dir, f"{case_id}.png")

    # 1. 轮廓步骤（来自 line SVG）
    line_paths = extract_line_paths(line_svg)
    if not line_paths:
        print(f"    [警告] {fn_base}: 线稿无有效路径")
    outline_steps = build_outline_steps(line_paths)

    # 2. 填色步骤（来自 color SVG，按颜色分组）
    fill_paths = extract_fill_paths(color_svg) if os.path.exists(color_svg) else []
    if not fill_paths and os.path.exists(color_svg):
        print(f"    [提示] {fn_base}: 彩色 SVG 中未提取到有效填色区域")
    fill_steps = build_fill_steps(fill_paths)

    # 3. 合并
    all_steps = outline_steps + fill_steps
    for idx, st in enumerate(all_steps, 1):
        st["id"] = idx

    if not all_steps:
        return None, "无有效步骤"

    n = len(all_steps)
    difficulty = 1 if n <= 6 else (2 if n <= 12 else 3)

    case_json = {
        "id": case_id,
        "name": fn_base,
        "tags": [TAG_NAME_MAP.get(tag, tag), tag],
        "difficulty": difficulty,
        "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE],
        "thumbnail": f"{tag}/{case_id}.png",
        "steps": all_steps
    }
    with open(case_path, "w", encoding="utf-8") as f:
        json.dump(case_json, f, ensure_ascii=False, separators=(",", ":"))
    draw_thumbnail(case_json, png_path)

    return case_json, f"轮廓 {len(outline_steps)} 步 + 填色 {len(fill_steps)} 步 = {len(all_steps)} 步"

# ==================== 模式 B：单目录（直接 svg 当 color）====================
def process_case_single(svg_path, case_id, fn_base, tag, out_dir):
    """从 color SVG 中识别深色路径作线稿、彩色路径作填色"""
    case_path = os.path.join(out_dir, f"{case_id}.json")
    png_path = os.path.join(out_dir, f"{case_id}.png")

    line_paths, fill_paths = extract_paths_from_color_svg(svg_path)
    if not line_paths and not fill_paths:
        return None, "无有效路径"

    outline_steps = build_outline_steps(line_paths)
    fill_steps = build_fill_steps(fill_paths)

    all_steps = outline_steps + fill_steps
    for idx, st in enumerate(all_steps, 1):
        st["id"] = idx

    n = len(all_steps)
    difficulty = 1 if n <= 6 else (2 if n <= 12 else 3)

    case_json = {
        "id": case_id,
        "name": fn_base,
        "tags": [TAG_NAME_MAP.get(tag, tag), tag],
        "difficulty": difficulty,
        "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE],
        "thumbnail": f"{tag}/{case_id}.png",
        "steps": all_steps
    }
    with open(case_path, "w", encoding="utf-8") as f:
        json.dump(case_json, f, ensure_ascii=False, separators=(",", ":"))
    draw_thumbnail(case_json, png_path)

    return case_json, f"深色线稿 {len(outline_steps)} 步 + 彩色填色 {len(fill_steps)} 步 = {len(all_steps)} 步"

# ==================== 主流程 ====================
def process_tag(tag, tag_src_dir):
    out_dir = os.path.join(OUT_ROOT, tag)
    os.makedirs(out_dir, exist_ok=True)

    line_dir = os.path.join(tag_src_dir, "line")
    color_dir = os.path.join(tag_src_dir, "color")
    has_dual = os.path.isdir(line_dir)  # 有 line 目录就走双目录模式

    if has_dual:
        # 模式 A：line + color
        svg_files = sorted(f for f in os.listdir(line_dir) if f.lower().endswith(".svg"))
        mode_label = "双目录(line+color)"
    else:
        # 模式 B：直接读 tag 目录下的 svg
        svg_files = sorted(
            f for f in os.listdir(tag_src_dir)
            if f.lower().endswith(".svg") and os.path.isfile(os.path.join(tag_src_dir, f))
        )
        mode_label = "单目录(color-only)"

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
                    existing_case = json.load(f)
                items.append({
                    "id": existing_case.get("id", case_id),
                    "name": existing_case.get("name", case_id),
                    "thumbnail": f"{tag}/{case_id}.png",
                    "difficulty": existing_case.get("difficulty", 1),
                    "stepCount": len(existing_case.get("steps", []))
                })
            except Exception as e:
                print(f"  [{i}/{len(svg_files)}] [警告] 读取已存在文件失败 {case_id}: {e}")
            continue

        try:
            if has_dual:
                line_svg = os.path.join(line_dir, fn)
                color_svg = os.path.join(color_dir, fn)
                case_json, info = process_case_dual(line_svg, color_svg, case_id, fn_base, tag, out_dir)
            else:
                svg_path = os.path.join(tag_src_dir, fn)
                case_json, info = process_case_single(svg_path, case_id, fn_base, tag, out_dir)

            if case_json is None:
                print(f"  [{i}/{len(svg_files)}] [跳过] {fn}: {info}")
                fail += 1
                continue

            items.append({
                "id": case_id, "name": case_json["name"],
                "thumbnail": f"{tag}/{case_id}.png",
                "difficulty": case_json["difficulty"],
                "stepCount": len(case_json["steps"])
            })
            done += 1
            print(f"  [{i}/{len(svg_files)}] {case_id}: {info}")
        except Exception as e:
            print(f"  [{i}/{len(svg_files)}] [失败] {fn}: {e}")
            fail += 1

    cat_index = {
        "category": tag, "name": TAG_NAME_MAP.get(tag, tag),
        "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE],
        "count": len(items), "items": items
    }
    with open(os.path.join(out_dir, "index.json"), "w", encoding="utf-8") as f:
        json.dump(cat_index, f, ensure_ascii=False, separators=(",", ":"))
    print(f"[{tag}] 模式={mode_label} | 转换 {done}, 跳过 {skip}, 失败 {fail}, 共 {len(items)} 条\n")

def main():
    try: sys.stdout.reconfigure(encoding="utf-8")
    except Exception: pass
    if not os.path.isdir(SRC_ROOT): return
    tags = sorted(d for d in os.listdir(SRC_ROOT) if os.path.isdir(os.path.join(SRC_ROOT, d)))
    if not tags: return
    os.makedirs(OUT_ROOT, exist_ok=True)
    for tag in tags:
        process_tag(tag, os.path.join(SRC_ROOT, tag))
    print("=" * 50)
    print("转换结束。请运行 build_index.py 生成总索引。")

if __name__ == "__main__":
    main()