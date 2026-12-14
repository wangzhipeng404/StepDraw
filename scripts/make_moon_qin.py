#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
原创二次元角色：月夜琴师（成熟比例，精致五官，真实笔触）
- 头身比 ~5:1，非 Q 版
- 五官精致：杏仁眼、细眉、小巧唇
- 长发垂腰 + 多根发丝走向线
- 长袍用排线勾褶
"""
import json, math, os, random
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "web", "public", "data")
INK = "#2A2A2A"
random.seed(21)

def catmull(pts, segs_per=10, wobble=0.0):
    pts = [(float(x), float(y)) for x, y in pts]
    n = len(pts)
    if n < 3:
        out = list(pts)
    else:
        out = [pts[0]]
        for i in range(n - 1):
            p0 = pts[max(0, i-1)]; p1 = pts[i]; p2 = pts[i+1]; p3 = pts[min(n-1, i+2)]
            for s in range(segs_per):
                t = s / segs_per; t2 = t*t; t3 = t2*t
                x = 0.5*((2*p1[0])+(-p0[0]+p2[0])*t+(2*p0[0]-5*p1[0]+4*p2[0]-p3[0])*t2+(-p0[0]+3*p1[0]-3*p2[0]+p3[0])*t3)
                y = 0.5*((2*p1[1])+(-p0[1]+p2[1])*t+(2*p0[1]-5*p1[1]+4*p2[1]-p3[1])*t2+(-p0[1]+3*p1[1]-3*p2[1]+p3[1])*t3)
                if wobble:
                    x += random.uniform(-wobble, wobble); y += random.uniform(-wobble, wobble)
                out.append((x, y))
    if wobble:
        out = [(p[0]+random.uniform(-wobble,wobble), p[1]+random.uniform(-wobble,wobble)) for p in out]
    return out

def pts_to_d(pts, closed=False):
    if len(pts) < 2:
        return ""
    d = "M %.1f %.1f" % (pts[0][0], pts[0][1])
    i = 1
    while i < len(pts) - 1:
        if i + 2 < len(pts):
            p0 = pts[i-1]; p1 = pts[i]; p2 = pts[i+1]; p3 = pts[i+2]
            c1x = p1[0]+(p2[0]-p0[0])*0.166; c1y = p1[1]+(p2[1]-p0[1])*0.166
            c2x = p2[0]-(p3[0]-p1[0])*0.166; c2y = p2[1]-(p3[1]-p1[1])*0.166
            d += " C %.1f %.1f %.1f %.1f %.1f %.1f" % (c1x, c1y, c2x, c2y, p2[0], p2[1])
            i += 1
        else:
            p1 = pts[i]; p2 = pts[-1]
            d += " C %.1f %.1f %.1f %.1f %.1f %.1f" % (p1[0], p1[1], p2[0], p2[1], p2[0], p2[1])
            i += 1
    if closed:
        d += " Z"
    return d

def clen(pts):
    return round(sum(math.hypot(pts[i+1][0]-pts[i][0], pts[i+1][1]-pts[i][1]) for i in range(len(pts)-1)), 2)

def ls(pts, width, closed=False, wobble=0.0, color=INK):
    p = catmull(pts, wobble=wobble)
    return {"width": width, "color": color, "fill": "none",
            "points": [[round(x,2),round(y,2)] for x,y in p],
            "d": pts_to_d(p, closed), "length": clen(p)}

def fs(pts, color, opacity=1.0, holes=None, wobble=0.0):
    p = catmull(pts, wobble=wobble)
    d = pts_to_d(p, closed=True)
    if holes:
        for h in holes:
            d += " " + pts_to_d(catmull(h, wobble=wobble), closed=True)
    st = {"width": 0, "color": "none", "fill": color, "type": "fill", "fillRule": "evenodd",
          "points": [[round(x,2),round(y,2)] for x,y in p], "d": d, "length": clen(p)}
    if opacity < 1.0:
        st["opacity"] = opacity
    return st

def hatch(pairs, width=0.5, gap=2.0, color=INK, alpha_off=0.0):
    strokes = []
    for a, b in pairs:
        dx, dy = b[0]-a[0], b[1]-a[1]; L = math.hypot(dx, dy)
        if L < 1:
            continue
        ux, uy = dx/L, dy/L; px, py = -uy, ux
        cnt = max(1, int(L // gap))
        for k in range(cnt):
            t0 = (k+0.18)*gap; t1 = t0 + gap*0.6
            if t1 > L:
                break
            strokes.append(ls([(a[0]+ux*t0+px*1.2, a[1]+uy*t0+py*1.2),
                               (a[0]+ux*t1+px*1.2, a[1]+uy*t1+py*1.2)], width, color=color))
    return strokes

# ==================== 月夜琴师 ====================
# 头（小，偏圆润的脸，下巴尖）
head = [(108,52),(103,60),(101,72),(102,84),(106,95),(113,104),
        (122,110),(128,112),(134,110),(143,104),(150,95),
        (154,84),(155,72),(153,60),(148,52),(140,47),(128,45),(116,47)]

# 颈（细长）
neck = [(122,110),(121,120),(122,128),(134,128),(135,120),(134,110)]

# 眉（细，弧形）
brow_l = [(108,70),(114,67),(121,66),(126,68)]
brow_r = [(130,68),(135,66),(142,67),(148,70)]

# 眼（杏仁形，细长）
eye_l_top = [(108,76),(113,72),(120,71),(126,73)]
eye_l_bot = [(109,80),(115,82),(122,82),(126,80)]
eye_l_fill = [(109,77),(113,73),(120,72),(125,74),(125,79),(120,81),(114,81),(110,79)]
eye_r_top = [(130,73),(136,71),(143,72),(148,76)]
eye_r_bot = [(130,80),(134,82),(141,82),(147,80)]
eye_r_fill = [(131,79),(131,74),(136,72),(143,73),(147,77),(142,81),(136,81),(132,80)]
# 瞳孔高光
gl_l = [(114,75),(116,74),(117,76),(115,77)]
gl_r = [(136,75),(138,74),(139,76),(137,77)]
# 睫毛（眼角几笔）
lash_l = [(108,76),(105,74),(104,71)]
lash_r = [(148,76),(151,74),(152,71)]

# 鼻（一条细线）
nose = [(128,86),(127,90),(129,92)]
# 唇（小巧，上唇微弧）
lip = [(121,100),(125,98),(128,99),(131,98),(135,100),(131,103),(128,104),(125,103)]
lip_line = [(123,100),(128,101),(133,100)]

# 腮红（很淡）
cheek_l = [(110,88),(114,86),(117,89),(114,92),(111,91)]
cheek_r = [(139,88),(143,86),(146,89),(143,92),(140,91)]

# ===== 长发（垂腰）=====
hair_back = [(106,50),(100,58),(94,70),(90,84),(88,100),(87,118),(86,140),
             (85,162),(86,182),(88,198),(92,210),(98,218),(106,222),
             (128,224),(150,222),(158,218),(164,210),(168,198),(170,182),
             (171,162),(170,140),(169,118),(168,100),(166,84),(162,70),
             (156,58),(150,50),(140,45),(128,44),(116,45)]
# 发丝走向线（垂在脸两侧，不穿过脸）
strands = [
    [(104,58),(99,92),(96,140),(95,192)],
    [(108,62),(104,100),(101,150),(100,200)],
    [(98,68),(93,112),(91,162),(92,208)],
    [(152,58),(157,92),(160,140),(161,192)],
    [(148,62),(152,100),(155,150),(156,200)],
    [(158,68),(163,112),(165,162),(164,208)],
    [(94,84),(90,130),(88,178),(90,214)],
    [(162,84),(166,130),(168,178),(166,214)],
]
# 刘海（额前中分，几缕）
bang1 = [(120,50),(116,60),(118,70),(120,74)]
bang2 = [(128,48),(128,60),(128,72)]
bang3 = [(136,50),(140,60),(138,70),(136,74)]
bang4 = [(112,52),(108,62),(110,72)]
bang5 = [(144,52),(148,62),(146,72)]

# ===== 长袍（宽袖，长至脚踝）=====
# 上身（收腰）
robe_top = [(110,128),(104,140),(102,154),(104,168),(110,178),
            (128,182),(146,178),(152,168),(154,154),(152,140),(146,128)]
# 立领
collar = [(120,128),(124,125),(128,127),(132,125),(136,128)]
# 腰带（收腰处一条）
belt = [(108,166),(118,170),(128,172),(138,170),(148,166)]
# 裙摆（垂至脚踝，A字）
robe_skirt = [(104,170),(98,184),(92,200),(88,216),(86,232),(88,242),
              (100,246),(128,248),(156,246),(168,242),(170,232),
              (168,216),(164,200),(158,184),(152,170)]
# 袍褶（长排线，从腰到脚）
robe_folds = [
    [(112,178),(109,200),(107,224),(106,240)],
    [(120,180),(118,204),(116,228),(115,244)],
    [(128,182),(128,206),(128,230),(128,246)],
    [(136,180),(138,204),(140,228),(141,244)],
    [(144,178),(147,200),(149,224),(150,240)],
]
# 宽袖（左右下垂）
sleeve_l = [(104,140),(94,148),(86,160),(82,176),(84,190),(94,188),(100,176)]
sleeve_r = [(152,140),(162,148),(170,160),(174,176),(172,190),(162,188),(156,176)]
# 袖口收边
cuff_l = [(84,186),(92,184),(98,176)]
cuff_r = [(172,186),(164,184),(158,176)]
# 手（从袖口露出，纤细）
hand_l = [(88,186),(86,192),(90,196),(94,192),(92,186)]
hand_r = [(168,186),(170,192),(166,196),(162,192),(164,186)]

# ===== 琴（怀里抱着的长琴/筝，斜挎）=====
qin = [(108,168),(150,150),(154,156),(112,174)]
qin_str1 = [(112,167),(150,151)]
qin_str2 = [(112,169),(150,153)]
qin_str3 = [(112,171),(150,155)]
# 琴桥
qin_bridge = [(128,162),(130,158),(132,163)]

# 脚（袍下露出尖头鞋）
shoe_l = [(112,244),(108,248),(112,252),(122,252),(124,248),(120,244)]
shoe_r = [(136,244),(132,248),(136,252),(146,252),(148,248),(144,244)]

# ===== 背景：弯月（新月形） + 几颗星 =====
moon = [(190,37),(184,43),(182,50),(184,57),(190,63),
        (196,60),(193,55),(192,50),(193,45),(196,40)]
star1 = [(48,40),(50,46),(56,48),(50,50),(48,56),(46,50),(40,48),(46,46)]
star2 = [(206,96),(208,101),(213,103),(208,105),(206,110),(204,105),(199,103),(204,101)]
star3 = [(44,150),(46,154),(50,156),(46,158),(44,162),(42,158),(38,156),(42,154)]

# ==================== 组装 ====================
line_steps = [
    ("先勾出清瘦的脸型", [ls(head, 1.3, True, wobble=0.5)]),
    ("细眉淡淡描上", [ls(brow_l, 1.0, wobble=0.3), ls(brow_r, 1.0, wobble=0.3)]),
    ("一双杏仁眼", [ls(eye_l_top, 1.2, wobble=0.3), ls(eye_l_bot, 0.7, wobble=0.3),
                    ls(eye_r_top, 1.2, wobble=0.3), ls(eye_r_bot, 0.7, wobble=0.3),
                    ls(lash_l, 0.6, wobble=0.2), ls(lash_r, 0.6, wobble=0.2)]),
    ("小巧的鼻和唇", [ls(nose, 0.8, wobble=0.2), ls(lip, 1.0, wobble=0.3), ls(lip_line, 0.6, wobble=0.2)]),
    ("细长的脖颈", [ls(neck, 1.0, True, wobble=0.3)]),
    ("长发垂到腰际", [ls(hair_back, 1.6, True, wobble=0.7)]),
    ("一缕缕发丝飘下", [ls(s, 0.7, wobble=0.4) for s in strands]),
    ("额前中分刘海", [ls(bang1, 0.9, wobble=0.3), ls(bang2, 0.9, wobble=0.3), ls(bang3, 0.9, wobble=0.3),
                      ls(bang4, 0.9, wobble=0.3), ls(bang5, 0.9, wobble=0.3)]),
    ("宽袖长袍的上身", [ls(robe_top, 1.4, True, wobble=0.5)]),
    ("立领收口", [ls(collar, 0.9, wobble=0.2)]),
    ("腰间束一条带", [ls(belt, 1.1, wobble=0.3)]),
    ("袍摆垂至脚踝", [ls(robe_skirt, 1.5, True, wobble=0.6)]),
    ("用长排线勾袍褶", [ls(f, 0.6, wobble=0.4) for f in robe_folds]),
    ("两侧宽袖垂落", [ls(sleeve_l, 1.2, wobble=0.4), ls(sleeve_r, 1.2, wobble=0.4),
                      ls(cuff_l, 0.8, wobble=0.3), ls(cuff_r, 0.8, wobble=0.3)]),
    ("袖口探出纤手", [ls(hand_l, 1.0, True, wobble=0.3), ls(hand_r, 1.0, True, wobble=0.3)]),
    ("怀里抱一张长琴", [ls(qin, 1.3, True, wobble=0.3), ls(qin_str1, 0.5, wobble=0.1),
                        ls(qin_str2, 0.5, wobble=0.1), ls(qin_str3, 0.5, wobble=0.1),
                        ls(qin_bridge, 0.8, wobble=0.2)]),
    ("袍下露出尖头鞋", [ls(shoe_l, 1.1, True, wobble=0.3), ls(shoe_r, 1.1, True, wobble=0.3)]),
    ("天上弯月与疏星", [ls(moon, 1.2, True, wobble=0.4), ls(star1, 0.9, True, wobble=0.2),
                        ls(star2, 0.9, True, wobble=0.2), ls(star3, 0.8, True, wobble=0.2)]),
]

fill_steps = [
    ("背景月牙涂暖黄", [fs(moon, "#F5E3A0", wobble=0.4)]),
    ("疏星点淡黄", [fs(star1, "#F5E3A0", 0.8, wobble=0.2), fs(star2, "#F5E3A0", 0.8, wobble=0.2),
                     fs(star3, "#F5E3A0", 0.7, wobble=0.2)]),
    ("长发底层先铺墨黑", [fs(hair_back, "#241C22", 1.0, wobble=0.5)]),
    ("尖头鞋涂深褐", [fs(shoe_l, "#3A2A24", wobble=0.3), fs(shoe_r, "#3A2A24", wobble=0.3)]),
    ("脖颈和手涂上肤色", [fs(neck, "#F3D9C8", wobble=0.3), fs(hand_l, "#F3D9C8", wobble=0.3),
                          fs(hand_r, "#F3D9C8", wobble=0.3)]),
    ("脸上涂暖肤色", [fs(head, "#F5DDCC", 1.0, [eye_l_fill, eye_r_fill], wobble=0.4)]),
    ("长发用黛青提亮发丝", [ls(s, 0.6, wobble=0.4, color="#4A3A52") for s in strands]),
    ("刘海涂墨黑", [fs(bang1, "#1C1620", wobble=0.3), fs(bang2, "#1C1620", wobble=0.3),
                    fs(bang3, "#1C1620", wobble=0.3), fs(bang4, "#1C1620", wobble=0.3), fs(bang5, "#1C1620", wobble=0.3)]),
    ("长袍涂月白", [fs(robe_top, "#EDE6DA", wobble=0.4), fs(sleeve_l, "#E4DCCF", wobble=0.4),
                    fs(sleeve_r, "#E4DCCF", wobble=0.4)]),
    ("袍摆涂浅灰蓝", [fs(robe_skirt, "#D8D2C6", wobble=0.4)]),
    ("袍褶用细排线加深", hatch([((112,182),(110,238)),((128,184),(128,246)),((144,182),(146,238))], width=0.4, gap=2.4)),
    ("腰带束成靛蓝", [fs(belt, "#4A5578", wobble=0.3)]),
    ("怀里长琴涂檀木色", [fs(qin, "#8B6242", wobble=0.3)]),
    ("眼睛涂深褐点高光", [fs(eye_l_fill, "#3A2E2A", wobble=0.2), fs(eye_r_fill, "#3A2E2A", wobble=0.2),
                           fs(gl_l, "#FFFFFF", wobble=0.1), fs(gl_r, "#FFFFFF", wobble=0.1)]),
    ("唇上抹一点胭脂", [fs(lip, "#C97B72", wobble=0.2)]),
    ("两颊淡扫腮红，成画", [fs(cheek_l, "#E8A89A", 0.4, wobble=0.3), fs(cheek_r, "#E8A89A", 0.4, wobble=0.3)]),
]

all_steps = []
for i, (tip, strokes) in enumerate(line_steps):
    all_steps.append({"id": str(i+1), "tip": tip, "strokes": strokes})
for i, (tip, strokes) in enumerate(fill_steps):
    all_steps.append({"id": str(len(line_steps)+i+1), "tip": tip, "strokes": strokes})

data = {
    "id": "Moon_qin",
    "name": "月夜琴师",
    "tags": ["二次元","古风","琴","线稿上色"],
    "difficulty": 3,
    "viewBox": [0, 0, 256, 256],
    "thumbnail": "ai/anime/Moon_qin.png",
    "steps": all_steps,
}

out_dir = os.path.join(DATA_DIR, "ai", "anime")
os.makedirs(out_dir, exist_ok=True)
json_path = os.path.join(out_dir, "Moon_qin.json")
with open(json_path, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
print("JSON: %s (%d KB)" % (json_path, os.path.getsize(json_path)//1024))
print("Steps: %d (line=%d, fill=%d)" % (len(all_steps), len(line_steps), len(fill_steps)))

def render_preview(drawing, size=768):
    img = Image.new("RGB", (size, size), "#FAF6EF")
    draw = ImageDraw.Draw(img)
    scale = size / 256.0
    for step in drawing["steps"]:
        for st in step["strokes"]:
            pts = [(x*scale, y*scale) for x, y in st["points"]]
            if st["width"] == 0:
                color = st["fill"]; op = st.get("opacity", 1.0)
                if op < 1:
                    r,g,b = int(color[1:3],16), int(color[3:5],16), int(color[5:7],16)
                    color = "#%02X%02X%02X" % (int(r*op+255*(1-op)), int(g*op+255*(1-op)), int(b*op+255*(1-op)))
                if len(pts) > 2:
                    draw.polygon(pts, fill=color)
            elif len(pts) > 1:
                draw.line(pts, fill=st["color"], width=max(1, int(st["width"]*scale)))
    return img

preview = render_preview(data)
preview.resize((256,256), Image.LANCZOS).save(os.path.join(out_dir, "Moon_qin.png"), "PNG", optimize=True)
preview.save(os.path.join(os.path.dirname(os.path.abspath(__file__)), "_preview_Moon_qin.png"), "PNG")
print("Preview + thumbnail saved")
