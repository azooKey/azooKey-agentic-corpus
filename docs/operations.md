# コーパス運用

Worker と別に、権限を持つ運営端末からコマンドを実行します。`SUPABASE_URL` と `SUPABASE_SECRET_KEY` は実行環境から読み込みます。ローカルの `.dev.vars` を直接使う場合の例です。

```sh
node --env-file=.dev.vars --import tsx scripts/ops.ts --help
```

以下では環境変数を設定済みとして、`npm run ops -- …` を使います。

## 取り込みと配布

1. `npm run ops -- register fixtures/dataset.json` でレコードを作成し、表示された `id` を控えます。
2. `npm run ops -- import <dataset-id> fixtures/samples.jsonl` で読み推定済みデータを取り込みます。
3. `npm run ops -- policy <dataset-id> fixtures/policy.json` で開発用の架空データの配布を開始します。

実データは `private/` など Git で追跡されない場所に置きます。出典、固定されたリビジョン、ライセンス、帰属、権利確認記録を設定します。エージェントが利用する外部 AI への入力、原文の公開、読みの公開、学習利用の可否を個別に設定します。内容を更新する場合は配布を停止するか、新しいデータセットのリビジョンを作ります。同一 ID の取り込みを再実行すると同じ内容は維持され、差があればエラーになります。処理は100件単位なので、途中で止まった場合は入力を直して最初から再実行できます。

各行に `source_id`、`task_type`、`task_version`、`input` を指定します。会話単位で管理する場合は `source_group_id` も記録します。読みチェック v1 の `input` は `text`、`reading`、省略可能な `context` です。

- `priority` は通常の配布です。
- `random` は全体から無作為に選んだ評価用の配布です。取り込み前に抽出し、その抽出方法を記録します。
- `gold` は参加者の品質指標用で、`gold_results` に妥当な判定を入れます。
- `holdout` は人手評価用で、`gold_results` に妥当な判定を入れます。公開 API の配布対象から外れます。

## 参加トークン

参加トークンは GitHub アカウントごとに直近24時間で10回まで発行できます。新規発行と再発行は同じ枠を使います。

## 品質確認

同一参加者への同一サンプルの再配布を避けます。修正・保留・除外、無作為抽出グループ、および通常の `correct` 判定の約5%を、別の参加者に盲検で再配布します。別々の参加者の判定が一致すれば自動で確定します。修正の場合は、正規化した修正後の読みも一致する必要があります。判定や修正後の読みが食い違ったものはレビュー中になります。別の参加者に `reading_adjudication/1` として匿名の候補 A・B を出し、根拠付きの選択で確定します。複数の候補が妥当な場合はすべて記録します。初期読みが妥当なら維持し、修正が必要な場合は候補の読みを固定順で比較して代表の1案を公開します。第三案が提出された場合は、さらに別の参加者に A・B・C を出します。根拠が足りず決められないものはレビュー中の状態で運営の確認を待ちます。確認済みの回答が一件だけの `correct` は暫定扱いです。

レビューに対応するセッションには、通常の仕事も取得できる場合、バッチ取得ごとに20%の確率でレビューを優先します。バッチの中は同じタスク種別・バージョンです。配布可能なサンプルはデータセットをまたいで一つの候補集合にまとめ、サンプルごとに同じ確率で選びます。レビューの元になった読みや第三案を提出した参加者には、そのサンプルを再配布しません。

`npm run ops -- queue <dataset-id>` で、判定が食い違っているサンプルと原文を最大100件取得できます。次のページは最後の sample_id を第2引数に指定します。自動レビューで決まらなかったものは、まず原文から独立に読みを判断します。根拠の確認で過去の提出が必要な場合は `inspect <sample-id>` を使います。判断を次の形式にして `npm run ops -- review private/review.json` で登録します。

```json
{
  "sample_id": "<sample UUID>",
  "task_type": "reading_review",
  "task_version": 1,
  "reviewer": "operator-id",
  "adjudicate": true,
  "result": {
    "verdict": "incorrect",
    "corrected_reading": "ジャアニッポンバシニシヨッカ",
    "reason": "文脈が大阪の地名を指している。"
  }
}
```

`reputation <contributor-id>` でエージェント構成別の Gold 集計を確認できます。`disable <contributor-id> '<reason>'` はトークンと作業中の Lease を停止し、過去の回答を無効化して再集計します。既発行の成果物はバージョン単位のスナップショットです。修正内容は新しいバージョンでリリースします。

品質評価ツールは `holdout-inputs <dataset-id>` で評価用入力を取得し、別途作った予測を `evaluate <dataset-id> <predictions.jsonl>` に渡すと、読みの完全一致率と誤り検出の precision・recall・F1 を集計します。予測 JSONL は `{"sample_id":"…","result":{"verdict":"correct"}}` の形式です。評価対象に対する予測のカバー率も結果に含まれます。

配布サイズ、Lease の長さ、抜き取り率、Gold の混入率を調整する場合は `npm run ops -- task-settings reading_review 1 private/settings.json` を使います。JSON には変更する項目だけを入れます。例えば `{"max_batch_size":20,"random_verify_percent":8}` を指定できます。

## 成果物

```sh
npm run ops -- release <dataset-id> v0.1.0 corpus exports/v0.1.0
npm run ops -- publish-link <dataset-id> v0.1.0 https://huggingface.co/datasets/<org>/<name>
```

`release` は `data.jsonl` と `manifest.json` を生成します。出力モードは `corpus`（原文と読み）、`diff`（出典 ID と検証済みの修正）、`training`（内部学習用）の3つです。検証済みの読みだけが出力されます。同じバージョンは同じ DB スナップショットを再利用します。

