#!/usr/bin/env python3
"""Hareruya (hareruyamtg.com) purchase price collector.

Set-unit search cardset + purchaseFlg=1 (60 items/page); parse item name
strings, match to the Scryfall master, record into prices. source='hareruya'.
Resumable via data/raw/hareruya_progress.json.
"""
import html as html_lib
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request
import urllib.error
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("KANSOKU_DB") or os.path.join(BASE, "data", "kansoku.db")
PROGRESS = os.path.join(BASE, "data", "raw", "hareruya_progress.json")
JST = timezone(timedelta(hours=9))
TODAY = os.environ.get("KANSOKU_DATE") or datetime.now(JST).strftime("%Y-%m-%d")
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) mtg-kansoku/0.1"}

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from match_util import norm_num, norm_name, name_keys, build_name_index  # noqa: E402
from db_io import store_price  # noqa: E402

TARGET_SETS = [
    (438, "noctis"),
    (432, "star trek"),
    (430, "reality fracture"),
    (426, "the hobbit"),
    (423, "marvel super heroes"),
    (418, "secrets of strixhaven"),
    (421, "strixhaven mystical archive"),
    (410, "lorwyn eclipsed"),
    (404, "avatar the last airbender"),
    (400, "marvel spider-man"),
    (399, "edge of eternities"),
    (392, "final fantasy"),
    (368, "modern horizons 3"),
    (188, "ravnica allegiance"),
    (25, "urzas saga"),
    (10, "fourth edition"),
]

ITEM_RE = re.compile(r'<li class="itemList[^"]*">(.*?)</li>', re.S)
NAME_RE = re.compile(r'class="itemName"[^>]*>([^<]+)<')
PRICE_RE = re.compile(r'itemDetail__price">[^<]*?([\d,]+)')
BRACKET_RE = re.compile("【([^】]+)】")
LANG_RE = re.compile("【(JP|EN)】")
NUM_RE = re.compile(r"\(([^)]+)\)")
MARKER_RE = re.compile("■([^■]+)■")
CNAME_RE = re.compile("《([^》]+)》")
SET_RE = re.compile(r"\[([A-Za-z0-9]+)\]")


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


def parse_item_name(raw):
    s = raw.strip()
    lang = None
    m = LANG_RE.match(s)
    if m:
        lang = {"JP": "ja", "EN": "en"}[m.group(1)]
    finish = "nonfoil"
    for b in BRACKET_RE.findall(s):
        if "エッチング" in b:
            finish = "etched"
        elif "Foil" in b and finish == "nonfoil":
            finish = "foil"
    mnum = NUM_RE.search(s)
    num = mnum.group(1) if mnum else ""
    markers = MARKER_RE.findall(s)
    mname = CNAME_RE.search(s)
    name_ja = name_en = ""
    if mname:
        parts = mname.group(1).split("/")
        if len(parts) >= 2:
            name_ja, name_en = parts[0].strip(), parts[1].strip()
        else:
            name_en = parts[0].strip()
    mset = SET_RE.search(s)
    set_code = mset.group(1).lower() if mset else ""
    return {
        "lang": lang, "finish": finish, "num": num, "markers": markers,
        "name_ja": name_ja, "name_en": name_en, "set_code": set_code,
        "raw": s,
    }


def candidate_nums(parsed):
    base = norm_num(parsed["num"])
    nums = []
    if any("プレリリース" in mk for mk in parsed["markers"]):
        nums.append(base + "s")
    nums.append(base)
    return nums


def load_progress():
    if os.path.exists(PROGRESS):
        with open(PROGRESS, encoding="utf-8") as f:
            return json.load(f)
    return {"done_pages": [], "stats": {}}


def save_progress(p):
    os.makedirs(os.path.dirname(PROGRESS), exist_ok=True)
    tmp = PROGRESS + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(p, f, ensure_ascii=False)
    os.replace(tmp, PROGRESS)


