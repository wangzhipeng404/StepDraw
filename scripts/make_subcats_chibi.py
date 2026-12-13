#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""AI 绘画 · Q版头像 6 幅：厚描边贴纸风，托腮坐姿 + 小动物伙伴。"""

import sys

from make_cute_set import C, E, B, O, P
from subcat_common import run_assets, tube, star

DIR = "ai/chibi"

LINE = "#3A3330"
SKIN = "#FDE7D6"
BLUSH = "#F2A0AA"
PET_DARK = "#3A3330"

EYE_CLOSED_L = O([(78, 126), (80, 122), (84, 119), (89, 118),
                  (94, 119), (98, 122), (100, 126)])
EYE_CLOSED_R = O([(132, 126), (134, 122), (138, 119), (143, 118),
                  (148, 119), (152, 122), (154, 126)])
EYE_OPEN_L = E(90, 124, 8.5, 9.5)
EYE_OPEN_R = E(140, 124, 8.5, 9.5)
MOUTH_HAPPY = E(115, 144, 9, 7)
MOUTH_LAUGH = E(115, 145, 12, 9)
MOUTH_IN_HAPPY = E(115, 145, 6.5, 4.5)
MOUTH_IN_LAUGH = E(115, 147, 8, 5.5)

BANG_EDGE = tube([(68, 98), (82, 88), (96, 92), (110, 88), (124, 92),
                  (140, 86), (154, 92)], 1.05)


def face_feature_shapes(expr):
    sh, lw = {}, {}
    if expr == "wink":
        sh["eye_l"] = EYE_CLOSED_L
        sh["eye_r"] = EYE_OPEN_R
    elif expr == "sparkle":
        sh["eye_l"] = EYE_OPEN_L
        sh["eye_r"] = EYE_OPEN_R
    else:
        sh["eye_l"] = EYE_CLOSED_L
        sh["eye_r"] = EYE_CLOSED_R
    sh["mouth"] = MOUTH_LAUGH if expr == "laugh" else MOUTH_HAPPY
    sh["eye_l_fill"] = tube([(78, 126), (80, 122), (84, 119), (89, 118),
                             (94, 119), (98, 122), (100, 126)], 1.5)
    sh["eye_r_fill"] = tube([(132, 126), (134, 122), (138, 119), (143, 118),
                             (148, 119), (152, 122), (154, 126)], 1.5)
    sh["lash_l"] = tube([(77, 127), (71, 131)], 1.3)
    sh["lash_r"] = tube([(155, 127), (161, 131)], 1.3)
    for k in ("eye_l", "eye_r"):
        lw[k] = 1.9
    lw["mouth"] = 1.6
    return sh, lw


def eye_fills(expr):
    out = []
    if expr == "sparkle":
        for s in ("l", "r"):
            out += [("eye_" + s, "#FFFFFF", 1, []),
                    ("iris_" + s, "#4A3A32", 1, []),
                    ("glint_" + s, "#FFFFFF", 1, [])]
    elif expr == "wink":
        out += [("eye_l_fill", LINE, 1, []), ("lash_l", LINE, 1, []),
                ("eye_r", "#FFFFFF", 1, []),
                ("iris_r", "#4A3A32", 1, []),
                ("glint_r", "#FFFFFF", 1, [])]
    else:
        out += [("eye_l_fill", LINE, 1, []), ("eye_r_fill", LINE, 1, []),
                ("lash_l", LINE, 1, []), ("lash_r", LINE, 1, [])]
    return out


def eye_extra_shapes(expr):
    sh = {}
    if expr in ("wink", "sparkle"):
        for side, cx, on in (("l", 90, expr == "sparkle"),
                             ("r", 140, True)):
            if not on:
                continue
            sh["iris_" + side] = C(cx, 125, 5.2)
            sh["glint_" + side] = C(cx - 1.8, 122, 1.9)
    return sh


