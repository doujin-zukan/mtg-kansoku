#!/usr/bin/env python3
"""Scryfall カード画像の自前配信化。

公開カード（価格が付いたカード）の画像を Scryfall から取得し、
assets/card-img/<slug>.jpg.b64 として保存する（他観測所と同方式。
生成器が .b64 を .jpg に戻して dist へ配置する）。

Scryfall の画像ポリシー（Fan Content Policy）に従い、取得した
バイト列を無加工で保存する（リサイズ・再エンコード・トリミング
は一切しない）。

再開可能: data/selfhost_checked.txt に処理済み code を追記して
いくため、中断しても続きから再開できる（シャドバ観測所の
「チェック済みリストがリポジトリに入らず毎回フルスイープ」
事故の再発防止として、このファイルはリポジトリ管理下に置く）。

使い方:
  fetch_images.py [--db data/kansoku_public.db] [--all-public]
  既定は価格が付いたカードのみ。--all-public で公開DBの全カード。
"""
import base64
import os
import re
import sqlite3
import sys
import time
import urllib.request
import urllib.error

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_DIR = os.path.join(BASE, "assets", "card-img")
CHECKED_PATH = os.path.join(BASE, "data", "selfhost_checked.txt")
UA = {"User-Agent": "mtg-kansoku/0.1 (price observatory; contact via site)",
      "Accept": "image/jpeg"}


def slug(code):
    s = code.lower().replace("+", "plus").replace("★", "star")
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s


def fetch_bytes(url, retries=3):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(2 * (i + 1))
    raise last


def load_checked():
    if os.path.exists(CHECKED_PATH):
        with open(CHECKED_PATH, encoding="utf-8") as f:
            return set(x.strip() for x in f if x.strip())
    return set()


def main():
    # 既定DB: 環境変数 KANSOKU_DB → data/kansoku.db（Actions 上は
    # 復元された公開DB）→ ローカルの data/kansoku_public.db
    db_path = os.environ.get("KANSOKU_DB")
    if not db_path:
        cand = os.path.join(BASE, "data", "kansoku.db")
        db_path = cand if os.path.exists(cand) else os.path.join(
            BASE, "data", "kansoku_public.db")
    all_public = "--all-public" in sys.argv
    args = sys.argv[1:]
    if "--db" in args:
        db_path = args[args.index("--db") + 1]
        if not os.path.isabs(db_path):
            db_path = os.path.join(BASE, db_path)
    conn = sqlite3.connect("file:%s?mode=ro" % db_path, uri=True)
    if all_public:
        rows = conn.execute(
            "SELECT code, image_url FROM cards "
            "WHERE image_url IS NOT NULL").fetchall()
    else:
        rows = conn.execute(
            "SELECT code, image_url FROM cards "
            "WHERE image_url IS NOT NULL AND code IN "
            "(SELECT code FROM prices)").fetchall()
    conn.close()
    print("targets: %d" % len(rows), flush=True)

    # slug 衝突チェック（ページURL・ファイル名が同名になる事故防止）
    seen = {}
    collisions = []
    for code, _ in rows:
        s = slug(code)
        if s in seen and seen[s] != code:
            collisions.append((s, seen[s], code))
        seen[s] = code
    if collisions:
        print("SLUG COLLISIONS: %s" % collisions[:10], flush=True)
        return 1

    os.makedirs(IMG_DIR, exist_ok=True)
    os.makedirs(os.path.dirname(CHECKED_PATH), exist_ok=True)
    checked = load_checked()
    done = skipped = failed = 0
    total_bytes = 0
    checked_f = open(CHECKED_PATH, "a", encoding="utf-8")
    for code, url in rows:
        path = os.path.join(IMG_DIR, slug(code) + ".jpg.b64")
        if code in checked and os.path.exists(path):
            skipped += 1
            continue
        try:
            data = fetch_bytes(url)
        except Exception as e:  # noqa: BLE001
            print("FAILED %s: %s" % (code, e), flush=True)
            failed += 1
            continue
        if len(data) < 1000 or not data[:2] == b"\xff\xd8":
            print("FAILED %s: not a JPEG (%d bytes)" % (code, len(data)),
                  flush=True)
            failed += 1
            continue
        with open(path, "w", encoding="utf-8") as f:
            f.write(base64.b64encode(data).decode("ascii"))
        total_bytes += len(data)
        if code not in checked:
            checked_f.write(code + "\n")
            checked_f.flush()
            checked.add(code)
        done += 1
        if done % 200 == 0:
            print("progress: done=%d skipped=%d failed=%d (%.0f MB)"
                  % (done, skipped, failed, total_bytes / 1e6), flush=True)
        time.sleep(0.12)
    checked_f.close()
    print("DONE fetched=%d skipped=%d failed=%d total=%.1f MB"
          % (done, skipped, failed, total_bytes / 1e6), flush=True)
    return 0 if failed == 0 else 2


if __name__ == "__main__":
    sys.exit(main())
