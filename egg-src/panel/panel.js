'use strict';
// 起動の入口。GitHub の最新版を取り込んでから本体を動かす
const path = require('path');
const { spawnSync } = require('child_process');

if ((process.env.AUTO_UPDATE || 'true').toLowerCase() !== 'false') {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'update.js')], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 60000 });
  if (r.status !== 0) console.log('[egg] 更新できなかったので、今の版で起動します');
}
require('./main.js');
