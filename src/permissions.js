'use strict';

/**
 * Property-workspace roles (M-Stay cs.) vs Luckey platform admin.
 *
 * Login pintu:
 *   - pengelola properti → scope=property + propertyRole
 *   - admin Luckey      → scope=platform
 */

const PROPERTY_ROLES = ['owner', 'operator', 'receptionist'];

const ROLE_RANK = {
  receptionist: 1,
  operator: 2,
  owner: 3,
};

/** Semua item menu yang bisa di-centang untuk pengelola properti. */
const ASSIGNABLE_NAV = [
  { key: 'dashboard', label: 'Dashboard' },
  { key: 'properties', label: 'Properti & Kamar' },
  { key: 'smartlocks', label: 'Smartlock' },
  { key: 'access-logs', label: 'Access Log' },
  { key: 'tenants', label: 'Penyewa' },
  { key: 'rentals', label: 'Manajemen Sewa' },
  { key: 'bookings', label: 'Booking' },
  { key: 'revenue', label: 'Pendapatan' },
  { key: 'users', label: 'User' },
];

const ALL_NAV_KEYS = [
  'dashboard',
  'properties',
  'smartlocks',
  'access-logs',
  'tenants',
  'rentals',
  'bookings',
  'revenue',
  'users',
  'luckey-accounts',
  'settings',
];

/** Nav default per role (bisa di-override centang di menu User). */
const NAV_BY_ROLE = {
  owner: [
    'dashboard',
    'properties',
    'smartlocks',
    'access-logs',
    'tenants',
    'rentals',
    'bookings',
    'revenue',
    'users',
  ],
  operator: [
    'dashboard',
    'properties',
    'smartlocks',
    'access-logs',
    'tenants',
    'rentals',
    'bookings',
    'revenue',
  ],
  receptionist: [
    'dashboard',
    'smartlocks',
    'access-logs',
    'tenants',
    'rentals',
    'bookings',
  ],
};

/** Platform yang boleh diedit owner workspace (M-STAY cs.). */
const WORKSPACE_SETTINGS_PLATFORMS = [
  'mqtt',
  'smtp',
  'midtrans',
  'bank_transfer',
];

const PERMS = {
  'property:create': ['platform'],
  'property:delete': ['platform'],
  'property:write': ['platform', 'owner', 'operator'],
  'room:write': ['platform', 'owner', 'operator'],
  'lock:write': ['platform'],
  'lock:unlock': ['platform', 'owner', 'operator', 'receptionist'],
  'tenant:write': ['platform', 'owner', 'operator', 'receptionist'],
  'tenant:delete': ['platform', 'owner'],
  'rental:write': ['platform', 'owner', 'operator', 'receptionist'],
  'revenue:read': ['platform', 'owner', 'operator'],
  'revenue:write': ['platform', 'owner'],
  'settings:platform': ['platform'],
  'settings:workspace': ['platform'],
  'users:manage': ['platform', 'owner'],
};

function normalizePropertyRole(role) {
  const r = String(role || '')
    .trim()
    .toLowerCase();
  if (r === 'admin' || r === 'property_admin') return 'owner';
  if (PROPERTY_ROLES.includes(r)) return r;
  return 'operator';
}

function parseNavJson(raw) {
  if (raw == null || raw === '') return null;
  try {
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(arr)) return null;
    const allowed = new Set(ASSIGNABLE_NAV.map((n) => n.key));
    const out = [...new Set(arr.map(String).filter((k) => allowed.has(k)))];
    return out.length ? out : null;
  } catch {
    return null;
  }
}

function defaultNavForRole(role) {
  const pr = normalizePropertyRole(role);
  return [...(NAV_BY_ROLE[pr] || NAV_BY_ROLE.receptionist)];
}

function isPlatformSession(session = {}) {
  // Fail-closed: hanya scope/role platform eksplisit yang berwenang.
  // Sesi kosong atau role null jangan pernah naik jadi platform admin.
  if (session.scope === 'platform') return true;
  if (session.scope === 'property') return false;
  return session.role === 'platform';
}

function isPropertySession(session = {}) {
  return !isPlatformSession(session);
}

function sessionPropertyRole(session = {}) {
  if (isPlatformSession(session)) return null;
  if (session.propertyRole) return normalizePropertyRole(session.propertyRole);
  if (session.role && PROPERTY_ROLES.includes(session.role)) return session.role;
  if (session.role === 'operator') return 'operator';
  return 'operator';
}

function can(session, perm) {
  if (!perm) return true;
  const allowed = PERMS[perm];
  if (!allowed) return false;
  if (isPlatformSession(session)) return allowed.includes('platform');
  const pr = sessionPropertyRole(session);
  return allowed.includes(pr);
}

/**
 * Siapa boleh melihat nilai PIN sewa (angka di layar).
 * Operator / resepsionis hanya boleh regenerate — PIN masuk email penyewa.
 * Platform admin & owner workspace tetap boleh lihat (dukungan / audit).
 */
function canViewRentalPin(session = {}) {
  if (isPlatformSession(session)) return true;
  return sessionPropertyRole(session) === 'owner';
}

/** Strip PIN dari payload API; tetap kirim `has_pin` supaya UI tahu status. */
function publicRentalPinFields(rental, session = {}) {
  const hasPin = Boolean(rental && rental.pin);
  if (canViewRentalPin(session)) {
    return { has_pin: hasPin };
  }
  return { pin: null, has_pin: hasPin };
}

function effectiveNav(session = {}) {
  if (isPlatformSession(session)) return [...ALL_NAV_KEYS];
  if (Array.isArray(session.navOverride) && session.navOverride.length) {
    return session.navOverride.filter((k) =>
      ASSIGNABLE_NAV.some((n) => n.key === k)
    );
  }
  const pr = sessionPropertyRole(session);
  return defaultNavForRole(pr);
}

function canSeeNav(session, route) {
  if (isPlatformSession(session)) return true;
  return effectiveNav(session).includes(route);
}

function atLeast(session, minRole) {
  if (isPlatformSession(session)) return true;
  const pr = sessionPropertyRole(session);
  return (ROLE_RANK[pr] || 0) >= (ROLE_RANK[minRole] || 0);
}

function publicSession(session = {}, { platformUsername } = {}) {
  const platform = isPlatformSession(session);
  const propertyRole = platform ? null : sessionPropertyRole(session);
  return {
    username: session.username || platformUsername || null,
    scope: platform ? 'platform' : 'property',
    role: platform ? 'platform' : 'property',
    property_role: propertyRole,
    operator_id: platform ? null : session.operatorId ?? null,
    operator_name: platform
      ? 'Luckey Platform'
      : session.operatorName || null,
    nav: effectiveNav(session),
  };
}

module.exports = {
  PROPERTY_ROLES,
  NAV_BY_ROLE,
  ASSIGNABLE_NAV,
  ALL_NAV_KEYS,
  PERMS,
  WORKSPACE_SETTINGS_PLATFORMS,
  normalizePropertyRole,
  parseNavJson,
  defaultNavForRole,
  isPlatformSession,
  isPropertySession,
  sessionPropertyRole,
  can,
  canViewRentalPin,
  publicRentalPinFields,
  canSeeNav,
  effectiveNav,
  atLeast,
  publicSession,
};
