#!/usr/bin/env python3
"""DBのSQLダンプ入出力。

GitHubリポジトリにはSQLiteバイナリではなくSQLテキスト
(data/kansoku.sql) をコミットして持ち回る。Actions側では
restore で data/kansoku.db を復元し、収集・生成後に dump で
SQLへ書き戻してコミットする。

MTG はダンプが大きいため、dump は kansoku.sql / kansoku-2.sql /
kansoku-3.sql ... と複数パートに分割して書き出し、restore は
全パートを連結して復元する（パート分割は行境界のみ）。
"""
import os
import sqlite3
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.environ.get("KANSOKU_DB") or os.path.join(BASE, "data", "kansoku.db")
SQL_PATH = os.path.join(BASE, "data", "kansoku.sql")

# MTG はマスター規模が大きく単一ダンプが GitHub 投入上限を超えるため、
# ダンプを kansoku.sql / kansoku-2.sql / kansoku-3.sql ... に分割して
# 持ち回る（行境界でのみ分割し、各パートは PART_MAX_BYTES 以下）。
PART_MAX_BYTES = 3_000_000


def sql_part_paths():
    """既存のダンプパートを順序どおりに返す（kansoku.sql が先頭）。"""
    paths = []
    if os.path.exists(SQL_PATH):
        paths.append(SQL_PATH)
    n = 2
    while True:
        p = os.path.join(BASE, "data", "kansoku-%d.sql" % n)
        if not os.path.exists(p):
            break
        paths.append(p)
        n += 1
    return paths


def restore():
    if os.path.exists(DB_PATH):
        print("db_io: kansoku.db already exists, skip restore")
        return 0
    parts = sql_part_paths()
    if not parts:
        print("db_io: no kansoku.sql, start with empty DB")
        return 0
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    sql = ""
    for p in parts:
        with open(p, encoding="utf-8") as f:
            sql += f.read()
    conn = sqlite3.connect(DB_PATH)
    conn.executescript(sql)
    conn.commit()
    n = conn.execute("SELECT COUNT(*) FROM cards").fetchone()[0]
    conn.close()
    print("db_io: restored kansoku.db from kansoku.sql (cards=%d)" % n)
    return 0


def dump():
    if not os.path.exists(DB_PATH):
        print("db_io: kansoku.db not found", file=sys.stderr)
        return 1
    conn = sqlite3.connect(DB_PATH)
    lines = list(conn.iterdump())
    conn.close()
    # 行境界で PART_MAX_BYTES 以下のパートに分割する
    chunks = []
    cur = []
    cur_bytes = 0
    for line in lines:
        b = len(line.encode("utf-8")) + 1
        if cur and cur_bytes + b > PART_MAX_BYTES:
            chunks.append(cur)
            cur, cur_bytes = [], 0
        cur.append(line)
        cur_bytes += b
    if cur:
        chunks.append(cur)
    total_bytes = 0
    for i, chunk in enumerate(chunks):
        if i == 0:
            p = SQL_PATH
        else:
            p = os.path.join(BASE, "data", "kansoku-%d.sql" % (i + 1))
        tmp = p + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write("\n".join(chunk) + "\n")
        os.replace(tmp, p)
        total_bytes += os.path.getsize(p)
    # パート数が減った場合の残存パートを消す
    n = len(chunks) + 1
    while True:
        p = os.path.join(BASE, "data", "kansoku-%d.sql" % n)
        if not os.path.exists(p):
            break
        os.remove(p)
        n += 1
    print("db_io: dumped kansoku.sql (%d lines, %d bytes, %d part(s))"
          % (len(lines), total_bytes, len(chunks)))
    return 0


def store_price(conn, code, source, date, price, stock=None):
    """価格の change-only 記録（全観測所共通ルール）。

    直近の記録行と (price, stock) が同じなら挿入せず False を
    返す。価格が NULL の行（在庫切れ等への状態変化）も、状態が
    変わった時だけ記録する。
    """
    row = conn.execute(
        "SELECT price, stock FROM prices WHERE code=? AND source=? "
        "ORDER BY date DESC LIMIT 1", (code, source)).fetchone()
    if row is not None and tuple(row) == (price, stock):
        return False
    conn.execute(
        "INSERT OR REPLACE INTO prices VALUES (?,?,?,?,?)",
        (code, source, date, price, stock))
    return True


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "restore":
        sys.exit(restore())
    elif cmd == "dump":
        sys.exit(dump())
    else:
        print("usage: db_io.py restore|dump", file=sys.stderr)
        sys.exit(2)
