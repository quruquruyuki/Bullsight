// Bullsight（stock-trader）の Edge Function：持ち株ニュースの朝まとめ
// 毎朝 8:00（JST, pg_cron）に、持ち株（st_holdings）と動いている模擬取引ボットの銘柄について、
// ニュース・適時開示を集め、良い材料か悪い材料かと前の日の値動きを一言ずつ添えて表 st_news に入れる。
// 見るだけ。売買・証券口座へのつなぎ込みは一切しない。Bullsight本体（stock-trader）は触らない。
//
// データ源（無料で使えるものだけ）
//   米国株の発表: SEC EDGAR の提出書類（8-K・10-Q・10-K など。米国政府の公開データ・無料）。Tiingo のニュースAPIは無料プランでは使えない（403）
//   米国株の前日の値動き: Tiingo の日足
//   日本株の適時開示: やのしん TDnet WEB-API（非公式・無料・認証なし。TDnetの開示の表題とPDFへのリンク）
//   日本株のニュース記事・前日の値動き: 取れない（規約上自動で集められる無料の元がない／J-Quants無料版は12週間遅れ）
// 良い・悪いの判定: Claude（app_settings stock-trader/news_model、初期値 claude-haiku-5-5）。
//   オフ（stock-trader/news_ai = false）のときは言葉で簡単に判定（無料）
// Secrets: TIINGO_API_KEY / ANTHROPIC_API_KEY / ALLOWED_EMAIL（Bullsight・ほかのアプリと共用）
// action: 定時実行・preview・test_push（x-cron-key = st_config cron_key）/ get・run・set_ai・set_enabled（ログイン中の本人だけ）
// 設定 stock-trader/news_enabled（初期値オフ）：オフの間は何も集めず、AIも通知も動かない
// 悪い材料が1件以上あった朝だけ、Bullsightの通知（表 st_push_subs、鍵は st_config vapid）で知らせる
import { createClient } from "jsr:@supabase/supabase-js@2";
import { sendPush, type Vapid } from "./push.ts";

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const TIINGO_API_KEY = env("TIINGO_API_KEY", "TIINGO_KEY", "TIINGO_TOKEN");
const ANTHROPIC_API_KEY = env("ANTHROPIC_API_KEY");
const ALLOWED_EMAIL = env("ALLOWED_EMAIL").toLowerCase().split(",")[0].trim();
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
const jstNow = () => new Date(Date.now() + 9 * 3600e3);
const jstToday = () => jstNow().toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const WINDOW_H = 30; // 前の朝から今朝までのぶん（少し重ねる）

const withTimeout = async (url: string, init: RequestInit = {}, ms = 20000) => {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try { return await fetch(url, { ...init, signal: c.signal }); } finally { clearTimeout(t); }
};

/* ---------- 設定（共通設定 app_settings） ---------- */
async function setting<T>(key: string, dflt: T): Promise<T> {
  const { data } = await db.from("app_settings").select("value").eq("app", "stock-trader").eq("key", key).maybeSingle();
  return (data?.value ?? dflt) as T;
}
async function setSetting(key: string, value: unknown, note: string) {
  await db.from("app_settings").upsert({ app: "stock-trader", key, value, note, updated_at: new Date().toISOString() }, { onConflict: "app,key" });
}
async function globalSetting<T>(key: string, dflt: T): Promise<T> {
  const { data } = await db.from("app_settings").select("value").eq("app", "global").eq("key", key).maybeSingle();
  return (data?.value ?? dflt) as T;
}

