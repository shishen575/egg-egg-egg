'use strict';
// Velocity + Paper (複数) + playit をまとめて管理する。依存パッケージなし。
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const net = require('net');

// 遠いサーバーは標準の待ち時間 (0.25秒前後) では接続できず fetch が失敗するので延ばす
net.setDefaultAutoSelectFamilyAttemptTimeout?.(5000);

const ROOT = path.resolve(__dirname, '..');
const env = process.env;
// 管理画面で選んだバージョン (version.json) は、変数 MC_VERSION / VELOCITY_VERSION より優先する
const VERSION_FILE = path.join(ROOT, 'version.json');
const chosen = (() => { try { return JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8')); } catch { return {}; } })();
let MC_VERSION = chosen.paper || env.MC_VERSION || '26.3';
let VELOCITY_VERSION = chosen.velocity || env.VELOCITY_VERSION || '4.3.1';
const SERVER_PORT = Number(env.SERVER_PORT) || 25565; // パネルが自動で割り当てたポート
const SERVER_MEMORY = Number(env.SERVER_MEMORY) || 0; // 0 は上限なし
const PANEL_USER = env.PANEL_USER || 'admin';
const PANEL_PASSWORD = env.PANEL_PASSWORD || '';
const PANEL_ON = PANEL_PASSWORD.length >= 12;
// 管理画面は割り当てポートで開く。Java版と統合版のポートは管理画面で変更できる (ports.json に保存)
const DEFAULT_VELOCITY_PORT = !PANEL_ON ? SERVER_PORT : SERVER_PORT === 25565 ? 25564 : 25565;
const GAMEMODES = ['survival', 'creative', 'adventure'];
const NAME_RE = /^[a-z][a-z0-9-]{0,19}$/;
const JAR_RE = /^[A-Za-z0-9][A-Za-z0-9._+() -]{0,120}\.jar$/;
const RESERVED = ['velocity', 'all', 'end', 'stop', 'try', 'panel', 'cache', 'node', 'trash', 'playit', 'playit-certs', 'mariadb', 'run'];
const UA = 'mc-network-egg/1.0 (+https://github.com/shishen575/egg-egg-egg)'; // PaperMC は連絡先付きの UA が必要
const MAX_UPLOAD = 100 * 1024 * 1024;

const p = (...a) => path.join(ROOT, ...a);
const exists = (f) => fs.existsSync(f);
const writeNew = (f, text) => { if (!exists(f)) fs.writeFileSync(f, text); };
const log = (m) => console.log(`[egg] ${m}`);
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });

if ((env.EULA || '').toLowerCase() !== 'true') {
  log('Minecraft EULA (https://aka.ms/MinecraftEULA) に同意する場合は、変数 EULA を true にしてください。');
  process.exit(1);
}

// ---------- サーバー一覧と設定ファイル ----------
const STATE = p('servers.json');
const mem = (v, d) => Number(v) || d;
let servers = exists(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : [
  { name: 'lobby', port: 25566, memory: mem(env.LOBBY_MEMORY, 1024), gamemode: 'adventure' },
  { name: 'survival', port: 25567, memory: mem(env.SURVIVAL_MEMORY, 3072), gamemode: 'survival' },
  { name: 'creative', port: 25568, memory: mem(env.CREATIVE_MEMORY, 2048), gamemode: 'creative' },
];
const VELOCITY_MEMORY = mem(env.VELOCITY_MEMORY, 768);
const JAVA_CPUS = Number(env.JAVA_CPUS) || 2; // 各 Java が使うつもりになる CPU 数
const START_GAP = Number(env.START_GAP ?? 3000);
const START_TIMEOUT = 180000;
const saveState = () => fs.writeFileSync(STATE, JSON.stringify(servers, null, 2));

fs.mkdirSync(p('velocity', 'plugins'), { recursive: true });
writeNew(p('velocity', 'forwarding.secret'), crypto.randomBytes(24).toString('hex'));
const SECRET = fs.readFileSync(p('velocity', 'forwarding.secret'), 'utf8').trim();

const PORTS_FILE = p('ports.json');
let ports = exists(PORTS_FILE) ? JSON.parse(fs.readFileSync(PORTS_FILE, 'utf8')) : {};
const velocityPort = () => ports.velocity || DEFAULT_VELOCITY_PORT;
const geyserPort = () => ports.geyser || 19132;

function setPorts(body) {
  const next = [
    { key: 'velocity', port: Number(body.velocity) },
    { key: 'geyser', port: Number(body.geyser) },
    ...servers.map((s) => ({ key: s.name, port: Number(body.servers?.[s.name] ?? s.port) })),
  ];
  const used = new Set(PANEL_ON ? [SERVER_PORT] : []);
  for (const { key, port } of next) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw fail(`${key}: ポートは 1024〜65535 の数字にしてください`);
    if (used.has(port)) throw fail(`${key}: ポート ${port} は管理画面か他のサーバーと重複しています`);
    used.add(port);
  }
  // Geyser は未指定からの初回指定でも設定の書き換えが必要なので、保存値と比べる
  const proxyChanged = next[0].port !== velocityPort() || next[1].port !== ports.geyser;
  const changed = servers.filter((s) => s.port !== next.find((n) => n.key === s.name).port);
  ports = { velocity: next[0].port, geyser: next[1].port };
  fs.writeFileSync(PORTS_FILE, JSON.stringify(ports, null, 2));
  for (const s of servers) s.port = next.find((n) => n.key === s.name).port;
  saveState();
  writeVelocityConfig();
  return { note: syncPorts(changed.map((s) => s.name), proxyChanged) };
}

// ポートを変えたら、動いているサーバーを自動で再起動して食い違いを残さない
function syncPorts(changed, proxyChanged) {
  const restart = changed.filter(running);
  if (proxyChanged && running('velocity')) restart.push('velocity');
  const reload = !proxyChanged && changed.length > 0 && running('velocity');
  // 停止には時間がかかるので、応答を返してから裏で進める
  job((async () => {
    for (const name of restart) {
      try { await stop(name); start(name); await settled(name); } catch (e) { log(`${name} を再起動できません: ${e.message}`); }
    }
    if (reload) send('velocity', 'velocity reload');
  })()).catch((e) => log(`ポートの反映に失敗しました: ${e.message}`));
  if (restart.length) return `保存しました。自動で再起動して反映します: ${restart.join(', ')}`;
  return reload ? '保存して velocity に反映しました' : '保存しました';
}

// 管理画面でポートを指定した場合は、Geyser の設定の bedrock: にも反映する (設定は初回起動で作られる)
function setGeyserPort() {
  const file = p('velocity', 'plugins', 'Geyser-Velocity', 'config.yml');
  if (!ports.geyser) return;
  if (!exists(file)) return log('Geyser の設定がまだありません。起動後に velocity を再起動するとポートが反映されます');
  let section = '';
  const text = fs.readFileSync(file, 'utf8').split('\n').map((line) => {
    const top = /^([A-Za-z][\w-]*):/.exec(line);
    if (top) section = top[1];
    if (section !== 'bedrock') return line;
    return line.replace(/^(\s+port:\s*)\d+/, `$1${ports.geyser}`).replace(/^(\s+clone-remote-port:\s*)true/, '$1false');
  }).join('\n');
  fs.writeFileSync(file, text);
}

function setupBackend(s) {
  fs.mkdirSync(p(s.name, 'config'), { recursive: true });
  fs.mkdirSync(p(s.name, 'plugins'), { recursive: true });
  if (!exists(p(s.name, 'server.jar'))) fs.copyFileSync(p('cache', 'paper.jar'), p(s.name, 'server.jar'));
  fs.writeFileSync(p(s.name, 'eula.txt'), 'eula=true\n');
  writeNew(p(s.name, 'server.properties'), [
    'server-ip=127.0.0.1', `server-port=${s.port}`, 'online-mode=false', 'enforce-secure-profile=false',
    `gamemode=${s.gamemode}`, `force-gamemode=${s.gamemode !== 'survival'}`, `motd=${s.name}`, 'white-list=false',
    // 追加時に選んだ作成オプション (最初の server.properties にだけ書く)
    ...(s.world === 'flat' ? ['level-type=minecraft:flat'] : []),
    ...(s.structures === false ? ['generate-structures=false'] : []),
    ...(s.difficulty ? [`difficulty=${s.difficulty}`] : []),
    '',
  ].join('\n'));
  if (s.rescue) writeRescuePack(s.name);
  const props = p(s.name, 'server.properties');
  fs.writeFileSync(props, fs.readFileSync(props, 'utf8').replace(/^server-port=.*$/m, `server-port=${s.port}`));
  writeMenuPack(s.name);
  writeNew(p(s.name, 'config', 'paper-global.yml'),
    `proxies:\n  velocity:\n    enabled: true\n    online-mode: true\n    secret: '${SECRET}'\n`);
}

// スーパーフラットで地面 (y=-61 以下) に入った人を地上へ戻すデータパック
function writeRescuePack(name) {
  const base = p(name, 'world', 'datapacks', 'egg-lobby');
  fs.mkdirSync(path.join(base, 'data', 'egg', 'function'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data', 'minecraft', 'tags', 'function'), { recursive: true });
  writeNew(path.join(base, 'pack.mcmeta'), JSON.stringify({ pack: { description: 'lobby rescue', min_format: 121, max_format: 999 } }));
  writeNew(path.join(base, 'data', 'egg', 'function', 'rescue.mcfunction'),
    'execute as @a at @s positioned ~ -62 ~ if entity @s[dx=0,dy=-30,dz=0] run tp @s 0.5 -60 0.5\n');
  writeNew(path.join(base, 'data', 'minecraft', 'tags', 'function', 'tick.json'), JSON.stringify({ values: ['egg:rescue'] }));
}

// 右クリックでサーバー移動の画面を開く MENU アイテム。持っていない人には配り直し、落とした分は消す
const propsOf = (name) => (exists(p(name, 'server.properties')) ? fs.readFileSync(p(name, 'server.properties'), 'utf8') : '');
const levelOf = (name) => /^level-name=([\w .-]+?)\s*$/m.exec(propsOf(name))?.[1] || 'world';
const MENU_ITEM ='carrot_on_a_stick[custom_data~{egg_menu:1b}]';
const MENU_LABELS = { lobby: 'ロビー', survival: 'サバイバル', creative: 'クリエイティブ', gun: '銃' };
const MENU_COMMANDS = [
  [/^EconomyShopGUI/i, 'ショップ', 'economyshopgui:shop'],
  [/^EconomyShopGUI/i, 'まとめて売る', 'sellgui'],
  [/^iConomy/i, '残高', 'money'],
  [/^Jobs/i, '職業', 'jobs browse'],
  [/^mcMMO/i, 'スキル', 'mcstats'],
  [/^QualityArmory/i, '銃を作る', 'qa craft'],
  [/^QualityArmory/i, '銃を買う', 'qa shop'],
  [/^GMusic/i, '音楽', 'gmusic'],
];
function writeMenuPack(name) {
  const level = levelOf(name);
  const base = p(name, level, 'datapacks', 'egg-menu');
  const others = servers.map((s) => s.name).filter((n) => n !== name)
    .sort((a, b) => (b === 'lobby') - (a === 'lobby'));
  const button = (label, command) => ({ label, action: { type: 'run_command', command } });
  // そのサーバーに入っているプラグインの分だけ、機能のボタンを出す
  const dir = p(name, 'plugins');
  const jars = exists(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jar')) : [];
  const actions = [
    ...MENU_COMMANDS.filter(([jar]) => jars.some((f) => jar.test(f))).map(([, label, command]) => button(label, command)),
    ...others.map((n) => button(MENU_LABELS[n] || n, `server ${n}`)),
  ];
  // 移動先がないときは画面を出さない (ボタンが0個の画面は読み込めない)
  const open = actions.length
    ? `dialog show @s ${JSON.stringify({ type: 'minecraft:multi_action', title: 'MENU', actions, columns: 1 })}`
    : 'tellraw @s "移動できるサーバーがありません"';
  // 1.21.5 以前の画面 (ViaBackwards の代用) では移動コマンドが Velocity に届かないので、チャットにもリンクを出す
  const links = others.length ? `tellraw @s ${JSON.stringify(['移動: ', ...others.map((n) => ({
    text: `[${MENU_LABELS[n] || n}] `, color: 'aqua', click_event: { action: 'run_command', command: `server ${n}` },
  }))])}\n` : '';
  const missing = ['container.*', 'weapon.offhand', 'player.cursor', 'player.crafting.*']
    .map((slot) => `unless items entity @s ${slot} ${MENU_ITEM}`).join(' ');
  const files = {
    'pack.mcmeta': JSON.stringify({ pack: { description: 'server menu', min_format: 121, max_format: 999 } }),
    'data/minecraft/tags/function/load.json': JSON.stringify({ values: ['egg_menu:load'] }),
    'data/minecraft/tags/function/tick.json': JSON.stringify({ values: ['egg_menu:tick'] }),
    // /trigger menu は OP でなくても使える
    'data/egg_menu/function/load.mcfunction': 'scoreboard objectives add egg_menu_use minecraft.used:minecraft.carrot_on_a_stick\nscoreboard objectives add menu trigger\n',
    'data/egg_menu/function/tick.mcfunction': [
      'execute as @a[scores={menu=1..}] run function egg_menu:open',
      'scoreboard players set @a menu 0',
      'scoreboard players enable @a menu',
      `execute as @a[scores={egg_menu_use=1..}] if items entity @s weapon.* ${MENU_ITEM} run function egg_menu:open`,
      'scoreboard players set @a egg_menu_use 0',
      'kill @e[type=item,nbt={Item:{components:{"minecraft:custom_data":{egg_menu:1b}}}}]',
      `execute as @a ${missing} run function egg_menu:give`,
      '',
    ].join('\n'),
    'data/egg_menu/function/give.mcfunction': [
      // 右端が空いていればそこへ、埋まっていれば空きスロットへ (持ち物は上書きしない)
      'execute unless items entity @s hotbar.8 * run return run item replace entity @s hotbar.8 with carrot_on_a_stick[item_name="MENU",item_model="minecraft:compass",custom_data={egg_menu:1b}]',
      'give @s carrot_on_a_stick[item_name="MENU",item_model="minecraft:compass",custom_data={egg_menu:1b}]',
      '',
    ].join('\n'),
    'data/egg_menu/function/open.mcfunction': `${links}${open}\n`,
  };
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(base, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

// サーバーの増減を、起動中の各サーバーの MENU に反映する
function refreshMenus(except) {
  for (const s of servers) {
    if (s.name === except || !running(s.name)) continue;
    writeMenuPack(s.name);
    send(s.name, 'minecraft:reload');
  }
}

// ---------- BlueMap の地図 ----------
// BlueMap を入れたサーバーの地図ページに、ほかのサーバーの地上も並べる
let mapsStale = false;
function syncMaps() {
  const host = servers.find((s) => exists(p(s.name, 'plugins', 'BlueMap', 'maps'))
    && fs.readdirSync(p(s.name, 'plugins')).some((f) => /^bluemap.*\.jar$/i.test(f)));
  if (!host) return;
  const dir = p(host.name, 'plugins', 'BlueMap', 'maps');
  const maps = fs.readdirSync(dir).filter((f) => f.endsWith('.conf')).map((f) => {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    return { f, text, server: /^world:\s*"\.\.\/([^/"]+)\//m.exec(text)?.[1] }; // server は別サーバーを指す地図だけ
  });
  // 削除されたサーバーの地図は外す (設定は残しておく)
  for (const m of maps) {
    if (!m.server || servers.some((s) => s.name === m.server)) continue;
    fs.renameSync(path.join(dir, m.f), path.join(dir, `${m.f}.removed`));
    mapsStale = true;
  }
  // 自分のサーバーの地上の地図をひな形にする
  const base = maps.find((m) => !m.server && /^world:/m.test(m.text) && /^dimension:\s*"minecraft:overworld"/m.test(m.text));
  servers.forEach((s, i) => {
    const file = path.join(dir, `${s.name}.conf`);
    if (!base || s === host || maps.some((m) => m.server === s.name) || exists(file)) return;
    const level = levelOf(s.name);
    // ワールドが作られる前に追加すると BlueMap がエラーになる
    if (!exists(p(s.name, level, 'dimensions', 'minecraft', 'overworld', 'region'))) return;
    const set = (text, key, value) => text.replace(new RegExp(`^${key}:.*$`, 'm'), () => `${key}: ${value}`);
    let text = set(base.text, 'world', JSON.stringify(`../${s.name}/${level}`));
    text = set(text, 'name', JSON.stringify(MENU_LABELS[s.name] || s.name));
    text = set(text, 'sorting', (i + 1) * 10);
    // スーパーフラットは地面が低いので、洞窟を隠す処理を切る
    if (/^level-type=.*flat/m.test(propsOf(s.name))) text = set(text, 'remove-caves-below-y', -10000);
    fs.writeFileSync(file, text);
    mapsStale = true;
  });
  if (!mapsStale) return;
  const { status } = proc(host.name);
  if (status === 'running') send(host.name, 'bluemap reload');
  if (status !== 'starting') mapsStale = false; // 停止中は次の起動で読み込まれる
}
const trySyncMaps = () => { try { syncMaps(); } catch (e) { log(`地図の更新に失敗しました: ${e.message}`); } };

// ---------- OP・BAN の同期 ----------
// どれかのサーバーでの追加・解除を全サーバーに広げる。
// 起動中のサーバーはコマンドで、停止中はファイルを書き換えて合わせる。
const NAME_OK = /^\.?\w{1,32}$/;
const IP_OK = /^[0-9a-fA-F.:]{3,45}$/;
const reasonOf = (e) => String(e.reason || '').replace(/[\r\n]+/g, ' ');
const ACCESS = [
  { file: 'ops.json', key: 'uuid', id: (e) => NAME_OK.test(e.name) && e.name, add: (id) => `op ${id}`, remove: (id) => `deop ${id}` },
  { file: 'banned-players.json', key: 'uuid', id: (e) => NAME_OK.test(e.name) && e.name, add: (id, e) => `ban ${id} ${reasonOf(e)}`, remove: (id) => `pardon ${id}` },
  { file: 'banned-ips.json', key: 'ip', id: (e) => IP_OK.test(e.ip) && e.ip, add: (id, e) => `ban-ip ${id} ${reasonOf(e)}`, remove: (id) => `pardon-ip ${id}` },
];
const accessFile = p('shared-access.json');
const sentAccess = new Map(); // name -> 今の起動で送ったコマンド (失敗を繰り返し送らない)

function syncAccess() {
  const state = exists(accessFile) ? JSON.parse(fs.readFileSync(accessFile, 'utf8')) : {};
  const before = JSON.stringify(state);
  for (const kind of ACCESS) {
    const data = state[kind.file] ||= { all: {}, seen: {} };
    const current = new Map(); // name -> Map(key -> entry)
    for (const s of servers) {
      if (!exists(p(s.name))) continue;
      const file = p(s.name, kind.file);
      let list = [];
      if (exists(file)) {
        try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; } // 書き込み中は次の回に
      } else if (data.seen[s.name]?.length) delete data.seen[s.name]; // 消えたファイルは解除扱いにしない
      current.set(s.name, new Map(list.filter((e) => e[kind.key]).map((e) => [e[kind.key], e])));
    }
    // まず全サーバーの変化を取り込む
    for (const [name, entries] of current) {
      const seen = data.seen[name];
      for (const [k, e] of entries) if (!seen || !seen.includes(k)) data.all[k] = e;
      for (const k of seen || []) if (!entries.has(k)) delete data.all[k];
    }
    // 次に各サーバーを合わせる
    for (const [name, entries] of current) {
      const missing = Object.entries(data.all).filter(([k]) => !entries.has(k));
      const extra = [...entries].filter(([k]) => !data.all[k]);
      data.seen[name] = [...entries.keys()];
      if (!missing.length && !extra.length) continue;
      if (!running(name)) {
        fs.writeFileSync(p(name, kind.file), JSON.stringify(Object.values(data.all), null, 2));
        data.seen[name] = Object.keys(data.all);
      } else if (proc(name).status === 'running') {
        const sent = sentAccess.get(name) || sentAccess.set(name, new Set()).get(name);
        for (const [list, command] of [[missing, kind.add], [extra, kind.remove]]) {
          for (const [, e] of list) {
            const id = kind.id(e);
            const line = id && command(id, e).trim();
            if (line && !sent.has(line)) { sent.add(line); send(name, line); }
          }
        }
        // 反対の操作は、あとでもう一度送れるようにする
        for (const [, e] of missing) if (kind.id(e)) sent.delete(kind.remove(kind.id(e), e).trim());
        for (const [, e] of extra) if (kind.id(e)) sent.delete(kind.add(kind.id(e), e).trim());
      }
    }
  }
  if (JSON.stringify(state) !== before) fs.writeFileSync(accessFile, JSON.stringify(state, null, 2));
}
const trySyncAccess = () => { try { syncAccess(); } catch (e) { log(`OP・BANの同期に失敗しました: ${e.message}`); } };

// 追加したサーバーの初回起動後に、コマンドでしかできない設定を入れる
const INIT_DELAY = 5000; // Done 直後のコマンドは失敗することがあるので少し待つ
function initWorld(name) {
  const s = servers.find((x) => x.name === name);
  if (!s?.init) return;
  setTimeout(() => {
    if (!running(name)) return;
    const commands = [
      // スポーン周辺が未読み込みだと地下に出ることがあるので常時読み込みにする
      ...(s.world === 'flat' ? ['forceload add -16 -16 16 16', 'setworldspawn 0 -60 0'] : []),
      ...(s.comfort ? [
        'gamerule advance_time false', 'gamerule advance_weather false', 'time set noon', 'weather clear',
        'gamerule fall_damage false', 'gamerule spawn_mobs false', 'gamerule pvp false', 'gamerule keep_inventory true',
      ] : []),
    ];
    commands.forEach((c) => send(name, c));
    delete s.init;
    saveState();
  }, INIT_DELAY);
}

// velocity.toml の [servers] と bind だけを書き換える
function writeVelocityConfig() {
  const file = p('velocity', 'velocity.toml');
  writeNew(file, [
    'config-version = "2.8"', 'bind = "0.0.0.0:25565"', 'motd = "<green>My Server</green>"',
    'online-mode = true', 'force-key-authentication = false', 'player-info-forwarding-mode = "modern"',
    'forwarding-secret-file = "forwarding.secret"', '', '[servers]', '', '[forced-hosts]', '',
  ].join('\n'));
  const first = servers.some((s) => s.name === 'lobby') ? 'lobby' : servers[0].name;
  const block = ['[servers]', ...servers.map((s) => `${s.name} = "127.0.0.1:${s.port}"`), `try = ["${first}"]`, '', ''].join('\n');
  let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  text = text.replace(/^bind\s*=.*$/m, `bind = "0.0.0.0:${velocityPort()}"`);
  // 次の見出し行 ([...]) の直前まで。try の配列の行は見出しとみなさない
  const section = /^\[servers\][^\n]*\n(?:(?!\[[A-Za-z-]+\]\s*$)[^\n]*(?:\n|$))*/m;
  text = section.test(text) ? text.replace(section, () => block) : `${text}\n${block}`;
  fs.writeFileSync(file, text);
}

// ---------- 管理プログラムを入れ替えても止まらないプロセス ----------
// Java などの入出力をパイプにすると、管理プログラムが終わったときに一緒に止まってしまう。
// 入力は名前付きパイプ (FIFO)、出力はファイルにして、新しい管理プログラムが PID からつなぎ直せるようにする
const RUN = p('run');
fs.mkdirSync(RUN, { recursive: true });
const runFile = (id, ext) => path.join(RUN, `${id}.${ext}`);
const LOG_LIMIT = 20 * 1024 * 1024; // これを超えたら出力ファイルを空にする (最新の行は管理画面に残る)
const REPLAY_BYTES = 2 * 1024 * 1024; // つなぎ直すときに読み返す量

// /proc/<pid>/stat の起動時刻。PID の使い回しを見分けるのに使う。終了済み (ゾンビ) なら null
function startTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' || fields[0] === 'X' ? null : fields[19];
  } catch { return null; }
}

// 出力ファイルを追いかけて1行ずつ渡し、終了を見張る
function watchProcess(id, pid, child, { onLine, replay = false }) {
  const logFile = runFile(id, 'log');
  const info = { id, pid, exited: false, code: null, write, kill: (sig) => { try { process.kill(pid, sig); } catch {} } };
  let exitHandlers = [];
  info.onExit = (fn) => (info.exited ? fn(info.code) : exitHandlers.push(fn));
  let fd = null;
  let offset = 0;
  let rest = '';
  try {
    fd = fs.openSync(logFile, 'r');
    const size = fs.fstatSync(fd).size;
    offset = replay ? Math.max(0, size - REPLAY_BYTES) : 0;
  } catch {}
  const pump = (quiet) => {
    if (fd === null) return;
    const size = fs.fstatSync(fd).size;
    if (size < offset) offset = 0; // 空にされた
    while (offset < size) {
      const buf = Buffer.alloc(Math.min(size - offset, 1024 * 1024));
      const n = fs.readSync(fd, buf, 0, buf.length, offset);
      if (!n) break;
      offset += n;
      const parts = (rest + buf.toString('utf8', 0, n)).split('\n');
      rest = parts.pop();
      for (const line of parts) onLine(line.replace(/\r$/, ''), quiet);
    }
    if (size > LOG_LIMIT && !info.exited) { try { fs.truncateSync(logFile, 0); offset = 0; } catch {} }
  };
  if (replay) {
    pump(true);
    rest = ''; // 途中の行は捨てる
  }
  let input = null;
  function write(text) {
    if (info.exited) return;
    try {
      if (input === null) input = fs.openSync(runFile(id, 'in'), fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
      fs.writeSync(input, text);
    } catch (e) {
      if (input !== null) { try { fs.closeSync(input); } catch {} input = null; }
      throw fail(e.code === 'EAGAIN' ? `${id} が入力を受け付けていません` : `${id} に送れません (${e.code || e.message})`);
    }
  }
  const finish = (code) => {
    if (info.exited) return;
    try { pump(false); if (rest) onLine(rest, false); } catch {}
    info.exited = true;
    info.code = code ?? info.code;
    clearInterval(timer);
    for (const f of [fd, input]) if (f !== null) { try { fs.closeSync(f); } catch {} }
    fs.rmSync(runFile(id, 'json'), { force: true });
    fs.rmSync(runFile(id, 'in'), { force: true });
    const handlers = exitHandlers;
    exitHandlers = [];
    for (const fn of handlers) fn(info.code);
  };
  const born = startTime(pid);
  const timer = setInterval(() => {
    try { pump(false); } catch {}
    if (!child && startTime(pid) !== born) finish(null);
  }, 250);
  if (child) {
    child.on('exit', (code, signal) => setTimeout(() => finish(signal || code), 300)); // 最後の出力を読み切ってから
  }
  return info;
}

// 起動する。input を true にすると write() でコマンドを送れる
function launch(id, cmd, args, { cwd = ROOT, input = false, onLine }) {
  const logFile = runFile(id, 'log');
  fs.writeFileSync(logFile, '');
  const out = fs.openSync(logFile, 'a');
  let stdin = 'ignore';
  if (input) {
    const fifo = runFile(id, 'in');
    fs.rmSync(fifo, { force: true });
    const r = spawnSync('mkfifo', ['-m', '600', fifo]);
    if (r.status !== 0) { fs.closeSync(out); throw new Error('入力用の FIFO を作れません'); }
    stdin = fs.openSync(fifo, 'r+'); // 読み書き両用で開くと、誰も書いていなくても EOF にならない
  }
  let child;
  try { child = spawn(cmd, args, { cwd, stdio: [stdin, out, out] }); } finally {
    fs.closeSync(out);
    if (typeof stdin === 'number') fs.closeSync(stdin);
  }
  if (!child.pid) {
    const error = new Promise((resolve) => child.once('error', (e) => resolve(e.message)));
    const info = { id, pid: 0, exited: false, code: null, write: () => {}, kill: () => {} };
    let handlers = [];
    info.onExit = (fn) => (info.exited ? fn(info.code) : handlers.push(fn));
    error.then((msg) => { info.exited = true; info.code = msg; handlers.forEach((fn) => fn(msg)); handlers = []; });
    return info;
  }
  child.on('error', () => {});
  fs.writeFileSync(runFile(id, 'json'), JSON.stringify({ pid: child.pid, start: startTime(child.pid), cmd: path.basename(cmd) }));
  return watchProcess(id, child.pid, child, { onLine });
}

// 前の管理プログラムが起動したものが動いていれば、つなぎ直す
function reattach(id, { onLine }) {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(runFile(id, 'json'), 'utf8')); } catch { return null; }
  if (!saved.pid || !saved.start || startTime(saved.pid) !== saved.start) {
    fs.rmSync(runFile(id, 'json'), { force: true });
    return null;
  }
  return watchProcess(id, saved.pid, null, { onLine, replay: true });
}

// ---------- プロセス管理 ----------
const procs = new Map(); // name -> { child, status, lines }
let velocityStale = false;
let shuttingDown = false;
let announced = false;
let bedrockJoin = null; // Geyser が外部シグナリングに登録したときの接続先

const proc = (name) => {
  if (!procs.has(name)) procs.set(name, { child: null, status: 'stopped', lines: [] });
  return procs.get(name);
};
function record(name, line, quiet = false) {
  if (!quiet) console.log(`[${name}] ${line}`);
  const { lines } = proc(name);
  const join = name === 'velocity' && /Players can join at https:\/\/([A-Za-z0-9.-]+):(\d+)/.exec(line);
  if (join) bedrockJoin = { host: join[1], port: join[2] };
  lines.push(line);
  if (lines.length > 500) lines.shift();
}
const dirOf = (name) => p(name);
const known = (name) => name === 'velocity' || servers.some((s) => s.name === name);
const memOf = (name) => (name === 'velocity' ? VELOCITY_MEMORY : servers.find((s) => s.name === name).memory);
const running = (name) => Boolean(proc(name).child);
const usedMemory = () => [...procs].filter(([, v]) => v.child).reduce((n, [k]) => n + memOf(k), 0);

function start(name) {
  if (!known(name)) throw fail('そのサーバーはありません', 404);
  if (running(name)) throw fail('すでに起動しています');
  if (SERVER_MEMORY && usedMemory() + memOf(name) > SERVER_MEMORY) {
    throw fail(`メモリが足りません (使用中 ${usedMemory()}MB + ${memOf(name)}MB > 上限 ${SERVER_MEMORY}MB)`);
  }
  try { applyUpdates(name); } catch (e) { log(`${name} のプラグインを更新できません: ${e.message}`); }
  try { ensureLuckPerms(name); } catch (e) { log(`${name} に LuckPerms を入れられません: ${e.message}`); }
  if (name === 'velocity') { writeVelocityConfig(); setGeyserPort(); velocityStale = false; } else {
    setupBackend(servers.find((s) => s.name === name));
    sentAccess.delete(name);
    if (servers.some((s) => s.name === name)) trySyncAccess(); // 起動前にファイルを合わせる
  }

  // 全部が1つのコンテナなので、CPU数に比例して増えるスレッドを抑える (上限に当たると起動できない)
  const args = ['-Xms128M', `-Xmx${memOf(name)}M`, `-XX:ActiveProcessorCount=${JAVA_CPUS}`, '-Dterminal.jline=false', '-Dterminal.ansi=false',
    '-jar', name === 'velocity' ? 'velocity.jar' : 'server.jar'];
  if (name !== 'velocity') args.push('--nogui');
  const bin = env.JAVA_BIN || 'java';
  const [cmd, full] = bin.endsWith('.js') ? [process.execPath, [bin, ...args]] : [bin, args]; // .js はテスト用

  const state = proc(name);
  state.status = 'starting';
  state.child = launch(name, cmd, full, { cwd: dirOf(name), input: true, onLine: (line) => onServerLine(name, line) });
  watchServer(name, state.child);
}

function onServerLine(name, line, quiet = false) {
  const state = proc(name);
  record(name, line, quiet);
  if (line.includes('Done (') && state.status === 'starting') {
    state.status = 'running';
    if (quiet) return; // つなぎ直したとき。初回の設定は済んでいる
    if (name === 'velocity' && !announced) { announced = true; log('READY'); }
    if (name !== 'velocity') initWorld(name);
  }
}

function watchServer(name, child) {
  const state = proc(name);
  child.onExit((why) => {
    if (state.child !== child) return;
    state.child = null;
    state.status = 'stopped';
    record(name, `--- 終了しました${why == null ? '' : ` (${typeof why === 'number' ? `code ${why}` : why})`} ---`);
    // 管理画面がないと復旧できないので、Velocity が落ちたら全体を終了する
    if (name === 'velocity' && !PANEL_ON && !shuttingDown) shutdown(1);
  });
}

// 管理プログラムを入れ替えたあと、動き続けているサーバーにつなぎ直す
function reattachServers() {
  for (const name of ['velocity', ...servers.map((s) => s.name)]) {
    const state = proc(name);
    state.status = 'starting';
    const child = reattach(name, { onLine: (line, quiet) => onServerLine(name, line, quiet) });
    if (!child) { state.status = 'stopped'; continue; }
    state.child = child;
    if (name === 'velocity') announced = true;
    watchServer(name, child);
    log(`${name} (PID ${child.pid}) は動いたままなので、つなぎ直しました`);
  }
}

// 起動が終わる (または失敗して終了する) まで待つ
async function settled(name) {
  const until = Date.now() + START_TIMEOUT;
  while (proc(name).status === 'starting' && Date.now() < until && !shuttingDown) {
    await new Promise((r) => setTimeout(r, 200));
  }
}

// 一斉に起動すると負荷が重なるので、ロビーから1つずつ起動し、velocity は最後にする
async function startAll() {
  await geyserReady; // 新しいプラグインをダウンロードし終えてから起動する
  const order = [...servers.map((s) => s.name).sort((a, b) => (b === 'lobby') - (a === 'lobby')), 'velocity'];
  for (const name of order) {
    if (shuttingDown) return;
    if (running(name) || !known(name)) continue; // 待っている間に画面から操作されたもの
    try {
      start(name);
      await settled(name);
      await new Promise((r) => setTimeout(r, START_GAP));
    } catch (e) { log(`${name}: ${e.message}`); }
  }
}

function send(name, command) {
  const { child } = proc(name);
  if (!child) throw fail(`${name} は起動していません`);
  child.write(`${command.replace(/[\r\n]+/g, ' ')}\n`);
}

function stop(name) {
  const { child } = proc(name);
  if (!child) return Promise.resolve();
  proc(name).status = 'stopping';
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 90000);
    child.onExit(() => { clearTimeout(timer); resolve(); });
    try { child.write(name === 'velocity' ? 'end\n' : 'stop\n'); } catch { child.kill('SIGTERM'); }
  });
}

