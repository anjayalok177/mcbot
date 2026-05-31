const https = require('https');
const mineflayer = require('mineflayer');
const { SocksClient } = require('socks');
 
// ==================== KONFIGURASI ====================
const SERVER_IP         = 'minesive.com';
const SERVER_PORT       = 25565;
const PASSWORD          = 'mantapmen';
const MINECRAFT_VERSION = '1.20.4';
const BOSS_USERNAME     = 'bibibGanteng'; // Target auto-pay
const MIN_AUTO_PAY           = 100;   // Auto-pay terjadwal (backup) jika balance >= ini
const BALANCE_CHECK_TIMEOUT  = 10000; // Tunggu respon balance (ms)
const BALANCE_CMD_DELAY     = 800;    // Jeda sebelum kirim /shard balance
const BOT_STAGGER_MS        = 15000;  // Jeda antar bot saat start
const RECONNECT_BASE_MS     = 15000;  // Jeda reconnect dasar
const KEEPALIVE_MS          = 300000; // Timeout keepalive MC (5 menit, proxy lambat)
const BOSS_PAY_COOLDOWN_MS  = 45000;  // Debounce perintah pay dari boss
const BOSS_PAY_STAGGER_MS   = 1500;   // Jeda antar bot saat mass pay
const SHUTDOWN_STAGGER_MS   = 7000;   // Jeda antar bot saat graceful shutdown (Ctrl+C)
 
// URL Sumber Proxy
const PROXY_URL = 'https://proxyip-mcbot.vercel.app/proxies.js';
 
// Daftar Akun Bot Farm
const FARM_BOTS = [
  { username: 'okinaWakun7'  },
  { username: 'zenskuy666'   },
  { username: 'predaTOOrrs'  },
  { username: 'gemalGurt'    },
  { username: 'yahCheaks'    },
  { username: 'NguyenVix_99' },
  { username: 'TuanDat_VN'   },
  { username: 'LeHoangGMS'   },
  { username: 'AhmadSyahir'  },
  { username: 'HafizBoi_MY'  },
  { username: 'OliverBuilds' },   
  { username: 'TobyMinerUK'  },    
  { username: 'CharliePvP_'  },     
  { username: 'RizkyCrafter' },   
  { username: 'BagasNanda'   }      
];
 
let PROXY_POOL = [];
const proxyInUse = new Map(); // "host:port" -> username
const activeFarmBots = new Map(); // username -> { bot }
let bossPayCooldownUntil = 0;
let bossBalanceCooldownUntil = 0;
let isShuttingDown = false; // Flag graceful shutdown (Ctrl+C)
 
function bossNameMatch(name) {
  return String(name || '').toLowerCase() === BOSS_USERNAME.toLowerCase();
}
 
function bossMessageText(message) {
  return messageToText(message).toLowerCase();
}
 
function isBossPayMessage(sender, message) {
  if (!bossNameMatch(sender)) return false;
  return /\bpay\b/i.test(bossMessageText(message));
}
 
function isBossBalanceMessage(sender, message) {
  if (!bossNameMatch(sender)) return false;
  const text = bossMessageText(message);
  if (/\bpay\b/i.test(text)) return false;
  return /\bbal+l?ance\b/i.test(text);
}
 
function triggerGlobalBossPay(triggeredBy) {
  if (Date.now() < bossPayCooldownUntil) return;
  bossPayCooldownUntil = Date.now() + BOSS_PAY_COOLDOWN_MS;
 
  log('System', '📢', `Perintah PAY dari ${BOSS_USERNAME} (via ${triggeredBy}) — semua bot cek balance & transfer...`);
 
  let i = 0;
  for (const [uname, ctx] of activeFarmBots) {
    if (!ctx.bot) continue;
    const delay = i * BOSS_PAY_STAGGER_MS;
    i++;
    setTimeout(() => {
      const entry = activeFarmBots.get(uname);
      if (entry && entry.bot) {
        runBalanceAndPay(uname, entry.bot, { mode: 'boss', reason: 'boss-pay' });
      }
    }, delay);
  }
}
 
function triggerGlobalBossBalance(triggeredBy) {
  if (Date.now() < bossBalanceCooldownUntil) return;
  bossBalanceCooldownUntil = Date.now() + BOSS_PAY_COOLDOWN_MS;
 
  log('System', '📢', `Perintah BALANCE dari ${BOSS_USERNAME} (via ${triggeredBy}) — semua bot cek balance...`);
 
  let i = 0;
  for (const [uname, ctx] of activeFarmBots) {
    if (!ctx.bot) continue;
    const delay = i * BOSS_PAY_STAGGER_MS;
    i++;
    setTimeout(() => {
      const entry = activeFarmBots.get(uname);
      if (entry && entry.bot) {
        runBalanceAndPay(uname, entry.bot, { mode: 'boss-check', reason: 'boss-balance' });
      }
    }, delay);
  }
}
 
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
 
