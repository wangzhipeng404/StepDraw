#!/usr/bin/env python3
# -*- coding: utf-8 -*-

import argparse
import base64
import json
import mimetypes
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse, unquote

IMAGE_EXTS = {
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".avif",
    ".bmp", ".ico", ".tif", ".tiff", ".apng", ".jfif"
}

MIME_EXT = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "image/avif": ".avif",
    "image/bmp": ".bmp",
    "image/x-icon": ".ico",
    "image/vnd.microsoft.icon": ".ico",
    "image/tiff": ".tiff",
    "image/apng": ".apng",
}


def get_mime(entry):
    response = entry.get("response") or {}
    content = response.get("content") or {}

    mime = (content.get("mimeType") or "").split(";")[0].strip().lower()
    if mime:
        return mime

    for h in response.get("headers") or []:
        if (h.get("name") or "").lower() == "content-type":
            return (h.get("value") or "").split(";")[0].strip().lower()

    return ""


def looks_like_image_url(url):
    path = urlparse(url).path
    ext = os.path.splitext(path)[1].lower()
    return ext in IMAGE_EXTS


def ext_for(mime, url):
    mime = (mime or "").lower()
    if mime in MIME_EXT:
        return MIME_EXT[mime]

    guessed = mimetypes.guess_extension(mime) if mime else None
    if guessed:
        return guessed

    url_ext = os.path.splitext(urlparse(url).path)[1].lower()
    if url_ext in IMAGE_EXTS:
        return url_ext

    return ".img"


def safe_filename(url, mime, index):
    path = unquote(urlparse(url).path or "")
    base = path.rsplit("/", 1)[-1] if path else ""
    base = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", base)
    base = base.strip().strip(".")

    if not base:
        base = f"image_{index:04d}"

    mime_ext = ext_for(mime, url)
    root, old_ext = os.path.splitext(base)
    old_ext_lower = old_ext.lower()

    if mime_ext:
        if not old_ext:
            base = base + mime_ext
        elif old_ext_lower not in IMAGE_EXTS:
            base = base + mime_ext
        elif old_ext_lower != mime_ext:
            base = (root or base) + mime_ext

    root, ext = os.path.splitext(base)
    base = root[:150] + ext

    return base or f"image_{index:04d}{mime_ext}"


def unique_path(out_dir, filename):
    p = out_dir / filename
    if not p.exists():
        return p

    stem = p.stem
    suffix = p.suffix
    i = 1
    while True:
        candidate = out_dir / f"{stem}_{i}{suffix}"
        if not candidate.exists():
            return candidate
        i += 1


def decode_content(content):
    text = content.get("text")
    if text is None:
        return None, "HAR 中没有 content.text，可能导出时未勾选 with content"

    encoding = (content.get("encoding") or "").lower()

    if encoding == "base64":
        try:
            return base64.b64decode(text), None
        except Exception as e:
            return None, f"base64 解码失败: {e}"

    try:
        return text.encode("utf-8"), None
    except Exception as e:
        return None, f"文本编码失败: {e}"


def find_har_files(root: Path, recursive=True):
    if root.is_file():
        return [root] if root.suffix.lower() == ".har" else []
    if not root.is_dir():
        return []
    it = root.rglob("*") if recursive else root.glob("*")
    return sorted(p for p in it if p.is_file() and p.suffix.lower() == ".har")


