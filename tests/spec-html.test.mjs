// レビュー用 HTML（skills/sudo-modeling/scripts/spec-html.mjs）のテスト。
// リポジトリのルートで `node --test tests/spec-html.test.mjs` で動かす。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, cpSync, mkdtempSync, appendFileSync, existsSync, mkdirSync, symlinkSync, linkSync, rmSync, openSync, closeSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { execFileSync, spawnSync } from "node:child_process";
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
  const run = (...a) => { try { execFileSync(process.execPath, [SCRIPT, spec, ...a], { stdio: ["ignore", "pipe", "pipe"] }); return 0; } catch (e) { return e.status; } };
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
  execFileSync(process.execPath, [SCRIPT, spec], { stdio: ["ignore", "pipe", "pipe"] });
  writeFileSync(spec, lf.replace(/\n/g, "\r\n"));
  execFileSync(process.execPath, [SCRIPT, spec, "--check"], { stdio: ["ignore", "pipe", "pipe"] });
});

test("判断待ちの AC は目次も本文も 1 件。10 章の再掲は章別だけに入る", () => {
  const h = build([
    "## 8. 受入基準", "- AC1 [unverified Q1]", "  - Given: 前提", "  - Then: 結果",
    "## 10. 未確定事項と仮定", "- 実装の前に確かめること:", "  - AC1 [unverified Q1] 再掲",
  ].join("\n"));
  assert.equal(h.match(/title="判断待ち 1 件"/g)?.length, 2);
  assert.equal(h.match(/class="sec-open is-unv">判断待ち 1</g)?.length, 2);
  assert.match(h, /確認済み 0 件、仮置き 0 件、未確認 1 件/);
  assert.match(h, /<article class="ac c-unv" id="AC1" data-open>/);
});

