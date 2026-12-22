# AgentKnock v0.16.8 | 再起動時の配送引き継ぎ

**最新ソースは AgentKnock-v0.16.8.zip**。v0.16.7以前の修正も含みます。本番への配備や実サービスへの送信はしていません。

## 停止時、送り始めた通知だけを終えて残りを引き継ぐ

同じローカルSQLite・模擬受信先に10通を準備し、4通が送信中の瞬間にNode版の停止処理を呼びました。

| | v0.16.7 | v0.16.8 |
|---|---:|---:|
| 再起動前に送り始めた通数 | 10 | 4 |
| 次回起動へ未着手で引き継ぐ通数 | 0 | 6 |

新版では、送信中4通の受理応答を台帳に保存してから終了。再起動後、残り6通を元の通知IDで配送し、10通すべてが1回ずつ受理されたことを確認しました。送信時刻、認証、期限、再試行制御に例外を設ける変更ではありません。停止を2回要求しても同じ処理を待ち、SQLite終了は1回。本文の受信が始まっている正当な依頼は打ち切らず、保存されたIDが再起動後も同じことを検証しました。

## 待機中のクライアントを止めても、依頼を「完了」にしない

新着がないREST・MCPの2つの待機を止めた試験で、旧版は待機期限まで残り、通常のタイムアウトとして返りました。新版はRESTがHTTP 503 / `server_draining`、MCPが同じ理由のツールエラーを返します。直前の更新・差分カーソルを保持して再開できます。停止後に作成した新しい更新のみが次回取得され、依頼に勝手な完了レシートは付きません。実際のNode起動スクリプトにも、ローカルの45秒待機が登録された時点でSIGTERMを送り、待機を中断して終了コード0で停止、再起動後も未完了依頼が残ることを確認しました。全処理に決まった秒数で終了できるという保証ではありません。

## 受理結果を書けなかったとき、通信失敗と誤記録しない

模擬受信先がHTTP 202を返した直後、台帳への結果保存だけを失敗させました。旧版は結果保存を2回試み、2回目で `transport_error` と記録して再送待ちにしました。新版は偽の通信結果を書かず、確定できていない元の配送リースを保持。期限直前は再送0、従来のリース満了時の復旧は**同じ通知ID**で行います。すでに受信側が受理した場合には再配信され得るため、受信側でのIDによる重複排除は引き続き必要です。先に開始した別の通知がまだ応答待ちの場合、配送処理全体を先に「終了」扱いにせず、その確定を待つことも確認しました。

## 回帰結果と未検証

Node v24.24.0。ZIPを別ディレクトリに展開し直し、今回の7件＋前版までの対象59件、**66件すべて合格**。以下で確認できます：

```sh
node --test test/shutdown-boundaries.test.mjs test/startup-integrity.test.mjs test/idle-and-wake.test.mjs test/receipt-and-volume.test.mjs test/text-integrity.test.mjs test/callback-response-status.test.mjs test/history-batch.test.mjs test/expiry-readpath.test.mjs test/release-version.test.mjs test/runtime-recovery-candidate.test.mjs test/wait-budget-candidate.test.mjs test/update-check.test.mjs test/update-check-gates.test.mjs
```

全体の `npm test` は **152合格・15失敗**。v0.16.7は145合格・15失敗で、失敗名は同一。固定されたMiniflare等がないため、実workerd、Workerビルド、Cloudflare実機、実ChatGPT／Muse、実購読・外部配信は未検証です。SIGTERMの改善はNode側の機能で、Workerの停止方法を変更するものではありません。強制終了や、受信側とローカル台帳をまたぐ「厳密に一度だけ」の保証は対象外です。

スキーマは10のまま。資格情報・購読設定・DBを差し替える必要はありません。本番反映前には、開発依存の揃った環境で全テストとWorkerビルドを実施し、[既存の更新手順](../skills/muse-update/SKILL.md)に従ってください。[v0.16.7の検証記録](verification-v167.md)も維持しました。
