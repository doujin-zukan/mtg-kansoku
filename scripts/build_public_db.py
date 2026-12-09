#!/usr/bin/env python3
"""公開用DB（スリム版）の構築。

フルマスター data/kansoku.db（269,327行・106MB、SQLダンプ97MB）は
GitHub運用に載せない。リポジトリに載せる公開DBは次の和集合に絞る:

  (a) 価格データが付いたカード（全出典・全期間）
  (b) 直近セット＝現在の収集対象セット（晴れる屋16セット＋
      カードラボ対象セット＋そのプロモ/コマンダー等の付随セット）
      の全カード

(b) を入れる理由: 日次収集は公開DBの cards をマスターとして
対応付けを行うため、対象セットのカードが公開DBに無いと、その
カードに初めて価格が付いても取り込めない。(b) のカードは価格が
付いた時点で自動的に公開ページの対象になる（生成器は価格付き
カードだけをページ化する）。

出力: data/kansoku_public.db と data/kansoku_public.sql。
リポジトリ作成時はこの kansoku_public.sql を data/kansoku.sql と
して配置する（db_io.py の restore/dump はそちらを読み書きする）。

フルマスターはローカル保持し、Scryfall バルク更新のたびに
build_master.py → 本スクリプトの順で再構築する。
"""
import os
import sqlite3
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FULL_DB = os.path.join(BASE, "data", "kansoku.db")
PUB_DB = os.path.join(BASE, "data", "kansoku_public.db")
PUB_SQL = os.path.join(BASE, "data", "kansoku_public.sql")

# 収集対象セット（晴れる屋 TARGET_SETS の16セットに対応する
# Scryfall セットコード＋プロモ/コマンダー等の付随セット）。
# 収集対象を広げたらここも広げること。
TARGET_SET_CODES = [
    # 晴れる屋16セット（新しい順）
    "trk", "fra", "hob", "msh", "sos", "soa", "ecl", "tla",
    "spm", "eoe", "fin", "mh3", "rna", "usg", "4ed",
    # 付随セット（プロモ・コマンダー・トークン等）
    "hoc", "tmt", "mar",
    "ptrk", "pfra", "phob", "pmsh", "psos", "psoa", "pecl",
    "ptla", "pspm", "peoe", "pfin", "pmh3", "prna",
]


def main():
    if not os.path.exists(FULL_DB):
        print("full DB not found:", FULL_DB, file=sys.stderr)
        return 1
    src = sqlite3.connect("file:%s?mode=ro" % FULL_DB, uri=True)
    if os.path.exists(PUB_DB):
        os.remove(PUB_DB)
    dst = sqlite3.connect(PUB_DB)
    # スキーマを複製
    for (sql,) in src.execute(
            "SELECT sql FROM sqlite_master "
            "WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'"):
        dst.execute(sql)
    placeholders = ",".join("?" * len(TARGET_SET_CODES))
    pub_codes = set()
    for (code,) in src.execute("SELECT code FROM prices"):
        pub_codes.add(code)
    for (code,) in src.execute(
            "SELECT code FROM furima_stats"):
        pub_codes.add(code)
    n_target = 0
    for (code,) in src.execute(
            "SELECT code FROM cards WHERE set_code IN (%s)"
            % placeholders, TARGET_SET_CODES):
        if code not in pub_codes:
            n_target += 1
        pub_codes.add(code)
    print("public cards: %d (target-set-only additions: %d)"
          % (len(pub_codes), n_target), flush=True)

    cols = [r[1] for r in src.execute("PRAGMA table_info(cards)")]
    col_list = ",".join(cols)
    ph = ",".join("?" * len(cols))
    rows = 0
    for code in sorted(pub_codes):
        row = src.execute(
            "SELECT %s FROM cards WHERE code=?" % col_list,
            (code,)).fetchone()
        if row is None:
            continue
        dst.execute("INSERT INTO cards VALUES (%s)" % ph, row)
        rows += 1
    print("cards copied:", rows, flush=True)
    for table in ("prices", "furima_stats"):
        n = 0
        for row in src.execute("SELECT * FROM %s" % table):
            if row[0] in pub_codes:
                dst.execute(
                    "INSERT INTO %s VALUES (%s)"
                    % (table, ",".join("?" * len(row))), row)
                n += 1
        print("%s copied: %d" % (table, n), flush=True)
    n = 0
    for row in src.execute("SELECT * FROM runs"):
        dst.execute("INSERT INTO runs VALUES (?,?,?,?,?)", row)
        n += 1
    print("runs copied:", n, flush=True)
    dst.commit()
    dst.close()
    src.close()

    conn = sqlite3.connect(PUB_DB)
    lines = list(conn.iterdump())
    conn.close()
    tmp = PUB_SQL + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(tmp, PUB_SQL)
    print("public DB: %d bytes / SQL dump: %d bytes"
          % (os.path.getsize(PUB_DB), os.path.getsize(PUB_SQL)),
          flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
