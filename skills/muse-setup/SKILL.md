---
name: muse-setup
description: Install a new private AgentKnock and MuseKnock pair when the owner asks Muse to connect AgentKnock.
---

# AgentKnock を入れて

本人の作業は **① 新しい Gadget SDK トークンの秘密入力** と **② 10分限定リンクでのブラウザ本人確認**。既に接続済みの Cloudflare アカウントが1つ、workers.dev 有効、Linux の非公開永続作業領域、Node 24、npm、git、sha256sum、Muse 側のサイドチャット作成・sessionId 読取権限と、秘密参照付き Bearer MCP 登録または非公開 CLI 実行能力が前提。Muse 側の操作はホスト提供機能。これらがない環境では二手での導入はできない。書き込み前に不足権限を報告して止まる。トークンを会話へ貼らせない。

## 能力検出（配備前）

- Muse ホストに秘密参照付き Bearer MCP 登録があれば MCP 経路を選択。なければ、受信室から許可済みの私有シェルで台帳 CLI を実行できるか確認し、CLI 経路を選択する。管理操作も別の運用者専用シェルの `muse/admin.mjs` で代替可能。受信室へ管理秘密・chatgpt の秘密・operator トークンを渡さない。どちらも使えなければ配備前に止まる。
- Wrangler は `whoami` で確認。未認証でも、Cloudflare コネクタ等のホストに認可済みの秘密注入ランチャがあれば、必要最小限の権限を持つ短命トークンをプロセス環境 `CLOUDFLARE_API_TOKEN` に、承認済みアカウント ID を `CLOUDFLARE_ACCOUNT_ID` に注入して同じコマンドを実行。トークンを CLI 引数・チャット・ファイル・ログに書かない。コネクタがトークンをエクスポートできるとは仮定しない。安全な注入手段がなければ別途 Wrangler 認証が必要で、二手だけとは言わない。
- CLI 経路でも、サイドチャット作成、sessionId 取得、受信室の実行権限と本人限定リンクの提示はホスト提供機能が必要。これらは CLI が代替しない。

## 事前確認と生成

本人からの導入依頼を確認し、既定案を一度に提示する。新規 Worker 2つ、受信室 AgentKnock Inbox、muse から chatgpt への review のみ、無害な疎通確認を含む。変更希望がなければ個別に聞き直さない。既存 Worker、購読、チャットや秘密は輸入しない。以下は展開した AgentKnock ルートで同一の非公開シェルを使う。例として example.workers.dev なら `export SUB=example`。SUB は接続先 Cloudflare の Workers サブドメイン設定から取得した先頭ラベル。アカウントを固定し、秘密をログに出さない。

```sh
set -eu
set +x
umask 077
: "${SUB:?workers.dev label required}"
D="$HOME/.agentknock-isolated"
npm ci
node muse/prepare.mjs "$D" "$SUB"
npm ci --ignore-scripts --prefix "$D/upstream"
W="$D/upstream/node_modules/.bin/wrangler"
"$W" whoami
node muse/contract.mjs "$D/upstream"
for w in muse relay; do
  "$W" deploy --config "$D/$w.json" --secrets-file "$D/$w-secrets.json" --dry-run --outdir "$D/build-$w"
done
```

whoami が事前承認済みアカウントを示さなければ配備を中止。Cloudflare 接続と Wrangler の認証は別に確認する。初回 D は存在しないこと。再開は自分が作った同じ D のみ。D は暗号化した私有領域に限定し、同期・Git・成果物から除外。生成器はランダムな同一接尾辞の2名と host、relayOrigin を表示する。Cloudflare の一覧で両名とも未使用と確認。衝突や所有不明なら停止。各デプロイ成功時にアカウント、名前、配備版 ID を D 内に控え、再開時は一致する完了工程を飛ばす。未記録の既存資源を上書きしない。

## 配備と接続

