#!/usr/bin/env python3
"""カードラボ（c-labo-online.jp）MTG販売価格の収集。

MTG親カテゴリ 3352 を全ページ巡回し、商品名の型番（SET-番号）で
Scryfall マスターへ対応付ける。source = 'clabo'、価格は税込、在庫数も記録。
対象は晴れる屋で収集したセットと揃えるため、型番のセットコードが
TARGET_SET_CODES に含まれる商品だけを記録する（巡回自体は全MTG商品）。
再開可能：data/raw/clabo_progress.json に完了ページを記録。
"""
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("KANSOKU_DB") or os.path.join(BASE, "data", "kansoku.db")
PROGRESS = os.path.join(BASE, "data", "raw", "clabo_progress.json")
JST = timezone(timedelta(hours=9))
TODAY = os.environ.get("KANSOKU_DATE") or datetime.now(JST).strftime("%Y-%m-%d")
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) mtg-kansoku/0.1"}

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from match_util import norm_num, build_setnum_index, name_matches  # noqa: E402
from db_io import store_price  # noqa: E402

# 晴れる屋で収集するセットに対応する Scryfall セットコード（巡回後に実測で補正する）
TARGET_SET_CODES = set()  # 空 = 全セット対象（フェーズ1は親カテゴリ全件から型番で拾う）

BLOCK_RE = re.compile(r'<span class="goods_name"[^>]*>(.*?)</span>', re.S)
PRICE_RE = re.compile(r'class="figure">([\d,]+)')
STOCK_RE = re.compile(r'在庫数\s*([\d,]+)\s*枚')
CODE_RE = re.compile(r'([A-Za-z0-9]{2,6})-(\d{1,4}[A-Za-z★]?)')


def fetch(url):
    req = urllib.request.Request(url, headers=UA)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, r.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, ""
    except Exception as e:
        print("fetch error:", url, e, flush=True)
        return 0, ""


def parse_goods(html):
    """ページ内の商品を (名前, 価格, 在庫) のリストで返す。
    goods_name の出現順に、後続テキストから価格・在庫を対応させる。"""
    out = []
    names = [(m.start(), re.sub(r"<[^>]+>", "", m.group(1)).strip())
             for m in BLOCK_RE.finditer(html)]
    for i, (pos, name) in enumerate(names):
        end = names[i + 1][0] if i + 1 < len(names) else pos + 6000
        seg = html[pos:end]
        mp = PRICE_RE.search(seg)
        price = int(mp.group(1).replace(",", "")) if mp else None
        ms = STOCK_RE.search(seg)
        if ms:
            stock = int(ms.group(1).replace(",", ""))
        elif "在庫なし" in seg or "在庫切れ" in seg:
            stock = 0
        else:
            stock = None
        out.append((name, price, stock))
    return out


def load_progress():
    if os.path.exists(PROGRESS):
        with open(PROGRESS, encoding="utf-8") as f:
            p = json.load(f)
            p.setdefault("signatures", [])
            return p
    return {"done_pages": [], "fetched": 0, "stored": 0, "unmatched": 0,
            "signatures": []}


def save_progress(p):
    os.makedirs(os.path.dirname(PROGRESS), exist_ok=True)
    tmp = PROGRESS + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(p, f, ensure_ascii=False)
    os.replace(tmp, PROGRESS)


PROD_RE = re.compile(r"【MtG】(.+?)【([A-Z])】\s*"
                     r"([A-Za-z0-9]{2,6})-(\d{1,4}[A-Za-z★]?)", re.S)


def parse_product(raw_name):
    """商品名を分解する。形式: 【MtG】<名前>【R】SET-0000[FOIL] 等。
    戻り値: (カード名, マーカー, set_code, num_norm, finish) または None。
    マーカー T=トークン / H=ストーリーカード（いずれも本編セットと
    番号が重なる別商品）。名前先頭の [日本画] 等の仕様タグは除く。"""
    m = PROD_RE.search(raw_name)
    if not m:
        return None
    pname = re.sub(r"^(\[[^\]]*\]\s*)+", "", m.group(1)).strip()
    finish = "foil" if ("Foil" in raw_name or "FOIL" in raw_name) \
        else "nonfoil"
    return pname, m.group(2), m.group(3).lower(), \
        norm_num(m.group(4)), finish


