<p align="center">
  <img src="assets/hero-cover.jpg" alt="Super Agent for DeepSeek Harness" width="920">
</p>

<h1 align="center">Super Agent for DeepSeek Harness</h1>

<p align="center">
  <a href="README.md">简体中文</a> &nbsp;·&nbsp;
  <a href="README.en.md">English</a> &nbsp;·&nbsp;
  <a href="README.ja.md"><strong>日本語</strong></a> &nbsp;·&nbsp;
  <a href="https://xyt071024.github.io/dsh-superagent-cn/ja/index.html">ドキュメント</a> &nbsp;·&nbsp;
  <a href="https://xyt071024.github.io/dsh-superagent-cn/ja/install.html">導入ガイド</a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md">変更履歴</a>
</p>

<p align="center">
  <a href="https://github.com/xyt071024/dsh-superagent-cn/releases/latest"><img src="https://img.shields.io/badge/Release-v0.4.10-10b981?style=flat-square" alt="Release v0.4.9"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-38bdf8?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-22.19%2B%20%7C%2024%2B-339933?style=flat-square" alt="Node.js">
  <img src="https://img.shields.io/badge/DSH-0.2.2%2B-6366f1?style=flat-square" alt="DeepSeek Harness">
</p>

DeepSeek Harness（DSH）で実際の開発タスクを回していると、だいたい次の 2 つで詰まりやすくなります。

1. **タスクが大きくなると 1 つのチャットでは回らない。** バックエンド修正・UI 調整・テスト追加・ドキュメント確認を全部 1 窓でやると、すぐコンテキストが圧迫されて最初の制約を忘れがちになり、作業も直列で遅くなります。
2. **席を外すと外部の依頼が止まる。** GitHub の Issue / PR、Feishu や QQ のエラー報告、メールの依頼を裏で受けて調査・テストまで回したいものの、無制限にリポジトリ権限や自動返信を開放するのは怖い。

**Super Agent** は、この 2 つをまとめて扱いやすくするためのコミュニティ保守 DSH プラグインです。DeepSeek 公開の `dsh-superagent-prototype` をベースに、日々の実測と不具合修正を重ねてマルチセッション分担・スロット別モデル割り当て・コンテキスト引き継ぎ・複数チャネル連携・マルチプラットフォーム配布まで整えました。

ひとことで言うと、**メイン会話に大きめのタスクを投げると、必要なぶんだけ同じワークスペースのサイドバーに独立チャットを開いて並列処理し、テストと別セッションによるレビューを経てメイン会話へ結果をまとめて返してくれるプラグイン**です。ワークスペース内の自動分担は外部アカウント未設定のまま即使えます。

---


### v0.4.8：トップレベルの新規チャットがそのまま分工を開けるように
- **プリセット切替不要で分工可能**：サイドバーで新規チャットを開くだけで `task_split` などの分工ツールと簡潔な案内が自動で付き、元のファイル・シェルツールもすべて使えます。
- **分工ごとのモデル個別指定**：`divisions[i].model` や `task_send` の `model` で、その分工セッションだけのモデルを切り替えられます。
- **まとめて一度の最終報告**：進捗報告はコンテキストに追記するだけで会話ターンを起動せず、全分工が終端状態に達したときだけ 1 回の統合レポートとして協調チャットを呼びます。検証不合格の再報も同じ `event_id` でも重複判定で消えません。
- **圧縮・引き継ぎの設定項目をパネルに追加**：`archiveMode`・`relayMinTurns`・`globalMaxActive`・`coordinatorThinking` を画面から変更可能に。引き継ぎ時の自動再実行も修正しました。

---

## 実際の使い勝手

DSH ワークスペースで新しいチャットを開き、プリセットを **「Super Agent · 自動分工協調」** に切り替えて普段どおり依頼するだけです。

- ちょっとした質問や小修正はその場ですぐ完了し、無駄に別セッションを開きません。
- 複数パートに分けられる重い作業は、**同じワークスペースのサイドバー**に独立した分担チャットを立ち上げます。途中で個別チャットを開いて追加指示を出しても、メイン会話でまとめを待っても構いません。
- 分担セッション・Agent Teams のチームメイト（`spawn_teammate`）・`present` 納品カードが連動し、プロファイルに公式 Agent Teams 拡張や手元の記憶 / MCP ツールが入っていても衝突せず共存できます。

