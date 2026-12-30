'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');
const axios = require('axios');

const {
  listPlatforms,
  buildPublicView,
  saveCredentials,
  applyToClient,
} = require('./settings');
const { platformDisplayName } = require('./lock-gateway');
const { isValidLockEventMs } = require('./lock-event-time');
  const { MidtransClient } = require('./midtrans');
  const {
    isPlatformSession,
    sessionPropertyRole,
    can,
    canViewRentalPin,
    publicRentalPinFields,
    PROPERTY_ROLES,
    ASSIGNABLE_NAV,
    defaultNavForRole,
    normalizePropertyRole,
    parseNavJson,
    WORKSPACE_SETTINGS_PLATFORMS,
  } = require('./permissions');
  const { scryptHash, scryptVerify, secureEqual } = require('./auth');
const { applyBookingMidtransStatus } = require('./customer-routes');
const {
  withRentalPinLock,
  runGatePinSync,
  runGatePinRevoke,
  scheduleGatePinSync,
  schedulePropertyGateReconcile,
  buildGateReconcilePurgeList,
  pushRentalGatePin,
  removeRentalGatePin,
  syncPropertyGatePins,
  listGateReaderPins,
  deleteGatePinFromDevice,
  revokeAllGatePinsForDevice,
  resolveGatePinDeleteTarget,
} = require('./gate-reader-sync');
const {
  recordRemoteUnlock,
  syncAllAccessLogs,
  syncDeviceAccessLogs,
  withAccessLogSyncLock,
  importOperationLogsFromUnlockResult,
  METHOD_LABEL,
  TARGET_LABEL,
  ACTOR_LABEL,
} = require('./access-log');

/**
 * Build the API router for the property management system.
 *
 * Resources:
 *   /api/properties        — CRUD properties (lokasi properti)
 *   /api/rooms             — CRUD rooms (nomor kamar per properti)
 *   /api/smartlocks        — register locks, assign to rooms, live status
 *   /api/tenants           — penyewa master data (+ foto KTP & foto diri)
 *   /api/rentals           — assign tenant to room for a date range,
 *                            generate 7-digit PIN scoped to the rental window
 *   /api/access-logs       — riwayat buka pintu smartlock & gerbang
 *   /api/device, /api/pins — legacy single-default-device endpoints
 *                            (kept for backwards compatibility / diagnose)
 */