def scallop_bow(cx, cy):
    return {
        "bow_l": P([(cx - 13, cy), (cx - 2, cy - 7), (cx - 3, cy + 7)]),
        "bow_r": P([(cx + 13, cy), (cx + 2, cy - 7), (cx + 3, cy + 7)]),
        "bow_c": C(cx, cy, 4),
    }


def bow_fills(color):
    return [("bow_l", LINE, 1, []), ("bow_l", color, 1, [], 2.0),
            ("bow_r", LINE, 1, []), ("bow_r", color, 1, [], 2.0),
            ("bow_c", LINE, 1, []), ("bow_c", color, 1, [], 1.3)]


def scallop_scrunchie(cx, cy):
    return {
        "sc_0": C(cx - 10, cy + 4, 6.8),
        "sc_1": C(cx, cy, 6.2),
        "sc_2": C(cx + 9, cy + 4, 5.8),
    }


def scrunchie_fills(color):
    out = []
    for k in ("sc_0", "sc_1", "sc_2"):
        out += [(k, LINE, 1, []), (k, color, 1, [], 1.6)]
    return out


def star_pin(cx, cy):
    return {"pin_out": star(cx, cy, 10, 4.4),
            "pin_in": star(cx, cy, 7.4, 3.2)}


def star_pin_fills(color):
    return [("pin_out", LINE, 1, []), ("pin_in", color, 1, [])]


# ---------------- pets ----------------

def pet_bunny():
    sh = {
        "pet_ear_l": B([(194, 208), (190, 184), (198, 172), (207, 182),
                        (205, 206)]),
        "pet_ear_r": B([(214, 206), (214, 180), (223, 173), (229, 184),
                        (225, 208)]),
        "pet_in_l": P([(198, 204), (196, 186), (201, 179), (204, 187),
                       (202, 204)]),
        "pet_in_r": P([(218, 204), (219, 184), (224, 179), (226, 187),
                       (223, 204)]),
        "pet_body": B([(184, 244), (182, 224), (192, 210), (212, 208),
                       (228, 216), (232, 232), (228, 244)]),
        "pet_paw_l": C(194, 240, 8), "pet_paw_r": C(220, 240, 8),
        "pet_eye_l": C(200, 226, 2.2), "pet_eye_r": C(218, 226, 2.2),
        "pet_mouth": C(209, 233, 1.5),
        "pet_blush_l": C(192, 232, 3), "pet_blush_r": C(226, 232, 3),
    }
    lw = {"pet_ear_l": 2.0, "pet_ear_r": 2.0, "pet_in_l": 1.2,
          "pet_in_r": 1.2, "pet_body": 2.0, "pet_paw_l": 1.8,
          "pet_paw_r": 1.8, "pet_eye_l": 1.0, "pet_eye_r": 1.0}
    outline = ["pet_ear_l", "pet_ear_r", "pet_in_l", "pet_in_r",
               "pet_body", "pet_paw_l", "pet_paw_r",
               "pet_eye_l", "pet_eye_r"]
    holes = ["pet_ear_l", "pet_ear_r", "pet_paw_l", "pet_paw_r",
             "pet_eye_l", "pet_eye_r"]
    fills = [("pet_body", "#FFFFFF", 1, holes),
             ("pet_ear_l", "#FFFFFF", 1, ["pet_in_l"]),
             ("pet_ear_r", "#FFFFFF", 1, ["pet_in_r"]),
             ("pet_in_l", "#F6C9D6", 1, []),
             ("pet_in_r", "#F6C9D6", 1, []),
             ("pet_paw_l", "#FFFFFF", 1, []),
             ("pet_paw_r", "#FFFFFF", 1, [])]
    details = [("pet_eye_l", PET_DARK, 1, []),
               ("pet_eye_r", PET_DARK, 1, []),
               ("pet_mouth", PET_DARK, 1, []),
               ("pet_blush_l", "#F6C9D6", 1, []),
               ("pet_blush_r", "#F6C9D6", 1, [])]
    return sh, lw, outline, fills, details


