// 株ラボ（stock-trader）の Edge Function：持ち株カレンダー
// ・持ち株・投資信託の登録（銘柄と数は本人が入れる。実際の売買・証券口座へのつなぎ込みは一切しない）
// ・配当（権利確定日・配当落ち日）、決算発表日、大きく動いた日をまとめて返す
//
// データ源（株ラボがすでに使っているものだけ）
//   日本株: J-Quants … 決算発表予定日（/fins/earnings-date、/equities/earnings-calendar）、財務情報（/fins/summary の配当実績・予想と開示日）、
//                      東証の休みは計算で出す。配当金情報（/fins/dividend）はPremiumプランだけなので使わない
//   米国株: Tiingo   … 日足の divCash（配当落ち日と金額）。決算日は無料プランでは取れない
//   値動き: 株ラボの st_prices（足りない分は関数 stock-trader の bars で取り込む）
// Secrets: JQUANTS_API_KEY / TIINGO_API_KEY / ALLOWED_EMAIL（株ラボと共用）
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
const addMonths = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCMonth(t.getUTCMonth() + n); return t.toISOString().slice(0, 10); };
const ymd = (s: unknown) => { const v = String(s ?? ""); return /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : v.slice(0, 10); };
const numOr = (s: unknown) => { const v = String(s ?? "").trim(); if (v === "" || v === "-") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/* ---------- 時間の予算（関数の制限時間に当たらないように） ---------- */
let deadline = 0;
const timeLeft = () => deadline - Date.now();
class OutOfTime extends Error {}

/* ---------- J-Quants（無料プランは1分5回まで。429のときは待ってから） ---------- */
let jqGap = 0, jqLast = 0;
async function jq(path: string, params: Record<string, string>) {
  if (!JQUANTS_API_KEY) throw new HttpError(400, "J-Quants のAPIキーが未設定です");
  const out: any[] = [];
  let key = "";
  do {
    const u = new URL("https://api.jquants.com/v2" + path);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (key) u.searchParams.set("pagination_key", key);
    let j: any = null;
    for (let i = 0; i < 4; i++) {
      const wait = jqLast + jqGap - Date.now();
      if (wait > 0) { if (timeLeft() < wait + 5000) throw new OutOfTime(); await sleep(wait); }
      jqLast = Date.now();
      const r = await fetch(u.toString(), { headers: { "x-api-key": JQUANTS_API_KEY } });
      if (r.ok) { j = await r.json(); break; }
      const t = await r.text();
      if (r.status === 429) { jqGap = 12500; if (timeLeft() < 20000) throw new OutOfTime(); await sleep(13000); continue; }
      if (r.status >= 500) { await sleep(1000 * 2 ** i); continue; }
      throw new HttpError(r.status, `J-Quants（${r.status}）: ${t.slice(0, 160)}`);
    }
    if (!j) throw new HttpError(502, "J-Quants が混み合っています");
    out.push(...(j.data ?? []));
    key = j.pagination_key ?? "";
  } while (key);
  return out;
}

async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>, force = false): Promise<T> {
  if (!force) {
    const { data } = await db.from("st_ev_cache").select("data,fetched_at").eq("key", key).maybeSingle();
    if (data && Date.now() - Date.parse(data.fetched_at) < ttlMs) return data.data as T;
  }
  const v = await fn();
  await db.from("st_ev_cache").upsert({ key, data: v as any, fetched_at: new Date().toISOString() });
  return v;
}
async function cachedOnly<T>(key: string): Promise<T | null> {
  const { data } = await db.from("st_ev_cache").select("data").eq("key", key).maybeSingle();
  return (data?.data as T) ?? null;
}

/* ---------- 日本株のデータ ---------- */
type JPInfo = { summary: any[]; edates: any[]; errors: string[] };
const SUM_KEYS = ["DiscDate", "DocType", "CurPerType", "CurPerSt", "CurPerEn", "CurFYSt", "CurFYEn", "NxtFYSt", "NxtFYEn",
  "Div1Q", "Div2Q", "Div3Q", "DivFY", "DivAnn", "FDiv1Q", "FDiv2Q", "FDiv3Q", "FDivFY", "FDivAnn", "NxFDiv1Q", "NxFDiv2Q", "NxFDiv3Q", "NxFDivFY", "NxFDivAnn"];
