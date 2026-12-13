#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AI 绘画 · 风景子类 10 幅：简笔线条 + 少量水彩点缀、大面积留白。"""

import math
import sys

from make_cute_set import C, E, B, O, P
from subcat_common import run_assets, tube, star, rot_pts

DIR = "ai/scenery"


def sharp(pts):
    pts = [(float(x), float(y)) for x, y in pts]
    segs = [(pts[i], pts[i], pts[i + 1], pts[i + 1])
            for i in range(len(pts) - 1)]
    return dict(segs=segs, closed=False)


def sun(cx=70, cy=84, r=12, n=8):
    d = {"sun": C(cx, cy, r)}
    for i in range(n):
        a = math.radians(i * (360.0 / n) + 22.5)
        r1 = r + 3.5
        r2 = r + 3.5 + r * 0.6
        d["ray_%d" % i] = O([(cx + r1 * math.cos(a), cy + r1 * math.sin(a)),
                             (cx + r2 * math.cos(a), cy + r2 * math.sin(a))])
    return d


def sun_lw(n=8):
    return dict({"sun": 1.5}, **{"ray_%d" % i: 1.2 for i in range(n)})


def tree(prefix, cx, base, h, w):
    top = base - h
    leaf = B([(cx, top), (cx + 0.42 * w, top + 0.22 * h),
              (cx + 0.5 * w, top + 0.5 * h), (cx + 0.42 * w, top + 0.78 * h),
              (cx, top + 0.86 * h), (cx - 0.42 * w, top + 0.78 * h),
              (cx - 0.5 * w, top + 0.5 * h), (cx - 0.42 * w, top + 0.22 * h)])
    return {prefix + "_leaf": leaf,
            prefix + "_trunk": O([(cx, base), (cx, top + 0.88 * h)])}


def palm(prefix, bx, by, tx, ty):
    d = {prefix + "_trunk": O([(bx, by), (tx, ty)])}
    leaf = [(0, 0), (-4, -8), (-4, -16), (0, -23), (4, -16), (4, -8)]
    for i, deg in enumerate((-115, -55, 55, 115)):
        abs_leaf = [(tx + dx, ty + dy) for dx, dy in leaf]
        d["%s_frond_%d" % (prefix, i)] = B(rot_pts(abs_leaf, tx, ty, deg))
    return d


def palm_lw(prefix):
    d = {prefix + "_trunk": 1.4}
    for i in range(4):
        d["%s_frond_%d" % (prefix, i)] = 1.2
    return d


def crescent(cx, cy, r):
    return P([(cx + 0.55 * r, cy - 0.9 * r), (cx - 0.3 * r, cy - 0.85 * r),
              (cx - 0.85 * r, cy - 0.2 * r), (cx - 0.8 * r, cy + 0.5 * r),
              (cx - 0.2 * r, cy + 0.95 * r), (cx + 0.5 * r, cy + 0.7 * r),
              (cx - 0.05 * r, cy + 0.35 * r), (cx - 0.2 * r, cy - 0.1 * r),
              (cx + 0.1 * r, cy - 0.55 * r)])


PICKETS = [O([(x, 178), (x, 196)]) for x in (48, 60, 72, 84)]