def pet_cat():
    sh = {
        "pet_ear_l": P([(190, 214), (188, 192), (206, 206)]),
        "pet_ear_r": P([(222, 206), (228, 192), (232, 212)]),
        "pet_in_l": P([(194, 208), (194, 197), (202, 206)]),
        "pet_in_r": P([(224, 206), (226, 197), (228, 208)]),
        "pet_body": B([(184, 244), (182, 224), (192, 210), (212, 208),
                       (228, 216), (232, 232), (228, 244)]),
        "pet_paw_l": C(194, 240, 8), "pet_paw_r": C(220, 240, 8),
        "pet_eye_l": C(200, 226, 2.2), "pet_eye_r": C(218, 226, 2.2),
        "pet_mouth": C(209, 233, 1.4),
        "pet_blush_l": C(192, 232, 2.8), "pet_blush_r": C(226, 232, 2.8),
        "whisker_0": O([(184, 226), (174, 222)]),
        "whisker_1": O([(184, 231), (174, 232)]),
        "whisker_2": O([(230, 226), (240, 222)]),
        "whisker_3": O([(230, 231), (240, 232)]),
    }
    lw = {"pet_ear_l": 1.9, "pet_ear_r": 1.9, "pet_in_l": 1.2,
          "pet_in_r": 1.2, "pet_body": 2.0, "pet_paw_l": 1.8,
          "pet_paw_r": 1.8, "pet_eye_l": 1.0, "pet_eye_r": 1.0,
          "whisker_0": 1.2, "whisker_1": 1.2, "whisker_2": 1.2,
          "whisker_3": 1.2}
    outline = ["pet_ear_l", "pet_ear_r", "pet_in_l", "pet_in_r",
               "pet_body", "pet_paw_l", "pet_paw_r",
               "pet_eye_l", "pet_eye_r", "whisker_0", "whisker_1",
               "whisker_2", "whisker_3"]
    holes = ["pet_ear_l", "pet_ear_r", "pet_paw_l", "pet_paw_r",
             "pet_eye_l", "pet_eye_r"]
    fills = [("pet_body", "#E3E7EC", 1, holes),
             ("pet_ear_l", "#E3E7EC", 1, ["pet_in_l"]),
             ("pet_ear_r", "#E3E7EC", 1, ["pet_in_r"]),
             ("pet_in_l", "#F6C9D6", 1, []),
             ("pet_in_r", "#F6C9D6", 1, []),
             ("pet_paw_l", "#E3E7EC", 1, []),
             ("pet_paw_r", "#E3E7EC", 1, [])]
    details = [("pet_eye_l", PET_DARK, 1, []),
               ("pet_eye_r", PET_DARK, 1, []),
               ("pet_mouth", PET_DARK, 1, []),
               ("pet_blush_l", "#F6C9D6", 1, []),
               ("pet_blush_r", "#F6C9D6", 1, [])]
    return sh, lw, outline, fills, details