async function jpInfo(code: string, force: boolean): Promise<JPInfo> {
  return await cached(`jp:${code}`, 12 * 3600e3, async () => {
    const errors: string[] = [];
    let summary: any[] = [], edates: any[] = [];
    try { summary = (await jq("/fins/summary", { code })).map(r => Object.fromEntries(SUM_KEYS.map(k => [k, r[k] ?? ""]))); }
    catch (e) { if (e instanceof OutOfTime) throw e; errors.push("財務情報: " + (e as Error).message); }
    try { edates = (await jq("/fins/earnings-date", { code })).map(r => ({ PubDate: ymd(r.PubDate), SchDate: ymd(r.SchDate), FQName: r.FQName ?? "" })); }
    catch (e) { if (e instanceof OutOfTime) throw e; errors.push("決算発表予定日: " + (e as Error).message); }
    return { summary, edates, errors };
  }, force);
}
// 翌営業日に決算を出す会社（3・9月期決算の会社だけ。全プランで使える）
async function jpEarnCal(force: boolean) {
  return await cached("jq:ecal", 6 * 3600e3, async () => {
    try { return { rows: (await jq("/equities/earnings-calendar", {})).map(r => ({ d: ymd(r.Date), code: String(r.Code ?? ""), fq: r.FQ ?? "" })), error: null }; }
    catch (e) { if (e instanceof OutOfTime) throw e; return { rows: [], error: (e as Error).message }; }
  }, force);
}
// 東証の休み（土日・祝日・振替休日・国民の休日・12/31〜1/3）。J-Quantsの取引カレンダーは無料プランだと12週間前までしか取れないので計算する
const holCache: Record<number, Set<string>> = {};
function jpHolidays(y: number) {
  if (holCache[y]) return holCache[y];
  const p = (m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const nthMon = (m: number, n: number) => { const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); return p(m, 1 + ((8 - first) % 7) + (n - 1) * 7); };
  const k = y - 1980, q = Math.floor(k / 4);
  const base = [p(1, 1), nthMon(1, 2), p(2, 11), p(2, 23), p(3, Math.floor(20.8431 + 0.242194 * k - q)), p(4, 29), p(5, 3), p(5, 4), p(5, 5),
    nthMon(7, 3), p(8, 11), nthMon(9, 3), p(9, Math.floor(23.2488 + 0.242194 * k - q)), nthMon(10, 2), p(11, 3), p(11, 23)];
  const set = new Set(base);
  for (const d of base) if (new Date(d + "T00:00:00Z").getUTCDay() === 0) { let x = addDays(d, 1); while (set.has(x)) x = addDays(x, 1); set.add(x); }
  for (const d of base) { const n = addDays(d, 2); if (set.has(n) && !set.has(addDays(d, 1)) && new Date(addDays(d, 1) + "T00:00:00Z").getUTCDay() !== 0) set.add(addDays(d, 1)); }
  for (const d of [p(1, 2), p(1, 3), p(12, 31)]) set.add(d);
  return (holCache[y] = set);
}
const isBizJP = (x: string) => ![0, 6].includes(new Date(x + "T00:00:00Z").getUTCDay()) && !jpHolidays(Number(x.slice(0, 4))).has(x);

/* ---------- 米国株のデータ ---------- */
type USInfo = { divs: { d: string; amt: number }[]; error: string | null };
async function usInfo(ticker: string, force: boolean): Promise<USInfo> {
  return await cached(`us:${ticker}`, 12 * 3600e3, async () => {
    if (!TIINGO_API_KEY) return { divs: [], error: "Tiingo のAPIトークンが未設定です" };
    const start = addDays(jstToday(), -3 * 366);
    const r = await fetch(`https://api.tiingo.com/tiingo/daily/${encodeURIComponent(ticker.toLowerCase())}/prices?startDate=${start}`,
      { headers: { "Content-Type": "application/json", "Authorization": `Token ${TIINGO_API_KEY}` } });
    if (!r.ok) return { divs: [], error: `Tiingo（${r.status}）: ${(await r.text()).slice(0, 120)}` };
    const rows = await r.json();
    const divs = (rows ?? []).filter((x: any) => Number(x.divCash) > 0).map((x: any) => ({ d: String(x.date).slice(0, 10), amt: Number(x.divCash) }));
    return { divs, error: null };
  }, force);
}