COTTAGE = {
    "id": "Sunny_cottage", "name": "太阳小屋", "dir": DIR,
    "tags": ["风景", "小屋", "线稿上色"], "difficulty": 2,
    "shapes": dict({
        "ground": O([(28, 200), (228, 200)]),
        "fence_rail": O([(42, 178), (96, 178)]),
        "house": P([(96, 148), (96, 200), (160, 200), (160, 148)]),
        "roof": P([(88, 150), (128, 114), (168, 150)]),
        "window": P([(112, 160), (132, 160), (132, 178), (112, 178)]),
        "win_v": O([(122, 160), (122, 178)]),
        "win_h": O([(112, 169), (132, 169)]),
    }, **{("picket_%d" % i): p for i, p in enumerate(PICKETS)},
        **tree("tree_g", 178, 200, 84, 30),
        **tree("tree_o", 208, 200, 72, 26),
        **sun(70, 80, 12)),
    "line_w": dict({
        "ground": 1.5, "fence_rail": 1.4, "house": 1.6, "roof": 1.6,
        "window": 1.3, "win_v": 1.1, "win_h": 1.1,
        "tree_g_leaf": 1.5, "tree_g_trunk": 1.4,
        "tree_o_leaf": 1.5, "tree_o_trunk": 1.4,
    }, **{"picket_%d" % i: 1.3 for i in range(len(PICKETS))}, **sun_lw()),
    "line_steps": [
        ("先画一条地平线", ["ground"]),
        ("左边画一排篱笆", ["fence_rail"] + ["picket_%d" % i
                                     for i in range(len(PICKETS))]),
        ("中间画小屋的墙", ["house"]),
        ("给房子盖上屋顶", ["roof"]),
        ("墙上开一扇小窗", ["window", "win_v", "win_h"]),
        ("右边画一棵绿树", ["tree_g_trunk", "tree_g_leaf"]),
        ("旁边再画一棵橘树", ["tree_o_trunk", "tree_o_leaf"]),
        ("左上角画个太阳", ["sun"]),
        ("太阳四周画光芒", ["ray_%d" % i for i in range(8)]),
    ],
    "fill_steps": [
        ("太阳涂成暖红色", [("sun", "#E4574C", 1, [])]),
        ("绿树涂成青绿色", [("tree_g_leaf", "#7CC96B", 1, [])]),
        ("橘树涂成暖橘色，完成！", [("tree_o_leaf", "#F0A04B", 1, [])]),
    ],
}

LAMP = {
    "id": "Night_lamp", "name": "路灯月夜", "dir": DIR,
    "tags": ["风景", "夜晚", "线稿上色"], "difficulty": 2,
    "shapes": {
        "bush": B([(42, 178), (46, 164), (56, 158), (64, 166), (74, 156),
                   (86, 154), (94, 162), (104, 158), (114, 166), (118, 178),
                   (38, 178)]),
        "road": O([(26, 196), (84, 190), (140, 186), (212, 192)]),
        "road_fork": O([(140, 186), (162, 196), (206, 204)]),
        "lamp_pole": O([(166, 196), (166, 106)]),
        "lamp_cap": P([(166, 58), (185, 92), (147, 92)]),
        "lamp_body": P([(156, 92), (176, 92), (171, 108), (161, 108)]),
        "lamp_win": P([(161, 94), (171, 94), (168, 106), (164, 106)]),
        "lamp_wing_l": O([(150, 92), (138, 86)]),
        "lamp_wing_r": O([(182, 92), (194, 86)]),
        "moon": crescent(88, 64, 16),
        "star_0": star(60, 86, 6, 2.6),
        "star_1": star(114, 70, 5, 2.2),
        "star_2": star(102, 98, 4.5, 2),
        "star_3": star(126, 90, 4, 1.8),
    },
    "line_w": {"bush": 1.5, "road": 1.5, "road_fork": 1.4,
               "lamp_pole": 1.5, "lamp_cap": 1.5, "lamp_body": 1.4,
               "lamp_win": 1.0, "lamp_wing_l": 1.3, "lamp_wing_r": 1.3,
               "moon": 1.4, "star_0": 1.2, "star_1": 1.2,
               "star_2": 1.1, "star_3": 1.1},
    "line_steps": [
        ("左边画一丛灌木", ["bush"]),
        ("画一条弯弯的小路", ["road", "road_fork"]),
        ("右边立一根灯柱", ["lamp_pole"]),
        ("灯柱顶上画灯罩", ["lamp_cap", "lamp_body", "lamp_wing_l",
                       "lamp_wing_r"]),
        ("灯罩里透出灯光", ["lamp_win"]),
        ("天上挂一轮弯月", ["moon"]),
        ("旁边再点几颗星", ["star_0", "star_1", "star_2", "star_3"]),
    ],
    "fill_steps": [
        ("灌木涂成湖绿色", [("bush", "#5FC39A", 1, [])]),
        ("灯罩涂成黑色", [("lamp_cap", "#2B2B33", 1, []),
                      ("lamp_body", "#2B2B33", 1, [])]),
        ("灯光涂成暖黄色", [("lamp_win", "#FFE066", 1, [])]),
        ("月亮和星星涂成黄色，完成！",
         [("moon", "#FFE066", 1, []), ("star_0", "#FFD84D", 1, []),
          ("star_1", "#FFD84D", 1, []), ("star_2", "#FFD84D", 1, []),
          ("star_3", "#FFD84D", 1, [])]),
    ],
}

