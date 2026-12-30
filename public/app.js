'use strict';

// =====================================================================
// LUCKEY · Smart Property Management — frontend SPA
// Hash router, vanilla DOM. Pages live under `pages`; each has a
// `render(host)` and an optional `actions()` that returns DOM nodes to
// hoist into the topbar.
// =====================================================================

// ---------- DOM shortcuts ----------
const $  = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));

/** Session user from /api/me — platform vs property workspace. */
let currentUser = {
  scope: 'platform',
  role: 'platform',
  property_role: null,
  username: null,
  operator_name: null,
  nav: null,
};

function isPlatformAdmin() {
  return currentUser.scope === 'platform' || currentUser.role === 'platform';
}

/** Operator/resepsionis tidak boleh lihat angka PIN — hanya owner & platform. */
function canViewRentalPin() {
  if (isPlatformAdmin()) return true;
  return currentUser.property_role === 'owner';
}

/** Superadmin, owner, dan operator. Resepsionis hanya melihat status. */
function canToggleRoomBookable() {
  if (isPlatformAdmin()) return true;
  return currentUser.property_role === 'owner' || currentUser.property_role === 'operator';
}

function isRoomBookable(room) {
  return !room || Number(room.bookable) !== 0;
}

function rentalHasPin(r) {
  return Boolean(r && (r.pin || r.has_pin));
}

function canSeeRoute(route) {
  if (route === 'luckey-accounts' || route === 'settings') return isPlatformAdmin();
  if (isPlatformAdmin()) return true;
  if (Array.isArray(currentUser.nav)) {
    return currentUser.nav.includes(route) && route !== 'settings';
  }
  return route !== 'settings';
}

function el(tag, props = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'html') e.innerHTML = v;
    else if (k === 'style') Object.assign(e.style, v);
    else if (k.startsWith('on') && typeof v === 'function') {
      e.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === 'dataset') {
      Object.assign(e.dataset, v);
    } else if (k in e && typeof v !== 'object') {
      try { e[k] = v; } catch { e.setAttribute(k, v); }
    } else {
      e.setAttribute(k, v);
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const c of list) {
    if (c == null || c === false) continue;
    if (typeof c === 'string' || typeof c === 'number') {
      e.appendChild(document.createTextNode(String(c)));
    } else {
      e.appendChild(c);
    }
  }
  return e;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;',
  }[c]));
}

// ---------- API helper ----------
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let body = opts.body;
  if (body && typeof body === 'object' && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, { ...opts, headers, body, credentials: 'same-origin' });
  } catch (e) {
    if (e && (e.name === 'AbortError' || opts.signal?.aborted)) {
      const err = new Error('AbortError');
      err.name = 'AbortError';
      throw err;
    }
    throw e;
  }
  if (res.status === 401) {
    const login =
      location.pathname.startsWith('/superadmin')
        ? '/superadmin/login'
        : '/login.html';
    window.location.replace(login);
    throw new Error('Sesi login berakhir.');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    const msg = json.error || `HTTP ${res.status}`;
    const tuya = json.tuya ? ` (Tuya ${json.tuya.code})` : '';
    const err = new Error(msg + tuya);
    err.tuya = json.tuya;
    err.attempts = json.attempts;
    err.reset_failed = json.reset_failed;
    throw err;
  }
  return json.data;
}

// ---------- Toast ----------
let toastTimer;
function toast(msg, kind = 'good') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast ${kind === 'bad' ? 'bad' : kind === 'warn' ? 'warn' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4000);
}

// ---------- Modal ----------
function openModal({ title, body, footer, size = 'md', onClose }) {
  const root = $('#modal-root');
  root.hidden = false;
  const close = () => {
    root.hidden = true;
    root.innerHTML = '';
    if (typeof onClose === 'function') onClose();
  };
  const modal = el('div', { class: `modal${size === 'lg' ? ' lg' : ''}` }, [
    el('div', { class: 'modal-head' }, [
      el('div', { class: 'modal-title' }, title),
      el('button', { class: 'modal-close', onclick: close, type: 'button' }, [
        Object.assign(document.createElement('span'), { innerHTML: '✕' }),
      ]),
    ]),
    el('div', { class: 'modal-body' }, body || []),
    footer ? el('div', { class: 'modal-foot' }, footer) : null,
  ].filter(Boolean));
  root.innerHTML = '';
  root.appendChild(modal);
  root.onclick = (ev) => {
    if (ev.target === root) close();
  };
  document.addEventListener('keydown', escClose, { once: true });
  function escClose(ev) {
    if (ev.key === 'Escape') close();
    else document.addEventListener('keydown', escClose, { once: true });
  }
  return { close, modal };
}

function confirmDialog({
  title,
  message,
  danger = false,
  okLabel = 'OK',
  cancelLabel = 'Batal',
}) {
  return new Promise((resolve) => {
    // Render message with line breaks preserved — error messages from
    // the server may contain "\n" that we want to display as real
    // newlines (e.g. revoke-pin failure with retry instructions).
    const body = el('div', { style: { whiteSpace: 'pre-wrap' } }, message);
    const { close } = openModal({
      title,
      body,
      footer: [
        el('button', { class: 'btn btn-ghost', type: 'button',
          onclick: () => { close(); resolve(false); } }, cancelLabel),
        el('button',
          { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, type: 'button',
            onclick: () => { close(); resolve(true); } },
          okLabel),
      ],
    });
  });
}

// ---------- Format helpers ----------
function fmtDate(unixSec, withTime = true) {
  if (!unixSec) return '—';
  const d = new Date(Number(unixSec) * 1000);
  const opts = { day: '2-digit', month: 'short', year: 'numeric' };
  if (withTime) Object.assign(opts, { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleString('id-ID', opts);
}
function fmtDateDmy(unixSec) {
  if (!unixSec) return '—';
  const d = new Date(Number(unixSec) * 1000);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}
function fmtBillingPeriod(startAt, endAtExclusive) {
  if (!startAt || !endAtExclusive) return '—';
  const endInclusive = endAtExclusive - 86400;
  return `${fmtDateDmy(startAt)} - ${fmtDateDmy(endInclusive)}`;
}
function fmtRelative(ms) {
  if (!ms) return null;
  const diff = Date.now() - Number(ms);
  if (diff < 0) return 'baru saja';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s} detik lalu`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} menit lalu`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} jam lalu`;
  const d = Math.floor(h / 24);
  return `${d} hari lalu`;
}

/** Lock/unlock event — reject garbage timestamps (e.g. gateway uptime ms). */
function isValidLockEventMs(ms) {
  return Number.isFinite(ms) && ms >= 1577836800000 && ms <= Date.now() + 86_400_000;
}
function fmtLockEvent(ms) {
  if (!isValidLockEventMs(ms)) return 'belum ada event';
  return fmtRelative(ms);
}
// RTC lock dilaporkan sebagai "YYYYMMDDHHmmss" waktu dinding WIB.
function fmtLockClock(raw) {
  const s = String(raw || '');
  if (!/^\d{12,14}$/.test(s)) return null;
  return `${s.slice(6, 8)}/${s.slice(4, 6)}/${s.slice(0, 4)} ${s.slice(8, 10)}:${s.slice(10, 12)}`;
}
function unixToInputDatetime(unixSec) {
  const d = new Date(Number(unixSec) * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function inputDatetimeToUnix(v) {
  if (!v) return null;
  return Math.floor(new Date(v).getTime() / 1000);
}
/** "YYYY-MM-DD" → unix detik pada awal/akhir hari waktu lokal. */
function dateInputToUnix(v, edge = 'start') {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const [y, m, d] = v.split('-').map(Number);
  const dt = edge === 'end'
    ? new Date(y, m - 1, d, 23, 59, 59)
    : new Date(y, m - 1, d, 0, 0, 0);
  const sec = Math.floor(dt.getTime() / 1000);
  return Number.isFinite(sec) ? sec : null;
}
/** Tambah 1 bulan kalender (sama seperti periode billing). */
function addOneRentalMonth(date) {
  const d = new Date(date.getTime());
  d.setMonth(d.getMonth() + 1);
  return d;
}

/** Akhir sewa: +N bulan (masing-masing +1 bulan berantai) lalu −1 hari. */
function rentalPeriodEnd(start, { days, months, years } = {}) {
  if (days != null) {
    const end = new Date(start.getTime());
    end.setDate(end.getDate() + days);
    return end;
  }
  let n = Number(months) || 0;
  if (years) n = Number(years) * 12;
  let end = new Date(start.getTime());
  for (let i = 0; i < n; i++) {
    end = addOneRentalMonth(end);
  }
  end.setDate(end.getDate() - 1);
  return end;
}
function periodToBillingScheme(period) {
  if (period.days != null) return 'daily';
  if (period.months === 12) return 'yearly';
  return 'monthly';
}
function platformLabel(platform) {
  switch ((platform || 'tuya').toLowerCase()) {
    case 'tuya': return 'Tuya';
    case 'ttlock': return 'TTLock';
    case 'ttlock-ble-mqtt': return 'Simplo Bridge';
    default: return platform || '?';
  }
}
function platformShortBadge(platform) {
  const p = (platform || 'tuya').toLowerCase();
  const cls = p === 'ttlock-ble-mqtt' ? 'simplo'
    : p === 'ttlock' ? 'ttlock'
    : 'tuya';
  return el('span', { class: `badge badge-platform badge-platform-${cls}` },
    platformLabel(platform));
}
function fmtRupiah(n) {
  if (n == null || n === '' || !Number.isFinite(Number(n))) return '—';
  const num = Math.round(Number(n));
  return 'Rp ' + num.toLocaleString('id-ID');
}

// Format a digit-only string with Indonesian thousand separators
// (dot). Empty input returns ''. Non-digits are stripped first.
function formatThousandsId(raw) {
  const digits = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (!digits) return '';
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// Strip thousands separators (dots) and any other non-digit characters,
// returning a Number (or NaN for empty input).
function parseRupiahInput(s) {
  if (s == null) return NaN;
  const digits = String(s).replace(/\D/g, '');
  if (!digits) return NaN;
  return Number(digits);
}

/**
 * Build a money input field with an "Rp" prefix and live thousands
 * formatting. Returns the wrapper element. Read the value with
 * `parseRupiahInput(input.value)` or via FormData on the underlying
 * <input name=...>. The wrapper exposes `.input` for direct access.
 */
function moneyInput({ name, value, placeholder, required, min }) {
  const input = el('input', {
    name,
    type: 'text',
    inputmode: 'numeric',
    autocomplete: 'off',
    placeholder: placeholder || '0',
    required: required ? 'required' : null,
    value: value != null && value !== '' ? formatThousandsId(value) : '',
  });
  input.dataset.minValue = min != null ? String(min) : '';
  input.addEventListener('input', () => {
    // Preserve cursor position relative to digit count, so typing in
    // the middle of "1.500.000" doesn't make the caret jump weirdly.
    const before = input.value;
    const selStart = input.selectionStart || before.length;
    const digitsBeforeCaret = before.slice(0, selStart).replace(/\D/g, '').length;
    const formatted = formatThousandsId(before);
    input.value = formatted;
    let pos = 0, seen = 0;
    while (pos < formatted.length && seen < digitsBeforeCaret) {
      if (/\d/.test(formatted[pos])) seen++;
      pos++;
    }
    try { input.setSelectionRange(pos, pos); } catch {}
  });
  // Block characters that don't belong; allow control keys & nav.
  input.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const allowed = ['Backspace','Delete','Tab','ArrowLeft','ArrowRight','Home','End','Enter'];
    if (allowed.includes(ev.key)) return;
    if (!/^\d$/.test(ev.key)) ev.preventDefault();
  });
  const wrap = el('div', { class: 'input-money' }, [
    el('span', { class: 'input-money-prefix' }, 'Rp'),
    input,
  ]);
  wrap.input = input;
  return wrap;
}

function initials(name) {
  return String(name || '?')
    .split(/\s+/).filter(Boolean).slice(0, 2)
    .map((w) => w[0].toUpperCase()).join('') || '?';
}
function copyText(s) {
  try { navigator.clipboard.writeText(s); toast('Tersalin ke clipboard'); }
  catch { toast('Gagal menyalin', 'bad'); }
}

// =====================================================================
// Page: Dashboard
// =====================================================================
const dashboard = {
  title: 'Dashboard',
  actions() {
    return [el('button', { class: 'btn btn-ghost', onclick: () => this.render(this._host) }, 'Refresh')];
  },
  async render(host) {
    this._host = host;
    host.innerHTML = '<div class="page-loading">Memuat dashboard…</div>';
    try {
      const data = await api('/api/dashboard');
      const c = data.counts;
      const recent = data.recent_rentals || [];
      const expiring = data.expiring_soon || [];

      host.innerHTML = '';
      const stats = el('div', { class: 'stats' }, [
        statCard('Properti', c.properties, null, 'stat-emerald'),
        statCard('Kamar', c.rooms),
        statCard('Smartlock', c.smartlocks),
        statCard('Penyewa', c.tenants),
        statCard('Sewa Aktif', c.rentals_active, null, 'stat-emerald'),
        statCard('Mendekati Berakhir', c.rentals_expiring_soon, '≤ 7 hari', 'stat-gold'),
      ]);
      host.appendChild(stats);

      const grid = el('div', { class: 'dashboard-grid' }, [
        rentalListCard('Sewa terbaru', recent, true),
        rentalListCard('Sewa berakhir <= 7 hari', expiring, false),
      ]);
      host.appendChild(grid);
    } catch (e) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
};

function statCard(label, value, sub, mod) {
  const sublabel = typeof sub === 'string' ? sub : null;
  return el('div', { class: 'stat' }, [
    el('div', { class: 'stat-label' }, label),
    el('div', { class: `stat-value ${mod || ''}` }, String(value ?? '—')),
    sublabel ? el('div', { class: 'stat-sub' }, sublabel) : null,
  ]);
}

function rentalListCard(title, rentals, withCreateBtn) {
  const head = el('div', { class: 'card-head' }, [
    el('div', {}, [el('h3', { class: 'card-title' }, title)]),
    withCreateBtn
      ? el('a', { class: 'btn btn-sm', href: '#/rentals' }, 'Lihat semua')
      : null,
  ]);

  const body = el('div', { class: 'card-body' }, [
    rentals.length === 0
      ? el('div', { class: 'empty' }, 'Belum ada data.')
      : el('div', { class: 'list' },
          rentals.map((r) => rentalRowCompact(r))),
  ]);
  return el('div', { class: 'card' }, [head, body]);
}

function rentalRowCompact(r) {
  return el('div', { class: 'row' }, [
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        el('span', {}, r.tenant_name),
        rentalStatusBadge(r),
      ]),
      el('div', { class: 'row-sub' }, [
        el('span', {}, `${r.property_name} · Kamar ${r.room_number}`),
        el('span', {}, `${fmtDate(r.start_at, false)} → ${fmtDate(r.end_at, false)}`),
        rentalHasPin(r) && canViewRentalPin()
          ? el('span', {}, [el('span', { class: 'pin-chip', onclick: () => copyText(r.pin) }, r.pin)])
          : rentalHasPin(r)
            ? el('span', { class: 'badge badge-mute' }, 'PIN aktif')
            : null,
      ]),
    ]),
  ]);
}

// =====================================================================
// Page: Properties (lokasi properti + nomor kamar)
// =====================================================================
const properties = {
  title: 'Properti & Kamar',
  actions() {
    if (!isPlatformAdmin()) return [];
    return [
      el('button', { class: 'btn btn-primary',
        onclick: () => openPropertyForm(null, () => this.render(this._host)) },
        '+ Properti baru'),
    ];
  },
  async render(host) {
    this._host = host;
    host.innerHTML = '<div class="page-loading">Memuat…</div>';
    try {
      const list = await api('/api/properties');
      host.innerHTML = '';
      if (list.length === 0) {
        host.appendChild(el('div', { class: 'card' }, [
          el('div', { class: 'empty' },
            isPlatformAdmin()
              ? 'Belum ada properti. Klik "+ Properti baru" di kanan atas untuk menambah.'
              : 'Belum ada properti di workspace ini. Hubungi admin Luckey untuk menambahkan.'),
        ]));
        return;
      }
      for (const p of list) {
        host.appendChild(propertyCard(p, () => this.render(host)));
      }
    } catch (e) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
};

function propertyCard(p, refresh) {
  const card = el('div', { class: 'card' }, [
    el('div', { class: 'card-head property-card-head' }, [
      el('div', { class: 'property-card-info' }, [
        el('h3', { class: 'card-title' }, [
          p.name,
          el('span', { class: 'badge badge-mute', style:{marginLeft:'10px'} }, `${p.room_count} kamar`),
        ]),
        p.address ? el('div', { class: 'card-subtitle' }, p.address) : null,
      ]),
      el('div', { class: 'card-actions' }, [
        el('button', { class: 'btn btn-sm btn-primary',
          onclick: () => openRoomForm(p, null, refresh) }, '+ Kamar'),
        el('button', { class: 'btn btn-sm btn-ghost', id: `gate-btn-${p.id}`,
          onclick: () => openGateReaderForm(p, refresh) }, '+ Reader Gerbang'),
        el('button', { class: 'btn btn-sm btn-ghost',
          onclick: () => openPropertyForm(p, refresh) }, 'Edit'),
        isPlatformAdmin()
          ? el('button', { class: 'btn btn-sm btn-danger',
              onclick: () => deleteProperty(p, refresh) }, 'Hapus')
          : null,
      ]),
    ]),
    el('div', { class: 'card-body' }, [
      el('div', { id: `gate-section-${p.id}` }, [
        el('div', { class: 'empty' }, 'Memuat reader gerbang…'),
      ]),
      el('div', { class: 'list', id: `rooms-${p.id}` }, [
        el('div', { class: 'empty' }, 'Memuat kamar…'),
      ]),
    ]),
  ]);
  loadPropertyGateSection(p, card, refresh);
  // load rooms async
  api(`/api/rooms?property_id=${p.id}`).then((rooms) => {
    const root = card.querySelector(`#rooms-${p.id}`);
    root.innerHTML = '';
    if (rooms.length === 0) {
      root.appendChild(el('div', { class: 'empty' }, 'Belum ada kamar di properti ini.'));
      return;
    }
    for (const r of rooms) root.appendChild(roomRow(r, p, refresh));
  }).catch((e) => {
    const root = card.querySelector(`#rooms-${p.id}`);
    root.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
  });
  return card;
}

async function loadPropertyGateSection(p, card, refresh) {
  const root = card.querySelector(`#gate-section-${p.id}`);
  const btn = card.querySelector(`#gate-btn-${p.id}`);
  if (!root) return;
  try {
    const data = await api(`/api/properties/${p.id}/gate-reader`);
    root.innerHTML = '';
    if (!data.enabled || !data.gate_reader) {
      if (btn) btn.textContent = '+ Reader Gerbang';
      root.appendChild(el('div', { class: 'hint', style: { marginBottom: '12px' } },
        'Reader gerbang belum diaktifkan. PIN aktif dari setiap kamar dapat disalin ke satu smartlock gerbang.'));
      return;
    }
    const g = data.gate_reader;
    if (btn) btn.textContent = 'Reader Gerbang';
    const activePins = data.active_rental_pins || 0;
    const pending = data.pending_sync || 0;
    root.appendChild(el('div', { class: 'row', style: { marginBottom: '12px', padding: '10px 12px', background: 'var(--surface-2)', borderRadius: '8px' } }, [
      el('div', { class: 'row-info' }, [
        el('div', { class: 'row-title' }, [
          el('span', {}, 'Reader Gerbang'),
          el('span', { class: 'badge badge-good' }, [el('span', { class: 'dot' }), 'aktif']),
          platformShortBadge(g.platform || 'tuya'),
        ]),
        el('div', { class: 'row-sub' }, [
          el('span', {}, [
            'Device: ', el('span', { class: 'mono' }, g.device_id),
          ]),
          g.device_name ? el('span', {}, g.device_name) : null,
          el('span', {}, `${activePins} PIN aktif di database`),
          pending > 0
            ? el('span', { style: { color: 'var(--warn)' } }, `${pending} belum di memori lock — klik Sinkron PIN`)
            : null,
        ]),
      ]),
      el('div', { class: 'row-actions' }, [
        el('button', { class: 'btn btn-sm btn-ghost',
          onclick: () => openGateReaderForm(p, refresh) }, 'Ubah'),
        el('button', { class: 'btn btn-sm btn-ghost',
          onclick: () => openGatePinsCheck(p, card, refresh) }, 'Cek PIN'),
        el('button', { class: 'btn btn-sm btn-ghost',
          onclick: async () => {
            try {
              toast('Rekonsiliasi PIN gerbang dengan database…', 'warn');
              const res = await api(`/api/properties/${p.id}/gate-reader/sync`, { method: 'POST', body: {} });
              const added = res.added_count || 0;
              const orphans = res.orphans_removed_count || 0;
              const unchanged = res.unchanged_count || res.skipped || 0;
              const failed = res.failed || [];
              if (res.lock_read_error) {
                toast(`Sinkron gagal: ${res.lock_read_error}`, 'bad');
              } else if (failed.length > 0) {
                const detail = failed
                  .map((f) => `kamar rental #${f.rental_id}: ${f.error}`)
                  .join('; ');
                toast(`Sinkron sebagian gagal (${failed.length}): ${detail}`, 'bad');
              } else {
                toast(
                  `Sinkron selesai: ${added} ditulis ke lock, ${orphans} orphan dihapus, ${unchanged} sudah di lock`,
                  'good'
                );
              }
              loadPropertyGateSection(p, card, refresh);
            } catch (e) { toast(e.message, 'bad'); }
          } }, 'Sinkron PIN'),
        el('button', { class: 'btn btn-sm btn-danger',
          onclick: () => disableGateReader(p, refresh) }, 'Nonaktifkan'),
      ]),
    ]));
    root.appendChild(el('div', {
      class: 'hint', style: { marginBottom: '12px' },
    }, 'Daftar PIN di memori lock fisik — lihat lewat tombol Cek PIN.'));
  } catch (e) {
    root.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
  }
}

async function openGatePinsCheck(property, card, refresh) {
  const bodyHost = el('div', {});
  const { close } = openModal({
    title: 'PIN di Reader Gerbang',
    body: bodyHost,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Tutup'),
      el('button', {
        class: 'btn btn-primary', type: 'button', id: 'gate-pins-refresh-btn',
        onclick: () => refreshFromLock(),
      }, 'Refresh dari lock'),
    ],
  });

  function pinValidityRow(pin) {
    if (!pin.effective_time && !pin.invalid_time) return '—';
    const from = pin.effective_time ? fmtDate(pin.effective_time, false) : '—';
    const to = pin.invalid_time ? fmtDate(pin.invalid_time, false) : '—';
    return `${from} → ${to}`;
  }

  function render(data) {
    bodyHost.innerHTML = '';
    if (data.lock_read_error) {
      bodyHost.appendChild(el('div', {
        class: 'hint', style: { color: 'var(--bad)', marginBottom: '10px' },
      }, `Gagal baca memori lock: ${data.lock_read_error}. Sentuh keypad gerbang lalu refresh.`));
    }
    const missing = data.missing_on_lock_count || 0;
    bodyHost.appendChild(el('div', { class: 'hint', style: { marginBottom: '12px' } }, [
      'Hanya PIN yang benar-benar tersimpan di memori lock gerbang.',
      ' · Device ',
      el('span', { class: 'mono' }, data.device_id || '—'),
      ' · ',
      platformLabel(data.platform || 'tuya'),
      ` · ${data.on_lock_count || 0} PIN di lock`,
      missing > 0
        ? el('span', { style: { color: 'var(--warn)' } }, ` · ${missing} di DB belum masuk lock — gunakan Sinkron PIN`)
        : null,
    ]));

    const pins = data.pins || [];
    if (pins.length === 0) {
      bodyHost.appendChild(el('div', { class: 'empty' },
        data.lock_read_error
          ? 'Tidak bisa membaca memori lock.'
          : missing > 0
            ? 'Belum ada PIN di memori lock. Klik Sinkron PIN di halaman properti.'
            : 'Tidak ada PIN tamu di memori lock gerbang.'));
      return;
    }

    const list = el('div', { class: 'list' });
    for (const pin of pins) {
      const roomLabel = pin.room_number
        ? `Kamar ${pin.room_number} · ${pin.tenant_name || '—'}`
        : pin.orphan
          ? 'Tidak cocok data server (PIN sisa di lock)'
          : '—';
      const statusBadge = pin.orphan
        ? el('span', { class: 'badge badge-warn', style: { marginLeft: '8px' } }, 'orphan')
        : el('span', { class: 'badge badge-good', style: { marginLeft: '8px' } }, 'di lock');
      list.appendChild(el('div', { class: 'row' }, [
        el('div', { class: 'row-info' }, [
          el('div', { class: 'row-title' }, [
            pin.password
              ? el('span', {
                class: 'pin-chip',
                onclick: () => copyText(pin.password),
              }, pin.password)
              : el('span', {}, '—'),
            statusBadge,
          ]),
          el('div', { class: 'row-sub' }, [
            el('span', {}, roomLabel),
            pin.pin_type ? el('span', {}, pin.pin_type) : null,
            el('span', {}, pinValidityRow(pin)),
          ]),
        ]),
        el('div', { class: 'row-actions' }, [
          el('button', {
            class: 'btn btn-sm btn-danger',
            onclick: async () => {
              const ok = await confirmDialog({
                title: 'Hapus PIN dari reader gerbang?',
                body: `PIN ${pin.password} akan dihapus dari lock fisik dan dicabut dari data sync server.`,
                confirmLabel: 'Hapus',
                danger: true,
              });
              if (!ok) return;
              try {
                await api(`/api/properties/${property.id}/gate-reader/pins`, {
                  method: 'DELETE',
                  body: { pin: pin.password },
                });
                toast(`PIN ${pin.password} dihapus dari reader gerbang`);
                await refreshFromLock();
                loadPropertyGateSection(property, card, refresh);
              } catch (e) { toast(e.message, 'bad'); }
            },
          }, 'Hapus'),
        ]),
      ]));
    }
    bodyHost.appendChild(list);
  }

  async function refreshFromLock() {
    const btn = document.getElementById('gate-pins-refresh-btn');
    if (btn) btn.disabled = true;
    bodyHost.innerHTML = '<div class="page-loading">Membaca PIN dari lock… (sentuh keypad jika perlu)</div>';
    try {
      const data = await api(`/api/properties/${property.id}/gate-reader/pins?refresh=1`);
      render(data);
    } catch (e) {
      toast(e.message, 'bad');
      bodyHost.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  await refreshFromLock();
}

async function openGateReaderForm(property, refresh) {
  const body = el('div', {}, [
    el('div', { class: 'page-loading' }, 'Memuat…'),
  ]);
  const { close } = openModal({
    title: 'Reader Gerbang',
    body,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button', id: 'gate-save-btn' }, 'Simpan'),
    ],
  });
  try {
    const [gateData, locks] = await Promise.all([
      api(`/api/properties/${property.id}/gate-reader`),
      api('/api/smartlocks'),
    ]);
    const currentId = gateData.gate_reader && gateData.gate_reader.device_id;
    const candidates = locks.filter((l) => !l.room_id || l.device_id === currentId);
    body.innerHTML = '';
    const form = el('form', { class: 'form' }, [
      el('div', { class: 'hint' }, [
        'Pilih satu smartlock sebagai reader gerbang untuk properti ',
        el('strong', {}, property.name),
        '. Setiap kamar yang PIN-nya aktif akan menambah PIN di reader ini tanpa menimpa PIN kamar lain.',
      ]),
      el('label', {}, [
        'Smartlock Reader Gerbang',
        el('select', { name: 'device_id', required: true }, [
          el('option', { value: '' }, '— Pilih device —'),
          ...candidates.map((l) =>
            el('option', {
              value: l.device_id,
              selected: l.device_id === currentId ? 'selected' : null,
            }, `${lockDisplayName(l)} · ${l.device_id} (${platformLabel(l.platform || 'tuya')})`)),
        ]),
      ]),
      gateData.enabled && gateData.gate_reader
        ? el('div', { class: 'hint' }, [
            'Saat ini: ',
            el('span', { class: 'mono' }, gateData.gate_reader.device_id),
            gateData.active_rental_pins > 0
              ? ` · ${gateData.active_rental_pins} PIN kamar aktif akan disinkronkan`
              : '',
          ])
        : null,
    ]);
    body.appendChild(form);
    const saveBtn = document.getElementById('gate-save-btn');
    if (saveBtn) {
      saveBtn.onclick = async () => {
        const fd = new FormData(form);
        const deviceId = (fd.get('device_id') || '').trim();
        if (!deviceId) return toast('Pilih smartlock reader gerbang', 'bad');
        try {
          saveBtn.disabled = true;
          toast('Menyimpan & menyinkronkan PIN…', 'warn');
          await api(`/api/properties/${property.id}/gate-reader`, {
            method: 'PUT',
            body: { device_id: deviceId },
          });
          toast('Reader gerbang diaktifkan');
          close();
          refresh();
        } catch (e) {
          toast(e.message, 'bad');
        } finally {
          saveBtn.disabled = false;
        }
      };
    }
  } catch (e) {
    body.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
  }
}

