#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
爬取 howtodraw.ai 全部教程的步骤文字与步骤图。

- 列表: /sitemap.xml（50 篇 /how-to-draw-<slug>）
- 分类: 首页内嵌 RSC 数据里的 family 字段（动物/人物与五官/...）
- 详情: 解析页面 <li id="step-N"> 的标题、描述、Tip 文案与 PNG 图片
- 步骤图下载到 scripts/howtodraw_src/img/<cat>/<slug>/step_XX.png
- 元数据写入 scripts/howtodraw_src/manifest.json（可断点续爬）

用法:
    python scrape_howtodraw.py --list-only   # 只枚举 sitemap + 首页分类
    python scrape_howtodraw.py               # 枚举 + 详情 + 图片下载
    python scrape_howtodraw.py --details     # 只补详情/图片（跳过枚举缓存）
"""

import gzip
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = "https://www.howtodraw.ai"
SRC_ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "howtodraw_src")
MANIFEST = os.path.join(SRC_ROOT, "manifest.json")
IMG_ROOT = os.path.join(SRC_ROOT, "img")

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) StepDrawImporter/1.0"
PAGE_DELAY = 0.35
IMG_DELAY = 0.08
RETRIES = 3

# 官网首页 family（中文） -> 输出目录 id
FAMILIES = [
    {"id": "animals",   "family": "动物",       "name": "动物",       "emoji": "🐾"},
    {"id": "people",    "family": "人物与五官", "name": "人物与五官", "emoji": "🧑"},
    {"id": "holidays",  "family": "节日季节",   "name": "节日季节",   "emoji": "🎄"},
    {"id": "plants",    "family": "植物花卉",   "name": "植物花卉",   "emoji": "🌸"},
    {"id": "fantasy",   "family": "奇幻神话",   "name": "奇幻神话",   "emoji": "🐉"},
    {"id": "transport", "family": "交通建筑",   "name": "交通建筑",   "emoji": "🚗"},
    {"id": "symbols",   "family": "物品符号",   "name": "物品符号",   "emoji": "🔣"},
    {"id": "nature",    "family": "自然风景",   "name": "自然风景",   "emoji": "⛰️"},
    {"id": "food",      "family": "食物饮品",   "name": "食物饮品",   "emoji": "🍰"},
    {"id": "anime",     "family": "二次元动漫", "name": "二次元动漫", "emoji": "🎌"},
    {"id": "sports",    "family": "运动器材",   "name": "运动器材",   "emoji": "🏀"},
    {"id": "misc",      "family": "其他",       "name": "其他",       "emoji": "📦"},
]
FAMILY_TO_CAT = {f["family"]: f["id"] for f in FAMILIES}

SITEMAP_LOC_RE = re.compile(
    r"<loc>https://www\.howtodraw\.ai(/how-to-draw-[^<]+)</loc>")
HOME_ITEM_RE = re.compile(
    r'\\"slug\\":\\"(how-to-draw-[a-z0-9-]+)\\",'
    r'\\"title\\":\\"([^"\\]+)\\",'
    r'\\"family\\":\\"([^"\\]+)\\"'
)
STEP_RE = re.compile(
    r'<li id="step-(\d+)"(.*?)(?=<li id="step-\d+"|</ol>)', re.S)


def log(*args):
    print(*args, flush=True)


def fetch(url, binary=False, retries=RETRIES):
    last_err = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA,
                "Accept-Encoding": "gzip",
                "Accept": "*/*",
            })
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = resp.read()
                if resp.headers.get("Content-Encoding") == "gzip":
                    data = gzip.decompress(data)
                return data if binary else data.decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                raise RuntimeError(f"404 {url}")
            last_err = e
            time.sleep(1.2 * (attempt + 1))
        except Exception as e:
            last_err = e
            time.sleep(1.2 * (attempt + 1))
    raise RuntimeError(f"fetch 失败 {url}: {last_err}")


def load_manifest():
    if os.path.isfile(MANIFEST):
        with open(MANIFEST, encoding="utf-8") as f:
            return json.load(f)
    return {
        "source": BASE,
        "categories": [{k: f[k] for k in ("id", "name", "emoji")} for f in FAMILIES],
        "tutorials": {},
        "listing_done": False,
    }


def save_manifest(m):
    os.makedirs(SRC_ROOT, exist_ok=True)
    tmp = MANIFEST + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(m, f, ensure_ascii=False, indent=1)
    # Windows 下若有其他进程正在读旧文件，replace 会短暂报 WinError 5，退避重试
    for attempt in range(10):
        try:
            os.replace(tmp, MANIFEST)
            return
        except PermissionError:
            time.sleep(0.3 * (attempt + 1))
    os.replace(tmp, MANIFEST)


def strip_tags(s):
    return html.unescape(re.sub(r"<[^>]+>", "", s or "")).strip()


def enumerate_listings(m):
    """sitemap 枚举教程 + 首页提取官方 family 分类"""
    raw_home = fetch(BASE + "/")
    family_of = {}
    for slug, _title, family in HOME_ITEM_RE.findall(raw_home):
        family_of[slug] = family
    raw_sitemap = fetch(BASE + "/sitemap.xml")
    slugs = SITEMAP_LOC_RE.findall(raw_sitemap)
    log(f"sitemap: {len(slugs)} 篇, 首页分类: {len(family_of)} 篇")

    tutorials = m["tutorials"]
    total_new = 0
    for path in slugs:
        short = path[len("/how-to-draw-"):]
        family = family_of.get(path[1:], "其他")
        cat = FAMILY_TO_CAT.get(family, "misc")
        key = f"{cat}/{short}"
        if key in tutorials:
            continue
        tutorials[key] = {
            "cat": cat,
            "family": family,
            "slug": short,
            "path": path,
            "url": BASE + path,
            "title": "",
            "steps": [],
        }
        total_new += 1
    m["listing_done"] = True
    save_manifest(m)
    log(f"列表枚举完成，新增 {total_new}，总计 {len(tutorials)}")


def parse_tutorial(raw):
    title = ""
    mm = re.search(r"<h1[^>]*>(.*?)</h1>", raw, re.S)
    if mm:
        title = strip_tags(mm.group(1))
    desc = ""
    mm = re.search(r'<meta name="description" content="([^"]*)"', raw)
    if mm:
        desc = html.unescape(mm.group(1)).strip()
    intro = ""
    mm = re.search(r"<h1[^>]*>.*?</h1>\s*<p[^>]*>(.*?)</p>", raw, re.S)
    if mm:
        intro = strip_tags(mm.group(1))
    tags = []
    mm = re.search(r'<ul[^>]*aria-label="Tutorial details"[^>]*>(.*?)</ul>', raw, re.S)
    if mm:
        tags = [strip_tags(x) for x in re.findall(r"<li[^>]*>(.*?)</li>", mm.group(1), re.S)]

    steps = []
    for sm in STEP_RE.finditer(raw):
        num = int(sm.group(1))
        block = sm.group(2)
        hm = re.search(r"<h3[^>]*>(.*?)</h3>", block, re.S)
        im = re.search(r'<img[^>]*src="([^"]+)"', block)
        ps = [strip_tags(p) for p in re.findall(r"<p[^>]*>(.*?)</p>", block, re.S)]
        text = ps[0] if ps else ""
        tip = ""
        if len(ps) > 1:
            tip = re.sub(r"^Tip:\s*", "", ps[1]).strip()
        steps.append({
            "num": num,
            "title": strip_tags(hm.group(1)) if hm else "",
            "text": text,
            "tip": tip,
            "image": im.group(1) if im else "",
        })
    steps.sort(key=lambda s: s["num"])
    return title, desc, intro, tags, steps


def download_steps(tutorial, steps):
    cat, slug = tutorial["cat"], tutorial["slug"]
    local_dir = os.path.join(IMG_ROOT, cat, slug)
    os.makedirs(local_dir, exist_ok=True)
    files = []
    for i, st in enumerate(steps, 1):
        img_url = st["image"]
        if img_url.startswith("/"):
            img_url = BASE + img_url
        ext = os.path.splitext(urllib.parse.urlparse(img_url).path)[1] or ".png"
        fn = f"step_{i:02d}{ext}"
        path = os.path.join(local_dir, fn)
        rel = os.path.relpath(path, SRC_ROOT).replace("\\", "/")
        if not os.path.isfile(path) or os.path.getsize(path) < 200:
            data = fetch(img_url, binary=True)
            with open(path, "wb") as f:
                f.write(data)
            time.sleep(IMG_DELAY)
        files.append(rel)
    return files


def process_tutorial(tutorial):
    try:
        raw = fetch(tutorial["url"])
        title, desc, intro, tags, steps = parse_tutorial(raw)
        if not steps:
            return {"done": True, "error": "no-steps"}
        files = download_steps(tutorial, steps)
        return {
            "title": title or tutorial["slug"],
            "description": desc,
            "intro": intro,
            "tags": tags,
            "steps": steps,
            "files": files,
            "done": True,
        }
    except Exception as e:
        return {"error": str(e)}


def fetch_details(m, workers=5):
    from concurrent.futures import ThreadPoolExecutor, as_completed
    tutorials = m["tutorials"]
    todo = [k for k, v in tutorials.items() if not v.get("done")]
    log(f"待抓详情/图片: {len(todo)} (并发 {workers})")
    if not todo:
        return
    done_n = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(process_tutorial, tutorials[k]): k for k in todo}
        for fut in as_completed(futs):
            key = futs[fut]
            tutorial = tutorials[key]
            done_n += 1
            try:
                res = fut.result()
            except Exception as e:
                res = {"error": str(e)}
            if "error" in res:
                tutorial["error"] = res["error"]
                tutorial.update({k: v for k, v in res.items() if k in ("done",)})
                log(f"  [{done_n}/{len(todo)}] {key}: 失败 {res['error']}")
            else:
                tutorial.pop("error", None)
                tutorial.update(res)
                log(f"  [{done_n}/{len(todo)}] {key}: {tutorial['title']} "
                    f"({len(res['steps'])} 步)")
            save_manifest(m)


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    os.makedirs(SRC_ROOT, exist_ok=True)
    m = load_manifest()
    workers = 5
    args = sys.argv[1:]
    for i, a in enumerate(args):
        if a == "--workers" and i + 1 < len(args):
            workers = max(1, int(args[i + 1]))
    if "--list-only" in sys.argv:
        enumerate_listings(m)
        return
    if "--details" not in sys.argv and not m.get("listing_done"):
        enumerate_listings(m)
    fetch_details(m, workers)
    done = sum(1 for v in m["tutorials"].values() if v.get("done") and v.get("files"))
    steps = sum(len(v.get("files", [])) for v in m["tutorials"].values())
    log(f"完成: {done}/{len(m['tutorials'])} 篇, {steps} 张步骤图 -> {MANIFEST}")


if __name__ == "__main__":
    main()