PALMS = {
    "id": "Sea_palms", "name": "海边椰树", "dir": DIR,
    "tags": ["风景", "海边", "线稿上色"], "difficulty": 2,
    "shapes": dict({
        "sun": C(128, 80, 10),
        "shore": O([(46, 196), (108, 192), (140, 200), (212, 208)]),
        "sea_line": O([(136, 162), (226, 164)]),
        "mountain": sharp([(140, 150), (146, 132), (156, 118), (166, 132),
                           (174, 142), (182, 130), (192, 144)]),
        "wave_0": O([(150, 170), (166, 168), (182, 170)]),
        "wave_1": O([(160, 180), (176, 178), (192, 180)]),
        "wave_2": O([(196, 160), (208, 158), (220, 160)]),
        "boat_hull": P([(170, 176), (190, 176), (186, 182), (174, 182)]),
        "boat_sail": P([(180, 158), (180, 174), (170, 174)]),
    }, **palm("palm_0", 78, 196, 84, 128),
        **palm("palm_1", 104, 198, 106, 148),
        **palm("palm_2", 128, 198, 130, 140)),
    "line_w": dict({
        "sun": 1.5, "shore": 1.5, "sea_line": 1.3, "mountain": 1.4,
        "wave_0": 1.2, "wave_1": 1.2, "wave_2": 1.2,
        "boat_hull": 1.3, "boat_sail": 1.3,
    }, **palm_lw("palm_0"), **palm_lw("palm_1"), **palm_lw("palm_2")),
    "line_steps": [
        ("先画一轮红日", ["sun"]),
        ("左边画三棵椰树", ["palm_0_trunk", "palm_1_trunk", "palm_2_trunk"]),
        ("椰树顶上长出叶子", ["palm_0_frond_0", "palm_0_frond_1",
                        "palm_0_frond_2", "palm_0_frond_3",
                        "palm_1_frond_0", "palm_1_frond_1",
                        "palm_1_frond_2", "palm_1_frond_3",
                        "palm_2_frond_0", "palm_2_frond_1",
                        "palm_2_frond_2", "palm_2_frond_3"]),
        ("右边画连绵远山", ["mountain"]),
        ("画一道细细的海平线", ["sea_line"]),
        ("海上画几道波纹", ["wave_0", "wave_1", "wave_2"]),
        ("海面漂一只小帆船", ["boat_hull", "boat_sail"]),
        ("脚下勾一条海岸线", ["shore"]),
    ],
    "fill_steps": [
        ("太阳涂成暖红色", [("sun", "#E4574C", 1, [])]),
        ("船身涂成黑色", [("boat_hull", "#3B3B44", 1, [])]),
        ("船帆涂成红色，完成！", [("boat_sail", "#E4574C", 1, [])]),
    ],
}

