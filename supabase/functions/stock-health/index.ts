// 株ラボ（stock-trader）の Edge Function：銘柄の健康診断
// 銘柄の決算と株価から「成長・稼ぐ力・財務・配当・割安さ」の5つを0〜5点で採点し、弱い所をひと言で返す。
// 採点は決まった基準で計算する（AIは使わない。料金はかからない）。見るだけで、注文は出さない。
//
// データ源（株ラボがすでに使っている無料のものだけ）
//   日本株: J-Quants 無料プラン … 財務情報（/fins/summary。過去2年分）、株価（/equities/bars/daily。12週間遅れ）、銘柄一覧（/equities/master）
//   米国株: SEC EDGAR（米国政府の公開データ。キー不要）… 決算の数字（XBRL companyfacts）、ティッカー一覧
//           Tiingo 無料プラン … 株価と配当（日足の close・divCash）
// 表: st_health_cache（取得結果を12時間とっておく。書き込みはこの関数だけ）
// Secrets: JQUANTS_API_KEY / TIINGO_API_KEY / ALLOWED_EMAIL（株ラボと共用）、SEC_USER_AGENT（任意）
import { createClient } from "jsr:@supabase/supabase-js@2";

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const JQUANTS_API_KEY = env("JQUANTS_API_KEY", "JQUANTS_KEY", "J_QUANTS_API_KEY");
const TIINGO_API_KEY = env("TIINGO_API_KEY", "TIINGO_KEY", "TIINGO_TOKEN");
const ALLOWED_EMAIL = env("ALLOWED_EMAIL").toLowerCase();
const SEC_UA = env("SEC_USER_AGENT") || "StockLab personal app";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const db = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", { auth: { persistSession: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

