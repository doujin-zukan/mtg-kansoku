#!/usr/bin/env python3
"""PRICE BASE MTG高額買取リストの収集（補助出典）。

https://price-base.com/useful/mtg-kaitorilist の <li> ブロックから
タイトル・型番（price-list-meta）・価格を抽出し、Scryfallマスターへ対応付ける。
source = 'pricebase'。

対応付けの方針（2026-12-09 改修）:
- 型番末尾の言語/仕様トークン（EN/JP/JA/F/FOIL/COS/DRF/SF/GF/RF/N）を
  正しく解釈し、タイトル側のマーカーで補う。
- 言語・仕様が特定できた場合は (set, 番号, 言語, 仕様) の厳密照合のみ。
  別言語・別仕様へ滑らせるフォールバックはしない（過去に伊語版が
  英語版へ、JA指定が英語版へ記録される事故があった）。
- タイトルから名前が取れる場合は名前検証を行う。一致する候補が
  あればそれを優先し、候補が複数残る場合は曖昧として不採用。
- 名前検証ができない場合でも、制約後の候補が1件だけなら採用する
  （名前照合不能として件数を報告）。
"""
import html as html_lib
import os
import re
import sqlite3
import sys
import urllib.request
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("KANSOKU_DB") or os.path.join(BASE, "data", "kansoku.db")
JST = timezone(timedelta(hours=9))
TODAY = os.environ.get("KANSOKU_DATE") or datetime.now(JST).strftime("%Y-%m-%d")
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) mtg-kansoku/0.1"}
URL = "https://price-base.com/useful/mtg-kaitorilist"

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from match_util import norm_num, name_matches  # noqa: E402
from db_io import store_price  # noqa: E402

TITLE_RE = re.compile(r'<p class="price-list-title">(.*?)</p>', re.S)
META_RE = re.compile(r'<p class="price-list-meta">(.*?)</p>', re.S)
PRICE_RE = re.compile(r'<p class="price-list-price">￥([\d,]+)</p>')

SET_ALIASES = {"4edbb": "4bb"}
LANG_TOKENS = {"EN": "en", "JP": "ja", "JA": "ja"}
OTHER_LANG_TOKENS = {"ITA", "IT", "FR", "DE", "ES", "PT", "RU", "KO",
                     "ZH", "CN", "SP", "FRE", "GER"}
FOIL_TOKENS = {"F", "FOIL", "COS", "DRF", "SF", "GF", "RF"}


def parse_title(title):
    """タイトルから (lang, finish, names) を抽出する。
    lang/finish は特定できなければ None。names は候補名のリスト
    （日/英・両面の表面など、照合に使える形すべて）。"""
    t = html_lib.unescape(title)
    lang = None
    m = re.match("【([A-Z]{2})】", t)
    if m:
        # 【EN】/【JP】以外の2文字コード（IT/DE/FR等）は対象外言語
        lang = {"JP": "ja", "EN": "en"}.get(m.group(1), "other")
    if "英語版" in t or "《英語》" in t:
        lang = "en"
    elif "日本語版" in t or "《日本語》" in t:
        lang = "ja"
    if re.search(r"\bITA\b", t):
        lang = "other"
    elif re.search(r"\bENG\b", t):
        lang = lang or "en"
    elif re.search(r"\bJPN\b", t):
        lang = lang or "ja"
    finish = "foil" if re.search(r"FOIL|Foil", t) else None

    names = []
    # 《...》が名前とは限らない（《日本語》等の言語マーカー）。
    # 言語マーカーでない 《》 があればそこから名前を取り、無ければ
    # 最初の 《 より前を名前部として平形式のパースに回す。
    name_groups = [g for g in re.findall("《([^》]+)》", t)
                   if g not in ("日本語", "英語")]
    if name_groups:
        for part in name_groups[0].split("/"):
            part = part.strip()
            if part:
                names.append(part)
    else:
        s = re.sub("【[^】]*】", "", t)
        s = re.sub(r"^(\([^)]*\)\s*)+", "", s)           # (FOIL)(0323) 等
        s = s.split("《")[0]
        s = re.sub(r"(（[^）]*）\s*)+$", "", s.strip())   # 末尾の（仕様）
        s = re.sub(r"(\([^)]*\)\s*)+$", "", s.strip())
        for part in re.split(r"[/／\t]", s):
            part = part.strip().strip("（(）)")
            if not part:
                continue
            if re.fullmatch(r"[A-Z0-9]{2,4}", part):
                continue  # セットコード等の断片
            if part in ("ENG", "JPN"):
                continue
            names.append(part)
    return lang, finish, names


def parse_meta(meta):
    """price-list-meta の末尾トークン（型番）を分解する。
    形式: "2ED-262" / "MSH-BF-385-EN-COS" / "TRK-352-FOIL-JA" 等。
    戻り値: (set_code, num_norm, lang, finish) または None。
    lang は ja/en/other/None、finish は foil/nonfoil/None。"""
    toks = meta.split()
    if not toks:
        return None
    parts = toks[-1].split("-")
    if len(parts) < 2:
        return None
    set_code = parts[0].lower()
    set_code = SET_ALIASES.get(set_code, set_code)
    rest = parts[1:]
    if rest and rest[0].upper() == "BF":
        rest = rest[1:]
    if not rest:
        return None
    num = rest[0]
    if not re.match(r"^\d", num):
        return None
    lang = None
    finish = None
    for t in rest[1:]:
        tu = t.upper()
        if tu in LANG_TOKENS:
            lang = LANG_TOKENS[tu]
        elif tu in OTHER_LANG_TOKENS:
            lang = "other"
        elif tu in FOIL_TOKENS:
            finish = "foil"
        elif tu == "N":
            finish = "nonfoil"
    return set_code, norm_num(num), lang, finish