/* ---------- 値動き（株ラボの株価を使う） ---------- */
async function ensurePrices(req: Request, market: "JP" | "US", symbols: string[], from: string) {
  const errors: Record<string, string> = {};
  for (let i = 0; i < symbols.length; i += 10) {
    if (timeLeft() < 40000) break;
    try {
      const r = await fetch(`${SUPABASE_URL}/functions/v1/stock-trader`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": req.headers.get("Authorization") ?? "", "apikey": SUPABASE_ANON_KEY },
        body: JSON.stringify({ action: "bars", market, symbols: symbols.slice(i, i + 10), from: addDays(jstToday(), -3) }),
      });
      const j = await r.json().catch(() => ({}));
      Object.assign(errors, j.errors ?? {});
      if (j.error) for (const s of symbols.slice(i, i + 10)) errors[s] = j.error;
    } catch (e) { for (const s of symbols.slice(i, i + 10)) errors[s] = (e as Error).message; }
  }
  return errors;
}
async function loadCloses(market: string, symbol: string, from: string) {
  const { data } = await db.from("st_prices").select("d,c").eq("market", market).eq("symbol", symbol).gte("d", from).order("d").limit(1000);
  return (data ?? []) as { d: string; c: number }[];
}

/* ---------- 予定を組み立てる ---------- */
type Ev = { d: string; type: "earn" | "rec" | "last" | "exdiv" | "move"; hid: string; mk: string; sym: string; name: string; title: string; detail: string; est: boolean; src: string; pct?: number };

function prevBiz(d: string, n: number) {
  // d の日（休みならその前の営業日）から n 営業日さかのぼる
  let x = d; while (!isBizJP(x)) x = addDays(x, -1);
  for (let i = 0; i < n; i++) { x = addDays(x, -1); while (!isBizJP(x)) x = addDays(x, -1); }
  return x;
}
const yen = (v: number) => "¥" + v.toLocaleString("ja-JP", { maximumFractionDigits: 2 });
const usd = (v: number) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