function buildRouter(deps) {
  const {
    store,
    lock,
    tuya,
    ttlock,
    ttlockBle,
    mqttTransport,
    midtrans,
    gateway,
    uploadsDir,
    env = process.env,
    onCredentialsUpdated,
    adminPassword = env.ADMIN_PASSWORD || 'admin1234',
  } = deps;
  const mailer = deps.mailer || require('./mail').createMailer(env);
  const r = express.Router();

  // Map platform name → live client instance, used so a credential save
  // from the UI can hot-reload the right client without a server restart.
  // 'mqtt' bukan platform smartlock per se — it's the shared broker
  // dipakai oleh ttlock-ble-mqtt path. Tetap dimap di sini supaya
  // settings/credentials/mqtt PUT bisa hot-reload transport.
  const platformClients = {
    tuya,
    ttlock,
    'ttlock-ble-mqtt': ttlockBle,
    mqtt: mqttTransport,
    midtrans,
    smtp: mailer,
  };

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        fs.mkdirSync(uploadsDir, { recursive: true });
        cb(null, uploadsDir);
      },
      filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase() || '.bin';
        const id = crypto.randomBytes(8).toString('hex');
        cb(null, `${Date.now()}-${id}${ext}`);
      },
    }),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (!/^image\//.test(file.mimetype)) {
        return cb(new Error('Hanya file gambar yang diizinkan'));
      }
      cb(null, true);
    },
  });

  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined) res.json({ ok: true, data: out });
    } catch (e) {
      let status = e.tuya ? 400 : e.status || 500;
      if (!e.status && !e.tuya) {
        const code = String(e.code || '');
        if (code.includes('SQLITE_CONSTRAINT')) status = 409;
        else if (/wajib|tidak didukung|tidak valid/i.test(e.message || '')) {
          status = 400;
        }
      }
      res.status(status).json({
        ok: false,
        error: e.message,
        tuya: e.tuya || null,
        attempts: e.attempts || null,
        reset_failed: e.reset_failed || null,
      });
    }
  };

  /** Multi-tenant scope from session (null operatorId = platform admin). */
  function operatorScope(req) {
    const session = req.session || {};
    const platform = isPlatformSession(session);
    const operatorId =
      !platform && session.operatorId != null ? Number(session.operatorId) : null;
    const propertyRole = platform ? null : sessionPropertyRole(session);
    return {
      role: platform ? 'platform' : 'property',
      propertyRole,
      operatorId,
      isPlatform: platform,
    };
  }

  /**
   * Workspace pemilik smartlock saat register/pair.
   * Property session → operator login.
   * Platform session → body.operator_id, atau satu-satunya operator di DB
   * (biar lock yang di-pair dari admin Luckey tetap muncul di admin M-STAY).
   */
  function resolveSmartlockOperatorId(req, body = {}) {
    const { isPlatform, operatorId } = operatorScope(req);
    if (!isPlatform) return operatorId;
    const fromBody = body.operator_id ?? body.operatorId;
    if (fromBody != null && fromBody !== '') return Number(fromBody);
    const ops = store.listOperators();
    if (ops.length === 1) return Number(ops[0].id);
    return null;
  }

  function assertCan(req, perm) {
    if (!can(req.session || {}, perm)) {
      forbid('Anda tidak punya izin untuk aksi ini');
    }
  }

  /** Password akun yang sedang login. Salah → 403, supaya sesi tidak ikut putus. */
  function assertCurrentPassword(req, password) {
    if (typeof password !== 'string' || password.length === 0) {
      const e = new Error('Password wajib diisi');
      e.status = 400;
      throw e;
    }
    const session = req.session || {};
    let ok = false;
    if (isPlatformSession(session)) {
      ok = secureEqual(password, adminPassword);
    } else if (session.userId) {
      const user = store.getOperatorUser(session.userId);
      ok = Boolean(user && scryptVerify(password, user.password_hash));
    }
    if (!ok) {
      const e = new Error('Password salah');
      e.status = 403;
      throw e;
    }
  }

  function annotateGatewayAliases(status) {
    if (!status) return status;
    const aliases = store.bridgeAliasMap();
    return {
      ...status,
      gateways: (status.gateways || []).map((g) => ({
        ...g,
        alias: aliases.get(g.gateway_id) || null,
      })),
    };
  }

  function normalizeBridgeAlias(raw) {
    if (raw == null) return null;
    const name = String(raw).trim().replace(/\s+/g, ' ');
    if (!name) return null;
    if (name.length > 40) {
      const e = new Error('Alias maksimal 40 karakter');
      e.status = 400;
      throw e;
    }
    if (/[\u0000-\u001f]/.test(name)) {
      const e = new Error('Alias tidak valid');
      e.status = 400;
      throw e;
    }
    return name;
  }

  /** Rental row aman untuk FE: operator tidak dapat nilai PIN. */
  function presentRental(req, rental) {
    if (!rental) return rental;
    const summary =
      rental.billing_status != null
        ? {}
        : billingSummaryForRental(rental);
    return {
      ...rental,
      ...summary,
      ...publicRentalPinFields(rental, req.session || {}),
    };
  }

  function forbid(message = 'Di luar workspace operator Anda', status = 403) {
    const e = new Error(message);
    e.status = status;
    throw e;
  }

  function assertPropertyAccess(req, propertyId) {
    const { operatorId } = operatorScope(req);
    const prop = store.getProperty(Number(propertyId));
    if (!prop) forbid('Properti tidak ditemukan', 404);
    if (!store.propertyBelongsToOperator(prop.id, operatorId)) {
      forbid('Properti di luar workspace operator Anda');
    }
    return prop;
  }

  function assertRoomAccess(req, roomId) {
    const room = store.getRoom(Number(roomId));
    if (!room) forbid('Kamar tidak ditemukan', 404);
    assertPropertyAccess(req, room.property_id);
    return room;
  }

  function assertRentalAccess(req, rentalId) {
    const rental = store.getRental(Number(rentalId));
    if (!rental) forbid('Sewa tidak ditemukan', 404);
    assertPropertyAccess(req, rental.property_id);
    return rental;
  }

  function assertTenantAccess(req, tenantId) {
    const { operatorId } = operatorScope(req);
    const tenant = store.getTenant(Number(tenantId));
    if (!tenant) forbid('Penyewa tidak ditemukan', 404);
    if (!store.tenantBelongsToOperator(tenant.id, operatorId)) {
      forbid('Penyewa di luar workspace operator Anda');
    }
    return tenant;
  }

  function assertSmartlockAccess(req, deviceId) {
    const { operatorId, isPlatform } = operatorScope(req);
    const lock = store.getSmartlock(deviceId);
    if (!lock) forbid('Smartlock tidak ditemukan', 404);
    if (isPlatform) return lock;
    const scopeOp = lock.scope_operator_id ?? lock.operator_id;
    if (scopeOp == null || Number(scopeOp) !== Number(operatorId)) {
      forbid('Smartlock di luar workspace operator Anda');
    }
    return lock;
  }

  function assertPlatform(req) {
    const { isPlatform } = operatorScope(req);
    if (!isPlatform) forbid('Hanya platform admin yang bisa mengubah pengaturan ini');
  }

  function assertSettingsAccess(req, platform) {
    assertCan(req, 'settings:workspace');
    const { isPlatform } = operatorScope(req);
    if (isPlatform) return;
    const allowed = new Set(WORKSPACE_SETTINGS_PLATFORMS || []);
    if (!allowed.has(String(platform || ''))) {
      forbid(
        `Workspace hanya boleh mengatur: ${(WORKSPACE_SETTINGS_PLATFORMS || []).join(', ')}`
      );
    }
  }

  function settingsPlatformsFor(req) {
    const { isPlatform } = operatorScope(req);
    if (isPlatform) return listPlatforms();
    const allowed = new Set(WORKSPACE_SETTINGS_PLATFORMS || []);
    return listPlatforms().filter((p) => allowed.has(p));
  }

  // ============================================================
  // Properties
  // ============================================================
  r.get(
    '/api/properties',
    wrap(async (req) => {
      const { operatorId } = operatorScope(req);
      return store.listProperties({ operatorId });
    })
  );

  r.post(
    '/api/properties',
    wrap(async (req) => {
      assertCan(req, 'property:create');
      const { name, address, notes, slug, operator_id } = req.body || {};
      return store.createProperty({
        name,
        address,
        notes,
        slug,
        operatorId:
          operator_id != null && operator_id !== ''
            ? Number(operator_id)
            : null,
      });
    })
  );

  r.get(
    '/api/properties/:id',
    wrap(async (req) => {
      const prop = assertPropertyAccess(req, req.params.id);
      const rooms = store.listRooms({ propertyId: prop.id });
      return { ...prop, rooms };
    })
  );

  r.patch(
    '/api/properties/:id',
    wrap(async (req) => {
      assertPropertyAccess(req, req.params.id);
      assertCan(req, 'property:write');
      const { isPlatform } = operatorScope(req);
      const body = req.body || {};
      const patch = {
        name: body.name,
        address: body.address,
        notes: body.notes,
        slug: body.slug,
      };
      if (isPlatform && ('operator_id' in body || 'operatorId' in body)) {
        patch.operatorId = body.operator_id ?? body.operatorId;
      }
      return store.updateProperty(Number(req.params.id), patch);
    })
  );

  r.delete(
    '/api/properties/:id',
    wrap(async (req) => {
      assertCan(req, 'property:delete');
      assertPropertyAccess(req, req.params.id);
      return { deleted: store.deleteProperty(Number(req.params.id)) };
    })
  );

  r.get(
    '/api/operators',
    wrap(async (req) => {
      const { isPlatform, operatorId } = operatorScope(req);
      if (isPlatform) return store.listOperators();
      const op = store.getOperator(operatorId);
      return op ? [op] : [];
    })
  );

  // ============================================================
  // Marketplace bookings (konfirmasi transfer bank + kirim QR)
  // ============================================================
  const {
    sendBookingPaidQrEmail,
  } = require('./bank-transfer');

  r.get(
    '/api/bookings',
    wrap(async (req) => {
      assertCan(req, 'rental:write');
      const { operatorId } = operatorScope(req);
      const raw = req.query.status || req.query.statuses || undefined;
      if (raw === 'needs_action') {
        return store.listBookings({
          operatorId,
          statuses: ['awaiting_confirmation', 'pending_payment'],
        });
      }
      if (raw && String(raw).includes(',')) {
        return store.listBookings({
          operatorId,
          statuses: String(raw).split(',').map((s) => s.trim()).filter(Boolean),
        });
      }
      return store.listBookings({ operatorId, status: raw });
    })
  );

  r.post(
    '/api/bookings/:id/assign-room',
    wrap(async (req) => {
      assertCan(req, 'rental:write');
      const booking = store.getBooking(Number(req.params.id));
      if (!booking) forbid('Booking tidak ditemukan', 404);
      assertPropertyAccess(req, booking.property_id);
      const roomId = Number((req.body || {}).room_id || (req.body || {}).roomId);
      if (!roomId) forbid('room_id wajib', 400);
      return store.assignBookingRoom(booking.id, roomId);
    })
  );

  r.get(
    '/api/bookings/:id/assignable-rooms',
    wrap(async (req) => {
      assertCan(req, 'rental:write');
      const booking = store.getBooking(Number(req.params.id));
      if (!booking) forbid('Booking tidak ditemukan', 404);
      assertPropertyAccess(req, booking.property_id);
      const rooms = store.listAvailableRooms({
        propertyId: booking.property_id,
        checkInAt: booking.check_in_at,
        checkOutAt: booking.check_out_at,
        roomType: booking.room_type || undefined,
      });
      // Include currently assigned room even if "busy" by this booking
      if (booking.room_id && !rooms.some((r) => r.id === booking.room_id)) {
        const cur = store.getRoom(booking.room_id);
        if (cur) rooms.unshift(cur);
      }
      return rooms.map((r) => ({
        id: r.id,
        number: r.number,
        name: r.name,
        room_type: r.room_type,
      }));
    })
  );

  r.post(
    '/api/bookings/:id/confirm-payment',
    wrap(async (req) => {
      assertCan(req, 'rental:write');
      const booking = store.getBooking(Number(req.params.id));
      if (!booking) forbid('Booking tidak ditemukan', 404);
      assertPropertyAccess(req, booking.property_id);
      if (
        booking.status !== 'pending_payment' &&
        booking.status !== 'awaiting_confirmation'
      ) {
        forbid('Booking ini tidak menunggu pembayaran', 400);
      }
      const paid = store.markBookingPaid(booking.id);
      let fresh = paid;
      try {
        const mailResult = await sendBookingPaidQrEmail(mailer, paid);
        if (!mailResult.ok) {
          console.warn('[luckey-mail] booking qr (confirm):', mailResult.error);
        } else {
          fresh = store.updateBooking(paid.id, { qrEmailSentAt: Date.now() });
        }
      } catch (err) {
        console.warn('[luckey-mail] booking qr (confirm):', err.message);
      }
      return fresh;
    })
  );

  r.post(
    '/api/bookings/:id/reject-proof',
    wrap(async (req) => {
      assertCan(req, 'rental:write');
      const booking = store.getBooking(Number(req.params.id));
      if (!booking) forbid('Booking tidak ditemukan', 404);
      assertPropertyAccess(req, booking.property_id);
      const reason =
        req.body && req.body.reason != null
          ? String(req.body.reason).trim()
          : '';
      const oldPath = booking.payment_proof_path;
      const updated = store.rejectBookingPaymentProof(booking.id, {
        reason: reason || undefined,
      });
      if (oldPath) tryUnlink(uploadsDir, oldPath);
      return updated;
    })
  );

  r.get('/api/bookings/:id/payment-proof', (req, res) => {
    try {
      assertCan(req, 'rental:write');
      const booking = store.getBooking(Number(req.params.id));
      if (!booking) {
        return res.status(404).json({ ok: false, error: 'Tidak ditemukan' });
      }
      assertPropertyAccess(req, booking.property_id);
      const filename = booking.payment_proof_path;
      if (!filename) {
        return res.status(404).json({ ok: false, error: 'Bukti belum diunggah' });
      }
      const safe = path.basename(filename);
      return res.sendFile(path.join(uploadsDir, safe));
    } catch (e) {
      const status = e.status || 500;
      return res.status(status).json({ ok: false, error: e.message });
    }
  });

  r.post(
    '/api/bookings/:id/resend-qr',
    wrap(async (req) => {
      assertCan(req, 'rental:write');
      const booking = store.getBooking(Number(req.params.id));
      if (!booking) forbid('Booking tidak ditemukan', 404);
      assertPropertyAccess(req, booking.property_id);
      if (!['paid', 'checked_in'].includes(booking.status)) {
        forbid('QR hanya untuk booking yang sudah lunas', 400);
      }
      const mailResult = await sendBookingPaidQrEmail(mailer, booking);
      if (!mailResult.ok) {
        const e = new Error(mailResult.error || 'Gagal kirim QR');
        e.status = 502;
        throw e;
      }
      const fresh = store.updateBooking(booking.id, { qrEmailSentAt: Date.now() });
      return {
        sent: true,
        to: booking.guest_email,
        messageId: mailResult.messageId,
        booking: fresh,
      };
    })
  );

  r.post(
    '/api/bookings/:id/cancel',
    wrap(async (req) => {
      assertCan(req, 'rental:write');
      const booking = store.getBooking(Number(req.params.id));
      if (!booking) forbid('Booking tidak ditemukan', 404);
      assertPropertyAccess(req, booking.property_id);

      const pendingIntents = store.db
        .prepare(
          `SELECT * FROM booking_payment_intents
            WHERE booking_id = ? AND status = 'pending'
            ORDER BY created_at DESC`
        )
        .all(booking.id);
      for (const intent of pendingIntents) {
        if (midtrans && midtrans.isConfigured()) {
          try {
            await midtrans.cancelTransaction(intent.order_id);
          } catch (err) {
            console.warn(`[luckey-qris] admin cancel ${intent.order_id}: ${err.message}`);
          }
        }
        store.updateBookingPaymentIntent(intent.order_id, { status: 'cancel' });
      }

      return store.cancelBooking(booking.id, { by: 'admin' });
    })
  );

  // Check-out booking dari menu Booking (tanpa scan QR di Reception).
  // Membebaskan kamar supaya bisa di-assign lagi.
  r.post(
    '/api/bookings/:id/check-out',
    wrap(async (req) => {
      assertCan(req, 'rental:write');
      const booking = store.getBooking(Number(req.params.id));
      if (!booking) forbid('Booking tidak ditemukan', 404);
      assertPropertyAccess(req, booking.property_id);
      if (booking.status !== 'checked_in' && booking.status !== 'paid') {
        forbid('Hanya booking checked-in / paid yang bisa di-check-out', 400);
      }

      if (
        booking.pin_device_id &&
        booking.pin_password_id &&
        gateway?.deleteSingleTempPassword
      ) {
        try {
          await gateway.deleteSingleTempPassword(
            booking.pin_password_id,
            booking.pin_device_id,
            { priority: 'room' }
          );
        } catch (err) {
          console.warn('[luckey] admin check-out revoke pin:', err.message);
        }
      }

      return store.updateBooking(booking.id, {
        status: 'checked_out',
        checkedOutAt: Date.now(),
        pin: null,
        pinPasswordId: null,
        pinDeviceId: null,
      });
    })
  );

  // ============================================================
  // Workspace users (pengelola properti)
  // ============================================================
  function publicOperatorUser(u) {
    if (!u) return null;
    const role = normalizePropertyRole(u.role);
    const custom = parseNavJson(u.nav_json);
    return {
      id: u.id,
      operator_id: u.operator_id,
      operator_name: u.operator_name,
      operator_slug: u.operator_slug,
      username: u.username,
      full_name: u.full_name,
      role,
      nav: custom || defaultNavForRole(role),
      nav_custom: Boolean(custom),
      created_at: u.created_at,
    };
  }

  function assertUserManageAccess(req, targetOperatorId) {
    assertCan(req, 'users:manage');
    const { isPlatform, operatorId } = operatorScope(req);
    if (isPlatform) return;
    if (Number(targetOperatorId) !== Number(operatorId)) {
      forbid('User di luar workspace Anda');
    }
  }

  r.get(
    '/api/users/meta',
    wrap(async (req) => {
      assertCan(req, 'users:manage');
      return {
        roles: PROPERTY_ROLES.map((r) => ({
          value: r,
          label:
            r === 'owner'
              ? 'Owner'
              : r === 'operator'
                ? 'Operator'
                : 'Resepsionis',
          default_nav: defaultNavForRole(r),
        })),
        menus: ASSIGNABLE_NAV,
      };
    })
  );

  r.get(
    '/api/users',
    wrap(async (req) => {
      assertCan(req, 'users:manage');
      const { isPlatform, operatorId } = operatorScope(req);
      const qOp =
        req.query.operator_id != null && req.query.operator_id !== ''
          ? Number(req.query.operator_id)
          : null;
      const scopeOp = isPlatform ? qOp : operatorId;
      const rows = store.listOperatorUsers({
        operatorId: scopeOp != null ? scopeOp : undefined,
      });
      // Platform tanpa filter: semua. Property: hanya workspace sendiri.
      const filtered = isPlatform
        ? rows
        : rows.filter((u) => Number(u.operator_id) === Number(operatorId));
      return filtered.map(publicOperatorUser);
    })
  );

  r.post(
    '/api/users',
    wrap(async (req) => {
      const body = req.body || {};
      const { isPlatform, operatorId } = operatorScope(req);
      const targetOp = isPlatform
        ? Number(body.operator_id || body.operatorId)
        : Number(operatorId);
      if (!Number.isFinite(targetOp)) {
        const e = new Error('operator_id wajib');
        e.status = 400;
        throw e;
      }
      assertUserManageAccess(req, targetOp);
      if (!store.getOperator(targetOp)) {
        const e = new Error('Workspace tidak ditemukan');
        e.status = 404;
        throw e;
      }
      const role = normalizePropertyRole(body.role || 'operator');
      if (!isPlatform && role === 'owner' && sessionPropertyRole(req.session) !== 'owner') {
        forbid('Hanya owner yang bisa menambah owner lain');
      }
      const password = body.password;
      if (!password || String(password).length < 6) {
        const e = new Error('Password minimal 6 karakter');
        e.status = 400;
        throw e;
      }
      let navJson = null;
      if (Array.isArray(body.nav)) {
        navJson = parseNavJson(body.nav) || defaultNavForRole(role);
      }
      const user = store.createOperatorUser({
        operatorId: targetOp,
        username: body.username,
        passwordHash: scryptHash(password),
        fullName: body.full_name || body.fullName,
        role,
        navJson,
      });
      return publicOperatorUser(user);
    })
  );

  r.patch(
    '/api/users/:id',
    wrap(async (req) => {
      const existing = store.getOperatorUser(Number(req.params.id));
      if (!existing) {
        const e = new Error('User tidak ditemukan');
        e.status = 404;
        throw e;
      }
      assertUserManageAccess(req, existing.operator_id);
      const body = req.body || {};
      const { isPlatform, operatorId } = operatorScope(req);

      const patch = {};
      if (body.full_name !== undefined || body.fullName !== undefined) {
        patch.fullName = body.full_name ?? body.fullName;
      }
      if (body.username !== undefined) patch.username = body.username;
      if (body.role !== undefined) {
        const nextRole = normalizePropertyRole(body.role);
        const prevRole = normalizePropertyRole(existing.role);
        if (
          prevRole === 'owner' &&
          nextRole !== 'owner' &&
          store.countOwners(existing.operator_id) <= 1
        ) {
          const e = new Error('Minimal satu owner di workspace');
          e.status = 400;
          throw e;
        }
        patch.role = nextRole;
      }
      if (body.password !== undefined && body.password !== null && String(body.password) !== '') {
        if (String(body.password).length < 6) {
          const e = new Error('Password minimal 6 karakter');
          e.status = 400;
          throw e;
        }
        patch.passwordHash = scryptHash(body.password);
      }
      if (body.nav !== undefined) {
        if (body.nav == null) patch.navJson = null;
        else {
          const parsed = parseNavJson(body.nav);
          patch.navJson = parsed || defaultNavForRole(patch.role || existing.role);
        }
      }
      if (isPlatform && (body.operator_id != null || body.operatorId != null)) {
        patch.operatorId = Number(body.operator_id ?? body.operatorId);
      }

      const updated = store.updateOperatorUser(existing.id, patch);
      // Refresh sesi jika mengedit diri sendiri
      if (req.session?.userId && Number(req.session.userId) === Number(updated.id)) {
        req.session.propertyRole = normalizePropertyRole(updated.role);
        req.session.navOverride = parseNavJson(updated.nav_json);
        req.session.username = updated.username;
      }
      void operatorId;
      return publicOperatorUser(updated);
    })
  );

  r.delete(
    '/api/users/:id',
    wrap(async (req) => {
      const existing = store.getOperatorUser(Number(req.params.id));
      if (!existing) {
        const e = new Error('User tidak ditemukan');
        e.status = 404;
        throw e;
      }
      assertUserManageAccess(req, existing.operator_id);
      if (req.session?.userId && Number(req.session.userId) === Number(existing.id)) {
        const e = new Error('Tidak bisa menghapus akun yang sedang dipakai');
        e.status = 400;
        throw e;
      }
      if (
        normalizePropertyRole(existing.role) === 'owner' &&
        store.countOwners(existing.operator_id) <= 1
      ) {
        const e = new Error('Minimal satu owner di workspace');
        e.status = 400;
        throw e;
      }
      store.deleteOperatorUser(existing.id);
      return { deleted: true };
    })
  );

  // ============================================================
  // Akun Luckey (customers marketplace /book) — platform only
  // ============================================================
  function publicLuckeyAccount(c) {
    return {
      id: c.id,
      email: c.email,
      full_name: c.full_name,
      phone: c.phone,
      address: c.address,
      nik: c.nik,
      has_ktp: Boolean(c.ktp_path),
      has_selfie: Boolean(c.selfie_path),
      email_verified: Boolean(c.email_verified_at),
      email_verified_at: c.email_verified_at,
      tenant_id: c.tenant_id,
      tenant_name: c.tenant_name || null,
      is_penyewa: Boolean(c.tenant_id),
      booking_count: c.booking_count || 0,
      paid_booking_count: c.paid_booking_count || 0,
      created_at: c.created_at,
    };
  }

  r.get(
    '/api/luckey-accounts',
    wrap(async (req) => {
      assertPlatform(req);
      return store.listCustomers().map(publicLuckeyAccount);
    })
  );

  r.patch(
    '/api/luckey-accounts/:id',
    wrap(async (req) => {
      assertPlatform(req);
      const id = Number(req.params.id);
      const existing = store.getCustomer(id);
      if (!existing || existing.password_hash === '!') {
        const e = new Error('Akun tidak ditemukan');
        e.status = 404;
        throw e;
      }
      const body = req.body || {};
      const patch = {};
      if (body.full_name !== undefined || body.fullName !== undefined) {
        patch.fullName = body.full_name ?? body.fullName;
      }
      if (body.email !== undefined) patch.email = body.email;
      if (body.phone !== undefined) patch.phone = body.phone;
      if (body.address !== undefined) patch.address = body.address;
      if (body.nik !== undefined) patch.nik = body.nik;
      if (body.password !== undefined && body.password !== null && String(body.password) !== '') {
        if (String(body.password).length < 6) {
          const e = new Error('Password baru minimal 6 karakter');
          e.status = 400;
          throw e;
        }
        patch.passwordHash = scryptHash(body.password);
      }
      if (!Object.keys(patch).length) {
        const e = new Error('Tidak ada data yang diubah');
        e.status = 400;
        throw e;
      }
      store.updateCustomer(id, patch);
      const listed = store.listCustomers().find((c) => c.id === id);
      return listed
        ? publicLuckeyAccount(listed)
        : publicLuckeyAccount({
            ...store.getCustomer(id),
            tenant_name: null,
            booking_count: 0,
            paid_booking_count: 0,
          });
    })
  );

  r.delete(
    '/api/luckey-accounts/:id',
    wrap(async (req) => {
      assertPlatform(req);
      const id = Number(req.params.id);
      store.deleteCustomer(id);
      return { deleted: true, id };
    })
  );

  r.get(
    '/api/properties/:id/gate-reader',
    wrap(async (req) => {
      const propertyId = Number(req.params.id);
      assertPropertyAccess(req, propertyId);
      const gate = store.getPropertyGateReader(propertyId);
      const sync = gate ? store.listGatePinSyncForProperty(propertyId) : [];
      const activePins = gate
        ? store.listActiveRentalsWithPinForProperty(propertyId)
        : [];
      return {
        enabled: Boolean(gate),
        gate_reader: gate || null,
        synced_pins: sync,
        active_rental_pins: activePins.length,
        pending_sync: activePins.filter(
          (r) => !sync.some((s) => s.rental_id === r.id && s.pin === r.pin)
        ).length,
      };
    })
  );

  r.put(
    '/api/properties/:id/gate-reader',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      const propertyId = Number(req.params.id);
      assertPropertyAccess(req, propertyId);
      const body = req.body || {};
      const deviceId =
        body.device_id === null || body.device_id === ''
          ? null
          : body.device_id
            ? String(body.device_id).trim()
            : undefined;

      if (deviceId === undefined) {
        const e = new Error('device_id wajib (string smartlock atau null untuk nonaktifkan)');
        e.status = 400;
        throw e;
      }

      const previous = store.getPropertyGateReader(propertyId);

      if (!deviceId) {
        if (previous) {
          await revokeAllGatePinsForDevice(store, gateway, previous.device_id);
          store.clearPropertyGateReader(propertyId);
        }
        return { enabled: false, gate_reader: null };
      }

      if (previous && previous.device_id !== deviceId) {
        await revokeAllGatePinsForDevice(store, gateway, previous.device_id);
        store.clearPropertyGateReader(propertyId);
      }

      const gate = store.setPropertyGateReader(propertyId, deviceId);
      const syncResult = await syncPropertyGatePins(store, gateway, propertyId, { force: true });
      return {
        enabled: true,
        gate_reader: gate,
        sync: syncResult,
      };
    })
  );

  r.post(
    '/api/properties/:id/gate-reader/sync',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      const propertyId = Number(req.params.id);
      assertPropertyAccess(req, propertyId);
      const gate = store.getPropertyGateReader(propertyId);
      if (!gate) {
        const e = new Error('Reader gerbang belum diaktifkan untuk properti ini');
        e.status = 400;
        throw e;
      }
      // force_clear: kosongkan tabel PIN gerbang dulu — memulihkan PIN yang
      // masuk blacklist firmware (keypad menolak walau PIN sudah ditulis).
      const forceClear =
        req.query.force_clear === '1' ||
        (req.body && (req.body.force_clear === true || req.body.force_clear === '1'));
      return syncPropertyGatePins(store, gateway, propertyId, { forceClear });
    })
  );

  r.get(
    '/api/properties/:id/gate-reader/pins',
    wrap(async (req) => {
      const propertyId = Number(req.params.id);
      assertPropertyAccess(req, propertyId);
      return listGateReaderPins(store, gateway, propertyId, {
        refresh: req.query.refresh === '1',
      });
    })
  );

  r.delete(
    '/api/properties/:id/gate-reader/pins',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      const propertyId = Number(req.params.id);
      assertPropertyAccess(req, propertyId);
      const pin = req.body && req.body.pin;
      if (!pin) {
        const e = new Error('pin wajib diisi (4-6 digit)');
        e.status = 400;
        throw e;
      }
      return deleteGatePinFromDevice(store, gateway, propertyId, pin);
    })
  );

  // ============================================================
  // Rooms
  // ============================================================
  r.get(
    '/api/rooms',
    wrap(async (req) => {
      const { operatorId } = operatorScope(req);
      const propertyId = req.query.property_id
        ? Number(req.query.property_id)
        : undefined;
      if (propertyId) assertPropertyAccess(req, propertyId);
      return store.listRooms({ propertyId, operatorId });
    })
  );

  r.post(
    '/api/rooms',
    wrap(async (req) => {
      assertCan(req, 'room:write');
      const {
        property_id,
        number,
        name,
        notes,
        price_daily,
        price_monthly,
        price_yearly,
        discount_percent,
        room_type,
        roomType,
      } = req.body || {};
      assertPropertyAccess(req, property_id);
      const priceDaily = normalizeRoomPrice(price_daily, 'price_daily');
      const priceMonthly = normalizeRoomPrice(price_monthly, 'price_monthly');
      const priceYearly = normalizeRoomPrice(price_yearly, 'price_yearly');
      return store.createRoom({
        propertyId: Number(property_id),
        number,
        name,
        notes,
        priceDaily,
        priceMonthly,
        priceYearly,
        discountPercent: discount_percent,
        roomType: normalizeRoomType(room_type ?? roomType, { required: true }),
      });
    })
  );

  r.get(
    '/api/rooms/:id',
    wrap(async (req) => assertRoomAccess(req, req.params.id))
  );

  // Occupancy calendar: active rentals + paid/checked_in bookings for one room.
  // Query: from & to as unix seconds (to exclusive), or YYYY-MM-DD (WIB calendar days).
  r.get(
    '/api/rooms/:id/occupancy',
    wrap(async (req) => {
      const room = assertRoomAccess(req, req.params.id);
      const parseBound = (raw, fallbackSec) => {
        if (raw == null || raw === '') return fallbackSec;
        const s = String(raw);
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
          const [y, m, d] = s.split('-').map(Number);
          // Midnight WIB = previous day 17:00 UTC → store uses 00:00 UTC = 07:00 WIB.
          // Calendar day D in hotel ops = Date.UTC(y, m-1, d) / 1000.
          return Math.floor(Date.UTC(y, m - 1, d) / 1000);
        }
        const n = Number(s);
        if (!Number.isFinite(n)) {
          forbid('from/to harus unix detik atau YYYY-MM-DD', 400);
        }
        return Math.floor(n);
      };
      const now = new Date();
      const defaultFrom = Math.floor(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000
      );
      const defaultTo = Math.floor(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000
      );
      const fromSec = parseBound(req.query.from, defaultFrom);
      const toSec = parseBound(req.query.to, defaultTo);
      const intervals = store.listRoomOccupancy({
        roomId: room.id,
        fromSec,
        toSec,
      });
      return {
        room: {
          id: room.id,
          number: room.number,
          name: room.name,
        },
        from: fromSec,
        to: toSec,
        intervals,
      };
    })
  );

  r.patch(
    '/api/rooms/:id',
    wrap(async (req) => {
      assertCan(req, 'room:write');
      assertRoomAccess(req, req.params.id);
      const body = req.body || {};
      const patch = {
        number: body.number,
        name: body.name,
        notes: body.notes,
      };
      // Only include price fields if explicitly provided so PATCH stays
      // partial (omitted = unchanged, '' = clear, number = set).
      if ('price_daily'   in body) patch.priceDaily   = normalizeRoomPrice(body.price_daily, 'price_daily');
      if ('price_monthly' in body) patch.priceMonthly = normalizeRoomPrice(body.price_monthly, 'price_monthly');
      if ('price_yearly'  in body) patch.priceYearly  = normalizeRoomPrice(body.price_yearly, 'price_yearly');
      if ('discount_percent' in body) patch.discountPercent = body.discount_percent;
      if ('room_type' in body || 'roomType' in body) {
        patch.roomType = normalizeRoomType(body.room_type ?? body.roomType, { required: true });
      }
      if ('bookable' in body) patch.bookable = body.bookable;
      return store.updateRoom(Number(req.params.id), patch);
    })
  );

  r.delete(
    '/api/rooms/:id',
    wrap(async (req) => {
      assertCan(req, 'room:write');
      assertRoomAccess(req, req.params.id);
      return { deleted: store.deleteRoom(Number(req.params.id)) };
    })
  );

  // ============================================================
  // Smartlocks
  // ============================================================

  // List smartlocks. By default returns cached fields (battery, last
  // lock/unlock timestamp, label). Pass ?refresh=1 to pull the freshest
  // values from each lock's platform — slower (1 API call set per lock),
  // use only on user-initiated refresh. Per-row error is captured in
  // `live_error` so a single failing lock doesn't block the rest.
  r.get(
    '/api/smartlocks',
    wrap(async (req) => {
      const { operatorId } = operatorScope(req);
      const locks = store.listSmartlocks({ operatorId });
      const refresh = req.query.refresh === '1';
      if (!refresh || locks.length === 0) {
        return locks.map((l) => enrichSmartlockRow(l, store));
      }
      const snaps = await Promise.all(
        locks.map(async (l) => {
          try {
            // Baterai lock Simplo hanya terbaca dari advertising BLE, jadi
            // saat refresh manual sekalian probe kalau angkanya belum ada.
            // Lock yang sudah punya nilai dilewati supaya refresh tetap cepat.
            const probeBattery =
              l.platform === 'ttlock-ble-mqtt' && l.last_battery == null;
            const snap = await gateway.getDeviceSnapshot(l.device_id, { probeBattery });
            const statusPatch = {
              lastSeenMs: snap.last_seen_ms,
              deviceName: snap.info && snap.info.name,
            };
            if (snap.battery != null) statusPatch.battery = snap.battery;
            store.updateSmartlockStatus(l.device_id, statusPatch);
            return { l, snap, error: null };
          } catch (e) {
            return { l, snap: null, error: e.message };
          }
        })
      );
      return snaps.map(({ l, snap, error }) => {
        const row = enrichSmartlockRow({
          ...l,
          last_battery: snap && snap.battery != null ? snap.battery : l.last_battery,
          last_seen_ms: snap && snap.last_seen_ms ? snap.last_seen_ms : l.last_seen_ms,
          tuya_name:
            snap && snap.info && snap.info.name ? snap.info.name : l.tuya_name,
          last_status_at: Date.now(),
          gateway_id:
            snap && snap.status && snap.status.gateway_id
              ? snap.status.gateway_id
              : l.gateway_id,
        }, store);
        return { ...row, live_error: error };
      });
    })
  );

  r.post(
    '/api/smartlocks',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      // The display name is sourced from the upstream platform (Tuya
      // info.name / TTLock lockAlias), not from operator input — so the
      // register form only needs device_id + platform + notes.
      const { device_id, platform, notes } = req.body || {};
      const operatorId = resolveSmartlockOperatorId(req, req.body || {});
      const reg = store.registerSmartlock({
        deviceId: device_id,
        platform: platform || 'tuya',
        name: null,
        notes,
        operatorId,
      });
      // Best-effort: kick a one-shot snapshot so the row shows up live
      // quickly (caches device label, battery, last lock/unlock event
      // timestamp). Failures are swallowed — the row still renders from
      // the cached register-time fields.
      gateway.getDeviceSnapshot(reg.device_id)
        .then((snap) => {
          const statusPatch = {
            lastSeenMs: snap.last_seen_ms,
            deviceName: snap.info && snap.info.name,
          };
          if (snap.battery != null) statusPatch.battery = snap.battery;
          store.updateSmartlockStatus(reg.device_id, statusPatch);
        })
        .catch(() => {});
      return store.getSmartlock(reg.device_id);
    })
  );

  // Discover devices that the configured cloud project has access to —
  // useful so the operator can pick a device from a dropdown instead of
  // typing the ID. Default platform=tuya; pass ?platform=ttlock for TTLock.
  r.get(
    '/api/smartlocks/discover',
    wrap(async (req) => {
      const platform = (req.query.platform || 'tuya').toLowerCase();
      return gateway.discoverDevices(platform);
    })
  );

  // Gateway yang boleh dilihat / di-restart sesi ini.
  // Platform Luckey: semua bridge di broker. Workspace properti (M-STAY):
  // hanya bridge yang namanya mengandung "mstay", supaya tidak menyentuh
  // bridge properti lain.
  function gatewaysForSession(req) {
    if (!mqttTransport) {
      return {
        configured: false,
        connected: false,
        online: false,
        gateways: [],
        filter: 'none',
      };
    }
    const s = mqttTransport.getStatus();
    const aliases = store.bridgeAliasMap();
    const allGateways = (s.gateways || []).map((g) => ({
      gateway_id: g.gateway_id,
      status: g.status,
      alias: aliases.get(g.gateway_id) || null,
    }));
    const platform = isPlatformSession(req.session || {});
    const gateways = platform
      ? allGateways
      : allGateways.filter((g) => /m-?stay/i.test(String(g.gateway_id || '')));
    const onlineCount = gateways.filter((g) => g.status === 'online').length;
    return {
      configured: Boolean(s.configured),
      connected: Boolean(s.connected),
      online: Boolean(s.connected && onlineCount > 0),
      online_count: onlineCount,
      gateway_count: gateways.length,
      gateways,
      filter: platform ? 'all' : 'mstay',
    };
  }

  // Ringkas status Simplo Bridge (ESP32 gateway) untuk indikator UI
  // di halaman Smartlock — bisa diakses operator & admin workspace.
  r.get(
    '/api/smartlocks/bridge-status',
    wrap(async (req) => gatewaysForSession(req))
  );

  // Restart satu ESP32 bridge. Masing-masing gateway_id dikirim terpisah.
  r.post(
    '/api/smartlocks/gateways/:gateway_id/reboot',
    wrap(async (req) => {
      assertCan(req, 'lock:unlock');
      const gatewayId = decodeURIComponent(String(req.params.gateway_id || '')).trim();
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(gatewayId)) {
        const e = new Error('gateway_id tidak valid');
        e.status = 400;
        throw e;
      }
      const listed = gatewaysForSession(req);
      const gw = (listed.gateways || []).find((g) => g.gateway_id === gatewayId);
      if (!gw) {
        const e = new Error('Bridge tidak ada di workspace ini');
        e.status = 404;
        throw e;
      }
      if (gw.status !== 'online') {
        const e = new Error(
          `Bridge ${gatewayId} sedang offline. Restart jarak jauh hanya bisa saat bridge online.`
        );
        e.status = 409;
        throw e;
      }
      if (!ttlockBle) {
        const e = new Error('Simplo Bridge client belum di-init');
        e.status = 500;
        throw e;
      }
      return ttlockBle.rebootGateway(gatewayId);
    })
  );

  // Scope semua operasi per-device ke workspace operator.
  r.use((req, res, next) => {
    const m = String(req.path || '').match(/^\/api\/smartlocks\/([^/]+)/);
    if (!m || m[1] === 'discover') return next();
    try {
      assertSmartlockAccess(req, decodeURIComponent(m[1]));
      next();
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  r.get(
    '/api/smartlocks/:device_id',
    wrap(async (req) => {
      const reg = store.getSmartlock(req.params.device_id);
      if (!reg) {
        const e = new Error('Smartlock belum terdaftar');
        e.status = 404;
        throw e;
      }
      let snap = null;
      try {
        const probeBattery = req.query.refresh === '1';
        snap = await gateway.getDeviceSnapshot(reg.device_id, { probeBattery });
        const statusPatch = {
          lastSeenMs: snap.last_seen_ms,
          deviceName: snap.info && snap.info.name,
        };
        if (snap.battery != null) statusPatch.battery = snap.battery;
        store.updateSmartlockStatus(reg.device_id, statusPatch);
      } catch (e) {
        snap = { error: e.message };
      }
      const row = enrichSmartlockRow(store.getSmartlock(reg.device_id), store);
      if (reg.platform === 'ttlock-ble-mqtt') {
        const ble = store.getTtlockBleLock(reg.device_id);
        if (ble) {
          row.lock_alias = ble.lock_alias;
          row.lock_mac = ble.lock_mac;
          row.gateway_id = ble.gateway_id;
        }
      }
      return { ...row, snapshot: snap };
    })
  );

  r.patch(
    '/api/smartlocks/:device_id',
    wrap(async (req) => {
      const deviceId = req.params.device_id;
      const body = req.body || {};
      const reg = store.getSmartlock(deviceId);
      if (!reg) {
        const e = new Error('Smartlock belum terdaftar');
        e.status = 404;
        throw e;
      }
      if (body.name !== undefined) {
        const trimmed = String(body.name).trim();
        if (!trimmed) {
          const e = new Error('Nama alias tidak boleh kosong');
          e.status = 400;
          throw e;
        }
        body.name = trimmed;
      }
      const updated = store.updateSmartlock(deviceId, body);
      if (reg.platform === 'ttlock-ble-mqtt' && body.name !== undefined) {
        store.updateTtlockBleLockAlias(deviceId, body.name);
      }
      return updated;
    })
  );

  r.post(
    '/api/smartlocks/:device_id/assign',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      assertSmartlockAccess(req, req.params.device_id);
      const body = req.body || {};
      const hasRoomField = Object.prototype.hasOwnProperty.call(body, 'room_id')
        || Object.prototype.hasOwnProperty.call(body, 'roomId');
      if (!hasRoomField) {
        forbid(
          'room_id wajib (nomor kamar, atau null untuk melepas assign)',
          400
        );
      }
      const roomIdRaw = body.room_id ?? body.roomId;
      const roomId =
        roomIdRaw === null || roomIdRaw === '' || roomIdRaw === undefined
          ? null
          : Number(roomIdRaw);
      if (roomId != null) {
        if (!Number.isFinite(roomId) || roomId <= 0) {
          forbid('room_id tidak valid', 400);
        }
        assertRoomAccess(req, roomId);
        const gateUse = store.findGateReaderByDevice(req.params.device_id);
        if (gateUse) {
          const e = new Error(
            `Smartlock ini dipakai sebagai reader gerbang di properti "${gateUse.property_name}". ` +
              'Nonaktifkan reader gerbang dulu sebelum assign ke kamar.'
          );
          e.status = 400;
          throw e;
        }
      }
      return store.assignSmartlock(req.params.device_id, roomId);
    })
  );

  r.delete(
    '/api/smartlocks/:device_id',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      const deviceId = req.params.device_id;
      const force =
        req.query.force === '1' ||
        req.query.force === 'true' ||
        (req.body && (req.body.force === true || req.body.force === '1'));

      const row = store.getSmartlock(deviceId);
      if (!row) {
        const e = new Error(`Smartlock "${deviceId}" tidak ditemukan`);
        e.status = 404;
        throw e;
      }

      let reset = null;
      if ((row.platform || '').toLowerCase() === 'ttlock-ble-mqtt') {
        const bleRow = store.getTtlockBleLock(deviceId);
        if (!force && bleRow) {
          try {
            reset = await gateway.resetSimploLock(deviceId);
          } catch (e) {
            const err = new Error(
              `Gagal reset lock via Simplo Bridge: ${e.message}. ` +
              'Pastikan ESP32 gateway online dan sentuh keypad lock saat proses berjalan.'
            );
            err.status = 502;
            err.reset_failed = true;
            throw err;
          }
        } else if (!force && !bleRow) {
          reset = {
            device_id: deviceId,
            reset: false,
            skipped: true,
            reason: 'no_lock_data',
          };
        } else {
          reset = { device_id: deviceId, reset: false, forced: true };
        }
      }

      const deleted = store.unregisterSmartlock(deviceId);
      if (!deleted) {
        const e = new Error(`Smartlock "${deviceId}" tidak ditemukan`);
        e.status = 404;
        throw e;
      }
      // Simplo: hapus lockData/credentials supaya re-pair ke gateway lain
      // tidak pakai AES key lama dari ttlock_ble_locks.
      let ble_credentials_deleted = false;
      if ((row.platform || '').toLowerCase() === 'ttlock-ble-mqtt') {
        ble_credentials_deleted = store.deleteTtlockBleLock(deviceId);
      }
      return {
        deleted: true,
        device_id: deviceId,
        reset,
        ble_credentials_deleted,
      };
    })
  );

  // List PINs / temp passwords ON the given lock (dispatched to the
  // right platform's API based on smartlocks.platform).
  r.get(
    '/api/smartlocks/:device_id/pins',
    wrap(async (req) => {
      const valid = req.query.valid !== 'false';
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      return gateway.listTempPasswords({
        deviceId: req.params.device_id,
        valid,
        refresh,
        priority: 'room',
      });
    })
  );

  // PIN policy for the lock (min/max digits, default generated length).
  // UI fetches this when opening the PIN modal so input maxlength/pattern
  // match the platform's constraints.
  r.get(
    '/api/smartlocks/:device_id/pin-policy',
    wrap(async (req) => gateway.getPinPolicy(req.params.device_id))
  );

  // Connectivity diagnose — gateway status, RSSI, recommendation.
  // Operator klik tombol "Diagnose" di smartlock row untuk lihat
  // apakah lock siap menerima PIN op atau ada masalah connectivity.
  r.get(
    '/api/smartlocks/:device_id/diagnose',
    wrap(async (req) => gateway.diagnose(req.params.device_id))
  );

  // Simplo Bridge — admin PIN & remote unlock (BLE via ESP32 gateway)
  r.get(
    '/api/smartlocks/:device_id/simplo/admin-pin',
    wrap(async (req) =>
      gateway.getSimploAdminPin(req.params.device_id, {
        refresh: req.query.refresh === '1',
      })
    )
  );

  r.put(
    '/api/smartlocks/:device_id/simplo/admin-pin',
    wrap(async (req) => {
      const passcode = req.body && req.body.passcode;
      if (passcode == null || passcode === '') {
        const e = new Error('passcode wajib diisi (4-9 digit angka)');
        e.status = 400;
        throw e;
      }
      return gateway.setSimploAdminPin(req.params.device_id, passcode);
    })
  );

  r.put(
    '/api/smartlocks/:device_id/simplo/remote-unlock',
    wrap(async (req) => {
      const enabled = req.body && req.body.enabled;
      if (typeof enabled !== 'boolean') {
        const e = new Error('enabled wajib boolean (true/false)');
        e.status = 400;
        throw e;
      }
      return gateway.setSimploRemoteUnlockEnabled(req.params.device_id, enabled);
    })
  );

  r.post(
    '/api/smartlocks/:device_id/simplo/unlock',
    wrap(async (req) => {
      const result = await gateway.simploRemoteUnlock(req.params.device_id);
      try {
        recordRemoteUnlock(store, req.params.device_id, {
          notes: 'Remote unlock Simplo Bridge dari panel Luckey',
        });
        importOperationLogsFromUnlockResult(store, req.params.device_id, result);
      } catch (e) {
        console.warn(`[access-log] gagal catat remote unlock: ${e.message}`);
      }
      return result;
    })
  );

  // Dump operation log mentah dari lock — untuk mendiagnosa timestamp dan
  // record mana saja yang benar-benar tersimpan di firmware.
  r.get(
    '/api/smartlocks/:device_id/simplo/operation-log',
    wrap(async (req) =>
      withAccessLogSyncLock(async () => {
        if (req.query.seq) {
          return gateway.probeSimploOperationLogSeq(
            req.params.device_id,
            String(req.query.seq).split(',')
          );
        }
        const logs = await gateway.readSimploOperationLog(req.params.device_id, {
          maxPages: Number(req.query.pages) || 8,
          backfill: Number(req.query.backfill) || 60,
        });
        return {
          count: logs.length,
          logs: logs.map((l) => ({
            record_number: l.recordNumber,
            record_type: l.recordType,
            operate_date: l.operateDate,
            password: l.password ?? null,
          })),
        };
      })
    )
  );

  // Reset sistem PIN keypad lock. Perlu saat firmware menolak diam-diam sebuah
  // nomor PIN karena nomor itu masih tercatat di daftar PIN-terhapus internal.
  // Admin PIN keypad ikut hilang dan harus di-set ulang setelah ini.
  r.post(
    '/api/smartlocks/:device_id/simplo/reset-keypad-pins',
    wrap(async (req) =>
      withAccessLogSyncLock(() =>
        gateway.resetSimploKeyboardPasswords(req.params.device_id)
      )
    )
  );

  // Diagnostik: tulis satu PIN uji ke reader gerbang lalu baca balik tabel PIN
  // lock. Dipakai untuk membandingkan bagaimana firmware menyimpan jendela
  // masa berlaku antara PIN bersih dan PIN yang pernah dihapus.
  r.post(
    '/api/smartlocks/:device_id/simplo/test-pin',
    wrap(async (req) => {
      const deviceId = req.params.device_id;
      const body = req.body || {};
      const pin = String(body.pin || '').trim();
      if (!/^\d{4,6}$/.test(pin)) {
        const e = new Error('PIN uji harus 4-6 digit angka');
        e.status = 400;
        throw e;
      }
      const now = Math.floor(Date.now() / 1000);
      const created = await gateway.createTempPassword({
        deviceId,
        name: 'Diagnostik gerbang',
        password: pin,
        effectiveTime: body.effective_time != null ? Number(body.effective_time) : now,
        invalidTime:
          body.invalid_time != null ? Number(body.invalid_time) : now + 7 * 86400,
        priority: 'gate',
      });
      let lockPins = [];
      let readError = null;
      try {
        lockPins = await gateway.listTempPasswords({
          deviceId,
          valid: true,
          refresh: true,
          priority: 'gate',
        });
      } catch (e) {
        readError = e.message;
      }
      return { created, lock_pins: lockPins, read_error: readError };
    })
  );

  // Sync RTC lock ke WIB — timestamp operation log ikut jam internal lock,
  // jadi kalau RTC melenceng, Access Log ikut salah.
  r.post(
    '/api/smartlocks/:device_id/simplo/clock-sync',
    wrap(async (req) =>
      withAccessLogSyncLock(() => gateway.syncSimploClock(req.params.device_id))
    )
  );

  r.post(
    '/api/smartlocks/:device_id/unlock',
    wrap(async (req) => {
      const result = await gateway.remoteUnlock(req.params.device_id);
      try {
        recordRemoteUnlock(store, req.params.device_id);
        importOperationLogsFromUnlockResult(store, req.params.device_id, result);
      } catch (e) {
        console.warn(`[access-log] gagal catat remote unlock: ${e.message}`);
      }
      return result;
    })
  );

  // ============================================================
  // Tenants (penyewa)
  // ============================================================
  r.get(
    '/api/tenants',
    wrap(async (req) => {
      const { operatorId } = operatorScope(req);
      return store.listTenants({ operatorId });
    })
  );

  r.post(
    '/api/tenants',
    upload.fields([
      { name: 'ktp', maxCount: 1 },
      { name: 'selfie', maxCount: 1 },
    ]),
    wrap(async (req) => {
      assertCan(req, 'tenant:write');
      const { operatorId } = operatorScope(req);
      const ktpFile = (req.files && req.files.ktp && req.files.ktp[0]) || null;
      const selfieFile =
        (req.files && req.files.selfie && req.files.selfie[0]) || null;
      const body = req.body || {};
      return store.createTenant({
        fullName: body.full_name,
        address: body.address,
        nik: body.nik,
        phone: body.phone,
        email: body.email,
        notes: body.notes,
        ktpPath: ktpFile ? path.basename(ktpFile.path) : null,
        selfiePath: selfieFile ? path.basename(selfieFile.path) : null,
        operatorId,
      });
    })
  );

  r.get(
    '/api/tenants/:id',
    wrap(async (req) => {
      const t = assertTenantAccess(req, req.params.id);
      const { operatorId } = operatorScope(req);
      const rentals = store.listRentals({ tenantId: t.id, operatorId });
      return {
        ...t,
        rentals: rentals.map((rt) => presentRental(req, rt)),
      };
    })
  );

  r.patch(
    '/api/tenants/:id',
    upload.fields([
      { name: 'ktp', maxCount: 1 },
      { name: 'selfie', maxCount: 1 },
    ]),
    wrap(async (req) => {
      assertCan(req, 'tenant:write');
      assertTenantAccess(req, req.params.id);
      const ktpFile = (req.files && req.files.ktp && req.files.ktp[0]) || null;
      const selfieFile =
        (req.files && req.files.selfie && req.files.selfie[0]) || null;
      const body = req.body || {};
      const patch = {
        fullName: body.full_name,
        address: body.address,
        nik: body.nik,
        phone: body.phone,
        email: body.email,
        notes: body.notes,
      };
      if (ktpFile) patch.ktpPath = path.basename(ktpFile.path);
      if (selfieFile) patch.selfiePath = path.basename(selfieFile.path);
      // Optional: remove the existing file when a new one comes in.
      const existing = store.getTenant(Number(req.params.id));
      if (existing) {
        if (ktpFile && existing.ktp_path) tryUnlink(uploadsDir, existing.ktp_path);
        if (selfieFile && existing.selfie_path) tryUnlink(uploadsDir, existing.selfie_path);
      }
      return store.updateTenant(Number(req.params.id), patch);
    })
  );

  r.delete(
    '/api/tenants/:id',
    wrap(async (req) => {
      assertCan(req, 'tenant:delete');
      const t = assertTenantAccess(req, req.params.id);
      const ok = store.deleteTenant(Number(req.params.id));
      if (ok && t) {
        if (t.ktp_path) tryUnlink(uploadsDir, t.ktp_path);
        if (t.selfie_path) tryUnlink(uploadsDir, t.selfie_path);
      }
      return { deleted: ok };
    })
  );

  // Billing bound to penyewa — resolves sewa aktif (1 penyewa = 1 kamar).
  r.get(
    '/api/tenants/:id/billing',
    wrap(async (req) => {
      assertTenantAccess(req, req.params.id);
      const rental = resolveActiveRentalForTenant(
        store,
        Number(req.params.id)
      );
      assertRentalAccess(req, rental.id);
      const overrideScheme = req.query.scheme || null;
      const payments = store.listPayments({ rentalId: rental.id });
      return computeBilling(rental, payments, overrideScheme);
    })
  );

  r.patch(
    '/api/tenants/:id/billing',
    wrap(async (req) => {
      assertTenantAccess(req, req.params.id);
      const rental = resolveActiveRentalForTenant(
        store,
        Number(req.params.id)
      );
      assertRentalAccess(req, rental.id);
      const { billing_scheme } = req.body || {};
      if (!billing_scheme) throw new Error('billing_scheme wajib');
      return store.updateRental(rental.id, { billingScheme: billing_scheme });
    })
  );

  r.post(
    '/api/tenants/:id/billing/add-period',
    wrap(async (req) => {
      assertTenantAccess(req, req.params.id);
      const rental = resolveActiveRentalForTenant(
        store,
        Number(req.params.id)
      );
      assertRentalAccess(req, rental.id);
      return store.addBillingExtraPeriod(rental.id);
    })
  );

  r.post(
    '/api/tenants/:id/payments',
    wrap(async (req) => {
      assertTenantAccess(req, req.params.id);
      const rental = resolveActiveRentalForTenant(
        store,
        Number(req.params.id)
      );
      assertRentalAccess(req, rental.id);
      const { amount, paid_at, method, notes } = req.body || {};
      const payment = store.createPayment({
        rentalId: rental.id,
        amount,
        paidAt: paid_at,
        method,
        notes,
      });
      maybeExtendRentalAfterPayment(store, rental.id);
      return payment;
    })
  );

  r.post(
    '/api/tenants/:id/payments/qris',
    wrap(async (req) => {
      assertTenantAccess(req, req.params.id);
      const rental = resolveActiveRentalForTenant(
        store,
        Number(req.params.id)
      );
      assertRentalAccess(req, rental.id);
      return createQrisCharge(store, midtrans, rental, req.body || {});
    })
  );

  // Riwayat pembayaran lintas semua sewa (aktif maupun lama).
  r.get(
    '/api/tenants/:id/payments',
    wrap(async (req) => {
      const tenant = assertTenantAccess(req, req.params.id);
      const { operatorId } = operatorScope(req);
      const rentals = store.listRentals({ tenantId: tenant.id, operatorId });
      const payments = [];
      for (const rental of rentals) {
        const rentalPayments = store.listPayments({ rentalId: rental.id });
        if (rentalPayments.length === 0) continue;
        const billing = computeBilling(rental, rentalPayments, null);
        payments.push(...billing.payments);
      }
      payments.sort(
        (a, b) => b.paid_at - a.paid_at || b.id - a.id
      );
      return {
        tenant: { id: tenant.id, full_name: tenant.full_name },
        payments,
        count: payments.length,
      };
    })
  );

  // Serve tenant photos — gated through the API so we can add auth later
  // without restructuring URLs.
  r.get('/api/tenants/:id/photo/:kind', (req, res) => {
    try {
      assertTenantAccess(req, req.params.id);
    } catch (e) {
      return res.status(e.status || 404).end();
    }
    const t = store.getTenant(Number(req.params.id));
    if (!t) return res.status(404).end();
    const kind = req.params.kind;
    const filename =
      kind === 'ktp' ? t.ktp_path : kind === 'selfie' ? t.selfie_path : null;
    if (!filename) return res.status(404).end();
    const safe = path.basename(filename);
    res.sendFile(path.join(uploadsDir, safe));
  });

  // ============================================================
  // Rentals (manajemen sewa)
  // ============================================================
  r.get(
    '/api/rentals',
    wrap(async (req) => {
      const { operatorId } = operatorScope(req);
      const list = store.listRentals({
        status: req.query.status,
        roomId: req.query.room_id ? Number(req.query.room_id) : undefined,
        tenantId: req.query.tenant_id
          ? Number(req.query.tenant_id)
          : undefined,
        operatorId,
      });
      // Enrich each row with derived billing fields so the UI can show
      // payment status badges & gate PIN generation without a second
      // round-trip per row. PIN di-strip untuk operator/resepsionis.
      return list.map((rt) => presentRental(req, {
        ...rt,
        ...billingSummaryForRental(rt),
      }));
    })
  );

  r.post(
    '/api/rentals',
    wrap(async (req) => {
      const { tenant_id, room_id, start_at, end_at, notes, billing_scheme } =
        req.body || {};
      assertTenantAccess(req, tenant_id);
      assertRoomAccess(req, room_id);
      return presentRental(req, store.createRental({
        tenantId: Number(tenant_id),
        roomId: Number(room_id),
        startAt: Number(start_at),
        endAt: Number(end_at),
        notes,
        billingScheme: billing_scheme,
      }));
    })
  );

  r.get(
    '/api/rentals/:id',
    wrap(async (req) => {
      const rental = assertRentalAccess(req, req.params.id);
      return presentRental(req, {
        ...rental,
        ...billingSummaryForRental(rental),
      });
    })
  );

  r.patch(
    '/api/rentals/:id',
    wrap(async (req) => {
      assertRentalAccess(req, req.params.id);
      const body = req.body || {};
      return presentRental(req, store.updateRental(Number(req.params.id), {
        startAt: body.start_at ?? body.startAt,
        endAt: body.end_at ?? body.endAt,
        notes: body.notes,
        status: body.status,
        billingScheme: body.billing_scheme ?? body.billingScheme,
        billingExtraPeriods: body.billing_extra_periods ?? body.billingExtraPeriods,
      }));
    })
  );

  r.delete(
    '/api/rentals/:id',
    wrap(async (req) => {
      const id = Number(req.params.id);
      const rental = assertRentalAccess(req, id);
      // Kosongkan kamar: cabut PIN dari lock dulu, lalu akhiri sewa.
      // Record + pembayaran tetap di DB untuk riwayat per penyewa.
      const propertyId =
        rental.property_id ||
        (store.getRoom(rental.room_id) && store.getRoom(rental.room_id).property_id);
      const gateSyncBefore = store.getGatePinSync(id);
      const gateReconcilePins = buildGateReconcilePurgeList(rental, gateSyncBefore);
      const revokedPin = rental.pin;

      const pinResult = await revokeRentalPinOnLock(gateway, rental, {
        force: true,
        logPrefix: 'vacate-rental',
      });
      const updated = store.vacateRental(id);
      let gatePinResult = { removed: false, skipped: true };
      if (propertyId && store.getPropertyGateReader(propertyId)) {
        const gateSyncResult = await runGatePinRevoke(store, gateway, id, {
          extraPinsToPurge: gateReconcilePins,
          syncRowBefore: gateSyncBefore,
          revokedPin,
        });
        gatePinResult = {
          removed: gateSyncResult.success,
          skipped: !gateSyncResult.success,
          error: gateSyncResult.error,
        };
      }
      return {
        vacated: true,
        pin_revoked: pinResult.revoked,
        gate_pin_revoked: gatePinResult.removed,
        rental: updated,
      };
    })
  );

  // Scope semua operasi sewa per-id ke workspace operator.
  r.use((req, res, next) => {
    const m = String(req.path || '').match(/^\/api\/rentals\/(\d+)/);
    if (!m) return next();
    try {
      assertRentalAccess(req, m[1]);
      next();
    } catch (e) {
      res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  // Generate (or regenerate) the 7-digit PIN for this rental and push it
  // to the lock assigned to the rental's room. PIN window = rental window.
  r.post(
    '/api/rentals/:id/generate-pin',
    wrap(async (req) => {
      const id = Number(req.params.id);
      return withRentalPinLock(id, async () => {
      const rental = store.getRental(id);
      if (!rental) {
        const e = new Error('Sewa tidak ditemukan');
        e.status = 404;
        throw e;
      }
      if (!rental.lock_device_id) {
        throw new Error(
          'Kamar ini belum di-assign smartlock. Assign dulu di menu Smartlock.'
        );
      }

      // Billing gate: PIN tidak boleh dibuat kalau sewa masih punya
      // tagihan belum dibayar. Ini policy bisnis "bayar dulu, baru
      // dapat akses". Kalau kamar belum di-set harga sama sekali
      // (billing_total === 0), gate dilewati — operator yang belum
      // pakai fitur billing tetap bisa generate PIN.
      const summary = billingSummaryForRental(rental);
      if (
        summary.billing_status === 'pending' &&
        summary.billing_outstanding > 0
      ) {
        const e = new Error(
          `Periode berjalan belum lunas (kekurangan Rp ${summary.billing_outstanding.toLocaleString('id-ID')}). ` +
          'Catat pembayaran periode berjalan di Billing dulu sebelum generate PIN.'
        );
        e.status = 402;
        throw e;
      }

      // 1) Resolve & VALIDATE the new PIN FIRST so a malformed input
      //    fails fast. Kalau validasi ditaruh setelah revoke attempt,
      //    operator harus tunggu lock-roundtrip yang lambat (saat lock
      //    sleep) sebelum diberitahu PIN-nya invalid.
      //
      // PIN length is platform-specific:
      //   - Tuya: exactly 7 digits (cloud ticket flow constraint)
      //   - TTLock: 4-6 digits (firmware-safe range)
      // Gateway resolves the policy from smartlocks.platform so routes
      // doesn't need to branch per platform.
      const policy = gateway.getPinPolicy(rental.lock_device_id);
      // Operator/resepsionis tidak boleh set PIN custom — server generate,
      // lalu langsung email ke penyewa (nilai PIN tidak dikirim balik ke FE).
      const pinVisible = canViewRentalPin(req.session || {});
      if (!pinVisible) {
        if (!rental.tenant_email) {
          const e = new Error(
            'Penyewa belum punya email. Lengkapi email penyewa dulu — PIN baru hanya dikirim via email.'
          );
          e.status = 400;
          throw e;
        }
      }
      const pin = pinVisible && req.body && req.body.pin
        ? String(req.body.pin)
        : gateway.generatePin(rental.lock_device_id);
      const pinPattern = new RegExp(`^\\d{${policy.min},${policy.max}}$`);
      if (!pinPattern.test(pin)) {
        const e = new Error(
          policy.min === policy.max
            ? `PIN harus ${policy.min} digit angka (platform ${platformDisplayName(policy.platform)})`
            : `PIN harus ${policy.min}-${policy.max} digit angka (platform ${platformDisplayName(policy.platform)})`
        );
        e.status = 400;
        throw e;
      }

      // 2) Create PIN — revoke PIN lama inline (Simplo Bridge: clearPassCodes +
      // addPassCode dalam satu sesi BLE; cloud TTLock/Tuya hapus dulu di client).
      let revokeWarning = null;
      const inlineRevoke =
        rental.pin && rental.lock_device_id
          ? rental.pin_password_id &&
            rental.pin_device_id === rental.lock_device_id
            ? rental.pin_password_id
            : `ble:${rental.pin}`
          : undefined;

      const propertyId =
        rental.property_id ||
        (store.getRoom(rental.room_id) && store.getRoom(rental.room_id).property_id);
      const gateReader = propertyId
        ? store.getPropertyGateReader(propertyId)
        : null;

      // Prioritas: lock kamar dulu (blocking). Reader gerbang sinkron otomatis di background.
      let result;
      try {
        result = await gateway.createTempPassword({
          deviceId: rental.lock_device_id,
          name: `${rental.tenant_name} · ${rental.property_name} ${rental.room_number}`.slice(0, 32),
          password: pin,
          effectiveTime: rental.start_at,
          invalidTime: rental.end_at,
          revokePasswordId: inlineRevoke,
          priority: 'room',
          replaceExisting: true,
        });
        if (result.warning) revokeWarning = result.warning;
      } catch (e) {
        throw e;
      }

      store.updateRentalPin(id, {
        pin,
        passwordId: result.id,
        deviceId: rental.lock_device_id,
      });

      const out = store.getRental(id);
      if (gateReader) {
        const gateSyncBefore = store.getGatePinSync(id);
        const extraPinsToPurge = buildGateReconcilePurgeList(rental, gateSyncBefore);
        if (inlineRevoke) {
          const oldFromRevoke = String(inlineRevoke).replace(/^ble:/, '');
          if (/^\d{4,6}$/.test(oldFromRevoke)) extraPinsToPurge.push(oldFromRevoke);
        }
        // Optimistic upsert: pending_sync tetap 0; background sync konfirmasi ke lock fisik.
        const pinsForKnown = extraPinsToPurge.filter((p) => String(p) !== String(pin));
        store.upsertGatePinSync({
          rentalId: id,
          gateDeviceId: gateReader.device_id,
          pin,
          pinPasswordId: `ble:${pin}`,
          extraKnownPins: pinsForKnown,
        });
        scheduleGatePinSync(store, gateway, id, {
          extraPinsToPurge,
          syncRowBefore: gateSyncBefore,
        });
        out.gate_pin_synced = 'scheduled';
      }
      if (revokeWarning && !out.warning) {
        out.warning = `PIN baru berhasil dibuat, tapi PIN lama gagal dihapus dari lock kamar: ${revokeWarning}. ` +
          `PIN lama akan otomatis kadaluarsa di akhir periode sewa.`;
      }

      // Email PIN hanya setelah sukses di-push ke smartlock.
      if (mailer && out.tenant_email) {
        try {
          const mailResult = await mailer.sendRoomPin({
            to: out.tenant_email,
            guestName: out.tenant_name,
            propertyName: out.property_name,
            booking: {
              id: out.id,
              check_out_at: Number(out.end_at) * 1000,
            },
            roomNumber: out.room_number,
            pin,
          });
          out.pin_email_sent = !!(mailResult && mailResult.ok);
          if (mailResult && !mailResult.ok) {
            out.pin_email_error = mailResult.error || 'Gagal kirim email PIN';
          }
        } catch (err) {
          console.warn('[luckey-mail] generate-pin:', err.message);
          out.pin_email_sent = false;
          out.pin_email_error = err.message;
        }
      } else if (!out.tenant_email) {
        out.pin_email_sent = false;
        out.pin_email_error = 'Penyewa belum punya email';
      }

      return presentRental(req, out);
      });
    })
  );

  // Manually revoke the PIN bound to this rental (e.g. tenant leaves
  // early). Does not delete the rental record.
  r.post(
    '/api/rentals/:id/revoke-pin',
    wrap(async (req) => {
      const id = Number(req.params.id);
      return withRentalPinLock(id, async () => {
      const rental = store.getRental(id);
      if (!rental) {
        const e = new Error('Sewa tidak ditemukan');
        e.status = 404;
        throw e;
      }
      // Try to delete the PIN at the platform first. Only clear the
      // rental's pin_* fields when the platform confirms deletion —
      // otherwise we'd lose the password_id needed to retry, and the
      // PIN would still be active on the physical lock until its
      // end-date passes (which can be months away for long rentals).
      //
      // Operator can pass `?force=1` to clear locally even when the
      // platform call fails — useful when the lock is permanently
      // unreachable (broken gateway, etc).
      const force = req.query.force === '1' || (req.body && req.body.force === true);
      const gateSyncBefore = store.getGatePinSync(id);
      const gateReconcilePins = buildGateReconcilePurgeList(rental, gateSyncBefore);
      const revokedPin = rental.pin;

      await revokeRentalPinOnLock(gateway, rental, { force });
      store.updateRentalPin(id, { pin: null, passwordId: null, deviceId: null });
      const out = store.getRental(id);
      const propertyId =
        rental.property_id ||
        (store.getRoom(rental.room_id) && store.getRoom(rental.room_id).property_id);
      if (!propertyId || !store.getPropertyGateReader(propertyId)) {
        out.gate_pin_revoked = null;
      } else {
        const gateSyncResult = await runGatePinRevoke(store, gateway, id, {
          extraPinsToPurge: gateReconcilePins,
          syncRowBefore: gateSyncBefore,
          revokedPin,
          skipRentalLock: true,
        });
        out.gate_pin_revoked = gateSyncResult.success;
        if (!gateSyncResult.success) {
          out.warning =
            gateSyncResult.error ||
            'PIN kamar dicabut, tapi reader gerbang gagal sinkron. Coba "Sinkron PIN" di menu Reader Gerbang.';
        }
      }
      return presentRental(req, out);
      });
    })
  );

  // ============================================================
  // Billing & payments
  // ============================================================

  // Compute the bill for a rental based on the room's price tiers and the
  // rental window. Optional ?scheme=daily|monthly|yearly to override the
  // auto-pick. Auto-pick = longest tier whose unit price is set AND whose
  // unit fits at least once in the rental duration (e.g. 45-day rental
  // with monthly+daily prices set picks "monthly"; 10-day rental picks
  // "daily" even if monthly is set).
  r.get(
    '/api/rentals/:id/billing',
    wrap(async (req) => {
      const id = Number(req.params.id);
      const rental = store.getRental(id);
      if (!rental) {
        const e = new Error('Sewa tidak ditemukan');
        e.status = 404;
        throw e;
      }
      const overrideScheme = req.query.scheme || null;
      const payments = store.listPayments({ rentalId: id });
      return computeBilling(rental, payments, overrideScheme);
    })
  );

  r.get(
    '/api/rentals/:id/payments',
    wrap(async (req) =>
      store.listPayments({ rentalId: Number(req.params.id) })
    )
  );

  r.post(
    '/api/rentals/:id/payments',
    wrap(async (req) => {
      const rentalId = Number(req.params.id);
      const { amount, paid_at, method, notes } = req.body || {};
      const payment = store.createPayment({
        rentalId,
        amount,
        paidAt: paid_at,
        method,
        notes,
      });
      maybeExtendRentalAfterPayment(store, rentalId);
      return payment;
    })
  );

  r.post(
    '/api/rentals/:id/payments/qris',
    wrap(async (req) => {
      const rental = store.getRental(Number(req.params.id));
      if (!rental) {
        const e = new Error('Sewa tidak ditemukan');
        e.status = 404;
        throw e;
      }
      return createQrisCharge(store, midtrans, rental, req.body || {});
    })
  );

  r.get(
    '/api/payments/qris/:orderId',
    wrap(async (req) => {
      const orderId = String(req.params.orderId || '');
      let intent = store.getPaymentIntentByOrderId(orderId);
      if (!intent) {
        const e = new Error('QRIS tidak ditemukan');
        e.status = 404;
        throw e;
      }
      const rental = store.getRental(intent.rental_id);
      if (!rental) {
        const e = new Error('QRIS tidak ditemukan');
        e.status = 404;
        throw e;
      }
      assertPropertyAccess(req, rental.property_id);
      if (intent.status === 'pending' && midtrans && midtrans.isConfigured()) {
        try {
          const status = await midtrans.getStatus(orderId);
          intent = await applyMidtransStatus(store, intent, status);
        } catch (err) {
          // Keep returning local pending state if Midtrans is briefly down.
          console.warn(`[qris-status] ${orderId}: ${err.message}`);
        }
      }
      return serializePaymentIntent(intent);
    })
  );

  // Same-origin QR PNG proxy — needed so the browser can draw Midtrans
  // QR onto a canvas (no CORS) and share it as an image file to WhatsApp.
  r.get('/api/payments/qris/:orderId/image', async (req, res) => {
    try {
      const orderId = String(req.params.orderId || '');
      const intent = store.getPaymentIntentByOrderId(orderId);
      if (!intent || !intent.qr_url) {
        return res.status(404).json({ ok: false, error: 'QRIS tidak ditemukan' });
      }
      const rental = store.getRental(intent.rental_id);
      if (!rental) {
        return res.status(404).json({ ok: false, error: 'QRIS tidak ditemukan' });
      }
      try {
        assertPropertyAccess(req, rental.property_id);
      } catch (e) {
        return res.status(e.status || 403).json({ ok: false, error: e.message });
      }
      const img = await axios.get(intent.qr_url, {
        responseType: 'arraybuffer',
        timeout: 20000,
        validateStatus: () => true,
      });
      if (img.status >= 400) {
        return res.status(502).json({ ok: false, error: 'Gagal mengambil gambar QR dari Midtrans' });
      }
      const ctype = String(img.headers['content-type'] || 'image/png');
      res.setHeader('Content-Type', ctype.startsWith('image/') ? ctype : 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.setHeader(
        'Content-Disposition',
        `inline; filename="qris-${orderId.replace(/[^a-zA-Z0-9._-]/g, '_')}.png"`
      );
      return res.send(Buffer.from(img.data));
    } catch (err) {
      console.error('[qris-image]', err.message);
      return res.status(502).json({ ok: false, error: err.message });
    }
  });

  // Midtrans HTTP notification (webhook). Public — verified via signature_key.
  r.post('/api/midtrans/notification', async (req, res) => {
    try {
      const body = req.body || {};
      if (!midtrans || !midtrans.isConfigured()) {
        return res.status(503).json({ ok: false, error: 'Midtrans belum dikonfigurasi' });
      }
      if (!midtrans.verifyNotificationSignature(body)) {
        console.warn('[midtrans] invalid notification signature', body.order_id);
        return res.status(403).json({ ok: false, error: 'Invalid signature' });
      }
      const orderId = String(body.order_id || '');
      let intent = store.getPaymentIntentByOrderId(orderId);
      if (intent) {
        intent = await applyMidtransStatus(store, intent, body);
        return res.json({ ok: true, data: serializePaymentIntent(intent) });
      }
      let bookingIntent = store.getBookingPaymentIntentByOrderId(orderId);
      if (bookingIntent) {
        bookingIntent = await applyBookingMidtransStatus(
          store,
          mailer,
          bookingIntent,
          body
        );
        return res.json({ ok: true, data: bookingIntent });
      }
      // Acknowledge unknown orders so Midtrans stops retrying.
      console.warn(`[midtrans] notification for unknown order_id=${orderId}`);
      return res.json({ ok: true });
    } catch (err) {
      console.error('[midtrans] notification error:', err.message);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  r.post(
    '/api/rentals/:id/billing/add-period',
    wrap(async (req) => store.addBillingExtraPeriod(Number(req.params.id)))
  );

  r.delete(
    '/api/payments/:id',
    wrap(async (req) => {
      const payment = store.getPayment(Number(req.params.id));
      if (!payment) forbid('Pembayaran tidak ditemukan', 404);
      assertRentalAccess(req, payment.rental_id);
      return { deleted: store.deletePayment(Number(req.params.id)) };
    })
  );

  // ============================================================
  // Access Log (riwayat buka pintu smartlock & gerbang)
  // ============================================================
  r.get(
    '/api/access-logs',
    wrap(async (req) => {
      const { operatorId } = operatorScope(req);
      const from = req.query.from ? Number(req.query.from) : null;
      const to = req.query.to ? Number(req.query.to) : null;
      const propertyId = req.query.property_id
        ? Number(req.query.property_id)
        : null;
      if (propertyId) assertPropertyAccess(req, propertyId);
      const tenantId = req.query.tenant_id ? Number(req.query.tenant_id) : null;
      if (tenantId) assertTenantAccess(req, tenantId);
      const deviceId = req.query.device_id || null;
      const target = req.query.target || null;
      const method = req.query.method || null;

      const logs = store.listAccessLogsDetailed({
        from,
        to,
        propertyId,
        tenantId,
        deviceId,
        target,
        method,
        operatorId,
        limit: req.query.limit ? Number(req.query.limit) : 500,
      });

      const now = new Date();
      const startOfMonth = Math.floor(
        new Date(now.getFullYear(), now.getMonth(), 1).getTime() / 1000
      );
      const startOfDay = Math.floor(
        new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() /
          1000
      );

      const allCount = store.countAccessLogs({ operatorId });
      const monthCount = store.countAccessLogs({ from: startOfMonth, operatorId });
      const todayCount = store.countAccessLogs({ from: startOfDay, operatorId });
      const filteredCount = store.countAccessLogs({ from, to, operatorId });

      const byTarget = { room: 0, gate: 0, other: 0 };
      const byActor = { tenant: 0, admin: 0, unknown: 0 };
      for (const row of logs) {
        if (row.target === 'room') byTarget.room += 1;
        else if (row.target === 'gate') byTarget.gate += 1;
        else byTarget.other += 1;
        if (row.actor_type === 'tenant') byActor.tenant += 1;
        else if (row.actor_type === 'admin') byActor.admin += 1;
        else byActor.unknown += 1;
      }

      return {
        logs: logs.map((row) => ({
          ...row,
          method_label: METHOD_LABEL[row.method] || row.method,
          target_label: TARGET_LABEL[row.target] || row.target,
          actor_label: ACTOR_LABEL[row.actor_type] || row.actor_type,
        })),
        stats: {
          total_all_time: allCount,
          total_this_month: monthCount,
          total_today: todayCount,
          total_filtered: filteredCount,
          by_target: byTarget,
          by_actor: byActor,
        },
        labels: {
          method: METHOD_LABEL,
          target: TARGET_LABEL,
          actor: ACTOR_LABEL,
        },
        filters: {
          devices: store.listAccessLogDevices({ operatorId }),
          tenants: store.listAccessLogTenants({ operatorId }),
        },
      };
    })
  );

  r.post(
    '/api/access-logs/sync',
    wrap(async (req) => {
      const body = req.body || {};
      const days = body.days != null ? Number(body.days) : 14;
      const deviceId = body.device_id || null;
      if (deviceId) assertSmartlockAccess(req, deviceId);
      // UI "Sinkron dari lock" → manual: bangunkan tiap lock lalu tarik open-by-PIN.
      const manual = body.manual !== false && body.manual !== 0;
      const { operatorId, isPlatform } = operatorScope(req);
      return withAccessLogSyncLock(async () => {
        if (deviceId) {
          try {
            return await syncDeviceAccessLogs({
              store,
              gateway,
              deviceId,
              days,
              manual,
            });
          } catch (e) {
            return {
              device_id: deviceId,
              ok: false,
              error: e.message,
              inserted: 0,
              skipped: 0,
              fetched: 0,
            };
          }
        }
        if (!isPlatform) {
          const locks = store.listSmartlocks({ operatorId });
          const results = [];
          for (const lock of locks) {
            try {
              results.push(
                await syncDeviceAccessLogs({
                  store,
                  gateway,
                  deviceId: lock.device_id,
                  days,
                  manual,
                })
              );
            } catch (e) {
              results.push({
                device_id: lock.device_id,
                ok: false,
                error: e.message,
                inserted: 0,
                skipped: 0,
                fetched: 0,
              });
            }
          }
          return {
            ok: true,
            devices: results.length,
            results,
          };
        }
        return syncAllAccessLogs({ store, gateway, days, manual });
      });
    })
  );

  // ============================================================
  // Revenue (Pendapatan)
  // ============================================================
  // Aggregates payments across all rentals + computes outstanding bills,
  // so the operator gets one consolidated view of cash-in vs piutang.
  // Optional ?from=&to= (unix sec) filters the payment history list +
  // the "filtered range" stat. The other stats are absolute (all-time,
  // this-month, this-year) so the page header doesn't lie when the
  // operator narrows the filter.
  r.get(
    '/api/revenue',
    wrap(async (req) => {
      assertCan(req, 'revenue:read');
      const { operatorId } = operatorScope(req);
      const from = req.query.from ? Number(req.query.from) : null;
      const to = req.query.to ? Number(req.query.to) : null;

      const allPayments = store.listPaymentsDetailed({ operatorId });
      const filteredPayments = store.listPaymentsDetailed({ from, to, operatorId });

      const now = new Date();
      const startOfMonth = Math.floor(
        new Date(now.getFullYear(), now.getMonth(), 1).getTime() / 1000
      );
      const startOfYear = Math.floor(
        new Date(now.getFullYear(), 0, 1).getTime() / 1000
      );

      const sumAmount = (arr) =>
        arr.reduce((a, p) => a + (Number(p.amount) || 0), 0);

      const totalAllTime = sumAmount(allPayments);
      const totalThisMonth = sumAmount(
        allPayments.filter((p) => p.paid_at >= startOfMonth)
      );
      const totalThisYear = sumAmount(
        allPayments.filter((p) => p.paid_at >= startOfYear)
      );
      const totalFiltered = sumAmount(filteredPayments);

      // Group the filtered payments so the breakdown matches the range.
      const byMethod = {};
      for (const p of filteredPayments) {
        const k = p.method || '(tanpa metode)';
        byMethod[k] = (byMethod[k] || 0) + (Number(p.amount) || 0);
      }
      const byMethodArr = Object.entries(byMethod)
        .map(([method, total]) => ({ method, total }))
        .sort((a, b) => b.total - a.total);

      // Group the filtered payments by property.
      const byProperty = {};
      for (const p of filteredPayments) {
        const key = p.property_id;
        if (!byProperty[key]) {
          byProperty[key] = {
            property_id: p.property_id,
            property_name: p.property_name,
            total: 0,
            count: 0,
          };
        }
        byProperty[key].total += Number(p.amount) || 0;
        byProperty[key].count += 1;
      }
      const byPropertyArr = Object.values(byProperty).sort(
        (a, b) => b.total - a.total
      );

      // Piutang harian: tagihan = malam check-in s/d checkout × harga
      // setelah diskon. Tidak menambah hari setelah checkout.
      // Pembayaran yang sudah tercatat tidak diubah.
      const rentals = store.listRentals({ operatorId });
      const allPaymentsRaw = store.listPaymentsDetailed({ operatorId });
      const paymentsByRental = new Map();
      for (const p of allPaymentsRaw) {
        if (!paymentsByRental.has(p.rental_id)) {
          paymentsByRental.set(p.rental_id, []);
        }
        paymentsByRental.get(p.rental_id).push(p);
      }

      const billedRentals = rentals.map((rt) => {
        const payments = paymentsByRental.get(rt.id) || [];
        const charge = dailyStayCharge(rt, payments);
        return {
          rental_id: rt.id,
          tenant_id: rt.tenant_id,
          tenant_name: rt.tenant_name,
          tenant_phone: rt.tenant_phone,
          property_name: rt.property_name,
          room_number: rt.room_number,
          start_at: rt.start_at,
          end_at: rt.end_at,
          rental_status: rt.status,
          duration_days: charge.nights,
          active_scheme: 'daily',
          total: charge.total,
          total_paid: charge.totalPaid,
          outstanding: charge.outstanding,
          payment_status: charge.payment_status,
        };
      });

      const openRentals = billedRentals.filter(
        (b) => b.rental_status !== 'cancelled'
      );
      const outstandingRentals = openRentals
        .filter((b) => b.outstanding > 0 && b.total > 0)
        .sort((a, b) => b.outstanding - a.outstanding);

      const totalOutstanding = outstandingRentals.reduce(
        (a, b) => a + b.outstanding,
        0
      );
      const noPriceRentals = openRentals.filter(
        (b) => b.payment_status === 'no_price'
      );

      return {
        range: {
          from: from || null,
          to: to || null,
        },
        stats: {
          total_all_time: totalAllTime,
          total_this_month: totalThisMonth,
          total_this_year: totalThisYear,
          total_filtered: totalFiltered,
          count_payments: allPayments.length,
          count_payments_filtered: filteredPayments.length,
          count_rentals: rentals.length,
          count_rentals_unpaid: openRentals.filter(
            (b) => b.payment_status === 'unpaid'
          ).length,
          count_rentals_partial: openRentals.filter(
            (b) => b.payment_status === 'partial'
          ).length,
          count_rentals_paid: openRentals.filter(
            (b) => b.payment_status === 'paid'
          ).length,
          count_rentals_no_price: noPriceRentals.length,
          total_outstanding: totalOutstanding,
        },
        payments: filteredPayments,
        outstanding_rentals: outstandingRentals,
        no_price_rentals: noPriceRentals,
        by_method: byMethodArr,
        by_property: byPropertyArr,
      };
    })
  );

  // ============================================================
  // Dashboard summary
  // ============================================================
  r.get(
    '/api/dashboard',
    wrap(async (req) => {
      const { operatorId } = operatorScope(req);
      const properties = store.listProperties({ operatorId });
      const rooms = store.listRooms({ operatorId });
      const locks = store.listSmartlocks({ operatorId });
      const tenants = store.listTenants({ operatorId });
      const rentals = store.listRentals({ operatorId });
      const now = Math.floor(Date.now() / 1000);
      const activeRentals = rentals.filter(
        (r) => r.status === 'active' && r.end_at >= now
      );
      const expiringSoon = activeRentals.filter(
        (r) => r.end_at - now <= 7 * 86400
      );
      return {
        counts: {
          properties: properties.length,
          rooms: rooms.length,
          smartlocks: locks.length,
          tenants: tenants.length,
          rentals_active: activeRentals.length,
          rentals_expiring_soon: expiringSoon.length,
        },
        recent_rentals: rentals.slice(0, 5).map((rt) => presentRental(req, rt)),
        expiring_soon: expiringSoon.slice(0, 5).map((rt) => presentRental(req, rt)),
        operator_id: operatorId,
      };
    })
  );

  // ============================================================
  // Settings — kredensial platform (Tuya, TTLock)
  // ============================================================
  // GET  /api/settings/credentials              → list semua platform
  // GET  /api/settings/credentials/:platform    → detail satu platform
  // PUT  /api/settings/credentials/:platform    → upsert (partial)
  // POST /api/settings/credentials/:platform/test → coba auth ke platform
  //
  // Secrets tidak pernah dikirim balik ke frontend — hanya preview &
  // flag `has_value`. Partial PUT: field yang tidak dikirim → tidak
  // berubah; field dikirim "" → di-clear (fallback ke env var kalau ada).

  r.get(
    '/api/settings/credentials',
    wrap(async (req) => {
      assertCan(req, 'settings:workspace');
      return {
        platforms: settingsPlatformsFor(req).map((p) =>
          buildPublicView(store, env, p)
        ),
        workspace_only: !operatorScope(req).isPlatform,
        workspace_platforms: WORKSPACE_SETTINGS_PLATFORMS,
      };
    })
  );

  r.get(
    '/api/settings/credentials/:platform',
    wrap(async (req) => {
      assertSettingsAccess(req, req.params.platform);
      return buildPublicView(store, env, req.params.platform);
    })
  );

  r.put(
    '/api/settings/credentials/:platform',
    wrap(async (req) => {
      assertSettingsAccess(req, req.params.platform);
      const platform = req.params.platform;
      const view = saveCredentials(store, env, platform, req.body || {});
      // Push the new values into the live client instance so the very
      // next API call uses them. No server restart needed.
      const client = platformClients[platform];
      if (client) {
        applyToClient(store, env, platform, client);
        if (typeof onCredentialsUpdated === 'function') {
          try { onCredentialsUpdated(platform); } catch { /* ignore */ }
        }
      }
      // bank_transfer / smtp tidak punya live client di map — OK.
      return view;
    })
  );

  r.post(
    '/api/settings/credentials/:platform/test',
    wrap(async (req) => {
      assertSettingsAccess(req, req.params.platform);
      const platform = req.params.platform;
      if (platform === 'bank_transfer') {
        const view = buildPublicView(store, env, platform);
        const vals = {};
        for (const f of view.fields || []) vals[f.key] = f.value || (f.has_value ? 'x' : '');
        const ok = String(vals.enabled || 'true').toLowerCase() !== 'false'
          && Boolean(vals.bank_name || vals.account_number || vals.account_holder);
        // For secrets masked fields, check has_value from view
        const account = (view.fields || []).find((f) => f.key === 'account_number');
        const holder = (view.fields || []).find((f) => f.key === 'account_holder');
        const bank = (view.fields || []).find((f) => f.key === 'bank_name');
        const configured =
          (bank && (bank.value || bank.has_value)) &&
          (account && (account.value || account.has_value)) &&
          (holder && (holder.value || holder.has_value));
        return configured
          ? { ok: true, info: 'Rekening transfer bank sudah terisi.' }
          : { ok: false, error: 'Lengkapi bank, nomor rekening, dan atas nama.' };
      }
      const client = platformClients[platform];
      if (!client) {
        const e = new Error(`Platform tidak dikenali: ${platform}`);
        e.status = 400;
        throw e;
      }
      if (!client.isConfigured || !client.isConfigured()) {
        return {
          ok: false,
          error:
            'Kredensial belum lengkap. Simpan dulu semua field wajib sebelum test.',
        };
      }
      try {
        if (platform === 'tuya') {
          // Force a fresh token round-trip as the "are creds valid" probe.
          tuya._token = null;
          tuya._tokenExpiresAt = 0;
          await tuya.getAccessToken();
          return {
            ok: true,
            info: `Tuya merespons. Base URL: ${tuya.baseUrl}`,
          };
        }
        if (platform === 'ttlock') {
          const r2 = await ttlock.testConnection();
          return r2;
        }
        if (platform === 'mqtt' && mqttTransport) {
          // testConnection forces a publish round-trip ke broker.
          return await mqttTransport.testConnection();
        }
        if (platform === 'ttlock-ble-mqtt' && ttlockBle) {
          // Test = broker + minimal 1 gateway online.
          return await ttlockBle.testConnection();
        }
        if (platform === 'midtrans' && midtrans) {
          return await midtrans.testConnection();
        }
        if (platform === 'smtp' && mailer) {
          return await mailer.testConnection();
        }
        return { ok: false, error: 'Test untuk platform ini belum tersedia.' };
      } catch (e) {
        return {
          ok: false,
          error: e.message,
          tuya: e.tuya || null,
        };
      }
    })
  );

  // ============================================================
  // MQTT broker status (untuk Settings UI + Diagnose smartlock BLE)
  // ============================================================
  // Mengembalikan koneksi state, daftar ESP32 gateway online beserta
  // health terakhir (free heap, RSSI WiFi, uptime). UI refresh ini
  // tiap beberapa detik untuk live status.
  r.get(
    '/api/mqtt/status',
    wrap(async (req) => {
      assertCan(req, 'settings:workspace');
      if (!mqttTransport) {
        return { configured: false, connected: false, gateways: [] };
      }
      return annotateGatewayAliases(mqttTransport.getStatus());
    })
  );

  // Nama tampilan bridge. Device ID tetap ada; alias yang dilihat di Smartlock.
  r.patch(
    '/api/mqtt/gateways/:gateway_id/alias',
    wrap(async (req) => {
      assertCan(req, 'settings:workspace');
      const gatewayId = decodeURIComponent(String(req.params.gateway_id || '')).trim();
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(gatewayId)) {
        const e = new Error('gateway_id tidak valid');
        e.status = 400;
        throw e;
      }
      const body = req.body || {};
      if (body.alias != null && typeof body.alias !== 'string') {
        const e = new Error('Alias harus teks');
        e.status = 400;
        throw e;
      }
      const alias = normalizeBridgeAlias(body.alias);
      if (!mqttTransport || typeof mqttTransport.getStatus !== 'function') {
        const e = new Error('MQTT belum dikonfigurasi');
        e.status = 409;
        throw e;
      }
      const listed = annotateGatewayAliases(mqttTransport.getStatus());
      const gw = (listed.gateways || []).find((g) => g.gateway_id === gatewayId);
      if (!gw) {
        const e = new Error('Bridge tidak ada di daftar');
        e.status = 404;
        throw e;
      }
      const saved = store.setBridgeAlias(gatewayId, alias);
      return { gateway_id: gatewayId, alias: saved };
    })
  );

  // Hapus bridge offline dari daftar. Retained status di broker ikut
  // dikosongkan supaya gateway tidak muncul lagi setelah server restart.
  // Butuh password akun yang sedang login.
  r.delete(
    '/api/mqtt/gateways/:gateway_id',
    wrap(async (req) => {
      assertCan(req, 'settings:workspace');
      assertCurrentPassword(req, (req.body || {}).password);
      const gatewayId = decodeURIComponent(String(req.params.gateway_id || '')).trim();
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(gatewayId)) {
        const e = new Error('gateway_id tidak valid');
        e.status = 400;
        throw e;
      }
      if (!mqttTransport || typeof mqttTransport.getStatus !== 'function') {
        const e = new Error('MQTT belum dikonfigurasi');
        e.status = 409;
        throw e;
      }
      const listed = mqttTransport.getStatus();
      const gw = (listed.gateways || []).find((g) => g.gateway_id === gatewayId);
      if (!gw) {
        const e = new Error('Bridge tidak ada di daftar');
        e.status = 404;
        throw e;
      }
      if (gw.status !== 'offline') {
        const e = new Error('Hanya bridge offline yang bisa dihapus');
        e.status = 409;
        throw e;
      }
      if (typeof mqttTransport.forgetGateway !== 'function') {
        const e = new Error('MQTT belum terhubung ke broker');
        e.status = 409;
        throw e;
      }
      try {
        await mqttTransport.forgetGateway(gatewayId);
      } catch (err) {
        const e = new Error(err.message || 'Gagal menghapus status bridge di broker');
        e.status = 409;
        throw e;
      }
      const removed = store.deleteBridge(gatewayId);
      return { deleted: true, gateway_id: gatewayId, ...removed };
    })
  );

  // Riwayat putus/nyambung bridge + health terakhir sebelum offline.
  // Hanya admin platform (Pengaturan Luckey).
  r.get(
    '/api/mqtt/bridge-log',
    wrap(async (req) => {
      assertCan(req, 'settings:workspace');
      const gatewayId = String(req.query.gateway_id || '').trim();
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(gatewayId)) {
        const e = new Error('gateway_id wajib diisi');
        e.status = 400;
        throw e;
      }
      const statesRaw = String(req.query.states || 'all').trim().toLowerCase();
      let states = null;
      if (statesRaw && statesRaw !== 'all') {
        states = statesRaw
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter((s) => s === 'online' || s === 'offline' || s === 'health');
        if (!states.length) {
          const e = new Error('states harus online, offline, health, atau all');
          e.status = 400;
          throw e;
        }
      }
      let sinceHours = null;
      if (req.query.since_hours != null && String(req.query.since_hours).trim() !== '') {
        sinceHours = Number(req.query.since_hours);
        if (!Number.isFinite(sinceHours) || sinceHours < 0) {
          const e = new Error('since_hours harus angka >= 0');
          e.status = 400;
          throw e;
        }
        if (sinceHours === 0) sinceHours = null;
      }
      const limit = req.query.limit != null ? Number(req.query.limit) : 200;
      const snapshot = store.getBridgeSnapshot(gatewayId);
      const events = store
        .listBridgeEvents(gatewayId, { limit, states, sinceHours })
        .map((ev) => ({
          ...ev,
          summary: explainBridgeEvent(ev),
        }));
      return {
        gateway_id: gatewayId,
        snapshot: snapshot
          ? { ...snapshot, summary: explainBridgeHealth(snapshot.health, snapshot.health_at) }
          : null,
        filters: {
          states: states && states.length ? states.join(',') : 'all',
          since_hours: sinceHours,
          limit: Math.min(500, Math.max(1, Number(limit) || 200)),
        },
        events,
      };
    })
  );

  // Reboot ESP32 gateway — untuk kondisi BLE stack-nya nyangkut: sesi MQTT
  // dan scan tetap jalan, tapi GAP connect ke lock selalu ditolak.
  r.post(
    '/api/ttlock-ble/gateways/:gateway_id/reboot',
    wrap(async (req) => {
      assertCan(req, 'settings:workspace');
      if (!ttlockBle) {
        const e = new Error('Simplo Bridge client belum di-init');
        e.status = 500;
        throw e;
      }
      return ttlockBle.rebootGateway(req.params.gateway_id);
    })
  );

  // ============================================================
  // TTLock BLE: scan & pair lock baru (UI Settings → Simplo Bridge)
  // ============================================================
  r.post(
    '/api/ttlock-ble/scan',
    wrap(async (req) => {
      assertCan(req, 'settings:workspace');
      if (!ttlockBle) {
        const e = new Error('Simplo Bridge client belum di-init');
        e.status = 500;
        throw e;
      }
      const body = req.body || {};
      return ttlockBle.scanForPairing({
        gatewayId: body.gateway_id || body.gatewayId,
        durationSec: body.duration_sec ?? body.durationSec,
      });
    })
  );

  r.post(
    '/api/ttlock-ble/pair',
    wrap(async (req) => {
      assertCan(req, 'settings:workspace');
      if (!ttlockBle) {
        const e = new Error('Simplo Bridge client belum di-init');
        e.status = 500;
        throw e;
      }
      const body = req.body || {};
      const operatorId = resolveSmartlockOperatorId(req, body);
      return ttlockBle.pairNewLock({
        gatewayId: body.gateway_id || body.gatewayId,
        lockMac: body.lock_mac || body.lockMac,
        lockAlias: body.lock_alias || body.lockAlias || body.name,
        operatorId,
      });
    })
  );

  // ============================================================
  // TTLock BLE: locks yang sudah di-pair (admin-level inspector)
  // ============================================================
  r.get(
    '/api/ttlock-ble/locks',
    wrap(async () => {
      const rows = store.listTtlockBleLocks();
      // Strip lock_data_json (secret) sebelum balas ke UI.
      return rows.map(({ lock_data_json: _omit, ...rest }) => rest);
    })
  );

  // ============================================================
  // TTLock BLE: import lock dari JSON (manual export / migrate dari SDK lain)
  // Body: { lock_mac, lock_data, lock_alias?, gateway_id, device_id?,
  //         create_smartlock? }
  // - lock_data: object atau string JSON dengan struktur TTLockData
  //   (lihat ttlock-sdk-js/dist/store/TTLockData.d.ts)
  // - device_id default = normalized MAC (12 lowercase hex chars)
  // - create_smartlock=true akan auto-register sebagai smartlock
  //   platform=ttlock-ble-mqtt supaya langsung muncul di Smartlocks page
  // ============================================================
  r.post(
    '/api/ttlock-ble/import-lock',
    wrap(async (req) => {
      assertCan(req, 'settings:workspace');
      const body = req.body || {};
      const lockMac = String(body.lock_mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
      if (lockMac.length !== 12) {
        const e = new Error(`lock_mac tidak valid: butuh 12 hex chars, dapat "${body.lock_mac}"`);
        e.status = 400;
        throw e;
      }

      let lockDataObj = body.lock_data;
      if (typeof lockDataObj === 'string') {
        try { lockDataObj = JSON.parse(lockDataObj); }
        catch (e) {
          const err = new Error(`lock_data bukan JSON valid: ${e.message}`);
          err.status = 400;
          throw err;
        }
      }
      if (!lockDataObj || typeof lockDataObj !== 'object') {
        const e = new Error('lock_data wajib diisi (object atau JSON string)');
        e.status = 400;
        throw e;
      }
      // Validasi minimal: harus ada privateData.aesKey & privateData.admin
      const pd = lockDataObj.privateData || {};
      if (!pd.aesKey || !pd.admin) {
        const e = new Error(
          'lock_data tidak valid: privateData.aesKey / privateData.admin tidak ada. ' +
          'Pastikan lock_data adalah hasil pairing yang sukses (bukan hanya scan result).'
        );
        e.status = 400;
        throw e;
      }
      // Auto-fix address di lock_data ke format kanonik SDK ttlock-sdk-js:
      // UPPERCASE colon-separated (AA:BB:CC:DD:EE:FF). SDK meng-key Map
      // lockData & mencocokkan device.address pakai format ini (lihat
      // TTBluetoothDevice: address = mac.join(':').toUpperCase()). Kalau
      // disimpan sebagai 12-hex lowercase, lockData.get(device.address) →
      // undefined → TTLock dibuat TANPA aesKey → "No AES key for lock".
      lockDataObj.address = lockMac.match(/.{2}/g).join(':').toUpperCase();

      const deviceId = body.device_id || lockMac;
      const gatewayId = body.gateway_id || null;

      // BLE lock row has FK → smartlocks(device_id) ON DELETE CASCADE.
      // Smartlock entry HARUS ada dulu. Default: auto-register (kalau
      // operator pass create_smartlock=false dan smartlock memang sudah
      // ada di DB, juga OK — registerSmartlock idempotent.
      const wantSmartlock = body.create_smartlock !== false;
      let smartlock = store.getSmartlock(deviceId);
      if (!smartlock) {
        if (!wantSmartlock) {
          const e = new Error(
            `Smartlock device_id=${deviceId} belum terdaftar di tabel smartlocks. ` +
            `Set create_smartlock=true (default) atau register manual via POST /api/smartlocks dulu.`
          );
          e.status = 409;
          throw e;
        }
        const operatorId = resolveSmartlockOperatorId(req, body);
        smartlock = store.registerSmartlock({
          deviceId,
          platform: 'ttlock-ble-mqtt',
          name: body.lock_alias || `Simplo Bridge ${lockMac.slice(-6)}`,
          notes: `Imported via /api/ttlock-ble/import-lock at ${new Date().toISOString()}`,
          operatorId,
        });
      } else if (smartlock.platform !== 'ttlock-ble-mqtt') {
        const e = new Error(
          `Smartlock device_id=${deviceId} sudah terdaftar dengan platform "${smartlock.platform}". ` +
          `Hapus dulu (DELETE /api/smartlocks/${deviceId}) sebelum import sebagai ttlock-ble-mqtt.`
        );
        e.status = 409;
        throw e;
      }

      const row = store.upsertTtlockBleLock({
        deviceId,
        lockMac,
        lockAlias: body.lock_alias || null,
        lockDataJson: JSON.stringify(lockDataObj),
        gatewayId,
      });

      // Strip lockData dari response (secret, jangan echo balik).
      const { lock_data_json: _omit, ...safeRow } = row;
      return { lock: safeRow, smartlock };
    })
  );

  // ============================================================
  // TTLock BLE: hapus lock yang sudah di-pair (cuma hapus credential
  // di Luckey side; lock fisik tidak ke-reset / tidak terhapus).
  // ============================================================
  r.delete(
    '/api/ttlock-ble/locks/:device_id',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      assertSmartlockAccess(req, req.params.device_id);
      const ok = store.deleteTtlockBleLock(req.params.device_id);
      if (!ok) {
        const e = new Error(`Lock BLE tidak ditemukan: ${req.params.device_id}`);
        e.status = 404;
        throw e;
      }
      return { ok: true, device_id: req.params.device_id };
    })
  );

  // ============================================================
  // Legacy single-device endpoints — kept so the original PoC flow
  // (TUYA_DEVICE_ID set in .env) keeps working alongside the new
  // multi-device flow.
  // ============================================================
  r.get(
    '/api/device',
    wrap(async () => {
      if (!lock.deviceId) {
        const e = new Error(
          'TUYA_DEVICE_ID belum di-set. Gunakan menu Smartlock untuk multi-device.'
        );
        e.status = 400;
        throw e;
      }
      const snap = await lock.getDeviceSnapshot(lock.deviceId);
      return {
        ...snap,
        server_time_ms: Date.now(),
      };
    })
  );

  r.get(
    '/api/pins',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      const deviceId = req.query.device_id || lock.deviceId;
      if (!deviceId) {
        const e = new Error('device_id required');
        e.status = 400;
        throw e;
      }
      assertSmartlockAccess(req, deviceId);
      const valid = req.query.valid !== 'false';
      return lock.listTempPasswords({ deviceId, valid });
    })
  );

  r.post(
    '/api/pins',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      const { device_id, name, password, effective_time, invalid_time, phone } =
        req.body || {};
      const deviceId = device_id || lock.deviceId;
      if (!deviceId) {
        const e = new Error('device_id required');
        e.status = 400;
        throw e;
      }
      assertSmartlockAccess(req, deviceId);
      return lock.createTempPassword({
        deviceId,
        name,
        password,
        effectiveTime: effective_time,
        invalidTime: invalid_time,
        phone,
      });
    })
  );

  r.delete(
    '/api/pins/:id',
    wrap(async (req) => {
      assertCan(req, 'lock:write');
      const deviceId = req.query.device_id || lock.deviceId;
      if (!deviceId) {
        const e = new Error('device_id required');
        e.status = 400;
        throw e;
      }
      assertSmartlockAccess(req, deviceId);
      const ok = await lock.deleteTempPassword(req.params.id, deviceId);
      return { deleted: ok };
    })
  );

  return r;
}

