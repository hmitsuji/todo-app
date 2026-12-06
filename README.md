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
- 下準備のセッション（Code タブ）へのリンクは、ディスパッチャが to-do リポジトリの `app-state` ブランチに書く `app-state.json` から読む

手元で確かめるときは、`gh auth token` を使う読み取り専用の中継を立てて `http://127.0.0.1:<port>/` で開く
（127.0.0.1 で開くと API を `/gh` 経由にする）。