function jpEvents(h: any, info: JPInfo, ecal: { rows: any[] }, from: string, to: string, today: string) {
  const ev: Ev[] = [], st: Record<string, string> = {};
  const base = { hid: h.id, mk: "JP", sym: h.symbol, name: h.name ?? h.symbol };
  const code5 = h.symbol.length === 4 ? h.symbol + "0" : h.symbol;
  // 決算発表
  const fsRows = info.summary.filter(r => /FinancialStatements/.test(r.DocType) && r.DiscDate).sort((a, b) => a.DiscDate < b.DiscDate ? -1 : 1);
  const confirmed: { d: string; fq: string }[] = [];
  for (const e of info.edates) if (e.SchDate) confirmed.push({ d: e.SchDate, fq: e.FQName });
  for (const r of ecal.rows) if (r.code === code5 && r.d) confirmed.push({ d: r.d, fq: r.fq });
  const seen = new Set<string>();
  for (const c of confirmed) {
    if (seen.has(c.d) || c.d < from || c.d > to) continue; seen.add(c.d);
    ev.push({ ...base, d: c.d, type: "earn", title: `決算発表${c.fq ? "（" + c.fq + (c.d < today ? "・発表済み" : "") + "）" : ""}`, detail: c.d < today ? "会社が出していた予定日" : "会社が出した予定日", est: false, src: "J-Quants 決算発表予定日" });
  }
  for (const r of fsRows) if (r.DiscDate >= from && r.DiscDate < today && !seen.has(r.DiscDate)) {
    seen.add(r.DiscDate);
    ev.push({ ...base, d: r.DiscDate, type: "earn", title: `決算発表（${r.CurPerType}・発表済み）`, detail: "決算短信の開示日", est: false, src: "J-Quants 財務情報" });
  }
  // 予定日がまだ出ていない分は、去年の同じ四半期の開示日から予想
  const lastByQ: Record<string, string> = {};
  for (const r of fsRows) lastByQ[r.CurPerType] = r.DiscDate;
  for (const e of info.edates) if (e.SchDate && e.SchDate < today && e.FQName && (!lastByQ[e.FQName] || lastByQ[e.FQName] < e.SchDate)) lastByQ[e.FQName] = e.SchDate;
  const upcoming = confirmed.filter(c => c.d >= today);
  for (const [q, d] of Object.entries(lastByQ).sort((a, b) => a[1] < b[1] ? -1 : 1)) {
    let g = addDays(d, 364); while (g < today) g = addDays(g, 364);
    if (g > to) continue;
    if (upcoming.some(c => Math.abs(Date.parse(c.d) - Date.parse(g)) < 40 * DAY)) continue;
    ev.push({ ...base, d: g, type: "earn", title: `決算発表（${q}・予想）`, detail: `去年は${md(d)}に発表。予定日が出たら確定日に置きかわります`, est: true, src: "J-Quants 財務情報の開示日から予想" });
  }
  st.earn = upcoming.length ? "予定日あり" : Object.keys(lastByQ).length ? "去年の発表日から予想" : "取れない";
  // 配当（権利確定日と権利付き最終日）
  const withDiv = info.summary.filter(r => r.CurFYEn).sort((a, b) => a.DiscDate < b.DiscDate ? -1 : 1);
  const L = withDiv[withDiv.length - 1];
  let nDiv = 0;
  if (L) {
    const years: { st: string; en: string; v: Record<string, number | null>; kind: string }[] = [];
    const pick = (a: unknown, b: unknown) => numOr(a) ?? numOr(b);
    years.push({ st: L.CurFYSt, en: L.CurFYEn, kind: "",
      v: { "1Q": pick(L.Div1Q, L.FDiv1Q), "2Q": pick(L.Div2Q, L.FDiv2Q), "3Q": pick(L.Div3Q, L.FDiv3Q), FY: pick(L.DivFY, L.FDivFY) } });
    const nSt = L.NxtFYSt || addDays(L.CurFYEn, 1), nEn = L.NxtFYEn || addDays(addMonths(addDays(L.CurFYEn, 1), 12), -1);
    years.push({ st: nSt, en: nEn, kind: "来期",
      v: { "1Q": numOr(L.NxFDiv1Q), "2Q": numOr(L.NxFDiv2Q), "3Q": numOr(L.NxFDiv3Q), FY: numOr(L.NxFDivFY) } });
    const prevAnn = numOr(L.DivAnn) ?? numOr(L.FDivAnn);
    for (const y of years) {
      if (!y.st || !y.en) continue;
      const ends: Record<string, string> = { "1Q": addDays(addMonths(y.st, 3), -1), "2Q": addDays(addMonths(y.st, 6), -1), "3Q": addDays(addMonths(y.st, 9), -1), FY: y.en };
      for (const q of ["1Q", "2Q", "3Q", "FY"]) {
        const amt = y.v[q];
        const d = ends[q];
        if (d < from || d > to) continue;
        // 1Q・3Q は配当がある会社だけ。2Q・期末は金額が出ていなくても、去年配当があれば「金額未定」で出す
        if (amt == null && (q === "1Q" || q === "3Q" || !(prevAnn && prevAnn > 0))) continue;
        if (amt === 0) continue;
        const per = amt != null ? `1株 ${yen(amt)}${h.qty ? `（${Number(h.qty).toLocaleString("ja-JP")}株で ${yen(amt * h.qty)}・税引前）` : ""}` : "金額は未定";
        const label = q === "FY" ? "期末配当" : q === "2Q" ? "中間配当" : `${q}末配当`;
        const isEst = amt == null || y.kind === "来期" || numOr((L as any)["Div" + q]) == null;
        ev.push({ ...base, d, type: "rec", title: `${label}の権利確定日${y.kind ? "（" + y.kind + "）" : ""}`, detail: `${per}${isEst ? "・会社の予想" : "・実績"}。支払日は取れません`, est: isEst, src: "J-Quants 財務情報（期末日から計算）" });
        const last = prevBiz(d, 2);
        if (last >= from) ev.push({ ...base, d: last, type: "last", title: `${label}の権利付き最終日`, detail: `この日の大引けまでに持っていれば${label}がもらえます（権利確定日の2営業日前）`, est: false, src: "権利確定日から計算" });
        nDiv++;
      }
    }
    if (!nDiv && prevAnn === 0) st.div = "無配";
  }
  st.div = st.div ?? (nDiv ? "期末日と配当予想から計算" : "取れない");
  return { ev, st };
}