// ----- helpers -----

/** Validasi harga kamar di batas API: angka terbatas, non-negatif, atau null untuk clear. */
const ROOM_TYPES = ['standard', 'superior', 'deluxe', 'single', 'family'];

function normalizeRoomType(raw, { required = false } = {}) {
  const key = raw == null ? '' : String(raw).trim().toLowerCase();
  if (!key) {
    if (!required) return null;
    const e = new Error('Tipe kamar wajib diisi');
    e.status = 400;
    throw e;
  }
  if (!ROOM_TYPES.includes(key)) {
    const e = new Error('Tipe kamar tidak dikenal. Pilih Standar, Superior, Deluxe, Single, atau Family.');
    e.status = 400;
    throw e;
  }
  return key;
}

function normalizeRoomPrice(raw, fieldName = 'price') {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1e9) {
    const e = new Error(`${fieldName} harus angka antara 0 dan 1.000.000.000`);
    e.status = 400;
    throw e;
  }
  return n;
}

function enrichSmartlockRow(row, store) {
  if (!row) return row;
  let out = row;
  if (row.last_seen_ms != null && !isValidLockEventMs(row.last_seen_ms)) {
    out = { ...row, last_seen_ms: null };
  }
  if (store && out.platform === 'ttlock-ble-mqtt' && !out.gateway_id) {
    const ble = store.getTtlockBleLock(out.device_id);
    if (ble && ble.gateway_id) {
      out = { ...out, gateway_id: ble.gateway_id };
    }
  }
  return out;
}

