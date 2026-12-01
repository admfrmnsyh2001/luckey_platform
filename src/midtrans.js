'use strict';

const crypto = require('node:crypto');
const axios = require('axios');

/**
 * Thin Midtrans Core API client (QRIS charge + notification verify).
 *
 * Auth: HTTP Basic with Server Key as username and empty password.
 * Env: sandbox → api.sandbox.midtrans.com, production → api.midtrans.com
 */
class MidtransClient {
  constructor({
    serverKey = '',
    clientKey = '',
    merchantId = '',
    isProduction = false,
  } = {}) {
    this.serverKey = serverKey || '';
    this.clientKey = clientKey || '';
    this.merchantId = merchantId || '';
    this.isProduction = MidtransClient.parseBool(isProduction);
  }

  static parseBool(raw) {
    if (raw === true || raw === 1) return true;
    if (raw === false || raw === 0 || raw == null || raw === '') return false;
    const s = String(raw).trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'production' || s === 'yes';
  }

  applyCredentials({
    serverKey,
    clientKey,
    merchantId,
    isProduction,
    server_key,
    client_key,
    merchant_id,
    is_production,
  } = {}) {
    if (serverKey != null || server_key != null) {
      this.serverKey = String(serverKey ?? server_key ?? '');
    }
    if (clientKey != null || client_key != null) {
      this.clientKey = String(clientKey ?? client_key ?? '');
    }
    if (merchantId != null || merchant_id != null) {
      this.merchantId = String(merchantId ?? merchant_id ?? '');
    }
    if (isProduction != null || is_production != null) {
      this.isProduction = MidtransClient.parseBool(isProduction ?? is_production);
    }
  }

  isConfigured() {
    return !!(this.serverKey && String(this.serverKey).trim());
  }

  get baseUrl() {
    return this.isProduction
      ? 'https://api.midtrans.com'
      : 'https://api.sandbox.midtrans.com';
  }

  _authHeader() {
    const token = Buffer.from(`${this.serverKey}:`).toString('base64');
    return `Basic ${token}`;
  }

  async _request(method, path, body) {
    if (!this.isConfigured()) {
      const e = new Error(
        'Midtrans belum dikonfigurasi. Isi Server Key di Pengaturan atau .env.'
      );
      e.status = 503;
      throw e;
    }
    try {
      const res = await axios({
        method,
        url: `${this.baseUrl}${path}`,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: this._authHeader(),
        },
        data: body,
        timeout: 30000,
        validateStatus: () => true,
      });
      const data = res.data || {};
      const code = Number(data.status_code || res.status);
      if (code >= 400) {
        const e = new Error(
          data.status_message ||
            data.error_messages?.join?.(', ') ||
            `Midtrans HTTP ${res.status}`
        );
        e.status = code === 401 ? 401 : 502;
        e.midtrans = data;
        throw e;
      }
      return data;
    } catch (err) {
      if (err.midtrans) throw err;
      const e = new Error(`Gagal hubungi Midtrans: ${err.message}`);
      e.status = 502;
      throw e;
    }
  }

  /**
   * Create a QRIS charge. Returns Midtrans response including actions[].url
   * for the QR image.
   */
  async chargeQris({
    orderId,
    amount,
    itemName,
    customer,
    acquirer = 'gopay',
  }) {
    const gross = Math.round(Number(amount));
    if (!orderId || !Number.isFinite(gross) || gross < 1) {
      const e = new Error('orderId dan amount (> 0) wajib untuk charge QRIS');
      e.status = 400;
      throw e;
    }
    const payload = {
      payment_type: 'qris',
      transaction_details: {
        order_id: String(orderId),
        gross_amount: gross,
      },
      item_details: [
        {
          id: 'billing',
          price: gross,
          quantity: 1,
          name: String(itemName || 'Tagihan sewa').slice(0, 50),
        },
      ],
      qris: { acquirer: acquirer || 'gopay' },
    };
    if (customer) {
      payload.customer_details = {};
      if (customer.first_name || customer.name) {
        payload.customer_details.first_name = String(
          customer.first_name || customer.name
        ).slice(0, 50);
      }
      if (customer.phone) {
        payload.customer_details.phone = String(customer.phone).slice(0, 20);
      }
      if (customer.email) {
        payload.customer_details.email = String(customer.email).slice(0, 50);
      }
    }
    return this._request('POST', '/v2/charge', payload);
  }

  async getStatus(orderId) {
    return this._request('GET', `/v2/${encodeURIComponent(orderId)}/status`);
  }

  async cancelTransaction(orderId) {
    return this._request('POST', `/v2/${encodeURIComponent(orderId)}/cancel`);
  }

  /**
   * Verify HTTP notification signature_key:
   * SHA512(order_id + status_code + gross_amount + server_key)
   */
  verifyNotificationSignature(notification) {
    if (!notification || !this.serverKey) return false;
    const orderId = String(notification.order_id || '');
    const statusCode = String(notification.status_code || '');
    const grossAmount = String(notification.gross_amount || '');
    const signature = String(notification.signature_key || '');
    if (!orderId || !statusCode || !grossAmount || !signature) return false;
    const expected = crypto
      .createHash('sha512')
      .update(orderId + statusCode + grossAmount + this.serverKey)
      .digest('hex');
    try {
      const a = Buffer.from(expected, 'utf8');
      const b = Buffer.from(signature, 'utf8');
      if (a.length !== b.length) return false;
      return crypto.timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  /** Extract QR image URL from charge/status actions array.
   * Prefer classic generate-qr-code (api.*.midtrans.com) — works reliably
   * as a hotlinked <img src>. v2 (ASPI border) can be used as fallback.
   */
  static extractQrUrl(response) {
    const actions = response?.actions;
    if (!Array.isArray(actions)) return null;
    const preferred =
      actions.find((a) => a.name === 'generate-qr-code') ||
      actions.find((a) => a.name === 'generate-qr-code-v2');
    return preferred?.url || null;
  }

  /**
   * Probe credentials: GET status for a non-existent order.
   * 401 → bad key; anything else (404/etc) → key accepted by Midtrans.
   */
  async testConnection() {
    if (!this.isConfigured()) {
      return {
        ok: false,
        error: 'Server Key belum diisi.',
      };
    }
    try {
      const res = await axios({
        method: 'GET',
        url: `${this.baseUrl}/v2/luckey-credential-probe/status`,
        headers: {
          Accept: 'application/json',
          Authorization: this._authHeader(),
        },
        timeout: 15000,
        validateStatus: () => true,
      });
      if (res.status === 401 || Number(res.data?.status_code) === 401) {
        return {
          ok: false,
          error: 'Server Key ditolak Midtrans (401). Cek key & environment (sandbox/production).',
        };
      }
      return {
        ok: true,
        info: `Midtrans merespons (${this.isProduction ? 'production' : 'sandbox'} · ${this.baseUrl}).`,
      };
    } catch (err) {
      return { ok: false, error: `Gagal hubungi Midtrans: ${err.message}` };
    }
  }
}

module.exports = { MidtransClient };