BEACH = {
    "id": "Beach_umbrella", "name": "沙滩伞椅", "dir": DIR,
    "tags": ["风景", "沙滩", "线稿上色"], "difficulty": 2,
    "shapes": dict({
        "ground": O([(30, 196), (226, 196)]),
        "dune": B([(96, 196), (106, 184), (124, 181), (142, 186), (156, 196)]),
        "umb_pole": O([(92, 196), (92, 108)]),
        "canopy": B([(44, 148), (50, 124), (68, 110), (92, 104),
                     (116, 110), (134, 124), (140, 148)]),
        "scallop_0": O([(44, 148), (53, 154), (62, 148)]),
        "scallop_1": O([(62, 148), (72, 154), (82, 148)]),
        "scallop_2": O([(82, 148), (92, 154), (102, 148)]),
        "scallop_3": O([(102, 148), (112, 154), (122, 148)]),
        "scallop_4": O([(122, 148), (131, 154), (140, 148)]),
        "bed": P([(52, 170), (84, 170), (94, 190), (62, 190)]),
        "bed_line_0": O([(62, 170), (70, 190)]),
        "bed_line_1": O([(70, 170), (78, 190)]),
        "bed_line_2": O([(78, 170), (86, 190)]),
        "bed_leg_0": O([(58, 190), (58, 196)]),
        "bed_leg_1": O([(88, 190), (88, 196)]),
        "sun": C(120, 66, 9),
    }, **palm("palm_0", 176, 194, 180, 140),
        **palm("palm_1", 202, 196, 204, 150),
        **palm("palm_2", 222, 196, 222, 162)),
    "line_w": dict({
        "ground": 1.5, "dune": 1.4, "umb_pole": 1.5, "canopy": 1.6,
        "scallop_0": 1.3, "scallop_1": 1.3, "scallop_2": 1.3,
        "scallop_3": 1.3, "scallop_4": 1.3, "bed": 1.4,
        "bed_line_0": 1.1, "bed_line_1": 1.1, "bed_line_2": 1.1,
        "bed_leg_0": 1.2, "bed_leg_1": 1.2, "sun": 1.5,
    }, **palm_lw("palm_0"), **palm_lw("palm_1"), **palm_lw("palm_2")),
    "line_steps": [
        ("先画一条沙滩线", ["ground"]),
        ("沙丘微微隆起", ["dune"]),
        ("立起一把遮阳伞", ["umb_pole"]),
        ("撑开圆圆的大伞面", ["canopy"]),
        ("伞沿画一排波浪边", ["scallop_0", "scallop_1", "scallop_2",
                         "scallop_3", "scallop_4"]),
        ("旁边摆一张躺椅", ["bed", "bed_line_0", "bed_line_1",
                        "bed_line_2", "bed_leg_0", "bed_leg_1"]),
        ("右边画三棵小椰树", ["palm_0_trunk", "palm_1_trunk", "palm_2_trunk"] +
                        ["palm_%d_frond_%d" % (p, f) for p in range(3)
                         for f in range(4)]),
        ("天上挂个黄太阳", ["sun"]),
    ],
    "fill_steps": [
        ("沙丘涂成浅米色", [("dune", "#F6EFC8", 0.85, [])]),
        ("太阳涂成金黄色", [("sun", "#FFD24D", 1, [])]),
        ("伞面涂成浅蓝色", [("canopy", "#BFE3F5", 0.9, [])]),
        ("给伞面画上伞骨", [("rib_0", "#333333", 1, []),
                        ("rib_1", "#333333", 1, []),
                        ("rib_2", "#333333", 1, []),
                        ("rib_3", "#333333", 1, [])]),
    ],
}
BEACH["shapes"].update({
    "rib_0": tube([(92, 106), (54, 146)], 1.3),
    "rib_1": tube([(92, 106), (73, 147)], 1.3),
    "rib_2": tube([(92, 106), (111, 147)], 1.3),
    "rib_3": tube([(92, 106), (130, 146)], 1.3),
})

