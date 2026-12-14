# chobitcal

複数のGoogleカレンダーで、予定の中身を伏せたまま忙しい時間を共有する。各社の担当者は、いつものGoogleカレンダーで本人の空き時間を確認できる。外部の人には予約用リンクを渡せるようにする。

2026年12月14日現在、Google連携・手動同期と定期同期用Workerを実装済み。各利用者が自分専用の同期設定を持ち、元予定ごとに各同期先に1件ずつ作成する。終日予定はすべて対象外。フロントエンドにはSolid 2、UIコンポーネントにはKobalte v2を採用する。その他の仕様は実装前の提案として扱う。

- [同期の仕様と受け入れ条件](docs/mvp-spec.md)
- [シリーズ共通のデザインと画面例](DESIGN.md)
- [公開予約と候補日時の仕様案](docs/scheduling.md)

## 本番

[公開版](https://chobitcal.nanabit.dev/) では各自のGoogleアカウントでログインし、同期したいアカウントを追加する。ログインに使ったGoogleのユーザーIDごとに連携先、設定、同期記録を分離する。

Googleカレンダーに保存済みの「予定あり」とD1の対応記録が一致しない場合、重複防止のため同期を中止する。環境の移行時は元の対応記録と照合する。

双方向で使用する場合は両アカウントを同期元・同期先に指定し、それぞれ書き込みを許可する。初回は自動同期をオフにしたまま件数を確認する。予期しない削除があれば実行しない。

本番コールバックは `https://chobitcal.nanabit.dev/api/oauth/callback`。専用OAuthクライアントと本番用暗号化鍵をWorkerのシークレットに設定済み。ローカルの `.dev.vars` を本番に転用しない。Cloudflareのプロファイルは `nanabit`。別の環境で運用する場合は、`cloudflare.config.ts` のドメイン・D1設定と `package.json` のプロファイルを自分の環境に合わせて変更する。再デプロイは `pnpm exec cf deploy --profile nanabit --mode production --no-provision` に `--dry-run` を付けて対象を確認してから行う。ローカルD1と本番D1を切り替える際にマッピングを重複登録しない。

## ローカル開発

Node.js 26 と pnpm 12 で動作確認。初回は `pnpm install`、起動は `pnpm dev`。テストは `pnpm test`、型チェックと本番ビルドは `pnpm build`。

## Google連携と同期

Google Cloud の開発用と本番用のプロジェクトを分ける。OAuthクライアントを変更した場合は「Googleアカウントを追加」から同じアカウントを選び直す。既存の連携情報を先に解除する必要はない。

Cloudflareの操作にはプロジェクトの `cf` と `--profile nanabit` を使う。開発、ビルド、ローカルD1の各スクリプトに指定済み。開発と本番でD1・OAuthクライアントを分離。ローカルではGoogleへの同期書き込みを停止し、[Google連携](http://127.0.0.1:5173/)と同期プレビューを利用できる。

1. `pnpm install` と `pnpm db:local` を実行する。
2. Google CloudでCalendar APIを有効にし、ウェブアプリ用OAuthクライアントに `http://127.0.0.1:5173/api/oauth/callback` を登録する。Google Auth Platform の Data Access には openid、userinfo.email、calendar.events.owned.readonly、calendar.events.owned を登録する。テスト公開なら管理者と連携するアカウントをテストユーザーに追加する。
3. ルートの `.dev.vars` を次の形式で用意する。TOKEN_KEY は初回だけ `openssl rand -base64 32` で生成し、設定済みの鍵は保持する。鍵を失うと連携のやり直しが必要になる。秘密情報をGitに含めない。
4. `pnpm dev` を起動し、[Google連携](http://127.0.0.1:5173/?google)で管理者ログイン後にGoogleアカウントを追加する。ログインは本人確認のみ。連携時に `calendar.events.owned.readonly` を求め、メインカレンダーだけを読む。
5. 以下は本番での操作。同期先だけ「書き込みを許可」で同じアカウントを再選択する。Googleの許可範囲は所有する全カレンダーの予定（`calendar.events.owned`）。アプリが操作するのはメインカレンダーに作成する管理対象のブロックのみ。連携だけでは書き込まない。
6. 同期元・同期先を選び「件数を確認」する。初回の「設定を保存」は方向のみを保存する。「今すぐ同期」から直接、未許可の同期先の確認と件数プレビューに進むこともできる。確認画面で「同期を実行」を押すと実際のカレンダーに反映される。差分変更時は件数を確認し直す。
7. デプロイ環境では明示的に自動同期を選ぶと、初回成功後に5分間隔のトリガーで実行する。一時停止は生成済みブロックを残す。解除前は対象の両チェックを外し、件数確認と同期で未来・進行中の管理対象を削除する。

```dotenv
APP_ORIGIN=http://127.0.0.1:5173
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
ADMIN_EMAIL= # ローカルプレビューのログイン制限にのみ使用
TOKEN_KEY=
```

D1に保存するのは認証セッション、一時的なOAuth状態、Googleアカウント識別子・メールアドレス、暗号化した更新トークン、同期方向、生成ブロックの対応ID・管理印・時刻、同期状態。予定本文や予定一覧は保存しない。解除はアプリ側の連携情報を削除する。Google側で権限も取り消す場合はGoogleアカウントの接続管理から行う。