let playit = null;
function startPlayit() {
  if (!env.PLAYIT_SECRET) return log('PLAYIT_SECRET が空なので playit は起動しません');
  fs.writeFileSync(p('playit.toml'), `secret_key = ${JSON.stringify(env.PLAYIT_SECRET)}\n`, { mode: 0o600 });
  const onLine = (l, quiet) => { if (!quiet) console.log(`[playit] ${l}`); };
  playit = reattach('playit', { onLine });
  if (playit) log(`playit (PID ${playit.pid}) は動いたままなので、つなぎ直しました`);
  else {
    playit = launch('playit', p('playit'), ['--secret-path', p('playit.toml'), '--socket-path', '/tmp/playit.sock',
      '--cert-dir', p('playit-certs'), '--platform-docker'], { onLine });
  }
  playit.onExit((why) => {
    if (typeof why === 'string' && !playit.pid) log(`playit を起動できません: ${why}`);
    else if (!shuttingDown) log('playit が終了しました。外部から接続できません');
  });
}

// ---------- MariaDB (プラグイン用のデータベース) ----------
// 有効にすると公式の配布物を取得し、コンテナ内 (127.0.0.1) だけで動かす
const DB_ROOT = p('mariadb');
const DB_VERSION = '11.4';
const DB_API = env.MARIADB_API || 'https://downloads.mariadb.org/rest-api/mariadb';
const DB_PORT = Number(env.MARIADB_PORT) || 3306;
const DB_NAME = 'minecraft';
const db = { child: null, status: 'off', error: '', lines: [] };
const dbPath = (...a) => path.join(DB_ROOT, ...a);
const dbEnabled = () => exists(dbPath('enabled'));
const dbNote = (line) => {
  db.lines.push(line);
  if (db.lines.length > 200) db.lines.shift();
};
const dbLog = (m) => { dbNote(m); log(`MariaDB: ${m}`); };
const dbInfo = () => ({
  enabled: dbEnabled(), status: db.status, error: db.error, host: '127.0.0.1', port: DB_PORT,
  database: DB_NAME, user: DB_NAME, passwordFile: 'mariadb/password', log: db.lines.slice(-60),
});