// generatePin7 used to live here, but PIN length is now per-platform and
// resolved via gateway.generatePin(deviceId). Tuya still gets 7 digits;
// TTLock gets 6 by default (range 4-6 accepted for manual entry).

/**
 * Compute period-based billing for a rental.
 *
 * Each period is one billing unit (day / 30-day month / 365-day year)
 * anchored at rental.start_at. Payments are allocated sequentially to
 * periods in order. The UI always shows the current period plus one
 * future period; billing_extra_periods adds more future periods.
 */
function computeBilling(rental, paymentsOrTotalPaid, overrideScheme) {
  let payments = null;
  let totalPaid;
  if (typeof paymentsOrTotalPaid === 'number') {
    totalPaid = paymentsOrTotalPaid;
  } else {
    payments = paymentsOrTotalPaid || [];
    totalPaid = payments.reduce((a, p) => a + (Number(p.amount) || 0), 0);
  }

  const startAt = Number(rental.start_at);
  const endAt = Number(rental.end_at);
  const durationSec = Math.max(0, endAt - startAt);
  const durationDays = Math.max(1, Math.ceil(durationSec / 86400));
  const extraPeriods = Number(rental.billing_extra_periods) || 0;

  const dailyRate = discountedDailyRate(rental.room_price_daily, rental.room_discount_percent);
  const schemes = [];
  if (rental.room_price_daily != null) {
    schemes.push(makeScheme('daily', dailyRate, durationDays, durationDays));
  }
  if (rental.room_price_monthly != null) {
    const months = Math.max(1, Math.ceil(durationDays / 30));
    schemes.push(makeScheme('monthly', rental.room_price_monthly, months, durationDays));
  }
  if (rental.room_price_yearly != null) {
    const years = Math.max(1, Math.ceil(durationDays / 365));
    schemes.push(makeScheme('yearly', rental.room_price_yearly, years, durationDays));
  }

  for (const s of schemes) {
    s.eligible =
      (s.period === 'daily' && durationDays >= 1) ||
      (s.period === 'monthly' && durationDays >= 30) ||
      (s.period === 'yearly' && durationDays >= 365);
  }

  const order = { yearly: 3, monthly: 2, daily: 1 };
  const eligible = schemes.filter((s) => s.eligible);
  let active =
    eligible.sort((a, b) => order[b.period] - order[a.period])[0] ||
    schemes[0] ||
    null;

  const persistedScheme = rental.billing_scheme || null;
  if (overrideScheme) {
    const found = schemes.find((s) => s.period === overrideScheme);
    if (found) active = found;
  } else if (persistedScheme) {
    const found = schemes.find((s) => s.period === persistedScheme);
    if (found) active = found;
  }
  for (const s of schemes) s.active = active && s.period === active.period;

  const periodMeta = buildBillingPeriods(rental, active, extraPeriods, totalPaid);

  const total = periodMeta.total;
  const outstanding = periodMeta.outstanding;
  const payableOutstanding = periodMeta.payable_outstanding;
  const status =
    !active || active.unit_price <= 0
      ? 'no_price'
      : periodMeta.current_period_paid
        ? 'paid'
        : totalPaid <= 0
          ? 'unpaid'
          : 'partial';

  return {
    rental: {
      id: rental.id,
      tenant_id: rental.tenant_id,
      tenant_name: rental.tenant_name,
      tenant_phone: rental.tenant_phone,
      room_id: rental.room_id,
      room_number: rental.room_number,
      room_name: rental.room_name,
      property_name: rental.property_name,
      start_at: rental.start_at,
      end_at: rental.end_at,
      status: rental.status,
      billing_extra_periods: extraPeriods,
      billing_scheme: persistedScheme,
    },
    duration: {
      seconds: durationSec,
      days: durationDays,
      months: Math.max(1, Math.ceil(durationDays / 30)),
      years: Math.max(1, Math.ceil(durationDays / 365)),
    },
    room_prices: {
      daily: rental.room_price_daily != null ? dailyRate : null,
      monthly: rental.room_price_monthly,
      yearly: rental.room_price_yearly,
    },
    schemes,
    active_scheme: active ? active.period : null,
    periods: periodMeta.periods,
    current_period_index: periodMeta.current_index,
    paid_through_index: periodMeta.paid_through_index,
    paid_through_at: periodMeta.paid_through_at,
    current_period_paid: periodMeta.current_period_paid,
    current_period_outstanding: periodMeta.current_period_outstanding,
    total,
    total_paid: totalPaid,
    outstanding,
    payable_outstanding: payableOutstanding,
    payment_status: status,
    payments: enrichPaymentsWithPeriods(
      rental,
      payments || [],
      periodMeta.periods
    ),
  };
}