既定では 1 タスクあたり最大 **5** つの追加分担セッションを許可しますが、上限は自由に調整できます（固定上限なし・ページ切り替え対応）。スロットごとに好きなプロバイダーとモデルを指定でき、**空欄のままにしておけばタスク開始時のメイン会話と同じモデルをそのまま引き継ぎます**。

<p align="center">
  <img src="assets/multi-session-collab.jpg" alt="マルチセッション分担・連携・独立レビュー" width="880">
</p>

---

## 運用で壊れやすい箇所へのガード

<p align="center">
  <img src="assets/architecture-flow.svg" alt="Super Agent ワークフロー構成" width="940">
</p>

複数エージェントを同時に走らせると、だいたい細かい境界で事故が起きます。壊れやすい部分はコード側で押さえています。

- **コード変更の自己承認を禁止。** コード系の作業項目は当該リビジョンに対するテスト実行証跡が必須で、手動検収へのすり替えはサーバー側で拒否されます（ドキュメント・調査系のみ手動検収可）。独立レビューを有効にすると作成者の自己レビューを防ぎ、読み取り専用のレビューセッションが最大 3 ラウンドまで差し戻せます。
- **コンテキスト 60% 到達で自動リレー。** メイン・チケットワーカー・サブエージェント・分担会話のいずれも既定 **60%** で意図・制約・直近の進捗を要約し、新世代セッション（`r1 → r2 → r3`）へ引き継ぎます。古いウィンドウに追記しても最新世代へ自動転送されます。
- **長時間コマンドで詰まらず、無駄な往復も減らす。** バックグラウンドのチケットワーカーはシェル実行 5 秒超でジョブ昇格し外部メッセージを待たせません。自動分担チャットでは前面待機を 20 秒に延ばし、ビルドやテスト、`git` がその場で終わるようにしています。大規模検索はサンプリングと 60 秒タイムアウトで詰まりにくくしています。
- **権限境界・重複送信防止・クラッシュ復旧。** 外部チャネルの受信はコード側の許可リストと権限範囲を通るため、外部コメントや Web 本文から権限昇格できません。外部返信は SQLite の Outbox で確認待ち・送信済み・破棄を管理して二重送信を防ぎ、PID 認識型ディレクトリロックが稼働中インスタンスを守りつつ Windows 強制終了後の再起動も安全に復旧します。

<p align="center">
  <img src="assets/context-relay-engine.jpg" alt="60% コンテキストリレー" width="880">
</p>

---

## 対応チャネルと準備するもの

| 入口 | 必要な準備 |
|---|---|
| **DSH ワークスペースチャット** | 利用可能なモデル設定のみ（外部アカウント未設定のまま即利用可能） |
| **GitHub** | 対象リポジトリと認証情報（`gh` 認証のほか `GH_TOKEN` / `GITHUB_TOKEN` や読み取り専用 `hosts.yml` に自動フォールバック、Issue / PR タイトルと本文の `@` メンション対応） |
| **個人 QQ / WeChat / WeCom** | OneBot 互換ブリッジ（引用参照・画像添付・受信滞留検知に対応） |
| **公式 QQ Bot** | Tencent Open Platform のボット認証情報 |
| **Feishu / メール（Gmail 対応）** | Feishu は `lark-cli`（リッチテキスト・画像・未設定診断対応）、メールは標準 IMAP / SMTP |

**v0.4.8 からチャネルごとに独立して起動**：QQ・WeChat・WeCom・メール・公式 QQ Bot はそれぞれ自身の設定だけを検証し、GitHub ログインの成否に左右されません。これらの設定を保存すると、その場で疎通チェックを実行します。

**QR ログインと OneBot ブリッジについての正直な説明**：個人の QQ / WeChat / WeCom は外部の OneBot 互換ブリッジ経由で接続します。QR コードのスキャンは**ブリッジ側で行うもの**であり、本プラグインはブリッジ本体を同梱せず、QR コードも直接表示しません。NapCat、Lagrange、SnowLuma などのブリッジがすでに動いている環境なら、`endpoint` と `token` を入れるだけで使えます。私聊をリアルタイムに受け取るには `eventEndpoint`（イベント用 WebSocket）も設定してください。

---

