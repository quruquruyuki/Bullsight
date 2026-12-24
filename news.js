// 持ち株ニュースの朝まとめ（持ち株タブのいちばん上）
// 毎朝8:00に関数 stock-news が、持ち株と動いている模擬取引ボットの銘柄のニュース・適時開示を集めて、
// 良い材料か悪い材料かと前の日の値動きを添えて保存する。この画面はそれを見るだけ（入力は増えない）
const { sb, toast, esc } = window.__st;
const FN = "stock-news";
const $ = id => document.getElementById(id);

let days = [], idx = 0, aiOn = true, enabled = false, loaded = false, model = "", busy = false, inited = false, onlyMat = false;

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
const WD = ["日", "月", "火", "水", "木", "金", "土"];
const md = d => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const jst = iso => { const t = new Date(Date.parse(iso) + 9 * 3600e3); return { d: t.toISOString().slice(0, 10), hm: t.toISOString().slice(11, 16) }; };
const when = iso => { const a = jst(iso), today = jst(new Date().toISOString()).d; return (a.d === today ? "" : md(a.d) + " ") + a.hm; };
const safeUrl = u => /^https?:\/\//i.test(u ?? "") ? u : "";
const J = { good: ["良", "良い材料"], bad: ["悪", "悪い材料"], neutral: ["－", "どちらとも"] };

