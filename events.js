// 持ち株カレンダー（配当・決算・大きな値動き・模擬取引を一つのカレンダーに）
// データは関数 stock-events から。実際の売買・証券口座へのつなぎ込みは一切しない（見るだけ）
const { sb, toast, esc } = window.__st;
const FN = "stock-events";
const $ = id => document.getElementById(id);
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* 無視 */ } } };

let data = null;        // 関数からの結果
let trades = [];        // 模擬取引の約定
let botEq = [];         // 模擬取引の資産
let bots = {};
let ym = null;          // 表示中の月 "2026-12"
let sel = null;         // 選んだ日
let th = store.get("ev-th", 5);
let shown = store.get("ev-shown", { earn: true, div: true, move: true, trade: true });
let loading = false, inited = false;
let form = { market: "JP", kind: "stock" };

async function call(action, body = {}) {
  const { data: d, error } = await sb.functions.invoke(FN, { body: { action, ...body } });
  if (error) {
    let msg = error.message;
    try { const j = await error.context?.json?.(); if (j?.error) msg = j.error; } catch {}
    throw new Error(msg);
  }
  if (d?.error) throw new Error(d.error);
  return d;
}
const fmtD = d => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const WD = ["日", "月", "火", "水", "木", "金", "土"];
const wd = d => WD[new Date(d + "T00:00:00Z").getUTCDay()];
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const group = t => t === "earn" ? "earn" : t === "move" ? "move" : t === "trade" ? "trade" : "div";
const price = (v, m) => v == null ? "—" : m === "US" ? Number(v).toFixed(2) : Number(v).toLocaleString("ja-JP", { maximumFractionDigits: 1 });

function allEvents() {
  if (!data) return [];
  const ev = data.events.filter(e => e.type !== "move" || Math.abs(e.pct) >= th);
  for (const t of trades) ev.push({
    d: t.d, type: "trade", mk: bots[t.bot_id]?.market ?? "", sym: t.symbol, name: bots[t.bot_id]?.name ?? "模擬取引",
    title: `模擬取引：${t.side === "buy" ? "買い" : "売り"} ${t.symbol}`, est: false, src: "Bullsightの模擬取引",
    detail: `${esc(bots[t.bot_id]?.name ?? "")}・${Number(t.qty).toLocaleString("ja-JP")}株 @${price(t.price, bots[t.bot_id]?.market)}${t.pnl != null ? `・損益 ${t.pnl > 0 ? "+" : ""}${price(t.pnl, bots[t.bot_id]?.market)}` : ""}`,
  });
  return ev.filter(e => shown[group(e.type)]).sort((a, b) => a.d < b.d ? -1 : a.d > b.d ? 1 : 0);
}