async function disableGateReader(property, refresh) {
  const ok = await confirmDialog({
    title: 'Nonaktifkan reader gerbang?',
    message:
      'Semua PIN kamar yang tersimpan di reader gerbang akan dicabut dari device. ' +
      'PIN di lock kamar masing-masing tidak terpengaruh.',
    danger: true,
    okLabel: 'Nonaktifkan',
  });
  if (!ok) return;
  try {
    await api(`/api/properties/${property.id}/gate-reader`, {
      method: 'PUT',
      body: { device_id: null },
    });
    toast('Reader gerbang dinonaktifkan');
    refresh();
  } catch (e) { toast(e.message, 'bad'); }
}

const ROOM_TYPE_OPTIONS = [
  { value: 'standard', label: 'Standar Room' },
  { value: 'superior', label: 'Superior Room' },
  { value: 'deluxe', label: 'Deluxe Room' },
  { value: 'single', label: 'Single Room' },
  { value: 'family', label: 'Family Room' },
];

function roomTypeOptionLabel(type) {
  const key = String(type || '').trim().toLowerCase();
  const found = ROOM_TYPE_OPTIONS.find((opt) => opt.value === key);
  return found ? found.label : (key || '');
}

function roomRow(r, p, refresh) {
  const priceParts = [];
  if (r.price_daily != null)
    priceParts.push(el('span', {}, [el('strong', {}, 'Harian: '), fmtRupiah(r.price_daily)]));
  if (r.discount_percent)
    priceParts.push(el('span', {}, [el('strong', {}, 'Diskon: '), `${r.discount_percent}%`]));
  const typeLabel = roomTypeOptionLabel(r.room_type);

  return el('div', { class: 'row' }, [
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        el('span', {}, `Kamar ${r.number}`),
        typeLabel
          ? el('span', { class: 'badge badge-info' }, typeLabel)
          : el('span', { class: 'badge badge-warn' }, 'tanpa tipe'),
        r.name ? el('span', { class: 'badge badge-mute' }, r.name) : null,
        r.lock_device_id
          ? el('span', { class: 'badge badge-good' }, [el('span',{class:'dot'}), 'lock terpasang'])
          : el('span', { class: 'badge badge-mute' }, 'tanpa lock'),
        r.active_rental_id
          ? el('span', { class: 'badge badge-info' }, 'tersewa')
          : el('span', { class: 'badge badge-mute' }, 'kosong'),
      ]),
      el('div', { class: 'row-sub' }, [
        r.lock_device_id ? el('span', {}, [
          'lock: ', el('span', { class: 'mono' }, r.lock_device_id),
        ]) : null,
        ...priceParts,
        priceParts.length === 0
          ? el('span', { style: { color: 'var(--text-mute)' } }, 'harga belum diset')
          : null,
        r.notes ? el('span', {}, r.notes) : null,
      ]),
    ]),
    el('div', { class: 'row-actions' }, [
      el('button', { class: 'btn btn-sm btn-ghost',
        onclick: () => openRoomForm(p, r, refresh) }, 'Edit'),
      el('button', { class: 'btn btn-sm btn-danger',
        onclick: () => deleteRoom(r, refresh) }, 'Hapus'),
    ]),
  ]);
}

function openPropertyForm(existing, refresh) {
  const data = existing || {};
  const form = el('form', { class: 'form' }, [
    el('label', {}, [
      'Nama Properti',
      el('input', { name: 'name', value: data.name || '', required: true, maxlength: 64 }),
    ]),
    el('label', {}, [
      'Alamat',
      el('textarea', { name: 'address' }, data.address || ''),
    ]),
    el('label', {}, [
      'Catatan',
      el('textarea', { name: 'notes' }, data.notes || ''),
    ]),
  ]);
  const { close } = openModal({
    title: existing ? 'Edit properti' : 'Properti baru',
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button',
        onclick: async (ev) => {
          ev.preventDefault();
          const fd = new FormData(form);
          const body = {
            name: (fd.get('name') || '').trim(),
            address: (fd.get('address') || '').trim() || null,
            notes: (fd.get('notes') || '').trim() || null,
          };
          if (!body.name) return toast('Nama wajib diisi', 'bad');
          try {
            if (existing) await api(`/api/properties/${existing.id}`, { method: 'PATCH', body });
            else await api('/api/properties', { method: 'POST', body });
            toast(existing ? 'Properti diperbarui' : 'Properti dibuat');
            close(); refresh();
          } catch (e) { toast(e.message, 'bad'); }
        } }, 'Simpan'),
    ],
  });
}

async function deleteProperty(p, refresh) {
  const ok = await confirmDialog({
    title: 'Hapus properti?',
    message: `Properti "${p.name}" beserta semua kamar di dalamnya akan dihapus.`,
    danger: true, okLabel: 'Hapus',
  });
  if (!ok) return;
  try {
    await api(`/api/properties/${p.id}`, { method: 'DELETE' });
    toast('Properti dihapus');
    refresh();
  } catch (e) { toast(e.message, 'bad'); }
}

function openRoomForm(property, existing, refresh) {
  const data = existing || {};
  const priceInput = (name, value) =>
    moneyInput({ name, value, min: 0 });

  const dailyField = priceInput('price_daily', data.price_daily);
  const discountInput = el('input', {
    name: 'discount_percent',
    type: 'number',
    inputmode: 'numeric',
    min: 0,
    max: 99,
    step: 1,
    placeholder: '0',
    value: data.discount_percent != null ? String(data.discount_percent) : '',
  });
  const resultField = moneyInput({ name: null, value: null, placeholder: '—' });
  resultField.input.readOnly = true;
  resultField.input.tabIndex = -1;
  resultField.input.style.background = '#f6f7f9';
  const updateResult = () => {
    const price = parseRupiahInput(dailyField.input.value);
    const pct = Number(discountInput.value || 0);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(pct) || pct < 0 || pct > 99) {
      resultField.input.value = '';
      return;
    }
    resultField.input.value = formatThousandsId(Math.round((price * (100 - pct)) / 100));
  };
  dailyField.input.addEventListener('input', updateResult);
  discountInput.addEventListener('input', updateResult);
  updateResult();

  const form = el('form', { class: 'form' }, [
    el('div', { class: 'hint' }, [
      'Properti: ', el('strong', {}, property.name),
    ]),
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Nomor Kamar',
        el('input', { name: 'number', value: data.number || '', required: true, maxlength: 32 }),
      ]),
      el('label', {}, [
        'Nama / Label (opsional)',
        el('input', { name: 'name', value: data.name || '', maxlength: 64 }),
      ]),
    ]),
    el('label', {}, [
      'Tipe kamar',
      el('select', { name: 'room_type', required: true }, [
        el('option', { value: '' }, 'Pilih tipe'),
        ...ROOM_TYPE_OPTIONS.map((opt) => el('option', {
          value: opt.value,
          selected: String(data.room_type || '').toLowerCase() === opt.value,
        }, opt.label)),
      ]),
    ]),
    el('div', { class: 'hint' },
      'Tipe ini yang dihitung sebagai stok di halaman booking. Nama/label hanya catatan internal.'),
    el('div', { class: 'section-title', style: { marginTop: '4px' } }, 'Harga & Diskon (Rp)'),
    el('div', { class: 'hint' },
      'Diskon persen memotong harga harian yang dilihat dan dibayar tamu. Kosongkan kalau tidak ada diskon.'),
    el('div', { class: 'form-row cols-3' }, [
      el('label', {}, ['Harian', dailyField]),
      el('label', {}, ['Diskon (%)', discountInput]),
      el('label', {}, ['Harga setelah diskon', resultField]),
    ]),
    el('label', {}, [
      'Catatan',
      el('textarea', { name: 'notes' }, data.notes || ''),
    ]),
  ]);

  const readPrice = (fd, key) => {
    const raw = fd.get(key);
    if (raw == null || String(raw).trim() === '') return '';
    const n = parseRupiahInput(raw);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.round(n);
  };

  const { close } = openModal({
    title: existing ? `Edit Kamar ${existing.number}` : 'Kamar baru',
    body: form,
    size: 'lg',
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button',
        onclick: async () => {
          const fd = new FormData(form);
          const body = {
            number: (fd.get('number') || '').trim(),
            name: (fd.get('name') || '').trim() || null,
            notes: (fd.get('notes') || '').trim() || null,
            room_type: (fd.get('room_type') || '').trim(),
            price_daily:      readPrice(fd, 'price_daily'),
            discount_percent: String(fd.get('discount_percent') || '').trim(),
          };
          if (!body.number) return toast('Nomor kamar wajib', 'bad');
          if (!body.room_type) return toast('Tipe kamar wajib', 'bad');
          if (body.price_daily === null) {
            return toast('Harga harus angka >= 0', 'bad');
          }
          if (body.discount_percent !== '') {
            const pct = Number(body.discount_percent);
            if (!Number.isInteger(pct) || pct < 0 || pct > 99) {
              return toast('Diskon harus angka bulat 0–99 (%)', 'bad');
            }
            body.discount_percent = pct;
          }
          try {
            if (existing) await api(`/api/rooms/${existing.id}`, { method: 'PATCH', body });
            else await api('/api/rooms', { method: 'POST', body: { ...body, property_id: property.id } });
            toast(existing ? 'Kamar diperbarui' : 'Kamar dibuat');
            close(); refresh();
          } catch (e) { toast(e.message, 'bad'); }
        } }, 'Simpan'),
    ],
  });
}

async function deleteRoom(r, refresh) {
  const ok = await confirmDialog({
    title: 'Hapus kamar?',
    message: `Kamar ${r.number} akan dihapus. Pastikan tidak ada sewa aktif.`,
    danger: true, okLabel: 'Hapus',
  });
  if (!ok) return;
  try {
    await api(`/api/rooms/${r.id}`, { method: 'DELETE' });
    toast('Kamar dihapus');
    refresh();
  } catch (e) { toast(e.message, 'bad'); }
}

// =====================================================================
// Page: Smartlocks
// =====================================================================
const smartlocks = {
  title: 'Smartlock',
  _batteryProbeAttempted: false,
  _bridgeTimer: null,
  actions() {
    const btns = [
      el('span', {
        class: 'bridge-status bridge-status--pending',
        id: 'smartlock-bridge-status',
        title: 'Status Simplo Bridge',
      }, [
        el('span', { class: 'bridge-status-dot' }),
        el('span', { class: 'bridge-status-label' }, 'Bridge…'),
      ]),
      el('button', { class: 'btn',
        onclick: () => this.refresh(true) }, 'Refresh live'),
    ];
    if (isPlatformAdmin()) {
      btns.push(el('button', { class: 'btn btn-primary',
        onclick: () => openLockRegisterForm(() => this.refresh()) }, '+ Daftarkan lock'));
    }
    return btns;
  },
  _stopBridgePoll() {
    if (this._bridgeTimer) {
      clearInterval(this._bridgeTimer);
      this._bridgeTimer = null;
    }
  },
  async _pollBridgeStatus() {
    const badge = $('#smartlock-bridge-status');
    if (!badge) return;
    try {
      const s = await api('/api/smartlocks/bridge-status');
      renderBridgeStatusBadge(badge, s);
    } catch (e) {
      renderBridgeStatusBadge(badge, null, e.message);
    }
  },
  _startBridgePoll() {
    this._stopBridgePoll();
    this._pollBridgeStatus();
    this._bridgeTimer = setInterval(() => {
      if (!$('#smartlock-bridge-status')) {
        this._stopBridgePoll();
        return;
      }
      this._pollBridgeStatus();
    }, 10000);
  },
  async refresh(live = false) {
    return this.render(this._host, live);
  },
  async render(host, live = false) {
    this._host = host;
    this._stopBridgePoll();
    host.innerHTML = '<div class="page-loading">Memuat smartlock…</div>';
    try {
      let locks = await api(`/api/smartlocks${live ? '?refresh=1' : ''}`);
      const needsBatteryProbe = !live && !this._batteryProbeAttempted &&
        locks.some((l) => l.platform === 'ttlock-ble-mqtt' && l.last_battery == null);
      if (needsBatteryProbe) {
        this._batteryProbeAttempted = true;
        host.innerHTML = '<div class="page-loading">Memuat baterai Simplo Bridge…</div>';
        locks = await api('/api/smartlocks?refresh=1');
      }
      const rooms = await api('/api/rooms');
      host.innerHTML = '';

      // Banner status bridge di atas daftar lock (operator & admin).
      const bridgeBanner = el('div', {
        class: 'bridge-status-banner bridge-status--pending',
        id: 'smartlock-bridge-banner',
      }, [
        el('div', { class: 'bridge-status-head' }, [
          el('span', { class: 'bridge-status-dot' }),
          el('span', { class: 'bridge-status-label' }, 'Memeriksa Simplo Bridge…'),
        ]),
        el('div', { id: 'smartlock-bridge-list', class: 'bridge-restart-list' }),
      ]);
      host.appendChild(bridgeBanner);

      if (locks.length === 0) {
        host.appendChild(el('div', { class: 'card' }, [
          el('div', { class: 'empty' },
            isPlatformAdmin()
              ? 'Belum ada smartlock terdaftar. Klik "+ Daftarkan lock" untuk menambah.'
              : 'Belum ada smartlock. Hubungi admin Luckey untuk mendaftarkan lock.'),
        ]));
      } else {
        const list = el('div', { class: 'list' });
        for (const l of locks) list.appendChild(smartlockRow(l, rooms, () => this.refresh()));
        host.appendChild(list);
      }
      this._startBridgePoll();
    } catch (e) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
};

/** Update titik hijau/merah status Simplo Bridge di topbar + banner. */
function renderBridgeStatusBadge(badge, status, errMsg) {
  const banner = $('#smartlock-bridge-banner');
  const targets = [badge, banner].filter(Boolean);
  if (!targets.length) return;

  let state = 'offline';
  let label = 'Bridge offline';
  let title = 'Simplo Bridge tidak terhubung';

  if (errMsg) {
    state = 'offline';
    label = 'Bridge status error';
    title = errMsg;
  } else if (!status || !status.configured) {
    state = 'offline';
    label = 'Bridge belum dikonfigurasi';
    title = 'MQTT / Simplo Bridge belum di-set';
  } else if (!status.connected) {
    state = 'offline';
    label = 'Broker offline';
    title = 'MQTT broker tidak terhubung';
  } else if (status.online) {
    state = 'online';
    const ids = (status.gateways || [])
      .filter((g) => g.status === 'online')
      .map((g) => bridgeDisplayName(g))
      .filter(Boolean);
    // Topbar: teks pendek biar tidak merusak layout. Detail di title/tooltip.
    label = 'Bridge online';
    title = ids.length
      ? `Gateway online: ${ids.join(', ')}`
      : 'Bridge online';
  } else {
    state = 'offline';
    label = 'Bridge offline';
    const known = (status.gateways || []).map((g) => bridgeDisplayName(g)).filter(Boolean);
    title = known.length
      ? `Gateway offline: ${known.join(', ')}`
      : 'Belum ada ESP32 gateway yang publish ke broker';
  }

  for (const t of targets) {
    const isBanner = t.id === 'smartlock-bridge-banner';
    t.className = isBanner
      ? `bridge-status-banner bridge-status--${state}`
      : `bridge-status bridge-status--${state}`;
    t.title = title;
    const labelEl = t.querySelector('.bridge-status-label');
    if (labelEl) {
      if (isBanner && state === 'online') {
        const n = (status.gateways || []).filter((g) => g.status === 'online').length;
        labelEl.textContent = n > 1
          ? `Bridge online · ${n} gateway`
          : 'Bridge online';
      } else {
        labelEl.textContent = label;
      }
    }
  }

  const list = $('#smartlock-bridge-list');
  if (list) renderBridgeRestartList(list, status && status.gateways);
}

function bridgeDisplayName(g) {
  const alias = g && g.alias && String(g.alias).trim();
  return alias || (g && g.gateway_id) || '';
}

function renderBridgeRestartList(host, gateways) {
  host.innerHTML = '';
  const rows = Array.isArray(gateways) ? gateways : [];
  if (!rows.length) return;
  for (const g of rows) {
    const online = g.status === 'online';
    const id = g.gateway_id;
    if (!id) continue;
    const alias = g.alias && String(g.alias).trim();
    host.appendChild(el('div', {
      class: 'bridge-restart-item',
      title: alias ? id : 'Simplo Bridge',
    }, [
      el('span', {
        class: `bridge-status-dot ${online ? 'is-on' : 'is-off'}`,
      }),
      el('span', { class: alias ? 'bridge-alias' : 'mono' }, alias || id),
      el('span', {
        class: 'badge',
        style: { fontSize: '11px' },
      }, online ? 'ONLINE' : 'OFFLINE'),
      ...(isPlatformAdmin() ? [
        el('button', {
          class: 'btn btn-sm btn-ghost',
          type: 'button',
          title: `Edit alias ${id}`,
          onclick: () => editBridgeAlias(g, () => smartlocks._pollBridgeStatus()),
        }, 'Alias'),
      ] : []),
      el('button', {
        class: 'btn btn-sm',
        type: 'button',
        disabled: online ? null : 'disabled',
        title: online
          ? `Restart ESP32 ${alias || id}`
          : 'Bridge offline — restart jarak jauh tidak terkirim',
        onclick: () => rebootBridge(id),
      }, 'Restart'),
    ]));
  }
}

async function rebootBridge(gatewayId) {
  const ok = await confirmDialog({
    title: `Restart ${gatewayId}?`,
    message:
      `ESP32 "${gatewayId}" akan restart.\n` +
      'MQTT putus sekitar 10–20 detik, lalu bridge online lagi. ' +
      'Jangan kirim PIN selama itu.',
    danger: true,
    okLabel: 'Restart',
  });
  if (!ok) return;
  try {
    await api(`/api/smartlocks/gateways/${encodeURIComponent(gatewayId)}/reboot`, {
      method: 'POST',
    });
    toast(`Perintah restart dikirim ke ${gatewayId}`);
  } catch (e) {
    toast(e.message, 'bad');
  }
}

// Display name priority for smartlocks: cached Tuya label > legacy local
// `name` (kept for older registrations) > device id. The Tuya label is
// pulled on every status probe so renaming the lock in the Tuya app
// propagates here within ~60s.
function lockDisplayName(l) {
  if (!l) return '';
  return (
    (l.tuya_name && l.tuya_name.trim()) ||
    (l.name && l.name.trim()) ||
    l.device_id ||
    ''
  );
}

function smartlockRow(l, rooms, refresh) {
  const battery = l.last_battery != null
    ? `${l.last_battery}%` : '—';
  const lastSeen = fmtLockEvent(l.last_seen_ms);
  const lastStatusAt = l.last_status_at
    ? `cek ${fmtRelative(l.last_status_at)}` : 'belum dicek';

  const roomLabel = l.room_id
    ? `${l.property_name || ''} · Kamar ${l.room_number}`
    : 'Belum di-assign';

  const platform = l.platform || 'tuya';
  const platformBadge = platformShortBadge(platform);

  const displayName = lockDisplayName(l);
  const titleEl = displayName
    ? el('span', {}, displayName)
    : el('span', { style: { color: 'var(--text-mute)' } },
        `menunggu nama dari ${platformLabel(platform)}…`);

  return el('div', { class: 'row' }, [
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        titleEl,
        platformBadge,
        ...(platform === 'ttlock-ble-mqtt'
          ? [l.gateway_id
              ? el('span', {
                  class: 'badge badge-mute mono',
                  title: 'Simplo Bridge gateway',
                }, l.gateway_id)
              : el('span', {
                  class: 'badge badge-warn',
                  title: 'Gateway belum di-set — re-pair lock dari Settings',
                }, 'no gateway')]
          : []),
        l.room_id ? el('span', { class: 'badge badge-info' }, roomLabel)
                  : el('span', { class: 'badge badge-mute' }, 'unassigned'),
      ]),
      el('div', { class: 'row-sub' }, [
        el('span', {}, [el('span', { class: 'mono' }, l.device_id)]),
        el('span', {}, `Baterai: ${battery}`),
        el('span', {}, `Lapor terakhir: ${lastSeen}`),
        el('span', {}, lastStatusAt),
        l.live_error ? el('span', { style:{color:'var(--bad)'} }, l.live_error) : null,
      ]),
    ]),
    el('div', { class: 'row-actions' }, [
      el('button', { class: 'btn btn-sm',
        onclick: () => openLockAssign(l, rooms, refresh) },
        l.room_id ? 'Pindah kamar' : 'Assign kamar'),
      ...(platform === 'ttlock-ble-mqtt' ? [
        el('button', { class: 'btn btn-sm',
          onclick: () => openSimploAdminPin(l) }, 'Admin PIN'),
        el('button', { class: 'btn btn-sm btn-primary',
          onclick: () => simploRemoteUnlock(l, refresh) }, 'Buka pintu'),
      ] : []),
      el('button', { class: 'btn btn-sm btn-ghost',
        onclick: () => openLockDetail(l, refresh) }, 'Detail'),
      ...(isPlatformAdmin() ? [
        el('button', { class: 'btn btn-sm btn-danger',
          onclick: () => unregisterLock(l, refresh) }, 'Lepaskan'),
      ] : []),
    ]),
  ]);
}

