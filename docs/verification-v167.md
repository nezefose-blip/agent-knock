# AgentKnock v0.16.7 | 台帳を変更する前の起動検査

**最新ソースは AgentKnock-v0.16.7.zip**。v0.16.6までの修正を含みます。本番配備・実際のメッセージ送信はしていません。

## 直ったこと

既存DBの取り違えを防ぐ設定 `expectedLedgerId` は、今までも「起動拒否」はできましたが、台帳を書き換えた**後**に判定していました。これは更新時に別の台帳を誤って指定した場合に問題です。

| 同じ入力を与えたローカル実験 | v0.16.6 | v0.16.7 |
|---|---|---|
| 別IDを指定し、同梱のv0.15ソースで作ったSQLiteを開く | 起動は拒否したが、schema 9→10、配送待機時刻・ジャーナル方式・ファイル内容が変化 | schema 9のまま拒否。待機時刻、ジャーナル方式、ファイル権限、DB全バイトが元と一致 |
| 指定IDがあるのにDBが見つからない | 新しいDBを作ってから拒否 | DBも不足していた親ディレクトリも作らない |
| 未対応の将来版を模した2テーブルのDB | 拒否時点でテーブルが10個に増えた | 2個のまま。DB全バイトと権限は元と一致 |
| 最新行だけ一致し、古い移行履歴に別IDが入った台帳 | 起動を許した | 変更せず拒否 |

Nodeの実際の起動コマンドを特殊文字を含む一時パスと合成設定で検証しました。NodeとWorkerの共通部分で事前照合し、初期テーブルと移行を一つのトランザクションにまとめ、その内側でも照合します。これにより、二度の照合の間にIDが変わった場合は移行せず、移行途中の失敗でも初期テーブルだけが残ることはありません。Workerは実際のDurable Objectクラスのコンストラクタを**模擬ストレージ**上で呼び、ID不一致時に読取りSQLしか実行されず、アラームも設定しないことを確認しました。Nodeの全バイト同一テストは停止済み・単体のSQLiteファイルが対象で、稼働中のDBのサイドカーファイルの状態まで保証するものではありません。

## 正常なアップグレードは妨げない

同梱の過去ソース7種類（v0.8 / 0.9 / 0.10 / 0.11 / 0.12 / 0.13 / 0.15）をそれぞれ使って模擬台帳を作成。各スキーマ3～9から、正しいIDを固定したままschema 10へ移行し、元の台帳ID、完了済み依頼の本文・受領ID、作業中の通知イベントIDを保持。同じ作業リースで元の未完了依頼を完了できました。v0.15からの別試験では、Node REST/SDKから移行後に送った依頼を、もう一度再起動しても重複作成しないことを確認しました。新規の初回起動でID未設定のケースは従来どおりです。

## 回帰・検証範囲

Node v24.24.0。納品ZIPから再展開したソースで、今回の9件と以前の対象50件、**計59件合格**。対象実行：

```sh
node --test test/startup-integrity.test.mjs test/idle-and-wake.test.mjs test/receipt-and-volume.test.mjs test/text-integrity.test.mjs test/callback-response-status.test.mjs test/history-batch.test.mjs test/expiry-readpath.test.mjs test/release-version.test.mjs test/runtime-recovery-candidate.test.mjs test/wait-budget-candidate.test.mjs test/update-check.test.mjs test/update-check-gates.test.mjs
```

全体の `npm test` は**145合格・15失敗**。v0.16.6の136合格・15失敗と失敗名は同じです。指定のMiniflare等の開発依存が揃わないため、実workerd・Workerビルド・Cloudflare本番・実ChatGPT/Muse・実際の購読や配送は未検証。過去の誤指定ですでに変更されたDBをこの版が元に戻すものではありません。

本リリースでスキーマは10のまま。新しい認証情報や購読の更新は不要です。拒否が出たときはID固定を外すのではなく、設定のDBパス・Workerの対象・既知の正常なバックアップを確認してください。実環境へ反映する前は、依存の揃った環境の全テスト、Workerビルド、[更新手順](../skills/muse-update/SKILL.md)を利用してください。[v0.16.6の検証記録](verification-v166.md)も保持しています。
