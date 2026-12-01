'use strict';

const crypto = require('node:crypto');
const axios = require('axios');

/**
 * Tuya Cloud OpenAPI client.
 *
 * Implements:
 *   - HMAC-SHA256 request signing (per Tuya "Sign Requests for Cloud Authorization")
 *   - In-memory access-token cache with auto-refresh
 *   - Generic request() helper
 *
 * Signing rules (summary):
 *   stringToSign = METHOD + "\n" + SHA256(body) + "\n" + optionalSignedHeaders + "\n" + URL
 *   For /v1.0/token...   : str = clientId + t + nonce + stringToSign
 *   For business calls   : str = clientId + accessToken + t + nonce + stringToSign
 *   sign = HMAC_SHA256(str, secret).hex.toUpperCase()
 */

const EMPTY_BODY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

class TuyaClient {
  constructor({ baseUrl, clientId, clientSecret } = {}) {
    // Tolerate missing credentials so the server can boot even before the
    // operator has filled them in via the Pengaturan UI. Requests will
    // fail with a friendly error until `applyCredentials` is called.
    this.baseUrl = (baseUrl || '').replace(/\/+$/, '');
    this.clientId = clientId || '';
    this.clientSecret = clientSecret || '';

    this._token = null;
    this._tokenExpiresAt = 0;
    this._tokenPromise = null;

    this.http = axios.create({
      baseURL: this.baseUrl || undefined,
      timeout: 15000,
    });
  }

  /** True when baseUrl + clientId + clientSecret are all set. */
  isConfigured() {
    return !!(this.baseUrl && this.clientId && this.clientSecret);
  }

  /**
   * Swap credentials at runtime (used by the Pengaturan UI). Invalidates
   * the cached access token so the next request re-authenticates with
   * the new client_id / secret.
   */
  applyCredentials({ baseUrl, clientId, clientSecret } = {}) {
    if (baseUrl !== undefined) this.baseUrl = (baseUrl || '').replace(/\/+$/, '');
    if (clientId !== undefined) this.clientId = clientId || '';
    if (clientSecret !== undefined) this.clientSecret = clientSecret || '';
    // Rebuild the axios instance so the new baseURL takes effect.
    this.http = axios.create({
      baseURL: this.baseUrl || undefined,
      timeout: 15000,
    });
    this._token = null;
    this._tokenExpiresAt = 0;
    this._tokenPromise = null;
  }

  // -------- low-level helpers --------

  _sha256Hex(input) {
    return crypto.createHash('sha256').update(input).digest('hex');
  }

  _hmacSha256Hex(message, secret) {
    return crypto
      .createHmac('sha256', secret)
      .update(message)
      .digest('hex')
      .toUpperCase();
  }

  _buildUrl(path, query) {
    if (!query || Object.keys(query).length === 0) return path;
    const sortedKeys = Object.keys(query).sort();
    const qs = sortedKeys
      .map((k) => `${k}=${query[k]}`) // Tuya does NOT urlencode in signature
      .join('&');
    return `${path}?${qs}`;
  }

  _buildStringToSign({ method, urlWithQuery, bodyString }) {
    const contentSha256 = bodyString
      ? this._sha256Hex(bodyString)
      : EMPTY_BODY_SHA256;
    // No optional signed headers for our usage → blank line.
    return `${method}\n${contentSha256}\n\n${urlWithQuery}`;
  }

  _buildHeaders({ method, urlWithQuery, bodyString, withToken }) {
    const t = Date.now().toString();
    const nonce = crypto.randomUUID();
    const stringToSign = this._buildStringToSign({
      method,
      urlWithQuery,
      bodyString,
    });

    let strToSign;
    const headers = {
      client_id: this.clientId,
      sign_method: 'HMAC-SHA256',
      t,
      nonce,
      'Content-Type': 'application/json',
    };

    if (withToken) {
      const token = this._token;
      if (!token) {
        throw new Error('Access token not initialized');
      }
      strToSign = `${this.clientId}${token}${t}${nonce}${stringToSign}`;
      headers.access_token = token;
    } else {
      strToSign = `${this.clientId}${t}${nonce}${stringToSign}`;
    }

    headers.sign = this._hmacSha256Hex(strToSign, this.clientSecret);
    return headers;
  }

  // -------- token management --------

  async _fetchToken() {
    const path = '/v1.0/token';
    const query = { grant_type: 1 };
    const urlWithQuery = this._buildUrl(path, query);

    const headers = this._buildHeaders({
      method: 'GET',
      urlWithQuery,
      bodyString: '',
      withToken: false,
    });

    const { data } = await this.http.get(urlWithQuery, { headers });
    if (!data || data.success !== true) {
      throw new Error(
        `Tuya token request failed: ${JSON.stringify(data)}`
      );
    }

    const { access_token, expire_time } = data.result;
    this._token = access_token;
    // refresh 60 s before real expiry for safety
    this._tokenExpiresAt = Date.now() + (expire_time - 60) * 1000;
    return access_token;
  }

  async getAccessToken() {
    if (!this.isConfigured()) {
      const err = new Error(
        'Kredensial Tuya belum di-set. Buka menu Pengaturan dan isi base URL, Client ID, dan Client Secret.'
      );
      err.status = 412; // Precondition Failed
      throw err;
    }
    if (this._token && Date.now() < this._tokenExpiresAt) {
      return this._token;
    }
    if (!this._tokenPromise) {
      this._tokenPromise = this._fetchToken().finally(() => {
        this._tokenPromise = null;
      });
    }
    return this._tokenPromise;
  }

  // -------- public request helper --------

  /**
   * Make an authenticated business API call.
   *
   * @param {object} opts
   * @param {'GET'|'POST'|'PUT'|'DELETE'} opts.method
   * @param {string} opts.path     e.g. '/v1.0/devices/abc/door-lock/...'
   * @param {object} [opts.query]  query parameters
   * @param {object} [opts.body]   JSON body
   */
  async request({ method, path, query, body }) {
    await this.getAccessToken();

    const upperMethod = method.toUpperCase();
    const urlWithQuery = this._buildUrl(path, query);
    const bodyString =
      body !== undefined && body !== null ? JSON.stringify(body) : '';

    const headers = this._buildHeaders({
      method: upperMethod,
      urlWithQuery,
      bodyString,
      withToken: true,
    });

    try {
      const { data } = await this.http.request({
        method: upperMethod,
        url: urlWithQuery,
        headers,
        data: bodyString || undefined,
      });

      if (data && data.success === false) {
        const err = new Error(
          `Tuya API error ${data.code}: ${data.msg || 'unknown'}`
        );
        err.tuya = data;
        throw err;
      }
      return data;
    } catch (e) {
      if (e.response && e.response.data) {
        const t = e.response.data;
        const err = new Error(
          `Tuya API HTTP ${e.response.status} — ${t.code || ''} ${t.msg || ''}`
        );
        err.tuya = t;
        throw err;
      }
      throw e;
    }
  }
}

module.exports = { TuyaClient };
