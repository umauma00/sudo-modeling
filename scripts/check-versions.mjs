#!/usr/bin/env node
// キットの版数 5 か所が一致しているかを確かめる。
// 対象:
//   1. plugin.json (version)
//   2. .github/plugin/marketplace.json (metadata.version)
//   3. .github/plugin/marketplace.json (plugins のうち plugin.json の name と一致するエントリの version)
//   4. extensions/sudo-board/package.json (version)
//   5. README.md の先頭見出し (vX.Y.Z)

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// SemVer 2.0.0 公式正規表現（プレリリース・ビルドメタデータを含む）
const SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
// 見出し中の v<数字...> トークン全体を抽出し、ビルドメタデータや不正な後続文字を切り捨てずに検証する
const HEADING_VERSION_TOKEN_RE = /(?:^|([^A-Za-z0-9_.+-]))v(\d[^\s]*)/g;
const CLOSING_BRACKET = new Map([
  ["(", ")"],
  ["（", "）"],
  ["[", "]"],
  ["【", "】"],
  ["「", "」"],
  ["『", "』"],
]);

function readJson(relPath) {
  const text = readFileSync(path.join(ROOT, relPath), "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(text);
}

function readMarketplacePluginVersion(marketplace, pluginName) {
  const label = pluginName
    ? `.github/plugin/marketplace.json (plugins[name="${pluginName}"].version)`
    : ".github/plugin/marketplace.json (plugins[].version)";
  if (!pluginName) {
    return { label, version: null, error: "plugin.json の name が未設定または空文字列です" };
  }
  if (!Array.isArray(marketplace?.plugins)) {
    return { label, version: null, error: "plugins 配列が見つかりません" };
  }
  const matched = marketplace.plugins.filter(
    (entry) => entry !== null && typeof entry === "object" && entry.name === pluginName,
  );
  if (matched.length === 0) {
    return { label, version: null, error: `name="${pluginName}" に一致するエントリがありません` };
  }
  if (matched.length > 1) {
    const versions = matched
      .map((entry) => (typeof entry.version === "string" ? entry.version : "(未設定)"))
      .join(", ");
    return {
      label,
      version: null,
      error: `name="${pluginName}" に一致するエントリが ${matched.length} 件あります（1 件である必要があります: ${versions}）`,
    };
  }
  return { label, version: matched[0].version, error: null };
}

function readReadmeHeadingVersion() {
  const text = readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/^\uFEFF/, "");
  const heading = text.split(/\r?\n/).find((line) => /^#\s+/.test(line));
  if (!heading) {
    return { version: null, error: "先頭見出し (# ...) が見つかりません" };
  }
  const candidates = [];
  for (const match of heading.matchAll(HEADING_VERSION_TOKEN_RE)) {
    const open = match[1];
    let token = match[2];
    const close = open ? CLOSING_BRACKET.get(open) : undefined;
    if (close && token.endsWith(close)) {
      token = token.slice(0, -close.length);
    }
    candidates.push(token);
  }
  if (candidates.length === 0) {
    return { version: null, error: "見出しに vX.Y.Z 形式の版数が見つかりません" };
  }
  if (candidates.length > 1) {
    return {
      version: null,
      error: `見出しに版数候補が複数あります (${candidates.map((c) => `v${c}`).join(", ")})`,
    };
  }
  return { version: candidates[0], error: null };
}

function formatEntryValue(entry) {
  if (entry.error) {
    return entry.version != null ? `${entry.version} (${entry.error})` : `(${entry.error})`;
  }
  if (typeof entry.version !== "string") {
    return entry.version == null
      ? "(未設定)"
      : `${JSON.stringify(entry.version)} (文字列ではありません)`;
  }
  if (!SEMVER_RE.test(entry.version)) {
    return `${entry.version} (SemVer 形式ではありません)`;
  }
  return entry.version;
}

function main() {
  const plugin = readJson("plugin.json");
  const marketplace = readJson(".github/plugin/marketplace.json");
  const boardPkg = readJson("extensions/sudo-board/package.json");
  const pluginName =
    typeof plugin?.name === "string" && plugin.name.trim() !== "" ? plugin.name : null;
  const marketplacePlugin = readMarketplacePluginVersion(marketplace, pluginName);
  const readme = readReadmeHeadingVersion();

  const entries = [
    { label: "plugin.json (version)", version: plugin?.version, error: null },
    {
      label: ".github/plugin/marketplace.json (metadata.version)",
      version: marketplace?.metadata?.version,
      error: null,
    },
    marketplacePlugin,
    { label: "extensions/sudo-board/package.json (version)", version: boardPkg?.version, error: null },
    { label: "README.md (見出し vX.Y.Z)", version: readme.version, error: readme.error },
  ];

  const invalid = entries.filter(
    (e) => e.error || typeof e.version !== "string" || !SEMVER_RE.test(e.version),
  );
  if (invalid.length > 0) {
    console.error("NG: 版数を正しく読み取れない箇所があります:");
    for (const e of entries) {
      console.error(`  - ${e.label}: ${formatEntryValue(e)}`);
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