def pet_bear():
    sh = {
        "pet_ear_l": C(196, 206, 9), "pet_ear_r": C(222, 206, 9),
        "pet_in_l": C(196, 206, 4.5), "pet_in_r": C(222, 206, 4.5),
        "pet_body": B([(184, 244), (182, 224), (192, 210), (212, 208),
                       (228, 216), (232, 232), (228, 244)]),
        "pet_paw_l": C(194, 240, 8), "pet_paw_r": C(220, 240, 8),
        "pet_muzzle": E(209, 230, 8, 6),
        "pet_eye_l": C(200, 224, 2.2), "pet_eye_r": C(218, 224, 2.2),
        "pet_nose": C(209, 227, 2.4), "pet_mouth": C(209, 233, 1.4),
        "pet_blush_l": C(190, 230, 3), "pet_blush_r": C(228, 230, 3),
    }
    lw = {"pet_ear_l": 1.9, "pet_ear_r": 1.9, "pet_in_l": 1.1,
          "pet_in_r": 1.1, "pet_body": 2.0, "pet_paw_l": 1.8,
          "pet_paw_r": 1.8, "pet_muzzle": 1.4, "pet_eye_l": 1.0,
          "pet_eye_r": 1.0, "pet_nose": 1.0}
    outline = ["pet_ear_l", "pet_ear_r", "pet_in_l", "pet_in_r",
               "pet_body", "pet_paw_l", "pet_paw_r", "pet_muzzle",
               "pet_eye_l", "pet_eye_r", "pet_nose"]
    holes = ["pet_ear_l", "pet_ear_r", "pet_paw_l", "pet_paw_r",
             "pet_muzzle", "pet_eye_l", "pet_eye_r"]
    fills = [("pet_body", "#B98B62", 1, holes),
             ("pet_ear_l", "#B98B62", 1, ["pet_in_l"]),
             ("pet_ear_r", "#B98B62", 1, ["pet_in_r"]),
             ("pet_in_l", "#E8C3A8", 1, []),
             ("pet_in_r", "#E8C3A8", 1, []),
             ("pet_paw_l", "#B98B62", 1, []),
             ("pet_paw_r", "#B98B62", 1, []),
             ("pet_muzzle", "#F3E2CC", 1, [])]
    details = [("pet_eye_l", PET_DARK, 1, []),
               ("pet_eye_r", PET_DARK, 1, []),
               ("pet_nose", PET_DARK, 1, []),
               ("pet_mouth", PET_DARK, 1, []),
               ("pet_blush_l", "#F6C9D6", 1, []),
               ("pet_blush_r", "#F6C9D6", 1, [])]
    return sh, lw, outline, fills, details


def pet_chick():
    sh = {
        "pet_body": B([(186, 244), (186, 226), (196, 212), (216, 212),
                       (228, 224), (228, 244)]),
        "pet_wing": B([(186, 228), (196, 224), (198, 234), (188, 238)]),
        "pet_beak": P([(200, 222), (209, 222), (204, 229)]),
        "pet_tuft": O([(206, 211), (208, 203), (213, 207)]),
        "pet_eye_l": C(197, 220, 2), "pet_eye_r": C(213, 220, 2),
        "pet_blush_l": C(191, 229, 2.6), "pet_blush_r": C(219, 229, 2.6),
    }
    lw = {"pet_body": 2.0, "pet_wing": 1.6, "pet_beak": 1.4,
          "pet_tuft": 1.4, "pet_eye_l": 1.0, "pet_eye_r": 1.0}
    outline = ["pet_body", "pet_wing", "pet_beak", "pet_tuft",
               "pet_eye_l", "pet_eye_r"]
    holes = ["pet_wing", "pet_beak", "pet_eye_l", "pet_eye_r"]
    fills = [("pet_body", "#FFE08A", 1, holes),
             ("pet_wing", "#FFD24D", 1, []),
             ("pet_beak", "#F0A04B", 1, [])]
    details = [("pet_eye_l", PET_DARK, 1, []),
               ("pet_eye_r", PET_DARK, 1, []),
               ("pet_blush_l", "#F6C9D6", 1, []),
               ("pet_blush_r", "#F6C9D6", 1, [])]
    return sh, lw, outline, fills, details