const DAY = 86400e3;
const jstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => (Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / DAY;
const ymd = (s: unknown) => { const v = String(s ?? ""); return /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : v.slice(0, 10); };
const num = (s: unknown) => { if (typeof s === "number") return Number.isFinite(s) ? s : null; const v = String(s ?? "").trim(); if (v === "" || v === "-") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const withTimeout = async (url: string, init: RequestInit = {}, ms = 25000) => {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  try { return await fetch(url, { ...init, signal: c.signal }); } finally { clearTimeout(t); }
};
// 全角英数を半角に、カタカナ・ひらがなの違いや空白を無視して比べる
const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s・　.,'’\-()（）]/g, "")
  .replace(/[\u30a1-\u30f6]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/株式会社|\(株\)/g, "");

/* ---------- キャッシュ ---------- */
async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>, force = false, write = true): Promise<T> {
  if (!force) {
    const { data } = await db.from("st_health_cache").select("data,fetched_at").eq("key", key).maybeSingle();
    if (data && Date.now() - Date.parse(data.fetched_at) < ttlMs) return data.data as T;
  }
  const v = await fn();
  if (write) await db.from("st_health_cache").upsert({ key, data: v as any, fetched_at: new Date().toISOString() });
  return v;
}

/* ---------- J-Quants ---------- */
async function jq(path: string, params: Record<string, string>) {
  if (!JQUANTS_API_KEY) throw new HttpError(400, "J-Quants のAPIキーが未設定です（設定タブを見てください）");
  const out: any[] = [];
  let key = "";
  do {
    const u = new URL("https://api.jquants.com/v2" + path);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (key) u.searchParams.set("pagination_key", key);
    let j: any = null;
    for (let i = 0; i < 4; i++) {
      const r = await withTimeout(u.toString(), { headers: { "x-api-key": JQUANTS_API_KEY } });
      if (r.ok) { j = await r.json(); break; }
      const t = await r.text();
      if (r.status === 429) { await sleep(13000); continue; }
      if (r.status >= 500) { await sleep(1000 * 2 ** i); continue; }
      throw new HttpError(502, `J-Quants（${r.status}）: ${t.slice(0, 160)}`);
    }
    if (!j) throw new HttpError(502, "J-Quants が混み合っています。少し待ってからもう一度お試しください");
    out.push(...(j.data ?? []));
    key = j.pagination_key ?? "";
  } while (key);
  return out;
}
const code4 = (c: string) => c.length === 5 && c.endsWith("0") ? c.slice(0, 4) : c;

type JPRow = { c: string; n: string; e: string; s: string; m: string };
async function jpMaster(force = false): Promise<JPRow[]> {
  return await cached("hl:jpmaster", 7 * DAY, async () => (await jq("/equities/master", {}))
    .map(r => ({ c: code4(String(r.Code ?? "")), n: String(r.CoName ?? ""), e: String(r.CoNameEn ?? ""), s: String(r.S33Nm ?? ""), m: String(r.MktNm ?? "") }))
    .filter(r => r.c), force);
}

/* ---------- SEC EDGAR ---------- */
const secGet = (u: string) => withTimeout(u, { headers: { "User-Agent": SEC_UA, Accept: "application/json" } }, 30000);
type USRow = { t: string; n: string; k: number };
async function usTickers(force = false): Promise<USRow[]> {
  return await cached("hl:sectickers", 7 * DAY, async () => {
    const r = await secGet("https://www.sec.gov/files/company_tickers.json");
    if (!r.ok) throw new HttpError(502, `SEC EDGAR に入れませんでした（${r.status}）`);
    return (Object.values(await r.json()) as any[]).map(v => ({ t: String(v.ticker).toUpperCase(), n: String(v.title ?? ""), k: Number(v.cik_str) }));
  }, force);
}

/* ---------- 銘柄を探す ---------- */
async function search(market: string, q: string) {
  const raw = q.trim();
  if (!raw) return { items: [] };
  const f = fold(raw);
  if (market === "JP") {
    const list = await jpMaster();
    const up = raw.normalize("NFKC").toUpperCase();
    const score = (r: JPRow) => r.c === up ? 0 : r.c.startsWith(up) ? 1 : fold(r.n) === f ? 2 : fold(r.n).startsWith(f) ? 3 : fold(r.n).includes(f) ? 4 : fold(r.e).includes(f) ? 5 : 9;
    const items = list.map(r => [score(r), r] as const).filter(([s]) => s < 9).sort((a, b) => a[0] - b[0] || a[1].c.localeCompare(b[1].c)).slice(0, 12)
      .map(([, r]) => ({ symbol: r.c, name: r.n, sector: r.s, mkt: r.m }));
    return { items };
  }
  const list = await usTickers();
  const up = raw.toUpperCase().replace(/\s/g, "");
  const score = (r: USRow) => r.t === up ? 0 : r.t.startsWith(up) ? 1 : fold(r.n) === f ? 2 : fold(r.n).startsWith(f) ? 3 : f.length >= 3 && fold(r.n).includes(f) ? 4 : 9;
  const seen = new Set<number>();
  const items = list.map(r => [score(r), r] as const).filter(([s]) => s < 9).sort((a, b) => a[0] - b[0] || a[1].t.length - b[1].t.length)
    .filter(([, r]) => { if (seen.has(r.k) && r.t !== up) return false; seen.add(r.k); return true; }).slice(0, 12)
    .map(([, r]) => ({ symbol: r.t, name: r.n }));
  return { items };
}

/* ---------- 採点 ---------- */
type Check = { t: string; ok: boolean | null; v: string; bad?: string };
type Axis = { k: string; label: string; sub: string; score: number | null; avail: number; total: number; checks: Check[] };
const pct = (x: number | null, d = 1) => x == null ? "—" : `${x >= 0 && x !== 0 ? "+" : ""}${(x * 100).toFixed(d)}%`;
const pct0 = (x: number | null, d = 1) => x == null ? "—" : `${(x * 100).toFixed(d)}%`;
const times = (x: number | null) => x == null ? "—" : `${x.toFixed(1)}倍`;
const growth = (a: number | null, b: number | null) => a == null || b == null || b === 0 ? null : (a - b) / Math.abs(b);
const NA = "取れない";

function check(t: string, ok: boolean | null, v: string, bad?: string): Check { return { t, ok, v: ok == null && (v === "—" || !v) ? NA : v, bad }; }
function axis(k: string, label: string, sub: string, checks: Check[]): Axis {
  const avail = checks.filter(c => c.ok != null).length;
  const passed = checks.filter(c => c.ok === true).length;
  return { k, label, sub, checks, avail, total: checks.length, score: avail ? Math.round(50 * passed / avail) / 10 : null };
}

type M = {
  sales: number | null; salesPrev: number | null; np: number | null; npPrev: number | null; np3: number | null; op: number | null;
  eq: number | null; eqPrev: number | null; ta: number | null; cash: number | null; cfo: number | null;
  eqRatio: number | null; eps: number | null; epsBasis: string; bps: number | null; price: number | null;
  dps: number | null; dpsPrev: number | null; dpsFcst: number | null; npFcst: number | null; yearsLabel: string; fin?: boolean;
};
function score(m: M, market: "JP" | "US") {
  const g1 = growth(m.sales, m.salesPrev), g2 = growth(m.np, m.npPrev);
  const growthChecks = [
    check("売上が前の年より増えた", g1 == null ? null : g1 > 0, pct(g1), `売上が前の年より${pct0(g1 == null ? null : -g1)}減りました`),
    check("純利益が前の年より増えた", g2 == null ? null : g2 > 0, pct(g2), `純利益が前の年より${pct0(g2 == null ? null : -g2)}減りました`),
    check("純利益の伸びが年10%以上", g2 == null ? null : g2 >= 0.1, pct(g2), `純利益の伸びが${pct(g2)}で、年10%に届いていません`),
  ];
  if (market === "JP") {
    const gf = growth(m.npFcst, m.np);
    growthChecks.push(check("会社予想で今期も増益", gf == null ? null : gf > 0, gf == null ? "—" : `${pct(gf)}（会社予想）`, `会社の予想では、今期の純利益が${pct0(gf == null ? null : -gf)}減る見込みです`));
  } else {
    const g3 = m.np3 == null || m.np == null || m.np3 <= 0 || m.np <= 0 ? null : Math.pow(m.np / m.np3, 1 / 3) - 1;
    growthChecks.push(check("3年で純利益が年5%以上伸びた", m.np3 == null || m.np == null ? null : (g3 ?? -1) >= 0.05, g3 == null ? (m.np3 == null ? "—" : "赤字をはさむ") : `年${pct(g3)}`, `3年でならした純利益の伸びが年5%に届いていません`));
  }
  const roe = m.np != null && m.eq ? m.np / m.eq : null;
  const opm = m.op != null && m.sales ? m.op / m.sales : null;
  const earn = [
    check("ROE（自己資本で稼ぐ力）10%以上", roe == null ? null : roe >= 0.1, pct0(roe), `ROEが${pct0(roe)}で、持っているお金のわりに稼ぐ力が弱めです`),
    check("営業利益率10%以上", opm == null ? null : opm >= 0.1, pct0(opm), `営業利益率が${pct0(opm)}で、本業の利幅が薄めです`),
    check("本業で現金が入っている（営業CFがプラス）", m.fin || m.cfo == null ? null : m.cfo > 0, m.fin ? "金融業は対象外" : m.cfo == null ? "—" : m.cfo > 0 ? "プラス" : "マイナス", "本業で現金が出ていっています（営業キャッシュフローがマイナス）"),
    check("現金の入りが純利益以上（利益の質）", m.fin || m.cfo == null || m.np == null ? null : m.cfo >= m.np, m.fin ? "金融業は対象外" : m.cfo == null || m.np == null || !m.np ? "—" : `${times(m.cfo / m.np)}`, "入ってくる現金が純利益より少なく、利益が現金になりきっていません"),
  ];
  const cashR = m.cash != null && m.ta ? m.cash / m.ta : null;
  const ge = growth(m.eq, m.eqPrev);
  const health = [
    check("自己資本比率40%以上", m.eqRatio == null ? null : m.eqRatio >= 0.4, pct0(m.eqRatio), `自己資本比率が${pct0(m.eqRatio)}で、借金などの負債が多めです`),
    check("自己資本比率20%以上（最低ライン）", m.eqRatio == null ? null : m.eqRatio >= 0.2, pct0(m.eqRatio), `自己資本比率が${pct0(m.eqRatio)}しかなく、負債がかなり多い状態です`),
    check("自己資本が前の年より増えた", ge == null ? null : ge > 0, pct(ge), "自己資本が前の年より減りました"),
    check("現金が総資産の10%以上", m.fin || cashR == null ? null : cashR >= 0.1, m.fin ? "金融業は対象外" : pct0(cashR), `手元の現金が総資産の${pct0(cashR)}で、少なめです`),
  ];
  const payDps = m.dps;
  const yld = payDps != null && m.price ? payDps / m.price : null;
  const payout = payDps != null && m.eps != null && m.eps > 0 ? payDps / m.eps : null;
  const noDiv = payDps != null && payDps <= 0;
  const div = [
    check("配当を出している", payDps == null ? null : payDps > 0, payDps == null ? "—" : payDps > 0 ? (market === "JP" ? `年${payDps.toFixed(1)}円` : `年$${payDps.toFixed(2)}`) : "なし", "配当を出していません"),
    check("配当利回り2%以上", yld == null ? null : yld >= 0.02, noDiv ? "配当なし" : pct0(yld, 2), noDiv ? "配当を出していません" : `配当利回りが${pct0(yld, 2)}で、2%に届いていません`),
    check("配当性向80%以下（無理なく払えている）", noDiv ? false : payDps == null || m.eps == null ? null : m.eps > 0 && (payout ?? 0) <= 0.8, noDiv ? "配当なし" : m.eps != null && m.eps <= 0 ? "赤字" : pct0(payout, 0), noDiv ? "配当を出していません" : m.eps != null && m.eps <= 0 ? "赤字なのに配当を出していて、続くかが心配です" : `配当性向が${pct0(payout, 0)}で、利益のほとんどを配当に回しています`),
    check("前の年から減配していない", noDiv ? false : payDps == null || m.dpsPrev == null ? null : payDps >= m.dpsPrev * 0.995, noDiv ? "配当なし" : payDps == null || m.dpsPrev == null ? "—" : `${pct(growth(payDps, m.dpsPrev))}`, "前の年より配当が減りました"),
  ];
  if (market === "JP") div.push(check("会社予想で今期も減配しない", noDiv ? false : m.dpsFcst == null || payDps == null ? null : m.dpsFcst >= payDps * 0.995, noDiv ? "配当なし" : m.dpsFcst == null ? "—" : `予想 年${m.dpsFcst.toFixed(1)}円`, "会社の予想では、今期は配当が減る見込みです"));
  const per = m.price != null && m.eps != null ? (m.eps > 0 ? m.price / m.eps : -1) : null;
  const pbr = m.price != null && m.bps != null ? (m.bps > 0 ? m.price / m.bps : -1) : null;
  const perV = per == null ? "—" : per < 0 ? "赤字" : times(per), pbrV = pbr == null ? "—" : pbr < 0 ? "債務超過" : times(pbr);
  const value = [
    check("PER（利益の何年分か）15倍以下", per == null ? null : per >= 0 && per <= 15, perV, per != null && per < 0 ? "赤字なので、利益から見た割安さは測れません" : `PERが${perV}で、利益に比べて株価が高めです`),
    check("PER 25倍以下", per == null ? null : per >= 0 && per <= 25, perV, per != null && per < 0 ? "赤字なので、利益から見た割安さは測れません" : `PERが${perV}で、利益に比べて株価がかなり高めです`),
    check("PBR（純資産の何倍か）1.5倍以下", pbr == null ? null : pbr >= 0 && pbr <= 1.5, pbrV, `PBRが${pbrV}で、持っている資産に比べて株価が高めです`),
    check("PBR 3倍以下", pbr == null ? null : pbr >= 0 && pbr <= 3, pbrV, `PBRが${pbrV}で、持っている資産に比べて株価がかなり高めです`),
  ];
  const axes = [
    axis("growth", "成長", "利益の伸び", growthChecks),
    axis("earn", "稼ぐ力", "収益性", earn),
    axis("health", "財務", "借金の少なさ", health),
    axis("div", "配当", "配当の厚さと続きやすさ", div),
    axis("value", "割安さ", "株価の高い・安い", value),
  ];
  const got = axes.filter(a => a.score != null);
  const sorted = [...got].sort((a, b) => (a.score! - b.score!));
  const low = sorted[0], high = sorted[sorted.length - 1];
  let weak = "", strong = "";
  if (low) {
    const reason = low.checks.find(c => c.ok === false)?.bad ?? "";
    weak = low.score! >= 4 ? `目立って弱い所はありません。いちばん低いのは${low.label}（${low.score!.toFixed(1)}点）です。` : `弱いのは${low.label}（${low.score!.toFixed(1)}点）です。${reason}${reason && !/[。]$/.test(reason) ? "。" : ""}`;
  }
  if (high && high !== low && high.score! >= 3) strong = `強いのは${high.label}（${high.score!.toFixed(1)}点）です。`;
  const total = got.length ? Math.round(got.reduce((s, a) => s + a.score!, 0) * 10) / 10 : null;
  const key = { per: per != null && per >= 0 ? per : null, pbr: pbr != null && pbr >= 0 ? pbr : null, yld, payout, roe, opm, eqRatio: m.eqRatio, salesGrowth: g1, npGrowth: g2 };
  return { axes, weak, strong, total, totalMax: got.length * 5, key };
}

/* ---------- 日本株 ---------- */
function pickJ(r: any, k: string) { return num(r[k]) ?? num(r["NC" + k]); }
async function diagnoseJP(sym: string, force: boolean, write: boolean) {
  const code = sym.normalize("NFKC").toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (!/^[0-9][0-9A-Z]{3}$/.test(code)) throw new HttpError(400, "日本株は4けたの銘柄コードで入れてください（例: 7203）");
  return await cached(`hl:JP:${code}`, 12 * 3600e3, async () => {
    const notes: string[] = [];
    const master = (await jpMaster()).find(r => r.c === code);
    const rows = (await jq("/fins/summary", { code })).sort((a, b) => String(a.DiscDate).localeCompare(String(b.DiscDate)));
    const today = jstToday();
    const bars = (await jq("/equities/bars/daily", { code, from: addDays(today, -160).replaceAll("-", "") })).filter(b => num(b.C) != null);
    const bar = bars[bars.length - 1] ?? null;
    const base = { market: "JP", symbol: code, name: master?.n ?? null, sector: master?.s || null, exchange: master?.m || null };
    if (!rows.length) {
      return { ...base, ok: false, reason: master ? "この銘柄は決算の数字が取れません（ETF・REIT・上場したばかりの会社など）。会社の決算がある株だけ診断できます。" : "この銘柄コードが見つかりませんでした。" };
    }
    // 本決算（FY）の行。同じ期は後から出たもの（訂正）を使う
    const fyMap = new Map<string, any>();
    for (const r of rows) if (r.CurPerType === "FY" && pickJ(r, "NP") != null) fyMap.set(String(r.CurPerEn), r);
    const fys = [...fyMap.values()].sort((a, b) => String(a.CurPerEn).localeCompare(String(b.CurPerEn)));
    const last = fys[fys.length - 1] ?? null, prev = fys[fys.length - 2] ?? null;
    const latest = rows[rows.length - 1];
    if (!last) return { ...base, ok: false, reason: "本決算の数字がまだ取れません（無料プランは過去2年分だけです）。" };
    if (!prev) notes.push("無料プランは過去2年分だけなので、前の年との比べられる所が少なくなっています。");
    const latestIsFY = latest === last || latest.CurPerType === "FY";
    const fc = (k: string) => latestIsFY ? num(latest["NxF" + k]) : num(latest["F" + k]);
    const npFcst = latestIsFY ? (num(latest.NxFNp) ?? num(latest.NxFNP)) : num(latest.FNP);
    const epsF = fc("EPS");
    const price = bar ? num(bar.C) : null;
    const epsLast = pickJ(last, "EPS");
    const eps = epsF ?? epsLast;
    const ta = pickJ(latest, "TA") ?? pickJ(last, "TA"), eqLatest = pickJ(latest, "ShEq") ?? pickJ(latest, "Eq") ?? pickJ(last, "ShEq") ?? pickJ(last, "Eq");
    const eqRatio = num(latest.EqAR) ?? num(latest.NCEqAR) ?? (ta && eqLatest != null ? eqLatest / ta : null);
    let bps = pickJ(last, "BPS");
    const sh = num(latest.ShOutFY), tr = num(latest.TrShFY) ?? 0;
    if (eqLatest != null && sh) bps = eqLatest / (sh - tr);
    const dpsLast = num(last.DivAnn), dpsPrev = prev ? num(prev.DivAnn) : null;
    const dpsFcst = latestIsFY ? num(latest.NxFDivAnn) : num(latest.FDivAnn);
    const dps = dpsLast;
    const m: M = {
      sales: pickJ(last, "Sales"), salesPrev: prev ? pickJ(prev, "Sales") : null, np: pickJ(last, "NP"), npPrev: prev ? pickJ(prev, "NP") : null, np3: null,
      op: pickJ(last, "OP"), eq: pickJ(last, "ShEq") ?? pickJ(last, "Eq"), eqPrev: prev ? (pickJ(prev, "ShEq") ?? pickJ(prev, "Eq")) : null, ta: pickJ(last, "TA"), cash: num(last.CashEq), cfo: num(last.CFO),
      eqRatio, eps, epsBasis: epsF != null ? "会社予想の1株利益" : "前の期の1株利益", bps, price, dps, dpsPrev, dpsFcst, npFcst, yearsLabel: "",
      fin: /銀行|保険|証券|その他金融/.test(master?.s ?? "") || pickJ(last, "OP") == null,
    };
    if (m.fin) notes.push("銀行・保険などの金融業は、預金や保険料の出入りで現金の流れや自己資本比率の形がちがうので、営業利益・現金の項目は点から外しています。財務の点も低く出やすいです。");
    const sc = score(m, "JP");
    notes.push("株価は J-Quants 無料プランのため約12週間前の値です。割安さと配当利回りはその株価で計算しています。");
    notes.push("基準は一般的な目安で、同じ業種の平均とは比べていません。");
    return {
      ...base, ok: true, currency: "JPY",
      asOf: { price: bar ? ymd(bar.Date) : null, period: `${String(last.CurPerEn).slice(0, 7).replace("-", "年")}月期`, disclosed: ymd(latest.DiscDate), latestPeriod: latest.CurPerType },
      price, eps, epsBasis: m.epsBasis, bps, dps, mcap: bar && num(bar.MktCap) != null ? num(bar.MktCap)! * 1e6 : (price && sh ? price * (sh - tr) : null),
      series: fys.map(r => ({ p: String(r.CurPerEn).slice(0, 7), sales: pickJ(r, "Sales"), np: pickJ(r, "NP"), op: pickJ(r, "OP"), dps: num(r.DivAnn) }))
        .concat(npFcst != null ? [{ p: "予想", sales: fc("Sales"), np: npFcst, op: fc("OP"), dps: dpsFcst }] : []),
      ...sc, notes, src: "J-Quants（JPX）",
    };
  }, force, write);
}

/* ---------- 米国株 ---------- */
type Fact = { start?: string; end: string; val: number; form: string; fp?: string; filed: string };
function series(facts: any, tags: string[], unit = "USD"): Fact[] {
  const out: Fact[] = [];
  for (const t of tags) {
    const u = facts?.[t]?.units?.[unit];
    if (Array.isArray(u)) for (const f of u) if (typeof f.val === "number" && /^(10-K|10-Q|10-KT)/.test(f.form ?? "")) out.push({ ...f, tag: t } as any);
  }
  return out;
}
// 1年分（10-K）の値を期末ごとに。同じ期末はタグの優先順→後から出たものを使う
function annual(facts: any, tags: string[], unit = "USD") {
  const best = new Map<string, Fact & { pri: number }>();
  tags.forEach((t, pri) => {
    for (const f of series(facts, [t], unit)) {
      if (!f.start || !/^10-K/.test(f.form)) continue;
      const len = daysBetween(f.start, f.end);
      if (len < 340 || len > 390) continue;
      const cur = best.get(f.end);
      if (!cur || pri < cur.pri || (pri === cur.pri && f.filed > cur.filed)) best.set(f.end, { ...f, pri });
    }
  });
  return [...best.values()].sort((a, b) => a.end.localeCompare(b.end));
}
function instantAt(facts: any, tags: string[], end?: string) {
  for (const t of tags) {
    const all = series(facts, [t]).filter(f => !f.start).sort((a, b) => a.end.localeCompare(b.end) || a.filed.localeCompare(b.filed));
    if (!all.length) continue;
    if (end) { const hit = all.filter(f => f.end === end); if (hit.length) return hit[hit.length - 1]; continue; }
    return all[all.length - 1];
  }
  return null;
}
// 直近12か月：前の本決算 ＋ 今期の累計 − 前の年の同じ期間の累計
function ttm(facts: any, tags: string[], unit = "USD") {
  const fy = annual(facts, tags, unit);
  const last = fy[fy.length - 1];
  if (!last) return null;
  const qs = series(facts, tags, unit).filter(f => f.start && /^10-Q/.test(f.form));
  const ytd = qs.filter(f => f.end > last.end && Math.abs(daysBetween(last.end, f.start!) - 1) <= 7).sort((a, b) => a.end.localeCompare(b.end) || a.filed.localeCompare(b.filed)).pop();
  if (ytd) {
    const len = daysBetween(ytd.start!, ytd.end);
    const prior = series(facts, tags, unit).filter(f => f.start && Math.abs(daysBetween(f.start, f.end) - len) <= 10 && Math.abs(daysBetween(f.end, ytd.end) - 365) <= 10)
      .sort((a, b) => a.filed.localeCompare(b.filed)).pop();
    if (prior) return { val: last.val + ytd.val - prior.val, end: ytd.end, basis: "直近12か月" };
  }
  return { val: last.val, end: last.end, basis: "前の本決算" };
}
async function tiingo(ticker: string) {
  if (!TIINGO_API_KEY) throw new HttpError(400, "Tiingo のAPIトークンが未設定です（設定タブを見てください）");
  const t = encodeURIComponent(ticker.toLowerCase());
  const r = await withTimeout(`https://api.tiingo.com/tiingo/daily/${t}/prices?startDate=${addDays(jstToday(), -800)}`, { headers: { "Content-Type": "application/json", Authorization: `Token ${TIINGO_API_KEY}` } });
  if (r.status === 404) return null;
  if (!r.ok) throw new HttpError(502, `Tiingo（${r.status}）: ${(await r.text()).slice(0, 120)}`);
  return (await r.json() as any[]).map(x => ({ d: String(x.date).slice(0, 10), c: num(x.close), div: num(x.divCash) ?? 0 })).filter(x => x.c != null);
}
async function diagnoseUS(sym: string, force: boolean, write: boolean) {
  const ticker = sym.normalize("NFKC").toUpperCase().replace(/[^A-Z0-9.\-]/g, "");
  if (!ticker) throw new HttpError(400, "米国株はティッカーで入れてください（例: MSFT）");
  return await cached(`hl:US:${ticker}`, 12 * 3600e3, async () => {
    const notes: string[] = [];
    const list = await usTickers();
    const row = list.find(r => r.t === ticker) ?? list.find(r => r.t === ticker.replace(".", "-"));
    const px = await tiingo(ticker);
    const base = { market: "US", symbol: ticker, name: row?.n ?? null, sector: null, exchange: null };
    if (!row) return { ...base, ok: false, reason: px ? "この銘柄は米国の会社の決算データ（SEC）がありません。ETF・投資信託・米国外の会社などは診断できません。" : "このティッカーが見つかりませんでした。" };
    const r = await secGet(`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(row.k).padStart(10, "0")}.json`);
    if (r.status === 404) return { ...base, ok: false, reason: "ETF・投資信託など、会社の決算の数字（XBRL）がない銘柄は診断できません。" };
    if (!r.ok) throw new HttpError(502, `SEC EDGAR に入れませんでした（${r.status}）`);
    const cf = await r.json();
    const g = cf.facts?.["us-gaap"];
    if (!g) return { ...base, ok: false, reason: "この会社は米国の会計基準の決算データがありません（米国外の会社は年次報告書の形がちがうため診断できません）。" };
    const REV = ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet", "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueGoodsNet", "RevenuesNetOfInterestExpense"];
    const NI = ["NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"];
    const EQ = ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"];
    const CASH = ["CashCashEquivalentsAndShortTermInvestments", "CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents", "Cash"];
    const CFO = ["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"];
    const rev = annual(g, REV), ni = annual(g, NI), op = annual(g, ["OperatingIncomeLoss"]), cfo = annual(g, CFO);
    const last = ni[ni.length - 1];
    if (!last) return { ...base, ok: false, reason: "この会社は本決算（10-K）の純利益が取れないので診断できません。" };
    const at = (s: Fact[], end: string, back = 0) => { const i = s.findIndex(f => Math.abs(daysBetween(f.end, end)) <= 10); return i >= back ? s[i - back] ?? null : null; };
    const lastEnd = last.end;
    const fyAt = (s: Fact[], k: number) => { const t = at(s, lastEnd); if (!t) return null; const i = s.indexOf(t) - k; const f = s[i]; return f && Math.abs(daysBetween(f.end, lastEnd) - 365 * k) <= 20 ? f.val : null; };
    const eqLast = instantAt(g, EQ, lastEnd), eqPrevF = ni.length > 1 ? instantAt(g, EQ, ni[ni.length - 2].end) : null;
    const taLast = instantAt(g, ["Assets"], lastEnd), cashLast = instantAt(g, CASH, lastEnd);
    const eqNow = instantAt(g, EQ), taNow = instantAt(g, ["Assets"]);
    const eqRatio = eqNow && taNow && taNow.end === eqNow.end && taNow.val ? eqNow.val / taNow.val : (eqLast && taLast?.val ? eqLast.val / taLast.val : null);
    const epsT = ttm(g, ["EarningsPerShareDiluted", "EarningsPerShareBasic"], "USD/shares");
    const shares = (() => {
      const d = cf.facts?.dei?.EntityCommonStockSharesOutstanding?.units?.shares as any[] | undefined;
      if (!d?.length) return null;
      const lastAcc = [...d].sort((a, b) => String(a.filed).localeCompare(String(b.filed))).pop().accn;
      return d.filter(x => x.accn === lastAcc).reduce((s, x) => s + Number(x.val || 0), 0) || null;
    })();
    if (!px?.length) notes.push("Tiingo で株価が取れなかったので、割安さと配当利回りは出せません。");
    const lastPx = px?.[px.length - 1] ?? null;
    const price = lastPx?.c ?? null;
    // 配当：直近1年の合計と、その前の1年の合計（Tiingo の divCash）
    let dps: number | null = null, dpsPrev: number | null = null;
    if (px?.length && lastPx) {
      const sum = (from: string, to: string) => px.filter(x => x.d > from && x.d <= to).reduce((s, x) => s + x.div, 0);
      const y1 = addDays(lastPx.d, -365), y2 = addDays(lastPx.d, -730);
      dps = sum(y1, lastPx.d);
      if (px[0].d <= addDays(y2, 10)) dpsPrev = sum(y2, y1);
      // 支払いの月がずれて回数が変わるときは、1回あたりで比べる
      const n1 = px.filter(x => x.d > y1 && x.div > 0).length, n2 = px.filter(x => x.d > y2 && x.d <= y1 && x.div > 0).length;
      if (dpsPrev != null && n1 && n2 && n1 !== n2) { dpsPrev = dpsPrev / n2 * n1; }
    }
    const bps = eqNow && shares ? eqNow.val / shares : null;
    const m: M = {
      sales: at(rev, lastEnd)?.val ?? null, salesPrev: fyAt(rev, 1), np: last.val, npPrev: fyAt(ni, 1), np3: fyAt(ni, 3), op: at(op, lastEnd)?.val ?? null,
      eq: eqLast?.val ?? null, eqPrev: eqPrevF?.val ?? null, ta: taLast?.val ?? null, cash: cashLast?.val ?? null, cfo: at(cfo, lastEnd)?.val ?? null,
      eqRatio, eps: epsT?.val ?? null, epsBasis: epsT ? `${epsT.basis}の1株利益` : "", bps, price, dps, dpsPrev, dpsFcst: null, npFcst: null, yearsLabel: "",
    };
    if (m.sales == null) notes.push("この会社は売上の項目名が特殊なため、売上が取れませんでした。");
    if (eqRatio != null && eqRatio < 0.2) notes.push("自社株買いを多くしている会社は、自己資本が小さくなり財務の点が低く出ることがあります。");
    const sc = score(m, "US");
    notes.push("決算は SEC EDGAR、株価と配当は Tiingo です。米国株の会社予想は無料では取れないので、成長は過去の決算だけで見ています。");
    notes.push("基準は一般的な目安で、同じ業種の平均とは比べていません。");
    const years = ni.slice(-4).map(f => f.end);
    return {
      ...base, ok: true, currency: "USD",
      asOf: { price: lastPx?.d ?? null, period: `${lastEnd.slice(0, 7).replace("-", "年")}月期`, disclosed: last.filed, latestPeriod: epsT?.basis ?? "" },
      price, eps: m.eps, epsBasis: m.epsBasis, bps, dps, mcap: price && shares ? price * shares : null,
      series: years.map(e => ({ p: e.slice(0, 7), sales: at(rev, e)?.val ?? null, np: at(ni, e)?.val ?? null, op: at(op, e)?.val ?? null, dps: null })),
      ...sc, notes, src: "SEC EDGAR・Tiingo",
    };
  }, force, write);
}

/* ---------- ログイン確認 ---------- */
async function requireUser(req: Request) {
  if (!ALLOWED_EMAIL) throw new HttpError(500, "ALLOWED_EMAIL が設定されていません");
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) throw new HttpError(401, "ログインしてください");
  const { data, error } = await createClient(SUPABASE_URL, SUPABASE_ANON_KEY).auth.getUser(token);
  if (error || !data?.user) throw new HttpError(401, "ログインの期限が切れました。もう一度ログインしてください");
  if ((data.user.email ?? "").toLowerCase() !== ALLOWED_EMAIL) throw new HttpError(403, "このアカウントでは使えません");
  return data.user;
}

