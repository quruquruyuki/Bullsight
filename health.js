// 銘柄の健康診断（「調べる」タブ）
// 決算と株価から「成長・稼ぐ力・財務・配当・割安さ」を0〜5点で採点し、5角形の図と弱い所のひと言で見せる。
// 採点は関数 stock-health が決まった基準で行う（AIは使わないので料金はかからない）。見るだけで、注文は出さない。
const { sb, toast, esc, goBacktest } = window.__st;
const FN = "stock-health";
const $ = id => document.getElementById(id);
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* 無視 */ } } };

let market = store.get("hl-mk", "JP");
let res = null, busy = false, err = "", inited = false;
let sugg = [], suggT = 0, suggSeq = 0;
let mine = [];   // 持ち株・模擬取引の銘柄
let recent = store.get("hl-recent", []);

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

const fmtD = d => d ? `${d.slice(0, 4)}/${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : "—";
const pc = (x, d = 1) => x == null ? "—" : `${(x * 100).toFixed(d)}%`;
const tx = x => x == null ? "—" : `${x.toFixed(1)}倍`;
function money(v, cur) {
  if (v == null) return "—";
  const a = Math.abs(v), s = v < 0 ? "−" : "";
  if (cur === "USD") return a >= 1e12 ? `${s}$${(a / 1e12).toFixed(2)}兆` : a >= 1e9 ? `${s}$${(a / 1e9).toFixed(1)}B` : a >= 1e6 ? `${s}$${(a / 1e6).toFixed(0)}M` : `${s}$${a.toLocaleString("en-US")}`;
  return a >= 1e12 ? `${s}${(a / 1e12).toFixed(2)}兆円` : a >= 1e8 ? `${s}${Math.round(a / 1e8).toLocaleString("ja-JP")}億円` : `${s}${Math.round(a).toLocaleString("ja-JP")}円`;
}
const priceS = (v, cur) => v == null ? "—" : cur === "USD" ? `$${v.toFixed(2)}` : `${v.toLocaleString("ja-JP", { maximumFractionDigits: 1 })}円`;
const tone = s => s == null ? "na" : s >= 4 ? "good" : s >= 2.5 ? "mid" : "low";

/* ---------- 5角形の図 ---------- */
function radar(axes) {
  const W = 320, H = 268, cx = 160, cy = 140, R = 92;
  const pt = (i, r) => { const a = -Math.PI / 2 + i * 2 * Math.PI / 5; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; };
  const poly = r => axes.map((_, i) => pt(i, r).map(v => v.toFixed(1)).join(",")).join(" ");
  let g = "";
  for (let k = 1; k <= 5; k++) g += `<polygon points="${poly(R * k / 5)}" class="hlgrid${k === 5 ? " out" : ""}"/>`;
  axes.forEach((_, i) => { const [x, y] = pt(i, R); g += `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" class="hlgrid"/>`; });
  const shape = axes.map((a, i) => pt(i, R * Math.max(0, a.score ?? 0) / 5).map(v => v.toFixed(1)).join(",")).join(" ");
  g += `<polygon points="${shape}" class="hlshape"/>`;
  axes.forEach((a, i) => { if (a.score == null) return; const [x, y] = pt(i, R * a.score / 5); g += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" class="hldot"/>`; });
  axes.forEach((a, i) => {
    const [x, y] = pt(i, R + 26);
    const anchor = Math.abs(x - cx) < 8 ? "middle" : x > cx ? "start" : "end";
    const dx = anchor === "start" ? -10 : anchor === "end" ? 10 : 0;
    g += `<text x="${(x + dx).toFixed(1)}" y="${(y - 3).toFixed(1)}" text-anchor="${anchor}" class="hllab">${esc(a.label)}</text>`;
    g += `<text x="${(x + dx).toFixed(1)}" y="${(y + 13).toFixed(1)}" text-anchor="${anchor}" class="hlsc ${tone(a.score)}">${a.score == null ? "取れない" : a.score.toFixed(1)}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" class="hlradar" role="img" aria-label="5つの点数の図">${g}</svg>`;
}

/* ---------- 描画 ---------- */
function form() {
  const chips = [...mine.filter(x => x.market === market), ...recent.filter(x => x.market === market && !mine.some(y => y.market === x.market && y.symbol === x.symbol))].slice(0, 12);
  return `<div class="card">
    <h2>銘柄の健康診断 <span class="mu" style="font-size:12px;font-weight:400">決算から5つの点で見る</span></h2>
    <div class="row"><div class="seg" id="hlMk"><button data-v="JP" class="${market === "JP" ? "on" : ""}">日本株</button><button data-v="US" class="${market === "US" ? "on" : ""}">米国株</button></div></div>
    <div class="row hlsearch">
      <label class="lab" for="hlQ">${market === "JP" ? "会社名か銘柄コード" : "ティッカーか英語の社名"}</label>
      <div class="hlqrow"><input id="hlQ" class="in" autocomplete="off" autocapitalize="characters" placeholder="${market === "JP" ? "トヨタ、7203" : "MSFT、Apple"}"><button class="btn sm" id="hlGo">診断</button></div>
      <div id="hlSugg" class="hlsugg${sugg.length ? "" : " hidden"}">${sugg.map(s => `<button data-s="${esc(s.symbol)}" data-n="${esc(s.name ?? "")}"><b>${esc(s.symbol)}</b>${esc(s.name ?? "")}${s.sector ? `<small>${esc(s.sector)}</small>` : ""}</button>`).join("")}</div>
      <div class="chips">${chips.map(c => `<button data-s="${esc(c.symbol)}">${esc(c.symbol)}${c.name ? ` ${esc(String(c.name).slice(0, 10))}` : ""}${c.mine ? " ・" + esc(c.mine) : ""}</button>`).join("")}</div>
    </div>
    <p class="hint" style="margin:0">見るだけで料金はかかりません。採点は決まった基準の計算で、AIは使っていません。</p>
  </div>`;
}
function result() {
  if (busy) return `<div class="card empty"><span class="spin"></span>決算と株価を集めています…（はじめての銘柄は数十秒かかります）</div>`;
  if (err) return `<div class="card"><div class="err" style="margin:0">${esc(err)}</div></div>`;
  if (!res) return `<div class="card empty">銘柄を選ぶと、利益の伸び・稼ぐ力・借金の少なさ・配当・割安さを5角形の図で見せて、弱い所をひと言で教えます。</div>`;
  const head = `<div class="hlhead"><div><b>${esc(res.name ?? res.symbol)}</b><small>${esc(res.symbol)}${res.sector ? `・${esc(res.sector)}` : ""}${res.exchange && res.exchange !== "その他" ? `・${esc(res.exchange)}` : ""}</small></div></div>`;
  if (!res.ok) return `<div class="card">${head}<p class="hlno">${esc(res.reason)}</p></div>`;
  const cur = res.currency, k = res.key ?? {};
  const kpis = [
    ["株価", priceS(res.price, cur), res.asOf?.price ? `${fmtD(res.asOf.price)}時点` : ""],
    ["PER", tx(k.per), res.epsBasis ?? ""],
    ["PBR", tx(k.pbr), ""],
    ["配当利回り", k.yld == null ? "—" : pc(k.yld, 2), ""],
    ["ROE", pc(k.roe), ""],
    ["自己資本比率", pc(k.eqRatio), ""],
  ];
  const axes = res.axes.map(a => `<details class="hlax"><summary><span class="hlpill ${tone(a.score)}">${a.score == null ? "—" : a.score.toFixed(1)}</span><span class="hlaxt"><b>${esc(a.label)}</b><small>${esc(a.sub)}${a.avail < a.total ? `・${a.total}項目中${a.avail}項目で判定` : ""}</small></span></summary>
    <ul class="hlck">${a.checks.map(c => `<li class="${c.ok === true ? "y" : c.ok === false ? "n" : "na"}"><i>${c.ok === true ? "✓" : c.ok === false ? "×" : "－"}</i><span>${esc(c.t)}</span><em class="num">${esc(c.v)}</em></li>`).join("")}</ul></details>`).join("");
  const ser = res.series?.length ? `<div class="tscroll"><table class="t hlser"><tr><th>決算期</th><th>売上</th><th>営業利益</th><th>純利益</th>${cur === "JPY" ? "<th>配当</th>" : ""}</tr>${res.series.map(r => `<tr><td>${esc(r.p === "予想" ? "今期予想" : r.p.replace("-", "/"))}</td><td>${money(r.sales, cur)}</td><td>${money(r.op, cur)}</td><td class="${r.np < 0 ? "dn" : ""}">${money(r.np, cur)}</td>${cur === "JPY" ? `<td>${r.dps == null ? "—" : r.dps.toFixed(1) + "円"}</td>` : ""}</tr>`).join("")}</table></div>` : "";
  return `<div class="card">
    ${head}
    <div class="hlweak"><b>ひと言</b>${esc(res.weak)}${res.strong ? ` ${esc(res.strong)}` : ""}</div>
    ${radar(res.axes)}
    <p class="hltotal">合計 <b class="num">${res.total ?? "—"}</b><span class="mu"> / ${res.totalMax}点</span></p>
    <div class="hlkpi">${kpis.map(([l, v, s]) => `<div><small>${esc(l)}</small><b class="num">${esc(v)}</b>${s ? `<em>${esc(s)}</em>` : ""}</div>`).join("")}</div>
  </div>
  <div class="card">
    <h2>5つの点のくわしい中身 <span class="mu" style="font-size:12px;font-weight:400">タップで開く</span></h2>
    ${axes}
    <p class="hint">各項目を満たした数で0〜5点にしています。「取れない」は無料のデータに無い項目で、点の計算から外しています。</p>
  </div>
  ${ser ? `<div class="card"><h2>決算の推移</h2>${ser}<p class="hint">${esc(res.asOf?.period ?? "")}までの本決算${cur === "JPY" ? "と会社予想" : ""}です。時価総額は ${money(res.mcap, cur)}。</p></div>` : ""}
  <div class="card">
    <div class="btns"><button class="btn ghost sm" id="hlBt">この銘柄を検証する</button><button class="btn ghost sm" id="hlRe">最新に取り直す</button></div>
    <ul class="hlnotes">${(res.notes ?? []).map(n => `<li>${esc(n)}</li>`).join("")}<li>データ元：${esc(res.src ?? "")}。決算の開示は${fmtD(res.asOf?.disclosed)}のものまで。結果は12時間とっておきます。</li><li>投資の判断は自分で。ここの点数は売り買いをすすめるものではありません。</li></ul>
  </div>`;
}
function render() {
  const box = $("hlBody");
  if (!box) return;
  const q = $("hlQ")?.value ?? "";
  const focused = document.activeElement?.id === "hlQ";
  box.innerHTML = form() + `<div id="hlRes">${result()}</div>`;
  const inp = $("hlQ"); inp.value = q; if (focused) { inp.focus(); inp.setSelectionRange(q.length, q.length); }
}
function renderSugg() {
  const el = $("hlSugg"); if (!el) return;
  el.classList.toggle("hidden", !sugg.length);
  el.innerHTML = sugg.map(s => `<button data-s="${esc(s.symbol)}" data-n="${esc(s.name ?? "")}"><b>${esc(s.symbol)}</b>${esc(s.name ?? "")}${s.sector ? `<small>${esc(s.sector)}</small>` : ""}</button>`).join("");
}

async function run(symbol, force = false) {
  symbol = String(symbol || "").trim();
  if (!symbol) return;
  sugg = []; busy = true; err = ""; render();
  try {
    res = await call("diagnose", { market, symbol, force });
    if (res?.ok !== undefined) {
      recent = [{ market, symbol: res.symbol, name: res.name }, ...recent.filter(x => !(x.market === market && x.symbol === res.symbol))].slice(0, 12);
      store.set("hl-recent", recent);
    }
  } catch (e) { err = e.message; res = null; }
  busy = false; render();
}
async function suggest(q) {
  const seq = ++suggSeq;
  if (!q.trim()) { sugg = []; renderSugg(); return; }
  try { const r = await call("search", { market, q }); if (seq === suggSeq) { sugg = r.items ?? []; renderSugg(); } }
  catch (_) { /* 候補が出なくても入力どおりに診断できる */ }
}
async function loadMine() {
  try {
    const [h, b] = await Promise.all([sb.from("st_holdings").select("market,symbol,name,kind"), sb.from("st_bots").select("market,cfg,active")]);
    const out = [];
    for (const x of h.data ?? []) if (x.symbol && x.kind !== "fund") out.push({ market: x.market, symbol: String(x.symbol).toUpperCase(), name: x.name, mine: "持ち株" });
    for (const x of b.data ?? []) for (const s of (x.cfg?.symbols ?? [])) if (!out.some(y => y.market === x.market && y.symbol === s)) out.push({ market: x.market, symbol: s, mine: "模擬取引" });
    mine = out.filter(x => x.market !== "IX");
  } catch (_) { mine = []; }
}

// 「診断」：コード・ティッカーならそのまま、名前なら候補が1つのときだけその銘柄、それ以外は候補から選んでもらう
async function go() {
  const q = ($("hlQ")?.value ?? "").normalize("NFKC").trim();
  if (!q) return;
  if (market === "JP" && /^\d[0-9A-Z]{3}$/i.test(q)) { run(q.toUpperCase()); return; }
  clearTimeout(suggT); await suggest(q);
  const exact = sugg.find(x => x.symbol === q.toUpperCase());
  if (exact) run(exact.symbol);
  else if (sugg.length === 1) run(sugg[0].symbol);
  else if (!sugg.length) toast("見つかりませんでした。" + (market === "JP" ? "銘柄コードでも探せます" : "ティッカーでも探せます"));
  else toast("候補から選んでください");
}
function bind() {
  const box = $("hlBody");
  box.addEventListener("click", e => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.closest("#hlMk")) { if (t.dataset.v !== market) { market = t.dataset.v; store.set("hl-mk", market); sugg = []; if ($("hlQ")) $("hlQ").value = ""; render(); } return; }
    if (t.dataset.s) { if ($("hlQ")) $("hlQ").value = t.dataset.s; run(t.dataset.s); return; }
    if (t.id === "hlGo") { go(); return; }
    if (t.id === "hlRe" && res) { run(res.symbol, true); return; }
    if (t.id === "hlBt" && res) { goBacktest(res.market, res.symbol); return; }
  });
  box.addEventListener("input", e => {
    if (e.target.id !== "hlQ") return;
    clearTimeout(suggT); const q = e.target.value;
    suggT = setTimeout(() => suggest(q), 280);
  });
  box.addEventListener("keydown", e => { if (e.target.id === "hlQ" && e.key === "Enter") { e.preventDefault(); $("hlGo").click(); } });
}

export async function show() {
  if (!inited) { inited = true; bind(); render(); await loadMine(); }
  render();
}
