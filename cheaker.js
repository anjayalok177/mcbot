const fs = require('fs');
const https = require('https');
const { SocksClient } = require('socks');

// ==================== KONFIGURASI ====================
const PROXY_API_URL     = 'https://proxyip-mcbot.vercel.app/proxies.js';
const TARGET_HOST       = 'minesive.com';
const TARGET_PORT       = 25565;
const CONNECT_TIMEOUT   = 6000;   // Timeout koneksi TCP awal (ms)
const STABILITY_HOLD_MS = 2500;   // Tahan koneksi N ms (uji stabilitas stream)
const CONCURRENCY       = 40;     // Scan paralel (jangan terlalu besar)
const OUTPUT_FILE       = 'proxies-alive.json';
// =====================================================

function log(icon, msg) {
  const time = new Date().toLocaleTimeString('id-ID', { hour12: false });
  console.log(`[${time}] ${icon} ${msg}`);
}

function fetchProxies() {
  return new Promise((resolve, reject) => {
    log('🌐', `Mengambil proxy dari ${PROXY_API_URL}...`);
    https.get(PROXY_API_URL, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          let proxies = [];
          try {
            const parsed = JSON.parse(data);
            if (Array.isArray(parsed)) {
              proxies = parsed
                .map((p) => ({ host: p.host || p.ip, port: parseInt(p.port, 10) }))
                .filter((p) => p.host && p.port);
            }
          } catch (_) {
            const regexObj = /host\s*:\s*['"]([^'"]+)['"]\s*,\s*port\s*:\s*(\d+)/gi;
            let match;
            while ((match = regexObj.exec(data)) !== null) {
              proxies.push({ host: match[1], port: parseInt(match[2], 10) });
            }
          }
          if (proxies.length > 0) resolve(proxies);
          else reject(new Error('Gagal parsing proxy atau list kosong.'));
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  });
}

function dedupeProxies(proxies) {
  const seen = new Set();
  const out = [];
  for (const p of proxies) {
    const key = `${p.host}:${p.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function socksConnect(proxy, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    SocksClient.createConnection({
      proxy: { host: proxy.host, port: parseInt(proxy.port, 10), type: 5 },
      command: 'connect',
      destination: { host: TARGET_HOST, port: TARGET_PORT },
      timeout: timeoutMs
    }, (err, info) => {
      if (err) return resolve({ ok: false, connectMs: null, stable: false, err: err.message });
      const connectMs = Date.now() - start;
      const socket = info.socket;
      socket.on('error', () => {});

      setTimeout(() => {
        try { socket.destroy(); } catch (_) {}
        resolve({ ok: true, connectMs, stable: true, err: null });
      }, STABILITY_HOLD_MS);
    });
  });
}

async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i], i);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function speedTier(connectMs) {
  if (connectMs < 800) return 'CEPAT';
  if (connectMs < 2000) return 'SEDANG';
  return 'LAMBAT';
}

function speedLabel(connectMs) {
  const tier = speedTier(connectMs);
  if (tier === 'CEPAT') return '🟢 CEPAT';
  if (tier === 'SEDANG') return '🟡 SEDANG';
  return '🔴 LAMBAT';
}

(async () => {
  console.log('\n========================================');
  console.log(' 📡 SOCKS5 PROXY SCANNER (OPTIMIZED) 📡 ');
  console.log('========================================\n');

  try {
    let proxies = await fetchProxies();
    proxies = dedupeProxies(proxies);
    log('📦', `Total ${proxies.length} proxy unik. Scan dengan concurrency ${CONCURRENCY}...`);
    log('⏱️', `Fase 1: connect (${CONNECT_TIMEOUT}ms) + hold (${STABILITY_HOLD_MS}ms)\n`);

    const startAll = Date.now();
    const results = await mapPool(proxies, CONCURRENCY, async (proxy) => {
      const r = await socksConnect(proxy, CONNECT_TIMEOUT);
      if (!r.ok) return null;
      return {
        host: proxy.host,
        port: proxy.port,
        connectMs: r.connectMs,
        stable: r.stable
      };
    });

    const alive = results
      .filter(Boolean)
      .sort((a, b) => a.connectMs - b.connectMs);

    const elapsed = ((Date.now() - startAll) / 1000).toFixed(1);
    const dead = proxies.length - alive.length;

    console.log('\n========================================');
    console.log(` 🎉 SELESAI: ${alive.length}/${proxies.length} HIDUP (${elapsed}s) 🎉`);
    console.log(` 💀 MATI/GAGAL: ${dead}`);
    console.log('========================================\n');

    if (alive.length > 0) {
      // Format farm.js / Vercel: [{ host, port }, ...] urutan tercepat → terlambat
      const farmJson = alive.map((p) => ({
        host: p.host,
        port: p.port
      }));

      fs.writeFileSync(OUTPUT_FILE, JSON.stringify(farmJson, null, 2), 'utf8');
      log('💾', `Disimpan ke ${OUTPUT_FILE} (${farmJson.length} proxy, siap upload ke Vercel)`);

      console.log('\n📊 Top proxy (tercepat & stabil):');
      alive.slice(0, 30).forEach((p, i) => {
        const stableTag = p.stable ? '✅ stabil' : '⚠️ tidak stabil';
        console.log(
          `[${String(i + 1).padStart(2)}] ${p.host}:${p.port} - ${p.connectMs}ms ${speedLabel(p.connectMs)} ${stableTag}`
        );
      });
      if (alive.length > 30) {
        console.log(`... dan ${alive.length - 30} proxy lainnya (lihat ${OUTPUT_FILE})`);
      }

      console.log('\n📋 JSON untuk upload (farm.js compatible):\n');
      console.log(JSON.stringify(farmJson, null, 2));
    } else {
      console.log('❌ Tidak ada proxy yang lolos uji. Coba ganti sumber proxy atau naikkan timeout.');
    }
  } catch (err) {
    console.error('❌ Error fatal:', err.message);
    process.exit(1);
  }
})();