async function openSimploAdminPin(l) {
  const deviceId = l.device_id;
  const bodyHost = el('div', {}, [
    el('div', { class: 'page-loading' }, 'Memuat admin PIN…'),
  ]);

  const { close } = openModal({
    title: `Admin PIN · ${lockDisplayName(l) || deviceId}`,
    body: bodyHost,
    size: 'md',
  });

  const render = (info, errMsg = null) => {
    bodyHost.innerHTML = '';
    if (errMsg) {
      bodyHost.appendChild(el('div', {
        class: 'hint warn', style: { marginBottom: '10px' },
      }, errMsg));
    }
    bodyHost.appendChild(el('div', { class: 'hint' }, [
      'Admin PIN = password keypad master lock (bukan PIN sewa penyewa). ',
      'Operasi ini connect ke lock via ESP32 gateway — pastikan gateway online.',
    ]));

    const currentBox = el('div', {
      style: {
        margin: '12px 0', padding: '12px 14px', borderRadius: '8px',
        background: 'var(--surface-2, rgba(0,0,0,0.03))',
        border: '1px solid var(--border-soft)',
      },
    }, [
      el('div', { style: { fontSize: '12px', color: 'var(--text-mute)', marginBottom: '4px' } },
        'Admin PIN saat ini'),
      el('div', {
        class: 'mono',
        style: { fontSize: '20px', letterSpacing: '4px', fontWeight: '700' },
      }, info.admin_passcode || '(belum di-set / belum di-read)'),
      el('div', { style: { fontSize: '12px', color: 'var(--text-mute)', marginTop: '6px' } },
        `Sumber: ${info.source === 'lock' ? 'lock (live BLE)' : 'database'} · ` +
        `Remote unlock: ${info.remote_unlock == null ? '?' : info.remote_unlock ? 'AKTIF' : 'NONAKTIF'}`),
    ]);
    bodyHost.appendChild(currentBox);

    const pinInput = el('input', {
      type: 'text', inputmode: 'numeric', maxlength: 9,
      pattern: '\\d{4,9}', placeholder: 'PIN admin baru (4-9 digit)',
      autocomplete: 'off',
    });
    pinInput.addEventListener('input', () => {
      pinInput.value = pinInput.value.replace(/\D/g, '').slice(0, 9);
    });

    const remoteToggle = el('input', {
      type: 'checkbox',
      checked: !!info.remote_unlock,
      id: `simplo-remote-${deviceId}`,
    });

    bodyHost.appendChild(el('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, [
      el('label', {}, ['Ganti admin PIN', pinInput]),
      el('label', { style: { display: 'flex', flexDirection: 'row', alignItems: 'center', gap: '8px', cursor: 'pointer' } }, [
        el('span', {}, 'Aktifkan remote unlock di firmware lock'),
        remoteToggle,
      ]),
      el('div', { class: 'modal-foot', style: { padding: '12px 0 0', borderTop: '1px solid var(--border-soft)' } }, [
        el('button', {
          class: 'btn btn-ghost', type: 'button',
          onclick: async () => {
            bodyHost.innerHTML = '<div class="page-loading">Membaca dari lock…</div>';
            try {
              const live = await api(
                `/api/smartlocks/${encodeURIComponent(deviceId)}/simplo/admin-pin?refresh=1`
              );
              toast('Admin PIN diperbarui dari lock');
              render(live);
            } catch (e) {
              toast(e.message, 'bad');
              try {
                const cached = await api(
                  `/api/smartlocks/${encodeURIComponent(deviceId)}/simplo/admin-pin`
                );
                render(cached, e.message);
              } catch (e2) {
                bodyHost.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e2.message)}</div>`;
              }
            }
          },
        }, 'Refresh dari lock'),
        el('button', {
          class: 'btn btn-ghost', type: 'button',
          onclick: async (ev) => {
            const btn = ev.currentTarget;
            btn.disabled = true;
            const label = btn.textContent;
            btn.textContent = 'Sinkron jam…';
            try {
              const out = await api(
                `/api/smartlocks/${encodeURIComponent(deviceId)}/simplo/clock-sync`,
                { method: 'POST' }
              );
              const before = fmtLockClock(out.before);
              const after = fmtLockClock(out.after);
              toast(
                after
                  ? `Jam lock disinkronkan ke WIB${before ? ` (sebelumnya ${before})` : ''} → ${after}`
                  : 'Jam lock disinkronkan ke WIB'
              );
            } catch (e) {
              toast(e.message, 'bad');
            } finally {
              btn.disabled = false;
              btn.textContent = label;
            }
          },
        }, 'Sinkron jam lock'),
        el('div', { style: { flex: 1 } }),
        el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: async () => {
            const passcode = pinInput.value.trim();
            const remoteChanged = remoteToggle.checked !== !!info.remote_unlock;
            if (!passcode && !remoteChanged) {
              return toast('Isi PIN baru atau ubah toggle remote unlock', 'bad');
            }
            if (passcode && !/^\d{4,9}$/.test(passcode)) {
              return toast('Admin PIN harus 4-9 digit angka', 'bad');
            }
            try {
              let out = { ...info };
              if (remoteChanged) {
                const rr = await api(
                  `/api/smartlocks/${encodeURIComponent(deviceId)}/simplo/remote-unlock`,
                  { method: 'PUT', body: { enabled: remoteToggle.checked } }
                );
                out.remote_unlock = rr.remote_unlock;
              }
              if (passcode) {
                out = await api(
                  `/api/smartlocks/${encodeURIComponent(deviceId)}/simplo/admin-pin`,
                  { method: 'PUT', body: { passcode } }
                );
              }
              toast('Pengaturan lock disimpan');
              render({
                ...out,
                remote_unlock: out.remote_unlock ?? (remoteToggle.checked ? 1 : 0),
                source: 'lock',
              });
              pinInput.value = '';
            } catch (e) { toast(e.message, 'bad'); }
          },
        }, 'Simpan ke lock'),
        el('button', { class: 'btn btn-ghost', type: 'button', onclick: close }, 'Tutup'),
      ]),
    ]));
  };

  try {
    const info = await api(`/api/smartlocks/${encodeURIComponent(deviceId)}/simplo/admin-pin`);
    render(info);
  } catch (e) {
    bodyHost.innerHTML = '';
    bodyHost.appendChild(el('div', { class: 'empty', style: { color: 'var(--bad)' } }, e.message));
  }
}

async function simploRemoteUnlock(l, refresh) {
  await remoteOpenLock(
    {
      lock_device_id: l.device_id,
      lock_platform: l.platform || 'ttlock-ble-mqtt',
      number: lockDisplayName(l) || l.device_id,
    },
    refresh
  );
}

function openLockRegisterForm(refresh) {
  const platformSelect = el('select', { name: 'platform', required: true }, [
    el('option', { value: 'tuya' }, 'Tuya Cloud'),
    el('option', { value: 'ttlock' }, 'TTLock Cloud (via Gateway G2/G3)'),
    el('option', { value: 'ttlock-ble-mqtt' }, 'Simplo Bridge'),
  ]);

  const platformHint = el('div', { class: 'hint' });
  const updatePlatformHint = () => {
    const p = platformSelect.value;
    platformHint.innerHTML = '';
    if (p === 'tuya') {
      platformHint.append(
        document.createTextNode('Device ID Tuya = UUID alphanumerik (mis. '),
        el('span', { class: 'mono' }, 'a35fadde097e17afbb1rha'),
        document.createTextNode('). Nama lock akan auto-sync dari label di app Tuya.')
      );
    } else if (p === 'ttlock') {
      platformHint.append(
        document.createTextNode('Device ID TTLock = '),
        el('strong', {}, 'numeric lockId'),
        document.createTextNode(' (mis. '),
        el('span', { class: 'mono' }, '7654321'),
        document.createTextNode('). Lock harus terhubung ke Wi-Fi Gateway (G2/G3) di akun yang sama supaya PIN bisa di-push otomatis dari server.')
      );
    } else if (p === 'ttlock-ble-mqtt') {
      platformHint.append(
        document.createTextNode('Device ID Simplo Bridge = MAC address tanpa pemisah (mis. '),
        el('span', { class: 'mono' }, '98533f1abcde'),
        document.createTextNode('). Lock harus sudah di-'),
        el('strong', {}, 'factory reset & di-pair'),
        document.createTextNode(' lewat pairing wizard (lihat '),
        el('span', { class: 'mono' }, 'docs/ESP32_FIRMWARE.md'),
        document.createTextNode('). Reliability ~99% & latency 1-2 detik, TAPI lock keluar dari akun TTLock cloud Anda.')
      );
    }
  };
  platformSelect.addEventListener('change', updatePlatformHint);

  const form = el('form', { class: 'form' }, [
    el('label', {}, ['Platform', platformSelect]),
    el('div', { class: 'hint' }, [
      el('button', { class: 'btn btn-sm', type: 'button',
        onclick: () => discoverAndPick(form, platformSelect.value) },
        'Cari device di platform terpilih'),
    ]),
    el('label', {}, [
      'Device ID',
      el('input', { name: 'device_id', required: true, maxlength: 64,
        placeholder: 'Pilih platform dulu, lalu klik "Cari device"' }),
    ]),
    platformHint,
    el('label', {}, [
      'Catatan',
      el('textarea', { name: 'notes' }, ''),
    ]),
  ]);
  updatePlatformHint();

  const { close } = openModal({
    title: 'Daftarkan smartlock',
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button',
        onclick: async () => {
          const fd = new FormData(form);
          const body = {
            device_id: (fd.get('device_id') || '').trim(),
            platform: fd.get('platform') || 'tuya',
            notes: (fd.get('notes') || '').trim() || null,
          };
          if (!body.device_id) return toast('Device ID wajib', 'bad');
          try {
            await api('/api/smartlocks', { method: 'POST', body });
            toast(`Lock terdaftar (${platformLabel(body.platform)}).`);
            close(); refresh();
          } catch (e) { toast(e.message, 'bad'); }
        } }, 'Daftarkan'),
    ],
  });
}

async function discoverAndPick(form, platform = 'tuya') {
  const label = platformLabel(platform);
  toast(`Mencari device di ${label}…`);
  try {
    const res = await api(`/api/smartlocks/discover?platform=${encodeURIComponent(platform)}`);
    const devices = res.devices || [];

    // Buang banner lama supaya tidak menumpuk saat operator ganti platform & ulang cari.
    Array.from(form.querySelectorAll('.discover-result')).forEach((n) => n.remove());

    if (devices.length === 0) {
      const banner = el('div', { class: 'hint warn discover-result' }, [
        `${label} tidak mengembalikan device. `,
        platform === 'tuya'
          ? 'Pastikan service "IoT Core" / "Authorization Token Management" di-subscribe di Cloud Project Tuya.'
          : 'Pastikan akun TTLock punya lock yang sudah di-add via app & gateway online.',
        res.attempts && res.attempts.length
          ? ` Path yang dicoba: ${res.attempts.map(a => a.id).join(', ')}.`
          : '',
      ]);
      form.prepend(banner);
      return;
    }
    const list = el('div', {
      class: 'list discover-result',
      style: { maxHeight: '300px', overflow: 'auto', marginBottom: '14px' },
    }, devices.map((d) => el('div', { class: 'row', style: { padding: '10px 12px' } }, [
      el('div', { class: 'row-info' }, [
        el('div', { class: 'row-title' }, [
          el('span', {}, d.name || d.product_name || '(tanpa nama)'),
          el('span', { class: 'badge badge-info' }, platform),
          d.has_gateway === false
            ? el('span', { class: 'badge badge-mute', title: 'Lock TTLock ini belum punya gateway — PIN tidak bisa di-push dari server' }, 'no gateway')
            : null,
          d.electric_quantity != null
            ? el('span', { class: 'badge badge-mute' }, `${d.electric_quantity}%`)
            : null,
        ]),
        el('div', { class: 'row-sub' }, [el('span', { class: 'mono' }, d.id)]),
      ]),
      el('button', { class: 'btn btn-sm btn-primary', type: 'button',
        onclick: () => {
          form.elements['device_id'].value = d.id;
          // Sinkronkan platform select biar match
          if (form.elements['platform']) form.elements['platform'].value = platform;
          list.remove();
          toast(`Device dipilih: ${d.name || d.id}`);
        } }, 'Pilih'),
    ])));
    form.prepend(list);
  } catch (e) { toast(e.message, 'bad'); }
}

function openLockAssign(l, rooms, refresh) {
  const form = el('form', { class: 'form' }, [
    el('div', { class: 'hint' }, [
      'Assign lock ', el('strong', {}, lockDisplayName(l)),
      ' ke kamar tertentu. Satu lock = satu kamar.',
    ]),
    el('label', {}, [
      'Kamar',
      el('select', { name: 'room_id' }, [
        el('option', { value: '' }, '— Tidak di-assign —'),
        ...rooms.map((r) =>
          el('option', { value: String(r.id), selected: r.id === l.room_id ? 'selected' : null },
            `${r.property_name} · Kamar ${r.number}${r.lock_device_id && r.lock_device_id !== l.device_id ? ' (sudah ada lock)' : ''}`)),
      ]),
    ]),
  ]);
  const { close } = openModal({
    title: 'Assign smartlock',
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button',
        onclick: async () => {
          const fd = new FormData(form);
          const roomId = fd.get('room_id') || null;
          try {
            await api(`/api/smartlocks/${encodeURIComponent(l.device_id)}/assign`,
              { method: 'POST', body: { room_id: roomId } });
            toast('Assignment diperbarui');
            close(); refresh();
          } catch (e) { toast(e.message, 'bad'); }
        } }, 'Simpan'),
    ],
  });
}

async function openLockDetail(l, refresh) {
  const body = el('div', {}, [
    el('div', { class: 'page-loading' }, 'Memuat detail…'),
  ]);
  const { close } = openModal({
    title: `Detail · ${lockDisplayName(l)}`,
    body,
    size: 'lg',
    footer: [el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Tutup')],
  });
  try {
    const detail = await api(`/api/smartlocks/${encodeURIComponent(l.device_id)}`);
    body.innerHTML = '';

    if (detail.platform === 'ttlock-ble-mqtt') {
      const aliasInput = el('input', {
        type: 'text',
        value: detail.name || detail.lock_alias || '',
        placeholder: 'Mis. Kamar 101',
        maxlength: 64,
        autocomplete: 'off',
      });
      body.appendChild(el('div', { class: 'section-title' }, 'Alias lock'));
      body.appendChild(el('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, [
        el('label', {}, ['Nama alias', aliasInput]),
        el('div', { class: 'hint' },
          'Nama tampilan lock di dashboard Luckey. Tidak mengubah nama di firmware lock.'),
        el('div', { class: 'form-actions' }, [
          el('button', {
            class: 'btn btn-primary',
            type: 'button',
            onclick: async () => {
              const name = aliasInput.value.trim();
              if (!name) return toast('Nama alias tidak boleh kosong', 'bad');
              try {
                await api(`/api/smartlocks/${encodeURIComponent(l.device_id)}`, {
                  method: 'PATCH',
                  body: { name },
                });
                toast('Alias lock disimpan');
                close();
                if (typeof refresh === 'function') refresh();
              } catch (e) {
                toast(e.message, 'bad');
              }
            },
          }, 'Simpan alias'),
        ]),
      ]));
    }

    body.appendChild(el('div', { class: 'section-title' }, 'Info'));
    body.appendChild(el('div', { class: 'list' }, [
      kvRow('Device ID', detail.device_id, true),
      kvRow('Platform', platformLabel(detail.platform)),
      ...(detail.platform === 'ttlock-ble-mqtt' ? [
        kvRow('MAC', detail.lock_mac || '—', true),
        kvRow('Gateway', detail.gateway_id || '(any online)'),
      ] : []),
      ...(detail.platform !== 'ttlock-ble-mqtt' ? [
        kvRow('Nama (dari platform)', detail.tuya_name || detail.name || '—'),
      ] : []),
      kvRow('Properti', detail.property_name || '—'),
      kvRow('Kamar', detail.room_number || '—'),
      kvRow('Baterai', detail.last_battery != null ? `${detail.last_battery}%` : '—'),
      kvRow('Lock/Unlock terakhir', fmtLockEvent(detail.last_seen_ms)),
      kvRow('Catatan', detail.notes || '—'),
    ]));
    if (detail.snapshot && detail.snapshot.info && detail.platform !== 'ttlock-ble-mqtt') {
      const info = detail.snapshot.info;
      body.appendChild(el('div', { class: 'section-title' }, 'Tuya cloud info'));
      body.appendChild(el('div', { class: 'list' }, [
        kvRow('Product', info.product_name || info.product_id || '—'),
        kvRow('Category', info.category || '—'),
        kvRow('Active time', fmtDate(info.active_time)),
        kvRow('Update time', fmtDate(info.update_time)),
      ]));
    }
  } catch (e) {
    body.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
  }
}
function kvRow(k, v, mono) {
  return el('div', { class: 'row', style: { padding: '8px 14px' } }, [
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-sub' }, [el('strong', {}, k)]),
      el('div', { class: 'row-title' }, [
        mono ? el('span', { class: 'mono' }, String(v)) : el('span', {}, String(v)),
      ]),
    ]),
  ]);
}

async function unregisterLock(l, refresh) {
  const isSimplo = l.platform === 'ttlock-ble-mqtt';
  const ok = await confirmDialog({
    title: isSimplo ? 'Reset & lepaskan lock?' : 'Lepaskan smartlock?',
    message: isSimplo
      ? `Lock "${lockDisplayName(l)}" akan di-reset ke factory state via Simplo Bridge, lalu dihapus dari Luckey. Semua PIN di lock terhapus. Sentuh keypad lock saat proses berjalan (bisa 30–60 detik).`
      : `Lock "${lockDisplayName(l)}" akan dihapus dari sistem ini. Device tetap ada di platform asal.`,
    danger: true,
    okLabel: isSimplo ? 'Reset & lepaskan' : 'Lepaskan',
  });
  if (!ok) return;
  if (isSimplo) toast('Mereset lock via bridge… sentuh keypad lock', 'warn');
  try {
    const res = await api(`/api/smartlocks/${encodeURIComponent(l.device_id)}`, { method: 'DELETE' });
    if (res.reset?.already_reset) {
      toast('Lock sudah factory state — dilepas dari Luckey');
    } else if (res.reset?.reset) {
      toast('Lock di-reset & dilepas dari Luckey');
    } else if (res.reset?.skipped) {
      toast('Dilepas dari Luckey (reset dilewati — tidak ada lockData)', 'warn');
    } else if (res.reset?.forced) {
      toast('Dilepas dari Luckey (tanpa reset fisik)', 'warn');
    } else {
      toast('Smartlock dilepas');
    }
    refresh();
  } catch (e) {
    if (isSimplo && e.reset_failed) {
      const force = await confirmDialog({
        title: 'Reset lock gagal',
        message:
          `${e.message}\n\nLepaskan dari Luckey saja? Lock fisik tetap paired — perlu reset manual nanti.`,
        danger: true,
        okLabel: 'Paksa lepaskan',
      });
      if (!force) return;
      try {
        await api(`/api/smartlocks/${encodeURIComponent(l.device_id)}?force=1`, { method: 'DELETE' });
        toast('Dilepas dari Luckey (reset fisik gagal)', 'warn');
        refresh();
      } catch (e2) { toast(e2.message, 'bad'); }
      return;
    }
    toast(e.message, 'bad');
  }
}

// =====================================================================
// Page: Tenants (penyewa)
// =====================================================================
const tenants = {
  title: 'Penyewa',
  actions() {
    return [
      el('button', { class: 'btn btn-primary',
        onclick: () => openTenantForm(null, () => this.render(this._host)) },
        '+ Penyewa baru'),
    ];
  },
  async render(host) {
    this._host = host;
    host.innerHTML = '<div class="page-loading">Memuat penyewa…</div>';
    try {
      const list = await api('/api/tenants');
      host.innerHTML = '';
      host.appendChild(el('div', { class: 'hint' }, [
        'Master data penyewa. Foto KTP & foto diri disimpan di server ',
        'lokal (folder ', el('code', {}, 'data/uploads'), '). Maks 8 MB per file.',
      ]));
      if (list.length === 0) {
        host.appendChild(el('div', { class: 'card' }, [
          el('div', { class: 'empty' }, 'Belum ada penyewa.'),
        ]));
        return;
      }
      const wrap = el('div', { class: 'list' });
      for (const t of list) wrap.appendChild(tenantRow(t, () => this.render(host)));
      host.appendChild(wrap);
    } catch (e) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
};

function tenantRow(t, refresh) {
  const avatar = t.selfie_path
    ? el('img', { class: 'tenant-avatar', src: `/api/tenants/${t.id}/photo/selfie` })
    : el('div', { class: 'tenant-avatar placeholder' }, initials(t.full_name));

  return el('div', { class: 'row' }, [
    avatar,
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        el('span', {}, t.full_name),
        t.active_rental_id
          ? el('span', { class: 'badge badge-info' }, 'Sewa aktif')
          : null,
      ]),
      el('div', { class: 'row-sub' }, [
        t.phone ? el('span', {}, [el('strong', {}, 'WA: '), t.phone]) : null,
        t.email ? el('span', {}, [el('strong', {}, 'Email: '), t.email]) : null,
        t.active_room_label
          ? el('span', {}, [el('strong', {}, 'Kamar: '), t.active_room_label])
          : null,
      ]),
    ]),
    el('div', { class: 'row-actions' }, [
      el('button', { class: 'btn btn-sm btn-ghost',
        onclick: () => openTenantPaymentHistory(t, refresh) }, 'Riwayat'),
      t.active_rental_id
        ? el('button', { class: 'btn btn-sm',
            onclick: () => openBillingForTenant(t, refresh) }, 'Billing')
        : null,
      el('button', { class: 'btn btn-sm btn-ghost',
        onclick: () => openTenantForm(t, refresh) }, 'Edit'),
      el('button', { class: 'btn btn-sm btn-danger',
        onclick: () => deleteTenant(t, refresh) }, 'Hapus'),
    ]),
  ]);
}

function openTenantForm(existing, refresh) {
  const data = existing || {};
  const form = el('form', { class: 'form', enctype: 'multipart/form-data' }, [
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Nama Lengkap',
        el('input', { name: 'full_name', value: data.full_name || '', required: true, maxlength: 128 }),
      ]),
      el('label', {}, [
        'Nomor HP / WhatsApp',
        el('input', { name: 'phone', value: data.phone || '', maxlength: 32, placeholder: '08xx atau +62...' }),
      ]),
    ]),
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'NIK (16 digit)',
        el('input', { name: 'nik', value: data.nik || '', maxlength: 32, inputmode: 'numeric',
          pattern: '\\d{15,18}' }),
      ]),
      el('label', {}, [
        'Email',
        el('input', {
          type: 'email',
          name: 'email',
          value: data.email || '',
          maxlength: 128,
          placeholder: 'nama@email.com',
        }),
      ]),
    ]),
    el('label', {}, [
      'Alamat',
      el('textarea', { name: 'address' }, data.address || ''),
    ]),
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Foto KTP',
        el('input', { type: 'file', name: 'ktp', accept: 'image/*' }),
        data.ktp_path ? el('div', { class: 'file-preview' }, [
          el('img', { src: `/api/tenants/${data.id}/photo/ktp` }),
          'foto saat ini',
        ]) : null,
      ]),
      el('label', {}, [
        'Foto Diri',
        el('input', { type: 'file', name: 'selfie', accept: 'image/*' }),
        data.selfie_path ? el('div', { class: 'file-preview' }, [
          el('img', { src: `/api/tenants/${data.id}/photo/selfie` }),
          'foto saat ini',
        ]) : null,
      ]),
    ]),
    el('label', {}, [
      'Catatan',
      el('textarea', { name: 'notes' }, data.notes || ''),
    ]),
  ]);
  const { close } = openModal({
    title: existing ? 'Edit penyewa' : 'Penyewa baru',
    body: form,
    size: 'lg',
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button',
        onclick: async () => {
          const fd = new FormData(form);
          if (!String(fd.get('full_name') || '').trim()) return toast('Nama wajib', 'bad');
          try {
            const url = existing ? `/api/tenants/${existing.id}` : '/api/tenants';
            const method = existing ? 'PATCH' : 'POST';
            await api(url, { method, body: fd });
            toast(existing ? 'Penyewa diperbarui' : 'Penyewa dibuat');
            close(); refresh();
          } catch (e) { toast(e.message, 'bad'); }
        } }, 'Simpan'),
    ],
  });
}
async function deleteTenant(t, refresh) {
  const ok = await confirmDialog({
    title: 'Hapus penyewa?',
    message: `Data penyewa "${t.full_name}" akan dihapus permanen.`,
    danger: true, okLabel: 'Hapus',
  });
  if (!ok) return;
  try {
    await api(`/api/tenants/${t.id}`, { method: 'DELETE' });
    toast('Penyewa dihapus');
    refresh();
  } catch (e) { toast(e.message, 'bad'); }
}

// =====================================================================
// Page: Rentals
// =====================================================================
const rentals = {
  title: 'Manajemen Sewa',
  _filter: 'all',
  actions() {
    return [
      el('button', { class: 'btn btn-primary',
        onclick: () => openRentalForm(() => this.render(this._host)) },
        '+ Sewa baru'),
    ];
  },
  async render(host) {
    this._host = host;
    host.innerHTML = '<div class="page-loading">Memuat kamar…</div>';
    try {
      const [rooms, allRentals] = await Promise.all([
        api('/api/rooms'),
        api('/api/rentals'),
      ]);
      const rentalById = new Map(allRentals.map((r) => [r.id, r]));

      host.innerHTML = '';

      const filteredRooms = rooms.filter((room) => {
        const occupied = !!room.active_rental_id;
        const bookable = isRoomBookable(room);
        if (this._filter === 'occupied') return occupied;
        if (this._filter === 'vacant') return !occupied && bookable;
        if (this._filter === 'inactive') return !bookable;
        return true;
      });

      const tabs = el('div', { class: 'sub-tabs' },
        [
          ['all', 'Semua'],
          ['occupied', 'Tersewa'],
          ['vacant', 'Kosong'],
          ['inactive', 'Nonaktif'],
        ].map(([id, label]) =>
          el('div', {
            class: `sub-tab ${this._filter === id ? 'is-active' : ''}`,
            onclick: () => { this._filter = id; this.render(host); },
          }, label)));
      host.appendChild(tabs);

      if (filteredRooms.length === 0) {
        host.appendChild(el('div', { class: 'card' }, [
          el('div', { class: 'empty' }, 'Tidak ada kamar di filter ini.'),
        ]));
        return;
      }

      const grid = el('div', { class: 'room-rental-grid' });
      for (const room of filteredRooms) {
        const rental = room.active_rental_id
          ? rentalById.get(room.active_rental_id) || null
          : null;
        grid.appendChild(roomRentalCard(room, rental, () => this.render(host)));
      }
      host.appendChild(grid);
    } catch (e) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
};

function rentalStatusBadge(r) {
  const now = Math.floor(Date.now() / 1000);
  if (r.status !== 'active') return el('span', { class: 'badge badge-mute' }, r.status);
  if (now > r.end_at) return el('span', { class: 'badge badge-bad' }, 'berakhir');
  if (now < r.start_at) return el('span', { class: 'badge badge-warn' }, 'akan datang');
  const left = r.end_at - now;
  if (left < 7 * 86400) return el('span', { class: 'badge badge-warn' }, 'segera berakhir');
  return el('span', { class: 'badge badge-good' }, 'aktif');
}

function rentalBillingBadge(r) {
  const billingStatus = r.billing_status || 'no_price';

  if (billingStatus === 'active') {
    return el('span', {
      class: 'badge badge-good',
      title: 'Periode berjalan sudah lunas',
    }, 'Aktif');
  }
  const pendingTitle = billingStatus === 'no_price'
    ? 'Harga belum diset — periode berjalan belum lunas'
    : 'Periode berjalan belum lunas';
  return el('span', {
    class: 'badge badge-warn',
    title: pendingTitle,
  }, 'Pending');
}

function buildLockBadge(room, refresh) {
  if (!room.lock_device_id) {
    return el('span', { class: 'room-rental-card-ok' }, 'Tanpa lock');
  }
  return el('button', {
    class: 'btn btn-sm btn-ghost',
    type: 'button',
    title: 'Buka pintu jarak jauh',
    onclick: () => remoteOpenLock(room, refresh),
  }, 'Buka pintu');
}

async function remoteOpenLock(room, refresh) {
  if (!room.lock_device_id) return;
  const platform = platformLabel(room.lock_platform || 'tuya');
  const label = room.number ? `Kamar ${room.number}` : room.lock_device_id;
  const ok = await confirmDialog({
    title: 'Buka pintu sekarang?',
    message:
      `Lock ${label} akan di-unlock via ${platform}.\n\n` +
      'Pastikan tidak ada orang tidak dikenal di depan pintu.',
    okLabel: 'Buka pintu',
    danger: false,
  });
  if (!ok) return;
  toast('Mengirim perintah unlock…');
  try {
    const res = await api(
      `/api/smartlocks/${encodeURIComponent(room.lock_device_id)}/unlock`,
      { method: 'POST' }
    );
    const auto = res.auto_lock_sec
      ? ` Auto-lock ~${res.auto_lock_sec} detik.`
      : '';
    toast(`Pintu terbuka.${auto}`);
    if (typeof refresh === 'function') refresh();
  } catch (e) { toast(e.message, 'bad'); }
}

function rentalPaidThroughLabel(r) {
  const paidThrough = Number(r.billing_paid_through_at) || 0;
  if (!paidThrough) return null;
  return fmtDate(paidThrough - 1, false);
}

function billingStatusText(r) {
  const billingStatus = r.billing_status || 'no_price';
  if (billingStatus === 'active') return { text: 'Lunas', warn: false };
  if (billingStatus === 'no_price') return { text: 'Belum ada harga', warn: true };
  return { text: 'Belum lunas', warn: true };
}

function buildRentalPinButton(r, refresh) {
  const billingStatus = r.billing_status || 'no_price';
  const outstanding = Number(r.billing_outstanding) || 0;
  const pinBlocked = billingStatus === 'pending' && outstanding > 0;
  const label = rentalHasPin(r) ? 'PIN baru' : 'Buat PIN';
  if (pinBlocked) {
    return el('button', {
      class: 'btn btn-sm btn-ghost',
      disabled: 'disabled',
      title: 'Catat pembayaran di Billing dulu.',
      onclick: (ev) => {
        ev.preventDefault();
        toast('Periode belum lunas. Buka Billing dulu.', 'warn');
      },
    }, label);
  }
  return el('button', {
    class: 'btn btn-sm btn-ghost',
    onclick: () => generatePin(r, refresh),
  }, label);
}

function roomIconBtn(kind, title, onClick, danger = false) {
  const btn = el('button', {
    class: `icon-btn room-icon-btn${danger ? ' is-danger' : ''}`,
    type: 'button',
    title,
    'aria-label': title,
    onclick: onClick,
  });
  const svg =
    kind === 'trash'
      ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>`
      : `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
  btn.innerHTML = svg;
  return btn;
}

function ymdWibFromUnix(sec) {
  const ms = Number(sec) * 1000 + 7 * 3600 * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

function monthBoundsWib(year, monthIndex) {
  const from = `${year}-${String(monthIndex + 1).padStart(2, '0')}-01`;
  const nextY = monthIndex === 11 ? year + 1 : year;
  const nextM = monthIndex === 11 ? 1 : monthIndex + 2;
  const to = `${nextY}-${String(nextM).padStart(2, '0')}-01`;
  return { from, to };
}

function intervalsForDay(intervals, ymd) {
  // Same day basis as API/DB: hotel day D = Date.UTC(y,m,d) (07:00 WIB).
  // Checkout morning (end) is exclusive → that calendar day stays free.
  const [y, m, d] = ymd.split('-').map(Number);
  const dayStart = Math.floor(Date.UTC(y, m - 1, d) / 1000);
  const dayEnd = dayStart + 86400;
  return (intervals || []).filter(
    (iv) => Number(iv.start) < dayEnd && Number(iv.end) > dayStart
  );
}

function openRoomOccupancyCalendar(room) {
  const now = new Date();
  // Use WIB wall clock for "current month"
  const wib = new Date(Date.now() + 7 * 3600 * 1000);
  let year = wib.getUTCFullYear();
  let month = wib.getUTCMonth(); // 0-11 in WIB via shifted UTC

  const body = el('div', { class: 'room-cal' });
  const detail = el('div', { class: 'room-cal-detail' }, 'Pilih tanggal untuk detail.');

  async function renderMonth() {
    body.innerHTML = '';
    const title = el('div', { class: 'room-cal-nav' }, [
      el('button', {
        class: 'btn btn-sm btn-ghost', type: 'button',
        onclick: () => {
          month -= 1;
          if (month < 0) { month = 11; year -= 1; }
          renderMonth();
        },
      }, '‹'),
      el('div', { class: 'room-cal-month' },
        new Date(Date.UTC(year, month, 1)).toLocaleDateString('id-ID', {
          month: 'long', year: 'numeric', timeZone: 'UTC',
        })),
      el('button', {
        class: 'btn btn-sm btn-ghost', type: 'button',
        onclick: () => {
          month += 1;
          if (month > 11) { month = 0; year += 1; }
          renderMonth();
        },
      }, '›'),
    ]);
    body.appendChild(title);
    body.appendChild(el('div', { class: 'room-cal-legend' }, [
      el('span', { class: 'room-cal-leg room-cal-leg-free' }, 'Kosong'),
      el('span', { class: 'room-cal-leg room-cal-leg-busy' }, 'Terisi'),
    ]));

    const gridWrap = el('div', { class: 'room-cal-loading' }, 'Memuat…');
    body.appendChild(gridWrap);
    detail.textContent = 'Pilih tanggal untuk detail.';

    const { from, to } = monthBoundsWib(year, month);
    let intervals = [];
    try {
      const res = await api(
        `/api/rooms/${encodeURIComponent(room.id)}/occupancy?from=${from}&to=${to}`
      );
      intervals = res.intervals || [];
    } catch (e) {
      gridWrap.textContent = e.message || 'Gagal memuat kalender';
      gridWrap.className = 'room-cal-error';
      return;
    }

    const dow = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];
    const grid = el('div', { class: 'room-cal-grid' });
    for (const d of dow) {
      grid.appendChild(el('div', { class: 'room-cal-dow' }, d));
    }

    // Monday-first offset
    const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay(); // 0=Sun
    const mondayOffset = (firstDow + 6) % 7;
    for (let i = 0; i < mondayOffset; i++) {
      grid.appendChild(el('div', { class: 'room-cal-cell is-pad' }, ''));
    }

    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const todayYmd = ymdWibFromUnix(Math.floor(Date.now() / 1000));

    for (let day = 1; day <= daysInMonth; day++) {
      const ymd = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const hits = intervalsForDay(intervals, ymd);
      const busy = hits.length > 0;
      const cell = el('button', {
        type: 'button',
        class: `room-cal-cell${busy ? ' is-busy' : ' is-free'}${ymd === todayYmd ? ' is-today' : ''}`,
        title: busy
          ? hits.map((h) => h.label).join(', ')
          : 'Kosong',
        onclick: () => {
          grid.querySelectorAll('.room-cal-cell.is-selected')
            .forEach((c) => c.classList.remove('is-selected'));
          cell.classList.add('is-selected');
          if (!busy) {
            detail.textContent = `${ymd} · Kosong`;
            return;
          }
          detail.innerHTML = '';
          detail.appendChild(el('div', { class: 'room-cal-detail-day' }, ymd));
          for (const h of hits) {
            const src = h.source === 'booking' ? 'Booking' : 'Sewa';
            detail.appendChild(el('div', { class: 'room-cal-detail-row' }, [
              el('strong', {}, h.label || '—'),
              el('span', {}, `${src} #${h.ref_id}`),
              el('span', {},
                `${ymdWibFromUnix(h.start)} → ${ymdWibFromUnix(h.end)} (checkout)`),
            ]));
          }
        },
      }, String(day));
      grid.appendChild(cell);
    }

    gridWrap.replaceWith(grid);
  }

  openModal({
    title: `Kalender · Kamar ${room.number}`,
    size: 'lg',
    body: [body, detail],
  });
  renderMonth();
}

