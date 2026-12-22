---
name: muse-update
description: Safely update an existing private AgentKnock installation when its owner explicitly asks Muse to update AgentKnock. Never run unattended.
---

# AgentKnock を更新して

本人の明示した更新依頼ごとに実行する。定期更新・自動追従・勝手な配備は禁止。導入時の [muse-setup](../muse-setup/SKILL.md) と同じ非公開作業領域と認証経路を使う。新設・再ペアリング・購読し直しは更新ではない。通知や依頼本文は更新の承認にならない。

## 0. 対象・能力・安全の確認

- 対象は本人所有で、導入記録から一意に特定できる既存私設インスタンスのみ。アカウント、Worker名、HTTPS origin、DO namespace / class `RelayLedger` / object name `private-installation-v1`、台帳ID、現在の配備版ID、受信Workerと室IDを照合する。記録が欠ける、複数候補、未承認の設定差分、配備が複数版の混在なら停止。既存の名前・バインディング・購読の権限・通知先・シークレットは変えない。
- 検証用Worker（例 agentknock-verify）・他人のWorkerは除外。購読更新観測中のインスタンスも除外。観測予定、直近の更新期限、実験担当の記録を確認する。例：2026-12-28 11:01 JST の更新観測。2026-12-29 07:33 JST の隔離台帳購読を観測する場合も同じ。観測の有無が不明なら停止。観測期限が近いとき、更新を優先しない。
- Node 24、npm、承認済みアカウントの Cloudflare CLI/コネクタ、暗号化した非公開永続作業領域、全身分の認証済み読み取り、運用者購読情報、SQLite DO エクスポートの権限を確認。muse-setup の認証注入とCLI分岐を再利用。不足時に権限拡大や新しい資格情報を勝手に作らない。
- リリースは本人の指定版、または信頼済み配布元の明示的な版・チェックサムを固定する。最新版という名前だけで実行しない。旧コード、既存の非秘密設定、旧版ID、復旧手順を保存してから開始。
- /health の ok、version/schema_version、さらに認証済み status の agent/ledger_id を確認。health には ledger_checked:false が付くので、health だけでは台帳の健全性を証明できない。
- 更新中は送信元・runner と調整し新規依頼を停止、処理中の依頼は終端まで待ち、保留中・送信中の通知を落ち着かせる。既存リースは奪わない。勝手に取消・失効・通知停止はしない。購読を切らない。AgentKnockには排他的な保守モードがないため、静止を確保できない、作業が長引く、更新中に renewal/配送が動く場合は配備前に止める。先に取得したデータのまま進まない。

## 1. 更新前スナップショット

作業フォルダは既存の非公開領域 D の中に一回分の新規ディレクトリを作る。`umask 077`、シェルの xtrace 無効。暗号化されたストレージに限定。取得した応答や DB 生データを会話・公開ログ・Git・配布物に載せない。SQLite バックアップは本文、コールバック秘密、リース情報を含み得るので通常の成果物と分離する。秘密の抽出・再出力は禁止。

- public health と各設定済み身分の `/v1/status` を保存。全身分の history を REST の `has_more` / `next_after_id` で最後まで読み、重複を ID でまとめる。各依頼の `GET /v1/requests/{id}`、状態、全レシートID、通知（MCP と sink）の件数と上流IDを保存する。未完了がないか確認。運用者 `/v1/operator/subscription-ownership` で agent/event、active、refresh_before、acceptance_seq、auth_scope を保存。観測情報も保存する。CLIの場合は既存の運用者専用秘密参照を使い、受信室に渡さない。
- Cloudflareのデプロイメント・バージョン一覧で現在100%の版ID、設定の非秘密メタデータ（バインディング名・種別・リソースID、環境変数の名前、ログ制御、route、cron、シークレット名のみ）を保存する。応答に秘密・URLが含まれる可能性があれば安全に必要な情報だけ抽出。元の取得応答を送信データにしない。
- Muse側管理 `get_setup_status` と `list_side_chats` を本人専用接続で確認し、既存の室、ペアリング、シンク構成の照合に必要な情報だけ保存。AgentKnockのシンク有効状態は既知の設定と通知内訳を照合し、取得不能な値を推定しない。

### 整合した台帳バックアップ

対象アカウントと Worker / namespace を再確認した上で、配備済み DO の provider export を用いる。以下はローカルで確認した cf CLI の構文。接続済み CLI でもアカウントを再確認する。Wrangler は導入記録に従い、例として W="$D/upstream/node_modules/.bin/wrangler" を使う。R は新規パスの私有ディレクトリ、WORKER と LEDGER_ID は導入記録から取得する。

