#!/usr/bin/env node
// 全テストとチェックを OS に依存せず順に実行する。
// Windows でも作例テストに TZ=Asia/Tokyo を渡せるよう、子プロセスの環境変数で指定する。
//
// 使い方:
//   node scripts/run-tests.mjs             # すべて実行
//   node scripts/run-tests.mjs <名前...>   # 指定した項目だけ実行

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BOARD_DIR = path.join(ROOT, "extensions", "sudo-board");
const EXAMPLE_DIR = path.join(ROOT, "examples", "meeting-room-checkin", "repo");
const BOARD_REGISTER_URL = pathToFileURL(path.join(BOARD_DIR, "test", "register-stub.mjs")).href;

const TASKS = [
  {
    name: "versions",
    label: "版数の一致チェック",
    args: [path.join(ROOT, "scripts", "check-versions.mjs")],
    cwd: ROOT,
  },
  {
    name: "spec-html-check",
    label: "作例 HTML の鮮度チェック (--check)",
    args: [
      path.join(ROOT, "skills", "sudo-modeling", "scripts", "spec-html.mjs"),
      path.join(EXAMPLE_DIR, ".github", "specs", "NO-JIRA", "room-checkin.spec.md"),
      "--check",
    ],
    cwd: ROOT,
  },
  {
    name: "spec-html",
    label: "spec-html のテスト",
    args: ["--test", "tests/spec-html.test.mjs"],
    cwd: ROOT,
  },
  {
    name: "example",
    label: "作例のテスト (TZ=Asia/Tokyo)",
    args: ["--test", "test/reservations.test.js"],
    cwd: EXAMPLE_DIR,
    env: { TZ: "Asia/Tokyo" },
  },
  {
    name: "board",
    label: "sudo-board のテスト",
    args: ["--import", BOARD_REGISTER_URL, "--test", "test/board.test.mjs"],
    cwd: BOARD_DIR,
  },
];

function buildEnv(extra) {
  if (!extra) return process.env;
  const env = { ...process.env };
  for (const [key, value] of Object.entries(extra)) {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === upper) delete env[existing];
    }
    env[key] = value;
  }
  return env;
}

const selectedNames = process.argv.slice(2);
const byName = new Map(TASKS.map((t) => [t.name, t]));
let queue = TASKS;

if (selectedNames.length > 0) {
  const unknown = selectedNames.filter((n) => !byName.has(n));
  if (unknown.length > 0) {
    console.error(`不明な項目です: ${unknown.join(", ")}`);
    console.error(`指定できる名前: ${TASKS.map((t) => t.name).join(", ")}`);
    process.exit(2);
  }
  queue = selectedNames.map((n) => byName.get(n));
}

for (let i = 0; i < queue.length; i += 1) {
  const task = queue[i];
  if (queue.length > 1) {
    console.log(`\n==> [${i + 1}/${queue.length}] ${task.label}`);
  }
  const result = spawnSync(process.execPath, task.args, {
    cwd: task.cwd,
    env: buildEnv(task.env),
    stdio: "inherit",
  });
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
