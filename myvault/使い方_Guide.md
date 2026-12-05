# マイ保管庫 MyVault v1 使い方

バージョン 1.1.0（2026-12-05）／ 対象: ①写真・動画 ②クリップ ③日経 ＋ 閲覧 ＋ Evernote（過去）

## できること
| 機能 | 内容 | 保存先（マイドライブ / マイ保管庫_MyVault / …） |
|---|---|---|
| ① 写真・動画 | 撮影日時を読み取り `YYYYMMDD_HHMMSS.拡張子` に変更して保存。読めないものは更新日時を使い `_日時推定` を付ける。同じ名前があれば `_2` を付ける | `01_写真動画_Media/年/年-月/` |
| ② クリップ | URL・タイトル・抜粋・メモ・画像/PDF を Markdown で保存。保存先フォルダを選べる（前回の保存先を記憶） | `02_クリップ_Clips/選んだフォルダ/YYYYMMDD_タイトル.md` |
| ③ 日経 | URL が nikkei.com なら自動で日経扱い。見出しの「日本経済新聞」表記は自動で除去 | `03_日経_Nikkei/年/日経新聞_YYYYMMDD_見出し.md` |
| Evernote（過去） | 「Evernote を開く（Web）」ボタン、移行済みノートのノートブック一覧・全文検索 | `90_Evernote移行_Evernote/ノートブック名/年/` |
| 閲覧 | フォルダをたどって表示。Markdown は添付画像ごと表示。旧 DriveClipper の `WebClips` も表示 | — |

※ ③で保存できるのは URL・見出し・共有テキスト・スクリーンショットまで（記事本文は有料会員の認証が必要なため取得しない）。

## 共有メニューから保存する
- **Android**：アプリをホーム画面にインストール → 日経アプリ・Chrome・Googleフォトの「共有」→「マイ保管庫」。写真だけなら①、URL があれば②③の画面が開く
- **iPhone / iPad**：ショートカット App で作成（手順はアプリの「設定」画面にあり、URL のコピーボタン付き）
- **PC（Chrome / Edge）**：「設定」画面のブックマークレットをブックマークに登録

## セキュリティ
- 権限は **drive.file（アプリが作ったファイルだけ）**。Drive のほかのファイルは読めない
- ログイン情報（アクセストークン）はメモリ内だけに保持し、端末に保存しない
- 無操作 15 分（設定で変更可）で自動ロック、右上の「ロック」で即ロック
- CSP で通信先を Google の API に限定。外部スクリプトは読み込まない
- 表示する Markdown は DOMPurify で無害化し、外部画像は読み込まずリンクにする

## 公開先
 `https://sakaguchinao10-cyber.github.io/drive-clipper-pwa/myvault/`
既存 PWA と同じオリジン・同じ OAuth クライアント ID のため、GCP の設定変更は不要の見込み。

## 次の段階（予定）
1. ④⑨ セキュア保存＋生体認証（パスキー PRF＋復旧キー）
2. ⑤⑥ 会計・購入履歴の台帳（Google スプレッドシート）
3. ⑧ Evernote の順次移行（移行スクリプト：Evernote移行_EvernoteMigrate）
4. 権限 B／C への切り替え（必要になった時点で相談）

## ファイル構成
`index.html`（画面）／`style.css`／`app.js`（本体）／`media-date.js`（撮影日時の読み取り）／`sw.js`（オフライン用キャッシュ・Android 共有の受け取り）／`manifest.webmanifest`／`vendor/`（marked, DOMPurify）／`icons/`
文字コードは UTF-8（Web と Drive の Markdown の標準のため）。フォントは日本語字形（ヒラギノ／游ゴシック／Noto Sans JP）を指定。