/** Bot ke-N → proxy index N (top list). Reconnect: proxy berikutnya yang tidak dipakai bot lain. */
function resolveProxyIndex(username, requestedIndex) {
  const botIdx = FARM_BOTS.findIndex((b) => b.username === username);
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
  const botIdx = FARM_BOTS.findIndex((b) => b.username === username);
  const homeIdx = botIdx >= 0 ? botIdx % PROXY_POOL.length : currentIndex;
  const homeKey = proxyKey(PROXY_POOL[homeIdx]);
  if (!proxyInUse.has(homeKey)) return homeIdx;
 
  for (let i = 1; i <= PROXY_POOL.length; i++) {
    const idx = (currentIndex + i) % PROXY_POOL.length;
    const key = proxyKey(PROXY_POOL[idx]);
    if (!proxyInUse.has(key)) return idx;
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
 
// Parse angka compact seperti 1.2k → 1200, 10m → 10000000
function parseCompactNumber(str) {
  const s = String(str).trim().toLowerCase().replace(/,/g, '');
  const match = s.match(/^([\d.]+)\s*([kmb])?$/);
  if (!match) return null;
  let num = parseFloat(match[1]);
  if (Number.isNaN(num)) return null;
  const suffix = match[2];
  if (suffix === 'k') num *= 1000;
  else if (suffix === 'm') num *= 1000000;
  else if (suffix === 'b') num *= 1000000000;
  return Math.round(num);
}
 
// Hapus kode warna Minecraft (§a, §l, dll.)
function stripMcColors(text) {
  return String(text).replace(/§[0-9a-fk-or]/gi, '');
}
 
// Ubah ChatMessage / JSON / string jadi teks biasa
function messageToText(msg) {
  if (msg == null) return '';
  if (typeof msg === 'string') return stripMcColors(msg);
  try {
    if (typeof msg.toString === 'function') {
      const s = msg.toString();
      if (s && !s.includes('[object Object]')) return stripMcColors(s);
    }
    if (typeof msg.toMotd === 'function') return stripMcColors(msg.toMotd());
  } catch (_) {}
  return stripMcColors(String(msg));
}
 
// Deteksi pesan balance: "Your current balance is 59 Shard(s)."
function extractBalanceMessage(text) {
  const clean = stripMcColors(messageToText(text));
  const match = clean.match(
    /current\s+bal+l?ance\s+is\s+([\d.,]+(?:\.\d+)?[kmb]?)/i
  );
  if (!match) return null;
  const amount = parseCompactNumber(match[1]);
  if (amount === null) return null;
  return { raw: clean.trim(), amount };
}
 
/** mode: boss = pay semua | boss-check = log saja | scheduled = auto-pay jika >= MIN */
function runBalanceAndPay(username, bot, { mode = 'scheduled', reason = mode } = {}) {
  if (!bot) return;
 
  let handled = false;
  let lastSnippet = '';
 
  const cleanupListeners = () => {
    bot.removeListener('message', onBalanceMsg);
    bot.removeListener('messagestr', onBalanceMsg);
  };
 
  const finishBalanceCheck = (result) => {
    if (handled || !bot) return;
    handled = true;
    cleanupListeners();
 
    log(username, '💰', `[${reason}] ${result.raw} (≈ ${result.amount} shard)`);
 
    if (mode === 'boss-check') return;
 
    if (mode === 'boss') {
      if (result.amount > 0) {
        bot.chat(`/shard pay ${BOSS_USERNAME} ${result.amount}`);
        log(username, '💸', `Boss-Pay! Kirim ${result.amount} shard ke ${BOSS_USERNAME}.`);
      } else {
        log(username, '⏭️', `Balance 0, skip pay.`);
      }
      return;
    }
 
    if (result.amount >= MIN_AUTO_PAY) {
      bot.chat(`/shard pay ${BOSS_USERNAME} ${result.amount}`);
      log(username, '💸', `Auto-Pay! Kirim ${result.amount} shard ke ${BOSS_USERNAME}.`);
    } else {
      log(username, '⏭️', `Balance ${result.amount} < ${MIN_AUTO_PAY}, skip auto-pay.`);
    }
  };
 
  const onBalanceMsg = (msg) => {
    if (handled) return;
    const text = messageToText(msg);
    if (!text) return;
 
    const lower = text.toLowerCase();
    if (lower.includes('current') && (lower.includes('balance') || lower.includes('ballance'))) {
      lastSnippet = text.slice(0, 120);
    } else if (lower.includes('shard') && !lower.includes('received')) {
      lastSnippet = text.slice(0, 120);
    }
 
    const result = extractBalanceMessage(text);
    if (result) finishBalanceCheck(result);
  };
 
  bot.on('message', onBalanceMsg);
  bot.on('messagestr', onBalanceMsg);
 
  setTimeout(() => {
    if (!bot || handled) return;
    log(username, '💰', `Mengirim /shard balance...`);
    bot.chat('/shard balance');
 
    setTimeout(() => {
      if (!handled && bot) {
        const lateResult = extractBalanceMessage(lastSnippet);
        if (lateResult) {
          finishBalanceCheck(lateResult);
          return;
        }
        cleanupListeners();
        const hint = lastSnippet ? ` (terakhir: "${lastSnippet}")` : '';
        log(username, '⚠️', `Balance check timeout setelah ${BALANCE_CHECK_TIMEOUT / 1000}s${hint}`);
      }
    }, BALANCE_CHECK_TIMEOUT);
  }, BALANCE_CMD_DELAY);
}
 
// Normalisasi berbagai format JSON → [{ host, port }]
function normalizeProxyList(parsed) {
  let list = [];
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (parsed && Array.isArray(parsed.proxies)) {
    list = parsed.proxies;
  }
  return list
    .map((p) => {
      let host = p.host;
      let port = parseInt(p.port, 10);
      if (!host && typeof p.ip === 'string') {
        if (p.ip.includes(':')) {
          const parts = p.ip.split(':');
          host = parts[0];
          port = parseInt(parts[1], 10);
        } else {
          host = p.ip;
        }
      }
      if (!host && p.ip && !String(p.ip).includes(':')) host = p.ip;
      return { host, port };
    })
    .filter((p) => p.host && p.port && !Number.isNaN(p.port));
}
 
function fetchProxies() {
  return new Promise((resolve, reject) => {
    log('System', '🌐', `Mengambil daftar proxy dari: ${PROXY_URL}`);
    https.get(PROXY_URL, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          let proxies = [];
          let parseFormat = 'none';
          try {
            const parsed = JSON.parse(data);
            if (Array.isArray(parsed)) parseFormat = 'array';
            else if (parsed && Array.isArray(parsed.proxies)) parseFormat = 'wrapped';
            proxies = normalizeProxyList(parsed);
          } catch (e) {
            parseFormat = 'regex';
            const regexObj = /host\s*:\s*['"]([^'"]+)['"]\s*,\s*port\s*:\s*(\d+)/gi;
            let match;
            while ((match = regexObj.exec(data)) !== null) {
              proxies.push({ host: match[1], port: parseInt(match[2]) });
            }
            if (proxies.length === 0) {
              const regexIpPort = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):(\d+)/g;
              while ((match = regexIpPort.exec(data)) !== null) {
                proxies.push({ host: match[1], port: parseInt(match[2]) });
              }
            }
          }
          if (proxies.length > 0) resolve(proxies);
          else reject(new Error("Gagal mem-parsing proxy atau list kosong."));
        } catch (err) { reject(err); }
      });
    }).on('error', reject);
  });
}
 
