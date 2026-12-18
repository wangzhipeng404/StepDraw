#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
双轨制（兼容版：保图层顺序 + 修复黑块 + 防崩溃的缩略图渲染）
"""
import json
import os
import re
import sys
import math
import io
from svgelements import SVG, Path, Shape, Move, Close, Line, Color, Matrix
from PIL import Image, ImageDraw, ImageColor

# ==================== 路径与 IO 配置 ====================
# 源 SVG 文件夹路径（脚本会遍历该目录下的所有 tag 子文件夹）
SRC_ROOT = r"D:\downloads\hiroshima\cocomaterial_svg"

# 转换后 JSON 和 PNG 缩略图的输出路径
OUT_ROOT = r"D:\downloads\hiroshima\cocomaterial_svg_out"

# 是否覆盖已存在的文件：
# 取值范围：True, False
# True  = 强制重新转换并覆盖旧文件
# False = 如果目标 JSON 已存在，则跳过该 SVG
OVERWRITE = True


# ==================== 画布与归一化配置 ====================
# 目标画布的最大边长（最终输出的 viewBox 为 0 0 TARGET_SIZE TARGET_SIZE）
# 取值范围：整数，建议 256, 512, 1024
TARGET_SIZE = 256

# 曲线采样精度：将贝塞尔曲线离散化为折线时，每段切分出的采样点数量。
# 取值范围：整数，建议 10 ~ 50
# （值越大，老前端画出来的线越圆滑，但 JSON 体积也会随之增大）
SAMPLES_PER_SEG = 20       

# RDP 简化容差（像素）：用于过滤折线上多余的点。
# 取值范围：浮点数，建议 0.1 ~ 2.0
# （数值越大，线条越简化、节点越少；数值越小，保留的细节越多。风景图建议 0.2）
SIMPLIFY_EPS = 0.2         

# 画布内边距：图形距离画布边缘的最小留白距离
# 取值范围：整数，建议 0 ~ 50
PADDING = 8                

# 默认描边宽度：如果原 SVG 没写 stroke-width，或者转为描边后的默认线宽
# 取值范围：浮点数，建议 1.0 ~ 5.0
STROKE_WIDTH = 1.5         


# ==================== 渲染与切分控制配置 ====================
# 是否将超长的路径切分成较短的线段（便于逐步绘制动画，避免长线画太久）
# 取值范围：True, False
# True  = 一根很长的大树干会被切成几段，动画一节一节长出来
# False = 一笔画完，配合前端 setLineDash 速度极快
SPLIT_LONG_PATHS = False

# 超长路径切分的阈值：单段路径长度超过该值（像素）时会被切分（仅在 SPLIT_LONG_PATHS=True 时生效）
# 取值范围：整数，建议 40 ~ 200
MAX_SEGMENT_LENGTH = 1000

# 最小线条长度阈值：如果一条线的总长度小于该值，直接丢弃或跳过。
# 取值范围：浮点数，建议 0.0 ~ 10.0
# （用于过滤原图里掉落的极短小树叶或灰尘，避免浪费动画时间和文件体积）
MIN_STROKE_LENGTH = 5.0       


# ==================== 隐式填充（没写 fill 属性）的处理 ====================
# 是否过滤掉源码里没写 fill 属性的元素：
# 取值范围：True, False
# True  = 丢弃它们（直接不画）
# False = 保留它们，并使用下方的默认颜色
FILTER_IMPLICIT_FILL = False

# 当 FILTER_IMPLICIT_FILL=False 时，隐式填充元素使用的默认颜色
# 取值范围：十六进制颜色字符串，如 "#000000", "#FFFFFF"
IMPLICIT_FILL_COLOR = "#000000"


# ==================== ★ 深色填充转描边（防大黑块遮挡） ====================
# 是否将“深色实心填充”自动转为“描边”绘制：
# 取值范围：True, False
# True  = 只要满足【深色】且【无自带描边】（如小鹿的黑轮廓），就强制转为描边绘制，露出底下的彩色。
# False = 保持原样（如果是嵌套的黑洞图形，老前端会直接涂成实心黑块）
CONVERT_DARK_FILL_TO_STROKE = False   

# 转换后的描边颜色：
# 取值范围：十六进制颜色字符串（如 "#000000"），或者留空 ""（表示沿用原本的填充色）
CONVERT_STROKE_COLOR = "#606060"     

# 转换后的描边宽度（通常需要比默认的 1.5 粗一点，才能盖住原本的轮廓）
# 取值范围：浮点数，建议 2.0 ~ 6.0
CONVERT_STROKE_WIDTH = 3.0           

# 是否由填充路径派生同色描边步骤（先描边、后填充）：
# True  = 没有自带描边的填充元素，每个子路径生成一条与填充色相同的描边笔画，
#         排在该元素的填充步骤之前（线宽取 STROKE_WIDTH）
# False = 只输出填充步骤
EMIT_FILL_OUTLINE_STROKE = True


# ==================== 缩略图生成配置 ====================
# 缩略图生成的尺寸（像素）
# 取值范围：整数，建议 128, 256, 512
THUMB_SIZE = 256

# 缩略图底色（RGBA 格式），(255, 255, 255, 255) 表示纯白不透明
# 取值范围：元组 (R, G, B, A)，各分量 0~255
BG_COLOR = (255, 255, 255, 255)


# ==================== 分类名称映射 ====================
# 将英文文件夹名映射为中文显示名，未匹配到的 tag 直接显示英文原词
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
    if isinstance(val, Color):
        return val.hex if val.hex else "none"
    if isinstance(val, str):
        v = val.strip()
        if v.lower() == "none" or v == "": return "none"
        try: return Color(v).hex
        except Exception: return v
    return default

def is_dark_color(hex_color):
    if not hex_color or hex_color == "none": return False
    try:
        h = hex_color.lstrip('#')
        if len(h) == 3: h = ''.join(c * 2 for c in h)
        if len(h) != 6: return False
        r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
        return r < 30 and g < 30 and b < 30
    except Exception: return False

def clean_svg_text(text):
    text = re.sub(r'(\w[\w:-]*)\s*=\s*"([^"]*)"', r'\1="\2"', text)
    text = re.sub(r"(\w[\w:-]*)\s*=\s*'([^']*)'", r"\1='\2'", text)
    text = re.sub(r'/\s*>', '/>', text)
    text = re.sub(r'(\w[\w:-]*)="([^"]*)"', lambda m: f'{m.group(1)}="{m.group(2).strip()}"', text)
    text = re.sub(r"(\w[\w:-]*)='([^']*)'", lambda m: f"{m.group(1)}='{m.group(2).strip()}'", text)
    return text

def extract_paths_semantic(svg_path):
    try:
        with open(svg_path, 'r', encoding='utf-8') as f:
            raw_text = f.read()
        svg = SVG.parse(io.StringIO(clean_svg_text(raw_text)))
    except Exception as e:
        raise RuntimeError(f"解析 SVG 失败：{e}")

    items = []

    for element in svg.elements():
        if not isinstance(element, Shape): continue

        attrs = element.values.get('attributes', {}) if hasattr(element, 'values') else {}
        has_explicit_fill = ('fill' in attrs) or ('fill' in str(attrs.get('style', '')))

        opacity = float(element.values.get('opacity', 1.0)) if hasattr(element, 'values') else 1.0
        fill_rule = element.values.get('fill-rule', 'nonzero') if hasattr(element, 'values') else 'nonzero'

        fill_color = "none"
        if has_explicit_fill:
            fill_color = color_to_hex(element.fill, "none")
        else:
            if not FILTER_IMPLICIT_FILL:
                fill_color = IMPLICIT_FILL_COLOR

        stroke_color = color_to_hex(element.stroke, "none")

        if fill_color == "none" and stroke_color == "none": continue

        transform = element.transform if element.transform is not None else Matrix()

        try:
            path_obj = element if isinstance(element, Path) else Path(element)
            path_obj *= transform
            subpaths = list(path_obj.as_subpaths())
        except Exception:
            continue

        item_width = None
        if CONVERT_DARK_FILL_TO_STROKE and fill_color != "none" and stroke_color == "none":
            if is_dark_color(fill_color):
                stroke_color = CONVERT_STROKE_COLOR if CONVERT_STROKE_COLOR else fill_color
                fill_color = "none"
                item_width = CONVERT_STROKE_WIDTH

        # 无自带描边的填充元素：用填充色派生描边（彩色线），排在填充步骤之前
        if EMIT_FILL_OUTLINE_STROKE and fill_color != "none" and stroke_color == "none":
            stroke_color = fill_color

        fill_subpoints = []
        for sub in subpaths:
            try: sub_d = sub.d()
            except Exception: continue

            sub_pts = []
            for seg in sub:
                if isinstance(seg, Move):
                    try: sub_pts.append([float(seg.end.x), float(seg.end.y)])
                    except Exception: pass
                    continue
                if isinstance(seg, Close): continue
                if isinstance(seg, Line):
                    try: sub_pts.append([float(seg.end.x), float(seg.end.y)])
                    except Exception: pass
                else:
                    for i in range(1, SAMPLES_PER_SEG + 1):
                        t = i / float(SAMPLES_PER_SEG)
                        try:
                            pt = seg.point(t)
                            sub_pts.append([float(pt.x), float(pt.y)])
                        except Exception: pass

            if not sub_pts and not sub_d: continue

            try: sub_length = float(sub.length())
            except Exception: sub_length = 0.0

            item_data = {
                "points": sub_pts,
                "d": sub_d,
                "length": round(sub_length, 2),
                "opacity": opacity,
                "fillRule": fill_rule
            }

            is_closed = any(isinstance(seg, Close) for seg in sub) or \
                        (len(sub_pts) >= 3 and math.hypot(sub_pts[0][0] - sub_pts[-1][0], sub_pts[0][1] - sub_pts[-1][1]) < 1e-3)

            if is_closed and fill_color != "none" and len(sub_pts) >= 3:
                if sub_pts[0] != sub_pts[-1]:
                    sub_pts.append(sub_pts[0])
                    item_data["points"] = sub_pts

            if stroke_color != "none":
                items.append({**item_data, "type": "stroke", "color": stroke_color, "width": item_width})
            if fill_color != "none" and len(sub_pts) >= 3:
                fill_subpoints.append(sub_pts)

        # 填充必须保留整条复合路径（d 含全部子路径）交给 fillRule 挖洞；
        # 拆成子路径单独填充会把内环（镂空）涂实，变成整块黑色。
        if fill_color != "none" and fill_subpoints:
            try:
                fill_d = path_obj.d()
                fill_length = float(path_obj.length())
            except Exception:
                fill_d = " ".join(sub.d() for sub in subpaths)
                fill_length = 0.0
            items.append({
                "type": "fill",
                "color": fill_color,
                "opacity": opacity,
                "fillRule": fill_rule,
                "d": fill_d,
                "length": round(fill_length, 2),
                "subpoints": fill_subpoints
            })

    return items

def normalize_items(items, eps):
    all_points = []
    for item in items:
        if item.get("subpoints"):
            for sp in item["subpoints"]: all_points.extend(sp)
        else:
            all_points.extend(item["points"])
    if not all_points: return []
    
    xs = [p[0] for p in all_points]; ys = [p[1] for p in all_points]
    minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
    w, h = maxx-minx, maxy-miny
    if w <= 0 or h <= 0: return []
    
    inner = TARGET_SIZE - 2*PADDING
    scale = inner / max(w, h)
    ox = (TARGET_SIZE - w*scale)/2 - minx*scale
    oy = (TARGET_SIZE - h*scale)/2 - miny*scale
    norm_matrix = Matrix(scale, 0, 0, scale, ox, oy)

    result = []
    for item in items:
        if item.get("subpoints"):
            dedup = []
            for subpts in item["subpoints"]:
                sub_norm = [[round(x*scale+ox, 2), round(y*scale+oy, 2)] for x, y in subpts]
                sub_norm = rdp(sub_norm, eps)
                if not sub_norm: continue
                sub_dedup = [sub_norm[0]]
                for p in sub_norm[1:]:
                    if p != sub_dedup[-1]: sub_dedup.append(p)
                if len(sub_dedup) >= 3 and sub_dedup[0] != sub_dedup[-1]:
                    sub_dedup.append(sub_dedup[0])
                if len(sub_dedup) >= 3: dedup.extend(sub_dedup)
            norm_pts = dedup
        else:
            norm_pts = [[round(x*scale+ox, 2), round(y*scale+oy, 2)] for x, y in item["points"]]
            norm_pts = rdp(norm_pts, eps)
            
            if norm_pts:
                dedup = [norm_pts[0]]
                for p in norm_pts[1:]:
                    if p != dedup[-1]: dedup.append(p)
                
                if item["type"] == "fill" and len(dedup) >= 3 and dedup[0] != dedup[-1]:
                    dedup.append(dedup[0])

        try:
            norm_path = Path(item["d"])
            norm_path *= norm_matrix
            norm_d = norm_path.d()
            norm_length = float(norm_path.length())
        except Exception:
            norm_d = item.get("d", "")
            norm_length = item.get("length", 0.0)

        new_item = {k: v for k, v in item.items() if k != "subpoints"}
        new_item.update({
            "points": dedup if norm_pts else [], 
            "d": norm_d,
            "length": round(norm_length, 2)
        })
        
        if "width" in new_item and new_item["width"] is not None:
            new_item["width"] = round(new_item["width"] * scale, 2)

        if item["type"] == "fill":
            if len(new_item["points"]) >= 3: result.append(new_item)
        else:
            if len(new_item["points"]) >= 2: result.append(new_item)
            
    return result

def split_long_path(points, max_seg_len):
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

def build_steps_in_order(items):
    steps = []
    for item in items:
        # 过滤掉极短的碎线，避免浪费动画时长
        if item["type"] == "stroke" and item.get("length", 0) < MIN_STROKE_LENGTH:
            continue
            
        if item["type"] == "stroke":
            if SPLIT_LONG_PATHS:
                for seg in split_long_path(item["points"], MAX_SEGMENT_LENGTH):
                    steps.append({
                        "id": 0, "tip": "", "strokes": [{
                            "width": item.get("width") or STROKE_WIDTH, 
                            "color": item["color"], "fill": "none", 
                            "points": seg, "d": item.get("d", ""),
                            "length": item.get("length", 0.0),
                            "opacity": item.get("opacity", 1.0)
                        }]
                    })
            else:
                steps.append({
                    "id": 0, "tip": "", "strokes": [{
                        "width": item.get("width") or STROKE_WIDTH, 
                        "color": item["color"], "fill": "none", 
                        "points": item["points"], "d": item.get("d", ""),
                        "length": item.get("length", 0.0),
                        "opacity": item.get("opacity", 1.0)
                    }]
                })
        else:
            steps.append({
                "id": 0, "tip": "", "strokes": [{
                    "width": 0, "color": "none", "fill": item["color"], 
                    "points": item["points"], "d": item.get("d", ""),
                    "length": item.get("length", 0.0),
                    "opacity": item.get("opacity", 1.0),
                    "fillRule": item.get("fillRule", "nonzero")
                }]
            })
            
    for idx, st in enumerate(steps, 1): st["id"] = idx
    return steps


# ==================== 缩略图渲染 ====================
def draw_thumbnail(steps, out_png):
    # 方案 A：优先使用 cairosvg（原生曲线渲染，完美抗锯齿）
    try:
        import cairosvg
        svg_content = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {TARGET_SIZE} {TARGET_SIZE}" width="{THUMB_SIZE}" height="{THUMB_SIZE}">'
        svg_content += f'<rect width="100%" height="100%" fill="#ffffff"/>'
        
        for step in steps:
            for s in step.get("strokes", []):
                d = s.get("d", "")
                if not d: continue
                op = s.get("opacity", 1.0)
                
                fc = s.get("fill", "none")
                if fc and fc != "none":
                    fr = s.get("fillRule", "nonzero")
                    svg_content += f'<path d="{d}" fill="{fc}" opacity="{op}" fill-rule="{fr}" />'
                
                lc = s.get("color", "none")
                if lc and lc != "none":
                    w = s.get("width", STROKE_WIDTH)
                    svg_content += f'<path d="{d}" fill="none" stroke="{lc}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round" opacity="{op}" />'
                    
        svg_content += '</svg>'
        cairosvg.svg2png(bytestring=svg_content.encode('utf-8'), write_to=out_png, output_width=THUMB_SIZE, output_height=THUMB_SIZE)
        return
    except Exception:
        # ★ 捕获所有异常（包括 ImportError 以及缺少 libcairo 的 OSError）
        # 静默降级到方案 B
        pass 

    # 方案 B：PIL + 4倍超采样（在没装 cairosvg 或缺少系统库时作为兜底）
    SS = 4
    RENDER_SIZE = THUMB_SIZE * SS
    img = Image.new("RGBA", (RENDER_SIZE, RENDER_SIZE), BG_COLOR)
    draw = ImageDraw.Draw(img)
    
    scale = (RENDER_SIZE - 2 * PADDING * SS) / TARGET_SIZE
    ox = oy = PADDING * SS
    
    for step in steps:
        for s in step.get("strokes", []):
            pts = [(x * scale + ox, y * scale + oy) for x, y in s["points"]]
            if len(pts) < 2: continue
            
            fc = s.get("fill", "none")
            lc = s.get("color", "#333333")
            w = max(1, int(round(s.get("width", STROKE_WIDTH) * scale)))
            
            opacity = s.get("opacity", 1.0)
            if opacity < 1.0 and fc and fc != "none":
                bg = img.getpixel((0, 0))
                r1, g1, b1 = ImageColor.getrgb(fc)
                r2, g2, b2 = bg[:3]
                fc = (int(r1*opacity + r2*(1-opacity)), 
                      int(g1*opacity + g2*(1-opacity)), 
                      int(b1*opacity + b2*(1-opacity)))

            if fc and fc != "none" and len(pts) >= 3:
                try: draw.polygon(pts, fill=fc)
                except Exception: pass
                    
            if lc and lc != "none":
                try: draw.line(pts, fill=lc, width=w, joint="curve")
                except Exception: pass

    img = img.resize((THUMB_SIZE, THUMB_SIZE), Image.Resampling.LANCZOS)
    img.save(out_png, "PNG", optimize=True)
# ====================================================


def process_svg(svg_path, case_id, fn_base, tag, out_dir):
    case_path = os.path.join(out_dir, f"{case_id}.json")
    png_path = os.path.join(out_dir, f"{case_id}.png")
    
    raw_items = extract_paths_semantic(svg_path)
    if not raw_items: return None, "无有效路径"
        
    norm_items = normalize_items(raw_items, SIMPLIFY_EPS)
    if not norm_items: return None, "归一化后无有效路径"
        
    steps = build_steps_in_order(norm_items)
    if not steps: return None, "无有效步骤"
        
    n = len(steps); difficulty = 1 if n <= 6 else (2 if n <= 12 else 3)
    case_json = {
        "id": case_id, "name": fn_base,
        "tags": [TAG_NAME_MAP.get(tag, tag), tag],
        "difficulty": difficulty, "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE],
        "thumbnail": f"{tag}/{case_id}.png", "steps": steps
    }
    with open(case_path, "w", encoding="utf-8") as f:
        json.dump(case_json, f, ensure_ascii=False, separators=(",", ":"))
        
    draw_thumbnail(steps, png_path)
    return case_json, f"共 {len(steps)} 步"

def process_tag(tag, tag_src_dir):
    out_dir = os.path.join(OUT_ROOT, tag); os.makedirs(out_dir, exist_ok=True)
    line_dir = os.path.join(tag_src_dir, "line"); color_dir = os.path.join(tag_src_dir, "color")
    if os.path.isdir(color_dir): svg_dir, mode_label = color_dir, "color 目录"
    elif os.path.isdir(line_dir): svg_dir, mode_label = line_dir, "line 目录"
    else: svg_dir, mode_label = tag_src_dir, "直接 svg"
    
    svg_files = sorted(f for f in os.listdir(svg_dir) if f.lower().endswith(".svg") and os.path.isfile(os.path.join(svg_dir, f)))
    if not svg_files:
        print(f"[跳过] {tag}: 没有可处理的 SVG 文件"); return
        
    items, done, skip, fail = [], 0, 0, 0
    for i, fn in enumerate(svg_files, 1):
        case_id = re.sub(r"[^\w-]", "_", os.path.splitext(fn)[0]).strip("_") or "case"
        fn_base = os.path.splitext(fn)[0]
        case_path = os.path.join(out_dir, f"{case_id}.json")
        
        if not OVERWRITE and os.path.exists(case_path):
            skip += 1
            try:
                with open(case_path, "r", encoding="utf-8") as f: ec = json.load(f)
                items.append({"id": ec.get("id", case_id), "name": ec.get("name", case_id),
                              "thumbnail": f"{tag}/{case_id}.png", "difficulty": ec.get("difficulty", 1),
                              "stepCount": len(ec.get("steps", []))})
            except Exception as e: print(f"  [{i}/{len(svg_files)}] [警告] 读取失败 {case_id}: {e}")
            continue
            
        try:
            case_json, info = process_svg(os.path.join(svg_dir, fn), case_id, fn_base, tag, out_dir)
            if case_json is None:
                print(f"  [{i}/{len(svg_files)}] [跳过] {fn}: {info}"); fail += 1; continue
            items.append({"id": case_id, "name": case_json["name"], "thumbnail": f"{tag}/{case_id}.png",
                          "difficulty": case_json["difficulty"], "stepCount": len(case_json["steps"])})
            done += 1
            print(f"  [{i}/{len(svg_files)}] {case_id}: {info}")
        except Exception as e:
            print(f"  [{i}/{len(svg_files)}] [失败] {fn}: {e}"); fail += 1
            
    cat_index = {"category": tag, "name": TAG_NAME_MAP.get(tag, tag),
                 "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE], "count": len(items), "items": items}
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
    for tag in tags: process_tag(tag, os.path.join(SRC_ROOT, tag))
    print("=" * 50); print("转换结束。")

if __name__ == "__main__":
    main()