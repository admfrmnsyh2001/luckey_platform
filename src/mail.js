'use strict';

/**
 * Lightweight mailer for Luckey booking notifications.
 * If SMTP is not configured, logs the message and still resolves
 * so booking UX can show QR on-screen without blocking.
 *
 * Credentials can be hot-reloaded via applyCredentials() (Pengaturan UI).
 */

let nodemailer = null;
try {
  nodemailer = require('nodemailer');
} catch {
  nodemailer = null;
}

function createMailer(initial = {}) {
  let host = '';
  let port = 587;
  let user = '';
  let pass = '';
  let from = 'noreply@luckey.local';
  let publicBaseUrl = '';
  let transporter = null;

  function rebuild() {
    const configured = !!(nodemailer && host && from);
    transporter = null;
    if (!configured) return;
    transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: user ? { user, pass } : undefined,
    });
  }

  function applyFromEnv(env = {}) {
    applyCredentials({
      host: env.SMTP_HOST || '',
      port: env.SMTP_PORT || 587,
      user: env.SMTP_USER || '',
      pass: env.SMTP_PASS || '',
      from: env.MAIL_FROM || env.SMTP_USER || 'noreply@luckey.local',
      publicBaseUrl: env.PUBLIC_BASE_URL || env.APP_URL || '',
    });
  }

  function applyCredentials(creds = {}) {
    if (creds.host != null || creds.SMTP_HOST != null) {
      host = String(creds.host ?? creds.SMTP_HOST ?? '').trim();
    }
    if (creds.port != null || creds.SMTP_PORT != null) {
      const n = Number(creds.port ?? creds.SMTP_PORT);
      port = Number.isFinite(n) && n > 0 ? n : 587;
    }
    if (creds.user != null || creds.SMTP_USER != null) {
      user = String(creds.user ?? creds.SMTP_USER ?? '').trim();
    }
    if (creds.pass != null || creds.SMTP_PASS != null) {
      pass = String(creds.pass ?? creds.SMTP_PASS ?? '');
    }
    if (creds.from != null || creds.MAIL_FROM != null) {
      from = String(creds.from ?? creds.MAIL_FROM ?? '').trim() || 'noreply@luckey.local';
    }
    if (creds.publicBaseUrl != null || creds.public_base_url != null) {
      publicBaseUrl = String(
        creds.publicBaseUrl ?? creds.public_base_url ?? ''
      ).trim().replace(/\/$/, '');
    }
    rebuild();
  }

  // Boot from env-shaped object or plain SMTP_* map.
  if (initial && (initial.SMTP_HOST != null || initial.host != null)) {
    if (initial.SMTP_HOST != null || initial.MAIL_FROM != null) {
      applyFromEnv(initial);
    } else {
      applyCredentials(initial);
    }
  } else {
    applyFromEnv(process.env);
  }

  async function send({ to, subject, text, html, attachments }) {
    const payload = { from, to, subject, text, html, attachments };
    if (!transporter) {
      console.log('[mail:dev]', {
        to,
        subject,
        text: text && String(text).slice(0, 400),
      });
      // mocked: true → caller verifikasi harus treat as gagal kirim nyata
      return { ok: true, mocked: true, error: 'SMTP belum dikonfigurasi' };
    }
    try {
      const info = await transporter.sendMail(payload);
      console.log('[mail] sent', {
        to,
        subject,
        messageId: info && info.messageId,
      });
      return { ok: true, mocked: false, messageId: info && info.messageId };
    } catch (e) {
      console.error('[mail] send failed', { to, subject, error: e.message });
      return { ok: false, mocked: false, error: e.message || 'Gagal kirim email' };
    }
  }

  async function sendBookingQr({ to, guestName, propertyName, booking, qrPngBuffer }) {
    const checkIn = formatDay(booking.check_in_at);
    const checkOut = formatDay(booking.check_out_at);
    const place = propertyName || 'Luckey';
    const subject = `Konfirmasi booking ${place} #${booking.id}`;
    const text =
      `Halo ${guestName || ''},\n\n` +
      `Pembayaran booking #${booking.id} di ${place} berhasil.\n` +
      `Check-in: ${checkIn}\nCheck-out: ${checkOut}\n` +
      `Tunjukkan QR di attachment / di akun Luckey Anda saat tiba di reception.\n` +
      `Nomor kamar dan PIN dikirim setelah check-in.\n`;
    let qrImgHtml = '';
    const attachments = [];
    if (qrPngBuffer) {
      attachments.push({
        filename: `booking-${booking.id}-qr.png`,
        content: qrPngBuffer,
        contentType: 'image/png',
        cid: `booking-qr-${booking.id}@luckey`,
      });
      qrImgHtml =
        `<p style="text-align:center;margin:24px 0">` +
        `<img src="cid:booking-qr-${booking.id}@luckey" alt="QR Check-in" width="240" height="240" style="border:1px solid #e5e7eb;border-radius:12px;padding:12px;background:#fff"/>` +
        `</p>` +
        `<p style="text-align:center;color:#64748b;font-size:13px">Tunjukkan QR ini ke resepsionis saat check-in.</p>`;
    }
    const html =
      `<p>Halo <strong>${escapeHtml(guestName || '')}</strong>,</p>` +
      `<p>Pembayaran booking <strong>#${booking.id}</strong> di <strong>${escapeHtml(place)}</strong> berhasil.</p>` +
      `<ul><li>Check-in: ${escapeHtml(checkIn)}</li><li>Check-out: ${escapeHtml(checkOut)}</li></ul>` +
      qrImgHtml +
      `<p>Nomor kamar &amp; PIN dikirim setelah check-in di reception.</p>`;
    return send({ to, subject, text, html, attachments });
  }

  async function sendRoomPin({ to, guestName, propertyName, booking, roomNumber, pin }) {
    const place = propertyName || 'Luckey';
    const subject = `PIN akses ${place} — Kamar ${roomNumber}`;
    const text =
      `Halo ${guestName || ''},\n\n` +
      `PIN akses kamar di ${place}:\n` +
      `Kamar: ${roomNumber}\nPIN: ${pin}\n` +
      `Berlaku hingga ${formatDay(booking.check_out_at)}.\n` +
      `PIN ini sudah aktif di smartlock.\n`;
    const html =
      `<p>Halo <strong>${escapeHtml(guestName || '')}</strong>,</p>` +
      `<p>PIN akses kamar di <strong>${escapeHtml(place)}</strong>:</p>` +
      `<p>Kamar: <strong>${escapeHtml(String(roomNumber))}</strong><br/>` +
      `PIN: <strong>${escapeHtml(String(pin))}</strong></p>` +
      `<p>Berlaku hingga ${escapeHtml(formatDay(booking.check_out_at))}.</p>` +
      `<p style="color:#64748b;font-size:13px">PIN ini sudah aktif di smartlock.</p>`;
    return send({ to, subject, text, html });
  }

  async function sendRoomMove({
    to,
    guestName,
    propertyName,
    booking,
    previousRoomNumber,
    roomNumber,
    pin,
  }) {
    const place = propertyName || 'M-STAY';
    const subject = `Pindah kamar ${place} — ${roomNumber}`;
    const until = formatDay(booking.check_out_at);
    const fromRoom = previousRoomNumber ? ` dari kamar ${previousRoomNumber}` : '';
    const text =
      `Halo ${guestName || ''},\n\n` +
      `Kamar Anda di ${place} dipindahkan${fromRoom} ke kamar ${roomNumber}.\n` +
      `PIN baru: ${pin}\n` +
      `PIN kamar lama tidak berlaku.\n` +
      `Berlaku hingga ${until}.\n`;
    const html =
      `<p>Halo <strong>${escapeHtml(guestName || '')}</strong>,</p>` +
      `<p>Kamar Anda di <strong>${escapeHtml(place)}</strong> dipindahkan` +
      `${previousRoomNumber ? ` dari kamar <strong>${escapeHtml(String(previousRoomNumber))}</strong>` : ''}` +
      ` ke kamar <strong>${escapeHtml(String(roomNumber))}</strong>.</p>` +
      `<p>PIN baru: <strong>${escapeHtml(String(pin))}</strong></p>` +
      `<p>Berlaku hingga ${escapeHtml(until)}.</p>` +
      `<p style="color:#64748b;font-size:13px">PIN kamar lama tidak berlaku.</p>`;
    return send({ to, subject, text, html });
  }

  async function sendEmailVerification({ to, guestName, verifyUrl, brand = 'luckey' }) {
    const isMstay = brand === 'mstay';
    const subject = isMstay ? 'VERIFIKASI EMAIL AKUN MSTAY' : 'Verifikasi email akun Luckey';
    const thanks = isMstay
      ? 'Terimakasih sudah mendaftar di MSTAY.'
      : 'Terima kasih sudah daftar di Luckey.';
    const text =
      `Halo ${guestName || ''},\n\n` +
      `${thanks}\n` +
      `Klik link berikut untuk verifikasi email Anda (berlaku 24 jam):\n` +
      `${verifyUrl}\n\n` +
      `Jika Anda tidak mendaftar, abaikan email ini.\n`;
    const html =
      `<p>Halo <strong>${escapeHtml(guestName || '')}</strong>,</p>` +
      `<p>${escapeHtml(thanks)} Klik tombol di bawah untuk verifikasi email (berlaku 24 jam).</p>` +
      `<p><a href="${escapeHtml(verifyUrl)}" style="display:inline-block;padding:12px 18px;background:#1d4ed8;color:#fff;text-decoration:none;border-radius:8px;font-weight:700">Verifikasi email</a></p>` +
      `<p style="color:#64748b;font-size:13px">Atau salin link ini:<br/><a href="${escapeHtml(verifyUrl)}">${escapeHtml(verifyUrl)}</a></p>` +
      `<p style="color:#94a3b8;font-size:12px">Jika Anda tidak mendaftar, abaikan email ini.</p>`;
    return send({ to, subject, text, html });
  }

  async function testConnection() {
    if (!nodemailer) {
      return { ok: false, error: 'Paket nodemailer tidak tersedia di server.' };
    }
    if (!host || !from) {
      return {
        ok: false,
        error: 'SMTP Host dan Mail From wajib diisi sebelum test.',
      };
    }
    if (!transporter) rebuild();
    if (!transporter) {
      return { ok: false, error: 'Gagal membuat SMTP transporter.' };
    }
    try {
      await transporter.verify();
      return {
        ok: true,
        info: `SMTP OK · ${host}:${port} · from ${from}`,
      };
    } catch (e) {
      return { ok: false, error: e.message || 'Gagal koneksi SMTP' };
    }
  }

  return {
    isConfigured: () => !!(nodemailer && host && from),
    applyCredentials,
    applyFromEnv,
    getPublicBaseUrl: () => publicBaseUrl || '',
    testConnection,
    send,
    sendBookingQr,
    sendRoomPin,
    sendRoomMove,
    sendEmailVerification,
  };
}

function formatDay(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().slice(0, 10);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

module.exports = { createMailer };