function dbSecret(file) {
  fs.mkdirSync(DB_ROOT, { recursive: true });
  if (!exists(dbPath(file))) fs.writeFileSync(dbPath(file), crypto.randomBytes(18).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(dbPath(file), 'utf8').trim();
}

// 外部コマンドを実行して、出力をログに残す
function dbRun(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) readline.createInterface({ input: stream }).on('line', dbNote);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} が失敗しました (code ${code})`))));
  });
}

async function dbDownload() {
  if (exists(dbPath('dist', '.complete'))) return;
  db.status = 'downloading';
  if (process.arch !== 'x64' && !env.MARIADB_API) throw new Error('x86_64 以外の CPU には対応していません');
  const get = async (url, ms) => {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(ms) });
    if (!res.ok) throw new Error(`取得できません (${res.status})`);
    return res;
  };
  const data = await (await get(`${DB_API}/${DB_VERSION}/latest/`, 30000)).json();
  const file = Object.values(data.releases).flatMap((r) => r.files)
    .find((f) => /linux-systemd-x86_64\.tar\.gz$/.test(f.file_name));
  if (!file?.checksum?.sha256sum) throw new Error('配布ファイルが見つかりません');
  dbLog(`${file.file_name} をダウンロードします (数百MB)`);
  const tar = dbPath('download.tar.gz');
  const res = await get(env.MARIADB_API ? file.file_download_url : file.file_download_url.replace(/^http:/, 'https:'), 30 * 60000);
  const hash = crypto.createHash('sha256');
  await require('stream/promises').pipeline(res.body, async function* check(source) {
    for await (const chunk of source) { hash.update(chunk); yield chunk; }
  }, fs.createWriteStream(tar));
  if (hash.digest('hex') !== file.checksum.sha256sum) throw new Error('ダウンロードしたファイルが壊れています');
  dbLog('展開します');
  fs.rmSync(dbPath('dist'), { recursive: true, force: true });
  fs.mkdirSync(dbPath('dist'));
  // テスト一式は大きいので展開しない
  await dbRun('tar', ['-xzf', 'download.tar.gz', '-C', 'dist', '--strip-components=1', '--exclude=*/mariadb-test', '--exclude=*/mysql-test', '--exclude=*/sql-bench'], { cwd: DB_ROOT });
  fs.writeFileSync(dbPath('dist', '.complete'), file.file_name);
  fs.rmSync(tar);
}

function dbLine(line, quiet) {
  dbNote(line);
  if (line.includes('ready for connections') && db.status === 'starting') {
    db.status = 'running';
    if (!quiet) dbLog('起動しました');
  }
}

function watchDb(child) {
  db.child = child;
  child.onExit((why) => {
    if (db.child !== child) return;
    db.child = null;
    if (shuttingDown) { db.status = 'off'; return; }
    db.status = 'failed';
    db.error = `終了しました${why == null ? '' : ` (${typeof why === 'number' ? `code ${why}` : why})`}`;
    dbLog(db.error);
  });
}

async function startDb() {
  if (db.child || ['downloading', 'preparing', 'starting'].includes(db.status)) return;
  db.status = 'starting';
  const old = reattach('mariadb', { onLine: dbLine });
  if (old) {
    watchDb(old);
    if (db.status === 'starting') db.status = 'running'; // ログが流れていても、動いていれば使える
    return dbLog(`動いたままなので、つなぎ直しました (PID ${old.pid})`);
  }
  db.error = '';
  db.status = 'preparing';
  try {
    await dbDownload();
    db.status = 'preparing';
    const dist = dbPath('dist');
    const server = path.join(dist, 'bin', 'mariadbd');
    const fake = env.MARIADB_BIN; // テスト用
    const common = ['--no-defaults', `--basedir=${dist}`, `--datadir=${dbPath('data')}`];
    if (!fake) {
      const ldd = spawnSync('ldd', [server], { encoding: 'utf8' });
      const missing = (ldd.stdout || '').split('\n').filter((l) => l.includes('not found')).map((l) => l.trim().split(' ')[0]);
      if (missing.length) throw new Error(`足りないライブラリ: ${missing.join(', ')}`);
    }
    if (!exists(dbPath('data', 'mysql'))) {
      dbLog('データベースを初期化します');
      const args = [...common, '--auth-root-authentication-method=normal', '--skip-test-db'];
      if (fake) await dbRun(process.execPath, [fake, 'install', ...args]);
      else await dbRun(path.join(dist, 'scripts', 'mariadb-install-db'), args, { cwd: dist });
    }
    // 起動のたびに、利用者とパスワードをファイルの内容に合わせる
    const user = `'${DB_NAME}'@'127.0.0.1'`;
    const password = dbSecret('password');
    fs.writeFileSync(dbPath('init.sql'), [
      `CREATE DATABASE IF NOT EXISTS ${DB_NAME} CHARACTER SET utf8mb4;`,
      `CREATE USER IF NOT EXISTS ${user};`,
      `ALTER USER ${user} IDENTIFIED BY '${password}';`,
      `GRANT ALL PRIVILEGES ON ${DB_NAME}.* TO ${user};`,
      `ALTER USER 'root'@'localhost' IDENTIFIED BY '${dbSecret('root-password')}';`,
      '',
    ].join('\n'), { mode: 0o600 });
    // コンテナのスレッド上限と、使えるメモリを考えて小さめにする
    const args = [...common, '--bind-address=127.0.0.1', `--port=${DB_PORT}`, '--socket=/tmp/egg-mariadb.sock',
      `--pid-file=${dbPath('mariadb.pid')}`, `--init-file=${dbPath('init.sql')}`, '--skip-name-resolve',
      '--innodb-buffer-pool-size=128M', '--innodb-use-native-aio=0', '--max-connections=60',
      '--thread-handling=pool-of-threads', '--thread-pool-size=2'];
    if (shuttingDown) return;
    db.status = 'starting';
    const [cmd, full] = fake ? [process.execPath, [fake, 'server', ...args]] : [server, args];
    watchDb(launch('mariadb', cmd, full, { onLine: dbLine }));
    const until = Date.now() + START_TIMEOUT;
    while (db.status === 'starting' && Date.now() < until && !shuttingDown) await new Promise((r) => setTimeout(r, 200));
  } catch (e) {
    db.status = 'failed';
    db.error = e.message;
    dbLog(e.message);
  }
}

function enableDb() {
  fs.mkdirSync(DB_ROOT, { recursive: true });
  fs.writeFileSync(dbPath('enabled'), '');
  startDb(); // ダウンロードに時間がかかるので待たない
  return dbInfo();
}

function stopDb() {
  const { child } = db;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.onExit(() => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('停止します');
  await Promise.all([...procs.keys()].map(stop));
  await stopDb(); // プラグインが保存し終わってから止める
  if (playit) playit.kill();
  // panel.js に「わざと止めた」と伝えてから終わる (伝えないと落ちたと見なして立ち上げ直される)
  if (process.send) process.send({ type: 'shutdown' }, () => process.exit(code));
  else process.exit(code);
}
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());

// ---------- 管理プログラムの入れ替え ----------
// panel.js が GitHub から新しい版を取り込むと知らせてくる。サーバーは止めずに、この管理プログラムだけ終わり、
// panel.js が新しい main.js を立ち上げる。起動・停止・ダウンロードの途中は、終わるまで待つ
const RELOAD_CODE = 75;
const jobs = new Set();
const job = (promise) => {
  jobs.add(promise);
  promise.catch(() => {}).finally(() => jobs.delete(promise));
  return promise;
};
let reloadWanted = false;
let panelServer = null;
const idle = () => !shuttingDown && !jobs.size && !geyser.busy
  && [...procs.values()].every((s) => s.status === 'running' || s.status === 'stopped')
  && !['downloading', 'preparing', 'starting'].includes(db.status);
function handOver() {
  if (!reloadWanted || !idle()) return;
  reloadWanted = false;
  shuttingDown = true; // 終了の検知で何もしないように
  log('管理プログラムを新しい版に入れ替えます (Minecraft のサーバーは動いたままです)');
  saveSessions();
  if (panelServer) { panelServer.close(); panelServer.closeAllConnections?.(); }
  process.exit(RELOAD_CODE);
}
process.on('message', (m) => {
  if (m?.type !== 'reload') return;
  if (!reloadWanted) log('新しい版があるので、作業が落ち着いたら管理プログラムを入れ替えます');
  reloadWanted = true;
  handOver();
});
setInterval(handOver, 2000).unref();

// パネルのコンソール: "survival op 名前" / "all say こんにちは" / 指定なしは Velocity
readline.createInterface({ input: process.stdin }).on('line', (input) => {
  const line = input.trim();
  if (!line) return;
  if (line === 'end' || line === 'stop') return void shutdown();
  const [head, ...rest] = line.split(' ');
  try {
    if (head === 'all') servers.filter((s) => running(s.name)).forEach((s) => send(s.name, rest.join(' ')));
    else if (known(head) && rest.length) send(head, rest.join(' '));
    else send('velocity', line);
  } catch (e) { log(e.message); }
});

// ---------- サーバー追加・削除、プラグイン ----------
function addServer({ name, gamemode, memory, world = 'normal', difficulty = 'easy', structures = true, rescue = false, comfort = false }) {
  name = String(name || '');
  memory = Number(memory);
  if (!NAME_RE.test(name) || RESERVED.includes(name)) throw fail('名前は英小文字で始まる20文字以内 (英小文字・数字・-) にしてください');
  if (known(name) || exists(p(name))) throw fail('同じ名前があります');
  if (!GAMEMODES.includes(gamemode)) throw fail('ゲームモードが不正です');
  if (!['normal', 'flat'].includes(world)) throw fail('ワールドの種類が不正です');
  if (!['peaceful', 'easy', 'normal', 'hard'].includes(difficulty)) throw fail('難易度が不正です');
  if (!Number.isInteger(memory) || memory < 512 || memory > 32768) throw fail('メモリは512〜32768MBです');
  const taken = new Set([SERVER_PORT, velocityPort(), geyserPort(), ...servers.map((x) => x.port)]);
  let port = Math.max(25565, ...servers.map((x) => x.port)) + 1;
  while (taken.has(port) || port > 65535) port = port > 65535 ? 25566 : port + 1;
  const flat = world === 'flat';
  const s = {
    name, gamemode, memory, port, world, difficulty,
    structures: Boolean(structures), rescue: flat && Boolean(rescue), comfort: Boolean(comfort),
  };
  if (flat || s.comfort) s.init = true;
  setupBackend(s);
  servers.push(s);
  saveState();
  writeVelocityConfig();
  // 切断なしで Velocity に登録し、ロビーから移動できるようにする
  if (running('velocity')) send('velocity', 'velocity reload');
  refreshMenus(name);
  try {
    start(name);
  } catch (e) {
    return { note: `${name} を追加しましたが、起動できません: ${e.message}` };
  }
  return { note: `${name} を追加して起動しました。起動後、ロビーで /server ${name} と入力すると移動できます` };
}

// ---------- ファイル管理 (各サーバーのフォルダ内だけ) ----------
const MAX_EDIT = 1024 * 1024;
const inside = (base, target) => target === base || target.startsWith(base + path.sep);

function resolveFile(server, rel, { allowRoot = false } = {}) {
  if (!known(server)) throw fail('そのサーバーはありません', 404);
  const base = p(server);
  const target = path.resolve(base, `./${rel}`);
  if (rel.includes('\0') || !inside(base, target) || (!allowRoot && target === base)) throw fail('そのパスは使えません');
  // リンクをたどってフォルダの外に出ないことを確認する
  let probe = target;
  while (!exists(probe)) probe = path.dirname(probe);
  if (!inside(fs.realpathSync(base), fs.realpathSync(probe))) throw fail('そのパスは使えません');
  return target;
}
const must = (file) => { if (!exists(file)) throw fail('ファイルがありません', 404); return file; };

function listFiles(server, rel) {
  const dir = must(resolveFile(server, rel, { allowRoot: true }));
  if (!fs.statSync(dir).isDirectory()) throw fail('フォルダではありません');
  return fs.readdirSync(dir, { withFileTypes: true })
    .map((e) => ({ name: e.name, dir: e.isDirectory(), size: e.isFile() ? fs.statSync(path.join(dir, e.name)).size : 0 }))
    .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
}
function readText(server, rel) {
  const file = must(resolveFile(server, rel));
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_EDIT) throw fail('編集できるのは1MBまでのテキストファイルです');
  const data = fs.readFileSync(file);
  if (data.includes(0)) throw fail('テキストファイルではありません。ダウンロードしてください');
  return data.toString('utf8');
}
function writeFile(server, rel, data) {
  const file = resolveFile(server, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
function deleteFile(server, rel) {
  const file = must(resolveFile(server, rel));
  const bin = p('trash', 'files', `${server}-${Date.now()}`);
  fs.mkdirSync(bin, { recursive: true });
  fs.renameSync(file, path.join(bin, path.basename(file))); // 消さずに退避
}
function renameFile(server, rel, to) {
  const from = must(resolveFile(server, rel));
  const dest = resolveFile(server, to);
  if (exists(dest)) throw fail('同じ名前があります');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(from, dest);
}

function removeServer(name) {
  if (name === 'lobby' || name === 'velocity') throw fail('ロビーと Velocity は削除できません');
  if (!known(name)) throw fail('そのサーバーはありません', 404);
  if (running(name)) throw fail('先に停止してください');
  fs.mkdirSync(p('trash'), { recursive: true });
  fs.renameSync(p(name), p('trash', `${name}-${Date.now()}`)); // ワールドは消さずに退避
  servers = servers.filter((s) => s.name !== name);
  procs.delete(name);
  saveState();
  writeVelocityConfig();
  velocityStale = true;
  refreshMenus();
}

const pluginDir = (name) => {
  if (!known(name)) throw fail('そのサーバーはありません', 404);
  return p(name, 'plugins');
};
function listPlugins(name) {
  const dir = pluginDir(name);
  if (!exists(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jar') || f.endsWith('.jar.disabled'))
    .map((f) => ({ file: f.replace(/\.disabled$/, ''), enabled: f.endsWith('.jar') }));
}
function savePlugin(name, file, data) {
  if (!JAR_RE.test(file)) throw fail('ファイル名が使えません (.jar のみ、半角)');
  if (data.length < 4 || data.readUInt32LE(0) !== 0x04034b50) throw fail('jar ファイルではありません');
  const dir = pluginDir(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), data);
}
function togglePlugin(name, file, enabled) {
  if (!JAR_RE.test(file)) throw fail('ファイル名が不正です');
  const on = path.join(pluginDir(name), file);
  const [from, to] = enabled ? [`${on}.disabled`, on] : [on, `${on}.disabled`];
  if (!exists(from)) throw fail('ファイルがありません', 404);
  fs.rmSync(to, { force: true });
  fs.renameSync(from, to);
}

async function modrinth(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw fail(`Modrinth でエラー (${res.status})`, 502);
  return res;
}
const loaderOf = (name) => (name === 'velocity' ? 'velocity' : 'paper');
async function searchPlugins(name, query) {
  const q = new URLSearchParams({
    query, limit: '10',
    facets: JSON.stringify([['project_type:plugin'], [`categories:${loaderOf(name)}`]]),
  });
  const body = await (await modrinth(`https://api.modrinth.com/v2/search?${q}`)).json();
  return body.hits.map((h) => ({ id: h.project_id, title: h.title, description: h.description, slug: h.slug }));
}
// force: 対応表に今のバージョンがなくても、そのローダー向けの最新版を入れる (動くかは試すまでわからない)
async function installPlugin(name, id, force = false) {
  pluginDir(name);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw fail('ID が不正です');
  const q = new URLSearchParams({ loaders: JSON.stringify([loaderOf(name)]) });
  if (name !== 'velocity' && !force) q.set('game_versions', JSON.stringify([MC_VERSION]));
  const versions = await (await modrinth(`https://api.modrinth.com/v2/project/${id}/version?${q}`)).json();
  const version = versions.find((v) => v.version_type === 'release') || versions[0];
  if (!version && force) throw fail('このサーバー向けの版がありません');
  if (!version) throw Object.assign(fail(`${MC_VERSION} に対応した版がありません`, 409), { code: 'unsupported' });
  const file = version.files.find((f) => f.primary) || version.files[0];
  if (new URL(file.url).origin !== 'https://cdn.modrinth.com') throw fail('想定外の配布元です', 502);
  const data = Buffer.from(await (await modrinth(file.url)).arrayBuffer());
  if (crypto.createHash('sha512').update(data).digest('hex') !== file.hashes.sha512) throw fail('ハッシュが一致しません', 502);
  savePlugin(name, file.filename, data);
  return { file: file.filename, needs: version.dependencies.filter((d) => d.dependency_type === 'required').length };
}