/**
 * Map each payment to the billing period it covers (sequential allocation).
 * Also attaches room_label for display in riwayat penyewa.
 */
function enrichPaymentsWithPeriods(rental, payments, billingPeriods) {
  const roomLabel = `${rental.property_name}/${rental.room_number}`;
  const base = {
    property_name: rental.property_name,
    room_number: rental.room_number,
    room_label: roomLabel,
    rental_id: rental.id,
  };

  if (!billingPeriods || billingPeriods.length === 0) {
    return (payments || []).map((p) => ({
      ...p,
      ...base,
      period_start_at: null,
      period_end_at: null,
    }));
  }

  const sorted = [...payments].sort(
    (a, b) => a.paid_at - b.paid_at || a.id - b.id
  );
  const allocation = new Map();
  let periodIdx = 0;
  let allocatedInPeriod = 0;

  for (const payment of sorted) {
    let remaining = Number(payment.amount) || 0;
    let periodStart = null;
    let periodEnd = null;

    while (remaining > 0 && periodIdx < billingPeriods.length) {
      const period = billingPeriods[periodIdx];
      const capacity = period.amount - allocatedInPeriod;
      if (capacity <= 0) {
        periodIdx += 1;
        allocatedInPeriod = 0;
        continue;
      }
      const chunk = Math.min(remaining, capacity);
      if (periodStart == null) {
        periodStart = period.start_at;
        periodEnd = period.end_at;
      }
      remaining -= chunk;
      allocatedInPeriod += chunk;
      if (allocatedInPeriod >= period.amount) {
        periodIdx += 1;
        allocatedInPeriod = 0;
      }
    }

    if (periodStart == null && payment.notes) {
      const m = String(payment.notes).match(/\[Periode (\d+)\]/);
      if (m) {
        const pi = Number(m[1]) - 1;
        const p = billingPeriods[pi];
        if (p) {
          periodStart = p.start_at;
          periodEnd = p.end_at;
        }
      }
    }

    allocation.set(payment.id, {
      period_start_at: periodStart,
      period_end_at: periodEnd,
    });
  }

  return (payments || []).map((p) => ({
    ...p,
    ...base,
    ...(allocation.get(p.id) || {
      period_start_at: null,
      period_end_at: null,
    }),
  }));
}

