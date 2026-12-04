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

[azooKey Agentic Corpus](https://corpus.azookey.com/) で読みを確認した、日本語 Wikipedia と RealPersonaChat v1.0.0 の文を1文1行で配布します。初期の読みをそのまま使える文も含みます。

| 出典 | 本文と読み | 件数と版情報 |
| --- | --- | --- |
| 日本語 Wikipedia | [jawiki/data.jsonl](jawiki/data.jsonl) | [jawiki/manifest.json](jawiki/manifest.json) |
| RealPersonaChat v1.0.0 | [real-persona-chat/data.jsonl](real-persona-chat/data.jsonl) | [real-persona-chat/manifest.json](real-persona-chat/manifest.json) |

各行の `text` は対象文全体、`initial_reading` は機械が付けた元の読みです。`verdict` が `correct`（修正なし）の行では、`reading` に元の読みをそのまま収録します。`incorrect` の行では修正後の読みを収録します。

`status` は確認段階を表します。`checked` は最初の判定が提出された文、`verified` は別の参加者の確認などを経て判定が確定した文です。読みを一つに決められない文や判定対象外の文も収録し、`reading` を `null` とします。判定の確定前は `verdict` も `null` の場合があります。公開可能な検証中の修正候補は同じ行の `proposed_readings` に入ります。

検証済みの本文・読みの組を使う場合は `status == "verified"` かつ `reading != null` の行を選んでください。`source_sample_id` は文の識別子、`source_group_id` は出典の固定版リンクです。特定の版を利用するときは Hugging Face のコミット ID で固定できます。

## 出典とライセンス

- **日本語 Wikipedia**。記事の執筆者による本文を抜粋し、マークアップの除去と空白の整理を行いました。記事と執筆者の履歴は、各行の固定版リンクから確認できます。
- **RealPersonaChat v1.0.0**。Sanae Yamashita、Koji Inoue、Ao Guo、Shota Mochizuki、Tatsuya Kawahara、Ryuichiro Higashinaka が公開したコーパスから対話の発話を抜粋し、空白を整理しました。論文は [RealPersonaChat: A Realistic Persona Chat Corpus with Interlocutors’ Own Personalities](https://aclanthology.org/2023.paclic-1.85/) です。[使用した公開版のソースとライセンス](https://github.com/nu-dialogue/real-persona-chat/tree/28d0b6b3865b29cabc26c230a2db37cdf315e937)

どちらの成果物も [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) で公開します。各出典の版、帰属表示、ファイルの件数とハッシュは、それぞれのマニフェストで確認できます。

[実装と運用手順](https://github.com/azooKey/azooKey-agentic-corpus)