/* ---------- 描画 ---------- */
function render() {
  const box = $("evBody");
  if (!data) { box.innerHTML = `<div class="card empty"><span class="spin"></span>読み込み中…</div>`; return; }
  const ev = allEvents();
  const today = data.today;
  ym = ym ?? today.slice(0, 7);
  const [Y, M] = ym.split("-").map(Number);
  const first = `${ym}-01`, startW = new Date(first + "T00:00:00Z").getUTCDay();
  const days = new Date(Date.UTC(Y, M, 0)).getUTCDate();
  const byDay = {};
  for (const e of ev) (byDay[e.d] ??= []).push(e);
  let cells = "";
  for (let i = 0; i < startW; i++) cells += `<div class="evc pad"></div>`;
  for (let i = 1; i <= days; i++) {
    const d = `${ym}-${String(i).padStart(2, "0")}`, es = byDay[d] ?? [];
    const gs = [...new Set(es.map(e => group(e.type) + (e.type === "move" ? (e.pct > 0 ? "u" : "d") : "") + (e.est ? " est" : "")))].slice(0, 4);
    cells += `<button class="evc${d === today ? " today" : ""}${d === sel ? " sel" : ""}${es.length ? " has" : ""}" data-d="${d}"><span>${i}</span><i>${gs.map(g => `<b class="dot ${g}"></b>`).join("")}</i></button>`;
  }
  // 模擬取引のその月の成績
  const mEq = {};
  for (const r of botEq) if (r.d.slice(0, 7) === ym) { const o = (mEq[r.bot_id] ??= { first: r.equity, last: r.equity }); o.last = r.equity; }
  const prevEnd = {};
  for (const r of botEq) if (r.d < first) prevEnd[r.bot_id] = r.equity;
  const paper = Object.entries(mEq).map(([id, o]) => {
    const b = bots[id]; if (!b) return "";
    const base = prevEnd[id] ?? o.first, p = base ? (o.last / base - 1) * 100 : 0;
    return `<span class="${p > 0 ? "up" : p < 0 ? "dn" : ""}">${esc(b.name)} ${p > 0 ? "+" : ""}${p.toFixed(1)}%</span>`;
  }).filter(Boolean).join("");

  const upcoming = ev.filter(e => e.d >= today && e.type !== "move" && e.type !== "trade").slice(0, 30);
  const moves = ev.filter(e => e.type === "move").slice(-15).reverse();
  const dayList = sel ? (byDay[sel] ?? []) : null;

  box.innerHTML = `
    ${data.holdings.length ? "" : `<div class="banner"><div>下の「持ち株」に、持っている株や投資信託を入れると、配当・決算・大きく動いた日がここに並びます。見るだけで、注文は出しません。</div></div>`}
    <div class="card">
      <div class="evhead"><button class="evnav" data-m="-1">‹</button><h2>${Y}年${M}月</h2><button class="evnav" data-m="1">›</button></div>
      <div class="evleg">${[["earn", "決算"], ["div", "配当"], ["move", "値動き"], ["trade", "模擬取引"]].map(([k, l]) => `<button data-g="${k}" class="${shown[k] ? "on" : ""}"><b class="dot ${k === "move" ? "moveu" : k}"></b>${l}</button>`).join("")}</div>
      <div class="evgrid">${WD.map(w => `<div class="evw">${w}</div>`).join("")}${cells}</div>
      <p class="hint">白抜きの点は予想（会社の予定日がまだ出ていないもの・過去の間隔から出したもの）です。日付をタップすると中身が出ます。</p>
      ${paper ? `<div class="evpaper"><small>模擬取引のこの月</small>${paper}</div>` : ""}
      ${dayList ? `<div class="evday"><h3 class="sub">${fmtD(sel)}（${wd(sel)}）</h3>${dayList.length ? dayList.map(row).join("") : `<p class="hint">この日の予定はありません</p>`}</div>` : ""}
    </div>
    <div class="card">
      <h2>これからの予定</h2>
      ${upcoming.length ? upcoming.map(e => row(e, true)).join("") : `<p class="hint">これから1年の配当・決算の予定はまだありません。</p>`}
    </div>
    <div class="card">
      <div class="evhead2"><h2>大きく動いた日</h2><div class="seg" id="evTh">${[3, 5, 8].map(v => `<button data-v="${v}" class="${v === th ? "on" : ""}">${v}%以上</button>`).join("")}</div></div>
      ${moves.length ? moves.map(e => row(e, true)).join("") : `<p class="hint">この4か月で、前の日から${th}%以上動いた日はありません。</p>`}
    </div>
    <div class="card" id="evHold">
      <h2>持ち株</h2>
      ${data.holdings.map(holdRow).join("") || `<p class="hint">まだ入っていません。</p>`}
      ${editForm()}
    </div>
    ${data.notes.length ? `<div class="notes">${data.notes.map(esc).join("<br>")}</div>` : ""}
    <button class="btn ghost" id="evRefresh">最新にする</button>
    <p class="hint">配当・決算は12時間ごと、株価はBullsightと同じ仕組みで取り直します。「最新にする」でいま取り直します（J-Quantsの無料プランは1分に5回までなので、日本株が多いと時間がかかります）。</p>`;
}
function row(e, withDate) {
  const g = group(e.type), cl = e.type === "move" ? (e.pct > 0 ? "moveu" : "moved") : g;
  return `<div class="evr">
    ${withDate ? `<div class="evd num">${fmtD(e.d)}<small>${wd(e.d)}</small></div>` : ""}
    <b class="dot ${cl}${e.est ? " est" : ""}"></b>
    <div class="evt"><b>${esc(e.sym)} ${esc(e.name && e.name !== e.sym ? e.name : "")}</b><span>${esc(e.title)}${e.est ? `<em>予想</em>` : ""}</span><small>${e.type === "trade" ? e.detail : esc(e.detail)}・${esc(e.src)}</small></div>
  </div>`;
}
const STAT_CLS = v => /取れない/.test(v ?? "") ? "ng" : /予想|計算|だけ/.test(v ?? "") ? "warn" : "ok";
function holdRow(h) {
  const s = data.status[h.id] ?? {};
  const mk = h.market === "US" ? "米国" : "日本", kd = h.kind === "fund" ? "投資信託" : "株・ETF";
  const last = s.last ? `<span class="num">${price(s.last.c, h.market)}</span> <span class="${s.last.chg > 0 ? "up" : s.last.chg < 0 ? "dn" : "mu"} num">${s.last.chg == null ? "" : (s.last.chg > 0 ? "+" : "") + s.last.chg.toFixed(1) + "%"}</span><small>${fmtD(s.last.d)}の終値</small>` : "";
  const val = s.last && h.qty ? `<small>評価額 ${h.market === "US" ? "$" + (s.last.c * h.qty).toLocaleString("en-US", { maximumFractionDigits: 0 }) : "¥" + Math.round(s.last.c * h.qty).toLocaleString("ja-JP")}</small>` : "";
  const chips = s.pending ? `<span class="evst warn">取得中…</span>` : [["決算", s.earn], ["配当", s.div], ["値動き", s.move]].filter(([, v]) => v).map(([k, v]) => `<span class="evst ${STAT_CLS(v)}">${k}：${esc(v)}</span>`).join("");
  return `<div class="evh">
    <div class="evh1"><div><b>${esc(h.symbol)} ${esc(h.name ?? "")}</b><small>${mk}・${kd}${h.qty != null ? `・${Number(h.qty).toLocaleString("ja-JP")}${h.kind === "fund" ? "口" : "株"}` : ""}${h.note ? "・" + esc(h.note) : ""}</small></div><div class="evp">${last}${val}</div></div>
    <div class="evsts">${chips}</div>
    ${s.notes?.length ? `<details class="more flat"><summary>取れないもの・確かめる場所</summary><div class="body hint">${s.notes.map(esc).join("<br>")}</div></details>` : ""}
    <div class="evact"><button class="linkbtn" data-edit="${h.id}">直す</button><button class="linkbtn" data-del="${h.id}">消す</button></div>
  </div>`;
}
function editForm() {
  const f = form;
  return `<div class="evform">
    <h3 class="sub">${f.id ? "直す" : "足す"}</h3>
    <div class="row grid2">
      <div class="seg" id="evMk"><button data-v="JP" class="${f.market === "JP" ? "on" : ""}">日本</button><button data-v="US" class="${f.market === "US" ? "on" : ""}">米国</button></div>
      <div class="seg" id="evKd"><button data-v="stock" class="${f.kind === "stock" ? "on" : ""}">株・ETF</button><button data-v="fund" class="${f.kind === "fund" ? "on" : ""}">投資信託</button></div>
    </div>
    <div class="row grid2">
      <div><label class="lab" for="evSym">${f.market === "JP" ? (f.kind === "fund" ? "コード（なくてもよい）" : "銘柄コード") : "ティッカー"}</label><input id="evSym" class="in num" value="${esc(f.symbol ?? "")}" placeholder="${f.market === "JP" ? (f.kind === "fund" ? "" : "7203") : (f.kind === "fund" ? "VFIAX" : "AAPL")}" autocapitalize="characters" autocomplete="off"></div>
      <div><label class="lab" for="evQty">${f.kind === "fund" ? "口数" : "株数"}（なくてもよい）</label><input id="evQty" class="in num" inputmode="decimal" value="${f.qty ?? ""}"></div>
    </div>
    <div class="row"><label class="lab" for="evName">名前（空なら自動）</label><input id="evName" class="in" maxlength="60" value="${esc(f.name ?? "")}"></div>
    <div class="row"><label class="lab" for="evNote">メモ（なくてもよい）</label><input id="evNote" class="in" maxlength="100" value="${esc(f.note ?? "")}" placeholder="NISA、楽天証券 など"></div>
    ${f.market === "JP" && f.kind === "fund" ? `<p class="hint">日本の投資信託は、Bullsightのデータ源に情報がないため、一覧に並べるだけになります（値動き・分配金・決算日は取れません）。</p>` : ""}
    <div class="btns"><button class="btn acc" id="evSave">${f.id ? "保存" : "足す"}</button>${f.id ? `<button class="btn ghost" id="evCancel">やめる</button>` : ""}</div>
    <div class="err" id="evErr"></div>
  </div>`;
}