function moveTxt(g) {
  const m = g.move;
  if (!m) return "";
  if (m.error) return `<span class="nwmv mu">${g.mk === "JP" ? "前日の値動きは取れません" : esc(m.error)}</span>`;
  const cl = m.chg > 0 ? "up" : m.chg < 0 ? "dn" : "mu";
  return `<span class="nwmv ${cl} num">${m.chg > 0 ? "+" : ""}${m.chg.toFixed(1)}%</span><small class="mu">${md(m.d)}の終値 ${g.mk === "US" ? "$" + Number(m.close).toFixed(2) : Number(m.close).toLocaleString("ja-JP")}</small>`;
}
function itemRow(it) {
  const [k, label] = J[it.judge] ?? J.neutral, url = safeUrl(it.url);
  const title = url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(it.title)}</a>` : esc(it.title);
  const same = !it.line || it.line === it.title || it.title.startsWith(it.line);
  return `<div class="nwi">
    <span class="nwj ${it.judge ?? "neutral"}" title="${label}">${k}</span>
    <div class="nwt">${same ? `<b>${title}</b>` : `<b>${esc(it.line)}</b><small>${title}</small>`}
      <small class="mu">${esc(it.src)}・${when(it.at)}${it.by === "word" ? "・言葉で判定" : ""}</small></div>
  </div>`;
}
function render() {
  const box = $("nwBody");
  if (!box) return;
  const day = days[idx]?.data;
  if (loaded && !enabled) {
    box.innerHTML = `<div class="card"><h2>けさの持ち株ニュース</h2><p class="hint">朝まとめはいまオフです。設定タブの「持ち株ニュースの朝まとめ」でオンにすると、毎朝8時に持ち株と動いている模擬取引の銘柄の発表を集めて、良い材料か悪い材料かと前の日の値動きを添えてここに並べます。オフの間は何も集めず、料金も通知もありません。</p></div>`;
    return;
  }
  const head = `<div class="evhead2"><h2>けさの持ち株ニュース</h2>${days.length > 1 ? `<div class="nwdays">${days.map((x, i) => `<button data-i="${i}" class="${i === idx ? "on" : ""}">${md(x.d)}</button>`).join("")}</div>` : ""}</div>`;
  if (!day) {
    box.innerHTML = `<div class="card">${head}<p class="hint">毎朝8時ごろ、持ち株と動いている模擬取引の銘柄のニュース・適時開示を集めて、良い材料か悪い材料かと前の日の値動きを添えてここに並べます。まだ一度も集めていません。</p>
      <button class="btn ghost" id="nwRun">${busy ? `<span class="spin"></span>集めています…` : "いま集める"}</button>${aiNote()}</div>`;
    return;
  }
  const s = day.summary;
  const groups = day.groups.filter(g => !onlyMat || g.items.some(i => i.judge !== "neutral"));
  const top = s.items ? `${s.symbols}銘柄で${s.items}件：<span class="up">良い材料 ${s.good}</span>・<span class="dn">悪い材料 ${s.bad}</span>・どちらとも ${s.neutral}` : `${s.symbols}銘柄とも、新しいニュース・開示はありません`;
  box.innerHTML = `<div class="card">${head}
    <p class="nwsum">${top}</p>
    <p class="hint">${md(jst(day.built_at).d)}（${WD[new Date(jst(day.built_at).d + "T00:00:00Z").getUTCDay()]}）${jst(day.built_at).hm}にまとめました（前の${Math.round((Date.parse(day.built_at) - Date.parse(day.since)) / 3600e3)}時間ぶん）${day.trigger === "manual" ? "・手動" : ""}</p>
    ${s.items ? `<label class="nwchk"><input type="checkbox" id="nwOnly" ${onlyMat ? "checked" : ""}> 良い・悪い材料がある銘柄だけ</label>` : ""}
    ${groups.map(g => `<div class="nwg">
      <div class="nwgh"><div><b>${esc(g.sym)} ${esc(g.name !== g.sym ? g.name : "")}</b><small class="mu">${g.mk === "US" ? "米国" : "日本"}・${esc(g.from.join("・"))}</small></div><div class="nwp">${moveTxt(g)}</div></div>
      ${g.items.length ? g.items.filter(i => !onlyMat || i.judge !== "neutral").map(itemRow).join("") : `<p class="hint">新しいニュース・開示はありません</p>`}
    </div>`).join("") || `<p class="hint">${day.groups.length ? "良い・悪い材料のある銘柄はありません" : "持ち株も動いている模擬取引もないので、集める銘柄がありません。下の「持ち株」に入れてください。"}</p>`}
    ${day.notes?.length ? `<details class="more flat"><summary>取れないもの・データの元</summary><div class="body hint">${day.notes.map(esc).join("<br>")}</div></details>` : ""}
    <div class="btns"><button class="btn ghost" id="nwRun">${busy ? `<span class="spin"></span>集めています…` : "いま集め直す"}</button></div>
    ${aiNote(day.ai)}
    ${day.pushed ? `<p class="hint">${day.pushed.sent ? `悪い材料があったので、${day.pushed.sent}台の端末に通知しました。` : day.pushed.subs ? "悪い材料がありましたが、通知を送れませんでした。" : "悪い材料がありましたが、通知をオンにした端末がありません（設定タブの「通知」）。"}</p>` : ""}
  </div>`;
}
function aiNote(a) {
  const used = a?.on && a?.ok && a?.yen != null ? `この回は約${a.yen < 1 ? a.yen.toFixed(2) : a.yen.toFixed(1)}円。` : a?.on && a?.ok === false ? "この回はAIが使えず、言葉で判定しました。" : "";
  return `<div class="nwai"><label class="nwchk"><input type="checkbox" id="nwAi" ${aiOn ? "checked" : ""}> 良い・悪いをAIで判定する</label>
    <p class="hint">${aiOn ? `AI（${esc(model || "Claude")}）を使うので、1回ごとに少し料金がかかります（目安 1回1円未満、毎朝と「集め直す」のたび）。${used}オフにすると無料で、「上方修正」「減配」などの言葉だけで簡単に判定します。` : "いまは無料で、「上方修正」「減配」などの言葉だけで簡単に判定しています（英語の記事は英語のまま）。オンにするとAIが判定と日本語の一言を付けます（1回ごとに少し料金がかかります）。"}</p></div>`;
}

async function load() {
  try { const d = await call("get"); days = d.days ?? []; aiOn = d.ai; model = d.model; enabled = d.enabled === true; loaded = true; idx = 0; render(); }
  catch (e) { const b = $("nwBody"); if (b) b.innerHTML = `<div class="card"><h2>けさの持ち株ニュース</h2><div class="err">${esc(e.message)}</div></div>`; }
}
function bind() {
  $("nwBody").addEventListener("click", async e => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.dataset.i) { idx = Number(t.dataset.i); render(); return; }
    if (t.id === "nwRun" && !busy) {
      busy = true; render();
      try { await call("run"); toast("集め直しました"); busy = false; await load(); }
      catch (err) { busy = false; render(); toast(err.message); }
    }
  });
  $("nwBody").addEventListener("change", async e => {
    if (e.target.id === "nwOnly") { onlyMat = e.target.checked; render(); return; }
    if (e.target.id === "nwAi") {
      const on = e.target.checked;
      try { await call("set_ai", { on }); aiOn = on; toast(on ? "AIで判定します（次に集めるときから）" : "言葉で判定します（無料、次に集めるときから）"); render(); }
      catch (err) { e.target.checked = !on; toast(err.message); }
    }
  });
}
export function show() {
  if (!inited) { inited = true; bind(); }
  if (!days.length) $("nwBody").innerHTML = `<div class="card empty"><span class="spin"></span>ニュースを読み込み中…</div>`;
  load();
}

// 設定タブの「持ち株ニュースの朝まとめ」（集めるかどうか。初期値オフ）
let setInited = false;
export async function settings() {
  const box = $("nwEnabled"), st = $("nwSetState");
  if (!box) return;
  if (!setInited) {
    setInited = true;
    box.addEventListener("change", async () => {
      const on = box.checked; box.disabled = true;
      try { await call("set_enabled", { on }); enabled = on; toast(on ? "朝まとめをオンにしました（次は明日の朝8時）" : "朝まとめをオフにしました"); if (st) st.textContent = on ? "オン：毎朝8時に集めます。いますぐ見たいときは持ち株タブの「いま集める」で。" : "オフ：何も集めません（料金・通知もなし）。"; }
      catch (e) { box.checked = !on; toast(e.message); }
      box.disabled = false;
    });
  }
  try {
    const d = await call("get"); enabled = d.enabled === true; box.checked = enabled;
    if (st) st.textContent = enabled ? "オン：毎朝8時に集めます。いますぐ見たいときは持ち株タブの「いま集める」で。" : "オフ：何も集めません（料金・通知もなし）。";
  } catch (e) { if (st) st.textContent = e.message; }
}
