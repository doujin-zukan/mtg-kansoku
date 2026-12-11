// MTG買取＆販売価格観測所 静的生成器
// 構成は既存観測所（ホーム/カード一覧/指数/ポートフォリオ）と
// 同型の自前実装。文言・デザインは自作。
// 入力: 公開DB（環境変数 KANSOKU_DB、既定 data/kansoku.db）
// 出力: site-build/dist/
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const BASE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(BASE, "site-build", "dist");
const SITE = "MTG買取＆販売価格観測所";
const ORIGIN = "https://mtg.kurousagi-investor.com";
const INDEXNOW_KEY = "e7422944343afae9fb2ffd99a961bcbb"; // IndexNow（Bing系への即時通知）用キー。<key>.txt として公開配信する前提の値で秘密情報ではない。

// AdSense差し込み口: 既定値はユニット「rabuka-top」（ラブカと共用）。
// 環境変数 ADSENSE_CODE（head内）/ ADSENSE_SLOT_HTML（main冒頭）で
// 上書き可能。"none" を指定すると無効化できる。
const DEFAULT_ADSENSE_CODE =
  `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-9549524315892885" crossorigin="anonymous"></script>`;
const DEFAULT_ADSENSE_SLOT_HTML =
  `<!-- rabuka-top -->\n<ins class="adsbygoogle" style="display:block" data-ad-client="ca-pub-9549524315892885" data-ad-slot="9533069498" data-ad-format="auto" data-full-width-responsive="true"></ins>\n<script>(adsbygoogle = window.adsbygoogle || []).push({});</script>`;
function adsenseEnv(name, fallback) {
  const v = process.env[name];
  if (v === "none") return "";
  return v || fallback;
}
const ADSENSE_CODE = adsenseEnv("ADSENSE_CODE", DEFAULT_ADSENSE_CODE);
const ADSENSE_SLOT_HTML =
  adsenseEnv("ADSENSE_SLOT_HTML", DEFAULT_ADSENSE_SLOT_HTML);

// 広告枠3枠化（2026-12-11 社長指示）: main冒頭に加え、コンテンツ中盤と
// ページ下部にも同じユニットを置く。追従型は使わない（ページ内固定枠のみ）。
function adSlotDiv(pos) {
  if (!ADSENSE_SLOT_HTML) return "";
  const html = ADSENSE_SLOT_HTML.replace(/<!--[^>]*-->/, `<!-- observatory-${pos} -->`);
  return `<div class="ad-slot ad-slot-${pos}">${html}</div>\n`;
}
function bodyWithMidAd(body) {
  if (!ADSENSE_SLOT_HTML) return body;
  const idx = [...body.matchAll(/<h2[\s>]/g)].map((m) => m.index);
  if (idx.length < 2) return body;
  const target = body.length * 0.45;
  let pick = idx[1];
  for (const i of idx.slice(1)) {
    if (Math.abs(i - target) < Math.abs(pick - target)) pick = i;
  }
  return body.slice(0, pick) + adSlotDiv("mid") + body.slice(pick);
}


const RARITY_ORDER = ["mythic", "special", "rare", "bonus",
  "uncommon", "common"];
const RARITY_LABEL = {
  mythic: "神話レア", rare: "レア", uncommon: "アンコモン",
  common: "コモン", special: "スペシャル", bonus: "ボーナス",
};
const rarityLabel = (r) => RARITY_LABEL[r] || r || "—";
const INDEX_SIZE = 100; // MTG指数の構成銘柄数（基準価格上位）

const DB_PATH = process.env.KANSOKU_DB
  ? path.resolve(process.env.KANSOKU_DB)
  : path.join(BASE, "data", "kansoku.db");
const db = new DatabaseSync(DB_PATH, { readOnly: true });
const cards = db.prepare("SELECT * FROM cards").all();
const priceRows = db.prepare(
  "SELECT * FROM prices ORDER BY code, source, date").all();
const furimaRows = db.prepare(
  "SELECT * FROM furima_stats ORDER BY code, date").all();
const runs = db.prepare("SELECT * FROM runs ORDER BY date").all();

// ---------- MTG カード属性の正規化 ----------
// cards テーブルは Scryfall 由来の列（set_code/set_name/
// collector_number/lang/finish）を持つため、共通生成器が使う
// series/series_name/card_code/variant へ寄せる。同名カードでも
// 版（セット）×言語×Foil で別カードとして扱う。
const LANG_LABEL = { ja: "日本語版", en: "英語版" };
const FINISH_LABEL = { foil: "Foil", etched: "エッチングFoil" };
for (const c of cards) {
  c.series = c.set_code;
  c.series_name = c.set_name || c.set_code.toUpperCase();
  c.card_code = `${c.set_code.toUpperCase()}-${c.collector_number}`;
  c.parallel = 0;
  c.part = null;
  const vparts = [LANG_LABEL[c.lang] || c.lang];
  if (FINISH_LABEL[c.finish]) vparts.push(FINISH_LABEL[c.finish]);
  c.variant = vparts.join("・");
}

const today = new Date(Date.now() + 9 * 3600 * 1000)
  .toISOString().slice(0, 10);
const firstDate = runs.length ? runs[0].date : today;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
              "'": "&#39;" }[c]));
}
function yen(n) {
  return n == null ? "—" : "¥" + n.toLocaleString("ja-JP");
}
function slug(code) {
  // MTG の code は {set}-{番号}-{lang}-{finish} で一意。同名カードでも
  // 版×言語×Foil で別カードとして扱うため、code からそのまま作る。
  return String(code)
    .toLowerCase().replace(/\+/g, "plus").replace(/★/g, "star")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
function raritySlug(r) {
  return r.toLowerCase().replace(/\+/g, "plus").replace(/★/g, "star")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "none";
}
function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}
function addDays(date, n) {
  const d = new Date(Date.parse(date) + n * 86400000);
  return d.toISOString().slice(0, 10);
}
function dateRange(a, b) {
  const out = [];
  for (let d = a; d <= b; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------- 価格履歴の束ねと派生値 ----------
const byCode = new Map();
for (const c of cards) {
  byCode.set(c.code, {
    ...c,
    hist: { furima: [], clabo: [], hareruya: [], pricebase: [] },
    fstats: [],
  });
}
for (const p of priceRows) {
  const c = byCode.get(p.code);
  // 価格 NULL の行は「その日付で価格なし（売り切れ等）」への状態
  // 変化の記録として履歴に含める。数値計算側は NULL を「現在価格
  // なし」として扱う（judge/changePct/weightedAvg のガード参照）。
  if (c && c.hist[p.source]) c.hist[p.source].push(p);
}
for (const f of furimaRows) {
  const c = byCode.get(f.code);
  if (c) c.fstats.push(f);
}

function latest(hist) {
  return hist.length ? hist[hist.length - 1] : null;
}
// 価格 NULL 行（売り切れ等）を飛ばして直近の実価格行を返す。
// 販売価格の表示は「直近の在庫あり価格＋その記録日」が原則
// （2026-12-08 社長指示、全観測所共通）。
function latestPriced(hist) {
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].price != null) return hist[i];
  }
  return null;
}
// 変化記録方式のため、任意日の価格は「その日以前の最終記録」で引く
function valueAt(hist, date) {
  let v = null;
  for (const h of hist) {
    if (h.date <= date) v = h.price;
    else break;
  }
  return v;
}
function changePct(hist, days) {
  if (!hist.length) return null;
  const cur = latest(hist).price;
  if (cur == null) return null; // 現在価格なし（売り切れ等）
  const past = valueAt(hist, addDays(today, -days));
  if (past == null || past === 0) return null;
  if (hist[0].date > addDays(today, -days)) return null; // 観測期間不足
  return (cur - past) / past * 100;
}

// トレンド補充専用の変動率（2026-12-10 PDCA）: changePct は観測期間が
// days に満たないと常に null を返すため、週間補充（chg7）は観測開始から
// 7日間一度も効かず、その間は価格変化の記録があってもトレンド欄が
// 「記録され次第表示」のプレースホルダに戻り続けた（社長指摘）。
// 期間不足のときだけ、最初の記録価格（観測開始時点）を基準にした
// 変動率で補う。通常の chg7（カードページの7日変動バッジ等）は
// 従来どおり changePct のまま変えない。
function changePctFill(hist, days) {
  if (!hist.length) return null;
  if (hist[0].date <= addDays(today, -days)) return changePct(hist, days);
  const cur = latest(hist).price;
  if (cur == null) return null; // 現在価格なし（売り切れ等）
  const first = hist.find((h) => h.price != null);
  if (!first || !first.price) return null;
  if (first.date >= latest(hist).date) return null; // 比較できる2時点が無い
  return (cur - first.price) / first.price * 100;
}
function weightedAvg(hist) {
  if (!hist.length) return null;
  let sum = 0, days = 0;
  for (let i = 0; i < hist.length; i++) {
    const end = i + 1 < hist.length ? hist[i + 1].date : today;
    const d = Math.max(1, daysBetween(hist[i].date, end) +
      (i + 1 === hist.length ? 1 : 0));
    if (hist[i].price != null) { // 価格なし期間は加重に含めない
      sum += hist[i].price * d;
      days += d;
    }
  }
  return days ? Math.round(sum / days) : null;
}
// 判定・変動の基準履歴（販売価格→フリマ相場→買取目安PB）
function baseHist(card) {
  if (card.hist.clabo.length) return card.hist.clabo;
  if (card.hist.furima.length) return card.hist.furima;
  if (card.hist.hareruya.length) return card.hist.hareruya;
  return card.hist.pricebase;
}
function baseSrc(card) {
  if (card.hist.clabo.length) return "clabo";
  if (card.hist.furima.length) return "furima";
  if (card.hist.hareruya.length) return "hareruya";
  return "pricebase";
}
const SRC_LABEL = {
  furima: "フリマ相場（中央値）",
  clabo: "販売価格（カードラボ）",
  hareruya: "買取価格（晴れる屋）",
  pricebase: "買取目安（PRICE BASE）",
};
function judge(card) {
  const src = baseSrc(card);
  const hist = baseHist(card);
  if (!hist.length) return { key: "none", label: "価格未取得", src };
  const days = daysBetween(card.first_seen, today) + 1;
  const cur = latest(hist).price;
  // 現在価格が NULL（売り切れ等で価格なし）のときは判定しない
  if (cur == null) return { key: "none", label: "価格未取得", src };
  const min = Math.min(...hist.filter((h) => h.price != null)
    .map((h) => h.price));
  if (days < 14) {
    return { key: "pending", label: "観測中", src, days, cur, min,
      reason: `観測${days}日目。買い時判定は観測14日経過後から表示します。` };
  }
  const dist = min > 0 ? (cur - min) / min * 100 : 0;
  let key, label;
  if (dist <= 5) { key = "buy"; label = "買い時（最安圏）"; }
  else if (dist <= 15) { key = "fair"; label = "まずまず"; }
  else if (dist <= 30) { key = "wait"; label = "様子見"; }
  else { key = "high"; label = "高値圏"; }
  return { key, label, src, days, cur, min, dist,
    reason: `史上最安${yen(min)}との距離は+${dist.toFixed(1)}%です。` };
}

for (const c of byCode.values()) {
  c.furima = latest(c.hist.furima);
  c.claboNow = latest(c.hist.clabo);
  c.sellClabo = latestPriced(c.hist.clabo);
  c.buyReal = latest(c.hist.hareruya);
  c.buyPb = latest(c.hist.pricebase);
  c.fstat = c.fstats.length ? c.fstats[c.fstats.length - 1] : null;
  c.judge = judge(c);
  const bh = baseHist(c);
  c.chg1 = changePct(bh, 1);
  c.chg7 = changePct(bh, 7);
  c.chg7f = changePctFill(bh, 7); // トレンド補充専用（期間不足時は開始時点比）
  c.chg30 = changePct(bh, 30);
  c.basePrice = c.sellClabo?.price ?? c.furima?.price ?? c.buyReal?.price ?? c.buyPb?.price ?? 0;
}
// 表示・合計用の買取価格は、実買取（晴れる屋）を優先し、無い
// 場合だけ買取目安（PRICE BASE）を使う（2026-12-08 社長決定）。
const buyOf = (c) => c.buyReal ?? c.buyPb;
const buyLabel = (c) =>
  c.buyReal ? "買取価格（晴れる屋）" : "買取目安（PRICE BASE）";

