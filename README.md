# egg-egg-egg

Minecraft Network Egg (Pterodactyl)

1サーバーで Velocity + Paper x3 (ロビー / サバイバル / クリエイティブ) + Geyser + Floodgate + playit を動かします。

> **開発中:** 実際の Pterodactyl パネルでの動作は未確認です。

## 導入
1. パネルの Admin → Nests → Import Egg で `egg-minecraft-network.json` を読み込む
2. サーバーを作成する (メモリは 8〜10GB 目安、割り当ては 25565 など1つ)
3. 変数 `EULA` を true にする (https://aka.ms/MinecraftEULA に同意する場合)
4. playit でエージェントのシークレットキーを作り、`PLAYIT_SECRET` に入れる
   (https://playit.gg/account/setup/wizard/new-account/docker/docker-name)
5. 変数 `PANEL_PASSWORD` (12文字以上) を入れる。管理画面は自動で割り当てられたポートで開くので、追加の割り当ては不要
6. 起動する。初回は時間がかかる。`[egg] READY` が出れば起動完了

## GitHubからの自動取得
- インストール時に、このリポジトリの `egg-src/install.sh` と管理プログラムを取得します
- 起動のたびに管理プログラムを最新版に更新します (変数 `AUTO_UPDATE` を false にすると止まります)
- 動いている間も10分ごとに GitHub を確認し、新しい版があれば管理プログラムだけを入れ替えます。Minecraft のサーバーは止まらず、管理画面のログインもそのままです
  - サーバーの起動・停止やダウンロードの途中なら、終わるのを待ってから入れ替えます
  - 新しい版が起動できなかったときは前の版に戻し、その版は次のコミットが出るまで取り込みません
  - `egg-src/panel/panel.js` (入口) の変更だけは、egg を再起動したときに反映されます
- このリポジトリに入った変更は、サーバー上でそのまま実行されます。GitHub アカウントは二段階認証で守ってください

## Web管理画面
`http://サーバー機のIP:割り当てポート` を開いてログインします。起動・停止・再起動、サーバーの追加と削除、
サーバーごとのプラグイン追加 (jar アップロード / Modrinth 検索)、ログ表示、コマンド送信ができます。

- 通信は暗号化されない HTTP です。割り当てIPは自宅内 (LAN) か Tailscale のIPにし、ポート開放や playit で公開しないでください
- プラグインを入れられる画面なので、乗っ取られるとコンテナ内で何でも実行されます
- ファイル管理 (一覧・編集・アップロード・ダウンロード・名前変更・削除) は各サーバーのフォルダ内で使えます
- 追加したサーバーは自動で起動し、Velocity に登録されます (切断なし)。参加者はまずロビーに入り、`/server 名前` で移動します
- サーバーを削除した場合は velocity を再起動してください
- 削除したサーバーのファイルは `trash/` に残ります
- 起動中のメモリ割り当ての合計がパネルの上限を超える起動は拒否します

`PANEL_PASSWORD` が空の場合は、Java版が割り当てポートで待ち受けます (playit の転送先もそのポート)。
自宅内から Java版を直接つなぎたい場合は、25565 の割り当てを追加します。

## 自動更新
Velocity・Paper 本体と次のプラグインは、統合版や Java版の新しいバージョンに合わせて頻繁に更新されるので、自動で最新にします。

| 対象 | 場所 | 取得元 |
|---|---|---|
| Velocity 本体 | velocity | PaperMC (変数 `VELOCITY_VERSION` の最新ビルド) |
| Paper 本体 | 各サーバー | PaperMC (変数 `MC_VERSION` の最新ビルド) |
| Geyser・Floodgate | velocity | GeyserMC |
| MCXboxBroadcast (フレンド一覧から参加) | velocity の Geyser の extensions | Modrinth |
| ViaVersion・ViaBackwards・ViaRewind | velocity と各サーバー (入れた場所だけ) | Modrinth のリリース版 |
| LuckPerms | velocity と各サーバー | Modrinth のリリース版 |

MCXboxBroadcast が古いと、統合版で「参加しようとしているホストは古いバージョン」と出て入れません。

- 起動時と6時間ごとに最新版を確認し、新しければ `cache/updates/` にダウンロードしておきます (ハッシュを照合)
- ダウンロードした版は、そのサーバーの次の起動で入れ替わります。プレイ中に勝手に切断することはありません
- 管理画面の「自動更新」で今の版と最新版を確認でき、「更新して再起動」で該当するサーバーを再起動してすぐに反映できます
- Modrinth の開発版 (SNAPSHOT など) を自分で入れている場合、それがリリース版より新しければ古い版に戻しません
- 変数 `GEYSER_AUTO_UPDATE` を false にすると自動ダウンロードを止め、ボタンでだけ更新します (確認と表示は続けます)
- Velocity・Paper の自動更新はバージョン (26.3 など) を変えず、同じバージョンの新しいビルドだけを入れます (安定版を優先)

### バージョンを上げる
管理画面の「自動更新」→「バージョンを上げる」で、Paper と Velocity の新しいバージョンを選んで上げられます。再インストールは不要です。

- 選ぶとダウンロードして、該当するサーバーを再起動します (Paper は全サーバー、Velocity は velocity)
- 選んだバージョンは `version.json` に保存され、変数 `MC_VERSION` / `VELOCITY_VERSION` より優先されます (再インストールしても戻りません)
- ワールドは古いバージョンに戻せないので、上げることだけができます。上げる前に Pterodactyl のバックアップを取ってください
- 出たばかりのバージョンは試験版 (ALPHA など) しかないことがあります。Geyser・ViaVersion・各プラグインが対応しているか先に確認してください
- 入れていない・無効にした・削除したプラグインは更新しません。設定 (`config.yml` や Floodgate の `key.pem`) は変わりません

## LuckPerms (権限管理)
LuckPerms は velocity と全サーバー (あとから追加したサーバーも) に自動で入り、自動更新の対象にもなります。

- 入れたくないサーバーでは、管理画面のプラグイン一覧で LuckPerms を「無効にする」にしてください (削除すると次の起動でまた入ります)
- 権限はサーバーごとに別々に保存されます (LuckPerms の既定のまま)。各サーバーで設定してください
- 権限の設定は、コンソールで `velocity lpv ...` (velocity)、`survival lp ...` (各サーバー) のように実行します

## ロビーのポータル
Advanced Portals がロビーに自動で入ります。ゲーム内で一度だけ作ってください。

1. パネルのコンソールで `lobby op 自分の名前`、続けて `lobby gamemode creative 自分の名前`
2. 枠を作り、中に水などを置く
3. `/portal wand` で斧を取り、左クリックと右クリックで水を含む範囲の対角2点を選ぶ
4. `/portal create name:survival bungee:survival triggerblock:WATER`
5. クリエイティブへのポータルは `name:creative bungee:creative` にする
6. 削除は `/portal remove 名前`

戻る場合は `/server lobby` を使います。Java版・統合版とも実機で確認してください。

## ポート設定
管理画面の「ポート設定」で、Java版・統合版・各サーバーの番号を入力できます (未設定なら 25565 / 19132 / 25566 以降)。
保存後は、変えたサーバーと velocity を再起動します。playit のトンネルを作成済みなら、転送先も同じ番号にします。

## playit のトンネル
管理画面の「接続先」に公開アドレスが出ます。「足りないトンネルを作成」で Java版と NetherNet を作れます
(playit のキーで作成が許可されない場合は、エラーが表示されるので手動で作成してください)。
NetherNet の Geyser 設定 (Configuration help) は手動で貼り付けます。

手動で作る場合:

| 種類 | 転送先 |
|---|---|
| Minecraft Java | 127.0.0.1 : 25565 |
| Minecraft Bedrock (NetherNet) | 127.0.0.1 : 19132 |

NetherNet は「Configuration help」→ Geyser の内容を
`velocity/plugins/Geyser-Velocity/config.yml` の `bedrock:` に貼って再起動する。
同じファイルの `java:` の `auth-type` が `floodgate` か確認する。

## コンソール
- `survival op 名前` / `lobby ...` / `creative ...` : そのサーバーで実行
- `all say こんにちは` : 裏の3サーバーすべてで実行
- 指定なし : Velocity で実行
- `end` または `stop` : 全体を停止
- ゲーム内の移動: `/server survival` `/server creative` `/server lobby`

## 注意
- 裏の3サーバーは 127.0.0.1 のままにする (外に公開するとなりすましが可能になる)
- ホワイトリストは初期状態では無効。公開前に各サーバーで有効にする
- 管理プログラムは `egg-src/panel/` を直して main にプッシュすれば、10分以内に自動で反映されます (`panel.js` と `install.sh` は再起動で反映)。変数などを変えた場合は `node egg-src/build.js` で JSON を作り直して Update Egg します

## うまくいかないとき
インストールの結果は、パネルの Files にある `install.log` で確認できます。