def pet_puppy():
    sh = {
        "pet_ear_l": B([(180, 216), (174, 232), (182, 242), (190, 230),
                        (188, 214)]),
        "pet_ear_r": B([(236, 216), (242, 232), (234, 242), (226, 230),
                        (228, 214)]),
        "pet_body": B([(184, 244), (182, 224), (192, 210), (212, 208),
                       (228, 216), (232, 232), (228, 244)]),
        "pet_paw_l": C(194, 240, 8), "pet_paw_r": C(220, 240, 8),
        "pet_eye_l": C(200, 224, 2.2), "pet_eye_r": C(218, 224, 2.2),
        "pet_nose": C(209, 228, 2.6),
        "pet_tongue": P([(206, 233), (212, 233), (209, 239)]),
        "pet_blush_l": C(190, 230, 3), "pet_blush_r": C(228, 230, 3),
    }
    lw = {"pet_ear_l": 1.9, "pet_ear_r": 1.9, "pet_body": 2.0,
          "pet_paw_l": 1.8, "pet_paw_r": 1.8, "pet_eye_l": 1.0,
          "pet_eye_r": 1.0, "pet_nose": 1.0, "pet_tongue": 1.2}
    outline = ["pet_ear_l", "pet_ear_r", "pet_body", "pet_paw_l",
               "pet_paw_r", "pet_eye_l", "pet_eye_r", "pet_nose",
               "pet_tongue"]
    holes = ["pet_ear_l", "pet_ear_r", "pet_paw_l", "pet_paw_r",
             "pet_eye_l", "pet_eye_r", "pet_tongue"]
    fills = [("pet_body", "#F3E7D3", 1, holes),
             ("pet_ear_l", "#C98F5E", 1, []),
             ("pet_ear_r", "#C98F5E", 1, []),
             ("pet_paw_l", "#F3E7D3", 1, []),
             ("pet_paw_r", "#F3E7D3", 1, []),
             ("pet_tongue", "#F4A0B4", 1, [])]
    details = [("pet_eye_l", PET_DARK, 1, []),
               ("pet_eye_r", PET_DARK, 1, []),
               ("pet_nose", PET_DARK, 1, []),
               ("pet_blush_l", "#F6C9D6", 1, []),
               ("pet_blush_r", "#F6C9D6", 1, [])]
    return sh, lw, outline, fills, details


def pet_panda():
    sh = {
        "pet_ear_l": C(196, 206, 9), "pet_ear_r": C(222, 206, 9),
        "pet_body": B([(184, 244), (182, 224), (192, 210), (212, 208),
                       (228, 216), (232, 232), (228, 244)]),
        "pet_paw_l": C(194, 240, 8), "pet_paw_r": C(220, 240, 8),
        "pet_patch_l": E(200, 224, 6, 7), "pet_patch_r": E(218, 224, 6, 7),
        "pet_eye_l": C(200, 223, 2), "pet_eye_r": C(218, 223, 2),
        "pet_nose": C(209, 229, 2.2), "pet_mouth": C(209, 234, 1.4),
    }
    lw = {"pet_ear_l": 1.9, "pet_ear_r": 1.9, "pet_body": 2.0,
          "pet_paw_l": 1.8, "pet_paw_r": 1.8, "pet_patch_l": 1.4,
          "pet_patch_r": 1.4, "pet_eye_l": 1.0, "pet_eye_r": 1.0,
          "pet_nose": 1.0}
    outline = ["pet_ear_l", "pet_ear_r", "pet_body", "pet_paw_l",
               "pet_paw_r", "pet_patch_l", "pet_patch_r",
               "pet_eye_l", "pet_eye_r", "pet_nose"]
    holes = ["pet_ear_l", "pet_ear_r", "pet_paw_l", "pet_paw_r",
             "pet_patch_l", "pet_patch_r"]
    fills = [("pet_body", "#FFFFFF", 1, holes),
             ("pet_ear_l", "#33333B", 1, []),
             ("pet_ear_r", "#33333B", 1, []),
             ("pet_paw_l", "#33333B", 1, []),
             ("pet_paw_r", "#33333B", 1, []),
             ("pet_patch_l", "#33333B", 1, ["pet_eye_l"]),
             ("pet_patch_r", "#33333B", 1, ["pet_eye_r"])]
    details = [("pet_eye_l", "#FFFFFF", 1, []),
               ("pet_eye_r", "#FFFFFF", 1, []),
               ("pet_nose", PET_DARK, 1, []),
               ("pet_mouth", PET_DARK, 1, [])]
    return sh, lw, outline, fills, details


PETS = {"bunny": pet_bunny, "cat": pet_cat, "bear": pet_bear,
        "chick": pet_chick, "puppy": pet_puppy, "panda": pet_panda}