/* ---------- 銘柄（持ち株＋動いている模擬取引ボット） ---------- */
type Sym = { market: "JP" | "US"; symbol: string; name: string; from: string[] };
async function symbolsFor(userId: string) {
  const { data: hs } = await db.from("st_holdings").select("market,kind,symbol,name").eq("user_id", userId).order("created_at");
  const { data: bs } = await db.from("st_bots").select("name,market,cfg,active").eq("user_id", userId).eq("active", true);
  const map = new Map<string, Sym>();
  const skipped: string[] = [];
  const add = (market: "JP" | "US", symbol: string, name: string | null, from: string) => {
    const s = String(symbol ?? "").trim().toUpperCase();
    if (!s) return;
    const k = `${market}:${s}`;
    const o = map.get(k) ?? { market, symbol: s, name: name || s, from: [] };
    if (name && o.name === s) o.name = name;
    if (!o.from.includes(from)) o.from.push(from);
    map.set(k, o);
  };
  for (const h of hs ?? []) {
    if (h.market === "JP" && h.kind === "fund") { skipped.push(h.name || h.symbol || "日本の投資信託"); continue; }
    add(h.market, h.symbol, h.name, "持ち株");
  }
  for (const b of bs ?? []) for (const s of (b.cfg?.symbols ?? []) as string[]) add(b.market === "JP" ? "JP" : "US", s, null, "模擬取引");
  const list = [...map.values()].slice(0, 40);
  // 名前をBullsightの銘柄一覧から補う
  for (const s of list) if (s.name === s.symbol) {
    const { data } = await db.from("st_symbols").select("name").eq("market", s.market).eq("symbol", s.symbol).maybeSingle();
    if (data?.name) s.name = data.name;
  }
  return { list, skipped };
}

