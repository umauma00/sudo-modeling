// レビュー用 HTML（skills/sudo-modeling/scripts/spec-html.mjs）のテスト。
// リポジトリのルートで `node --test tests/spec-html.test.mjs` で動かす。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, cpSync, mkdtempSync, appendFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../skills/sudo-modeling/scripts/spec-html.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "skills/sudo-modeling/scripts/spec-html.mjs");
const EX = path.join(ROOT, "examples/meeting-room-checkin/repo");
const SPEC_REL = ".github/specs/NO-JIRA/room-checkin.spec.md";
const specText = readFileSync(path.join(EX, SPEC_REL), "utf8");
const html = build(specText, { root: EX, specRel: SPEC_REL });

// タグを外し、空白をつぶした本文
const plain = (h) => h
  .replace(/<script[\s\S]*?<\/script>/g, "")
  .replace(/<style[\s\S]*?<\/style>/g, "")
  .replace(/<[^>]+>/g, "")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
  .replace(/\s+/g, "");

function checkBulletLines(md, body) {
  const missing = [];
  let checkedLines = 0;
  let checkedPieces = 0;
  for (const line of md.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:-|\d+\.)\s+(.*)$/);
    if (!m) continue;
    checkedLines += 1;
    // 確度タグ、ID、行末の参照、ラベルは表示の形が変わるので外して、文そのものを比べる
    let t = m[1]
      .replace(/^(?:R|UC|AC|Q|A|K)\d+\s+(?:\[(?:confirmed|hypothesis|unverified)[^\]]*\]\s*)?/, "")
      .replace(/\[(?:confirmed|hypothesis|unverified)[^\]]*\]\s*$/, "")
      .replace(/（現状のまま）\s*$/, "")
      .replace(/（R\d+(?:[、,]\s*R\d+)*）\s*$/, "")
      .replace(/`/g, "")
      .replace(/\s+/g, "");
    // 句点と、表の見出しになったラベル（基本の流れ: など）の区切りは、表示で落ちてよい
    for (const piece of t.replace(/。/g, "").split(/[:：]|使わない言い方|英語名は未確定|現状|この仕様|（|）|、/)) {
      if (piece.length >= 4) {
        checkedPieces += 1;
        if (!body.includes(piece)) missing.push(piece);
      }
    }
  }
  return { checkedLines, checkedPieces, missing };
}

test("spec.md の箇条書きの文は、すべて HTML に出ている", () => {
  const body = plain(html).replace(/。/g, "");
  const actual = checkBulletLines(specText, body);
  assert.ok(actual.checkedLines > 0, "箇条書きが 1 件も抽出されていません");
  assert.ok(actual.checkedPieces > 0, "検証対象の文が 1 件も抽出されていません");
  assert.deepEqual(actual.missing, []);

  // LF 環境でも CRLF 入力で空振りしないことを確かめる
  const crlf = checkBulletLines(specText.replace(/\r?\n/g, "\r\n"), body);
  assert.equal(crlf.checkedLines, actual.checkedLines);
  assert.equal(crlf.checkedPieces, actual.checkedPieces);
  assert.deepEqual(crlf.missing, []);
});

test("確度の行を数え、10 章はそこにしかない項目だけを数える", () => {
  const tally = html.match(/aria-label="確認済み (\d+) 件、仮置き (\d+) 件、未確認 (\d+) 件"/);
  assert.ok(tally);
  const [main, open] = specText.split("## 10.");
  assert.ok(open !== undefined, "10 章が見つかりません");
  const mainLines = main.split(/\r?\n/);
  const openLines = open.split(/\r?\n/);
  const tagged = (l, lv) =>
    new RegExp(`^\\s*(?:-|\\d+\\.)\\s+(?:R|UC|AC|Q|A|K)\\d+\\s+\\[${lv}[\\s\\]]`).test(l) ||
    new RegExp(`\\[${lv}(?:\\s[^\\]]*)?\\]\\s*$`).test(l);
  const idsElsewhere = new Set(mainLines.map((l) => (l.match(/^\s*-\s+((?:R|UC|AC)\d+)\s+\[/) || [])[1]).filter(Boolean));
  const count = (lv) =>
    mainLines.filter((l) => tagged(l, lv)).length +
    openLines.filter((l) => tagged(l, lv) && !idsElsewhere.has((l.match(/^\s*-\s+((?:R|UC|AC)\d+)\s/) || [])[1])).length;
  assert.equal(Number(tally[1]), count("confirmed"));
  assert.equal(Number(tally[2]), count("hypothesis"));
  assert.equal(Number(tally[3]), count("unverified"));
  assert.equal(Number(tally[3]), 1); // Q5
});

test("ルールごとに、根拠にした受入基準が出る", () => {
  const ruleRow = (id) => html.split(`id="${id}"`)[1].split("</li>")[0];
  assert.match(ruleRow("R2"), /受入基準.*href="#AC1".*href="#AC9"/);
  assert.match(ruleRow("R1"), /受入基準なし/);
  for (const id of ["R1", "R17", "UC1", "UC4", "AC1", "AC10"]) assert.ok(html.includes(`id="${id}"`), id);
});

test("モデルの図を持ってくる", () => {
  const figs = html.match(/data-mermaid/g) || [];
  // S, D, 状態, U, O×4, 現状との比較 4 枚
  assert.ok(figs.length >= 10, `図が ${figs.length} 枚`);
  assert.ok(html.includes("stateDiagram-v2"));
  assert.ok(html.includes(`integrity="sha384-`));
});

