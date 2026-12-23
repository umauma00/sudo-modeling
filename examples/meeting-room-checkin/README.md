# 作例: 会議室のチェックインと自動解放

スキルを、既存のコードがあるリポジトリに対して、はじめから引き渡しまで 1 回通した作例。何が出力されるかの見本と、スキルを直したときに同じ題材で通し直して比べるための題材を兼ねる。

**回答はすべて架空**: 人の役（「開発 岡田さん」）は Claude が演じた。人名、会議室、予約の番号も架空のもの。

出力先は②（`NO-JIRA`）の配置にそろえた。

| 置き場所 | 何か |
|---|---|
| `repo/` | 対象のリポジトリの代わり。社内の会議室予約ツール（Node.js）。作例のために作ったもので、動かすことは想定していない（テストだけは `npm test` で通る） |
| `repo/.github/specs/NO-JIRA/model/room-checkin/` | スキルが出力したモデル（as-is、図、具体例、用語集、決定ログ） |
| `repo/.github/specs/NO-JIRA/room-checkin.spec.md` | スキルが出力した、確定済みの引き渡し仕様 |
| `repo/.github/specs/NO-JIRA/room-checkin.spec.html` | 仕様から同梱のスクリプトで作った、レビュー用の HTML |
| `repo/.github/specs/NO-JIRA/room-checkin.testcases.md` | 仕様から作った受入テストケース（テストステップ・テストデータ・期待値） |
| `run-log.md` | ループごとの記録と、通しで見つけたスキルの穴（F1〜F10。F7 と F8 は使っている人からの指摘と要望。F9 と F10 は通しのあとの点検で見つけたもの） |

## 読む順番

1. `run-log.md` の要望と、ループ 0（現状を読む）
2. `repo/.github/specs/NO-JIRA/model/room-checkin/model.md`（S → U → D）と `scenarios.md`（O）
3. `repo/.github/specs/NO-JIRA/room-checkin.spec.md`
4. `repo/.github/specs/NO-JIRA/room-checkin.testcases.md`

## 通し直すとき

スキルを直したら、`repo/` を作業ディレクトリにして、同じ要望でもう一度通す。回答は `run-log.md` の「回答（架空）」に合わせる。出力を、ここにあるものと見比べる。
