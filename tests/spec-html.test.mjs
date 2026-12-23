// レビュー用 HTML（skills/sudo-modeling/scripts/spec-html.mjs）のテスト。
// リポジトリのルートで `node --test tests/spec-html.test.mjs` で動かす。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, cpSync, mkdtempSync, appendFileSync, existsSync, mkdirSync, symlinkSync, linkSync, renameSync, rmSync, openSync, closeSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../skills/sudo-modeling/scripts/spec-html.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "skills/sudo-modeling/scripts/spec-html.mjs");
const VENDOR = path.join(ROOT, "extensions/sudo-board/public/vendor");
const NOTICES = path.join(ROOT, "skills/sudo-modeling/assets/MERMAID-NOTICES");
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

test("docs と自由指定でも、ルートからモデルを読み、仕様の隣に HTML を作る", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "spec-layout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, ".git"));
  for (const base of ["docs", "plans/.github/team"]) {
    const model = base + "/model/room-checkin";
    const spec = base + "/specs/ABC-123/spec.md";
    cpSync(path.join(EX, ".github/specs/NO-JIRA/model/room-checkin"), path.join(root, model), { recursive: true });
    mkdirSync(path.dirname(path.join(root, spec)), { recursive: true });
    writeFileSync(path.join(root, spec), specText.replace(".github/specs/NO-JIRA/model/room-checkin", model).replace("JIRA: NO-JIRA", "JIRA: ABC-123"));
    for (const args of [[], ["--check"]]) execFileSync(process.execPath, [SCRIPT, spec, ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const cwd = path.join(root, base);
    execFileSync(process.execPath, [SCRIPT, path.relative(base, spec), "--check"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const result = readFileSync(path.join(root, spec.replace(".md", ".html")), "utf8");
    assert.ok(result.includes(`name="sudo-spec-source" content="${spec}"`));
    assert.match(result, /stateDiagram-v2/);
  }
});

test(".git がなくても .github/specs からルートと同じ図入り HTML を作る", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "spec-subdir-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(EX, root, { recursive: true });
  const cwd = path.join(root, ".github/specs");
  execFileSync(process.execPath, [SCRIPT, path.relative(cwd, path.join(root, SPEC_REL))], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(readFileSync(path.join(root, SPEC_REL.replace(".md", ".html")), "utf8"), html);
});

test("--check は spec.md かモデルが変わると古いと言う", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spec-html-"));
  cpSync(EX, dir, { recursive: true });
  const spec = path.join(dir, SPEC_REL);
  const run = (...a) => { try { execFileSync(process.execPath, [SCRIPT, spec, ...a], { stdio: ["ignore", "pipe", "pipe"] }); return 0; } catch (e) { return e.status; } };
  assert.equal(run("--check"), existsSync(spec.replace(/\.md$/, ".html")) ? 0 : 1);
  assert.equal(run(), 0);
  assert.equal(run("--check"), 0);
  appendFileSync(path.join(dir, ".github/specs/NO-JIRA/model/room-checkin/model.md"), "\n");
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
  const system = [
    "その予約に続けて同じ予約者が同じ会議室を予約していれば、システムは続く予約にもチェックインを記録する。",
    "対象の備品の購入金額が20万円以上のとき、システムは、上長の承認を確かめたかを尋ねる。",
    "このシステムが記録する。",
    "たとえば、システムがメールを送る。",
    "次に、システムが、在庫を確かめる。",
    "次にシステムが在庫を確かめる。",
    "続いて、システムが確認画面を表示する。",
    "夜間に、システムが延滞を集計する。",
    "毎日 9 時に、システムが延滞を調べる。",
    "期限を過ぎた貸出について、システムが社員に知らせる。",
    "申請を受けて、システムが申請番号を付ける。",
    "例えば、システムがメールを送る。",
    "システムが予約のあることを確認する。",
    "システムが重複する予約のないことを確認する。",
    "システムが予約した時間を過ぎても予約者が来ない予約を解放する。",
    "システムが申請した社員が所属する部署の上長に知らせる。",
    "状態が「有効」の予約に、開始 15 分後までにチェックインが記録されなかったとき、システムはその予約の状態を「自動解放」にする。",
    "対象の備品の購入金額が20万円以上のときに、システムは上長の承認を確かめたかを尋ねる。",
    "予約がない場合には、システムは理由を表示する。",
    "チェックインが記録されたあと、システムはメールを送る。",
    "予約を解放した際、システムは通知する。",
    "20万円以上の時、システムは尋ねる。",
    "社員が画面を開いたあと、システムが予約を表示する。",
    "社員がボタンを押すと、システムは予約を記録する。",
    "社員が、画面を開いたあと、システムが予約を表示する。",
    "システムが作成した申請を、外部システムが記録する。",
    "開始 15 分後に、システムが予約を解放する。",
    "システムが送った通知を社員が開くと、システムが既読にする。",
    "システムが送った通知に未読フラグが付く。",
    "システムが表示した一覧に対象予約が表示される。",
    "システムが出した候補から最初の予約が選ばれる。",
  ];
  const actor = [
    "次に、システムが表示した番号を控える。",
    "通知を受けて、システムが示す画面を開く。",
    "まず、システムが停止していないかを利用者が確かめる。",
    "社員は、表示内容について、システムが正しいかを確認する。",
    "次に、社員がシステムにログインする。",
    "システムが作成した申請を、総務担当者が承認する。",
    "システムが提示した予約を、予約者と総務担当者が取り消す。",
    "システムが提示した申請は社員が承認する。",
    "システムが表示した内容を確かめて、社員が申請を送る。",
    "システムが送った通知が届いたら、社員が開く。",
    "システムが作成する申請を社員が承認する。",
    "システムが管理している予約を社員が取り消す。",
    "予約が 2 件あるとき、システムが出した予約から社員が 1 件を選ぶ。",
    "チェックインできない場合、システムが表示した理由を社員が読む。",
    "システムが表示した理由を社員が読む。",
    "システムは停止中と表示されていることを確認する。",
    "社員が、システムは停止中と表示されることを確認する。",
    "システムは停止中と表示されることを確認する。",
    "社員はシステムが表示した予約を選ぶ。",
    "社員は一覧を開いた後、システムが提示した予約を取り消す。",
    "社員が、画面を開いたあと、システムが出した予約を選ぶ。",
    "社員が、画面を開いたあと、システムが提示した申請を承認する。",
    "システムが停止中であることを社員が確認する。",
    "例えば、システムが停止中であることを社員が確認する。",
    "システムが停止しているのを社員が確かめる。",
    "たとえば、システムが停止中であることを社員が確認する。",
    "システムが画面に出した予約から社員が選ぶ。",
    "システムが提示した申請を社員が承認する。",
    "システムは停止中と表示されていることを社員が確認する。",
    "システムが停止中と表示していることを確認する。",
  ];
  const h = build(["## 7. ユースケース", "- UC1 予約（社員）", "  - 基本の流れ:",
    ...[...system, ...actor].map((s, i) => `    ${i + 1}. ${s}`)].join("\n"));
  assert.deepEqual([...h.matchAll(/class="step step-(\w+)/g)].map((m) => m[1]), [...system.map(() => "sys"), ...actor.map(() => "actor")]);
});

test("複数アクターの誰が主語でもシステムの手順と区別する", () => {
  for (const actors of ["社員、総務担当者", "社員, 総務担当者", "社員・総務担当者", "社員/総務担当者", "社員／総務担当者／", "社員か総務担当者", "社員と総務担当者"]) {
    const h = build(["## 7. ユースケース", `- UC4 予約を取り消す（${actors}）`, "  - 基本の流れ:",
      "    1. システムが提示した申請を社員が承認する。",
      "    2. システムが提示した予約を総務担当者が取り消す。",
      "    3. システムが送った通知に未読フラグが付く。",
      "    4. 予約者か総務担当者が、画面を開いたあと、システムが提示した予約を取り消す。",
      "    5. システムが提示した予約を、予約者か総務担当者が取り消す。",
      "    6. システムが送った通知は予約者と総務担当者が開く。",
    ].join("\n"));
    assert.deepEqual([...h.matchAll(/class="step step-(\w+)/g)].map((m) => m[1]), ["actor", "actor", "sys", "actor", "actor", "actor"], actors);
  }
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
    "## 7. ユースケース", "- UC1 [confirmed] ROOM-R1 と A_R1 と BR1 と R1-12 と R1-draft",
    "## 8. 受入基準", "- AC1 [confirmed ROOM-R1 R1-12]", "  - Then: ROOM-R1 と UC1-v2 と AC1-a",
  ].join("\n"));
  assert.doesNotMatch(h, /ROOM-<a|<\/a>-/);
  assert.match(h.split('id="R1"')[1].split("</li>")[0], /受入基準なし/);
  assert.doesNotMatch(h, /class="cov-k">場面/);
});

test("ルール直下のコードは本文と同じグリッドの第2列に置く", () => {
  const h = build("## 5. ルールと制約\n- R1 [confirmed] 定義\n  ```\n  規則のコード\n  ```");
  assert.match(h, /id="R1"><div class="row-body">.*<pre class="code">規則のコード<\/pre><\/div>/);
  assert.match(h, /ol\.rules \.row-body > pre\.code\s*\{\s*grid-column: 2;/);
});

test("9章では空白か行末の前の半角コロンだけで見出しを区切る", () => {
  const h = build([
    "## 9. 既存システムとの関係", "- 10:00 の定期実行", "  - 時刻",
    "- https://example.com", "  - URL", "- 現状:", "  - 項目", "- 変更: 注記", "  - 項目",
  ].join("\n"));
  assert.ok(h.includes("10:00 の定期実行"));
  assert.ok(h.includes("https://example.com"));
  assert.ok(h.includes("<h3>現状</h3>"));
  assert.ok(h.includes('<h3>変更</h3><p class="note">注記</p>'));
});

test("コードや括弧の中で箇条書きと9章の見出しを分割しない", () => {
  const h = build([
    "## 9. 既存システムとの関係", "- チェックイン（候補: CheckIn）の扱い", "  - 既存テーブルには列がない。",
    "- 用語(候補: 英語)：注記", "  - 補足", "- `{ ok: true }` を返す。", "  - `{ key: value }` を受け取る。",
  ].join("\n"));
  assert.ok(h.includes("チェックイン（候補: CheckIn）の扱い"));
  assert.ok(h.includes('<h3>用語(候補: 英語)</h3><p class="note">注記</p>'));
  assert.ok(h.includes("<code>{ ok: true }</code> を返す。"));
  assert.ok(h.includes("<code>{ key: value }</code> を受け取る。"));
});

test("根拠付きの事前条件と Given/When/Then は専用欄にリンクを残す", () => {
  const h = build([
    "## 5. ルールと制約", "- R1 定義", "- R2 定義",
    "## 7. ユースケース", "- UC1 予約（社員）", "  - 事前条件: 有効。（R2）", "    - 未定 [hypothesis A1]",
    "## 8. 受入基準", "- AC1 [confirmed UC1]", "  - Given: 予約。（R1）",
    "  - When: チェックイン。（R1）", "  - Then: 記録。（R2）",
  ].join("\n"));
  assert.match(h, /<p class="uc-pre">.*有効。（<a class="ref" href="#R2">R2<\/a>）<\/p><ul class="list d1">.*data-open/);
  assert.ok(h.includes("body.only-open .uc-pre:not(:has(+ ul.list.d1 [data-open]))"));
  const gwt = h.match(/<dl class="gwt">(.*?)<\/dl>/)[1];
  assert.deepEqual(gwt.match(/Given|When|Then|#R\d/g), ["Given", "#R1", "When", "#R1", "Then", "#R2"]);
});

test("目的の確度と範囲より前の表示位置を残す", () => {
  const h = build("## 1. 目的と範囲\n- 目的: 予約する [hypothesis A9]\n- 作るもの: 画面\n- 作らないもの: API");
  assert.match(h, /予約する[\s\S]*class="scopes"/);
  assert.ok(plain(h).includes("仮置きA9"));
  assert.doesNotMatch(h, /\[hypothesis/);
});

test("用語の確度、コード、子項目、現状のまま、根拠をそれぞれ残す", () => {
  const section = "## 3. 用語\n- 予約: 説明";
  assert.match(build(section), /<table class="glossary">/);
  for (const [suffix, expected] of [
    [" [unverified Q20]", "未確認Q20"], ["\n  ```\n  用語のコード\n  ```", "用語のコード"],
    ["\n  - 補足の文", "補足の文"], ["（現状のまま）", "説明現状のまま"], ["（R1）", "説明（R1）"],
  ]) {
    const h = build(section + suffix);
    assert.doesNotMatch(h, /<table class="glossary">|\[unverified/);
    assert.ok(plain(h).includes(expected), expected);
  }
});

test("現状との違いは本文だけでも、入れ子や確度やコード付きでも残る", () => {
  const section = "## 9. 既存システムとの関係\n- 現状との違い:";
  assert.ok(plain(build(section + " 直すものなし")).includes("直すものなし"));
  const diff = section + "\n  - 現状: 無 この仕様: 有";
  assert.match(build(diff), /<table class="diff">/);
  for (const [suffix, expected] of [
    [" [unverified Q8]", "未確認Q8"], ["\n    - 補足の文", "補足の文"],
    ["\n    ```\n    比較のコード\n    ```", "比較のコード"],
  ]) {
    const h = build(diff + suffix);
    assert.doesNotMatch(h, /<table class="diff">|\[unverified/);
    assert.ok(plain(h).includes(expected), expected);
  }
});

function fixture(t, script = SCRIPT) {
  const tmp = mkdtempSync(path.join(tmpdir(), "spec-html-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "repo");
  const spec = path.join(root, SPEC_REL);
  const out = spec.replace(/\.md$/, ".html");
  mkdirSync(path.dirname(spec), { recursive: true });
  writeFileSync(spec, "# 試験\n- もとのモデル: ..foo\n## 2. 人と外部システム\n## 4. 概念\n## 7. ユースケース");
  const run = (...args) => {
    const log = path.join(tmp, "stderr");
    const output = path.join(tmp, "stdout");
    const fd = openSync(log, "w");
    const outFd = openSync(output, "w");
    try {
      const result = spawnSync(process.execPath, [script, spec, ...args], { cwd: root, stdio: ["ignore", outFd, fd] });
      if (result.error) throw result.error;
      return { status: result.status, stdout: readFileSync(output, "utf8"), stderr: readFileSync(log, "utf8") };
    } finally { closeSync(outFd); closeSync(fd); }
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


test("9章の図は両側がそろう分だけ比較し、複数なら各タイトルを付ける", (t) => {
  const { root } = fixture(t);
  const dir = path.join(root, "..foo");
  mkdirSync(dir);
  const render = (after) => {
    const diagram = (title) => `### ${title}\n` + "```mermaid\nflowchart LR\nA\n```";
    writeFileSync(path.join(dir, "model.md"), ["## S-asis", ...["旧甲", "旧乙", "旧丙"].map(diagram),
      "## S", ...after.map(diagram)].join("\n"));
    return build("# 試験\n- もとのモデル: ..foo\n## 9. 既存システムとの関係", { root, specRel: SPEC_REL });
  };
  assert.doesNotMatch(render([]), /<div class="compare">|並べて見る/);
  const h = render(["新甲", "新乙"]);
  assert.equal(h.match(/<div class="compare">/g)?.length, 2);
  assert.deepEqual(h.match(/システム関連図 \d（..）/g), ["システム関連図 1（旧甲）", "システム関連図 1（新甲）", "システム関連図 2（旧乙）", "システム関連図 2（新乙）"]);
  assert.doesNotMatch(h, /旧丙/);
});

test("同梱 Mermaid の版と SHA-384 が CDN の URL と SRI に一致する", () => {
  const js = readFileSync(path.join(VENDOR, "mermaid.tiny.js"), "utf8").replace(/\r\n?/g, "\n");
  const version = js.match(/version:"(\d+\.\d+\.\d+)-tiny"/)[1];
  const sri = "sha384-" + createHash("sha384").update(js).digest("base64");
  const [, url, integrity] = html.match(/<script src="([^"]+)" integrity="([^"]+)"/);
  assert.equal(url, "https://cdn.jsdelivr.net/npm/@mermaid-js/tiny@" + version + "/dist/mermaid.tiny.js");
  assert.equal(integrity, sri);
  assert.ok(readFileSync(NOTICES, "utf8").includes("@mermaid-js/tiny " + version + ")"));
});

test("同梱 JS 末尾の帰属表示にある名前と版が通知の見出しにそろう", () => {
  const js = readFileSync(path.join(VENDOR, "mermaid.tiny.js"), "utf8");
  const footer = js.match(/\/\*! Bundled license information:([\s\S]*?)\*\//)[1];
  const notices = readFileSync(NOTICES, "utf8").replace(/\r\n?/g, "\n");
  const headings = [...notices.matchAll(/^(.+)\n-+$/gm)].map((m) => m[1]);
  // コメントが増えたら、通知と読み取り方を見直す。
  assert.deepEqual(footer.match(/^\S+:/gm), ["dompurify/dist/purify.es.mjs:", "lodash-es/lodash.js:"]);
  const entries = footer.match(/\(\*[\s\S]*?\*\)/g);
  assert.equal(entries.length, 3);
  const [purify, runtime, lodash] = entries;
  const names = [
    purify.match(/@license (\S+ \d+\.\d+\.\d+) \|/)[1],
    runtime.match(/\(\*! (\S+) -- Copyright/)[1],
    lodash.match(/@license\s+\* ([^<]+) </)[1] + " " + lodash.match(/lodash#(\S+)/)[1],
    lodash.match(/Based on (\S+ \S+) </)[1],
  ];
  for (const name of [...names, "js-yaml", "dayjs", "marked", "langium", "roughjs", "dagre-d3-es", "d3-sankey"]) assert.ok(headings.includes(name), name);
});

test("同梱版を埋め込むときだけ Mermaid 本体と第三者の通知を全文載せる", (t) => {
  const { run, out } = fixture(t);
  const notices = ["MERMAID-LICENSE", "MERMAID-THIRD_PARTY_NOTICES"]
    .map((name) => readFileSync(path.join(VENDOR, name), "utf8").replace(/\r\n?/g, "\n")).join("\n");
  assert.ok(readFileSync(NOTICES, "utf8").replace(/\r\n?/g, "\n") === notices);
  assert.match(notices, /Knut Sveidqvist[\s\S]*kepano[\s\S]*DOMPurify[\s\S]*Cure53[\s\S]*END OF TERMS AND CONDITIONS/);
  assert.doesNotMatch(html, /Knut Sveidqvist/);
  assert.equal(run("--inline-mermaid").status, 0);
  const embedded = readFileSync(out, "utf8");
  assert.match(embedded, /<details class="mermaid-notices"><summary>Mermaid/);
  assert.match(embedded, /@media print\s*\{[^@]*\.mermaid-notices \{ display: none; \}/);
  assert.match(embedded, /"beforeprint", function \(\) \{\s*document\.querySelectorAll\("details:not\(\.mermaid-notices\)"\)/);
  const escaped = notices.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  assert.ok(embedded.includes(escaped));
  writeFileSync(out, embedded.replace("Knut Sveidqvist", "変更"));
  assert.equal(run("--check").status, 1);
});

test("スキル単体での埋め込み検証と外部 Mermaid の SHA-384 照合", (t) => {
  const install = mkdtempSync(path.join(tmpdir(), "spec-skill-"));
  t.after(() => rmSync(install, { recursive: true, force: true }));
  const script = path.join(install, "skills/sudo-modeling/scripts/spec-html.mjs");
  cpSync(SCRIPT, script);
  const { tmp, out, run } = fixture(t, script);
  const file = path.join(tmp, "mermaid.tiny.js");
  const opt = "--inline-mermaid=" + file;
  for (const arg of [opt, "--inline-mermaid"]) {
    const missing = run(arg);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /Mermaid が見つかりません/);
    assert.doesNotMatch(missing.stderr, /ENOENT/);
  }
  const vendor = path.join(ROOT, "extensions/sudo-board/public/vendor/mermaid.tiny.js");
  const lf = readFileSync(vendor, "utf8").replace(/\r\n/g, "\n");
  writeFileSync(file, lf);
  const missing = run(opt);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /通知が見つかりません.*MERMAID-NOTICES/);
  assert.doesNotMatch(missing.stderr, /ENOENT/);
  cpSync(NOTICES, path.join(install, "skills/sudo-modeling/assets/MERMAID-NOTICES"));
  assert.equal(run(opt).status, 0);
  assert.equal(run("--check", opt).status, 0);
  const original = readFileSync(out, "utf8");
  assert.match(original, /Knut Sveidqvist/);
  writeFileSync(file, lf.replace(/\n/g, "\r\n"));
  assert.equal(run("--check", opt).status, 0);
  assert.equal(run(opt).status, 0);
  assert.ok(readFileSync(out, "utf8") === original);
  const auto = run("--check");
  assert.equal(auto.status, 1);
  assert.match(auto.stdout, /埋め込み版.*同梱.*--inline-mermaid=<path>/);
  assert.equal(auto.stderr, "");
  appendFileSync(file, "// 変更");
  const mismatch = run(opt);
  assert.equal(mismatch.status, 2);
  assert.match(mismatch.stderr, /SHA-384.*一致しません/);
  writeFileSync(file, Buffer.from([0xff]));
  const invalid = run(opt);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /UTF-8/);
  assert.ok(readFileSync(out, "utf8") === original);
});

test("リポジトリへのリンク経由でも改変された同梱版を拒否する", (t) => {
  const script = "skills/sudo-modeling/scripts/spec-html.mjs";
  const { tmp, root, run } = fixture(t, script);
  const vendor = "extensions/sudo-board/public/vendor/mermaid.tiny.js";
  cpSync(SCRIPT, path.join(root, script));
  mkdirSync(path.dirname(path.join(root, vendor)), { recursive: true });
  writeFileSync(path.join(root, vendor), "// 変更");
  const real = path.join(tmp, "real-repo");
  renameSync(root, real);
  symlinkSync(real, root, dirLink);
  const result = run("--inline-mermaid=" + path.join(root, vendor));
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /同梱.*SHA-384/);
});

test("同梱版は同じリポジトリ内でパスの大小文字が違っても照合する", (t) => {
  const script = "skills/sudo-modeling/scripts/spec-html.mjs";
  const { root, out, run } = fixture(t, script);
  cpSync(SCRIPT, path.join(root, script));
  const vendor = "extensions/sudo-board/public/vendor/mermaid.tiny.js";
  cpSync(NOTICES, path.join(root, "skills/sudo-modeling/assets/MERMAID-NOTICES"));
  const file = path.join(root, vendor);
  const alias = path.join(path.dirname(file), "MERMAID.TINY.JS");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, readFileSync(path.join(ROOT, vendor), "utf8").replace(/\r?\n/g, "\r\n"));
  // 大小文字を区別する環境でも同じファイルを指す別名で試す。
  if (!existsSync(alias)) {
    // 別ファイルならリポジトリ内の指定版として使える。
    writeFileSync(alias, "// 指定版");
    assert.equal(run("--inline-mermaid=" + alias).status, 0);
    assert.ok(readFileSync(out, "utf8").includes("// 指定版"));
    rmSync(alias);
    linkSync(file, alias);
  }
  const parent = path.join(path.dirname(root), "REPO");
  if (!existsSync(parent)) symlinkSync(root, parent, dirLink);
  assert.equal(run("--inline-mermaid=" + path.join(parent, vendor)).status, 0);
  const opt = "--inline-mermaid=" + alias;
  assert.equal(run(opt).status, 0);
  assert.equal(run("--check").status, 0);
  appendFileSync(file, "// 変更");
  const mismatch = run(opt);
  assert.equal(mismatch.status, 2);
  assert.match(mismatch.stderr, /同梱.*SHA-384/);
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
  assert.doesNotMatch(readFileSync(out, "utf8"), /Knut Sveidqvist/);
  appendFileSync(file, "// 更新");
  assert.equal(run("--check", opt).status, 1);
});

const dirLink = process.platform === "win32" ? "junction" : "dir";

function fileLink(t, source, dest) {
  try { symlinkSync(source, dest); }
  catch (e) {
    if (process.platform !== "win32" || e.code !== "EPERM" || process.env.GITHUB_ACTIONS) throw e;
    t.skip("ファイルのシンボリックリンクを作成する権限がありません");
    return false;
  }
  return true;
}

test("モデルの ..foo は読めるが、フォルダのリンクから外へは出ない", (t) => {
  const { tmp, root, out, run } = fixture(t);
  const dir = path.join(root, "..foo");
  const outside = path.join(tmp, "external");
  mkdirSync(outside);
  const model = (s) => `## S 図\n` + "```mermaid\nflowchart LR\n" + s + "\n```";
  writeFileSync(path.join(outside, "model.md"), model("外の図"));
  symlinkSync(outside, dir, dirLink);
  assert.match(run().stderr, /注意: .*外/);
  assert.doesNotMatch(readFileSync(out, "utf8"), /外の図/);
  rmSync(dir);
  mkdirSync(dir);
  writeFileSync(path.join(dir, "model.md"), model("内の図"));
  assert.equal(run().status, 0);
  assert.match(readFileSync(out, "utf8"), /内の図/);
});

test("モデルファイルのリンクから外へは出ない", (t) => {
  const { tmp, root, out, run } = fixture(t);
  const dir = path.join(root, "..foo");
  mkdirSync(dir);
  const model = (s) => "## S 図\n```mermaid\nflowchart LR\n" + s + "\n```";
  writeFileSync(path.join(tmp, "model.md"), model("外の図"));
  if (!fileLink(t, path.join(tmp, "model.md"), path.join(dir, "model.md"))) return;
  writeFileSync(path.join(tmp, "scenarios.md"), model("外の具体例").replace("S 図", "O-1"));
  if (!fileLink(t, path.join(tmp, "scenarios.md"), path.join(dir, "scenarios.md"))) return;
  const result = run();
  assert.match(result.stderr, /model\.md/);
  assert.match(result.stderr, /scenarios\.md/);
  assert.doesNotMatch(readFileSync(out, "utf8"), /外の図|外の具体例/);
});

test("外部ファイルへのリンクは出力先にも未検証の Mermaid にも使えない", (t) => {
  const { root, tmp, run } = fixture(t);
  const external = path.join(tmp, "other.js"), alias = path.join(root, "link");
  writeFileSync(external, "保持");
  if (!fileLink(t, external, alias)) return;
  assert.equal(run("--out", alias).status, 2);
  assert.match(run("--inline-mermaid=" + alias).stderr, /SHA-384/);
  assert.equal(readFileSync(external, "utf8"), "保持");
});

test("出力先は親の実体まで検査し、入力、リンク、存在しない親を拒む", (t) => {
  const { root, tmp, spec, run } = fixture(t);
  const dir = path.join(root, "..foo");
  mkdirSync(dir);
  const model = path.join(dir, "model.md"), sc = path.join(dir, "scenarios.md");
  const js = path.join(root, "mermaid.js");
  for (const p of [model, sc, js]) writeFileSync(p, "保持");
  const hard = path.join(root, "hard"), parent = path.join(root, "parent");
  linkSync(sc, hard);
  symlinkSync(tmp, parent, dirLink);
  const before = readFileSync(spec, "utf8");
  for (const file of [spec, model, sc, js, hard, path.join(parent, "out.html"), path.join(tmp, "out.html")]) {
    assert.equal(run("--out", file, "--inline-mermaid=" + js).status, 2, file);
  }
  assert.equal(readFileSync(spec, "utf8"), before);
  for (const p of [model, sc, js]) assert.equal(readFileSync(p, "utf8"), "保持");
  const upper = path.join(path.dirname(spec), path.basename(spec).toUpperCase());
  if (existsSync(upper)) assert.match(run("--out", upper).stderr, /入力ファイル/);
  const missing = run("--out", "nonexistent/out.html");
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /出力先.*フォルダ/);
  assert.doesNotMatch(missing.stderr, /ENOENT/);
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

test("値のない引数はエラーになる", (t) => {
  const { out, run } = fixture(t);
  for (const args of [["--out"], ["--out", "--check"], ["--out", "-x"], ["--inline-mermaid="]]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.ok(result.stderr.includes(args[0]));
  }
  assert.ok(!existsSync(out));
});

test("スクリプトのリンクからも生成できる", (t) => {
  const { tmp, spec, out } = fixture(t);
  const alias = path.join(tmp, "alias.mjs");
  if (!fileLink(t, SCRIPT, alias)) return;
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