def main():
    conn = sqlite3.connect(DB_PATH)
    idx = build_name_index(conn)
    print("name index entries:", len(idx), flush=True)
    # Set-scoped name index: (set_code, name_key, num, lang, finish) -> code.
    # 商品名に [SET] タグがある場合はこちらを優先し、他セットの
    # 同名・同番号カードへの誤対応を防ぐ。曖昧なキーは落とす。
    setidx = {}
    _samb = set()
    for code, sset, nen, nja, num, lang, finish in conn.execute(
            "SELECT code, set_code, name_en, name_ja, collector_number, "
            "lang, finish FROM cards"):
        for nm in (nen, nja):
            for k in name_keys(nm):
                key = (sset.lower(), k, norm_num(num), lang, finish)
                if key in _samb:
                    continue
                if key in setidx and setidx[key] != code:
                    del setidx[key]
                    _samb.add(key)
                else:
                    setidx[key] = code
    print("set-scoped name index entries:", len(setidx), flush=True)
    # Fallback index for old sets whose item names carry no collector
    # number: (set_code, name_key, lang, finish) -> code, unambiguous only.
    setname_idx = {}
    _amb = set()
    for code, sset, nen, nja, lang, finish in conn.execute(
            "SELECT code, set_code, name_en, name_ja, lang, finish "
            "FROM cards"):
        for nm in (nen, nja):
            for k in name_keys(nm):
                key = (sset.lower(), k, lang, finish)
                if key in _amb:
                    continue
                if key in setname_idx and setname_idx[key] != code:
                    del setname_idx[key]
                    _amb.add(key)
                else:
                    setname_idx[key] = code
    print("setname fallback entries:", len(setname_idx), flush=True)
    if "--fresh" in sys.argv and os.path.exists(PROGRESS):
        # 日次実行用: 前回クロールの進捗を引き継がず全ページ再取得
        os.remove(PROGRESS)
    prog = load_progress()
    done = set(prog["done_pages"])
    stats = prog["stats"]
    total_fetched = total_stored = total_unmatched = 0
    total_variant_skip = 0

    for cardset, set_label in TARGET_SETS:
        page = 1
        while True:
            key = "%d:%d" % (cardset, page)
            if key in done:
                page += 1
                continue
            url = ("https://www.hareruyamtg.com/ja/purchase/search"
                   "?cardset=%d&purchaseFlg=1&page=%d" % (cardset, page))
            status, html = fetch(url)
            for _retry in range(3):
                if status == 200 or status == 404:
                    break
                print("cardset %d page %d: HTTP %d, retry %d"
                      % (cardset, page, status, _retry + 1), flush=True)
                time.sleep(5 * (_retry + 1))
                status, html = fetch(url)
            if status == 404:
                print("cardset %d (%s): 404 -> no purchase list"
                      % (cardset, set_label), flush=True)
                done.add(key)
                save_progress({"done_pages": sorted(done), "stats": stats})
                break
            if status != 200:
                print("cardset %d page %d: HTTP %d, stop this set"
                      % (cardset, page, status), flush=True)
                break
            items = ITEM_RE.findall(html)
            if not items:
                break
            stored_here = 0
            for it in items:
                mn = NAME_RE.search(it)
                mp = PRICE_RE.search(it)
                if not mn or not mp:
                    continue
                parsed = parse_item_name(html_lib.unescape(mn.group(1)))
                price = int(mp.group(1).replace(",", ""))
                total_fetched += 1
                # プロモスタンプ付は同番号の別バリエーションで、通常版と
                # 同じキーに当たって価格を上書きしてしまう（実測で
                # SOS複数件がプロモ価格に化けた）。アート・カードは
                # ゲーム用カードではない。どちらも対象外にする。
                if any("プロモスタンプ付" in mk for mk in parsed["markers"]):
                    total_variant_skip += 1
                    continue
                if "アート・カード" in parsed["raw"]:
                    total_variant_skip += 1
                    continue
                code = None
                if (not parsed["num"]) and parsed["lang"] and parsed["set_code"]:
                    for nm in (parsed["name_en"], parsed["name_ja"]):
                        for k in name_keys(nm):
                            code = setname_idx.get(
                                (parsed["set_code"], k, parsed["lang"],
                                 parsed["finish"]))
                            if code:
                                break
                        if code:
                            break
                if code is None and parsed["lang"] and (parsed["name_en"] or parsed["name_ja"]):
                    if parsed["set_code"]:
                        # [SET] タグがある場合はそのセット内でのみ照合する
                        for num in candidate_nums(parsed):
                            for nm in (parsed["name_en"], parsed["name_ja"]):
                                for k in name_keys(nm):
                                    skey = (parsed["set_code"], k, num,
                                            parsed["lang"], parsed["finish"])
                                    if skey in setidx:
                                        code = setidx[skey]
                                        break
                                if code:
                                    break
                            if code:
                                break
                    else:
                        for num in candidate_nums(parsed):
                            for nm in (parsed["name_en"], parsed["name_ja"]):
                                k = (norm_name(nm), num, parsed["lang"],
                                     parsed["finish"])
                                if k in idx:
                                    code = idx[k]
                                    break
                            if code:
                                break
                if code:
                    if store_price(conn, code, "hareruya", TODAY, price, None):
                        stored_here += 1
                        total_stored += 1
                    conn.execute(
                        "UPDATE cards SET last_seen=? WHERE code=?",
                        (TODAY, code))
                else:
                    total_unmatched += 1
            conn.commit()
            st = stats.setdefault(str(cardset),
                                  {"label": set_label, "fetched": 0,
                                   "stored": 0})
            st["fetched"] += len(items)
            st["stored"] += stored_here
            done.add(key)
            save_progress({"done_pages": sorted(done), "stats": stats})
            print("cardset %d page %d: items=%d stored=%d "
                  "(total stored=%d unmatched=%d)"
                  % (cardset, page, len(items), stored_here, total_stored,
                     total_unmatched), flush=True)
            if len(items) < 60:
                break
            page += 1
            time.sleep(1.2)
        time.sleep(1.2)

    conn.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
        (TODAY, "hareruya", total_fetched, total_stored,
         "sets=%d unmatched=%d variant_skipped=%d"
         % (len(TARGET_SETS), total_unmatched, total_variant_skip)))
    conn.commit()
    conn.close()
    print("DONE hareruya fetched=%d stored=%d unmatched=%d "
          "variant_skipped=%d"
          % (total_fetched, total_stored, total_unmatched,
             total_variant_skip), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