/* ---------- ニュース ---------- */
type Item = { sym: string; mk: "JP" | "US"; kind: "news" | "tdnet" | "filing"; title: string; desc: string; url: string; src: string; at: string; judge?: "good" | "bad" | "neutral"; line?: string; by?: "ai" | "word" };
const httpUrl = (u: unknown) => { const s = String(u ?? ""); return /^https?:\/\//i.test(s) ? s : ""; };

// 米国株：SEC EDGAR の提出書類（8-K＝会社の重要な発表・決算、10-Q・10-K など）。米国政府の公開データで無料。
// 8-K は添付の発表文（Exhibit 99）の頭の部分を読んで判定に使う
const SEC_UA = env("SEC_USER_AGENT") || "StockLab personal app";
const SEC_FORMS = new Set(["8-K", "8-K/A", "10-Q", "10-K", "6-K", "20-F", "DEF 14A"]);
const FORM_JA: Record<string, string> = { "8-K": "重要な発表（8-K）", "8-K/A": "重要な発表の訂正（8-K/A）", "10-Q": "四半期報告書（10-Q）", "10-K": "年次報告書（10-K）", "6-K": "外国企業の発表（6-K）", "20-F": "外国企業の年次報告書（20-F）", "DEF 14A": "株主総会の招集通知（DEF 14A）" };
const ITEM_JA: Record<string, string> = { "1.01": "重要な契約", "1.02": "契約の終了", "1.05": "サイバー攻撃などの事故", "2.01": "買収・売却の完了", "2.02": "決算発表", "2.03": "借入・社債", "2.05": "リストラ費用", "2.06": "減損", "3.01": "上場廃止などの通知", "3.02": "株式の発行", "4.01": "監査法人の交代", "4.02": "過去の決算の訂正", "5.02": "役員の異動", "5.03": "定款の変更", "5.07": "株主総会の結果", "7.01": "投資家向けの開示", "8.01": "その他の発表" };
const secGet = (u: string) => withTimeout(u, { headers: { "User-Agent": SEC_UA, Accept: "application/json, text/html" } });
const stripHtml = (h: string) => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/&#8217;|&rsquo;/g, "'").replace(/&#8220;|&#8221;|&ldquo;|&rdquo;/g, '"').replace(/&#\d+;|&\w+;/g, " ").replace(/\s+/g, " ").trim();
const etToIso = (s: string) => { // acceptanceDateTime は東部時間なのに Z が付いている
  const base = s.replace(/\.\d+Z?$|Z$/, ""); const m = Number(base.slice(5, 7));
  return new Date(base + (m >= 4 && m <= 10 ? "-04:00" : "-05:00")).toISOString();
};
async function usFilings(syms: Sym[], sinceMs: number, notes: string[]) {
  if (!syms.length) return [] as Item[];
  let map: Record<string, number> = {};
  try {
    const r = await secGet("https://www.sec.gov/files/company_tickers.json");
    if (!r.ok) { notes.push(`米国株の提出書類：SEC EDGAR に入れませんでした（${r.status}）`); return []; }
    for (const v of Object.values(await r.json()) as any[]) map[String(v.ticker).toUpperCase()] = Number(v.cik_str);
  } catch (e) { notes.push(`米国株の提出書類：SEC EDGAR に入れませんでした（${(e as Error).message.slice(0, 80)}）`); return []; }
  const out: Item[] = [], noCik: string[] = [];
  for (const s of syms) {
    const cik = map[s.symbol.replace(".", "-")] ?? map[s.symbol];
    if (!cik) { noCik.push(s.symbol); continue; }
    try {
      const r = await secGet(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, "0")}.json`);
      if (!r.ok) { notes.push(`${s.symbol}の提出書類：取れませんでした（${r.status}）`); continue; }
      const f = (await r.json())?.filings?.recent ?? {};
      const n = Math.min((f.form ?? []).length, 60);
      for (let i = 0; i < n; i++) {
        const form = String(f.form[i]);
        if (!SEC_FORMS.has(form)) continue;
        const at = f.acceptanceDateTime?.[i] ? etToIso(String(f.acceptanceDateTime[i])) : new Date(f.filingDate[i] + "T21:00:00Z").toISOString();
        if (Date.parse(at) < sinceMs) continue;
        const acc = String(f.accessionNumber[i]).replace(/-/g, ""), doc = String(f.primaryDocument?.[i] ?? "");
        const items = String(f.items?.[i] ?? "").split(",").map(x => x.trim()).filter(x => x && x !== "9.01");
        const title = `${FORM_JA[form] ?? form}${items.length ? "：" + items.map(x => ITEM_JA[x] ?? `項目${x}`).join("・") : ""}`;
        const folder = `https://www.sec.gov/Archives/edgar/data/${cik}/${acc}`;
        let desc = String(f.primaryDocDescription?.[i] ?? "");
        if (form.startsWith("8-K") || form === "6-K") {
          try {
            const ix = await secGet(`${folder}/index.json`);
            const names: string[] = ix.ok ? ((await ix.json())?.directory?.item ?? []).map((x: any) => String(x.name)) : [];
            const ex = names.find(x => /ex-?99/i.test(x) && /\.html?$/i.test(x)) ?? (doc && /\.html?$/i.test(doc) ? doc : "");
            if (ex) {
              const h = await secGet(`${folder}/${ex}`);
              if (h.ok) {
                const t = stripHtml(await h.text());
                const k = ex === doc ? t.search(/Item \d\.\d\d/) : -1; // 本体の書類は表紙の決まり文句を飛ばして「Item」から
                desc = t.slice(Math.max(0, k), Math.max(0, k) + 2500);
              }
            }
          } catch { /* 本文が取れなくても表題だけで並べる */ }
        }
        out.push({ sym: s.symbol, mk: "US", kind: "filing", title, desc, url: doc ? `${folder}/${doc}` : `${folder}/`, src: "SEC EDGAR", at });
      }
    } catch (e) { notes.push(`${s.symbol}の提出書類：取れませんでした（${(e as Error).message.slice(0, 80)}）`); }
  }
  if (noCik.length) notes.push(`${noCik.join("・")}はSEC EDGARに登録がないため、提出書類は出ません（投資信託など）`);
  return out.sort((a, b) => b.at < a.at ? -1 : 1);
}