/* ---------- 読み込み ---------- */
async function loadPaper() {
  const from = addDays(data?.today ?? new Date().toISOString().slice(0, 10), -130);
  const { data: bs } = await sb.from("st_bots").select("id,name,market");
  bots = Object.fromEntries((bs ?? []).map(b => [b.id, b]));
  const ids = Object.keys(bots);
  if (!ids.length) { trades = []; botEq = []; return; }
  const [{ data: tr }, { data: eq }] = await Promise.all([
    sb.from("st_trades").select("bot_id,d,symbol,side,qty,price,pnl").in("bot_id", ids).gte("d", from).order("d").limit(500),
    sb.from("st_equity").select("bot_id,d,equity").in("bot_id", ids).gte("d", addDays(from, -40)).order("d").limit(1000),
  ]);
  trades = tr ?? []; botEq = eq ?? [];
}
async function load(force = false, round = 0) {
  if (loading) return; loading = true;
  const btn = $("evRefresh");
  if (btn) { btn.disabled = true; btn.innerHTML = `<span class="spin"></span>${round ? "続きを取得中…" : "取得中…"}`; }
  try {
    const d = await call("events", { force: force && round === 0 });
    data = d;
    await loadPaper().catch(() => {});
    render();
    if (d.pending?.length && round < 6) { loading = false; setTimeout(() => load(false, round + 1), 1500); return; }
  } catch (e) {
    if (!data) $("evBody").innerHTML = `<div class="card"><div class="err">${esc(e.message)}</div></div>`;
    else toast(e.message);
  }
  loading = false;
  const b2 = $("evRefresh"); if (b2) { b2.disabled = false; b2.textContent = "最新にする"; }
}

