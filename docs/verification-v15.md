# AgentKnock v0.15.0 検証記録

2026-12-22 JST。上流 [Code-Hex/MuseKnock bd3e36081aa1ff5372550ea0bdf223e829e7b730](https://github.com/Code-Hex/MuseKnock/tree/bd3e36081aa1ff5372550ea0bdf223e829e7b730) の src/webhook.ts、src/store.ts、src/mcp.ts を使用。配布物は上流コードを取得する生成器を含む。

## ローカルで確認済み

- npm test は135件中135件合格、スキップ0。両 Worker の生成設定で Wrangler deploy --dry-run 成功。スキーマ9のまま。既存インスタンスへの書き込み、購読、設定変更は行っていない。
- node muse/contract.mjs で2つの workerd 環境を内部転送で接続。AgentKnock の実シンク → POST /v1/hooks/custom → 202 {id,state:queued,duplicate:false} → 管理 MCP get_delivery_status で同じ UUIDv4 の queued を確認。時刻を進め expired を確認。同一キーは200、同一 id、duplicate=true、expired。確認済みの明示再配送で epoch 1、202、別 UUID を確認。
- 別のローカル台帳で muse/peer.mjs の質問、解放、回答、再クレーム、青の返信と送信側 receipt_id の一致を確認。
- 独立通読で部屋の作成順、Wrangler 認証、管理確認の受け渡しを修正。実環境での手順実行は未確認。

## 契約と限界

source と key の組で重複排除。履歴は通常7日、待機期限は通常1時間。heldMs の延長があり、7日間の実時間試験は未実施。状態は queued / sending / sent / unknown / suppressed / expired。sent は Muse の投稿受領まで。照合は管理 MCP の structuredContent の id、source=custom、type、state を台帳と比較。私有領域に保存した応答は node muse/verify-status.mjs FILE UUID で ID・source・状態を確認可能。終了値2は sent 以外。

上流のテスト用サブクラスで端末・宛先を用意し alarm を止め、両側の時刻列をテスト内だけ変更。実ハンドラ、SQLite、状態照会、再配送を使用。外部 HTTPS、Gadget ログイン、実 Muse 投稿、実 ChatGPT、実 Cloudflare 配備は試験外。

## 再現

Linux、Node 24、Git、sha256sum を使用。リポジトリ直下で実行する。

```sh
npm ci
npm test
D="$(mktemp -d)/new"
node muse/prepare.mjs "$D" localtest
npm ci --ignore-scripts --prefix "$D/upstream"
node muse/contract.mjs "$D/upstream"
```

Git 利用時は HEAD と固定値を照合。今回は GitHub から固定版をファイル単位で取得し、prepare.mjs の第3引数にそのエクスポート先を指定。両経路で32ファイルの SHA-256 を検証する。CI は Git 経路で固定版を検査し、上流 main の進行は自動追従しない。

[前版](verification-v141.md)