// ---------- playit の接続先と自動作成 ----------
// API の形式は公式の playit-minecraft-plugin (ApiClient / ReqTunnelsCreateV1) に合わせている
const PLAYIT_API = env.PLAYIT_API || 'https://api.playit.gg'; // 上書きはテスト用
const WANTED = [
  { type: 'minecraft-java', label: 'Java版', name: 'mc-java', port: () => velocityPort() },
  { type: 'nethernet', label: '統合版 (NetherNet)', name: 'mc-bedrock', port: () => geyserPort() },
];

async function playitCall(route, body) {
  if (!env.PLAYIT_SECRET) throw fail('PLAYIT_SECRET が設定されていません');
  let res, text;
  try {
    res = await fetch(`${PLAYIT_API}${route}`, {
      method: 'POST',
      headers: { Authorization: `Agent-Key ${env.PLAYIT_SECRET.trim()}`, 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    text = await res.text();
  } catch (e) {
    throw fail(`playit に接続できません (${e.message})`, 502);
  }
  let reply;
  try { reply = JSON.parse(text); } catch { throw fail(`playit の応答を読めません (${res.status}) ${text.slice(0, 120)}`, 502); }
  if (reply.status === 'success') return reply.data;
  throw fail(`playit が拒否しました: ${JSON.stringify(reply.data ?? reply).slice(0, 200)}`, 502);
}

async function network() {
  const internal = [
    { name: 'velocity (Java版の入口)', address: `127.0.0.1:${velocityPort()}` },
    { name: 'Geyser (統合版の入口)', address: `127.0.0.1:${geyserPort()}` },
    ...servers.map((s) => ({ name: s.name, address: `127.0.0.1:${s.port}` })),
  ];
  try {
    const data = await playitCall('/v1/agents/rundata', {});
    const tunnels = data.tunnels.map((t) => {
      const conf = Object.fromEntries((t.agent_config?.fields || []).map((f) => [f.name, f.value]));
      const want = WANTED.find((w) => w.type === t.tunnel_type);
      const wrong = want && conf.local_port && Number(conf.local_port) !== want.port();
      // NetherNet の display_address は内部の UDP 通信用ポートなので、参加者向けに置き換える
      let address = t.display_address;
      let note = '';
      if (t.tunnel_type === 'nethernet') {
        const host = String(address).replace(/:\d+$/, '');
        if (bedrockJoin?.host === host) address = `${host}:${bedrockJoin.port}`;
        else { address = host; note = 'ポート番号は playit のトンネル画面で確認してください'; }
      }
      return {
        name: t.name,
        type: t.tunnel_type_display,
        address,
        local: conf.local_port ? `${conf.local_ip || '127.0.0.1'}:${conf.local_port}` : '',
        warning: t.disabled_reason || (wrong ? `転送先のポートを ${want.port()} にしてください` : note),
      };
    });
    const pending = (data.pending || []).map((t) => `${t.name}: ${t.status_msg}`);
    return { internal, tunnels, pending };
  } catch (e) {
    return { internal, tunnels: [], pending: [], error: e.message };
  }
}

let creating = false;
async function createTunnels() {
  if (creating) throw fail('作成中です');
  creating = true;
  try {
    const data = await playitCall('/v1/agents/rundata', {});
    const have = new Set([...data.tunnels, ...(data.pending || [])].map((t) => t.tunnel_type));
    const results = [];
    for (const w of WANTED) {
      if (have.has(w.type)) { results.push(`${w.label}: すでにあります`); continue; }
      try {
        await playitCall('/v1/tunnels/create', {
          name: w.name,
          protocol: { type: 'tunnel-type', details: w.type },
          origin: {
            type: 'agent',
            data: {
              agent_id: data.agent_id,
              config: { fields: [{ name: 'local_ip', value: '127.0.0.1' }, { name: 'local_port', value: String(w.port()) }] },
            },
          },
          endpoint: { type: 'region', details: { region: 'global', port: null } },
          enabled: true,
          firewall_id: null,
        });
        results.push(`${w.label}: 作成しました`);
      } catch (e) {
        results.push(`${w.label}: 失敗 (${e.message})`);
      }
    }
    return { note: results.join(' / ') };
  } finally {
    creating = false;
  }
}

// ---------- 自動更新 (Velocity・Paper 本体と Geyser・ViaVersion などのプラグイン) ----------
// 新しいビルドを cache/updates/ にダウンロードしておき、そのサーバーを起動するときに入れ替える (動いている jar は触らない)
const GEYSER_API = env.GEYSER_API || 'https://download.geysermc.org/v2/projects'; // 上書きはテスト用
const MODRINTH_API = env.MODRINTH_API || 'https://api.modrinth.com/v2'; // 上書きはテスト用
const GEYSER_AUTO = (env.GEYSER_AUTO_UPDATE || 'true').toLowerCase() !== 'false';
const GEYSER_CHECK_MS = Number(env.GEYSER_CHECK_MS) || 6 * 3600 * 1000;
const HEX = { sha256: /^[0-9a-f]{64}$/, sha512: /^[0-9a-f]{128}$/ };

// GeyserMC の配布サーバーの最新ビルド
async function geyserLatest(project) {
  const base = `${GEYSER_API}/${project}`;
  const meta = await (await updateGet(`${base}/versions/latest/builds/latest`, 30000)).json();
  const hash = meta.downloads?.velocity?.sha256;
  if (!meta.version || !Number.isInteger(meta.build) || !HEX.sha256.test(hash || '')) throw new Error('応答の形式が想定外です');
  return { version: `${meta.version} (build ${meta.build})`, algo: 'sha256', hash,
    url: `${base}/versions/${meta.version}/builds/${meta.build}/downloads/velocity` };
}
// PaperMC (Velocity・Paper 本体) の、指定したバージョンの最新ビルド。バージョンは変数のまま変えない
const PAPER_API = env.PAPER_API || 'https://fill.papermc.io/v3/projects'; // 上書きはテスト用
// 安定版 (STABLE) の最新を使う。安定版がまだないバージョンは試験版の最新
async function paperBuild(project, version) {
  const builds = await (await updateGet(`${PAPER_API}/${project}/versions/${encodeURIComponent(version)}/builds`, 30000)).json();
  if (!Array.isArray(builds) || !builds.length) throw new Error(`${version} のビルドがありません`);
  const sorted = [...builds].sort((a, b) => b.id - a.id);
  return sorted.find((b) => b.channel === 'STABLE') || sorted[0];
}
async function paperLatest(project, version) {
  const meta = await paperBuild(project, version);
  const dl = meta.downloads?.['server:default'];
  const hash = dl?.checksums?.sha256;
  if (!Number.isInteger(meta.id) || !HEX.sha256.test(hash || '') || !dl.url) throw new Error('応答の形式が想定外です');
  if (new URL(dl.url).protocol !== 'https:' && !env.PAPER_API) throw new Error('想定外の配布元です');
  return { version: `${version} build ${meta.id}${meta.channel === 'STABLE' ? '' : ` (${meta.channel || '試験版'})`}`, algo: 'sha256', hash, url: dl.url };
}

// ---------- バージョンの変更 (管理画面のボタン) ----------
// 数字を順に比べる (26.3 < 26.3.1 < 26.4)。-rc や -pre は正式版より前
function compareVersions(a, b) {
  const split = (v) => { const [base, ...rest] = String(v).split('-'); return [base.split('.').map(Number), rest.join('-')]; };
  const [[x, xPre], [y, yPre]] = [split(a), split(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  if (xPre === yPre) return 0;
  if (!xPre || !yPre) return xPre ? -1 : 1; // 26.4-rc-1 < 26.4
  const rank = (t) => (/snapshot/i.test(t) ? 0 : /pre/i.test(t) ? 1 : /rc/i.test(t) ? 2 : 3);
  const num = (t) => Number(/(\d+)$/.exec(t)?.[1] || 0);
  return rank(xPre) - rank(yPre) || num(xPre) - num(yPre);
}
const preRelease = (v) => /-(?:rc|pre|snapshot)/i.test(v);
const VERSION_PROJECTS = { paper: { label: 'Paper', current: () => MC_VERSION }, velocity: { label: 'Velocity', current: () => VELOCITY_VERSION } };

async function versionOptions() {
  const result = {};
  for (const [project, info] of Object.entries(VERSION_PROJECTS)) {
    const current = info.current();
    try {
      const data = await (await updateGet(`${PAPER_API}/${project}`, 30000)).json();
      const all = Object.values(data.versions || {}).flat().filter((v) => typeof v === 'string');
      // 今より新しいものだけ (ワールドは古いバージョンに戻せないので下げられない)
      const newer = all.filter((v) => compareVersions(v, current) > 0).sort((a, b) => compareVersions(b, a)).slice(0, 8);
      result[project] = { label: info.label, current, options: newer.map((v) => ({ version: v, pre: preRelease(v) })) };
    } catch (e) {
      result[project] = { label: info.label, current, options: [], error: e.message };
    }
  }
  return result;
}

let changingVersion = false;
async function changeVersion(project, version) {
  if (!VERSION_PROJECTS[project]) throw fail('対象が不正です');
  version = String(version || '');
  if (!/^[0-9A-Za-z.+-]{1,40}$/.test(version)) throw fail('バージョンが不正です');
  if (compareVersions(version, VERSION_PROJECTS[project].current()) <= 0) throw fail('今より新しいバージョンだけ選べます');
  if (changingVersion || geyser.busy) throw fail('更新中です。少し待ってください');
  changingVersion = true;
  try {
    const build = await paperLatest(project, version).catch((e) => { throw fail(`${version} を取得できません (${e.message})`, 502); });
    const next = { ...chosen, [project]: version };
    fs.writeFileSync(VERSION_FILE, JSON.stringify(next, null, 2));
    Object.assign(chosen, next);
    if (project === 'paper') MC_VERSION = version; else VELOCITY_VERSION = version;
    log(`${VERSION_PROJECTS[project].label} を ${version} に変更します (${build.version})`);
    return await updateGeyser();
  } finally {
    changingVersion = false;
  }
}
// Modrinth の最新リリース (開発版は使わない)
async function modrinthLatest(project, loader) {
  const q = new URLSearchParams({ loaders: JSON.stringify([loader]), include_changelog: 'false' });
  const versions = await (await updateGet(`${MODRINTH_API}/project/${project}/version?${q}`, 30000)).json();
  const v = versions.find((x) => x.version_type === 'release');
  const file = v && (v.files.find((f) => f.primary) || v.files[0]);
  if (!file || !HEX.sha512.test(file.hashes?.sha512 || '')) throw new Error('リリース版が見つかりません');
  if (!env.MODRINTH_API && new URL(file.url).origin !== 'https://cdn.modrinth.com') throw new Error('想定外の配布元です');
  return { version: v.version_number, algo: 'sha512', hash: file.hashes.sha512, url: file.url, date: v.date_published, filename: file.filename };
}
// 入っている jar が Modrinth のリリースより新しい版 (開発版など) なら、古い版に戻さない
async function newerOnModrinth(sum, want) {
  if (!want.date) return '';
  const res = await fetch(`${MODRINTH_API}/version_file/${sum}?algorithm=sha512`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
  if (res.status === 404) return '';
  if (!res.ok) throw new Error(`Modrinth から取得できません (${res.status})`);
  const v = await res.json();
  return v.date_published > want.date ? v.version_number : '';
}

// where: velocity = velocity/plugins、extensions = Geyser の extensions、all = velocity と全サーバーの plugins
const PLUGIN_UPDATES = [
  { id: 'geyser', label: 'Geyser', where: 'velocity', match: /^Geyser-Velocity\.jar$/, latest: () => geyserLatest('geyser') },
  { id: 'floodgate', label: 'Floodgate', where: 'velocity', match: /^floodgate-velocity\.jar$/, latest: () => geyserLatest('floodgate') },
  { id: 'mcxboxbroadcast', label: 'MCXboxBroadcast', where: 'extensions', match: /^mcxboxbroadcast.*\.jar$/i, latest: () => modrinthLatest('mcxboxbroadcast', 'geyser') },
  { id: 'viaversion', label: 'ViaVersion', where: 'all', match: /^viaversion.*\.jar$/i, latest: (loader) => modrinthLatest('viaversion', loader) },
  { id: 'viabackwards', label: 'ViaBackwards', where: 'all', match: /^viabackwards.*\.jar$/i, latest: (loader) => modrinthLatest('viabackwards', loader) },
  { id: 'viarewind', label: 'ViaRewind', where: 'all', match: /^viarewind.*\.jar$/i, latest: (loader) => modrinthLatest('viarewind', loader) },
  { id: 'luckperms', label: 'LuckPerms', where: 'all', match: /^luckperms.*\.jar$/i, latest: (loader) => modrinthLatest('luckperms', loader) },
];

// 今入っているものの一覧。外した・無効にした (.disabled) ものは対象外
function updateTargets() {
  const places = (where) => (where === 'velocity' ? [['velocity', p('velocity', 'plugins')]]
    : where === 'extensions' ? [['velocity', p('velocity', 'plugins', 'Geyser-Velocity', 'extensions')]]
      : [['velocity', p('velocity', 'plugins')], ...servers.map((s) => [s.name, p(s.name, 'plugins')])]);
  const list = [];
  // 本体 (velocity.jar と各サーバーの server.jar)
  const core = (server, file, id, label, latest) => exists(file) && list.push({
    id, label, server, file, latest, match: /\.jar$/, loader: id, key: server === 'velocity' ? id : `${server}:${id}`,
    name: label, staged: p('cache', 'updates', server, `${path.basename(file)}.new`),
  });
  core('velocity', p('velocity', 'velocity.jar'), 'velocity', 'Velocity', () => paperLatest('velocity', VELOCITY_VERSION));
  for (const s of servers) core(s.name, p(s.name, 'server.jar'), 'paper', `Paper (${s.name})`, () => paperLatest('paper', MC_VERSION));
  for (const u of PLUGIN_UPDATES) {
    for (const [server, dir] of places(u.where)) {
      const name = exists(dir) && fs.readdirSync(dir).find((f) => u.match.test(f));
      if (!name) continue;
      list.push({
        ...u, server, file: path.join(dir, name), loader: server === 'velocity' ? 'velocity' : 'paper',
        key: server === 'velocity' ? u.id : `${server}:${u.id}`, // 以前の記録と同じ名前にする
        name: u.where === 'all' ? `${u.label} (${server})` : u.label,
        staged: p('cache', 'updates', server, `${name}.new`),
      });
    }
  }
  return list;
}

const VERSIONS_FILE = p('velocity', 'plugins', '.egg-versions.json'); // 入れた版の記録 (表示用)
const geyser = { checked: 0, error: '', busy: false, plugins: [] };
const hashFile = (f, algo = 'sha256') => crypto.createHash(algo).update(fs.readFileSync(f)).digest('hex');
const readVersions = () => { try { return JSON.parse(fs.readFileSync(VERSIONS_FILE, 'utf8')); } catch { return {}; } };

async function updateGet(url, ms) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`${new URL(url).host} から取得できません (${res.status})`);
  return res;
}

// 最新版を調べ、入っているものより新しければ cache/updates/ に置く。1つ失敗しても他は続ける
async function checkGeyser({ download = GEYSER_AUTO } = {}) {
  if (geyser.busy) throw fail('確認中です');
  geyser.busy = true;
  try {
    const versions = readVersions();
    const latest = new Map(); // 同じプロジェクトは1回だけ問い合わせる
    const downloads = new Map(); // 同じファイルは1回だけダウンロードする
    const list = [];
    for (const x of updateTargets()) {
      const item = { label: x.name, server: x.server, current: '', latest: '', update: false, ready: false, error: '', note: '' };
      list.push(item);
      try {
        const memo = `${x.id}:${x.loader}`;
        if (!latest.has(memo)) latest.set(memo, x.latest(x.loader));
        const want = await latest.get(memo);
        const sum = hashFile(x.file, want.algo);
        if (sum === want.hash) versions[x.key] = { version: want.version, algo: want.algo, hash: sum };
        const known = versions[x.key]; // 以前の記録は { version, sha256 }
        const knownAlgo = known?.algo || 'sha256';
        item.current = known && (known.hash || known.sha256) === (knownAlgo === want.algo ? sum : hashFile(x.file, knownAlgo)) ? known.version : '不明';
        item.latest = want.version;
        item.update = sum !== want.hash;
        if (item.update) {
          const newer = await newerOnModrinth(sum, want);
          if (newer) { Object.assign(item, { current: newer, update: false, note: 'リリース版より新しい版が入っています' }); }
        }
        item.ready = item.update && exists(x.staged) && hashFile(x.staged, want.algo) === want.hash;
        if (!item.update) { fs.rmSync(x.staged, { force: true }); fs.rmSync(`${x.staged}.json`, { force: true }); continue; }
        if (item.ready || !download) continue;
        if (!downloads.has(want.url)) downloads.set(want.url, updateGet(want.url, 10 * 60000).then(async (r) => Buffer.from(await r.arrayBuffer())));
        const data = await downloads.get(want.url);
        if (crypto.createHash(want.algo).update(data).digest('hex') !== want.hash) throw new Error('ハッシュが一致しません');
        fs.mkdirSync(path.dirname(x.staged), { recursive: true });
        fs.writeFileSync(`${x.staged}.tmp`, data);
        fs.renameSync(`${x.staged}.tmp`, x.staged);
        fs.writeFileSync(`${x.staged}.json`, JSON.stringify({ version: want.version, algo: want.algo, hash: want.hash, filename: want.filename }));
        item.ready = true;
        // 新しく追加するサーバーのひな形も新しくする (使用中のファイルではない)
        if (x.id === 'paper' && !(exists(p('cache', 'paper.jar')) && hashFile(p('cache', 'paper.jar')) === want.hash)) fs.copyFileSync(x.staged, p('cache', 'paper.jar'));
        log(`${x.name} ${want.version} をダウンロードしました。${x.server} の次の起動で入れ替えます`);
      } catch (e) {
        item.error = e.message;
        log(`${x.name} の更新確認に失敗しました: ${e.message}`);
      }
    }
    fs.writeFileSync(VERSIONS_FILE, JSON.stringify(versions, null, 2));
    geyser.plugins = list;
    geyser.error = '';
    return list;
  } catch (e) {
    geyser.error = e.message;
    throw e;
  } finally {
    geyser.checked = Date.now();
    geyser.busy = false;
  }
}
const tryCheckGeyser = (o) => checkGeyser(o).catch((e) => log(`プラグインの更新確認に失敗しました: ${e.message}`));

// サーバーの起動直前に呼ぶ。ダウンロード済みの新しい版を入れる
function applyUpdates(server) {
  const targets = updateTargets().filter((x) => x.server === server && exists(x.staged));
  if (!targets.length) return;
  const versions = readVersions();
  for (const x of targets) {
    try {
      const info = JSON.parse(fs.readFileSync(`${x.staged}.json`, 'utf8'));
      if (hashFile(x.staged, info.algo) !== info.hash) throw new Error('ファイルが壊れています');
      // ファイル名に版が入っているもの (ViaVersion-5.12.3.jar など) は新しい名前にする
      const name = typeof info.filename === 'string' && JAR_RE.test(info.filename) && x.match.test(info.filename) ? info.filename : path.basename(x.file);
      const to = path.join(path.dirname(x.file), name);
      fs.renameSync(x.staged, to);
      if (to !== x.file) fs.rmSync(x.file, { force: true });
      delete info.filename;
      versions[x.key] = info;
      const item = geyser.plugins.find((i) => i.label === x.name);
      if (item) Object.assign(item, { current: info.version, update: item.latest !== info.version, ready: false });
      log(`${x.name} を ${info.version} に更新しました`);
    } catch (e) {
      log(`${x.name} を更新できません: ${e.message}`);
      fs.rmSync(x.staged, { force: true });
    }
    fs.rmSync(`${x.staged}.json`, { force: true });
  }
  fs.writeFileSync(VERSIONS_FILE, JSON.stringify(versions, null, 2));
}

// ---------- LuckPerms (velocity と全サーバーに入れる) ----------
// 起動時に Modrinth の最新リリースを cache/ に置き、入っていないサーバーには起動前にコピーする。
// 無効にした (.jar.disabled) サーバーには入れない。権限の保存先はサーバーごと (LuckPerms の既定) のまま変えない
const LP_FILE_RE = /^luckperms.*\.jar(?:\.disabled)?$/i;
const lpCache = (loader) => p('cache', `luckperms-${loader}.jar`);
const lpLoader = (name) => (name === 'velocity' ? 'velocity' : 'paper');
const lpConfig = (name) => p(name, 'plugins', name === 'velocity' ? 'luckperms' : 'LuckPerms', 'config.yml');

async function cacheLuckPerms() {
  for (const loader of ['paper', 'velocity']) {
    const want = await modrinthLatest('luckperms', loader);
    const file = lpCache(loader);
    if (exists(file) && hashFile(file, 'sha512') === want.hash) continue;
    const data = Buffer.from(await (await updateGet(want.url, 10 * 60000)).arrayBuffer());
    if (crypto.createHash('sha512').update(data).digest('hex') !== want.hash) throw new Error('ハッシュが一致しません');
    fs.mkdirSync(p('cache'), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, data);
    fs.renameSync(`${file}.tmp`, file);
    fs.writeFileSync(`${file}.name`, lpNameOk(want.filename) ? want.filename : `LuckPerms-${loader}.jar`);
    log(`LuckPerms ${want.version} (${loader}) を取得しました`);
  }
}
const lpNameOk = (f) => typeof f === 'string' && JAR_RE.test(f) && /^luckperms/i.test(f);

function ensureLuckPerms(name) {
  const dir = p(name, 'plugins');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.readdirSync(dir).some((f) => LP_FILE_RE.test(f))) {
    const cached = lpCache(lpLoader(name));
    if (!exists(cached)) return log(`LuckPerms をまだ取得できていないので、${name} には次の起動で入れます`);
    const file = exists(`${cached}.name`) ? fs.readFileSync(`${cached}.name`, 'utf8').trim() : 'LuckPerms.jar';
    fs.copyFileSync(cached, path.join(dir, lpNameOk(file) ? file : 'LuckPerms.jar'));
    log(`${name} に LuckPerms を入れました`);
  }
}

// 管理画面の「更新」: ダウンロードしてから、該当する起動中のサーバーを再起動する (velocity は最後)
async function updateGeyser() {
  const list = await checkGeyser({ download: true });
  const ready = list.filter((i) => i.ready);
  if (!ready.length) return { note: `すべて最新です${list.some((i) => i.error) ? ' (確認できなかったものがあります)' : ''}` };
  const names = ready.map((i) => `${i.label} ${i.latest}`).join(', ');
  const restart = [...new Set(ready.map((i) => i.server))].filter(running)
    .sort((a, b) => (a === 'velocity') - (b === 'velocity'));
  if (!restart.length) return { note: `ダウンロードしました。次の起動で入れ替えます: ${names}` };
  job((async () => {
    for (const name of restart) {
      try { await stop(name); start(name); await settled(name); } catch (e) { log(`${name} を再起動できません: ${e.message}`); }
    }
  })());
  return { note: `${restart.join(', ')} を再起動して更新します: ${names}` };
}

// ---------- Web ----------
// 管理プログラムを入れ替えてもログインが切れないよう、ファイルにも残す
const SESSIONS_FILE = p('run', 'sessions.json');
const sessions = new Map((() => {
  try { return Object.entries(JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'))).filter(([, until]) => until > Date.now()); } catch { return []; }
})()); // token -> 期限
function saveSessions() {
  try {
    for (const [k, until] of sessions) if (until <= Date.now()) sessions.delete(k);
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
  } catch (e) { log(`ログイン情報を保存できません: ${e.message}`); }
}
const attempts = new Map(); // IP -> { count, until }
const SESSION_MS = 12 * 3600 * 1000;
const salt = crypto.randomBytes(16);
const hash = (s) => crypto.scryptSync(s, salt, 32);
const userHash = hash(PANEL_USER);
const passHash = hash(PANEL_PASSWORD);

const cookie = (req) => /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
const authed = (req) => (sessions.get(cookie(req)) || 0) > Date.now();

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(fail('大きすぎます', 413)); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const readJson = async (req, limit = 16 * 1024) => {
  try { return JSON.parse((await readBody(req, limit)).toString() || '{}'); } catch (e) { throw e.status ? e : fail('JSON が不正です'); }
};

const STATIC = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const json = (status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; form-action 'self'");
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'GET' && STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname];
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    return res.end(fs.readFileSync(path.join(__dirname, file)));
  }
  // 他サイトからの操作を防ぐ: 変更系はこの独自ヘッダーが必須
  if (req.method !== 'GET' && req.headers['x-panel'] !== '1') return json(403, { error: '拒否しました' });

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress;
    const a = attempts.get(ip) || { count: 0, until: 0 };
    if (a.until > Date.now()) return json(429, { error: '失敗が続いたため、5分ほど待ってください' });
    const { user, password } = await readJson(req);
    const okUser = crypto.timingSafeEqual(hash(String(user || '')), userHash);
    const okPass = crypto.timingSafeEqual(hash(String(password || '')), passHash);
    if (!(okUser && okPass)) {
      a.count += 1;
      if (a.count >= 5) { a.count = 0; a.until = Date.now() + 5 * 60 * 1000; }
      attempts.set(ip, a);
      return json(401, { error: 'ユーザー名かパスワードが違います' });
    }
    attempts.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_MS);
    saveSessions();
    return json(200, {}, { 'Set-Cookie': `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` });
  }
  if (!authed(req)) return json(401, { error: 'ログインしてください' });

  const route = `${req.method} ${url.pathname}`;
  const q = (k) => url.searchParams.get(k) || '';
  if (route === 'POST /api/logout') { sessions.delete(cookie(req)); saveSessions(); return json(200, {}); }
  if (route === 'GET /api/status') {
    return json(200, {
      memory: { used: usedMemory(), limit: SERVER_MEMORY }, velocityStale, version: MC_VERSION,
      servers: [{ name: 'velocity', memory: VELOCITY_MEMORY }, ...servers]
        .map((s) => ({ name: s.name, memory: s.memory, gamemode: s.gamemode, status: proc(s.name).status })),
    });
  }
  if (route === 'GET /api/ports') {
    return json(200, { panel: PANEL_ON ? SERVER_PORT : null, velocity: velocityPort(), geyser: geyserPort(), servers: servers.map((s) => ({ name: s.name, port: s.port })) });
  }
  if (route === 'GET /api/network') return json(200, await network());
  if (route === 'GET /api/mariadb') return json(200, dbInfo());
  if (route === 'GET /api/versions') return json(200, await versionOptions());
  if (route === 'GET /api/geyser') return json(200, { ...geyser, auto: GEYSER_AUTO });
  if (route === 'POST /api/mariadb/enable') { await readJson(req); return json(200, enableDb()); }
  if (route === 'GET /api/log') return json(200, { lines: known(q('server')) ? proc(q('server')).lines.slice(-200) : [] });
  if (route === 'GET /api/plugins') return json(200, { plugins: listPlugins(q('server')) });
  if (route === 'GET /api/search') return json(200, { hits: await searchPlugins(q('server'), q('q').slice(0, 80)) });
  if (route === 'POST /api/upload') {
    savePlugin(q('server'), q('name'), await readBody(req, MAX_UPLOAD));
    return json(200, {});
  }
  if (route === 'GET /api/files') return json(200, { entries: listFiles(q('server'), q('path')) });
  if (route === 'GET /api/file') return json(200, { text: readText(q('server'), q('path')) });
  if (route === 'GET /api/download') {
    const file = must(resolveFile(q('server'), q('path')));
    if (!fs.statSync(file).isFile()) throw fail('ファイルではありません');
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
    });
    return fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }
  if (route === 'POST /api/files/upload') {
    writeFile(q('server'), q('path'), await readBody(req, MAX_UPLOAD));
    return json(200, {});
  }
  if (route === 'POST /api/files/save') {
    const b = await readJson(req, 4 * MAX_EDIT);
    writeFile(String(b.server || ''), String(b.path || ''), String(b.content ?? ''));
    return json(200, {});
  }
  if (req.method !== 'POST') return json(404, { error: 'ありません' });

  const body = await readJson(req);
  const name = String(body.server || '');
  switch (url.pathname) {
    case '/api/ports': return json(200, setPorts(body));
    case '/api/playit/create': return json(200, await createTunnels());
    case '/api/geyser/check': await checkGeyser({ download: false }); return json(200, { ...geyser, auto: GEYSER_AUTO });
    case '/api/geyser/update': return json(200, await updateGeyser());
    case '/api/versions': return json(200, await changeVersion(String(body.project || ''), body.version));
    case '/api/start': start(name); break;
    case '/api/stop': await stop(name); break;
    case '/api/restart':
      if (!known(name)) throw fail('そのサーバーはありません', 404);
      await stop(name); start(name); break;
    case '/api/command': send(name, String(body.command || '').slice(0, 500)); break;
    case '/api/servers/add': return json(200, addServer(body));
    case '/api/files/delete': deleteFile(name, String(body.path || '')); break;
    case '/api/files/rename': renameFile(name, String(body.path || ''), String(body.to || '')); break;
    case '/api/files/mkdir': fs.mkdirSync(resolveFile(name, String(body.path || '')), { recursive: true }); break;
    case '/api/servers/remove': removeServer(name); break;
    case '/api/plugins/toggle': togglePlugin(name, String(body.file || ''), Boolean(body.enabled)); break;
    case '/api/plugins/install': return json(200, await installPlugin(name, String(body.id || ''), body.force === true));
    default: return json(404, { error: 'ありません' });
  }
  return json(200, {});
}

