'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const QRCode = require('qrcode');
const { MidtransClient } = require('./midtrans');
const { parseDateOnly, roomTypeLabel } = require('./db');
const {
  getBankTransferConfig,
  isBankTransferConfigured,
  paymentInstructionsForBooking,
  sendBookingPaidQrEmail,
} = require('./bank-transfer');
const {
  scheduleGatePinSync,
  buildGateReconcilePurgeList,
} = require('./gate-reader-sync');
const { isPlatformSession } = require('./permissions');
const { scryptHash, scryptVerify } = require('./auth');

const DAY_MS = 24 * 60 * 60 * 1000;

/** Booking timestamps are ms; lock APIs want Unix seconds. Accept either. */
function toLockUnixSeconds(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

function tryUnlink(dir, filename) {
  if (!dir || !filename) return;
  try {
    fs.unlinkSync(path.join(dir, path.basename(String(filename))));
  } catch {
    /* ignore */
  }
}

function buildCustomerRouter({
  store,
  midtrans,
  gateway,
  mailer,
  publicBaseUrl,
  uploadsDir,
  loginRateLimit,
}) {
  const r = express.Router();
  const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        if (!uploadsDir) {
          return cb(new Error('Folder upload belum dikonfigurasi'));
        }
        fs.mkdirSync(uploadsDir, { recursive: true });
        cb(null, uploadsDir);
      },
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
        const id = crypto.randomBytes(8).toString('hex');
        cb(null, `${Date.now()}-${id}${ext}`);
      },
    }),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      if (!/^image\//.test(file.mimetype)) {
        return cb(new Error('Hanya file gambar yang diizinkan'));
      }
      cb(null, true);
    },
  });

  function maybeMultipartPhotos(req, res, next) {
    const ct = String(req.headers['content-type'] || '');
    if (!ct.includes('multipart/form-data')) return next();
    return upload.fields([
      { name: 'ktp', maxCount: 1 },
      { name: 'selfie', maxCount: 1 },
    ])(req, res, (err) => {
      if (err) {
        return res.status(400).json({ ok: false, error: err.message });
      }
      next();
    });
  }

  const wrap = (fn) => async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined) res.json({ ok: true, data: out });
    } catch (e) {
      const status = e.status || 500;
      const payload = { ok: false, error: e.message };
      if (e.code) payload.code = e.code;
      res.status(status).json(payload);
    }
  };

  function requireGuest(req, res, next) {
    if (req.session?.customerId) return next();
    return res.status(401).json({ ok: false, error: 'Login akun Luckey diperlukan.' });
  }

  function requireAdminOrReception(req, res, next) {
    if (req.session?.authenticated) return next();
    return res.status(401).json({ ok: false, error: 'Login admin/reception diperlukan.' });
  }

  /** Property-scoped admin/operator may only act on their workspace bookings. */
  function assertReceptionPropertyAccess(req, propertyId) {
    const session = req.session || {};
    if (!session.authenticated) {
      const e = new Error('Login admin/reception diperlukan.');
      e.status = 401;
      throw e;
    }
    if (isPlatformSession(session)) return;
    const operatorId = session.operatorId;
    const prop = store.getProperty(Number(propertyId));
    if (!prop) {
      const e = new Error('Properti tidak ditemukan');
      e.status = 404;
      throw e;
    }
    if (!store.propertyBelongsToOperator(prop.id, operatorId)) {
      const e = new Error('Properti di luar workspace operator Anda');
      e.status = 403;
      throw e;
    }
  }

  function requestBaseUrl(req) {
    const luckeyPublicFe =
      String(process.env.LUCKEY_PUBLIC_FE || 'true').toLowerCase() !== 'false';
    const mstayOrigin = String(
      process.env.MSTAY_PUBLIC_URL || process.env.PUBLIC_BASE_URL || ''
    )
      .trim()
      .replace(/\/$/, '');

    // Saat marketplace Luckey di-pause, paksa origin M-STAY (bukan svt) supaya
    // link verifikasi email landas di FE yang aktif.
    if (!luckeyPublicFe && mstayOrigin.startsWith('https://')) {
      return mstayOrigin;
    }

    const fromMailer =
      mailer && typeof mailer.getPublicBaseUrl === 'function'
        ? mailer.getPublicBaseUrl()
        : '';
    const candidates = [
      fromMailer,
      publicBaseUrl,
      process.env.PUBLIC_BASE_URL,
      process.env.APP_URL,
    ]
      .map((v) => String(v || '').trim().replace(/\/$/, ''))
      .filter(Boolean);

    const isPublicHttps = (url) => {
      try {
        const u = new URL(url);
        if (u.protocol !== 'https:') return false;
        // Tolak IP mentah — harus domain publik (mis. svt.luckey.id)
        return !/^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname);
      } catch {
        return false;
      }
    };

    const httpsPublic = candidates.find(isPublicHttps);
    if (httpsPublic) return httpsPublic;

    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
      .split(',')[0]
      .trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost')
      .split(',')[0]
      .trim();
    const hostName = host.split(':')[0];
    if (host && !/^\d{1,3}(\.\d{1,3}){3}$/.test(hostName)) {
      // Domain publik: pakai https kecuali jelas localhost/dev
      const isLocal =
        hostName === 'localhost' ||
        hostName.endsWith('.local') ||
        hostName === '127.0.0.1';
      const useProto = isLocal ? proto : 'https';
      return `${useProto}://${host}`;
    }

    // Fallback terakhir (dev/local / IP)
    if (candidates[0]) return candidates[0];
    return `${proto}://${host}`;
  }

  async function issueEmailVerification(customer, req, { rotateToken = false } = {}) {
    const existingToken = customer.email_verify_token
      ? String(customer.email_verify_token)
      : '';
    const existingExp = Number(customer.email_verify_expires_at || 0);
    // Pakai ulang token yang masih valid supaya email lama tidak tiba-tiba invalid
    // (double-submit daftar / kirim ulang cepat).
    const reusable =
      !rotateToken &&
      existingToken.length >= 32 &&
      existingExp > Date.now() + 5 * 60 * 1000;

    let token = existingToken;
    let expiresAt = existingExp;
    if (!reusable) {
      token = crypto.randomBytes(32).toString('hex');
      expiresAt = Date.now() + VERIFY_TTL_MS;
      store.setCustomerEmailVerification(customer.id, { token, expiresAt });
    }

    const verifyUrl = `${requestBaseUrl(req)}/api/customer/verify-email?token=${encodeURIComponent(token)}`;
    if (!mailer || typeof mailer.sendEmailVerification !== 'function') {
      console.log('[mail:dev] verify-email', { to: customer.email, verifyUrl });
      const e = new Error(
        'SMTP belum dikonfigurasi. Buka Pengaturan → Email (SMTP), simpan, lalu kirim ulang verifikasi.'
      );
      e.status = 503;
      e.code = 'smtp_not_configured';
      e.verifyUrl = verifyUrl;
      throw e;
    }
    if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) {
      console.log('[mail:dev] verify-email', { to: customer.email, verifyUrl });
      const e = new Error(
        'SMTP belum dikonfigurasi. Buka Pengaturan → Email (SMTP), simpan, lalu kirim ulang verifikasi.'
      );
      e.status = 503;
      e.code = 'smtp_not_configured';
      e.verifyUrl = verifyUrl;
      throw e;
    }
    const mstayHosts = String(process.env.MSTAY_HOSTS || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    let verifyHost = '';
    try {
      verifyHost = new URL(verifyUrl).hostname.toLowerCase();
    } catch {
      /* relative/invalid base → default brand */
    }
    const result = await mailer.sendEmailVerification({
      to: customer.email,
      guestName: customer.full_name,
      verifyUrl,
      brand: mstayHosts.includes(verifyHost) ? 'mstay' : 'luckey',
    });
    if (!result || result.ok === false || result.mocked) {
      const e = new Error(
        (result && result.error) ||
          'Gagal mengirim email verifikasi. Cek pengaturan SMTP atau coba kirim ulang.'
      );
      e.status = 502;
      e.code = 'smtp_send_failed';
      e.verifyUrl = verifyUrl;
      throw e;
    }
    console.log('[verify-email] issued', {
      to: customer.email,
      reuse: reusable,
      base: requestBaseUrl(req),
      tokenPrefix: token.slice(0, 8),
    });
    return { verifyUrl, expiresAt, reused: reusable };
  }

  function customerLoginHashPath(query = '') {
    // FE marketplace Luckey (/book) bisa di-pause; M-STAY pakai /#/login
    const luckeyPublicFe =
      String(process.env.LUCKEY_PUBLIC_FE || 'true').toLowerCase() !== 'false';
    const q = query ? (query.startsWith('?') ? query : `?${query}`) : '';
    return luckeyPublicFe ? `/book/#/login${q}` : `/#/login${q}`;
  }

  function verifyRedirect(req, pathAndQuery) {
    const base = requestBaseUrl(req);
    let suffix = String(pathAndQuery || '');
    // Normalisasi redirect lama /book/#/login → path login aktif
    if (suffix.includes('/book/#/login')) {
      const q = suffix.includes('?') ? suffix.slice(suffix.indexOf('?')) : '';
      suffix = customerLoginHashPath(q);
    } else if (!suffix.startsWith('/')) {
      suffix = `/${suffix}`;
    }
    return `${base}${suffix}`;
  }

  function resolveProperty(ref) {
    const property = store.resolvePropertyRef(ref);
    if (!property) {
      const e = new Error('Properti tidak ditemukan');
      e.status = 404;
      throw e;
    }
    return property;
  }

  function propertyFromQuery(req) {
    const ref =
      req.query.property_id ||
      req.query.propertyId ||
      req.query.property ||
      req.query.slug;
    if (!ref) {
      const e = new Error('property_id atau slug wajib');
      e.status = 400;
      throw e;
    }
    return resolveProperty(ref);
  }

  function publicProperty(p) {
    if (!p) return null;
    return {
      id: p.id,
      name: p.name,
      slug: p.slug,
      address: p.address,
      notes: p.notes,
      room_count: p.room_count != null ? Number(p.room_count) : undefined,
      price_from: p.price_from != null ? Number(p.price_from) : undefined,
    };
  }

  function publicBooking(booking, { revealRoom = false, revealPin = false, revealGuest = false } = {}) {
    if (!booking) return null;
    const checkedIn = booking.status === 'checked_in' || booking.status === 'checked_out';
    const showRoom = revealRoom || checkedIn;
    const showPin = revealPin;
    const unpaid =
      booking.status === 'pending_payment' ||
      booking.status === 'awaiting_confirmation';
    const out = {
      id: booking.id,
      property_id: booking.property_id,
      property_name: booking.property_name,
      property_slug: booking.property_slug,
      status: booking.status,
      check_in_at: booking.check_in_at,
      check_out_at: booking.check_out_at,
      nights: booking.nights,
      amount: booking.amount,
      qr_token: unpaid ? null : booking.qr_token,
      paid_at: booking.paid_at,
      checked_in_at: booking.checked_in_at,
      checked_out_at: booking.checked_out_at,
      created_at: booking.created_at,
      room_number: showRoom ? booking.room_number : null,
      room_name: showRoom ? booking.room_name : null,
      room_type: booking.room_type || null,
      room_type_label: booking.room_type
        ? roomTypeLabel(booking.room_type)
        : null,
      room_assigned: Boolean(booking.room_id),
      room_id: showRoom ? booking.room_id || null : null,
      pin: showPin ? booking.pin : null,
      guest_name: booking.guest_name,
      guest_email: booking.guest_email,
      guest_phone: booking.guest_phone || null,
      customer_id: booking.customer_id,
      tenant_id: booking.tenant_id,
      has_payment_proof: Boolean(booking.payment_proof_path),
      payment_proof_at: booking.payment_proof_at || null,
      payment_proof_note: booking.payment_proof_note || null,
      qr_email_sent_at: booking.qr_email_sent_at || null,
      cancelled_by: booking.cancelled_by || null,
      cancelled_at: booking.cancelled_at || null,
    };
    if (revealGuest) {
      out.guest_nik = booking.guest_nik || null;
      out.guest_address = booking.guest_address || null;
      out.has_ktp = Boolean(booking.guest_ktp_path);
      out.has_selfie = Boolean(booking.guest_selfie_path);
    }
    return out;
  }

  function publicCustomer(customer) {
    if (!customer) return null;
    return {
      id: customer.id,
      email: customer.email,
      full_name: customer.full_name,
      phone: customer.phone || null,
      address: customer.address || null,
      nik: customer.nik || null,
      has_ktp: Boolean(customer.ktp_path),
      has_selfie: Boolean(customer.selfie_path),
      email_verified: store.isCustomerEmailVerified(customer),
      tenant_id: customer.tenant_id || null,
      is_penyewa: Boolean(customer.tenant_id),
    };
  }

  const maybeLoginLimit = loginRateLimit || ((_req, _res, next) => next());

  // ---------- Luckey account auth (customers ≠ penyewa) ----------

  r.post(
    '/api/customer/register',
    maybeLoginLimit,
    wrap(async (req) => {
      const { email, password, full_name, fullName, phone } = req.body || {};
      if (!password || String(password).length < 6) {
        const e = new Error('Password minimal 6 karakter');
        e.status = 400;
        throw e;
      }
      const name = full_name || fullName;
      const existingCustomer = store.getCustomerByEmail(email);

      // Sudah verified = benar-benar terdaftar. Belum verified = lanjut
      // "daftar ulang" (bukan error "sudah terdaftar").
      if (existingCustomer && existingCustomer.password_hash !== '!') {
        if (store.isCustomerEmailVerified(existingCustomer)) {
          const e = new Error('Email sudah terdaftar. Silakan masuk.');
          e.status = 409;
          throw e;
        }
        const patch = {
          passwordHash: scryptHash(password),
        };
        if (name && String(name).trim()) patch.fullName = String(name).trim();
        if (phone !== undefined) {
          patch.phone =
            phone !== null && String(phone).trim() ? String(phone).trim() : null;
        }
        const updated = store.updateCustomer(existingCustomer.id, patch);
        await issueEmailVerification(updated, req);
        return {
          needs_verification: true,
          resent: true,
          email: updated.email,
          full_name: updated.full_name,
          message:
            'Kami kirim ulang link verifikasi ke email Anda. Cek inbox (dan folder spam), lalu klik linknya sebelum masuk.',
        };
      }

      const existingTenant = store.getTenantByEmail(email);
      const customer = store.createCustomer({
        email,
        passwordHash: scryptHash(password),
        fullName: name || (existingTenant && existingTenant.full_name) || email,
        phone:
          phone !== undefined && phone !== null && String(phone).trim()
            ? phone
            : existingTenant
              ? existingTenant.phone
              : null,
        address: existingTenant ? existingTenant.address : null,
        nik: existingTenant ? existingTenant.nik : null,
        ktpPath: existingTenant ? existingTenant.ktp_path : null,
        selfiePath: existingTenant ? existingTenant.selfie_path : null,
        tenantId: existingTenant ? existingTenant.id : null,
        emailVerifiedAt: existingTenant ? Date.now() : null,
      });

      if (existingTenant) {
        return {
          needs_verification: false,
          activated: true,
          email: customer.email,
          full_name: customer.full_name,
          message:
            'Akun Luckey diaktifkan dari data penyewa yang sudah ada. Silakan masuk.',
        };
      }

      await issueEmailVerification(customer, req);
      return {
        needs_verification: true,
        email: customer.email,
        full_name: customer.full_name,
        message:
          'Kami kirim link verifikasi ke email Anda. Cek inbox (dan folder spam), lalu klik linknya sebelum masuk.',
      };
    })
  );

  r.post(
    '/api/customer/login',
    maybeLoginLimit,
    wrap(async (req) => {
      const { email, password } = req.body || {};
      const customer = store.getCustomerByEmail(email);
      const orphanTenant = !customer && store.getTenantByEmail(email);
      if (orphanTenant) {
        const e = new Error(
          'Akun belum diaktifkan. Daftar dengan email yang sama untuk set password, lalu masuk.'
        );
        e.status = 403;
        e.code = 'account_not_activated';
        throw e;
      }
      if (
        !customer ||
        !customer.password_hash ||
        customer.password_hash === '!' ||
        !scryptVerify(password, customer.password_hash)
      ) {
        const e = new Error('Email atau password salah');
        e.status = 401;
        throw e;
      }
      if (!store.isCustomerEmailVerified(customer)) {
        const e = new Error(
          'Email belum diverifikasi. Cek inbox Anda atau kirim ulang link verifikasi.'
        );
        e.status = 403;
        e.code = 'email_unverified';
        throw e;
      }
      await new Promise((resolve, reject) => {
        req.session.regenerate((err) => (err ? reject(err) : resolve()));
      });
      req.session.customerId = customer.id;
      req.session.customerEmail = customer.email;
      req.session.tenantId = undefined;
      req.session.tenantEmail = undefined;
      req.session.guestId = undefined;
      req.session.guestEmail = undefined;
      return publicCustomer(customer);
    })
  );

  r.post(
    '/api/customer/resend-verification',
    wrap(async (req) => {
      const { email } = req.body || {};
      const customer = store.getCustomerByEmail(email);
      if (!customer) {
        return {
          ok: true,
          message:
            'Jika email ada dan belum diverifikasi, link verifikasi sudah dikirim.',
        };
      }
      if (store.isCustomerEmailVerified(customer)) {
        return {
          ok: true,
          already_verified: true,
          message: 'Email sudah terverifikasi. Silakan masuk.',
        };
      }
      await issueEmailVerification(customer, req);
      return {
        ok: true,
        email: customer.email,
        message: 'Link verifikasi dikirim ulang. Cek inbox email Anda.',
      };
    })
  );

  r.get('/api/customer/verify-email', async (req, res) => {
    try {
      const token = String(req.query.token || '').trim();
      if (!token) {
        console.warn('[verify-email] missing token');
        return res.redirect(
          verifyRedirect(req, customerLoginHashPath('?verify=missing'))
        );
      }
      const customer = store.getCustomerByVerifyToken(token);
      if (!customer) {
        console.warn('[verify-email] token not found', {
          tokenPrefix: token.slice(0, 8),
          tokenLen: token.length,
        });
        return res.redirect(
          verifyRedirect(req, customerLoginHashPath('?verify=invalid'))
        );
      }
      if (
        customer.email_verify_expires_at &&
        Number(customer.email_verify_expires_at) < Date.now()
      ) {
        return res.redirect(
          verifyRedirect(
            req,
            customerLoginHashPath(
              `?verify=expired&email=${encodeURIComponent(customer.email)}`
            )
          )
        );
      }
      store.markCustomerEmailVerified(customer.id);
      console.log('[verify-email] ok', { email: customer.email });
      return res.redirect(
        verifyRedirect(
          req,
          customerLoginHashPath(
            `?verify=ok&email=${encodeURIComponent(customer.email)}`
          )
        )
      );
    } catch (e) {
      console.error('[verify-email]', e.message);
      return res.redirect(
        verifyRedirect(req, customerLoginHashPath('?verify=error'))
      );
    }
  });

  r.post('/api/customer/logout', (req, res) => {
    const admin = !!req.session?.authenticated;
    const adminUser = req.session?.username;
    req.session.customerId = undefined;
    req.session.customerEmail = undefined;
    req.session.tenantId = undefined;
    req.session.tenantEmail = undefined;
    req.session.guestId = undefined;
    req.session.guestEmail = undefined;
    if (!admin) {
      return req.session.destroy(() => {
        res.clearCookie('luckey.sid');
        res.json({ ok: true, data: null });
      });
    }
    req.session.username = adminUser;
    req.session.authenticated = true;
    return res.json({ ok: true, data: null });
  });

  r.get(
    '/api/customer/me',
    wrap(async (req) => {
      if (!req.session?.customerId) {
        const e = new Error('Belum login');
        e.status = 401;
        throw e;
      }
      const customer = store.getCustomer(req.session.customerId);
      if (!customer) {
        const e = new Error('Akun tidak ditemukan');
        e.status = 401;
        throw e;
      }
      return publicCustomer(customer);
    })
  );

  r.patch(
    '/api/customer/me',
    requireGuest,
    maybeMultipartPhotos,
    wrap(async (req) => {
      const customer = store.getCustomer(req.session.customerId);
      if (!customer) {
        const e = new Error('Akun tidak ditemukan');
        e.status = 401;
        throw e;
      }
      const body = req.body || {};
      const fullName = body.full_name ?? body.fullName;
      const phone = body.phone;
      const address = body.address;
      const nik = body.nik;
      const password = body.password;
      const currentPassword = body.current_password ?? body.currentPassword;
      const ktpFile = (req.files && req.files.ktp && req.files.ktp[0]) || null;
      const selfieFile =
        (req.files && req.files.selfie && req.files.selfie[0]) || null;

      if (
        fullName === undefined &&
        phone === undefined &&
        address === undefined &&
        nik === undefined &&
        password === undefined &&
        !ktpFile &&
        !selfieFile
      ) {
        const e = new Error('Tidak ada data yang diubah');
        e.status = 400;
        throw e;
      }

      let passwordHash;
      if (password !== undefined && password !== null && String(password) !== '') {
        if (String(password).length < 6) {
          const e = new Error('Password baru minimal 6 karakter');
          e.status = 400;
          throw e;
        }
        if (
          !currentPassword ||
          !customer.password_hash ||
          !scryptVerify(currentPassword, customer.password_hash)
        ) {
          const e = new Error('Password saat ini salah');
          e.status = 401;
          throw e;
        }
        passwordHash = scryptHash(password);
      }

      const patch = {};
      if (fullName !== undefined) patch.fullName = fullName;
      if (phone !== undefined) patch.phone = phone;
      if (address !== undefined) patch.address = address;
      if (nik !== undefined) patch.nik = nik;
      if (passwordHash !== undefined) patch.passwordHash = passwordHash;
      if (ktpFile) patch.ktpPath = path.basename(ktpFile.path);
      if (selfieFile) patch.selfiePath = path.basename(selfieFile.path);

      const updated = store.updateCustomer(customer.id, patch);
      if (ktpFile && customer.ktp_path) tryUnlink(uploadsDir, customer.ktp_path);
      if (selfieFile && customer.selfie_path) {
        tryUnlink(uploadsDir, customer.selfie_path);
      }
      req.session.customerEmail = updated.email;
      return publicCustomer(updated);
    })
  );

  r.get('/api/customer/me/photo/:kind', requireGuest, (req, res) => {
    const customer = store.getCustomer(req.session.customerId);
    if (!customer) {
      return res.status(401).json({ ok: false, error: 'Akun tidak ditemukan' });
    }
    const kind = String(req.params.kind || '');
    const filename =
      kind === 'ktp'
        ? customer.ktp_path
        : kind === 'selfie'
          ? customer.selfie_path
          : null;
    if (!filename || !uploadsDir) {
      return res.status(404).json({ ok: false, error: 'Foto tidak ditemukan' });
    }
    const safe = path.basename(String(filename));
    return res.sendFile(path.join(uploadsDir, safe));
  });

  // ---------- marketplace catalog ----------

  r.get(
    '/api/customer/properties',
    wrap(async () => store.listBookableProperties().map(publicProperty))
  );

  r.get(
    '/api/customer/properties/:ref',
    wrap(async (req) => publicProperty(resolveProperty(req.params.ref)))
  );

  // Back-compat alias
  r.get(
    '/api/customer/property',
    wrap(async (req) => publicProperty(propertyFromQuery(req)))
  );

  r.get(
    '/api/customer/availability',
    wrap(async (req) => {
      const property = propertyFromQuery(req);
      const checkInAt = parseDateOnly(req.query.check_in || req.query.checkIn);
      const checkOutAt = parseDateOnly(req.query.check_out || req.query.checkOut);
      if (checkInAt == null || checkOutAt == null) {
        const e = new Error('check_in & check_out wajib (YYYY-MM-DD)');
        e.status = 400;
        throw e;
      }
      const nights = Math.round((checkOutAt - checkInAt) / DAY_MS);
      if (nights < 1) {
        const e = new Error('Minimal menginap 1 malam');
        e.status = 400;
        throw e;
      }
      const types = store.listAvailableRoomTypes({
        propertyId: property.id,
        checkInAt,
        checkOutAt,
      });
      return {
        property: publicProperty(property),
        property_id: property.id,
        check_in_at: checkInAt,
        check_out_at: checkOutAt,
        nights,
        room_types: types.map((t) => ({
          type: t.type,
          name: t.name,
          price_daily: t.price_daily,
          price_normal: t.price_normal,
          discount_percent: t.discount_percent,
          total_units: t.total_units,
          maintenance: t.maintenance || 0,
          available: t.available,
          status: t.status === 'maintenance'
            ? 'maintenance'
            : t.status === 'booked'
              ? 'booked'
              : 'available',
          total: t.price_daily * nights,
        })),
        // back-compat: empty rooms list so old clients don't crash
        rooms: [],
      };
    })
  );

  // ---------- bookings ----------

  r.get(
    '/api/customer/bookings',
    requireGuest,
    wrap(async (req) => {
      const propertyId = req.query.property_id || req.query.propertyId || null;
      const rows = store.listBookingsForCustomer(req.session.customerId, {
        propertyId: propertyId ? Number(propertyId) : undefined,
      });
      return rows.map((b) => publicBooking(b));
    })
  );

  r.get(
    '/api/customer/bookings/:id',
    requireGuest,
    wrap(async (req) => {
      const booking = store.getBooking(Number(req.params.id));
      if (!booking || booking.customer_id !== req.session.customerId) {
        const e = new Error('Booking tidak ditemukan');
        e.status = 404;
        throw e;
      }
      return publicBooking(booking);
    })
  );

  r.post(
    '/api/customer/bookings',
    requireGuest,
    wrap(async (req) => {
      const guest = store.getCustomer(req.session.customerId);
      if (!guest) {
        const e = new Error('Akun tidak ditemukan');
        e.status = 401;
        throw e;
      }
      if (!String(guest.full_name || '').trim() || !String(guest.phone || '').trim()) {
        const e = new Error('Lengkapi nama dan nomor HP sebelum booking');
        e.status = 400;
        e.code = 'guest_profile_incomplete';
        throw e;
      }
      if (!String(guest.nik || '').trim() || !String(guest.address || '').trim()) {
        const e = new Error('Lengkapi NIK dan alamat sebelum booking');
        e.status = 400;
        e.code = 'guest_profile_incomplete';
        throw e;
      }
      if (!guest.ktp_path || !guest.selfie_path) {
        const e = new Error('Upload foto KTP dan foto diri sebelum booking');
        e.status = 400;
        e.code = 'guest_profile_incomplete';
        throw e;
      }
      const body = req.body || {};
      const property = resolveProperty(
        body.property_id || body.propertyId || body.property || body.slug
      );
      const checkInAt = parseDateOnly(body.check_in || body.checkIn);
      const checkOutAt = parseDateOnly(body.check_out || body.checkOut);
      const roomType = String(body.room_type || body.roomType || '').trim();
      if (checkInAt == null || checkOutAt == null || !roomType) {
        const e = new Error('check_in, check_out, room_type wajib');
        e.status = 400;
        throw e;
      }
      const nights = Math.round((checkOutAt - checkInAt) / DAY_MS);
      if (nights < 1) {
        const e = new Error('Minimal menginap 1 malam');
        e.status = 400;
        throw e;
      }
      const types = store.listAvailableRoomTypes({
        propertyId: property.id,
        checkInAt,
        checkOutAt,
      });
      const typeRow = types.find((x) => x.type === roomType);
      if (!typeRow || typeRow.available < 1) {
        const e = new Error('Tipe kamar tidak tersedia untuk tanggal tersebut');
        e.status = 409;
        throw e;
      }
      const amount = Number(typeRow.price_daily) * nights;
      const qrToken = crypto.randomBytes(24).toString('hex');
      const booking = store.createBooking({
        propertyId: property.id,
        customerId: req.session.customerId,
        roomId: null,
        roomType,
        checkInAt,
        checkOutAt,
        nights,
        amount,
        qrToken,
      });
      return publicBooking(booking);
    })
  );

  r.post(
    '/api/customer/bookings/:id/pay/qris',
    requireGuest,
    wrap(async (req) => {
      const booking = store.getBooking(Number(req.params.id));
      if (!booking || booking.customer_id !== req.session.customerId) {
        const e = new Error('Booking tidak ditemukan');
        e.status = 404;
        throw e;
      }
      if (
        booking.status !== 'pending_payment' &&
        booking.status !== 'awaiting_confirmation'
      ) {
        const e = new Error('Booking ini tidak menunggu pembayaran');
        e.status = 400;
        throw e;
      }

      // Sementara Midtrans belum siap → tampilkan nomor rekening M-STAY.
      const bankCfg = getBankTransferConfig(store, process.env);
      if (bankCfg.enabled) {
        if (!isBankTransferConfigured(bankCfg)) {
          const e = new Error(
            'Nomor rekening M-STAY belum dikonfigurasi. Hubungi admin.'
          );
          e.status = 503;
          throw e;
        }
        return {
          ...paymentInstructionsForBooking(bankCfg, booking),
          booking: publicBooking(booking),
        };
      }

      if (!midtrans || !midtrans.isConfigured()) {
        const e = new Error('Midtrans belum dikonfigurasi');
        e.status = 503;
        throw e;
      }

      const existing = store.findPendingBookingPaymentIntent({
        bookingId: booking.id,
        amount: booking.amount,
      });
      if (existing && existing.qr_url) {
        return serializeBookingIntent(existing);
      }

      const orderId = `LK-B${booking.id}-${Date.now()}`;
      const charge = await midtrans.chargeQris({
        orderId,
        amount: booking.amount,
        itemName: `${booking.property_name || 'Luckey'} ${booking.nights} malam`.slice(
          0,
          50
        ),
        customer: {
          name: booking.guest_name,
          phone: booking.guest_phone,
          email: booking.guest_email,
        },
        acquirer: (req.body && req.body.acquirer) || 'gopay',
      });
      const qrUrl = MidtransClient.extractQrUrl(charge);
      if (!qrUrl) {
        const e = new Error(
          charge.status_message || 'Midtrans tidak mengembalikan URL QR'
        );
        e.status = 502;
        throw e;
      }
      const intent = store.createBookingPaymentIntent({
        orderId,
        bookingId: booking.id,
        amount: booking.amount,
        transactionId: charge.transaction_id || null,
        qrUrl,
        status: charge.transaction_status || 'pending',
        rawResponse: charge,
      });
      return serializeBookingIntent(intent);
    })
  );

  r.get(
    '/api/customer/bookings/:id/payment',
    requireGuest,
    wrap(async (req) => {
      const booking = store.getBooking(Number(req.params.id));
      if (!booking || booking.customer_id !== req.session.customerId) {
        const e = new Error('Booking tidak ditemukan');
        e.status = 404;
        throw e;
      }
      let intent = store.db
        .prepare(
          `SELECT * FROM booking_payment_intents
            WHERE booking_id = ?
            ORDER BY created_at DESC LIMIT 1`
        )
        .get(booking.id);

      if (
        intent &&
        intent.status === 'pending' &&
        midtrans &&
        midtrans.isConfigured() &&
        !getBankTransferConfig(store, process.env).enabled
      ) {
        try {
          const status = await midtrans.getStatus(intent.order_id);
          intent = await applyBookingMidtransStatus(store, mailer, intent, status);
        } catch (err) {
          console.warn(`[luckey-qris] ${intent.order_id}: ${err.message}`);
        }
      }

      const fresh = store.getBooking(booking.id);
      const bankCfg = getBankTransferConfig(store, process.env);
      const unpaid =
        fresh.status === 'pending_payment' ||
        fresh.status === 'awaiting_confirmation';
      return {
        booking: publicBooking(fresh),
        payment: intent ? serializeBookingIntent(intent) : null,
        bank_transfer:
          bankCfg.enabled && unpaid
            ? paymentInstructionsForBooking(bankCfg, fresh)
            : null,
      };
    })
  );

  r.post(
    '/api/customer/bookings/:id/payment-proof',
    requireGuest,
    (req, res, next) => {
      upload.single('proof')(req, res, (err) => {
        if (err) {
          return res.status(400).json({ ok: false, error: err.message });
        }
        next();
      });
    },
    wrap(async (req) => {
      const booking = store.getBooking(Number(req.params.id));
      if (!booking || booking.customer_id !== req.session.customerId) {
        const e = new Error('Booking tidak ditemukan');
        e.status = 404;
        throw e;
      }
      if (
        booking.status !== 'pending_payment' &&
        booking.status !== 'awaiting_confirmation' &&
        booking.status !== 'paid'
      ) {
        const e = new Error('Booking ini tidak menunggu pembayaran');
        e.status = 400;
        throw e;
      }
      if (!req.file) {
        const e = new Error('Upload foto bukti transfer (jpg/png)');
        e.status = 400;
        throw e;
      }
      const wasUnpaid =
        booking.status === 'pending_payment' ||
        booking.status === 'awaiting_confirmation';
      const oldPath = booking.payment_proof_path;
      const note =
        req.body && req.body.note != null
          ? String(req.body.note).trim()
          : null;
      let updated = store.submitBookingPaymentProof(booking.id, {
        path: req.file.filename,
        note: note || null,
      });
      if (oldPath && oldPath !== req.file.filename) {
        tryUnlink(uploadsDir, oldPath);
      }
      if (wasUnpaid && updated && updated.status === 'paid') {
        try {
          const mailResult = await sendBookingPaidQrEmail(mailer, updated);
          if (mailResult.ok) {
            updated = store.updateBooking(updated.id, {
              qrEmailSentAt: Date.now(),
            });
          } else {
            console.warn('[luckey-mail] booking qr (proof):', mailResult.error);
          }
        } catch (err) {
          console.warn('[luckey-mail] booking qr (proof):', err.message);
        }
      }
      return publicBooking(updated);
    })
  );

  r.get('/api/customer/bookings/:id/payment-proof', requireGuest, (req, res) => {
    const booking = store.getBooking(Number(req.params.id));
    if (!booking || booking.customer_id !== req.session.customerId) {
      return res.status(404).json({ ok: false, error: 'Tidak ditemukan' });
    }
    const filename = booking.payment_proof_path;
    if (!filename || !uploadsDir) {
      return res.status(404).json({ ok: false, error: 'Bukti belum diunggah' });
    }
    const safe = path.basename(filename);
    return res.sendFile(path.join(uploadsDir, safe));
  });

  r.post(
    '/api/customer/bookings/:id/cancel',
    requireGuest,
    wrap(async (req) => {
      const booking = store.getBooking(Number(req.params.id));
      if (!booking || booking.customer_id !== req.session.customerId) {
        const e = new Error('Booking tidak ditemukan');
        e.status = 404;
        throw e;
      }
      if (
        booking.status !== 'pending_payment' &&
        booking.status !== 'awaiting_confirmation' &&
        booking.status !== 'paid'
      ) {
        const e = new Error(
          'Booking yang sudah check-in / selesai tidak bisa dibatalkan. Hubungi resepsionis.'
        );
        e.status = 400;
        throw e;
      }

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
            console.warn(`[luckey-qris] cancel ${intent.order_id}: ${err.message}`);
          }
        }
        store.updateBookingPaymentIntent(intent.order_id, { status: 'cancel' });
      }

      return publicBooking(store.cancelBooking(booking.id, { by: 'customer' }));
    })
  );

  r.get('/api/customer/bookings/:id/qr.png', requireGuest, async (req, res) => {
    try {
      const booking = store.getBooking(Number(req.params.id));
      if (!booking || booking.customer_id !== req.session.customerId) {
        return res.status(404).json({ ok: false, error: 'Booking tidak ditemukan' });
      }
      if (booking.status === 'pending_payment') {
        return res.status(400).json({ ok: false, error: 'Bayar dulu sebelum QR aktif' });
      }
      const png = await QRCode.toBuffer(booking.qr_token, {
        type: 'png',
        width: 320,
        margin: 2,
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=60');
      return res.send(png);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ---------- reception (public kiosk — QR token is the credential) ----------

  r.post(
    '/api/customer/reception/check-in',
    wrap(async (req) => {
      const body = req.body || {};
      const token = String(body.qr_token || '').trim();
      const assignRoomId =
        body.room_id != null && body.room_id !== ''
          ? Number(body.room_id)
          : null;
      if (!token) {
        const e = new Error('qr_token wajib');
        e.status = 400;
        throw e;
      }
      let booking = store.getBookingByQrToken(token);
      if (!booking) {
        const e = new Error('QR booking tidak valid');
        e.status = 404;
        throw e;
      }
      if (booking.status === 'checked_in') {
        const e = new Error('Tamu sudah check-in');
        e.status = 409;
        e.code = 'already_checked_in';
        throw e;
      }
      if (booking.status !== 'paid') {
        const e = new Error(
          `Status booking harus paid (sekarang: ${booking.status})`
        );
        e.status = 400;
        throw e;
      }

      // Assign kamar di reception saat submit (boleh ganti jika sudah ada)
      if (Number.isFinite(assignRoomId) && assignRoomId > 0) {
        booking = store.assignBookingRoom(booking.id, assignRoomId);
      }
      if (!booking.room_id) {
        const e = new Error(
          'Pilih nomor kamar dulu sebelum submit check-in.'
        );
        e.status = 400;
        e.code = 'room_not_assigned';
        throw e;
      }

      const roomLock = store.db
        .prepare(
          `SELECT device_id FROM smartlocks WHERE room_id = ? LIMIT 1`
        )
        .get(booking.room_id);
      if (!roomLock?.device_id) {
        const e = new Error(
          'Kamar belum punya smartlock. Assign smartlock ke kamar ini dulu sebelum check-in.'
        );
        e.status = 400;
        e.code = 'room_lock_missing';
        throw e;
      }
      if (!gateway) {
        const e = new Error('Lock gateway belum siap');
        e.status = 503;
        e.code = 'lock_gateway_unavailable';
        throw e;
      }

      const effectiveTime = toLockUnixSeconds(booking.check_in_at);
      const invalidTime = toLockUnixSeconds(booking.check_out_at);
      if (!effectiveTime || !invalidTime || invalidTime <= effectiveTime) {
        const e = new Error('Jadwal check-in/check-out booking tidak valid');
        e.status = 400;
        e.code = 'booking_window_invalid';
        throw e;
      }

      // PIN hanya boleh di-email kalau sudah sukses masuk lock.
      // Jangan pernah simpan/kirim PIN orphan yang gagal di-push.
      const pin = gateway.generatePin(roomLock.device_id);
      let created;
      try {
        created = await gateway.createTempPassword({
          deviceId: roomLock.device_id,
          name: `LK-${booking.id}`.slice(0, 32),
          password: pin,
          effectiveTime,
          invalidTime,
          priority: 'room',
          replaceExisting: true,
        });
      } catch (err) {
        console.warn('[luckey] createTempPassword check-in:', err.message);
        const e = new Error(
          `Gagal kirim PIN ke smartlock: ${err.message}. Check-in dibatalkan — email PIN tidak dikirim.`
        );
        e.status = 502;
        e.code = 'lock_pin_failed';
        throw e;
      }
      const pinPasswordId = created.id || created.passwordId || `ble:${pin}`;
      const pinDeviceId = roomLock.device_id;

      booking = store.updateBooking(booking.id, {
        status: 'checked_in',
        checkedInAt: Date.now(),
        pin,
        pinPasswordId,
        pinDeviceId,
      });

      let rental = null;
      try {
        rental = store.ensureRentalFromBooking(booking.id);
      } catch (err) {
        console.warn('[luckey] ensureRentalFromBooking:', err.message);
      }

      if (rental?.id && rental.property_id) {
        const gateReader = store.getPropertyGateReader(rental.property_id);
        if (gateReader?.device_id) {
          const gateSyncBefore = store.getGatePinSync(rental.id);
          const extraPinsToPurge = buildGateReconcilePurgeList(
            rental,
            gateSyncBefore
          );
          store.upsertGatePinSync({
            rentalId: rental.id,
            gateDeviceId: gateReader.device_id,
            pin,
            pinPasswordId: `ble:${pin}`,
            extraKnownPins: extraPinsToPurge.filter((p) => String(p) !== String(pin)),
          });
          scheduleGatePinSync(store, gateway, rental.id, {
            extraPinsToPurge,
            syncRowBefore: gateSyncBefore,
          });
        }
      }

      try {
        if (booking.guest_email) {
          await mailer.sendRoomPin({
            to: booking.guest_email,
            guestName: booking.guest_name,
            propertyName: booking.property_name,
            booking,
            roomNumber: booking.room_number,
            pin,
          });
        }
      } catch (err) {
        console.warn('[luckey-mail] check-in:', err.message);
      }

      return publicBooking(booking, { revealRoom: true, revealGuest: true });
    })
  );

  r.post(
    '/api/customer/reception/move-room',
    wrap(async (req) => {
      const body = req.body || {};
      const token = String(body.qr_token || '').trim();
      const roomId = Number(body.room_id);
      if (!token) {
        const e = new Error('qr_token wajib');
        e.status = 400;
        throw e;
      }
      const booking = store.getBookingByQrToken(token);
      if (!booking) {
        const e = new Error('QR booking tidak valid');
        e.status = 404;
        throw e;
      }
      const prepared = store.prepareBookingRoomMove(booking.id, roomId);
      const roomLock = store.db
        .prepare('SELECT device_id FROM smartlocks WHERE room_id = ? LIMIT 1')
        .get(prepared.room.id);
      if (!roomLock?.device_id) {
        const e = new Error(
          'Kamar tujuan belum punya smartlock. Assign smartlock dulu sebelum pindah.'
        );
        e.status = 400;
        e.code = 'room_lock_missing';
        throw e;
      }
      if (!gateway) {
        const e = new Error('Lock gateway belum siap');
        e.status = 503;
        e.code = 'lock_gateway_unavailable';
        throw e;
      }
      const effectiveTime = toLockUnixSeconds(booking.check_in_at);
      const invalidTime = toLockUnixSeconds(booking.check_out_at);
      if (!effectiveTime || !invalidTime || invalidTime <= effectiveTime) {
        const e = new Error('Jadwal check-in/check-out booking tidak valid');
        e.status = 400;
        e.code = 'booking_window_invalid';
        throw e;
      }

      const pin = gateway.generatePin(roomLock.device_id);
      let created;
      try {
        created = await gateway.createTempPassword({
          deviceId: roomLock.device_id,
          name: `LK-${booking.id}`.slice(0, 32),
          password: pin,
          effectiveTime,
          invalidTime,
          priority: 'room',
          replaceExisting: true,
        });
      } catch (err) {
        console.warn('[luckey] createTempPassword move-room:', err.message);
        const e = new Error(
          `Gagal kirim PIN ke kamar ${prepared.room.number}: ${err.message}. ` +
            `Tamu tetap di kamar ${booking.room_number || 'sekarang'}.`
        );
        e.status = 502;
        e.code = 'lock_pin_failed';
        throw e;
      }
      const pinPasswordId = created.id || created.passwordId || `ble:${pin}`;
      const pinDeviceId = roomLock.device_id;
      const oldPinPasswordId = booking.pin_password_id;
      const oldPinDeviceId = booking.pin_device_id;
      const oldRoomNumber = booking.room_number;

      let moved;
      try {
        moved = store.relocateCheckedInBooking(booking.id, {
          roomId: prepared.room.id,
          pin,
          pinPasswordId,
          pinDeviceId,
        });
      } catch (err) {
        try {
          if (gateway.deleteSingleTempPassword) {
            await gateway.deleteSingleTempPassword(pinPasswordId, pinDeviceId, {
              priority: 'room',
            });
          }
        } catch (revokeErr) {
          console.warn('[luckey] rollback pin kamar baru:', revokeErr.message);
        }
        throw err;
      }

      const warnings = [];
      if (
        oldPinDeviceId &&
        oldPinPasswordId &&
        gateway.deleteSingleTempPassword
      ) {
        try {
          await gateway.deleteSingleTempPassword(
            oldPinPasswordId,
            oldPinDeviceId,
            { priority: 'room' }
          );
        } catch (err) {
          console.warn('[luckey] revoke old pin move-room:', err.message);
          warnings.push(
            `PIN kamar ${oldRoomNumber || 'lama'} gagal dicabut. PIN itu mungkin masih hidup sampai check-out.`
          );
        }
      }

      const rental = moved.rental;
      if (rental?.id && rental.property_id) {
        const gateReader = store.getPropertyGateReader(rental.property_id);
        if (gateReader?.device_id) {
          const gateSyncBefore = store.getGatePinSync(rental.id);
          const extraPinsToPurge = buildGateReconcilePurgeList(
            rental,
            gateSyncBefore
          );
          store.upsertGatePinSync({
            rentalId: rental.id,
            gateDeviceId: gateReader.device_id,
            pin,
            pinPasswordId: `ble:${pin}`,
            extraKnownPins: extraPinsToPurge.filter((p) => String(p) !== String(pin)),
          });
          scheduleGatePinSync(store, gateway, rental.id, {
            extraPinsToPurge,
            syncRowBefore: gateSyncBefore,
          });
        }
      }

      let mailOk = true;
      try {
        if (moved.booking.guest_email && mailer && mailer.sendRoomMove) {
          const mailResult = await mailer.sendRoomMove({
            to: moved.booking.guest_email,
            guestName: moved.booking.guest_name,
            propertyName: moved.booking.property_name,
            booking: moved.booking,
            previousRoomNumber: oldRoomNumber,
            roomNumber: moved.booking.room_number,
            pin,
          });
          if (mailResult && mailResult.ok === false) mailOk = false;
        }
      } catch (err) {
        mailOk = false;
        console.warn('[luckey-mail] move-room:', err.message);
      }
      if (!mailOk) {
        warnings.push('Kamar sudah pindah, tetapi email PIN baru gagal dikirim.');
      }

      const out = publicBooking(moved.booking, {
        revealRoom: true,
        revealGuest: true,
      });
      if (warnings.length) out.move_warning = warnings.join(' ');
      return out;
    })
  );

  r.post(
    '/api/customer/reception/check-out',
    requireAdminOrReception,
    wrap(async (req) => {
      const token = String(
        (req.body && (req.body.qr_token || req.body.booking_id)) || ''
      ).trim();
      let booking = /^\d+$/.test(token)
        ? store.getBooking(Number(token))
        : store.getBookingByQrToken(token);
      if (!booking) {
        const e = new Error('Booking tidak ditemukan');
        e.status = 404;
        throw e;
      }
      assertReceptionPropertyAccess(req, booking.property_id);
      if (booking.status !== 'checked_in') {
        const e = new Error('Booking belum checked-in');
        e.status = 400;
        throw e;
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
          console.warn('[luckey] revoke pin:', err.message);
        }
      }

      booking = store.updateBooking(booking.id, {
        status: 'checked_out',
        checkedOutAt: Date.now(),
      });
      return publicBooking(booking, { revealRoom: true });
    })
  );

  r.get(
    '/api/customer/reception/lookup',
    wrap(async (req) => {
      const token = String(req.query.qr_token || '').trim();
      if (!token) {
        const e = new Error('qr_token wajib');
        e.status = 400;
        throw e;
      }
      const booking = store.getBookingByQrToken(token);
      if (!booking) {
        const e = new Error('QR tidak valid');
        e.status = 404;
        throw e;
      }
      return publicBooking(booking, {
        revealRoom: true,
        revealGuest: true,
      });
    })
  );

  r.get(
    '/api/customer/reception/assignable-rooms',
    wrap(async (req) => {
      const token = String(req.query.qr_token || '').trim();
      if (!token) {
        const e = new Error('qr_token wajib');
        e.status = 400;
        throw e;
      }
      const booking = store.getBookingByQrToken(token);
      if (!booking) {
        const e = new Error('QR tidak valid');
        e.status = 404;
        throw e;
      }
      const free = store.listAvailableRooms({
        propertyId: booking.property_id,
        checkInAt: booking.check_in_at,
        checkOutAt: booking.check_out_at,
        roomType: booking.room_type || undefined,
      });
      const freeIds = new Set(free.map((r) => r.id));
      // Kamar booking ini tetap bisa dipilih (check-in ulang / tetap di kamar sekarang).
      if (booking.room_id) freeIds.add(booking.room_id);
      return store
        .listRooms({ propertyId: booking.property_id })
        .filter((r) => r.price_daily != null && Number(r.price_daily) > 0)
        .filter((r) => !booking.room_type || r.room_type === booking.room_type)
        .filter(
          (r) =>
            Number(r.bookable) !== 0 || Number(r.id) === Number(booking.room_id)
        )
        .map((r) => ({
          id: r.id,
          number: r.number,
          name: r.name,
          room_type: r.room_type,
          status: freeIds.has(r.id) ? 'available' : 'booked',
        }));
    })
  );

  r.get('/api/customer/reception/payment-proof', (req, res) => {
    const token = String(req.query.qr_token || '').trim();
    if (!token) {
      return res.status(400).json({ ok: false, error: 'qr_token wajib' });
    }
    const booking = store.getBookingByQrToken(token);
    if (!booking || !booking.payment_proof_path || !uploadsDir) {
      return res.status(404).json({ ok: false, error: 'Bukti tidak ada' });
    }
    const safe = path.basename(String(booking.payment_proof_path));
    return res.sendFile(path.join(uploadsDir, safe));
  });

  r.get('/api/customer/reception/guest-photo', (req, res) => {
    const token = String(req.query.qr_token || '').trim();
    const kind = String(req.query.kind || '').trim();
    if (!token || !['ktp', 'selfie'].includes(kind)) {
      return res.status(400).json({ ok: false, error: 'qr_token & kind wajib' });
    }
    const booking = store.getBookingByQrToken(token);
    if (!booking) {
      return res.status(404).json({ ok: false, error: 'QR tidak valid' });
    }
    const file =
      kind === 'ktp' ? booking.guest_ktp_path : booking.guest_selfie_path;
    if (!file || !uploadsDir) {
      return res.status(404).json({ ok: false, error: 'Foto tidak ada' });
    }
    const safe = path.basename(String(file));
    return res.sendFile(path.join(uploadsDir, safe));
  });

  return r;
}

function serializeBookingIntent(intent) {
  return {
    order_id: intent.order_id,
    booking_id: intent.booking_id,
    amount: intent.amount,
    transaction_id: intent.transaction_id,
    qr_url: intent.qr_url,
    status: intent.status,
    created_at: intent.created_at,
    updated_at: intent.updated_at,
    paid: intent.status === 'settlement' || intent.status === 'capture',
  };
}

async function applyBookingMidtransStatus(store, mailer, intent, midtransPayload) {
  const status = String(midtransPayload.transaction_status || '').toLowerCase();
  const fraud = String(midtransPayload.fraud_status || 'accept').toLowerCase();

  let nextStatus = intent.status;
  if (status === 'pending') nextStatus = 'pending';
  else if (status === 'expire') nextStatus = 'expire';
  else if (status === 'cancel' || status === 'deny' || status === 'failure') {
    nextStatus = status === 'failure' ? 'failure' : status;
  } else if (
    (status === 'capture' || status === 'settlement') &&
    (fraud === 'accept' || !midtransPayload.fraud_status)
  ) {
    nextStatus = status;
  }

  const qrUrl =
    MidtransClient.extractQrUrl(midtransPayload) || intent.qr_url || null;

  intent = store.updateBookingPaymentIntent(intent.order_id, {
    status: nextStatus,
    transactionId: midtransPayload.transaction_id || intent.transaction_id,
    qrUrl,
    rawResponse: midtransPayload,
  });

  if ((nextStatus === 'settlement' || nextStatus === 'capture') && intent) {
    let booking = store.getBooking(intent.booking_id);
    if (
      booking &&
      (booking.status === 'pending_payment' ||
        booking.status === 'awaiting_confirmation')
    ) {
      booking = store.markBookingPaid(booking.id);
      try {
        const mailResult = await sendBookingPaidQrEmail(mailer, booking);
        if (mailResult && mailResult.ok) {
          store.updateBooking(booking.id, { qrEmailSentAt: Date.now() });
        }
      } catch (err) {
        console.warn('[luckey-mail] booking qr:', err.message);
      }
    }
  }

  return intent;
}

module.exports = {
  buildCustomerRouter,
  applyBookingMidtransStatus,
  serializeBookingIntent,
  toLockUnixSeconds,
};
