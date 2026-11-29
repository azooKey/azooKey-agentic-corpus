---
license: cc-by-sa-4.0
language:
- ja
tags:
- japanese
- reading-annotation
- wikipedia
configs:
- config_name: verified
  default: true
  data_files: data.jsonl
- config_name: pending
  data_files: pending.jsonl
---

# azooKey Agentic Corpus

[azooKey Agentic Corpus](https://corpus.azookey.com/) に投稿された、日本語 Wikipedia の抜粋と対応する読みの修正案です。

| ファイル | 内容 | `status` |
| --- | --- | --- |
| [`data.jsonl`](data.jsonl) | 判定の一致や追加レビューで確定した読みの修正 | `accepted` |
| [`pending.jsonl`](pending.jsonl) | 検証中の読みの修正案 | `pending_verification` または `under_review` |

`text` はタスクに提示した対象文全体で、`reading` は同じ文全体に対応する読みです。`source_sample_id` は抜粋の識別子、`source_group_id` は記事の固定版リンクです。各行に `task_version`、`quality_control_version`、`status` も含まれます。

対象文は日本語 Wikipedia の執筆者による記事から抜粋し、抽出時にマークアップの除去や空白の整理を行いました。記事と執筆者の履歴は各行の固定版リンクから確認できます。データは [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) で公開します。

採否が確定した案は最新版の `pending.jsonl` から外れます。件数とファイルのハッシュは [`manifest.json`](manifest.json) に記録しています。特定の版を再利用するときは、Hugging Face のコミット ID で版を固定してください。

[実装と運用手順](https://github.com/azooKey/azooKey-agentic-corpus)
