#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把 howtodraw_src 中爬到的累积步骤图转换成本项目 JSON。

思路（以最终帧为准的"规范几何 + 出生步归属"）:
1. 对齐: 每一帧细线骨架与最终帧目标（薄线 Ink 或最终图边缘）做相似变换
   (缩放+平移) 多起点 trim-ICP，得到 frame k -> final 的映射与每帧容差。
2. 规范几何只取最终帧:
   - 细线: 最终帧墨线的骨架追踪 -> 平滑 + 二次贝塞尔拟合，输出 type=stroke 的线条
     (width/color/fill:'none'/points/d/length/opacity)。
   - 色块: 最终帧非墨区域调色板量化 -> 实体色块/封闭白色区/粗墨 blob 的轮廓环
     (evenodd) 输出 type=fill。
   - 最后一帧线稿中存在但最终帧被遮挡/省略的线（vanished），以及线稿帧中位于
     实体遮挡块下方的线（occlusion，仅 line_heavy 课如企鹅），补充为 stroke。
3. 出生步归属: 用各帧对齐后的墨迹距离场检查最终规范笔画的每个点是否已被第 k 帧
   画出（带整体平移容差 + 时间持续性约束，因作画是累积的），
   split_by_birth 将长笔画按出生步切成连续片段；空步由下一步最长的线对半补齐。
4. 输出 web/public/data/howtodraw/<cat>/<id>.json，256 缩略图与类别索引。

与 drawlesson 的差异: 源图宽高比不固定（3:4 / 1:1 / 4:3），转换时按最长边缩放到
256 并居中放入 256×256 viewBox，保留原始比例；缩略图同样等比缩放 + 白底补边。

用法:
    python convert_howtodraw.py                 # 全量转换
    python convert_howtodraw.py --only rose     # 只转 slug 包含 rose 的课
    python convert_howtodraw.py --limit 5       # 只转前 5 课（调试）
    python convert_howtodraw.py --preview rose  # 输出对比预览图
    python convert_howtodraw.py --verify        # 校验生成的 JSON 与源图误差
