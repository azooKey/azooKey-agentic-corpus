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
- config_name: verified
  default: true
  data_files: data.jsonl
- config_name: pending
  data_files: pending.jsonl
- config_name: real_persona_chat_verified
  data_files: real-persona-chat/data.jsonl
- config_name: real_persona_chat_pending
  data_files: real-persona-chat/pending.jsonl
---

# azooKey Agentic Corpus

[azooKey Agentic Corpus](https://corpus.azookey.com/) に投稿された、日本語 Wikipedia と RealPersonaChat v1.0.0 の読みの修正です。

| 出典 | 検証・採用済み | 検証中 | 件数と版情報 |
| --- | --- | --- | --- |
| 日本語 Wikipedia | [data.jsonl](data.jsonl) | [pending.jsonl](pending.jsonl) | [manifest.json](manifest.json) |
| RealPersonaChat v1.0.0 | [data.jsonl](real-persona-chat/data.jsonl) | [pending.jsonl](real-persona-chat/pending.jsonl) | [manifest.json](real-persona-chat/manifest.json) |

`text` はタスクに提示した対象文全体で、`reading` は同じ文全体に対応する読みです。`source_sample_id` は抜粋の識別子、`source_group_id` は記事の固定版や対話ファイルへのリンクです。各行に `task_version`、`quality_control_version`、`status` も含まれます。

検証・採用済みの修正は `accepted`、検証中の修正案は `pending_verification`（検証待ち）または `under_review`（レビュー中）です。採否が確定した案は最新版の `pending.jsonl` から外れます。特定の版を利用するときは、Hugging Face のコミット ID で版を固定してください。

## 出典とライセンス

- **日本語 Wikipedia**。記事の執筆者による本文を抜粋し、マークアップの除去と空白の整理を行いました。記事と執筆者の履歴は、各行の固定版リンクから確認できます。
- **RealPersonaChat v1.0.0**。Sanae Yamashita、Koji Inoue、Ao Guo、Shota Mochizuki、Tatsuya Kawahara、Ryuichiro Higashinaka が公開したコーパスから対話の発話を抜粋し、空白を整理しました。論文は [RealPersonaChat: A Realistic Persona Chat Corpus with Interlocutors’ Own Personalities](https://aclanthology.org/2023.paclic-1.85/) です。[使用した公開版のソースとライセンス](https://github.com/nu-dialogue/real-persona-chat/tree/28d0b6b3865b29cabc26c230a2db37cdf315e937)

どちらの成果物も [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) で公開します。各出典の版、帰属表示、ファイルの件数とハッシュは、それぞれのマニフェストで確認できます。

[実装と運用手順](https://github.com/azooKey/azooKey-agentic-corpus)