const diagnose = (market: string, symbol: string, force: boolean, write: boolean) =>
  market === "US" ? diagnoseUS(symbol, force, write) : diagnoseJP(symbol, force, write);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const body = await req.json().catch(() => ({}));
    // 確かめ用（株ラボの自動実行と同じ合言葉で守る。結果はとっておかない）
    if (body.action === "probe") {
      const { data: k } = await db.from("st_config").select("value").eq("key", "cron_key").maybeSingle();
      if (!k?.value || req.headers.get("x-cron-key") !== k.value) throw new HttpError(401, "unauthorized");
      if (body.q) return json(await search(String(body.market ?? "JP"), String(body.q)));
      const out: Record<string, unknown> = {};
      for (const s of (Array.isArray(body.symbols) ? body.symbols : []).slice(0, 4)) {
        try { out[`${s.market}:${s.symbol}`] = await diagnose(s.market, String(s.symbol), true, false); }
        catch (e) { out[`${s.market}:${s.symbol}`] = { error: (e as Error).message }; }
      }
      return json(out);
    }
    await requireUser(req);
    switch (body.action) {
      case "search": return json(await search(body.market === "US" ? "US" : "JP", String(body.q ?? "").slice(0, 60)));
      case "diagnose": return json(await diagnose(body.market === "US" ? "US" : "JP", String(body.symbol ?? "").slice(0, 12), !!body.force, true));
      default: throw new HttpError(400, "unknown action");
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
