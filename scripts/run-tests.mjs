#!/usr/bin/env node
// 全テストとチェックを OS に依存せず順に実行する。
// Windows でも作例テストに TZ=Asia/Tokyo を渡せるよう、子プロセスの環境変数で指定する。
// 各テスト群は対象ディレクトリから *.test.js / *.test.mjs を動的に列挙して実行する。
//
// 使い方:
//   node scripts/run-tests.mjs             # すべて実行
//   node scripts/run-tests.mjs <名前...>   # 指定した項目だけ実行

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BOARD_DIR = path.join(ROOT, "extensions", "sudo-board");
const EXAMPLE_DIR = path.join(ROOT, "examples", "meeting-room-checkin", "repo");
const BOARD_REGISTER_URL = pathToFileURL(path.join(BOARD_DIR, "test", "register-stub.mjs")).href;
const TEST_FILE_RE = /^.+\.test\.m?js$/;
// node --test は引数（相対パス）を内部の glob 実装（minimatch ベース）でパターンとして再解釈する。
// glob で意味を持つ文字（* ? [ ] { } ( ) ! \、および先頭の #）を含むパスは
// 自分自身に一致せず実行対象から漏れるため、明示的にエラーにする。
const GLOB_SPECIAL_PATH_RE = /^#|[*?[\]{}()!\\]/;

function collectTestFiles(testDir, cwd) {
  const found = [];

  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      throw new Error(
        `テストディレクトリを読み取れません (${dir}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(fullPath);
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        // node --test に渡す相対パスは Windows でも glob 解釈と衝突しない POSIX 区切りにそろえる
        found.push(path.relative(cwd, fullPath).split(path.sep).join("/"));
      }
    }
  }

  walk(testDir);
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return found;
}

function resolveTaskArgs(task) {
  if (!task.testDir) return task.args;
  const files = collectTestFiles(task.testDir, task.cwd);
  if (files.length === 0) {
    throw new Error(
      `テストファイル (*.test.js / *.test.mjs) が 1 件も見つかりません: ${task.testDir}`,
    );
  }
  const invalidFiles = files.filter((file) => GLOB_SPECIAL_PATH_RE.test(file));
  if (invalidFiles.length > 0) {
    throw new Error(
      `テストファイルのパスに glob 特殊文字（* ? [ ] { } ( ) ! \\ や先頭の #）が含まれています。` +
        `node --test の glob 解釈で検査漏れになるため、ファイル名（またはディレクトリ名）を変更してください:\n` +
        invalidFiles.map((file) => `  - ${file}`).join("\n"),
    );
  }
  return [...task.testArgs, ...files];
}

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
    cwd: EXAMPLE_DIR,
  },
  {
    name: "spec-html",
    label: "spec-html のテスト",
    testDir: path.join(ROOT, "tests"),
    testArgs: ["--test"],
    cwd: ROOT,
  },
  {
    name: "example",
    label: "作例のテスト (TZ=Asia/Tokyo)",
    testDir: path.join(EXAMPLE_DIR, "test"),
    testArgs: ["--test"],
    cwd: EXAMPLE_DIR,
    env: { TZ: "Asia/Tokyo" },
  },
  {
    name: "board",
    label: "sudo-board のテスト",
    testDir: path.join(BOARD_DIR, "test"),
    testArgs: ["--import", BOARD_REGISTER_URL, "--test"],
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
  let args;
  try {
    args = resolveTaskArgs(task);
  } catch (error) {
    console.error(`NG: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const result = spawnSync(process.execPath, args, {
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