test("条件節の直後のシステムは右、表示を確認する人の手順は左", () => {
  const steps = [
    "その予約に続けて同じ予約者が同じ会議室を予約していれば、システムは続く予約にもチェックインを記録する。",
    "対象の備品の購入金額が20万円以上のとき、システムは、上長の承認を確かめたかを尋ねる。",
    "このシステムが記録する。",
    "社員が、システムは停止中と表示されることを確認する。",
    "システムは停止中と表示されることを確認する。",
    "社員はシステムが表示した予約を選ぶ。",
  ];
  const h = build(["## 7. ユースケース", "- UC1 予約（社員）", "  - 基本の流れ:",
    ...steps.map((s, i) => `    ${i + 1}. ${s}`)].join("\n"));
  assert.deepEqual([...h.matchAll(/class="step step-(\w+)/g)].map((m) => m[1]), ["sys", "sys", "sys", "actor", "actor", "actor"]);
});

test("括弧内のコロンはラベルにしない", () => {
  const h = build("## 追加\n- チェックイン（候補: CheckIn）。\n- 用語(候補: 英語)\n- 名前: 予約");
  assert.ok(h.includes("チェックイン（候補: CheckIn）。"));
  assert.ok(h.includes("用語(候補: 英語)"));
  assert.match(h, /class="lbl">名前:/);
});

test("番号か見出しだけが 10 章と合う場合は再掲にせず、同じ ID は一度だけ付ける", () => {
  const h = build([
    "## 5. ルールと制約", "- R1 [confirmed] 本文",
    "## 10. 変更履歴", "- R1 [hypothesis] 変更",
    "## 11. 未確定の候補", "- R1 [unverified] 候補",
    "## 10. 未確定事項と仮定", "- 実装の前に確かめること:", "  - R1 [unverified] 再掲",
    "  - R1 [unverified] 再掲の続き",
  ].join("\n"));
  assert.match(h, /確認済み 1 件、仮置き 1 件、未確認 1 件/);
  const ids = [...h.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.match(h, /href="#s10-2">未確定事項と仮定/);
});

test("識別子の一部の R・UC・AC はリンクにもルールの根拠にも使わない", () => {
  const h = build([
    "## 5. ルールと制約", "- R1 [confirmed] ROOM-UC1 と ROOM-AC1",
    "## 7. ユースケース", "- UC1 [confirmed] ROOM-R1 と A_R1 と BR1",
    "## 8. 受入基準", "- AC1 [confirmed ROOM-R1]", "  - Then: ROOM-R1",
  ].join("\n"));
  assert.doesNotMatch(h, /ROOM-<a/);
  assert.match(h.split('id="R1"')[1].split("</li>")[0], /受入基準なし/);
  assert.doesNotMatch(h, /class="cov-k">場面/);
});

test("目的・用語・ルールの確度、根拠、コード、現状のままを残す", () => {
  const h = build([
    "## 1. 目的と範囲", "- 目的: 予約する [hypothesis A9]",
    "## 3. 用語", "- 予約: 説明 [unverified Q20]", "  ```", "  用語のコード", "  ```",
    "- 予約者: 社員（現状のまま）", "- 予約時刻: 朝（R1）",
    "## 5. ルールと制約", "- R1 [confirmed] 定義", "  ```", "  規則のコード", "  ```",
  ].join("\n"));
  assert.doesNotMatch(h, /\[(hypothesis|unverified)/);
  for (const s of ["仮置きA9", "未確認Q20", "用語のコード", "社員現状のまま", "朝（R1）", "規則のコード"]) assert.ok(plain(h).includes(s), s);
});

test("現状との違いは本文だけでも、入れ子や確度やコード付きでも残る", () => {
  const section = "## 9. 既存システムとの関係\n- 現状との違い:";
  assert.ok(plain(build(section + " 直すものなし")).includes("直すものなし"));
  const h = build([section, "  - 現状: 無 この仕様: 有 [unverified Q8]", "    - 補足の文",
    "    ```", "    比較のコード", "    ```"].join("\n"));
  assert.doesNotMatch(h, /\[unverified/);
  for (const s of ["未確認Q8", "補足の文", "比較のコード"]) assert.ok(plain(h).includes(s), s);
});

function fixture(t) {
  const tmp = mkdtempSync(path.join(tmpdir(), "spec-html-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "repo");
  const spec = path.join(root, SPEC_REL);
  const out = spec.replace(/\.md$/, ".html");
  mkdirSync(path.dirname(spec), { recursive: true });
  writeFileSync(spec, "# 試験\n- もとのモデル: ..foo\n## 2. 人と外部システム\n## 4. 概念\n## 7. ユースケース");
  const run = (...args) => {
    const log = path.join(tmp, "stderr");
    const fd = openSync(log, "w");
    try {
      const result = spawnSync(process.execPath, [SCRIPT, spec, ...args], { cwd: root, stdio: ["ignore", "ignore", fd] });
      if (result.error) throw result.error;
      return { status: result.status, stderr: readFileSync(log, "utf8") };
    } finally { closeSync(fd); }
  };
  return { tmp, root, spec, out, run };
}

test("S・D・U の直下と小見出しの図を章ごとにモデルの順で載せる", (t) => {
  const { root, spec, out, run } = fixture(t);
  const dir = path.join(root, "model");
  mkdirSync(dir);
  writeFileSync(spec, readFileSync(spec, "utf8").replace("..foo", "model"));
  const lines = ["S", "D", "U"].flatMap((k) => [
    `## ${k}`, "```mermaid", `flowchart LR\n${k}1`, "```",
    `### 追加の${k}`, "```mermaid", `sequenceDiagram\nparticipant ${k}2`, "```",
    "```mermaid", `flowchart LR\n${k}3`, "```",
  ]);
  writeFileSync(path.join(dir, "model.md"), lines.join("\n"));
  assert.equal(run().status, 0);
  const h = readFileSync(out, "utf8");
  for (const [num, k] of [[2, "S"], [4, "D"], [7, "U"]]) {
    const sec = h.split(`id="s${num}"`)[1].split("</section>")[0];
    assert.deepEqual(sec.match(/[SDU]\d/g), [k + "1", k + "2", k + "3"]);
    assert.ok(sec.includes("追加の" + k));
  }
});


test("--check は CDN の URL、SRI、属性と埋め込みコードの改変を検出し、警告も出す", (t) => {
  const { root, out, run } = fixture(t);
  assert.equal(run().status, 0);
  const cdn = readFileSync(out, "utf8");
  for (const part of ["cdn.jsdelivr.net", 'integrity="sha384-', 'crossorigin="anonymous"', 'referrerpolicy="no-referrer"']) {
    writeFileSync(out, cdn.replace(part, "変更"));
    assert.equal(run("--check").status, 1, part);
  }
  assert.equal(run("--inline-mermaid").status, 0);
  const check = run("--check");
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stderr, /注意: .*フォルダ/);
  const embedded = readFileSync(out, "utf8");
  writeFileSync(out, embedded.replace("<!--sudo:mermaid--><script>", "$&alert(1);"));
  assert.equal(run("--check").status, 1);
  const file = path.join(root, "mermaid.js");
  writeFileSync(file, "/* 指定版 */");
  const opt = "--inline-mermaid=" + file;
  assert.equal(run(opt).status, 0);
  assert.equal(run("--check", opt).status, 0);
  appendFileSync(file, "// 更新");
  assert.equal(run("--check", opt).status, 1);
});

test("モデルの ..foo は読めるが、フォルダとファイルのリンクから外へは出ない", (t) => {
  const { tmp, root, out, run } = fixture(t);
  const dir = path.join(root, "..foo");
  const outside = path.join(tmp, "external");
  mkdirSync(outside);
  const model = (s) => `## S 図\n` + "```mermaid\nflowchart LR\n" + s + "\n```";
  writeFileSync(path.join(outside, "model.md"), model("外の図"));
  symlinkSync(outside, dir, "dir");
  assert.match(run().stderr, /注意: .*外/);
  assert.doesNotMatch(readFileSync(out, "utf8"), /外の図/);
  rmSync(dir);
  mkdirSync(dir);
  symlinkSync(path.join(outside, "model.md"), path.join(dir, "model.md"));
  writeFileSync(path.join(outside, "scenarios.md"), model("外の具体例").replace("S 図", "O-1"));
  symlinkSync(path.join(outside, "scenarios.md"), path.join(dir, "scenarios.md"));
  const result = run();
  assert.match(result.stderr, /model\.md/);
  assert.match(result.stderr, /scenarios\.md/);
  assert.doesNotMatch(readFileSync(out, "utf8"), /外の図|外の具体例/);
  rmSync(path.join(dir, "model.md"));
  writeFileSync(path.join(dir, "model.md"), model("内の図"));
  assert.equal(run().status, 0);
  assert.match(readFileSync(out, "utf8"), /内の図/);
});

test("出力先は親の実体まで検査し、入力、リンク、範囲外の Mermaid を拒む", (t) => {
  const { root, tmp, spec, run } = fixture(t);
  const dir = path.join(root, "..foo");
  mkdirSync(dir);
  const model = path.join(dir, "model.md"), sc = path.join(dir, "scenarios.md");
  const js = path.join(root, "mermaid.js"), external = path.join(tmp, "other.js");
  for (const p of [model, sc, js, external]) writeFileSync(p, "保持");
  const alias = path.join(root, "link"), hard = path.join(root, "hard"), parent = path.join(root, "parent");
  symlinkSync(external, alias);
  linkSync(sc, hard);
  symlinkSync(tmp, parent, "dir");
  const before = readFileSync(spec, "utf8");
  for (const file of [spec, model, sc, js, alias, hard, path.join(parent, "out.html"), path.join(tmp, "out.html")]) {
    assert.equal(run("--out", file, "--inline-mermaid=" + js).status, 2, file);
  }
  assert.equal(readFileSync(spec, "utf8"), before);
  for (const p of [model, sc, js, external]) assert.equal(readFileSync(p, "utf8"), "保持");
  for (const p of [alias, external]) assert.equal(run("--inline-mermaid=" + p).status, 2);
  assert.equal(run("--out", "..foo/result.html").status, 0);
});

test("CSP は実際のスクリプトのハッシュを許可し、埋め込み時は CDN を許可しない", () => {
  for (const mermaidInline of [null, "/* </script> */\r\nwindow.mermaid = {};"]) {
    const h = build("# CSP", { mermaidInline });
    assert.match(h, /<meta name="referrer" content="no-referrer">/);
    const policy = h.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
    for (const key of ["default-src", "connect-src", "object-src", "base-uri", "form-action"]) assert.ok(policy.includes(key + " 'none'"));
    assert.ok(policy.includes("style-src 'unsafe-inline'"));
    const scripts = [...h.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, mermaidInline ? 2 : 1);
    const allowed = scripts.map((m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`);
    if (!mermaidInline) {
      assert.match(h, /<script src="https:\/\/cdn\.jsdelivr\.net\/[^"]+" integrity="sha384-[^"]+" crossorigin="anonymous" referrerpolicy="no-referrer">/);
      allowed.push(`'${h.match(/integrity="([^"]+)"/)[1]}'`);
    }
    assert.deepEqual(policy.match(/script-src ([^;]+)/)[1].split(" ").sort(), allowed.sort());
  }
});

test("値のない引数はエラーで、スクリプトのリンクからも生成できる", (t) => {
  const { tmp, spec, out, run } = fixture(t);
  for (const args of [["--out"], ["--out", "--check"], ["--out", "-x"], ["--inline-mermaid="]]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.ok(result.stderr.includes(args[0]));
  }
  assert.ok(!existsSync(out));
  const alias = path.join(tmp, "alias.mjs");
  symlinkSync(SCRIPT, alias);
  execFileSync(process.execPath, [alias, spec], { stdio: ["ignore", "pipe", "pipe"] });
  assert.ok(existsSync(out));
});

test("判断待ちだけに切り替えた直後、最初の可視章に目次の印が移る", () => {
  const client = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
  let change, filtered = false;
  const active = new Set();
  const secs = ["s1", "s2"].map((id, i) => ({
    id, get offsetParent() { return filtered && !i ? null : {}; },
    getBoundingClientRect: () => ({ top: 300 + i * 100 }),
  }));
  const links = secs.map(({ id }) => ({
    getAttribute: () => "#" + id, classList: { toggle() {} },
    setAttribute: () => active.add(id), removeAttribute: () => active.delete(id),
  }));
  const radio = { value: "open", checked: true, addEventListener: (_, fn) => { change = fn; } };
  const document = {
    body: { classList: { toggle: (_, on) => { filtered = on; } } }, documentElement: { scrollHeight: 3000 },
    querySelectorAll: (s) => ({ '.filter input[name="view"]': [radio], ".nav a": links, "main .sec": secs }[s] || []),
  };
  runInNewContext(client, { document, window: { addEventListener() {}, innerHeight: 800, scrollY: 0 } });
  assert.deepEqual([...active], ["s1"]);
  change();
  assert.deepEqual([...active], ["s2"]);
});
