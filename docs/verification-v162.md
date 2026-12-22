# AgentKnock v0.16.2 | 最新ソース版・検証記録

配布ファイルは **AgentKnock-v0.16.2.zip**。v0.16.1原版 → 更新チェック候補 → 配送・SDK候補の改善を統合して版番号を更新した。直前の配送・SDK候補から動作アルゴリズムは変更していない。以前の候補ZIPを併せて適用する必要はない。本番配備・外部公開はしていない。

## v0.16.1原版からの変更

- **台帳の更新前後照合**：作業中の台帳、アプリの一意インデックスと自動採番位置の不一致を見落とさない。完了済み依頼のリース履歴だけでは更新を止めない。
- **通知の待ち時間**：同じ宛先の待機中に、期日が来た同じ資格世代の通知を最大128件までまとめて繰り下げる。24件＋別宛先1件のローカル台帳で、別宛先に到達するまでの空振り22回→1回。個別通知の待機時間や送信レートの上限は短縮しない。
- **返信の確定**：Node SDKは通信失敗などで返信の成否が不明なとき、明示された待機時間がなければ、同一の依頼IDで台帳を一度だけ読み戻す。保存済み全文・完了状態・レシートが一致した場合だけ成功とし、返信を再POSTしない。
- **長時間実行と負荷**：429や待機指示を受けた経路への不要な再試行を抑え、最終結果を保持する。長文の待機APIの合成ケースでは、ページ内で何度もJSON化していた処理が3,084回→13回。応答時間や全環境の速度保証ではない。

各測定条件・詳細：[更新チェック候補の記録](update-guard-candidate-ja.md) / [配送・SDK候補の記録](runtime-candidate-verification-ja.md) / [v0.16.1原版の記録](verification-v161.md)。これら旧記録のバージョン番号・件数は当時のもの。

## 今回の版番号・テスト

Node.js v24.24.0・ローカル専用環境。package.json、package-lock.json（トップとルートパッケージ）、共有VERSIONは0.16.2。Node実サーバーの /health、新MCP server/discover、旧MCP initialize のバージョンをループバックで照合。Workerは同じVERSIONを参照する実装だが、この版のworkerdでの検証はできていない。MCPプロトコル番号・DBスキーマ10・MuseKnockのピンはそのまま。

再現（展開先 agent-knock 内。追加パッケージ不要）：

```sh
node --test test/release-version.test.mjs test/runtime-recovery-candidate.test.mjs test/wait-budget-candidate.test.mjs test/update-check.test.mjs test/update-check-gates.test.mjs
```

**結果**：今回の改版では単独テスト1件を追加。全体の npm test は107件合格・15件失敗（直前候補106件合格・同じ15件失敗）。指定版Miniflareがないために読み込めないテストファイル・workerd依存項目を含む。同梱回帰テストのうち上記の21件は全件通過。

## 更新前の注意

- v0.16.1からの移行で台帳の再作成、追加のDBスキーマ移行、資格情報の再登録、既存購読の登録し直しは不要。
- 更新は所有者が特定の実環境への更新を明示したときだけ。[既存の更新手順](../skills/muse-update/SKILL.md)に従い、観測中インスタンスは対象外とし、対象・静止・バックアップと前後照合を確認する。
- 本番導入の前に、固定依存を備えた開発環境で npm ci、npm test、npm run build:worker、npm run test:built-worker を完走させる。オフラインキャッシュに指定版Miniflare等がなく、workerd、Cloudflareビルド、実ChatGPT／Muse往復、購読更新、配備は今回未検証。
