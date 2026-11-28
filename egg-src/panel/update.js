'use strict';
// 管理プログラムを GitHub の main から取り込む。全部そろって文法に問題がないときだけ入れ替える
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const REPO = 'shishen575/egg-egg-egg';
const FILES = ['panel.js', 'update.js', 'main.js', 'index.html', 'app.js', 'style.css'];

async function get(url, accept) {
  const res = await fetch(url, { headers: { 'User-Agent': 'mc-network-egg/1.0', Accept: accept || '*/*' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}

(async () => {
  // 同じコミットのファイルをそろえて取る
  const sha = (await get(`https://api.github.com/repos/${REPO}/commits/main`, 'application/vnd.github.sha')).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('コミットを特定できません');
  const texts = await Promise.all(FILES.map((f) => get(`https://raw.githubusercontent.com/${REPO}/${sha}/egg-src/panel/${f}`)));
  FILES.forEach((f, i) => { if (f.endsWith('.js')) new vm.Script(texts[i], { filename: f }); });
  let changed = 0;
  FILES.forEach((f, i) => {
    const file = path.join(__dirname, f);
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === texts[i]) return;
    fs.writeFileSync(`${file}.new`, texts[i]);
    fs.renameSync(`${file}.new`, file);
    changed += 1;
  });
  console.log(`[egg] GitHub ${sha.slice(0, 7)}: ${changed ? `${changed}個のファイルを更新しました` : '最新です'}`);
})().catch((e) => {
  console.error(`[egg] 更新の確認に失敗: ${e.message}`);
  process.exit(1);
});