def process_har(har_path: Path, min_size: int, quiet: bool):
    """处理单个 HAR 文件，返回统计 dict。"""
    stats = {
        "har": har_path,
        "out_dir": har_path.with_suffix(""),
        "total": 0,
        "matched": 0,
        "saved": 0,
        "skipped_no_content": 0,
        "skipped_small": 0,
        "failed": 0,
        "error": None,
    }

    try:
        with har_path.open("r", encoding="utf-8") as f:
            har = json.load(f)
    except Exception as e:
        stats["error"] = f"读取或解析 HAR 失败: {e}"
        return stats

    entries = ((har.get("log") or {}).get("entries")) or []
    if not isinstance(entries, list):
        stats["error"] = "HAR 格式异常：log.entries 不是列表"
        return stats

    out_dir = stats["out_dir"]
    out_dir.mkdir(parents=True, exist_ok=True)

    stats["total"] = len(entries)

    for idx, entry in enumerate(entries, start=1):
        request = entry.get("request") or {}
        response = entry.get("response") or {}
        content = response.get("content") or {}
        url = request.get("url") or ""
        mime = get_mime(entry)

        if not (mime.startswith("image/") or looks_like_image_url(url)):
            continue

        stats["matched"] += 1

        data, err = decode_content(content)
        if data is None:
            stats["skipped_no_content"] += 1
            if not quiet:
                print(f"  [跳过] {url} -> {err}")
            continue

        if min_size and len(data) < min_size:
            stats["skipped_small"] += 1
            continue

        filename = safe_filename(url, mime, idx)
        dest = unique_path(out_dir, filename)

        try:
            dest.write_bytes(data)
            stats["saved"] += 1
            if not quiet:
                print(f"  [保存] {dest.name}  ({len(data)} bytes)")
        except Exception as e:
            stats["failed"] += 1
            if not quiet:
                print(f"  [失败] {url} -> {e}")

    return stats


def main():
    parser = argparse.ArgumentParser(
        description="递归搜索目录下所有 HAR 文件，并把图片提取到各自的同名目录"
    )
    parser.add_argument(
        "path",
        nargs="?",
        default=".",
        help="要搜索的目录（或单个 .har 文件），默认当前目录"
    )
    parser.add_argument(
        "--no-recursive",
        action="store_true",
        help="只搜索指定目录，不递归子目录"
    )
    parser.add_argument(
        "--min-size",
        type=int,
        default=0,
        help="只保存大于等于该字节数的图片，例如 10240 表示 10KB"
    )
    parser.add_argument(
        "-q", "--quiet",
        action="store_true",
        help="只输出汇总，不打印每张图片的保存信息"
    )
    args = parser.parse_args()

    root = Path(args.path)
    if not root.exists():
        print(f"错误：路径不存在：{root}", file=sys.stderr)
        sys.exit(1)

    har_files = find_har_files(root, recursive=not args.no_recursive)
    if not har_files:
        print(f"未找到任何 .har 文件：{root.resolve()}")
        sys.exit(0)

    print(f"找到 {len(har_files)} 个 HAR 文件，开始处理...\n")

    all_stats = []
    for har_path in har_files:
        print(f"==> {har_path}")
        stats = process_har(har_path, args.min_size, args.quiet)
        all_stats.append(stats)

        if stats["error"]:
            print(f"  [错误] {stats['error']}")
        else:
            print(
                f"  完成：匹配 {stats['matched']}，保存 {stats['saved']}，"
                f"跳过无内容 {stats['skipped_no_content']}，"
                f"跳过过小 {stats['skipped_small']}，失败 {stats['failed']}"
                f" -> {stats['out_dir']}"
            )
        print()

    total_har = len(all_stats)
    ok_har = sum(1 for s in all_stats if not s["error"])
    total_saved = sum(s["saved"] for s in all_stats)
    total_failed = sum(s["failed"] for s in all_stats)
    total_no_content = sum(s["skipped_no_content"] for s in all_stats)
    total_small = sum(s["skipped_small"] for s in all_stats)

    print("=" * 50)
    print("全部完成")
    print(f"HAR 文件总数: {total_har}")
    print(f"成功处理: {ok_har}")
    print(f"提取图片总数: {total_saved}")
    print(f"跳过无内容: {total_no_content}")
    print(f"跳过体积过小: {total_small}")
    print(f"失败: {total_failed}")

    if total_no_content:
        print(
            "\n提示：如果大量图片提示“没有 content.text”，"
            "说明导出 HAR 时未勾选 with content，请重新导出。"
        )


if __name__ == "__main__":
    main()