function billingPeriodExclusiveEnd(startSec, schemePeriod) {
  const d = new Date(startSec * 1000);
  if (schemePeriod === 'daily') {
    d.setDate(d.getDate() + 1);
  } else if (schemePeriod === 'monthly') {
    d.setMonth(d.getMonth() + 1);
  } else if (schemePeriod === 'yearly') {
    d.setFullYear(d.getFullYear() + 1);
  } else {
    d.setDate(d.getDate() + 30);
  }
  return Math.floor(d.getTime() / 1000);
}

function buildBillingPeriods(rental, activeScheme, extraPeriods, totalPaid) {
  if (!activeScheme || activeScheme.unit_price <= 0) {
    return {
      periods: [],
      current_index: 0,
      paid_through_index: -1,
      paid_through_at: null,
      current_period_paid: true,
      current_period_outstanding: 0,
      total: 0,
      outstanding: 0,
      payable_outstanding: 0,
    };
  }

  const startAt = Number(rental.start_at);
  const schemePeriod = activeScheme.period;
  const unitPrice = Number(activeScheme.unit_price) || 0;
  const now = Math.floor(Date.now() / 1000);
  const extra = Math.max(0, Number(extraPeriods) || 0);

  const bounds = [];
  let pStart = startAt;
  let currentIdx = 0;

  // Extend the chain until `now` falls inside a period (or we hit a safety cap).
  while (bounds.length < 1000) {
    const pEnd = billingPeriodExclusiveEnd(pStart, schemePeriod);
    bounds.push({ start_at: pStart, end_at: pEnd });
    if (now >= pStart && now < pEnd) {
      currentIdx = bounds.length - 1;
      break;
    }
    if (now < pStart) {
      currentIdx = 0;
      break;
    }
    pStart = pEnd;
  }

  if (bounds.length >= 1000) {
    currentIdx = bounds.length - 1;
  }

  const visibleEndIdx = currentIdx + 1 + extra;
  while (bounds.length <= visibleEndIdx && bounds.length < 1000) {
    const last = bounds[bounds.length - 1];
    bounds.push({
      start_at: last.end_at,
      end_at: billingPeriodExclusiveEnd(last.end_at, schemePeriod),
    });
  }

  const periods = bounds.map((b, i) => ({
    index: i,
    label: `Periode ${i + 1}`,
    start_at: b.start_at,
    end_at: b.end_at,
    amount: unitPrice,
    paid: 0,
    outstanding: unitPrice,
    status: 'unpaid',
    is_current: i === currentIdx,
    is_next: i === currentIdx + 1,
    can_pay: false,
  }));

  const minNeeded =
    unitPrice > 0 && totalPaid > 0
      ? Math.ceil(totalPaid / unitPrice)
      : 0;
  while (periods.length < minNeeded && periods.length < 1000) {
    const last = periods[periods.length - 1];
    periods.push({
      index: periods.length,
      label: `Periode ${periods.length + 1}`,
      start_at: last.end_at,
      end_at: billingPeriodExclusiveEnd(last.end_at, schemePeriod),
      amount: unitPrice,
      paid: 0,
      outstanding: unitPrice,
      status: 'unpaid',
      is_current: false,
      is_next: false,
      can_pay: false,
    });
  }

  let remaining = totalPaid;
  let paidThroughIndex = -1;
  for (const p of periods) {
    p.paid = Math.min(p.amount, Math.max(0, remaining));
    remaining -= p.paid;
    p.outstanding = p.amount - p.paid;
    if (p.outstanding === 0) {
      paidThroughIndex = p.index;
      p.status = 'paid';
    } else if (p.paid > 0) {
      p.status = 'partial';
    } else {
      p.status = 'unpaid';
    }
  }

  for (let i = 0; i < periods.length; i++) {
    const priorOk = i === 0 || periods[i - 1].status === 'paid';
    periods[i].can_pay = priorOk && periods[i].status !== 'paid';
  }

  const currentPeriod = periods.find((p) => p.is_current) || periods[periods.length - 1];
  const paidThroughAt =
    paidThroughIndex >= 0 ? periods[paidThroughIndex].end_at : null;

  return {
    periods,
    current_index: currentIdx,
    paid_through_index: paidThroughIndex,
    paid_through_at: paidThroughAt,
    current_period_paid: currentPeriod ? currentPeriod.status === 'paid' : true,
    current_period_outstanding: currentPeriod ? currentPeriod.outstanding : 0,
    total: periods.reduce((a, p) => a + p.amount, 0),
    outstanding: periods.reduce((a, p) => a + p.outstanding, 0),
    payable_outstanding: periods
      .filter((p) => p.can_pay)
      .reduce((a, p) => a + p.outstanding, 0),
  };
}

