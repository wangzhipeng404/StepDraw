#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成「小男孩」教程（先线稿、后上色），输出到 web/public/data/ai/。"""

import json
import os
import sys

from PIL import Image

from make_cute_set import (
    C, E, B, O, P, POLY, capsule, segs_dense_points,
    build_asset, render_preview, validate, DATA_DIR,
)

OUT_DIR = os.path.join(DATA_DIR, "ai")


def tube(anchors, radius, per=12):
    line = O(anchors)
    return POLY(capsule(segs_dense_points(line["segs"], per_seg=per), radius))


def star(cx, cy, r_out, r_in, n=5):
    import math
    pts = []
    for i in range(n * 2):
        a = math.radians(-90 + i * 180.0 / n)
        r = r_out if i % 2 == 0 else r_in
        pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return P(pts)


BOY = {
    "id": "Cartoon_boy", "name": "小男孩", "dir": "ai",
    "tags": ["人物", "Q版", "线稿上色"], "difficulty": 2,
    "shapes": {
        "ear_l": C(94, 90, 6.5), "ear_r": C(162, 90, 6.5),
        "head": E(128, 84, 34, 32),
        "cap": B([(92, 80), (94, 58), (110, 44), (128, 42), (146, 44),
                  (162, 58), (164, 80), (128, 86)]),
        "cap_band": B([(92, 72), (164, 72), (164, 80), (128, 84), (92, 80)]),
        "pompom": C(128, 36, 6.5),
        "eye_l": C(112, 92, 4.4), "eye_r": C(144, 92, 4.4),
        "gl_l": C(113.2, 90.6, 1.2), "gl_r": C(145.2, 90.6, 1.2),
        "nose": O([(126, 100), (128, 102), (130, 100)]),
        "mouth": O([(118, 106), (128, 111), (138, 106)]),
        "cheek_l": C(100, 101, 7), "cheek_r": C(156, 101, 7),
        "torso": B([(128, 112), (150, 120), (156, 146), (150, 168), (128, 172),
                    (106, 168), (100, 146), (106, 120)]),
        "collar": O([(120, 118), (128, 124), (136, 118)]),
        "shirt_star": star(128, 148, 9, 3.6),
        "arm_l": B([(104, 127), (96, 133), (90, 144), (87, 155), (86, 161),
                    (96, 162), (99, 151), (104, 140), (110, 130), (115, 129)]),
        "arm_r": B([(150, 124), (158, 118), (166, 111), (176, 104), (181, 110),
                    (175, 116), (168, 122), (161, 129), (158, 132)]),
        "hand_l": C(85, 166, 7), "hand_r": C(183, 106, 7.5),
        "shorts": B([(106, 164), (150, 164), (154, 186), (128, 190), (102, 186)]),
        "leg_l": tube([(117, 182), (117, 202)], 6.2),
        "leg_r": tube([(139, 182), (139, 202)], 6.2),
        "shoe_l": E(116, 208, 11.5, 6.5), "shoe_r": E(140, 208, 11.5, 6.5),
        "shadow": E(128, 224, 48, 4.5),
    },
    "line_w": {"ear_l": 1.3, "ear_r": 1.3, "head": 1.5, "cap": 1.5,
               "cap_band": 1.2, "pompom": 1.3,
               "eye_l": 1.2, "eye_r": 1.2, "nose": 1.1, "mouth": 1.1,
               "torso": 1.5, "collar": 1.1,
               "arm_l": 1.4, "arm_r": 1.4, "hand_l": 1.3, "hand_r": 1.3,
               "shorts": 1.4, "leg_l": 1.3, "leg_r": 1.3,
               "shoe_l": 1.3, "shoe_r": 1.3},
    "line_steps": [
        ("先画两只小耳朵", ["ear_l", "ear_r"]),
        ("画一个圆圆的大脑袋", ["head"]),
        ("头顶戴上毛线帽", ["cap"]),
        ("帽子上加个绒球", ["pompom"]),
        ("帽檐下画一道边", ["cap_band"]),
        ("点上两只大眼睛", ["eye_l", "eye_r"]),
        ("加上小鼻子和微笑", ["nose", "mouth"]),
        ("画出圆圆的衣服", ["torso"]),
        ("领口画一道弧", ["collar"]),
        ("画出两条小胳膊", ["arm_l", "arm_r"]),
        ("画两只小手", ["hand_l", "hand_r"]),
        ("下面画小短裤", ["shorts"]),
        ("画出两条腿", ["leg_l", "leg_r"]),
        ("穿上小鞋子", ["shoe_l", "shoe_r"]),
    ],
    "fill_steps": [
        ("地上铺一片影子", [("shadow", "#E4E4EE", 0.4, [])]),
        ("耳朵涂上肤色", [("ear_l", "#FFD9B8", 1, []), ("ear_r", "#FFD9B8", 1, [])]),
        ("脸蛋涂成肤色，五官留白", [("head", "#FFD9B8", 1,
                                ["eye_l", "eye_r", "nose", "mouth"])]),
        ("毛线帽涂成蓝绿色", [("cap", "#4FB3A5", 1, [])]),
        ("帽边涂成橙色", [("cap_band", "#F5A22E", 1, [])]),
        ("绒球涂成黄色", [("pompom", "#FFD24D", 1, [])]),
        ("胳膊和小手涂肤色", [("arm_l", "#FFD9B8", 1, []), ("arm_r", "#FFD9B8", 1, []),
                       ("hand_l", "#FFD9B8", 1, []), ("hand_r", "#FFD9B8", 1, [])]),
        ("衣服涂成奶油色", [("torso", "#FFF1D6", 1, ["collar"])]),
        ("衣服上印一颗橙星星", [("shirt_star", "#F5A22E", 1, [])]),
        ("大腿涂肤色", [("leg_l", "#FFD9B8", 1, []), ("leg_r", "#FFD9B8", 1, [])]),
        ("小短裤涂成深蓝", [("shorts", "#46556B", 1, [])]),
        ("小鞋子涂成红色", [("shoe_l", "#E4574C", 1, []), ("shoe_r", "#E4574C", 1, [])]),
        ("眼睛涂黑，点上高光", [("eye_l", "#332A26", 1, []), ("eye_r", "#332A26", 1, []),
                           ("gl_l", "#FFFFFF", 1, []), ("gl_r", "#FFFFFF", 1, [])]),
        ("脸颊扫两团腮红，完成！", [("cheek_l", "#F49C87", 0.5, []),
                             ("cheek_r", "#F49C87", 0.5, [])]),
    ],
}


def main():
    base = os.path.dirname(os.path.abspath(__file__))
    os.makedirs(OUT_DIR, exist_ok=True)
    drawing = build_asset(BOY)
    with open(os.path.join(OUT_DIR, "Cartoon_boy.json"), "w", encoding="utf-8") as f:
        json.dump(drawing, f, ensure_ascii=False, separators=(",", ":"))
    preview = render_preview(drawing, size=768)
    preview.resize((256, 256), Image.LANCZOS).save(
        os.path.join(OUT_DIR, "Cartoon_boy.png"), "PNG", optimize=True)
    if "--preview" in sys.argv:
        preview.save(os.path.join(base, "_preview_Cartoon_boy.png"), "PNG")
        render_preview(drawing, size=768, with_fills=False).save(
            os.path.join(base, "_preview_Cartoon_boy_line.png"), "PNG")
    errs = validate(drawing)
    print("Cartoon_boy steps=%d %s" % (len(drawing["steps"]), "OK" if not errs else errs))


if __name__ == "__main__":
    main()