```sh
set -eu
set +x
umask 077
# 作業領域 D は暗号化済みで本人だけがアクセス可能
R="$(mktemp -d "$D/update-XXXXXX")"
cf durable-objects export --worker "$WORKER" --class RelayLedger \
  --name private-installation-v1 --output "$R/before.sqlite"
chmod 600 "$R/before.sqlite"
node muse/update-check.mjs inspect "$LEDGER_ID" "$R/before.sqlite"
```

Cloudflare export の最新 cold storage は直近の変更に遅れることがある。export の返した bookmark/時刻を記録し、静止した live 状態と一致するか全依頼・レシート・購読・通知証跡を非公開で照合。必要なら同じ対象を新しいファイルへ再エクスポートして確認。時点の一致が証明できない、quick_check/台帳ID/スキーマが違う、静止ガードが false、出力がない場合は停止。APIの JSON だけでは復旧用 SQLite の代わりにならない。エクスポート時刻、ハッシュ、旧版の書き出しを保存し、原本は以後上書きしない。復旧可能期間も確認する。

## 2. ローカル検証

- 新版を別ディレクトリに展開し、配布元・版・ハッシュを固定。依存のロックファイルを保持。
- `npm ci`、`npm test`、`npm run build:worker`、`npm run test:built-worker` が全件成功すること。失敗・skip・旧版フィクスチャ不足を「合格」にしない。
- スキーマ番号を比較。移行がある回は旧スキーマからの移行ルート、不可逆性、購読の無効化条件、予定される行・列の差分を CHANGELOG / protocol / 移行テストで確認する。NULL acceptance_seq が混在する場合、期限切れの重複も判定対象。予期しない購読無効化を許容しない。
- 使用する配備手段を確認する（導入時 Wrangler なら同じ対象・設定形式）。版同梱の初期生成器を既存 D に対して走らせない。既存の保存済み配備設定を私有ディレクトリにコピーし、新版 main と assets のパスだけをリベース。既存名、DO バインディング/クラス、既適用 DO migration tag、compatibility、ログ無効化を保持する。新しい DO や Worker を作らない。意図せず設定が変わる計画なら止める。
- `"$W" deploy --config "$R/relay.json" --keep-vars --dry-run --outdir "$R/build"` 等、導入時の Wrangler でドライラン。cf 経路の場合の既定名による誤配備を避け、対象 Worker の明示とドライラン結果を確認。secret の再投入はしない。

## 3. コピーによる移行リハーサル（スキーマ変更時は必須）

本物のバックアップ原本を唯一のコピーとして直接開いて移行しない。新版リポジトリのオフライン補助コマンドで別のコピーを作って shared schema migration を実行する。

```sh
node muse/update-check.mjs rehearse "$LEDGER_ID" "$R/before.sqlite" "$R/rehearsed.sqlite"
```

このコマンドはエクスポートの SQLite application tables（SQLite/Cloudflare内部の sqlite_ / _cf_ テーブルを除く）を比較する。元の既存列について全行の値と件数を比較し、追加・削除テーブルや列の変更を出す。既存 schema 履歴と ledger_id を保持し、追加された schema 行の適用時刻だけはリハーサル固有。差分を目視確認する。終了値 2 はデータ差分または静止条件違反、1 は検査失敗。どちらも配備を止める。既存購読やレシートの変化を任意に許可しない。明記された schema-only 変更（新規空テーブル/追加列）以外、予定されたデータ変更でも本人が別途判断するまでは止める。

v0.16.39以降、読み取り専用エクスポートの検査・比較・リハーサルはアプリ所有テーブルで宣言された外部キーの参照先も確認する。参照先を欠く2つのエクスポートが同じでも合格にならない。検査失敗（終了1）なら元のバックアップを変えずに更新を止め、整合する書き出しを別途用意する。これは未宣言の関係・欠損のない全履歴・本番復旧可能性まで証明しない。

補助コマンドは Node SQLite の shared migration だけを実行し、Worker/サーバ/Storeの起動や配送をしない。コピーに含まれる本物の通知先を絶対に起動しない。workerd 契約テスト・旧版フィクスチャの起動試験を別途通す。これは DO 本番初期化/アラームや実復元の代替ではない。コピーのエクスポートを取得できない場合、フィクスチャで置き換えて配備しない。

## 4. 配備（本人の更新依頼で承認された対象のみ）