**v0.4.8 自動コンテキスト圧縮・引き継ぎと複数セッション協調の完成**：通常のチャットもコンテキスト監視の対象となり、短いタスクは閾値でその場圧縮、長い会話は同じサイドバー内の新しいセッションへ引き継ぎます。引き継ぎ要約はコードが目標・TODO・編集ファイル・テスト結果・制約を直接抽出するため、要約用の追加 LLM 呼び出しは発生しません。上流の依存タスクが失敗しても下流は停止せず、`routing.globalMaxActive` で同時実行セッション数を全体制限します。完了報告はコードで成果ファイルと検証コマンドを確認し、失敗時は最大 2 回まで自動で差し戻します。QQ カードでは内蔵の純プロトコル QQ ブリッジをワンクリックでダウンロードして起動でき（本機の QQ クライアント不要）、QR コード表示とログイン後の自動設定保存に対応します。Feishu は AppID / App Secret を貼るだけで設定できます。

## インストール

### ワンライナー導入（おすすめ）

最新リリースを自動解決して SHA-256 を検証します。既存の `superagent` プロファイルがある場合は自動バックアップのうえ設定・他プラグインを保ったままアップグレードします。

**Windows（PowerShell）：**
```powershell
irm https://xyt071024.github.io/dsh-superagent-cn/install.ps1 | iex
```

**macOS / Linux（Bash）：**
```bash
curl -fsSL https://xyt071024.github.io/dsh-superagent-cn/install.sh | bash
```

### 同梱バンドル / 単体プラグイン（[Releases](https://github.com/xyt071024/dsh-superagent-cn/releases/latest)）

| 対象環境 | 配布ファイル | 起動・導入方法 |
|---|---|---|
| **Windows x64**（Node＋DSH 同梱） | `Super-Agent-Bundled-Windows-x64-v0.4.10.zip` | 解凍して `start.cmd` を実行 |
| **macOS Apple Silicon (arm64)** | `Super-Agent-Bundled-macOS-arm64-v0.4.10.zip` | 解凍して `./start.sh` を実行 |
| **macOS Intel (x64)** | `Super-Agent-Bundled-macOS-x64-v0.4.10.zip` | 解凍して `./start.sh` を実行 |
| **Linux x64** | `Super-Agent-Bundled-Linux-x64-v0.4.10.zip` | 解凍して `./start.sh` を実行 |
| **既存 DSH 環境向け単体プラグイン** | `Super-Agent-Plugin-v0.4.10.tgz` | `dsh plugin add ./Super-Agent-Plugin-v0.4.10.tgz` |

初回起動後はまずモデルを設定し、**Superagent → 設定** で分担上限と日次トークン予算を確認してから、読み取り専用の小さな調査タスクで感触を確かめるのがおすすめです。詳しくは [導入ガイド](https://xyt071024.github.io/dsh-superagent-cn/ja/install.html) をご覧ください。

---

## 検証範囲とあらかじめ知っておきたいこと

各リリース前にクロスプラットフォームの自動テスト、CI、プリフライト検査、Windows 分離環境での新規導入・アップグレード・ロック保護・強制終了復旧・実 DSH 宿主（公式 Agent Teams 共存含む）を検証しています。詳細な件数や SHA-256 は各 [GitHub Release](https://github.com/xyt071024/dsh-superagent-cn/releases/latest) に記載しています。

- **速度と同時実行数は契約モデルの制限に依存します。** 並列スケジューリングはプラグインが行いますが、実スループットやレート制限はモデル API 側次第です。
- **外部ブリッジやアカウント認証は各環境で準備が必要です。** サードパーティ製 OneBot クライアント側の受信不具合は検知・警告できますが、クライアント本体は修復できません。
- **実機環境差：** Linux / macOS 物理デスクトップでのロールバックや商用 API キーでの長時間負荷はご利用環境に合わせてご確認ください。クラウド常時継続・月跨ぎ長期記憶・外部自律ウォッチドッグは本プラグインの範囲外です。

---

## クレジットとライセンス

DeepSeek Harness チーム公開の [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT）をもとにコミュニティが独立保守しています。

- **ライセンス**：[MIT License](LICENSE)
- **リポジトリ**：[xyt071024/dsh-superagent-cn](https://github.com/xyt071024/dsh-superagent-cn)
