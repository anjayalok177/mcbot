const fs = require('fs');
const https = require('https');
const path = require('path');
const mineflayer = require('mineflayer');
const { SocksClient } = require('socks');

// ==================== KONFIGURASI ====================
const SERVER_IP         = 'minesive.com';
const SERVER_PORT       = 25565;
const PASSWORD          = 'mantapmen';
const MINECRAFT_VERSION = '1.20.4';

const PROXY_URL            = 'https://proxyip-mcbot.vercel.app/proxies.js';
const PROXY_ALIVE_FILE     = path.join(__dirname, 'proxies-alive.json');
const FARM_PROXY_RESERVED  = 30;   // Farm pakai proxy #1–30 — register mulai #31+
const BOT_STAGGER_MS       = 15000;
const RECONNECT_BASE_MS    = 15000;
const KEEPALIVE_MS         = 300000;

// 3 gaya UK + 2 gaya Indonesia (nama mirip player MC, ≤16 karakter)
const REGISTER_BOTS = [
  { username: 'OliverBuilds' },   // UK
  { username: 'TobyMinerUK' },    // UK
  { username: 'CharliePvP_' },     // UK
  { username: 'RizkyCrafter' },   // ID
  { username: 'BagasNanda' }      // ID
];

let PROXY_POOL = [];
const proxyInUse = new Map();

function proxyKey(p) {
  return `${p.host}:${p.port}`;
}

function releaseProxy(username) {
  for (const [key, user] of proxyInUse.entries()) {
    if (user === username) proxyInUse.delete(key);
  }
}

function claimProxy(username, proxyIndex) {
  releaseProxy(username);
  const proxy = PROXY_POOL[proxyIndex];
  if (!proxy) return;
  proxyInUse.set(proxyKey(proxy), username);
}

function resolveProxyIndex(username, requestedIndex) {
  const botIdx = REGISTER_BOTS.findIndex((b) => b.username === username);
  let start = botIdx >= 0 ? botIdx % PROXY_POOL.length : 0;
  if (requestedIndex >= 0 && requestedIndex < PROXY_POOL.length) start = requestedIndex;

  for (let i = 0; i < PROXY_POOL.length; i++) {
    const idx = (start + i) % PROXY_POOL.length;
    const key = proxyKey(PROXY_POOL[idx]);
    if (!proxyInUse.has(key) || proxyInUse.get(key) === username) return idx;
  }
  return start;
}

function nextProxyAfterDisconnect(username, currentIndex) {
  const botIdx = REGISTER_BOTS.findIndex((b) => b.username === username);
  const homeIdx = botIdx >= 0 ? botIdx % PROXY_POOL.length : currentIndex;
  if (!proxyInUse.has(proxyKey(PROXY_POOL[homeIdx]))) return homeIdx;

  for (let i = 1; i <= PROXY_POOL.length; i++) {
    const idx = (currentIndex + i) % PROXY_POOL.length;
    if (!proxyInUse.has(proxyKey(PROXY_POOL[idx]))) return idx;
  }
  return (currentIndex + 1) % PROXY_POOL.length;
}

// =====================================================

process.on('uncaughtException', (err) => {
  const s = (err.stack || err.message || String(err)).toLowerCase();
  const silentList = ['econnreset', 'etimedout', 'econnrefused', 'ehostunreach',
                      'enotfound', 'socket hang up', 'read econnreset', 'timed out',
                      'client timed out'];
  if (silentList.some(k => s.includes(k))) return;
  console.error('[FATAL ERROR]', err);
});
process.on('unhandledRejection', () => {});

function log(username, icon, msg) {
  const time = new Date().toLocaleTimeString('id-ID', { hour12: false });
  console.log(`[${time}] [${username}] ${icon} ${msg}`);
}

function normalizeProxyList(parsed) {
  let list = [];
  if (Array.isArray(parsed)) list = parsed;
  else if (parsed && Array.isArray(parsed.proxies)) list = parsed.proxies;

  return list
    .map((p) => ({
      host: p.host || (typeof p.ip === 'string' && p.ip.includes(':') ? p.ip.split(':')[0] : p.ip),
      port: parseInt(p.port, 10)
    }))
    .filter((p) => p.host && p.port && !Number.isNaN(p.port));
}

function parseProxyRaw(data) {
  try {
    const parsed = JSON.parse(data);
    const list = normalizeProxyList(parsed);
    if (list.length > 0) return list;
  } catch (_) {}

  const proxies = [];
  const regexObj = /host\s*:\s*['"]([^'"]+)['"]\s*,\s*port\s*:\s*(\d+)/gi;
  let match;
  while ((match = regexObj.exec(data)) !== null) {
    proxies.push({ host: match[1], port: parseInt(match[2], 10) });
  }
  if (proxies.length > 0) return proxies;

  const regexIpPort = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):(\d+)/g;
  while ((match = regexIpPort.exec(data)) !== null) {
    proxies.push({ host: match[1], port: parseInt(match[2], 10) });
  }
  return proxies;
}