async function toggleRoomBookable(room, refresh) {
  const turningOff = isRoomBookable(room);
  const label = room.number ? `Kamar ${room.number}` : 'Kamar ini';
  const ok = await confirmDialog({
    title: turningOff ? `Nonaktifkan ${label}?` : `Aktifkan ${label}?`,
    message: turningOff
      ? 'Customer tidak bisa memesan kamar ini selama nonaktif.\nSewa yang sudah berjalan tetap jalan.'
      : 'Kamar ini bisa dipesan customer lagi.',
    okLabel: turningOff ? 'Nonaktifkan' : 'Aktifkan',
    danger: turningOff,
  });
  if (!ok) return;
  try {
    await api(`/api/rooms/${room.id}`, {
      method: 'PATCH',
      body: { bookable: turningOff ? 0 : 1 },
    });
    toast(turningOff ? `${label} dinonaktifkan` : `${label} diaktifkan`);
    if (typeof refresh === 'function') refresh();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

function roomBookableButton(room, refresh) {
  if (!canToggleRoomBookable()) return null;
  const off = isRoomBookable(room);
  return el('button', {
    class: off ? 'btn btn-sm btn-ghost' : 'btn btn-sm btn-primary',
    type: 'button',
    onclick: () => toggleRoomBookable(room, refresh),
  }, off ? 'Nonaktifkan' : 'Aktifkan');
}

function roomRentalCard(room, rental, refresh) {
  const occupied = !!rental;
  const bookable = isRoomBookable(room);
  const showName =
    room.name &&
    String(room.name).trim() &&
    String(room.name).replace(/\s+/g, '').toLowerCase() !==
      `kamar${room.number}`.toLowerCase() &&
    !String(room.name).endsWith(String(room.number));
  const card = el('div', {
    class: `room-rental-card ${occupied ? 'is-occupied' : 'is-vacant'} has-calendar${bookable ? '' : ' is-inactive'}`,
  });
  card.title = 'Klik untuk lihat kalender ketersediaan';
  card.addEventListener('click', () => openRoomOccupancyCalendar(room));

  const main = el('div', { class: 'room-rental-card-main' });
  const side = el('div', { class: 'room-rental-card-side' });

  const stateLabel = !bookable
    ? (occupied ? 'Tersewa · nonaktif (maintenance)' : 'Nonaktif (maintenance)')
    : (occupied ? 'Tersewa' : 'Kosong');
  const ident = el('div', { class: 'room-rental-ident' }, [
    el('div', { class: 'room-rental-card-num' }, String(room.number)),
    el('div', { class: 'room-rental-card-state' }, stateLabel),
  ]);

  const info = el('div', { class: 'room-rental-info' });
  const actions = el('div', { class: 'room-rental-card-actions' });

  if (occupied) {
    const billing = billingStatusText(rental);
    const paidThru = rentalPaidThroughLabel(rental);
    const hasPin = rentalHasPin(rental);
    let pinEl;
    if (!canViewRentalPin()) {
      pinEl = hasPin
        ? el('span', { class: 'pin-chip empty', title: 'PIN hanya dikirim ke email penyewa' }, 'terkirim email')
        : el('span', { class: 'pin-chip empty' }, 'belum ada');
    } else if (rental.pin) {
      pinEl = el('button', {
        class: 'pin-chip', type: 'button',
        onclick: () => copyText(rental.pin),
        title: 'Salin PIN',
      }, rental.pin);
    } else {
      pinEl = el('span', { class: 'pin-chip empty' }, 'belum ada');
    }

    info.appendChild(el('div', { class: 'room-rental-card-tenant' },
      rental.tenant_name || '—'));

    const metaBits = [];
    if (showName) metaBits.push(el('span', {}, room.name));
    metaBits.push(el('span', {
      class: billing.warn ? 'room-rental-card-warn' : 'room-rental-card-ok',
    }, billing.text));
    if (paidThru) {
      metaBits.push(el('span', { class: 'sep' }, '·'));
      metaBits.push(el('span', {}, `s/d ${paidThru}`));
    }
    info.appendChild(el('div', { class: 'room-rental-card-meta' }, metaBits));
    info.appendChild(el('div', { class: 'room-rental-card-pin' }, [
      el('span', { class: 'room-rental-card-pin-label' }, 'PIN'),
      pinEl,
    ]));

    const needsBilling = billing.warn;
    actions.appendChild(el('button', {
      class: needsBilling ? 'btn btn-sm btn-primary' : 'btn btn-sm',
      onclick: () => openBilling(rental, refresh),
    }, 'Billing'));
    actions.appendChild(buildRentalPinButton(rental, refresh));
    if (hasPin) {
      actions.appendChild(el('button', {
        class: 'btn btn-sm btn-ghost',
        onclick: () => revokePin(rental, refresh),
      }, 'Cabut'));
    }
    if (room.lock_device_id) {
      actions.appendChild(buildLockBadge(room, refresh));
    }
    const bookableBtn = roomBookableButton(room, refresh);
    if (bookableBtn) actions.appendChild(bookableBtn);

    side.appendChild(roomIconBtn('edit', 'Edit sewa',
      () => openRentalEdit(rental, refresh)));
    side.appendChild(roomIconBtn('trash', 'Hapus sewa',
      () => deleteRental(rental, refresh), true));
  } else {
    if (showName) {
      info.appendChild(el('div', { class: 'room-rental-card-meta' }, [
        el('span', {}, room.name),
      ]));
    }
    info.appendChild(el('div', { class: 'room-rental-card-vacant' },
      !bookable
        ? 'Nonaktif (maintenance) · customer tidak bisa memesan'
        : (room.lock_device_id ? 'Siap disewakan' : 'Siap disewakan · tanpa lock')));
    if (bookable) {
      actions.appendChild(el('button', {
        class: 'btn btn-sm btn-primary',
        onclick: () => openRentalForm(refresh, room.id),
      }, 'Sewa'));
    }
    if (room.lock_device_id) {
      actions.appendChild(buildLockBadge(room, refresh));
    }
    const bookableBtn = roomBookableButton(room, refresh);
    if (bookableBtn) actions.appendChild(bookableBtn);
  }

  // Keep Billing / PIN / edit actions from also opening the calendar.
  const stop = (ev) => ev.stopPropagation();
  actions.addEventListener('click', stop);
  side.addEventListener('click', stop);
  info.querySelectorAll('.pin-chip').forEach((chip) => {
    chip.addEventListener('click', stop);
  });

  const content = el('div', { class: 'room-rental-content' }, [info, actions]);
  main.appendChild(ident);
  main.appendChild(content);
  card.appendChild(main);
  if (occupied) card.appendChild(side);
  return card;
}

function rentalRow(r, refresh) {
  const hasPin = rentalHasPin(r);
  let pinEl;
  if (!canViewRentalPin()) {
    pinEl = hasPin
      ? el('span', { class: 'pin-chip empty', title: 'PIN hanya dikirim ke email penyewa' }, 'terkirim email')
      : el('span', { class: 'pin-chip empty' }, 'belum ada');
  } else if (r.pin) {
    pinEl = el('button', { class: 'pin-chip', type: 'button', onclick: () => copyText(r.pin),
      title: 'Salin PIN' }, r.pin);
  } else {
    pinEl = el('span', { class: 'pin-chip empty' }, 'belum ada');
  }

  const billing = billingStatusText(r);
  const paidThru = rentalPaidThroughLabel(r);
  const pinBtn = buildRentalPinButton(r, refresh);

  return el('div', { class: 'row' }, [
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        el('span', {}, r.tenant_name),
        rentalStatusBadge(r),
      ]),
      el('div', { class: 'row-sub' }, [
        el('span', {}, `Kamar ${r.room_number}`),
        el('span', {
          class: billing.warn ? 'room-rental-card-warn' : null,
        }, billing.text),
        paidThru ? el('span', {}, `s/d ${paidThru}`) : null,
        r.tenant_phone ? el('span', {}, r.tenant_phone) : null,
        el('span', {}, ['PIN ', pinEl]),
      ]),
    ]),
    el('div', { class: 'row-actions' }, [
      el('button', {
        class: billing.warn ? 'btn btn-sm btn-primary' : 'btn btn-sm',
        onclick: () => openBilling(r, refresh),
      }, 'Billing'),
      pinBtn,
      hasPin
        ? el('button', { class: 'btn btn-sm btn-ghost',
            onclick: () => revokePin(r, refresh) }, 'Cabut')
        : null,
      el('button', { class: 'btn btn-sm btn-ghost',
        onclick: () => openRentalEdit(r, refresh) }, 'Edit'),
      el('button', { class: 'btn btn-sm btn-danger',
        onclick: () => deleteRental(r, refresh) }, 'Hapus'),
    ]),
  ]);
}

async function openRentalForm(refresh, preselectedRoomId = null) {
  let tenantsList = [], roomsList = [];
  try {
    [tenantsList, roomsList] = await Promise.all([
      api('/api/tenants'), api('/api/rooms'),
    ]);
  } catch (e) { return toast(e.message, 'bad'); }

  if (tenantsList.length === 0) {
    return toast('Tambah penyewa dulu di menu Penyewa', 'bad');
  }
  if (roomsList.length === 0) {
    return toast('Tambah properti & kamar dulu', 'bad');
  }

  const availableTenants = tenantsList.filter((t) => !t.active_rentals);
  const busyTenants = tenantsList.filter((t) => t.active_rentals > 0);
  if (availableTenants.length === 0) {
    return toast('Semua penyewa masih punya sewa aktif. Satu penyewa hanya bisa sewa 1 kamar.', 'bad');
  }

  const vacantRooms = roomsList.filter((r) => !r.active_rental_id && isRoomBookable(r));
  const occupiedRooms = roomsList.filter((r) => r.active_rental_id);
  const inactiveRooms = roomsList.filter((r) => !isRoomBookable(r));
  if (vacantRooms.length === 0) {
    return toast(
      inactiveRooms.length
        ? 'Tidak ada kamar aktif yang kosong. Aktifkan kamar nonaktif dulu, atau kosongkan sewa.'
        : 'Semua kamar masih tersewa. Kosongkan sewa dulu.',
      'bad'
    );
  }

  const now = new Date();
  const end = rentalPeriodEnd(now, { months: 1 });

  const form = el('form', { class: 'form' }, [
    busyTenants.length > 0
      ? el('div', { class: 'hint warn' }, [
          `${busyTenants.length} penyewa disembunyikan karena masih punya sewa aktif: `,
          busyTenants.map((t) => t.full_name).join(', '),
          '.',
        ])
      : null,
    occupiedRooms.length > 0
      ? el('div', { class: 'hint' },
          `${occupiedRooms.length} kamar tersewa disembunyikan dari pilihan.`)
      : null,
    inactiveRooms.length > 0
      ? el('div', { class: 'hint' },
          `${inactiveRooms.length} kamar nonaktif (maintenance) disembunyikan dari pilihan.`)
      : null,
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Penyewa',
        el('select', { name: 'tenant_id', required: true }, [
          el('option', { value: '' }, '— pilih —'),
          ...availableTenants.map((t) => el('option', { value: String(t.id) }, t.full_name)),
        ]),
      ]),
      el('label', {}, [
        'Kamar',
        el('select', { name: 'room_id', required: true }, [
          el('option', { value: '' }, '— pilih —'),
          ...vacantRooms.map((r) => el('option', {
            value: String(r.id),
            selected: preselectedRoomId != null && Number(preselectedRoomId) === Number(r.id)
              ? 'selected'
              : null,
          },
            `${r.property_name} · ${r.number}${r.lock_device_id ? ' (ada lock)' : ' (tanpa lock)'}`)),
        ]),
      ]),
    ]),
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Mulai',
        el('input', { type: 'datetime-local', name: 'start_at',
          value: unixToInputDatetime(Math.floor(now.getTime() / 1000)), required: true }),
      ]),
      el('label', {}, [
        'Berakhir',
        el('input', { type: 'datetime-local', name: 'end_at',
          value: unixToInputDatetime(Math.floor(end.getTime() / 1000)), required: true }),
      ]),
    ]),
    el('div', { class: 'form-actions', style: { gap: '8px', flexWrap: 'wrap' } }, [
      el('button', { class: 'btn btn-sm btn-ghost', type: 'button',
        onclick: () => setQuickRange(form, { days: 1 }) }, '+1 hari'),
      el('button', { class: 'btn btn-sm btn-ghost', type: 'button',
        onclick: () => setQuickRange(form, { months: 1 }) }, '+1 bulan'),
      el('button', { class: 'btn btn-sm btn-ghost', type: 'button',
        onclick: () => setQuickRange(form, { months: 12 }) }, '+1 tahun'),
    ]),
    el('input', { type: 'hidden', name: 'billing_scheme', value: 'monthly' }),
    el('label', {}, [
      'Catatan',
      el('textarea', { name: 'notes' }, ''),
    ]),
    el('label', { style: { display:'flex', flexDirection:'row', alignItems:'center', gap:'8px' } }, [
      el('input', { type: 'checkbox', name: 'auto_pin', checked: true }),
      el('span', {}, 'Langsung generate PIN setelah sewa dibuat (kalau kamar punya lock & billing sudah lunas)'),
    ]),
  ]);

  if (preselectedRoomId) {
    const roomSel = form.querySelector('[name=room_id]');
    if (roomSel) roomSel.value = String(preselectedRoomId);
  }

  const { close } = openModal({
    title: 'Sewa baru',
    body: form,
    size: 'lg',
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button',
        onclick: async () => {
          const fd = new FormData(form);
          const body = {
            tenant_id: Number(fd.get('tenant_id')),
            room_id: Number(fd.get('room_id')),
            start_at: inputDatetimeToUnix(fd.get('start_at')),
            end_at: inputDatetimeToUnix(fd.get('end_at')),
            notes: (fd.get('notes') || '').trim() || null,
            billing_scheme: (fd.get('billing_scheme') || 'monthly').trim(),
          };
          if (!body.tenant_id || !body.room_id) return toast('Pilih penyewa & kamar', 'bad');
          if (!body.start_at || !body.end_at) return toast('Tanggal wajib diisi', 'bad');
          if (body.end_at <= body.start_at) return toast('Tanggal akhir harus setelah mulai', 'bad');
          const autoPin = !!form.elements['auto_pin'].checked;
          try {
            const rental = await api('/api/rentals', { method: 'POST', body });
            toast('Sewa dibuat');
            if (autoPin) {
              if (!rental.lock_device_id) {
                toast('Sewa OK — kamar belum punya lock, PIN tidak dibuat', 'warn');
              } else if (Number(rental.billing_outstanding) > 0) {
                toast(
                  'Sewa OK — PIN belum dibuat karena periode berjalan belum dibayar. ' +
                    'Catat pembayaran di Billing, lalu klik "Buat PIN".',
                  'warn'
                );
              } else {
                try {
                  const r = await api(`/api/rentals/${rental.id}/generate-pin`, { method: 'POST', body: {} });
                  toastPinGenerateResult(r);
                } catch (e) {
                  toast(`Sewa OK, tapi PIN gagal: ${e.message}`, 'warn');
                }
              }
            }
            close(); refresh();
          } catch (e) { toast(e.message, 'bad'); }
        } }, 'Simpan'),
    ],
  });
}

function setQuickRange(form, period) {
  const startVal = form.elements['start_at'].value;
  const start = startVal ? new Date(startVal) : new Date();
  if (!startVal) {
    form.elements['start_at'].value = unixToInputDatetime(Math.floor(start.getTime() / 1000));
  }
  const end = rentalPeriodEnd(start, period);
  form.elements['end_at'].value = unixToInputDatetime(Math.floor(end.getTime() / 1000));
  const schemeEl = form.elements['billing_scheme'];
  if (schemeEl) schemeEl.value = periodToBillingScheme(period);
}

function openRentalEdit(r, refresh) {
  const form = el('form', { class: 'form' }, [
    el('div', { class: 'hint' }, [
      el('strong', {}, r.tenant_name), ' · ', r.property_name, ' Kamar ', r.room_number,
    ]),
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Mulai',
        el('input', { type: 'datetime-local', name: 'start_at',
          value: unixToInputDatetime(r.start_at), required: true }),
      ]),
      el('label', {}, [
        'Berakhir',
        el('input', { type: 'datetime-local', name: 'end_at',
          value: unixToInputDatetime(r.end_at), required: true }),
      ]),
    ]),
    el('label', {}, [
      'Status',
      el('select', { name: 'status' }, [
        el('option', { value: 'active', selected: r.status === 'active' ? 'selected' : null }, 'aktif'),
        el('option', { value: 'expired', selected: r.status === 'expired' ? 'selected' : null }, 'berakhir'),
        el('option', { value: 'cancelled', selected: r.status === 'cancelled' ? 'selected' : null }, 'dibatalkan'),
      ]),
    ]),
    el('label', {}, [
      'Catatan',
      el('textarea', { name: 'notes' }, r.notes || ''),
    ]),
    r.pin && canViewRentalPin() ? el('div', { class: 'hint warn' }, [
      'PIN saat ini: ', el('strong', {}, r.pin),
      '. Setelah ubah periode, klik ', el('em', {}, '"PIN baru"'),
      ' di kartu kamar agar PIN sinkron dengan periode baru.',
    ]) : rentalHasPin(r) ? el('div', { class: 'hint warn' }, [
      'PIN aktif sudah terpasang. Setelah ubah periode, klik ',
      el('em', {}, '"PIN baru"'),
      ' agar periode PIN sinkron (kode dikirim ke email penyewa).',
    ]) : null,
  ]);
  const { close } = openModal({
    title: 'Edit sewa',
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button',
        onclick: async () => {
          const fd = new FormData(form);
          const body = {
            start_at: inputDatetimeToUnix(fd.get('start_at')),
            end_at: inputDatetimeToUnix(fd.get('end_at')),
            status: fd.get('status'),
            notes: (fd.get('notes') || '').trim() || null,
          };
          if (body.end_at <= body.start_at) return toast('Tanggal akhir harus setelah mulai', 'bad');
          try {
            await api(`/api/rentals/${r.id}`, { method: 'PATCH', body });
            toast('Sewa diperbarui');
            close(); refresh();
          } catch (e) { toast(e.message, 'bad'); }
        } }, 'Simpan'),
    ],
  });
}

async function generatePin(r, refresh) {
  if (!r.lock_device_id) {
    return toast('Kamar belum di-assign smartlock. Assign dulu di menu Smartlock.', 'bad');
  }
  if (!canViewRentalPin()) {
    return regeneratePinToEmail(r, refresh);
  }
  openPinDialog(r, refresh);
}

/** Operator: regenerate tanpa melihat PIN — langsung ke email penyewa. */
async function regeneratePinToEmail(r, refresh) {
  const email = (r.tenant_email || '').trim();
  if (!email) {
    return toast(
      'Penyewa belum punya email. Lengkapi email di menu Penyewa dulu — PIN hanya dikirim via email.',
      'bad'
    );
  }
  const verb = rentalHasPin(r) ? 'Regenerate' : 'Buat';
  const ok = await confirmDialog({
    title: `${verb} PIN?`,
    message:
      `PIN baru akan dipasang di lock dan dikirim ke email ${email}.\n\n` +
      'Anda tidak akan melihat kode PIN.',
    okLabel: `${verb} & kirim email`,
  });
  if (!ok) return;
  toast('Mengirim PIN ke lock & email…', 'warn');
  try {
    const updated = await api(`/api/rentals/${r.id}/generate-pin`, {
      method: 'POST',
      body: {},
    });
    toastPinGenerateResult(updated);
    refresh();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

/** Toast hasil generate PIN — sembunyikan angka kalau operator. */
function toastPinGenerateResult(updated) {
  const hidePin = !canViewRentalPin() || !updated.pin;
  const pinBit = hidePin ? 'PIN baru' : `PIN ${updated.pin}`;

  if (updated.pin_email_sent) {
    const to = updated.tenant_email ? ` ke ${updated.tenant_email}` : '';
    if (updated.warning) toast(`${pinBit} dikirim email${to} — ${updated.warning}`, 'warn');
    else toast(`${pinBit} dikirim ke email penyewa${to}`);
    return;
  }
  if (updated.pin_email_error) {
    toast(
      `${pinBit} di lock OK, tapi email gagal: ${updated.pin_email_error}`,
      'warn'
    );
    return;
  }
  if (updated.warning) {
    toast(`${pinBit} — ${updated.warning}`, 'warn');
  } else if (updated.gate_pin_synced === 'scheduled' || updated.gate_pin_synced === 'pending') {
    toast(`${pinBit} dikirim ke lock kamar; reader gerbang sinkron otomatis`);
  } else if (updated.gate_pin_synced === false) {
    toast(`${pinBit} ke lock kamar OK, reader gerbang GAGAL sinkron`, 'warn');
  } else if (updated.gate_pin_synced) {
    toast(`${pinBit} dikirim ke lock kamar & reader gerbang`);
  } else {
    toast(`${pinBit} dikirim ke lock kamar`);
  }
}

// Random N-digit PIN using crypto, for the "Acak" button.
function randomPin(digits) {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const mod = 10 ** digits;
  return String(buf[0] % mod).padStart(digits, '0');
}

// Default policy if the API call fails (Tuya-compatible) — keeps the
// dialog usable even when /pin-policy is unreachable.
const DEFAULT_PIN_POLICY = { min: 7, max: 7, generated: 7, platform: 'tuya' };

async function openPinDialog(r, refresh) {
  // Ambil PIN policy dari server berdasarkan platform lock yang assigned.
  // Tuya = exactly 7, TTLock = 4-6 (default 6). Fallback ke default
  // kalau call gagal supaya dialog tetap bisa dibuka.
  let policy = DEFAULT_PIN_POLICY;
  try {
    policy = await api(`/api/smartlocks/${encodeURIComponent(r.lock_device_id)}/pin-policy`);
  } catch (e) {
    // Best-effort — fallback ke default. Validation di server tetap jalan.
    console.warn('PIN policy fetch failed, using default:', e.message);
  }

  const verb = rentalHasPin(r) ? 'Regenerate' : 'Buat';
  const initial = randomPin(policy.generated);

  const lengthLabel = policy.min === policy.max
    ? `${policy.min} digit`
    : `${policy.min}-${policy.max} digit`;

  const input = el('input', {
    name: 'pin',
    value: initial,
    inputmode: 'numeric',
    pattern: `\\d{${policy.min},${policy.max}}`,
    maxlength: policy.max,
    minlength: policy.min,
    required: true,
    autocomplete: 'off',
    style: {
      fontFamily: '"JetBrains Mono", ui-monospace, monospace',
      fontSize: '18px',
      letterSpacing: '6px',
      textAlign: 'center',
      fontWeight: '700',
    },
  });

  const sanitize = () => {
    input.value = input.value.replace(/\D/g, '').slice(0, policy.max);
  };
  input.addEventListener('input', sanitize);

  const form = el('form', { class: 'form',
    onsubmit: (ev) => { ev.preventDefault(); submit(); },
  }, [
    el('div', { class: 'hint' }, [
      el('strong', {}, r.tenant_name),
      ' · ', r.property_name, ' Kamar ', r.room_number,
      el('br'),
      'Periode PIN: ',
      el('strong', {}, `${fmtDate(r.start_at, false)} → ${fmtDate(r.end_at, false)}`),
      el('br'),
      'Platform lock: ', el('strong', {}, platformLabel(policy.platform)),
      r.pin
        ? el('div', { style: { marginTop: '6px' } }, [
            'PIN lama ', el('strong', {}, r.pin),
            ' akan dihapus dari lock dan diganti PIN baru.',
          ])
        : null,
    ]),
    el('label', {}, [
      `PIN ${lengthLabel}`,
      input,
      el('div', { style: { fontSize: '11.5px', color: 'var(--text-mute)', marginTop: '6px' } },
        policy.min === policy.max
          ? `Default sudah diisi acak (${policy.generated} digit). Edit langsung kalau mau pakai PIN custom.`
          : `Default sudah diisi acak (${policy.generated} digit). Edit langsung — terima ${lengthLabel}.`),
    ]),
    el('div', { class: 'form-actions' }, [
      el('button', { type: 'button', class: 'btn btn-ghost btn-sm',
        onclick: () => { input.value = randomPin(policy.generated); input.focus(); } },
        'Acak ulang'),
    ]),
  ]);

  let submitting = false;
  const submitBtn = el('button', { class: 'btn btn-primary', type: 'button' },
    `${verb} & kirim ke lock`);

  const { close } = openModal({
    title: `${verb} PIN`,
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      submitBtn,
    ],
  });

  const lengthRegex = new RegExp(`^\\d{${policy.min},${policy.max}}$`);

  async function submit() {
    if (submitting) return;
    const pin = input.value.trim();
    if (!lengthRegex.test(pin)) {
      return toast(`PIN harus ${lengthLabel} angka`, 'bad');
    }
    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Mengirim ke lock…';
    try {
      const updated = await api(`/api/rentals/${r.id}/generate-pin`, {
        method: 'POST',
        body: { pin },
      });
      toastPinGenerateResult(updated);
      close();
      refresh();
    } catch (e) {
      toast(e.message, 'bad');
      submitBtn.disabled = false;
      submitBtn.textContent = `${verb} & kirim ke lock`;
      submitting = false;
    }
  }
  submitBtn.addEventListener('click', submit);
  setTimeout(() => input.focus(), 50);
}

async function revokePin(r, refresh) {
  const ok = await confirmDialog({
    title: 'Cabut PIN?',
    message: 'PIN saat ini akan dihapus dari lock. Sewa tetap aktif.',
    danger: true, okLabel: 'Cabut PIN',
  });
  if (!ok) return;
  try {
    const updated = await api(`/api/rentals/${r.id}/revoke-pin`, { method: 'POST', body: {} });
    if (updated.warning) toast(updated.warning, 'warn');
    else if (updated.gate_pin_revoked) toast('PIN dicabut dari lock kamar & reader gerbang');
    else toast('PIN dicabut dari lock kamar');
    refresh();
    return;
  } catch (e) {
    // Saat lock tidak merespons, tawarkan force-clear (hapus catatan
    // lokal saja, PIN tetap aktif di lock sampai end_at).
    const forceOk = await confirmDialog({
      title: 'Lock tidak merespons',
      message:
        `${e.message}\n\nKlik "Paksa cabut" untuk menghapus catatan PIN dari sistem ` +
        `saja (PIN tetap berlaku di lock sampai tanggal akhir sewa). ` +
        `Pilih "Batal" untuk coba lagi nanti setelah lock dibangunkan.`,
      danger: true,
      okLabel: 'Paksa cabut (lokal saja)',
      cancelLabel: 'Batal',
    });
    if (!forceOk) return;
    try {
      const updated = await api(`/api/rentals/${r.id}/revoke-pin?force=1`, { method: 'POST', body: {} });
      toast(
        updated.gate_pin_revoked
          ? 'Catatan PIN dihapus (kamar & gerbang; PIN fisik expire otomatis)'
          : 'Catatan PIN dihapus (PIN fisik akan otomatis expire)'
      );
      refresh();
    } catch (e2) { toast(e2.message, 'bad'); }
  }
}

async function deleteRental(r, refresh) {
  const ok = await confirmDialog({
    title: 'Hapus sewa?',
    message:
      `Sewa "${r.tenant_name}" di kamar ${r.room_number} akan dikosongkan. ` +
      'PIN dicabut dari lock. Kamar bisa disewa lagi. ' +
      'Riwayat pembayaran tetap tersimpan sampai penyewa dihapus.',
    danger: true,
    okLabel: 'Hapus',
  });
  if (!ok) return;
  try {
    const res = await api(`/api/rentals/${r.id}`, { method: 'DELETE' });
    if (rentalHasPin(r) && res.pin_revoked) {
      toast('Kamar dikosongkan & PIN dicabut');
    } else if (rentalHasPin(r)) {
      toast('Kamar dikosongkan — PIN dicabut dari catatan (lock tidak terjangkau)', 'warn');
    } else {
      toast('Kamar dikosongkan');
    }
    refresh();
  } catch (e) { toast(e.message, 'bad'); }
}

// ---------- Billing & Payments ----------

const SCHEME_LABEL = {
  daily:   'Harian',
  monthly: 'Bulanan',
  yearly:  'Tahunan',
};

const PAYMENT_METHODS = ['Tunai', 'Transfer Bank', 'QRIS', 'E-wallet', 'Lainnya'];

function billingApiBase(ctx) {
  if (ctx.tenantId) return `/api/tenants/${ctx.tenantId}`;
  return `/api/rentals/${ctx.rentalId}`;
}

async function openBillingDialog(ctx, refreshList) {
  const apiBase = billingApiBase(ctx);
  const body = el('div', {}, [
    el('div', { class: 'page-loading' }, 'Memuat tagihan…'),
  ]);
  const { close } = openModal({
    title: `Billing · ${ctx.tenantName}`,
    body,
    size: 'lg',
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button',
        onclick: () => { close(); if (refreshList) refreshList(); } }, 'Tutup'),
    ],
  });

  let activeScheme = null;
  await reload();

  async function reload() {
    body.innerHTML = '<div class="page-loading">Memuat tagihan…</div>';
    try {
      const data = await api(`${apiBase}/billing`);
      body.innerHTML = '';
      body.appendChild(renderBillingBody(data, {
        onPayPeriod: (period) => openPaymentForm(data, period, () => reload(), apiBase),
        onQrisPeriod: (period) => openQrisPayment(data, period, () => reload(), apiBase),
        onQrisWa: (period) => sendQrisToWhatsApp(data, period, apiBase),
        onAddPeriod: async () => {
          try {
            await api(`${apiBase}/billing/add-period`, { method: 'POST', body: {} });
            toast('Periode berikutnya ditambahkan');
            reload();
          } catch (e) { toast(e.message, 'bad'); }
        },
        onDeletePayment: (p) => deletePayment(p, () => reload()),
      }));
    } catch (e) {
      body.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  }
}