"""

import json
import math
import os
import re
import sys
import time

import cv2
import numpy as np
from PIL import Image

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(SCRIPTS_DIR)
SRC_ROOT = os.path.join(SCRIPTS_DIR, "howtodraw_src")
MANIFEST = os.path.join(SRC_ROOT, "manifest.json")
OUT_ROOT = os.path.join(PROJECT_ROOT, "web", "public", "data", "howtodraw")

TARGET_SIZE = 256          # 输出 viewBox 边长
S256 = 256
WHITEY_MIN = 238           # 所有通道 >= 该值视为"近白"
SAMPLE_STEP = 1.6          # 线条采样步长（viewBox 单位）
CAT_TAGS = ["绘画教程", "howtodraw"]


def log(*a):
    print(*a, flush=True)


def load_rgb(path):
    im = Image.open(path).convert("RGBA")
    bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
    im = Image.alpha_composite(bg, im)
    rgb = np.array(im.convert("RGB"))
    # 源图白底带 1-3 级压缩噪声（252~254），统一归一为纯白
    rgb[rgb.min(axis=2) >= WHITEY_MIN] = 255
    return rgb


def to_camel(s):
    parts = [p for p in s.replace("_", "-").split("-") if p]
    if not parts:
        return "x"
    out = parts[0].lower()
    for p in parts[1:]:
        out += p[:1].upper() + p[1:]
    return "".join(c for c in out if c.isalnum()) or "x"


def clean_title(title):
    t = (title or "").strip()
    t = re.sub(r"^\s*how\s+to\s+draw\s+", "", t, flags=re.I)
    t = re.sub(r"^(?:a|an|the)\s+", "", t, flags=re.I)
    return t[:1].upper() + t[1:] if t else t


# ======================= masks =======================

def ink_mask(rgb):
    f = rgb.astype(np.float32)
    lum = 0.299 * f[..., 0] + 0.587 * f[..., 1] + 0.114 * f[..., 2]
    chroma = f.max(2) - f.min(2)
    return ((lum < 100) & (chroma < np.maximum(24, 0.22 * lum))).astype(np.uint8)


def edge_mask(rgb):
    fg = (rgb.min(2) < 235).astype(np.uint8)
    k3 = np.ones((3, 3), np.uint8)
    edge = cv2.morphologyEx(fg, cv2.MORPH_GRADIENT, k3)
    g = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    can = cv2.Canny(g, 40, 120)
    b = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB)
    can2 = cv2.Canny(b[..., 1], 20, 60) | cv2.Canny(b[..., 2], 20, 60)
    return ((edge > 0) | (can > 0) | (can2 > 0)).astype(np.uint8)


def pts_of_bin(mask):
    ys, xs = np.nonzero(mask > 0)
    return np.stack([xs, ys], 1).astype(np.float32)


# ======================= alignment =======================

class NN:
    def __init__(self, pts, size=S256, max_pts=2200):
        pts_all = np.asarray(pts, np.float32)
        if pts_all.ndim != 2 or len(pts_all) == 0:
            pts_all = np.zeros((0, 2), np.float32)
        if isinstance(size, (tuple, list)):
            h, w = int(size[0]), int(size[1])
        else:
            h = w = int(size)
        self.size = (h, w)
        grid = np.ones((h, w), np.uint8)
        if len(pts_all):
            d = np.clip(np.round(pts_all), 0, [w - 1, h - 1]).astype(np.int32)
            grid[d[:, 1], d[:, 0]] = 0
        self.dt_grid = cv2.distanceTransform(grid, cv2.DIST_L2, 5)
        if len(pts_all) > max_pts:
            pts_all = pts_all[np.random.RandomState(3).choice(len(pts_all), max_pts, replace=False)]
        self.pts = pts_all

    def query(self, P):
        P = np.asarray(P, np.float32)
        B = self.pts
        b2 = (B * B).sum(1)
        d2 = (P * P).sum(1)[:, None] + b2[None, :] - 2.0 * (P @ B.T)
        j = np.argmin(d2, 1)
        dist = np.sqrt(np.maximum(d2[np.arange(len(P)), j], 0.0))
        return dist, B[j]

    def dt_lookup(self, P):
        P = np.asarray(P, np.float32)
        h, w = self.size
        ix = np.clip(np.round(P[..., 0]).astype(np.int32), 0, w - 1)
        iy = np.clip(np.round(P[..., 1]).astype(np.int32), 0, h - 1)
        return self.dt_grid[iy, ix]


def fit_sim(src, dst):
    ms, md = src.mean(0), dst.mean(0)
    a, b = src - ms, dst - md
    denom = (a * a).sum()
    s = float((a * b).sum() / max(denom, 1e-6))
    t = md - s * ms
    return s, t


def icp(A, nn, s0, t0, trim=0.72, iters=20, s_lo=0.6, s_hi=1.6):
    s, t = float(s0), np.array(t0, np.float32)
    for _ in range(iters):
        P = A * s + t
        dist, near = nn.query(P)
        k = max(6, int(len(A) * trim))
        idx = np.argpartition(dist, k - 1)[:k]
        s_new, t_new = fit_sim(A[idx], near[idx])
        s_new = min(max(s_new, s_lo), s_hi)
        if abs(s_new - s) < 2e-4 and np.abs(t_new - t).max() < 0.02:
            s, t = s_new, t_new
            break
        s, t = s_new, t_new
    P = A * s + t
    dist, _ = nn.query(P)
    return s, t, dist


def pair_align(A, nnB, scales=(0.78, 0.86, 0.94, 1.0, 1.06, 1.14, 1.24), trim=0.72, iters=22):
    fail = {'ok': False, 's': 1.0, 't': np.zeros(2, np.float32), 'med': 8.0, 'f5': 0.0, 'f3': 0.0,
            'dist': np.full(max(1, len(A)), 10.0, np.float32)}
    if len(A) == 0 or len(nnB.pts) == 0:
        return fail
    A_all = A
    if len(A) > 420:
        A = A[np.random.RandomState(1).choice(len(A), 420, replace=False)]
    ca = A.mean(0)
    cb = nnB.pts.mean(0)
    A_c = A - ca
    offs = np.array([(dx, dy) for dy in range(-300, 301, 24) for dx in range(-300, 301, 24)], np.float32)
    cands = []
    for s0 in scales:
        A0 = A_c * s0
        P = A0[None, :, :] + (cb[None, :] + offs)[:, None, :]
        d = nnB.dt_lookup(P)
        costs = np.minimum(d, 12.0).mean(axis=1)
        order = np.argsort(costs)
        starts = []
        for oi in order[:80]:
            t0 = cb + offs[oi] - s0 * ca
            if all(np.abs(t0 - s_).max() > 30 for s_ in starts):
                starts.append(t0)
            if len(starts) >= 3:
                break
        for t0 in starts:
            cands.append((float(costs[order[0]]), s0, t0))
    cands.sort(key=lambda c: c[0])
    best = None
    for ci, (_, s0, t0) in enumerate(cands[:18]):
        s, t, dist = icp(A, nnB, s0, t0, trim=trim, iters=iters)
        if not (0.68 < s < 1.5):
            continue
        cost = float(np.mean(np.minimum(dist, 12.0)))
        frac3 = float(np.mean(dist <= 3.0))
        frac2 = float(np.mean(dist <= 2.0))
        key = (round(cost, 2), -round(frac3, 3), -round(frac2, 3), abs(s - 1.0))
        if best is None or key < best[0]:
            if len(A_all) <= 1500:
                d_all, _ = nnB.query(A_all * s + t)
            else:
                d_all = nnB.dt_lookup(A_all * s + t)
            best = (key, {'ok': True, 's': s, 't': t.astype(np.float32),
                          'f5': float(np.mean(d_all <= 5.0)), 'f3': frac3,
                          'med': float(np.median(d_all)), 'dist': d_all.astype(np.float32)})
        if cost < 1.0 and frac3 > 0.8 and ci >= 1:
            break
    return fail if best is None else best[1]


def final_has_blob(inks):
    ink_line = inks[-2] if len(inks) > 1 else inks[-1]
    u = ink_line.astype(np.uint8)
    sk = cv2.ximgproc.thinning(u * 255)
    dtl = cv2.distanceTransform(u, cv2.DIST_L2, 5)
    vals = dtl[sk > 0]
    h0 = float(np.median(vals)) if len(vals) else 1.0
    ink = inks[-1].astype(np.uint8)
    A = ink.size
    if int(ink.sum()) == 0:
        return False
    dt = cv2.distanceTransform(ink, cv2.DIST_L2, 5)
    thr = max(1.9 * h0, h0 + 2.5)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(ink, connectivity=8)
    blob_area = 0
    for i in range(1, n):
        m = lab == i
        if dt[m].max() > thr:
            blob_area += int(m.sum())
    return blob_area > 0.004 * A and float(dt.max()) > 2.6 * h0


def align_lesson(imgs, inks):
    n = len(imgs)
    H, W = inks[0].shape
    blob_final = final_has_blob(inks)
    if blob_final:
        target_pts = pts_of_bin(edge_mask(imgs[-1]))
    else:
        skr = cv2.ximgproc.thinning((inks[-1] * 255).astype(np.uint8))
        ys, xs = np.nonzero(skr > 0)
        target_pts = np.stack([xs, ys], 1).astype(np.float32) if len(xs) else np.zeros((0, 2), np.float32)
    nn = NN(target_pts, size=(H, W))
    V = TARGET_SIZE / float(max(H, W))
    skels = []
    for k in range(n):
        sk = cv2.ximgproc.thinning((inks[k] * 255).astype(np.uint8))
        ys, xs = np.nonzero(sk > 0)
        skels.append(np.stack([xs, ys], 1).astype(np.float32) if len(xs) else np.zeros((0, 2), np.float32))
    maps = []
    for k in range(n - 1):
        res = pair_align(skels[k], nn)
        t = res['t']
        maps.append({'s': res['s'], 'tx': float(t[0]), 'ty': float(t[1]),
                     'med': res['med'] * V, 'f5': res['f5'], 'f3': res['f3'], 'ok': res['ok']})
    return maps, blob_final


# ======================= line strokes =======================

def estimate_h0(ink_u8):
    u = ink_u8.astype(np.uint8)
    sk = cv2.ximgproc.thinning(u * 255)
    dt = cv2.distanceTransform(u, cv2.DIST_L2, 5)
    vals = dt[sk > 0]
    if len(vals) == 0:
        return 1.0
    return float(np.median(vals))


def sep_blobs(ink, h0):
    """Split ink into solid blob mask and thin line mask."""
    u = ink.astype(np.uint8)
    H, W = u.shape
    if int(u.sum()) == 0:
        return np.zeros_like(u), np.zeros_like(u)
    thr = max(1.9 * h0, h0 + 2.5)
    dt = cv2.distanceTransform(u, cv2.DIST_L2, 5)
    seed = ((u > 0) & (dt > thr)).astype(np.uint8)
    if int(seed.sum()) == 0:
        return np.zeros_like(u), u.copy()
    ns, slab, sstats, _ = cv2.connectedComponentsWithStats(seed, connectivity=8)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(u, connectivity=8)
    keep_seed = np.zeros_like(seed)
    min_blob = max(6.0 * (max(H, W) / 512.0) ** 2, 6.0)
    for i in range(1, ns):
        ys, xs = np.nonzero(slab == i)
        ink_id = int(lab[ys[0], xs[0]])
        if stats[ink_id, cv2.CC_STAT_AREA] >= min_blob:
            keep_seed[ys, xs] = 1
    if int(keep_seed.sum()) == 0:
        return np.zeros_like(u), u.copy()
    R = int(math.ceil(thr)) + 1
    ker = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * R + 1, 2 * R + 1))
    blob = (cv2.dilate(keep_seed, ker) > 0) & (u > 0)
    blob = blob.astype(np.uint8)
    line_ink = (u > 0) & ~(blob > 0)
    return blob, line_ink.astype(np.uint8)


def trace_skel_paths(sk_bin, prune_len=4.0):
    """skeleton binary -> list of pixel paths [(x,y),...] with spur pruning."""
    def build(sk):
        ys, xs = np.nonzero(sk)
        S = set(zip(xs.tolist(), ys.tolist()))
        if not S:
            return None

        def nbrs(p):
            x, y = p
            out = []
            for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                if (x + dx, y + dy) in S:
                    out.append((x + dx, y + dy))
            for dx, dy in ((1, 1), (1, -1), (-1, 1), (-1, -1)):
                if (x + dx, y + dy) in S and (x + dx, y) not in S and (x, y + dy) not in S:
                    out.append((x + dx, y + dy))
            return out

        nb = {p: nbrs(p) for p in S}
        deg = {p: len(nb[p]) for p in S}
        visited = set()
        paths = []

        def walk(start, second):
            path = [start, second]
            visited.add((start, second))
            visited.add((second, start))
            prev, cur = start, second
            while cur != start and deg.get(cur, 0) == 2:
                a, b = nb[cur]
                nxt = b if a == prev else a
                if (cur, nxt) in visited:
                    break
                visited.add((cur, nxt))
                visited.add((nxt, cur))
                path.append(nxt)
                prev, cur = cur, nxt
            return path

        for p in S:
            if deg[p] == 2:
                continue
            if deg[p] == 0:
                paths.append([p])
                continue
            for q in nb[p]:
                if (p, q) not in visited:
                    paths.append(walk(p, q))
        for p in S:
            if deg[p] == 2:
                for q in nb[p]:
                    if (p, q) not in visited:
                        paths.append(walk(p, q))
        return S, deg, paths

    sk = sk_bin.astype(np.uint8).copy()
    for _ in range(3):
        res = build(sk)
        if res is None:
            return [], {}
        _S, deg, paths = res
        delete = set()
        for path in paths:
            if len(path) < 2:
                continue
            a, b = path[0], path[-1]
            if a == b:
                continue
            da, db = deg[a], deg[b]
            seg_len = path_len(path)
            if seg_len < prune_len and ((da == 1 and db >= 3) or (db == 1 and da >= 3)):
                delete.update(path[1:-1])
            elif da >= 3 and db >= 3 and seg_len < 2.5:
                delete.update(path[1:-1])
            elif da == 1 and db == 1 and seg_len < 2.5:
                delete.update(path)
        if not delete:
            return paths, deg
        for (x, y) in delete:
            if 0 <= y < sk.shape[0] and 0 <= x < sk.shape[1]:
                sk[y, x] = 0
    res = build(sk)
    return (res[2], res[1]) if res else ([], {})


def path_len(path):
    s = 0.0
    for i in range(len(path) - 1):
        s += math.hypot(path[i + 1][0] - path[i][0], path[i + 1][1] - path[i][1])
    return s


def extract_strokes(line_ink, rgb):
    """Extract line strokes from thin ink mask (native coords)."""
    u = line_ink.astype(np.uint8)
    if int(u.sum()) == 0:
        return []
    dt = cv2.distanceTransform(u, cv2.DIST_L2, 5)
    sk = cv2.ximgproc.thinning(u * 255)
    h0_est = estimate_h0(u)
    paths, deg = trace_skel_paths(sk > 0, prune_len=max(3.5, 2.6 * h0_est))
    strokes = []
    for path in paths:
        if len(path) < 2:
            continue
        pts = np.array(path, np.float32)
        length = path_len(path)
        closed = False
        if len(path) >= 6:
            a, b = path[0], path[-1]
            if abs(a[0] - b[0]) <= 1 and abs(a[1] - b[1]) <= 1:
                closed = True
                pts = pts[:-1]
                length = path_len(path) + math.hypot(b[0] - pts[-1][0], b[1] - pts[-1][1])
        if length < 1.5:
            continue
        if closed and length < max(12.0, 4.0 * h0_est):
            # tiny loop at a skeleton junction, not a real contour
            continue
        xs = np.clip(pts[:, 0].astype(int), 0, u.shape[1] - 1)
        ys = np.clip(pts[:, 1].astype(int), 0, u.shape[0] - 1)
        dtv = dt[ys, xs]
        w = float(2.0 * np.median(dtv))
        if len(path) == 1:
            w = float(2.0 * dt[ys[0], xs[0]])
            pts = np.array([[path[0][0] - 0.4, path[0][1]], [path[0][0] + 0.4, path[0][1]]], np.float32)
            closed = False
        w = max(w, 1.6)
        col = np.median(rgb[ys, xs], axis=0)
        rgbv = tuple(int(round(v)) for v in col)
        strokes.append({'pts': pts, 'width': w, 'color': rgbv, 'closed': closed, 'length': length})
    return strokes


# ======================= fill extraction =======================

def flat_core_range(rgb):
    k = np.ones((3, 3), np.uint8)
    mx = cv2.dilate(rgb, k)
    mn = cv2.erode(rgb, k)
    return (mx.astype(np.int16) - mn.astype(np.int16)).max(axis=2)


def build_palette_region(rgb, valid, max_colors=12, merge_thr=36):
    H, W = rgb.shape[:2]
    rng = flat_core_range(rgb)
    core = None
    for thr in (16, 32, 64, 255):
        core = (rng <= thr) & valid
        if core.sum() >= max(64, int(0.02 * H * W)):
            break
    ys, xs = np.nonzero(core)
    cols = rgb[ys, xs].astype(np.float32)
    if len(cols) == 0:
        return [(255, 255, 255)], [(0, 0, 0)]
    stride = max(1, len(cols) // 20000)
    sample = cols[::stride]
    k = int(min(max_colors, max(1, len(sample) // 300)))
    if k == 1:
        centers = sample.mean(axis=0, keepdims=True)
    else:
        crit = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 16, 1.0)
        _, labels, centers = cv2.kmeans(sample, k, None, crit, 2, cv2.KMEANS_PP_CENTERS)
        centers = centers.reshape(-1, 3)
    d = ((cols[:, None, :] - centers[None, :, :]) ** 2).sum(axis=2)
    assign = d.argmin(axis=1)
    counts = np.bincount(assign, minlength=len(centers))
    order = sorted(range(len(centers)), key=lambda i: -counts[i])
    min_px = max(24, int(round(0.0002 * H * W)))
    palette = []
    for i in order:
        if counts[i] < min_px:
            continue
        c = centers[i]
        cc = tuple(int(np.clip(round(v), 0, 255)) for v in c)
        if min(cc) >= WHITEY_MIN:
            cc = (255, 255, 255)
        c_is_white = cc == (255, 255, 255)
        merged = False
        for entry in palette:
            # 白色只与近白色合并：浅色实体不能被并入白底
            if (entry[0] == (255, 255, 255)) != c_is_white:
                continue
            if float(np.linalg.norm(c - np.array(entry[0]))) < merge_thr:
                entry[1] += int(counts[i])
                merged = True
                break
        if not merged:
            palette.append([cc, int(counts[i])])
    if not any(e[0] == (255, 255, 255) for e in palette):
        palette.insert(0, [(255, 255, 255), 1])
    return [tuple(e[0]) for e in palette], [e[1] for e in palette]


def quantize(rgb, palette):
    pal = np.array(palette, np.float32)
    H, W = rgb.shape[:2]
    out = np.zeros((H, W), np.int16)
    flat = rgb.reshape(-1, 3).astype(np.float32)
    for i in range(0, len(flat), 50000):
        blk = flat[i:i + 50000]
        d = ((blk[:, None, :] - pal[None, :, :]) ** 2).sum(axis=2)
        out.reshape(-1)[i:i + 50000] = d.argmin(axis=1)
    return out


def absorb_islands(rgb, palette, q, ignore=None, margin=16.0):
    P = len(palette)
    pal = np.array(palette, np.float32)
    k3 = np.ones((3, 3), np.uint8)
    kd = np.ones((5, 5), np.uint8)
    H, W = q.shape
    ign = (q == 255) if ignore is None else ignore
    for _pass in range(2):
        changed_any = False
        for ci in range(P):
            mask = ((q == ci) & ~ign).astype(np.uint8)
            if not mask.any():
                continue
            n, cl, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
            if n <= 1:
                continue
            er = cv2.erode(mask, k3)
            for comp in range(1, n):
                x, y, w, h, area = [int(v) for v in stats[comp]]
                sub = cl[y:y + h, x:x + w] == comp
                if int(er[y:y + h, x:x + w][sub].sum()) >= 0.2 * area:
                    continue
                pad = 2
                y0, y1 = max(0, y - pad), min(H, y + h + pad)
                x0, x1 = max(0, x - pad), min(W, x + w + pad)
                cm = (cl[y0:y1, x0:x1] == comp).astype(np.uint8)
                not_ign = (~ign[y0:y1, x0:x1])
                ring = (cv2.dilate(cm, kd) > 0) & ~(cm > 0) & not_ign
                if not ring.any():
                    continue
                neigh = np.unique(q[y0:y1, x0:x1][ring])
                neigh = neigh[(neigh != ci) & (neigh != 255)]
                if len(neigh) == 0:
                    continue
                ys, xs = np.where(cm)
                px = rgb[y0:y1, x0:x1][ys, xs].astype(np.float32)
                d_own = np.sqrt(((px - pal[ci]) ** 2).sum(axis=1))
                best_d = np.full(len(px), 1e9, np.float32)
                best_lab = np.full(len(px), ci, np.int32)
                for ai in range(len(neigh)):
                    ca = pal[neigh[ai]]
                    for bi in range(ai, len(neigh)):
                        cb = pal[neigh[bi]]
                        ab = cb - ca
                        denom = float((ab * ab).sum())
                        if bi == ai or denom < 1e-6:
                            d_ = np.sqrt(((px - ca) ** 2).sum(axis=1))
                            t = np.zeros(len(px), np.float32)
                        else:
                            t = np.clip(((px - ca) @ ab) / denom, 0.0, 1.0)
                            proj = ca + t[:, None] * ab
                            d_ = np.sqrt(((px - proj) ** 2).sum(axis=1))
                        m = d_ < best_d
                        if m.any():
                            best_d[m] = d_[m]
                            chosen = np.where(t < 0.5, neigh[ai], neigh[bi]).astype(np.int32)
                            best_lab[m] = chosen[m]
                keep = d_own + margin < best_d
                new_lab = best_lab.copy()
                new_lab[keep] = ci
                if (new_lab != ci).any():
                    q[y0:y1, x0:x1][ys, xs] = new_lab
                    changed_any = True
        if not changed_any:
            break
    return q


def nearest_label_fill(q, valid_mask, target_mask):
    grid = np.ones(q.shape, np.uint8)
    grid[valid_mask] = 0
    dist, lab = cv2.distanceTransformWithLabels(grid, cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL)
    ys, xs = np.nonzero(grid == 0)
    id_to_q = np.zeros(int(lab.max()) + 1, np.int16)
    id_to_q[lab[ys, xs]] = q[ys, xs]
    out = q.copy()
    out[target_mask] = id_to_q[lab[target_mask]]
    return out


def approx_ring(cnt, eps):
    cnt = cnt.reshape(-1, 2).astype(np.float32)
    if len(cnt) < 3:
        return None
    for e in (eps, eps * 0.5, 0.35):
        ap = cv2.approxPolyDP(cnt.reshape(-1, 1, 2), e, True).reshape(-1, 2)
        if len(ap) >= 3 and cv2.contourArea(ap.astype(np.float32)) >= 0.55 * cv2.contourArea(cnt):
            return ap.astype(np.float64)
    return cnt.astype(np.float64)


def mask_to_rings(comp_mask, eps=0.9):
    """Return list of rings (outer + holes, evenodd) in native coords."""
    u = (comp_mask > 0).astype(np.uint8)
    contours, hier = cv2.findContours(u, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    if hier is None or len(contours) == 0:
        return []
    hier = hier[0]
    rings = []
    for i, cnt in enumerate(contours):
        if hier[i][3] != -1:
            continue
        ring = approx_ring(cnt, eps)
        if ring is not None:
            rings.append(ring)
        child = hier[i][2]
        while child != -1:
            if hier[child][3] == i:
                hr = approx_ring(contours[child], eps)
                if hr is not None:
                    rings.append(hr)
            child = hier[child][0]
    return rings


# ======================= geometry helpers for JSON =======================

def smooth_polyline(pts, closed, win=5, passes=2):
    pts = np.asarray(pts, np.float64)
    N = len(pts)
    half = win // 2
    if N < half + 2:
        return pts
    k = np.ones(win, np.float64) / win
    for _ in range(passes):
        if closed:
            ext = np.concatenate([pts[-half:], pts, pts[:half]])
            sm = np.stack([np.convolve(ext[:, 0], k, mode='same'),
                           np.convolve(ext[:, 1], k, mode='same')], 1)[half:-half]
            pts = sm
        else:
            left = pts[half:0:-1]
            right = pts[-2:-half - 2:-1]
            ext = np.concatenate([left, pts, right])
            sm = np.stack([np.convolve(ext[:, 0], k, mode='same'),
                           np.convolve(ext[:, 1], k, mode='same')], 1)[half:-half]
            pts = sm
    return pts


def rdp(pts, eps):
    pts = np.asarray(pts, np.float32)
    if len(pts) <= 2:
        return pts.astype(np.float64)
    ap = cv2.approxPolyDP(pts.reshape(-1, 1, 2), float(eps), False).reshape(-1, 2)
    return ap.astype(np.float64)


def quad_bezier(p0, p1, p2, steps):
    t = np.linspace(0.0, 1.0, steps + 1, dtype=np.float64)[1:]
    mt = 1.0 - t
    return (mt * mt)[:, None] * p0 + (2 * mt * t)[:, None] * p1 + (t * t)[:, None] * p2


def build_line_stroke(pts_nat, width_nat, color, closed, V, ox, oy):
    """pts_nat: native coords (dense pixel path). Returns StepDraw stroke dict."""
    pts = np.asarray(pts_nat, np.float64) * V + np.array([ox, oy])
    if closed and len(pts) > 4:
        pts = smooth_polyline(pts, True)
        eps = 0.22
        c = rdp(np.concatenate([pts, pts[:1]]), eps)[:-1]
        if len(c) < 3:
            c = pts[np.linspace(0, len(pts) - 1, 8).astype(int)]
    else:
        closed = False
        pts = smooth_polyline(pts, False)
        c = rdp(pts, 0.22)
        if len(c) == 1:
            c = np.array([c[0], c[0] + [0.15, 0.0]])
    M = len(c)
    d_parts = []
    samples = []
    if closed:
        mids = (c + np.roll(c, -1, axis=0)) / 2.0
        start = mids[-1]
        d_parts.append(f"M{start[0]:.1f} {start[1]:.1f}")
        prev = start
        for i in range(M):
            ctrl = c[i]
            end = mids[i]
            seg_len = math.hypot(ctrl[0] - prev[0], ctrl[1] - prev[1]) + math.hypot(end[0] - ctrl[0], end[1] - ctrl[1])
            steps = max(1, int(math.ceil(seg_len / SAMPLE_STEP)))
            sp = quad_bezier(prev, ctrl, end, steps)
            samples.extend(sp.tolist())
            d_parts.append(f"Q{ctrl[0]:.1f} {ctrl[1]:.1f} {end[0]:.1f} {end[1]:.1f}")
            prev = end
        d_parts.append("Z")
        samples.append(start.tolist())
        all_pts = [start.tolist()] + samples
    else:
        if M == 2:
            d_parts.append(f"M{c[0][0]:.1f} {c[0][1]:.1f}")
            d_parts.append(f"L{c[1][0]:.1f} {c[1][1]:.1f}")
            seg_len = float(np.linalg.norm(c[1] - c[0]))
            steps = max(1, int(math.ceil(seg_len / SAMPLE_STEP)))
            samples = [c[0] + (c[1] - c[0]) * (i / steps) for i in range(1, steps + 1)]
            all_pts = [c[0].tolist()] + [p.tolist() if hasattr(p, 'tolist') else list(p) for p in samples]
        else:
            d_parts.append(f"M{c[0][0]:.1f} {c[0][1]:.1f}")
            prev = c[0]
            for i in range(1, M - 1):
                ctrl = c[i]
                end = (c[i] + c[i + 1]) / 2.0 if i < M - 2 else c[M - 1]
                if i == M - 2:
                    end = c[M - 1]
                seg_len = math.hypot(ctrl[0] - prev[0], ctrl[1] - prev[1]) + math.hypot(end[0] - ctrl[0], end[1] - ctrl[1])
                steps = max(1, int(math.ceil(seg_len / SAMPLE_STEP)))
                sp = quad_bezier(prev, ctrl, end, steps)
                samples.extend(sp.tolist())
                d_parts.append(f"Q{ctrl[0]:.1f} {ctrl[1]:.1f} {end[0]:.1f} {end[1]:.1f}")
                prev = end
            all_pts = [c[0].tolist()] + [p.tolist() if hasattr(p, 'tolist') else list(p) for p in samples]
    if len(all_pts) >= 2:
        arr = np.array(all_pts, np.float64)
        length = float(np.hypot(np.diff(arr[:, 0]), np.diff(arr[:, 1])).sum())
    else:
        length = 0.0
    pts_out = [[round(float(x), 1), round(float(y), 1)] for x, y in all_pts]
    r, g, b = color
    width_vb = round(float(width_nat) * V, 2)
    width_vb = max(0.5, min(8.0, width_vb))
    return {
        "type": "stroke",
        "width": width_vb,
        "color": "#%02x%02x%02x" % (int(r), int(g), int(b)),
        "fill": "none",
        "points": pts_out,
        "d": "".join(d_parts),
        "length": round(length, 2),
        "opacity": 1,
    }


def ring_len(ring):
    n = len(ring)
    s = 0.0
    for i in range(n):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % n]
        s += math.hypot(x2 - x1, y2 - y1)
    return s


def build_fill_stroke(rings_vb, color_hex):
    parts = []
    for r in rings_vb:
        pts = [(round(float(x), 1), round(float(y), 1)) for x, y in r]
        parts.append("M" + "L".join(f"{x} {y}" for x, y in pts) + "Z")
    largest = max(rings_vb, key=lambda r: cv2.contourArea(np.asarray(r, np.float32)))
    pts = [[round(float(x), 1), round(float(y), 1)] for x, y in largest]
    pts.append(list(pts[0]))
    length = round(sum(ring_len(r) for r in rings_vb), 2)
    return {
        "width": 0,
        "color": "none",
        "fill": color_hex,
        "type": "fill",
        "points": pts,
        "d": "".join(parts),
        "length": length,
        "opacity": 1,
        "fillRule": "evenodd",
    }


# ======================= birth-run split =======================

def _runs_of(b):
    cuts = [0] + [i for i in range(1, len(b)) if b[i] != b[i - 1]] + [len(b)]
    return [(a, c, int(b[a])) for a, c in zip(cuts[:-1], cuts[1:])]


def _merge_short_runs(b, pts, min_len, closed=False):
    N = len(b)
    b = b.copy()
    seglen = np.hypot(np.diff(pts[:, 0]), np.diff(pts[:, 1]))
    total = float(seglen.sum()) + 1e-6
    for _ in range(24):
        runs = _runs_of(b)
        if len(runs) <= 1:
            break
        merged = False
        if not closed and len(runs) >= 2:
            best = None
            for ri in (0, len(runs) - 1):
                a, c, v = runs[ri]
                L = float(seglen[a:c - 1].sum()) if c - 1 > a else 0.0
                if L < min_len * 4.0 and L < 0.45 * total:
                    if best is None or L < best[0]:
                        best = (L, ri)
            if best is not None:
                ri = best[1]
                a, c, v = runs[ri]
                nbv = runs[1][2] if ri == 0 else runs[-2][2]
                b[a:c] = nbv
                merged = True
            if merged:
                continue
        cand = []
        for i, (a, c, v) in enumerate(runs):
            L = float(seglen[a:c - 1].sum()) if c - 1 > a else 0.0
            if L < min_len:
                cand.append((L, i))
        if not cand:
            break
        L, i = min(cand)
        a, c, v = runs[i]
        nb = []
        if i > 0:
            nb.append(runs[i - 1][2])
        if i + 1 < len(runs):
            nb.append(runs[i + 1][2])
        nb.sort()
        b[a:c] = nb[0]
    return b


def split_by_birth(pts, birth, closed, min_run):
    pts = np.asarray(pts, np.float32)
    birth = np.asarray(birth, np.int32)
    N = len(pts)
    if closed and N >= 4:
        trans = [i for i in range(N) if birth[i] != birth[i - 1]]
        if not trans:
            return [(pts, int(birth[0]), True)]
        t = trans[0]
        order = np.concatenate([np.arange(t, N), np.arange(0, t)])
        b = birth[order].copy()
        p = pts[order]
        b = _merge_short_runs(b, p, min_run, closed=True)
        runs = _runs_of(b)
        if len(runs) == 1:
            return [(p, runs[0][2], True)]
        return [(p[a:c], int(v), False) for a, c, v in runs if c - a >= 1]
    b = birth.copy()
    b = _merge_short_runs(b, pts, min_run)
    runs = _runs_of(b)
    return [(pts[a:c], int(v), False) for a, c, v in runs if c - a >= 1]


def _maybe_close(e, close_tol):
    """Auto-close an open stroke whose two ends nearly meet."""
    if e.get('closed'):
        return e
    pts = e['pts']
    if len(pts) < 4:
        return e
    gap = float(np.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]))
    if gap <= close_tol:
        length = float(np.hypot(np.diff(pts[:, 0]), np.diff(pts[:, 1])).sum())
        if length < max(3.0 * gap, 2.0 * close_tol):
            return e
        if gap <= max(1.0, 0.5 * close_tol):
            pts = pts[:-1]
        return dict(e, pts=np.asarray(pts, np.float32), closed=True)
    return e


def _orient_from(e, pen):
    """Orient a stroke so it starts nearest to pen (reversal for open strokes,
    start rotation for closed loops). Returns (elem, dist_sq)."""
    pts = e['pts']
    if e.get('closed'):
        d2 = ((pts - pen) ** 2).sum(1)
        k = int(np.argmin(d2))
        if k != 0:
            e = dict(e, pts=np.concatenate([pts[k:], pts[:k]], 0).astype(np.float32))
        return e, float(d2[k])
    d0 = float(((pts[0] - pen) ** 2).sum())
    d1 = float(((pts[-1] - pen) ** 2).sum())
    if d1 < d0:
        return dict(e, pts=pts[::-1].astype(np.float32)), d1
    return e, d0


def _end_tangent(pts, at_start, k=6):
    n = len(pts)
    if n < 2:
        return None
    k = min(k, n - 1)
    if at_start:
        p = pts[0]
        v = p - pts[k]
    else:
        p = pts[-1]
        v = p - pts[-1 - k]
    nv = float(np.hypot(v[0], v[1]))
    if nv < 1e-6:
        for off in range(1, n):
            i = off if at_start else n - 1 - off
            v = p - pts[i]
            nv = float(np.hypot(v[0], v[1]))
            if nv >= 1e-3:
                break
        if nv < 1e-6:
            return None
    return v / nv


def _style_compatible(a, b):
    wa, wb = float(a['width']), float(b['width'])
    if min(wa, wb) / max(wa, wb, 1e-6) < 0.75:
        return False
    ca, cb = a['color'], b['color']
    return max(abs(int(ca[i]) - int(cb[i])) for i in range(3)) <= 40


def _try_join(a, b, gap_tol):
    pa = np.asarray(a['pts'], np.float32)
    pb = np.asarray(b['pts'], np.float32)
    best = None
    for side_a in (0, 1):
        ta = _end_tangent(pa, side_a == 0)
        if ta is None:
            continue
        posa = pa[0] if side_a == 0 else pa[-1]
        for side_b in (0, 1):
            tb = _end_tangent(pb, side_b == 0)
            if tb is None:
                continue
            posb = pb[0] if side_b == 0 else pb[-1]
            gap = float(np.hypot(posb[0] - posa[0], posb[1] - posa[1]))
            if gap > gap_tol:
                continue
            smooth = float(-(ta[0] * tb[0] + ta[1] * tb[1]))
            if smooth < 0.6:
                continue
            if gap > 1.2:
                g = (posb - posa) / gap
                if float(g[0] * ta[0] + g[1] * ta[1]) < -0.05:
                    continue
                if float(g[0] * (-tb[0]) + g[1] * (-tb[1])) < -0.05:
                    continue
            score = (gap, -smooth)
            if best is None or score < best[0]:
                aa = pa[::-1] if side_a == 0 else pa
                bb = pb[::-1] if side_b == 1 else pb
                best = (score, aa, bb, gap)
    return best


def merge_line_fragments(lines, gap_tol):
    """Join same-step fragments that continue one another smoothly, so a contour
    broken at skeleton junctions (e.g. a circle) becomes one stroke again."""
    items = list(lines)
    if len(items) < 2:
        return items
    while len(items) > 1:
        best = None
        for i in range(len(items)):
            if items[i].get('closed'):
                continue
            for j in range(i + 1, len(items)):
                if items[j].get('closed'):
                    continue
                if not _style_compatible(items[i], items[j]):
                    continue
                r = _try_join(items[i], items[j], gap_tol)
                if r is not None and (best is None or r[0] < best[0]):
                    best = (r[0], i, j, r[1], r[2], r[3])
        if best is None:
            break
        _, i, j, aa, bb, gap = best
        a, b = items[i], items[j]
        if gap < 0.5:
            merged_pts = np.concatenate([aa, bb[1:]], 0).astype(np.float32)
        else:
            merged_pts = np.concatenate([aa, bb], 0).astype(np.float32)
        la, lb = max(float(a['length']), 1e-3), max(float(b['length']), 1e-3)
        w = (float(a['width']) * la + float(b['width']) * lb) / (la + lb)
        ca, cb = a['color'], b['color']
        col = tuple(int(round((ca[c] * la + cb[c] * lb) / (la + lb))) for c in range(3))
        merged = {'pts': merged_pts, 'width': w, 'color': col, 'closed': False,
                  'length': path_len(merged_pts.tolist()), 'birth': a['birth']}
        items = [e for idx, e in enumerate(items) if idx != i and idx != j]
        items.append(merged)
    return items


def reassign_short_fragments(steps_elems, gap_tol, max_len):
    """A short open fragment that smoothly continues another contour was split
    onto a different step by birth jitter; move it to the step of that contour
    (back to an earlier step, or forward to a later one) so within-step merging
    can rejoin it instead of drawing an isolated fragment out of place."""
    nsteps = len(steps_elems)

    def best_owner(e, owners):
        best = None
        for j in owners:
            for kind2, nb in steps_elems[j]:
                if kind2 != 'line' or nb.get('closed'):
                    continue
                if not _style_compatible(e, nb):
                    continue
                r = _try_join(e, nb, gap_tol)
                if r is not None and (best is None or r[0] < best[0]):
                    best = (r[0], j)
        return None if best is None else best[1]

    def pass_to(step_range, owners_of):
        for k in step_range:
            moved = []
            for kind, e in steps_elems[k]:
                if kind != 'line' or e.get('closed') or float(e['length']) > max_len:
                    continue
                j = best_owner(e, owners_of(k))
                if j is not None:
                    moved.append((e, j))
            if not moved:
                continue
            moved_ids = {id(e) for e, _ in moved}
            steps_elems[k] = [(kind, e) for kind, e in steps_elems[k]
                              if not (kind == 'line' and id(e) in moved_ids)]
            for e, j in moved:
                ee = dict(e)
                ee['birth'] = j + 1
                steps_elems[j].append(('line', ee))

    pass_to(range(1, nsteps), lambda k: range(k))
    pass_to(range(nsteps - 2, -1, -1), lambda k: range(k + 1, nsteps))


def merge_within_steps(steps_elems, gap_tol):
    for k in range(len(steps_elems)):
        lines_k = [e for kind, e in steps_elems[k] if kind == 'line']
        if len(lines_k) >= 2:
            merged_lines = merge_line_fragments(lines_k, gap_tol=gap_tol)
            fills_k = [e for kind, e in steps_elems[k] if kind == 'fill']
            steps_elems[k] = [('line', e) for e in merged_lines] + [('fill', e) for e in fills_k]


def order_lines_nearest(lines, pen, close_tol=4.0):
    """Order line elems: outer contours first, then inner details. A stroke
    whose endpoint meets the pen tip continues the current contour regardless
    of tier (keeps one contour split into arcs contiguous); otherwise pick the
    stroke nearest the previous end (reverse open strokes / rotate closed
    loops to start nearest the pen). Near-closed strokes are auto-closed."""
    out = []
    if not lines:
        return out, pen
    items = [_maybe_close(e, close_tol) for e in lines]
    diags = []
    for e in items:
        pts = e['pts']
        diags.append(float(np.hypot(pts[:, 0].max() - pts[:, 0].min(), pts[:, 1].max() - pts[:, 1].min())))
    maxd = max(diags) if diags else 0.0
    outer = [maxd > 0 and (d >= 0.6 * maxd or (e.get('closed') and d >= 0.45 * maxd))
             for e, d in zip(items, diags)]
    if not any(outer):
        outer = [True] * len(items)
    rest = list(range(len(items)))
    chain2 = (close_tol * 1.25) ** 2
    while rest:
        if pen is None:
            pool = [j for j in rest if outer[j]] or rest
            j = max(pool, key=lambda idx: items[idx]['length'])
            e = items[j]
            rest.remove(j)
            out.append(e)
            pen = e['pts'][-1].astype(np.float32).copy()
            continue
        best_all = None
        best_outer = None
        for j in rest:
            ce, d2 = _orient_from(items[j], pen)
            if best_all is None or d2 < best_all[0]:
                best_all = (d2, j, ce)
            if outer[j] and (best_outer is None or d2 < best_outer[0]):
                best_outer = (d2, j, ce)
        if best_all[0] <= chain2 or best_outer is None:
            pick = best_all
        else:
            pick = best_outer
        _, j, e = pick
        rest.remove(j)
        out.append(e)
        pen = e['pts'][-1].astype(np.float32).copy()
    return out, pen


# ======================= main conversion =======================

def convert_lesson(cat_cfg, lesson, preview=False, preview_dir=None):
    files = lesson.get("files") or []
    if not files:
        return None
    paths = [os.path.join(SRC_ROOT, f) for f in files]
    if any(not os.path.isfile(p) for p in paths):
        return None
    imgs = [load_rgb(p) for p in paths]
    H, W = imgs[0].shape[:2]
    imgs = [im if im.shape[:2] == (H, W) else np.asarray(Image.fromarray(im).resize((W, H), Image.LANCZOS)) for im in imgs]
    n = len(imgs)
    inks = [ink_mask(im) for im in imgs]
    final = imgs[-1]
    ink_f = inks[-1]
    V = TARGET_SIZE / float(max(H, W))
    ox = (TARGET_SIZE - W * V) / 2.0
    oy = (TARGET_SIZE - H * V) / 2.0

    # --- alignment: maps[k] = frame k -> final (similarity)
    maps, blob_final = align_lesson(imgs, inks)
    dt_list = []
    tol_list = []
    for k in range(n - 1):
        mp = maps[k]
        if not mp['ok'] or int(inks[k].sum()) == 0:
            dt_list.append(np.full((H, W), 1e6, np.float32))
            tol_list.append(0.0)
            continue
        M = np.array([[mp['s'], 0, mp['tx']], [0, mp['s'], mp['ty']]], np.float32)
        al = cv2.warpAffine((inks[k] * 255).astype(np.uint8), M, (W, H), flags=cv2.INTER_LINEAR, borderValue=0)
        al = (al > 60).astype(np.uint8)
        dtk = cv2.distanceTransform((1 - al).astype(np.uint8), cv2.DIST_L2, 3)
        dt_list.append(dtk)
        tol_vb = float(np.clip(1.1 + 0.85 * mp['med'], 1.5, 4.2))
        tol_list.append(tol_vb / V)

    SHIFTS = [(dx, dy) for dy in range(-16, 17, 4) for dx in range(-16, 17, 4)
              if dx * dx + dy * dy <= 20 * 20]

    def shift_cover(pts_nat, k):
        dtk = dt_list[k]
        tolk = tol_list[k]
        best = 0.0
        for dx, dy in SHIFTS:
            ix = np.clip(np.round(pts_nat[:, 0] + dx).astype(np.int32), 0, W - 1)
            iy = np.clip(np.round(pts_nat[:, 1] + dy).astype(np.int32), 0, H - 1)
            fr = float(np.mean(dtk[iy, ix] <= tolk))
            if fr > best:
                best = fr
                if best >= 0.98:
                    break
        return best

    SHIFTS_B = [(dx, dy) for dy in range(-12, 13, 4) for dx in range(-12, 13, 4)
                if dx * dx + dy * dy <= 12 * 12]

    def cover_mask(pts, k):
        """Per-point coverage at frame k; tolerates local jitter by picking the best
        whole-stroke shift when the zero-shift coverage is fragmented."""
        dtk = dt_list[k]
        tolk = tol_list[k]
        ix = np.clip(np.round(pts[:, 0]).astype(np.int32), 0, W - 1)
        iy = np.clip(np.round(pts[:, 1]).astype(np.int32), 0, H - 1)
        cov = dtk[iy, ix] <= tolk
        fr0 = float(cov.mean())
        if fr0 >= 0.9:
            return cov
        best_cov, best_fr = cov, fr0
        for dx, dy in SHIFTS_B:
            if dx == 0 and dy == 0:
                continue
            jx = np.clip(np.round(pts[:, 0] + dx).astype(np.int32), 0, W - 1)
            jy = np.clip(np.round(pts[:, 1] + dy).astype(np.int32), 0, H - 1)
            c = dtk[jy, jx] <= tolk
            fr = float(c.mean())
            if fr > best_fr:
                best_fr, best_cov = fr, c
                if best_fr >= 0.98:
                    break
        if best_fr >= 0.6 and best_fr > fr0 + 0.15:
            return best_cov
        return cov

    def births_for_points(pts_nat, return_covs=False):
        pts = np.asarray(pts_nat, np.float32)
        covs = [cover_mask(pts, k) if tol_list[k] > 0 else np.zeros(len(pts), bool) for k in range(n - 1)]
        birth = np.full(len(pts), n, np.int32)
        done = np.zeros(len(pts), bool)
        for k in range(n - 1):
            # drawings are cumulative: a fluke match in one frame only counts if the
            # point stays covered in one of the next two frames
            if k <= n - 4:
                cov = covs[k] & (covs[k + 1] | covs[k + 2])
            elif k == n - 3:
                cov = covs[k] & covs[k + 1]
            else:
                cov = covs[k]
            newly = cov & ~done
            birth[newly] = k + 1
            done |= cov
        if return_covs:
            return birth, covs
        return birth

    def closed_stroke_birth(covs):
        """A closed contour is drawn as a unit; pick the earliest frame covering
        most of it so alignment drift does not split the loop across steps."""
        for k in range(len(covs)):
            if k <= n - 4:
                cov = covs[k] & (covs[k + 1] | covs[k + 2])
            elif k == n - 3:
                cov = covs[k] & covs[k + 1]
            else:
                cov = covs[k]
            if float(cov.mean()) >= 0.6:
                return k + 1
        return None

    # --- canonical final: blobs and lines
    h0_line = estimate_h0(inks[-2]) if n > 1 else estimate_h0(ink_f)
    blob_mask, line_ink = sep_blobs(ink_f, h0_line)
    # when the final is mostly solid fill, its thin lines are fragments; use frame N-1 line art instead
    prev_line_mask = None
    if n >= 2 and int(inks[-2].sum()) > 0:
        _h0p0 = estimate_h0(inks[-2])
        _bp0, prev_line_mask = sep_blobs(inks[-2], _h0p0)
    line_heavy = bool(blob_final and prev_line_mask is not None and
                      int(line_ink.sum()) < 0.45 * int(prev_line_mask.sum()))
    line_strokes = [] if line_heavy else extract_strokes(line_ink, final)

    # --- fills from final non-ink pixels
    valid = ink_f == 0
    palette, _counts = build_palette_region(final, valid)
    q_full = quantize(final, palette).astype(np.int16)
    q_full[~valid] = 255
    q_full = absorb_islands(final, palette, q_full, ignore=~valid)
    area_scale = (max(H, W) / 512.0) ** 2
    min_fill = max(8.0 * area_scale, 6.0)
    Hh, Ww = q_full.shape
    valid_big = np.zeros((Hh, Ww), bool)
    q_clean = q_full.copy()
    for ci in range(len(palette)):
        mask = ((q_full == ci) & valid).astype(np.uint8)
        nc, cl, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=4)
        for j in range(1, nc):
            if stats[j, cv2.CC_STAT_AREA] >= min_fill:
                x, y, w, h = stats[j, :4]
                valid_big[y:y + h, x:x + w] |= (cl[y:y + h, x:x + w] == j)
    need = valid & ~valid_big
    if need.any() and valid_big.any():
        q_clean = nearest_label_fill(q_full, valid_big | (~valid), need)
    # background white comps (4-conn, touching border)
    white_idx = [i for i, c in enumerate(palette) if c == (255, 255, 255)]
    bg = np.zeros((Hh, Ww), bool)
    if white_idx:
        wmask = ((q_clean == white_idx[0]) & valid).astype(np.uint8)
        nc, cl, stats, _ = cv2.connectedComponentsWithStats(wmask, connectivity=4)
        for j in range(1, nc):
            x, y, w, h, area = stats[j]
            if x == 0 or y == 0 or x + w == Ww or y + h == Hh:
                bg |= (cl == j)

    fill_elems = []
    for ci, col in enumerate(palette):
        if col == (255, 255, 255):
            continue
        mask = ((q_clean == ci) & valid).astype(np.uint8)
        nc, cl, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
        for j in range(1, nc):
            x, y, w, h, area = stats[j]
            if area < min_fill:
                continue
            comp = np.zeros((Hh, Ww), np.uint8)
            comp[y:y + h, x:x + w] = (cl[y:y + h, x:x + w] == j)
            fill_elems.append({'mask': comp, 'area': int(area), 'hex': "#%02x%02x%02x" % col, 'kind': 'color', 'birth': n})
    # enclosed white comps adjacent to colored/blob
    if white_idx:
        wmask_all = ((q_clean == white_idx[0]) & valid & ~bg).astype(np.uint8)
        nc, cl, stats, _ = cv2.connectedComponentsWithStats(wmask_all, connectivity=8)
        blob_d = cv2.dilate(blob_mask, np.ones((5, 5), np.uint8)) > 0
        color_mask = np.zeros((Hh, Ww), bool)
        for fe in fill_elems:
            color_mask |= fe['mask'] > 0
        color_d = cv2.dilate(color_mask.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
        for j in range(1, nc):
            x, y, w, h, area = stats[j]
            if area < min_fill * 0.5:
                continue
            comp = np.zeros((Hh, Ww), np.uint8)
            comp[y:y + h, x:x + w] = (cl[y:y + h, x:x + w] == j)
            ring = cv2.dilate(comp, np.ones((5, 5), np.uint8)) > 0
            if ring[color_d | blob_d].any():
                if area < 12 * min_fill:
                    # tiny white slits (e.g. between teeth lines): absorb into neighbouring color fill
                    best_fe, best_ov = None, 0
                    for fe in fill_elems:
                        ov = int(((fe['mask'] > 0) & ring).sum())
                        if ov > best_ov:
                            best_ov, best_fe = ov, fe
                    if best_fe is not None and best_ov > 0:
                        best_fe['mask'][comp > 0] = 1
                        best_fe['area'] = int((best_fe['mask'] > 0).sum())
                        continue
                fill_elems.append({'mask': comp, 'area': int(area), 'hex': '#ffffff', 'kind': 'white', 'birth': n})
    # blob fills
    nblob, bl, bstats, _ = cv2.connectedComponentsWithStats(blob_mask.astype(np.uint8), connectivity=8)
    for j in range(1, nblob):
        x, y, w, h, area = bstats[j]
        if area < min_fill * 0.75:
            continue
        comp = np.zeros((Hh, Ww), np.uint8)
        comp[y:y + h, x:x + w] = (bl[y:y + h, x:x + w] == j)
        ys, xs = np.nonzero(comp)
        cols = final[ys, xs]
        med = np.median(cols, axis=0)
        probe = np.argwhere(comp > 0)
        if len(probe) > 1500:
            probe = probe[np.random.RandomState(7).choice(len(probe), 1500, replace=False)]
        birth = n
        for k in range(n - 1):
            if tol_list[k] <= 0:
                continue
            cov = dt_list[k][probe[:, 0], probe[:, 1]] <= tol_list[k]
            if float(np.mean(cov)) >= 0.9:
                birth = k + 1
                break
        hexc = "#%02x%02x%02x" % tuple(int(round(v)) for v in med)
        fill_elems.append({'mask': comp, 'area': int(area), 'hex': hexc, 'kind': 'blob', 'birth': birth})

    # --- line-art strokes from frame N-1 not represented in final thin lines
    vanished = []
    if n >= 2:
        ink_prev = inks[-2]
        if int(ink_prev.sum()) > 0:
            h0_prev = estimate_h0(ink_prev)
            blob_p, line_p = sep_blobs(ink_prev, h0_prev)
            prev_strokes = extract_strokes(line_p, imgs[-2])
            mp = maps[-1]
            dt_line = cv2.distanceTransform((1 - line_ink).astype(np.uint8), cv2.DIST_L2, 5)
            rad_line = max(2.5, 1.8 * h0_line)
            region = np.zeros((Hh, Ww), bool)
            for fe in fill_elems:
                region |= fe['mask'] > 0
            rad_reg = max(2.0, 3.0 * math.sqrt(area_scale))
            kr = int(round(rad_reg)) * 2 + 1
            region_d = cv2.dilate(region.astype(np.uint8), np.ones((kr, kr), np.uint8)) > 0
            for st in prev_strokes:
                pts = st['pts'].astype(np.float64)
                mapped = pts * mp['s'] + np.array([mp['tx'], mp['ty']])
                ix = np.clip(np.round(mapped[:, 0]).astype(int), 0, W - 1)
                iy = np.clip(np.round(mapped[:, 1]).astype(int), 0, H - 1)
                cov_line = 0.0
                if not line_heavy:
                    cov_line = float(np.mean(dt_line[iy, ix] <= rad_line))
                if cov_line >= 0.45:
                    continue
                cov_reg = float(np.mean(region_d[iy, ix]))
                if cov_reg < 0.35:
                    continue
                vanished.append({'pts': mapped.astype(np.float32), 'width': st['width'] * mp['s'],
                                 'color': st['color'], 'closed': st['closed'], 'length': st['length'] * mp['s'],
                                 'from_prev': True})
            line_strokes = line_strokes + vanished

    # --- occlusion supplement: lines present in earlier frames but erased in the
    # line-art frame by a later solid shape (only for line_heavy lessons, e.g. penguin)
    occl_strokes = []
    if line_heavy and n >= 3:
        region_o = np.zeros((Hh, Ww), bool)
        for fe in fill_elems:
            region_o |= fe['mask'] > 0
        # canonical thin lines = warped frame N-1 thin lines
        mp_last = maps[-1]
        cink = np.zeros((Hh, Ww), np.uint8)
        ys_p, xs_p = np.nonzero(line_p)
        wx = np.round(xs_p * mp_last['s'] + mp_last['tx']).astype(int)
        wy = np.round(ys_p * mp_last['s'] + mp_last['ty']).astype(int)
        ok = (wx >= 0) & (wx < W) & (wy >= 0) & (wy < H)
        cink[wy[ok], wx[ok]] = 1
        hw = h0_prev * mp_last['s']
        if hw > 2.5:
            kd = int(round(hw)) | 1
            cink = cv2.dilate(cink, np.ones((kd, kd), np.uint8))
        cskel = cv2.ximgproc.thinning((cink * 255).astype(np.uint8))
        dt_canon = cv2.distanceTransform((cskel == 0).astype(np.uint8), cv2.DIST_L2, 5)
        tol_canon = max(3.0, 2.0 * h0_line)
        supp_mask = np.zeros((Hh, Ww), np.uint8)
        hidden_pts = []
        k = n - 3
        ink_k = inks[k]
        mp = maps[k]
        if int(ink_k.sum()) > 0 and mp.get('med', 99) <= 5.0:
            h0k = estimate_h0(ink_k)
            _bk, lk = sep_blobs(ink_k, h0k)
            sts = extract_strokes(lk, imgs[k])
            for st in sts:
                pts = st['pts'].astype(np.float64)
                if len(pts) < 5:
                    continue
                mapped = pts * mp['s'] + np.array([mp['tx'], mp['ty']])
                inb = (mapped[:, 0] >= 2) & (mapped[:, 0] <= W - 3) & (mapped[:, 1] >= 2) & (mapped[:, 1] <= H - 3)
                ix = np.clip(np.round(mapped[:, 0]).astype(int), 0, W - 1)
                iy = np.clip(np.round(mapped[:, 1]).astype(int), 0, H - 1)
                hidden = (dt_canon[iy, ix] > tol_canon) & region_o[iy, ix] & (supp_mask[iy, ix] == 0) & inb
                if int(hidden.sum()) < 5:
                    continue
                # parent-stroke birth: use the parts still matching canonical lines
                vis = ~hidden & inb
                if int(vis.sum()) < 4:
                    continue
                vpts = mapped[vis]

                def cover0(sg, j):
                    if tol_list[j] <= 0:
                        return 0.0
                    jx = np.clip(np.round(sg[:, 0]).astype(int), 0, W - 1)
                    jy = np.clip(np.round(sg[:, 1]).astype(int), 0, H - 1)
                    return float(np.mean(dt_list[j][jy, jx] <= tol_list[j]))

                covs = [cover0(vpts, j) for j in range(k + 1)]
                bval = k + 1
                for j, cv in enumerate(covs):
                    if cv >= 0.7:
                        bval = j + 1
                        break
                else:
                    if covs:
                        j = int(np.argmax(covs))
                        if covs[j] >= 0.5:
                            bval = j + 1
                        else:
                            continue
                for a, c, v in _runs_of(hidden.astype(np.int32)):
                    if v != 1 or c - a < 5:
                        continue
                    seg = mapped[a:c].astype(np.float32)
                    L = path_len(seg.tolist())
                    if L < max(10.0, 2.2 * h0_line):
                        continue
                    # disappearance frame: first frame from birth on not covering the segment
                    disp = n
                    jx_ = np.clip(np.round(seg[:, 0]).astype(int), 0, W - 1)
                    jy_ = np.clip(np.round(seg[:, 1]).astype(int), 0, H - 1)
                    for j in range(bval - 1, n - 1):
                        if float(np.median(dt_list[j][jy_, jx_])) > max(10.0, 2.2 * tol_list[j]):
                            disp = j + 1
                            break
                    if disp >= n:
                        continue
                    occl_strokes.append({'pts': seg, 'width': st['width'] * mp['s'], 'color': st['color'],
                                         'closed': False, 'length': L, 'birth': bval, 'occl': True})
                    sp = np.round(seg).astype(np.int32).reshape(-1, 1, 2)
                    cv2.polylines(supp_mask, [sp], False, 1, thickness=max(3, int(round(tol_canon))))
                    for p in seg:
                        px = int(min(max(round(float(p[0])), 0), W - 1))
                        py = int(min(max(round(float(p[1])), 0), H - 1))
                        hidden_pts.append((px, py, disp))
        line_strokes = line_strokes + occl_strokes
        if hidden_pts:
            hp = np.asarray(hidden_pts, np.float32)
            hx = hp[:, 0].astype(int)
            hy = hp[:, 1].astype(int)
            for fe in list(fill_elems):
                din = cv2.distanceTransform((fe['mask'] > 0).astype(np.uint8), cv2.DIST_L2, 3)
                sel = (fe['mask'][hy, hx] > 0) & (din[hy, hx] > 2.0) & (hp[:, 2] < n)
                if int(sel.sum()) >= 6:
                    birth_o = int(round(float(np.median(hp[sel, 2]))))
                    if 1 <= birth_o < n:
                        fill_elems.append({'mask': fe['mask'], 'area': fe['area'], 'hex': '#ffffff',
                                           'kind': 'occluder', 'birth': birth_o})

    # --- assign births & split line strokes
    min_run_nat = 2.2 / V
    short_nat = 8.5 / V
    line_elems = []
    for st in line_strokes:
        pts = st['pts'].astype(np.float32)
        if st['length'] < 1.5 / V and not st['closed']:
            continue
        if st.get('occl'):
            if len(pts) >= 2:
                line_elems.append({'pts': pts, 'width': st['width'], 'color': st['color'], 'closed': False,
                                   'length': max(st['length'], path_len(pts.tolist())), 'birth': int(st['birth'])})
            continue
        if st.get('from_prev'):
            # stroke-level birth: jitter-tolerant coverage against each earlier frame
            if st['closed'] and st['length'] * V < 8.0:
                continue
            if not st['closed'] and st['length'] * V < 1.5:
                continue
            covs = [shift_cover(pts, k) if tol_list[k] > 0 else 0.0 for k in range(n - 1)]
            bval = n
            for k, cv in enumerate(covs):
                if cv >= 0.8:
                    bval = k + 1
                    break
            else:
                j = int(np.argmax(covs)) if covs else 0
                if covs and covs[j] >= 0.5:
                    bval = j + 1
            if len(pts) < 2:
                continue
            line_elems.append({'pts': pts, 'width': st['width'], 'color': st['color'], 'closed': st['closed'],
                               'length': max(st['length'], path_len(pts.tolist())), 'birth': bval})
            continue
        if st['closed']:
            birth, covs = births_for_points(pts, return_covs=True)
            wb = closed_stroke_birth(covs)
            if wb is not None:
                birth = np.full(len(pts), wb, np.int32)
        else:
            birth = births_for_points(pts)
        if not st['closed'] and st['length'] < short_nat and len(birth) > 1:
            # short connector fragment: draw it with its latest run
            b = _merge_short_runs(birth, pts, min_run_nat)
            runs = [v for a, c, v in _runs_of(b)]
            birth = np.full(len(pts), max(runs), np.int32)
        pieces = split_by_birth(pts, birth, st['closed'], min_run_nat)
        for seg, bval, is_closed in pieces:
            if not is_closed and len(seg) < 2:
                continue
            w = st['width']
            col = st['color']
            if len(seg) == 1:
                seg = np.array([[seg[0][0] - 0.4, seg[0][1]], [seg[0][0] + 0.4, seg[0][1]]], np.float32)
            length = path_len(seg.tolist())
            if not is_closed and length * V < 1.5:
                continue
            if is_closed:
                length = max(length, st['length'])
                if length * V < 8.0:
                    continue
            line_elems.append({'pts': seg.astype(np.float32), 'width': w, 'color': col, 'closed': is_closed,
                               'length': length, 'birth': int(bval)})
    # --- assemble steps
    steps_elems = [[] for _ in range(n)]
    for e in line_elems:
        b = int(np.clip(e['birth'], 1, n))
        steps_elems[b - 1].append(('line', e))
    for e in fill_elems:
        b = int(np.clip(e['birth'], 1, n))
        steps_elems[b - 1].append(('fill', e))

    # --- merge contiguous fragments within their birth step first, so a contour
    # already complete in one step (e.g. a circle) is one stroke before any
    # fragment gets moved across steps
    merge_within_steps(steps_elems, gap_tol=3.5 / V)

    # --- move isolated short fragments to the step of the contour they continue
    reassign_short_fragments(steps_elems, gap_tol=3.5 / V, max_len=16.0 / V)

    # --- empty step fixer: split longest line from next non-empty step
    for k in range(n - 1):
        if steps_elems[k]:
            continue
        j = None
        for jj in range(k + 1, n):
            if any(kind == 'line' for kind, _ in steps_elems[jj]):
                j = jj
                break
        if j is None:
            # nothing new later: repeat the longest line from an earlier step (cleanup step)
            best = None
            for jj in range(k - 1, -1, -1):
                for kind, e in steps_elems[jj]:
                    if kind == 'line' and (best is None or e['length'] > best['length']):
                        best = e
            if best is not None:
                steps_elems[k].append(('line', dict(best)))
            continue
        cand = [(e['length'], idx) for idx, (kind, e) in enumerate(steps_elems[j]) if kind == 'line']
        cand.sort(reverse=True)
        if not cand:
            continue
        idx = cand[0][1]
        kind, e = steps_elems[j][idx]
        pts = e['pts']
        if len(pts) < 8 or e['length'] < 6:
            steps_elems[k].append(steps_elems[j].pop(idx))
            continue
        seg_len = np.hypot(np.diff(pts[:, 0]), np.diff(pts[:, 1]))
        cum = np.concatenate([[0], np.cumsum(seg_len)])
        half = cum[-1] / 2.0
        mi = int(np.searchsorted(cum, half))
        mi = max(2, min(len(pts) - 3, mi))
        p1 = pts[:mi + 1].copy()
        p2 = pts[mi:].copy()
        e1 = dict(e, pts=p1, closed=False, length=float(cum[mi]), birth=k + 1)
        e2 = dict(e, pts=p2, closed=False, length=float(cum[-1] - cum[mi]), birth=j + 1)
        steps_elems[j][idx] = ('line', e2)
        steps_elems[k].append(('line', e1))

    # --- merge contiguous line fragments within each step (again, for fragments
    # that were just moved in or split by the empty-step fixer)
    merge_within_steps(steps_elems, gap_tol=3.5 / V)

    # --- order line strokes by nearest pen travel, carrying across steps
    pen = None
    ordered_lines = []
    for k in range(n):
        lines_k = [e for kind, e in steps_elems[k] if kind == 'line']
        if lines_k:
            lines_k, pen = order_lines_nearest(lines_k, pen, close_tol=3.0 / V)
            for e in reversed(lines_k):
                if float(e['length']) * V >= 3.0:
                    pen = e['pts'][-1].astype(np.float32).copy()
                    break
        ordered_lines.append(lines_k)

    # --- build JSON strokes
    steps_json = []
    for k in range(n):
        fills = [e for kind, e in steps_elems[k] if kind == 'fill']
        lines = ordered_lines[k]
        fills.sort(key=lambda e: -e['area'])
        strokes = []
        for fe in fills:
            rings_nat = mask_to_rings(fe['mask'], eps=max(0.8, 0.35 * (512.0 / max(H, W))))
            rings_vb = [r * V + np.array([ox, oy]) for r in rings_nat]
            rings_vb = [r for r in rings_vb if len(r) >= 3]
            if rings_vb:
                strokes.append(build_fill_stroke(rings_vb, fe['hex']))
        for le in lines:
            st_out = build_line_stroke(le['pts'], le['width'], le['color'], le['closed'], V, ox, oy)
            if le.get('closed'):
                if st_out['length'] < 8.0:
                    continue
            elif st_out['length'] < 1.5:
                continue
            strokes.append(st_out)
        tip = ""
        if k < len(lesson.get("steps") or []):
            stt = lesson["steps"][k]
            title = (stt.get("title") or "").strip()
            text = (stt.get("text") or "").strip()
            tip = f"{title}: {text}" if title and text else (title or text)
        steps_json.append({"id": k + 1, "tip": tip, "strokes": strokes})

    difficulty = 1 if n <= 6 else (2 if n <= 12 else 3)
    lid = to_camel(lesson["slug"])
    out_dir = os.path.join(OUT_ROOT, cat_cfg["id"])
    os.makedirs(out_dir, exist_ok=True)
    thumb_rel = f"howtodraw/{cat_cfg['id']}/{lid}.png"
    item = {
        "id": lid,
        "name": clean_title(lesson.get("title")) or lid,
        "tags": [cat_cfg["name"]] + CAT_TAGS,
        "difficulty": difficulty,
        "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE],
        "thumbnail": thumb_rel,
        "steps": steps_json,
    }
    with open(os.path.join(out_dir, f"{lid}.json"), "w", encoding="utf-8") as f:
        json.dump(item, f, ensure_ascii=False, separators=(",", ":"))

    try:
        make_thumbnail(paths[-1], os.path.join(out_dir, f"{lid}.png"))
    except Exception as e:
        log(f"    [警告] 缩略图失败 {lid}: {e}")

    if preview:
        render_preview(item, final, V, ox, oy, os.path.join(preview_dir, f"{lid}.png"))

    return {
        "id": lid,
        "name": item["name"],
        "thumbnail": thumb_rel,
        "difficulty": difficulty,
        "stepCount": n,
    }


# ======================= rendering / preview / verify =======================

def parse_fill_rings(d):
    """Parse fill path d (M...L...Z subpaths) into list of rings in viewBox coords."""
    rings = []
    for sub in re.findall(r'M([^M]+)Z?', d):
        nums = re.findall(r'-?\d+(?:\.\d+)?', sub)
        pts = [(float(nums[i]), float(nums[i + 1])) for i in range(0, len(nums) - 1, 2)]
        if len(pts) >= 3:
            rings.append(pts)
    return rings


def render_state(item, upto, H, W, V, ox, oy):
    """Render first `upto` steps of the JSON into a native-resolution RGB canvas."""
    canvas = np.full((H, W, 3), 255, np.uint8)

    def to_nat(x, y):
        return (x - ox) / V, (y - oy) / V

    for si in range(upto):
        for st in item["steps"][si]["strokes"]:
            if st.get("type") == "fill":
                hexc = st["fill"]
                rgb = (int(hexc[1:3], 16), int(hexc[3:5], 16), int(hexc[5:7], 16))
                mask = np.zeros((H, W), np.uint8)
                for ring in parse_fill_rings(st["d"]):
                    rm = np.zeros((H, W), np.uint8)
                    pts_nat = [to_nat(x, y) for x, y in ring]
                    cv2.fillPoly(rm, [np.round(np.asarray(pts_nat)).astype(np.int32)], 255)
                    mask ^= rm
                canvas[mask > 0] = rgb
            else:
                pts_nat = np.array([to_nat(x, y) for x, y in st["points"]], np.float64)
                th = max(1, int(round(st["width"] / V)))
                cv2.polylines(canvas, [np.round(pts_nat).astype(np.int32)], bool(st.get("closed", False)),
                              (12, 12, 12), thickness=th, lineType=cv2.LINE_AA)
    return canvas


def make_thumbnail(src_path, dst_path):
    im = Image.open(src_path).convert("RGB")
    W, H = im.size
    scale = TARGET_SIZE / float(max(W, H))
    nw, nh = max(1, round(W * scale)), max(1, round(H * scale))
    im = im.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new("RGB", (TARGET_SIZE, TARGET_SIZE), (255, 255, 255))
    canvas.paste(im, ((TARGET_SIZE - nw) // 2, (TARGET_SIZE - nh) // 2))
    canvas.save(dst_path, "PNG", optimize=True)


def render_preview(item, final, V, ox, oy, out_png):
    H, W = final.shape[:2]
    canvas = render_state(item, len(item["steps"]), H, W, V, ox, oy)
    diff = float(np.abs(canvas.astype(np.int16) - final.astype(np.int16)).mean())
    side = np.concatenate([canvas, final], axis=1)
    Image.fromarray(side).save(out_png)
    return diff


def verify_all(m):
    """重读已生成的 JSON，逐课重建末步（fill + stroke）并与最终源图比对"""
    results = []
    for key, lesson in m["tutorials"].items():
        files = lesson.get("files") or []
        if not files:
            continue
        cat = lesson["cat"]
        lid = to_camel(lesson["slug"])
        jp = os.path.join(OUT_ROOT, cat, f"{lid}.json")
        if not os.path.isfile(jp):
            continue
        with open(jp, encoding="utf-8") as f:
            item = json.load(f)
        final = load_rgb(os.path.join(SRC_ROOT, files[-1]))
        H, W = final.shape[:2]
        V = TARGET_SIZE / float(max(W, H))
        ox = (TARGET_SIZE - W * V) / 2.0
        oy = (TARGET_SIZE - H * V) / 2.0
        canvas = render_state(item, len(item["steps"]), H, W, V, ox, oy)
        diff = float(np.abs(canvas.astype(np.int16) - final.astype(np.int16)).mean())
        n_fill = sum(1 for s in item["steps"] for st in s["strokes"] if st.get("type") == "fill")
        n_line = sum(1 for s in item["steps"] for st in s["strokes"] if st.get("type") != "fill")
        results.append((diff, key, len(item["steps"]), n_fill, n_line))
    results.sort(reverse=True)
    if not results:
        log("没有可校验的 JSON")
        return
    diffs = [r[0] for r in results]
    log(f"校验 {len(results)} 课: 平均误差 {sum(diffs)/len(diffs):.2f}, 最差 {diffs[0]:.2f}")
    log("最差 10 课:")
    for d, key, nst, nf, nl in results[:10]:
        log(f"  {d:6.2f}  {key}  steps={nst} fills={nf} lines={nl}")
    log("最好 3 课: " + ", ".join(f"{r[1]}({r[0]:.2f})" for r in results[-3:]))


# ======================= index =======================

def write_category_index(cat_cfg, items):
    out_dir = os.path.join(OUT_ROOT, cat_cfg["id"])
    os.makedirs(out_dir, exist_ok=True)
    idx = {
        "category": f"howtodraw/{cat_cfg['id']}",
        "name": cat_cfg["name"],
        "emoji": cat_cfg["emoji"],
        "viewBox": [0, 0, TARGET_SIZE, TARGET_SIZE],
        "count": len(items),
        "items": items,
    }
    with open(os.path.join(out_dir, "index.json"), "w", encoding="utf-8") as f:
        json.dump(idx, f, ensure_ascii=False, separators=(",", ":"))


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    if not os.path.isfile(MANIFEST):
        log(f"[错误] 找不到 manifest: {MANIFEST}，先跑 scrape_howtodraw.py")
        return
    with open(MANIFEST, encoding="utf-8") as f:
        m = json.load(f)
    cats = {c["id"]: c for c in m.get("categories") or []}

    only = None
    preview_slug = None
    limit = 0
    verify = False
    args = sys.argv[1:]
    i = 0
    while i < len(args):
        if args[i] == "--only" and i + 1 < len(args):
            only = args[i + 1]; i += 2
            continue
        if args[i] == "--preview" and i + 1 < len(args):
            preview_slug = args[i + 1]; i += 2
            continue
        if args[i] == "--limit" and i + 1 < len(args):
            limit = int(args[i + 1]); i += 2
            continue
        if args[i] == "--verify":
            verify = True
        i += 1

    if verify:
        verify_all(m)
        return

    preview = preview_slug is not None
    preview_dir = os.path.join(SCRIPTS_DIR, "_howtodraw_preview")
    if preview:
        os.makedirs(preview_dir, exist_ok=True)

    done_cats = {}
    total, skipped = 0, 0
    t0 = time.time()

    for key, lesson in m["tutorials"].items():
        if lesson.get("error") or not lesson.get("files"):
            skipped += 1
            continue
        cat_cfg = cats.get(lesson["cat"])
        if not cat_cfg:
            skipped += 1
            continue
        if only and only not in lesson["slug"]:
            continue
        if preview and preview_slug not in lesson["slug"]:
            continue
        if limit and total >= limit:
            break

        try:
            entry = convert_lesson(cat_cfg, lesson, preview, preview_dir)
        except Exception as e:
            log(f"  [失败] {key}: {e}")
            skipped += 1
            continue
        if entry is None:
            skipped += 1
            continue

        done_cats.setdefault(cat_cfg["id"], []).append(entry)
        total += 1
        if total % 10 == 0 or total == 1:
            log(f"  [{total}] {cat_cfg['id']}/{entry['id']} "
                f"{entry['stepCount']}步 {time.time()-t0:.0f}s")

    # 类别索引（全量模式下各分类重建；--only 模式只重建涉及分类，
    # 需要已有旧条目则先读旧 index 合并）
    if not preview:
        for cid, entries in done_cats.items():
            idx_path = os.path.join(OUT_ROOT, cid, "index.json")
            if only and os.path.isfile(idx_path):
                try:
                    with open(idx_path, encoding="utf-8") as f:
                        old = {it["id"]: it for it in json.load(f).get("items", [])}
                    for e in entries:
                        old[e["id"]] = e
                    entries = sorted(old.values(), key=lambda x: x["id"])
                except Exception:
                    entries = sorted(entries, key=lambda x: x["id"])
            else:
                entries = sorted(entries, key=lambda x: x["id"])
            write_category_index(cats[cid], entries)

    log(f"完成: 转换 {total}, 跳过 {skipped}, 用时 {time.time()-t0:.0f}s")
    if not preview:
        log("接着跑 python scripts/build_index.py 重建总索引")


if __name__ == "__main__":
    main()