function usEvents(h: any, info: USInfo, from: string, to: string, today: string) {
  const ev: Ev[] = [], st: Record<string, string> = {};
  const base = { hid: h.id, mk: "US", sym: h.symbol, name: h.name ?? h.symbol };
  const qty = h.qty ? Number(h.qty) : 0;
  const amtTxt = (a: number) => `1株 ${usd(a)}${qty ? `（${qty.toLocaleString("en-US")}株で ${usd(a * qty)}・税引前）` : ""}`;
  for (const x of info.divs) if (x.d >= from && x.d <= to)
    ev.push({ ...base, d: x.d, type: "exdiv", title: "配当落ち日（済み）", detail: `${amtTxt(x.amt)}。前の日までに持っていれば対象`, est: false, src: "Tiingo 日足の配当" });
  const ds = info.divs.map(x => x.d);
  if (ds.length >= 2) {
    const gaps = ds.slice(1).map((d, i) => (Date.parse(d) - Date.parse(ds[i])) / DAY).slice(-4).sort((a, b) => a - b);
    const gap = Math.round(gaps[Math.floor(gaps.length / 2)]);
    if (gap >= 20 && gap <= 400) {
      let g = addDays(ds[ds.length - 1], gap), n = 0;
      while (g <= to && n < 6) {
        if (g >= today) { ev.push({ ...base, d: g, type: "exdiv", title: "配当落ち日（予想）", detail: `${amtTxt(info.divs[info.divs.length - 1].amt)}（前回と同じ額と仮定）。これまでの間隔（約${gap}日）から予想`, est: true, src: "Tiingo の過去の配当から予想" }); n++; }
        g = addDays(g, gap);
      }
      st.div = "過去の配当落ち日から予想";
    }
  }
  st.div = st.div ?? (ds.length ? "過去の配当だけ" : info.error ? "取れない" : "この3年は配当なし");
  st.earn = "取れない";
  return { ev, st };
}

function moveEvents(h: any, bars: { d: string; c: number }[], from: string) {
  const ev: Ev[] = [];
  for (let i = 1; i < bars.length; i++) {
    const p = (bars[i].c / bars[i - 1].c - 1) * 100;
    if (bars[i].d < from || !Number.isFinite(p) || Math.abs(p) < 3) continue;
    ev.push({ hid: h.id, mk: h.market, sym: h.symbol, name: h.name ?? h.symbol, d: bars[i].d, type: "move", pct: Math.round(p * 10) / 10,
      title: `${p > 0 ? "上がった" : "下がった"} ${p > 0 ? "+" : ""}${p.toFixed(1)}%`, detail: `終値 ${h.market === "US" ? bars[i].c.toFixed(2) : bars[i].c.toLocaleString("ja-JP")}（前の日 ${h.market === "US" ? bars[i - 1].c.toFixed(2) : bars[i - 1].c.toLocaleString("ja-JP")}）`, est: false, src: "株ラボの株価" });
  }
  return ev;
}

const WHERE = {
  jpPay: "支払日：決算短信の「配当金支払開始予定日」か、楽天証券・SBI証券の配当金の受取予定で確かめてください",
  jpNoData: "J-Quantsにこの銘柄の決算・配当の情報がありません（ETF・REITなど）。運用会社のサイトで確かめてください",
  usEarn: "決算日：Tiingoの無料プランでは取れません。各社のIRページ（Investor Relations）か、Nasdaq.comのEarnings Calendarで確かめてください",
  usPay: "支払日：取れません。各社のIRの配当ページか、証券会社の外国株の配当金予定で確かめてください",
  jpFund: "日本の投資信託は、J-QuantsにもTiingoにもデータがないため、基準価額・分配金・決算日は取れません。楽天証券・SBI証券の保有商品ページか、運用会社の月次レポートで確かめてください",
  usFund: "米国の投資信託は、Tiingoで値動きと分配金が取れることがあります。決算発表はありません",
  jpDelay: "J-Quantsの無料プランは12週間遅れのため、日本株の値動きと財務情報は約3か月前までです。決算予定日も、発表から12週間たつまで出てこないことがあります",
};