// ---------- 起動 ----------
servers.forEach(setupBackend);
saveState();
writeVelocityConfig();
// データベースを使うプラグインがあるので、先に起動しておく
// プラグインの更新確認 (MariaDB の起動と並行して進める)
reattachServers();
const geyserReady = cacheLuckPerms().catch((e) => log(`LuckPerms を取得できません: ${e.message}`)).then(() => tryCheckGeyser());
setInterval(() => tryCheckGeyser(), GEYSER_CHECK_MS).unref();
job((dbEnabled() ? startDb() : Promise.resolve()).then(startAll));
startPlayit();
setInterval(() => { trySyncAccess(); trySyncMaps(); }, Number(env.ACCESS_SYNC_MS) || 5000).unref();

if (PANEL_ON) {
  panelServer = http.createServer((req, res) => {
    job(handle(req, res)).catch((e) => {
      if (!e.status) console.error(e);
      if (res.headersSent || res.destroyed) return;
      res.writeHead(e.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.status ? e.message : '内部エラーです。コンソールを確認してください', code: e.code }));
    });
  }).on('error', (e) => log(`管理画面を開けません: ${e.message}`))
    .listen(SERVER_PORT, env.PANEL_BIND || '0.0.0.0', () => log(`管理画面: ポート ${SERVER_PORT} / Minecraft(Java版): ポート ${velocityPort()}`));
} else {
  log('PANEL_PASSWORD が12文字未満なので、管理画面は起動しません');
}