function dedupeProxies(proxies) {
  const seen = new Set();
  const out = [];
  for (const p of proxies) {
    const key = proxyKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function fetchProxiesFromUrl(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        const list = parseProxyRaw(data);
        if (list.length > 0) resolve(list);
        else reject(new Error('Gagal parsing proxy dari URL.'));
      });
    }).on('error', reject);
  });
}

function loadProxiesAliveFile() {
  if (!fs.existsSync(PROXY_ALIVE_FILE)) return [];
  try {
    return normalizeProxyList(JSON.parse(fs.readFileSync(PROXY_ALIVE_FILE, 'utf8')));
  } catch (_) {
    return [];
  }
}

/** Pool register = proxy di luar 30 pertama (yang dipakai farm.js) */
async function fetchRegisterProxies() {
  let all = [];

  try {
    all = await fetchProxiesFromUrl(PROXY_URL);
  } catch (err) {
    log('System', '⚠️', `URL proxy gagal: ${err.message}`);
  }

  const fromFile = loadProxiesAliveFile();
  if (fromFile.length > all.length) all = fromFile;
  else if (fromFile.length > 0) all = dedupeProxies([...all, ...fromFile]);

  all = dedupeProxies(all);
  if (all.length === 0) throw new Error('Tidak ada proxy tersedia.');

  const farmSlice = all.slice(0, FARM_PROXY_RESERVED);
  let registerPool = all.slice(FARM_PROXY_RESERVED);

  if (registerPool.length < REGISTER_BOTS.length) {
    log('System', '⚠️', `Proxy register hanya ${registerPool.length} — butuh ${REGISTER_BOTS.length}. Coba perluas proxies-alive.json.`);
  }

  log('System', '📋', `Total proxy: ${all.length} | Farm pakai #1–${Math.min(FARM_PROXY_RESERVED, all.length)} | Register pakai #${FARM_PROXY_RESERVED + 1}+ (${registerPool.length} tersedia)`);
  if (farmSlice[0]) {
    log('System', '🔒', `Farm contoh: ${farmSlice[0].host}:${farmSlice[0].port} — TIDAK dipakai register`);
  }
  if (registerPool[0]) {
    log('System', '✅', `Register contoh: ${registerPool[0].host}:${registerPool[0].port}`);
  }

  if (registerPool.length === 0) {
    throw new Error(`Tidak ada proxy setelah index ${FARM_PROXY_RESERVED}. Upload lebih banyak proxy atau jalankan cheaker.js.`);
  }

  return registerPool;
}