function maybeExtendRentalAfterPayment(store, rentalId) {
  const rental = store.getRental(rentalId);
  if (!rental) return;
  const payments = store.listPayments({ rentalId });
  const billing = computeBilling(rental, payments, null);
  if (billing.paid_through_at && billing.paid_through_at > rental.end_at) {
    store.updateRental(rentalId, { endAt: billing.paid_through_at });
  }
}

/**
 * Hapus PIN dari smart lock fisik. Memakai pin_device_id, atau fallback
 * ke lock kamar (lock_device_id) bila perlu.
 */
async function revokeRentalPinOnLock(gateway, rental, { force = false, logPrefix = 'revoke-pin' } = {}) {
  const passwordId = rental.pin_password_id;
  const deviceId = rental.pin_device_id || rental.lock_device_id;
  if (!passwordId || !deviceId) {
    return { revoked: false, skipped: true };
  }
  try {
    // Hapus satu PIN di lock kamar (Simplo: deletePassCode, bukan clearPassCodes).
    await gateway.deleteSingleTempPassword(passwordId, deviceId, { priority: 'room' });
    return { revoked: true };
  } catch (e) {
    console.warn(
      `[${logPrefix}] gagal hapus PIN di lock ` +
        `(rental=${rental.id} pwId=${passwordId} device=${deviceId}): ${e.message}`
    );
    if (!force) {
      const err = new Error(
        `${e.message} | PIN belum dihapus dari rental record — ` +
          `bangunkan lock lalu coba lagi, atau kirim ulang dengan ` +
          `?force=1 untuk hapus dari catatan saja (PIN tetap aktif ` +
          `di lock sampai tanggal akhir sewa).`
      );
      err.status = 502;
      throw err;
    }
    return { revoked: false, error: e.message };
  }
}

