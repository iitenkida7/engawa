# engawa（縁側）

[English](./README.md) ｜ **日本語**

**ブラウザだけで使える、社内向けの仮想オフィス。**

🌐 **紹介ページ: [iitenkida7.github.io/engawa/ja](https://iitenkida7.github.io/engawa/ja/)（[English](https://iitenkida7.github.io/engawa/)）**　｜　📖 [技術読本](https://iitenkida7.github.io/engawa/reader/)（[English](https://iitenkida7.github.io/engawa/reader/en.html)）　｜　🗺️ [マップ JSON 仕様](https://iitenkida7.github.io/engawa/map/)（[English](https://iitenkida7.github.io/engawa/map/en.html)）

2D マップ上でアバターを動かし、誰かに近づくと自動で音声・映像・画面共有がつながります。
Slack のハドルや Gather.town のような「ちょっと話しかける」体験を、軽量・低コストで実現することを目指したツールです。

```
        ┌─────────────────────────────────────────┐
        │   . . . . . . . . . . . . . . . . . . .   │
        │        (•‿•) ───近づくと通話──→ (^_^)      │
        │         あなた                  田中さん    │
        │   . . . . . . . . . . . . . . . . . . .   │
        └─────────────────────────────────────────┘
```

---

## 🍵 名前の由来

> 縁側は、家の内と外のあいだにある板の間。
> 用がなくても腰掛けられて、通りかかった人となんとなく言葉を交わす——そんな場所でした。
>
> リモートワークで失われがちな「ばったり会って、ちょっと話す」を、画面の中に取り戻したい。
> engawa は、誰かのとなりに気軽に居られる、オフィスの縁側です。

---

## ✨ 主な機能

| | 機能 | 説明 |
|---|---|---|
| 🚶 | アバター移動 | 矢印キー / `h` `j` `k` `l`（vim 配列）でマップ上を歩く。クリックした場所へ自動で歩くことも可能 |
| 🔊 | 近接音声通話 | 一定距離まで近づくと自動で音声がつながる（離れると自動で切断） |
| 📷 | ビデオ通話 | カメラ ON で顔出し。話している人は枠が光る |
| 🖥 | 画面共有 | ワンクリックで共有。小窓 / サイドパネル / 全画面を切り替え可能 |
| 🪟 | 共有中も顔が見える | 画面共有を始めると相手の顔タイルが常に最前面の小窓に出る（Chrome / Edge。シングルディスプレイ向け）。⋯メニューの「🪟 画面共有中に顔を小窓に出す」にチェックを入れた人だけ有効（既定オフ） |
| ⏺ | 録画 | 画面共有＋全カメラと全員の音声を合成してブラウザ上で録画。**ファイルは ■ 停止を押したときにダウンロード**される。録画中は画面右上に「録画中 + 経過時間」の表示とタブタイトルの「● REC」が出続け、停止せずにタブを閉じようとした場合はその時点までの録画を自動でダウンロードする（`-autosave` 付きファイル名） |
| 🟢 | ステータス表示 | オンライン / 離席中 を切り替え |
| 🔔 | 近接チャイム | 人が近づいた / 離れたときに軽い効果音 |
| ⏳ | 一人のままで自動オフ | 開放フロアで会話相手がいない状態が 1 分続くと、マイク・カメラ・画面共有が自動で OFF（席を離れても独り言が流れ続けない。会議室・ラウンジ・チームエリアは対象外。録画中・文字起こし中も切らない） |
| 🔒 | 入室パスワード | `ACCESS_PASSWORD` を設定すると入室時にパスワードを確認（任意。未設定ならオープン） |
| 👥 | 安定した通話 | 2 人以上の通話は既定で SFU 配信（大人数でもそのままスケール。要 Cloudflare Realtime SFU 設定。未設定なら全員 P2P） |
| 📲 | アプリとしてインストール | デスクトップ Chrome / Edge でインストール可能（PWA）。独立ウィンドウで起動でき、Dock / タスクバーに常駐できる |

---

## 🎮 使い方

1. ブラウザでアプリを開く
2. 名前（と、必要ならパスワード）を入力して入室
3. **矢印キー**、または vim 配列の **`h` `j` `k` `l`** でアバターを動かす
4. 話したい相手に**近づくだけ**で通話が始まります

ツールバーからマイク・カメラ・画面共有・録画・ステータスを操作できます。

### ⌨ キーバインド

覚えることは 1 行です。**単押しは自分だけに効く操作、`Shift` 付きはほかの人に見える操作**（画面共有・録画）。

移動は 3 流派そのまま使えます。

| キー | 操作 |
|---|---|
| `←` `↓` `↑` `→` | 移動（矢印） |
| `h` `j` `k` `l` | 移動（vim） |
| `w` `a` `s` `d` | 移動（WASD） |

| キー | 操作 |
|---|---|
| `m` | マイク ON/OFF |
| `c` | カメラ ON/OFF |
| `v` | 会議表示 ⇄ マップ表示 |
| `z` | 自分にズーム ⇄ 全体表示 |
| `p` | 参加者リスト 開閉 |
| `1`–`6` | リアクション |
| `Shift` + `S` | 画面共有 ON/OFF |
| `Shift` + `R` | 録画 開始/停止 |
| `?` | キーバインド一覧 開閉 |
| `Esc` | 最大化表示を戻す |

入力欄にカーソルがあるときは動きません。`?` のほか、ツールバーの **⋯ → キーバインド一覧** からも確認できます。

> `ACCESS_PASSWORD` を設定している場合は、名前入力の前にパスワードの確認画面が表示されます。

> **アプリとしてインストール**: デスクトップ Chrome / Edge ではアドレスバーのインストールアイコン（またはメニューの「アプリをインストール」）から、ブラウザの枠のない独立ウィンドウで起動できます。

---

## 🚀 動かす（開発環境）

アプリの操作はすべて Docker 経由で行います。`docker-compose.yml` と `Makefile` はリポジトリ最上位にあります。

```bash
cp .env.example .env   # （任意）TURN やパスワードを使う場合のみ編集
make up                # 起動（バックグラウンド）
```

開発環境は **Caddy リバースプロキシが HTTPS を終端** します。次の URL で開きます:

- **アプリ: https://engawa.localhost** ← これが開発の入口
- 初回は Caddy のローカル CA を信頼していないため証明書警告が出ます。下記「ローカル CA を信頼する」を参照。

> `.localhost` ドメインは OS が自動で `127.0.0.1` に解決するため、hosts ファイルの編集は不要です。

| コマンド | 内容 |
|---|---|
| `make up` | 起動（`docker compose up -d`） |
| `make down` | 停止 |
| `make restart` | 再起動 |
| `make test` | テスト実行（server / client 両方） |
| `make build` | クライアントの本番ビルド |

> WebRTC は **HTTPS または localhost でのみ** 動作します。アプリ自身は TLS を持たず、**TLS 終端はリバースプロキシの責務** です。本番でも各自のリバースプロキシ（Caddy / nginx / クラウドの LB など）で HTTPS（`wss://` を含む）を終端してください。

### ローカル CA を信頼する

`tls internal` が発行する証明書はローカル CA 署名です。警告を消すには CA ルート証明書を OS に取り込みます:

```bash
# Caddy コンテナから CA ルート証明書を取り出す
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt
```

- **macOS**: `caddy-root.crt` をダブルクリック →「キーチェーンアクセス」で「常に信頼」に設定
- **Windows**: 「信頼されたルート証明機関」ストアにインポート
- **Linux**: `/usr/local/share/ca-certificates/` に置いて `sudo update-ca-certificates`

### LAN 内の別端末（スマホ等）から実機テストする

別端末で WebRTC を試すには HTTPS が必須です。`tls internal` の証明書は他端末では既定で信頼されないため、次の準備が必要です:

1. ホスト PC の LAN IP を調べる（例: `192.168.1.10`）
2. 別端末の hosts に `192.168.1.10 engawa.localhost` を追加する（証明書は `engawa.localhost` 向けに発行されるため、IP 直アクセスではなくこの名前で開く）
   - iOS など hosts を編集できない端末では、社内 DNS で同名を引かせる等の代替が必要です
3. 上記の `caddy-root.crt` をその端末に転送してインストール・信頼する
4. 別端末で **https://engawa.localhost** を開く

> これらの設定（hosts・CA 配布）は端末環境ごとに異なるため、各自の環境に合わせて行ってください。本リポジトリは特定ホスティング前提のデプロイ設定は持ちません。

---

## 🧱 技術スタック

**サーバー**
- [Bun](https://bun.sh/) + 標準の WebSocket（外部依存ほぼなし）
- 役割は「位置同期」「WebRTC シグナリング中継」「グループ方式(mesh/SFU)の判定・配信」「TURN/SFU 制御のプロキシ」のみ（メディアは通さない）

**クライアント**
- TypeScript + [Vite](https://vitejs.dev/)
- 描画は素の Canvas 2D API（UI フレームワークなし）
- WebRTC は [simple-peer](https://github.com/feross/simple-peer)（P2P メッシュ）＋ Cloudflare Realtime SFU（大人数・会議室、simulcast 多レイヤ）

**インフラ**
- STUN: Google 公開 STUN
- TURN: Cloudflare Realtime（NAT 越えできない場合のみ経由）
- SFU: Cloudflare Realtime SFU（会議室・大人数グループの配信。未設定ならすべて P2P メッシュ）

---

## 🏗 アーキテクチャ

メディア（音声・映像・画面共有）は **engawa のサーバーを経由しません**。2 人以上の通話は既定で Cloudflare Realtime SFU 経由（`SFU_PROMOTE_AT` で閾値を変えると少人数は P2P メッシュ）、SFU 未設定ならすべて P2P メッシュ——どちらでもメディアは自前サーバーを通りません。サーバーがやるのは、出会いの仲介・位置同期・グループ方式の判定だけです。

```
[ブラウザA]                 [サーバー (Bun)]                 [ブラウザB]
   │  WebSocket  ←───────→  ├ 位置のブロードキャスト  ←──────→  │  WebSocket
   │                        ├ WebRTC シグナリング中継（mesh）    │
   │                        ├ グループ方式(mesh/SFU)の判定・配信  │
   │                        ├ /api/turn-credentials             │
   │                        └ /api/sfu/*（SFU 制御のプロキシ）    │
   │                                                            │
   ├── 2 人以上の通話（既定）: Cloudflare Realtime SFU 経由 ────┤
   └── SFU 未設定 / 閾値未満: WebRTC P2P メッシュ ──────────────┘
            ※ メディアは engawa を経由しない（P2P / Cloudflare のみ）
```

### サーバーの責務
1. **静的ファイル配信**
2. **位置同期** — クライアントの座標を受け取り全員にブロードキャスト
3. **WebRTC シグナリング中継** — offer / answer / ICE candidate を相手に転送（メッシュ）
4. **グループ方式の判定・配信** — 位置と会議室ゾーンから近接グループを求め、mesh / SFU を決めて配る
5. **TURN / SFU の発行・プロキシ** — Cloudflare API を叩いて短期トークンを返す／SFU 制御を中継（API キーはサーバーのみ保持）

---

## 📁 ディレクトリ構成

```
engawa/
├ client/                   # Vite + TypeScript フロントエンド
│  └ src/
│     ├ core/               # 全体の進行と土台（app.ts のゲームループ、network.ts、proximity.ts ほか）
│     ├ rtc/                # メディアの経路（webrtc.ts = P2P メッシュ、sfu.ts = Cloudflare SFU、sdp.ts ほか）
│     ├ media/              # 取得・加工・録画（media.ts、recorder.ts、noise.ts、vbg.ts ほか）
│     ├ world/              # 2D マップの描画と移動（canvas.ts、tilemap.ts、pathfind.ts ほか）
│     └ ui/                 # DOM のパネルとコントロール（toolbar.ts、remote-media.ts、roster.ts ほか）
├ server/
│  └ src/
│     ├ index.ts            # Bun サーバーのエントリ（配線のみ）
│     ├ http.ts             # HTTP のルーティング（/api/* と静的配信）
│     ├ websocket.ts        # WS メッセージハンドラ
│     ├ logic.ts            # 純粋ロジック（座標・近接グループ判定・入室検証）
│     ├ map.ts              # マップの読み込みと検証
│     ├ settings.ts         # コントロールプレーンからの設定取得（任意）
│     ├ entry.ts            # 入室券の発行・検証（ENTRY_MODE=token）
│     ├ turn.ts             # Cloudflare TURN クレデンシャル発行
│     ├ sfu.ts              # Cloudflare Realtime SFU 制御のプロキシ
│     └ events.ts           # イベント Webhook の送信（任意。docs/webhook.ja.md）
└ maps/                     # マップ形式（map-def.ts）と同梱マップ（*.json）。server / client 共有
```

---

## ⚙️ 設定（環境変数）

`.env`（`.env.example` をコピーして作成）:

```bash
PORT=3000

# Cloudflare TURN（任意 — 設定しなければ STUN のみで動作）
CLOUDFLARE_TURN_TOKEN_ID=
CLOUDFLARE_TURN_TOKEN_SECRET=

# Cloudflare Realtime SFU（任意 — 通話の配信。未設定なら全員 P2P メッシュ）
CLOUDFLARE_REALTIME_APP_ID=
CLOUDFLARE_REALTIME_APP_TOKEN=

# SFU に切り替わる人数（任意 — 既定 2 = 2 人以上の通話はすべて SFU 経由）
SFU_PROMOTE_AT=

# 文字起こし（Soniox。任意 — 未設定なら文字起こしボタンを出さない）
SONIOX_API_KEY=
# Soniox プロジェクトのリージョン: us（既定）/ eu / jp / in
SONIOX_REGION=

# 入室パスワード（任意 — 設定すると入室時にパスワードを求める。未設定ならオープン）
ACCESS_PASSWORD=

# 使うマップ（任意 — 同梱プリセット名か外部マップ JSON の URL。未設定なら office_medium）
MAP=

# イベント Webhook（任意 — 入退室・会話の開始/終了を JSON で POST。未設定なら送らない）
EVENT_WEBHOOK_URL=
EVENT_WEBHOOK_SECRET=
EVENT_INCLUDE_NAMES=
```

- **TURN** を使う場合は Cloudflare Dashboard → Realtime → TURN で Token を作成して設定します。
- **SFU** を使う場合は Cloudflare Dashboard → Realtime → SFU で App を作成し、App ID と Token を設定します。未設定でも全機能はメッシュで動作します（大人数時のスケールのみ制限されます）。
- **SFU_PROMOTE_AT** は屋外グループが SFU に切り替わる人数です（既定 `2` = 2 人の会話も SFU 経由。接続の安定性を優先した既定値）。`4` にすると 2〜3 人は P2P メッシュのままになり、遅延が 1 ホップぶん減って SFU の帯域も使いません。会議室ゾーンは人数によらず常に SFU です。SFU 未設定ならこの値は無視されます。
- **SONIOX_API_KEY** を設定すると、通話の文字起こしが使えます。[Soniox Console](https://console.soniox.com) で、リアルタイム音声認識と「Temporary API keys」の権限を付けたキーを作成します。キーはサーバーの外に出ません。ブラウザには短期キーだけを渡し、音声はブラウザから Soniox へ直接送ります。オフィスにいる人なら誰でも開始でき、料金はこの Soniox アカウントに請求されます。キーは Soniox プロジェクトを作ったリージョンでしか使えず、音声もそこで処理されます。米国以外なら **SONIOX_REGION**（`eu` / `jp` / `in`）を設定してください。
- **ACCESS_PASSWORD** を設定すると、入室時にパスワードが必要になります（名前入力の前に確認）。未設定ならパスワードは求めません。
- **ENTRY_MODE=token** にすると、入室の可否を**コントロールプレーンに委ねます**。合言葉の代わりに、管理側が署名した
  短命の**入室券**付きリンク（`/?t=…`）で入室し、**表示名は券から取る**ので詐称できません（文字起こし・録画の記録が本物になります）。
  検証は `CONTROL_PLANE_TOKEN` を使って**オフィス内で完結**し、外部への問い合わせは発生しません。
  詳細は [`docs/entry-token.ja.md`](./docs/entry-token.ja.md)（[English](./docs/entry-token.md)）。未設定なら従来の ACCESS_PASSWORD のままです。
- **CONTROL_PLANE_URL** を設定すると、上記の設定を**外部の HTTP エンドポイントから定期的に受け取り**ます。
  engawa を誰かのために運用していて、**再起動＝全員切断**を避けながら設定を変えたいときに使います。
  詳細は [`docs/control-plane.ja.md`](./docs/control-plane.ja.md)。未設定なら環境変数だけを見ます（自己ホストの通常の動作）。
- **MAP** は使うマップです。同梱プリセット名（`office_medium` / `office_small`）か、外部マップ JSON の URL を書きます。未設定なら `office_medium`。独自のマップはコンテナの `/maps` にマウントしてプリセット名で呼ぶか、URL で渡します。書き方は [マップ JSON 仕様](https://iitenkida7.github.io/engawa/map/)（[English](https://iitenkida7.github.io/engawa/map/en.html)）。検査に通らないマップはサーバーが起動を拒否します。
- **EVENT_WEBHOOK_URL** を設定すると、入退室と会話の始まり・終わりを JSON で POST します（MTG の統計などに）。サーバーは送るだけで何も保存しません。参加者は既定で匿名 ID、`EVENT_INCLUDE_NAMES=true` で表示名になります。`EVENT_WEBHOOK_SECRET` で署名を付けられます。仕様は [`docs/webhook.ja.md`](./docs/webhook.ja.md)（[English](./docs/webhook.md)）、Google スプレッドシートに貯める受信サンプルは [`examples/webhook-gas/`](./examples/webhook-gas/README.ja.md) にあります。

---

## 🐳 本番デプロイ（コンテナ）

本番用の **host 非依存なコンテナイメージ** を同梱しています（`Dockerfile`）。Bun サーバーがクライアントのビルド成果物を `./public` から配信し、静的ファイル・`/ws`・`/api` を**単一ポート / 同一オリジン**で提供します。

```bash
docker build -t engawa .
docker run -p 3000:3000 \
  -e CLOUDFLARE_TURN_TOKEN_ID=xxx -e CLOUDFLARE_TURN_TOKEN_SECRET=yyy \
  -e CLOUDFLARE_REALTIME_APP_ID=zzz -e CLOUDFLARE_REALTIME_APP_TOKEN=www \
  engawa
```

`v*` タグを push すると GitHub Actions（`.github/workflows/release.yml`）が **GHCR** にイメージを公開します: `ghcr.io/<owner>/engawa`。

### Caddy 付きの本番サンプル（[`production_sample/docker_compose/`](./production_sample/docker_compose/)）

VPS などにそのまま置いて動かせるサンプルを [`production_sample/docker_compose/`](./production_sample/docker_compose/) に同梱しています。**Caddy が Let's Encrypt で HTTPS を自動終端**し、GHCR の公開イメージへリバースプロキシします。

```bash
# 実ドメインが解決でき、80/443 がインターネットから到達できるホストで:
cd production_sample/docker_compose
cp .env.example .env   # ENGAWA_DOMAIN / ACME_EMAIL / TURN などを設定
docker compose up -d
```

- `ENGAWA_DOMAIN` の DNS を当ホストに向け、ポート **80/443** を開けておくと、Caddy が証明書を自動取得・更新します。
- イメージは `ENGAWA_IMAGE` で指定（既定 `ghcr.io/iitenkida7/engawa:latest`）。本番では `:vX.Y.Z` のように**バージョンタグを固定**するのを推奨。
- server コンテナはホストにポート公開せず、**Caddy 経由のみ**で到達します（単一オリジンで static・`/ws`・`/api` を配信）。
- 詳しい前提・構成は [`production_sample/docker_compose/README.md`](./production_sample/docker_compose/README.md) を参照。開発用の `docker-compose.yml` / `Caddyfile`（リポジトリ最上位。`tls internal` / `engawa.localhost`）とは別物です。

注意点:

- **TLS 終端はリバースプロキシ / プラットフォームのエッジの責務**。アプリ自身は TLS を持ちません。`fly.toml` などの**特定ホスティング向け設定は本リポジトリに含めません**（各自の環境側で管理）。
- ⚠️ **必ず 1 インスタンスで動かす**。位置同期・シグナリングはインメモリの単一プロセスで、水平スケールすると別インスタンスのユーザーが見えなくなります（メディアは P2P なので台数に依存しません）。
- TURN トークンや `ACCESS_PASSWORD` はイメージに焼かず、**実行時の環境変数 / シークレット**で渡します。

---

## 🧭 設計の指針（変えるときに外さないでほしい点）

1. **音声 / 映像 / 画面共有は絶対に engawa サーバーを経由しない** — P2P / TURN、または Cloudflare Realtime SFU 経由のみ（SFU でも自前サーバーはメディアを通さない）。
2. **シグナリングサーバーは状態を持たない** — DB 不要。グループ情報や SFU の一時状態もメモリ上で完結し、再起動でリセットして良い。
3. **Cloudflare の API キー（TURN / SFU とも）はサーバー側のみ保持** — ブラウザには短期クレデンシャル / プロキシ経由のアクセスだけを渡す。
4. **HTTPS 必須**（localhost 開発を除く）。

---

## 🎨 クレジット

アバター（キャラメイク）のドット絵素材は **LPC（[Universal-LPC-Spritesheet-Character-Generator](https://github.com/LiberatedPixelCup/Universal-LPC-Spritesheet-Character-Generator)）** を使用しています。

- パーツごとの作者・ライセンス・出典 URL は [`engawa/client/src/assets/lpc/CREDITS.csv`](./engawa/client/src/assets/lpc/CREDITS.csv) に個別に記録しています。各ライセンスの全文も同じディレクトリに同梱しています（`LICENSE-CC-BY-SA-3.0.txt` / `LICENSE-CC-BY-3.0.txt` / `LICENSE-CC-BY-4.0.txt` / `LICENSE-OGA-BY-3.0.txt` / `LICENSE-CC0-1.0.txt` / `LICENSE-GPL-3.0.txt` / `LICENSE-GPL-2.0.txt`）。
- LPC アートのライセンスは **CC-BY-SA 3.0 / CC-BY 3.0 / CC-BY 4.0 / OGA-BY 3.0 / GPL 2.0 / GPL 3.0 / CC0** がパーツごとに混在します（詳しくは[ライセンス](#-ライセンス)）。キャラメイク画面の下部にも「素材: LPC · クレジット」リンクを表示しています。
- マップのタイル素材は **[Kenney](https://kenney.nl) の Roguelike Indoors（CC0）** を使用しています（[`engawa/client/src/assets/KENNEY-roguelike-indoors-LICENSE.txt`](./engawa/client/src/assets/KENNEY-roguelike-indoors-LICENSE.txt)）。
- **これらの素材ライセンスは、engawa 本体のコード（MIT）とは分離して扱います。**

---

## 🤝 開発に参加する

- コミットメッセージ・コード中のコメントは英語で書きます。
- TypeScript strict モード / セミコロンあり / シングルクォート / インデント 2 スペース。
- アプリに関する操作（ビルド・テスト・依存追加など）はすべて Docker 経由で行います。

詳しいルールは [`CLAUDE.md`](./CLAUDE.md) を参照してください。

---

## 📄 ライセンス

engawa の**ソースコードは [MIT License](./LICENSE)** です。

一方で**同梱のアート素材は第三者の著作物**で、それぞれ別のライセンスに従います。コードと素材は分けて扱ってください。

| 対象 | ライセンス |
|---|---|
| ソースコード | **MIT** |
| マップタイル（Kenney "Roguelike Indoors"） | **CC0**（制約なし） |
| アバター素材（LPC） | パーツごとに **CC0 / OGA-BY 3.0 / CC-BY 3.0 / CC-BY 4.0 / CC-BY-SA 3.0 / GPL 2.0 / GPL 3.0** |

LPC 素材について、誤解されやすい点を先に書いておきます。

- **GPL だけのパーツはありません。** [`CREDITS.csv`](./engawa/client/src/assets/lpc/CREDITS.csv) の `;` 区切りは「**このうちどれを選んでもよい**」というマルチライセンス表記（LPC の慣習）です。GPL が選択肢に入っているパーツはすべて CC 系ライセンスでも利用できます。**アバター素材が理由で engawa 本体のコードが GPL になることはありません。**
- **ShareAlike が必須なのは一部です。** 選択の余地なく CC-BY-SA 3.0 になるのは髪型 7 種です。これらを含むアバター画像を**改変して再配布**するときは、その画像を CC-BY-SA 3.0 で配布する必要があります（engawa をそのまま自分たちでホストして使うぶんには関係ありません）。
- **帰属表示（クレジット）は必要です。** OGA-BY / CC-BY / CC-BY-SA はいずれも作者名の表示を求めます。engawa は CREDITS.csv・この README・キャラメイク画面の 3 箇所で表示しています。素材を同梱したまま再配布するときは、この 3 箇所を残してください。

素材のライセンスを一切気にせず使いたい場合は、`engawa/client/src/assets/` を自前の素材に差し替えてください。