/* ---------- 操作 ---------- */
function readForm() {
  return { ...form, symbol: $("evSym")?.value.trim() ?? "", qty: $("evQty")?.value.trim() ?? "", name: $("evName")?.value.trim() ?? "", note: $("evNote")?.value.trim() ?? "" };
}
function bind() {
  $("evBody").addEventListener("click", async e => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.classList.contains("evnav")) {
      const [Y, M] = ym.split("-").map(Number), d = new Date(Date.UTC(Y, M - 1 + Number(t.dataset.m), 1));
      ym = d.toISOString().slice(0, 7); sel = null; render(); return;
    }
    if (t.classList.contains("evc") && t.dataset.d) { sel = sel === t.dataset.d ? null : t.dataset.d; render(); return; }
    if (t.dataset.g) { shown[t.dataset.g] = !shown[t.dataset.g]; store.set("ev-shown", shown); render(); return; }
    if (t.closest("#evTh")) { th = Number(t.dataset.v); store.set("ev-th", th); render(); return; }
    if (t.closest("#evMk")) { form = { ...readForm(), market: t.dataset.v }; render(); return; }
    if (t.closest("#evKd")) { form = { ...readForm(), kind: t.dataset.v }; render(); return; }
    if (t.id === "evRefresh") { load(true); return; }
    if (t.id === "evCancel") { form = { market: "JP", kind: "stock" }; render(); return; }
    if (t.dataset.edit) {
      const h = data.holdings.find(x => x.id === t.dataset.edit); if (!h) return;
      form = { id: h.id, market: h.market, kind: h.kind, symbol: h.symbol, qty: h.qty ?? "", name: h.name ?? "", note: h.note ?? "" };
      render(); $("evSym")?.scrollIntoView({ behavior: "smooth", block: "center" }); return;
    }
    if (t.dataset.del) {
      const h = data.holdings.find(x => x.id === t.dataset.del);
      if (!confirm(`${h?.symbol ?? ""} ${h?.name ?? ""} を持ち株から消しますか？`)) return;
      try { await call("delete_holding", { id: t.dataset.del }); toast("消しました"); load(); } catch (err) { toast(err.message); }
      return;
    }
    if (t.id === "evSave") {
      const f = readForm();
      t.disabled = true;
      try { await call("save_holding", f); form = { market: f.market, kind: f.kind }; toast(f.id ? "保存しました" : "足しました"); load(); }
      catch (err) { $("evErr").textContent = err.message; t.disabled = false; }
    }
  });
}

export function show() {
  if (!inited) { inited = true; bind(); }
  render();
  load();
}
