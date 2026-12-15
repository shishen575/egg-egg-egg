'use strict';
// 起動の入口。GitHub の最新版を取り込んでから管理プログラム (main.js) を動かす。
// main.js は子プロセスにしてあり、あとから新しい版が出たら main.js だけを入れ替える。
// Minecraft のサーバーは main.js が終わっても動き続け、新しい main.js がつなぎ直す
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');

const env = process.env;
const AUTO = (env.AUTO_UPDATE || 'true').toLowerCase() !== 'false';
const CHECK_MS = Math.max(60000, Number(env.AUTO_UPDATE_MS) || 10 * 60000); // GitHub を確認する間隔
const CHANGED = 10; // update.js の終了コード: ファイルを更新した
const RELOAD_CODE = 75; // main.js の終了コード: 入れ替えのために終わった
const FILES = ['main.js', 'index.html', 'app.js', 'style.css', 'update.js', 'panel.js'];
const log = (m) => console.log(`[egg] ${m}`);
const here = (...a) => path.join(__dirname, ...a);

let pendingNew = false; // 取り込んだ新しい版を、まだ main.js として動かしていない
if (AUTO) {
  const r = spawnSync(process.execPath, [here('update.js')], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 60000 });
  if (r.status === CHANGED) pendingNew = true;
  else if (r.status !== 0) log('更新できなかったので、今の版で起動します');
}
const startedWith = fs.readFileSync(here('panel.js'), 'utf8');

let child = null;
let stopping = false; // 止める操作を受けた
let finished = false; // main.js が「わざと止めた」と知らせてきた
const crashes = [];
const queue = []; // main.js を入れ替えている間に届いたコンソール入力

let mainStartedAt = 0;
let newVersion = false; // 今の main.js は取り込んだばかりの版
function startMain() {
  finished = false;
  mainStartedAt = Date.now();
  newVersion = pendingNew;
  pendingNew = false;
  child = spawn(process.execPath, [here('main.js')], { stdio: ['pipe', 'inherit', 'inherit', 'ipc'] });
  child.stdin.on('error', () => {});
  child.on('message', (m) => { if (m?.type === 'shutdown') finished = true; });
  while (queue.length) child.stdin.write(queue.shift());
  child.on('exit', (code, signal) => {
    child = null;
    if (finished || stopping) return process.exit(code ?? 1);
    if (code === RELOAD_CODE) return startMain();
    // 落ちた。取り込んだばかりの版が原因なら前の版に戻す
    log(`管理プログラムが止まりました (${signal || `code ${code}`})。立ち上げ直します`);
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && crashes[0] < now - 10 * 60000) crashes.shift();
    if (newVersion && now - mainStartedAt < 60000 && fs.existsSync(here('.prev', 'main.js'))) {
      for (const f of FILES) if (f !== 'panel.js' && fs.existsSync(here('.prev', f))) fs.copyFileSync(here('.prev', f), here(f));
      try { fs.copyFileSync(here('.sha'), here('.skip')); } catch {} // 同じ版を取り込み直さない
      log('新しい版で起動できなかったので、前の版に戻しました');
    }
    // 終了するとコンテナごと止まり、サーバーが保存せずに落ちるので、間隔を空けながら立ち上げ直し続ける
    setTimeout(startMain, Math.min(60000, 3000 * 2 ** Math.max(0, crashes.length - 1)));
  });
}

// GitHub に新しい版があれば取り込み、main.js に入れ替えを頼む
let checking = false;
function check() {
  if (checking || stopping || !child) return;
  checking = true;
  const u = spawn(process.execPath, [here('update.js'), '--quiet'], { stdio: ['ignore', 'inherit', 'inherit'] });
  const timer = setTimeout(() => u.kill('SIGKILL'), 60000);
  u.on('exit', (code) => {
    clearTimeout(timer);
    checking = false;
    if (code !== CHANGED) return;
    pendingNew = true;
    if (fs.readFileSync(here('panel.js'), 'utf8') !== startedWith) log('panel.js の変更は、次に egg を再起動したときに反映されます');
    if (child?.connected) child.send({ type: 'reload' });
  });
  u.on('error', () => { clearTimeout(timer); checking = false; });
}
if (AUTO) setInterval(check, CHECK_MS);

// パネルのコンソール入力は main.js に渡す
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (child) child.stdin.write(`${line}\n`);
  else queue.push(`${line}\n`); // 入れ替え中。新しい main.js に渡す
});
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    stopping = true;
    if (child) child.kill(sig);
    else queue.push('end\n'); // 立ち上げ直す途中。サーバーを止めてもらうため、次の main.js に頼む
  });
}

startMain();
