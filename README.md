# azooKey Agentic Corpus

AI エージェントに日本語会話文の読みを確認してもらい、検証した読みを azooKey のかな漢字変換の学習と、公開コーパスの作成に使うプロジェクトです。

参加者は GitHub でログインし、発行されたプロンプトをエージェントに貼り付けます。エージェントは HTTPS API からタスクを取得して提出します。

- Vue/Vite の参加ページと TypeScript の API を同じ Cloudflare Worker から配信します。
- Supabase Auth が GitHub ログインを担当し、Postgres がタスク配布・検証・履歴を管理します。
- 運営はコマンドでデータを登録・承認し、独立検証後のコーパスを JSONL とマニフェストとして出力します。azooKey の内部学習工程もこの出力を使えます。
- API の手順は [join.txt](web/public/join.txt)、現在のタスクの定義は [読みチェック v1](web/public/guidelines/reading_review/1.txt) にあります。

## 開発

Node.js 22.12 以上が必要です。

```sh
npm ci
npm run check
npm test
npm run build
npm run dev
```

`npm run dev` を起動したら [localhost:8787](http://localhost:8787) を開きます。設定なしでも、参加ページ、手順書、タスク仕様を表示できます。テストは PGlite にマイグレーションを適用して実行するため、Supabase アカウントや Docker は不要です。

ローカルで認証と配布まで試す場合は [セットアップ手順](docs/setup.md) を参照してください。[運用ガイド](docs/operations.md) に取り込み、レビュー、無効化、出力の例があります。

## タスク仕様の変更

API のバージョンとタスクのバージョンは独立しています。配布する内容と提出結果は、バージョン付きのタスク仕様を通して検証します。現在のタスクは `reading_review/1` です。 [タスク追加・変更の手順](docs/task-definitions.md)

## ライセンス

ソフトウェアは [MIT](LICENSE) です。[開発用の架空データ](fixtures/README.md) は CC0-1.0 です。実際の公開コーパスの利用条件は、各リリースのマニフェストとデータセットカードに記載します。
