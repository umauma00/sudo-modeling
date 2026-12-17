#!/usr/bin/env node
// spec.md（文字だけの引き渡し仕様）から、人がレビューするための HTML を作る。
//
//   node spec-html.mjs <spec.md> [--out <file>] [--inline-mermaid[=<mermaid.tiny.js>]]
//   node spec-html.mjs <spec.md> --check   # HTML が spec.md とモデルに追いついているか
//
// - 文は spec.md から写すだけで、書き換えたり足したりしない。図はモデル（もとのモデルの
//   model.md と scenarios.md）の Mermaid をそのまま使う。
// - 外部への依存はない（Node 18 以上）。図の描画には、開いたブラウザで Mermaid を読み込む。
//   既定は jsDelivr から。ネットワークのない環境では --inline-mermaid で同梱の Mermaid を埋め込む。

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GENERATOR = "sudo-modeling spec-html 2";
const MERMAID_CDN = "https://cdn.jsdelivr.net/npm/@mermaid-js/tiny@12.4.0/dist/mermaid.tiny.js";
const MERMAID_SRI = "sha384-f/gxit8xff7HzczRbcTof6mBSo4lfqfGTKUIc+UKssAKVB8ZtP5p83Z/b+1HyyV0";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_MERMAID = path.resolve(HERE, "../../../extensions/sudo-board/public/vendor/mermaid.tiny.js");

const LEVELS = {
  confirmed: { label: "確認済み", cls: "c-ok" },
  hypothesis: { label: "仮置き", cls: "c-hyp" },
  unverified: { label: "未確認", cls: "c-unv" },
};

// ---------- 引数 ----------

function parseArgs(argv) {
  const opts = { spec: null, out: null, check: false, inline: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") opts.check = true;
    else if (a === "--out") opts.out = argv[++i];
    else if (a === "--inline-mermaid") opts.inline = BUNDLED_MERMAID;
    else if (a.startsWith("--inline-mermaid=")) opts.inline = a.slice("--inline-mermaid=".length);
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a.startsWith("-")) throw new Error(`知らないオプションです: ${a}`);
    else if (!opts.spec) opts.spec = a;
    else throw new Error(`引数が多すぎます: ${a}`);
  }
  return opts;
}

function defaultOut(specPath) {
  return specPath.endsWith(".md") ? specPath.slice(0, -3) + ".html" : specPath + ".html";
}

// spec はリポジトリのルートの .github/specs/ の下にある。ルートは .github の親。
function findRoot(specPath) {
  const abs = path.resolve(specPath);
  const parts = abs.split(path.sep);
  const i = parts.lastIndexOf(".github");
  if (i > 0) {
    const r = parts.slice(0, i).join(path.sep);
    return !r ? path.sep : /^[A-Za-z]:$/.test(r) ? r + path.sep : r;
  }
  let dir = path.dirname(abs);
  while (true) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
}

const sha = (s) => createHash("sha256").update(s).digest("hex");

// ---------- Markdown（spec.md の決まった形だけ）を読む ----------