test("--check は spec.md かモデルが変わると古いと言う", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spec-html-"));
  cpSync(EX, dir, { recursive: true });
  const spec = path.join(dir, SPEC_REL);
  const run = (...a) => { try { execFileSync(process.execPath, [SCRIPT, spec, ...a], { stdio: "pipe" }); return 0; } catch (e) { return e.status; } };
  assert.equal(run("--check"), existsSync(spec.replace(/\.md$/, ".html")) ? 0 : 1);
  assert.equal(run(), 0);
  assert.equal(run("--check"), 0);
  appendFileSync(path.join(dir, "docs/model/room-checkin/model.md"), "\n");
  assert.equal(run("--check"), 1);
  assert.equal(run(), 0);
  appendFileSync(spec, "\n");
  assert.equal(run("--check"), 1);
  assert.equal(run(), 0);
  const out = spec.replace(/\.md$/, ".html");
  writeFileSync(out, readFileSync(out, "utf8").replace("目的と範囲", "目的と範囲（手で直した）"));
  assert.equal(run("--check"), 1);
});

test("ID は 1 か所にだけ付く", () => {
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  assert.deepEqual(dup, []);
});

test("決まった形から外れた書き方でも、文を落とさない", () => {
  const spec = [
    "# 題: 引き渡し仕様: 第2版",
    "",
    "- 状態: 下書き",
    "- もとのモデル: ../../outside/",
    "",
    "前書きの段落。",
    "",
    "## 1. 目的と範囲",
    "",
    "- 目的: 目的の文。",
    "  - 目的の補足の行。",
    "",
    "## 7. ユースケース",
    "",
    "- UC1 [confirmed K1] 何かをする（社員）",
    "  - 事前条件: なし。",
    "    - 事前条件の補足。",
    "  - 基本の流れ:",
    "    1. 社員が押す。",
    "    2. システムが記録する。（R1、R2）",
    "",
    "## 8. 受入基準",
    "",
    "- AC1 [hypothesis UC1, R1]",
    "  - Given: 前提の文。",
    "  - When: 操作の文。",
    "  - Then: 結果の文その一。",
    "  - Then: 結果の文その二。",
    "  - 備考: 備考の文。",
    "    ```",
    "    コードの行",
    "    ```",
    "",
    "## 12. 追加の章",
    "",
    "### 小見出し",
    "",
    "- 追加の章の文。",
  ].join("\n");
  const out = plain(build(spec, { root: path.join(tmpdir(), "no-such-repo"), specRel: "x/spec.md" }));
  for (const want of ["引き渡し仕様:第2版", "前書きの段落", "目的の補足の行", "事前条件の補足", "結果の文その一", "結果の文その二",
    "備考:備考の文", "コードの行", "小見出し", "追加の章の文", "（R1、R2）"]) {
    assert.ok(out.includes(want.replace(/\s+/g, "")), want);
  }
});

test("改行が CRLF でも、古いとは言わない", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spec-html-"));
  cpSync(EX, dir, { recursive: true });
  const spec = path.join(dir, SPEC_REL);
  const lf = readFileSync(spec, "utf8").replace(/\r\n?/g, "\n");
  writeFileSync(spec, lf);
  execFileSync(process.execPath, [SCRIPT, spec], { stdio: "pipe" });
  writeFileSync(spec, lf.replace(/\n/g, "\r\n"));
  execFileSync(process.execPath, [SCRIPT, spec, "--check"], { stdio: "pipe" });
});
