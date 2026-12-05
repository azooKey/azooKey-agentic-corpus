# 10万件ずつの配布と退避

この手順は複製DBでの切り替え試験に使います。1回の枠は通常文の持ち越しと新規投入の合計です。上限10万件で8,000件を持ち越す場合、新規投入は最大92,000件です。原本は出典・版・文ID・タスク・タスク版から作ったハッシュ順に選び、選んだ後に出典ごとにまとめて取り込みます。gold・holdout は従来の別枠です。

## 次の回を準備する

原本、世代ごとのディレクトリと生成SQLには非公開データが含まれます。運営用の非公開ストレージに保管してください。原本の JSONL は既存の `ops import` と同じ形式です。`private/sources.json` には次のように登録します。相対パスの基準はこのファイルの場所です。

```json
[
  {"dataset":"jawiki","revision":"local-2025-02-04-v1","path":"jawiki/samples.jsonl"},
  {"dataset":"real-persona-chat","revision":"v1.0.0-28d0b6b-readings-v1","path":"dialogue/samples.jsonl"}
]
```

対象の複製DBにマイグレーションを適用し、通常の進捗集計が追いついた時点で実行します。以下の `psql` はすべて同じ複製DBを指すように設定します。

```sh
umask 077
psql -XAtq -v ON_ERROR_STOP=1 -f scripts/batches/inventory.sql > private/inventory.jsonl
python3 scripts/batches/window.py plan --sources private/sources.json \
  --inventory private/inventory.jsonl --output private/window-01 --capacity 100000
python3 scripts/batches/window.py verify private/window-01
```

2回目以降は `plan` に `--previous private/window-01` のように直前の回を渡します。前回の投入や持ち越しがDBから欠けている場合、途中で切れた入力、原本の衝突、前回ファイルのハッシュ不一致では停止します。

| ファイル | 内容 |
| --- | --- |
| `carry.jsonl` | 現在のDBに残す通常文。未着手、有効な貸出、検証・再判定待ち、集計待ちを含む |
| `admit.jsonl` | 今回追加できる文。持ち越しが上限以上なら0件 |
| `retire.jsonl` | 今回退避する文と、その文の提出・同意版・判定・貢献集計の記録 |
| `archive.jsonl` | 過去の回を含む累積退避記録。文IDと各記録の関連を保持 |
| `manifest.json` | 各ファイルの件数・SHA-256、容量、前の世代のマニフェストのSHA-256 |

修正なしで追加検証が予定されていない文は `checked` のまま退避できます。公開上の状態だけでは退避を決めません。

## 複製DBで入れ替える

世代ディレクトリを非公開ストレージに保存し、別の場所へ読み戻して `verify` で照合します。以下の切り替えSQLは照合した文に属する行を削除するので、運用中のDBへの適用前に複製で容量・所要時間を測ってください。トランザクション中は対象テーブルの書き込みが待たされます。実行中の貸出は持ち越され、切り替え完了後も同じIDで提出できます。

```sh
python3 scripts/batches/window.py rotate-sql private/window-01 private/rotate.sql
psql -X -f private/rotate.sql
npm run ops -- import-window private/window-01
```

`ops` の接続先もこの複製に設定します。切り替え直前に、対象の文・判定・同意を再照合します。変更されていればトランザクション全体が取り消されます。同じ回の切り替えを再実行できます。取り込みは100件単位で、すでに取り込んだ行の再送には枠を消費しません。古い回や上限超過の取り込みはDBで拒否します。

切り替えは参加者別・出典別の累積件数を保持します。本人の修正履歴用には過去の提案を参加者あたり最大100件保持し、現在の掲載条件と現役分を合わせて新しい順に表示します。

## Hugging Face に累積結果を配布する

`publication-input` が非公開記録から、公開用の本文・読み・判定に必要な項目を抽出します。生成したファイルも公開ジョブが出典の現在の公開許可を確認するまで非公開で保管します。

```sh
python3 scripts/batches/window.py publication-input private/window-01 private/publication.jsonl
```

生成結果の SHA-256 を `DIGEST` として、ファイルを非公開R2バケットの `publication/DIGEST.jsonl` に置きます。GitHub Actions の変数 `CORPUS_R2_ACCOUNT`、`CORPUS_ARCHIVE_BUCKET`、`CORPUS_ARCHIVE_SHA256` と、読み取り用のシークレット `CORPUS_ARCHIVE_ACCESS_KEY`、`CORPUS_ARCHIVE_SECRET_KEY` を使います。Actionsに渡す資格情報の読み取り範囲には公開用ファイルだけを含めてください。運営用アーカイブは別の非公開バケット等に保管します。

ピン留めしたファイルの取得と照合に成功すると、既存の日次ジョブが出典別の `data.jsonl` を生成します。復元済みの文には現役の判定を使い、現役側で判定が無効になった文は公開から外します。出典の取り下げはDBの公開設定変更後に同じジョブを手動実行すると反映されます。明示的な取り下げでは該当ファイルとカードのリンクを外し、不明な出典や通信エラーは取得失敗として扱います。

## 復元と再判定

現在のDBと同じ系統の複製に、共有の参加者・貸出・セッション・提出記録が残っている必要があります。世代ファイルはプロジェクト全体のバックアップと併せて保管してください。

```sh
python3 scripts/batches/window.py restore-sql private/window-05 private/reopen.sql --round private/window-02
psql -X -f private/reopen.sql
```

この例では第2回で退避した文を選び、最新の第5回の記録から復元します。`--round` を省くと累積アーカイブ全体を復元します。復元時には出典と同意版を照合し、過去に集計済みの貢献を二重加算しません。訂正には既存の `ops inspect`・`ops review` を使います。部分復元後に集計を更新し、訂正が入ったDBを基に次の回を準備して新しい公開ファイルを生成します。

## 容量試験で見る値

100万件は原本の規模です。Supabaseには文に属する行を退避できても、共有の提出ペイロード・参加者・セッション等が蓄積します。切り替えの作業領域、WAL、インデックスの大きさ、通常の配布・提出とAuthの待ち時間を含めて、複製DBで最低2回の入れ替えを測ります。件数の上限とSupabase Freeのディスク容量にはそれぞれ別の制約があります。
