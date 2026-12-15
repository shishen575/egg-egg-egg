'use strict';
const $ = (id) => document.getElementById(id);
const STATUS = { stopped: '停止中', starting: '起動中', running: '稼働中', stopping: '停止処理中' };
let selected = 'lobby';
let timer = null;

// 表示する文字列はすべて textContent で入れる (HTML として解釈させない)
function el(tag, text, props = {}) {
  const e = document.createElement(tag);
  e.textContent = text;
  return Object.assign(e, props);
}
const say = (text, error = false) => {
  $('message').textContent = text;
  $('message').className = error ? 'error' : '';
};

async function api(path, body, raw) {
  const res = await fetch(path, body === undefined && !raw ? {} : {
    method: 'POST',
    headers: { 'X-Panel': '1', 'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
    body: raw || JSON.stringify(body),
  });
  const data = await res.json();
  if (res.status === 401 && path !== '/api/login') showLogin();
  if (!res.ok) throw Object.assign(new Error(data.error || res.status), { code: data.code });
  return data;
}

async function run(label, fn) {
  say(`${label}…`);
  try {
    const note = await fn();
    say(note || `${label}: 完了`);
  } catch (e) {
    say(e.message, true);
  }
  await refresh().catch(() => {});
}

function showLogin() {
  clearInterval(timer);
  $('app').hidden = true;
  $('login').hidden = false;
}

async function refresh() {
  const s = await api('/api/status');
  $('login').hidden = true;
  $('app').hidden = false;
  $('stale').hidden = !s.velocityStale;
  $('memory').textContent = `メモリ割り当て ${s.memory.used}MB / ${s.memory.limit || '上限なし'}${s.memory.limit ? 'MB' : ''}・Paper ${s.version}`;
  if (!s.servers.some((x) => x.name === selected)) selected = 'lobby';

  $('servers').replaceChildren(...s.servers.map((x) => {
    const row = el('div', '', { className: `row${x.name === selected ? ' active' : ''}` });
    const button = (text, onclick, disabled = false) => el('button', text, { onclick, disabled, type: 'button' });
    const act = (path, label) => () => run(`${x.name} を${label}`, () => api(path, { server: x.name }).then(() => {}));
    const off = x.status === 'stopped';
    row.append(
      button(x.name, () => selectServer(x.name)),
      el('span', STATUS[x.status], { className: `status ${x.status}` }),
      el('span', `${x.memory}MB`),
      button('起動', act('/api/start', '起動'), !off),
      button('停止', act('/api/stop', '停止'), off),
      button('再起動', act('/api/restart', '再起動'), off),
    );
    if (x.name !== 'velocity' && x.name !== 'lobby') {
      row.append(button('削除', () => {
        if (confirm(`${x.name} を一覧から削除します。ファイルは trash フォルダに移ります。`)) act('/api/servers/remove', '削除')();
      }, !off));
    }
    return row;
  }));

  $('selected').textContent = selected;
  const { lines } = await api(`/api/log?server=${encodeURIComponent(selected)}`);
  const box = $('log');
  const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
  box.textContent = lines.join('\n');
  if (atEnd) box.scrollTop = box.scrollHeight;
}

async function loadPlugins() {
  const server = selected;
  const { plugins } = await api(`/api/plugins?server=${encodeURIComponent(server)}`);
  $('plugins').replaceChildren(...(plugins.length ? plugins.map((p) => {
    const li = el('li', `${p.file}${p.enabled ? '' : ' (無効)'} `);
    li.append(el('button', p.enabled ? '無効にする' : '有効にする', {
      onclick: () => run('プラグインを変更', async () => {
        await api('/api/plugins/toggle', { server, file: p.file, enabled: !p.enabled });
        await loadPlugins();
      }),
    }));
    return li;
  }) : [el('li', 'まだありません')]));
}

// ---------- 接続先 ----------
// HTTP では navigator.clipboard が使えないので、入力欄を選択してコピーする
function addressRow(t) {
  const row = el('div', '', { className: 'row' });
  const box = el('input', '', { value: t.address, readOnly: true, size: 36 });
  box.onfocus = () => box.select();
  row.append(
    el('span', t.type),
    box,
    el('button', 'コピー', { type: 'button', onclick: () => { box.select(); say(document.execCommand('copy') ? 'コピーしました' : '選択した文字をコピーしてください'); } }),
    el('span', t.local ? `転送先 ${t.local}` : '', { className: 'note' }),
  );
  if (t.warning) row.append(el('span', t.warning, { className: 'error' }));
  return row;
}

async function loadNetwork() {
  const n = await api('/api/network');
  const rows = n.tunnels.map(addressRow);
  rows.push(...n.pending.map((text) => el('p', `準備中 ${text}`)));
  if (n.error) rows.push(el('p', n.error, { className: 'error' }));
  else if (!rows.length) rows.push(el('p', 'トンネルがまだありません'));
  $('tunnels').replaceChildren(...rows);
  $('internal').replaceChildren(...n.internal.map((i) => el('li', `${i.name}: ${i.address}`)));
}

$('netRefresh').onclick = () => run('接続先を更新', loadNetwork);
$('createTunnels').onclick = () => {
  if (!confirm('playit のアカウントに、足りないトンネルを作成します。よろしいですか?')) return;
  run('トンネルを作成', async () => {
    const r = await api('/api/playit/create', {});
    await loadNetwork();
    return r.note;
  });
};

// ---------- プラグインの自動更新 ----------
function showGeyser(g) {
  const time = g.checked ? new Date(g.checked).toLocaleString() : 'まだ';
  $('geyserNote').textContent = `${g.auto
    ? '新しい版は自動でダウンロードし、そのサーバーの次の起動で入れ替えます。'
    : '自動更新は止めています (変数 GEYSER_AUTO_UPDATE)。'} 最終確認: ${time}`;
  const rows = g.plugins.map((x) => {
    const state = x.note || (!x.update ? '最新' : x.ready ? `更新待ち (${x.server} の再起動で反映)` : '新しい版があります');
    if (x.error) return el('li', `${x.label}: ${x.current || '?'} … 確認できません (${x.error})`, { className: 'error' });
    return el('li', `${x.label}: ${x.current} → 最新 ${x.latest} … ${state}`);
  });
  if (g.error) rows.push(el('li', g.error, { className: 'error' }));
  if (!rows.length) rows.push(el('li', '対象がありません'));
  $('geyserList').replaceChildren(...rows);
  $('geyserBadge').hidden = !g.plugins.some((x) => x.update);
}
const loadGeyser = async () => showGeyser(await api('/api/geyser'));

$('geyserCheck').onclick = () => run('プラグインの更新を確認', async () => {
  showGeyser(await api('/api/geyser/check', {}));
});
$('geyserUpdate').onclick = () => {
  if (!confirm('新しい版があれば入れて、該当するサーバーを再起動します。velocity が含まれる場合は参加中の全員が一度切断されます。よろしいですか?')) return;
  run('プラグインを更新', async () => {
    const r = await api('/api/geyser/update', {});
    await loadGeyser();
    return r.note;
  });
};

// ---------- バージョンを上げる ----------
async function loadVersions() {
  const data = await api('/api/versions');
  $('versions').replaceChildren(...Object.entries(data).map(([project, v]) => {
    const row = el('div', '', { className: 'row' });
    row.append(el('span', `${v.label} ${v.current}`));
    if (v.error) { row.append(el('span', `一覧を取得できません (${v.error})`, { className: 'error' })); return row; }
    if (!v.options.length) { row.append(el('span', '新しいバージョンはありません', { className: 'note' })); return row; }
    const select = el('select', '');
    select.append(...v.options.map((o) => el('option', `${o.version}${o.pre ? ' (正式版の前)' : ''}`, { value: o.version })));
    row.append(select, el('button', 'このバージョンに上げる', {
      type: 'button',
      onclick: () => {
        const to = select.value;
        const warn = project === 'paper'
          ? `Paper を ${v.current} から ${to} に上げ、全サーバーを再起動します。ワールドは ${v.current} に戻せません。バックアップは取りましたか?`
          : `Velocity を ${v.current} から ${to} に上げ、velocity を再起動します。参加中の全員が一度切断されます。`;
        if (!confirm(warn)) return;
        run(`${v.label} を ${to} に上げる`, async () => {
          const r = await api('/api/versions', { project, version: to });
          await loadVersions();
          await loadGeyser();
          return r.note;
        });
      },
    }));
    return row;
  }));
}
$('versionsLoad').onclick = () => run('バージョン一覧を取得', loadVersions);

// ---------- ポート設定 ----------
async function loadPorts() {
  const d = await api('/api/ports');
  $('panelPort').textContent = d.panel ?? '(なし)';
  const field = (label, key, value) => {
    const wrap = el('label', `${label} `);
    wrap.append(el('input', '', { type: 'number', min: 1024, max: 65535, required: true, value, name: key }));
    return wrap;
  };
  $('portFields').replaceChildren(
    field('Java版 (velocity)', 'velocity', d.velocity),
    field('統合版 (Geyser)', 'geyser', d.geyser),
    ...d.servers.map((s) => field(s.name, `server:${s.name}`, s.port)),
  );
}

// ---------- ファイル管理 ----------
let cwd = '';
let editing = null; // { server, path }
const join = (dir, name) => (dir ? `${dir}/${name}` : name);
const closeEditor = () => { editing = null; $('editor').hidden = true; };

async function loadFiles() {
  const server = selected;
  const { entries } = await api(`/api/files?${new URLSearchParams({ server, path: cwd })}`);
  $('cwd').textContent = `${server}/${cwd}`;
  $('up').disabled = !cwd;
  $('files').replaceChildren(...entries.map((f) => {
    const path = join(cwd, f.name);
    const li = el('li', '');
    const button = (text, onclick) => el('button', text, { type: 'button', onclick });
    const change = (label, url, body) => run(label, async () => { await api(url, body); await loadFiles(); });
    li.append(
      button(f.dir ? `${f.name}/` : f.name, () => run('開く', async () => {
        if (f.dir) { cwd = path; closeEditor(); await loadFiles(); return; }
        const { text } = await api(`/api/file?${new URLSearchParams({ server, path })}`);
        editing = { server, path };
        $('editing').textContent = `${server}/${path}`;
        $('editor').elements.content.value = text;
        $('editor').hidden = false;
      })),
      el('span', f.dir ? ' ' : ` ${Math.ceil(f.size / 1024)}KB `),
    );
    if (!f.dir) li.append(el('a', 'ダウンロード', { href: `/api/download?${new URLSearchParams({ server, path })}` }));
    li.append(
      button('名前変更', () => {
        const name = prompt('新しい名前', f.name);
        if (name && name !== f.name) change('名前変更', '/api/files/rename', { server, path, to: join(cwd, name) });
      }),
      button('削除', () => {
        if (confirm(`${path} を削除します (trash に移動)`)) change('削除', '/api/files/delete', { server, path });
      }),
    );
    return li;
  }));
}

function selectServer(name) {
  selected = name;
  cwd = '';
  closeEditor();
  $('results').replaceChildren();
  run(`${name} を選択`, async () => { await loadPlugins(); await loadFiles(); });
}

$('up').onclick = () => { cwd = cwd.split('/').slice(0, -1).join('/'); closeEditor(); run('移動', loadFiles); };
$('closeEditor').onclick = closeEditor;
$('mkdir').onclick = () => {
  const name = prompt('フォルダ名');
  if (name) run('フォルダ作成', async () => { await api('/api/files/mkdir', { server: selected, path: join(cwd, name) }); await loadFiles(); });
};
$('newfile').onclick = () => {
  const name = prompt('ファイル名');
  if (!name) return;
  editing = { server: selected, path: join(cwd, name) };
  $('editing').textContent = `${selected}/${editing.path} (未保存)`;
  $('editor').elements.content.value = '';
  $('editor').hidden = false;
};

function onSubmit(id, fn) {
  $(id).addEventListener('submit', (event) => {
    event.preventDefault();
    fn(event.target);
  });
}

onSubmit('login', async (form) => {
  $('loginError').textContent = '';
  try {
    await api('/api/login', { user: form.user.value, password: form.password.value });
    form.reset();
    await start();
  } catch (e) {
    $('loginError').textContent = e.message;
  }
});

onSubmit('add', (form) => run('サーバーを追加', async () => {
  const name = form.elements.name.value;
  const f = form.elements;
  const r = await api('/api/servers/add', {
    name, gamemode: f.gamemode.value, memory: Number(f.memory.value), world: f.world.value, difficulty: f.difficulty.value,
    structures: f.structures.checked, rescue: f.rescue.checked, comfort: f.comfort.checked,
  });
  form.reset();
  selected = name;
  cwd = '';
  closeEditor();
  await loadPlugins();
  await loadFiles();
  await loadPorts();
  return r.note;
}));

onSubmit('command', (form) => run('コマンドを送信', async () => {
  await api('/api/command', { server: selected, command: form.elements.command.value });
  form.reset();
}));

onSubmit('upload', (form) => run('アップロード', async () => {
  const file = form.elements.file.files[0];
  const q = new URLSearchParams({ server: selected, name: file.name });
  await api(`/api/upload?${q}`, undefined, file);
  form.reset();
  await loadPlugins();
}));

onSubmit('search', (form) => run('検索', async () => {
  const server = selected;
  const q = new URLSearchParams({ server, q: form.elements.q.value });
  const { hits } = await api(`/api/search?${q}`);
  $('results').replaceChildren(...hits.map((h) => {
    const li = el('li', '');
    li.append(
      el('a', h.title, { href: `https://modrinth.com/plugin/${encodeURIComponent(h.slug)}`, target: '_blank', rel: 'noreferrer' }),
      el('span', ` ${h.description} `),
      el('button', `${server} に入れる`, {
        onclick: () => run(`${h.title} を導入`, async () => {
          let r;
          try {
            r = await api('/api/plugins/install', { server, id: h.id });
          } catch (e) {
            if (e.code !== 'unsupported' || !confirm(`${e.message}。対応表にない最新版を入れますか? 動かないこともあるので、入れたら再起動してログを確認してください。`)) throw e;
            r = await api('/api/plugins/install', { server, id: h.id, force: true });
          }
          await loadPlugins();
          const extra = r.needs ? `。必須の依存プラグインが${r.needs}件あります。配布ページで確認してください` : '';
          return `${r.file} を ${server} に入れました。再起動で反映されます${extra}`;
        }),
      }),
    );
    return li;
  }));
  return `${hits.length}件`;
}));

onSubmit('fileUpload', (form) => run('アップロード', async () => {
  const file = form.elements.file.files[0];
  const q = new URLSearchParams({ server: selected, path: join(cwd, file.name) });
  await api(`/api/files/upload?${q}`, undefined, file);
  form.reset();
  await loadFiles();
}));

onSubmit('editor', (form) => run('保存', async () => {
  await api('/api/files/save', { ...editing, content: form.elements.content.value });
  $('editing').textContent = `${editing.server}/${editing.path}`;
  await loadFiles();
  return '保存しました。反映にはサーバーの再起動が必要な場合があります';
}));

onSubmit('ports', (form) => run('ポートを保存', async () => {
  const body = { servers: {} };
  for (const input of form.querySelectorAll('input')) {
    if (input.name.startsWith('server:')) body.servers[input.name.slice(7)] = Number(input.value);
    else body[input.name] = Number(input.value);
  }
  const r = await api('/api/ports', body);
  await loadPorts();
  await loadNetwork();
  return r.note;
}));

$('logout').onclick = async () => { await api('/api/logout', {}).catch(() => {}); showLogin(); };

async function start() {
  await refresh();
  await loadPlugins();
  await loadFiles();
  loadNetwork().catch((e) => say(e.message, true));
  await loadPorts();
  await loadGeyser();
  clearInterval(timer);
  timer = setInterval(() => refresh().then(() => $('geyser').open && loadGeyser()).catch(() => {}), 3000);
}
start().catch(showLogin);