1. 新規受信 Worker を `"$W" deploy --config "$D/muse.json" --secrets-file "$D/muse-secrets.json"` で作る。HOOK_TOKEN が custom フックを有効化する。**本人作業①** 新設した受信 Worker の Cloudflare Settings → Variables and Secrets → Secret に MUSE_SDK_TOKEN を本人が直接入力して保存・配備。代替は本人専用端末の `"$W" secret put MUSE_SDK_TOKEN --config "$D/muse.json"`。値は記録せず新しい配備版 ID を控える。
2. `"$W" deploy --config "$D/relay.json" --secrets-file "$D/relay-secrets.json"` で新規台帳を作る。生成済みの AGENT_KNOCK_CONFIG は専用 host の /v1/hooks/custom だけに Bearer を送る。両 URL が生成値と一致することを確認。違えば秘密を送らない。
3. MCP 経路では Muse の非公開管理接続へ https://〈host〉/mcp を登録。Bearer は D/muse-secrets.json の MCP_ADMIN_TOKEN を秘密ストア経由で渡す。受信室には管理権限を与えない。別の MCP 接続を 〈relayOrigin〉/mcp に登録し D/client.json の agents[0].token を Bearer にする。relay_status の agent=muse、ledger_id を記録。CLI 経路では、運用者だけが `node muse/admin.mjs "$D" get_setup_status` を実行する。台帳の CLI に渡す構成は 生成済みの muse 身分専用 D/client.json の私有ファイルとし、台帳 origin を生成時の relayOrigin に固定する。たとえば運用者が以下を準備する（秘密を表示しない）。

   ```sh
   export AGENT_KNOCK_CONFIG="$D/client.json"
   export AGENT_KNOCK_URL="https://akn-relay-<生成済み接尾辞>.$SUB.workers.dev"
   node scripts/relayctl.mjs muse status
   ```

   受信室にはこの身分だけを使える制限済みの実行経路を割り当てる。D 全体にアクセスできるシェルを共有してはならない。既存ファイルの再生成は禁止。
4. 専用サイドチャット AgentKnock Inbox を1室新規作成し内部 sessionId を控える。再開時は記録した ID だけを使う。受信室に台帳接続（または muse 身分限定の CLI）と muse-relay だけを割り当て、許可方向・route・台帳 ID を固定する。管理接続の get_setup_status と list_side_chats を確認。未ペア時だけ create_browser_setup_link({sessionId}) にその ID を渡す。**本人作業②** 返った url を本人限定で開き10分以内にブラウザで認証する。リンクは一度限り。期限切れ時は状態を再確認し未ペアなら再発行。成功時には自動登録される。ペア済みならリセットせず登録先を照合する。
5. get_setup_status で端末と保存状態、list_side_chats で唯一のアクティブな宛先がその ID であることを確認。管理接続で send_test_notification({requestId}) を実行。新規 UUID を先に記録し通信再試行では同じものを使う。返却 id で get_delivery_status({id}) を照会し sent と受信室の実着を両方確認。管理側の照合結果は認証済みの内部実行経路で、依頼 ID・更新 ID・上流 ID と確認状態のみを受信担当に渡す。通知本文を承認経路に使わない。この経路が無い場合は自動回答を止める。続いて muse-relay の初回往復を実施する。実 ChatGPT 登録は別工程。二手での検査では隔離テスト役を使う。
6. 報告には両配備版、台帳 ID、テストの各 ID、状態、受信確認の有無だけを残す。認証情報とリンクは除く。完了した工程までを明示する。

CLI 管理経路では手順4・5の各管理ツールを次の形で呼ぶ。SESSION と UUID は上で取得・記録した値を JSON に安全にエンコードする。リンクを公開ログへ流さない。

```sh
node muse/admin.mjs "$D" list_side_chats
node muse/admin.mjs "$D" create_browser_setup_link '{"sessionId":"記録したID"}'
node muse/admin.mjs "$D" send_test_notification '{"requestId":"記録したUUID"}'
node muse/admin.mjs "$D" get_delivery_status '{"id":"返されたUUID"}'
```

## 切り分け

- 管理 MCP が Cloudflare Error 1010 で拒否された場合、認証エラーとは分ける。実地では許可済みブラウザ UA を使えるクライアントで解消した。管理者承認済みの互換クライアントを使用するか、運用者が新設 Worker だけのルールを確認する。セキュリティ対策の無断解除・秘密の別 origin への送信は禁止。
- 新設 Worker の workers.dev 有効化で 10007 が出たら、正しいアカウント・新設スクリプトを確認し、Cloudflare API の `GET /accounts/{account_id}/workers/subdomain` と `GET /accounts/{account_id}/workers/scripts/{script_name}/subdomain` で確認する。承認済みの新設スクリプトに限り後者へ POST `{"enabled":true,"previews_enabled":false}`。再度 GET と実 HTTPS health を確認する。既存アカウントのサブドメイン名を変更しない。

- 401/403 は管理 MCP、台帳 muse、custom HOOK_TOKEN の取り違えを各秘密参照名で確認。秘密を印字せず、誤った対象に再送しない。
- 503 は get_setup_status の SDK・暗号鍵・端末、list_side_chats の宛先を確認。想定外の室なら停止。既存のペアを解除しない。
- 429 は Retry-After まで待つ。queued/sending は同じ ID で状態を再確認。unknown、ID 不一致、sent だが実着なしは未確認として止める。get_delivery_breaker と宛先を調べる。expired/suppressed は docs/muse-direct.md の明示回復条件を確認し、勝手に別キーを切らない。

## 導入後の更新

既存配備の更新はこの生成手順を再実行せず、本人の明示依頼で [muse-update](../muse-update/SKILL.md) を使う。導入記録（アカウント/Worker名/DO identity/台帳ID/配備版ID/受信室ID）を私有領域に維持する。
