# To Do アプリ

GitHub Issues（`hmitsuji/to-do`）と Projects「to-do」を、スマホから見て動かすための PWA。
サーバーはなく、画面（このリポジトリ）を GitHub Pages で配り、データは端末から GitHub API を直接読む。
To Do の中身はこのリポジトリには入らない（to-do リポジトリは非公開のまま）。

- 開く: https://hmitsuji.github.io/todo-app/ （Safari の共有 →「ホーム画面に追加」でアプリになる）
- 初回だけ GitHub のトークン（`repo`・`project`）を入れる。端末の localStorage にだけ保存する
- 送る・完了・やめる・Claude にやってもらうは、イシューに `/送って` `/完了` `/やめ` `/c <指示>` をコメントし、
  常時オン端末 (Air) のディスパッチャ（3分ごと）が処理する。Status・期限・時刻だけは直接書き換える
- 通知（Web Push）: 設定の「この端末で通知を受け取る」で、端末の購読を to-do リポジトリの `app-state` ブランチの
  `push-subscriptions.json` に書く。送るのは Air の `claude-dotfiles/always-on/todo-runner/push.py`（鍵は Air の `~/.config/todo-push/vapid.pem`、
  公開鍵は `app.js` の `VAPID_PUBLIC`）。確認待ち・答え待ち・送信・返信（📩）・朝のまとめで届く。iPhone はホーム画面に追加したアプリからだけ受け取れる
- 添付: To Do の詳細（Claude にやってもらう）と登録画面で、写真・カメラ・ファイルを複数選べる（1ファイル 25MB まで）。MBP では画面にドラッグ＆ドロップするか、⌘+V で貼り付けても付けられる（スクリーンショット・Finder でコピーしたファイル）。
  `attach.js` が Contents API で to-do リポジトリの `attachments` ブランチの `attachments/<イシュー番号>/<日時>-<ファイル名>` に置き
  （ブランチがなければ README だけの別系統のブランチとして作る）、`/c` のコメント（登録なら本文の最後）に `📎 添付` としてリンクを付ける。
  Air の todo-run が `gh api` で `~/.cache/todo-attachments/<番号>/` に落として読む。途中で失敗したときは、置けたものは置き直さない
  （登録は二重に作らず、ボタンが「添付をやり直す」になる）
- 見た目は「ゲーム」（既定）と「若葉」を設定で切り替えられる。ゲームでは、ホームのタブにナビゲーターの「ミツバ」（`chara/` の立ち絵。Codex の画像生成で描き、背景を抜いた WebP）が大きく立ち、
  期限切れ・今日が期限・新着・答え待ち・確認待ちをセリフで知らせる（押すと次へ。状況で表情が変わる）。「完了」を押すとミツバが喜ぶ演出が出る。やることのリスト・カンバンは「やること」のタブ（`#/todo`）。若葉ではホームのタブは出さない
- 下準備のセッション（Code タブ）へのリンクは、ディスパッチャが to-do リポジトリの `app-state` ブランチに書く `app-state.json` から読む

手元で確かめるときは、`gh auth token` を使う読み取り専用の中継を立てて `http://127.0.0.1:<port>/` で開く
（127.0.0.1 で開くと API を `/gh` 経由にする）。
