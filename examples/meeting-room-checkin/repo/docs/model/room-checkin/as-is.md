# 現状（as-is）: 会議室のチェックインと自動解放

- 調査日: 2026-12-17
- 起点: リポジトリのルート
- 読んだ範囲: `README.md`、`package.json`、`db/migrations/`、`src/reservations/`、`src/notify/`、`src/legacy/`、`src/server.js`、`test/`（合わせて 12 ファイル）
- 読んでいない範囲: `src/rooms/` は一覧の取得だけなので、名前だけ見た。`config/default.json` は、つながり先の名前を知るためだけに見た（中身は書き写していない）

## いまの仕組み

社員が会議室を予約する社内ツールがある。社内 SSO のリバースプロキシを通ったリクエストだけが届き、ログインした社員のメールアドレスがヘッダーに入る。社員の一覧（マスタ）は、このツールにはない。

予約すると、予約した人にだけ、カレンダーの招待（.ics）をメールで送る。参加者の一覧は持っていない。

予約は `reservations` テーブルに 1 行ずつ記録される。状態は「有効（`active`）」と「取消（`cancelled`）」の 2 つだけで、会議室が実際に使われたかどうかを記録する仕組みはない。

## 現状のルール

- 同じ会議室で、時間が重なる有効な予約はできない。取り消された予約とは重なってもよい。根拠: `src/reservations/ReservationService.js` の `create`、リポジトリの `findActiveOverlapping`。テストあり。
- 1 回の予約は 3 時間まで。根拠: `src/reservations/rules.js` の `MAX_DURATION_MINUTES`。テストあり。
- 30 日先まで予約できる。根拠: `rules.js` の `MAX_DAYS_AHEAD`。テストなし。
- 予約できる時間帯は 8:00〜21:00、15 分単位。根拠: `rules.js` の `OPEN_HOUR`、`CLOSE_HOUR`、`SLOT_MINUTES`。テストなし。
- 予約を取り消せるのは、予約した人と、総務の担当者だけ。総務の担当者は、環境変数 `ADMIN_EMAILS` に並べたメールアドレスで見分けている。根拠: `ReservationService.js` の `cancel`、`src/server.js`。テストあり。
- 取り消すと、誰がいつ取り消したかを残し、予約した人に取消のメールを送る。根拠: `cancel`、`db/migrations/002_cancelled_by.sql`。
- 時刻で決まる処理（定期実行のジョブ）は、1 つもない。根拠: `src/` に定期実行の仕組みが見当たらない。

## 言葉の対応

- 予約: コードでは `Reservation`。テーブルは `reservations`。
- 予約した人: コードでは `organizerEmail`（`organizer_email`）。
- 会議室: コードでは `Room`。名前は「7F-A」のような形。
- 取消: コードでは状態 `cancelled`。
- チェックイン、空予約、解放: コードにない（`checkin`、`check_in`、`no_show`、`release`、`attend` で検索して見つからなかった）。

## 気づいたこと

- 営業時間の判定は `Date#getHours()` を使っていて、サーバーのタイムゾーンに依存する。テストは `TZ=Asia/Tokyo` で動かしている（`package.json`）。日本時間で動く前提と思われる。
- `src/legacy/RecurringReservation.js`（毎週の定例を一括で予約する）は、どこからも呼ばれていない。使われていないように見える。
- 時刻を `clock` として外から渡す作りになっている（`ReservationService` のコンストラクタ）。テストで時刻を固定するためと思われる。
- 結果は `{ ok, errors: ['OVERLAP'] }` のように、大文字の理由コードで返す決まりになっている。
- DB とメールの接続先は `config/default.json` に書かれ、本番では環境変数で上書きする（README）。

## 分からなかったこと

- 空予約がどれくらい起きているか。使われたかどうかの記録がないので、コードからは分からない。
- 参加者の一覧を持たないのは、意図した決まりか。

## 今回の変更で触りそうな場所

- `src/reservations/`（チェックインと自動解放を足す）
- `db/migrations/`（状態の値と、チェックインの記録を足す）
- `src/notify/mailer.js`（自動解放のメールを足す）
- 定期実行の仕組みは、新しく要る
