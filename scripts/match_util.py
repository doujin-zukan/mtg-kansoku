#!/usr/bin/env python3
"""マスター対応付けの共通ユーティリティ。

collector_number の正規化：先頭の数字部分のゼロを落とし、接尾辞（a, s, ★等）は保持。
  "002" -> "2", "002s" -> "2s", "0003" -> "3", "262" -> "262"
名前の正規化：小文字化・空白圧縮。両面カードは前面名でも引けるよう分割キーも作る。
"""
import re


def norm_num(num):
    if num is None:
        return ""
    s = str(num).strip().lower()
    m = re.match(r"^(\d+)(.*)$", s)
    if m:
        return str(int(m.group(1))) + m.group(2)
    return s


def norm_name(name):
    if not name:
        return ""
    s = name.strip().lower()
    s = s.replace("　", " ")
    # Scryfall の一部セット（EOE等）の印刷名に付くふりがな
    # （例: 巨（きょ）大（だい）な…）を除去する。
    s = re.sub(r"（[ぁ-んー]+）", "", s)
    # 引用符の表記ゆれ（’ ‘ ＇ → '）を吸収する。出典側タイトルは
    # 書体アポストロフィを使うことが多く、そのままだと照合に失敗する。
    s = s.replace("’", "'").replace("‘", "'").replace("＇", "'")
    s = re.sub(r"\s+", " ", s)
    return s


def name_matches(product_name, name_en, name_ja):
    """出典側の商品名がカードの名前（英/日・両面は表面でも可）と
    一致するかを判定する。完全一致が原則だが、出典側の誤字
    （例: 竪琴/竪 等の1文字差）は許容するため、キー集合の
    いずれかと編集距離1以内なら一致とみなす。"""
    pk = name_keys(product_name)
    if not pk:
        return False
    ck = set()
    for nm in (name_en, name_ja):
        ck |= name_keys(nm)
    if pk & ck:
        return True
    for a in pk:
        for b in ck:
            if len(a) >= 4 and len(b) >= 4 and abs(len(a) - len(b)) <= 1 \
                    and _edit_distance_le1(a, b):
                return True
            # 出典側が名前を途中で切っているケース（"Uthros, Titanic"
            # vs "Uthros, Titanic Godcore" 等）。候補はセット+番号+
            # 言語+仕様で既に絞られているため、前方一致でも安全。
            if len(a) >= 6 and len(b) >= 6 \
                    and (a.startswith(b) or b.startswith(a)):
                return True
    return False


def _edit_distance_le1(a, b):
    if a == b:
        return True
    la, lb = len(a), len(b)
    if abs(la - lb) > 1:
        return False
    if la == lb:
        diff = [i for i in range(la) if a[i] != b[i]]
        return len(diff) == 1
    if la > lb:
        a, b, la, lb = b, a, lb, la
    i = j = 0
    skipped = False
    while i < la and j < lb:
        if a[i] == b[j]:
            i += 1
            j += 1
        elif not skipped:
            skipped = True
            j += 1
        else:
            return False
    return True


def name_keys(name):
    """名前から照合キーの集合を作る（全体＋両面カードの前面）。
    区切りは " // " のほか店舗表記の " / "（前後に空白のある単独
    スラッシュ）と "//"（空白なし）も扱う。"""
    keys = set()
    n = norm_name(name)
    if not n:
        return keys
    keys.add(n)
    parts = re.split(r"\s*//\s*|\s+/\s+", n)
    if len(parts) > 1:
        keys.add(parts[0].strip())
    return keys


def build_name_index(conn):
    """(name_key, num_norm, lang, finish) -> code の索引をマスターから作る。"""
    idx = {}
    cur = conn.execute(
        "SELECT code, name_en, name_ja, collector_number, lang, finish FROM cards")
    for code, name_en, name_ja, num, lang, finish in cur:
        nn = norm_num(num)
        for nm in (name_en, name_ja):
            for k in name_keys(nm):
                idx.setdefault((k, nn, lang, finish), code)
    return idx


def build_setnum_index(conn):
    """(set_code, num_norm, lang, finish) -> code の索引。"""
    idx = {}
    cur = conn.execute(
        "SELECT code, set_code, collector_number, lang, finish FROM cards")
    for code, set_code, num, lang, finish in cur:
        idx.setdefault((set_code.lower(), norm_num(num), lang, finish), code)
    return idx
