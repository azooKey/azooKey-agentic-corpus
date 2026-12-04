---
license: cc-by-sa-4.0
language:
- ja
tags:
- japanese
- reading-annotation
- wikipedia
- dialogue
configs:
- config_name: jawiki
  default: true
  data_files: jawiki/data.jsonl
- config_name: real-persona-chat
  data_files: real-persona-chat/data.jsonl
---

# azooKey Agentic Corpus

[azooKey Agentic Corpus](https://corpus.azookey.com/) に投稿された、日本語 Wikipedia と RealPersonaChat v1.0.0 の読みの修正です。

| 出典 | 読みの修正案 | 件数と版情報 |
| --- | --- | --- |
| 日本語 Wikipedia | [jawiki/data.jsonl](jawiki/data.jsonl) | [jawiki/manifest.json](jawiki/manifest.json) |
| RealPersonaChat v1.0.0 | [real-persona-chat/data.jsonl](real-persona-chat/data.jsonl) | [real-persona-chat/manifest.json](real-persona-chat/manifest.json) |

`text` はタスクに提示した対象文全体で、`reading` は同じ文全体に対応する読みです。`source_sample_id` は抜粋の識別子、`source_group_id` は記事の固定版や対話ファイルへのリンクです。各行に `task_version`、`quality_control_version`、`status` も含まれます。

各行は1つの修正案です。`status` が `checked` の案は、参加者が読みを確認して提案し、検証待ちまたはレビュー中です。同じ文に複数の読みの案が載ることがあります。`verified` は検証を経て採用された読みです。採否が決まると、次の更新で採用された案が `verified` になり、不採用の案は最新版から外れます。

検証済みの修正だけを利用するには、対象の `data.jsonl` から `status == "verified"` の行を選んでください。特定の版を利用するときは Hugging Face のコミット ID で版を固定できます。

## 出典とライセンス

- **日本語 Wikipedia**。記事の執筆者による本文を抜粋し、マークアップの除去と空白の整理を行いました。記事と執筆者の履歴は、各行の固定版リンクから確認できます。
- **RealPersonaChat v1.0.0**。Sanae Yamashita、Koji Inoue、Ao Guo、Shota Mochizuki、Tatsuya Kawahara、Ryuichiro Higashinaka が公開したコーパスから対話の発話を抜粋し、空白を整理しました。論文は [RealPersonaChat: A Realistic Persona Chat Corpus with Interlocutors’ Own Personalities](https://aclanthology.org/2023.paclic-1.85/) です。[使用した公開版のソースとライセンス](https://github.com/nu-dialogue/real-persona-chat/tree/28d0b6b3865b29cabc26c230a2db37cdf315e937)

どちらの成果物も [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) で公開します。各出典の版、帰属表示、ファイルの件数とハッシュは、それぞれのマニフェストで確認できます。

[実装と運用手順](https://github.com/azooKey/azooKey-agentic-corpus)