def match_code(idx, cards, set_code, num_norm, pname, finish):
    """(set, num, lang, finish) の厳密照合＋名前検証。

    - finish は商品表記どおり厳密に（foil商品を nonfoil カードへ
      落とすような代替照合はしない。過去に SOA 日本画 Foil の価格が
      nonfoil 版へ上書きされる事故があった）。
    - 言語は ja が原則。ja 候補が存在するのに名前が一致しない場合は
      別商品（トークン等）とみなし不採用。ja 候補が無い場合だけ、
      名前が一致する en 候補を許可する。
    - MAR はリスキン（印刷名が Scryfall 名と異なるのが仕様）のため
      名前検証を免除し番号で照合する。"""
    for lang in ("ja", "en"):
        code = idx.get((set_code, num_norm, lang, finish))
        if not code:
            continue
        if set_code == "mar":
            return code
        c = cards.get(code)
        if c and name_matches(pname, c[1], c[2]):
            return code
        if lang == "ja":
            return None
    return None


def main():
    conn = sqlite3.connect(DB_PATH)
    idx = build_setnum_index(conn)
    cards = {r[0]: r for r in conn.execute(
        "SELECT code, name_en, name_ja FROM cards")}
    print("setnum index entries:", len(idx), flush=True)
    if "--fresh" in sys.argv and os.path.exists(PROGRESS):
        # 日次実行用: 前回クロールの進捗を引き継がず全ページ再取得
        os.remove(PROGRESS)
    prog = load_progress()
    done = set(prog["done_pages"])
    seen_sigs = set(prog.get("signatures", []))
    total_fetched = prog["fetched"]
    total_stored = prog["stored"]
    total_unmatched = prog["unmatched"]
    total_token = 0
    seen_products = {}

    page = 1
    while page <= 80:
        if page in done:
            page += 1
            continue
        url = ("https://www.c-labo-online.jp/product-list/3352/0/normal"
               "?num=120&page=%d" % page)
        status, html = fetch(url)
        if status != 200:
            print("clabo page %d: HTTP %d stop" % (page, status), flush=True)
            break
        goods = parse_goods(html)
        if not goods:
            print("clabo page %d: no goods -> end" % page, flush=True)
            break
        # Loop guard: c-labo returns identical content for pages beyond
        # the real end (~page 20). Stop when a page signature repeats.
        import hashlib
        sig = hashlib.md5(
            "|".join(g[0] for g in goods).encode("utf-8")).hexdigest()
        if sig in seen_sigs:
            print("clabo page %d: repeated page signature -> end" % page,
                  flush=True)
            break
        seen_sigs.add(sig)
        stored_here = 0
        for name, price, stock in goods:
            if price is None:
                continue
            total_fetched += 1
            pp = parse_product(name)
            if not pp:
                total_unmatched += 1
                continue
            pname, marker, set_code, num_norm, finish = pp
            if marker in ("T", "H"):
                # トークン/ストーリーカードは本編セットと番号が重なる
                # 別商品（例: HOB-0015 はトークン側が「進行中の出来事」、
                # 本編は「煌びやかなる豪奢」）。番号だけの照合で本編
                # カードへ価格が上書きされる事故があったため対象外。
                total_token += 1
                continue
            if TARGET_SET_CODES and set_code not in TARGET_SET_CODES:
                continue
            code = match_code(idx, cards, set_code, num_norm, pname, finish)
            if code:
                prev = seen_products.get(code)
                if prev is not None and prev != name:
                    print("clabo collision: %s <- %r (kept %r)"
                          % (code, name, prev), flush=True)
                    total_unmatched += 1
                    continue
                seen_products[code] = name
                if store_price(conn, code, "clabo", TODAY, price, stock):
                    stored_here += 1
                    total_stored += 1
                conn.execute(
                    "UPDATE cards SET last_seen=? WHERE code=?", (TODAY, code))
            else:
                total_unmatched += 1
        conn.commit()
        done.add(page)
        save_progress({"done_pages": sorted(done), "fetched": total_fetched,
                       "stored": total_stored, "unmatched": total_unmatched,
                       "signatures": sorted(seen_sigs)})
        print("clabo page %d: goods=%d stored=%d (total stored=%d unmatched=%d)"
              % (page, len(goods), stored_here, total_stored, total_unmatched),
              flush=True)
        page += 1
        time.sleep(1.2)

    conn.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
        (TODAY, "clabo", total_fetched, total_stored,
         "category 3352 all pages; unmatched=%d token_skipped=%d"
         % (total_unmatched, total_token)))
    conn.commit()
    conn.close()
    print("DONE clabo fetched=%d stored=%d unmatched=%d token_skipped=%d"
          % (total_fetched, total_stored, total_unmatched, total_token),
          flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
