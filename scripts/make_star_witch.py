#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""原创二次元角色：星空魔女（线稿 + 填色，放入 ai/anime）"""

import math
import sys

from make_cute_set import C, E, B, O, P
from subcat_common import run_assets, tube, star, rot_pts

DIR = "ai/anime"


def face(cy=90, ex=14, r=4.8):
    my = cy + 13
    return {
        "eye_l": C(128 - ex, cy, r),
        "eye_r": C(128 + ex, cy, r),
        "gl_l": C(128 - ex + 1.4, cy - 1.6, 1.5),
        "gl_r": C(128 + ex + 1.4, cy - 1.6, 1.5),
        "mouth": O([(124, my), (126, my + 2.5), (128, my + 1.5),
                    (130, my + 2.5), (132, my)]),
        "cheek_l": C(128 - ex - 9, cy + 9, 5.2),
        "cheek_r": C(128 + ex + 9, cy + 9, 5.2),
    }


def ground(base=212):
    return {
        "ground": B([(66, base), (102, base - 6), (128, base - 7),
                     (154, base - 6), (190, base), (154, base + 6),
                     (128, base + 8), (102, base + 6)]),
        "shadow": E(128, base + 14, 56, 4),
    }


def F(shapes, cy=90, ex=14, r=4.8):
    shapes.update(face(cy, ex, r))
    return shapes


def FACE_LW():
    return {"eye_l": 1.2, "eye_r": 1.2, "mouth": 1.1}


def eye_fills():
    return [("eye_l", "#2A1F3D", 1, []), ("eye_r", "#2A1F3D", 1, []),
            ("gl_l", "#FFFFFF", 1, []), ("gl_r", "#FFFFFF", 1, [])]


def cheek_step():
    return ("脸颊扫两团腮红，完成！",
            [("cheek_l", "#F49C87", 0.55, []),
             ("cheek_r", "#F49C87", 0.55, [])])