async function openBilling(r, refreshList) {
  openBillingDialog({
    tenantId: r.tenant_id,
    rentalId: r.id,
    tenantName: r.tenant_name,
  }, refreshList);
}

async function openBillingForTenant(t, refresh) {
  if (!t.active_rental_id) {
    return toast('Penyewa belum punya sewa aktif. Buat sewa dulu di Manajemen Sewa.', 'bad');
  }
  openBillingDialog({ tenantId: t.id, tenantName: t.full_name }, refresh);
}

async function openTenantPaymentHistory(t, refresh) {
  const body = el('div', {}, [
    el('div', { class: 'page-loading' }, 'Memuat riwayat…'),
  ]);
  const { close } = openModal({
    title: `Riwayat Pembayaran · ${t.full_name}`,
    body,
    size: 'lg',
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Tutup'),
    ],
  });

  async function reload() {
    body.innerHTML = '<div class="page-loading">Memuat riwayat…</div>';
    try {
      const data = await api(`/api/tenants/${t.id}/payments`);
      body.innerHTML = '';
      if (!data.payments.length) {
        body.appendChild(el('div', { class: 'empty' },
          'Belum ada pembayaran tercatat untuk penyewa ini.'));
        return;
      }
      body.appendChild(el('div', { class: 'hint' },
        `${data.count} pembayaran — termasuk sewa lama & kamar sebelumnya.`));
      body.appendChild(el('div', { style: { height: '10px' } }));
      body.appendChild(el('div', { class: 'list' },
        data.payments.map((p) => tenantPaymentRow(p, () => reload()))));
    } catch (e) {
      body.innerHTML =
        `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  }

  await reload();
}

function periodStatusBadge(period) {
  if (period.status === 'paid') {
    return el('span', { class: 'badge badge-good' }, 'Lunas');
  }
  if (period.status === 'partial') {
    return el('span', { class: 'badge badge-warn' }, 'Sebagian');
  }
  if (!period.can_pay) {
    return el('span', { class: 'badge badge-mute' }, 'Menunggu periode sebelumnya');
  }
  return el('span', { class: 'badge badge-bad' }, 'Belum bayar');
}

function fmtPeriodRange(startAt, endAt) {
  return `${fmtDate(startAt, false)} → ${fmtDate(endAt - 1, false)}`;
}

function billingInfoCard(label, value) {
  return el('div', { class: 'card' }, [
    el('div', { class: 'card-body', style: { padding: '12px 14px' } }, [
      el('div', { style: { fontSize: '12px', color: 'var(--text-mute)', fontWeight: '500', marginBottom: '4px' } }, label),
      el('div', { style: { fontWeight: '600', fontSize: '15px' } }, value),
    ]),
  ]);
}

function renderBillingBody(data, handlers) {
  const {
    rental, room_prices, periods = [], active_scheme,
    total, total_paid, outstanding, payment_status, payments = [],
    paid_through_at, current_period_paid,
  } = data;

  const statusBadge = (() => {
    if (payment_status === 'no_price')
      return el('span', { class: 'badge badge-mute' }, 'harga belum diset');
    if (current_period_paid)
      return el('span', { class: 'badge badge-good' }, 'Periode berjalan lunas');
    return el('span', { class: 'badge badge-warn' }, 'Periode berjalan belum lunas');
  })();

  const roomLabel = `${rental.property_name} · ${rental.room_number}${rental.room_name ? ` (${rental.room_name})` : ''}`;
  const schemeLabel = SCHEME_LABEL[active_scheme] || '—';
  const schemePrice = active_scheme && room_prices[active_scheme] != null
    ? fmtRupiah(room_prices[active_scheme])
    : '—';

  const header = el('div', { style: { display: 'grid', gap: '10px' } }, [
    el('div', { class: 'form-row' }, [
      billingInfoCard('Penyewa', rental.tenant_name),
      billingInfoCard('Kamar', roomLabel),
    ]),
    el('div', { class: 'form-row' }, [
      billingInfoCard('Mulai sewa', fmtDate(rental.start_at, false)),
      billingInfoCard('Aktif s/d', paid_through_at ? fmtDate(paid_through_at - 1, false) : '—'),
    ]),
    el('div', { class: 'form-row' }, [
      billingInfoCard('Skema tagihan', schemeLabel),
      billingInfoCard('Tarif per periode', schemePrice),
    ]),
  ]);

  const periodsBody = periods.length === 0
    ? el('div', { class: 'empty' }, 'Set harga kamar dulu untuk menagih per periode.')
    : el('div', { class: 'list' }, periods.map((p) =>
        periodBillingRow(p, handlers.onPayPeriod, handlers.onQrisPeriod, handlers.onQrisWa)));

  const periodsCard = el('div', { class: 'card' }, [
    el('div', { class: 'card-head' }, [
      el('h3', { class: 'card-title' }, 'Periode Tagihan'),
      el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, [
        statusBadge,
        periods.length > 0
          ? el('button', { class: 'btn btn-sm btn-ghost', type: 'button',
              onclick: () => handlers.onAddPeriod() }, '+ Tambah Periode')
          : null,
      ]),
    ]),
    el('div', { class: 'card-body' }, [periodsBody]),
  ]);

  const totalsCard = el('div', { class: 'card' }, [
    el('div', { class: 'card-head' }, [
      el('h3', { class: 'card-title' }, 'Ringkasan'),
    ]),
    el('div', { class: 'card-body' }, [
      el('div', { class: 'list' }, [
        kvRow('Total periode tampil', total > 0 ? fmtRupiah(total) : '—'),
        kvRow('Sudah dibayar', fmtRupiah(total_paid)),
        kvRow(outstanding > 0 ? 'Sisa tagihan' : 'Sisa', fmtRupiah(outstanding)),
      ]),
    ]),
  ]);

  const payListBody = payments.length === 0
    ? el('div', { class: 'empty' }, 'Belum ada pembayaran tercatat.')
    : el('div', { class: 'list' },
        payments.map((p) => paymentRow(p, handlers.onDeletePayment)));

  const payCard = el('div', { class: 'card' }, [
    el('div', { class: 'card-head' }, [
      el('h3', { class: 'card-title' }, `Riwayat Pembayaran (${payments.length})`),
    ]),
    el('div', { class: 'card-body' }, [payListBody]),
  ]);

  return el('div', {}, [
    header,
    el('div', { style: { height: '14px' } }),
    periodsCard,
    el('div', { style: { height: '14px' } }),
    totalsCard,
    el('div', { style: { height: '14px' } }),
    payCard,
  ]);
}

function periodBillingRow(period, onPay, onQris, onQrisWa) {
  const tags = [];
  if (period.is_current) tags.push(el('span', { class: 'badge badge-info' }, 'Berjalan'));
  if (period.is_next) tags.push(el('span', { class: 'badge badge-mute' }, 'Berikutnya'));

  return el('div', { class: 'row' }, [
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        el('span', {}, period.label),
        ...tags,
        periodStatusBadge(period),
      ]),
      el('div', { class: 'row-sub' }, [
        el('span', {}, fmtPeriodRange(period.start_at, period.end_at)),
        el('span', {}, [
          el('strong', {}, 'Tagihan: '), fmtRupiah(period.amount),
          period.paid > 0 ? ` · dibayar ${fmtRupiah(period.paid)}` : '',
          period.outstanding > 0 ? ` · sisa ${fmtRupiah(period.outstanding)}` : '',
        ]),
      ]),
    ]),
    el('div', { class: 'row-actions' }, [
      period.can_pay
        ? el('button', { class: 'btn btn-sm btn-ghost', type: 'button',
            onclick: () => onQrisWa && onQrisWa(period) }, 'Kirim QRIS ke WA')
        : null,
      period.can_pay
        ? el('button', { class: 'btn btn-sm btn-ghost', type: 'button',
            onclick: () => onQris && onQris(period) }, 'Generate QRIS')
        : null,
      period.can_pay
        ? el('button', { class: 'btn btn-sm btn-primary', type: 'button',
            onclick: () => onPay(period) },
            period.outstanding < period.amount ? 'Lunasi' : 'Bayar')
        : el('button', {
            class: 'btn btn-sm',
            type: 'button',
            disabled: 'disabled',
            style: { opacity: '0.45', cursor: 'not-allowed' },
          }, period.status === 'paid' ? 'Lunas' : 'Tunggu'),
    ].filter(Boolean)),
  ]);
}

function unitLabel(period) {
  return period === 'daily' ? 'hari' : period === 'monthly' ? 'bulan' : 'tahun';
}

function paymentRow(p, onDelete) {
  return el('div', { class: 'row' }, [
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        el('span', {}, fmtRupiah(p.amount)),
        p.method ? el('span', { class: 'badge badge-info' }, p.method) : null,
      ]),
      el('div', { class: 'row-sub' }, [
        el('span', {}, [el('strong', {}, 'Tanggal bayar: '), fmtDate(p.paid_at, false)]),
        p.room_label
          ? el('span', {}, [el('strong', {}, 'Kamar: '), p.room_label])
          : null,
        p.period_start_at && p.period_end_at
          ? el('span', {}, [
              el('strong', {}, 'Periode: '),
              fmtBillingPeriod(p.period_start_at, p.period_end_at),
            ])
          : null,
        p.notes ? el('span', {}, p.notes) : null,
      ].filter(Boolean)),
    ]),
    el('div', { class: 'row-actions' }, [
      el('button', { class: 'btn btn-sm btn-danger', type: 'button',
        onclick: () => onDelete(p) }, 'Hapus'),
    ]),
  ]);
}

function tenantPaymentRow(p, onRefresh) {
  return el('div', { class: 'row' }, [
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        el('span', { style: { fontWeight: '700' } }, fmtRupiah(p.amount)),
        p.method ? el('span', { class: 'badge badge-info' }, p.method) : null,
        el('span', { class: 'badge badge-mute' }, fmtDate(p.paid_at, false)),
      ]),
      el('div', { class: 'row-sub' }, [
        p.room_label
          ? el('span', {}, [el('strong', {}, 'Kamar: '), p.room_label])
          : null,
        p.period_start_at && p.period_end_at
          ? el('span', {}, [
              el('strong', {}, 'Periode: '),
              fmtBillingPeriod(p.period_start_at, p.period_end_at),
            ])
          : null,
        p.notes ? el('span', {}, p.notes) : null,
      ].filter(Boolean)),
    ]),
    el('div', { class: 'row-actions' }, [
      el('button', { class: 'btn btn-sm btn-danger', type: 'button',
        onclick: () => deletePayment(p, onRefresh) }, 'Hapus'),
    ]),
  ]);
}

function openPaymentForm(billing, period, onSaved, apiBase = null) {
  const suggested = period ? period.outstanding : billing.outstanding;
  const todayInput = unixToInputDatetime(Math.floor(Date.now() / 1000));
  const periodNote = period
    ? `${period.label} (${fmtPeriodRange(period.start_at, period.end_at)})`
    : null;
  const payUrl = apiBase
    ? `${apiBase}/payments`
    : `/api/rentals/${billing.rental.id}/payments`;

  const form = el('form', { class: 'form' }, [
    el('div', { class: 'hint' }, [
      el('strong', {}, billing.rental.tenant_name),
      ' · ', billing.rental.property_name, ' Kamar ', billing.rental.room_number,
      periodNote ? el('br') : null,
      periodNote ? el('span', {}, ['Periode: ', el('strong', {}, periodNote)]) : null,
      el('br'),
      'Nominal periode ini: ',
      el('strong', {}, fmtRupiah(suggested)),
    ]),
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Nominal',
        moneyInput({ name: 'amount', value: suggested, required: true, min: 1 }),
      ]),
      el('label', {}, [
        'Tanggal bayar',
        el('input', {
          type: 'datetime-local',
          name: 'paid_at',
          value: todayInput,
          required: true,
        }),
      ]),
    ]),
    el('label', {}, [
      'Metode',
      el('select', { name: 'method' }, [
        el('option', { value: '' }, '— pilih —'),
        ...PAYMENT_METHODS.map((m) => el('option', { value: m }, m)),
      ]),
    ]),
    el('label', {}, [
      'Catatan',
      el('textarea', { name: 'notes', placeholder: 'mis. transfer BCA via Mira, ref #1234' }),
    ]),
  ]);

  const { close } = openModal({
    title: 'Catat Pembayaran',
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button',
        onclick: async () => {
          const fd = new FormData(form);
          const amount = parseRupiahInput(fd.get('amount'));
          if (!Number.isFinite(amount) || amount <= 0) {
            return toast('Nominal harus angka > 0', 'bad');
          }
          const paidAt = inputDatetimeToUnix(fd.get('paid_at'));
          if (!paidAt) return toast('Tanggal bayar wajib', 'bad');
          const body = {
            amount,
            paid_at: paidAt,
            method: (fd.get('method') || '').trim() || null,
            notes: [
              period ? `[${period.label}]` : null,
              (fd.get('notes') || '').trim() || null,
            ].filter(Boolean).join(' ') || null,
          };
          try {
            await api(payUrl, { method: 'POST', body });
            toast('Pembayaran tercatat');
            close();
            if (onSaved) onSaved();
          } catch (e) { toast(e.message, 'bad'); }
        } }, 'Simpan'),
    ],
  });
}

async function ensureQrisIntent(billing, period, apiBase = null) {
  const qrisUrl = apiBase
    ? `${apiBase}/payments/qris`
    : `/api/rentals/${billing.rental.id}/payments/qris`;
  return api(qrisUrl, {
    method: 'POST',
    body: {
      period_index: period.index,
      amount: period.outstanding,
    },
  });
}

function buildQrisWhatsAppCaption(billing, period, intent) {
  const rental = billing.rental || {};
  const range = fmtPeriodRange(period.start_at, period.end_at);
  return [
    `Halo ${rental.tenant_name || 'Penyewa'},`,
    '',
    'Berikut tagihan sewa Anda (QRIS terlampir sebagai gambar):',
    `• Properti: ${rental.property_name || '—'}`,
    `• Kamar: ${rental.room_number || '—'}${rental.room_name ? ` (${rental.room_name})` : ''}`,
    `• Periode: ${period.label} (${range})`,
    `• Nominal: ${fmtRupiah(intent.amount || period.outstanding)}`,
    '',
    'Silakan scan QRIS pada gambar dengan e-wallet / m-banking.',
    'Terima kasih.',
  ].join('\n');
}

function openWhatsAppWithMessage(phone, message) {
  const wa = normalizePhoneForWa(phone);
  if (!wa || wa.length < 8) {
    throw new Error('Nomor WhatsApp penyewa tidak valid. Lengkapi di data Penyewa.');
  }
  const url = `https://wa.me/${wa}?text=${encodeURIComponent(message)}`;
  window.open(url, '_blank', 'noopener');
}

function downloadBlobFile(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * Build a single PNG (tagihan + QR) so WhatsApp receives an actual image,
 * not a plain URL. QR bytes come from our same-origin proxy (avoids CORS).
 */
async function buildQrisShareImage(billing, period, intent) {
  const orderId = intent.order_id;
  const res = await fetch(
    `/api/payments/qris/${encodeURIComponent(orderId)}/image`,
    { credentials: 'same-origin' }
  );
  if (!res.ok) {
    throw new Error('Gagal mengambil gambar QRIS dari server');
  }
  const qrBlob = await res.blob();
  const qrBitmap = await createImageBitmap(qrBlob);

  const rental = billing.rental || {};
  const W = 720;
  const pad = 36;
  const qrSize = 420;
  const lines = [
    'TAGIHAN SEWA · QRIS',
    rental.tenant_name || 'Penyewa',
    `${rental.property_name || '—'} · Kamar ${rental.room_number || '—'}`,
    `${period.label} · ${fmtPeriodRange(period.start_at, period.end_at)}`,
    fmtRupiah(intent.amount || period.outstanding),
  ];

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const headerH = 56;
  const lineH = 34;
  const textBlockH = 28 + lines.length * lineH;
  const footerH = 56;
  const H = pad + headerH + textBlockH + qrSize + 24 + footerH + pad;
  canvas.width = W;
  canvas.height = H;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  // accent bar
  ctx.fillStyle = '#0f766e';
  ctx.fillRect(0, 0, W, 8);

  let y = pad + 8;
  ctx.fillStyle = '#0f766e';
  ctx.font = '700 28px system-ui, Segoe UI, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(lines[0], W / 2, y + 28);
  y += headerH;

  ctx.fillStyle = '#111827';
  ctx.font = '600 26px system-ui, Segoe UI, sans-serif';
  ctx.fillText(lines[1], W / 2, y + 24);
  y += lineH + 4;

  ctx.fillStyle = '#374151';
  ctx.font = '500 20px system-ui, Segoe UI, sans-serif';
  ctx.fillText(lines[2], W / 2, y + 22);
  y += lineH;

  ctx.fillText(lines[3], W / 2, y + 22);
  y += lineH + 6;

  ctx.fillStyle = '#0f766e';
  ctx.font = '700 32px system-ui, Segoe UI, sans-serif';
  ctx.fillText(lines[4], W / 2, y + 26);
  y += lineH + 20;

  const qrX = Math.round((W - qrSize) / 2);
  ctx.fillStyle = '#f3f4f6';
  ctx.fillRect(qrX - 12, y - 12, qrSize + 24, qrSize + 24);
  ctx.drawImage(qrBitmap, qrX, y, qrSize, qrSize);
  y += qrSize + 28;

  ctx.fillStyle = '#6b7280';
  ctx.font = '500 18px system-ui, Segoe UI, sans-serif';
  ctx.fillText('Scan QRIS dengan e-wallet / m-banking', W / 2, y);

  qrBitmap.close?.();

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Gagal membuat gambar QRIS'))),
      'image/png'
    );
  });
  const safeLabel = String(period.label || 'qris').replace(/[^\w.-]+/g, '-');
  return new File([blob], `QRIS-${safeLabel}.png`, { type: 'image/png' });
}

async function shareQrisImageToWhatsApp(billing, period, intent, phone) {
  const caption = buildQrisWhatsAppCaption(billing, period, intent);
  const file = await buildQrisShareImage(billing, period, intent);

  // Prefer native share sheet with the PNG file (image appears in chat).
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        files: [file],
        title: `QRIS · ${period.label}`,
        text: caption,
      });
      return { mode: 'share' };
    } catch (err) {
      if (err && err.name === 'AbortError') return { mode: 'cancelled' };
      // fall through to download + wa.me
    }
  }

  // Desktop / unsupported: download the image, open the tenant's WA chat.
  downloadBlobFile(file, file.name);
  openWhatsAppWithMessage(phone, caption);
  return { mode: 'download' };
}

async function sendQrisToWhatsApp(billing, period, apiBase = null) {
  const phone = billing.rental && billing.rental.tenant_phone;
  if (!phone) {
    return toast('Nomor WhatsApp penyewa belum diisi. Lengkapi di data Penyewa.', 'bad');
  }
  try {
    toast('Menyiapkan gambar QRIS…', 'warn');
    const intent = await ensureQrisIntent(billing, period, apiBase);
    if (!intent.qr_url || intent.paid || intent.status !== 'pending') {
      return toast(
        intent.paid
          ? 'Periode ini sudah lunas.'
          : 'QRIS tidak tersedia (kedaluwarsa atau gagal). Coba Generate QRIS lagi.',
        'bad'
      );
    }
    const result = await shareQrisImageToWhatsApp(billing, period, intent, phone);
    if (result.mode === 'share') {
      toast('Gambar QRIS siap dibagikan ke WhatsApp');
    } else if (result.mode === 'download') {
      toast('Gambar QR diunduh — lampirkan di chat WhatsApp yang terbuka', 'warn');
    }
  } catch (e) {
    toast(e.message, 'bad');
  }
}

async function openQrisPayment(billing, period, onSaved, apiBase = null) {
  const body = el('div', { class: 'form' }, [
    el('div', { class: 'page-loading' }, 'Membuat QRIS…'),
  ]);
  let pollTimer = null;
  let currentIntent = null;
  const stopPoll = () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  };
  const { close } = openModal({
    title: 'Bayar dengan QRIS',
    body,
    size: 'md',
    onClose: stopPoll,
    footer: [
      el('button', {
        class: 'btn btn-ghost',
        type: 'button',
        id: 'qris-wa-btn',
        disabled: 'disabled',
        onclick: async () => {
          if (!currentIntent || !currentIntent.qr_url) return;
          await sendQrisToWhatsApp(billing, period, apiBase);
        },
      }, 'Kirim QRIS ke WA'),
      el('button', { class: 'btn btn-ghost', type: 'button',
        onclick: () => { stopPoll(); close(); } }, 'Tutup'),
    ],
  });

  let intent;
  try {
    intent = await ensureQrisIntent(billing, period, apiBase);
    currentIntent = intent;
  } catch (e) {
    body.innerHTML = '';
    body.appendChild(el('div', { class: 'empty', style: { color: 'var(--bad)' } },
      e.message));
    return;
  }

  function setWaEnabled(enabled) {
    const btn = document.getElementById('qris-wa-btn');
    if (!btn) return;
    if (enabled) btn.removeAttribute('disabled');
    else btn.setAttribute('disabled', 'disabled');
  }

  function renderIntent(data) {
    currentIntent = data;
    body.innerHTML = '';
    const statusLabel = data.paid
      ? 'Lunas'
      : data.status === 'expire'
        ? 'Kedaluwarsa'
        : data.status === 'pending'
          ? 'Menunggu pembayaran'
          : data.status;
    const statusBadge = el('span', {
      class: `badge ${data.paid ? 'badge-good' : data.status === 'expire' ? 'badge-bad' : 'badge-warn'}`,
    }, statusLabel);

    body.appendChild(el('div', { class: 'hint' }, [
      el('strong', {}, billing.rental.tenant_name),
      ' · ', period.label,
      el('br'),
      'Nominal: ', el('strong', {}, fmtRupiah(data.amount)),
      ' · ', statusBadge,
    ]));

    if (data.qr_url && !data.paid && data.status === 'pending') {
      setWaEnabled(true);
      body.appendChild(el('div', {
        style: {
          display: 'flex',
          justifyContent: 'center',
          padding: '16px 0 8px',
        },
      }, [
        el('img', {
          src: `/api/payments/qris/${encodeURIComponent(data.order_id)}/image`,
          alt: 'QRIS',
          width: 240,
          height: 240,
          style: {
            width: '240px',
            height: '240px',
            background: '#fff',
            borderRadius: '8px',
          },
        }),
      ]));
      body.appendChild(el('div', { class: 'hint', style: { textAlign: 'center' } },
        'Scan QR dengan aplikasi e-wallet / mobile banking (QRIS).'));
      if (data.qr_url && /api\.sandbox\.midtrans\.com/i.test(data.qr_url)) {
        // Midtrans simulator expects POST qrCodeUrl → /v2/qris/payment
        // (GET ke URL itu = 404/500). Submit form ke tab baru.
        const simForm = el('form', {
          action: 'https://simulator.sandbox.midtrans.com/v2/qris/payment',
          method: 'post',
          target: '_blank',
          rel: 'noopener',
          style: { textAlign: 'center', marginTop: '10px' },
        }, [
          el('input', { type: 'hidden', name: 'qrCodeUrl', value: data.qr_url }),
          el('button', {
            class: 'btn btn-sm btn-primary',
            type: 'submit',
          }, 'Buka Simulator Sandbox Midtrans'),
          el('div', {
            class: 'field-hint',
            style: { marginTop: '6px' },
          }, 'Langsung ke halaman simulasi dengan QRIS ini.'),
        ]);
        body.appendChild(simForm);
      }
    } else {
      setWaEnabled(false);
    }

    if (data.paid) {
      body.appendChild(el('div', {
        class: 'empty',
        style: { color: 'var(--good)', fontWeight: '600' },
      }, 'Pembayaran berhasil diterima.'));
    }
  }

  renderIntent(intent);

  if (intent.paid) {
    toast('Pembayaran QRIS sudah lunas');
    if (onSaved) onSaved();
    return;
  }

  pollTimer = setInterval(async () => {
    try {
      const latest = await api(`/api/payments/qris/${encodeURIComponent(intent.order_id)}`);
      renderIntent(latest);
      if (latest.paid) {
        stopPoll();
        toast('Pembayaran QRIS berhasil');
        if (onSaved) onSaved();
      } else if (latest.status === 'expire' || latest.status === 'cancel' || latest.status === 'deny') {
        stopPoll();
        toast(`QRIS ${latest.status}`, 'bad');
      }
    } catch (_) { /* ignore transient poll errors */ }
  }, 3000);
}

