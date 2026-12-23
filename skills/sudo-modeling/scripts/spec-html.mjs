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

import { readFileSync, writeFileSync, existsSync, realpathSync, lstatSync, statSync, renameSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GENERATOR = "sudo-modeling spec-html 7";
const MERMAID_CDN = "https://cdn.jsdelivr.net/npm/@mermaid-js/tiny@12.4.1/dist/mermaid.tiny.js";
const MERMAID_SRI = "sha384-x9RSAz8mJeMvH9PLlc62l/dxoYhNFVxs+Mpv1tFWF6M0TfP4Os3TMf6OsdbUXe0x";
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
    else if (a === "--out") {
      opts.out = argv[++i];
      if (!opts.out?.trim() || opts.out.startsWith("-")) throw new Error("--out の後に出力先を指定してください。");
    }
    else if (a === "--inline-mermaid") opts.inline = BUNDLED_MERMAID;
    else if (a.startsWith("--inline-mermaid=")) {
      opts.inline = a.slice("--inline-mermaid=".length);
      if (!opts.inline.trim()) throw new Error("--inline-mermaid= の後にファイルを指定してください。");
    }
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

// ルートで実行する。自由指定の途中に .github があっても起点を変えない。
function findRoot(specPath) {
  const abs = path.resolve(specPath);
  const cwd = process.cwd();
  // ルート外から従来の仕様を絶対パスで渡した場合も扱う。
  const parts = abs.split(path.sep);
  const i = parts.lastIndexOf(".github");
  if (!inside(cwd, abs) && i > 0 && parts[i + 1] === "specs") {
    const r = parts.slice(0, i).join(path.sep);
    return !r ? path.sep : /^[A-Za-z]:$/.test(r) ? r + path.sep : r;
  }
  let dir = path.dirname(abs);
  while (true) {
    if (dir === cwd || existsSync(path.join(dir, ".git"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.dirname(abs);
    dir = up;
  }
}

// サブフォルダから実行した場合も、入出力の許可範囲は変えずにモデルの起点だけを探す。
function findModelRoot(root, modelRel) {
  if (root !== process.cwd() || !modelRel || path.isAbsolute(modelRel)) return root;
  const local = path.resolve(root, modelRel);
  if (!inside(root, local) || existsSync(local)) return root;
  let dir = root;
  while (!existsSync(path.join(dir, ".git"))) {
    const up = path.dirname(dir);
    if (up === dir) return root;
    if (path.basename(dir) === ".github" && existsSync(path.resolve(up, modelRel))) return up;
    dir = up;
  }
  return existsSync(path.resolve(dir, modelRel)) ? dir : root;
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

const mermaidSri = (s) => "sha384-" + createHash("sha384").update(s).digest("base64");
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
const EMITTED_IDS = new Set();
function idAttr(id) {
  if (!id || EMITTED_IDS.has(id)) return "";
  EMITTED_IDS.add(id);
  return ` id="${id}"`;
}

const REF = /(?<![\w-])(?:R|UC|AC)\d+(?![\w-])/g;
const RULE_REF = /(?<![\w-])R\d+(?![\w-])/g;

function inline(s) {
  // `code` と、それ以外を分けてから処理する
  return String(s).split(/(`[^`]+`)/).map((part) => {
    if (/^`[^`]+`$/.test(part)) return `<code>${esc(part.slice(1, -1))}</code>`;
    let h = esc(part);
    h = h.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    h = h.replace(REF, (m) => (KNOWN_IDS.has(m) ? `<a class="ref" href="#${m}">${m}</a>` : m));
    return h;
  }).join("");
}

const CHECK = `<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

// 確度の表示。確認済みは目立たせず（チェックと根拠だけ）、仮置きと未確認だけを色の付いた札にする
function tagHtml(tag, asis, from = null) {
  if (from) return `<span class="tag c-from"><span class="tag-refs">（${inline(from)}）</span></span>`;
  if (tag && asis) return tagHtml(tag, false) + tagHtml(null, true);
  if (tag) {
    const L = LEVELS[tag.level];
    const refs = tag.refs ? `<span class="tag-refs">${inline(tag.refs)}</span>` : "";
    if (tag.level === "confirmed") return `<span class="tag c-ok">${CHECK}<span class="tag-label">${L.label}</span>${refs}</span>`;
    return `<span class="tag ${L.cls}"><span class="tag-label">${L.label}</span>${refs}</span>`;
  }
  if (asis) return `<span class="tag c-asis"><span class="tag-label">現状のまま</span></span>`;
  return "";
}

const isOpenTag = (tag) => tag && tag.level !== "confirmed";

function levelCls(tag) { return tag ? LEVELS[tag.level].cls : ""; }

// 確度の欄つきの 1 行。右の欄に確度を置く。
function row(body, tag, asis, { id = null, extraCls = "", from = null } = {}) {
  const t = tagHtml(tag, asis, from);
  return `<div class="row ${levelCls(tag)} ${t ? "has-tag" : ""} ${extraCls}"${idAttr(id)}${isOpenTag(tag) ? " data-open" : ""}><div class="row-body">${body}</div><div class="row-mark">${t}</div></div>`;
}

function codes(it) {
  return (it.codes || []).map((c) => `<pre class="code">${esc(c.text.replace(/\n$/, ""))}</pre>`).join("");
}

// 「ラベル: 内容」の項目の、内容の下に続く子の項目とコード
function under(x, depth = 1) {
  return x ? `${x.node.children.length ? genericList(x.node.children, depth) : ""}${codes(x.node)}` : "";
}

// 括弧とコードスパンはひとまとまりにし、その外側のコロンでだけ区切る。
const LABEL_PART = /(?:[^:：。、（(「『【\[`]|（[^（）]*）|\([^()]*\)|`[^`]+`)/;
const LIST_LABEL = new RegExp(`^(${LABEL_PART.source}{1,24})([:：])\\s+(.+)$`);
const SECTION_LABEL = new RegExp(`^(${LABEL_PART.source}{1,40})(：|:(?=\\s|$))\\s*(.*)$`);

function splitLabel(text, pattern = SECTION_LABEL) {
  const m = text.match(pattern);
  return m && { label: m[1], colon: m[2], rest: m[3] };
}

function genericList(items, depth = 0, anchors = true) {
  return `<ul class="list d${depth}">${items.map((it) => {
    const p = parseLine(it.text);
    const lm = !p.id && splitLabel(p.text, LIST_LABEL);
    const body = (p.id ? `<b class="rid">${p.id}</b> ${inline(p.text)}`
      : lm ? `<span class="lbl">${inline(lm.label + lm.colon)}</span>${inline(lm.rest)}` : inline(p.text)) + codes(it);
    const kids = it.children.length ? genericList(it.children, Math.min(depth + 1, 2), anchors) : "";
    const anchor = typeof anchors === "string" ? (p.id ? anchors + p.id : null)
      : anchors && p.id && /^(R|UC|AC)\d/.test(p.id) ? p.id : null;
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

function hasAnnotation(it) {
  const p = parseLine(it.text);
  return Boolean(p.id || p.tag || p.asis || p.from);
}

// 確度などの付いた行は専用のラベルに変換せず、汎用表示に残す。
function byLabel(items) {
  const map = new Map();
  for (const it of items) {
    const p = parseLine(it.text);
    if (p.id || p.tag || p.asis) continue;
    // 末尾の（R1）は本文に残して inline でリンクにする。
    const m = splitLabel(it.text);
    if (m && !map.has(m.label.trim())) map.set(m.label.trim(), { rest: m.rest, node: it });
  }
  return map;
}

// ---------- 図（モデルの Mermaid） ----------

function readModel(root, modelRel, inputs) {
  const out = { S: [], Sasis: [], U: [], D: [], Dasis: [], states: [], scenarios: [], files: [] };
  if (!modelRel) { WARNINGS.push("「もとのモデル」の行がないので、図は入れていません。"); return out; }
  const dir = path.resolve(root, modelRel);
  const realDir = inside(root, dir) && existsSync(dir) && realpathSync(dir);
  if (!inside(root, dir) || (realDir && !inside(realpathSync(root), realDir))) {
    WARNINGS.push(`「もとのモデル」（${modelRel}）がリポジトリの外を指しているので、図は入れていません。`);
    return out;
  }
  if (!realDir || !statSync(realDir).isDirectory()) {
    WARNINGS.push(`「もとのモデル」のフォルダ（${modelRel}）がないので、図は入れていません。リポジトリのルートで実行しているか確かめてください。`);
    return out;
  }
  const take = (file) => {
    const p = path.join(realDir, file);
    const real = existsSync(p) && realpathSync(p);
    if (!real || !inside(realDir, real) || !statSync(real).isFile()) {
      WARNINGS.push(`${file} がないかモデルのフォルダの外を指しているので、その図は入れていません。`);
      return null;
    }
    inputs.add(real);
    const text = readFileSync(real, "utf8");
    out.files.push({ name: path.relative(root, path.join(dir, file)).split(path.sep).join("/"), hash: sha(text.replace(/\r\n?/g, "\n")) });
    return text;
  };
  const mermaidBlocks = (text) => {
    // 見出しと、その下の Mermaid を順に拾う
    const res = [];
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    let h2 = "", h3 = "", inM = false, buf = [];
    for (const line of lines) {
      if (inM) {
        if (/^\s*```\s*$/.test(line)) { inM = false; res.push({ h2, h3, src: buf.join("\n") }); buf = []; }
        else buf.push(line);
        continue;
      }
      if (/^```mermaid\s*$/.test(line.trim())) { inM = true; continue; }
      let m;
      if ((m = line.match(/^## +(.+)$/))) { h2 = m[1].trim(); h3 = ""; continue; }
      if ((m = line.match(/^### +(.+)$/))) { h3 = m[1].trim(); continue; }
    }
    return res;
  };
  const model = take("model.md");
  if (model) {
    for (const b of mermaidBlocks(model)) {
      const fig = { title: b.h3 || b.h2, src: b.src };
      if (/^\s*stateDiagram/.test(b.src)) { out.states.push(fig); continue; }
      const kind = b.h2.match(/^(S-asis|D-asis|S|U|D)(?:\s|$)/)?.[1];
      if (kind) out[kind.replace("-", "")].push(fig);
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

function figures(list, caption, modelRel) {
  return list.map((f, i) => figure(f, list.length === 1 ? caption : `${i + 1}. ${f.title}`, { modelRel })).join("\n");
}

// ---------- 章ごとの描き方 ----------

function renderPurpose(blocks) {
  const items = blocks.filter((b) => b.kind === "list").flatMap((b) => b.items);
  const map = byLabel(items);
  const purpose = map.get("目的");
  const inS = map.get("作るもの");
  const outS = map.get("作らないもの");
  if (!purpose && !inS && !outS) return genericBlocks(blocks);
  const used = new Set([purpose, inS, outS].filter(Boolean).map((x) => x.node));
  // 確度付きの目的も、汎用表示のまま範囲より前に置く。
  const annotatedPurpose = !purpose && items.find((it) => /^目的[:：]/.test(it.text));
  if (annotatedPurpose) used.add(annotatedPurpose);
  const restItems = items.filter((it) => !used.has(it));
  const scope = (x, cls, title) => x ? `<div class="scope ${cls}"><h3>${title}</h3>${x.rest ? `<p class="note">${inline(x.rest)}</p>` : ""}${x.node.children.length ? genericList(x.node.children) : ""}${codes(x.node)}</div>` : "";
  return `${purpose ? `<p class="purpose">${inline(purpose.rest)}</p>${under(purpose)}` : annotatedPurpose ? genericList([annotatedPurpose]) : ""}
<div class="scopes">${scope(inS, "scope-in", "作るもの")}${scope(outS, "scope-out", "作らないもの")}</div>
${restItems.length ? genericList(restItems) : ""}
${blocks.filter((b) => b.kind !== "list").map((b) => genericBlocks([b])).join("")}`;
}

function renderActors(blocks, model, modelRel) {
  return `${figures(model.S, "作る範囲と、使う人・つながる外部システム", modelRel)}
${genericBlocks(blocks)}`;
}

function renderGlossary(blocks) {
  const items = blocks.filter((b) => b.kind === "list").flatMap((b) => b.items);
  const rows = [];
  for (const it of items) {
    const p = parseLine(it.text);
    const m = p.text.match(/^([^（:：]+?)(?:（([^）]*)）)?[:：]\s*(.*)$/);
    if (!m || hasAnnotation(it) || it.codes || it.children.length) return genericBlocks(blocks);
    let [, term, en = "", desc] = m;
    let avoid = "";
    const am = desc.match(/^(.*?)\s*使わない言い方[:：]\s*(.*?)。?$/);
    if (am) { desc = am[1]; avoid = am[2]; }
    const enUndecided = /英語名は未確定/.test(en);
    en = en.replace(/[。、]?\s*英語名は未確定/, "").trim();
    rows.push(`<tr><th scope="row">${inline(term.trim())}</th><td class="en">${en ? inline(en) : ""}${enUndecided ? `<span class="pending">英語名は未確定</span>` : ""}</td><td>${inline(desc)}</td><td class="avoid">${avoid ? avoid.split(/、/).map((w) => `<s>${inline(w)}</s>`).join(" ") : ""}</td></tr>`);
  }
  return `<div class="table-wrap"><table class="glossary"><thead><tr><th scope="col">用語</th><th scope="col">英語名</th><th scope="col">意味</th><th scope="col">使わない言い方</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>
${blocks.filter((b) => b.kind !== "list").map((b) => genericBlocks([b])).join("")}`;
}

function renderConcepts(blocks, model, modelRel) {
  return `${figures(model.D, "概念と、そのあいだの関係", modelRel)}
${genericBlocks(blocks)}`;
}

function renderRules(blocks, coverage) {
  const out = [];
  for (const b of blocks) {
    if (b.kind !== "list") { out.push(genericBlocks([b])); continue; }
    out.push(`<ol class="rules">${b.items.map((it) => {
      const p = parseLine(it.text);
      const cov = p.id ? coverage.get(p.id) : null;
      const chips = (xs) => xs.map((x) => `<a class="chip" href="#${x}">${x}</a>`).join("");
      const covHtml = p.id ? `<span class="cov">${cov && cov.ac.size
        ? `<span class="cov-k">受入基準</span>${chips([...cov.ac])}`
        : `<span class="cov-none">受入基準なし</span>`}${cov && cov.uc.size ? `<span class="cov-k">場面</span>${chips([...cov.uc])}` : ""}</span>` : "";
      const body = `${p.id ? `<b class="rid">${p.id}</b>` : ""}<span class="rule-text">${inline(p.text)}</span>${covHtml}${codes(it)}`;
      return `<li>${row(body, p.tag, p.asis, { id: p.id, from: p.from })}${it.children.length ? genericList(it.children, 1) : ""}</li>`;
    }).join("")}</ol>`);
  }
  return out.join("\n");
}

function renderStates(blocks, model, modelRel) {
  const figs = model.states.map((f) => figure(f, f.title.replace(/^状態の移り変わり/, "状態の移り変わり"), { modelRel })).join("\n");
  return `${figs}\n${genericBlocks(blocks)}`;
}

// 「次に、」「〜について、」のような前置きの後ろの「システムが」。人の操作が続くものは拾わない。
function subjectAfterLead(sentence, actors) {
  const rest = sentence.replace(/^(?:(?:次に|続いて|つづいて|最後に)[、,]?\s*|(?:まず|さらに|また|そして|(?:夜間|深夜|早朝|毎[^、,。がは]*)に?)[、,]\s*)+/, "");
  const subject = rest.match(/^(?:.+(?:(?:について|に対して)は?|を受けて|に応じて|に基づいて|に従って|ために?)[、,]\s*)?(?:この)?システム[がは]/);
  if (!subject) return null;
  const body = rest.slice(subject[0].length);
  const person = `(?:${[...actors.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "[\\p{Script=Han}\\p{Script=Katakana}ー]*(?:者|員|担当)"].join("|")})`;
  // 「社員は、〜について、システムが正しいかを確認する」
  if (new RegExp(`^${person}[がは][、,]`, "u").test(rest)) return null;
  // 「システムが止まっていないかを利用者が確かめる」
  if (new RegExp(`を[、,]?\\s*${person}[がは]`, "u").test(body)) return null;
  // 「システムが表示した番号を控える」は、示されたものに対する人の操作
  if (/^[^、,。]*?(?:表示した|表示する|表示している|提示した|提示する|(?<![表提明指])示(?:した|す)|出した|送った|発行した)(?=[^、,。こ])/.test(body)) return null;
  return subject;
}

function isSystemStep(text, actors) {
  // 条件節の途中にも読点が入る。句点を越えて別の文の主語は拾わない。
  let sentence = text.split("。", 1)[0].replace(/^(?:たとえば|例えば)[、,]\s*/, "");
  // 条件節にも「システムが」があれば、最後の条件節に続く主語を優先する。
  let subject = sentence.match(/^(?:.+(?:ば|たら|なら|と|(?:とき|場合|時|際)に?は?|(?:あと|後)[でに]?)[、,]\s*)?(?:この)?システム[がは]/);
  if (!subject) {
    subject = subjectAfterLead(sentence, actors);
    if (!subject) return false;
    sentence = subject.input;
  }
  const body = sentence.slice(subject[0].length);
  // 表示内容を確認するのは人。確認者が明記される場合もある。
  if (/表示(?:され|し)(?:てい)?(?:る|た)(?:こと|の)を(?:[^、,。]+[がは])?(?:確認する|確かめる)/.test(body)) return false;

  const check = body.match(/(?:こと|の)を([^、,。]+?)[がは](?:確認する|確かめる)$/);
  if (check && (actors.includes(check[1]) || check[1] === "人")) return false;

  // 「システムが出した予約」などの後ろにある主節を見る。
  // 「未読フラグが付く」のような無生物の主語だけでは人側に移さない。
  if (subject[0].endsWith("が")) {
    const modifier = body.match(/^[^、,。]*?(?:出した|送った|する|した|している)(?=[^、,。])/);
    if (modifier) {
      const rest = body.slice(modifier[0].length);
      // 「社員が、…あと、システムが提示した申請を承認する」の主語は文頭にある。
      const lead = sentence.match(/^([^、,]+?)[がは][、,]/)?.[1];
      if (actors.some((name) => lead?.endsWith(name) || sentence.startsWith(name + "は"))) return false;
      // 「申請した社員が所属する部署」の「社員が」を拾わないよう、区切りの後だけを見る。
      for (const particle of rest.matchAll(/(?:を|から|に|で|は|て|たら)[、,]?\s*/g)) {
        let part = rest.slice(particle.index + particle[0].length);
        while (part) {
          if (actors.some((name) => part.startsWith(name + "が") || part.startsWith(name + "は"))) return false;
          // 「申請を、総務担当者が承認する」のように欄にない人が操作することもある。
          if (particle[0].startsWith("を") && /^[\p{Script=Han}\p{Script=Katakana}ー]*(?:者|員|担当)[がは]/u.test(part)) return false;
          // 「予約者か総務担当者が」のように並ぶ名前を順に見る。
          const prefix = part.match(/^[\p{Script=Han}\p{Script=Katakana}ー]+[かと]/u);
          if (!prefix) break;
          part = part.slice(prefix[0].length);
        }
      }
      // 主語を省いた確認などは、システムが示したものに対する操作に限る。
      if (/(?:出した|表示した|提示した|送った)$/.test(modifier[0])
        && /(?:を|[がは]\s*)(?:選ぶ|読む|確認する|確かめる)$/.test(rest)) return false;
    }
  }
  return true;
}

function renderUseCases(blocks, model, modelRel) {
  const out = [figures(model.U, "誰が、どの操作をするか", modelRel)];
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
      const pre = map.get("事前条件");
      const flow = map.get("基本の流れ");
      const fail = map.get("うまくいかない場合");
      const used = new Set([pre, flow, fail].filter(Boolean).map((x) => x.node));
      const others = it.children.filter((c) => !used.has(c));
      let flowHtml = "";
      if (flow) {
        const steps = flow.node.children;
        // 名前の途中で切りにくいよう、「か」「と」は漢字に挟まれた場合だけ区切る。
        const actors = actor.split(/[、,・/／]|(?<=\p{Script=Han})[かと](?=\p{Script=Han})/u).map((name) => name.trim()).filter(Boolean);
        flowHtml = `<h4 class="flow-title">基本の流れ</h4><div class="flow" role="list" aria-label="${esc(name)}の基本の流れ">
  <div class="lane-head lane-actor">${esc(actor || "人")}</div><div class="lane-head lane-sys">システム</div>
  ${steps.map((s, i) => {
    const sp = parseLine(s.text);
    const sys = isSystemStep(sp.text, actors);
    const n = s.ordered ?? i + 1;
    return `<div class="step ${sys ? "step-sys" : "step-actor"} ${levelCls(sp.tag)}" role="listitem"${isOpenTag(sp.tag) ? " data-open" : ""}><span class="step-n">${n}</span><div class="step-body">${sp.id ? `<b class="rid"${idAttr(sp.id)}>${sp.id}</b> ` : ""}${inline(sp.text)}${codes(s)}${tagHtml(sp.tag, sp.asis, sp.from)}${s.children.length ? genericList(s.children, 1) : ""}</div></div>`;
  }).join("\n  ")}
</div>${flow.rest ? `<p class="note">${inline(flow.rest)}</p>` : ""}${codes(flow.node)}`;
      }
      const ucCodes = codes(it);
      out.push(`<article class="uc ${levelCls(p.tag)}"${idAttr(p.id)}>
  <header class="uc-head">${row(`<b class="rid">${p.id}</b><span class="uc-name">${inline(name)}</span>${actor ? `<span class="uc-actor">${inline(actor)}</span>` : ""}${note ? `<span class="uc-note">${inline(note)}</span>` : ""}`, p.tag, p.asis, { from: p.from })}</header>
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
      const g = map.get("Given"), w = map.get("When"), t = map.get("Then");
      if (!p.id || !(g || w || t)) { out.push(genericList([it])); continue; }
      const part = (x, k, jp) => x ? `<div class="gwt-row"><dt><span class="gwt-k">${k}</span><span class="gwt-jp">${jp}</span></dt><dd>${inline(x.rest)}${under(x)}</dd></div>` : "";
      const usedAc = new Set([g, w, t].filter(Boolean).map((x) => x.node));
      const acOthers = it.children.filter((c) => !usedAc.has(c));
      out.push(`<article class="ac ${levelCls(p.tag)}"${idAttr(p.id)}${isOpenTag(p.tag) ? " data-open" : ""}>
  ${row(`<b class="rid">${p.id}</b>${p.text ? `<span>${inline(p.text)}</span>` : ""}`, p.tag, p.asis, { extraCls: "ac-head", from: p.from })}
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
  const diff = map.get("現状との違い");
  const out = [];
  for (const b of blocks) {
    if (b.kind !== "list") { out.push(genericBlocks([b])); continue; }
    for (const it of b.items) {
      if (diff && it === diff.node && !diff.rest && !it.codes && it.children.length) {
        const rows = it.children.map((c) => {
          const m = c.text.match(/^現状[:：]\s*(.*?)\s*この仕様[:：]\s*(.*)$/);
          if (!m || parseLine(c.text).tag || c.children.length || c.codes) return null;
          return `<tr><td>${inline(m[1])}</td><td>${inline(m[2])}</td></tr>`;
        });
        if (rows.every(Boolean)) {
          out.push(`<div class="sub"><h3>現状との違い</h3><div class="table-wrap"><table class="diff"><thead><tr><th scope="col">現状</th><th scope="col">この仕様</th></tr></thead><tbody>${rows.join("")}</tbody></table></div></div>`);
          continue;
        }
      }
      const m = !hasAnnotation(it) && splitLabel(it.text);
      if (m && it.children.length) out.push(`<div class="sub"><h3>${inline(m.label)}</h3>${m.rest ? `<p class="note">${inline(m.rest)}</p>` : ""}${genericList(it.children)}${codes(it)}</div>`);
      else out.push(genericList([it]));
    }
  }
  const asisFigs = [];
  for (const [before, after, title] of [[model.Sasis, model.S, "システム関連図"], [model.Dasis, model.D, "ドメインモデル図"]]) {
    const multiple = before.length > 1 || after.length > 1;
    const caption = (fig, i) => multiple ? `${title} ${i + 1}（${fig.title}）` : title;
    for (let i = 0; i < Math.min(before.length, after.length); i++) {
      asisFigs.push([figure(before[i], `現状の${caption(before[i], i)}`, { modelRel }),
        figure(after[i], `この仕様のあとの${caption(after[i], i)}`, { modelRel })]);
    }
  }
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
      if (hasAnnotation(it)) { out.push(genericList([it], 0, "o-")); continue; }
      const m = it.text.match(/^(.*?)(?:（(.*)）)?[:：]\s*$/);
      const title = m ? m[1] : it.text;
      const sub = m && m[2] ? m[2] : "";
      const kind = /実装の前/.test(title) ? "open-before" : /仮定のまま/.test(title) ? "open-assume" : "open-other";
      out.push(`<div class="open ${kind}"><h3>${inline(title)}</h3>${sub ? `<p class="open-sub">${inline(sub)}</p>` : ""}${it.children.length ? genericList(it.children, 0, "o-") : (m ? `<p class="note">なし</p>` : "")}${codes(it)}</div>`);
    }
  }
  return out.join("\n");
}

// ---------- 全体 ----------

const isOpenSection = (s) => s.num === "10" && /^未確定/.test(s.title);

function collectTags(sections) {
  const counts = { confirmed: 0, hypothesis: 0, unverified: 0 };
  const coverage = new Map();
  const cov = (id) => { if (!coverage.has(id)) coverage.set(id, { ac: new Set(), uc: new Set() }); return coverage.get(id); };
  const ids = new Set();
  const tagged = new Set();
  const walk = (items, sec) => {
    for (const it of items) {
      const p = parseLine(it.text);
      if (p.id && /^(R|UC|AC)\d/.test(p.id)) ids.add(p.id);
      // 「10. 未確定事項と仮定」は、ほかの章にある項目（R など）の再掲を数えない。そこにしかない項目（質問など）は数える
      if (isOpenTag(p.tag)) {
        sec.openN++;
        if (p.tag.level === "unverified") sec.unv = true;
      }
      if (p.tag && (!isOpenSection(sec) || !p.id || !tagged.has(p.id))) counts[p.tag.level]++;
      if (p.tag && p.id && !isOpenSection(sec)) tagged.add(p.id);
      if (p.id && /^AC/.test(p.id) && p.tag) for (const r of p.tag.refs.match(RULE_REF) || []) cov(r).ac.add(p.id);
      if (p.id && /^UC/.test(p.id)) {
        const refs = JSON.stringify(it).match(RULE_REF) || [];
        for (const r of refs) cov(r).uc.add(p.id);
      }
      walk(it.children, sec);
    }
  };
  // 10 章は最後に数える（ほかの章で確度の付いた ID を先に集めるため）
  const ordered = [...sections.filter((x) => !isOpenSection(x)), ...sections.filter(isOpenSection)];
  for (const s of ordered) {
    for (const b of s.blocks) if (b.kind === "list") walk(b.items, s);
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
  const legend = (k) => `<li class="${LEVELS[k].cls}"><span class="sw" aria-hidden="true"></span><span>${LEVELS[k].label}</span><b>${counts[k]}</b></li>`;
  return `<section class="pn-block" aria-label="確度の内訳">
  <h2 class="pn-h">確度の内訳<span class="n">${total} 行</span></h2>
  <div class="bar" role="img" aria-label="確認済み ${counts.confirmed} 件、仮置き ${counts.hypothesis} 件、未確認 ${counts.unverified} 件">${seg("confirmed")}${seg("hypothesis")}${seg("unverified")}</div>
  <ul class="legend">${legend("confirmed")}${legend("hypothesis")}${legend("unverified")}</ul>
  <p class="pn-note">確度の付いた行の数。「未確定事項と仮定」の章からは、ほかの章にない項目（質問など）だけを数えている。左の目次の数は章ごとに数えるので、この章にはほかの章と重なる行も入る。</p>
</section>`;
}

function reviewDigest(sections, coverage, ruleIds) {
  const open = sections.find(isOpenSection);
  const groups = [];
  if (open) {
    for (const b of open.blocks) {
      if (b.kind !== "list") continue;
      for (const it of b.items) {
        const title = it.text.replace(/（.*）/, "").replace(/[:：]\s*$/, "");
        const ids = it.children.map((c) => {
          const p = parseLine(c.text);
          return { head: p.id || "", text: p.text, tag: p.tag };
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
    const c = first.length > 64 ? first.slice(0, 62) + "…" : first;
    return c.length < t.length && !c.endsWith("…") ? c + "…" : c;
  };
  const href = (x) => (EMITTED_IDS.has(x.head) ? `#${x.head}` : x.head ? `#o-${x.head}` : `#${open?.anchor}`);
  const li = (x) => `<li><a class="pn-item ${levelCls(x.tag)}" href="${href(x)}">${x.head ? `<b class="rid">${esc(x.head)}</b>` : ""}<span>${inline(clip(x.text)).replace(/<a [^>]*>|<\/a>/g, "")}</span></a></li>`;
  const block = (g, cls, title) => `<section class="pn-block ${cls}">
  <h2 class="pn-h">${title}<span class="n">${g ? g.ids.length : 0} 件</span></h2>
  ${g && g.ids.length ? `<ol class="pn-list">${g.ids.map(li).join("")}</ol>` : `<p class="pn-note">なし</p>`}
</section>`;
  return `${block(before, "pn-before", "実装の前に確かめること")}
${block(assume, "pn-assume", "仮定のまま実装すること")}
<section class="pn-block pn-noac">
  <h2 class="pn-h">受入基準の根拠にないルール<span class="n">${noAc.length} 件</span></h2>
  ${noAc.length ? `<p class="chips">${noAc.map((r) => `<a class="chip" href="#${r}">${r}</a>`).join("")}</p><p class="pn-note">どの受入基準（AC）の根拠にも挙がっていない R。場面（UC）の流れでは使われていることがある。</p>` : `<p class="pn-note">なし。すべての R が、どれかの受入基準の根拠に挙がっている。</p>`}
</section>
<p class="pn-note pn-foot">上の 2 つは「${open ? `<a href="#${open.anchor}">${esc(open.title)}</a>` : "未確定事項と仮定"}」の各項目の、最初の文の抜粋です。</p>`;
}

export function build(specText, { root, specRel, specPath, mermaidInline = null, inputs = new Set() } = {}) {
  FIG_N = 0;
  WARNINGS.length = 0;
  EMITTED_IDS.clear();
  const doc = splitSections(specText);
  for (const s of doc.sections) {
    s.blocks = parseBlocks(s.lines);
    s.openN = 0;
    s.unv = false;
  }
  const head = headerFields(doc.header);
  const modelRel = head["もとのモデル"] || "";
  if (specPath) {
    root = findModelRoot(root, modelRel);
    specRel = path.relative(root, specPath).split(path.sep).join("/");
  }
  const model = readModel(root, modelRel, inputs);
  const { counts, coverage, ids } = collectTags(doc.sections);
  KNOWN_IDS = ids;
  const ruleSec = doc.sections.find((s) => s.num === "5" && /^ルールと制約/.test(s.title));
  const ruleIds = ruleSec ? [...new Set(ruleSec.blocks.flatMap((b) => b.kind === "list" ? b.items.map((i) => parseLine(i.text).id).filter(Boolean) : []))] : [];

  const titleFull = doc.title || "引き渡し仕様";
  const ci = titleFull.search(/[:：]/);
  const titleMain = ci >= 0 ? titleFull.slice(0, ci).trim() : titleFull;
  const titleSub = ci >= 0 ? titleFull.slice(ci + 1).trim() : "";
  const status = head["状態"] || "";
  const confirmed = /確定/.test(status) && !/下書き/.test(status);

  const sectionHtml = [];
  const toc = [];
  for (const s of doc.sections) {
    const base = s.num != null ? `s${s.num}` : `s-${sha(s.title).slice(0, 6)}`;
    let anchor = base;
    for (let i = 2; EMITTED_IDS.has(anchor); i++) anchor = base + "-" + i;
    EMITTED_IDS.add(anchor);
    s.anchor = anchor;
    const { blocks, openN, unv } = s;
    toc.push({ anchor, num: s.num, title: s.title, openN, unv });
    const t = s.title;
    let body;
    if (s.num === "0" && /読み方/.test(t)) {
      sectionHtml.push(`<section class="sec sec-readme" id="${anchor}"><details><summary><span class="sec-n">${s.num ?? ""}</span><span class="readme-t">${inline(t)}</span><span class="hint">実装する側への指示です。開くと読めます</span></summary>${genericBlocks(blocks)}</details></section>`);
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
    else if (isOpenSection(s)) body = renderOpen(blocks);
    else body = genericBlocks(blocks);
    sectionHtml.push(`<section class="sec" id="${anchor}"><h2><span class="sec-n">${s.num ?? ""}</span><span class="sec-t">${inline(t)}</span>${openN ? `<span class="sec-open${unv ? " is-unv" : ""}">判断待ち ${openN}</span>` : ""}</h2>\n${body}\n</section>`);
  }

  const specHash = sha(specText.replace(/\r\n?/g, "\n"));
  const modelHash = sha(model.files.map((f) => `${f.name}:${f.hash}`).join("\n"));
  const client = `\n${CLIENT_JS}\n`;
  const source = mermaidInline?.replace(/\r\n?/g, "\n");
  let notices = "";
  // リポジトリ内で指定した別の版に、同梱版の通知を付けない。
  if (source && mermaidSri(source) === MERMAID_SRI) {
    const skill = path.resolve(HERE, "..");
    const asset = path.join(skill, "assets/MERMAID-NOTICES");
    if (!existsSync(asset)) throw new Error(`Mermaid の通知が見つかりません。スキルの assets/MERMAID-NOTICES もコピーしてください: ${asset}`);
    const file = inputFile(skill, asset);
    inputs.add(file);
    const text = readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
    notices = `\n  <details class="mermaid-notices"><summary>Mermaid のライセンスと第三者通知</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(text)}</pre></details>`;
  }
  const embedded = source?.replace(/<\/script/gi, "<\\/script");
  const mermaidTag = "<!--sudo:mermaid-->" + (embedded
    ? `<script>${embedded}</script>`
    : `<script src="${MERMAID_CDN}" integrity="${MERMAID_SRI}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>`) + "<!--/sudo:mermaid-->";
  // script の内側を改行も含めて照合する。図の SVG と印刷用にページ内のスタイルは許す。
  const hash = (src) => `'sha256-${createHash("sha256").update(src).digest("base64")}'`;
  const csp = `default-src 'none'; script-src ${hash(client)} ${embedded ? hash(embedded) : `'${MERMAID_SRI}'`}; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;

  // 冒頭の 5 行のほかに、最初の章より前に書かれたもの
  const preface = parseBlocks(doc.header).map((b) => b.kind === "list"
    ? { ...b, items: b.items.filter((it) => !HEADER_KEYS.some((k) => new RegExp(`^${k}[:：]`).test(it.text))) } : b)
    .filter((b) => b.kind !== "list" || b.items.length);
  const meta = (k) => head[k] ? `<div><dt>${k}</dt><dd>${inline(head[k])}</dd></div>` : "";
  const statusPill = confirmed
    ? `<span class="status is-confirmed">${CHECK}${esc(status)}</span>`
    : `<span class="status is-draft">${esc(status || "状態の記載なし")}</span>`;

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=1280">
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
<header class="topbar">
  <p class="tb-title"><span class="tb-kind">${esc(titleSub || "引き渡し仕様")}</span>${esc(titleMain)}</p>
  ${statusPill}
  <div class="filter" role="radiogroup" aria-label="表示する行">
    <label><input type="radio" name="view" value="all" checked><span>すべて</span></label>
    <label><input type="radio" name="view" value="open"><span>判断待ちだけ</span></label>
  </div>
</header>
<div class="app">
<nav class="nav" aria-label="目次">
  <ol>
    ${toc.map((x) => `<li${x.openN ? " data-open-sec" : ""}><a href="#${x.anchor}"><span class="nav-n">${x.num ?? ""}</span><span class="nav-t">${esc(x.title)}</span>${x.openN ? `<span class="nav-badge ${x.unv ? "c-unv" : "c-hyp"}" title="判断待ち ${x.openN} 件">${x.openN}</span>` : ""}</a></li>`).join("\n    ")}
  </ol>
</nav>
<main id="main">
<div class="main-inner">
<header class="hero">
  <p class="kind">${esc(titleSub || "引き渡し仕様")}</p>
  <h1>${esc(titleMain)}</h1>
  <dl class="meta">
    <div><dt>状態</dt><dd>${statusPill}</dd></div>
    ${meta("承認")}${meta("版")}${meta("JIRA")}${meta("もとのモデル")}
  </dl>
  <p class="hero-guide">決まっていない行にだけ色が付いています。<span class="tag c-hyp"><span class="tag-label">仮置き</span></span>は人が確かめていない仮定、<span class="tag c-unv"><span class="tag-label">未確認</span></span>はまだ誰にも聞いていないことです。確認済みの行は、右端の ${CHECK} と根拠の ID だけを出しています。</p>
</header>
${preface.length ? `<div class="preface">${genericBlocks(preface)}</div>` : ""}

${sectionHtml.join("\n\n")}

<footer class="colophon">
  <p>このページは <code>${esc(specRel || "spec.md")}</code> から作った、レビュー用の表示です。実装する側が読むのは spec.md で、内容が食い違うときは spec.md が正しいものです。図は「もとのモデル」の Mermaid を描いたもので、spec.md にはありません。</p>
  <p>直すときは、このページではなくモデルと spec.md を直し、このページを作り直してください。spec.md の SHA-256: <code>${specHash.slice(0, 12)}</code></p>
  <p class="no-mermaid-note">図を描けませんでした。Mermaid を読み込めなかったため、図のもとの記述をそのまま表示しています。ネットワークにつながった状態で開くか、<code>--inline-mermaid</code> を付けて作り直してください。</p>${notices}
</footer>
</div>
</main>
<aside class="panel" id="review" aria-label="レビューで見るところ">
  ${summaryBar(counts)}
  ${reviewDigest(doc.sections, coverage, ruleIds)}
</aside>
</div>
${mermaidTag}
<script>${client}</script>
</body>
</html>
`;
}

// ---------- 見た目 ----------

const CSS = String.raw`
:root {
  --ink: #16202E;
  --ink-2: #5A6573;
  --ink-3: #9AA3AE;
  --line: #DCE1E7;
  --line-2: #EDF0F3;
  --paper: #FFFFFF;
  --side: #F6F7F9;
  --fig: #F7F8FA;
  --ok: #2E8259;
  --hyp: #2457A6;
  --hyp-bg: #EEF3FB;
  --unv: #C62A2F;
  --unv-bg: #FCEEEE;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Noto Sans CJK JP", "BIZ UDPGothic", "Yu Gothic UI", "Meiryo", sans-serif;
  --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
  --top: 56px;
}
* { box-sizing: border-box; }
html { scroll-padding-top: calc(var(--top) + 20px); }
@media (prefers-reduced-motion: no-preference) { html { scroll-behavior: smooth; } }
body { margin: 0; min-width: 1200px; background: var(--paper); color: var(--ink); font-family: var(--sans); font-size: 15.5px; line-height: 1.85; font-feature-settings: "palt" 0; }
a { color: inherit; }
:focus-visible { outline: 2px solid var(--hyp); outline-offset: 2px; border-radius: 4px; }
code { font-family: var(--mono); font-size: .86em; background: var(--line-2); padding: .1em .4em; border-radius: 4px; }
.skip { position: absolute; left: -999px; }
.skip:focus { left: 1rem; top: .5rem; background: var(--paper); padding: .4rem .9rem; z-index: 20; }
.ico { width: 1em; height: 1em; flex: none; }
.sr, .tag.c-ok .tag-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* 上の帯: 題名、状態、表示の切り替え */
.topbar { position: sticky; top: 0; z-index: 10; height: var(--top); display: flex; align-items: center; gap: 1.25rem; padding: 0 1.5rem; background: rgba(255, 255, 255, .94); backdrop-filter: saturate(1.4) blur(8px); border-bottom: 1px solid var(--line); }
.tb-title { margin: 0; font-weight: 700; font-size: .95rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tb-kind { font-weight: 400; color: var(--ink-2); margin-right: .75rem; }
.filter { margin-left: auto; display: inline-flex; padding: 3px; background: var(--side); border: 1px solid var(--line); border-radius: 8px; }
.filter label { position: relative; cursor: pointer; }
.filter input { position: absolute; opacity: 0; inset: 0; cursor: pointer; }
.filter span { display: block; padding: .2rem .9rem; font-size: .85rem; border-radius: 6px; color: var(--ink-2); }
.filter input:checked + span { background: var(--paper); color: var(--ink); font-weight: 700; box-shadow: 0 0 0 1px var(--line); }
.filter input:focus-visible + span { outline: 2px solid var(--hyp); outline-offset: 1px; }

.status { display: inline-flex; align-items: center; gap: .35rem; padding: .1rem .7rem; border-radius: 999px; font-size: .85rem; font-weight: 700; line-height: 1.6; white-space: nowrap; }
.status.is-confirmed { color: var(--ok); background: #E9F4EE; }
.status.is-draft { color: var(--ink); border: 1px dashed var(--ink-2); }

/* 3 列: 目次、本文、レビューの手がかり */
.app { display: grid; grid-template-columns: 15.5rem minmax(0, 1fr) 21rem; align-items: start; }
.nav, .panel { position: sticky; top: var(--top); height: calc(100vh - var(--top)); overflow-y: auto; background: var(--side); }
.nav { border-right: 1px solid var(--line); padding: 1.5rem .75rem; }
.panel { border-left: 1px solid var(--line); padding: 1.5rem 1.25rem 2rem; }

.nav ol { list-style: none; margin: 0; padding: 0; }
.nav a { display: grid; grid-template-columns: 1.75rem minmax(0, 1fr) auto; align-items: baseline; gap: .25rem; padding: .4rem .6rem; border-radius: 6px; text-decoration: none; color: var(--ink-2); font-size: .9rem; line-height: 1.5; }
.nav a:hover { background: var(--paper); color: var(--ink); }
.nav a.is-current { background: var(--paper); color: var(--ink); font-weight: 700; box-shadow: inset 3px 0 0 var(--ink); }
.nav-n { font-variant-numeric: tabular-nums; color: var(--ink-2); font-weight: 400; }
.nav-badge { min-width: 1.4rem; padding: 0 .4rem; border-radius: 999px; font-size: .75rem; font-weight: 700; text-align: center; color: #fff; }
.nav-badge.c-hyp { background: var(--hyp); }
.nav-badge.c-unv { background: var(--unv); }

main { min-width: 0; padding: 3.5rem 3.5rem 5rem; }
.main-inner { max-width: 52rem; margin: 0 auto; }

/* 表紙 */
.hero { padding-bottom: 2.25rem; border-bottom: 1px solid var(--line); }
.kind { margin: 0 0 .5rem; color: var(--ink-2); font-size: .95rem; }
h1 { margin: 0 0 1.5rem; font-size: 2.15rem; line-height: 1.35; font-weight: 800; letter-spacing: .01em; word-break: auto-phrase; text-wrap: balance; }
.meta { display: grid; grid-template-columns: repeat(auto-fill, minmax(12rem, max-content)); gap: .75rem 2.5rem; margin: 0; }
.meta div { display: flex; flex-direction: column; gap: .1rem; }
.meta dt { font-size: .8rem; color: var(--ink-2); }
.meta dd { margin: 0; font-size: .95rem; }
.hero-guide { margin: 1.75rem 0 0; max-width: 44rem; color: var(--ink-2); font-size: .92rem; line-height: 1.9; }
.hero-guide .tag { vertical-align: .05em; margin: 0 .15rem; }
.hero-guide .ico { color: var(--ok); vertical-align: -.15em; }

/* 章 */
.sec { padding-top: 3.25rem; }
.sec h2 { display: flex; align-items: center; gap: .85rem; margin: 0 0 1.5rem; font-size: 1.45rem; line-height: 1.4; font-weight: 800; }
.sec-n { display: inline-grid; place-items: center; min-width: 2rem; height: 2rem; padding: 0 .4rem; border-radius: 7px; background: var(--ink); color: #fff; font-size: .95rem; font-weight: 700; font-variant-numeric: tabular-nums; }
.sec-open { margin-left: auto; font-size: .8rem; font-weight: 700; color: var(--hyp); background: var(--hyp-bg); border-radius: 999px; padding: .1rem .7rem; }
.sec-open.is-unv { color: var(--unv); background: var(--unv-bg); }
.sec h3 { font-size: 1.05rem; font-weight: 700; margin: 2rem 0 .6rem; }
.sec h4 { font-size: .9rem; margin: 1.25rem 0 .5rem; color: var(--ink-2); font-weight: 700; }
.note { color: var(--ink-2); margin: .5rem 0; }
.purpose { font-size: 1.2rem; line-height: 1.9; margin: 0 0 2rem; max-width: 42rem; font-weight: 500; }

.sec-readme { padding-top: 2.5rem; }
.sec-readme details { border: 1px solid var(--line); border-radius: 10px; }
.sec-readme summary { display: flex; align-items: center; gap: .85rem; padding: .8rem 1rem; cursor: pointer; list-style: none; }
.sec-readme summary::-webkit-details-marker { display: none; }
.sec-readme .sec-n { background: var(--ink-2); }
.readme-t { font-weight: 700; }
.sec-readme .hint { margin-left: auto; color: var(--ink-2); font-size: .85rem; }
.sec-readme details[open] .hint { display: none; }
.sec-readme details > ul { padding: 0 1.25rem 1rem; }

/* 行。右端に確度 */
.row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 1.5rem; align-items: baseline; padding: .55rem .75rem; margin: 0 -.75rem; border-radius: 6px; }
.row-body { min-width: 0; }
.row-mark { text-align: right; white-space: nowrap; font-size: .8rem; }
.row.c-hyp { background: var(--hyp-bg); box-shadow: inset 3px 0 0 var(--hyp); }
.row.c-unv { background: var(--unv-bg); box-shadow: inset 3px 0 0 var(--unv); }

.tag { display: inline-flex; align-items: center; gap: .35rem; line-height: 1.5; }
.tag-refs { color: var(--ink-2); font-variant-numeric: tabular-nums; }
.tag.c-ok { color: var(--ok); }
.tag.c-ok .tag-refs { color: var(--ink-2); }
.tag.c-hyp, .tag.c-unv { padding: .05rem .6rem; border-radius: 999px; font-weight: 700; background: var(--paper); }
.tag.c-hyp { color: var(--hyp); border: 1.5px dashed var(--hyp); }
.tag.c-unv { color: var(--unv); border: 1.5px solid var(--unv); }
.tag.c-hyp .tag-refs, .tag.c-unv .tag-refs { font-weight: 400; color: inherit; }
.tag.c-unv .tag-label::before { content: "?"; display: inline-grid; place-items: center; width: 1.05rem; height: 1.05rem; margin-right: .3rem; border-radius: 50%; background: var(--unv); color: #fff; font-size: .7rem; vertical-align: .08em; }
.tag.c-asis, .tag.c-from { color: var(--ink-2); }
.rid { font-weight: 700; font-variant-numeric: tabular-nums; margin-right: .6rem; }
.lbl { font-weight: 700; margin-right: .5rem; }
a.ref { text-decoration: underline; text-decoration-color: var(--ink-3); text-underline-offset: .2em; }
a.ref:hover { text-decoration-color: var(--ink); }
.row:target, .uc:target, .ac:target { animation: flash 1.8s ease-out; }
@keyframes flash { 0%, 30% { background: #FFF2B8; } 100% { background: transparent; } }
@media (prefers-reduced-motion: reduce) { .row:target, .uc:target, .ac:target { animation: none; outline: 2px solid #E3C44A; } }

ul.list { list-style: none; margin: 0; padding: 0; }
ul.list.d0 > li > .row > .row-body { position: relative; padding-left: 1.1rem; }
ul.list.d0 > li > .row > .row-body::before { content: ""; position: absolute; left: .15rem; top: .8em; width: .4rem; height: .4rem; border-radius: 50%; background: var(--ink-3); }
ul.list.d1, ul.list.d2 { margin: 0 0 .25rem 1.1rem; padding-left: 1rem; border-left: 2px solid var(--line-2); }
ul.list.d1 .row, ul.list.d2 .row { padding-top: .3rem; padding-bottom: .3rem; font-size: .95rem; }

.chip { display: inline-block; padding: 0 .5rem; border: 1px solid var(--line); border-radius: 5px; background: var(--paper); font-size: .78rem; line-height: 1.6; font-weight: 700; font-variant-numeric: tabular-nums; text-decoration: none; color: var(--ink); }
.chip:hover { border-color: var(--ink); }
.chips { display: flex; flex-wrap: wrap; gap: .35rem; margin: .25rem 0 .5rem; }

/* 目的と範囲 */
.scopes { display: grid; grid-template-columns: 1fr 1fr; gap: 2.5rem; }
.scope h3 { margin: 0 0 .5rem; padding-top: .75rem; border-top: 3px solid var(--ink); font-size: 1rem; }
.scope-out h3 { border-top-color: var(--line); color: var(--ink-2); }
.scope-out .row-body { color: var(--ink-2); }

/* ルール */
ol.rules { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--line); }
ol.rules > li { border-bottom: 1px solid var(--line-2); }
ol.rules .row { padding-top: .9rem; padding-bottom: .9rem; }
ol.rules .row-body { display: grid; grid-template-columns: 3.4rem minmax(0, 1fr); }
ol.rules .rid { margin: 0; font-size: 1rem; }
.rule-text, ol.rules .row-body > pre.code { grid-column: 2; }
.cov { grid-column: 2; display: flex; flex-wrap: wrap; align-items: center; gap: .3rem; margin-top: .4rem; }
.cov-k { font-size: .78rem; color: var(--ink-2); margin-right: .1rem; }
.cov-k ~ .cov-k { margin-left: .9rem; }
.cov-none { font-size: .78rem; font-weight: 700; color: var(--ink-2); border: 1px dashed var(--ink-3); border-radius: 5px; padding: 0 .5rem; }

/* 表 */
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: .93rem; }
th, td { text-align: left; vertical-align: top; padding: .7rem 1rem .7rem 0; border-bottom: 1px solid var(--line-2); }
thead th { font-size: .8rem; font-weight: 700; color: var(--ink-2); border-bottom: 1px solid var(--ink); padding-top: 0; }
.glossary th[scope="row"] { white-space: nowrap; font-weight: 700; font-size: 1rem; }
.glossary td.en { white-space: nowrap; color: var(--ink-2); }
.glossary .pending { display: block; color: var(--hyp); font-size: .78rem; font-weight: 700; }
.glossary .avoid s { display: inline-block; margin: 0 .5rem .1rem 0; white-space: nowrap; color: var(--ink-2); text-decoration-color: var(--unv); text-decoration-thickness: 1.5px; }
.diff td:first-child { color: var(--ink-2); width: 45%; }
.diff td + td { font-weight: 500; }

/* 図 */
.fig { margin: 0 0 2.25rem; }
.diagram { display: flex; justify-content: center; overflow-x: auto; padding: 2rem; background: var(--fig); border: 1px solid var(--line-2); border-radius: 12px; }
.diagram > .svg { flex: 1 1 auto; display: flex; justify-content: center; }
.diagram svg { height: auto; }
.mermaid-src { margin: 0; white-space: pre; font-family: var(--mono); font-size: .8rem; color: var(--ink-2); }
.diagram.is-drawn .mermaid-src { display: none; }
figcaption { display: flex; flex-wrap: wrap; gap: .2rem 1rem; margin-top: .6rem; font-size: .85rem; }
.fig-n { font-weight: 700; }
.fig-src { color: var(--ink-2); }
.fig-small .diagram { padding: 1.25rem; }
.compare { display: grid; grid-template-columns: 1fr 1fr; gap: 1.25rem; align-items: start; }
.compare .fig { margin: 1rem 0; }
details.more { margin: 1.75rem 0; border: 1px solid var(--line); border-radius: 10px; padding: 0 1rem; }
details.more > summary { cursor: pointer; padding: .8rem 0; font-weight: 700; }
details.more[open] > summary { border-bottom: 1px solid var(--line-2); margin-bottom: 1rem; }

/* ユースケース: 人とシステムの 2 本のレーン */
.uc { margin: 0 0 3rem; }
.uc-head .row { padding-bottom: .75rem; border-bottom: 2px solid var(--ink); border-radius: 0; }
.uc-head .row.c-hyp, .uc-head .row.c-unv { border-radius: 6px 6px 0 0; }
.uc-head .row-body { display: flex; flex-wrap: wrap; align-items: baseline; gap: .3rem .75rem; }
.uc-head .rid { font-size: 1.05rem; margin: 0; }
.uc-name { font-weight: 800; font-size: 1.2rem; }
.uc-actor { font-size: .8rem; font-weight: 700; padding: 0 .6rem; border-radius: 999px; background: var(--line-2); }
.uc-note { flex-basis: 100%; font-size: .9rem; color: var(--ink-2); }
.uc-pre { margin: .9rem 0; }
.k { display: inline-block; margin-right: .75rem; font-size: .8rem; font-weight: 700; color: var(--ink-2); }
.flow-title { margin-top: 1.25rem; }
.flow { position: relative; display: grid; grid-template-columns: 1fr 1fr; column-gap: 1.5rem; row-gap: .6rem; margin: .5rem 0 1.25rem; }
.flow::before { content: ""; position: absolute; top: 2rem; bottom: 0; left: 50%; border-left: 1px dashed var(--ink-3); }
.lane-head { font-size: .8rem; font-weight: 700; color: var(--ink-2); padding-bottom: .35rem; border-bottom: 1px solid var(--line); }
.step { position: relative; display: grid; grid-template-columns: 1.6rem minmax(0, 1fr); gap: .65rem; padding: .75rem .9rem; border-radius: 10px; }
.step-actor { grid-column: 1; border: 1px solid var(--line); background: var(--paper); }
.step-sys { grid-column: 2; background: #EEF1F5; }
.step-n { display: inline-grid; place-items: center; width: 1.6rem; height: 1.6rem; border-radius: 50%; background: var(--ink); color: #fff; font-size: .78rem; font-weight: 700; font-variant-numeric: tabular-nums; }
.step-body { font-size: .95rem; line-height: 1.75; }
.step-body .tag { display: flex; margin-top: .3rem; font-size: .78rem; }
.step.c-hyp { box-shadow: inset 0 0 0 1.5px var(--hyp); }
.step.c-unv { box-shadow: inset 0 0 0 1.5px var(--unv); }
.uc-fail { margin-top: .5rem; }

/* 受入基準 */
.ac { padding: 1.25rem 0 1.5rem; border-top: 1px solid var(--line); }
.ac-head { padding-top: 0; padding-bottom: .5rem; }
.ac-head .rid { font-size: 1.05rem; }
.ac.c-hyp .ac-head, .ac.c-unv .ac-head { margin-bottom: .5rem; }
.gwt { display: grid; gap: .45rem; margin: 0; }
.gwt-row { display: grid; grid-template-columns: 5.25rem minmax(0, 1fr); align-items: stretch; }
.gwt dt { display: flex; flex-direction: column; justify-content: center; padding: .45rem .75rem; border-radius: 8px 0 0 8px; background: var(--line-2); line-height: 1.3; }
.gwt-k { font-size: .72rem; color: var(--ink-2); }
.gwt-jp { font-size: .9rem; font-weight: 700; }
.gwt dd { margin: 0; padding: .45rem .9rem; border: 1px solid var(--line-2); border-left: 0; border-radius: 0 8px 8px 0; }
.gwt-row:last-child dt { background: #DFE4EB; }
.gwt-row:last-child dd { border-color: #C9D0D8; font-weight: 500; }
.ac-more { margin-top: .5rem; }

/* 既存システム */
.sub h3 { margin-top: 1.75rem; }

/* 未確定事項 */
.open { margin: 0 0 1.5rem; padding: 1rem 1.25rem 1.1rem; border-radius: 10px; border: 1px solid var(--line); }
.open h3 { margin: 0; font-size: 1.05rem; }
.open-sub { margin: .1rem 0 .6rem; font-size: .85rem; color: var(--ink-2); }
.open-before { border-color: var(--unv); }
.open-before h3 { color: var(--unv); }
.open-assume { border-color: var(--hyp); border-style: dashed; }
.open-assume h3 { color: var(--hyp); }
.open .row.c-hyp, .open .row.c-unv { background: transparent; box-shadow: none; }

/* 右の列: レビューの手がかり */
.pn-block { margin-bottom: 1.75rem; }
.pn-h { display: flex; justify-content: space-between; align-items: baseline; margin: 0 0 .6rem; font-size: .9rem; font-weight: 800; }
.pn-h .n { font-size: .8rem; font-weight: 400; color: var(--ink-2); }
.pn-before .pn-h { color: var(--unv); }
.pn-assume .pn-h { color: var(--hyp); }
.bar { display: flex; gap: 2px; height: 10px; }
.bar-seg { min-width: 6px; }
.bar-seg:first-child { border-radius: 4px 0 0 4px; }
.bar-seg:last-child { border-radius: 0 4px 4px 0; }
.bar-seg.c-ok { background: var(--ok); }
.bar-seg.c-hyp { background: var(--hyp); }
.bar-seg.c-unv { background: var(--unv); }
.legend { list-style: none; margin: .7rem 0 0; padding: 0; font-size: .85rem; }
.legend li { display: grid; grid-template-columns: .75rem 1fr auto; align-items: center; gap: .5rem; padding: .15rem 0; }
.legend b { font-variant-numeric: tabular-nums; }
.sw { width: .75rem; height: .75rem; border-radius: 3px; }
.legend .c-ok .sw { background: var(--ok); }
.legend .c-hyp .sw { background: var(--hyp); }
.legend .c-unv .sw { background: var(--unv); }
.pn-note { margin: .5rem 0 0; font-size: .78rem; line-height: 1.65; color: var(--ink-2); }
.pn-foot { margin-top: -.5rem; }
.pn-list { list-style: none; margin: 0; padding: 0; display: grid; gap: .4rem; }
.pn-item { display: block; padding: .55rem .75rem; border-radius: 8px; background: var(--paper); border: 1px solid var(--line); text-decoration: none; font-size: .85rem; line-height: 1.6; }
.pn-item:hover { border-color: var(--ink); }
.pn-item.c-hyp { box-shadow: inset 3px 0 0 var(--hyp); }
.pn-item.c-unv { box-shadow: inset 3px 0 0 var(--unv); }
.pn-item .rid { margin-right: .4rem; }

/* 「判断待ちだけ」 */
body.only-open .sec:not(:has([data-open])), body.only-open .hero-guide,
body.only-open .fig, body.only-open details.more, body.only-open .table-wrap,
body.only-open ul.list li:not(:has([data-open])), body.only-open ol.rules > li:not(:has([data-open])),
body.only-open .uc:not(:has([data-open])), body.only-open .ac:not([data-open]):not(:has([data-open])),
body.only-open .step:not([data-open]):not(:has([data-open])), body.only-open .lane-head, body.only-open .flow::before,
body.only-open .scope:not(:has([data-open])), body.only-open .open:not(:has([data-open])), body.only-open .sub:not(:has([data-open])),
body.only-open .sec > .note, body.only-open .uc-pre:not(:has(+ ul.list.d1 [data-open])), body.only-open .uc-fail:not(:has([data-open])), body.only-open .flow-title { display: none; }
body.only-open .flow { grid-template-columns: 1fr; }
body.only-open .nav li:not([data-open-sec]) a { opacity: .4; pointer-events: none; }
body.only-open .step { grid-column: 1; }

pre.code { background: var(--fig); border: 1px solid var(--line-2); padding: .75rem 1rem; overflow-x: auto; font-family: var(--mono); font-size: .82rem; line-height: 1.6; border-radius: 8px; }
.preface { padding-top: 1.5rem; }
.colophon { margin-top: 5rem; padding-top: 1.25rem; border-top: 1px solid var(--line); font-size: .8rem; color: var(--ink-2); }
.colophon p { margin: .3rem 0; max-width: 46rem; }
.no-mermaid-note { display: none; color: var(--unv); }
html.no-mermaid .no-mermaid-note { display: block; }

@media print {
  body { min-width: 0; font-size: 10.5pt; }
  .topbar, .nav, .panel, .skip, .mermaid-notices { display: none; }
  .app { display: block; }
  main { padding: 0; }
  details.more, .sec-readme details { display: block; }
  .fig, .uc, .ac, .open, ol.rules > li, .step { break-inside: avoid; }
  .sec h2 { break-after: avoid; }
  a.ref, .chip { text-decoration: none; }
}
`;

const CLIENT_JS = String.raw`
(function () {
  // 表示の切り替え（すべて / 判断待ちだけ）
  document.querySelectorAll('.filter input[name="view"]').forEach(function (r) {
    r.addEventListener("change", function () { document.body.classList.toggle("only-open", r.value === "open" && r.checked); mark(); });
  });
  // いま読んでいる章を、左の目次で示す（上の帯のすぐ下を過ぎた、最後の章）
  var links = {};
  document.querySelectorAll(".nav a").forEach(function (a) { links[a.getAttribute("href").slice(1)] = a; });
  var secs = Array.prototype.slice.call(document.querySelectorAll("main .sec"));
  var ticking = false;
  function mark() {
    ticking = false;
    var cur = null;
    var atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
    secs.forEach(function (s) {
      if (s.offsetParent === null) return;
      var top = s.getBoundingClientRect().top;
      // 最下端まで来たら、画面に頭が見えている最後の章を「いま」とする（最後の章は上まで届かないため）
      if (cur === null || top < 140 || (atEnd && top < window.innerHeight)) cur = s.id;
    });
    Object.keys(links).forEach(function (k) {
      var on = k === cur;
      links[k].classList.toggle("is-current", on);
      if (on) links[k].setAttribute("aria-current", "location"); else links[k].removeAttribute("aria-current");
    });
  }
  window.addEventListener("scroll", function () { if (!ticking) { ticking = true; requestAnimationFrame(mark); } }, { passive: true });
  window.addEventListener("hashchange", mark);
  mark();
  // 印刷するときは、通知を除いて閉じている部分も開いて出す
  window.addEventListener("beforeprint", function () {
    document.querySelectorAll("details:not(.mermaid-notices)").forEach(function (d) { if (!d.open) { d.dataset.printOpened = "1"; d.open = true; } });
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
      fontSize: "15px",
      background: v("--fig"),
      primaryColor: "#FFFFFF",
      primaryBorderColor: v("--ink"),
      primaryTextColor: v("--ink"),
      secondaryColor: "#EEF1F5",
      tertiaryColor: "#FFFFFF",
      lineColor: v("--ink-2"),
      textColor: v("--ink"),
      clusterBkg: "#FFFFFF",
      clusterBorder: "#C3CAD3",
      noteBkgColor: "#FFF6D6",
      noteBorderColor: "#D8BE6A",
      noteTextColor: v("--ink"),
      edgeLabelBackground: v("--fig"),
      classText: v("--ink")
    },
    flowchart: { htmlLabels: true, curve: "basis", padding: 14, nodeSpacing: 48, rankSpacing: 56 },
    class: { padding: 10 },
    state: { padding: 10 }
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

function isBundledMermaid(file) {
  // リンク経由の別名も含め、パスの表記ではなく実体で比べる。
  if (!existsSync(BUNDLED_MERMAID)) return false;
  const candidate = statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!candidate) return false;
  const bundled = statSync(BUNDLED_MERMAID, { bigint: true });
  return candidate.dev === bundled.dev && candidate.ino === bundled.ino;
}

function inputFile(root, file) {
  const real = inside(root, file) && realpathSync(file);
  if (!real || !inside(realpathSync(root), real) || !statSync(real).isFile()) {
    throw new Error(`読める範囲のファイルを指定してください: ${file}`);
  }
  return real;
}

function outputFile(root, file) {
  const parent = inside(root, file) && existsSync(path.dirname(file)) && realpathSync(path.dirname(file));
  if (!parent || !inside(realpathSync(root), parent) || !statSync(parent).isDirectory()) {
    throw new Error(`出力先はリポジトリ内のフォルダにしてください: ${file}`);
  }
  const out = path.join(parent, path.basename(file));
  const st = lstatSync(out, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink > 1)) throw new Error(`リンクや通常ファイル以外には出力できません: ${out}`);
  return out;
}

// 検査後に出力先がリンクに変わっても、その先に書き込まない。
function writeHtml(out, html) {
  const temp = path.join(path.dirname(out), `.spec-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, html, { flag: "wx" });
    renameSync(temp, out);
  } catch (e) {
    if (e.code === "EEXIST" && e.syscall === "open") throw e;
    try { unlinkSync(temp); } catch { /* 書き出しのエラーを優先する */ }
    throw e;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.spec) {
    console.log("使い方: node spec-html.mjs <spec.md> [--out <file>] [--inline-mermaid[=<path>]] [--check]");
    process.exit(opts.help ? 0 : 2);
  }
  const specPath = path.resolve(opts.spec);
  if (!existsSync(specPath)) { console.error(`spec.md が見つかりません: ${opts.spec}`); process.exit(2); }
  const root = findRoot(specPath);
  const spec = inputFile(root, specPath);
  const inputs = new Set([spec]);
  const out = outputFile(root, path.resolve(opts.out || defaultOut(specPath)));
  const html = opts.check && existsSync(out) ? readFileSync(out, "utf8") : null;
  // 既存 HTML からは方式だけを判別する。埋め込むコードの入手先は引数か同梱版に限る。
  const inline = opts.inline || (html?.includes("<!--sudo:mermaid--><script>") && BUNDLED_MERMAID);
  let mermaidInline = null;
  if (inline) {
    const file = path.resolve(inline);
    if (!existsSync(file)) {
      if (!opts.inline) {
        console.log("古い: 埋め込み版の検証には同梱の Mermaid または --inline-mermaid=<path> が必要です。");
        process.exit(1);
      }
      throw new Error(`Mermaid が見つかりません: ${file}`);
    }
    const bundled = isBundledMermaid(file);
    const real = bundled ? inputFile(path.resolve(HERE, "../../.."), BUNDLED_MERMAID) : realpathSync(file);
    if (!statSync(real).isFile()) throw new Error(`Mermaid の通常ファイルを指定してください: ${file}`);
    inputs.add(real);
    const bytes = readFileSync(real);
    const external = !inside(root, file) || !inside(realpathSync(root), real);
    // 同梱・外部ともに、実際に埋め込む LF 正規化後の内容を照合する。
    try {
      mermaidInline = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n?/g, "\n");
    } catch {
      throw new Error(`Mermaid が正しい UTF-8 ではありません: ${file}`);
    }
    if (bundled || external) {
      const sri = mermaidSri(mermaidInline);
      if (sri !== MERMAID_SRI) throw new Error(`${bundled ? "同梱" : "リポジトリ外"}の Mermaid が指定の版（SHA-384）と一致しません。`);
    }
    if (!mermaidInline.trim()) throw new Error("Mermaid のファイルが空です。");
  }
  const fresh = build(readFileSync(spec, "utf8"), { root, specPath, mermaidInline, inputs });
  for (const w of WARNINGS) console.warn(`注意: ${w}`);
  if (existsSync(out)) {
    // 大小文字の異なるパスが同じ入力を指す場合も検出する。
    const target = statSync(out, { bigint: true });
    for (const input of inputs) {
      const source = statSync(input, { bigint: true });
      if (source.dev === target.dev && source.ino === target.ino) throw new Error(`入力ファイルには出力できません: ${out}`);
    }
  }

  if (opts.check) {
    if (html === null) { console.log(`古い: ${path.relative(process.cwd(), out)} がありません`); process.exit(1); }
    const got = (name) => (html.match(new RegExp(`<meta name="${name}" content="([0-9a-f]+)">`)) || [])[1];
    const want = (name) => (fresh.match(new RegExp(`<meta name="${name}" content="([0-9a-f]+)">`)) || [])[1];
    const stale = [];
    if (got("sudo-spec-sha256") !== want("sudo-spec-sha256")) stale.push("spec.md");
    if (got("sudo-model-sha256") !== want("sudo-model-sha256")) stale.push("モデル（図）");
    if (stale.length) { console.log(`古い: ${stale.join(" と ")} が変わっています。作り直してください。`); process.exit(1); }
    // 読み込みタグも埋め込みコードも含め、改行だけそろえて比べる。
    const body = (h) => h.replace(/\r\n?/g, "\n");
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

  writeHtml(out, fresh);
  console.log(`書き出しました: ${path.relative(process.cwd(), out)}`);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { main(); }
  catch (e) { console.error(e.message); process.exitCode = 2; }
}