function resolveActiveRentalForTenant(store, tenantId) {
  const tenant = store.getTenant(tenantId);
  if (!tenant) {
    const e = new Error('Penyewa tidak ditemukan');
    e.status = 404;
    throw e;
  }
  const rental = store.getActiveRentalForTenant(tenantId);
  if (!rental) {
    const e = new Error(
      'Penyewa belum punya sewa aktif. Buat sewa dulu di Manajemen Sewa.'
    );
    e.status = 404;
    throw e;
  }
  return rental;
}

/**
 * Lean billing summary used to enrich the rentals list view and to
 * gate side-effects like PIN generation. Reuses computeBilling so the
 * scheme/total/outstanding logic stays in one place.
 */
function billingSummaryForRental(rental) {
  const totalPaid = Number(rental.total_paid) || 0;
  const b = computeBilling(rental, totalPaid, null);
  const cardStatus =
    b.payment_status === 'no_price'
      ? 'no_price'
      : b.current_period_paid
        ? 'active'
        : 'pending';
  return {
    billing_total: b.total,
    billing_paid: b.total_paid,
    billing_outstanding: b.current_period_outstanding,
    billing_status: cardStatus,
    billing_scheme: b.active_scheme,
    billing_paid_through_at: b.paid_through_at,
    billing_current_period_paid: b.current_period_paid,
  };
}

/**
 * Tagihan menginap tertutup di checkout.
 * Malam = jarak check-in ke checkout. Outstanding = tagihan − pembayaran
 * yang sudah ada. Tidak membuka tagihan baru setelah tamu pergi.
 */
function dailyStayCharge(rental, payments) {
  const seconds = Math.max(0, Number(rental.end_at) - Number(rental.start_at));
  const nights = Math.max(1, Math.round(seconds / 86400));
  const rate = discountedDailyRate(
    rental.room_price_daily,
    rental.room_discount_percent
  );
  const totalPaid = (payments || []).reduce(
    (sum, p) => sum + (Number(p.amount) || 0),
    0
  );
  const hasPrice = rental.room_price_daily != null && rate > 0;
  const total = hasPrice ? rate * nights : 0;
  const outstanding = hasPrice ? Math.max(0, total - totalPaid) : 0;
  let payment_status = 'no_price';
  if (hasPrice) {
    payment_status =
      outstanding <= 0 ? 'paid' : totalPaid <= 0 ? 'unpaid' : 'partial';
  }
  return { nights, rate, total, totalPaid, outstanding, payment_status };
}

function discountedDailyRate(priceDaily, discountPercent) {
  const price = Number(priceDaily) || 0;
  const pct = Number(discountPercent) || 0;
  if (pct <= 0) return price;
  return Math.round((price * (100 - pct)) / 100);
}

function makeScheme(period, unitPrice, units, durationDays) {
  return {
    period,
    unit_price: Number(unitPrice) || 0,
    units,
    duration_days: durationDays,
    total: (Number(unitPrice) || 0) * units,
    eligible: false,
    active: false,
  };
}

/**
 * Try to coerce a phone number into E.164 (`+<country><digits>`), which is
 * what Tuya's temp-password API accepts. Specifically handles Indonesian
 * "0xxx" → "+62xxx" because that's the local input convention here.
 *
 * Returns the normalized string, or null if we can't confidently make it
 * valid (caller should then drop the phone field, not send junk to Tuya).
 */
function normalizePhoneE164(raw) {
  if (!raw) return null;
  // Strip whitespace, dashes, parens.
  let s = String(raw).replace(/[\s\-()]/g, '');
  if (!s) return null;
  if (s.startsWith('+')) {
    // Already E.164-ish. Validate: + then 8–15 digits.
    return /^\+\d{8,15}$/.test(s) ? s : null;
  }
  if (s.startsWith('00')) {
    s = '+' + s.slice(2);
    return /^\+\d{8,15}$/.test(s) ? s : null;
  }
  if (s.startsWith('0')) {
    // Indonesian local: "08xxxxx" → "+628xxxxx".
    s = '+62' + s.slice(1);
    return /^\+\d{8,15}$/.test(s) ? s : null;
  }
  if (/^\d{8,15}$/.test(s)) {
    // Bare international digits without a leading "+". Assume the caller
    // already typed country code.
    return '+' + s;
  }
  return null;
}

function tryUnlink(dir, filename) {
  try {
    fs.unlinkSync(path.join(dir, path.basename(filename)));
  } catch {
    // ignore
  }
}

function serializePaymentIntent(intent) {
  if (!intent) return null;
  return {
    order_id: intent.order_id,
    rental_id: intent.rental_id,
    period_index: intent.period_index,
    period_label: intent.period_label,
    amount: intent.amount,
    transaction_id: intent.transaction_id,
    qr_url: intent.qr_url,
    status: intent.status,
    payment_id: intent.payment_id,
    created_at: intent.created_at,
    updated_at: intent.updated_at,
    paid: intent.status === 'settlement' || intent.status === 'capture',
  };
}

async function createQrisCharge(store, midtrans, rental, body) {
  if (!midtrans || !midtrans.isConfigured()) {
    const e = new Error(
      'Midtrans belum dikonfigurasi. Isi Server Key di Pengaturan atau MIDTRANS_SERVER_KEY.'
    );
    e.status = 503;
    throw e;
  }

  const periodIndex =
    body.period_index != null ? Number(body.period_index) : null;
  const payments = store.listPayments({ rentalId: rental.id });
  const billing = computeBilling(rental, payments, null);
  const period =
    periodIndex != null
      ? billing.periods.find((p) => p.index === periodIndex)
      : billing.periods.find((p) => p.can_pay);

  if (!period) {
    const e = new Error('Periode tagihan tidak ditemukan');
    e.status = 400;
    throw e;
  }
  if (!period.can_pay) {
    const e = new Error(
      'Periode ini belum bisa dibayar (lunas atau menunggu periode sebelumnya)'
    );
    e.status = 400;
    throw e;
  }

  const amount =
    body.amount != null ? Math.round(Number(body.amount)) : period.outstanding;
  if (!Number.isFinite(amount) || amount < 1) {
    const e = new Error('Nominal QRIS harus > 0');
    e.status = 400;
    throw e;
  }
  if (amount > period.outstanding) {
    const e = new Error(
      `Nominal melebihi sisa tagihan periode (${period.outstanding})`
    );
    e.status = 400;
    throw e;
  }

  const existing = store.findPendingPaymentIntent({
    rentalId: rental.id,
    periodIndex: period.index,
    amount,
  });
  if (existing && existing.qr_url) {
    return serializePaymentIntent(existing);
  }

  const orderId = `LK-R${rental.id}-P${period.index}-${Date.now()}`;
  const itemName =
    `Sewa ${rental.property_name || ''} ${rental.room_number || ''} ${period.label || ''}`.trim();

  const charge = await midtrans.chargeQris({
    orderId,
    amount,
    itemName,
    customer: {
      name: rental.tenant_name,
      phone: rental.tenant_phone,
      email: rental.tenant_email,
    },
    acquirer: body.acquirer || 'gopay',
  });

  const qrUrl = MidtransClient.extractQrUrl(charge);
  if (!qrUrl) {
    const e = new Error(
      charge.status_message || 'Midtrans tidak mengembalikan URL QR'
    );
    e.status = 502;
    e.midtrans = charge;
    throw e;
  }

  const intent = store.createPaymentIntent({
    orderId,
    rentalId: rental.id,
    periodIndex: period.index,
    periodLabel: period.label,
    amount,
    transactionId: charge.transaction_id || null,
    qrUrl,
    status: charge.transaction_status || 'pending',
    rawResponse: charge,
  });
  return serializePaymentIntent(intent);
}

/**
 * Map Midtrans transaction_status onto our payment_intent + create
 * a payments row once (idempotent on settlement/capture).
 */
async function applyMidtransStatus(store, intent, midtransPayload) {
  const status = String(midtransPayload.transaction_status || '').toLowerCase();
  const fraud = String(midtransPayload.fraud_status || 'accept').toLowerCase();
  const orderId = intent.order_id;

  let nextStatus = intent.status;
  if (status === 'pending') nextStatus = 'pending';
  else if (status === 'expire') nextStatus = 'expire';
  else if (status === 'cancel' || status === 'deny' || status === 'failure') {
    nextStatus = status === 'deny' ? 'deny' : 'cancel';
  } else if (
    (status === 'settlement' || status === 'capture') &&
    (fraud === 'accept' || !midtransPayload.fraud_status)
  ) {
    nextStatus = 'settlement';
  }

  const qrUrl =
    MidtransClient.extractQrUrl(midtransPayload) || intent.qr_url || null;

  if (nextStatus === 'settlement' && !intent.payment_id) {
    const notes = [
      intent.period_label ? `[${intent.period_label}]` : null,
      `Midtrans ${orderId}`,
      midtransPayload.transaction_id
        ? `trx=${midtransPayload.transaction_id}`
        : null,
    ]
      .filter(Boolean)
      .join(' ');
    const payment = store.createPayment({
      rentalId: intent.rental_id,
      amount: intent.amount,
      paidAt: Math.floor(Date.now() / 1000),
      method: 'QRIS',
      notes,
    });
    maybeExtendRentalAfterPayment(store, intent.rental_id);
    return store.updatePaymentIntent(orderId, {
      status: nextStatus,
      transactionId: midtransPayload.transaction_id || intent.transaction_id,
      qrUrl,
      paymentId: payment.id,
      rawResponse: midtransPayload,
    });
  }

  return store.updatePaymentIntent(orderId, {
    status: nextStatus,
    transactionId: midtransPayload.transaction_id || intent.transaction_id,
    qrUrl,
    rawResponse: midtransPayload,
  });
}

function explainBridgeHealth(health) {
  if (!health) return 'Belum ada data health dari bridge.';
  const bits = [];
  if (health.link) bits.push(`link ${health.link}`);
  if (health.eth_ip) bits.push(`LAN ${health.eth_ip}`);
  if (health.eth_connected === false) bits.push('kabel putus');
  if (health.eth_connected === true) bits.push('kabel nyambung');
  if (health.wifi_rssi != null) {
    bits.push(`WiFi ${health.wifi_rssi} dBm`);
    if (Number(health.wifi_rssi) <= -75) bits.push('sinyal lemah');
  }
  if (health.wifi_ip) bits.push(`IP ${health.wifi_ip}`);
  if (health.free_heap != null) {
    bits.push(`heap ${(Number(health.free_heap) / 1024).toFixed(0)} KB`);
    if (Number(health.free_heap) < 20000) bits.push('heap hampir habis');
  }
  if (health.min_free_heap != null) {
    bits.push(`min heap ${(Number(health.min_free_heap) / 1024).toFixed(0)} KB`);
  }
  if (health.uptime_s != null) {
    const h = Math.floor(Number(health.uptime_s) / 3600);
    const m = Math.floor((Number(health.uptime_s) % 3600) / 60);
    bits.push(`uptime ${h}j ${m}m`);
  }
  if (health.mqtt_state) bits.push(`mqtt ${health.mqtt_state}`);
  if (health.config_source) bits.push(`config ${health.config_source}`);
  if (health.fw_version) bits.push(String(health.fw_version));
  if (health.firmware_build) bits.push(String(health.firmware_build));
  return bits.join(' · ') || 'Health diterima, tanpa detail.';
}

function explainBridgeEvent(ev) {
  if (ev.state === 'health') {
    return explainBridgeHealth(ev.payload || ev.health);
  }
  if (ev.state === 'offline') {
    const why = ev.reason === 'lwt'
      ? 'Koneksi MQTT putus mendadak (LWT). Bukan tombol Restart.'
      : `Offline${ev.reason ? ` (${ev.reason})` : ''}.`;
    const last = ev.health ? explainBridgeHealth(ev.health) : null;
    let gap = '';
    if (ev.health_at && ev.received_at && ev.received_at - ev.health_at > 180000) {
      gap = ` Health terakhir ${Math.round((ev.received_at - ev.health_at) / 60000)} menit sebelum putus.`;
    }
    return last ? `${why} Data terakhir: ${last}.${gap}` : `${why} Tidak ada health sebelumnya.`;
  }
  if (ev.state === 'online') {
    const extra = explainBridgeHealth(ev.payload);
    return extra && extra !== 'Belum ada data health dari bridge.' && ev.payload && Object.keys(ev.payload).length > 1
      ? `Bridge online. ${extra}`
      : 'Bridge online lagi.';
  }
  return ev.state || 'status berubah';
}

module.exports = { buildRouter, computeBilling, buildBillingPeriods, explainBridgeEvent };