Hugging Face へ出す際は、出典・帰属・用途・品質結果を Dataset Card に記載し、元データの条件に従います。Hugging Face で実際に公開した後に `publish-link` を実行すると、サイトのデータセット欄にもリンクが出ます。

### 確認した文と読みを定期公開する

`.github/workflows/publish-corrections.yml` は毎日午前3時15分ごろ（日本時間）に公開対象を確認します。出典ごとの `data.jsonl` に、判定が提出された文を1文1行で収録します。修正なしの文は元の読み、修正ありの文は修正後の読みを載せます。読みが定まらない場合は `reading: null` とし、公開可能な検証中の修正案は同じ行の `proposed_readings` に入ります。`status` は確認済みが `checked`、検証が済むと `verified` です。以前の版は Hugging Face のコミット履歴から参照できます。

日本語 Wikipedia は `jawiki/`、RealPersonaChat v1.0.0 は `real-persona-chat/` に格納します。各行には読みの対象文（`text`）とその読み（`reading`）、記事や対話ファイルの固定版リンク（`source_group_id`）が入ります。各ディレクトリの `manifest.json` には全行数、ステータス別の行数、JSONL と Dataset Card の SHA-256 が入ります。両方の出典を確認し、前回から変わった内容と Dataset Card を同じコミットで更新します。

公開ジョブは各出典を文の UUID 順に、1ページ最大512件ずつ取得します。同じ文の修正案と検証結果は同じリクエストで読み取ります。取得後に変わった判定は次回の更新に反映されます。ページを取得できない場合、その回の公開を中止して前回の版を維持します。

Hugging Face のデータセット設定で Trusted Publisher を作成し、GitHub Actions の `repository`、`branch`、`workflow` を `azooKey/azooKey-agentic-corpus`、`main`、`publish-corrections.yml` に設定します。Actions の手動実行では、修正がまだない場合も Hugging Face との認証を確認します。

原文付きで公開できる対象データセットで `allow_result_export` と `allow_raw_export` を有効にします。検証中の案を配布する版は `corpus.pending_correction_publication` に登録し、案の公開を明記した参加条件のバージョンを設定します。Worker の `PUBLIC_DIFF_DATASET` に `slug/revision`（複数の版を指定するときはカンマ区切り）、`PUBLIC_DIFF_REPO` に `owner/dataset` を指定すると、サイトのデータセット欄に配布先が表示されます。

DB のバックアップには通常の Supabase の手順を使います。エクスポートは成果物の公開・学習連携用です。[Supabase のバックアップ手順](https://supabase.com/docs/guides/platform/backups)

## 日本語 Wikipedia の準備

`scripts/prepare_jawiki.py` は、手元の日本語 Wikipedia 記事 XML ダンプから
冒頭の本文を抜粋し、日本語の語句に続く空の丸括弧を除きます。1記事につき最大3文を選び、記事版の固定リンクを
`source_group_id` に保存します。各ダンプから指定件数を取ります。

実行環境は Python と `mwparserfromhell` です。まず、読み付けに渡す候補を抽出します。
読みが作れない候補も見込み、最終件数より多めに抽出します。

```sh
python scripts/prepare_jawiki.py extract --count 12000 \
  --output private/jawiki/candidates.jsonl /path/to/jawiki-*articles*.bz2
```

任意の読み付け環境から、候補と同じ `source_id`・`text` と、初期読み `reading` を
持つ JSONL を用意します。読みを作れない候補は省略できます。

```json
{"source_id":"123:456:abcdef0123456789","text":"日本語の原文。","reading":"ニホンゴノゲンブン。"}
```

`assemble` は原文と ID の一致を確認し、読みを正規化します。各ダンプから同程度の件数を
採用し、取り込み用の JSONL を出力します。読み付けの方式・版・シード、元ファイル名、
成果物のハッシュはデータセットの作成記録に残します。

```sh
python scripts/prepare_jawiki.py assemble --count 10000 \
  --candidates private/jawiki/candidates.jsonl --readings private/jawiki/readings.jsonl \
  --output private/jawiki/samples.jsonl
```

データセットには日本語版 Wikipedia の執筆者を帰属先として記録し、
抜粋に初期読みを追加したことと、各文の固定版を示します。
[Wikimedia の利用規約](https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use)・[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)

## Supabase の接続と負荷の記録

本番の Worker は5分ごとに、Supabase の Data API の応答時間、Auth の DB 読み取り結果、Metrics API の CPU 時間・メモリ・ディスク I/O・一時ファイルのカウンターを計測します。通常の進捗同期の読み取りを計測にも使います。Auth は計測専用の存在しない ID を問い合わせるため、`db_lookup_ok: true` の 404 が正常です。Metrics API の失敗、HTTP ステータス、経過時間も記録します。

記録先は既存の Cloudflare KV です。日時は UTC で、14日後に失効します。公開 API からは読めません。

```sh
npx wrangler kv key list --binding PUBLIC_STATS_FALLBACK --remote --prefix db-health/v1/
npx wrangler kv key get 'db-health/v1/<一覧の日時>' --binding PUBLIC_STATS_FALLBACK --remote --text
```

CPU と I/O の累積カウンターは連続する計測値の差を経過時間で割って比較します。Metrics API に含まれない Disk IO Balance は Supabase の Observability → Overview → Database で確認します。

出典を混ぜた分割投入、退避、復元と累積公開の試験手順は [10万件ずつの配布と退避](batch-windows.md) を参照してください。
