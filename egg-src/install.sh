#!/bin/bash
# Pterodactyl インストールスクリプト (再インストールしても設定とワールドは残る)
# apt は使わない。必要なのは curl と coreutils だけで、JSON は Node.js で読む
set -Eeuo pipefail
mkdir -p /mnt/server
cd /mnt/server
# ログはパネルの Files にある install.log で確認できる
exec > >(tee install.log) 2>&1
trap 'echo "インストール失敗: ${LINENO}行目: $BASH_COMMAND"' ERR
echo "インストール開始: $(date)"

UA="mc-network-egg/1.0"
MC_VERSION="${MC_VERSION:-26.3}"
VELOCITY_VERSION="${VELOCITY_VERSION:-4.3.1}"

get() { curl -fsSL --retry 5 --retry-connrefused --connect-timeout 20 -A "$UA" "$@"; }

# fetch URL 保存先 sha256
fetch() {
  echo "ダウンロード: $2"
  get -o "$2.tmp" "$1"
  echo "$3  $2.tmp" | sha256sum -c -
  mv "$2.tmp" "$2"
}

case "$(uname -m)" in
  x86_64) PLAYIT_ASSET=playit-linux-amd64; NODE_ARCH=x64 ;;
  aarch64) PLAYIT_ASSET=playit-linux-aarch64; NODE_ARCH=arm64 ;;
  *) echo "未対応のCPU: $(uname -m)"; exit 1 ;;
esac

mkdir -p velocity/plugins cache panel lobby/plugins

# 最初に Node.js を入れる (管理プログラムと、以降の JSON の読み取りに使う)
NODE_BASE="https://nodejs.org/dist/latest-v24.x"
SUMS=$(get "$NODE_BASE/SHASUMS256.txt")
read -r NODE_SUM NODE_FILE <<<"$(grep "linux-$NODE_ARCH\.tar\.gz$" <<<"$SUMS")"
fetch "$NODE_BASE/$NODE_FILE" node.tar.gz "$NODE_SUM"
rm -rf node && mkdir node
tar -xzf node.tar.gz -C node --strip-components=1
rm node.tar.gz

# json '式' : 標準入力の JSON を d として式を評価する
json() {
  ./node/bin/node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const v=new Function("d","return "+process.argv[1])(JSON.parse(s));if(v==null){console.error("値がありません: "+process.argv[1]);process.exit(1)}console.log(v)})' "$1"
}

# 管理画面でバージョンを上げた場合 (version.json) は、変数よりそちらを使う
if [ -f version.json ]; then
  MC_VERSION=$(json "d.paper || '$MC_VERSION'" < version.json)
  VELOCITY_VERSION=$(json "d.velocity || '$VELOCITY_VERSION'" < version.json)
  echo "管理画面で選んだバージョン: Paper $MC_VERSION / Velocity $VELOCITY_VERSION"
fi

papermc() { # papermc プロジェクト バージョン 保存先
  local meta url sum
  meta=$(get "https://fill.papermc.io/v3/projects/$1/versions/$2/builds/latest")
  url=$(json 'd.downloads["server:default"].url' <<<"$meta")
  sum=$(json 'd.downloads["server:default"].checksums.sha256' <<<"$meta")
  fetch "$url" "$3" "$sum"
}

geysermc() { # geysermc プロジェクト 種類 保存先
  local base meta ver build sum
  base="https://download.geysermc.org/v2/projects/$1"
  meta=$(get "$base/versions/latest/builds/latest")
  ver=$(json d.version <<<"$meta")
  build=$(json d.build <<<"$meta")
  sum=$(json "d.downloads['$2'].sha256" <<<"$meta")
  fetch "$base/versions/$ver/builds/$build/downloads/$2" "$3" "$sum"
}

papermc velocity "$VELOCITY_VERSION" velocity/velocity.jar
papermc paper "$MC_VERSION" cache/paper.jar
# 既存のサーバーも指定バージョンに更新する
for jar in */server.jar; do
  [ -f "$jar" ] && cp cache/paper.jar "$jar"
done
geysermc geyser velocity velocity/plugins/Geyser-Velocity.jar
geysermc floodgate velocity velocity/plugins/floodgate-velocity.jar

RELEASE=$(get https://api.github.com/repos/playit-cloud/playit-agent/releases/latest)
PLAYIT_URL=$(json "d.assets.find(a=>a.name==='$PLAYIT_ASSET').browser_download_url" <<<"$RELEASE")
DIGEST=$(json "d.assets.find(a=>a.name==='$PLAYIT_ASSET').digest" <<<"$RELEASE")
fetch "$PLAYIT_URL" playit "${DIGEST#sha256:}"
chmod +x playit

# ロビーのポータル用プラグイン (Advanced Portals)。既に入っていれば触らない
if ! ls lobby/plugins/ | grep -qiE '^advanced-?portals'; then
  AP=$(get "https://api.modrinth.com/v2/project/advanced-portals/version?loaders=%5B%22paper%22%5D&game_versions=%5B%22$MC_VERSION%22%5D")
  PICK='(v=>v?(v.files.find(f=>f.primary)||v.files[0]):null)(d.find(v=>v.version_type==="release"))'
  if [ "$(json "$PICK ? 'ok' : 'none'" <<<"$AP")" = ok ]; then
    AP_URL=$(json "$PICK.url" <<<"$AP")
    AP_SUM=$(json "$PICK.hashes.sha512" <<<"$AP")
    AP_NAME=$(json "$PICK.filename" <<<"$AP")
    get -o ap.tmp "$AP_URL"
    echo "$AP_SUM  ap.tmp" | sha512sum -c -
    mv ap.tmp "lobby/plugins/$AP_NAME"
  else
    echo "警告: $MC_VERSION 対応の Advanced Portals がないため、ポータルは入れていません"
  fi
fi

# 管理プログラムは GitHub から取得する (起動のたびに update.js が最新版を確認する)
for f in panel.js update.js main.js index.html app.js style.css; do
  echo "ダウンロード: panel/$f"
  get -o "panel/$f" "https://raw.githubusercontent.com/shishen575/egg-egg-egg/main/egg-src/panel/$f"
done

echo "インストール完了"
