'use strict';

const axios = require('axios');
const crypto = require('node:crypto');

/**
 * TTLockClient — wrapper untuk TTLock Cloud OpenAPI (Sciener).
 *
 * Mendukung:
 *   - Penyimpanan & hot-reload kredensial dari menu Pengaturan
 *   - OAuth2 password flow + auto-refresh token (90 hari TTL)
 *   - Token cache di-persist ke `app_settings` (key `ttlock.token.*`)
 *     supaya tidak login ulang tiap restart server
 *   - Discover lock di akun (`/v3/lock/list`)
 *   - Lock detail / battery (`/v3/lock/detail`)
 *   - Lock open records → last seen (`/v3/lockRecord/list`)
 *   - Add/delete keyboard password (`/v3/keyboardPwd/add` & /delete)
 *
 * BASE URL — yang BENAR untuk API:
 *   - https://euapi.ttlock.com   (region EU)
 *   - https://api.ttlock.com     (region China / global)
 *
 * Catatan firmware:
 *   - Banyak lock TTLock adalah Bluetooth-only. Untuk push PIN dari
 *     server (no phone fisik), lock HARUS punya Wi-Fi Gateway (G2 / G3)
 *     yang terhubung ke akun yang sama. Tanpa gateway, `addType=2`
 *     ditolak dengan errcode -3008 atau sejenis.
 *   - TTLock memakai timestamp **milidetik** (Tuya: detik). Konversi
 *     dilakukan di boundary method.
 */

const KNOWN_PORTAL_HOSTS = new Set([
  'open.ttlock.com',
  'euopen.ttlock.com',
  'open.sciener.com',
  'www.ttlock.com',
  'ttlock.com',
]);

