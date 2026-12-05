# 10万件ずつの配布と退避

この手順は複製DBでの切り替え試験に使います。1回の枠は通常文の持ち越し・退避済みの文の復元・新規投入の合計です。上限10万件で8,000件を持ち越す場合、さらに2,000件を復元する場合、新規投入は最大90,000件です。原本は出典・版・文ID・タスク・タスク版から作ったハッシュ順に選び、選んだ後に出典ごとにまとめて取り込みます。gold・holdout は従来の別枠です。

## 次の回を準備する

原本、世代ごとのディレクトリと生成SQLには非公開データが含まれます。運営用の非公開ストレージに保管してください。計画には取り込みと同じNode.js環境と依存パッケージを使います（初回は `npm ci`）。原本の JSONL は既存の `ops import` と同じ形式です。`private/sources.json` には次のように登録します。相対パスの基準はこのファイルの場所です。

```json
[
  {"dataset":"jawiki","revision":"local-2025-02-04-v1","path":"jawiki/samples.jsonl"},
  {"dataset":"real-persona-chat","revision":"v1.0.0-28d0b6b-readings-v1","path":"dialogue/samples.jsonl"}
]
```

運用中の大きなテーブルに索引を作る際は、`20261205000350_window_lookup_indexes.sql` の各索引を先に同じ名前・定義で `CREATE INDEX CONCURRENTLY` により作成できます。対象の複製DBにマイグレーションを適用し、通常の進捗集計が追いついた時点で実行します。以下の `psql` はすべて同じ複製DBを指すように設定します。

```sh
umask 077
psql -XAtq -v ON_ERROR_STOP=1 -f scripts/batches/inventory.sql > private/inventory.jsonl
python3 scripts/batches/window.py plan --sources private/sources.json \
  --inventory private/inventory.jsonl --output private/window-01 --capacity 100000
python3 scripts/batches/window.py verify private/window-01
```

2回目以降は `plan` に `--previous private/window-01` のように直前の回を渡します。前回の投入・復元・持ち越しがDBから欠けている場合、途中で切れた入力、原本の衝突、前回ファイルのハッシュ不一致では停止します。

| ファイル | 内容 |
| --- | --- |
| `carry.jsonl` | 現在のDBに残す通常文。未着手、有効な貸出、検証・再判定待ち、集計待ちを含む |
| `restore.jsonl` | 過去の退避記録から今回復元する文。退避と同じトランザクションで復元 |
| `admit.jsonl` | 今回追加できる文。持ち越しが上限と同数なら0件。上限を超える計画は停止 |
| `retire.jsonl` | 今回退避する文と、その文の提出・同意版・判定・貢献集計の記録 |
| `archive.jsonl` | 過去の回を含む累積退避記録。文IDと各記録の関連を保持 |
| `manifest.json` | 各ファイルの件数・SHA-256、容量、前の世代のマニフェストのSHA-256 |

修正なしで追加検証が予定されていない文は `checked` のまま退避できます。公開上の状態だけでは退避を決めません。

## 複製DBで入れ替える

世代ディレクトリを非公開ストレージに保存し、別の場所へ読み戻して `verify` で照合します。以下の切り替えSQLは照合した文に属する行を削除するので、運用中のDBへの適用前に複製で容量・所要時間を測ってください。退避中は対象文とその記録を行単位でロックします。抽選枠の詰め直しは独立した短いトランザクションで実行し、この間は仕事の追加・更新が待たされます。実行中の貸出は持ち越され、切り替え完了後も同じIDで提出できます。

```sh
python3 scripts/batches/window.py rotate-sql private/window-01 private/rotate.sql
psql -X -f private/rotate.sql
npm run ops -- import-window private/window-01
```

`ops` の接続先もこの複製に設定します。切り替え直前に、対象の文・判定・同意を再照合します。変更されていればトランザクション全体が取り消されます。同じ回の切り替えを再実行できます。取り込みは100件単位で、すでに取り込んだ行の再送には枠を消費しません。古い回や上限超過の取り込みはDBで拒否します。gold・holdoutの追加はこれまでどおり出典を一時停止して `ops import` を使えます。通常文との混在は拒否され、品質確認用の文は通常文の残枠を消費しません。

切り替えは参加者別・出典別の累積件数を保持します。本人の修正履歴用には過去の提案を参加者あたり最大100件保持し、現在の掲載条件と現役分を合わせて新しい順に表示します。

## 日次公開の切り替え順

1. PRをマージすると、GitHub Actions は既定の `legacy` モードで従来の公開を続けます。
2. DBのマイグレーションを適用し、Workerを更新します。両出典の `reading-export?publication=1` が出典・版に加えて `generation: null` と整数の `evidence_epoch` を返すことを確認します。
3. GitHub Actions のリポジトリ変数 `CORPUS_PUBLICATION_PROTOCOL` を `window-v1` に設定し、アーカイブ未指定で公開ジョブを手動実行します。このモードは世代や同意の版が欠けた応答を拒否します。
4. この実行が成功したら、初回の世代切り替えと公開用ファイルの指定に進みます。

## Hugging Face に累積結果を配布する

`publication-input` が非公開記録から、公開用の本文・読み・判定に必要な項目を抽出します。生成したファイルも公開ジョブが出典の現在の公開許可を確認するまで非公開で保管します。

```sh
python3 scripts/batches/window.py publication-input private/window-01 private/publication.jsonl
```