async function jpDisclosures(syms: Sym[], sinceMs: number, notes: string[]) {
  if (!syms.length) return [] as Item[];
  const codes = syms.map(s => s.symbol.slice(0, 4));
  const out: Item[] = [];
  for (let i = 0; i < codes.length; i += 20) {
    const part = codes.slice(i, i + 20);
    try {
      const r = await withTimeout(`https://webapi.yanoshin.jp/webapi/tdnet/list/${part.join("-")}.json2?limit=200`, { headers: { "User-Agent": "stock-lab-personal" } });
      if (!r.ok) { notes.push(`日本株の適時開示：取れませんでした（${r.status}）`); continue; }
      const j = await r.json();
      const items = Array.isArray(j?.items) ? j.items : [];
      for (const it of items) {
        const t = it.Tdnet ?? it.TDnet ?? it;
        const pub = String(t.pubdate ?? ""); // JST の "YYYY-MM-DD HH:MM:SS"
        const at = pub ? new Date(pub.replace(" ", "T") + "+09:00").toISOString() : "";
        if (!at || Date.parse(at) < sinceMs) continue;
        const code = String(t.company_code ?? "").slice(0, 4);
        const s = syms.find(x => x.symbol.slice(0, 4) === code);
        if (!s) continue;
        out.push({ sym: s.symbol, mk: "JP", kind: "tdnet", title: String(t.title ?? "").slice(0, 300), desc: "", url: httpUrl(t.document_url), src: "TDnet 適時開示", at });
      }
    } catch (e) { notes.push(`日本株の適時開示：取れませんでした（${(e as Error).message.slice(0, 80)}）`); }
  }
  return out.sort((a, b) => b.at < a.at ? -1 : 1);
}

/* ---------- 前の日の値動き（米国株だけ） ---------- */
async function usMove(sym: string) {
  if (!TIINGO_API_KEY) return { error: "Tiingo のAPIトークンが未設定です" };
  try {
    const r = await withTimeout(`https://api.tiingo.com/tiingo/daily/${encodeURIComponent(sym.toLowerCase())}/prices?startDate=${addDays(jstToday(), -12)}`,
      { headers: { "Content-Type": "application/json", Authorization: `Token ${TIINGO_API_KEY}` } });
    if (!r.ok) return { error: `Tiingo（${r.status}）` };
    const rows = (await r.json()) as any[];
    if (!Array.isArray(rows) || rows.length < 2) return { error: "株価が足りません" };
    const a = rows[rows.length - 1], b = rows[rows.length - 2];
    const c = Number(a.adjClose ?? a.close), p = Number(b.adjClose ?? b.close);
    return { d: String(a.date).slice(0, 10), close: Number(a.close), chg: Math.round((c / p - 1) * 1000) / 10 };
  } catch (e) { return { error: (e as Error).message.slice(0, 80) }; }
}

/* ---------- 良い・悪いの判定 ---------- */
const GOOD = /上方修正|増配|復配|記念配当|自己株式の取得|自己株式取得|自社株買い|株式分割|最高益|増益|黒字転換|業務提携|資本提携|受注|承認取得|beats?\b|tops? (estimates|expectations)|raises? (guidance|outlook|dividend)|record (revenue|profit|high)|upgrade|buyback|repurchase|approval|surge|soar|rall(y|ies)/i;
const BAD = /下方修正|減配|無配|特別損失|減損|赤字|減益|業績予想の修正.*下回|延期|中止|訴訟|行政処分|不適切|調査委員会|上場廃止|misses?\b|falls? short|cuts? (guidance|outlook|dividend)|downgrade|lawsuit|probe|investigation|recall|layoffs?|plunge|slump|tumble|drop/i;
function wordJudge(it: Item) {
  const t = it.title + " " + it.desc;
  const g = GOOD.test(t), b = BAD.test(t);
  it.judge = g && !b ? "good" : b && !g ? "bad" : "neutral";
  it.line = it.title.slice(0, 80);
  it.by = "word";
}