CABIN = {
    "id": "Mountain_cabin", "name": "山中木屋", "dir": DIR,
    "tags": ["风景", "山野", "线稿上色"], "difficulty": 2,
    "shapes": dict({
        "ground": O([(28, 202), (228, 202)]),
        "mount": sharp([(120, 146), (132, 120), (142, 136), (156, 108),
                        (168, 132), (180, 146)]),
        "cabin": P([(70, 158), (70, 202), (122, 202), (122, 158)]),
        "roof": P([(62, 160), (96, 132), (130, 160)]),
        "door": P([(88, 202), (88, 180), (104, 180), (104, 202)]),
        "win": P([(74, 168), (88, 168), (88, 180), (74, 180)]),
        "pine0_top": P([(148, 148), (134, 184), (162, 184)]),
        "pine0_trunk": O([(148, 184), (148, 202)]),
        "pine1_top": P([(174, 164), (162, 192), (186, 192)]),
        "pine1_trunk": O([(174, 192), (174, 202)]),
        "bird_0": O([(58, 92), (64, 88), (70, 92)]),
        "bird_1": O([(76, 82), (81, 79), (86, 82)]),
    }, **sun(58, 64, 10)),
    "line_w": dict({
        "ground": 1.5, "mount": 1.4, "cabin": 1.6, "roof": 1.6,
        "door": 1.3, "win": 1.2, "pine0_top": 1.4, "pine0_trunk": 1.3,
        "pine1_top": 1.4, "pine1_trunk": 1.3, "bird_0": 1.1, "bird_1": 1.1,
    }, **sun_lw()),
    "line_steps": [
        ("先画一条地平线", ["ground"]),
        ("右边画一座小山", ["mount"]),
        ("左边画间小木屋", ["cabin"]),
        ("给木屋盖上屋顶", ["roof"]),
        ("开一扇小门", ["door"]),
        ("墙上开一扇窗", ["win"]),
        ("旁边画棵大松树", ["pine0_top", "pine0_trunk"]),
        ("再补一棵小松树", ["pine1_top", "pine1_trunk"]),
        ("天上画两只小鸟", ["bird_0", "bird_1"]),
        ("左上角画个太阳", ["sun"] + ["ray_%d" % i for i in range(8)]),
    ],
    "fill_steps": [
        ("太阳涂成暖红色", [("sun", "#E4574C", 1, [])]),
        ("两棵松树涂成深绿", [("pine0_top", "#5FB44A", 1, []),
                        ("pine1_top", "#6FBF54", 1, [])]),
        ("小门涂成木棕色，完成！", [("door", "#A9704B", 1, [])]),
    ],
}

BENCH = {
    "id": "Lakeside_bench", "name": "湖边长椅", "dir": DIR,
    "tags": ["风景", "湖边", "线稿上色"], "difficulty": 2,
    "shapes": dict({
        "ground": O([(28, 200), (228, 200)]),
        "lake_line": O([(118, 178), (226, 178)]),
        "wave_0": O([(132, 186), (148, 184), (164, 186)]),
        "wave_1": O([(176, 192), (192, 190), (208, 192)]),
        "willow_trunk": O([(62, 200), (66, 144)]),
        "willow_leaf": B([(66, 104), (82, 100), (96, 110), (100, 126),
                          (94, 140), (82, 146), (70, 140), (58, 126),
                          (56, 112)]),
        "strand_0": O([(58, 130), (54, 154)]),
        "strand_1": O([(70, 142), (68, 162)]),
        "strand_2": O([(88, 142), (90, 162)]),
        "strand_3": O([(98, 128), (100, 150)]),
        "bench_back": P([(122, 158), (170, 158), (170, 165), (122, 165)]),
        "bench_seat": P([(118, 176), (172, 176), (172, 184), (118, 184)]),
        "bench_sup_0": O([(126, 165), (126, 176)]),
        "bench_sup_1": O([(166, 165), (166, 176)]),
        "bench_leg_0": O([(126, 184), (126, 198)]),
        "bench_leg_1": O([(164, 184), (164, 198)]),
    }, **sun(204, 72, 9)),
    "line_w": dict({
        "ground": 1.5, "lake_line": 1.3, "wave_0": 1.2, "wave_1": 1.2,
        "willow_trunk": 1.5, "willow_leaf": 1.5, "strand_0": 1.2,
        "strand_1": 1.2, "strand_2": 1.2, "strand_3": 1.2, "bench_back": 1.4,
        "bench_seat": 1.4, "bench_sup_0": 1.1, "bench_sup_1": 1.1,
        "bench_leg_0": 1.2, "bench_leg_1": 1.2,
    }, **sun_lw()),
    "line_steps": [
        ("先画一条地平线", ["ground"]),
        ("右边画一片湖水", ["lake_line"]),
        ("湖上画两道水波", ["wave_0", "wave_1"]),
        ("左边画棵垂柳", ["willow_trunk", "willow_leaf"]),
        ("柳枝垂到半空", ["strand_0", "strand_1", "strand_2", "strand_3"]),
        ("画一张长椅的椅背", ["bench_back"]),
        ("下面画椅面", ["bench_seat"]),
        ("装上椅腿", ["bench_sup_0", "bench_sup_1",
                   "bench_leg_0", "bench_leg_1"]),
        ("右上角画个太阳", ["sun"] + ["ray_%d" % i for i in range(8)]),
    ],
    "fill_steps": [
        ("太阳涂成暖红色", [("sun", "#E4574C", 1, [])]),
        ("柳树涂成嫩绿色", [("willow_leaf", "#86CE6F", 1, [])]),
        ("长椅涂成木色，完成！", [("bench_back", "#B5794F", 1, []),
                          ("bench_seat", "#B5794F", 1, [])]),
    ],
}