// 市況解説文（2026-12-11 社長承認）: 価格データからテンプレートで
// 自動生成する。文章量を増やして自動広告のページ内ディスプレイを
// 差し込まれやすくし、検索インデックスの材料も増やすのが目的。
// 実データがある項目だけで文を組み立て、無い項目の文は出さない。
// 派生数値（増減率・差額・比率）はここで機械的に計算する。
// 表示価格との一致: 販売価格はカードページの表示値そのもの
// （c.sellClabo＝直近の在庫あり価格。在庫状態は最新行 c.claboNow
// で判定し、ページの sellNote と同じ条件）、買取は表示優先順位
// （晴れる屋の実買取→PRICE BASEの買取目安）で価格のある行を使う。
function marketCommentary(c) {
  const sents = [];
  if (c.series_name && c.rarity) {
    sents.push(`${esc(c.name)}（${esc(c.card_code)}・${esc(c.variant)}）は${esc(c.series_name)}収録、レアリティ${esc(rarityLabel(c.rarity))}のカードです。`);
  }
  const sellDisp = c.sellClabo?.price ?? null;
  if (sellDisp != null) {
    const outOfStock = c.claboNow &&
      (c.claboNow.price == null || c.claboNow.stock === 0);
    if (outOfStock) {
      sents.push(`在庫があった${c.sellClabo.date}時点の販売価格は${yen(sellDisp)}で、現在は在庫がありません。`);
    } else {
      sents.push(`販売価格は${c.sellClabo.date}記録で${yen(sellDisp)}です。`);
    }
  }
  // 価格推移（販売価格の記録が2時点以上ある場合のみ）
  const priced = c.hist.clabo.filter((h) => h.price != null);
  if (priced.length >= 2) {
    const cur = priced[priced.length - 1];
    let past = null, period = "";
    for (const days of [30, 7]) {
      const target = addDays(cur.date, -days);
      if (c.hist.clabo[0].date <= target) {
        const v = valueAt(c.hist.clabo, target);
        if (v != null && v > 0) { past = v; period = `直近${days}日`; break; }
      }
    }
    if (past == null && priced[0].date < cur.date && priced[0].price > 0) {
      past = priced[0].price;
      period = `観測開始（${priced[0].date}）から現在まで`;
    }
    if (past != null) {
      const pct = (cur.price - past) / past * 100;
      const pctAbs = Math.abs(pct).toFixed(1);
      if (pct >= 5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%上昇しており、相場は強含みです。`);
      } else if (pct > 0.5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な上昇となっています。`);
      } else if (pct <= -5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%下落しており、相場は弱含みです。`);
      } else if (pct < -0.5) {
        sents.push(`${period}では${yen(past)}から${yen(cur.price)}へ約${pctAbs}%の小幅な下落となっています。`);
      } else {
        sents.push(`${period}の価格は${yen(past)}から${yen(cur.price)}で、大きな変動はなく横ばいです。`);
      }
    }
  }
  // 買取との比較（販売価格が無いカードは買取価格だけを述べる）
  const buyRow = [c.buyReal, c.buyPb]
    .find((r) => r && r.price != null) ?? null;
  const buyRowLabel = buyRow && buyRow === c.buyReal
    ? "買取価格（晴れる屋）" : "買取目安（PRICE BASE）";
  if (sellDisp == null && buyRow) {
    sents.push(`${buyRowLabel}は${buyRow.date}記録で${yen(buyRow.price)}です。`);
  }
  if (sellDisp != null && sellDisp > 0 && buyRow) {
    const buy = buyRow.price;
    if (buy < sellDisp) {
      const ratio = Math.round(buy / sellDisp * 100);
      sents.push(`${buyRowLabel}は${yen(buy)}で、販売価格との差は${yen(sellDisp - buy)}（買取は販売価格の約${ratio}%）です。`);
    } else if (buy > sellDisp) {
      sents.push(`${buyRowLabel}は${yen(buy)}で、販売価格を上回っています。`);
    } else {
      sents.push(`${buyRowLabel}は${yen(buy)}で、販売価格と同額です。`);
    }
  }
  // フリマ相場（枠が余る場合のみ）
  if (sents.length < 4 && c.fstat && c.fstat.count > 0 && c.fstat.median != null) {
    sents.push(`Yahoo!フリマでは出品${c.fstat.count}件、出品価格の中央値は${yen(c.fstat.median)}です。`);
  }
  if (sents.length < 2) return "";
  return `<h2>市況解説</h2>\n<p>${sents.slice(0, 4).join("")}</p>\n`;
}

// ---------- 自前配信画像の解決（MTG） ----------
// DB の image_url は Scryfall の公式画像URL。自前配信ファイル
// （assets/card-img/<slug>.jpg.b64）があればそちらを優先し、
// 無ければ Scryfall のURLをそのまま表示する。画像の改変は
// Scryfall のポリシーで禁止のため、取得バイト列は無加工で
// 保存する（scripts/fetch_images.py／日次収集の selfhost）。
const selfhostExists = (u) => {
  const rel = u.slice(1);
  return fs.existsSync(path.join(BASE, rel)) ||
    fs.existsSync(path.join(BASE, rel + ".b64"));
};
for (const c of byCode.values()) {
  if (!c.image_url) continue;
  c.scryfallImage = c.image_url;
  const local = `/assets/card-img/${slug(c.code)}.jpg`;
  if (selfhostExists(local)) c.image_url = local;
}

// 公開対象は「価格データが付いたカード」のみ（全観測所共通の
// 公開条件、2026-12-07 社長決定：金額しきい値なしで全部公開し、
// 価格が皆無のカードだけ非公開）。公開DBには収集対象セットの
// 全カードが入っているが、それらは価格が付いた時点で自動的に
// 公開対象になる。
const pubs = [...byCode.values()].filter((c) =>
  Object.values(c.hist).some((h) => h.some((r) => r.price != null)) ||
  c.fstats.length > 0);

// ---------- 品質ガード（PDCA 2026-12-07、全観測所共通） ----------
// 社長指摘の欠陥の再発防止:
// (1) 画像なし公開カードがトップのトレンド欄に「画像なし」で載った
//     → ここで検出し、トップのランキング/トレンド/新着欄から除外する
//        （カードページ自体はプレースホルダのまま残す）。
// (2) 売り切れダミー価格（¥99,999 等のセンチネル価格）が販売価格に
//     混入し、買取価格より安い「販売価格」がランキングに載った
//     → センチネル価格と「販売 < 買取」の異常を検出して警告する。
// 警告はビルドログと GitHub Actions の実行サマリーに残し、再発を
// 社長の目視でなく当日中に気づけるようにする。
// プレースホルダ画像（PRICE BASE の coming-soon.jpg 等）は「画像
// あり」と扱わない（PDCA 2026-12-09、アイカツ観測所からの横展開）。
// プレースホルダURLは HTTP 200 で返るため、URL の有無だけでは
// 誤判定する。主対応は実画像の用意であり、ここの除外は最後の
// 安全弁としてのみ働く。
const PLACEHOLDER_IMG_RE = /coming[-_]?soon|no[-_]?image|placeholder/i;
for (const c of pubs) {
  if (c.image_url && PLACEHOLDER_IMG_RE.test(c.image_url)) {
    c.image_url = null;
  }
  c.hasImage = !!(c.image_url && String(c.image_url).trim());
}
const imagelessPubs = pubs.filter((c) => !c.hasImage);
const SELL_SOURCES = ["clabo"];
const BUY_SOURCES = ["hareruya", "pricebase"];
const isSentinelPrice = (p) => p != null && /^9{5,}$/.test(String(p));
// 価格異常の表示は2段構えにする。「販売 < 買取」全件（買取目安の
// 見積もりが実売価格を上回る通常ケースを含む）を毎日目立つ警告に
// 出すと埋もれて再発に気づけなくなるため、::warning:: は欠陥の
// signature（センチネル価格／買取が販売の2倍以上の大幅逆転）に
// 絞り、全件は件数と一覧を実行サマリーに残す。
const sentinelHits = [];
const inversionHits = [];
for (const c of pubs) {
  const lat = {};
  for (const [src, h] of Object.entries(c.hist)) {
    const p = latest(h)?.price;
    if (p != null) lat[src] = p;
  }
  for (const [src, p] of Object.entries(lat)) {
    if (isSentinelPrice(p)) {
      sentinelHits.push(`${c.code} [${src}] センチネル価格 ¥${p.toLocaleString()}`);
    }
  }
  const sellP = SELL_SOURCES.map((s) => lat[s]).find((p) => p != null);
  if (sellP != null) {
    for (const s of BUY_SOURCES) {
      if (lat[s] != null && lat[s] > sellP) {
        inversionHits.push(
          `${c.code} 販売価格 ¥${sellP.toLocaleString()} < 買取[${s}] ¥${lat[s].toLocaleString()}` +
          (lat[s] >= sellP * 2 ? "（大幅逆転）" : ""));
      }
    }
  }
}
const severeHits = [...sentinelHits,
  ...inversionHits.filter((l) => l.includes("（大幅逆転）"))];
// 同一カードの重複掲載の検出（PDCA 2026-12-07）: variant 違いで
// 同一 (card_code, parallel) が2レコード化すると、ランキングで
// 同じカードが2行出る。データ側の寄せ漏れをビルド時に可視化する。
const dupGroups = new Map();
for (const c of pubs) {
  const k = `${c.card_code}|${c.lang}|${c.finish}`;
  if (!dupGroups.has(k)) dupGroups.set(k, []);
  dupGroups.get(k).push(c.code);
}
const dupHits = [...dupGroups.entries()]
  .filter(([, v]) => v.length > 1)
  .map(([k, v]) => `${k}: ${v.join(", ")}`);
console.log(`[品質ガード] 画像なし公開カード: ${imagelessPubs.length} 件 / センチネル価格: ${sentinelHits.length} 件 / 販売<買取: ${inversionHits.length} 件（うち大幅逆転 ${severeHits.length - sentinelHits.length} 件） / 重複カード: ${dupHits.length} 件`);
if (imagelessPubs.length || severeHits.length || inversionHits.length || dupHits.length) {
  const guardLines = [];
  if (imagelessPubs.length) {
    guardLines.push(`画像なし公開カード ${imagelessPubs.length} 件（トップ欄から除外）: ` +
      imagelessPubs.map((c) => c.code).join(", "));
  }
  for (const l of dupHits) guardLines.push(`重複カード（要対応）: ${l}`);
  for (const l of severeHits) guardLines.push(`価格異常（要対応）: ${l}`);
  if (inversionHits.length) {
    guardLines.push(`販売<買取 ${inversionHits.length} 件: ` + inversionHits.join(" / "));
  }
  for (const l of guardLines) {
    // 目立つ警告は画像なしと価格異常（要対応）だけに絞る
    if (!l.startsWith("販売<買取")) console.log(`::warning::[品質ガード] ${l}`);
    console.warn(`⚠⚠⚠ [品質ガード] ${l}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `\n### ⚠ 品質ガード警告\n` +
        guardLines.map((l) => `- ${l}`).join("\n") + "\n");
    } catch { /* サマリー書き込み失敗はビルドを止めない */ }
  }
}

// 自前配信の内訳ログ: ローカルURLはファイル実在時にのみ付与
// するため、ソース欠落は構造上起きない。Scryfall リモート表示
// のままの件数を出し、自前配信化の進捗をビルドログで追う。
{
  const remotePubs = pubs.filter(
    (c) => c.scryfallImage && c.image_url === c.scryfallImage);
  console.log(`[画像] 公開カードの自前配信: ${pubs.length - remotePubs.length} 件 / Scryfallリモート表示: ${remotePubs.length} 件`);
}

const seriesGroups = new Map();
for (const c of pubs) {
  if (!seriesGroups.has(c.series)) seriesGroups.set(c.series, []);
  seriesGroups.get(c.series).push(c);
}
const seriesList = [...seriesGroups.entries()]
  .map(([key, members]) => ({
    key, members, name: members[0].series_name || key,
  }))
  .sort((a, b) => b.members.length - a.members.length ||
    a.name.localeCompare(b.name, "ja"));

const rarityGroups = new Map();
for (const c of pubs) {
  const r = c.rarity || "—";
  if (!rarityGroups.has(r)) rarityGroups.set(r, []);
  rarityGroups.get(r).push(c);
}
const rarityList = [...rarityGroups.entries()].sort((a, b) => {
  const ia = RARITY_ORDER.indexOf(a[0]);
  const ib = RARITY_ORDER.indexOf(b[0]);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
});

const recordDays = daysBetween(firstDate, today) + 1;
const todayStored = runs.filter((r) => r.date === today)
  .reduce((s, r) => s + r.stored, 0);

// MTG関連商品（楽天アフィリエイト）の静的厳選リスト。
// 日次収集には組み込まない。価格は調査時点の楽天市場の表示価格。
const RAKUTEN_GOODS = (() => {
  try {
    return JSON.parse(fs.readFileSync(
      path.join(BASE, "scripts", "rakuten_goods.json"), "utf8"));
  } catch { return { items: [] }; }
})();
const aflLink = (itemUrl) => {
  const id4 = RAKUTEN_GOODS.affiliate?.id4;
  if (!id4) return itemUrl;
  return "https://hb.afl.rakuten.co.jp/ichiba/" + id4 +
    "/?pc=" + encodeURIComponent(itemUrl) + "&link_type=hybrid_url";
};
const goodsHtml = (g) => `<div class="card goods"><a href="${aflLink(g.url)}" target="_blank" rel="sponsored nofollow noopener"><img class="goods-img" src="${esc(g.img)}" alt="${esc(g.name)}" width="150" height="150" loading="lazy"><div class="name">${esc(g.name)}</div><div class="price-row"><span class="price">${yen(g.price)}</span></div><div class="muted">${esc(g.shop)}</div></a></div>`;

// ---------- 指数 ----------
// MTG指数: 基準日（観測開始日）の基準価格上位100種を固定
// バスケットとし、各銘柄の価格比（当日価格/基準日価格）の単純
// 平均×100。基準日=100。価格は基準履歴（販売価格→フリマ相場→買取目安）を使う。
function buildIndex(members) {
  const dates = dateRange(firstDate, today);
  const series = dates.map((date) => {
    let sum = 0, n = 0;
    for (const m of members) {
      const v = valueAt(m.hist, date);
      if (v != null && m.basePrice > 0) { sum += v / m.basePrice; n++; }
    }
    return { date, value: n ? Math.round(sum / n * 10000) / 100 : null, n };
  });
  return series;
}
// 構成銘柄は公開カード（pubs）から選ぶ。画像欠落で公開除外した
// カードを指数ページに載せると、存在しないカードページへの
// リンク切れになるため（フォールバック処理参照）。
const indexMembers = [...pubs]
  .map((c) => { const h = baseHist(c); return { card: c, hist: h,
                 basePrice: valueAt(h, firstDate) }; })
  .filter((m) => m.basePrice != null)
  .sort((a, b) => b.basePrice - a.basePrice)
  .slice(0, INDEX_SIZE);