const AI_SYSTEM = `あなたは個人投資家のための株のニュース係です。持ち株について集めたニュース・適時開示・提出書類の一つ一つを、その銘柄を持っている人にとって
"good"（株価に良い材料）・"bad"（悪い材料）・"neutral"（どちらとも言えない・関係が薄い・ただの解説）のどれかに分けます。
迷ったら neutral にします。記事の中身を推測で盛らず、表題と本文の頭に書いてあることだけで判断します（決算なら、売上・利益が前年や会社の見通しより良いか悪いか）。
line は日本語40字以内の一言で、何があったかを書きます（英語の記事も日本語にする）。本文が短い・ないときは表題から書き、「本文なし」「確認できず」などとは書きません。投資の助言や「買い・売り」は書きません。
出力はJSONだけ：{"items":[{"i":番号,"judge":"good|bad|neutral","line":"..."}]}`;

function pickJson(s: string) {
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("AIの答えを読めませんでした");
  return JSON.parse(m[0]);
}
async function aiJudge(items: Item[], names: Record<string, string>, model: string) {
  if (!ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY が設定されていません");
  const input = items.map((x, i) => ({ i, 銘柄: `${x.sym} ${names[`${x.mk}:${x.sym}`] ?? ""}`.trim(), 種類: x.kind === "tdnet" ? "適時開示" : x.kind === "filing" ? "米国SECへの提出書類" : "ニュース", 表題: x.title, 本文の頭: x.desc.slice(0, x.kind === "filing" ? 2500 : 300) }));
  const r = await withTimeout("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 8000, output_config: { effort: "low" }, system: AI_SYSTEM, messages: [{ role: "user", content: JSON.stringify(input) }] }),
  }, 90000);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`AI（${r.status}）${String(d?.error?.message ?? "").slice(0, 120)}`);
  if (d.stop_reason === "refusal") throw new Error("AIが判定を断りました");
  const text = (d.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  const out = pickJson(text);
  for (const o of out.items ?? []) {
    const it = items[Number(o.i)];
    if (!it || !["good", "bad", "neutral"].includes(o.judge)) continue;
    it.judge = o.judge; it.line = String(o.line ?? "").slice(0, 60) || it.title.slice(0, 60); it.by = "ai";
  }
  return { input: Number(d.usage?.input_tokens ?? 0), output: Number(d.usage?.output_tokens ?? 0) };
}
async function costYen(model: string, u: { input: number; output: number }) {
  const prices = await globalSetting<Record<string, { in: number; out: number }>>("prices", {});
  const p = prices[model] ?? (/haiku-5-5/.test(model) ? { in: 0.10, out: 0.50 } : null);
  if (!p) return null;
  const usd = (u.input * p.in + u.output * p.out) / 1e6;
  const fx = Number(await globalSetting<number>("usd_jpy", 155)) || 155;
  return Math.round(usd * fx * 100) / 100;
}

/* ---------- 通知（Bullsightの通知と同じしくみ） ---------- */
async function notify(userId: string, msg: { title: string; body: string; tag?: string; url?: string }) {
  const { data: subs } = await db.from("st_push_subs").select("*").eq("user_id", userId);
  if (!subs?.length) return { subs: 0, sent: 0 };
  const { data: k } = await db.from("st_config").select("value").eq("key", "vapid").maybeSingle();
  if (!k?.value) return { subs: subs.length, sent: 0, error: "通知の鍵がありません（Bullsightの設定で通知をオンにしてください）" };
  const v = JSON.parse(k.value) as Vapid;
  let sent = 0; const errors: string[] = [];
  for (const s of subs) {
    try {
      const r = await sendPush(s, msg, v, ALLOWED_EMAIL ? `mailto:${ALLOWED_EMAIL}` : undefined);
      if (r === "ok") sent++;
      else if (r === "gone") await db.from("st_push_subs").delete().eq("id", s.id);
      else errors.push(r.slice(0, 120));
    } catch (e) { errors.push((e as Error).message.slice(0, 120)); }
  }
  return { subs: subs.length, sent, ...(errors.length ? { error: errors.join(" / ") } : {}) };
}
function badNotice(groups: { sym: string; name: string; items: { judge?: string }[] }[]) {
  const bad = groups.map(g => ({ g, n: g.items.filter(i => i.judge === "bad").length })).filter(x => x.n);
  if (!bad.length) return null;
  const total = bad.reduce((a, x) => a + x.n, 0);
  const body = bad.slice(0, 6).map(({ g, n }) => `${g.sym}${g.name && g.name !== g.sym ? " " + g.name.slice(0, 12) : ""} ${n}件`).join("・") + (bad.length > 6 ? ` ほか${bad.length - 6}銘柄` : "") + "。くわしくはBullsightの持ち株タブで";
  return { title: `Bullsight：持ち株に悪い材料が${total}件`, body, tag: "st-news", url: "./#cal" };
}