LIGHTHOUSE = {
    "id": "Seaside_lighthouse", "name": "海边灯塔", "dir": DIR,
    "tags": ["风景", "灯塔", "线稿上色"], "difficulty": 2,
    "shapes": dict({
        "horizon": O([(28, 188), (228, 184)]),
        "cliff": O([(48, 188), (56, 164), (72, 156), (88, 164), (94, 188)]),
        "tower": P([(74, 158), (92, 158), (96, 110), (70, 110)]),
        "stripe_0": P([(72, 124), (94, 124), (95, 132), (71, 132)]),
        "stripe_1": P([(71, 142), (95, 142), (96, 150), (70, 150)]),
        "lamp": P([(74, 110), (88, 110), (88, 98), (74, 98)]),
        "roof": P([(70, 100), (81, 86), (92, 100)]),
        "wave_0": O([(108, 182), (124, 180), (140, 182)]),
        "wave_1": O([(148, 190), (164, 188), (180, 190)]),
        "wave_2": O([(190, 180), (206, 178), (222, 180)]),
        "gull_0": O([(148, 118), (154, 114), (160, 118)]),
        "gull_1": O([(168, 106), (172, 103), (176, 106)]),
    }, **sun(206, 78, 9)),
    "line_w": dict({
        "horizon": 1.4, "cliff": 1.4, "tower": 1.6, "stripe_0": 1.1,
        "stripe_1": 1.1, "lamp": 1.4, "roof": 1.5, "wave_0": 1.2,
        "wave_1": 1.2, "wave_2": 1.2, "gull_0": 1.1, "gull_1": 1.1,
    }, **sun_lw()),
    "line_steps": [
        ("先画一条海平线", ["horizon"]),
        ("左边画一段礁石岸", ["cliff"]),
        ("岸上立一座灯塔", ["tower"]),
        ("塔身刷两道条纹", ["stripe_0", "stripe_1"]),
        ("塔顶画灯室", ["lamp"]),
        ("灯室盖上尖顶", ["roof"]),
        ("海面画三道波纹", ["wave_0", "wave_1", "wave_2"]),
        ("天上飞两只海鸥", ["gull_0", "gull_1"]),
        ("右上角画个太阳", ["sun"] + ["ray_%d" % i for i in range(8)]),
    ],
    "fill_steps": [
        ("太阳涂成暖红色", [("sun", "#E4574C", 1, [])]),
        ("塔身留白，条纹涂红", [("tower", "#FFF7EC", 1,
                          ["stripe_0", "stripe_1"]),
                         ("stripe_0", "#E4574C", 1, []),
                         ("stripe_1", "#E4574C", 1, [])]),
        ("灯室涂成暖黄色", [("lamp", "#FFE066", 1, [])]),
        ("尖顶涂成红色，完成！", [("roof", "#E4574C", 1, [])]),
    ],
}