async function deletePayment(p, refresh) {
  const ok = await confirmDialog({
    title: 'Hapus pembayaran?',
    message: `Pembayaran ${fmtRupiah(p.amount)} pada ${fmtDate(p.paid_at, false)} akan dihapus.`,
    danger: true, okLabel: 'Hapus',
  });
  if (!ok) return;
  try {
    await api(`/api/payments/${p.id}`, { method: 'DELETE' });
    toast('Pembayaran dihapus');
    refresh();
  } catch (e) { toast(e.message, 'bad'); }
}

// =====================================================================
// Page: Revenue (Pendapatan) — payment history, recap, unpaid rentals
// =====================================================================
const accessLogs = {
  title: 'Access Log',
  _dateFrom: '',
  _dateTo: '',
  _deviceId: '',
  _tenantId: '',
  _filterOpts: { devices: [], tenants: [] },
  _syncing: false,
  _syncAbort: null,
  actions() {
    return [
      el('button', {
        class: 'btn btn-ghost',
        onclick: () => this.render(this._host),
      }, 'Refresh'),
      el('button', {
        class: 'btn btn-primary',
        disabled: this._syncing,
        onclick: () => this._syncFromLocks(),
      }, this._syncing ? 'Menyinkron…' : 'Sinkron dari lock'),
    ];
  },
  async render(host) {
    this._host = host;
    host.innerHTML = '<div class="page-loading">Memuat access log…</div>';
    try {
      const qs = [];
      const from = dateInputToUnix(this._dateFrom, 'start');
      const to = dateInputToUnix(this._dateTo, 'end');
      if (from) qs.push(`from=${from}`);
      if (to) qs.push(`to=${to}`);
      if (this._deviceId) qs.push(`device_id=${encodeURIComponent(this._deviceId)}`);
      if (this._tenantId) qs.push(`tenant_id=${encodeURIComponent(this._tenantId)}`);
      const data = await api(`/api/access-logs${qs.length ? `?${qs.join('&')}` : ''}`);
      if (data.filters) this._filterOpts = data.filters;
      host.innerHTML = '';

      const s = data.stats;
      host.appendChild(el('div', { class: 'stats' }, [
        statCard('Total akses', String(s.total_all_time), null, 'stat-emerald'),
        statCard('Hari ini', String(s.total_today)),
        statCard('Bulan ini', String(s.total_this_month)),
        statCard('Penyewa (filter)', String(s.by_actor.tenant),
          `${s.by_target.room} kamar · ${s.by_target.gate} gerbang`),
      ]));

      if (this._syncing) {
        host.appendChild(el('div', {
          class: 'hint',
          style: { marginTop: '10px' },
        }, 'Membangunkan smartlock & mengambil log buka PIN… (bisa 1–3 menit)'));
      }

      host.appendChild(this._filterBar(host));

      host.appendChild(accessLogHistoryCard(data, this._currentFilterLabel()));
    } catch (e) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
  _filterBar(host) {
    const opts = this._filterOpts || { devices: [], tenants: [] };
    const apply = (key, value) => {
      this[key] = value;
      this.render(host);
    };
    const field = (label, control) =>
      el('label', { class: 'filter-field' }, [
        el('span', { class: 'filter-label' }, label),
        control,
      ]);

    const hasFilter = !!(this._dateFrom || this._dateTo || this._deviceId || this._tenantId);

    return el('div', { class: 'filter-bar' }, [
      field('Dari tanggal', el('input', {
        type: 'date',
        value: this._dateFrom || '',
        max: this._dateTo || null,
        onchange: (ev) => apply('_dateFrom', ev.target.value),
      })),
      field('Sampai tanggal', el('input', {
        type: 'date',
        value: this._dateTo || '',
        min: this._dateFrom || null,
        onchange: (ev) => apply('_dateTo', ev.target.value),
      })),
      field('Smartlock', el('select', {
        onchange: (ev) => apply('_deviceId', ev.target.value),
      }, [
        el('option', { value: '' }, 'Semua smartlock'),
        ...(opts.devices || []).map((d) =>
          el('option', {
            value: d.device_id,
            selected: d.device_id === this._deviceId ? 'selected' : null,
          }, `${d.name || d.device_id} (${d.n})`)),
      ])),
      field('User', el('select', {
        onchange: (ev) => apply('_tenantId', ev.target.value),
      }, [
        el('option', { value: '' }, 'Semua user'),
        ...(opts.tenants || []).map((t) =>
          el('option', {
            value: String(t.tenant_id),
            selected: String(t.tenant_id) === String(this._tenantId) ? 'selected' : null,
          }, `${t.name || `Penyewa #${t.tenant_id}`} (${t.n})`)),
      ])),
      el('button', {
        class: 'btn btn-ghost',
        disabled: !hasFilter,
        onclick: () => {
          this._dateFrom = '';
          this._dateTo = '';
          this._deviceId = '';
          this._tenantId = '';
          this.render(host);
        },
      }, 'Reset filter'),
    ]);
  },
  _currentFilterLabel() {
    const parts = [];
    if (this._dateFrom || this._dateTo) {
      parts.push(`${this._dateFrom || '…'} → ${this._dateTo || '…'}`);
    }
    if (this._deviceId) {
      const d = (this._filterOpts.devices || [])
        .find((x) => x.device_id === this._deviceId);
      parts.push(d ? d.name || d.device_id : this._deviceId);
    }
    if (this._tenantId) {
      const t = (this._filterOpts.tenants || [])
        .find((x) => String(x.tenant_id) === String(this._tenantId));
      parts.push(t ? t.name || `Penyewa #${t.tenant_id}` : `Penyewa #${this._tenantId}`);
    }
    return parts.length ? parts.join(' · ') : 'Semua waktu';
  },
  _refreshActions() {
    const actionsRoot = $('#topbar-actions');
    if (!actionsRoot || typeof this.actions !== 'function') return;
    actionsRoot.innerHTML = '';
    const items = this.actions();
    (Array.isArray(items) ? items : [items]).filter(Boolean)
      .forEach((n) => actionsRoot.appendChild(n));
  },
  async _syncFromLocks({ quiet = false } = {}) {
    if (this._syncing) return;
    this._syncing = true;
    this._refreshActions();
    if (this._host) await this.render(this._host);

    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._syncAbort = ctrl;
    // Cukup untuk bangunkan 2–3 lock (connect cold ~45s + baca log).
    const timer = setTimeout(() => {
      try { ctrl && ctrl.abort(); } catch (_) { /* ignore */ }
    }, 200_000);

    try {
      if (!quiet) toast('Membangunkan smartlock & mengambil log buka PIN…');
      const res = await api('/api/access-logs/sync', {
        method: 'POST',
        body: JSON.stringify({ days: 14, manual: true }),
        signal: ctrl ? ctrl.signal : undefined,
      });
      const pinPart = res.pin_fetched != null ? ` · ${res.pin_fetched} event PIN dari lock` : '';
      const failReasons = (res.results || [])
        .filter((r) => !r.ok && r.error)
        .map((r) => `${r.device_id}: ${r.error}`)
        .slice(0, 2);
      let msg = res.results
        ? `Sync: +${res.inserted || 0} PIN baru${pinPart}` +
          (res.errors ? ` · ${res.errors} lock gagal` : '')
        : `Sync: +${res.inserted || 0} baru${pinPart}`;
      if ((res.inserted || 0) === 0 && (res.pin_fetched || 0) === 0) {
        msg =
          'Belum ada log PIN tertarik dari lock. ' +
          (failReasons.length
            ? failReasons.join(' · ')
            : 'Sentuh keypad lock, buka dengan PIN penyewa, lalu Sinkron lagi — atau Remote Open dulu agar link BLE hangat.');
      }
      toast(msg, res.errors || !(res.inserted || res.pin_fetched) ? 'warn' : 'good');
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')));
      toast(
        aborted
          ? 'Sync timeout. Pastikan gateway ESP32 online, lalu coba lagi.'
          : `Sync gagal: ${e.message}`,
        'bad'
      );
    } finally {
      clearTimeout(timer);
      this._syncAbort = null;
      this._syncing = false;
      this._refreshActions();
      if (this._host) await this.render(this._host);
    }
  },
};


function accessLogHistoryCard(data, filterLabel) {
  const list = data.logs || [];
  const head = el('div', { class: 'card-head' }, [
    el('div', {}, [
      el('h3', { class: 'card-title' }, [
        'Riwayat akses ',
        el('span', { class: 'badge badge-mute', style: { marginLeft: '8px' } },
          `${list.length} entri`),
      ]),
      el('div', { class: 'card-subtitle' },
        `${filterLabel} · ${data.stats.total_filtered} total di rentang`),
    ]),
  ]);
  let body;
  if (list.length === 0) {
    body = el('div', { class: 'empty' }, [
      'Belum ada log buka PIN dari smartlock. ',
      'Remote unlock admin dicatat terpisah dan muncul di daftar jika ada. ',
      'Untuk tarik PIN: sentuh keypad lock → ketik PIN penyewa → klik ',
      el('strong', {}, 'Sinkron dari lock'),
      '.',
    ]);
  } else {
    body = el('div', { class: 'list' }, list.map((row) => accessLogRow(row)));
  }
  return el('div', { class: 'card', style: { marginTop: '14px' } },
    [head, el('div', { class: 'card-body' }, [body])]);
}

function accessLogRow(row) {
  const actorBadge = row.actor_type === 'tenant'
    ? el('span', { class: 'badge badge-info' }, row.actor_label || 'Penyewa')
    : row.actor_type === 'admin'
      ? el('span', { class: 'badge badge-mute' }, row.actor_label || 'Admin')
      : el('span', { class: 'badge badge-warn' }, row.actor_label || 'Tidak diketahui');

  const targetBadge = row.target === 'gate'
    ? el('span', { class: 'badge badge-warn' }, 'Gerbang')
    : row.target === 'room'
      ? el('span', { class: 'badge badge-info' }, 'Kamar')
      : el('span', { class: 'badge badge-mute' }, row.target_label || row.target);

  const okBadge = row.success
    ? el('span', { class: 'badge badge-good' }, 'OK')
    : el('span', { class: 'badge badge-bad' }, 'Gagal');

  const who = row.tenant_name
    ? row.tenant_name
    : (row.actor_type === 'admin' ? 'Admin' : '—');

  // PIN dari notes "PIN 656565 · …" atau source_uid lama
  let pinLabel = null;
  const notesPin = String(row.notes || '').match(/\bPIN\s+(\d{4,12})\b/i);
  if (notesPin) pinLabel = notesPin[1];
  else {
    const uid = String(row.source_uid || '');
    const m = uid.match(/:(\d{4,12})$/);
    if (m && row.method === 'pin') pinLabel = m[1];
  }

  const placeParts = [];
  if (row.property_name) placeParts.push(row.property_name);
  if (row.target === 'gate') placeParts.push('Gerbang utama');
  else if (row.room_number) placeParts.push(`Kamar ${row.room_number}`);
  if (row.device_name) placeParts.push(row.device_name);

  return el('div', { class: 'row' }, [
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        el('span', { style: { fontWeight: '700' } }, who),
        actorBadge,
        targetBadge,
        el('span', { class: 'badge badge-mute' }, row.method_label || row.method),
        pinLabel
          ? el('span', { class: 'badge badge-info', title: 'PIN yang diketik' }, pinLabel)
          : null,
        okBadge,
        el('span', { class: 'badge badge-mute' }, fmtDate(row.occurred_at, true)),
      ]),
      el('div', { class: 'row-sub' }, [
        el('span', {}, placeParts.join(' · ') || row.device_id),
        row.notes ? el('span', {}, row.notes) : null,
      ]),
    ]),
  ]);
}

const revenue = {
  title: 'Pendapatan',
  // Filter range — null/null = all time. Operator can switch via tabs.
  _from: null,
  _to: null,
  _filterId: 'all',
  _renderSeq: 0,
  actions() {
    return [
      el('button', { class: 'btn btn-ghost',
        onclick: () => this.render(this._host) }, 'Refresh'),
    ];
  },
  async render(host) {
    this._host = host;
    const seq = ++this._renderSeq;
    host.innerHTML = '<div class="page-loading">Memuat pendapatan…</div>';
    try {
      const qs = [];
      if (this._from) qs.push(`from=${this._from}`);
      if (this._to)   qs.push(`to=${this._to}`);
      const data = await api(`/api/revenue${qs.length ? `?${qs.join('&')}` : ''}`);
      if (seq !== this._renderSeq) return;
      host.innerHTML = '';

      const s = data.stats;
      const breakdown = revenueBreakdown(data.payments);

      // ----- Top stat cards (absolute, not affected by filter) -----
      const stats = el('div', { class: 'stats' }, [
        statCard('Pendapatan total', fmtRupiah(s.total_all_time), null, 'stat-emerald'),
        statCard('Bulan ini', fmtRupiah(s.total_this_month)),
        statCard('Tahun ini', fmtRupiah(s.total_this_year)),
        statCard('Outstanding', fmtRupiah(s.total_outstanding),
          `${s.count_rentals_unpaid + s.count_rentals_partial} sewa belum lunas`,
          s.total_outstanding > 0 ? 'stat-gold' : null),
        statCard('Sewa lunas', String(s.count_rentals_paid), null, 'stat-emerald'),
        statCard('Tanpa harga', String(s.count_rentals_no_price),
          'kamar belum di-set harga'),
      ]);
      host.appendChild(stats);

      const tabs = el('div', { class: 'sub-tabs', style: { marginTop: '14px' } },
        [
          ['all',       'Semua waktu'],
          ['this_month','Bulan ini'],
          ['this_year', 'Tahun ini'],
          ['custom',    'Rentang…'],
        ].map(([id, label]) =>
          el('button', {
            type: 'button',
            class: `sub-tab ${this._filterId === id ? 'is-active' : ''}`,
            onclick: () => this._applyFilter(id, host),
          }, label)));
      host.appendChild(tabs);

      host.appendChild(paymentHistoryCard(data, this._currentFilterLabel(), () => this.render(host)));

      const grid = el('div', { class: 'dashboard-grid', style: { marginTop: '14px' } }, [
        breakdownCard('Per metode pembayaran', breakdown.methods, s.total_filtered),
        breakdownCard('Per properti', breakdown.properties, s.total_filtered),
      ]);
      host.appendChild(grid);

      host.appendChild(outstandingRentalsCard(data, () => this.render(host)));
    } catch (e) {
      if (seq !== this._renderSeq) return;
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
  _currentFilterLabel() {
    if (this._filterId === 'this_month') return 'Bulan ini';
    if (this._filterId === 'this_year')  return 'Tahun ini';
    if (this._filterId === 'custom') {
      const from = this._from ? fmtDate(this._from, false) : '…';
      const to   = this._to   ? fmtDate(this._to, false)   : '…';
      return `${from} → ${to}`;
    }
    return 'Semua waktu';
  },
  _applyFilter(id, host) {
    const now = new Date();
    if (id === 'all') {
      this._from = null; this._to = null;
    } else if (id === 'this_month') {
      this._from = Math.floor(new Date(now.getFullYear(), now.getMonth(), 1).getTime() / 1000);
      this._to   = null;
    } else if (id === 'this_year') {
      this._from = Math.floor(new Date(now.getFullYear(), 0, 1).getTime() / 1000);
      this._to   = null;
    } else if (id === 'custom') {
      return openCustomRangePicker((from, to) => {
        this._filterId = 'custom';
        this._from = from;
        this._to = to;
        this.render(host);
      });
    }
    this._filterId = id;
    this.render(host);
  },
};

function outstandingRentalsCard(data, refresh) {
  const list = data.outstanding_rentals;
  const head = el('div', { class: 'card-head' }, [
    el('div', {}, [
      el('h3', { class: 'card-title' }, [
        'Sewa belum terbayar ',
        el('span', { class: 'badge badge-soft badge-warn', style: { marginLeft: '8px' } },
          String(list.length)),
      ]),
      el('div', { class: 'card-subtitle' },
        `Total piutang: ${fmtRupiah(data.stats.total_outstanding)}`),
    ]),
  ]);

  let body;
  if (list.length === 0) {
    body = el('div', { class: 'empty' }, 'Semua sewa sudah lunas.');
  } else {
    body = el('div', { class: 'list' }, list.map((r) => outstandingRentalRow(r, refresh)));
  }

  const card = el('div', { class: 'card' }, [head, el('div', { class: 'card-body' }, [body])]);

  if (data.no_price_rentals && data.no_price_rentals.length > 0) {
    card.appendChild(el('div', { class: 'hint warn', style: { margin: '0 14px 14px' } }, [
      `${data.no_price_rentals.length} sewa belum bisa ditagih karena kamar belum punya harga. `,
      'Set harga di menu ', el('strong', {}, 'Properti & Kamar'), ' dulu.',
    ]));
  }
  return card;
}

function outstandingRentalRow(r, refresh) {
  const statusLabel = r.payment_status === 'partial' ? 'Sebagian' : 'Belum bayar';
  const statusCls = r.payment_status === 'partial' ? 'badge-warn' : 'badge-bad';
  const scheme = SCHEME_LABEL[r.active_scheme] || null;

  const waLink = r.tenant_phone
    ? `https://wa.me/${normalizePhoneForWa(r.tenant_phone)}?text=${encodeURIComponent(
        `Halo ${r.tenant_name}, ini reminder pembayaran sewa kamar ${r.room_number} di ${r.property_name}. ` +
        `Tagihan ${fmtRupiah(r.total)}, sudah dibayar ${fmtRupiah(r.total_paid)}, ` +
        `kekurangan ${fmtRupiah(r.outstanding)}. Terima kasih.`)}`
    : null;

  return el('div', { class: 'booking-row' }, [
    el('div', { class: 'booking-row-main' }, [
      el('div', { class: 'booking-row-top' }, [
        el('div', { class: 'booking-row-name' }, r.tenant_name),
        el('span', { class: `badge badge-soft ${statusCls}` }, statusLabel),
      ]),
      el('div', { class: 'booking-row-stay' },
        `Kamar ${r.room_number}`),
      el('div', { class: 'booking-row-contact' }, [
        `${fmtDate(r.start_at, false)} → ${fmtDate(r.end_at, false)}`,
        r.duration_days != null ? ` · ${r.duration_days} hari` : '',
        scheme ? ` · ${scheme}` : '',
      ].join('')),
      el('div', { class: 'money-figures' }, [
        el('div', { class: 'money-fig' }, [
          el('span', { class: 'money-fig-label' }, 'Tagihan'),
          el('span', { class: 'money-fig-value' }, fmtRupiah(r.total)),
        ]),
        el('div', { class: 'money-fig' }, [
          el('span', { class: 'money-fig-label' }, 'Dibayar'),
          el('span', { class: 'money-fig-value' }, fmtRupiah(r.total_paid)),
        ]),
        el('div', { class: 'money-fig is-due' }, [
          el('span', { class: 'money-fig-label' }, 'Kurang'),
          el('span', { class: 'money-fig-value' }, fmtRupiah(r.outstanding)),
        ]),
      ]),
    ]),
    el('div', { class: 'booking-row-side' }, [
      el('div', { class: 'booking-row-amount is-due' }, fmtRupiah(r.outstanding)),
      waLink
        ? el('a', { class: 'btn btn-sm btn-ghost', href: waLink, target: '_blank' }, 'WA')
        : null,
      el('button', {
        class: 'btn btn-sm btn-primary',
        onclick: () => openBillingById(r.rental_id, refresh),
      }, 'Billing'),
    ]),
  ]);
}

function paymentHistoryCard(data, filterLabel, refresh) {
  const list = data.payments;
  const sumFiltered = data.stats.total_filtered;
  const head = el('div', { class: 'card-head' }, [
    el('div', {}, [
      el('h3', { class: 'card-title' }, [
        'Histori pembayaran ',
        el('span', { class: 'badge badge-soft badge-mute', style: { marginLeft: '8px' } },
          `${list.length}`),
      ]),
      el('div', { class: 'card-subtitle' },
        `${filterLabel} · Total: ${fmtRupiah(sumFiltered)}`),
    ]),
  ]);
  let body;
  if (list.length === 0) {
    body = el('div', { class: 'empty' }, 'Belum ada pembayaran tercatat di rentang ini.');
  } else {
    body = el('div', { class: 'list' }, list.map((p) => paymentHistoryRow(p, refresh)));
  }
  return el('div', { class: 'card', style: { marginTop: '14px' } },
    [head, el('div', { class: 'card-body' }, [body])]);
}

function paymentHistoryRow(p, refresh) {
  return el('div', { class: 'booking-row' }, [
    el('div', { class: 'booking-row-main' }, [
      el('div', { class: 'booking-row-top' }, [
        el('div', { class: 'booking-row-name' }, p.tenant_name || '—'),
        p.method
          ? el('span', { class: 'badge badge-soft badge-mute' }, p.method)
          : null,
      ]),
      el('div', { class: 'booking-row-stay' },
        `Kamar ${p.room_number}`),
      el('div', { class: 'booking-row-contact' },
        fmtDate(p.paid_at, true)),
      p.notes
        ? el('div', { class: 'booking-row-contact' }, p.notes)
        : null,
    ]),
    el('div', { class: 'booking-row-side' }, [
      el('div', { class: 'booking-row-amount' }, fmtRupiah(p.amount)),
      el('button', {
        class: 'btn btn-sm btn-ghost',
        onclick: () => openBillingById(p.rental_id, refresh),
      }, 'Billing'),
      el('button', {
        class: 'btn btn-sm btn-danger',
        onclick: () => deletePayment(p, refresh),
      }, 'Hapus'),
    ]),
  ]);
}

function revenueBreakdown(payments) {
  const byMethod = new Map();
  const byProperty = new Map();
  for (const p of payments || []) {
    const amount = Number(p.amount) || 0;
    const method = p.method || '(tanpa metode)';
    byMethod.set(method, (byMethod.get(method) || 0) + amount);
    const key = p.property_id != null ? String(p.property_id) : (p.property_name || '—');
    if (!byProperty.has(key)) {
      byProperty.set(key, { label: p.property_name || '—', total: 0, count: 0 });
    }
    const row = byProperty.get(key);
    row.total += amount;
    row.count += 1;
  }
  const methods = [...byMethod.entries()]
    .map(([label, total]) => ({ label, total }))
    .sort((a, b) => b.total - a.total);
  const properties = [...byProperty.values()]
    .map((p) => ({ label: p.label, total: p.total, sub: `${p.count} pembayaran` }))
    .sort((a, b) => b.total - a.total);
  return { methods, properties };
}

function breakdownCard(title, items, grandTotal) {
  let body;
  if (items.length === 0) {
    body = el('div', { class: 'empty' }, 'Belum ada data.');
  } else {
    body = el('div', { class: 'list' }, items.map((it) => {
      const pct = grandTotal > 0 ? Math.round((it.total / grandTotal) * 1000) / 10 : 0;
      return el('div', { class: 'row' }, [
        el('div', { class: 'row-info' }, [
          el('div', { class: 'row-title' }, [
            el('span', {}, it.label),
            el('span', { class: 'badge badge-mute' }, `${pct.toFixed(1)}%`),
          ]),
          el('div', { class: 'row-sub' }, [
            el('span', {}, fmtRupiah(it.total)),
            it.sub ? el('span', {}, it.sub) : null,
          ]),
          el('div', { style: {
            height: '6px', background: '#f1f5f9', borderRadius: '4px',
            overflow: 'hidden', marginTop: '6px',
          } }, [
            el('div', { style: {
              width: `${Math.min(100, pct)}%`,
              height: '100%',
              background: 'var(--primary)',
            } }),
          ]),
        ]),
      ]);
    }));
  }
  return el('div', { class: 'card' }, [
    el('div', { class: 'card-head' }, [el('h3', { class: 'card-title' }, title)]),
    el('div', { class: 'card-body' }, [body]),
  ]);
}

function openCustomRangePicker(onApply) {
  const now = new Date();
  const monthAgo = new Date(now.getTime() - 30 * 86400 * 1000);
  const form = el('form', { class: 'form' }, [
    el('div', { class: 'hint' }, 'Filter histori pembayaran berdasarkan tanggal bayar.'),
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Dari',
        el('input', { type: 'datetime-local', name: 'from',
          value: unixToInputDatetime(Math.floor(monthAgo.getTime() / 1000)) }),
      ]),
      el('label', {}, [
        'Sampai',
        el('input', { type: 'datetime-local', name: 'to',
          value: unixToInputDatetime(Math.floor(now.getTime() / 1000)) }),
      ]),
    ]),
  ]);
  const { close } = openModal({
    title: 'Rentang tanggal',
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button',
        onclick: () => {
          const fd = new FormData(form);
          const from = inputDatetimeToUnix(fd.get('from'));
          const to   = inputDatetimeToUnix(fd.get('to'));
          if (!from || !to) return toast('Tanggal wajib', 'bad');
          if (to < from) return toast('Tanggal akhir harus >= mulai', 'bad');
          close();
          onApply(from, to);
        } }, 'Terapkan'),
    ],
  });
}

// Open the billing dialog given just a rental id (used from Pendapatan
// where we don't have the full rental row in scope).
async function openBillingById(rentalId, refresh) {
  try {
    const r = await api(`/api/rentals/${rentalId}`);
    openBilling(r, refresh);
  } catch (e) { toast(e.message, 'bad'); }
}

// Light-weight phone normaliser for wa.me links: strip non-digits and
// upgrade leading 0 to 62. Safe to call with already-international
// numbers (those just have non-digits stripped).
function normalizePhoneForWa(raw) {
  let s = String(raw || '').replace(/\D/g, '');
  if (s.startsWith('0')) s = '62' + s.slice(1);
  return s;
}