function runFarm(config, proxyIndex = -1) {
  const { username } = config;
 
  proxyIndex = resolveProxyIndex(username, proxyIndex);
  claimProxy(username, proxyIndex);
 
  const proxy = PROXY_POOL[proxyIndex];
  const sessionStartedAt = Date.now();
  let sessionPhase = 'connecting';
 
  log(username, '🔒', `Proxy → ${proxy.host}:${proxy.port} [#${proxyIndex + 1}/${PROXY_POOL.length}]`);
  log(username, '🚀', `Menghubungkan ke ${SERVER_IP}...`);
 
  const botOptions = {
    host:    SERVER_IP,
    port:    SERVER_PORT,
    username,
    version: MINECRAFT_VERSION,
    checkTimeoutInterval: KEEPALIVE_MS,
    hideErrors: true
  };
 
  let bot = null;
  let timers = [];
  let hasSentMove = false; // Kunci 1: Memastikan move command dikirim
  let hasEnteredEco = false; // Kunci 2: Mencegah trigger ganda
 
  const cleanup = () => {
    timers.forEach(t => { try { clearTimeout(t); clearInterval(t); } catch (_) {} });
    timers = [];
    if (bot) {
      activeFarmBots.delete(username);
      try { bot.removeAllListeners(); } catch (_) {}
      try { bot.end(); } catch (_) {}
      bot = null;
    }
    releaseProxy(username);
  };
 
  const reconnect = (reason) => {
    if (isShuttingDown) { cleanup(); return; } // Jangan reconnect saat shutdown
    const uptimeSec = Math.round((Date.now() - sessionStartedAt) / 1000);
    const nextIndex = nextProxyAfterDisconnect(username, proxyIndex);
    const nextProxy = PROXY_POOL[nextIndex];
 
    cleanup();
    const jitter = Math.floor(Math.random() * 4000);
    log(username, '🔄', `${reason} (${sessionPhase}, ${uptimeSec}s). Proxy berikutnya → ${nextProxy.host}:${nextProxy.port} (${(RECONNECT_BASE_MS + jitter) / 1000}s)...`);
    setTimeout(() => runFarm(config, nextIndex), RECONNECT_BASE_MS + jitter);
  };
 
  botOptions.connect = (client) => {
    SocksClient.createConnection({
      proxy:       { host: proxy.host, port: parseInt(proxy.port), type: 5 },
      command:     'connect',
      destination: { host: SERVER_IP, port: SERVER_PORT },
      timeout:     15000
    }, (err, info) => {
      if (err) return reconnect('Koneksi SOCKS Gagal (Proxy Mati)');
      const socket = info.socket;
      socket.setKeepAlive(true, 60000);
      socket.setNoDelay(true);   // [OPT] Nonaktifkan Nagle → paket kecil langsung dikirim tanpa buffer
      socket.setTimeout(0);
      socket.on('error', () => {});
      client.setSocket(socket);
      client.emit('connect');
    });
  };
 
  bot = mineflayer.createBot(botOptions);
  activeFarmBots.set(username, { bot });
 
  const onBossChat = (sender, message) => {
    if (!bossNameMatch(sender)) return;
    const preview = messageToText(message).slice(0, 60);
 
    if (isBossPayMessage(sender, message)) {
      log(username, '👑', `Pesan PAY dari ${BOSS_USERNAME}: "${preview}"`);
      triggerGlobalBossPay(username);
      return;
    }
 
    if (isBossBalanceMessage(sender, message)) {
      log(username, '👑', `Pesan BALANCE dari ${BOSS_USERNAME}: "${preview}"`);
      triggerGlobalBossBalance(username);
    }
  };
 
  bot.on('chat', onBossChat);
  bot.on('whisper', onBossChat);
 
  bot.once('login', () => {
    sessionPhase = 'logged';
    log(username, '✅', `Terhubung ke server!`);
 
    timers.push(setTimeout(() => {
      bot.chat(`/login ${PASSWORD}`);
      log(username, '📝', `/login mantap***`);
 
      timers.push(setTimeout(() => {
        sessionPhase = 'move_sent';
        bot.chat('/move EcoCPVP');
        log(username, '📝', `/move EcoCPVP`);
        log(username, '⏳', `Menunggu masuk EcoCPVP...`);
        hasSentMove = true; // Buka kunci pengamatan map
      }, 5000));
    }, 3000));
  });
 
  const onEnterMap = () => {
    // Abaikan jika belum mengirim /move (berarti masih di lobby)
    if (!hasSentMove || hasEnteredEco) return; 
    
    hasEnteredEco = true;
    sessionPhase = 'eco';
    const pos = bot.entity.position;
    log(username, '🌍', `Masuk EcoCPVP! Koordinat: X=${Math.floor(pos.x)} Y=${Math.floor(pos.y)} Z=${Math.floor(pos.z)}`);
    
    // [OPT] Lepas semua listener peta setelah masuk — tidak akan dibutuhkan lagi,
    //       mengurangi event handler yang aktif di memori.
    bot.removeListener('spawn',      onEnterMap);
    bot.removeListener('forcedMove', onEnterMap);
    bot.removeListener('respawn',    onEnterMap);
    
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

      // [UBAH] Mundur random 15–30 blok.
      // Kecepatan jalan MC ≈ 4.317 blk/detik → durasi dihitung dari jarak random.
      timers.push(setTimeout(() => {
        const backBlocks = Math.floor(Math.random() * 16) + 15; // 15–30 blok
        const backMs    = Math.round((backBlocks / 4.317) * 1000);
        log(username, '🚶', `Mundur ~${backBlocks} blok (${(backMs / 1000).toFixed(1)}s)...`);

        if (bot && bot.setControlState) {
          bot.setControlState('back', true);

          timers.push(setTimeout(() => {
            if (!bot || !bot.setControlState) return;
            bot.setControlState('back', false);
            log(username, '🛑', `Selesai mundur.`);

            // ── OPTIMASI SETELAH BERGERAK ──────────────────────────────────

            // [OPT-CPU/BW] Matikan physics engine setelah bot AFK.
            //   Physics tick berjalan 20×/detik dan mengirim position-update
            //   packet ke server tiap siklus — keduanya tidak diperlukan saat AFK.
            if (bot) bot.physicsEnabled = false;

            // [OPT-RAM] Kosongkan cache chunk sekarang — bot tidak membutuhkan
            //   data dunia selagi diam. Cache terisi ulang otomatis saat reconnect.
            if (bot && bot.world && bot.world.columns) {
              const n = Object.keys(bot.world.columns).length;
              bot.world.columns = Object.create(null);
              if (n > 0) log(username, '🧹', `Cache ${n} chunk dibersihkan.`);
            }

            // [OPT-RAM] Bersihkan chunk secara berkala (tiap 5 menit) karena
            //   server bisa mengirim chunk baru meski bot tidak bergerak.
            timers.push(setInterval(() => {
              if (bot && bot.world && bot.world.columns) {
                bot.world.columns = Object.create(null);
              }
            }, 300000));

            // ──────────────────────────────────────────────────────────────

            scheduleBalanceCheck();
          }, backMs));
        }
      }, 15000));

      // [HAPUS] setInterval lompat setiap 60 detik — tidak berguna saat AFK,
      //   hanya membuang CPU dan mengirim packet kontrol yang tidak perlu.

    }, 2000));
  }
 
  function scheduleBalanceCheck() {
    timers.push(setTimeout(() => {
      if (!bot) return;
      runBalanceAndPay(username, bot, { mode: 'scheduled', reason: 'scheduled' });
    }, 100000));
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
 
// ===================== GRACEFUL SHUTDOWN (Ctrl+C) =====================
// Bot diputus satu per satu dengan jeda SHUTDOWN_STAGGER_MS agar tidak
// semua keluar serentak — mengurangi kecurigaan di sisi server.
process.on('SIGINT', () => {
  if (isShuttingDown) return; // Cegah double-trigger jika Ctrl+C ditekan dua kali
  isShuttingDown = true;
 
  console.log('');
  log('System', '🛑', `Ctrl+C terdeteksi. Memulai graceful shutdown...`);
 
  const botList = [...activeFarmBots.keys()];
 
  if (botList.length === 0) {
    log('System', '✅', `Tidak ada bot aktif. Keluar.`);
    process.exit(0);
    return;
  }
 
  log('System', '📋', `${botList.length} bot akan diputus satu per satu, jeda ${SHUTDOWN_STAGGER_MS / 1000}s per bot.`);
 
  botList.forEach((username, index) => {
    setTimeout(() => {
      const entry = activeFarmBots.get(username);
      if (entry && entry.bot) {
        log(username, '👋', `Logout... (${index + 1}/${botList.length})`);
        try { entry.bot.end(); } catch (_) {}
      } else {
        log(username, '⏭️', `Sudah tidak aktif, dilewati. (${index + 1}/${botList.length})`);
      }
 
      // Setelah bot terakhir diputus, tunggu 2 detik lalu keluar
      if (index === botList.length - 1) {
        setTimeout(() => {
          log('System', '✅', `Semua bot sudah diputus. Sampai jumpa!`);
          process.exit(0);
        }, 2000);
      }
    }, index * SHUTDOWN_STAGGER_MS);
  });
});
 
// ===================== START =====================
console.log('');
console.log('====================================================');
console.log('  🌾  FARM RUNNER (Boss Pay + Balance Check)  ');
console.log('====================================================');
console.log('');
 
fetchProxies()
  .then((proxies) => {
    PROXY_POOL = proxies;
    log('System', '✅', `Berhasil memuat ${PROXY_POOL.length} proxy dari Vercel!`);
 
    FARM_BOTS.forEach((config, index) => {
      const proxyIdx = index % PROXY_POOL.length;
      setTimeout(() => runFarm(config, proxyIdx), index * BOT_STAGGER_MS);
    });
  })
  .catch((err) => {
    log('System', '❌', `Gagal mengambil proxy: ${err.message}`);
    console.log('Pastikan URL proxy bisa diakses. Skrip berhenti.');
  });