const indexSeries = buildIndex(indexMembers);
const indexNow = latest(indexSeries.filter((s) => s.value != null));
const indexPrev = indexSeries.length > 1
  ? indexSeries[indexSeries.length - 2] : null;

// ---------- レイアウト ----------
const CSS = `
.ad-slot{margin:18px 0;text-align:center;overflow:hidden;max-width:100%}\n.ad-slot ins.adsbygoogle{max-width:100%}\n*{box-sizing:border-box}
body{margin:0;font-family:"Hiragino Kaku Gothic ProN","Hiragino Sans",Meiryo,sans-serif;color:#26221c;background:#f6faf9;line-height:1.65}
a{color:#115e59;text-decoration:none}
a:hover{text-decoration:underline}
header{background:#fff;border-bottom:1px solid #cfe9e2}
.header-inner{max-width:1080px;margin:0 auto;padding:10px 16px;display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.site-title{font-size:19px;font-weight:800;color:#26221c;white-space:nowrap}
.site-title a{color:#26221c}
.site-title .accent{color:#0f766e}
.hero{max-width:1600px;margin:0 auto;line-height:0}
.hero img{width:100%;height:auto;display:block}
.site-title{display:none}
nav.main{display:flex;gap:4px;flex-wrap:wrap}
nav.main a{color:#44403c;font-size:14px;font-weight:600;padding:6px 12px;border-radius:999px}
nav.main a:hover{background:#f0fdfa;text-decoration:none}
nav.main a.active{background:#0d9488;color:#fff}
nav.main .nav-sep{flex-basis:100%;border-top:1px solid #cfe9e2;margin:6px 0 2px}
nav.main .nav-subhead{flex-basis:100%;font-size:11px;font-weight:700;color:#a8a29e;letter-spacing:.1em;padding:2px 12px 0}
nav.main a.nav-text{border-radius:10px}
.menu-btn{display:none;margin-left:auto;background:#fff;border:1px solid #cfe9e2;border-radius:10px;color:#44403c;font-size:18px;line-height:1;padding:8px 13px;cursor:pointer;font-family:inherit}
main{max-width:1080px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:24px;margin:6px 0 12px;line-height:1.4}
h2{font-size:18px;margin:30px 0 12px;display:flex;align-items:center;gap:8px}
h2::before{content:"";width:5px;height:20px;background:#0d9488;border-radius:3px}
.hero-panel{background:linear-gradient(135deg,#f0fdfa,#fff7ed);border:1px solid #99e5d4;border-radius:16px;padding:26px 24px;margin-bottom:8px}
.hero-panel h1{font-size:28px;margin:0 0 8px}
.hero-panel p{margin:0;color:#57534e;max-width:720px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:20px}
.stat{background:#fff;border:1px solid #e2f2ec;border-radius:12px;padding:12px 16px}
.stat .num{font-size:24px;font-weight:800;color:#115e59;line-height:1.2}
.stat .label{font-size:12px;color:#78716c}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(248px,1fr));gap:12px}
.hscroll{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;scroll-padding:0 16px;margin:0 -16px;padding:2px 16px 10px;scrollbar-width:none;-webkit-overflow-scrolling:touch}
.hscroll::-webkit-scrollbar{display:none}
.hscroll>.card{flex:none;scroll-snap-align:start}
.hscroll-cards>.card{width:min(232px,60vw)}
.hscroll-packs>.card{width:min(190px,52vw)}
.hscroll-goods>.card{width:min(168px,44vw)}
.goods a{text-decoration:none;color:inherit}
.goods-img{width:100%;height:auto;aspect-ratio:1;object-fit:contain;border-radius:6px;background:#fff}
.goods .name{font-size:.82rem;line-height:1.35;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.more-link{margin-left:auto;font-size:13px;font-weight:600;white-space:nowrap}
.card{background:#fff;border:1px solid #cfe9e2;border-radius:12px;padding:14px 16px;box-shadow:0 1px 3px rgba(80,20,50,.05)}
.card .name{font-weight:700;font-size:15px;line-height:1.45}
.card .code{font-size:11px;color:#a8a29e;font-family:monospace}
.card-top{display:flex;gap:10px;align-items:flex-start}
.card-main{min-width:0;flex:1}
.thumb{width:54px;height:76px;object-fit:cover;border-radius:6px;background:#eef7f4;border:1px solid #e2f2ec;flex:none}
.thumb-l{width:80px;height:113px;object-fit:cover;border-radius:8px;background:#eef7f4;border:1px solid #e2f2ec;flex:none}
.thumb-s{width:32px;height:45px;object-fit:cover;border-radius:4px;background:#eef7f4;border:1px solid #e2f2ec;vertical-align:middle;margin-right:8px}
.thumb-xs{width:20px;height:28px;object-fit:cover;border-radius:3px;vertical-align:middle;margin-right:5px}
.ph{display:inline-flex;align-items:center;justify-content:center;color:#c4a3b4;font-size:10px;text-align:center;line-height:1.3}
.card-photo{width:190px;max-width:62vw;height:auto;border-radius:10px;border:1px solid #cfe9e2;background:#eef7f4}
span.card-photo.ph{height:268px;font-size:12px;vertical-align:top}
.chip{display:inline-block;background:#f0fdfa;color:#115e59;border-radius:999px;padding:1px 9px;font-size:11px;margin:5px 4px 0 0}
.chip.rarity{background:#0d9488;color:#fff;font-weight:700}
.chip.series{background:#e7e5e4;color:#44403c}
.price-row{display:flex;justify-content:space-between;align-items:baseline;margin-top:7px;font-size:13px;color:#57534e}
.price-row b{font-size:17px;color:#26221c}
.chg{font-size:12px;font-weight:700;border-radius:6px;padding:1px 7px;white-space:nowrap}
.chg.up{background:#fee2e2;color:#b91c1c}
.chg.down{background:#dbeafe;color:#1d4ed8}
.chg.flat{background:#f5f5f4;color:#78716c}
.ptag{display:inline-block;background:#ede9fe;color:#5b21b6;border-radius:6px;padding:1px 6px;font-size:11px;font-weight:700;white-space:nowrap}
.badge{display:inline-block;border-radius:6px;padding:1px 8px;font-size:12px;font-weight:700;background:#e7e5e4;color:#44403c}
.badge.buy{background:#dcfce7;color:#166534}
.badge.fair{background:#fef9c3;color:#854d0e}
.badge.wait{background:#ffedd5;color:#9a3412}
.badge.high{background:#fee2e2;color:#991b1b}
.rank-badge{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:50%;background:#e7e5e4;color:#44403c;font-weight:800;font-size:13px;margin-right:8px;vertical-align:middle}
.rank-badge.r1{background:#0d9488;color:#fff}
.rank-badge.r2{background:#d6d3d1;color:#44403c}
.rank-badge.r3{background:#5eead4;color:#134e4a}
table{border-collapse:collapse;width:100%;background:#fff;font-size:14px;border-radius:12px;overflow:hidden}
@media(max-width:720px){table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}} /* 2026-12-10 文字バグ点検: スマホ幅で表が画面外へはみ出し文字が切れるのを防ぐ */
th,td{border-bottom:1px solid #e2f2ec;padding:8px 10px;text-align:left;vertical-align:middle}
th{background:#f0fdfa;font-size:12px;color:#78716c}
.muted{color:#78716c;font-size:13px}
.small{font-size:12px}
.panel{background:#fff;border:1px solid #cfe9e2;border-radius:12px;padding:16px}
.controls{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}
.controls input[type=search]{flex:1 1 240px;padding:10px 12px;font-size:16px;border:1px solid #ecd3de;border-radius:10px;background:#fff}
.controls select{padding:10px;font-size:14px;border:1px solid #ecd3de;border-radius:10px;background:#fff}
.btn{display:inline-block;background:#0d9488;color:#fff;font-weight:700;border:none;border-radius:10px;padding:9px 18px;font-size:14px;cursor:pointer}
.btn:hover{background:#0f766e;text-decoration:none}
.btn.ghost{background:#fff;color:#115e59;border:1px solid #0d9488}
.btn.mylist-on{background:#115e59;color:#fff}
.big-price{font-size:30px;font-weight:800;line-height:1.2}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
footer{background:#fff;border-top:1px solid #cfe9e2;padding:20px 16px 84px;font-size:12px;color:#78716c}
footer .inner{max-width:1080px;margin:0 auto}
footer nav{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px;font-size:13px}
.bottom-nav{display:none}
.spark{display:block;margin-top:8px}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:#57534e;margin:6px 0}
.legend .sw{display:inline-block;width:14px;height:4px;border-radius:2px;vertical-align:middle;margin-right:5px}
@media(max-width:720px){
  .site-title{font-size:16px}
  .hero-panel h1{font-size:22px}
  nav.main{display:none}
  .menu-btn{display:inline-block}
  nav.main.open{display:flex;flex-basis:100%;flex-direction:column;align-items:stretch;gap:2px;padding-top:8px}
  nav.main.open .nav-sep,nav.main.open .nav-subhead{flex-basis:auto}
  nav.main.open a{border-radius:10px;padding:9px 12px}
  footer{padding-bottom:96px}
  .bottom-nav{display:flex;position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #cfe9e2;z-index:60;padding:6px 4px calc(6px + env(safe-area-inset-bottom))}
  .bottom-nav a{flex:1;text-align:center;font-size:11px;font-weight:700;color:#78716c;padding:6px 2px;border-radius:8px}
  .bottom-nav a.active{color:#115e59;background:#f0fdfa}
  .bottom-nav a .ico{display:block;font-size:17px;line-height:1.2}
}
`;

const APP_JS = `
// マイリスト（localStorage）共通処理
(function(){
  var KEY = 'mtg-mylist';
  function load(){ try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch(e){ return []; } }
  function save(list){ try { localStorage.setItem(KEY, JSON.stringify(list)); } catch(e){} }
  window.MtgMylist = {
    list: load,
    has: function(code){ return load().indexOf(code) >= 0; },
    toggle: function(code){
      var list = load(); var i = list.indexOf(code);
      if (i >= 0) list.splice(i,1); else list.push(code);
      save(list); return i < 0;
    }
  };
  function paint(btn){
    var on = window.MtgMylist.has(btn.getAttribute('data-mylist'));
    btn.textContent = on ? '★ ポートフォリオ登録済み' : '☆ ポートフォリオに追加';
    btn.classList.toggle('mylist-on', on);
  }
  document.querySelectorAll('[data-mylist]').forEach(function(btn){
    paint(btn);
    btn.addEventListener('click', function(){
      window.MtgMylist.toggle(btn.getAttribute('data-mylist'));
      paint(btn);
    });
  });
})();
// モバイル用メニュー開閉（720px以下でのみボタンが表示される）
(function(){
  var btn = document.getElementById('menu-btn');
  var nav = document.getElementById('main-nav');
  if (!btn || !nav) return;
  btn.addEventListener('click', function(){
    var open = nav.classList.toggle('open');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('aria-label', open ? 'メニューを閉じる' : 'メニューを開く');
    btn.textContent = open ? '✕' : '☰';
  });
})();
`;