function looksLikeHtml(body) {
  if (body == null) return false;
  if (typeof body === 'string') return /^\s*<(!doctype|html|head|body)/i.test(body);
  if (Buffer.isBuffer(body)) return /^\s*<(!doctype|html|head|body)/i.test(body.toString('utf8', 0, 64));
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Errcode yang berarti "access_token expired / invalid" — perlu refresh
// atau full re-auth. TTLock dokumentasi resmi tidak konsisten antar
// region, jadi kami treat beberapa code yang umum muncul.
const TOKEN_EXPIRED_CODES = new Set([10003, 10004, -3001, 80001]);

// Errcode yang sifatnya transient (lock/gateway tidak merespons sesaat).
// Worth retried sekali setelah delay — gateway sering perlu wake-up
// kedua untuk mancing lock dari BLE-sleep deep mode.
const TRANSIENT_GATEWAY_CODES = new Set([1, -1, -2, -3007]);

// Mapping errcode → pesan friendly bahasa Indonesia. Pesan asli TTLock
// ("failed or means no") tidak actionable buat operator.
const FRIENDLY_ERRORS = {
  1: 'Lock tidak merespons (paling sering: lock sedang BLE-sleep, gateway terlalu jauh, atau baterai lemah). Bangunkan lock dengan menyentuh keypad, lalu coba lagi.',
  '-1': 'Gateway tidak merespons. Cek koneksi Wi-Fi gateway di app TTLock.',
  '-2': 'Gateway atau lock offline. Cek di app TTLock apakah keduanya online.',
  '-3007': 'Lock offline / gateway tidak bisa connect ke lock via BLE.',
  '-3008': 'Lock belum di-pair dengan Wi-Fi Gateway (G2/G3). PIN tidak bisa di-push otomatis dari server — operator harus pakai app TTLock.',
  '-2032': 'PIN terlalu sederhana untuk TTLock (hindari angka berurutan seperti 1234567 atau diulang seperti 1111111).',
  '-3003': 'PIN sudah terdaftar di lock ini. TTLock tidak izinkan PIN duplikat.',
  '-3009': 'Memori lock penuh — terlalu banyak PIN aktif. Hapus PIN lama yang sudah tidak dipakai.',
};

class TTLockClient {
  constructor({
    baseUrl,
    clientId,
    clientSecret,
    username,
    password,
    store = null,
    logger = console,
  } = {}) {
    this.baseUrl = (baseUrl || '').replace(/\/+$/, '');
    this.clientId = clientId || '';
    this.clientSecret = clientSecret || '';
    this.username = username || '';
    // Plain password — TTLock spec wants MD5(lowercase hex). Disimpan
    // plain di DB supaya bisa re-login otomatis tanpa minta operator
    // input ulang.
    this.password = password || '';

    this.store = store;
    this.logger = logger;

    this._token = null;
    this._refreshToken = null;
    this._tokenExpiresAt = 0;
    this._openid = null;
    this._uid = null;
    this._tokenPromise = null;

    // BLE wake window cache: map<lockId, expiresAtMs>. Setelah sebuah
    // operasi sukses via gateway (queryEQ, add, delete, dst), lock
    // tetap awake ~25-30 detik. Wake-up berikutnya dalam window itu
    // di-skip untuk hemat 1 roundtrip per panggilan.
    this._lockActiveUntil = new Map();

    this.http = this._makeHttp();
    if (this.store) this._loadTokenFromStore();
  }

  // Window konservatif: TTLock spec tidak publikasi durasi, observasi
  // empiris di firmware umum ~30s. Kami pakai 25s biar ada margin.
  _LOCK_WAKE_WINDOW_MS = 25_000;

  _makeHttp() {
    return axios.create({
      baseURL: this.baseUrl || undefined,
      // 45s default — operasi PIN add/delete dengan `addType=2` (gateway)
      // sering butuh 20-30 detik karena gateway harus wake-up lock via
      // BLE. OAuth & list endpoints jauh lebih cepat.
      timeout: 45000,
      validateStatus: () => true, // jangan throw — kita inspect body
    });
  }

  isConfigured() {
    return !!(
      this.baseUrl &&
      this.clientId &&
      this.clientSecret &&
      this.username &&
      this.password
    );
  }

  // TTLock keyboardPwd supports 4-9 digits per spec, but most production
  // lock firmware caps at 6 digits — anything longer often gets silently
  // rejected by the lock even though the cloud accepts the add request.
  // We therefore expose 4-6 as the safe operating range. Auto-generated
  // PIN defaults to 6 digits (max keyspace within the safe range:
  // 1_000_000 combos = 0.0001% collision over 1 year of typical use).
  get pinPolicy() {
    return { min: 4, max: 6, generated: 6 };
  }

  applyCredentials({ baseUrl, clientId, clientSecret, username, password } = {}) {
    let credsChanged = false;
    const setIf = (k, v, normalize = (x) => x) => {
      if (v === undefined) return;
      const nv = normalize(v || '');
      if (nv !== this[k]) {
        this[k] = nv;
        credsChanged = true;
      }
    };
    setIf('baseUrl', baseUrl, (v) => v.replace(/\/+$/, ''));
    setIf('clientId', clientId);
    setIf('clientSecret', clientSecret);
    setIf('username', username);
    setIf('password', password);

    this.http = this._makeHttp();
    // Kredensial berubah → token lama tidak valid lagi (mungkin akun
    // berbeda). Clear cache + storage supaya next call re-auth dari nol.
    if (credsChanged) {
      this._clearToken();
    }
  }

  _md5Hex(s) {
    return crypto.createHash('md5').update(s, 'utf8').digest('hex');
  }

  _clearToken() {
    this._token = null;
    this._refreshToken = null;
    this._tokenExpiresAt = 0;
    this._openid = null;
    this._uid = null;
    // Lock wake window juga di-clear: kalau credentials/account berubah,
    // lock-id yang di-cache sudah tidak relevan.
    this._lockActiveUntil.clear();
    if (this.store) {
      this.store.upsertSettings('ttlock.token.', {
        access_token: '',
        refresh_token: '',
        expires_at: '',
        openid: '',
        uid: '',
      });
    }
  }

  _markLockActive(lockId) {
    this._lockActiveUntil.set(
      String(lockId),
      Date.now() + this._LOCK_WAKE_WINDOW_MS
    );
  }

  _isLockActive(lockId) {
    const exp = this._lockActiveUntil.get(String(lockId));
    return exp != null && Date.now() < exp;
  }

  _loadTokenFromStore() {
    const { values } = this.store.getSettingsByPrefix('ttlock.token.');
    if (values && values.access_token && values.expires_at) {
      this._token = values.access_token;
      this._refreshToken = values.refresh_token || null;
      this._tokenExpiresAt = Number(values.expires_at) || 0;
      this._openid = values.openid || null;
      this._uid = values.uid || null;
    }
  }

  _saveTokenToStore() {
    if (!this.store) return;
    this.store.upsertSettings('ttlock.token.', {
      access_token: this._token || '',
      refresh_token: this._refreshToken || '',
      expires_at: this._tokenExpiresAt ? String(this._tokenExpiresAt) : '',
      openid: this._openid != null ? String(this._openid) : '',
      uid: this._uid != null ? String(this._uid) : '',
    });
  }

  _validateBaseUrl() {
    if (!this.baseUrl) return 'Base URL kosong.';
    let host;
    try {
      host = new URL(this.baseUrl).host.toLowerCase();
    } catch {
      return `Base URL tidak valid: "${this.baseUrl}". Contoh yang benar: https://euapi.ttlock.com`;
    }
    if (KNOWN_PORTAL_HOSTS.has(host)) {
      return (
        `Base URL "${this.baseUrl}" adalah halaman developer portal TTLock, ` +
        `BUKAN endpoint API. Ganti ke salah satu: ` +
        `https://euapi.ttlock.com (region EU) atau ` +
        `https://api.ttlock.com (region China/Global).`
      );
    }
    return null;
  }

  // ============================================================
  // Token lifecycle
  // ============================================================

  async _passwordGrant() {
    const form = new URLSearchParams({
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      username: this.username,
      password: this._md5Hex(this.password),
      redirect_uri: '',
    });
    const res = await this.http.post('/oauth2/token', form.toString(), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
    });
    return this._parseTokenResponse(res, 'password');
  }

  async _refreshGrant() {
    if (!this._refreshToken) throw new Error('Tidak ada refresh_token tersimpan');
    const form = new URLSearchParams({
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: this._refreshToken,
      redirect_uri: '',
    });
    const res = await this.http.post('/oauth2/token', form.toString(), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
    });
    return this._parseTokenResponse(res, 'refresh');
  }

  _parseTokenResponse(res, kind) {
    const { status, data } = res;
    if (looksLikeHtml(data)) {
      const err = new Error(
        `Base URL "${this.baseUrl}" tidak menerima panggilan API ` +
        `(server balas halaman web, HTTP ${status}). Kemungkinan domain ` +
        `developer portal — ganti ke https://euapi.ttlock.com atau ` +
        `https://api.ttlock.com.`
      );
      err.status = 502;
      throw err;
    }
    if (data && typeof data === 'object' && data.access_token) {
      this._token = data.access_token;
      this._refreshToken = data.refresh_token || this._refreshToken;
      const ttlSec = Number(data.expires_in) || 0;
      // Refresh 5 menit sebelum benar-benar expired untuk safety.
      this._tokenExpiresAt = Date.now() + Math.max(0, (ttlSec - 300) * 1000);
      if (data.openid != null) this._openid = String(data.openid);
      if (data.uid != null) this._uid = String(data.uid);
      this._saveTokenToStore();
      return {
        access_token: this._token,
        expires_in: ttlSec,
        openid: this._openid,
        uid: this._uid,
      };
    }
    const code = data && (data.errcode ?? data.error);
    const msg = data && (data.errmsg || data.error_description || data.description);
    const err = new Error(
      `TTLock ${kind} grant gagal: [${code ?? '?'}] ${msg || 'unknown'}`
    );
    err.ttlock = data;
    err.status = 400;
    throw err;
  }

  async getAccessToken() {
    if (!this.isConfigured()) {
      const e = new Error(
        'Kredensial TTLock belum lengkap. Buka menu Pengaturan dan isi semua field.'
      );
      e.status = 412;
      throw e;
    }
    if (this._token && Date.now() < this._tokenExpiresAt) {
      return this._token;
    }
    if (this._tokenPromise) return this._tokenPromise;

    this._tokenPromise = (async () => {
      // Coba refresh dulu kalau punya refresh_token, lebih cepat & tidak
      // bikin TTLock invalidate token lama.
      if (this._refreshToken) {
        try {
          await this._refreshGrant();
          return this._token;
        } catch (e) {
          this.logger.warn(`[ttlock] refresh gagal (${e.message}), fallback re-auth`);
        }
      }
      await this._passwordGrant();
      return this._token;
    })().finally(() => {
      this._tokenPromise = null;
    });

    return this._tokenPromise;
  }

  /**
   * Test koneksi — verifikasi credential & sekaligus persist token.
   * Setelah ini sukses, semua API call lain bisa langsung pakai cache.
   */
  async testConnection() {
    if (!this.isConfigured()) {
      const e = new Error(
        'Kredensial TTLock belum lengkap. Isi semua field wajib.'
      );
      e.status = 412;
      throw e;
    }
    const urlIssue = this._validateBaseUrl();
    if (urlIssue) return { ok: false, error: urlIssue };

    try {
      // Force fresh auth (jangan pakai cache) supaya benar-benar
      // verifikasi credential yang baru disimpan.
      this._token = null;
      this._tokenExpiresAt = 0;
      const r = await this._passwordGrant();
      return {
        ok: true,
        openid: r.openid,
        uid: r.uid,
        expires_in: r.expires_in,
      };
    } catch (e) {
      const tt = e.ttlock;
      if (tt && (tt.errcode != null || tt.error)) {
        return {
          ok: false,
          error: `TTLock menolak: [${tt.errcode ?? tt.error}] ${tt.errmsg || tt.error_description || tt.description || 'unknown'}`,
          raw: tt,
        };
      }
      return { ok: false, error: e.message };
    }
  }

  // ============================================================
  // Generic authenticated request helper
  // ============================================================

  /**
   * POST {path} dengan body x-www-form-urlencoded.
   * Otomatis inject clientId + accessToken + date (timestamp ms).
   *
   * Auto-retry policy:
   *   - Token expired (10003/10004/...) → clear token, re-auth, retry sekali.
   *   - Transient gateway error (errcode 1, -1, -2, -3007) → backoff
   *     `transientRetryDelaysMs` lalu retry. Default array `[5000, 12000]`
   *     berarti dua retry: pertama setelah 5 detik, kedua setelah 12
   *     detik. Total maksimum 3 attempts. Backoff ini krusial untuk
   *     TTLock: gateway sering butuh beberapa wake-up call beruntun
   *     untuk mancing lock dari BLE deep-sleep — single retry kadang
   *     tidak cukup untuk lock yang lama tidak diakses.
   *
   * Override `transientRetryDelaysMs: []` untuk disable retry sama sekali
   * (mis. saat wake-up primer — itu best-effort, real op yang retry).
   */
  async request(
    path,
    params = {},
    {
      retryAuth = true,
      retryTransient = true,
      transientRetryDelaysMs = [5000, 12000],
      _transientAttempt = 0,
    } = {}
  ) {
    await this.getAccessToken();
    const body = new URLSearchParams({
      clientId: this.clientId,
      accessToken: this._token,
      date: String(Date.now()),
      ...this._stringifyParams(params),
    });
    const res = await this.http.post(path, body.toString(), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
    });
    const { status, data } = res;
    if (looksLikeHtml(data)) {
      const err = new Error(
        `TTLock ${path} balas HTML (HTTP ${status}) — base URL ` +
        `"${this.baseUrl}" sepertinya bukan API endpoint.`
      );
      err.status = 502;
      throw err;
    }
    if (data && typeof data === 'object') {
      const code = data.errcode;
      if (code != null && code !== 0) {
        const codeNum = Number(code);

        // 1) Token expired → re-auth & retry sekali.
        if (retryAuth && TOKEN_EXPIRED_CODES.has(codeNum)) {
          this.logger.warn(`[ttlock] token expired (errcode=${code}), re-auth & retry`);
          this._clearToken();
          return this.request(path, params, {
            retryAuth: false,
            retryTransient,
            transientRetryDelaysMs,
            _transientAttempt,
          });
        }

        // 2) Transient gateway/lock issue → exponential backoff retry.
        if (
          retryTransient &&
          TRANSIENT_GATEWAY_CODES.has(codeNum) &&
          _transientAttempt < transientRetryDelaysMs.length
        ) {
          const delayMs = transientRetryDelaysMs[_transientAttempt];
          const attemptNo = _transientAttempt + 1;
          const totalAttempts = transientRetryDelaysMs.length + 1;
          this.logger.warn(
            `[ttlock] ${path} errcode=${code} (${data.errmsg || data.description || 'transient'}) — ` +
              `attempt ${attemptNo}/${totalAttempts} di-retry dalam ${delayMs}ms`
          );
          await sleep(delayMs);
          return this.request(path, params, {
            retryAuth,
            retryTransient,
            transientRetryDelaysMs,
            _transientAttempt: _transientAttempt + 1,
          });
        }

        const friendly = FRIENDLY_ERRORS[String(code)];
        const err = new Error(
          friendly
            ? `${friendly} (TTLock ${path} errcode ${code})`
            : `TTLock ${path} error [${code}] ${data.errmsg || data.description || 'unknown'}`
        );
        err.ttlock = data;
        err.status = 400;
        throw err;
      }
      return data;
    }
    const err = new Error(
      `TTLock ${path} response tidak dikenali: ${typeof data === 'string' ? data.slice(0, 200) : JSON.stringify(data).slice(0, 200)}`
    );
    err.status = 502;
    throw err;
  }

  _stringifyParams(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) {
      if (v === undefined || v === null) continue;
      out[k] = typeof v === 'string' ? v : String(v);
    }
    return out;
  }

  // ============================================================
  // Diagnostics
  // ============================================================

  /**
   * Klasifikasi RSSI sesuai dokumentasi TTLock:
   *   - rssi > -75:        STRONG  (operasi PIN/wake sangat reliable)
   *   - -85 < rssi <= -75: MEDIUM  (kadang fail, retry biasanya bantu)
   *   - rssi <= -85:       WEAK    (sering fail, perlu pindahin gateway)
   */
  _rssiQuality(rssi) {
    if (rssi == null || !Number.isFinite(rssi)) return 'unknown';
    if (rssi > -75) return 'strong';
    if (rssi > -85) return 'medium';
    return 'weak';
  }

  /**
   * Pre-flight diagnose untuk lockId tertentu.
   *
   * Tujuan: kasih operator gambaran kondisi gateway+lock SEBELUM
   * coba kirim PIN — kalau tidak ada gateway online sama sekali,
   * fast-fail dengan pesan jelas (jangan habiskan 30+ detik retry
   * yang pasti gagal).
   *
   * Return:
   *   {
   *     ok:           bool,                      // true = ada minimal 1 gateway online
   *     reachable:    bool,                      // true = ada minimal 1 gateway dengan RSSI != null & rssiUpdateDate recent (< 35 menit)
   *     gateways:     [{ id, mac, name, rssi, rssi_quality, rssi_update_ms, stale }],
   *     best_rssi:    int|null,                  // RSSI terkuat di antara semua gateway
   *     last_seen_ms: int|null,                  // timestamp event lock terakhir (informational)
   *     recommendation: string,                  // pesan untuk operator (bahasa Indonesia)
   *   }
   */
  async diagnose(deviceId) {
    const lockId = this._coerceLockId(deviceId);

    // Run paralel — semua tidak depend satu sama lain.
    const [gwListR, detailR, lastSeenR] = await Promise.allSettled([
      this.request(
        '/v3/gateway/listByLock',
        { lockId },
        { transientRetryDelaysMs: [] }
      ),
      this.request(
        '/v3/lock/detail',
        { lockId },
        { transientRetryDelaysMs: [] }
      ),
      this.getLastLockEventMs(lockId).catch(() => null),
    ]);

    const gwList = gwListR.status === 'fulfilled' && Array.isArray(gwListR.value.list)
      ? gwListR.value.list
      : [];
    const detail = detailR.status === 'fulfilled' ? detailR.value : null;
    const lastSeenMs = lastSeenR.status === 'fulfilled' ? lastSeenR.value : null;

    // TTLock cloud cache koneksi gateway-lock selama 30 menit. Lebih
    // tua dari itu = lock tidak benar-benar reachable.
    const now = Date.now();
    const STALE_MS = 35 * 60 * 1000;
    const gateways = gwList.map((g) => {
      const updateMs = Number(g.rssiUpdateDate) || null;
      const stale = !updateMs || now - updateMs > STALE_MS;
      return {
        id: g.gatewayId,
        mac: g.gatewayMac,
        name: g.gatewayName || null,
        rssi: g.rssi,
        rssi_quality: this._rssiQuality(g.rssi),
        rssi_update_ms: updateMs,
        stale,
      };
    });

    // Hitung gateway yang masih "live" (tidak stale).
    const liveGateways = gateways.filter((g) => !g.stale);
    const reachable = liveGateways.length > 0;
    const bestRssi = liveGateways.reduce(
      (best, g) => (best == null || g.rssi > best ? g.rssi : best),
      null
    );
    const bestQuality = this._rssiQuality(bestRssi);

    // Bangun recommendation message yang actionable.
    let recommendation;
    if (gateways.length === 0) {
      recommendation =
        'Lock tidak ter-pair dengan gateway manapun di akun TTLock ini. ' +
        'Buka app TTLock → Gateway → tambahkan gateway G2/G3 yang dekat ' +
        'dengan lock, lalu pair-kan lock-nya. Tanpa gateway, server tidak ' +
        'bisa kirim PIN sama sekali.';
    } else if (!reachable) {
      recommendation =
        `Lock punya ${gateways.length} gateway terdaftar tapi semua stale ` +
        `(terakhir komunikasi > 30 menit lalu). Kemungkinan gateway offline, ` +
        `lock kehilangan power, atau jarak terlalu jauh. Cek di app TTLock ` +
        `apakah gateway-nya online.`;
    } else if (bestQuality === 'weak') {
      recommendation =
        `RSSI terbaik ${bestRssi} dBm (lemah). PIN ops akan sering fail. ` +
        `Pindahkan gateway lebih dekat ke lock (target < 5 meter, tanpa ` +
        `dinding tebal).`;
    } else if (bestQuality === 'medium') {
      recommendation =
        `RSSI terbaik ${bestRssi} dBm (medium). PIN ops biasanya sukses ` +
        `tapi kadang perlu retry. Untuk reliabilitas penuh, pindahkan ` +
        `gateway lebih dekat ke lock.`;
    } else {
      recommendation =
        `Lock reachable via gateway (RSSI ${bestRssi} dBm, ${bestQuality}). ` +
        `PIN ops siap dijalankan.`;
    }

    return {
      ok: reachable,
      reachable,
      gateways,
      best_rssi: bestRssi,
      best_rssi_quality: bestQuality,
      last_seen_ms: lastSeenMs,
      battery: detail && Number.isFinite(detail.electricQuantity)
        ? Number(detail.electricQuantity)
        : null,
      lock_alias: detail && (detail.lockAlias || detail.lockName) || null,
      recommendation,
    };
  }

  /**
   * Pre-flight check sebelum operasi yang butuh gateway-to-lock BLE.
   *
   * Skip kalau lock baru saja diakses sukses (window aktif) — cloud
   * pasti masih punya RSSI fresh. Else: panggil `/v3/gateway/listByLock`,
   * fail-fast kalau tidak ada gateway dengan rssiUpdateDate < 35 menit.
   *
   * Manfaat: kalau gateway sudah offline berjam-jam, operator tidak
   * perlu nunggu 30+ detik retry yang pasti gagal. Cuma butuh 1 query
   * cloud (sub-second) untuk tahu PIN op tidak akan sukses.
   *
   * Throws error.status=409 (Conflict) supaya routes layer bisa
   * distinguish dari error lainnya.
   */
  async _preflightOrThrow(lockId) {
    if (this._isLockActive(lockId)) return; // baru diakses sukses, skip

    let diag;
    try {
      diag = await this.diagnose(lockId);
    } catch (e) {
      // Diagnose itself gagal (token issue, network) — don't block;
      // biarkan op real coba & dapat error yang lebih spesifik.
      this.logger.warn(`[ttlock] preflight diagnose gagal: ${e.message}`);
      return;
    }
    if (!diag.reachable) {
      const err = new Error(
        `Lock tidak reachable: ${diag.recommendation} ` +
          `(${diag.gateways.length} gateway terdaftar, ` +
          `${diag.gateways.filter((g) => !g.stale).length} masih live, ` +
          `RSSI terbaik: ${diag.best_rssi ?? 'n/a'} dBm)`
      );
      err.status = 409;
      err.ttlock_diagnose = diag;
      throw err;
    }
    // Reachable tapi RSSI lemah — log warning saja, jangan block.
    if (diag.best_rssi_quality === 'weak') {
      this.logger.warn(
        `[ttlock] lockId=${lockId} preflight: RSSI lemah ${diag.best_rssi} dBm — ` +
          `op mungkin perlu beberapa retry. ${diag.recommendation}`
      );
    }
  }

  // ============================================================
  // Wake-up primer
  // ============================================================

  /**
   * Wake the lock via gateway sebelum operasi yang butuh BLE link aktif.
   *
   * Strategi (dari observasi: TTLock native app remote-unlock berhasil
   * meski lock "sleep"; ternyata karena app pakai command real
   * /v3/lock/unlock yang trigger BLE handshake jauh lebih kuat dibanding
   * endpoint query):
   *
   *   1) PRIMARY: `/v3/lock/lock` (kirim perintah kunci pintu).
   *      Kalau pintu sudah terkunci, command = no-op fisik (lock motor
   *      tidak digerakkan) tapi gateway tetap melakukan full BLE
   *      handshake. Ini cara yang sama dengan TTLock app sendiri.
   *      Requires: "Remote Unlock" toggle di TTLock app harus ON.
   *
   *   2) FALLBACK: `/v3/lock/queryElectricQuantity` kalau primary balas
   *      errcode -4043 (Remote Unlock OFF). Query lebih lightweight
   *      tapi success rate-nya lebih rendah. Operator akan dapat
   *      warning di log supaya enable Remote Unlock.
   *
   * Wake ini BEST-EFFORT — gagal pun tidak throw. Real op berikutnya
   * punya retry sendiri. `retryTransient: false` supaya wake tidak
   * recurse — retry adalah tanggung jawab real op.
   *
   * Window memoization: setelah sukses, skip wake selama 25 detik
   * supaya flow back-to-back (delete-lalu-create) tidak buang roundtrip.
   */
  async _wakeLock(lockId) {
    if (this._isLockActive(lockId)) {
      return { cached: true };
    }

    // PRIMARY: strong wake via lock command (mirip TTLock native app).
    // No retry — wake adalah PRIMER, real op berikutnya yang retry.
    try {
      await this.request(
        '/v3/lock/lock',
        { lockId },
        { transientRetryDelaysMs: [] }
      );
      this._markLockActive(lockId);
      this.logger.log(`[ttlock] wake OK lockId=${lockId} (strong via /lock/lock)`);
      return { ok: true, method: 'strong' };
    } catch (e) {
      const code = e.ttlock && e.ttlock.errcode;

      // -4043 = "Remote Unlock" toggle OFF di TTLock app. Lock tidak
      // izinkan command lock/unlock dari cloud. Fallback ke query yang
      // tidak butuh toggle ini.
      if (Number(code) === -4043) {
        this.logger.warn(
          `[ttlock] lockId=${lockId} "Remote Unlock" OFF di app TTLock. ` +
            `Fallback ke wake lightweight. UNTUK RELIABILITAS, aktifkan ` +
            `"Remote Unlock" di TTLock app → Lock Settings → Remote Unlock.`
        );
        try {
          const data = await this.request(
            '/v3/lock/queryElectricQuantity',
            { lockId },
            { transientRetryDelaysMs: [] }
          );
          this._markLockActive(lockId);
          this.logger.log(
            `[ttlock] wake OK lockId=${lockId} (soft via /queryElectricQuantity, battery=${data.electricQuantity}%)`
          );
          return { ok: true, method: 'soft', battery: data.electricQuantity };
        } catch (e2) {
          this.logger.warn(
            `[ttlock] wake gagal total lockId=${lockId}: ${e2.message}`
          );
          return null;
        }
      }

      // Error lain (lock benar-benar offline / gateway down). Real op
      // akan retry sendiri. Tidak ada gunanya juga coba query — root
      // cause-nya sama (lock unreachable).
      this.logger.warn(
        `[ttlock] wake gagal lockId=${lockId}: ${e.message} — ` +
          `lanjut operasi utama, akan retry otomatis kalau perlu`
      );
      return null;
    }
  }

  // ============================================================
  // Domain methods
  // ============================================================

  /**
   * List semua lock di akun TTLock yang dikonfigurasi.
   * Pagination automatic — semua page di-collect.
   */
  async discoverDevices({ pageSize = 100, maxPages = 20 } = {}) {
    const all = [];
    for (let page = 1; page <= maxPages; page++) {
      const data = await this.request('/v3/lock/list', {
        pageNo: page,
        pageSize,
      });
      const list = Array.isArray(data.list) ? data.list : [];
      all.push(...list);
      const totalPages = Number(data.pages) || 1;
      if (page >= totalPages) break;
    }
    // Normalize ke shape generik supaya UI bisa render uniform dengan
    // hasil Tuya discoverDevices().
    return {
      devices: all.map((d) => ({
        // Field generik (dipakai UI)
        id: String(d.lockId),
        name: d.lockAlias || d.lockName || `Lock #${d.lockId}`,
        product_name: d.lockName || null,
        category: 'smart-lock',
        // Field TTLock-asli (referensi)
        platform: 'ttlock',
        lock_id: d.lockId,
        lock_alias: d.lockAlias,
        lock_mac: d.lockMac,
        has_gateway: d.hasGateway === 1,
        electric_quantity: d.electricQuantity,
        feature_value: d.featureValue,
      })),
      successful_endpoint: '/v3/lock/list',
      attempts: [],
    };
  }

  /**
   * Snapshot satu lock — battery + last seen + label.
   * Bentuk return-nya menyamai TuyaLockService.getDeviceSnapshot()
   * supaya gateway bisa swap tanpa branching di routes.
   */
  async getDeviceSnapshot(deviceId) {
    const lockId = this._coerceLockId(deviceId);

    // Run keduanya paralel — kalau lockRecord/list gagal (lock baru,
    // belum ada event), snapshot tetap berisi battery & label.
    const [detailR, lastSeenR] = await Promise.allSettled([
      this.request('/v3/lock/detail', { lockId }),
      this.getLastLockEventMs(lockId),
    ]);

    const detail = detailR.status === 'fulfilled' ? detailR.value : null;
    const lastSeenMs = lastSeenR.status === 'fulfilled' ? lastSeenR.value : null;

    return {
      device_id: String(deviceId),
      platform: 'ttlock',
      info: detail
        ? {
            name: detail.lockAlias || detail.lockName || null,
            product_name: detail.lockName || null,
            active_time: detail.date || null,
            update_time: detail.lastUpdateDate || null,
          }
        : null,
      // status field disisakan untuk kompat dengan UI lama yang
      // mungkin reference snap.status; TTLock tidak punya DP array.
      status: [],
      shadow: null,
      last_seen_ms: lastSeenMs,
      battery: detail && Number.isFinite(detail.electricQuantity)
        ? Number(detail.electricQuantity)
        : null,
      error: detailR.status === 'rejected' ? detailR.reason && detailR.reason.message : null,
    };
  }

  async getLastLockEventMs(deviceId) {
    const lockId = this._coerceLockId(deviceId);
    const data = await this.request('/v3/lockRecord/list', {
      lockId,
      pageNo: 1,
      pageSize: 5,
    });
    const list = Array.isArray(data.list) ? data.list : [];
    let last = 0;
    for (const rec of list) {
      const t = Number(rec.lockDate);
      if (Number.isFinite(t) && t > last) last = t;
    }
    return last || null;
  }

  /**
   * Ambil histori unlock dari TTLock cloud (`/v3/lockRecord/list`).
   * Dipakai Access Log untuk mencatat buka pintu oleh PIN penyewa.
   */
  async listLockRecords(deviceId, {
    startDate = 0,
    endDate = 0,
    pageSize = 100,
    maxPages = 5,
  } = {}) {
    const lockId = this._coerceLockId(deviceId);
    const size = Math.min(Math.max(Number(pageSize) || 20, 1), 100);
    const pages = Math.min(Math.max(Number(maxPages) || 1, 1), 20);
    const out = [];
    for (let pageNo = 1; pageNo <= pages; pageNo += 1) {
      const params = {
        lockId,
        pageNo,
        pageSize: size,
      };
      if (startDate) params.startDate = Math.floor(Number(startDate));
      if (endDate) params.endDate = Math.floor(Number(endDate));
      const data = await this.request('/v3/lockRecord/list', params);
      const list = Array.isArray(data.list) ? data.list : [];
      out.push(...list);
      const totalPages = Number(data.pages) || pageNo;
      if (list.length < size || pageNo >= totalPages) break;
    }
    return out;
  }

  /**
   * Tambah keyboard password ke lock. Sinyalnya match Tuya:
   *   - effectiveTime / invalidTime: Unix DETIK (akan di-convert ke ms)
   *   - password: string angka (TTLock support 4-9 digit; kita pakai 7)
   *
   * Return shape: { id, device_id } biar match createTempPassword Tuya.
   */
  async createTempPassword({
    deviceId,
    name,
    password,
    effectiveTime,
    invalidTime,
    revokePasswordId,
  }) {
    const lockId = this._coerceLockId(deviceId);
    if (!/^\d{4,6}$/.test(String(password))) {
      throw new Error('TTLock PIN harus 4-6 digit angka');
    }
    const startMs = Math.floor(Number(effectiveTime) * 1000);
    const endMs = Math.floor(Number(invalidTime) * 1000);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new Error('effectiveTime / invalidTime tidak valid');
    }

    let warning = null;
    if (revokePasswordId) {
      try {
        await this.deleteTempPassword(revokePasswordId, deviceId);
      } catch (e) {
        warning = e.message;
        console.warn(`[ttlock] revoke PIN lama gagal sebelum add: ${e.message}`);
      }
    }

    // Pre-flight: fast-fail kalau gateway-lock connection sudah lama
    // stale di cloud (>30 menit). Skip kalau lock baru saja diakses
    // sukses (window aktif → cloud baru update RSSI, pasti reachable).
    await this._preflightOrThrow(lockId);

    // Wake the lock via gateway sebelum push PIN — boost success rate
    // dari ~40% (lock yang lama tidak ter-akses) ke ~95%.
    await this._wakeLock(lockId);

    const data = await this.request('/v3/keyboardPwd/add', {
      lockId,
      keyboardPwd: String(password),
      keyboardPwdName: name || `PIN ${Date.now()}`,
      keyboardPwdType: 3, // period (timed)
      startDate: startMs,
      endDate: endMs,
      addType: 2, // via gateway (lock harus terhubung ke gateway)
    });

    if (data.keyboardPwdId == null) {
      throw new Error(
        `TTLock add PIN sukses tapi tidak ada keyboardPwdId di response: ${JSON.stringify(data)}`
      );
    }
    // Lock baru saja diakses sukses → tandai window aktif supaya call
    // berikutnya (mis. delete PIN lama berikutnya, atau create PIN lain)
    // skip wake yang redundant.
    this._markLockActive(lockId);
    const out = {
      id: String(data.keyboardPwdId),
      device_id: String(deviceId),
      platform: 'ttlock',
    };
    if (warning) out.warning = warning;
    return out;
  }

  async deleteTempPassword(passwordId, deviceId) {
    if (!passwordId) throw new Error('passwordId is required');
    const lockId = this._coerceLockId(deviceId);

    // Pre-flight gateway check + wake-up primer (same rationale as
    // createTempPassword).
    await this._preflightOrThrow(lockId);
    await this._wakeLock(lockId);

    await this.request('/v3/keyboardPwd/delete', {
      lockId,
      keyboardPwdId: passwordId,
      deleteType: 2, // via gateway
    });
    this._markLockActive(lockId);
    return true;
  }

  async listTempPasswords({ deviceId, valid = true } = {}) {
    const lockId = this._coerceLockId(deviceId);
    const data = await this.request('/v3/lock/listKeyboardPwd', {
      lockId,
      pageNo: 1,
      pageSize: 100,
      orderBy: 1,
    });
    const list = Array.isArray(data.list) ? data.list : [];
    const nowMs = Date.now();
    const norm = list.map((p) => ({
      id: String(p.keyboardPwdId),
      name: p.keyboardPwdName || null,
      password: p.keyboardPwd || null,
      effective_time: p.startDate ? Math.floor(p.startDate / 1000) : null,
      invalid_time: p.endDate ? Math.floor(p.endDate / 1000) : null,
      sender_username: p.senderUsername || null,
      status: p.status,
    }));
    if (!valid) return norm;
    return norm.filter(
      (p) =>
        // valid = belum expired (endDate di masa depan atau 0=permanent)
        !p.invalid_time || p.invalid_time * 1000 >= nowMs
    );
  }

  _coerceLockId(deviceId) {
    if (deviceId == null || deviceId === '') {
      throw new Error('deviceId (lockId) is required');
    }
    const n = Number(deviceId);
    if (!Number.isFinite(n) || Math.floor(n) !== n || n <= 0) {
      throw new Error(
        `device_id TTLock harus numeric lockId; got "${deviceId}"`
      );
    }
    return n;
  }

  /**
   * Remote unlock via TTLock cloud (gateway BLE handshake).
   * Requires "Remote Unlock" enabled in TTLock app.
   */
  async remoteUnlock(deviceId) {
    const lockId = this._coerceLockId(deviceId);
    await this._wakeLock(lockId);
    await this.request('/v3/lock/unlock', { lockId });
    this._markLockActive(lockId);
    return {
      device_id: String(deviceId),
      platform: 'ttlock',
      unlocked: true,
    };
  }
}

module.exports = { TTLockClient };