async function buildEvents(req: Request | null, holdings: any[], force: boolean) {
  const today = jstToday(), from = addDays(today, -120), to = addDays(today, 365);
  const priced = holdings.filter(h => h.symbol && !(h.market === "JP" && h.kind === "fund"));
  // 株価を取り込む（株ラボの関数 stock-trader に任せる）
  const priceErr: Record<string, string> = {};
  if (req) for (const m of ["JP", "US"] as const) {
    const syms = [...new Set(priced.filter(h => h.market === m).map(h => h.symbol))];
    if (syms.length) for (const [s, e] of Object.entries(await ensurePrices(req, m, syms, from))) priceErr[`${m}:${s}`] = e;
  }
  const events: Ev[] = [], status: Record<string, any> = {}, pending: string[] = [];
  const needJP = holdings.some(h => h.market === "JP" && h.kind === "stock" && h.symbol);
  let ecal = { rows: [] as any[], error: null as string | null };
  const globalNotes: string[] = [];
  if (needJP) {
    try { ecal = await jpEarnCal(force); } catch (e) { if (!(e instanceof OutOfTime)) throw e; ecal = (await cachedOnly<any>("jq:ecal")) ?? ecal; }
    globalNotes.push(WHERE.jpDelay);
  }
  for (const h of holdings) {
    const s: any = { notes: [] as string[] };
    status[h.id] = s;
    // 値動き
    if (h.symbol && !(h.market === "JP" && h.kind === "fund")) {
      const bars = await loadCloses(h.market, h.symbol, addDays(from, -10));
      if (bars.length) {
        const a = bars[bars.length - 1], b = bars[bars.length - 2];
        s.last = { d: a.d, c: a.c, chg: b ? Math.round((a.c / b.c - 1) * 1000) / 10 : null };
        events.push(...moveEvents(h, bars, from));
        s.move = "あり";
      } else { s.move = "取れない"; if (priceErr[`${h.market}:${h.symbol}`]) s.notes.push("株価：" + priceErr[`${h.market}:${h.symbol}`]); }
    }
    try {
      if (h.market === "JP" && h.kind === "fund") { s.earn = s.div = s.move = "取れない"; s.notes.push(WHERE.jpFund); continue; }
      if (h.market === "JP") {
        const info = await jpInfo(h.symbol, force);
        const r = jpEvents(h, info, ecal, from, to, today);
        events.push(...r.ev); Object.assign(s, r.st);
        if (!info.summary.length) s.notes.push(WHERE.jpNoData);
        else if (s.div !== "無配") s.notes.push(WHERE.jpPay);
        for (const e of info.errors) s.notes.push(e);
      } else {
        const info = await usInfo(h.symbol, force);
        const r = usEvents(h, info, from, to, today);
        events.push(...r.ev); Object.assign(s, r.st);
        if (h.kind === "fund") { s.earn = "なし"; s.notes.push(WHERE.usFund); }
        else s.notes.push(WHERE.usEarn);
        if (r.ev.length) s.notes.push(WHERE.usPay);
        if (info.error) s.notes.push(info.error);
      }
    } catch (e) {
      if (e instanceof OutOfTime) { pending.push(h.id); s.pending = true; continue; }
      s.notes.push((e as Error).message);
    }
  }
  events.sort((a, b) => a.d < b.d ? -1 : a.d > b.d ? 1 : 0);
  return { today, from, to, holdings, status, events, pending, notes: globalNotes, ecalError: ecal.error };
}

