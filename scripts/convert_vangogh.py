#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Van Gogh Starry Night → 分步填色 JSON（painting 格式，3 步）"""

import json
import math
import os
import sys

import cv2
import numpy as np
from PIL import Image

SRC = r"E:\otherCode\StepDraw\vibe_images\starry_night_1797237591388_f459bd15.png"
OUT_DIR = r"E:\otherCode\StepDraw\web\public\data\painting\梵高风格"
ID = "梵高_星空"
TARGET = 512
K_MEANS = 48  # 颜色聚类数


def hex_color(bgr):
    return "#%02X%02X%02X" % (bgr[2], bgr[1], bgr[0])


def poly_to_path(pts):
    """闭合多边形 → SVG path (M ... C ... Z) 用三次贝塞尔近似"""
    if len(pts) < 3:
        return ""
    n = len(pts)
    parts = ["M %.2f %.2f" % (pts[0][0], pts[0][1])]
    for i in range(n):
        p0 = pts[(i - 1) % n]
        p1 = pts[i]
        p2 = pts[(i + 1) % n]
        # 平滑控制点
        t = 0.33
        c1x = p1[0] + (p2[0] - p0[0]) * t
        c1y = p1[1] + (p2[1] - p0[1]) * t
        c2x = p2[0] - (p2[0] - p1[0]) * t
        c2y = p2[1] - (p2[1] - p1[1]) * t
        parts.append("C %.2f %.2f %.2f %.2f %.2f %.2f" % (c1x, c1y, c2x, c2y, p2[0], p2[1]))
    parts.append("Z")
    return " ".join(parts)


def poly_to_points(pts):
    return [[round(x, 2), round(y, 2)] for x, y in pts]


def main():
    img = cv2.imread(SRC)
    if img is None:
        print("无法读取源图:", SRC)
        sys.exit(1)
    img = cv2.resize(img, (TARGET, TARGET), interpolation=cv2.INTER_AREA)

    # 颜色量化
    pixels = img.reshape(-1, 3).astype(np.float32)
    criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 50, 1.0)
    _, labels, centers = cv2.kmeans(
        pixels, K_MEANS, None, criteria, 10, cv2.KMEANS_PP_CENTERS
    )
    centers = centers.astype(np.uint8)
    labels = labels.reshape(TARGET, TARGET)

    # 按面积排序颜色簇，从大到小分步
    clusters = []
    for c in range(K_MEANS):
        mask = (labels == c).astype(np.uint8)
        area = int(mask.sum())
        if area < 30:
            continue
        clusters.append((c, area, mask))
    clusters.sort(key=lambda x: -x[1])

    # 分三步：前10%面积 → step1，中间30% → step2，其余 → step3
    total_area = sum(a for _, a, _ in clusters)
    s1_cut = int(total_area * 0.10)
    s2_cut = int(total_area * 0.40)

    steps_raw = [[], [], []]
    cum = 0
    for c, area, mask in clusters:
        if cum < s1_cut:
            idx = 0
        elif cum < s2_cut:
            idx = 1
        else:
            idx = 2
        cum += area
        # 找轮廓
        mask_u8 = (mask * 255).astype(np.uint8)
        # 轻度形态学清理
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        mask_u8 = cv2.morphologyEx(mask_u8, cv2.MORPH_CLOSE, kernel, iterations=1)
        contours, _ = cv2.findContours(mask_u8, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        # 只保留足够大的轮廓
        contours = [ct for ct in contours if cv2.contourArea(ct) >= 20]
        for ct in contours:
            # 简化
            epsilon = 0.8
            ct = cv2.approxPolyDP(ct, epsilon, True)
            if len(ct) < 3:
                continue
            pts = ct.reshape(-1, 2).tolist()
            color = hex_color(centers[c])
            d = poly_to_path(pts)
            points = poly_to_points(pts)
            stroke = {
                "width": 0,
                "color": "none",
                "fill": color,
                "d": d,
                "points": points,
            }
            steps_raw[idx].append(stroke)

    tips = ["底色铺色", "中间色块", "细节填充"]
    steps = []
    for i, (strokes, tip) in enumerate(zip(steps_raw, tips)):
        steps.append({
            "id": str(i + 1),
            "tip": tip,
            "strokes": strokes,
        })

    data = {
        "id": ID,
        "name": ID,
        "tags": ["油画", "梵高", "星空", "后印象派"],
        "difficulty": 3,
        "viewBox": [0, 0, TARGET, TARGET],
        "thumbnail": "painting/梵高风格/%s.png" % ID,
        "steps": steps,
    }

    # 写 JSON
    os.makedirs(OUT_DIR, exist_ok=True)
    json_path = os.path.join(OUT_DIR, ID + ".json")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    print("JSON: %s (%d KB)" % (json_path, os.path.getsize(json_path) // 1024))
    for i, s in enumerate(steps):
        print("  Step %d: %s → %d strokes" % (i + 1, s["tip"], len(s["strokes"])))

    # 生成缩略图 (256x256)
    thumb = cv2.imread(SRC)
    thumb = cv2.resize(thumb, (256, 256), interpolation=cv2.INTER_AREA)
    thumb_rgb = cv2.cvtColor(thumb, cv2.COLOR_BGR2RGB)
    Image.fromarray(thumb_rgb).save(
        os.path.join(OUT_DIR, ID + ".png"), "PNG", optimize=True
    )
    print("Thumbnail: %s" % os.path.join(OUT_DIR, ID + ".png"))


if __name__ == "__main__":
    main()