PET_NAMES = {"bunny": "小兔子", "cat": "小猫咪", "bear": "小熊",
             "chick": "小鸡", "puppy": "小狗", "panda": "熊猫"}


def build_chibi(cfg):
    expr = cfg["expr"]
    fsh, flw = face_feature_shapes(expr)
    esh = eye_extra_shapes(expr)
    pet_sh, pet_lw, pet_outline, pet_fills, pet_details = PETS[cfg["pet"]]()

    shapes = {
        "ground": O([(12, 244), (244, 244)]),
        "hairback": B([(64, 178), (54, 148), (52, 114), (60, 86), (78, 66),
                       (100, 55), (116, 53), (134, 55), (152, 66),
                       (166, 86), (170, 114), (168, 146), (158, 178),
                       (150, 190), (144, 152), (140, 108), (116, 94),
                       (92, 108), (88, 152), (82, 190), (74, 178)]),
        "face": C(116, 110, 52),
        "bangs": B([(64, 108), (66, 86), (80, 68), (100, 58), (116, 56),
                    (134, 58), (150, 68), (162, 88), (164, 108),
                    (154, 92), (140, 86), (124, 92), (110, 88), (96, 92),
                    (82, 88), (70, 96)]),
        "side_l": P([(66, 108), (70, 136), (66, 158), (74, 160), (77, 136),
                     (74, 110)]),
        "side_r": P([(166, 108), (162, 136), (166, 158), (158, 160),
                     (155, 136), (158, 110)]),
        "body": B([(86, 162), (146, 162), (156, 206), (156, 244),
                   (58, 244), (60, 206)]),
        "hand_l": E(82, 163, 12, 11), "hand_r": E(150, 163, 12, 11),
        "heart": P([(200, 53), (208, 45), (216, 51), (216, 61), (200, 75),
                    (184, 61), (184, 51), (192, 45)]),
        "star_l": star(34, 148, 11, 4), "star_r": star(232, 124, 10, 3.5),
        "spark_0": O([(160, 40), (166, 58)]),
        "spark_1": O([(174, 32), (178, 52)]),
        "spark_2": O([(188, 28), (190, 48)]),
    }
    shapes.update(fsh)
    shapes.update(esh)
    shapes["mouth_in"] = (MOUTH_IN_LAUGH if expr == "laugh" else
                          MOUTH_IN_HAPPY)
    shapes.update(pet_sh)

    line_w = {
        "ground": 2.6, "hairback": 2.4, "face": 2.4, "bangs": 2.3,
        "side_l": 2.0, "side_r": 2.0, "body": 2.4,
        "hand_l": 2.0, "hand_r": 2.0,
        "heart": 2.2, "star_l": 2.0, "star_r": 2.0,
        "spark_0": 2.4, "spark_1": 2.4, "spark_2": 2.4,
    }
    line_w.update(flw)
    line_w.update(pet_lw)

    style = cfg["style"]
    extra_style = {}
    if style == "bun":
        shapes["bun"] = E(78, 46, 28, 27)
        line_w["bun"] = 2.3
        style_step = ("头顶扎个大丸子", ["bun"])
    elif style == "twin":
        shapes["bun_l"] = E(64, 46, 19, 17)
        shapes["bun_r"] = E(170, 46, 19, 17)
        line_w["bun_l"] = 2.1
        line_w["bun_r"] = 2.1
        style_step = ("头顶扎两个丸子", ["bun_l", "bun_r"])
    elif style == "bob":
        shapes["hair_wave_l"] = O([(58, 168), (66, 178), (64, 186)])
        shapes["hair_wave_r"] = O([(172, 168), (164, 178), (166, 186)])
        line_w["hair_wave_l"] = 1.6
        line_w["hair_wave_r"] = 1.6
        style_step = ("发尾微微内扣", ["hair_wave_l", "hair_wave_r"])
    else:
        shapes["pony"] = E(174, 126, 15, 32, -18)
        line_w["pony"] = 2.2
        style_step = ("侧边扎起马尾", ["pony"])

    acc = cfg["acc"]
    acc_pos = {"bun": (78, 78), "twin": (168, 70), "bob": (58, 88),
               "pony": (160, 102)}[style]
    if acc == "scrunchie":
        shapes.update(scallop_scrunchie(*acc_pos))
    elif acc == "bow":
        shapes.update(scallop_bow(*acc_pos))
    else:
        shapes.update(star_pin(*acc_pos))

    strand_shapes = {
        "strand_0": tube([(82, 62), (90, 82), (88, 100)], 1.05),
        "strand_1": tube([(114, 56), (110, 80), (116, 100)], 1.05),
        "strand_2": tube([(146, 64), (138, 84), (142, 100)], 1.05),
        "strand_3": tube([(64, 112), (58, 144), (64, 172)], 1.0),
        "strand_4": tube([(168, 112), (174, 144), (168, 172)], 1.0),
    }
    if style in ("bun", "twin"):
        strand_shapes["strand_5"] = tube([(62, 40), (78, 32), (96, 42)], 1.0)
        strand_shapes["strand_6"] = tube([(64, 56), (80, 46), (98, 56)], 1.0)
    if style == "pony":
        strand_shapes["strand_5"] = tube([(166, 108), (180, 130), (174, 156)],
                                         1.0)
        strand_shapes["strand_6"] = tube([(160, 120), (168, 140), (164, 160)],
                                         1.0)
    shapes.update(strand_shapes)
    shapes["bang_edge"] = BANG_EDGE

    blush_shapes = {}
    for i, x in enumerate((72, 78, 84)):
        blush_shapes["blush_l_%d" % i] = tube([(x, 134), (x + 3, 140)], 1.3)
    for i, x in enumerate((148, 154, 160)):
        blush_shapes["blush_r_%d" % i] = tube([(x, 134), (x + 3, 140)], 1.3)
    shapes.update(blush_shapes)

    line_steps = [
        ("先画一条桌面线", ["ground"]),
        ("先画蓬蓬的头发", ["hairback"]),
        ("画一张圆脸蛋", ["face"]),
        ("额前画上齐刘海", ["bangs"]),
        ("两边垂下发丝", ["side_l", "side_r"]),
        style_step,
        ("画上弯弯的眼睛", ["eye_l", "eye_r"]),
        ("张开小嘴巴", ["mouth"]),
        ("穿上小毛衣", ["body"]),
        ("小手托着脸颊", ["hand_l", "hand_r"]),
        ("旁边蹲只" + PET_NAMES[cfg["pet"]], pet_outline),
        ("周围画上爱心星星", ["heart", "star_l", "star_r"]),
        ("再添几笔闪光线", ["spark_0", "spark_1", "spark_2"]),
    ]

    face_holes = ["side_l", "side_r", "hand_l", "hand_r", "mouth"]
    if expr == "sparkle":
        face_holes += ["eye_l", "eye_r"]
    elif expr == "wink":
        face_holes.append("eye_r")

    fills = [
        ("头发涂成" + cfg["hair_name"], [("hairback", cfg["hair"], 1, [])]),
        ("毛衣涂成" + cfg["sweater_name"],
         [("body", cfg["sweater"], 1, [])]),
        ("脸蛋涂上肤色，五官留白",
         [("face", SKIN, 1, face_holes)]),
        ("刘海涂成同色", [("bangs", cfg["hair"], 1, [])]),
    ]
    if style == "bun":
        fills.append(("丸子头也涂上发色", [("bun", cfg["hair"], 1, [])]))
    elif style == "twin":
        fills.append(("两个小丸子涂上发色",
                      [("bun_l", cfg["hair"], 1, []),
                       ("bun_r", cfg["hair"], 1, [])]))
    elif style == "pony":
        fills.append(("马尾涂成同色", [("pony", cfg["hair"], 1, [])]))
    fills += [
        ("两侧发丝涂成同色",
         [("side_l", cfg["hair"], 1, []), ("side_r", cfg["hair"], 1, [])]),
        ("小手涂上肤色",
         [("hand_l", SKIN, 1, []), ("hand_r", SKIN, 1, [])]),
    ]
    fills.append(("小伙伴涂上颜色", pet_fills))
    fills += [
        ("爱心涂成红色", [("heart", "#E8574E", 1, [])]),
        ("星星涂成亮黄色", [("star_l", "#FFE14D", 1, []),
                       ("star_r", "#FFE14D", 1, [])]),
        ("给头发画上发丝", [(k, LINE, 1, []) for k in strand_shapes] +
         [("bang_edge", LINE, 1, [])]),
    ]
    if acc == "scrunchie":
        fills.append(("扎上发圈", scrunchie_fills(cfg["acc_color"])))
    elif acc == "bow":
        fills.append(("戴上小蝴蝶结", bow_fills(cfg["acc_color"])))
    else:
        fills.append(("别上星星发夹", star_pin_fills(cfg["acc_color"])))

    fills += [("扫上两团腮红",
               [(k, BLUSH, 1, []) for k in blush_shapes])]
    fills.append(("画上眼睛和嘴巴", eye_fills(expr) + [
        ("mouth", LINE, 1, []),
        ("mouth_in", "#E8574E", 1, [], 2.0)]))
    fills.append(("小伙伴也画上五官", pet_details))

    return {
        "id": cfg["id"], "name": cfg["name"], "dir": DIR,
        "tags": ["Q版", "头像", "线稿上色"], "difficulty": 2,
        "shapes": shapes, "line_w": line_w,
        "line_steps": line_steps, "fill_steps": fills,
    }