// =====================================================================
// Page: Pengaturan (Simplo Bridge)
// =====================================================================
const settings = {
  title: 'Pengaturan',
  actions() {
    return [
      el('button', { class: 'btn btn-ghost',
        onclick: () => this.render(this._host) }, 'Refresh'),
    ];
  },
  async render(host) {
    this._host = host;
    // Re-render selalu membatalkan timer MQTT lama sebelum memasangnya ulang.
    if (this._mqttTimer) { clearInterval(this._mqttTimer); this._mqttTimer = null; }
    host.innerHTML = '<div class="page-loading">Memuat pengaturan…</div>';
    try {
      const data = await api('/api/settings/credentials');
      const byPlatform = {};
      for (const p of data.platforms || []) byPlatform[p.platform] = p;
      const workspaceOnly = Boolean(data.workspace_only);

      host.innerHTML = '';

      const mqttView = byPlatform.mqtt;
      const midtransView = byPlatform.midtrans;
      const smtpView = byPlatform.smtp;
      const bankView = byPlatform.bank_transfer;
      const tuyaView = byPlatform.tuya;
      const ttlockView = byPlatform.ttlock;

      // Card setting MQTT dan status gateway ditata berdampingan.
      const settingCol = el('div', {});
      if (workspaceOnly) {
        settingCol.appendChild(el('p', {
          class: 'muted',
          style: { margin: '0 0 12px' },
        }, 'Pengaturan workspace: SMTP, pembayaran, dan Simplo Bridge. Pair lock lewat panel gateway di kanan.'));
      }
      if (smtpView) {
        settingCol.appendChild(credentialsCard(smtpView, () => this.render(host)));
        settingCol.appendChild(el('div', { style: { height: '14px' } }));
      }
      if (bankView) {
        settingCol.appendChild(credentialsCard(bankView, () => this.render(host)));
        settingCol.appendChild(el('div', { style: { height: '14px' } }));
      }
      if (midtransView) {
        settingCol.appendChild(credentialsCard(midtransView, () => this.render(host)));
        settingCol.appendChild(el('div', { style: { height: '14px' } }));
      }
      if (mqttView) {
        settingCol.appendChild(credentialsCard(mqttView, () => this.render(host)));
        settingCol.appendChild(el('div', { style: { height: '14px' } }));
      } else if (!workspaceOnly) {
        settingCol.appendChild(el('div', { class: 'card' }, [
          el('div', { class: 'empty' }, 'Platform MQTT tidak tersedia di server.'),
        ]));
      }
      // Platform Luckey saja: Tuya / TTLock Cloud
      if (!workspaceOnly && tuyaView) {
        settingCol.appendChild(credentialsCard(tuyaView, () => this.render(host)));
        settingCol.appendChild(el('div', { style: { height: '14px' } }));
      }
      if (!workspaceOnly && ttlockView) {
        settingCol.appendChild(credentialsCard(ttlockView, () => this.render(host)));
      }

      // MQTT broker live status panel — koneksi & ESP32 gateway yang
      // sedang online. Auto-refresh tiap 10 detik selama halaman terbuka.
      const mqttPanel = el('div', { class: 'card' });
      const renderMqtt = async () => {
        try {
          const s = await api('/api/mqtt/status');
          renderMqttStatusPanel(mqttPanel, s, { onRefresh: renderMqtt });
        } catch (e) {
          mqttPanel.innerHTML = `<div class="empty" style="color:var(--bad)">MQTT status error: ${escapeHtml(e.message)}</div>`;
        }
      };

      host.appendChild(el('div', { class: 'settings-split' }, [settingCol, mqttPanel]));

      await renderMqtt();
      this._mqttTimer = setInterval(() => {
        if (document.body.contains(mqttPanel)) renderMqtt();
        else { clearInterval(this._mqttTimer); this._mqttTimer = null; }
      }, 10000);
    } catch (e) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
};

function openSimploPairModal(gatewayId) {
  const body = el('div', {}, []);
  const statusEl = el('div', { class: 'hint', style: { marginBottom: '12px' } }, [
    'Lock harus sudah ',
    el('strong', {}, 'factory-reset'),
    ' (isInitialized=false). Tap keypad lock saat scan & pairing berjalan.',
  ]);
  const scanHost = el('div', {}, [
    el('div', { class: 'page-loading' }, 'Belum di-scan — klik "Scan lock"'),
  ]);
  const aliasInput = el('input', {
    type: 'text',
    placeholder: 'Mis. Kamar 101',
    maxlength: 64,
    autocomplete: 'off',
  });

  let selectedMac = null;
  let scanBtn;
  let pairBtn;

  const renderDevices = (devices) => {
    scanHost.innerHTML = '';
    if (!devices || devices.length === 0) {
      scanHost.appendChild(el('div', { class: 'empty' },
        'Tidak ada lock TTLock terdeteksi. Tap keypad lock lalu scan ulang.'));
      selectedMac = null;
      if (pairBtn) pairBtn.disabled = true;
      return;
    }
    const list = el('div', { class: 'list' });
    for (const d of devices) {
      const mac = d.lock_mac;
      const ready = d.ready_to_pair;
      const row = el('label', {
        class: 'row',
        style: {
          padding: '10px 12px',
          cursor: ready ? 'pointer' : 'not-allowed',
          opacity: ready ? '1' : '0.55',
        },
      }, [
        el('input', {
          type: 'radio',
          name: 'pair_lock',
          value: mac,
          disabled: !ready ? 'disabled' : null,
          checked: selectedMac === mac ? 'checked' : null,
          onchange: () => {
            if (ready) {
              selectedMac = mac;
              if (pairBtn) pairBtn.disabled = false;
            }
          },
        }),
        el('div', { class: 'row-info', style: { marginLeft: '8px' } }, [
          el('div', { class: 'row-title' }, [
            el('span', { class: 'mono' }, d.mac_display || mac),
            ready
              ? el('span', { class: 'badge badge-good', style: { marginLeft: '8px' } }, 'siap pair')
              : el('span', { class: 'badge badge-mute', style: { marginLeft: '8px' } }, 'sudah paired'),
          ]),
          el('div', { class: 'row-sub' }, [
            el('span', {}, d.name || '—'),
            el('span', {}, `RSSI: ${d.rssi != null ? d.rssi + ' dBm' : '?'}`),
            el('span', {}, `Baterai: ${d.battery != null ? d.battery + '%' : '?'}`),
          ]),
        ]),
      ]);
      list.appendChild(row);
    }
    scanHost.appendChild(list);
    const firstReady = devices.find((d) => d.ready_to_pair);
    if (firstReady && !selectedMac) {
      selectedMac = firstReady.lock_mac;
      const radio = list.querySelector(`input[value="${selectedMac}"]`);
      if (radio) radio.checked = true;
      if (pairBtn) pairBtn.disabled = false;
    }
  };

  scanBtn = el('button', {
    class: 'btn btn-sm',
    type: 'button',
    onclick: async () => {
      scanBtn.disabled = true;
      if (pairBtn) pairBtn.disabled = true;
      scanHost.innerHTML = '<div class="page-loading">Scanning BLE 15 detik… tap keypad lock</div>';
      try {
        const res = await api('/api/ttlock-ble/scan', {
          method: 'POST',
          body: { gateway_id: gatewayId, duration_sec: 15 },
        });
        renderDevices(res.devices || []);
        toast(`Scan selesai — ${(res.devices || []).length} device`);
      } catch (e) {
        scanHost.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
        toast(e.message, 'bad');
      } finally {
        scanBtn.disabled = false;
      }
    },
  }, 'Scan lock');

  pairBtn = el('button', {
    class: 'btn btn-sm btn-primary',
    type: 'button',
    disabled: true,
    onclick: async () => {
      if (!selectedMac) return toast('Pilih lock dulu', 'bad');
      const alias = aliasInput.value.trim();
      pairBtn.disabled = true;
      scanBtn.disabled = true;
      toast('Pairing… tap keypad lock (30–60 detik)', 'warn');
      try {
        const res = await api('/api/ttlock-ble/pair', {
          method: 'POST',
          body: {
            gateway_id: gatewayId,
            lock_mac: selectedMac,
            lock_alias: alias || null,
          },
        });
        toast(`Lock ter-pair: ${res.lock_alias || res.device_id}`);
        close();
        if (location.hash === '#smartlocks' || location.hash.includes('smartlock')) {
          smartlocks.refresh();
        }
      } catch (e) {
        toast(e.message, 'bad');
      } finally {
        pairBtn.disabled = false;
        scanBtn.disabled = false;
      }
    },
  }, 'Pair lock');

  body.appendChild(statusEl);
  body.appendChild(el('div', { class: 'form-actions', style: { marginBottom: '10px' } }, [scanBtn]));
  body.appendChild(scanHost);
  body.appendChild(el('label', { style: { display: 'block', marginTop: '14px' } }, [
    'Nama / alias lock',
    aliasInput,
  ]));

  const { close } = openModal({
    title: `Tambahkan Smartlock · ${gatewayId}`,
    body,
    size: 'lg',
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      pairBtn,
    ],
  });
}

function bridgeEventRaw(ev) {
  const chunks = [];
  if (ev.payload && ev.state !== 'health') {
    chunks.push(JSON.stringify(ev.payload, null, 2));
  }
  if (ev.state === 'health' && (ev.payload || ev.health)) {
    chunks.push(JSON.stringify(ev.payload || ev.health, null, 2));
  } else if (ev.health) {
    chunks.push('health terakhir sebelum event:\n' + JSON.stringify(ev.health, null, 2));
  }
  return chunks.join('\n\n');
}

function bridgeLogStatesQuery(kind) {
  if (kind === 'important') return 'offline,online';
  if (kind === 'health') return 'health';
  return 'all';
}

function openBridgeLogModal(gatewayId) {
  const filters = { kind: 'important', hours: 24 };
  const host = el('div', { class: 'bridge-log' });
  const { close } = openModal({
    title: `Log bridge · ${gatewayId}`,
    body: host,
    size: 'lg',
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Tutup'),
    ],
  });

  function filterChip(group, value, label) {
    const active =
      group === 'kind' ? filters.kind === value : filters.hours === value;
    return el('button', {
      type: 'button',
      class: `bridge-log-chip${active ? ' is-active' : ''}`,
      onclick: () => {
        if (group === 'kind') filters.kind = value;
        else filters.hours = value;
        load();
      },
    }, label);
  }

  async function load() {
    host.innerHTML = '';
    host.appendChild(el('div', { class: 'bridge-log-filters' }, [
      el('div', { class: 'bridge-log-filter-row' }, [
        el('span', { class: 'bridge-log-filter-label' }, 'Jenis'),
        filterChip('kind', 'important', 'Penting'),
        filterChip('kind', 'health', 'Health'),
        filterChip('kind', 'all', 'Semua'),
      ]),
      el('div', { class: 'bridge-log-filter-row' }, [
        el('span', { class: 'bridge-log-filter-label' }, 'Waktu'),
        filterChip('hours', 6, '6 jam'),
        filterChip('hours', 24, '24 jam'),
        filterChip('hours', 72, '3 hari'),
        filterChip('hours', 0, 'Semua'),
      ]),
      el('button', {
        type: 'button',
        class: 'btn btn-sm btn-ghost bridge-log-reload',
        onclick: () => load(),
      }, 'Muat ulang'),
    ]));
    const body = el('div', { class: 'bridge-log-body' }, [
      el('div', { class: 'page-loading' }, 'Memuat log bridge…'),
    ]);
    host.appendChild(body);

    try {
      const params = new URLSearchParams({
        gateway_id: gatewayId,
        states: bridgeLogStatesQuery(filters.kind),
        limit: '300',
      });
      if (filters.hours > 0) params.set('since_hours', String(filters.hours));
      const data = await api(`/api/mqtt/bridge-log?${params.toString()}`);
      body.innerHTML = '';

      const snap = data.snapshot;
      const statusBit = snap && snap.status
        ? String(snap.status).toUpperCase()
        : '—';
      body.appendChild(el('div', { class: 'bridge-log-snapshot' }, [
        el('div', { class: 'bridge-log-snapshot-status' }, [
          el('span', {
            class: `badge ${snap && snap.status === 'online' ? 'badge-good' : snap && snap.status === 'offline' ? 'badge-bad' : 'badge-mute'}`,
          }, statusBit),
          el('span', {}, gatewayId),
        ]),
        el('div', { class: 'bridge-log-snapshot-summary' },
          snap && snap.summary
            ? `${snap.summary}` +
              (snap.health_at ? ` · diterima ${fmtRelative(snap.health_at)}` : '')
            : 'Belum ada health yang tersimpan untuk bridge ini.'),
        el('div', { class: 'bridge-log-snapshot-hint' },
          filters.kind === 'important'
            ? 'Menampilkan online/offline saja (health disembunyikan). Ganti filter untuk lihat health ~60 detik.'
            : 'Jejak menyimpan health (~60 detik) dan online/offline, paling baru 3000 baris per bridge.'),
      ]));

      const events = data.events || [];
      if (!events.length) {
        body.appendChild(el('div', { class: 'empty' },
          'Tidak ada event untuk filter ini.'));
        return;
      }

      const list = el('div', { class: 'bridge-log-list' });
      for (const ev of events) {
        const offline = ev.state === 'offline';
        const healthKind = ev.state === 'health';
        const raw = bridgeEventRaw(ev);
        const row = el('div', {
          class: `bridge-log-row bridge-log-row--${ev.state || 'unknown'}`,
        });
        row.appendChild(el('div', { class: 'bridge-log-row-main' }, [
          el('span', {
            class: 'badge',
            style: {
              color: offline ? 'var(--bad)' : healthKind ? 'var(--text-mute)' : 'var(--good)',
            },
          }, (ev.state || '?').toUpperCase()),
          el('span', { class: 'bridge-log-time' },
            new Date(ev.received_at).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })),
          el('span', { class: 'bridge-log-summary' }, ev.summary || ''),
        ]));
        if (raw) {
          const details = el('details', { class: 'bridge-log-details' });
          details.appendChild(el('summary', {}, 'Detail JSON'));
          details.appendChild(el('pre', { class: 'mono bridge-log-raw' }, raw));
          row.appendChild(details);
        }
        list.appendChild(row);
      }
      body.appendChild(el('div', { class: 'bridge-log-count' },
        `${events.length} event` +
        (data.filters && data.filters.states ? ` · filter ${data.filters.states}` : '') +
        (data.filters && data.filters.since_hours
          ? ` · ${data.filters.since_hours} jam terakhir`
          : '')));
      body.appendChild(list);
    } catch (e) {
      body.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  }

  load();
}

function editBridgeAlias(g, onRefresh) {
  const id = g && g.gateway_id;
  if (!id) return;
  const input = el('input', {
    type: 'text',
    name: 'alias',
    maxlength: '40',
    value: (g.alias && String(g.alias).trim()) || '',
    placeholder: 'Mis. Lantai 2',
    autocomplete: 'off',
  });
  const err = el('div', {
    class: 'field-hint',
    style: { color: 'var(--bad)', minHeight: '1.2em' },
  }, '');
  const form = el('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, [
    el('p', { style: { marginTop: '0' } }, [
      'Nama ini yang tampil di menu Smartlock, bukan device ID. Kosongkan untuk memakai ID lagi.',
    ]),
    el('p', { class: 'field-hint', style: { marginTop: '0' } }, [
      'Device ID: ',
      el('span', { class: 'mono' }, id),
    ]),
    el('label', {}, ['Alias', input]),
    err,
  ]);
  let pending = false;
  const { close } = openModal({
    title: 'Edit alias bridge',
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-primary', type: 'button', onclick: () => submit() }, 'Simpan'),
    ],
  });
  input.focus();
  input.select();
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submit();
    }
  });

  async function submit() {
    if (pending) return;
    pending = true;
    err.textContent = '';
    try {
      await api(`/api/mqtt/gateways/${encodeURIComponent(id)}/alias`, {
        method: 'PATCH',
        body: { alias: input.value },
      });
      close();
      toast(input.value.trim() ? 'Alias disimpan' : 'Alias dihapus');
      if (typeof onRefresh === 'function') await onRefresh();
    } catch (e) {
      pending = false;
      err.textContent = e.message || 'Gagal menyimpan alias';
      input.focus();
    }
  }
}

function removeOfflineBridge(gatewayId, onRefresh) {
  const input = el('input', {
    type: 'password',
    name: 'password',
    autocomplete: 'current-password',
    placeholder: 'Password login akun ini',
  });
  const err = el('div', {
    class: 'field-hint',
    style: { color: 'var(--bad)', minHeight: '1.2em' },
  }, '');
  const form = el('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, [
    el('p', { style: { marginTop: '0' } },
      `Bridge ${gatewayId} akan dihapus dari daftar. ` +
      'Kalau ESP32 ini nanti menyala lagi, bridge akan muncul kembali.'),
    el('label', {}, ['Password', input]),
    err,
  ]);
  let pending = false;
  const { close } = openModal({
    title: `Hapus bridge ${gatewayId}?`,
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', { class: 'btn btn-danger', type: 'button', onclick: () => submit() }, 'Hapus'),
    ],
  });
  input.focus();
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submit();
    }
  });

  async function submit() {
    if (pending) return;
    const password = input.value;
    if (!password) {
      err.textContent = 'Password wajib diisi';
      input.focus();
      return;
    }
    pending = true;
    err.textContent = '';
    try {
      await api(`/api/mqtt/gateways/${encodeURIComponent(gatewayId)}`, {
        method: 'DELETE',
        body: { password },
      });
      close();
      toast(`Bridge ${gatewayId} dihapus`);
      if (typeof onRefresh === 'function') await onRefresh();
    } catch (e) {
      pending = false;
      err.textContent = e.message || 'Gagal menghapus bridge';
      input.focus();
      input.select();
    }
  }
}

function renderMqttStatusPanel(host, status, { onRefresh } = {}) {
  host.innerHTML = '';
  const stateColor = !status.configured ? 'var(--text-mute)'
    : status.connected ? 'var(--good)' : 'var(--bad)';
  const stateLabel = !status.configured ? 'BELUM DIKONFIGURASI'
    : status.connected ? 'CONNECTED' : 'DISCONNECTED';

  host.appendChild(el('div', { class: 'section-title',
    style: { padding: '14px 16px', borderBottom: '1px solid var(--border)' } }, [
    el('span', {}, 'MQTT Broker — live status'),
    el('span', { class: 'badge',
      style: { marginLeft: '10px', fontSize: '12px',
        background: 'rgba(0,0,0,0.04)', color: stateColor, fontWeight: '700' } },
      stateLabel),
  ]));

  if (status.last_error) {
    host.appendChild(el('div', {
      style: { padding: '10px 16px', color: 'var(--bad)', fontSize: '13px',
        borderBottom: '1px solid var(--border)' },
    }, `Error terakhir: ${status.last_error}`));
  }

  if (status.broker) {
    host.appendChild(el('div', { style: { padding: '10px 16px', fontSize: '13px',
      borderBottom: '1px solid var(--border)' } }, [
      el('span', { style: { color: 'var(--text-mute)' } }, 'Broker: '),
      el('span', { class: 'mono' }, status.broker),
      el('span', { style: { color: 'var(--text-mute)', marginLeft: '12px' } }, 'Topic prefix: '),
      el('span', { class: 'mono' }, status.topic_prefix || 'luckey'),
    ]));
  }

  const gws = status.gateways || [];
  host.appendChild(el('div', { class: 'section-title',
    style: { padding: '10px 16px', fontSize: '13px' } },
    `Simplo Bridge (${gws.length})`));
  if (gws.length === 0) {
    host.appendChild(el('div', { class: 'empty', style: { padding: '8px 16px' } },
      'Belum ada Simplo Bridge yang publish ke broker. ' +
      'Flash firmware ESP32-S3 (lihat docs/ESP32_FIRMWARE.md) dan ' +
      'tunggu hingga muncul di sini.'));
  } else {
    const list = el('div', { class: 'list' });
    for (const g of gws) {
      const color = g.status === 'online' ? 'var(--good)' : 'var(--bad)';
      const isOnline = g.status === 'online';
      list.appendChild(el('div', { class: 'row', style: { padding: '8px 16px' } }, [
        el('div', { class: 'row-info' }, [
          el('div', { class: 'row-title' }, [
            el('span', { class: g.alias ? '' : 'mono' }, bridgeDisplayName(g)),
            el('span', { class: 'badge',
              style: { fontSize: '11px', color, background: 'rgba(0,0,0,0.04)' } },
              (g.status || '?').toUpperCase()),
          ]),
          el('div', { class: 'row-sub' }, [
            g.alias ? el('span', { class: 'mono' }, g.gateway_id) : null,
            g.wifi_rssi != null ? el('span', {}, `WiFi: ${g.wifi_rssi} dBm`) : null,
            g.wifi_ip ? el('span', {}, `IP ${g.wifi_ip}`) : null,
            g.eth_ip ? el('span', {}, `LAN ${g.eth_ip}`) : null,
            g.link === 'ethernet' && !g.eth_ip ? el('span', {}, 'LAN') : null,
            g.fw_version ? el('span', {}, g.fw_version) : null,
            g.free_heap != null ? el('span', {}, `Heap: ${(g.free_heap / 1024).toFixed(0)} KB`) : null,
            g.uptime_s != null ? el('span', {}, 
              `Uptime: ${Math.floor(g.uptime_s / 3600)}h ${Math.floor((g.uptime_s % 3600) / 60)}m`) : null,
            g.last_health_at ? el('span', {}, `health ${fmtRelative(g.last_health_at)}`) : null,
          ].filter(Boolean)),
        ]),
        el('div', { class: 'row-actions' }, [
          el('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            onclick: () => editBridgeAlias(g, onRefresh),
          }, 'Edit alias'),
          el('button', {
            class: 'btn btn-sm btn-ghost',
            type: 'button',
            onclick: () => openBridgeLogModal(g.gateway_id),
          }, 'Log'),
          el('button', {
            class: 'btn btn-sm',
            type: 'button',
            disabled: isOnline ? null : 'disabled',
            title: isOnline
              ? `Restart ESP32 ${g.gateway_id}`
              : 'Bridge offline — restart jarak jauh tidak terkirim',
            onclick: () => rebootBridge(g.gateway_id),
          }, 'Restart'),
          ...(g.status === 'offline' ? [
            el('button', {
              class: 'btn btn-sm btn-danger',
              type: 'button',
              onclick: () => removeOfflineBridge(g.gateway_id, onRefresh),
            }, 'Hapus'),
          ] : []),
          ...(isOnline ? [
            el('button', {
              class: 'btn btn-sm btn-primary',
              type: 'button',
              onclick: () => openSimploPairModal(g.gateway_id),
            }, 'Tambahkan Smartlock'),
          ] : []),
        ]),
      ]));
    }
    host.appendChild(list);
  }
}

function credentialsCard(platform, refresh) {
  const statusBadge = platform.configured
    ? el('span', { class: 'badge badge-good' }, [el('span', { class: 'dot' }), 'Terkonfigurasi'])
    : el('span', { class: 'badge badge-mute' }, [el('span', { class: 'dot' }), 'Belum lengkap']);

  const updatedNote = platform.db_updated_at
    ? `Disimpan di DB · ${fmtRelative(platform.db_updated_at)}`
    : 'Belum pernah disimpan via UI (memakai env / belum di-set)';

  const form = el('form', { class: 'form', onsubmit: (e) => e.preventDefault() });
  const inputs = {};

  // Semua tab pengaturan platform: form ringkas — tanpa box catatan / help
  // field, kecuali preview password/secret yang sudah tersimpan.
  const compactForm = ['mqtt', 'tuya', 'ttlock', 'midtrans', 'smtp', 'bank_transfer'].includes(platform.platform);
  if (!compactForm && Array.isArray(platform.notes) && platform.notes.length) {
    form.appendChild(el('div', { class: 'hint' },
      platform.notes.map((n) => el('div', {}, n))));
  }
  if (!compactForm && platform.docs_url) {
    form.appendChild(el('div', { class: 'field-hint', style: { marginBottom: '6px' } }, [
      'Dokumentasi / dapatkan kredensial: ',
      el('a', { href: platform.docs_url, target: '_blank', rel: 'noopener' }, platform.docs_url),
    ]));
  }

  for (const f of platform.fields || []) {
    const id = `set-${platform.platform}-${f.key}`;
    const hint = [];
    if (!compactForm) {
      if (f.source === 'env') {
        hint.push(`Sumber: ENV (${f.env_var}). Isi di sini untuk override.`);
      } else if (f.source === 'db') {
        hint.push('Sumber: tersimpan di DB.');
      } else if (f.required) {
        hint.push('Belum di-set.');
      }
    }
    if (f.secret && f.has_value) {
      hint.push(`Preview lama: ${f.preview || '••••'}`);
    }

    const input = f.secret
      ? el('input', {
          id, type: 'password', name: f.key,
          autocomplete: 'new-password',
          placeholder: f.has_value ? '(biarkan kosong = tidak diubah)' : (f.placeholder || ''),
        })
      : el('input', {
          id, type: 'text', name: f.key,
          placeholder: f.placeholder || '',
          value: f.value || '',
        });
    inputs[f.key] = input;

    form.appendChild(el('label', { for: id }, [
      f.label + (f.required ? ' *' : ''),
      input,
      // Field-level help (selalu tampil — penting untuk URL/region info).
      f.help && !compactForm ? el('div', { class: 'field-hint field-hint-static' }, f.help) : null,
      // Status hint (sumber DB/env, preview secret lama, dll).
      hint.length
        ? el('div', { class: 'field-hint' }, hint.join(' '))
        : null,
    ]));
  }

  const saveBtn = el('button', {
    class: 'btn btn-primary', type: 'button',
    onclick: () => save(false),
  }, 'Simpan');

  const testBtn = el('button', {
    class: 'btn', type: 'button',
    onclick: () => save(true),
  }, 'Simpan & Test koneksi');

  const clearBtn = el('button', {
    class: 'btn btn-ghost btn-danger-soft', type: 'button',
    onclick: () => clearDb(),
  }, 'Hapus dari DB');

  async function save(thenTest) {
    const body = {};
    for (const f of platform.fields) {
      const v = inputs[f.key].value;
      // Untuk secret kosong saat sudah ada nilai lama → JANGAN kirim
      // (preserve nilai lama). Field non-secret kosong = clear ke env.
      if (f.secret && f.has_value && v === '') continue;
      body[f.key] = v;
    }
    try {
      await api(`/api/settings/credentials/${platform.platform}`, {
        method: 'PUT', body,
      });
      toast(`Kredensial ${platform.label} disimpan`);
      if (thenTest) {
        await runTest(platform.platform, platform.label);
      }
      refresh();
    } catch (e) { toast(e.message, 'bad'); }
  }

  async function clearDb() {
    const ok = await confirmDialog({
      title: `Hapus kredensial ${platform.label} dari DB?`,
      message: 'Semua field akan di-clear dari database. Sistem akan fallback ke environment variables kalau di-set, atau kosong kalau tidak ada env.',
      danger: true, okLabel: 'Hapus',
    });
    if (!ok) return;
    const body = {};
    for (const f of platform.fields) body[f.key] = '';
    try {
      await api(`/api/settings/credentials/${platform.platform}`, {
        method: 'PUT', body,
      });
      toast(`Kredensial ${platform.label} dihapus dari DB`);
      refresh();
    } catch (e) { toast(e.message, 'bad'); }
  }

  return el('div', { class: 'card' }, [
    el('div', { class: 'card-head' }, [
      el('div', {}, [
        el('h3', { class: 'card-title' }, platform.label),
        el('div', { class: 'row-sub', style: { marginTop: '2px' } }, updatedNote),
      ]),
      statusBadge,
    ]),
    el('div', { class: 'card-body' }, [
      form,
      el('div', { class: 'modal-foot', style: { padding: '12px 0 0', borderTop: '1px solid var(--border-soft)' } }, [
        clearBtn,
        el('div', { style: { flex: 1 } }),
        testBtn,
        saveBtn,
      ]),
    ]),
  ]);
}

async function runTest(platform, label) {
  toast(`Mencoba koneksi ke ${label}…`);
  try {
    const res = await api(`/api/settings/credentials/${platform}/test`, {
      method: 'POST',
    });
    if (res.ok) {
      const info = res.info
        ? res.info
        : res.openid
          ? `OK · openid=${res.openid}${res.expires_in ? ` · expires_in=${res.expires_in}s` : ''}`
          : 'OK';
      toast(`${label}: ${info}`);
    } else {
      toast(`${label} gagal: ${res.error || 'unknown'}`, 'bad');
    }
  } catch (e) {
    toast(`${label}: ${e.message}`, 'bad');
  }
}