function runRegister(config, proxyIndex = -1) {
  const { username } = config;

  proxyIndex = resolveProxyIndex(username, proxyIndex);
  claimProxy(username, proxyIndex);

  const proxy = PROXY_POOL[proxyIndex];
  const sessionStartedAt = Date.now();
  let sessionPhase = 'connecting';
  let hasSentMove = false;
  let hasEnteredEco = false;

  log(username, '🔒', `Proxy → ${proxy.host}:${proxy.port} [Reg #${proxyIndex + 1}/${PROXY_POOL.length}, global #${FARM_PROXY_RESERVED + proxyIndex + 1}]`);
  log(username, '🚀', `Menghubungkan ke ${SERVER_IP}...`);

  const botOptions = {
    host: SERVER_IP,
    port: SERVER_PORT,
    username,
    version: MINECRAFT_VERSION,
    checkTimeoutInterval: KEEPALIVE_MS,
    hideErrors: true
  };

  let bot = null;
  let timers = [];

  const cleanup = () => {
    timers.forEach((t) => { try { clearTimeout(t); clearInterval(t); } catch (_) {} });
    timers = [];
    if (bot) {
      try { bot.removeAllListeners(); } catch (_) {}
      try { bot.end(); } catch (_) {}
      bot = null;
    }
    releaseProxy(username);
  };

  const reconnect = (reason) => {
    const uptimeSec = Math.round((Date.now() - sessionStartedAt) / 1000);
    const nextIndex = nextProxyAfterDisconnect(username, proxyIndex);
    const nextProxy = PROXY_POOL[nextIndex];
    cleanup();
    const jitter = Math.floor(Math.random() * 4000);
    log(username, '🔄', `${reason} (${sessionPhase}, ${uptimeSec}s). Proxy berikutnya → ${nextProxy.host}:${nextProxy.port} (${(RECONNECT_BASE_MS + jitter) / 1000}s)...`);
    setTimeout(() => runRegister(config, nextIndex), RECONNECT_BASE_MS + jitter);
  };

  botOptions.connect = (client) => {
    SocksClient.createConnection({
      proxy: { host: proxy.host, port: parseInt(proxy.port, 10), type: 5 },
      command: 'connect',
      destination: { host: SERVER_IP, port: SERVER_PORT },
      timeout: 15000
    }, (err, info) => {
      if (err) return reconnect('Koneksi SOCKS Gagal (Proxy Mati)');
      const socket = info.socket;
      socket.setKeepAlive(true, 60000);
      socket.setTimeout(0);
      socket.on('error', () => {});
      client.setSocket(socket);
      client.emit('connect');
    });
  };

  bot = mineflayer.createBot(botOptions);

  bot.once('login', () => {
    sessionPhase = 'logged';
    log(username, '✅', `Terhubung ke server!`);

    timers.push(setTimeout(() => {
      bot.chat(`/register ${PASSWORD}`);
      log(username, '📝', `/register mantap***`);

      timers.push(setTimeout(() => {
        bot.chat(`/login ${PASSWORD}`);
        log(username, '📝', `/login mantap***`);

        timers.push(setTimeout(() => {
          sessionPhase = 'move_sent';
          bot.chat('/move EcoCPVP');
          log(username, '📝', `/move EcoCPVP`);
          log(username, '⏳', `Menunggu masuk EcoCPVP...`);
          hasSentMove = true;
        }, 5000));
      }, 3000));
    }, 3000));
  });

  const onEnterMap = () => {
    if (!hasSentMove || hasEnteredEco) return;
    hasEnteredEco = true;
    sessionPhase = 'eco';
    const pos = bot.entity.position;
    log(username, '🌍', `Masuk EcoCPVP! Koordinat: X=${Math.floor(pos.x)} Y=${Math.floor(pos.y)} Z=${Math.floor(pos.z)}`);
    startAFK();
  };

  bot.on('spawn', onEnterMap);
  bot.on('forcedMove', onEnterMap);
  bot.on('respawn', onEnterMap);

  function startAFK() {
    timers.push(setTimeout(() => {
      sessionPhase = 'afk';
      bot.chat('/afk');
      log(username, '💤', `Mengirim perintah /afk...`);
      log(username, '✨', `Registrasi selesai — bot AFK di EcoCPVP.`);
    }, 2000));

    timers.push(setInterval(() => {
      if (bot && bot.setControlState) {
        bot.setControlState('jump', true);
        setTimeout(() => {
          if (bot && bot.setControlState) bot.setControlState('jump', false);
        }, 500);
      }
    }, 60000));
  }

  bot.on('error', (err) => {
    if (!err || !err.message) return;
    const s = err.message.toLowerCase();
    const silent = ['chunk size is', 'econnreset', 'econnrefused', 'etimedout', 'timed out', 'client timed out'];
    if (silent.some(k => s.includes(k))) return;
    log(username, '❌', `Error: ${err.message}`);
  });

  bot.once('end', () => {
    log(username, '🔌', `Terputus dari server.`);
    reconnect('Disconnected');
  });
}

// ===================== START =====================
console.log('');
console.log('====================================================');
console.log('  📝  REGISTER RUNNER (UK×3 + ID×2 | Proxy #31+)   ');
console.log('====================================================');
console.log('');
console.log('  Akun register:');
REGISTER_BOTS.forEach((b, i) => {
  const region = i < 3 ? '🇬🇧 UK' : '🇮🇩 ID';
  console.log(`    ${i + 1}. ${b.username} (${region})`);
});
console.log('');

fetchRegisterProxies()
  .then((proxies) => {
    PROXY_POOL = proxies;
    if (PROXY_POOL.length < REGISTER_BOTS.length) {
      log('System', '❌', `Proxy register kurang (${PROXY_POOL.length}). Minimal ${REGISTER_BOTS.length}.`);
      process.exit(1);
    }

    log('System', '✅', `Siap register ${REGISTER_BOTS.length} bot dengan ${PROXY_POOL.length} proxy (bukan pool farm).`);

    REGISTER_BOTS.forEach((config, index) => {
      const proxyIdx = index % PROXY_POOL.length;
      setTimeout(() => runRegister(config, proxyIdx), index * BOT_STAGGER_MS);
    });
  })
  .catch((err) => {
    log('System', '❌', `Gagal memuat proxy: ${err.message}`);
    process.exit(1);
  });