function navHtml(active) {
  const items = [
    ["home", "/", "ホーム"],
    ["all", "/all-card/", "カード一覧"],
    ["index", "/chart-index/", "指数"],
    ["mylist", "/mylist/", "ポートフォリオ"],
  ];
  // ユーティリティ/法務系はメニュー（サイドバー相当）に集約し、
  // トップページ本体には出さない（2026-12-06 社長指示）。
  // 2026-12-08 追加（社長指示）：姉妹サイトと案内もメニューへ集約する。
  // 既存メニュー項目の配置は変えず、追加分はポケカ相場方式のグループ
  // （区切り線＋小見出し＋テキスト行）で足す。姉妹サイトは今後増えて
  // いく前提で、1サイト1リンクの行を足すだけの形にする。
  const sisterGroup = `<div class="nav-sep"></div><div class="nav-subhead">姉妹サイト</div>`
    + SISTER_SITES.filter((s) => s.key !== "mtg")
        .map((s) => `<a class="nav-text" href="${s.url}">${s.name}</a>`).join("");
  const infoItems = [
    ["/about/", "このサイトについて"],
    ["/chart-index/about/", "指数の説明"],
    ["/pr/", "PR表記"],
    ["/privacy/", "プライバシーポリシー"],
    ["/contact/", "お問い合わせ"],
  ];
  const infoGroup = `<div class="nav-sep"></div>`
    + infoItems.map(([href, label]) =>
        `<a class="nav-text" href="${href}">${label}</a>`).join("");
  const main = items.map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}>${label}</a>`
  ).join("") + sisterGroup + infoGroup;
  const icons = { home: "⌂", all: "▦", index: "↗", mylist: "★" };
  const bottom = items.map(([k, href, label]) =>
    `<a href="${href}"${k === active ? ' class="active"' : ""}><span class="ico">${icons[k]}</span>${label}</a>`
  ).join("");
  return { main, bottom };
}

// ---------- アセット版数（キャッシュバスター） ----------
// 版数は「ビルド日＋内容の SHA-256 先頭8桁」で機械生成する。
// 手書き版数（?v=20261206-2 等）は、修正時に上げ忘れると端末キャッシュの
// 古い app.js が残り続け、直したはずの不具合が「直っていない」ように
// 見える事故になる（2026-12-07 マイリスト★: CSS の版数だけ上げて
// app.js を上げ忘れた）。内容が変われば URL が必ず変わり、日次ビルド
// でもビルド日成分で毎日 URL が更新される。
const ASSET_DAY = today.replaceAll("-", "");
const assetVer = (s) =>
  ASSET_DAY + "-" + createHash("sha256").update(s).digest("hex").slice(0, 8);
const CSS_V = assetVer(CSS);
const APP_V = assetVer(APP_JS);
const ICON_DIR_V = path.join(BASE, "assets", "icon");
const ICON_SRC_TEXT = fs.existsSync(ICON_DIR_V)
  ? fs.readdirSync(ICON_DIR_V).filter((f) => f.endsWith(".b64")).sort()
      .map((f) => fs.readFileSync(path.join(ICON_DIR_V, f), "utf8")).join("")
  : "";
const ICON_V = assetVer(ICON_SRC_TEXT);

function layout({ title, desc, path: p, body, active = "",
                  extraHead = "", topPage = false }) {
  const fullTitle = title ? `${title} | ${SITE}` : SITE;
  const nav = navHtml(active);
  // フッターには案内リンク・出典/免責文を置かない（2026-12-08 社長指示）。
  // 案内リンクはメニュー（navHtml）へ移設し、出典・免責の文章は
  // /about/ ページに集約した。フッター要素自体は下部ナビとの
  // クリアランス（padding）のため残す。
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${ORIGIN}${p}">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE}">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"${SITE}","url":"${ORIGIN}/"}</script>
<link rel="stylesheet" href="/style.css?v=${CSS_V}">
<link rel="icon" href="/favicon.ico?v=${ICON_V}" sizes="any">
<link rel="icon" type="image/png" href="/favicon.png?v=${ICON_V}">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_V}">
<link rel="manifest" href="/site.webmanifest?v=${ICON_V}">
<meta name="theme-color" content="#0d9488">
${extraHead}${ADSENSE_CODE ? ADSENSE_CODE + "\n" : ""}</head>
<body>
<header><div class="hero"><a href="/"><img src="/assets/header.webp" alt="${SITE}"></a></div><div class="header-inner">
<div class="site-title"><a href="/">MTG<span class="accent">買取＆相場</span>観測所</a></div>
<button class="menu-btn" id="menu-btn" type="button" aria-label="メニューを開く" aria-expanded="false" aria-controls="main-nav">☰</button>
<nav class="main" id="main-nav">${nav.main}</nav>
</div></header>
<main>
${adSlotDiv("top")}${bodyWithMidAd(body)}
${adSlotDiv("bottom")}</main>
<footer><div class="inner">
</div></footer>
<nav class="bottom-nav">${nav.bottom}</nav>
<script src="/assets/app.js?v=${APP_V}"></script>
</body>
</html>`;
}