STAR_WITCH = {
    "id": "Star_witch",
    "name": "星空魔女",
    "dir": DIR,
    "tags": ["二次元", "魔女", "星星", "线稿上色"],
    "difficulty": 2,
    "shapes": dict(F({
        # 帽子
        "hat_brim": E(128, 62, 42, 8),
        "hat_cone": B([(100, 62), (118, 28), (128, 18), (138, 28), (156, 62)]),
        "hat_star": star(128, 30, 7, 3, 4),
        # 头发
        "hair_back": B([(96, 78), (92, 56), (108, 42), (128, 38),
                        (148, 42), (164, 56), (160, 78), (166, 120),
                        (158, 142), (148, 120), (146, 96),
                        (128, 86), (110, 96), (108, 120),
                        (98, 142), (90, 120)]),
        "fringe": B([(104, 76), (108, 60), (118, 52), (128, 56),
                     (138, 52), (148, 60), (152, 76), (142, 68),
                     (128, 64), (114, 68)]),
        # 头
        "head": E(128, 88, 30, 28),
        # 衣服
        "dress_top": P([(108, 112), (148, 112), (150, 138), (106, 138)]),
        "skirt": B([(106, 138), (150, 138), (164, 176), (170, 190),
                    (128, 196), (86, 190), (92, 176)]),
        "skirt_star1": star(116, 162, 4, 1.8, 4),
        "skirt_star2": star(140, 156, 3.5, 1.5, 4),
        "skirt_star3": star(128, 174, 3, 1.3, 4),
        # 蝴蝶结
        "bow_l": P([(114, 118), (126, 122), (116, 128)]),
        "bow_r": P([(142, 118), (130, 122), (140, 128)]),
        "bow_c": C(128, 122, 2.4),
        # 手臂
        "arm_l": tube([(108, 124), (94, 148), (88, 162)], 3.4),
        "arm_r": tube([(148, 124), (162, 144), (170, 148)], 3.4),
        # 水晶球
        "orb": C(176, 138, 10),
        "orb_glow": C(176, 135, 3.5),
        "hand_r": C(170, 148, 3.2),
        # 腿和鞋
        "leg_l": tube([(118, 190), (116, 204)], 4),
        "leg_r": tube([(138, 190), (140, 204)], 4),
        "shoe_l": E(113, 208, 8.5, 5),
        "shoe_r": E(143, 208, 8.5, 5),
        # 背景星星
        "bg_star1": star(52, 36, 5, 2, 4),
        "bg_star2": star(196, 48, 4, 1.8, 4),
        "bg_star3": star(62, 150, 3.5, 1.5, 4),
        "bg_star4": star(192, 170, 4, 1.8, 4),
    }, cy=88, ex=14, r=5.2), **ground()),
    "line_w": dict({
        "hat_brim": 1.5, "hat_cone": 1.6, "hat_star": 1.2,
        "hair_back": 1.5, "fringe": 1.3, "head": 1.5,
        "dress_top": 1.5, "skirt": 1.5,
        "skirt_star1": 0.9, "skirt_star2": 0.9, "skirt_star3": 0.9,
        "bow_l": 1.0, "bow_r": 1.0, "bow_c": 0.9,
        "arm_l": 1.3, "arm_r": 1.3,
        "orb": 1.4, "orb_glow": 0.9, "hand_r": 1.0,
        "leg_l": 1.2, "leg_r": 1.2,
        "shoe_l": 1.1, "shoe_r": 1.1,
        "bg_star1": 0.9, "bg_star2": 0.9, "bg_star3": 0.8, "bg_star4": 0.8,
        "ground": 1.3,
    }, **FACE_LW()),
    "line_steps": [
        ("先画尖尖的魔女帽", ["hat_brim", "hat_cone"]),
        ("帽顶点缀小星星", ["hat_star"]),
        ("画上披到腰的银发", ["hair_back"]),
        ("额前垂下碎刘海", ["fringe"]),
        ("画一个圆脑袋", ["head"]),
        ("点上大大的星星眼", ["eye_l", "eye_r"]),
        ("画上甜美的微笑", ["mouth"]),
        ("穿上紫色小上衣", ["dress_top"]),
        ("裙摆蓬蓬地张开", ["skirt"]),
        ("裙上绣三颗小星星", ["skirt_star1", "skirt_star2", "skirt_star3"]),
        ("胸前别蝴蝶结", ["bow_l", "bow_r", "bow_c"]),
        ("伸出两只小胳膊", ["arm_l", "arm_r"]),
        ("手里托起水晶球", ["orb", "orb_glow", "hand_r"]),
        ("画两条小短腿", ["leg_l", "leg_r"]),
        ("穿上星星小鞋", ["shoe_l", "shoe_r"]),
        ("空中飘几颗小星星", ["bg_star1", "bg_star2", "bg_star3", "bg_star4"]),
        ("脚下画一片草地", ["ground"]),
    ],
    "fill_steps": [
        ("地上铺一片影子", [("shadow", "#E8E0F0", 0.4, [])]),
        ("草地涂成嫩绿色", [("ground", "#8FD06A", 1, [])]),
        ("背景星星涂淡黄", [
            ("bg_star1", "#FFF3B0", 0.7, []),
            ("bg_star2", "#FFF3B0", 0.7, []),
            ("bg_star3", "#FFF3B0", 0.6, []),
            ("bg_star4", "#FFF3B0", 0.6, []),
        ]),
        ("小鞋涂成深紫色", [("shoe_l", "#5B3A8C", 1, []),
                          ("shoe_r", "#5B3A8C", 1, [])]),
        ("胳膊和腿涂上肤色", [("arm_l", "#FFD9BE", 1, []),
                           ("arm_r", "#FFD9BE", 1, []),
                           ("leg_l", "#FFD9BE", 1, []),
                           ("leg_r", "#FFD9BE", 1, [])]),
        ("脑袋涂上肤色", [("head", "#FFD9BE", 1, ["eye_l", "eye_r", "mouth"])]),
        ("长发涂成银紫色", [("hair_back", "#B8A9D4", 1, []),
                          ("fringe", "#B8A9D4", 1, [])]),
        ("帽子涂成深紫", [("hat_brim", "#4A2D73", 1, []),
                        ("hat_cone", "#4A2D73", 1, [])]),
        ("帽顶星星涂金色", [("hat_star", "#FFC83D", 1, [])]),
        ("上衣涂成薰衣草紫", [("dress_top", "#9B7ECF", 1, [])]),
        ("裙摆涂成渐变紫", [("skirt", "#C4A6E8", 1, [])]),
        ("裙上星星涂亮金", [
            ("skirt_star1", "#FFD24D", 1, []),
            ("skirt_star2", "#FFD24D", 1, []),
            ("skirt_star3", "#FFD24D", 1, []),
        ]),
        ("蝴蝶结涂成玫瑰粉", [("bow_l", "#E87DA0", 1, []),
                            ("bow_r", "#E87DA0", 1, []),
                            ("bow_c", "#E87DA0", 1, [])]),
        ("水晶球涂淡蓝", [("orb", "#A8D8F0", 1, [])]),
        ("球心点一坨光", [("orb_glow", "#FFFFFF", 0.9, [])]),
    ] + [("眼睛涂深紫点上高光", eye_fills()), cheek_step()],
}


if __name__ == "__main__":
    preview = "--preview" in sys.argv
    run_assets([STAR_WITCH], preview=preview)