/* ---------- 持ち株の登録 ---------- */
async function saveHolding(userId: string, b: any) {
  const market = b.market === "US" ? "US" : "JP";
  const kind = b.kind === "fund" ? "fund" : "stock";
  let symbol = String(b.symbol ?? "").trim().toUpperCase();
  const name = String(b.name ?? "").trim().slice(0, 60) || null;
  if (kind === "stock" || market === "US") {
    if (market === "JP" && !/^\d{4}[0-9A-Z]?$|^\d{3}[A-Z]\d?$/.test(symbol)) throw new HttpError(400, "銘柄コードが正しくありません（例: 7203）");
    if (market === "US" && !/^[A-Z][A-Z0-9.\-]{0,9}$/.test(symbol)) throw new HttpError(400, "ティッカーが正しくありません（例: AAPL、VFIAX）");
  } else {
    symbol = symbol.slice(0, 20);
    if (!name && !symbol) throw new HttpError(400, "投資信託の名前を入れてください");
  }
  const qtyRaw = String(b.qty ?? "").replace(/[,\s]/g, "");
  const qty = qtyRaw === "" ? null : Number(qtyRaw);
  if (qty != null && (!Number.isFinite(qty) || qty < 0)) throw new HttpError(400, "数は0以上の数字で入れてください");
  const row = { user_id: userId, market, kind, symbol, name, qty, note: String(b.note ?? "").trim().slice(0, 100) || null };
  if (b.id) {
    const { error } = await db.from("st_holdings").update(row).eq("id", b.id).eq("user_id", userId);
    if (error) throw new HttpError(500, error.message);
  } else {
    const { count } = await db.from("st_holdings").select("id", { count: "exact", head: true }).eq("user_id", userId);
    if ((count ?? 0) >= 40) throw new HttpError(400, "登録できるのは40件までです");
    const { error } = await db.from("st_holdings").insert(row);
    if (error) throw new HttpError(500, error.message);
  }
  // 名前が空なら株ラボの銘柄一覧から補う
  if (!name && symbol) {
    const { data: sy } = await db.from("st_symbols").select("name").eq("market", market).eq("symbol", symbol).maybeSingle();
    if (sy?.name) await db.from("st_holdings").update({ name: sy.name }).eq("user_id", userId).eq("market", market).eq("symbol", symbol).is("name", null);
  }
  return { ok: true };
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  deadline = Date.now() + 110000; jqGap = 0;
  try {
    const body = await req.json().catch(() => ({}));
    // 取れるデータの確認（株ラボの自動実行と同じ合言葉で守る。何も書きかえない）
    if (body.action === "probe") {
      const { data: k } = await db.from("st_config").select("value").eq("key", "cron_key").maybeSingle();
      if (!k?.value || req.headers.get("x-cron-key") !== k.value) throw new HttpError(401, "unauthorized");
      const out: Record<string, unknown> = {};
      const code = String(body.code ?? "7203"), ticker = String(body.ticker ?? "MSFT");
      const t = async (name: string, f: () => Promise<unknown>) => { try { out[name] = await f(); } catch (e) { out[name] = { error: (e as Error).message }; } };
      await t("summary", async () => { const r = await jq("/fins/summary", { code }); return { n: r.length, last: r.slice(-2) }; });
      await t("edate", async () => { const r = await jq("/fins/earnings-date", { code }); return { n: r.length, last: r.slice(-3) }; });
      await t("ecal", async () => { const r = await jq("/equities/earnings-calendar", {}); return { n: r.length, first: r.slice(0, 2) }; });
      await t("hol", async () => [...jpHolidays(2026), ...jpHolidays(2027)].sort());
      await t("tiingo", async () => { const i = await usInfo(ticker, true); return { n: i.divs.length, last: i.divs.slice(-5), error: i.error }; });
      return json(out);
    }
    // 予定の組み立てを、保存しない仮の持ち株で確かめる（株価の取り込みはしない）
    if (body.action === "probe_events") {
      const { data: k } = await db.from("st_config").select("value").eq("key", "cron_key").maybeSingle();
      if (!k?.value || req.headers.get("x-cron-key") !== k.value) throw new HttpError(401, "unauthorized");
      const hs = (Array.isArray(body.holdings) ? body.holdings : []).slice(0, 10).map((h: any, i: number) => ({ id: "t" + i, market: h.market, kind: h.kind ?? "stock", symbol: h.symbol ?? "", name: h.name ?? null, qty: h.qty ?? null }));
      return json(await buildEvents(null, hs, !!body.force));
    }
    const user = await requireUser(req);
    switch (body.action) {
      case "save_holding": return json(await saveHolding(user.id, body));
      case "delete_holding": {
        const { error } = await db.from("st_holdings").delete().eq("id", String(body.id ?? "")).eq("user_id", user.id);
        if (error) throw new HttpError(500, error.message);
        return json({ ok: true });
      }
      case "events": {
        const { data: hs, error } = await db.from("st_holdings").select("*").eq("user_id", user.id).order("created_at");
        if (error) throw new HttpError(500, error.message);
        return json(await buildEvents(req, (hs ?? []) as any[], !!body.force));
      }
      default: throw new HttpError(400, "unknown action");
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