// ---------- 表示ヘルパー ----------
function chgBadge(pct, label = "") {
  if (pct == null) return "";
  const cls = pct > 0.05 ? "up" : pct < -0.05 ? "down" : "flat";
  const arrow = pct > 0.05 ? "▲" : pct < -0.05 ? "▼" : "―";
  const sign = pct > 0 ? "+" : "";
  return `<span class="chg ${cls}">${label}${arrow}${sign}${pct.toFixed(1)}%</span>`;
}
function sparkline(hist, w = 200, h = 40, color = "#0d9488") {
  if (!hist.length) return "";
  const dates = dateRange(hist[0].date, today);
  const vals = dates.map((d) => valueAt(hist, d)).filter((v) => v != null);
  if (vals.length < 2) {
    return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><line x1="2" y1="${h / 2}" x2="${w - 2}" y2="${h / 2}" stroke="#e7e5e4" stroke-width="2" stroke-dasharray="4 4"/></svg>`;
  }
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) =>
    `${(2 + i / (vals.length - 1) * (w - 4)).toFixed(1)},${(h - 3 - (v - min) / span * (h - 6)).toFixed(1)}`);
  const up = vals[vals.length - 1] >= vals[0];
  const stroke = color || (up ? "#dc2626" : "#2563eb");
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts.join(" ")}" fill="none" stroke="${stroke}" stroke-width="2"/></svg>`;
}
// サムネイルの表示サイズ（クラス→[幅, 高さ] px）。ラブカ観測所と
// 同じ理由（端末側の古いCSSキャッシュ対策）で、width/height 属性＋
// インライン style でも img に直接持たせる。
const THUMB_SIZE = {
  thumb: [54, 76], "thumb-l": [80, 113],
  "thumb-s": [32, 45], "thumb-xs": [20, 28],
};
function thumbHtml(item, cls = "thumb") {
  const s = THUMB_SIZE[cls];
  const sizeAttr = s
    ? ` width="${s[0]}" height="${s[1]}" style="width:${s[0]}px;height:${s[1]}px;object-fit:cover"`
    : "";
  const phStyle = s
    ? ` style="width:${s[0]}px;height:${s[1]}px;display:inline-flex;align-items:center;justify-content:center"`
    : "";
  if (item.image_url) {
    return `<img class="${cls}" src="${esc(item.image_url)}" alt="${esc(item.name)}" loading="lazy"${sizeAttr}>`;
  }
  return `<span class="${cls} ph"${phStyle}>画像なし</span>`;
}
function chipsHtml(c) {
  return `<span class="chip rarity">${esc(rarityLabel(c.rarity))}</span>` +
    `<span class="chip">${esc(c.series_name)}</span>` +
    (c.variant ? `<span class="chip">${esc(c.variant)}</span>` : "");
}
// 判定バッジの描画。key="none"（価格未取得）は描画しない（2026-12-08
// 社長指示：在庫が無いだけなのに当サイトのエラーのように見えるため）。
// 判定そのもの（judge() の key/label の計算）は従来どおりで、変えるのは
// 描画だけ。
function judgeBadge(j, extra = "") {
  return j.key === "none" ? ""
    : `<span class="badge ${j.key}"${extra}>${esc(j.label)}</span>`;
}
function cardHtml(c, rank = null, thumbCls = "thumb", trend = null) {
  const bh = baseHist(c);
  // トレンド欄から呼ばれた場合のバッジ: 選定に使った期間（前日比 or
  // 週間比）の変動率を表示し、週間比のカードには「週間」タグを付ける。
  // 通常表示は従来どおり前日比（chg1）。
  const trendBadge = trend
    ? chgBadge(trend.pct) + (trend.weekly ? ` <span class="ptag">週間</span>` : "")
    : chgBadge(c.chg1);
  const sellRow = `<div class="price-row"><span>販売価格（カードラボ）</span><b>${c.sellClabo ? yen(c.sellClabo.price) : "—"}</b></div>`;
  const buyRow = `<div class="price-row"><span>${buyLabel(c)}</span><b>${buyOf(c) ? yen(buyOf(c).price) : "—"}</b></div>`;
  return `<div class="card">
<div class="card-top">${thumbHtml(c, thumbCls)}<div class="card-main">
<div class="name">${rank != null ? `<span class="rank-badge${rank <= 3 ? " r" + rank : ""}">${rank}</span>` : ""}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a></div>
<div class="code">${esc(c.card_code)}${c.variant ? "（" + esc(c.variant) + "）" : ""}</div>
${chipsHtml(c)}
</div></div>
<div class="price-row"><span>フリマ相場</span><span><b>${c.furima ? yen(c.furima.price) : "—"}</b> ${trendBadge}</span></div>
<div class="price-row"><span>出品数</span><b>${c.fstat ? c.fstat.count + "件" : "—"}</b></div>
${sellRow}
${buyRow}
${sparkline(bh)}
${c.judge.key === "none" ? "" : `<div style="margin-top:8px">${judgeBadge(c.judge)}</div>`}
</div>`;
}
// 価格チャート（軸ラベル付き）。series: [{label,color,hist}]
function priceChart(series, { height = 220 } = {}) {
  const all = series.flatMap((s) => s.hist);
  if (!all.length) return "";
  const W = 880, H = height, PL = 74, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  // 記録が当日分しかない系列でも繰り越しの線が引けるよう、その
  // 場合のみ右端を1日分広げる（2026-12-07 アイプリで発生）。
  const needsPad = series.some((s) => {
    const r = s.hist.filter((h) => h.price != null);
    return r.length && r[0].date >= today;
  });
  const t1 = Math.max(Date.parse(today), t0 + 86400000) + (needsPad ? 86400000 : 0);
  const prices = all.map((h) => h.price).filter((v) => v != null);
  if (!prices.length) return "";
  let min = Math.min(...prices), max = Math.max(...prices);
  if (min === max) { min = Math.floor(min * 0.9); max = Math.ceil(max * 1.1) || 1; }
  const pad = (max - min) * 0.08;
  min = Math.max(0, min - pad); max = max + pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (p) => PT + (1 - (p - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#e2f2ec"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#a8a29e" text-anchor="end">${yen(Math.round(v))}</text>`;
  }).join("");
  // 描画は「最後に価格が付いた記録を当日まで繰り越し」で行う。
  // 変化日だけ記録する方式では記録1件の系列が1点ポリラインになり
  // 線が見えなくなる事故があった（2026-12-07 社長指摘・比較ページ）。
  // NULL 行は価格なしへの状態変化マーカーで価格の「記録」ではない
  // ため読み飛ばし、実記録点にはドットを打って判読可能にする。
  const lines = series.map((s) => {
    const recs = s.hist.filter((h) => h.price != null);
    if (!recs.length) return "";
    const chartVal = (d) => {
      let v = null;
      for (const h of s.hist) {
        if (h.date > d) break;
        if (h.price != null) v = h.price;
      }
      return v;
    };
    const dates = dateRange(recs[0].date, recs[0].date >= today ? addDays(today, 1) : today);
    const pts = dates.map((d) => `${x(d).toFixed(1)},${y(chartVal(d)).toFixed(1)}`);
    const dots = recs.map((h) =>
      `<circle cx="${x(h.date).toFixed(1)}" cy="${y(h.price).toFixed(1)}" r="4" fill="${s.color}" stroke="#fff" stroke-width="1.5"/>`);
    return `<polyline points="${pts.join(" ")}" fill="none" stroke="${s.color}" stroke-width="2.5"/>${dots.join("")}`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="価格推移グラフ">
${grid}${lines}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#a8a29e">${firstDate}</text>
<text x="${x(today)}" y="${H - 6}" font-size="11" fill="#a8a29e" text-anchor="end">${today}</text>
</svg>
<div class="legend">${series.filter((s) => s.hist.length).map((s) =>
  `<span><span class="sw" style="background:${s.color}"></span>${esc(s.label)}</span>`).join("")}</div>`;
}
// 指数チャート。series: [{date, value}]
function indexChart(series, color = "#0f766e") {
  const pts0 = series.filter((s) => s.value != null);
  if (!pts0.length) return "";
  const W = 880, H = 240, PL = 56, PR = 12, PT = 12, PB = 26;
  const t0 = Date.parse(firstDate);
  const t1 = Math.max(Date.parse(today), t0 + 86400000);
  let min = Math.min(...pts0.map((s) => s.value));
  let max = Math.max(...pts0.map((s) => s.value));
  if (min === max) { min -= 1; max += 1; }
  const pad = (max - min) * 0.15;
  min -= pad; max += pad;
  const x = (d) => PL + (Date.parse(d) - t0) / (t1 - t0) * (W - PL - PR);
  const y = (v) => PT + (1 - (v - min) / (max - min)) * (H - PT - PB);
  const grid = [0, 0.5, 1].map((f) => {
    const v = min + (max - min) * f;
    return `<line x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}" stroke="#e2f2ec"/><text x="${PL - 6}" y="${y(v) + 4}" font-size="11" fill="#a8a29e" text-anchor="end">${v.toFixed(1)}</text>`;
  }).join("");
  const pts = pts0.map((s) => `${x(s.date).toFixed(1)},${y(s.value).toFixed(1)}`);
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;background:#fff" role="img" aria-label="指数推移グラフ">
${grid}
<line x1="${PL}" y1="${y(100)}" x2="${W - PR}" y2="${y(100)}" stroke="#d6d3d1" stroke-dasharray="4 4"/>
<polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="2.5"/>
${pts0.map((s) => `<circle cx="${x(s.date).toFixed(1)}" cy="${y(s.value).toFixed(1)}" r="4" fill="${color}" stroke="#fff" stroke-width="1.5"/>`).join("")}
<text x="${PL}" y="${H - 6}" font-size="11" fill="#a8a29e">${firstDate}</text>
<text x="${W - PR}" y="${H - 6}" font-size="11" fill="#a8a29e" text-anchor="end">${today}</text>
</svg>`;
}

function writePage(relPath, html) {
  const full = path.join(DIST, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, html);
}
const sitemapUrls = [];
function page(relPath, urlPath, title, desc, body, opts = {}) {
  writePage(relPath, layout({ title, desc, path: urlPath, body, ...opts }));
  sitemapUrls.push(urlPath);
}

// ---------- トップ ----------
const byFurimaDesc = [...pubs].sort((a, b) =>
  (b.furima?.price ?? 0) - (a.furima?.price ?? 0));
const bySellDesc = [...pubs].sort((a, b) =>
  (b.sellClabo?.price ?? 0) - (a.sellClabo?.price ?? 0));
const byBuyPbDesc = [...pubs].sort((a, b) =>
  (b.buyPb?.price ?? 0) - (a.buyPb?.price ?? 0));
const byBuyDesc = [...pubs].sort((a, b) =>
  (buyOf(b)?.price ?? 0) - (buyOf(a)?.price ?? 0));
// 総合ランキング用：出典をまたいで各カードの最高記録価格を採用し、出典を明記する
// （2026-12-09 社長指示。Black Lotus 735万円が買取目安の表に埋もれる問題への対応）
for (const c of pubs) {
  const cand = [
    { label: "販売価格（カードラボ）", price: c.sellClabo?.price },
    { label: "買取価格（晴れる屋）", price: c.buyReal?.price },
    { label: "買取目安（PRICE BASE）", price: c.buyPb?.price },
    { label: "フリマ相場（中央値）", price: c.furima?.price },
  ].filter((x) => x.price != null);
  c.overall = cand.length ? cand.reduce((a, b) => (b.price > a.price ? b : a)) : null;
}
const byOverallDesc = [...pubs].sort((a, b) =>
  (b.overall?.price ?? 0) - (a.overall?.price ?? 0));
const movers = pubs.filter((c) => c.hasImage && c.chg1 != null && Math.abs(c.chg1) > 0.05);
// 高騰/下落は符号で分けてから並べる。混在プールの両端を切ると、片方向の
// 該当が8件未満（0件の日は特に）の日に反対向きのカードが混入する
// （2026-12-08 ラブカで社長発見：下落トレンド1位に +20.0% の上昇カード）。
// バッジ（chg1 の符号）と欄の向きが常に一致するよう、選定時点で分離する。
// 週間比での補充（2026-12-08 社長決定）: 前日比だけでは片方向が 0 件に
// なる日があり欄が空くため、前日比で 8 件に足りない分は週間比（chg7）
// から同符号のカードを変動幅順に補充する。chg7 は changePct(hist, 7) で
// 「7日前以前で最も新しい記録価格」と最新価格の比較（履歴が7日に満た
// ないカードは null で対象外）。前日比で載ったカードは重複させない。
// 補充カードはバッジ％を週間比に合わせ、「週間」タグで区別する
// （cardHtml の trend 引数）。選定結果は {c, pct, weekly} の配列。
const TREND_MAX = 8;
function trendPicks(sign) {
  const inSign = (v) => v != null && (sign > 0 ? v > 0.05 : v < -0.05);
  const picks = movers.filter((c) => inSign(c.chg1))
    .sort((a, b) => Math.abs(b.chg1) - Math.abs(a.chg1))
    .slice(0, TREND_MAX)
    .map((c) => ({ c, pct: c.chg1, weekly: false }));
  if (picks.length < TREND_MAX) {
    const used = new Set(picks.map((p) => p.c.code));
    const fill = pubs.filter((c) =>
      c.hasImage && !used.has(c.code) && inSign(c.chg7f))
      .sort((a, b) => Math.abs(b.chg7f) - Math.abs(a.chg7f));
    for (const c of fill) {
      if (picks.length >= TREND_MAX) break;
      picks.push({ c, pct: c.chg7f, weekly: true });
    }
  }
  return picks;
}
const risers = trendPicks(1);
const fallers = trendPicks(-1);
// 空欄パネルの出し分け: 前日比・週間比のどちらかで変動が記録されて
// いれば「ありませんでした」、どちらの変動も無い観測初期だけ案内文。
const anyTrendMove = pubs.some((c) => c.hasImage &&
  ((c.chg1 != null && Math.abs(c.chg1) > 0.05) ||
   (c.chg7f != null && Math.abs(c.chg7f) > 0.05)));
// 価格変化が一度でも記録されたか（プレースホルダ文の出し分け用）。
// 変化の記録があるのに「記録され次第表示します」と出すのは誤り
// （2026-12-10 社長指摘）。anyTrendMove が false でも、記録自体は
// 存在するケース（変動が相殺されて現在値が開始時点と同水準等）を
// 拾うため、履歴そのものを見る。
const anyRecordedChange = pubs.some((c) => {
  const prices = baseHist(c).filter((h) => h.price != null)
    .map((h) => h.price);
  return prices.length > 1 &&
    Math.min(...prices) !== Math.max(...prices);
});
// 再発防止ガード: 履歴が2日以上あり価格変化の記録も存在するのに、
// トレンドが両方向とも空なら生成ロジック側の異常として警告する。
if (recordDays >= 2 && anyRecordedChange &&
    risers.length === 0 && fallers.length === 0) {
  console.warn("⚠⚠⚠ [品質ガード] 価格変化の記録があるのに高騰・下落トレンドが両方とも空です（トレンド生成ロジックの異常の可能性）");
}

const newest = [...pubs].filter((c) => c.hasImage).sort((a, b) =>
  b.first_seen.localeCompare(a.first_seen) ||
  (b.basePrice ?? 0) - (a.basePrice ?? 0)).slice(0, 8);
const furimaCovered = pubs.filter((c) => c.furima).length;
const indexChg = indexNow && indexPrev?.value
  ? (indexNow.value - indexPrev.value) / indexPrev.value * 100 : null;

// ---------- 姉妹サイト相互リンク（2026-12-07 社長承認、2026-12-08 拡張） ----------
// リンクはメニュー（navHtml）にのみ置く（2026-12-08 社長指示で本文の
// カード枠は廃止。姉妹サイトが今後増えていくため）。
// 2026-12-08 社長指示で相互リンク網を拡張：アイプリ観測所（2026-12-07公開済み）と
// 本家ブログ「黒うさぎの秘密のアトリエ」・「ポイ活ラボ」を追加。AIブログは対象外。
const SISTER_SITES = [
  { key: "rabuka", name: "ラブカ買取＆販売価格観測所", url: "https://rabuka.kurousagi-investor.com/", desc: "ラブライブ！カードゲーム（ラブカ）の販売価格・買取目安を毎日記録" },
  { key: "horoka", name: "ホロカ買取＆販売価格観測所", url: "https://horoka.kurousagi-investor.com/", desc: "ホロライブ オフィシャルカードゲーム（ホロカ）の販売価格・買取目安を毎日記録" },
  { key: "aikatsu", name: "アイカツカード買取＆相場観測所", url: "https://aikatsu.kurousagi-investor.com/", desc: "アイカツカードのフリマ相場・買取価格を毎日記録" },
  { key: "shadoba", name: "シャドバ買取＆相場観測所", url: "https://shadoba.kurousagi-investor.com/", desc: "シャドウバースエボルヴ（シャドバ）の販売価格・買取目安を毎日記録" },
  { key: "aipri", name: "アイプリカード買取＆相場観測所", url: "https://aipri.kurousagi-investor.com/", desc: "アイプリカードの買取価格・フリマ相場を毎日記録" },
  { key: "mtg", name: "MTG買取＆相場観測所", url: "https://mtg.kurousagi-investor.com/", desc: "マジック：ザ・ギャザリング（MTG）の買取価格・販売価格を毎日記録" },
  { key: "motorola", name: "モトローラ買取＆販売価格観測所", url: "https://motorola.kurousagi-investor.com/", desc: "モトローラ製スマートフォンの買取価格・販売価格を毎日記録" },
  { key: "gundam", name: "ガンダムカード買取＆販売価格観測所", url: "https://gundam.kurousagi-investor.com/", desc: "ガンダムカードゲーム（GCG）の買取価格・販売価格・フリマ相場を毎日記録" },
  { key: "pixel", name: "Google Pixel買取＆販売価格観測所", url: "https://pixel.kurousagi-investor.com/", desc: "Google Pixelスマートフォンの買取価格・販売価格を毎日記録" },
  { key: "galaxy", name: "Galaxy買取＆販売価格観測所", url: "https://galaxy.kurousagi-investor.com/", desc: "Galaxyスマートフォンの買取価格・販売価格を毎日記録" },
  { key: "xperia", name: "Xperia買取＆販売価格観測所", url: "https://xperia.kurousagi-investor.com/", desc: "Xperiaスマートフォンの買取価格・販売価格を毎日記録" },
  { key: "digimon", name: "デジモンカード買取＆販売価格観測所", url: "https://digimon.kurousagi-investor.com/", desc: "デジモンカードゲームの買取価格・販売価格を毎日記録" },
  { key: "honke", name: "黒うさぎの秘密のアトリエ", url: "https://kurousagi-investor.com/", desc: "運営者の本家ブログ。資産運用とセミリタイアの記録" },
  { key: "poikatsu", name: "ポイ活ラボ", url: "https://poikatsu-lab.blog/", desc: "ポイ活のお得な紹介プログラムを横断比較するサイト" },
];


// ---------- クライアント用データ ----------
const clientData = {
  generated: today,
  cards: pubs.map((c) => ({
    code: c.code, name: c.name, nameEn: c.name_en || "",
    nameJa: c.name_ja || "",
    rarity: rarityLabel(c.rarity), rarityKey: c.rarity || "—",
    variant: c.variant || "",
    cardCode: c.card_code,
    img: c.image_url ?? null,
    series: c.series_name, seriesKey: c.series,
    furima: c.furima?.price ?? null,
    mean: c.fstat?.mean ?? null,
    count: c.fstat ? c.fstat.count : null,
    sellClabo: c.sellClabo?.price ?? null,
    buyReal: c.buyReal?.price ?? null, buyPb: c.buyPb?.price ?? null,
    chg1: c.chg1, chg7: c.chg7, chg30: c.chg30,
    // key="none"（価格未取得）のラベルはクライアントへも渡さない
    judgeKey: c.judge.key, judgeLabel: c.judge.key === "none" ? "" : c.judge.label,
    url: `/card/${slug(c.code)}/`,
    hist: baseHist(c).map((h) => [h.date, h.price]),
  })),
};
const CARDS_DATA_JS =
  "window.MTG_DATA = " + JSON.stringify(clientData) + ";\n";
const DATA_V = assetVer(CARDS_DATA_JS);

page("index.html", "/", "",
  `マジック：ザ・ギャザリング（MTG）の買取価格・販売価格・フリマ相場を毎日記録。収録${pubs.length}種、価格指数・高騰下落ランキング・買い時判定。`,
  `<div class="hero-panel">
<h1>MTGの相場を、ひと目でチェック</h1>
<p>マジック：ザ・ギャザリング（MTG）のカードについて、晴れる屋の買取価格・カードラボの販売価格・PRICE BASEの買取目安・Yahoo!フリマの出品相場を毎日記録し、価格の推移・高騰下落トレンド・買い時をカード別に確認できます。同名カードでも版（セット）・言語・Foilごとに分けて記録します。記録は${firstDate}開始、現在${recordDays}日分です。</p>
<div class="stats">
<div class="stat"><div class="num">${pubs.length.toLocaleString()}</div><div class="label">収録カード（種）</div></div>
<div class="stat"><div class="num">${furimaCovered.toLocaleString()}</div><div class="label">フリマ相場が立ったカード（種）</div></div>
<div class="stat"><div class="num">${todayStored.toLocaleString()}</div><div class="label">本日の変動記録（件）</div></div>
<div class="stat"><div class="num">${indexNow ? indexNow.value.toFixed(2) : "—"}</div><div class="label">MTG指数 ${chgBadge(indexChg)}</div></div>
<div class="stat"><div class="num">${recordDays}日</div><div class="label">観測日数（更新中）</div></div>
</div>
</div>

<h2>総合高額ランキング</h2>
<div class="cards">${byOverallDesc.filter((c) => c.overall && c.hasImage).slice(0, 12).map((c, i) => cardHtml(c, i + 1, "thumb-l")).join("")}</div>
<p><a href="/ranking/">高額ランキングをもっと見る →</a>　<a href="/all-card/">カード一覧で探す →</a></p>

<h2>高騰トレンド（${risers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${risers.length
    ? `<div class="cards">${risers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が上昇したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します（高騰・下落は履歴2日目以降に有効化）。`}</div>`}

<h2>下落トレンド（${fallers.some((p) => p.weekly) ? "前日比＋週間" : "前日比"}）</h2>
${fallers.length
    ? `<div class="cards">${fallers.map((p, i) => cardHtml(p.c, i + 1, "thumb", p)).join("")}</div>`
    : `<div class="panel muted">${anyTrendMove || anyRecordedChange ? "前日比で価格が下落したカードはありませんでした。" : `観測${recordDays}日目のため、変動ランキングは価格の変化が記録され次第表示します。`}</div>`}

<h2>新着収録カード<a class="more-link" href="/all-card/">もっと見る</a></h2>
<div class="hscroll hscroll-cards">${newest.map((c) => cardHtml(c)).join("")}</div>

<h2>セットから探す<a class="more-link" href="/series/">もっと見る</a></h2>
<div class="hscroll hscroll-packs">${seriesList.map((p) =>
  `<div class="card"><div class="name"><a href="/series/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>

<h2>レアリティから探す<a class="more-link" href="/rarity/">もっと見る</a></h2>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${raritySlug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>
${(RAKUTEN_GOODS.items || []).length ? `<h2>MTG関連商品</h2>
<div class="hscroll hscroll-goods">${(RAKUTEN_GOODS.items || []).map((g) => goodsHtml(g)).join("")}</div>` : ""}`,
  { active: "home", topPage: true });

// ---------- カード一覧 ----------
page("all-card/index.html", "/all-card/", "カード一覧",
  `MTGカード収録${pubs.length}種の買取価格・販売価格・フリマ相場一覧。検索・セット/レアリティ絞り込み・価格/変動率ソート。`,
  `<h1>カード一覧</h1>
<p class="muted">価格が記録された${pubs.length}種を収録。価格は${today}時点の記録です。</p>
<div class="controls">
<input type="search" id="q" placeholder="カード名・型番で検索（例：稲妻 / MH3-281）" aria-label="カード検索">
<select id="pack" aria-label="セットで絞り込み"><option value="">すべてのセット</option>${seriesList.map((p) =>
  `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join("")}</select>
<select id="rarity" aria-label="レアリティで絞り込み"><option value="">すべてのレアリティ</option>${rarityList.map(([r]) =>
  `<option value="${esc(r)}">${esc(rarityLabel(r))}</option>`).join("")}</select>
<select id="sort" aria-label="並び替え">
<option value="furima-desc">フリマ相場が高い順</option>
<option value="furima-asc">フリマ相場が安い順</option>
<option value="buy-desc">買取価格が高い順</option>
<option value="chg-desc">変動率（前日比）が高い順</option>
<option value="chg-asc">変動率（前日比）が低い順</option>
<option value="name">名前順</option>
</select>
</div>
<p class="muted" id="count"></p>
<div class="cards" id="results"></div>
<p style="text-align:center;margin-top:18px"><button class="btn ghost" id="more" type="button">もっと見る</button></p>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
  var DATA = window.MTG_DATA.cards;
  var q = document.getElementById('q'), pack = document.getElementById('pack'),
      rarity = document.getElementById('rarity'), sort = document.getElementById('sort'),
      results = document.getElementById('results'), count = document.getElementById('count'),
      more = document.getElementById('more');
  var shown = 60, current = DATA;
  function yen(n){ return n==null ? '—' : '¥' + n.toLocaleString('ja-JP'); }
  function chg(p){
    if (p==null) return '';
    var cls = p>0.05?'up':p<-0.05?'down':'flat';
    var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
    return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
  }
  function spark(hist){
    if (!hist || hist.length<2) return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><line x1="2" y1="20" x2="198" y2="20" stroke="#e7e5e4" stroke-width="2" stroke-dasharray="4 4"/></svg>';
    var vals = hist.map(function(h){return h[1];});
    var min = Math.min.apply(null,vals), max = Math.max.apply(null,vals), span = (max-min)||1;
    var pts = vals.map(function(v,i){ return (2+i/(vals.length-1)*196).toFixed(1)+','+(37-(v-min)/span*34).toFixed(1); }).join(' ');
    return '<svg class="spark" width="200" height="40" viewBox="0 0 200 40"><polyline points="'+pts+'" fill="none" stroke="#0d9488" stroke-width="2"/></svg>';
  }
  function thumb(c){
    return c.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+c.img+'" alt="" loading="lazy">'
                 : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
  }
  function buyOf(c){ return c.buyReal != null ? c.buyReal : c.buyPb; }
  function buyLabel(c){ return c.buyReal != null ? '買取価格' : '買取目安'; }
  function render(){
    count.textContent = current.length + '件';
    results.innerHTML = current.slice(0, shown).map(function(c){
      return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
      '<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
      '<div class="code">'+c.cardCode+'</div>' +
      '<span class="chip rarity">'+c.rarity+'</span><span class="chip">'+c.series+'</span></div></div>' +
      '<div class="price-row"><span>フリマ相場</span><span><b>'+yen(c.furima)+'</b> '+chg(c.chg1)+'</span></div>' +
      '<div class="price-row"><span>出品数</span><b>'+(c.count==null?'—':c.count+'件')+'</b></div>' +
      '<div class="price-row"><span>販売価格</span><b>'+yen(c.sellClabo)+'</b></div>' +
      '<div class="price-row"><span>'+buyLabel(c)+'</span><b>'+yen(buyOf(c))+'</b></div>' +
      spark(c.hist) +
      (c.judgeKey==='none' ? '' : '<div style="margin-top:8px"><span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span></div>')+'</div>';
    }).join('');
    more.style.display = current.length > shown ? '' : 'none';
  }
  function apply(){
    var s = q.value.trim().toLowerCase();
    current = DATA.filter(function(c){
      if (pack.value && c.seriesKey !== pack.value) return false;
      if (rarity.value && c.rarityKey !== rarity.value) return false;
      if (s && c.name.toLowerCase().indexOf(s)<0 && c.cardCode.toLowerCase().indexOf(s)<0 &&
          c.nameEn.toLowerCase().indexOf(s)<0 && c.nameJa.toLowerCase().indexOf(s)<0 &&
          c.rarity.toLowerCase()!==s && c.series.toLowerCase().indexOf(s)<0) return false;
      return true;
    });
    var key = sort.value;
    current.sort(function(a,b){
      if (key==='furima-desc') return (b.furima??-1)-(a.furima??-1);
      if (key==='furima-asc') return (a.furima??1e12)-(b.furima??1e12);
      if (key==='buy-desc') return (buyOf(b)??-1)-(buyOf(a)??-1);
      if (key==='chg-desc') return (b.chg1??-1e9)-(a.chg1??-1e9);
      if (key==='chg-asc') return (a.chg1??1e9)-(b.chg1??1e9);
      return a.name.localeCompare(b.name,'ja');
    });
    shown = 60;
    render();
  }
  [q,pack,rarity,sort].forEach(function(el){ el.addEventListener('input', apply); el.addEventListener('change', apply); });
  more.addEventListener('click', function(){ shown += 60; render(); });
  apply();
})();
</script>`,
  { active: "all" });

// ---------- 指数 ----------
function indexStats(series) {
  const vals = series.filter((s) => s.value != null);
  if (!vals.length) return "";
  const cur = vals[vals.length - 1].value;
  const chg = (days) => {
    const past = vals.filter((s) => s.date <= addDays(today, -days)).pop();
    if (!past || vals[0].date > addDays(today, -days)) return null;
    return (cur - past.value) / past.value * 100;
  };
  return `<div class="stats">
<div class="stat"><div class="num">${cur.toFixed(2)}</div><div class="label">現在値（${today}）</div></div>
<div class="stat"><div class="num">${chgBadge(chg(1)) || "—"}</div><div class="label">前日比</div></div>
<div class="stat"><div class="num">${chgBadge(chg(7)) || "—"}</div><div class="label">7日変動</div></div>
<div class="stat"><div class="num">${chgBadge(chg(30)) || "—"}</div><div class="label">30日変動</div></div>
</div>`;
}

page("chart-index/index.html", "/chart-index/", "MTG指数",
  `MTGカードの基準価格上位${INDEX_SIZE}種の価格指数。基準日${firstDate}=100。`,
  `<h1>MTG指数</h1>
<p class="muted">基準日（${firstDate}）の基準価格（販売価格→フリマ相場→買取価格→買取目安の優先順で採用）上位${indexMembers.length}種を固定バスケットとし、各カードの価格比の平均を指数化したものです。基準日＝100。<a href="/chart-index/about/">指数の定義・計算方法 →</a></p>
${indexStats(indexSeries)}
<div class="panel" style="margin-top:16px">${indexChart(indexSeries)}</div>
<h2>構成銘柄（フリマ相場上位${indexMembers.length}種）</h2>
<table><tr><th>カード</th><th>レアリティ</th><th>基準日相場</th><th>現在相場</th><th>価格比</th></tr>
${indexMembers.map((m) => {
    const cur = valueAt(m.hist, today);
    const ratio = cur != null ? cur / m.basePrice : null;
    return `<tr><td><a href="/card/${slug(m.card.code)}/">${esc(m.card.name)}</a><div class="code small muted">${esc(m.card.card_code)}</div></td><td>${esc(rarityLabel(m.card.rarity))}</td><td>${yen(m.basePrice)}</td><td>${yen(cur)}</td><td>${ratio != null ? (ratio * 100).toFixed(1) : "—"}</td></tr>`;
  }).join("")}
</table>`,
  { active: "index" });

page("chart-index/about/index.html", "/chart-index/about/", "指数の説明",
  "MTG指数の定義・計算方法・構成銘柄の選定基準。",
  `<h1>指数の説明</h1>
<h2>MTG指数とは</h2>
<p>MTG指数は、MTGの高額カード全体の相場の動きをひとつの数字で表すための価格指数です。基準日（観測開始日の${firstDate}）を100とし、その後の価格変動を表します。</p>
<h2>計算方法</h2>
<ul>
<li><b>構成銘柄</b>：基準日に基準価格（販売価格・フリマ相場・買取価格・買取目安の優先順で採用した価格）が記録されたカードのうち、価格上位${INDEX_SIZE}種。銘柄は固定し、途中で入れ替えません（節目で見直す場合はこのページで告知します）。</li>
<li><b>指数値</b>：各銘柄について「当日相場 ÷ 基準日相場」を求め、全銘柄で単純平均したものに100を掛けた値です。価格の高いカードも低いカードも同じ重みで効きます。</li>
<li><b>価格の扱い</b>：価格は変化した日だけ記録するため、記録の無い日は前回記録の価格をその日の価格として扱います。</li>
<li><b>更新</b>：1日1回、価格記録と同時に再計算します。</li>
</ul>
<h2>注意</h2>
<p>指数は相場の方向感をつかむための目安です。個別カードの売買判断は、各カードページの価格推移と買い時判定をあわせてご覧ください。価格データの出典は<a href="/about/">このサイトについて</a>をご覧ください。</p>`,
  { active: "index" });

// ---------- ポートフォリオ（旧マイリスト。URL /mylist/ と保存キーは互換維持） ----------
page("mylist/index.html", "/mylist/", "ポートフォリオ",
"気になるMTGカードを登録して価格と合計をまとめてチェック。",
`<h1>ポートフォリオ</h1>
<p class="muted">カードページの「ポートフォリオに追加」で登録したカードをここでまとめて確認できます。登録内容はこの端末のブラウザ内にだけ保存されます。</p>
<div id="totals" class="panel" style="display:none"></div>
<div id="empty" class="panel muted" style="display:none">まだ登録がありません。<a href="/all-card/">カード一覧</a>から気になるカードを追加してください。</div>
<div class="cards" id="results"></div>
<script src="/assets/cards-data.js?v=${DATA_V}"></script>
<script>
(function(){
var cards = {}; window.MTG_DATA.cards.forEach(function(c){ cards[c.code]=c;});
var results = document.getElementById('results'), empty = document.getElementById('empty');
function yen(n){ return n==null? '—': '¥' + n.toLocaleString('ja-JP');}
function chg(p){
if (p==null) return '';
var cls = p>0.05?'up':p<-0.05?'down':'flat';
var arrow = p>0.05?'▲':p<-0.05?'▼':'―';
return '<span class="chg '+cls+'">'+arrow+(p>0?'+':'')+p.toFixed(1)+'%</span>';
}
function thumb(x){
return x.img ? '<img class="thumb" width="54" height="76" style="width:54px;height:76px;object-fit:cover" src="'+x.img+'" alt="" loading="lazy">'
             : '<span class="thumb ph" style="width:54px;height:76px;display:inline-flex;align-items:center;justify-content:center">画像なし</span>';
}
function render(){
var list = window.MtgMylist.list();
empty.style.display = list.length? 'none': '';
// 合計表示（2026-12-08 社長指示）：販売価格は表示用 sellClabo（カードラボ
// 販売・直近の在庫あり価格）、買取価格は買取目安 buyPb（PRICE BASE。
// 当サイトに実買取ソースは無い）。価格が無いカードは合計に含めず
// 件数を注記する。
var totals = document.getElementById('totals');
if (totals) {
var sellSum = 0, buySum = 0, sellMiss = 0, buyMiss = 0;
list.forEach(function(code){
var c = cards[code];
if (!c) return;
if (c.sellClabo != null) sellSum += c.sellClabo; else sellMiss++;
var bp = c.buyReal != null ? c.buyReal : c.buyPb;
if (bp != null) buySum += bp; else buyMiss++;
});
totals.style.display = list.length? '': 'none';
var note = '登録 ' + list.length + ' 件の合計です。';
var miss = [];
if (sellMiss) miss.push('販売価格なし ' + sellMiss + ' 件');
if (buyMiss) miss.push('買取価格なし ' + buyMiss + ' 件');
if (miss.length) note += '（' + miss.join('・') + ' は合計に含めていません）';
totals.innerHTML = '<div class="price-row"><span>販売価格の合計</span><b>' + yen(sellSum) + '</b></div>' +
'<div class="price-row"><span>買取価格の合計</span><b>' + yen(buySum) + '</b></div>' +
'<p class="muted small" style="margin:6px 0 0">' + note + '</p>';
}
results.innerHTML = list.map(function(code){
var c = cards[code];
if (!c) return '';
var buy = c.buyReal != null ? c.buyReal : c.buyPb;
var buyLabel = c.buyReal != null ? '買取価格' : '買取目安';
return '<div class="card"><div class="card-top">' + thumb(c) + '<div class="card-main">' +
'<div class="name"><a href="'+c.url+'">'+c.name+'</a></div>' +
'<div class="code">'+c.cardCode+'</div>' +
'<span class="chip rarity">'+c.rarity+'</span><span class="chip">'+c.series+'</span></div></div>' +
'<div class="price-row"><span>フリマ相場</span><span><b>'+yen(c.furima)+'</b> '+chg(c.chg1)+'</span></div>' +
'<div class="price-row"><span>'+buyLabel+'</span><b>'+yen(buy)+'</b></div>' +
'<div style="margin-top:8px">'+(c.judgeKey==='none'?'':'<span class="badge '+c.judgeKey+'">'+c.judgeLabel+'</span> ') +
'<button class="btn ghost" type="button" data-remove="'+code+'" style="padding:4px 12px;font-size:12px">外す</button></div></div>';
}).join('');
results.querySelectorAll('[data-remove]').forEach(function(btn){
btn.addEventListener('click', function(){
window.MtgMylist.toggle(btn.getAttribute('data-remove'));
render();
});
});
}
// app.js（MtgMylist の定義）はレイアウト末尾で読み込まれるため、
// 初回描画は DOMContentLoaded まで遅延させる（実行順バグ修正 2026-12-07）。
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
else render();
})();
</script>`,
{ active: "mylist"});

// ---------- カード個別 ----------
for (const c of pubs) {
const j = c.judge;
const bh = baseHist(c);
const prices = bh.map((h) => h.price).filter((p) => p != null);
// 販売価格の在庫状態: 最新の記録行（価格NULL・在庫0 は売り切れ
// 状態への変化）を見て、表示中の「直近の在庫あり価格」に
// 現在の在庫状態を添える。
const sellNote = !c.sellClabo ? "" :
  `${c.sellClabo.date}記録の価格` +
  (c.claboNow && (c.claboNow.price == null || c.claboNow.stock === 0)
    ? "／現在 在庫なし"
    : (c.sellClabo.stock != null ? `／在庫 ${c.sellClabo.stock}枚` : ""));
const otherName = c.lang === "ja" ? c.name_en : c.name_ja;
page(`card/${slug(c.code)}/index.html`, `/card/${slug(c.code)}/`,
`${c.name}（${c.card_code}）の価格`,
`${c.name}（${c.card_code}・${c.variant}）の買取価格・販売価格・フリマ相場と価格推移、買い時判定。`,
`<h1>${esc(c.name)}</h1>
${otherName ? `<p class="muted" style="margin-top:-6px">${esc(otherName)}</p>` : ""}
<p>${chipsHtml(c)}
<span class="chip">${esc(c.card_code)}</span></p>
<p>${thumbHtml(c, "card-photo")}</p>
<div class="grid2">
<div class="card"><div class="muted">買取価格（晴れる屋）</div>
<div class="big-price">${c.buyReal ? yen(c.buyReal.price) : "—"}</div>
<div class="muted small">${c.buyReal ? `${c.buyReal.date}記録` : ""} ${chgBadge(changePct(c.hist.hareruya, 1), "前日比 ")}</div>
${c.buyPb ? `<div class="price-row" style="margin-top:8px"><span>買取目安（PRICE BASE）</span><b>${yen(c.buyPb.price)}</b></div><div class="muted small">${c.buyPb.date}記録</div>` : ""}</div>
<div class="card"><div class="muted">販売価格（カードラボ）</div>
<div class="big-price">${c.sellClabo ? yen(c.sellClabo.price) : "—"}</div>
<div class="muted small">${sellNote} ${chgBadge(changePct(c.hist.clabo, 1), "前日比 ")}</div></div>
<div class="card"><div class="muted">フリマ相場（Yahoo!フリマ中央値）</div>
<div class="big-price">${c.furima ? yen(c.furima.price) : "—"}</div>
<div class="muted small">${c.fstat ? `平均 ${yen(c.fstat.mean)}／出品 ${c.fstat.count}件／${c.fstat.date}記録` : "出品なし"} ${chgBadge(changePct(c.hist.furima, 1), "前日比 ")}</div></div>
${!c.buyReal && c.buyPb ? `<div class="card"><div class="muted">買取目安（PRICE BASE）</div>
<div class="big-price">${yen(c.buyPb.price)}</div>
<div class="muted small">${c.buyPb.date}記録 ${chgBadge(changePct(c.hist.pricebase, 1), "前日比 ")}</div></div>` : ""}
<div class="card"><div class="muted">買い時判定（${esc(SRC_LABEL[j.src])}ベース）</div>
${j.key === "none" ? "" : `<div style="margin:8px 0">${judgeBadge(j, ' style="font-size:16px;padding:3px 14px"')}</div>`}
<div class="muted small">${esc(j.reason || "")}</div></div>
<div class="card"><div class="muted">統計（${esc(SRC_LABEL[j.src])}）</div>
<div class="price-row"><span>最安</span><b>${prices.length ? yen(Math.min(...prices)) : "—"}</b></div>
<div class="price-row"><span>最高</span><b>${prices.length ? yen(Math.max(...prices)) : "—"}</b></div>
<div class="price-row"><span>日数加重平均</span><b>${yen(weightedAvg(bh))}</b></div>
<div class="price-row"><span>7日変動</span><span>${chgBadge(c.chg7) || "—"}</span></div>
<div class="price-row"><span>30日変動</span><span>${chgBadge(c.chg30) || "—"}</span></div></div>
</div>
<p class="muted small" style="margin-top:10px">買取価格は晴れる屋の買取表（美品＝NM基準）の価格です。販売価格はカードラボのオンラインショップ表示価格（中古良品基準）で、在庫がない場合は直近に在庫があった時点の価格とその記録日を表示しています。買取目安はPRICE BASEの高額買取表の価格で、晴れる屋に買取価格がないカードの目安として表示します。フリマ相場はYahoo!フリマに出品中の価格（カード名単位の集計）の統計です。出典ごとに性質が異なるため単純比較はできません。</p>
<p style="margin-top:14px"><button class="btn ghost" type="button" data-mylist="${esc(c.code)}">☆ ポートフォリオに追加</button></p>
${marketCommentary(c)}<h2>価格推移</h2>
<div class="panel">${priceChart([
{ label: "買取価格（晴れる屋）", color: "#2563eb", hist: c.hist.hareruya },
{ label: "販売価格（カードラボ）", color: "#059669", hist: c.hist.clabo },
{ label: "買取目安（PRICE BASE）", color: "#d97706", hist: c.hist.pricebase },
{ label: "フリマ相場（中央値）", color: "#0f766e", hist: c.hist.furima },
])}</div>
${c.fstats.length ? `<h2>フリマ相場の記録（Yahoo!フリマ）</h2>
<table><tr><th>記録日</th><th>平均</th><th>中央値</th><th>出品数</th></tr>
${[...c.fstats].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.mean)}</td><td>${yen(h.median)}</td><td>${h.count}件</td></tr>`).join("")}
</table>` : ""}
${c.hist.hareruya.length ? `<h2>買取価格の記録（晴れる屋）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.hareruya].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>` : ""}
${c.hist.clabo.length ? `<h2>販売価格の記録（カードラボ）</h2>
<table><tr><th>記録日</th><th>価格</th><th>在庫</th></tr>
${[...c.hist.clabo].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td><td>${h.price == null ? "在庫なし" : (h.stock != null ? h.stock + "枚" : "")}</td></tr>`).join("")}
</table>` : ""}
${c.hist.pricebase.length ? `<h2>買取目安の記録（PRICE BASE）</h2>
<table><tr><th>記録日</th><th>価格</th></tr>
${[...c.hist.pricebase].reverse().map((h) =>
`<tr><td>${h.date}</td><td>${yen(h.price)}</td></tr>`).join("")}
</table>` : ""}
<p class="muted small">価格は変化した日だけ記録しています。記録の無い日は前回記録と同価格です。観測開始 ${c.first_seen}／最終確認 ${c.last_seen}。出典：<a href="https://www.hareruyamtg.com/" rel="nofollow">晴れる屋</a>（買取価格）、<a href="https://www.c-labo-online.jp/page/155" rel="nofollow">カードラボ</a>（販売価格）、<a href="https://price-base.com/useful/mtg-kaitorilist" rel="nofollow">PRICE BASE</a>（買取目安）、<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>（フリマ相場）。カード画像は <a href="https://scryfall.com/" rel="nofollow">Scryfall</a> の提供する画像を無加工で表示しています。</p>`);
}

// ---------- ランキング ----------
page("ranking/index.html", "/ranking/", "高額ランキング",
"MTGカードの買取価格・販売価格・フリマ相場の高額ランキング。",
`<h1>高額ランキング</h1>
<h2>総合ランキング（出典横断・最高価格）</h2>
<p class="muted small">各カードについて、販売価格・買取価格・買取目安・フリマ相場の中で最も高い記録価格を採用し、出典を明記しています。</p>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>価格</th><th>出典</th><th>判定</th></tr>
${byOverallDesc.filter((c) => c.overall).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.card_code)}（${esc(c.variant)}）</div></td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(c.overall.price)}</b></td><td>${esc(c.overall.label)}</td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取価格（晴れる屋）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取価格</th><th>判定</th></tr>
${[...pubs].filter((c) => c.buyReal).sort((a, b) => b.buyReal.price - a.buyReal.price).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.card_code)}（${esc(c.variant)}）</div></td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(c.buyReal.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>販売価格（カードラボ）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>販売価格</th><th>判定</th></tr>
${bySellDesc.filter((c) => c.sellClabo).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.card_code)}（${esc(c.variant)}）</div></td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(c.sellClabo.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>フリマ相場（中央値）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>フリマ相場</th><th>出品数</th><th>前日比</th><th>判定</th></tr>
${byFurimaDesc.filter((c) => c.furima).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.card_code)}（${esc(c.variant)}）</div></td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(c.furima.price)}</b></td><td>${c.fstat ? c.fstat.count + "件" : "—"}</td><td>${chgBadge(c.chg1) || "—"}</td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>
<h2>買取目安（PRICE BASE）</h2>
<table><tr><th>順位</th><th>カード</th><th>レアリティ</th><th>買取目安</th><th>判定</th></tr>
${byBuyPbDesc.filter((c) => c.buyPb).slice(0, 100).map((c, i) =>
`<tr><td><span class="rank-badge${i < 3 ? " r" + (i + 1) : ""}">${i + 1}</span></td><td>${thumbHtml(c, "thumb-s")}<a href="/card/${slug(c.code)}/">${esc(c.name)}</a><div class="code small muted">${esc(c.card_code)}（${esc(c.variant)}）</div></td><td>${esc(rarityLabel(c.rarity))}</td><td><b>${yen(c.buyPb.price)}</b></td><td>${judgeBadge(c.judge)}</td></tr>`).join("")}
</table>`);

// ---------- シリーズ・レアリティの一覧ハブ ----------
// /series/ と /rarity/ に index が無いとサーバが403を返し、ハブURLが死ぬため一覧ページを置く（2026-12-07 SEO診断）。
page("series/index.html", "/series/", "セット一覧",
`MTGカードのセット一覧。全${seriesList.length}セット、各セットの収録カードの買取価格・販売価格を観測中。`,
`<h1>セット一覧</h1>
<p class="muted">収録カードをセットごとに見る。</p>
<div class="cards">${seriesList.map((p) =>
  `<div class="card"><div class="name"><a href="/series/${p.key}/">${esc(p.name)}</a></div><div class="muted">${p.members.length}種収録</div></div>`).join("")}</div>`);
page("rarity/index.html", "/rarity/", "レアリティ一覧",
`MTGカードのレアリティ一覧。全${rarityList.length}種、各レアリティの収録カードの買取価格・販売価格を観測中。`,
`<h1>レアリティ一覧</h1>
<p class="muted">収録カードをレアリティごとに見る。</p>
<p>${rarityList.map(([r, ms]) =>
  `<a class="chip rarity" href="/rarity/${raritySlug(r)}/">${esc(r)}（${ms.length}）</a>`).join(" ")}</p>`);

// ---------- シリーズ別・レアリティ別 ----------
for (const p of seriesList) {
const members = [...p.members].sort((a, b) =>
(b.basePrice ?? 0) - (a.basePrice ?? 0));
page(`series/${p.key}/index.html`, `/series/${p.key}/`, p.name,
`${p.name}のカードの買取価格・販売価格と価格推移。${members.length}種収録。`,
`<h1>${esc(p.name)}</h1>
<p class="muted">${members.length}種収録。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}
for (const [r, members0] of rarityList) {
const members = [...members0].sort((a, b) =>
(b.basePrice ?? 0) - (a.basePrice ?? 0));
const rslug = raritySlug(r);
page(`rarity/${rslug}/index.html`, `/rarity/${rslug}/`,
`レアリティ ${r}`,
`MTGカード ${rarityLabel(r)} の買取価格・販売価格と価格推移。${members.length}種収録。`,
`<h1>レアリティ ${esc(rarityLabel(r))}</h1>
<p class="muted">${members.length}種収録。価格の高い順。</p>
<div class="cards">${members.map((c, i) => cardHtml(c, i + 1)).join("")}</div>`);
}

// ---------- 旧検索URLはカード一覧へ ----------
writePage("search/index.html", `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>カード一覧 | ${SITE}</title>
<link rel="canonical" href="${ORIGIN}/all-card/">
<link rel="icon" href="/favicon.ico?v=${ICON_V}" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${ICON_V}">
<meta http-equiv="refresh" content="0; url=/all-card/">
</head><body><p><a href="/all-card/">カード一覧へ移動します</a></p></body></html>`);

// ---------- about / privacy / contact ----------
page("about/index.html", "/about/", "このサイトについて",
"MTG買取＆販売価格観測所の概要、価格データの出典と更新頻度、免責事項。",
`<h1>このサイトについて</h1>
<h2>概要</h2>
<p>MTG買取＆販売価格観測所は、マジック：ザ・ギャザリング（MTG）のカード価格を毎日記録し、推移を公開する個人サイトです。同名のカードでも版（セット）・言語・Foilごとに分けて記録しています。</p>
<h2>価格データの出典</h2>
<ul>
<li>買取価格：<a href="https://www.hareruyamtg.com/" rel="nofollow">晴れる屋</a>の買取表（買取検索）。状態は美品（NM）基準です。</li>
<li>販売価格：<a href="https://www.c-labo-online.jp/page/155" rel="nofollow">カードラボ</a>のオンラインショップ表示価格（中古良品基準）。在庫がないカードは、直近に在庫があった時点の価格とその記録日を表示しています。</li>
<li>買取目安：<a href="https://price-base.com/useful/mtg-kaitorilist" rel="nofollow">PRICE BASE</a>の高額買取表に掲載された価格。晴れる屋に買取価格がないカードについて、買取相場の目安として表示します。</li>
<li>フリマ相場：<a href="https://paypayfleamarket.yahoo.co.jp/" rel="nofollow">Yahoo!フリマ</a>で現在出品中の価格（カード名単位で集計した平均・中央値・出品数）。版・言語・状態は区別できないため、目安としてご覧ください。</li>
<li>カード基本情報・画像：<a href="https://scryfall.com/" rel="nofollow">Scryfall</a> のデータベース。画像は無加工で表示しています。</li>
<li>更新頻度：価格記録は1日1回（朝）です。記録は「変化した日だけ」残す方式のため、価格が動いていない期間は記録が増えません。</li>
<li>価格は出典サイトの公開情報に基づく参考値です。実際の買取・販売価格は各店舗の査定・在庫状況によって変動します。</li>
</ul>
<h2>買い時判定について</h2>
<p>各カードの「買い時」判定は、基準価格（販売価格→フリマ相場→買取価格→買取目安の優先順で採用した価格）の直近30日の変化率を、日数加重平均価格と比べた単純な目安です。投資助言ではありません。</p>
<h2>免責事項</h2>
<p>本サイトの情報は正確性・完全性を保証するものではありません。価格情報の利用により生じたいかなる損害についても、当サイトは責任を負いません。買取・購入の最終判断は、各店舗の最新情報をご確認のうえ、ご自身の責任で行ってください。</p>
<p>本サイトは個人が運営するファンサイトです。マジック：ザ・ギャザリング（MTG）および各カードの権利は、Wizards of the Coast および各権利者に帰属します。</p>`);

page("privacy/index.html", "/privacy/", "プライバシーポリシー",
"MTG買取＆販売価格観測所のプライバシーポリシー（広告・アクセス解析・個人情報の扱い）。",
`<h1>プライバシーポリシー</h1>
<p>本サイト（MTG買取＆販売価格観測所）における個人情報の取り扱いについて、以下のとおり定めます。</p>
<h2>広告について</h2>
<p>本サイトでは、第三者配信の広告サービス「Google AdSense」を利用しています。広告配信事業者は、ユーザーの興味に応じた広告を表示するため Cookie を使用することがあります。Cookie を無効にする方法や Google AdSense の詳細は、Google の「広告 – ポリシーと規約」をご確認ください。</p>
<h2>アフィリエイトプログラムについて</h2>
<p>本サイトは、楽天アフィリエイト等のプログラムに参加しています。リンク経由で商品を購入された場合、本サイトに紹介料が支払われることがあります。詳細は<a href="/pr/">広告・アフィリエイトについて</a>をご覧ください。</p>
<h2>アクセス解析について</h2>
<p>本サイトでは、サイトの利用状況を把握するためにアクセス解析ツールを利用する場合があります。これらは Cookie を使用してトラフィックデータを収集しますが、個人を特定する情報は含まれません。</p>
<h2>個人情報の利用目的</h2>
<p>お問い合わせ等で取得した個人情報は、回答や必要な連絡のためにのみ利用し、それ以外の目的では利用しません。</p>
<h2>免責事項</h2>
<p>本サイトの情報は正確性・完全性を保証するものではありません。本サイトの利用により生じた損害について、当サイトは責任を負いかねます。価格情報は参考値であり、買取・購入の際は各店舗の最新情報をご確認ください。</p>
<h2>著作権について</h2>
<p>本サイトに掲載されている価格データの出典は各販売・買取サイトに、カード画像等の権利は Wizards of the Coast および各権利者に帰属します。本サイトは個人が運営するファンサイトです。</p>
<h2>プライバシーポリシーの変更</h2>
<p>本ポリシーは、法令の変更等に応じて予告なく変更することがあります。変更後の内容は本ページに掲載した時点で効力を生じます。</p>`);

page("contact/index.html", "/contact/", "お問い合わせ",
  `${SITE}へのお問い合わせ。`,
  `<h1>お問い合わせ</h1>
<p>お問い合わせ：<a href="mailto:a84@muse.ai">a84@muse.ai</a></p>
<p>価格データの誤り・掲載内容に関するご指摘は、出典元の価格と照合のうえ、次回以降の記録で修正します。価格は1日1回の記録のため、現在の価格と異なる場合があります。あらかじめご了承ください。</p>
<p>権利者様からの掲載に関するご連絡がありましたら、内容を確認のうえ速やかに対応いたします。</p>
<p><a href="/about/">このサイトについて</a>／<a href="/">トップへ戻る</a></p>`);

page("pr/index.html", "/pr/", "PR表記",
  `${SITE}の広告・アフィリエイトプログラムに関する表記。`,
  `<h1>PR表記</h1>
<h2>広告について</h2>
<p>当サイトでは、第三者配信の広告サービス（Google AdSense）を利用しています。広告配信事業者は、ユーザーの興味に応じた広告を表示するためにCookieを使用することがあります。Cookieを無効にする方法や広告設定については、Googleの広告設定ページをご確認ください。</p>
<h2>アフィリエイトプログラムについて</h2>
<p>当サイトの「関連商品」などの一部リンクには、楽天アフィリエイトのアフィリエイトリンクが含まれています。リンク先の商品価格・在庫状況は変動しますので、最新の情報は各販売ページでご確認ください。関連商品の価格は${RAKUTEN_GOODS.checked_date || ""}時点の表示価格です。</p>
<h2>価格データとの関係</h2>
<p>広告の掲載やアフィリエイトによる収益・手数料の有無が、当サイトが記録する価格データ・指数・買い時判定に影響することはありません。価格は出典元の公開価格をそのまま記録しています。</p>`);


// ---------- その他ファイル ----------
// サイトアイコンを dist ルートへ配置する。
// アイコンは scripts/make_icon.py で生成する（v7・社長承認済みの最終版）。
// リポジトリには base64 形式 (assets/icon/<name>.b64) で同梱し、
// ここで元のファイル名に戻す。
const ICON_SRC = path.join(BASE, "assets", "icon");
if (fs.existsSync(ICON_SRC)) {
  for (const fn of fs.readdirSync(ICON_SRC)) {
    if (fn.endsWith(".b64")) {
      const b64 = fs.readFileSync(path.join(ICON_SRC, fn), "utf8");
      fs.writeFileSync(path.join(DIST, fn.slice(0, -4)),
        Buffer.from(b64.replace(/\s+/g, ""), "base64"));
    }
  }
}
// ヘッダーバナー（やらおん式のキャラ絵ヘッダー、2026-12-09 社長指示）を
// dist/assets/header.webp へ配置する。
const HEADER_B64 = path.join(BASE, "assets", "header.webp.b64");
if (fs.existsSync(HEADER_B64)) {
  const dst = path.join(DIST, "assets");
  fs.mkdirSync(dst, { recursive: true });
  fs.writeFileSync(path.join(dst, "header.webp"),
    Buffer.from(fs.readFileSync(HEADER_B64, "utf8").replace(/\s+/g, ""), "base64"));
}
// 自前配信のカード画像を dist へ復元する（ホロカ観測所と同方式）。
// リポジトリには base64 形式 (assets/card-img/<slug>.jpg.b64) で同梱し、
// ここで .jpg に戻す。収集器の selfhost ステップが生成する。
const CARD_IMG_SRC = path.join(BASE, "assets", "card-img");
if (fs.existsSync(CARD_IMG_SRC)) {
  const dst = path.join(DIST, "assets", "card-img");
  fs.mkdirSync(dst, { recursive: true });
  for (const fn of fs.readdirSync(CARD_IMG_SRC)) {
    if (fn.endsWith(".jpg.b64")) {
      const b64 = fs.readFileSync(path.join(CARD_IMG_SRC, fn), "utf8");
      fs.writeFileSync(path.join(dst, fn.slice(0, -4)),
        Buffer.from(b64.replace(/\s+/g, ""), "base64"));
    }
  }
  // カード/BOX画像のブラウザキャッシュ再検証（2026-12-09）:
  // Xserver のブラウザキャッシュ設定が画像に max-age=31536000（1年）を
  // 付けるため、差し替えた画像が訪問者のブラウザに届かない事故が起きた
  // （ホロカ hBP01-004-P）。画像URLは変えず（SEO配慮）、このディレクトリ
  // だけ .htaccess で再検証ありに上書きする（Xserver 公式仕様で
  // .htaccess の Cache-Control/Expires がパネル設定より優先される）。
  // 未変更時は Last-Modified の再検証で 304 になり転送は安い。
  fs.writeFileSync(path.join(dst, ".htaccess"),
    "<IfModule mod_headers.c>\n" +
    "  Header set Cache-Control \"no-cache\"\n" +
    "</IfModule>\n" +
    "<IfModule mod_expires.c>\n" +
    "  ExpiresActive On\n" +
    "  ExpiresDefault \"access plus 0 seconds\"\n" +
    "</IfModule>\n");
}
// IndexNow キーファイルを dist ルートへ配置する（Bing系検索エンジンへの即時通知用）。
writePage(`${INDEXNOW_KEY}.txt`, INDEXNOW_KEY);
writePage("site.webmanifest", JSON.stringify({
  name: SITE,
  short_name: "MTG買取＆販売価格観測所",
  start_url: "/",
  display: "standalone",
  background_color: "#f0fdfa",
  theme_color: "#0d9488",
  icons: [
    { src: `/icon-192.png?v=${ICON_V}`, sizes: "192x192", type: "image/png" },
    { src: `/icon-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png" },
    { src: `/icon-maskable-512.png?v=${ICON_V}`, sizes: "512x512", type: "image/png",
      purpose: "maskable" },
  ],
}, null, 2) + "\n");
writePage("style.css", CSS);
writePage("assets/app.js", APP_JS);
writePage("assets/cards-data.js", CARDS_DATA_JS);
writePage("404.html", layout({
  title: "ページが見つかりません", desc: "お探しのページは見つかりませんでした。",
  path: "/404.html",
  body: `<h1>ページが見つかりません</h1><p><a href="/">トップへ戻る</a>／<a href="/all-card/">カード一覧</a></p>`,
}));
writePage("robots.txt",
  `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`);
