'use strict';
// 管理プログラムを GitHub の main から取り込む。全部そろって文法に問題がないときだけ入れ替える
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const REPO = 'shishen575/egg-egg-egg';
const FILES = ['panel.js', 'update.js', 'main.js', 'index.html', 'app.js', 'style.css'];
const CHANGED = 10; // 終了コード: ファイルを更新した (0 は最新だった)
const QUIET = process.argv.includes('--quiet'); // 定期確認では「最新です」を出さない
const REPO_API = process.env.EGG_UPDATE_API || 'https://api.github.com'; // テスト用に差し替えられる
const RAW = process.env.EGG_UPDATE_RAW || 'https://raw.githubusercontent.com';

async function get(url, accept) {
  const res = await fetch(url, { headers: { 'User-Agent': 'mc-network-egg/1.0', Accept: accept || '*/*' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}

(async () => {
  // 同じコミットのファイルをそろえて取る
  const sha = (await get(`${REPO_API}/repos/${REPO}/commits/main`, 'application/vnd.github.sha')).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('コミットを特定できません');
  const texts = await Promise.all(FILES.map((f) => get(`${RAW}/${REPO}/${sha}/egg-src/panel/${f}`)));
  FILES.forEach((f, i) => { if (f.endsWith('.js')) new vm.Script(texts[i], { filename: f }); });
  // 起動できずに前の版へ戻した版は、次のコミットが出るまで取り込まない
  const skip = (() => { try { return fs.readFileSync(path.join(__dirname, '.skip'), 'utf8').trim(); } catch { return ''; } })();
  if (sha === skip) return;
  const changed = FILES.filter((f, i) => {
    const file = path.join(__dirname, f);
    return !(fs.existsSync(file) && fs.readFileSync(file, 'utf8') === texts[i]);
  });
  if (!changed.length) {
    if (!QUIET) console.log(`[egg] GitHub ${sha.slice(0, 7)}: 最新です`);
    return;
  }
  // 新しい版が起動できなかったときに戻せるよう、今の版を .prev/ に取っておく
  const prev = path.join(__dirname, '.prev');
  fs.mkdirSync(prev, { recursive: true });
  for (const f of FILES) {
    const file = path.join(__dirname, f);
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(prev, f));
  }
  FILES.forEach((f, i) => {
    if (!changed.includes(f)) return;
    const file = path.join(__dirname, f);
    fs.writeFileSync(`${file}.new`, texts[i]);
    fs.renameSync(`${file}.new`, file);
  });
  fs.writeFileSync(path.join(__dirname, '.sha'), sha);
  console.log(`[egg] GitHub ${sha.slice(0, 7)}: ${changed.length}個のファイルを更新しました (${changed.join(', ')})`);
  process.exitCode = CHANGED;
})().catch((e) => {
  console.error(`[egg] 更新の確認に失敗: ${e.message}`);
  process.exit(1);
});