function splitSections(md) {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const doc = { title: "", header: [], sections: [] };
  let cur = null;
  let fence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (!fence && /^# /.test(line) && !doc.title) { doc.title = line.slice(2).trim(); continue; }
    const m = !fence && line.match(/^## +(?:(\d+)\.\s*)?(.+)$/);
    if (m) {
      cur = { num: m[1] ?? null, title: m[2].trim(), lines: [] };
      doc.sections.push(cur);
      continue;
    }
    (cur ? cur.lines : doc.header).push(line);
  }
  return doc;
}

// 箇条書きを入れ子の木にする。インデントの深さで親子を決める。
function parseBlocks(lines) {
  const root = { children: [], paras: [] };
  const stack = [{ indent: -1, node: root }];
  const top = [];
  let fence = null;
  for (const raw of lines) {
    if (fence) {
      if (/^\s*```\s*$/.test(raw)) { fence = null; continue; }
      fence.text += raw.slice(Math.min(fence.indent, raw.match(/^\s*/)[0].length)) + "\n";
      continue;
    }
    const fm = raw.match(/^(\s*)```/);
    if (fm) {
      fence = { kind: "code", text: "", indent: fm[1].length };
      const last = stack[stack.length - 1];
      // 箇条書きの中のコードは、その項目に付ける
      if (fm[1].length > 0 && last.node !== root) (last.node.codes ||= []).push(fence);
      else { stack.length = 1; top.push(fence); }
      continue;
    }
    if (!raw.trim()) continue;
    const hm = raw.match(/^(#{3,6})\s+(.*)$/);
    if (hm) { stack.length = 1; top.push({ kind: "heading", level: hm[1].length, text: hm[2] }); continue; }
    const m = raw.match(/^(\s*)(?:[-*]|(\d+)\.)\s+(.*)$/);
    if (m) {
      const indent = m[1].length;
      while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
      const parent = stack[stack.length - 1].node;
      const node = { text: m[3], ordered: m[2] ? Number(m[2]) : null, children: [] };
      parent.children.push(node);
      if (parent === root) top.push({ kind: "item", node });
      stack.push({ indent, node });
    } else {
      const indent = raw.match(/^\s*/)[0].length;
      const last = stack[stack.length - 1];
      if (indent > 0 && last.node !== root) last.node.text += " " + raw.trim();
      else { stack.length = 1; top.push({ kind: "para", text: raw.trim() }); }
    }
  }
  // 続いている item をひとまとまりのリストにする
  const out = [];
  for (const b of top) {
    if (b.kind === "item") {
      const prev = out[out.length - 1];
      if (prev && prev.kind === "list") prev.items.push(b.node);
      else out.push({ kind: "list", items: [b.node] });
    } else out.push(b);
  }
  return out;
}

// 行の確度タグ（[confirmed K1]）と、先頭の ID（R1、UC2、AC3）を取り出す
function parseLine(text) {
  let rest = text;
  let id = null;
  const idm = rest.match(/^((?:R|UC|AC|Q|A|K)\d+)\s+/);
  if (idm) { id = idm[1]; rest = rest.slice(idm[0].length); }
  // 確度タグは、ID のすぐ後ろか、行末にだけ書く決まり（handoff.md の 3）。文の途中の [confirmed] は説明の一部
  let tag = null;
  const TAG = "\\[(confirmed|hypothesis|unverified)(?:\\s+([^\\]]*))?\\]";
  const tm = (id && rest.match(new RegExp("^" + TAG + "\\s*"))) || rest.match(new RegExp("\\s*" + TAG + "\\s*$"));
  if (tm) {
    tag = { level: tm[1], refs: (tm[2] || "").trim() };
    rest = (rest.slice(0, tm.index) + " " + rest.slice(tm.index + tm[0].length)).trim();
  }
  let asis = false;
  if (/（現状のまま）\s*$/.test(rest)) { asis = true; rest = rest.replace(/\s*（現状のまま）\s*$/, ""); }
  // 行末の（R4）（R4、R5）は、その行のもとになった R
  let from = null;
  const fm = rest.match(/\s*（((?:R\d+)(?:[、,]\s*R\d+)*)）\s*$/);
  if (fm && !tag && !asis) { from = fm[1]; rest = rest.slice(0, fm.index); }
  return { id, tag, asis, from, text: rest };
}

// ---------- HTML の部品 ----------

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

let KNOWN_IDS = new Set();
const WARNINGS = [];

function inline(s) {
  // `code` と、それ以外を分けてから処理する
  return String(s).split(/(`[^`]+`)/).map((part) => {
    if (/^`[^`]+`$/.test(part)) return `<code>${esc(part.slice(1, -1))}</code>`;
    let h = esc(part);
    h = h.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    h = h.replace(/\b((?:R|UC|AC)\d+)\b/g, (m) => (KNOWN_IDS.has(m) ? `<a class="ref" href="#${m}">${m}</a>` : m));
    return h;
  }).join("");
}

function tagHtml(tag, asis, from = null) {
  if (from) return `<span class="tag c-from"><span class="tag-refs">（${inline(from)}）</span></span>`;
  if (tag) {
    const L = LEVELS[tag.level];
    return `<span class="tag ${L.cls}"><span class="tag-label">${L.label}</span>${tag.refs ? `<span class="tag-refs">${inline(tag.refs)}</span>` : ""}</span>`;
  }
  if (asis) return `<span class="tag c-asis"><span class="tag-label">現状のまま</span></span>`;
  return "";
}

function levelCls(tag) { return tag ? LEVELS[tag.level].cls : ""; }

// 確度の欄つきの 1 行。右の欄に確度を置く。
function row(body, tag, asis, { id = null, extraCls = "", from = null } = {}) {
  const t = tagHtml(tag, asis, from);
  return `<div class="row ${levelCls(tag)} ${t ? "has-tag" : ""} ${extraCls}"${id ? ` id="${id}"` : ""}><div class="row-body">${body}</div><div class="row-mark">${t}</div></div>`;
}

function codes(it) {
  return (it.codes || []).map((c) => `<pre class="code">${esc(c.text.replace(/\n$/, ""))}</pre>`).join("");
}

// 「ラベル: 内容」の項目の、内容の下に続く子の項目とコード
function under(x, depth = 1) {
  return x ? `${x.node.children.length ? genericList(x.node.children, depth) : ""}${codes(x.node)}` : "";
}

function genericList(items, depth = 0, anchors = true) {
  return `<ul class="list d${depth}">${items.map((it) => {
    const p = parseLine(it.text);
    const lm = !p.id && p.text.match(/^([^:：。、]{1,24}[:：])\s+(.+)$/);
    const body = (p.id ? `<b class="rid">${p.id}</b> ${inline(p.text)}`
      : lm ? `<span class="lbl">${inline(lm[1])}</span>${inline(lm[2])}` : inline(p.text)) + codes(it);
    const kids = it.children.length ? genericList(it.children, Math.min(depth + 1, 2), anchors) : "";
    const anchor = anchors && p.id && /^(R|UC|AC)\d/.test(p.id) ? p.id : null;
    return `<li>${row(body, p.tag, p.asis, { id: anchor, from: p.from })}${kids}</li>`;
  }).join("")}</ul>`;
}

function genericBlocks(blocks) {
  return blocks.map((b) => {
    if (b.kind === "list") return genericList(b.items);
    if (b.kind === "para") return `<p class="note">${inline(b.text)}</p>`;
    if (b.kind === "code") return `<pre class="code">${esc(b.text.replace(/\n$/, ""))}</pre>`;
    if (b.kind === "heading") return `<h${Math.min(b.level + 1, 6)} class="sub-h">${inline(b.text)}</h${Math.min(b.level + 1, 6)}>`;
    return "";
  }).join("\n");
}

// 「ラベル: 内容」の形の item を、ラベルで引けるようにする
function byLabel(items) {
  const map = new Map();
  for (const it of items) {
    const m = it.text.match(/^([^:：]{1,40})[:：]\s*(.*)$/);
    if (m && !map.has(m[1].trim())) map.set(m[1].trim(), { rest: m[2], node: it });
  }
  return map;
}
function findLabel(map, prefix) {
  for (const [k, v] of map) if (k.startsWith(prefix)) return { label: k, ...v };
  return null;
}

// ---------- 図（モデルの Mermaid） ----------

function readModel(root, modelRel) {
  const out = { S: null, Sasis: null, U: null, D: null, Dasis: null, states: [], scenarios: [], files: [] };
  if (!modelRel) { WARNINGS.push("「もとのモデル」の行がないので、図は入れていません。"); return out; }
  const dir = path.resolve(root, modelRel);
  const rel = path.relative(root, dir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) { WARNINGS.push(`「もとのモデル」（${modelRel}）がリポジトリの外を指しているので、図は入れていません。`); return out; }
  if (!existsSync(dir)) { WARNINGS.push(`「もとのモデル」のフォルダ（${modelRel}）がないので、図は入れていません。`); return out; }
  const take = (file) => {
    const p = path.join(dir, file);
    if (!existsSync(p)) return null;
    const text = readFileSync(p, "utf8");
    out.files.push({ name: path.relative(root, p).split(path.sep).join("/"), hash: sha(text.replace(/\r\n?/g, "\n")) });
    return text;
  };
  const mermaidBlocks = (text) => {
    // 見出しと、その下の Mermaid を順に拾う
    const res = [];
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    let h2 = "", h3 = "", inM = false, buf = [], after = [];
    for (const line of lines) {
      if (inM) {
        if (/^\s*```\s*$/.test(line)) { inM = false; res.push({ h2, h3, src: buf.join("\n"), after }); buf = []; after = res[res.length - 1].after; }
        else buf.push(line);
        continue;
      }
      if (/^```mermaid\s*$/.test(line.trim())) { inM = true; continue; }
      let m;
      if ((m = line.match(/^## +(.+)$/))) { h2 = m[1].trim(); h3 = ""; after = []; continue; }
      if ((m = line.match(/^### +(.+)$/))) { h3 = m[1].trim(); after = []; continue; }
      if (line.trim()) after.push(line.trim());
    }
    return res;
  };
  const model = take("model.md");
  if (model) {
    for (const b of mermaidBlocks(model)) {
      const fig = { title: b.h3 || b.h2, src: b.src };
      if (/^\s*stateDiagram/.test(b.src)) { out.states.push(fig); continue; }
      if (b.h3) continue;
      if (/^S-asis\b/.test(b.h2)) out.Sasis ??= fig;
      else if (/^S[\s　]/.test(b.h2)) out.S ??= fig;
      else if (/^U[\s　]/.test(b.h2)) out.U ??= fig;
      else if (/^D-asis\b/.test(b.h2)) out.Dasis ??= fig;
      else if (/^D[\s　]/.test(b.h2)) out.D ??= fig;
    }
  }
  const sc = take("scenarios.md");
  if (sc) {
    // 「確かめたいこと:」の一文を、図の説明に使う
    const lines = sc.replace(/\r\n?/g, "\n").split("\n");
    let cur = null;
    let inM = false;
    for (const line of lines) {
      if (inM) { if (/^\s*```\s*$/.test(line)) inM = false; else cur && (cur.src += line + "\n"); continue; }
      if (/^```mermaid\s*$/.test(line.trim())) { inM = true; continue; }
      const m = line.match(/^## +(O-\d+.*)$/);
      if (m) { cur = { title: m[1].trim(), src: "", aim: "" }; out.scenarios.push(cur); continue; }
      const a = line.match(/^確かめたいこと[:：]\s*(.*)$/);
      if (a && cur) cur.aim = a[1];
    }
    out.scenarios = out.scenarios.filter((s) => s.src.trim());
  }
  return out;
}

let FIG_N = 0;
function figure(fig, caption, { modelRel, cls = "" } = {}) {
  if (!fig) return "";
  FIG_N++;
  const src = fig.src.replace(/\n+$/, "");
  return `<figure class="fig ${cls}">
  <div class="diagram" data-mermaid><pre class="mermaid-src">${esc(src)}</pre></div>
  <figcaption><span class="fig-n">図 ${FIG_N}</span>${inline(caption)}${modelRel ? `<span class="fig-src">モデルの「${esc(fig.title)}」から</span>` : ""}</figcaption>
</figure>`;
}

// ---------- 章ごとの描き方 ----------

function renderPurpose(blocks) {
  const items = blocks.filter((b) => b.kind === "list").flatMap((b) => b.items);
  const map = byLabel(items);
  const purpose = findLabel(map, "目的");
  const inS = findLabel(map, "作るもの");
  const outS = findLabel(map, "作らないもの");
  if (!purpose && !inS && !outS) return genericBlocks(blocks);
  const used = new Set([purpose, inS, outS].filter(Boolean).map((x) => x.node));
  const restItems = items.filter((it) => !used.has(it));
  const scope = (x, cls, title) => x ? `<div class="scope ${cls}"><h3>${title}</h3>${x.rest ? `<p class="note">${inline(x.rest)}</p>` : ""}${x.node.children.length ? genericList(x.node.children) : ""}${codes(x.node)}</div>` : "";
  return `${purpose ? `<p class="purpose">${inline(purpose.rest)}</p>${under(purpose)}` : ""}
<div class="scopes">${scope(inS, "scope-in", "作るもの")}${scope(outS, "scope-out", "作らないもの")}</div>
${restItems.length ? genericList(restItems) : ""}
${blocks.filter((b) => b.kind !== "list").map((b) => genericBlocks([b])).join("")}`;
}

function renderActors(blocks, model, modelRel) {
  return `${figure(model.S, "作る範囲と、使う人・つながる外部システム", { modelRel })}
${genericBlocks(blocks)}`;
}

function renderGlossary(blocks) {
  const items = blocks.filter((b) => b.kind === "list").flatMap((b) => b.items);
  const rows = [];
  for (const it of items) {
    const p = parseLine(it.text);
    const m = p.text.match(/^([^（:：]+?)(?:（([^）]*)）)?[:：]\s*(.*)$/);
    if (!m) return genericBlocks(blocks);
    let [, term, en = "", desc] = m;
    let avoid = "";
    const am = desc.match(/^(.*?)\s*使わない言い方[:：]\s*(.*?)。?$/);
    if (am) { desc = am[1]; avoid = am[2]; }
    const enUndecided = /英語名は未確定/.test(en);
    en = en.replace(/[。、]?\s*英語名は未確定/, "").trim();
    rows.push(`<tr><th scope="row">${inline(term.trim())}</th><td class="en">${en ? inline(en) : ""}${enUndecided ? `<span class="pending">英語名は未確定</span>` : ""}</td><td>${inline(desc)}${it.children.length ? genericList(it.children) : ""}</td><td class="avoid">${avoid ? avoid.split(/、/).map((w) => `<s>${inline(w)}</s>`).join(" ") : ""}</td></tr>`);
  }
  return `<div class="table-wrap"><table class="glossary"><thead><tr><th scope="col">用語</th><th scope="col">英語名</th><th scope="col">意味</th><th scope="col">使わない言い方</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>
${blocks.filter((b) => b.kind !== "list").map((b) => genericBlocks([b])).join("")}`;
}

function renderConcepts(blocks, model, modelRel) {
  return `${figure(model.D, "概念と、そのあいだの関係", { modelRel })}
${genericBlocks(blocks)}`;
}

function renderRules(blocks, coverage) {
  const out = [];
  for (const b of blocks) {
    if (b.kind !== "list") { out.push(genericBlocks([b])); continue; }
    out.push(`<ol class="rules">${b.items.map((it) => {
      const p = parseLine(it.text);
      const cov = p.id ? coverage.get(p.id) : null;
      const covHtml = p.id ? `<span class="cov">${cov && cov.ac.size
        ? `受入基準 ${[...cov.ac].map((x) => `<a class="ref" href="#${x}">${x}</a>`).join(" ")}`
        : `<span class="cov-none">受入基準なし</span>`}${cov && cov.uc.size ? `<span class="cov-uc">場面 ${[...cov.uc].map((x) => `<a class="ref" href="#${x}">${x}</a>`).join(" ")}</span>` : ""}</span>` : "";
      const body = `${p.id ? `<b class="rid">${p.id}</b>` : ""}<span class="rule-text">${inline(p.text)}</span>${covHtml}`;
      return `<li>${row(body, p.tag, p.asis, { id: p.id, from: p.from })}${it.children.length ? genericList(it.children, 1) : ""}</li>`;
    }).join("")}</ol>`);
  }
  return out.join("\n");
}

function renderStates(blocks, model, modelRel) {
  const figs = model.states.map((f) => figure(f, f.title.replace(/^状態の移り変わり/, "状態の移り変わり"), { modelRel })).join("\n");
  return `${figs}\n${genericBlocks(blocks)}`;
}

function isSystemStep(text) { return /^(この)?システム(が|は)/.test(text); }

function renderUseCases(blocks, model, modelRel) {
  const out = [figure(model.U, "誰が、どの操作をするか", { modelRel })];
  for (const b of blocks) {
    if (b.kind !== "list") { out.push(genericBlocks([b])); continue; }
    for (const it of b.items) {
      const p = parseLine(it.text);
      if (!p.id) { out.push(genericList([it])); continue; }
      const tm = p.text.match(/^(.*?)（([^）]+)）(.*)$/);
      const name = tm ? tm[1] : p.text;
      const actor = tm ? tm[2] : "";
      const note = tm ? tm[3].replace(/^[。\s]+/, "") : "";
      const map = byLabel(it.children);
      const pre = findLabel(map, "事前条件");
      const flow = findLabel(map, "基本の流れ");
      const fail = findLabel(map, "うまくいかない場合");
      const used = new Set([pre, flow, fail].filter(Boolean).map((x) => x.node));
      const others = it.children.filter((c) => !used.has(c));
      let flowHtml = "";
      if (flow) {
        const steps = flow.node.children;
        flowHtml = `<h4 class="flow-title">基本の流れ</h4><div class="flow" role="list" aria-label="${esc(name)}の基本の流れ">
  <div class="lane-head lane-actor">${esc(actor || "人")}</div><div class="lane-head lane-sys">システム</div>
  ${steps.map((s, i) => {
    const sp = parseLine(s.text);
    const sys = isSystemStep(sp.text);
    const n = s.ordered ?? i + 1;
    return `<div class="step ${sys ? "step-sys" : "step-actor"} ${levelCls(sp.tag)}" role="listitem"><span class="step-n">${n}</span><div class="step-body">${inline(sp.text)}${codes(s)}${tagHtml(sp.tag, sp.asis, sp.from)}${s.children.length ? genericList(s.children, 1) : ""}</div></div>`;
  }).join("\n  ")}
</div>${flow.rest ? `<p class="note">${inline(flow.rest)}</p>` : ""}${codes(flow.node)}`;
      }
      const ucCodes = codes(it);
      out.push(`<article class="uc ${levelCls(p.tag)}" id="${p.id}">
  <header class="uc-head">${row(`<b class="rid">${p.id}</b><span class="uc-name">${inline(name)}</span>${actor ? `<span class="uc-actor">${inline(actor)}</span>` : ""}${note ? `<span class="uc-note">${inline(note)}</span>` : ""}`, p.tag, p.asis)}</header>
  ${pre ? `<p class="uc-pre"><span class="k">事前条件</span>${inline(pre.rest)}</p>${under(pre)}` : ""}
  ${flowHtml}
  ${fail ? `<div class="uc-fail"><h4>うまくいかない場合</h4>${fail.rest ? `<p class="note">${inline(fail.rest)}</p>` : ""}${fail.node.children.length ? genericList(fail.node.children) : ""}${codes(fail.node)}</div>` : ""}
  ${others.length ? genericList(others) : ""}${ucCodes}
</article>`);
    }
  }
  return out.join("\n");
}

function renderAcceptance(blocks, model, modelRel) {
  const out = [];
  for (const b of blocks) {
    if (b.kind !== "list") { out.push(genericBlocks([b])); continue; }
    for (const it of b.items) {
      const p = parseLine(it.text);
      const map = byLabel(it.children);
      const g = findLabel(map, "Given"), w = findLabel(map, "When"), t = findLabel(map, "Then");
      if (!p.id || !(g || w || t)) { out.push(genericList([it])); continue; }
      const part = (x, k, jp) => x ? `<div class="gwt-row"><dt><span class="gwt-k">${k}</span><span class="gwt-jp">${jp}</span></dt><dd>${inline(x.rest)}${under(x)}</dd></div>` : "";
      const usedAc = new Set([g, w, t].filter(Boolean).map((x) => x.node));
      const acOthers = it.children.filter((c) => !usedAc.has(c));
      out.push(`<article class="ac ${levelCls(p.tag)}" id="${p.id}">
  ${row(`<b class="rid">${p.id}</b>${p.text ? `<span>${inline(p.text)}</span>` : ""}`, p.tag, p.asis, { extraCls: "ac-head" })}
  <dl class="gwt">${part(g, "Given", "前提")}${part(w, "When", "操作")}${part(t, "Then", "結果")}</dl>${codes(it)}
  ${acOthers.length ? `<div class="ac-more">${genericList(acOthers, 1)}</div>` : ""}
</article>`);
    }
  }
  if (model.scenarios.length) {
    out.push(`<details class="more"><summary>具体例の図（O）を見る（${model.scenarios.length} 件）</summary>
${model.scenarios.map((s) => figure(s, `${s.title}${s.aim ? `。確かめたいこと: ${s.aim}` : ""}`, { modelRel, cls: "fig-small" })).join("\n")}
</details>`);
  }
  return out.join("\n");
}

function renderExisting(blocks, model, modelRel) {
  const items = blocks.filter((b) => b.kind === "list").flatMap((b) => b.items);
  const map = byLabel(items);
  const diff = findLabel(map, "現状との違い");
  const out = [];
  for (const b of blocks) {
    if (b.kind !== "list") { out.push(genericBlocks([b])); continue; }
    for (const it of b.items) {
      if (diff && it === diff.node) {
        const rows = it.children.map((c) => {
          const m = c.text.match(/^現状[:：]\s*(.*?)\s*この仕様[:：]\s*(.*)$/);
          if (!m) return null;
          return `<tr><td>${inline(m[1])}</td><td>${inline(m[2])}</td></tr>`;
        });
        if (rows.every(Boolean)) {
          out.push(`<div class="sub"><h3>現状との違い</h3><div class="table-wrap"><table class="diff"><thead><tr><th scope="col">現状</th><th scope="col">この仕様</th></tr></thead><tbody>${rows.join("")}</tbody></table></div></div>`);
          continue;
        }
      }
      const m = it.text.match(/^([^:：]{1,40})[:：]\s*(.*)$/);
      if (m && it.children.length) out.push(`<div class="sub"><h3>${inline(m[1])}</h3>${m[2] ? `<p class="note">${inline(m[2])}</p>` : ""}${genericList(it.children)}${codes(it)}</div>`);
      else out.push(genericList([it]));
    }
  }
  const asisFigs = [
    model.Sasis && model.S ? [figure(model.Sasis, "現状のシステム関連図", { modelRel }), figure(model.S, "この仕様のあとのシステム関連図", { modelRel })] : null,
    model.Dasis && model.D ? [figure(model.Dasis, "現状のドメインモデル図", { modelRel }), figure(model.D, "この仕様のあとのドメインモデル図", { modelRel })] : null,
  ].filter(Boolean);
  if (asisFigs.length) {
    out.push(`<details class="more"><summary>現状の図と、この仕様のあとの図を並べて見る</summary>${asisFigs.map(([a, b]) => `<div class="compare">${a}${b}</div>`).join("")}</details>`);
  }
  return out.join("\n");
}

function renderOpen(blocks) {
  const out = [];
  for (const b of blocks) {
    if (b.kind !== "list") { out.push(genericBlocks([b])); continue; }
    for (const it of b.items) {
      const m = it.text.match(/^(.*?)(?:（(.*)）)?[:：]\s*$/);
      const title = m ? m[1] : it.text;
      const sub = m && m[2] ? m[2] : "";
      const kind = /実装の前/.test(title) ? "open-before" : /仮定のまま/.test(title) ? "open-assume" : "open-other";
      out.push(`<div class="open ${kind}"><h3>${inline(title)}</h3>${sub ? `<p class="open-sub">${inline(sub)}</p>` : ""}${it.children.length ? genericList(it.children, 0, false) : (m ? `<p class="note">なし</p>` : "")}${codes(it)}</div>`);
    }
  }
  return out.join("\n");
}

// ---------- 全体 ----------

function collectTags(sections) {
  const counts = { confirmed: 0, hypothesis: 0, unverified: 0 };
  const coverage = new Map();
  const cov = (id) => { if (!coverage.has(id)) coverage.set(id, { ac: new Set(), uc: new Set() }); return coverage.get(id); };
  const ids = new Set();
  const tagged = new Set();
  const isOpen = (sec) => sec.num === "10" || /未確定/.test(sec.title);
  const walk = (items, sec) => {
    for (const it of items) {
      const p = parseLine(it.text);
      if (p.id && /^(R|UC|AC)\d/.test(p.id)) ids.add(p.id);
      // 「10. 未確定事項と仮定」は、ほかの章にある項目（R など）の再掲を数えない。そこにしかない項目（質問など）は数える
      if (p.tag && (!isOpen(sec) || !p.id || !tagged.has(p.id))) counts[p.tag.level]++;
      if (p.tag && p.id && !isOpen(sec)) tagged.add(p.id);
      if (p.id && /^AC/.test(p.id) && p.tag) for (const r of p.tag.refs.match(/\bR\d+\b/g) || []) cov(r).ac.add(p.id);
      if (p.id && /^UC/.test(p.id)) {
        const refs = JSON.stringify(it).match(/\bR\d+\b/g) || [];
        for (const r of refs) cov(r).uc.add(p.id);
      }
      walk(it.children, sec);
    }
  };
  // 10 章は最後に数える（ほかの章で確度の付いた ID を先に集めるため）
  const ordered = [...sections.filter((x) => !isOpen(x)), ...sections.filter(isOpen)];
  for (const s of ordered) {
    for (const b of parseBlocks(s.lines)) if (b.kind === "list") walk(b.items, s);
  }
  return { counts, coverage, ids };
}

const HEADER_KEYS = ["状態", "版", "承認", "JIRA", "もとのモデル"];
function headerFields(lines) {
  const f = {};
  for (const l of lines) {
    const m = l.match(/^-\s*([^:：]+)[:：]\s*(.*)$/);
    if (m) f[m[1].trim()] = m[2].trim();
  }
  return f;
}

function summaryBar(counts) {
  const total = counts.confirmed + counts.hypothesis + counts.unverified;
  if (!total) return "";
  const seg = (k) => counts[k] ? `<span class="bar-seg ${LEVELS[k].cls}" style="flex-grow:${counts[k]}" title="${LEVELS[k].label} ${counts[k]} 件"></span>` : "";
  const legend = (k) => `<li class="${LEVELS[k].cls}"><span class="sw" aria-hidden="true"></span>${LEVELS[k].label}<b>${counts[k]}</b></li>`;
  return `<div class="tally" role="img" aria-label="確度の内訳: 確認済み ${counts.confirmed} 件、仮置き ${counts.hypothesis} 件、未確認 ${counts.unverified} 件">
  <div class="bar">${seg("confirmed")}${seg("hypothesis")}${seg("unverified")}</div>
  <ul class="tally-legend">${legend("confirmed")}${legend("hypothesis")}${legend("unverified")}</ul>
  <p class="tally-note">確度の付いた行 ${total} 件の内訳。「未確定事項と仮定」の章からは、ほかの章にない項目（質問など）だけを数えている。</p>
</div>`;
}

function reviewDigest(sections, coverage, ruleIds) {
  const open = sections.find((s) => s.num === "10" && /^未確定/.test(s.title));
  const groups = [];
  if (open) {
    for (const b of parseBlocks(open.lines)) {
      if (b.kind !== "list") continue;
      for (const it of b.items) {
        const title = it.text.replace(/（.*）/, "").replace(/[:：]\s*$/, "");
        const ids = it.children.map((c) => {
          const p = parseLine(c.text);
          return { head: p.id || "", text: p.text };
        });
        groups.push({ title, ids });
      }
    }
  }
  const before = groups.find((g) => /実装の前/.test(g.title));
  const assume = groups.find((g) => /仮定のまま/.test(g.title));
  const noAc = ruleIds.filter((r) => !(coverage.get(r)?.ac.size));
  // 抜粋: 最初の文だけ、長ければ途中まで。全文は 10 章にある
  const clip = (t) => {
    const first = t.match(/^[^。]*。?/)[0];
    const c = first.length > 60 ? first.slice(0, 58) + "…" : first;
    return c.length < t.length && !c.endsWith("…") ? c + "…" : c;
  };
  const li = (x) => `<li>${x.head ? `<b class="rid">${KNOWN_IDS.has(x.head) ? `<a class="ref" href="#${x.head}">${x.head}</a>` : esc(x.head)}</b> ` : ""}${inline(clip(x.text))}</li>`;
  return `<p class="digest-note">「実装の前に確かめること」と「仮定のまま実装すること」は、「${open ? `<a href="#s${open.num ?? ""}">${esc(open.title)}</a>` : "未確定事項と仮定"}」からの抜粋（各項目の最初の文）です。</p>
<div class="digest">
  <section class="dg dg-before"><h3>実装の前に確かめること<span class="n">${before ? before.ids.length : 0} 件</span></h3>${before && before.ids.length ? `<ul>${before.ids.map(li).join("")}</ul>` : `<p class="note">なし</p>`}</section>
  <section class="dg dg-assume"><h3>仮定のまま実装すること<span class="n">${assume ? assume.ids.length : 0} 件</span></h3>${assume && assume.ids.length ? `<ul>${assume.ids.map(li).join("")}</ul>` : `<p class="note">なし</p>`}</section>
  <section class="dg dg-noac"><h3>受入基準から参照されていないルール<span class="n">${noAc.length} 件</span></h3>${noAc.length ? `<p class="ids">${noAc.map((r) => `<a class="ref" href="#${r}">${r}</a>`).join(" ")}</p><p class="note">受入基準（AC）の根拠に挙がっていない R。場面（UC）の流れでは使われていることがある。</p>` : `<p class="note">なし。すべての R が、どれかの受入基準の根拠に挙がっている。</p>`}</section>
</div>`;
}

export function build(specText, { root, specRel, mermaidInline = null } = {}) {
  FIG_N = 0;
  WARNINGS.length = 0;
  const doc = splitSections(specText);
  const head = headerFields(doc.header);
  const modelRel = head["もとのモデル"] || "";
  const model = readModel(root, modelRel.replace(/\/$/, ""));
  const { counts, coverage, ids } = collectTags(doc.sections);
  KNOWN_IDS = ids;
  const ruleSec = doc.sections.find((s) => s.num === "5" && /^ルールと制約/.test(s.title));
  const ruleIds = ruleSec ? [...new Set(parseBlocks(ruleSec.lines).flatMap((b) => b.kind === "list" ? b.items.map((i) => parseLine(i.text).id).filter(Boolean) : []))] : [];

  const titleFull = doc.title || "引き渡し仕様";
  const ci = titleFull.search(/[:：]/);
  const titleMain = ci >= 0 ? titleFull.slice(0, ci).trim() : titleFull;
  const titleSub = ci >= 0 ? titleFull.slice(ci + 1).trim() : "";
  const status = head["状態"] || "";
  const confirmed = /確定/.test(status) && !/下書き/.test(status);

  const sectionHtml = [];
  const toc = [];
  for (const s of doc.sections) {
    const anchor = s.num != null ? `s${s.num}` : `s-${sha(s.title).slice(0, 6)}`;
    const blocks = parseBlocks(s.lines);
    const t = s.title;
    let body;
    if (s.num === "0" && /読み方/.test(t)) {
      toc.push({ anchor, num: s.num, title: t });
      sectionHtml.push(`<section class="sec sec-readme" id="${anchor}"><details><summary><h2><span class="sec-n">${s.num ?? ""}</span>${inline(t)}</h2><span class="hint">実装する側への指示。開いて読む</span></summary>${genericBlocks(blocks)}</details></section>`);
      continue;
    }
    // 章は番号と見出しの両方が handoff.md のテンプレートと合うときだけ、専用の形で描く
    const is = (n, re) => s.num === n && re.test(t);
    if (is("1", /^目的/)) body = renderPurpose(blocks);
    else if (is("2", /^人と外部/)) body = renderActors(blocks, model, modelRel);
    else if (is("3", /^用語/)) body = renderGlossary(blocks);
    else if (is("4", /^概念/)) body = renderConcepts(blocks, model, modelRel);
    else if (is("5", /^ルールと制約/)) body = renderRules(blocks, coverage);
    else if (is("6", /^状態/)) body = renderStates(blocks, model, modelRel);
    else if (is("7", /^ユースケース/)) body = renderUseCases(blocks, model, modelRel);
    else if (is("8", /^受入基準/)) body = renderAcceptance(blocks, model, modelRel);
    else if (is("9", /^既存/)) body = renderExisting(blocks, model, modelRel);
    else if (is("10", /^未確定/)) body = renderOpen(blocks);
    else body = genericBlocks(blocks);
    toc.push({ anchor, num: s.num, title: t });
    sectionHtml.push(`<section class="sec" id="${anchor}"><h2><span class="sec-n">${s.num ?? ""}</span>${inline(t)}</h2>\n${body}\n</section>`);
  }

  const specHash = sha(specText.replace(/\r\n?/g, "\n"));
  const modelHash = sha(model.files.map((f) => `${f.name}:${f.hash}`).join("\n"));
  const mermaidTag = "<!--sudo:mermaid-->" + (mermaidInline
    ? `<script>${mermaidInline.replace(/<\/script/gi, "<\\/script")}</script>`
    : `<script src="${MERMAID_CDN}" integrity="${MERMAID_SRI}" crossorigin="anonymous"></script>`) + "<!--/sudo:mermaid-->";

  // 冒頭の 5 行のほかに、最初の章より前に書かれたもの
  const preface = parseBlocks(doc.header).map((b) => b.kind === "list"
    ? { ...b, items: b.items.filter((it) => !HEADER_KEYS.some((k) => new RegExp(`^${k}[:：]`).test(it.text))) } : b)
    .filter((b) => b.kind !== "list" || b.items.length);
  const meta = (k) => head[k] ? `<div><dt>${k}</dt><dd>${inline(head[k])}</dd></div>` : "";

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="${GENERATOR}">
<meta name="sudo-spec-source" content="${esc(specRel || "")}">
<meta name="sudo-spec-sha256" content="${specHash}">
<meta name="sudo-model-sha256" content="${modelHash}">
<title>${esc(titleFull)}</title>
<style>
${CSS}
</style>
</head>
<body>
<a class="skip" href="#main">本文へ</a>
<div class="desk">
<nav class="toc" aria-label="目次">
  <details class="toc-d" open>
  <summary class="toc-title">目次</summary>
  <ol>
    <li><a href="#review"><span class="toc-n"></span>レビューで見るところ</a></li>
    ${toc.map((x) => `<li><a href="#${x.anchor}"><span class="toc-n">${x.num ?? ""}</span>${esc(x.title)}</a></li>`).join("\n    ")}
  </ol>
  </details>
  <div class="toc-tools">
    <label class="switch"><input type="checkbox" id="focus-toggle"> 確認済みの行を薄くする</label>
  </div>
</nav>
<main class="sheet" id="main">
<header class="cover">
  <div class="cover-text">
    <p class="kind">${esc(titleSub || "引き渡し仕様")}</p>
    <h1>${esc(titleMain)}</h1>
    <dl class="meta">${meta("版")}${meta("JIRA")}${meta("もとのモデル")}</dl>
  </div>
  <div class="approval ${confirmed ? "is-confirmed" : "is-draft"}" aria-label="状態と承認">
    <div class="ap-cell"><span class="ap-k">状態</span><span class="ap-v">${esc(status || "（不明）")}</span></div>
    <div class="ap-cell ap-stamp"><span class="ap-k">承認</span>${confirmed ? `<span class="stamp" aria-hidden="true">確定</span>` : ""}<span class="ap-v">${esc(head["承認"] || "（未承認）")}</span></div>
  </div>
</header>
${preface.length ? `<div class="preface">${genericBlocks(preface)}</div>` : ""}

<section class="sec sec-review" id="review">
  <h2>レビューで見るところ</h2>
  <p class="lede">行ごとに、確度を書いています（広い画面では右の欄）。<span class="c-hyp inline-mark">仮置き</span>と<span class="c-unv inline-mark">未確認</span>の行が、人の判断を待っているところです。</p>
  ${summaryBar(counts)}
  ${reviewDigest(doc.sections, coverage, ruleIds)}
</section>

${sectionHtml.join("\n\n")}

<footer class="colophon">
  <p>このページは <code>${esc(specRel || "spec.md")}</code> から作った、レビュー用の表示です。実装する側が読むのは spec.md で、内容が食い違うときは spec.md が正しいものです。図は「もとのモデル」の Mermaid を描いたもので、spec.md にはありません。</p>
  <p>直すときは、このページではなくモデルと spec.md を直し、このページを作り直してください。spec.md の SHA-256: <code>${specHash.slice(0, 12)}</code></p>
  <p class="no-mermaid-note">図を描けませんでした。Mermaid を読み込めなかったため、図のもとの記述をそのまま表示しています。ネットワークにつながった状態で開くか、<code>--inline-mermaid</code> を付けて作り直してください。</p>
</footer>
</main>
</div>
${mermaidTag}
<script>
${CLIENT_JS}
</script>
</body>
</html>
`;
}

// ---------- 見た目 ----------

const CSS = String.raw`
:root {
  --desk: #E7EAE8;
  --paper: #FFFFFF;
  --ink: #1E2328;
  --ink-2: #5C646B;
  --rule: #D3D8DA;
  --rule-2: #EEF0F0;
  --ok: #2E8259;
  --hyp: #2457A6;
  --hyp-tint: #EEF3FB;
  --unv: #C62A2F;
  --unv-tint: #FCEEEE;
  --sans: "BIZ UDPGothic", "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Yu Gothic UI", "Meiryo", sans-serif;
  --serif: "BIZ UDPMincho", "Hiragino Mincho ProN", "Noto Serif JP", "Yu Mincho", "YuMincho", serif;
  --mark-w: 10.5rem;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: 1.5rem; }
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } * { transition: none !important; } }
body { margin: 0; background: var(--desk); color: var(--ink); font-family: var(--sans); font-size: 16px; line-height: 1.8; font-feature-settings: "palt" 0; -webkit-text-size-adjust: 100%; }
a { color: inherit; }
a:focus-visible, summary:focus-visible, input:focus-visible { outline: 3px solid var(--hyp); outline-offset: 2px; border-radius: 2px; }
code { font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; font-size: .88em; background: var(--rule-2); padding: .05em .35em; border-radius: 3px; }
.skip { position: absolute; left: -999px; }
.skip:focus { left: 1rem; top: 1rem; background: var(--paper); padding: .5rem 1rem; z-index: 10; }

.desk { display: grid; grid-template-columns: 15rem minmax(0, 1fr); gap: 2rem; max-width: 76rem; margin: 0 auto; padding: 2rem 1.5rem 4rem; }
.toc { position: sticky; top: 1.5rem; align-self: start; max-height: calc(100vh - 3rem); overflow: auto; font-size: .875rem; line-height: 1.5; }
.toc-title { font-family: var(--serif); font-size: 1rem; margin: 0 0 .5rem; list-style: none; }
.toc-title::-webkit-details-marker { display: none; }
@media (min-width: 1081px) { .toc-title { pointer-events: none; } }
.toc ol { list-style: none; margin: 0; padding: 0; }
.toc li a { display: grid; grid-template-columns: 1.6rem 1fr; padding: .3rem .4rem; text-decoration: none; color: var(--ink-2); border-radius: 4px; }
.toc li a:hover { background: var(--paper); color: var(--ink); }
.toc-n { font-variant-numeric: tabular-nums; }
.toc-tools { margin-top: 1.25rem; padding-top: 1rem; border-top: 1px solid var(--rule); }
.switch { display: flex; gap: .5rem; align-items: center; cursor: pointer; color: var(--ink); }
.switch input { width: 1.1rem; height: 1.1rem; accent-color: var(--ink); }

.sheet { background: var(--paper); padding: 3.5rem 4rem 3rem; border: 1px solid var(--rule); min-width: 0; }

.cover { display: grid; grid-template-columns: minmax(0, 1fr) 13.5rem; gap: 2rem; align-items: start; padding-bottom: 2rem; border-bottom: 2px solid var(--ink); }
.kind { margin: 0 0 .4rem; color: var(--ink-2); font-size: .95rem; }
h1 { word-break: auto-phrase; text-wrap: balance; font-family: var(--serif); font-weight: 700; font-size: clamp(1.75rem, 1.2rem + 2vw, 2.6rem); line-height: 1.35; margin: 0 0 1.25rem; letter-spacing: .02em; }
.meta { display: flex; flex-wrap: wrap; gap: .25rem 1.75rem; margin: 0; font-size: .9rem; }
.meta div { display: flex; gap: .6rem; }
.meta dt { color: var(--ink-2); }
.meta dd { margin: 0; }

.approval { display: grid; grid-template-columns: 1fr 1fr; border: 1px solid var(--ink); }
.ap-cell { display: grid; grid-template-rows: auto 1fr; min-height: 7rem; }
.ap-cell + .ap-cell { border-left: 1px solid var(--ink); }
.ap-k { text-align: center; font-size: .8rem; border-bottom: 1px solid var(--ink); padding: .15rem 0; }
.ap-v { display: grid; place-items: center; padding: .5rem; text-align: center; font-size: .85rem; line-height: 1.4; }
.is-draft .ap-cell:first-child .ap-v { font-family: var(--serif); font-size: 1.15rem; }
.is-draft .ap-stamp .ap-v { color: var(--ink-2); }
.stamp { justify-self: center; align-self: center; margin-top: .4rem; transform: rotate(-8deg); width: 3.9rem; height: 3.9rem; border: 3px solid var(--unv); border-radius: 50%; color: var(--unv); display: grid; place-items: center; font-family: var(--serif); font-weight: 700; font-size: 1.1rem; opacity: .9; }
.is-confirmed .ap-stamp .ap-v { align-self: end; font-size: .72rem; color: var(--ink-2); padding: 0 .3rem .3rem; }
.is-confirmed .ap-stamp { grid-template-rows: auto 1fr auto; }

.sec { margin-top: 3rem; }
.sec h2 { font-family: var(--serif); font-weight: 700; font-size: 1.45rem; line-height: 1.4; margin: 0 0 1.25rem; padding-bottom: .5rem; border-bottom: 1px solid var(--rule); display: flex; gap: .9rem; align-items: baseline; }
.sec-n { font-family: var(--sans); font-size: 1rem; color: var(--ink-2); font-variant-numeric: tabular-nums; min-width: 1.2rem; }
.sec h3 { font-size: 1.05rem; margin: 1.75rem 0 .5rem; }
.sec h4 { font-size: .95rem; margin: 1rem 0 .25rem; }
.note { color: var(--ink-2); margin: .5rem 0; }
.lede { margin: 0 0 1.25rem; max-width: 46rem; }
.purpose { font-family: var(--serif); font-size: 1.2rem; line-height: 1.9; margin: 0 0 1.5rem; max-width: 44rem; }

/* 確度の欄。右に寄せた細い欄に、行ごとの確度を置く */
.row { display: grid; grid-template-columns: minmax(0, 1fr) var(--mark-w); gap: 1.25rem; align-items: baseline; padding: .35rem 0; transition: opacity .15s; }
.row-body { min-width: 0; }
.row-mark { border-left: 1px solid var(--rule); padding-left: .75rem; min-height: 1.2em; font-size: .8rem; line-height: 1.5; }
.tag { display: inline-flex; flex-wrap: wrap; gap: .15rem .45rem; align-items: baseline; }
.tag-label { font-weight: 700; }
.tag-refs { color: var(--ink-2); }
.c-ok .tag-label, .tag.c-ok .tag-label { color: var(--ok); }
.row.c-hyp > .row-body:not(:has(.rule-text)), .row.c-hyp .rule-text { text-decoration: underline dashed var(--hyp); text-decoration-thickness: 1.5px; text-underline-offset: .35em; }
.tag.c-hyp .tag-label { color: var(--hyp); }
.tag.c-hyp .tag-label::before { content: ""; display: inline-block; width: .9rem; border-top: 2px dashed var(--hyp); margin-right: .35rem; vertical-align: .3em; }
.row.c-unv > .row-body:not(:has(.rule-text)), .row.c-unv .rule-text { text-decoration: underline wavy var(--unv); text-decoration-thickness: 1.5px; text-underline-offset: .35em; }
.tag.c-unv .tag-label { color: var(--unv); }
.tag.c-unv .tag-label::before { content: "？"; display: inline-grid; place-items: center; width: 1.1rem; height: 1.1rem; border: 1.5px solid var(--unv); border-radius: 50%; font-size: .7rem; margin-right: .3rem; }
.tag.c-asis .tag-label, .tag.c-from .tag-label { color: var(--ink-2); font-weight: 400; }
.tag.c-from .tag-refs { color: var(--ink); }
.row:not(.has-tag) > .row-mark { border-left-color: transparent; }
.inline-mark { font-weight: 700; }
.inline-mark.c-hyp { color: var(--hyp); }
.inline-mark.c-unv { color: var(--unv); }
.lbl { font-weight: 700; margin-right: .6rem; }
.rid { font-weight: 700; font-variant-numeric: tabular-nums; margin-right: .5rem; }
a.ref { text-decoration: underline; text-decoration-color: var(--rule); text-underline-offset: .2em; }
a.ref:hover { text-decoration-color: currentColor; }
:target { scroll-margin-top: 1.5rem; }
.row:target, li:has(> .row:target), .uc:target, .ac:target { animation: flash 1.6s ease-out; }
@keyframes flash { from { background: #FFF4C2; } to { background: transparent; } }

body.focus-open .row.c-ok, body.focus-open .row:not(.has-tag), body.focus-open .step.c-ok, body.focus-open .ac.c-ok, body.focus-open .scope-out { opacity: .45; }

ul.list, ol.rules { list-style: none; margin: 0; padding: 0; }
ul.list > li { position: relative; }
ul.list.d0 > li > .row > .row-body { padding-left: 1.1rem; position: relative; }
ul.list.d0 > li > .row > .row-body::before { content: ""; position: absolute; left: .2rem; top: .85em; width: .35rem; height: .35rem; background: var(--ink-2); border-radius: 50%; }
ul.list.d1, ul.list.d2 { margin-left: 1.1rem; padding-left: .9rem; border-left: 1px solid var(--rule-2); }
ul.list.d1 .row, ul.list.d2 .row { padding: .15rem 0; font-size: .95rem; }

.scopes { display: grid; grid-template-columns: 1fr; gap: 1.25rem; }
.scope h3 { margin: 0 0 .25rem; font-size: 1rem; }
.scope-out h3 { color: var(--ink-2); }
.scope-out .row-body { color: var(--ink-2); }

ol.rules > li { border-top: 1px solid var(--rule-2); }
ol.rules > li:last-child { border-bottom: 1px solid var(--rule-2); }
ol.rules .row { padding: .6rem 0; }
ol.rules .row-body { display: grid; grid-template-columns: 2.8rem minmax(0, 1fr); column-gap: .25rem; }
ol.rules .rid { margin: 0; }
.rule-text { grid-column: 2; }
.cov { grid-column: 2; display: flex; flex-wrap: wrap; gap: .1rem 1rem; font-size: .8rem; color: var(--ink-2); margin-top: .15rem; }
.cov .ref { margin-left: .25rem; }
.cov-none { color: var(--ink-2); border-bottom: 1px dotted var(--ink-2); }

.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: .93rem; }
th, td { text-align: left; vertical-align: top; padding: .55rem .75rem .55rem 0; border-bottom: 1px solid var(--rule); }
thead th { font-weight: 400; color: var(--ink-2); font-size: .82rem; border-bottom: 1px solid var(--ink); }
.glossary th[scope="row"] { white-space: nowrap; font-weight: 700; }
.glossary td.en { white-space: nowrap; }
.glossary .pending { display: block; color: var(--hyp); font-size: .78rem; }
.glossary .avoid s { color: var(--ink-2); text-decoration-color: var(--unv); margin-right: .5rem; white-space: nowrap; display: inline-block; }
.diff td:first-child { color: var(--ink-2); width: 45%; }

.fig { margin: 1.25rem 0 2rem; }
.diagram { border: 1px solid var(--rule); padding: 1.25rem; overflow-x: auto; display: flex; justify-content: center; background: var(--paper); }
.diagram > .svg { flex: 1 1 auto; width: 100%; display: flex; justify-content: center; }
.diagram svg { height: auto; }
.mermaid-src { margin: 0; white-space: pre; font-size: .8rem; color: var(--ink-2); }
.diagram.is-drawn .mermaid-src { display: none; }
figcaption { display: flex; flex-wrap: wrap; gap: .2rem 1rem; font-size: .85rem; margin-top: .5rem; color: var(--ink); }
.fig-n { font-weight: 700; }
.fig-src { color: var(--ink-2); }
.fig-small .diagram { padding: .75rem; }
.compare { display: grid; grid-template-columns: 1fr 1fr; gap: 1.25rem; align-items: start; }
.compare .fig { margin: 1rem 0; }

details.more { margin: 1.5rem 0; border-top: 1px solid var(--rule); border-bottom: 1px solid var(--rule); }
details.more > summary { cursor: pointer; padding: .75rem 0; font-weight: 700; }
details.more[open] > summary { border-bottom: 1px dotted var(--rule); }

.uc { margin: 1.5rem 0 2.25rem; }
.uc-head .row { padding: 0 0 .5rem; border-bottom: 1px solid var(--ink); }
.uc-head .row-body { display: flex; flex-wrap: wrap; align-items: baseline; gap: .25rem .75rem; }
.uc-name { font-weight: 700; font-size: 1.1rem; }
.uc-actor { font-size: .85rem; border: 1px solid var(--ink-2); border-radius: 999px; padding: 0 .6rem; color: var(--ink-2); }
.uc-note { flex-basis: 100%; font-size: .9rem; color: var(--ink-2); }
.uc-pre { margin: .75rem 0; }
.k { display: inline-block; color: var(--ink-2); font-size: .85rem; margin-right: .75rem; }

/* 流れは 2 本のレーン。左が人、右がシステム */
.flow { display: grid; grid-template-columns: 1fr 1fr; column-gap: 0; margin: 1rem 0; position: relative; }
.flow::before { content: ""; position: absolute; top: 2.2rem; bottom: .5rem; left: 50%; border-left: 1px dashed var(--rule); }
.lane-head { font-size: .8rem; color: var(--ink-2); padding: 0 1rem .4rem; border-bottom: 1px solid var(--rule); }
.lane-sys { text-align: left; }
.step { display: grid; grid-template-columns: 1.8rem minmax(0, 1fr); gap: .5rem; padding: .6rem 1rem; margin-top: .5rem; position: relative; }
.step-actor { grid-column: 1; }
.step-sys { grid-column: 2; background: var(--rule-2); border-radius: 3px; }
.step-n { display: inline-grid; place-items: center; width: 1.6rem; height: 1.6rem; border-radius: 50%; border: 1px solid var(--ink); font-size: .8rem; font-variant-numeric: tabular-nums; background: var(--paper); }
.step-body { font-size: .95rem; line-height: 1.7; }
.step-body .tag { display: flex; font-size: .78rem; margin-top: .2rem; }
.step.c-hyp { box-shadow: inset 3px 0 0 var(--hyp); }
.step.c-unv { box-shadow: inset 3px 0 0 var(--unv); }
.uc-fail h4, .flow-title { color: var(--ink-2); font-weight: 400; font-size: .85rem; }
.flow-title { margin: 1rem 0 0; }

.ac { margin: 0 0 1.5rem; padding-bottom: 1rem; border-bottom: 1px solid var(--rule-2); }
.ac-head { padding-bottom: .25rem; }
.gwt { margin: 0; display: grid; grid-template-columns: 1fr; gap: .35rem; padding-right: calc(var(--mark-w) + 1.25rem); }
.gwt-row { display: grid; grid-template-columns: 5.5rem minmax(0, 1fr); gap: .75rem; }
.gwt dt { display: flex; flex-direction: column; line-height: 1.25; padding-top: .3rem; }
.gwt-k { font-weight: 700; font-size: .85rem; }
.gwt-jp { font-size: .75rem; color: var(--ink-2); }
.gwt dd { margin: 0; padding: .2rem 0 .2rem .9rem; border-left: 2px solid var(--rule); }
.gwt-row:last-child dd { border-left-color: var(--ink); }

.sub h3 { margin-top: 1.5rem; }

.open { margin: 1.5rem 0; padding: 1rem 1.25rem; border: 1px solid var(--rule); }
.open h3 { margin: 0; }
.open .row > .row-body, .open .row .rule-text { text-decoration: none; }
.open-sub { margin: .1rem 0 .5rem; font-size: .85rem; color: var(--ink-2); }
.open-before { border-color: var(--unv); border-width: 1px 1px 1px 4px; }
.open-before h3 { color: var(--unv); }
.open-assume { border-left: 4px solid var(--hyp); }
.open-assume h3 { color: var(--hyp); }

.sec-readme details > summary { cursor: pointer; list-style: none; }
.sec-readme details > summary::-webkit-details-marker { display: none; }
.sec-readme h2 { margin-bottom: .25rem; }
.sec-readme .hint { color: var(--ink-2); font-size: .85rem; }
.sec-readme details[open] .hint { display: none; }

.sec-review { margin-top: 2.5rem; }
.tally { margin: 0 0 1.75rem; }
.bar { display: flex; gap: 2px; height: 14px; max-width: 46rem; }
.bar-seg { min-width: 6px; }
.bar-seg:first-child { border-radius: 4px 0 0 4px; }
.bar-seg:last-child { border-radius: 0 4px 4px 0; }
.bar-seg.c-ok { background: var(--ok); }
.bar-seg.c-hyp { background: var(--hyp); }
.bar-seg.c-unv { background: var(--unv); }
.tally-legend { list-style: none; display: flex; flex-wrap: wrap; gap: .25rem 1.5rem; padding: 0; margin: .6rem 0 .25rem; font-size: .9rem; }
.tally-legend li { display: flex; align-items: center; gap: .4rem; }
.tally-legend b { font-variant-numeric: tabular-nums; }
.sw { width: .75rem; height: .75rem; border-radius: 2px; display: inline-block; }
.tally-legend .c-ok .sw { background: var(--ok); }
.tally-legend .c-hyp .sw { background: var(--hyp); }
.tally-legend .c-unv .sw { background: var(--unv); }
.tally-note { font-size: .8rem; color: var(--ink-2); margin: 0; }
.digest { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0; border-top: 1px solid var(--ink); }
.dg { padding: .9rem 1.1rem 1rem 0; }
.dg + .dg { padding-left: 1.1rem; border-left: 1px solid var(--rule); }
.dg h3 { margin: 0 0 .5rem; font-size: .95rem; display: flex; justify-content: space-between; gap: .5rem; }
.dg .n { font-weight: 400; color: var(--ink-2); white-space: nowrap; }
.dg-before h3 { color: var(--unv); }
.dg-assume h3 { color: var(--hyp); }
.dg ul { list-style: none; margin: 0; padding: 0; font-size: .88rem; line-height: 1.6; }
.dg li { padding: .3rem 0; border-top: 1px solid var(--rule-2); }
.dg .ids { display: flex; flex-wrap: wrap; gap: .25rem .6rem; margin: 0 0 .25rem; font-weight: 700; }
.dg .note { font-size: .8rem; }
.digest-note { font-size: .8rem; color: var(--ink-2); margin: 1.5rem 0 .4rem; }
.preface { margin-top: 1.5rem; }
.ac-more { margin-top: .5rem; padding-right: calc(var(--mark-w) + 1.25rem); }
pre.code { background: var(--rule-2); padding: .75rem 1rem; overflow-x: auto; font-size: .85rem; line-height: 1.6; border-radius: 3px; }

.colophon { margin-top: 4rem; padding-top: 1.25rem; border-top: 1px solid var(--rule); font-size: .82rem; color: var(--ink-2); }
.colophon p { margin: .3rem 0; max-width: 48rem; }
.no-mermaid-note { display: none; color: var(--unv); }
html.no-mermaid .no-mermaid-note { display: block; }

@media (max-width: 1080px) {
  .desk { grid-template-columns: minmax(0, 1fr); padding: 0; gap: 0; }
  .toc { position: static; max-height: none; background: var(--paper); border-bottom: 1px solid var(--rule); padding: 1rem 1.25rem; }
  .toc ol { columns: 2; column-gap: 1rem; }
  .toc-title { cursor: pointer; margin: 0; }
  .toc-title::after { content: "を開く"; color: var(--ink-2); font-family: var(--sans); font-size: .85rem; margin-left: .25rem; }
  .toc-d[open] .toc-title::after { content: "を閉じる"; }
  .toc-d[open] ol { margin-top: .5rem; }
  .toc-tools { margin-top: .75rem; padding-top: .75rem; }
  .sheet { border: 0; padding: 2rem 1.25rem 2.5rem; }
}
@media (max-width: 720px) {
  :root { --mark-w: 100%; }
  body { font-size: 15.5px; }
  .toc ol { columns: 1; }
  .cover { grid-template-columns: 1fr; }
  .approval { min-width: 0; }
  .row { grid-template-columns: minmax(0, 1fr); gap: .1rem; }
  .row-mark { border-left: 0; padding-left: 0; min-height: 0; order: -1; }
  .row:not(.has-tag) .row-mark { display: none; }
  ul.list.d0 > li > .row > .row-mark { padding-left: 1.1rem; }
  ol.rules .row-mark { padding-left: 3.05rem; }
  .gwt { padding-right: 0; }
  .gwt-row { grid-template-columns: 1fr; gap: .1rem; }
  .gwt dt { flex-direction: row; gap: .5rem; align-items: baseline; }
  .digest { grid-template-columns: 1fr; }
  .dg + .dg { padding-left: 0; border-left: 0; border-top: 1px solid var(--rule); }
  .flow { grid-template-columns: 1fr; }
  .flow::before, .lane-head { display: none; }
  .step-actor, .step-sys { grid-column: 1; }
  .step-sys { margin-left: 1.5rem; }
  .compare { grid-template-columns: 1fr; }
  .scopes { grid-template-columns: 1fr; }
}
@media print {
  body { background: #fff; font-size: 10.5pt; }
  .desk { display: block; padding: 0; max-width: none; }
  .toc, .skip { display: none; }
  .sheet { border: 0; padding: 0; }
  details.more, .sec-readme details { display: block; }
  details > summary { list-style: none; }
  .fig, .uc, .ac, .open, ol.rules > li { break-inside: avoid; }
  .sec h2 { break-after: avoid; }
  body.focus-open .row { opacity: 1; }
  a.ref { text-decoration: none; }
}
`;

const CLIENT_JS = String.raw`
(function () {
  var toc = document.querySelector(".toc-d");
  if (toc && window.matchMedia("(max-width: 1080px)").matches) toc.open = false;
  if (toc) toc.addEventListener("toggle", function () { if (!toc.open && !window.matchMedia("(max-width: 1080px)").matches) toc.open = true; });
  if (toc) toc.addEventListener("click", function (e) { if (e.target.closest("a") && window.matchMedia("(max-width: 1080px)").matches) toc.open = false; });
  var t = document.getElementById("focus-toggle");
  if (t) t.addEventListener("change", function () { document.body.classList.toggle("focus-open", t.checked); });
  // 印刷するときは、閉じている部分も開いて出す
  window.addEventListener("beforeprint", function () {
    document.querySelectorAll("details").forEach(function (d) { if (!d.open) { d.dataset.printOpened = "1"; d.open = true; } });
  });
  window.addEventListener("afterprint", function () {
    document.querySelectorAll("details[data-print-opened]").forEach(function (d) { d.open = false; delete d.dataset.printOpened; });
  });
  var boxes = Array.prototype.slice.call(document.querySelectorAll("[data-mermaid]"));
  if (!boxes.length) return;
  if (!window.mermaid) { document.documentElement.classList.add("no-mermaid"); return; }
  var css = getComputedStyle(document.documentElement);
  var v = function (n) { return css.getPropertyValue(n).trim(); };
  window.mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    fontFamily: v("--sans"),
    themeVariables: {
      fontFamily: v("--sans"),
      fontSize: "14px",
      background: "#FFFFFF",
      primaryColor: "#FFFFFF",
      primaryBorderColor: v("--ink"),
      primaryTextColor: v("--ink"),
      secondaryColor: "#F3F5F5",
      tertiaryColor: "#F7F8F8",
      lineColor: v("--ink-2"),
      textColor: v("--ink"),
      clusterBkg: "#F7F8F8",
      clusterBorder: v("--rule"),
      noteBkgColor: "#FFF8D6",
      noteBorderColor: "#C9B458",
      edgeLabelBackground: "#FFFFFF"
    },
    flowchart: { htmlLabels: true, curve: "basis" }
  });
  var n = 0, failed = 0;
  (async function () {
    for (var i = 0; i < boxes.length; i++) {
      var box = boxes[i];
      var src = box.querySelector(".mermaid-src").textContent;
      try {
        var r = await window.mermaid.render("sudo-fig-" + (++n), src);
        var holder = document.createElement("div");
        holder.className = "svg";
        holder.innerHTML = r.svg;
        box.appendChild(holder);
        box.classList.add("is-drawn");
      } catch (e) {
        failed++;
        box.setAttribute("data-error", String(e && e.message || e));
      }
    }
    document.documentElement.setAttribute("data-figures", failed ? "partial" : "drawn");
  })();
})();
`;

// ---------- 実行 ----------

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (opts.help || !opts.spec) {
    console.log("使い方: node spec-html.mjs <spec.md> [--out <file>] [--inline-mermaid[=<path>]] [--check]");
    process.exit(opts.help ? 0 : 2);
  }
  const specPath = path.resolve(opts.spec);
  if (!existsSync(specPath)) { console.error(`spec.md が見つかりません: ${opts.spec}`); process.exit(2); }
  const out = path.resolve(opts.out || defaultOut(specPath));
  const root = findRoot(specPath);
  const specRel = path.relative(root, specPath).split(path.sep).join("/");
  const specText = readFileSync(specPath, "utf8");

  if (opts.check) {
    if (!existsSync(out)) { console.log(`古い: ${path.relative(process.cwd(), out)} がありません`); process.exit(1); }
    const html = readFileSync(out, "utf8");
    const got = (name) => (html.match(new RegExp(`<meta name="${name}" content="([0-9a-f]+)">`)) || [])[1];
    const fresh = build(specText, { root, specRel });
    const want = (name) => (fresh.match(new RegExp(`<meta name="${name}" content="([0-9a-f]+)">`)) || [])[1];
    const stale = [];
    if (got("sudo-spec-sha256") !== want("sudo-spec-sha256")) stale.push("spec.md");
    if (got("sudo-model-sha256") !== want("sudo-model-sha256")) stale.push("モデル（図）");
    if (stale.length) { console.log(`古い: ${stale.join(" と ")} が変わっています。作り直してください。`); process.exit(1); }
    // 中身もそのまま比べる。Mermaid の読み込み方（CDN か埋め込みか）だけは比べない
    const body = (h) => h.replace(/<!--sudo:mermaid-->[\s\S]*?<!--\/sudo:mermaid-->/, "").replace(/\r\n?/g, "\n");
    if (body(html) !== body(fresh)) {
      const gen = (h) => (h.match(/<meta name="generator" content="([^"]*)">/) || [])[1];
      console.log(gen(html) !== gen(fresh)
        ? "古い: HTML を作ったスクリプトの版が違います。作り直してください。"
        : "古い: HTML が spec.md から作ったものと違います（手で直された可能性があります）。作り直してください。");
      process.exit(1);
    }
    console.log("最新: HTML は spec.md とモデルに追いついています。");
    return;
  }

  let mermaidInline = null;
  if (opts.inline) {
    if (!existsSync(opts.inline)) { console.error(`Mermaid が見つかりません: ${opts.inline}`); process.exit(2); }
    mermaidInline = readFileSync(opts.inline, "utf8");
  }
  const html = build(specText, { root, specRel, mermaidInline });
  for (const w of WARNINGS) console.warn(`注意: ${w}`);
  writeFileSync(out, html);
  console.log(`書き出しました: ${path.relative(process.cwd(), out)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
