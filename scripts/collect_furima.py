#!/usr/bin/env python3
"""Yahoo!フリマ相場収集（MTG観測所・日次）。

対象は「いずれかの出典で現在価格が ¥10,000 以上」の版（印刷）。
検索はカード名単位（日本語名を優先）で行い、集計は版ごとに行う。

MTG のフリマ出品は他TCG・グッズのノイズが多いため、同定は
以下をすべて満たす出品だけに絞る:
  - タイトルにカード名（日/英）を含む
  - MTG の手がかり（"MTG" / マジック / セットコード / 型番）を含む
  - 除外語（他TCG名・グッズ・未開封BOX・プロキシ等）を含まない
統計（平均・中央値・出品数）を furima_stats に、中央値を
prices(source='furima') に change-only で記録する。フリマ相場は
版・言語・状態を完全には区別できないため、サイト上でも目安と
明示する（既存観測所と同方針）。

検索方式はホロカ観測所で実証済みのもの（検索結果HTML埋め込み
JSON の抽出、429 は 60/180/420 秒バックオフ）。
"""
import os
import re
import sqlite3
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("KANSOKU_DB") or os.path.join(BASE, "data", "kansoku.db")
JST = timezone(timedelta(hours=9))
TODAY = os.environ.get("KANSOKU_DATE") or datetime.now(JST).strftime("%Y-%m-%d")
UA = "Mozilla/5.0 (X11; Linux x86_64) mtg-kansoku/0.1"
SEARCH = "https://paypayfleamarket.yahoo.co.jp/search/"
BACKOFFS = [60, 180, 420]
MIN_TARGET_PRICE = 10000  # 対象カードの現在価格の下限

# 他TCG・グッズ・まとめ売り等のノイズ除外語（正規化後に照合）
EXCLUDES = [
    "デュエルマスターズ", "デュエマ", "ヴァイスシュヴァルツ", "ポケモン",
    "ポケカ", "遊戯王", "ワンピースカード", "バトスピ", "プレイマット",
    "ピンバッジ", "スリーブ", "デッキケース", "ストレイジ", "Tシャツ",
    "ポスター", "アクリル", "フィギュア", "キーホルダー", "ステッカー",
    "未開封", "カートン", "プロキシ", "オリカ", "レプリカ", "複製品",
    "まとめ売り", "引退品", "大判", "ジャンボ",
]

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from db_io import store_price  # noqa: E402


def norm(s):
    s = unicodedata.normalize("NFKC", s or "").upper()
    return re.sub(r"[\s\-‐・/、,。.]+", "", s)


EXCLUDES_N = [norm(x) for x in EXCLUDES]


def face_name(name):
    """両面カード等は表面の名前で検索・照合する。"""
    return (name or "").split("//")[0].strip()


def search(keyword, state):
    """検索1ページ目の出品 [(id, title, price)]。0件は404→[]。"""
    url = SEARCH + urllib.parse.quote(keyword)
    attempt = 0
    while True:
        req = urllib.request.Request(url, headers={
            "User-Agent": UA, "Accept-Language": "ja"})
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                h = r.read().decode("utf-8", errors="ignore")
            break
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return []
            if e.code == 429 and attempt < len(BACKOFFS):
                wait = BACKOFFS[attempt]
                attempt += 1
                state["rate_limited"] += 1
                print("furima: 429 for %r, backoff %ds (retry %d/%d)"
                      % (keyword, wait, attempt, len(BACKOFFS)),
                      file=sys.stderr, flush=True)
                time.sleep(wait)
                continue
            raise
    items = {}
    for im in re.finditer(
            r'\{"id":"(z\d+)","title":"((?:[^"\\]|\\.)*)","price":(\d+)', h):
        title = im.group(2)
        if "\\u" in title:
            title = title.encode().decode("unicode_escape", errors="ignore")
        items[im.group(1)] = (title, int(im.group(3)))
    return [(i, t, p) for i, (t, p) in items.items()]


def main():
    interval = 6.0
    if "--interval" in sys.argv:
        interval = float(sys.argv[sys.argv.index("--interval") + 1])
    conn = sqlite3.connect(DB_PATH)
    # 英語版印刷にも日本語名を引けるよう name_en → name_ja 対応表
    ja_by_en = {}
    for nen, nja in conn.execute(
            "SELECT name_en, name_ja FROM cards "
            "WHERE name_ja IS NOT NULL AND name_ja != ''"):
        ja_by_en.setdefault(nen, nja)
    targets = conn.execute(
        "SELECT c.code, c.name, c.name_en, c.name_ja, c.set_code, "
        "       c.collector_number "
        "FROM cards c WHERE EXISTS ("
        "  SELECT 1 FROM prices p WHERE p.code = c.code AND p.price >= ? "
        "  AND p.date = (SELECT MAX(p2.date) FROM prices p2 "
        "                WHERE p2.code = p.code AND p2.source = p.source "
        "                AND p2.price IS NOT NULL))"
        " ORDER BY c.code", (MIN_TARGET_PRICE,)).fetchall()
    print("furima targets:", len(targets), flush=True)
    state = {"rate_limited": 0}
    cache = {}
    stored = with_stats = 0
    for code, name, name_en, name_ja, set_code, cnum in targets:
        ja = name_ja or ja_by_en.get(name_en) or ""
        query = face_name(ja) or face_name(name_en) or face_name(name)
        if query not in cache:
            try:
                cache[query] = search(query, state)
            except Exception as e:  # noqa: BLE001
                print("furima search failed %r: %s" % (query, e),
                      file=sys.stderr, flush=True)
                cache[query] = None
            time.sleep(interval)
        items = cache[query]
        if not items:
            continue
        names_n = {norm(face_name(x)) for x in (ja, name_en, name) if x}
        names_n.discard("")
        ns, nn = norm(set_code), norm(cnum)
        prices = []
        for _id, title, price in items:
            nt = norm(title)
            if any(x in nt for x in EXCLUDES_N):
                continue
            if not any(nm in nt for nm in names_n):
                continue
            if not ("MTG" in nt or "マジック" in nt
                    or (ns and ns in nt) or (nn and nn in nt)):
                continue
            prices.append(price)
        if not prices:
            continue
        prices.sort()
        n = len(prices)
        median = prices[n // 2] if n % 2 else (prices[n // 2 - 1] + prices[n // 2]) // 2
        mean = sum(prices) // n
        conn.execute(
            "INSERT OR REPLACE INTO furima_stats VALUES (?,?,?,?,?)",
            (code, TODAY, mean, median, n))
        if store_price(conn, code, "furima", TODAY, median, None):
            stored += 1
        conn.execute("UPDATE cards SET last_seen=? WHERE code=?",
                     (TODAY, code))
        with_stats += 1
    conn.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
        (TODAY, "furima", len(targets), stored,
         "targets>=%d yen; with_stats=%d; rate_limited=%d"
         % (MIN_TARGET_PRICE, with_stats, state["rate_limited"])))
    conn.commit()
    conn.close()
    print("DONE furima targets=%d with_stats=%d stored=%d rate_limited=%d"
          % (len(targets), with_stats, stored, state["rate_limited"]),
          flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