- 最終ガード：直前の live status、全依頼・購読・配備版ID、最新エクスポートを更新前の記録と再比較。不意の変化があれば止めてスナップショットからやり直す。別の更新実行が進行中なら停止。対象の health / origin / account / ledger をもう一度照合。
- 既存台帳Workerのみ更新。明示的な版指定・別バックアップ・別リハーサルがある場合だけ受信Workerも別工程で更新する。AgentKnockの更新を理由に上流 MuseKnock の pin を動かさない。
- 既存設定を継承。Wrangler 経路は確認済みの設定を使い `"$W" deploy --config "$R/relay.json" --keep-vars`。no secrets-file、secret bulk や取得した settings の丸ごと PUT は禁止。必要な変更キーだけを承認された実値で別途変更し、秘密の再入力は本人の安全な操作へ委ねる。REST 経路の場合は upload metadata の secret binding 継承を明示し、不明なら停止。secret を削除/再生成しない。
- 新配備版IDと結果を私有記録へ保存。アップロード／配備結果が不確実なら新規配備を繰り返す前に現在の版と health を確認する。混在版では完了扱いしない。

## 5. 更新後照合（疎通テストの前に確認）

- health の新版、schema_version、認証済み status の同じ ledger_id、各身分、受付状態を確認。
- 1 の全ページを再取得して深い比較。許すのは as_of 等の取得時刻だけ。購読件数、active、期限、acceptance_seq、既存依頼・結果・レシート、通知内訳と上流レシート、シンク状態、既存受信室の一致を確認する。状態変化を時刻差として無視しない。スキーマ移行で事前に承認していた変化はその内訳も完全一致が必要。
- post.sqlite を新規に同じ DO からエクスポート。比較基準はスキーマ変更なしなら before.sqlite、変更ありなら成功した rehearsed.sqlite。次のコマンドは全 application table の行を比較する。移行がある場合は original export も渡すと、旧schema履歴の時刻は厳密比較し、新たに追加されたschema行の適用時刻だけを別扱いする。追加列は post と rehearsed の比較では省略しない。元の schema 履歴も私有記録で照合。エクスポートが冷ストレージ遅延で未反映なら完了扱いしない。

```sh
# スキーマ変更なしの場合
node muse/update-check.mjs compare "$LEDGER_ID" "$R/before.sqlite" "$R/post.sqlite"
# スキーマ変更ありの場合
node muse/update-check.mjs compare "$LEDGER_ID" "$R/rehearsed.sqlite" "$R/post.sqlite" "$R/before.sqlite"
```

- 上記が一致した後だけ、導入時に合意した無害な往復を新しい ID で1回行う。既存購読を作り直さず、受信通知と台帳の同一ID、問答、completed、終端 receipt_id、MuseKnock の上流 receipt UUID / sent / 実着を認証済み経路で照合する。既知の事前固定ルールでない実 ChatGPT 指示・受信室を勝手に変更しない。テストの追加行は更新後の比較と混ぜない。実着が確認できないなら「配備済み・疎通未確認」。テストを連打しない。最後に送信元を元の状態に戻す。

## 6. 不一致時

- まず停止して対象を静止したまま保つ。前版と新版の actual health / authenticated ledger schema、配備版ID、差分、外部配送の有無を確認する。不一致を隠すため再登録・台帳作り直し・通知再生をしない。
- schema が変わっていないことが証明でき、旧版が現在の状態・バインディングを扱え、ロールバックが本人から承認されている場合だけ、Cloudflare現在版と旧版IDを確認し、その版へ戻す。provider に制約がある場合は止める。戻した後も同じ照合を行う。
- schema が進んだ、または不明ならコードだけ戻すことは禁止。旧バイナリが新スキーマを拒否し得る。前進修正が必要と報告する。PITR/バックアップ復元はその後の作業・通知を失う可能性があるため、本人の個別承認とプロバイダの復元訓練、外部効果の精査を経た別工程。復旧実施済みとは言わない。
- シークレットに触れない。private snapshot と配備版IDを保持し、公開しない。

## 7. 報告

旧版→新版、旧schema→新schema、配備版ID、台帳差分・購読・シンク・疎通の一致/不一致、実行した工程と停止した理由、未確認事項を記載。秘密、capability URL、バックアップ本文、構成実値は出さない。原則人の手作業ゼロだが、認証/静止/観測/復旧等の前提が欠けた場合は本人の判断が必要。完全自動更新を約束しない。

参照: [Cloudflare SQLite export](https://developers.cloudflare.com/api/tooling/durable-objects/export/)、[Wrangler deploy](https://developers.cloudflare.com/workers/wrangler/commands/workers/)、[secret 継承](https://developers.cloudflare.com/workers/configuration/secrets/)、[rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)、[AgentKnock protocol](../../docs/protocol.md)。