/* ---------- まとめる ---------- */
async function build(userId: string, trigger: "cron" | "manual", test: { market: "JP" | "US"; symbol: string }[] | null = null, hours?: number, testAi = false) {
  const notes: string[] = [];
  // test：保存しない確かめ（定時実行の合言葉が要る）。銘柄と、さかのぼる時間を指定できる
  const { list, skipped } = test ? { list: test.slice(0, 10).map(t => ({ market: t.market === "JP" ? "JP" as const : "US" as const, symbol: String(t.symbol).toUpperCase(), name: String(t.symbol), from: ["確かめ"] })), skipped: [] as string[] } : await symbolsFor(userId);
  const sinceMs = Date.now() - Math.min(Number(hours) || WINDOW_H, test ? 24 * 60 : WINDOW_H) * 3600e3;
  const us = list.filter(s => s.market === "US"), jp = list.filter(s => s.market === "JP");
  const [usItems, jpItems] = await Promise.all([usFilings(us, sinceMs, notes), jpDisclosures(jp, sinceMs, notes)]);
  const moves: Record<string, any> = {};
  await Promise.all(us.map(async s => { moves[`US:${s.symbol}`] = await usMove(s.symbol); }));
  for (const s of jp) moves[`JP:${s.symbol}`] = { error: "日本株の前日の値動きは取れません（J-Quantsの無料プランは12週間遅れ）" };
  const items = [...jpItems, ...usItems];

  const useAi = (await setting<boolean>("news_ai", true)) !== false && !(test && !testAi);
  const model = await setting<string>("news_model", "claude-haiku-5-5");
  let ai: any = { on: useAi, model };
  for (const it of items) wordJudge(it); // まず言葉で判定（AIが失敗してもこれが残る）
  if (useAi && items.length) {
    try {
      const names = Object.fromEntries(list.map(s => [`${s.market}:${s.symbol}`, s.name]));
      const usage = await aiJudge(items.slice(0, 120), names, model);
      ai = { ...ai, ok: true, usage, yen: await costYen(model, usage) };
    } catch (e) {
      ai = { ...ai, ok: false, error: (e as Error).message };
      notes.push("AIの判定ができなかったので、言葉で簡単に判定しました（" + (e as Error).message.slice(0, 100) + "）");
    }
  }
  if (jp.length) notes.push("日本株は適時開示（会社の発表）だけです。新聞などのニュース記事は、規約上自動で集められる無料の元がないので取っていません。適時開示は非公式の無料API（やのしん TDnet WEB-API）経由です");
  if (us.length) notes.push("米国株は、会社がSEC（米国の証券取引委員会）に出した書類（8-K＝決算や重要な発表、10-Q・10-K など）だけです。ニュース記事は、Tiingo の無料プランではニュースAPIが使えない（403）ので取っていません。前の日の値動きは Tiingo の日足です");
  if (skipped.length) notes.push(`日本の投資信託（${skipped.join("、")}）はニュースの元がないので入れていません`);

  const groups = list.map(s => ({
    mk: s.market, sym: s.symbol, name: s.name, from: s.from, move: moves[`${s.market}:${s.symbol}`] ?? null,
    items: items.filter(x => x.mk === s.market && x.sym === s.symbol).map(({ mk, sym, desc, ...rest }) => rest), // 本文の頭は判定にだけ使い、保存しない
  }));
  const count = (j: string) => items.filter(x => x.judge === j).length;
  const data = { built_at: new Date().toISOString(), trigger, since: new Date(sinceMs).toISOString(), groups, notes, ai,
    summary: { symbols: list.length, items: items.length, good: count("good"), bad: count("bad"), neutral: count("neutral") } };
  const d = jstToday();
  if (test) return { d, test: true, ...data };
  const { error } = await db.from("st_news").upsert({ user_id: userId, d, data, built_at: data.built_at }, { onConflict: "user_id,d" });
  if (error) throw new HttpError(500, error.message);
  await db.from("st_news").delete().eq("user_id", userId).lt("d", addDays(d, -30));
  let pushed: any = null;
  const notice = trigger === "cron" ? badNotice(groups) : null; // 悪い材料のあった朝だけ（手動の集め直しでは送らない）
  if (notice) {
    try { pushed = await notify(userId, notice); } catch (e) { pushed = { error: (e as Error).message }; }
    await db.from("st_news").update({ data: { ...data, pushed } }).eq("user_id", userId).eq("d", d);
  }
  await setSetting("news_run", { at: data.built_at, trigger, ...data.summary, ai_ok: ai.ok ?? null, pushed }, "Bullsight：持ち株ニュースの朝まとめが最後に動いた時刻（stock-news）");
  return { d, ...data, pushed };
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
async function ownerId() {
  for (let page = 1; page <= 5; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new HttpError(500, error.message);
    const u = data.users.find(x => (x.email ?? "").toLowerCase() === ALLOWED_EMAIL);
    if (u) return u.id;
    if (data.users.length < 200) break;
  }
  throw new HttpError(500, "ALLOWED_EMAIL のアカウントが見つかりません");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const body = await req.json().catch(() => ({}));
    const cronKey = req.headers.get("x-cron-key");
    if (cronKey) {
      const { data: k } = await db.from("st_config").select("value").eq("key", "cron_key").maybeSingle();
      if (!k?.value || cronKey !== k.value) throw new HttpError(401, "unauthorized");
      if (body.action === "preview") return json(await build(await ownerId(), "manual", Array.isArray(body.symbols) ? body.symbols : null, body.hours, body.ai === true));
      if (body.action === "test_push") return json(await notify(await ownerId(), { title: "Bullsight：朝まとめの通知テスト", body: "悪い材料が出た朝は、こう知らせます", tag: "st-news", url: "./#cal" }));
      if (!(await setting<boolean>("news_enabled", false))) {
        await setSetting("news_run", { at: new Date().toISOString(), trigger: "cron", skipped: "off" }, "Bullsight：持ち株ニュースの朝まとめが最後に動いた時刻（stock-news）");
        return json({ ok: true, skipped: "off" });
      }
      const r = await build(await ownerId(), "cron");
      return json({ ok: true, d: r.d, summary: r.summary, ai: r.ai, notes: r.notes });
    }
    const user = await requireUser(req);
    switch (body.action) {
      case "get": {
        const { data } = await db.from("st_news").select("d,data").eq("user_id", user.id).order("d", { ascending: false }).limit(7);
        return json({ days: data ?? [], enabled: (await setting<boolean>("news_enabled", false)) === true, ai: (await setting<boolean>("news_ai", true)) !== false, model: await setting<string>("news_model", "claude-haiku-5-5") });
      }
      case "run":
        if (!(await setting<boolean>("news_enabled", false))) throw new HttpError(400, "朝まとめはオフです。Bullsightの設定タブでオンにしてください");
        return json(await build(user.id, "manual"));
      case "set_enabled": {
        await setSetting("news_enabled", body.on === true, "Bullsight：持ち株ニュースの朝まとめを集めるか（初期値オフ。オフの間は集めず、AIも通知も動かない）");
        return json({ enabled: body.on === true });
      }
      case "set_ai": {
        await setSetting("news_ai", body.on === true, "Bullsight：持ち株ニュースの良い・悪いをAIで判定するか（オンだと少し料金がかかる）");
        return json({ ai: body.on === true });
      }
      default: throw new HttpError(400, "unknown action");
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