生成結果の SHA-256 を `DIGEST` として、ファイルを非公開R2バケットの `publication/DIGEST.jsonl` に置きます。GitHub Actions の変数 `CORPUS_R2_ACCOUNT`、`CORPUS_ARCHIVE_BUCKET`、`CORPUS_ARCHIVE_SHA256` と、読み取り用のシークレット `CORPUS_ARCHIVE_ACCESS_KEY`、`CORPUS_ARCHIVE_SECRET_KEY` を使います。Actionsに渡す資格情報の読み取り範囲には公開用ファイルだけを含めてください。運営用アーカイブは別の非公開バケット等に保管します。

ピン留めしたファイルの世代IDをDBの各ページと照合し、アップロード直前にも出典の許可・世代・証拠の無効化状況を再確認します。日次ジョブは出典ごとに独立して生成と最終照合を行い、該当する `data.jsonl`、マニフェスト、カードを同じコミットで更新します。例えばRealPersonaChatが404でも、Wikipediaで公開同意が取り消された修正候補は次のWikipediaの更新で削除されます。復元済みの文には現役の判定を使い、現役側で判定が無効になった文は公開から外します。出典の取り下げはDBの公開設定変更後に同じジョブを手動実行すると反映されます。明示的な取り下げでは該当ファイルとカードのリンクを外し、別の出典の取得に失敗した場合は、独立したジョブが取り下げ対象を再確認します。明示的な取り下げを再確認できた出典だけを削除し、取得に失敗した出典の既存ファイルは保持します。通常の公開ジョブには取得失敗が記録されます。

## 運営用リリースを発行する

世代運用中は `ops release` の末尾に現役世代のディレクトリを渡します。既存のSupabase接続設定に加え、同じDBを指す `psql` 用の接続設定（`PGHOST`、`PGDATABASE`、`PGUSER` 等）を使います。

```sh
npm run ops -- release "$DATASET_ID" v2 training private/release-v2 private/window-05
```

対象出典の退避済み検証結果をトランザクション内の一時表に読み、現在の公開許可、無効になった証拠、現役側との重複を確認して版を確定します。`training`・`corpus`・`diff` の許可と出力項目は従来と同じです。すでに確定した版は元の内容を取得できます。世代運用前は引き続きディレクトリ指定を省略できます。

## 復元と再判定

現在のDBと同じ系統の複製に、共有の参加者・貸出・セッション・提出記録が残っている必要があります。世代ファイルはプロジェクト全体のバックアップと併せて保管してください。

復元対象の文IDを1行に1件ずつ `private/reopen.txt` に入れ、計画時に指定します。すでに現役の文は持ち越し、退避済みの文には新規投入より先に枠を割り当てます。

```sh
python3 scripts/batches/window.py plan --previous private/window-05 --sources private/sources.json \
  --inventory private/inventory.jsonl --restore-ids private/reopen.txt --output private/window-06
python3 scripts/batches/window.py rotate-sql private/window-06 private/reopen.sql
psql -X -f private/reopen.sql
npm run ops -- import-window private/window-06
```

計画外の部分復元には `restore-sql --samples` または `--round` が使えます。計画済みの新規投入枠を引いた残りが上限です。選択オプションを付けない全件復元では、すでに復元済みの文は原文・出典・IDなどの一致を照合し、現在の判定、訂正履歴、貢献集計を保持します。残りの文が空き枠に収まれば、そのまま復元できます。

配布を停止した調査用の複製で、現役枠を超えて全世代の記録を展開する場合は、次の手順を使います。`CLONE_DATABASE_URL` に複製の接続先を指定してください。復元後の複製には現役の世代設定がなくなります。複製には現役分と未復元分を合わせて格納する容量が必要です。

```sh
python3 scripts/batches/window.py restore-sql private/window-06 private/full-clone.sql --full-clone
psql -X --dbname="$CLONE_DATABASE_URL" -f private/full-clone.sql
```

一致判定を訂正する際は `ops inspect` で対象の文と回答を確認し、対象の `sample_id`、`task_type`、`task_version`、`reviewer`、`adjudicate: true`、訂正後の `result` を指定して `npm run ops -- review private/review.json` を実行します。指定した文の現在の回答2件に対して訂正が適用され、次回の公開と新しいリリースに反映されます。参加者のほかの回答はそのまま有効です。

参加者を無効化した場合、その回答を根拠とする退避済みの判定は次のHF公開・新規リリースから除外されます。再判定には運営用アーカイブから対象IDを抽出します。

```sh
python3 scripts/batches/window.py affected private/window-05 "$CONTRIBUTOR_ID" > private/affected.txt
python3 scripts/batches/window.py plan --previous private/window-05 --sources private/sources.json \
  --inventory private/inventory.jsonl --restore-ids private/affected.txt --output private/window-06
```

部分復元済みの文は現役側で無効化されるので、対象IDリストから外してください。対象が空き枠より多い場合はIDリストを分割して処理します。復元時に取り消し済みの回答を無効にし、残った回答から判定を計算し直します。再度配布できる仕事と貢献集計にも反映します。

## 容量試験で見る値

100万件は原本の規模です。Supabaseには文に属する行を退避できても、共有の提出ペイロード・参加者・セッション等が蓄積します。切り替えの作業領域、WAL、インデックスの大きさ、通常の配布・提出とAuthの待ち時間を含めて、複製DBで最低2回の入れ替えを測ります。件数の上限とSupabase Freeのディスク容量にはそれぞれ別の制約があります。