SCARECROW = {
    "id": "Field_scarecrow", "name": "田间稻草人", "dir": DIR,
    "tags": ["风景", "田野", "线稿上色"], "difficulty": 2,
    "shapes": dict({
        "ground": O([(28, 204), (228, 204)]),
        "row_0": O([(52, 204), (84, 188)]),
        "row_1": O([(82, 204), (114, 188)]),
        "row_2": O([(112, 204), (144, 188)]),
        "pole": O([(152, 204), (152, 120)]),
        "cross": O([(128, 146), (176, 146)]),
        "head": C(152, 112, 10),
        "hat": P([(136, 104), (168, 104), (160, 94), (144, 94)]),
        "shirt": P([(134, 132), (170, 132), (174, 162), (130, 162)]),
        "bird_0": O([(96, 92), (103, 87), (110, 92)]),
        "bird_1": O([(114, 82), (119, 79), (124, 82)]),
        "bird_2": O([(196, 88), (203, 83), (210, 88)]),
    }, **sun(66, 68, 12)),
    "line_w": dict({
        "ground": 1.5, "row_0": 1.3, "row_1": 1.3, "row_2": 1.3,
        "pole": 1.5, "cross": 1.4, "head": 1.4, "hat": 1.4, "shirt": 1.5,
        "bird_0": 1.1, "bird_1": 1.1, "bird_2": 1.1,
    }, **sun_lw()),
    "line_steps": [
        ("先画一条田埂线", ["ground"]),
        ("田里画几道垄沟", ["row_0", "row_1", "row_2"]),
        ("中间立一根木杆", ["pole"]),
        ("横着架起手臂", ["cross"]),
        ("顶上画个圆脑袋", ["head"]),
        ("头上戴顶草帽", ["hat"]),
        ("身上披一件小衫", ["shirt"]),
        ("天上画三只小鸟", ["bird_0", "bird_1", "bird_2"]),
        ("左上角画个太阳", ["sun"] + ["ray_%d" % i for i in range(8)]),
    ],
    "fill_steps": [
        ("太阳涂成暖红色", [("sun", "#E4574C", 1, [])]),
        ("草帽涂成麦黄色", [("hat", "#E0B97A", 1, [])]),
        ("小衫涂成天蓝色，完成！", [("shirt", "#8FB6D9", 1, [])]),
    ],
}

SNOW = {
    "id": "Snowy_pines", "name": "雪夜松林", "dir": DIR,
    "tags": ["风景", "雪夜", "线稿上色"], "difficulty": 2,
    "shapes": dict({
        "snow_0": O([(28, 196), (92, 190), (150, 194), (226, 190)]),
        "snow_1": O([(52, 208), (120, 204), (198, 208)]),
        "pine0_top": P([(70, 104), (54, 148), (86, 148)]),
        "pine0_bot": P([(70, 128), (44, 182), (96, 182)]),
        "pine0_trunk": O([(70, 182), (70, 200)]),
        "pine1_top": P([(130, 92), (112, 140), (148, 140)]),
        "pine1_bot": P([(130, 118), (104, 170), (156, 170)]),
        "pine1_trunk": O([(130, 170), (130, 200)]),
        "pine2_top": P([(184, 128), (170, 162), (198, 162)]),
        "pine2_bot": P([(184, 148), (162, 188), (206, 188)]),
        "pine2_trunk": O([(184, 188), (184, 202)]),
        "moon": crescent(58, 60, 13),
        "flake_0": C(104, 52, 1.6), "flake_1": C(150, 44, 1.5),
        "flake_2": C(204, 66, 1.7), "flake_3": C(92, 86, 1.4),
        "flake_4": C(214, 104, 1.5), "flake_5": C(160, 76, 1.4),
    }),
    "line_w": {"snow_0": 1.4, "snow_1": 1.4,
               "pine0_top": 1.4, "pine0_bot": 1.5, "pine0_trunk": 1.3,
               "pine1_top": 1.4, "pine1_bot": 1.5, "pine1_trunk": 1.3,
               "pine2_top": 1.4, "pine2_bot": 1.5, "pine2_trunk": 1.3,
               "moon": 1.4, "flake_0": 1.1, "flake_1": 1.1, "flake_2": 1.1,
               "flake_3": 1.1, "flake_4": 1.1, "flake_5": 1.1},
    "line_steps": [
        ("先画两道雪坡", ["snow_0", "snow_1"]),
        ("左边画一棵大松树", ["pine0_top", "pine0_bot", "pine0_trunk"]),
        ("中间画一棵高松树", ["pine1_top", "pine1_bot", "pine1_trunk"]),
        ("右边画一棵小松树", ["pine2_top", "pine2_bot", "pine2_trunk"]),
        ("天上挂一轮弯月", ["moon"]),
        ("空中飘几片雪花", ["flake_0", "flake_1", "flake_2",
                       "flake_3", "flake_4", "flake_5"]),
    ],
    "fill_steps": [
        ("三棵松树涂成墨绿", [("pine0_top", "#3E8E3E", 1, []),
                        ("pine0_bot", "#3E8E3E", 1, []),
                        ("pine1_top", "#4E9E4A", 1, []),
                        ("pine1_bot", "#4E9E4A", 1, []),
                        ("pine2_top", "#4E9E4A", 1, []),
                        ("pine2_bot", "#4E9E4A", 1, [])]),
        ("弯月涂成暖黄", [("moon", "#FFE066", 1, [])]),
        ("雪花点上淡蓝，完成！", [("flake_0", "#D6EAF7", 1, []),
                           ("flake_1", "#D6EAF7", 1, []),
                           ("flake_2", "#D6EAF7", 1, []),
                           ("flake_3", "#D6EAF7", 1, []),
                           ("flake_4", "#D6EAF7", 1, []),
                           ("flake_5", "#D6EAF7", 1, [])]),
    ],
}

