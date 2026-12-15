// Egg の JSON を作る: node egg-src/build.js
const fs = require('fs');
const path = require('path');

// Egg には取得用の短いスクリプトだけを入れる。本体は GitHub の egg-src/install.sh
const install = [
  '#!/bin/bash',
  'set -e',
  'mkdir -p /mnt/server && cd /mnt/server',
  'curl -fsSL --retry 5 --connect-timeout 20 -o .install.sh https://raw.githubusercontent.com/shishen575/egg-egg-egg/main/egg-src/install.sh',
  'exec bash .install.sh',
  '',
].join('\n');

const variable = (name, env, def, rules, description) => ({
  name, description, env_variable: env, default_value: def,
  user_viewable: true, user_editable: true, rules, field_type: 'text',
});

const egg = {
  _comment: 'Velocity + Paper x3 + Geyser + Floodgate + playit',
  meta: { version: 'PTDL_v2', update_url: null },
  exported_at: '2026-11-28T00:00:00+09:00',
  name: 'Minecraft Network (Velocity + Paper x3)',
  author: 'egg@example.com',
  description: 'ロビー・サバイバル・クリエイティブを1サーバーで動かす。統合版対応(Geyser)、playit同梱。',
  features: null,
  docker_images: { 'Java 25': 'ghcr.io/pterodactyl/yolks:java_25' },
  file_denylist: [],
  startup: './node/bin/node panel/panel.js',
  config: {
    files: '{}',
    startup: JSON.stringify({ done: '[egg] READY' }),
    logs: '{}',
    stop: 'end',
  },
  scripts: {
    installation: { script: install, container: 'ghcr.io/pterodactyl/installers:debian', entrypoint: 'bash' },
  },
  variables: [
    variable('Minecraft EULAへの同意', 'EULA', 'false', 'required|string|in:true,false',
      'https://aka.ms/MinecraftEULA を読み、同意する場合は true'),
    variable('管理画面ユーザー名', 'PANEL_USER', 'admin', 'required|string|max:32', ''),
    variable('管理画面パスワード', 'PANEL_PASSWORD', '', 'nullable|string|min:12|max:128',
      '12文字以上。空なら管理画面は起動しない'),
    variable('GitHubから自動更新', 'AUTO_UPDATE', 'true', 'required|string|in:true,false',
      '起動時と、動いている間も10分ごとに、管理プログラムを最新版にする (サーバーは止めずに入れ替える)'),
    variable('Geyser・Floodgate 自動更新', 'GEYSER_AUTO_UPDATE', 'true', 'required|string|in:true,false',
      '新しい版を自動でダウンロードし、velocity の次の起動で入れ替える。false なら管理画面のボタンでだけ更新する'),
    variable('playit シークレットキー', 'PLAYIT_SECRET', '', 'nullable|string|alpha_num|max:128',
      'playit.gg で作ったエージェントのシークレットキー。他人に見せないこと'),
    variable('Paper バージョン', 'MC_VERSION', '26.3', 'required|string|max:20', '変更後は再インストール'),
    variable('Velocity バージョン', 'VELOCITY_VERSION', '4.3.1', 'required|string|max:20', '変更後は再インストール'),
    variable('Velocity メモリ(MB)', 'VELOCITY_MEMORY', '768', 'required|integer|min:256', 'Geyserを含む'),
    variable('ロビー メモリ(MB)', 'LOBBY_MEMORY', '1024', 'required|integer|min:512', ''),
    variable('サバイバル メモリ(MB)', 'SURVIVAL_MEMORY', '3072', 'required|integer|min:512', ''),
    variable('クリエイティブ メモリ(MB)', 'CREATIVE_MEMORY', '2048', 'required|integer|min:512', ''),
  ],
};

const out = path.join(__dirname, '..', 'egg-minecraft-network.json');
fs.writeFileSync(out, JSON.stringify(egg, null, 4) + '\n');
console.log('wrote', out);
