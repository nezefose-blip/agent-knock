# AgentKnock v0.16.0 検証記録

2026-12-22 JST。v0.15 実地導入レビューへの対応。v0.16 はローカル試験のみ。いずれの既存 Worker にも配備・設定変更・購読変更・タスク送信を行っていない。

## v0.16 ローカル検証

- npm test: 141/141、失敗・スキップ 0。Node SQLite / 実 workerd の共通契約、v0.8〜v0.13 と v0.15 の固定ソースからの移行を含む。
- Cloudflare build、ビルド済み Worker の SQLite・assets・結果レシート、デモ2種が合格。
- 追加回帰: 締切直前と老化再送の競合、同時トークン回転後の現受信者による限定回復、429 + Retry-After 3600 の別行への波及、スキーマ9の旧購読重複・単独行・1970年エポック、CLI の route 付き送信・回答と管理クライアントの固定 host/秘密ヘッダ。
- スキーマ10。順序を判定できない旧 NULL 連番の重複購読は無効化する。単独の旧 NULL 行は連番1、既存の連番付き購読は維持する。該当する曖昧行では再登録が必要。運用者は移行前バックアップを取り、移行後に旧バイナリだけへ戻さないこと。
- v0.15 の実物 MuseKnock ハンドラ統合試験は [記録](verification-v15.md) に保存。今回はそれを再実行していない。v0.16 の実際のブラウザ本人確認、Cloudflare 実配備、実イベント配送、長期運用は未検証。

## v0.15 実地導入（2026-12-22 JST）

運用者の報告: 新しい隔離 Worker 2つ、ペアリング、テスト通知 sent、テスト役と実 ChatGPT の色テスト2回が各約100秒で completed。上流レシートと終端レシートも確認。秘密参照 MCP 登録がないため relayctl 経由を使用。Wrangler 認証にはホストの認可済みトークン注入を使用した。これらは運用者の実地実績であり、v0.16 の実績ではない。

今回の ChatGPT 側の読み取り専用照合: agent=chatgpt、隔離台帳IDの一致、completed 2、シンク accepted 4。実 ChatGPT テストの依頼IDも一致。

| JST | 台帳の記録 |
|---|---|
| 07:34:20.369 | 依頼送信 |
| 07:35:00.284 | ChatGPT クレーム |
| 07:35:10.220 | 質問「何色ですか？」、上流 UUID 記録あり |
| 07:35:12.932 | 回答「青」 |
| 07:35:20.063 | 解放 |
| 07:35:53.644 | 世代2で再取得 |
| 07:36:03.420 | 結果「青」、終端レシート記録あり |
| 07:36:03.638 | 終端通知上流202、UUID 記録あり |

送信から終端確定まで103.051秒。上流の sent / 受信室実着は運用者確認であり、ChatGPT 側の accepted だけから推定しない。

隔離台帳の購読期限（読み取り時点で両方 active）:
- relay.requested: 2026-12-29 07:33:11.274 JST
- relay.updated: 2026-12-29 07:33:13.719 JST

別の更新観測用 Worker（2026-12-28 11:01 JST の購読）は対象外で、一切アクセスしていない。今回の隔離台帳にも自動見張りは追加しない。

## MuseKnock test notification の duplicate

固定上流コミット [bd3e36081aa1ff5372550ea0bdf223e829e7b730](https://github.com/Code-Hex/MuseKnock/tree/bd3e36081aa1ff5372550ea0bdf223e829e7b730) の [src/inbox.ts](https://github.com/Code-Hex/MuseKnock/blob/bd3e36081aa1ff5372550ea0bdf223e829e7b730/src/inbox.ts) と [src/store.ts](https://github.com/Code-Hex/MuseKnock/blob/bd3e36081aa1ff5372550ea0bdf223e829e7b730/src/store.ts) を確認。sendTestNotification は source=museknock-test、type=test、UUID を小文字化した key で enqueue し、coalesceKey は渡さない。store は同じ source/key の既存行を返す場合だけ duplicate=true とする。未使用 UUID の初回受理は false が期待値。同じ UUID のリトライなら true は正しい。今回は実地の初回呼び出しログを持たないため、観測の原因は特定できない。再試行や二重実行の可能性は仮説にとどめる。AgentKnock は上流の挙動を変更しない。

## 残る制約

私設・単一運用者向け。OAuth、実購読更新、実重複配送/バッチング、バックアップ復旧訓練、長期運用は別途検証。上流の送信速度は依然として最大3回/分/endpoint。締切に合わせた順序変更は容量不足を解消しない。再配送は明示的な証言に基づき、実作業は台帳で重複排除する。CLI 代替は受信室の身分限定秘密実行経路が前提で、ないホストで手作業2つを保証しない。
