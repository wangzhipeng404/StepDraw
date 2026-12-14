#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
原创二次元角色：花间少女（真实笔触风格）
- 轮廓用手抖贝塞尔，非几何完美曲线
- 头发由数十根独立发丝走向线构成，非一色块
- 阴影用平行排线（cross-hatch）
- 衣褶用短促布料折线
"""
import json, math, os, random
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "web", "public", "data")
LINE_COLOR = "#333333"
SHADE_COLOR = "#333333"

random.seed(7)

# ---------- 几何 ----------
def catmull(pts, segs_per=8, wobble=0.0):
    """Catmull-Rom 样条 → 密集点列；wobble 给每个采样点加手抖噪声"""
    pts = [(float(x), float(y)) for x, y in pts]
    n = len(pts)
    if n < 3:
        out = list(pts)
    else:
        out = [pts[0]]
        for i in range(n - 1):
            p0 = pts[max(0, i-1)]
            p1 = pts[i]
            p2 = pts[i+1]
            p3 = pts[min(n-1, i+2)]
            for s in range(segs_per):
                t = s / segs_per
                t2 = t*t
                t3 = t2*t
                x = 0.5*((2*p1[0])+(-p0[0]+p2[0])*t+(2*p0[0]-5*p1[0]+4*p2[0]-p3[0])*t2+(-p0[0]+3*p1[0]-3*p2[0]+p3[0])*t3)
                y = 0.5*((2*p1[1])+(-p0[1]+p2[1])*t+(2*p0[1]-5*p1[1]+4*p2[1]-p3[1])*t2+(-p0[1]+3*p1[1]-3*p2[1]+p3[1])*t3)
                if wobble:
                    x += random.uniform(-wobble, wobble)
                    y += random.uniform(-wobble, wobble)
                out.append((x, y))
    if wobble:
        for i in range(len(out)):
            out[i] = (out[i][0]+random.uniform(-wobble,wobble), out[i][1]+random.uniform(-wobble,wobble))
    return out

def pts_to_d(pts, closed=False):
    if len(pts) < 2:
        return ""
    d = "M %.1f %.1f" % (pts[0][0], pts[0][1])
    i = 1
    while i < len(pts) - 1:
        if i + 2 < len(pts):
            p0 = pts[i-1]; p1 = pts[i]; p2 = pts[i+1]; p3 = pts[i+2]
            c1x = p1[0] + (p2[0]-p0[0])*0.166; c1y = p1[1] + (p2[1]-p0[1])*0.166
            c2x = p2[0] - (p3[0]-p1[0])*0.166; c2y = p2[1] - (p3[1]-p1[1])*0.166
            d += " C %.1f %.1f %.1f %.1f %.1f %.1f" % (c1x, c1y, c2x, c2y, p2[0], p2[1])
            i += 1
        else:
            p1 = pts[i]; p2 = pts[-1]
            d += " C %.1f %.1f %.1f %.1f %.1f %.1f" % (p1[0], p1[1], p2[0], p2[1], p2[0], p2[1])
            i += 1
    if closed:
        d += " Z"
    return d

def calc_length(pts):
    total = 0
    for i in range(len(pts)-1):
        total += math.hypot(pts[i+1][0]-pts[i][0], pts[i+1][1]-pts[i][1])
    return round(total, 2)

def ls(pts, width, closed=False, wobble=0.0, color=LINE_COLOR):
    p = catmull(pts, wobble=wobble)
    return {"width": width, "color": color, "fill": "none",
            "points": [[round(x,2),round(y,2)] for x,y in p],
            "d": pts_to_d(p, closed), "length": calc_length(p)}

def fs(pts, color, opacity=1.0, holes=None, wobble=0.0):
    p = catmull(pts, wobble=wobble)
    d = pts_to_d(p, closed=True)
    if holes:
        for h in holes:
            hp = catmull(h, wobble=wobble)
            d += " " + pts_to_d(hp, closed=True)
    st = {"width": 0, "color": "none", "fill": color,
          "type": "fill", "fillRule": "evenodd",
          "points": [[round(x,2),round(y,2)] for x,y in p],
          "d": d, "length": calc_length(p)}
    if opacity < 1.0:
        st["opacity"] = opacity
    return st

# ---------- 排线（cross-hatch 阴影） ----------
def hatch(pairs, width=0.6, color=SHADE_COLOR, gap=2.2):
    """pairs: 列表，每项是 (起锚点, 终锚点) 的短直线段，模拟排线阴影"""
    strokes = []
    for a, b in pairs:
        # 在 a→b 之间按 gap 生成多条平行短斜线
        dx, dy = b[0]-a[0], b[1]-a[1]
        L = math.hypot(dx, dy)
        if L < 1:
            continue
        ux, uy = dx/L, dy/L
        # 垂直方向
        px, py = -uy, ux
        cnt = max(1, int(L // gap))
        for k in range(cnt):
            t0 = (k+0.15)*gap
            t1 = (k+0.15)*gap + gap*0.62
            if t1 > L:
                break
            sx = a[0]+ux*t0+px*1.1; sy = a[1]+uy*t0+py*1.1
            ex = a[0]+ux*t1+px*1.1; ey = a[1]+uy*t1+py*1.1
            strokes.append(ls([(sx,sy),(ex,ey)], width, color=color))
    return strokes

# ==================== 角色：花间少女 ====================
# 脸（手绘微抖动轮廓）
face = [(104,56),(99,66),(96,78),(96,92),(99,104),(104,112),(111,118),
        (118,121),(128,122),(138,121),(145,118),(152,112),(157,104),
        (160,92),(160,78),(157,66),(152,56),(145,50),(136,47),(128,46),
        (120,47),(111,50)]

# 眉毛
brow_l = [(107,76),(113,73),(121,72),(127,73)]
brow_r = [(129,73),(135,72),(143,73),(149,76)]

# 眼睛（上睑弧线 + 下睑 + 瞳孔填充形）
eye_l_top = [(107,85),(111,80),(118,78),(125,80),(128,85)]
eye_l_bot = [(109,92),(115,95),(122,95),(126,92)]
eye_l_fill = [(109,87),(113,83),(120,81),(125,84),(127,90),(126,93),(121,94),(115,94),(110,92)]
eye_r_top = [(130,85),(133,80),(140,78),(147,80),(150,85)]
eye_r_bot = [(131,92),(135,95),(142,95),(147,92)]
eye_r_fill = [(131,90),(132,84),(137,81),(144,83),(148,87),(147,92),(142,94),(136,94),(131,93)]
# 眼睛高光（小白点）
gl_l = [(113,85),(115,84),(116,86),(114,87)]
gl_r = [(135,85),(137,84),(138,86),(136,87)]

# 鼻子 嘴
nose = [(127,96),(126,100),(128,102),(130,101)]
mouth = [(119,108),(123,112),(128,113),(133,112),(137,108)]
lip_shade = [(122,112),(128,114),(134,112)]

# 腮红形
cheek_l = [(103,97),(108,94),(113,97),(111,102),(105,102)]
cheek_r = [(143,97),(148,94),(153,97),(151,102),(145,102)]

# 脖颈
neck = [(121,121),(120,131),(121,135),(135,135),(136,131),(135,121)]

# ===== 头发：外轮廓（一大片波浪）+ 内部多根发丝走向线 =====
hair_outer = [(100,54),(94,64),(88,78),(84,94),(82,110),(80,128),(79,146),
              (81,162),(85,176),(90,186),(96,192),(104,195),
              (128,196),
              (152,195),(160,192),(166,186),(171,176),(175,162),(177,146),
              (176,128),(174,110),(172,94),(168,78),(162,64),(156,54),
              (150,50),(140,47),(128,46),(116,47),(106,50)]
# 发丝走向线（每根一条，从头顶分叉向下，末端略飘）
def strand(cx, top, bot, bend):
    return [(cx-4,top+2),(cx-3,top+14),(cx+bend,top+30),(cx+bend+2,bot-16),(cx+bend+4,bot)]
strands_l = [
    [(104,56),(100,74),(96,96),(94,120),(96,146),(100,168)],
    [(112,54),(108,74),(104,98),(103,124),(105,150),(109,172)],
    [(120,52),(117,74),(114,100),(113,128),(115,156),(118,178)],
    [(98,62),(92,84),(88,110),(86,140),(88,168)],
    [(108,56),(104,80),(100,108),(99,138),(102,166)],
]
strands_r = [
    [(152,56),(156,74),(160,96),(162,120),(160,146),(156,168)],
    [(144,54),(148,74),(152,98),(153,124),(151,150),(147,172)],
    [(136,52),(139,74),(142,100),(143,128),(141,156),(138,178)],
    [(158,62),(164,84),(168,110),(170,140),(168,168)],
    [(148,56),(152,80),(156,108),(157,138),(154,166)],
]
# 刘海（额前几缕，独立）
bang1 = [(110,52),(114,64),(112,78),(114,88)]
bang2 = [(120,50),(124,62),(122,78),(124,90)]
bang3 = [(132,50),(134,62),(132,78),(134,90)]
bang4 = [(142,52),(146,64),(144,78),(146,88)]

# ===== 连衣裙 =====
# 上身
dress_top = [(112,135),(106,139),(102,147),(100,157),(101,166),(105,171),
             (128,173),(151,171),(155,166),(156,157),(154,147),(150,139),(144,135)]
# 领口花边（波浪）
collar = [(114,135),(118,133),(122,135),(126,133),(130,135),(134,133),(138,135),(142,133)]
# 裙摆（A字展开）
skirt = [(103,168),(98,178),(92,190),(87,202),(84,212),(86,217),(95,220),
         (111,222),(128,223),(145,222),(161,220),(170,217),(172,212),
         (169,202),(164,190),(158,178),(153,168)]
# 裙褶（短促布料折线，多组）
folds = [
    [(108,180),(106,194),(108,208)],
    [(118,182),(117,198),(118,212)],
    [(128,183),(128,200),(128,215)],
    [(138,182),(139,198),(138,212)],
    [(148,180),(150,194),(148,208)],
]
# 裙上碎花（小五瓣，各独立）
def blossom(cx, cy, r):
    petals = []
    for a in range(5):
        ang = math.radians(-90 + a*72)
        px = cx + r*math.cos(ang); py = cy + r*math.sin(ang)
        petals += [(cx+r*0.3*math.cos(ang), cy+r*0.3*math.sin(ang)),
                   (px-r*0.35, py-r*0.1),(px, py-r*0.35),(px+r*0.35, py-r*0.1)]
    return petals
fl1 = blossom(114,188,5)
fl1c = [(112,187),(114,185),(116,187),(114,189)]
fl2 = blossom(144,196,4.5)
fl2c = [(142,195),(144,193),(146,195),(144,197)]

# ===== 手臂 =====
arm_l = [(104,142),(98,151),(94,161),(92,172),(93,182)]
hand_l = [(90,182),(87,187),(89,192),(94,192),(97,187),(94,182)]
arm_r = [(152,142),(158,147),(164,152),(169,147),(173,140),(175,132)]
hand_r = [(173,130),(170,125),(174,121),(179,123),(179,129),(175,132)]

# 手持小花
stem = [(175,124),(173,115),(175,106),(177,99)]
leaf1 = [(176,114),(181,111),(183,115),(178,117)]
fh = blossom(177,96,6)
fhc = [(175,95),(177,93),(179,95),(177,97)]

# ===== 腿 鞋 =====
leg_l = [(118,219),(117,226),(116,232)]
leg_r = [(138,219),(139,226),(140,232)]
shoe_l = [(112,232),(109,237),(111,241),(120,241),(122,237),(120,232)]
shoe_r = [(136,232),(133,237),(135,241),(144,241),(146,237),(144,232)]
# 鞋带/鞋口线
shoelace_l = [(113,234),(119,234)]
shoelace_r = [(137,234),(143,234)]

# ===== 背景 =====
bg_leaf1 = [(42,48),(48,40),(56,43),(52,51),(46,53)]
bg_leaf2 = [(202,60),(209,55),(214,60),(208,66),(203,63)]
bg_leaf3 = [(48,172),(54,164),(62,167),(58,175),(52,177)]
bg_flw1 = blossom(42,104,5)
bg_flw2 = blossom(212,142,4.5)
bg_flw3 = blossom(56,132,4.5)

# ==================== 组装 ====================
line_steps = [
    ("先勾出蓬松卷发的外轮廓", [ls(hair_outer, 1.9, True, wobble=0.7)]),
    ("一缕缕发丝垂落", [
        *[ls(s, 0.9, wobble=0.5) for s in strands_l],
        *[ls(s, 0.9, wobble=0.5) for s in strands_r],
    ]),
    ("额前落下碎刘海", [ls(bang1,1.1,wobble=0.4), ls(bang2,1.1,wobble=0.4),
                        ls(bang3,1.1,wobble=0.4), ls(bang4,1.1,wobble=0.4)]),
    ("画一张带笑的脸", [ls(face, 1.5, True, wobble=0.6)]),
    ("点上弯眉", [ls(brow_l,1.2,wobble=0.3), ls(brow_r,1.2,wobble=0.3)]),
    ("描出大大的眼睛", [ls(eye_l_top,1.4,wobble=0.3), ls(eye_l_bot,0.8,wobble=0.3),
                        ls(eye_r_top,1.4,wobble=0.3), ls(eye_r_bot,0.8,wobble=0.3)]),
    ("小巧的鼻子和微笑", [ls(nose,1.0,wobble=0.3), ls(mouth,1.3,wobble=0.3),
                         ls(lip_shade,0.6,wobble=0.2)]),
    ("画上脖颈", [ls(neck,1.2,True,wobble=0.4)]),
    ("穿上碎花小上衣", [ls(dress_top,1.5,True,wobble=0.5)]),
    ("领口绣出波浪花边", [ls(collar,1.0,wobble=0.3)]),
    ("裙摆蓬蓬地张开", [ls(skirt,1.6,True,wobble=0.6)]),
    ("用排线勾出裙褶", [ls(f,0.8,wobble=0.3) for f in folds]),
    ("裙摆点两朵小碎花", [ls(fl1,0.8,True,wobble=0.2), ls(fl1c,0.8,True,wobble=0.2),
                          ls(fl2,0.8,True,wobble=0.2), ls(fl2c,0.8,True,wobble=0.2)]),
    ("伸出两只小胳膊", [ls(arm_l,1.3,wobble=0.4), ls(hand_l,1.1,True,wobble=0.3),
                        ls(arm_r,1.3,wobble=0.4), ls(hand_r,1.1,True,wobble=0.3)]),
    ("手里举起一朵小花", [ls(stem,1.0,wobble=0.3), ls(leaf1,0.9,True,wobble=0.2),
                          ls(fh,0.9,True,wobble=0.2), ls(fhc,0.8,True,wobble=0.2)]),
    ("画两条小腿和圆头鞋", [ls(leg_l,1.2,wobble=0.3), ls(leg_r,1.2,wobble=0.3),
                            ls(shoe_l,1.3,True,wobble=0.3), ls(shoe_r,1.3,True,wobble=0.3),
                            ls(shoelace_l,0.7,wobble=0.2), ls(shoelace_r,0.7,wobble=0.2)]),
    ("四周飘几片叶子小花", [ls(bg_leaf1,1.0,True,wobble=0.3), ls(bg_leaf2,1.0,True,wobble=0.3),
                            ls(bg_leaf3,1.0,True,wobble=0.3), ls(bg_flw1,0.9,True,wobble=0.2),
                            ls(bg_flw2,0.9,True,wobble=0.2), ls(bg_flw3,0.9,True,wobble=0.2)]),
]

fill_steps = [
    ("背景小花涂淡粉", [fs(bg_flw1,"#F6B8CF",0.75,wobble=0.3),
                       fs(bg_flw2,"#F6B8CF",0.75,wobble=0.3),
                       fs(bg_flw3,"#F6B8CF",0.75,wobble=0.3)]),
    ("背景叶子涂嫩绿", [fs(bg_leaf1,"#9FD09A",0.85,wobble=0.3),
                       fs(bg_leaf2,"#9FD09A",0.85,wobble=0.3),
                       fs(bg_leaf3,"#9FD09A",0.85,wobble=0.3)]),
    ("小鞋涂成玫红", [fs(shoe_l,"#C8425F",wobble=0.3), fs(shoe_r,"#C8425F",wobble=0.3)]),
    ("胳膊和腿涂上肤色", [fs(arm_l,"#FFD9BE",wobble=0.3), fs(hand_l,"#FFD9BE",wobble=0.3),
                          fs(arm_r,"#FFD9BE",wobble=0.3), fs(hand_r,"#FFD9BE",wobble=0.3),
                          fs(leg_l,"#FFD9BE",wobble=0.3), fs(leg_r,"#FFD9BE",wobble=0.3)]),
    ("卷发底层先涂栗棕", [fs(hair_outer,"#4A3226",1.0,wobble=0.4)]),
    ("脑袋涂上暖肤色", [fs(face,"#FFDCC6",1.0,[eye_l_fill,eye_r_fill],wobble=0.4)]),
    ("发丝用浅棕提亮走向", [ls(s,0.7,wobble=0.4,color="#7A5238") for s in strands_l+strands_r]),
    ("刘海涂深棕", [fs(bang1,"#3E2A20",wobble=0.3), fs(bang2,"#3E2A20",wobble=0.3),
                    fs(bang3,"#3E2A20",wobble=0.3), fs(bang4,"#3E2A20",wobble=0.3)]),
    ("上衣涂成奶油白", [fs(dress_top,"#FFF7EE",wobble=0.3)]),
    ("裙摆涂成淡粉", [fs(skirt,"#FFE3EE",wobble=0.3)]),
    ("裙褶排线加深", hatch([((108,182),(106,206)),((118,183),(117,208)),((138,183),(139,208)),((148,182),(150,206))], width=0.5, gap=2.0)),
    ("裙上小花涂粉和金", [fs(fl1,"#E8699A",wobble=0.2), fs(fl1c,"#FFC83D",wobble=0.2),
                          fs(fl2,"#E8699A",wobble=0.2), fs(fl2c,"#FFC83D",wobble=0.2)]),
    ("手中的花涂樱花粉", [fs(fh,"#F0A0C0",wobble=0.2), fs(fhc,"#FFD24D",wobble=0.2),
                          fs(stem,"#6A9B4E",wobble=0.2), fs(leaf1,"#7FB56A",wobble=0.2)]),
    ("眼睛涂深紫点上高光", [fs(eye_l_fill,"#3A2A3E",wobble=0.2), fs(eye_r_fill,"#3A2A3E",wobble=0.2),
                             fs(gl_l,"#FFFFFF",wobble=0.1), fs(gl_r,"#FFFFFF",wobble=0.1)]),
    ("脸颊扫两团腮红，完成！", [fs(cheek_l,"#F49C87",0.45,wobble=0.3),
                                 fs(cheek_r,"#F49C87",0.45,wobble=0.3)]),
]

all_steps = []
for i, (tip, strokes) in enumerate(line_steps):
    all_steps.append({"id": str(i+1), "tip": tip, "strokes": strokes})
for i, (tip, strokes) in enumerate(fill_steps):
    all_steps.append({"id": str(len(line_steps)+i+1), "tip": tip, "strokes": strokes})

data = {
    "id": "Flower_girl",
    "name": "花间少女",
    "tags": ["二次元","少女","花","线稿上色"],
    "difficulty": 2,
    "viewBox": [0,0,256,256],
    "thumbnail": "ai/anime/Flower_girl.png",
    "steps": all_steps,
}

out_dir = os.path.join(DATA_DIR, "ai", "anime")
os.makedirs(out_dir, exist_ok=True)
json_path = os.path.join(out_dir, "Flower_girl.json")
with open(json_path, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, separators=(",",":"))
print("JSON: %s (%d KB)" % (json_path, os.path.getsize(json_path)//1024))
print("Steps: %d (line=%d, fill=%d)" % (len(all_steps), len(line_steps), len(fill_steps)))

def render_preview(drawing, size=768):
    img = Image.new("RGB", (size, size), "white")
    draw = ImageDraw.Draw(img)
    scale = size / 256.0
    # 按步骤顺序画（先填充后线条，同一层内保持顺序）
    for step in drawing["steps"]:
        for st in step["strokes"]:
            pts = [(x*scale, y*scale) for x, y in st["points"]]
            if st["width"] == 0:
                color = st["fill"]
                opacity = st.get("opacity", 1.0)
                if opacity < 1.0:
                    r,g,b = int(color[1:3],16), int(color[3:5],16), int(color[5:7],16)
                    r = int(r*opacity+255*(1-opacity)); g = int(g*opacity+255*(1-opacity)); b = int(b*opacity+255*(1-opacity))
                    color = "#%02X%02X%02X" % (r,g,b)
                if len(pts) > 2:
                    draw.polygon(pts, fill=color)
            else:
                if len(pts) > 1:
                    draw.line(pts, fill=st["color"], width=max(1,int(st["width"]*scale)))
    return img

preview = render_preview(data)
preview.resize((256,256), Image.LANCZOS).save(os.path.join(out_dir, "Flower_girl.png"), "PNG", optimize=True)
preview.save(os.path.join(os.path.dirname(os.path.abspath(__file__)), "_preview_Flower_girl.png"), "PNG")
print("Preview + thumbnail saved")
