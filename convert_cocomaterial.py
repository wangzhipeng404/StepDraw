#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
将 cocomaterial_svg/<tag>/ 下的 SVG 转成本项目结构。

★ 核心修复：
  1. 修复 NameError (exp_fill 未定义)。
  2. ★ 严格计算并应用 transform 矩阵（解决鮟鱇鱼/鹿坐标错位）。
  3. 顺序：隐式描边 → 显式描边 → 隐式填充 → 显式填充(先彩后黑)。
"""
import json
import os
import re
import sys
import math
import xml.etree.ElementTree as ET
from collections import defaultdict
from svgelements import SVG, Path, Shape, Move, Close, Line, Color, Matrix
from PIL import Image, ImageDraw

# ==================== 配置 ====================
SRC_ROOT = r"C:\Users\epro\Downloads\hiroshima\cocomaterial_test"
OUT_ROOT = r"C:\Users\epro\Downloads\hiroshima\cocomaterial_out"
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
LINE_ART_THRESHOLD = 30

SPLIT_LONG_PATHS = True
MAX_SEGMENT_LENGTH = 40
SPLIT_FILL = True
FILL_SLICE_HEIGHT = 15

TAG_NAME_MAP = {
    "others": "精选", "animals": "动物", "plants": "植物", "food": "食物",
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
            keep[idx] = True; stack.append((i, idx)); stack.append((idx, j))
    return [p for p, k in zip(points, keep) if k]

def color_to_hex(val, default):
    if val is None: return default
    if isinstance(val, Color): return val.hex
    if isinstance(val, str):
        v = val.strip().lower()
        return "none" if v == "none" else v
    return default

def is_dark_color(hex_color):
    if not hex_color or hex_color == "none": return False
    try:
        h = hex_color.lstrip('#')
        if len(h) == 3: h = ''.join(c * 2 for c in h)
        if len(h) != 6: return False
        r, g, b = int(h[0:2],16), int(h[2:4],16), int(h[4:6],16)
        return r < LINE_ART_THRESHOLD and g < LINE_ART_THRESHOLD and b < LINE_ART_THRESHOLD
    except Exception: return False

def is_background_color(hex_color):
    if not hex_color or hex_color == "none": return False
    try:
        h = hex_color.lstrip('#')
        if len(h) == 3: h = ''.join(c * 2 for c in h)
        if len(h) != 6: return False
        r, g, b = int(h[0:2],16), int(h[2:4],16), int(h[4:6],16)
        return r > 240 and g > 240 and b > 240
    except Exception: return False

# ==================== ★ 核心：读取原始属性 + 应用 Transform ====================
def load_original_attrs(svg_path):
    """用 xml.etree 读取原始 fill/stroke 属性（判断显式/隐式）"""
    try:
        tree = ET.parse(svg_path)
        root = tree.getroot()
    except Exception: return None
    paths = root.findall('.//{http://www.w3.org/2000/svg}path')
    if not paths: paths = root.findall('.//path')
    return [{'fill': p.get('fill'), 'stroke': p.get('stroke')} for p in paths]

def get_transform_matrix(element):
    """★ 获取并解包 transform 矩阵为 (a,b,c,d,e,f)"""
    t = getattr(element, 'transform', None)
    if t is None: return 1.0, 0.0, 0.0, 1.0, 0.0, 0.0
    try:
        # svgelements 的 Matrix 对象支持属性访问
        return float(t.a), float(t.b), float(t.c), float(t.d), float(t.e), float(t.f)
    except Exception:
        pass
    try:
        a, b, c, d, e, f = t
        return float(a), float(b), float(c), float(d), float(e), float(f)
    except Exception:
        pass
    return 1.0, 0.0, 0.0, 1.0, 0.0, 0.0

def apply_transform(a, b, c, d, e, f, x, y):
    """★ 应用仿射变换"""
    return a * x + c * y + e, b * x + d * y + f

def extract_paths_semantic(svg_path):
    """
    提取路径，★ 严格应用 transform，并标记显式/隐式。
    """
    try:
        svg = SVG.parse(svg_path)
    except Exception as e:
        raise RuntimeError(f"解析 SVG 失败：{e}")

    orig_attrs = load_original_attrs(svg_path)
    raw_items = []
    shape_idx = 0

    for element in svg.elements():
        if not isinstance(element, Shape): continue

        # 1. 获取原始属性（判断显式/隐式）
        if orig_attrs is not None and shape_idx < len(orig_attrs):
            oa = orig_attrs[shape_idx]
            has_explicit_fill = oa['fill'] is not None
            has_explicit_stroke = oa['stroke'] is not None
        else:
            has_explicit_fill = True
            has_explicit_stroke = False
        shape_idx += 1

        # 2. 获取计算后的颜色
        fill_val = element.values.get('fill', getattr(element, 'fill', None))
        stroke_val = element.values.get('stroke', getattr(element, 'stroke', None))
        fill_color = color_to_hex(fill_val, "none")
        stroke_color = color_to_hex(stroke_val, "none")

        if fill_color == "none" or is_background_color(fill_color): fill_color = "none"
        if stroke_color == "none": stroke_color = "none"
        if fill_color == "none" and stroke_color == "none": continue

        # 3. ★ 获取 Transform 矩阵
        a, b, c, d, e, f = get_transform_matrix(element)

        try:
            path_obj = element if isinstance(element, Path) else Path(element)
            subpaths = list(path_obj.as_subpaths())
        except Exception: continue

        for sub in subpaths:
            pts = []
            for seg in sub:
                if isinstance(seg, (Move, Close)): continue
                if isinstance(seg, Line):
                    try:
                        x, y = float(seg.end.x), float(seg.end.y)
                        tx, ty = apply_transform(a, b, c, d, e, f, x, y)
                        pts.append([tx, ty])
                    except Exception: pass
                else:
                    # 曲线采样
                    for i in range(1, SAMPLES_PER_SEG + 1):
                        t = i / float(SAMPLES_PER_SEG)
                        try:
                            pt = seg.point(t)
                            x, y = float(pt.x), float(pt.y)
                            tx, ty = apply_transform(a, b, c, d, e, f, x, y)
                            pts.append([tx, ty])
                        except Exception: pass
            
            if len(pts) < 2: continue

            # 4. 分类存储
            if fill_color != "none":
                fp = list(pts)
                if len(fp) >= 3 and fp[0] != fp[-1]: fp.append(fp[0])
                if len(fp) >= 3:
                    raw_items.append({
                        "type": "fill", "color": fill_color, "points": fp,
                        "has_explicit_fill": has_explicit_fill,
                        "has_explicit_stroke": has_explicit_stroke,
                    })
            if stroke_color != "none":
                raw_items.append({
                    "type": "stroke", "color": stroke_color, "points": list(pts),
                    "has_explicit_fill": has_explicit_fill,
                    "has_explicit_stroke": has_explicit_stroke,
                })
    return raw_items

def normalize_ordered_paths(raw_items, eps):
    """联合归一化"""
    if not raw_items: return []
    all_points = [p for item in raw_items for p in item["points"]]
    if not all_points: return []
    xs = [p[0] for p in all_points]; ys = [p[1] for p in all_points]
    minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
    w, h = maxx-minx, maxy-miny
    if w <= 0 or h <= 0: return []
    inner = TARGET_SIZE - 2*PADDING
    scale = inner / max(w, h)
    ox = (TARGET_SIZE - w*scale)/2 - minx*scale
    oy = (TARGET_SIZE - h*scale)/2 - miny*scale
    
    result = []
    for item in raw_items:
        norm = [[round(x*scale+ox,2), round(y*scale+oy,2)] for x,y in item["points"]]
        norm = rdp(norm, eps)
        dedup = [norm[0]]
        for p in norm[1:]:
            if p != dedup[-1]: dedup.append(p)
        if item["type"] == "fill":
            if len(dedup) >= 3 and dedup[0] != dedup[-1]: dedup.append(dedup[0])
            if len(dedup) >= 3: result.append({**item, "points": dedup})
        else:
            if len(dedup) >= 2: result.append({**item, "points": dedup})
    return result

def split_long_path(points, max_seg_len=MAX_SEGMENT_LENGTH):
    if len(points) < 2: return [points]
    cum = [0.0]
    for i in range(1, len(points)):
        cum.append(cum[-1] + math.hypot(points[i][0]-points[i-1][0], points[i][1]-points[i-1][1]))
    total = cum[-1]
    if total <= max_seg_len: return [points]
    segs = []; start = 0
    n = max(2, int(math.ceil(total/max_seg_len))); sl = total/n
    for k in range(1, n):
        target = k*sl; cut = start
        for i in range(start, len(points)):
            if cum[i] >= target: cut = i; break
        s = points[start:cut+1]
        if len(s) >= 2: segs.append(s)
        start = cut
    last = points[start:]
    if len(last) >= 2: segs.append(last)
    return segs

def split_fill_polygon(points, step_h=FILL_SLICE_HEIGHT):
    if len(points) < 3: return [points]
    ys = [p[1] for p in points]; ymin, ymax = min(ys), max(ys)
    if ymax - ymin < step_h: return [points]
    n = max(2, int(math.ceil((ymax-ymin)/step_h))); sh = (ymax-ymin)/n
    out = []
    for i in range(n):
        y0 = ymin+i*sh; y1 = ymin+(i+1)*sh
        x0s, x1s = [], []
        for j in range(len(points)):
            p1, p2 = points[j], points[(j+1)%len(points)]
            ya, yb = p1[1], p2[1]
            for yt, xl in [(y0,x0s),(y1,x1s)]:
                if (ya<=yt<=yb) or (yb<=yt<=ya):
                    if abs(yb-ya) > 1e-6:
                        t = (yt-ya)/(yb-ya); xl.append(p1[0]+t*(p2[0]-p1[0]))
        x0s.sort(); x1s.sort()
        if len(x0s)%2==1 and len(x0s)>1: x0s.pop()
        if len(x1s)%2==1 and len(x1s)>1: x1s.pop()
        for k in range(min(len(x0s)//2, len(x1s)//2)):
            out.append([[x0s[2*k],y0],[x0s[2*k+1],y0],[x1s[2*k+1],y1],[x1s[2*k],y1],[x0s[2*k],y0]])
    return out if out else [points]

def draw_thumbnail(steps, out_png):
    img = Image.new("RGBA", (THUMB_SIZE,THUMB_SIZE), BG_COLOR)
    draw = ImageDraw.Draw(img)
    scale = (THUMB_SIZE-2*PADDING)/TARGET_SIZE; ox=oy=PADDING
    for step in steps:
        for s in step.get("strokes", []):
            pts = [(x*scale+ox, y*scale+oy) for x,y in s["points"]]
            if len(pts) < 2: continue
            fc = s.get("fill","none"); lc = s.get("color","#333333")
            w = max(1, int(round(s.get("width",STROKE_WIDTH)*scale)))
            if fc and fc!="none" and len(pts)>=3:
                try: draw.polygon(pts, fill=fc)
                except Exception: pass
            if lc and lc!="none":
                draw.line(pts, fill=lc, width=w, joint="curve")
    img.save(out_png, "PNG", optimize=True)

# ==================== ★ 步骤构建（修复 NameError + 正确排序）====================
def build_steps_in_order(norm_items):
    # 1. 分类
    implicit_strokes = [it for it in norm_items if it["type"]=="stroke" and not it.get("has_explicit_stroke", False)]
    explicit_strokes = [it for it in norm_items if it["type"]=="stroke" and it.get("has_explicit_stroke", False)]
    implicit_fills = [it for it in norm_items if it["type"]=="fill" and not it.get("has_explicit_fill", False)]
    explicit_fills = [it for it in norm_items if it["type"]=="fill" and it.get("has_explicit_fill", False)]

    steps = []

    def add_stroke(it):
        if SPLIT_LONG_PATHS:
            for seg in split_long_path(it["points"]):
                steps.append({"id":0,"tip":"","strokes":[{"width":STROKE_WIDTH,"color":it["color"],"fill":"none","points":seg}]})
        else:
            steps.append({"id":0,"tip":"","strokes":[{"width":STROKE_WIDTH,"color":it["color"],"fill":"none","points":it["points"]}]})

    def add_fill(it):
        if SPLIT_FILL and not is_dark_color(it["color"]):
            for sub in split_fill_polygon(it["points"]):
                steps.append({"id":0,"tip":"","strokes":[{"width":0,"color":"none","fill":it["color"],"points":sub}]})
        else:
            steps.append({"id":0,"tip":"","strokes":[{"width":0,"color":"none","fill":it["color"],"points":it["points"]}]})

    # 2. 按顺序添加
    for it in implicit_strokes: add_stroke(it)   # 1. 隐式描边
    for it in explicit_strokes: add_stroke(it)   # 2. 显式描边
    for it in implicit_fills: add_fill(it)       # 3. 隐式填充
    
    # 4. 显式填充：★ 先彩色，后黑色（防止光晕盖住线稿）
    colored_explicit = [it for it in explicit_fills if not is_dark_color(it["color"])]
    dark_explicit = [it for it in explicit_fills if is_dark_color(it["color"])]
    for it in colored_explicit: add_fill(it)
    for it in dark_explicit: add_fill(it)

    for idx, st in enumerate(steps, 1): st["id"] = idx
    return steps

def process_svg(svg_path, case_id, fn_base, tag, out_dir):
    case_path = os.path.join(out_dir, f"{case_id}.json")
    png_path = os.path.join(out_dir, f"{case_id}.png")
    
    raw_items = extract_paths_semantic(svg_path)
    if not raw_items: return None, "无有效路径"
    
    norm_items = normalize_ordered_paths(raw_items, SIMPLIFY_EPS)
    if not norm_items: return None, "归一化后无有效路径"
    
    steps = build_steps_in_order(norm_items)
    if not steps: return None, "无有效步骤"
    
    n = len(steps); difficulty = 1 if n<=6 else (2 if n<=12 else 3)
    case_json = {
        "id": case_id, "name": fn_base,
        "tags": [TAG_NAME_MAP.get(tag,tag), tag],
        "difficulty": difficulty, "viewBox": [0,0,TARGET_SIZE,TARGET_SIZE],
        "thumbnail": f"{tag}/{case_id}.png", "steps": steps
    }
    with open(case_path,"w",encoding="utf-8") as f:
        json.dump(case_json, f, ensure_ascii=False, separators=(",",":"))
    draw_thumbnail(steps, png_path)
    
    counts = {
        "隐式描边": sum(1 for it in norm_items if it["type"]=="stroke" and not it["has_explicit_stroke"]),
        "显式描边": sum(1 for it in norm_items if it["type"]=="stroke" and it["has_explicit_stroke"]),
        "隐式填充": sum(1 for it in norm_items if it["type"]=="fill" and not it["has_explicit_fill"]),
        "显式填充": sum(1 for it in norm_items if it["type"]=="fill" and it["has_explicit_fill"]),
    }
    info = " + ".join(f"{k} {v}" for k,v in counts.items())
    return case_json, f"{info} = {len(steps)} 步"

def process_tag(tag, tag_src_dir):
    out_dir = os.path.join(OUT_ROOT, tag); os.makedirs(out_dir, exist_ok=True)
    line_dir = os.path.join(tag_src_dir,"line"); color_dir = os.path.join(tag_src_dir,"color")
    if os.path.isdir(color_dir): svg_dir, mode_label = color_dir, "color 目录"
    elif os.path.isdir(line_dir): svg_dir, mode_label = line_dir, "line 目录"
    else: svg_dir, mode_label = tag_src_dir, "直接 svg"
    
    svg_files = sorted(f for f in os.listdir(svg_dir) if f.lower().endswith(".svg") and os.path.isfile(os.path.join(svg_dir,f)))
    if not svg_files:
        print(f"[跳过] {tag}: 没有可处理的 SVG 文件"); return
    
    items, done, skip, fail = [], 0, 0, 0
    for i, fn in enumerate(svg_files, 1):
        case_id = re.sub(r"[^\w-]","_", os.path.splitext(fn)[0]).strip("_") or "case"
        fn_base = os.path.splitext(fn)[0]
        case_path = os.path.join(out_dir, f"{case_id}.json")
        
        if not OVERWRITE and os.path.exists(case_path):
            skip += 1
            try:
                with open(case_path,"r",encoding="utf-8") as f: ec = json.load(f)
                items.append({"id":ec.get("id",case_id),"name":ec.get("name",case_id),
                              "thumbnail":f"{tag}/{case_id}.png","difficulty":ec.get("difficulty",1),
                              "stepCount":len(ec.get("steps",[]))})
            except Exception as e: print(f"  [{i}/{len(svg_files)}] [警告] 读取失败 {case_id}: {e}")
            continue
        
        try:
            case_json, info = process_svg(os.path.join(svg_dir,fn), case_id, fn_base, tag, out_dir)
            if case_json is None:
                print(f"  [{i}/{len(svg_files)}] [跳过] {fn}: {info}"); fail += 1; continue
            items.append({"id":case_id,"name":case_json["name"],"thumbnail":f"{tag}/{case_id}.png",
                          "difficulty":case_json["difficulty"],"stepCount":len(case_json["steps"])})
            done += 1
            print(f"  [{i}/{len(svg_files)}] {case_id}: {info}")
        except Exception as e:
            print(f"  [{i}/{len(svg_files)}] [失败] {fn}: {e}"); fail += 1
    
    cat_index = {"category":tag,"name":TAG_NAME_MAP.get(tag,tag),
                 "viewBox":[0,0,TARGET_SIZE,TARGET_SIZE],"count":len(items),"items":items}
    with open(os.path.join(out_dir,"index.json"),"w",encoding="utf-8") as f:
        json.dump(cat_index, f, ensure_ascii=False, separators=(",",":"))
    print(f"[{tag}] 模式={mode_label} | 转换 {done}, 跳过 {skip}, 失败 {fail}, 共 {len(items)} 条\n")

def main():
    try: sys.stdout.reconfigure(encoding="utf-8")
    except Exception: pass
    if not os.path.isdir(SRC_ROOT): return
    tags = sorted(d for d in os.listdir(SRC_ROOT) if os.path.isdir(os.path.join(SRC_ROOT,d)))
    if not tags: return
    os.makedirs(OUT_ROOT, exist_ok=True)
    for tag in tags: process_tag(tag, os.path.join(SRC_ROOT, tag))
    print("="*50); print("转换结束。")

if __name__ == "__main__":
    main()