ASSETS = [
    build_chibi({
        "id": "Chibi_bunny", "name": "兔兔丸子头",
        "hair": "#C49A74", "hair_name": "浅棕色", "style": "bun",
        "acc": "scrunchie", "acc_color": "#F4B6C8",
        "sweater": "#BFDDF0", "sweater_name": "浅蓝色",
        "pet": "bunny", "expr": "happy",
    }),
    build_chibi({
        "id": "Chibi_cat", "name": "猫猫短发",
        "hair": "#4A3A32", "hair_name": "深棕色", "style": "bob",
        "acc": "bow", "acc_color": "#FFD24D",
        "sweater": "#BFE3D2", "sweater_name": "薄荷绿",
        "pet": "cat", "expr": "wink",
    }),
    build_chibi({
        "id": "Chibi_panda", "name": "熊猫双丸子",
        "hair": "#33333B", "hair_name": "黑色", "style": "twin",
        "acc": "bow", "acc_color": "#E8574E",
        "sweater": "#C9C4E8", "sweater_name": "香芋紫",
        "pet": "panda", "expr": "sparkle",
    }),
    build_chibi({
        "id": "Chibi_puppy", "name": "小狗侧马尾",
        "hair": "#D89A5E", "hair_name": "橘棕色", "style": "pony",
        "acc": "star", "acc_color": "#FFE14D",
        "sweater": "#F6E3A6", "sweater_name": "奶油黄",
        "pet": "puppy", "expr": "laugh",
    }),
    build_chibi({
        "id": "Chibi_chick", "name": "小鸡长头发",
        "hair": "#8A5A3C", "hair_name": "栗棕色", "style": "bob",
        "acc": "bow", "acc_color": "#F4B6C8",
        "sweater": "#F5C0CF", "sweater_name": "樱花粉",
        "pet": "chick", "expr": "sparkle",
    }),
    build_chibi({
        "id": "Chibi_bear", "name": "小熊丸子头",
        "hair": "#C98F4F", "hair_name": "蜂蜜色", "style": "bun",
        "acc": "star", "acc_color": "#FFE14D",
        "sweater": "#B7DDA8", "sweater_name": "浅草绿",
        "pet": "bear", "expr": "wink",
    }),
]

if __name__ == "__main__":
    run_assets(ASSETS, preview="--preview" in sys.argv, sheet_name="_sheet_chibi.png")