// =====================================================================
// Page: User (pengelola properti — role + akses menu)
// =====================================================================
const usersPage = {
  title: 'User',
  actions() {
    return [
      el('button', {
        class: 'btn btn-primary',
        onclick: () => openWorkspaceUserForm(null, () => this.render(this._host)),
      }, '+ User baru'),
    ];
  },
  async render(host) {
    this._host = host;
    host.innerHTML = '<div class="page-loading">Memuat user…</div>';
    try {
      const [list, meta] = await Promise.all([
        api('/api/users'),
        api('/api/users/meta'),
      ]);
      this._meta = meta;
      host.innerHTML = '';
      host.appendChild(el('div', { class: 'hint' }, [
        'Kelola akun pengelola properti: role (Owner / Operator / Resepsionis) dan centang menu yang boleh diakses.',
      ]));
      if (!list.length) {
        host.appendChild(el('div', { class: 'card' }, [
          el('div', { class: 'empty' }, 'Belum ada user.'),
        ]));
        return;
      }
      const wrap = el('div', { class: 'list' });
      for (const u of list) {
        wrap.appendChild(workspaceUserRow(u, meta, () => this.render(host)));
      }
      host.appendChild(wrap);
    } catch (e) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
};

function roleBadge(role) {
  const label =
    role === 'owner' ? 'Owner' : role === 'operator' ? 'Operator' : 'Resepsionis';
  const cls =
    role === 'owner'
      ? 'badge badge-soft badge-good'
      : role === 'operator'
        ? 'badge badge-soft badge-info'
        : 'badge badge-soft badge-mute';
  return el('span', { class: cls }, label);
}

function workspaceUserRow(u, meta, refresh) {
  const menus = (u.nav || []).map((k) => {
    const m = (meta.menus || []).find((x) => x.key === k);
    return m ? m.label : k;
  });

  return el('div', { class: 'booking-row user-row' }, [
    el('div', { class: 'tenant-avatar placeholder' },
      initials(u.full_name || u.username)),
    el('div', { class: 'booking-row-main' }, [
      el('div', { class: 'booking-row-top' }, [
        el('div', { class: 'booking-row-name' }, u.full_name || u.username),
        roleBadge(u.role),
        isPlatformAdmin()
          ? el('span', { class: 'badge badge-soft badge-mute' },
              u.operator_name || '—')
          : null,
      ]),
      el('div', { class: 'user-row-handle' }, `@${u.username}`),
      menus.length
        ? el('div', { class: 'user-row-menus' },
            menus.map((label) =>
              el('span', { class: 'user-menu-chip' }, label)))
        : el('div', { class: 'booking-row-contact' }, 'Tidak ada menu'),
      u.nav_custom
        ? el('div', { class: 'user-row-custom' }, 'Menu diubah manual')
        : null,
    ]),
    el('div', { class: 'booking-row-side' }, [
      el('button', {
        class: 'btn btn-sm btn-ghost',
        onclick: () => openWorkspaceUserForm(u, refresh),
      }, 'Edit'),
      el('button', {
        class: 'btn btn-sm btn-danger',
        onclick: () => deleteWorkspaceUser(u, refresh),
      }, 'Hapus'),
    ]),
  ]);
}

async function openWorkspaceUserForm(existing, refresh) {
  let meta;
  let operators = [];
  try {
    meta = await api('/api/users/meta');
    if (isPlatformAdmin()) operators = await api('/api/operators');
  } catch (e) {
    return toast(e.message, 'bad');
  }

  const data = existing || {};
  let selectedRole = data.role || 'operator';
  let selectedNav = new Set(
    Array.isArray(data.nav) && data.nav.length
      ? data.nav
      : (meta.roles.find((r) => r.value === selectedRole) || {}).default_nav || []
  );

  const roleSelect = el(
    'select',
    { name: 'role' },
    (meta.roles || []).map((r) =>
      el('option', { value: r.value, selected: r.value === selectedRole }, r.label)
    )
  );

  const navBox = el('div', {
    class: 'form',
    style: { gap: '8px', marginTop: '4px' },
  });

  function paintNav() {
    navBox.innerHTML = '';
    for (const m of meta.menus || []) {
      const id = `nav-${m.key}`;
      const checked = selectedNav.has(m.key);
      navBox.appendChild(
        el('label', {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            fontWeight: '500',
            cursor: 'pointer',
          },
        }, [
          el('input', {
            type: 'checkbox',
            id,
            checked,
            onchange: (ev) => {
              if (ev.target.checked) selectedNav.add(m.key);
              else selectedNav.delete(m.key);
            },
          }),
          el('span', {}, m.label),
        ])
      );
    }
  }
  paintNav();

  roleSelect.addEventListener('change', () => {
    selectedRole = roleSelect.value;
    const def =
      (meta.roles.find((r) => r.value === selectedRole) || {}).default_nav || [];
    selectedNav = new Set(def);
    paintNav();
  });

  const fields = [];
  if (isPlatformAdmin()) {
    fields.push(
      el('label', {}, [
        'Workspace',
        el(
          'select',
          { name: 'operator_id', required: true },
          [
            el('option', { value: '' }, '— pilih —'),
            ...operators.map((o) =>
              el(
                'option',
                {
                  value: String(o.id),
                  selected: Number(data.operator_id) === Number(o.id),
                },
                o.name
              )
            ),
          ]
        ),
      ])
    );
  }

  fields.push(
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Nama',
        el('input', {
          name: 'full_name',
          value: data.full_name || '',
          maxlength: 128,
          placeholder: 'Nama lengkap',
        }),
      ]),
      el('label', {}, [
        'Username',
        el('input', {
          name: 'username',
          value: data.username || '',
          required: true,
          maxlength: 64,
          autocomplete: 'off',
        }),
      ]),
    ]),
    el('div', { class: 'form-row' }, [
      el('label', {}, ['Role', roleSelect]),
      el('label', {}, [
        existing ? 'Password baru (opsional)' : 'Password',
        el('input', {
          name: 'password',
          type: 'password',
          required: !existing,
          minlength: 6,
          autocomplete: 'new-password',
          placeholder: existing ? 'Kosongkan jika tidak diganti' : 'Min. 6 karakter',
        }),
      ]),
    ]),
    el('div', {}, [
      el('div', { style: { fontWeight: '700', marginBottom: '8px' } }, 'Akses menu'),
      el('div', { class: 'hint', style: { marginBottom: '8px' } },
        'Centang menu yang boleh dibuka. Ganti role akan reset centang ke default role.'),
      navBox,
    ])
  );

  const form = el('form', { class: 'form' }, fields);

  openModal({
    title: existing ? 'Edit user' : 'User baru',
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', 'data-close': '1' }, 'Batal'),
      el('button', {
        class: 'btn btn-primary',
        type: 'button',
        onclick: async () => {
          const fd = new FormData(form);
          const body = {
            username: String(fd.get('username') || '').trim(),
            full_name: String(fd.get('full_name') || '').trim(),
            role: selectedRole,
            nav: [...selectedNav],
          };
          if (isPlatformAdmin()) {
            body.operator_id = Number(fd.get('operator_id'));
            if (!body.operator_id) return toast('Pilih workspace', 'bad');
          }
          const pw = String(fd.get('password') || '');
          if (pw) body.password = pw;
          if (!existing && !pw) return toast('Password wajib', 'bad');
          try {
            if (existing) {
              await api(`/api/users/${existing.id}`, { method: 'PATCH', body });
              toast('User diperbarui');
            } else {
              await api('/api/users', { method: 'POST', body });
              toast('User ditambahkan');
            }
            document.querySelector('.modal-backdrop')?.remove();
            refresh();
            // Refresh nav jika edit diri sendiri
            await loadCurrentUser();
            navigate();
          } catch (e) {
            toast(e.message, 'bad');
          }
        },
      }, 'Simpan'),
    ],
  });
}

async function deleteWorkspaceUser(u, refresh) {
  const ok = await confirmDialog({
    title: 'Hapus user?',
    message: `User "${u.username}" akan dihapus.`,
    danger: true,
    okLabel: 'Hapus',
  });
  if (!ok) return;
  try {
    await api(`/api/users/${u.id}`, { method: 'DELETE' });
    toast('User dihapus');
    refresh();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

// =====================================================================
// Page: Akun Luckey (customers /book — platform only)
// =====================================================================
const luckeyAccountsPage = {
  title: 'Akun Luckey',
  async render(host) {
    if (!isPlatformAdmin()) {
      host.innerHTML =
        '<div class="empty" style="color:var(--bad)">Hanya admin Luckey yang bisa melihat menu ini.</div>';
      return;
    }
    host.innerHTML = '<div class="page-loading">Memuat akun Luckey…</div>';
    try {
      const list = await api('/api/luckey-accounts');
      host.innerHTML = '';
      host.appendChild(el('div', { class: 'hint' }, [
        'Akun yang mendaftar di marketplace ',
        el('code', {}, '/book'),
        '. Beda dari User (pengelola properti) dan Penyewa (sudah bayar/sewa).',
      ]));
      if (!list.length) {
        host.appendChild(el('div', { class: 'card' }, [
          el('div', { class: 'empty' }, 'Belum ada akun Luckey terdaftar.'),
        ]));
        return;
      }
      const wrap = el('div', { class: 'list' });
      for (const c of list) {
        wrap.appendChild(luckeyAccountRow(c, () => this.render(host)));
      }
      host.appendChild(wrap);
    } catch (e) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(e.message)}</div>`;
    }
  },
};

function luckeyAccountRow(c, refresh) {
  const verified = c.email_verified
    ? el('span', { class: 'badge badge-good' }, 'Verified')
    : el('span', { class: 'badge badge-mute' }, 'Belum verified');
  const penyewa = c.is_penyewa
    ? el('span', { class: 'badge badge-info' }, `Penyewa · ${c.tenant_name || '#' + c.tenant_id}`)
    : el('span', { class: 'badge badge-mute' }, 'Belum jadi penyewa');
  return el('div', { class: 'row' }, [
    el('div', { class: 'tenant-avatar placeholder' }, initials(c.full_name || c.email)),
    el('div', { class: 'row-info' }, [
      el('div', { class: 'row-title' }, [
        el('span', {}, c.full_name || '—'),
        verified,
        penyewa,
      ]),
      el('div', { class: 'row-sub' }, [
        el('span', {}, [el('strong', {}, 'Email: '), c.email || '—']),
        c.phone ? el('span', {}, [el('strong', {}, 'HP: '), c.phone]) : null,
        el('span', {}, [
          el('strong', {}, 'Booking: '),
          `${c.booking_count || 0} total · ${c.paid_booking_count || 0} lunas`,
        ]),
        c.created_at
          ? el('span', {}, [
              el('strong', {}, 'Daftar: '),
              fmtRelative(c.created_at) || new Date(c.created_at).toLocaleString('id-ID'),
            ])
          : null,
      ]),
    ]),
    el('div', { class: 'row-actions' }, [
      el('button', {
        class: 'btn btn-sm btn-ghost',
        onclick: () => openLuckeyAccountForm(c, refresh),
      }, 'Edit'),
      el('button', {
        class: 'btn btn-sm btn-danger',
        onclick: () => deleteLuckeyAccount(c, refresh),
      }, 'Hapus'),
    ]),
  ]);
}

function openLuckeyAccountForm(c, refresh) {
  const form = el('form', { class: 'form' }, [
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Nama lengkap',
        el('input', {
          name: 'full_name',
          value: c.full_name || '',
          required: true,
          maxlength: 128,
        }),
      ]),
      el('label', {}, [
        'Email',
        el('input', {
          type: 'email',
          name: 'email',
          value: c.email || '',
          required: true,
          maxlength: 128,
        }),
      ]),
    ]),
    el('div', { class: 'form-row' }, [
      el('label', {}, [
        'Nomor HP',
        el('input', {
          name: 'phone',
          value: c.phone || '',
          maxlength: 32,
          placeholder: '08xx atau +62...',
        }),
      ]),
      el('label', {}, [
        'NIK',
        el('input', {
          name: 'nik',
          value: c.nik || '',
          maxlength: 32,
          inputmode: 'numeric',
        }),
      ]),
    ]),
    el('label', {}, [
      'Alamat',
      el('textarea', { name: 'address' }, c.address || ''),
    ]),
    el('label', {}, [
      'Password baru (opsional)',
      el('input', {
        type: 'password',
        name: 'password',
        minlength: 6,
        autocomplete: 'new-password',
        placeholder: 'Kosongkan jika tidak diubah',
      }),
    ]),
    c.is_penyewa
      ? el('div', { class: 'hint' }, [
          'Akun ini terhubung ke penyewa. Ubah nama/kontak juga ikut sync ke Data Penyewa.',
        ])
      : null,
  ]);
  const { close } = openModal({
    title: 'Edit Akun Luckey',
    body: form,
    footer: [
      el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close() }, 'Batal'),
      el('button', {
        class: 'btn btn-primary',
        type: 'button',
        onclick: async () => {
          const fd = new FormData(form);
          const body = {
            full_name: String(fd.get('full_name') || '').trim(),
            email: String(fd.get('email') || '').trim(),
            phone: String(fd.get('phone') || '').trim() || null,
            nik: String(fd.get('nik') || '').trim() || null,
            address: String(fd.get('address') || '').trim() || null,
          };
          const password = String(fd.get('password') || '');
          if (password) body.password = password;
          if (!body.full_name) return toast('Nama wajib diisi', 'bad');
          if (!body.email) return toast('Email wajib diisi', 'bad');
          try {
            await api(`/api/luckey-accounts/${c.id}`, {
              method: 'PATCH',
              body: JSON.stringify(body),
            });
            toast('Akun diperbarui');
            close();
            refresh();
          } catch (e) {
            toast(e.message, 'bad');
          }
        },
      }, 'Simpan'),
    ],
  });
}

async function deleteLuckeyAccount(c, refresh) {
  const ok = await confirmDialog({
    title: 'Hapus Akun Luckey?',
    message:
      `Akun "${c.full_name || c.email}" tidak bisa login /book lagi. ` +
      (c.is_penyewa
        ? 'Data penyewa di properti tidak ikut terhapus.'
        : 'Riwayat booking selesai tetap disimpan.'),
    danger: true,
    okLabel: 'Hapus',
  });
  if (!ok) return;
  try {
    await api(`/api/luckey-accounts/${c.id}`, { method: 'DELETE' });
    toast('Akun dihapus');
    refresh();
  } catch (e) {
    toast(e.message, 'bad');
  }
}

// =====================================================================
// Page: Booking marketplace (konfirmasi transfer bank)
// =====================================================================
const BOOKING_STATUS_LABEL = {
  pending_payment: 'Menunggu bayar',
  awaiting_confirmation: 'Menunggu proses',
  paid: 'Sudah bayar · menunggu check-in',
  checked_in: 'Sudah check-in',
  checked_out: 'Check-out',
  cancelled: 'Dibatalkan',
  completed: 'Selesai',
};

function bookingCancelledLabel(b) {
  const by = String((b && b.cancelled_by) || '').toLowerCase();
  if (by === 'admin') return 'Dibatalkan admin';
  if (by === 'customer') return 'Dibatalkan customer';
  return 'Dibatalkan';
}

function roomTypeLabel(type) {
  const key = String(type || '').trim().toLowerCase();
  const map = {
    family: 'Family Room',
    deluxe: 'Deluxe Room',
    superior: 'Superior Room',
    single: 'Single Room',
    standard: 'Standar Room',
    double_bed: 'Double bed',
    double: 'Double bed',
    suite: 'Suite',
  };
  if (map[key]) return map[key];
  if (!key) return 'Kamar';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function bookingStatusBadge(b) {
  const s = String((b && b.status) || b || '');
  let label = BOOKING_STATUS_LABEL[s] || s || '—';
  if (s === 'paid') {
    label = 'Sudah bayar · menunggu check-in';
  } else if (s === 'checked_in') {
    label = 'Sudah check-in';
  } else if (s === 'cancelled') {
    label = bookingCancelledLabel(b);
  }
  const cls =
    s === 'awaiting_confirmation' || s === 'paid' ? 'badge-warn'
      : s === 'pending_payment' ? 'badge-mute'
        : s === 'checked_in' || s === 'completed' ? 'badge-good'
          : s === 'cancelled' ? 'badge-bad'
            : 'badge-mute';
  return el('span', { class: `badge badge-soft ${cls}` }, label);
}

function bookingProgressLine(b) {
  const steps = [
    { key: 'booked', label: 'Booking dibuat', done: true },
    {
      key: 'proof',
      label: 'Bukti diupload',
      done: Boolean(b.payment_proof_at || b.payment_proof_path) ||
        ['awaiting_confirmation', 'paid', 'checked_in', 'checked_out', 'completed'].includes(b.status),
    },
    {
      key: 'paid',
      label: 'Confirmed',
      done: ['paid', 'checked_in', 'checked_out', 'completed'].includes(b.status),
    },
    {
      key: 'qr',
      label: 'QR terkirim',
      done: Boolean(b.qr_email_sent_at),
    },
    {
      key: 'checkin',
      label: 'Check-in',
      done: ['checked_in', 'checked_out', 'completed'].includes(b.status),
    },
  ];
  return el('div', { class: 'booking-progress' },
    steps.map((step, i) => el('span', {
      class: `booking-progress-step${step.done ? ' is-done' : ''}`,
    }, [
      i > 0 ? el('span', { class: 'booking-progress-sep' }, '→') : null,
      step.label,
    ])));
}

const bookingsPage = {
  title: 'Booking',
  _filter: 'paid',
  actions() {
    return [
      el('button', {
        class: 'btn btn-ghost',
        onclick: () => this.render(this._host),
      }, 'Refresh'),
    ];
  },
  _fmtDay(ms) {
    if (!ms) return '—';
    return new Date(Number(ms)).toLocaleDateString('id-ID', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  },
  _fmtTime(ms) {
    if (!ms) return null;
    return new Date(Number(ms)).toLocaleString('id-ID', {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  },
  _tabs(host) {
    return el('div', { class: 'sub-tabs' },
      [
        ['paid', 'Menunggu check-in'],
        ['pending_payment', 'Belum bayar'],
        ['checked_in', 'Sudah check-in'],
        ['cancelled', 'Dibatalkan'],
        ['', 'Semua'],
      ].map(([id, label]) =>
        el('div', {
          class: `sub-tab ${this._filter === id ? 'is-active' : ''}`,
          onclick: () => {
            this._filter = id;
            this.render(host);
          },
        }, label)));
  },
  async render(host) {
    this._host = host;
    host.innerHTML = '<div class="page-loading">Memuat booking…</div>';
    try {
      const qs = this._filter
        ? `?status=${encodeURIComponent(this._filter)}`
        : '';
      const list = await api(`/api/bookings${qs}`);
      host.innerHTML = '';
      host.appendChild(this._tabs(host));
      host.appendChild(el('div', { class: 'hint' },
        this._filter === 'cancelled'
          ? 'Booking yang dibatalkan customer atau admin.'
          : [
            'Tamu yang sudah bayar mendapat QR via email. Verifikasi identitas & assign kamar di ',
            el('a', { href: '/reception', target: '_blank', rel: 'noopener' }, 'Reception'),
            ' saat tamu datang.',
          ]));

      if (!list.length) {
        host.appendChild(el('div', { class: 'card' }, [
          el('div', { class: 'empty' },
            this._filter === 'paid'
              ? 'Tidak ada tamu menunggu check-in.'
              : this._filter === 'cancelled'
                ? 'Belum ada booking yang dibatalkan.'
                : 'Tidak ada booking pada filter ini.'),
        ]));
        return;
      }

      const wrap = el('div', { class: 'list' });
      for (const b of list) wrap.appendChild(this._row(b, host));
      host.appendChild(wrap);
    } catch (err) {
      host.innerHTML = `<div class="empty" style="color:var(--bad)">${escapeHtml(err.message)}</div>`;
    }
  },
  _row(b, host) {
    const paidLike = b.status === 'paid' || b.status === 'checked_in';
    const canCancel = ['pending_payment', 'awaiting_confirmation', 'paid'].includes(b.status);
    const nights = b.nights != null ? `${b.nights} malam` : null;
    const stay = [
      b.room_type
        ? (b.room_number
          ? `${roomTypeLabel(b.room_type)} · No. ${b.room_number}`
          : `${roomTypeLabel(b.room_type)} · kamar belum di-assign`)
        : (b.room_number ? `Kamar ${b.room_number}` : null),
      `${this._fmtDay(b.check_in_at)} → ${this._fmtDay(b.check_out_at)}`,
      nights,
    ].filter(Boolean).join(' · ');
    const contact = [b.guest_email, b.guest_phone].filter(Boolean).join(' · ');

    const actions = [];
    if (paidLike) {
      actions.push(el('button', {
        class: 'btn btn-ghost btn-sm',
        onclick: async () => {
          try {
            await api(`/api/bookings/${b.id}/resend-qr`, {
              method: 'POST',
              body: {},
            });
            toast('QR dikirim ulang');
            this.render(host);
          } catch (err) {
            toast(err.message, 'bad');
          }
        },
      }, b.qr_email_sent_at ? 'Kirim ulang QR' : 'Kirim QR'));
    }
    if (b.status === 'checked_in') {
      actions.push(el('button', {
        class: 'btn btn-sm',
        onclick: async () => {
          const ok = await confirmDialog({
            title: 'Check-out tamu?',
            message:
              `Check-out booking #${b.id}` +
              (b.room_number ? ` (kamar ${b.room_number})` : '') +
              '. PIN dicabut dan kamar bisa di-assign lagi.',
            okLabel: 'Check-out',
            cancelLabel: 'Batal',
          });
          if (!ok) return;
          try {
            await api(`/api/bookings/${b.id}/check-out`, {
              method: 'POST',
              body: {},
            });
            toast('Tamu di-check-out, kamar dibebaskan');
            this.render(host);
          } catch (err) {
            toast(err.message, 'bad');
          }
        },
      }, 'Check-out'));
    }
    if (canCancel) {
      actions.push(el('button', {
        class: 'btn btn-ghost btn-sm',
        onclick: async () => {
          const ok = await confirmDialog({
            title: 'Batalkan booking?',
            message: `Batalkan booking #${b.id} atas nama ${b.guest_name || 'tamu'}? Status akan tercatat sebagai dibatalkan admin.`,
            okLabel: 'Batalkan',
            cancelLabel: 'Tidak',
            danger: true,
          });
          if (!ok) return;
          try {
            await api(`/api/bookings/${b.id}/cancel`, {
              method: 'POST',
              body: {},
            });
            toast('Booking dibatalkan');
            this.render(host);
          } catch (err) {
            toast(err.message, 'bad');
          }
        },
      }, 'Batalkan'));
    }

    const metaBits = [];
    if (b.status === 'paid') metaBits.push('Sudah bayar · menunggu check-in');
    if (b.paid_at) metaBits.push(`Bayar ${this._fmtTime(b.paid_at)}`);
    if (b.qr_email_sent_at) metaBits.push(`QR terkirim ${this._fmtTime(b.qr_email_sent_at)}`);
    else if (paidLike && b.status === 'paid') metaBits.push('QR belum terkirim');
    if (b.status === 'cancelled') {
      metaBits.push(bookingCancelledLabel(b));
      if (b.cancelled_at) metaBits.push(`Pada ${this._fmtTime(b.cancelled_at)}`);
    }

    const proofBlock = b.payment_proof_path
      ? el('a', {
          class: 'booking-proof',
          href: `/api/bookings/${b.id}/payment-proof`,
          target: '_blank',
          title: 'Buka bukti transfer',
        }, [
          el('img', {
            src: `/api/bookings/${b.id}/payment-proof`,
            alt: 'Bukti transfer',
          }),
          el('span', {}, 'Bukti transfer'),
        ])
      : null;

    return el('div', { class: 'booking-row' }, [
      el('div', { class: 'booking-row-main' }, [
        el('div', { class: 'booking-row-top' }, [
          el('div', { class: 'booking-row-name' }, b.guest_name || 'Tamu'),
          bookingStatusBadge(b),
          el('span', { class: 'booking-row-id' }, `#${b.id}`),
        ]),
        bookingProgressLine(b),
        el('div', { class: 'booking-row-stay' }, stay),
        contact ? el('div', { class: 'booking-row-contact' }, contact) : null,
        el('div', { class: 'booking-row-note' }, [
          el('span', {}, 'Berita transfer'),
          el('code', {}, `MSTAY-${b.id}`),
        ]),
        metaBits.length
          ? el('div', { class: 'booking-row-contact' }, metaBits.join(' · '))
          : null,
        proofBlock,
      ]),
      el('div', { class: 'booking-row-side' }, [
        el('div', { class: 'booking-row-amount' }, fmtRupiah(b.amount)),
        ...actions,
      ]),
    ]);
  },
};

// =====================================================================
// Router
// =====================================================================
const pages = {
  dashboard: dashboard,
  properties: properties,
  smartlocks: smartlocks,
  'access-logs': accessLogs,
  tenants: tenants,
  rentals: rentals,
  bookings: bookingsPage,
  revenue: revenue,
  users: usersPage,
  'luckey-accounts': luckeyAccountsPage,
  settings: settings,
};

function getRouteFromHash() {
  const h = (location.hash || '').replace(/^#\/?/, '');
  return h && pages[h] ? h : 'dashboard';
}

function navigate() {
  const name = getRouteFromHash();
  if (!canSeeRoute(name)) {
    location.hash = '#/dashboard';
    return;
  }
  const page = pages[name];
  $$('.nav-item', $('#nav')).forEach((a) => {
    const route = a.dataset.route;
    a.style.display = canSeeRoute(route) ? '' : 'none';
    a.classList.toggle('is-active', route === name);
  });
  $('#page-title').textContent = page.title || name;
  const actionsRoot = $('#topbar-actions');
  actionsRoot.innerHTML = '';
  if (typeof page.actions === 'function') {
    const items = page.actions.call(page);
    (Array.isArray(items) ? items : [items]).filter(Boolean).forEach((n) => actionsRoot.appendChild(n));
  }
  page.render($('#page-content'));
  // Close mobile sidebar
  setSidebarOpen(false);
}

function setSidebarOpen(open) {
  $('#sidebar').classList.toggle('is-open', open);
  $('#sidebar-backdrop').classList.toggle('is-open', open);
}

window.addEventListener('hashchange', navigate);

// Sidebar toggle (mobile)
$('#nav-toggle').addEventListener('click', () => {
  setSidebarOpen(!$('#sidebar').classList.contains('is-open'));
});

// Ketuk sisa halaman di kanan sidebar untuk menutupnya.
$('#sidebar-backdrop').addEventListener('click', () => {
  setSidebarOpen(false);
});

// Menu yang sedang aktif tidak mengubah hash, jadi sidebar mobile
// tidak tertutup lewat navigate(). Ketukan menu tetap menutupnya.
$('#nav').addEventListener('click', (ev) => {
  if (!ev.target.closest('.nav-item')) return;
  setSidebarOpen(false);
});

// Health probe — pings the dashboard endpoint so we know server reachable.
async function probeHealth() {
  try {
    await api('/api/dashboard');
    $('#health-dot').className = 'dot ok';
    $('#health-text').textContent = 'server terhubung';
  } catch {
    $('#health-dot').className = 'dot bad';
    $('#health-text').textContent = 'server offline';
  }
}
probeHealth();
setInterval(probeHealth, 30000);

async function loadCurrentUser() {
  try {
    const me = await api('/api/me');
    currentUser = {
      scope: me.scope || (me.role === 'platform' ? 'platform' : 'property'),
      role: me.role || 'platform',
      property_role: me.property_role || null,
      username: me.username || null,
      operator_id: me.operator_id ?? null,
      operator_name: me.operator_name || null,
      nav: Array.isArray(me.nav) ? me.nav : null,
    };
    const name = currentUser.username || '—';
    const roleLabel = isPlatformAdmin()
      ? 'Platform'
      : currentUser.property_role
        ? String(currentUser.property_role)
        : 'property';
    const op = currentUser.operator_name || '';
    // Sidebar sempit: jangan padatkan username + workspace + role jadi satu baris.
    if (isPlatformAdmin()) {
      $('#current-user').textContent = `${name} · Platform`;
    } else if (op) {
      $('#current-user').textContent = `${name} · ${op}`;
    } else {
      $('#current-user').textContent = `${name} · ${roleLabel}`;
    }
    const ws = $('#workspace-label');
    const brandLogo = $('#brand-logo');
    const brandName = $('#brand-name');
    if (isPlatformAdmin()) {
      document.body.classList.add('theme-luckey');
      document.body.classList.remove('theme-mstay');
      document.querySelector('.brand')?.classList.add('is-luckey-svt');
      if (ws) ws.textContent = 'Platform admin';
      if (brandLogo) {
        brandLogo.src = '/luckey-svt-on-dark.png?v=20260921r';
        brandLogo.alt = 'Luckey';
        brandLogo.classList.remove('brand-logo-wide');
        brandLogo.classList.add('brand-logo-svt');
      }
      if (brandName) brandName.textContent = 'LUCKEY';
      document.title = 'LUCKEY · Smart Property Management';
    } else {
      document.body.classList.remove('theme-luckey');
      document.body.classList.add('theme-mstay');
      document.querySelector('.brand')?.classList.remove('is-luckey-svt');
      const opName = currentUser.operator_name || 'Workspace';
      if (ws) ws.textContent = roleLabel;
      if (brandLogo) {
        brandLogo.src = '/mstay_logo.jpeg';
        brandLogo.alt = opName;
        brandLogo.classList.remove('brand-logo-svt');
        brandLogo.classList.add('brand-logo-wide');
      }
      if (brandName) brandName.textContent = opName;
      document.title = `${opName} · Luckey PMS`;
    }
    // Refresh nav visibility after user known
    $$('.nav-item', $('#nav')).forEach((a) => {
      a.style.display = canSeeRoute(a.dataset.route) ? '' : 'none';
    });
  } catch {
    $('#current-user').textContent = '—';
  }
}

$('#logout-btn').addEventListener('click', async () => {
  const isSuper = location.pathname.startsWith('/superadmin');
  try {
    await api('/api/logout', { method: 'POST' });
  } catch (_) {
    // Tetap arahkan ke login meskipun destroy session gagal.
  }
  window.location.replace(isSuper ? '/superadmin/login' : '/login.html');
});

loadCurrentUser().then(() => {
  if (!location.hash) location.hash = '#/dashboard';
  navigate();
});