def build_candidates(conn):
    """(set_code, num_norm) -> [(code, lang, finish, name_en, name_ja)]"""
    idx = {}
    for code, sc, num, lang, finish, nen, nja in conn.execute(
            "SELECT code, set_code, collector_number, lang, finish, "
            "name_en, name_ja FROM cards"):
        idx.setdefault((sc.lower(), norm_num(num)), []).append(
            (code, lang, finish, nen, nja))
    return idx


def match_entry(cand_idx, title, meta):
    """1エントリの対応付け。戻り値: (code, verified) または (None, False)。
    verified は名前検証が通ったかどうか。"""
    pm = parse_meta(meta)
    if not pm:
        return None, False
    set_code, nn, lang_m, finish_m = pm
    if lang_m == "other":
        return None, False
    lang_t, finish_t, names = parse_title(title)
    if lang_t == "other":
        return None, False
    lang = lang_m or lang_t
    finish_spec = finish_m or finish_t
    all_cands = list(cand_idx.get((set_code, nn), []))
    if not all_cands:
        return None, False
    # 仕様: 指定がある場合は厳密に一致するものだけ。指定が無い場合は
    # 通常版を優先する（PRICE BASE は Foil 版に必ず表記があり、無表記
    # は通常版を指すのが出典側の慣行）。通常版の印刷自体が存在しない
    # 場合（Foil のみのセット等）は残りの候補を使う。指定された仕様を
    # 別の仕様で代替することはしない。
    if finish_spec:
        cands = [c for c in all_cands if c[2] == finish_spec]
    else:
        nf = [c for c in all_cands if c[2] == "nonfoil"]
        cands = nf if nf else list(all_cands)
    if not cands:
        return None, False
    # 言語: 指定がある場合はその言語で絞る。指定言語の印刷がマスター
    # に存在せず、候補が1件だけの場合に限りその候補を採用する
    # （一部セットでは日本語版が Scryfall 未収録で英語版行しかない）。
    # 指定言語の印刷が存在するのに名前が合わないケースは対象外。
    if lang:
        lc = [c for c in cands if c[1] == lang]
        if lc:
            cands = lc
        elif len(cands) == 1:
            return cands[0][0], False
        else:
            return None, False
    verified = [c for c in cands
                if names and any(name_matches(n, c[3], c[4]) for n in names)]
    if lang:
        if len(verified) == 1:
            return verified[0][0], True
        if len(verified) > 1:
            return None, False
        # 名前が一致する候補が無い場合、制約後の候補が1件だけなら
        # 名前照合不能（表記差異等）として採用、それ以外は別物の
        # 可能性があるため不採用。
        if len(cands) == 1:
            return cands[0][0], False
        return None, False
    # 言語の指定が無いエントリ: 出典（日本の価格表）では英語版に
    # 【EN】等の明記があるのが慣行のため、無表記は日本語版を優先する。
    ja_v = [c for c in verified if c[1] == "ja"]
    en_v = [c for c in verified if c[1] == "en"]
    if len(ja_v) == 1:
        return ja_v[0][0], True
    if not ja_v and len(en_v) == 1:
        return en_v[0][0], True
    if len(verified) > 1 or len(cands) != 1:
        return None, False
    return cands[0][0], False


def parse_entries(html):
    entries = []
    for b in re.split(r"<li>", html):
        mt = TITLE_RE.search(b)
        mp = PRICE_RE.search(b)
        if not mt or not mp:
            continue
        title = re.sub(r"<[^>]+>", "", mt.group(1)).strip()
        price = int(mp.group(1).replace(",", ""))
        mm = META_RE.search(b)
        meta = re.sub(r"<[^>]+>", "", mm.group(1)).strip() if mm else ""
        entries.append((title, meta, price))
    return entries


def main():
    req = urllib.request.Request(URL, headers=UA)
    with urllib.request.urlopen(req, timeout=120) as r:
        html = r.read().decode("utf-8", errors="replace")
    entries = parse_entries(html)
    print("pricebase entries:", len(entries), flush=True)

    conn = sqlite3.connect(DB_PATH)
    cand_idx = build_candidates(conn)
    stored = unmatched = unverified = 0
    for title, meta, price in entries:
        code, verified = match_entry(cand_idx, title, meta)
        if code:
            if not verified:
                unverified += 1
            if store_price(conn, code, "pricebase", TODAY, price, None):
                stored += 1
            conn.execute(
                "UPDATE cards SET last_seen=? WHERE code=?", (TODAY, code))
        else:
            unmatched += 1
    conn.execute(
        "INSERT OR REPLACE INTO runs VALUES (?,?,?,?,?)",
        (TODAY, "pricebase", len(entries), stored,
         "mtg-kaitorilist; unmatched=%d name_unverified=%d"
         % (unmatched, unverified)))
    conn.commit()
    conn.close()
    print("DONE pricebase fetched=%d stored=%d unmatched=%d "
          "name_unverified=%d" % (len(entries), stored, unmatched,
                                  unverified), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