KITE = {
    "id": "Kite_hill", "name": "山坡风筝", "dir": DIR,
    "tags": ["风景", "风筝", "线稿上色"], "difficulty": 2,
    "shapes": dict({
        "hill": O([(32, 196), (64, 178), (96, 188), (132, 172), (168, 186),
                   (204, 174), (232, 192)]),
        "kite": P([(150, 88), (168, 106), (150, 128), (132, 106)]),
        "kite_v": O([(150, 88), (150, 128)]),
        "kite_h": O([(132, 106), (168, 106)]),
        "tail": O([(150, 128), (144, 148), (150, 162), (142, 178)]),
        "bow_0": P([(146, 142), (156, 146), (148, 150)]),
        "bow_1": P([(146, 160), (156, 164), (148, 168)]),
        "cloud_0": B([(56, 88), (62, 78), (74, 78), (82, 86), (78, 96),
                      (62, 98)]),
        "cloud_1": B([(196, 60), (202, 52), (212, 52), (219, 59),
                      (215, 68), (202, 69)]),
        "sun": C(70, 58, 10),
    }),
    "line_w": {"hill": 1.5, "kite": 1.5, "kite_v": 1.2, "kite_h": 1.2,
               "tail": 1.3, "bow_0": 1.1, "bow_1": 1.1, "cloud_0": 1.4,
               "cloud_1": 1.4, "sun": 1.5},
    "line_steps": [
        ("先画一道起伏山坡", ["hill"]),
        ("天上放一只风筝", ["kite"]),
        ("风筝拖一条长尾巴", ["tail"]),
        ("尾巴上系两个蝴蝶结", ["bow_0", "bow_1"]),
        ("空中飘两朵云", ["cloud_0", "cloud_1"]),
        ("左边画个太阳", ["sun"]),
    ],
    "fill_steps": [
        ("太阳涂成金黄色", [("sun", "#FFD24D", 1, [])]),
        ("云朵涂成淡蓝白", [("cloud_0", "#EAF4FA", 0.8, []),
                       ("cloud_1", "#EAF4FA", 0.8, [])]),
        ("风筝涂成粉红", [("kite", "#F27E9D", 1, [])]),
        ("风筝尾巴的蝴蝶结涂红", [("bow_0", "#E4574C", 1, []),
                          ("bow_1", "#E4574C", 1, [])]),
        ("风筝骨架上色，完成！", [("kite_v_bar", "#B23A32", 1, []),
                          ("kite_h_bar", "#B23A32", 1, [])]),
    ],
}
KITE["shapes"].update({
    "kite_v_bar": tube([(150, 89), (150, 127)], 1.1),
    "kite_h_bar": tube([(133, 106), (167, 106)], 1.1),
})

ASSETS = [COTTAGE, LAMP, PALMS, BEACH, CABIN, BENCH, LIGHTHOUSE, SCARECROW,
          SNOW, KITE]

if __name__ == "__main__":
    run_assets(ASSETS, preview="--preview" in sys.argv, sheet_name="_sheet_scenery.png")
