#!/usr/bin/env node
// キットの版数 5 か所が一致しているかを確かめる。
// 対象:
//   1. plugin.json (version)
//   2. .github/plugin/marketplace.json (metadata.version)
//   3. .github/plugin/marketplace.json (plugins[0].version)
//   4. extensions/sudo-board/package.json (version)
//   5. README.md の先頭見出し (vX.Y.Z)

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HEADING_VERSION_RE = /(?:^|[^A-Za-z0-9_.])v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=$|[^A-Za-z0-9_.-])/;

function readJson(relPath) {
  const text = readFileSync(path.join(ROOT, relPath), "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(text);
}

function readReadmeHeadingVersion() {
  const text = readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/^\uFEFF/, "");
  const heading = text.split(/\r?\n/).find((line) => /^#\s+/.test(line));
  if (!heading) return null;
  const match = heading.match(HEADING_VERSION_RE);
  return match ? match[1] : null;
}

function main() {
  const plugin = readJson("plugin.json");
  const marketplace = readJson(".github/plugin/marketplace.json");
  const boardPkg = readJson("extensions/sudo-board/package.json");
  const readmeVersion = readReadmeHeadingVersion();

  const entries = [
    { label: "plugin.json (version)", version: plugin.version },
    { label: ".github/plugin/marketplace.json (metadata.version)", version: marketplace.metadata?.version },
    { label: ".github/plugin/marketplace.json (plugins[0].version)", version: marketplace.plugins?.[0]?.version },
    { label: "extensions/sudo-board/package.json (version)", version: boardPkg.version },
    { label: "README.md (見出し vX.Y.Z)", version: readmeVersion },
  ];

  const invalid = entries.filter((e) => typeof e.version !== "string" || !SEMVER_RE.test(e.version));
  if (invalid.length > 0) {
    console.error("NG: 版数を正しく読み取れない箇所があります:");
    for (const e of entries) {
      console.error(`  - ${e.label}: ${e.version ?? "(未設定または抽出不可)"}`);
    }
    process.exit(1);
  }

  const unique = new Set(entries.map((e) => e.version));
  if (unique.size !== 1) {
    console.error("NG: 5 か所の版数が一致していません（すべて同じ版数にそろえてください）:");
    for (const e of entries) {
      console.error(`  - ${e.label}: ${e.version}`);
    }
    process.exit(1);
  }

  const [version] = unique;
  console.log(`OK: 5 か所の版数が一致しています (${version})`);
}

try {
  main();
} catch (error) {
  console.error(`NG: 版数チェック中にエラーが発生しました: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
