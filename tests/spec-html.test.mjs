// レビュー用 HTML（skills/sudo-modeling/scripts/spec-html.mjs）のテスト。
// リポジトリのルートで `node --test tests/spec-html.test.mjs` で動かす。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, cpSync, mkdtempSync, appendFileSync, existsSync } from "node:fs";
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

test("spec.md の箇条書きの文は、すべて HTML に出ている", () => {
  const body = plain(html).replace(/。/g, "");
  const missing = [];
  for (const line of specText.split("\n")) {
    const m = line.match(/^\s*(?:-|\d+\.)\s+(.*)$/);
    if (!m) continue;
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
      if (piece.length >= 4 && !body.includes(piece)) missing.push(piece);
    }
  }
  assert.deepEqual(missing, []);
});

test("確度の行を数え、10 章は数えない", () => {
  const tally = html.match(/確度の内訳: 確認済み (\d+) 件、仮置き (\d+) 件、未確認 (\d+) 件/);
  assert.ok(tally);
  // 10 章（再掲）を除き、ID の直後か行末に付いたタグだけを数える
  const body = specText.split("## 10.")[0];
  const count = (lv) => body.split("\n").filter((l) =>
    new RegExp(`^\\s*(?:-|\\d+\\.)\\s+(?:R|UC|AC|Q|A|K)\\d+\\s+\\[${lv}[\\s\\]]`).test(l) ||
    new RegExp(`\\[${lv}(?:\\s[^\\]]*)?\\]\\s*$`).test(l)).length;
  assert.equal(Number(tally[1]), count("confirmed"));
  assert.equal(Number(tally[2]), count("hypothesis"));
  assert.equal(Number(tally[3]), count("unverified"));
});

test("ルールごとに、根拠にした受入基準が出る", () => {
  const ruleRow = (id) => html.split(`id="${id}"`)[1].split("</li>")[0];
  assert.match(ruleRow("R2"), /受入基準 .*href="#AC1".*href="#AC9"/);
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
});