writePage("ads.txt",
  "google.com, pub-9549524315892885, DIRECT, f08c47fec0942fa0\n");
// 存在しないURLが500になる問題の修正（2026-12-11品質チェックで発見、全サイト共通）。
// ルートに ErrorDocument が無いと Xserver 側で 500 になるため、生成した
// 404.html を明示的に紐付ける。
writePage(".htaccess", "ErrorDocument 404 /404.html\n");
writePage("sitemap.xml",
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
  sitemapUrls.map((u) => `<url><loc>${ORIGIN}${u}</loc><lastmod>${today}</lastmod></url>`).join("\n") +
  `\n</urlset>\n`);

console.log(`generated: ${sitemapUrls.length} pages (cards=${pubs.length}, series=${seriesList.length}, rarities=${rarityList.length}, indexMembers=${indexMembers.length}) -> ${DIST}`);

// ---------- リンク整合性ガード（PDCA 2026-12-07、全観測所共通） ----------
// 生成した全 HTML の内部リンク（href="/..."）が、生成物ファイルとして
// 実在するかを生成直後に総点検する。ハブページ欠落（/series/・/rarity/
// の 403）や、消えたカードページへのリンク残りは、社長の実機タップで
// 初めて発覚してきたため、ビルド時に機械検出する。本サイトは全種公開
// のため公開判定由来のリンク切れは起きないが、ハブ欠落の検出に使う。
{
  const htmlFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".html")) htmlFiles.push(p);
    }
  };
  walk(DIST);
  const resolveInternal = (raw) => {
    const p = raw.split("#")[0].split("?")[0];
    if (!p) return true;
    if (p === "/") return fs.existsSync(path.join(DIST, "index.html"));
    const rel = p.replace(/^\//, "");
    if (p.endsWith("/")) return fs.existsSync(path.join(DIST, rel, "index.html"));
    if (rel.split("/").pop().includes("."))
      return fs.existsSync(path.join(DIST, rel));
    return fs.existsSync(path.join(DIST, rel, "index.html")) ||
      fs.existsSync(path.join(DIST, rel));
  };
  const deadLinks = new Map(); // href -> 参照元ページ数
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    for (const m of html.matchAll(/href="(\/[^"]*)"/g)) {
      const href = m[1];
      if (href.startsWith("//")) continue;
      if (!resolveInternal(href)) {
        deadLinks.set(href, (deadLinks.get(href) || 0) + 1);
      }
    }
  }
  // ヒーロークラスガード（2026-12-10 文字重なりPDCA）: バナー専用
  // .hero（line-height:0）をテキスト要素が流用すると文字行が潰れて
  // 重なる。全ページで .hero はバナーの1件だけが正常（トップ限定の
  // 検査では詳細ページの価格ボックス流用を見逃したため全ページ検査）。
  let heroBad = 0;
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, "utf8");
    const uses = (html.match(/class="hero"/g) || []).length;
    if (uses > 1) { // 0件はリダイレクト専用ページ等で正常
      heroBad++;
      const l = `${path.relative(DIST, f)}: .hero 使用 ${uses} 件（バナーの1件が正常。テキストは .hero-panel 等の別クラスを使うこと）`;
      console.log(`::warning::[ヒーローガード] ${l}`);
      console.warn(`⚠⚠⚠ [ヒーローガード] ${l}`);
    }
  }
  console.log(`[ヒーローガード] 全${htmlFiles.length}ページ検査 / 異常 ${heroBad} ページ`);
  console.log(`[リンクガード] 内部リンク総点検: 対象 ${htmlFiles.length} ページ / リンク切れ ${deadLinks.size} 件`);
  if (deadLinks.size) {
    const list = [...deadLinks.entries()]
      .map(([h, n]) => `${h}（${n}ページから参照）`).join(", ");
    const l = `内部リンク切れ ${deadLinks.size} 件: ${list}`;
    console.log(`::warning::[リンクガード] ${l}`);
    console.warn(`⚠⚠⚠ [リンクガード] ${l}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
          `\n### ⚠ リンクガード警告\n- ${l}\n`);
      } catch { /* サマリー書き込み失敗はビルドを止めない */ }
    }
  }
}
