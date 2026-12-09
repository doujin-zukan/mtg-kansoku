#!/usr/bin/env python3
"""Scryfallバルク all_cards からMTG観測所のカードマスターを構築する。

- 対象：games に paper を含み、lang が ja / en の印刷のみ。
- finishes（nonfoil/foil/etched）ごとに1行を作る（晴れる屋の商品粒度に合わせる）。
- code = {set}-{collector_number}-{lang}-{finish} をサニタイズしたもの。
  衝突時は scryfall_id 先頭6文字を付けて回避する。
"""
import gzip
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE, "data", "kansoku.db")
BULK = os.path.join(BASE, "data", "raw", "all-cards.jsonl.gz")
JST = timezone(timedelta(hours=9))
TODAY = datetime.now(JST).strftime("%Y-%m-%d")

SCHEMA = """
CREATE TABLE IF NOT EXISTS cards (
  code TEXT PRIMARY KEY,
  scryfall_id TEXT NOT NULL,
  oracle_id TEXT,
  name TEXT NOT NULL,
  name_en TEXT,
  name_ja TEXT,
  set_code TEXT NOT NULL,
  set_name TEXT,
  collector_number TEXT NOT NULL,
  lang TEXT NOT NULL,
  rarity TEXT,
  finish TEXT NOT NULL,
  foil INTEGER NOT NULL DEFAULT 0,
  image_url TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cards_set_num ON cards(set_code, collector_number);
CREATE INDEX IF NOT EXISTS idx_cards_name_en ON cards(name_en);
CREATE TABLE IF NOT EXISTS prices (
  code TEXT NOT NULL,
  source TEXT NOT NULL,
  date TEXT NOT NULL,
  price INTEGER,
  stock INTEGER,
  PRIMARY KEY (code, source, date)
);
CREATE TABLE IF NOT EXISTS furima_stats (
  code TEXT NOT NULL,
  date TEXT NOT NULL,
  mean INTEGER,
  median INTEGER,
  count INTEGER NOT NULL,
  PRIMARY KEY (code, date)
);
CREATE TABLE IF NOT EXISTS runs (
  date TEXT NOT NULL,
  source TEXT NOT NULL,
  fetched INTEGER NOT NULL,
  stored INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (date, source)
);
"""


def sanitize(s):
    s = s.lower()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    return s.strip("-")


def image_url(card):
    iu = card.get("image_uris")
    if iu and iu.get("normal"):
        return iu["normal"]
    faces = card.get("card_faces") or []
    for f in faces:
        iu = f.get("image_uris")
        if iu and iu.get("normal"):
            return iu["normal"]
    return None


def main():
    if not os.path.exists(BULK):
        print("bulk file not found:", BULK, file=sys.stderr)
        return 1
    conn = sqlite3.connect(DB_PATH)
    conn.executescript(SCHEMA)
    conn.execute("DELETE FROM cards")
    rows = []
    seen_codes = {}
    n_lines = n_paper = n_target = 0
    with gzip.open(BULK, "rt", encoding="utf-8") as f:
        for line in f:
            n_lines += 1
            try:
                c = json.loads(line)
            except json.JSONDecodeError:
                continue
            games = c.get("games") or []
            if "paper" not in games:
                continue
            n_paper += 1
            lang = c.get("lang")
            if lang not in ("ja", "en"):
                continue
            finishes = c.get("finishes") or ["nonfoil"]
            name_en = c.get("name") or ""
            name_ja = c.get("printed_name") or ""
            if not name_ja:
                # 両面カード等は printed_name がトップレベルに無く
                # card_faces 側にだけある。表面の printed_name を使う。
                faces = c.get("card_faces") or []
                if faces:
                    name_ja = faces[0].get("printed_name") or ""
            name = name_ja if (lang == "ja" and name_ja) else name_en
            img = image_url(c)
            for finish in finishes:
                code = sanitize("%s-%s-%s-%s" % (
                    c.get("set", ""), c.get("collector_number", ""), lang, finish))
                if code in seen_codes and seen_codes[code] != c["id"]:
                    code = code + "-" + c["id"][:6]
                seen_codes[code] = c["id"]
                rows.append((
                    code, c["id"], c.get("oracle_id"), name, name_en, name_ja,
                    c.get("set", ""), c.get("set_name"), c.get("collector_number", ""),
                    lang, c.get("rarity"), finish,
                    1 if finish in ("foil", "etched") else 0,
                    img, TODAY, TODAY,
                ))
                n_target += 1
            if len(rows) >= 5000:
                conn.executemany(
                    "INSERT OR REPLACE INTO cards VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    rows)
                rows = []
            if n_lines % 200000 == 0:
                print("lines=%d paper=%d rows=%d" % (n_lines, n_paper, n_target),
                      flush=True)
    if rows:
        conn.executemany(
            "INSERT OR REPLACE INTO cards VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            rows)
    conn.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
        (TODAY, "scryfall_master", n_paper, n_target,
         "all_cards bulk; paper only; lang ja/en; finishes expanded"))
    conn.commit()
    total = conn.execute("SELECT COUNT(*) FROM cards").fetchone()[0]
    ja = conn.execute("SELECT COUNT(*) FROM cards WHERE lang='ja'").fetchone()[0]
    en = conn.execute("SELECT COUNT(*) FROM cards WHERE lang='en'").fetchone()[0]
    conn.close()
    print("DONE lines=%d paper_prints=%d master_rows=%d (ja=%d en=%d)"
          % (n_lines, n_paper, total, ja, en))
    return 0


if __name__ == "__main__":
    sys.exit(main())
