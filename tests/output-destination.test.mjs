import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const skill = new URL("../skills/sudo-modeling/", import.meta.url);

test("現状調査の前に既存の場所を確認し、新規なら 3 択を出して回答を待つ", () => {
  const flow = readFileSync(new URL("SKILL.md", skill), "utf8").split("## はじめる")[1].split("**現状を読む")[0];
  assert.match(flow, /既存の場所.*確認.*① `docs\/`.*② `\.github\/specs\/<JIRA ID>\/`.*③ 自由指定/);
  assert.match(flow, /回答を待ち.*セッション.*聞き直さない/);
});

test("README とスキルの 3 択でモデルと仕様の配置が一致する", () => {
  const rows = (file) => readFileSync(new URL(file, skill), "utf8").split(/\r?\n/).filter(line => /^\| [①②③]/.test(line));
  const layouts = rows("references/outputs.md");
  assert.equal(layouts.length, 3);
  assert.deepEqual(rows("../../README.md"), layouts);
});
