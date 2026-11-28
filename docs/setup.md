# セットアップ

## 運営者が最初に行うこと

1. Supabase で azooKey の Organization にプロジェクトを作成します。小規模 Pilot は Free で開始できます。DB パスワードは手元のパスワード管理ツールに保存します。
2. Supabase の **Authentication → Sign In / Providers → GitHub** で、表示される Callback URL を確認します。GitHub の azooKey Organization で OAuth App を作成し、Homepage URL は `https://corpus.azookey.com`、Authorization callback URL は Supabase が表示した値（通常は `https://<project-ref>.supabase.co/auth/v1/callback`）を設定します。
3. GitHub OAuth App の Client ID と Client Secret を Supabase の GitHub プロバイダ設定に入力し、有効にします。Supabase の **Authentication → URL Configuration** では、Site URL に `https://corpus.azookey.com`、Redirect URLs に `https://corpus.azookey.com/auth/callback` を登録します。
4. Supabase で Project URL、publishable key、サーバー用 secret key を確認します。これらは下記の Worker 設定で使います。GitHub OAuth の Client Secret は Supabase の設定画面で管理します。

[Supabase の GitHub Auth 手順](https://supabase.com/docs/guides/auth/social-sign-in/auth-github)

## スキーマを適用する

Supabase CLI を使います。リンク先が新しいコーパス専用プロジェクトであることを確認してから適用してください。

```sh
supabase login
supabase link --project-ref <project-ref>
supabase db push --remote=<project-ref>
```

API の公開スキーマに既定の `public` を含めます。`corpus` は非公開スキーマです。運営 CLI と Worker が使う RPC は `service_role` のみに許可されています。

## Worker を公開する

既存の Cloudflare アカウントで Wrangler にログインし、最初にアプリの Worker を作ります。初回は本番の Project URL や鍵を入れる前にデプロイできます。その場合、参加画面は準備中になります。

```sh
npm ci
npx wrangler login
npm run deploy
```

Wrangler は Custom Domain として `corpus.azookey.com` を割り当てます。初回は zone の管理権限とホスト名の空きを確認してください。以下を Worker の Variables and Secrets に設定します。Worker に設定済みの変数は再デプロイ時にも維持されます。

| 名前 | 値 |
| --- | --- |
| `SUPABASE_URL` | Supabase の Project URL |
| `SUPABASE_PUBLISHABLE_KEY` | Supabase の publishable key |
| `SUPABASE_SECRET_KEY` | Supabase のサーバー用 secret key |
| `APP_ORIGIN` | `https://corpus.azookey.com` |
| `TERMS_VERSION` | 運営者が公開した参加条件のバージョン |
| `TERMS_URL` | 公開した参加条件ページの URL |
| `PILOT_GITHUB_IDS` | 招待した GitHub ユーザーの数値 ID をカンマ区切りで指定する場合に設定 |

サーバー用 secret key は暗号化された Secret に設定します。`TERMS_VERSION` と `TERMS_URL` が揃うとトークンを発行できます。公開する参加条件には、提出物の利用・公開、保管する参加者情報、表示設定、問い合わせ先を記載します。一般参加を受け付ける場合は `PILOT_GITHUB_IDS` を設定せず、`TERMS_URL` に `/participation.txt` を設定します。招待制の運用では `/pilot-participation.txt` を使えます。対象者の ID は `gh api users/<login> --jq .id` で確認できます。

公開後に、管理者自身の GitHub ログイン、トークン発行・失効、架空データでの claim と submit を確認します。実データの登録・配布は [運用ガイド](operations.md) を参照してください。

[Workers Custom Domain の設定](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

## 手元で参加フローを試す

1. Docker と Supabase CLI を用意し、`supabase start` を実行します。
2. `.dev.vars.example` を `.dev.vars` にコピーし、`supabase status` で表示されたローカル用の値に置き換えます。
3. GitHub OAuth を試す場合は、ローカル用の OAuth App を作ります。GitHub 側の Callback URL を `http://127.0.0.1:54321/auth/v1/callback` に設定します。ローカルの `supabase/config.toml` で `auth.external.github.enabled` を `true` にして、`SUPABASE_AUTH_GITHUB_CLIENT_ID` と `SUPABASE_AUTH_GITHUB_SECRET` を手元の `.env` に設定し、Supabase を再起動します。
4. `npm run dev` で起動し、`http://localhost:8787` を開きます。
5. [運用ガイド](operations.md) の架空データを入れて参加します。独立検証を試す場合は別の参加者アカウントを使います。
