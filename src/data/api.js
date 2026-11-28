/**
 * @file api.js
 * @description StealthEra API Service Layer — decouples the clinical dashboard from
 * static CSV imports by fetching patient rosters, longitudinal telemetry, baselines,
 * SBAR reports, and safety events from AWS API endpoints (with optional hybrid simulation fallback).
 */

import { LongitudinalHealthIntelligenceLayer } from '../core/health-intelligence-layer.js';
import {
  formatBaselineApiResponse,
  formatSbarApiResponse,
  validateBaselineRequest,
  validateSbarRequest
} from '../core/api-schemas.js';

export class ApiError extends Error {
  constructor(message, { status = 500, endpoint = '', details = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.endpoint = endpoint;
    this.details = details;
  }
}

const STORAGE_KEYS = {
  BASE_URL: 'stealthera_aws_api_url',
  AUTH_TOKEN: 'stealthera_aws_auth_token',
  MODE: 'stealthera_api_mode'
};

function readEnv(key) {
  try {
    if (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env[key]) {
      return import.meta.env[key];
    }
  } catch (_) { /* ignore */ }
  try {
    if (typeof process !== 'undefined' && process.env && process.env[key]) {
      return process.env[key];
    }
  } catch (_) { /* ignore */ }
  return '';
}

function readStorage(key) {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(key) || '';
    }
  } catch (_) { /* ignore */ }
  return '';
}

function writeStorage(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    }
  } catch (_) { /* ignore */ }
}

export class StealthEraApiClient {
  /**
   * @param {Object} [options]
   * @param {string} [options.baseUrl] - AWS API Gateway / Backend URL
   * @param {string} [options.authToken] - Optional Bearer token
   * @param {number} [options.timeoutMs=10000]
   * @param {'aws'|'hybrid'|'local'} [options.mode='hybrid']
   * @param {Function} [options.fetchImpl] - Custom fetch implementation for testing
   * @param {Function} [options.fallbackDataProvider] - Optional lazy fallback provider when in hybrid/local mode
   */
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl ?? readEnv('VITE_AWS_API_BASE_URL') ?? readStorage(STORAGE_KEYS.BASE_URL) ?? '').replace(/\/+$/, '');
    this.authToken = options.authToken ?? readStorage(STORAGE_KEYS.AUTH_TOKEN) ?? '';
    this.timeoutMs = options.timeoutMs || 10000;
    this.mode = options.mode || readStorage(STORAGE_KEYS.MODE) || (this.baseUrl ? 'aws' : 'hybrid');
    this.fetchImpl = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    this.fallbackDataProvider = options.fallbackDataProvider || null;
    this.intelligenceLayer = new LongitudinalHealthIntelligenceLayer();
    this.lastSyncStatus = {
      connected: Boolean(this.baseUrl),
      mode: this.mode,
      lastEndpoint: null,
      lastLatencyMs: null,
      lastError: null,
      lastSyncedAt: null
    };
  }

  configure({ baseUrl, authToken, mode } = {}) {
    if (baseUrl !== undefined) {
      this.baseUrl = String(baseUrl).trim().replace(/\/+$/, '');
      writeStorage(STORAGE_KEYS.BASE_URL, this.baseUrl);
    }
    if (authToken !== undefined) {
      this.authToken = String(authToken).trim();
      writeStorage(STORAGE_KEYS.AUTH_TOKEN, this.authToken);
    }
    if (mode !== undefined) {
      this.mode = mode;
      writeStorage(STORAGE_KEYS.MODE, this.mode);
    }
    this.lastSyncStatus.mode = this.mode;
    this.lastSyncStatus.connected = Boolean(this.baseUrl);
  }

  setFallbackDataProvider(providerFn) {
    this.fallbackDataProvider = providerFn;
  }

  getStatus() {
    return { ...this.lastSyncStatus, baseUrl: this.baseUrl };
  }

  async _request(endpoint, { method = 'GET', body = null, headers = {} } = {}) {
    if (!this.baseUrl) {
      throw new ApiError('AWS API base URL is not configured.', { status: 0, endpoint });
    }
    if (!this.fetchImpl) {
      throw new ApiError('Fetch API is not available in this runtime.', { status: 0, endpoint });
    }

    const url = `${this.baseUrl}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const startedAt = Date.now();

    try {
      const reqHeaders = {
        'Content-Type': 'application/json',
        ...(this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {}),
        ...headers
      };

      const response = await this.fetchImpl(url, {
        method,
        headers: reqHeaders,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });

      const latencyMs = Date.now() - startedAt;
      let data = null;
      const text = await response.text();
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { raw: text };
        }
      }

      if (!response.ok) {
        const err = new ApiError(
          data?.message || `API request failed with HTTP ${response.status}`,
          { status: response.status, endpoint, details: data }
        );
        this.lastSyncStatus = {
          ...this.lastSyncStatus,
          connected: false,
          lastEndpoint: endpoint,
          lastLatencyMs: latencyMs,
          lastError: err.message
        };
        throw err;
      }

      this.lastSyncStatus = {
        ...this.lastSyncStatus,
        connected: true,
        lastEndpoint: endpoint,
        lastLatencyMs: latencyMs,
        lastError: null,
        lastSyncedAt: new Date().toISOString()
      };
      return data;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const msg = err?.name === 'AbortError'
        ? `Request timed out after ${this.timeoutMs}ms`
        : (err?.message || 'Network request failed');
      this.lastSyncStatus = {
        ...this.lastSyncStatus,
        connected: false,
        lastEndpoint: endpoint,
        lastError: msg
      };
      throw new ApiError(msg, { status: 0, endpoint });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Checks live AWS backend health.
   */
  async checkHealth() {
    if (!this.baseUrl) {
      return { ok: false, mode: 'simulated', message: 'No AWS base URL configured; running local API simulation.' };
    }
    const res = await this._request('/api/v1/health');
    return { ok: true, mode: 'aws', ...res };
  }

  /**
   * Fetches patient/watch roster from AWS API (or fallback provider in hybrid mode).
   */
  async fetchPatients({ cohort = 'all' } = {}) {
    if (this.baseUrl && this.mode !== 'local') {
      try {
        const res = await this._request(`/api/v1/patients?cohort=${encodeURIComponent(cohort)}`);
        return { source: 'aws', patients: res.patients || res.items || res || [] };
      } catch (err) {
        if (this.mode === 'aws' || !this.fallbackDataProvider) throw err;
      }
    }

    const fallback = this.fallbackDataProvider ? await this.fallbackDataProvider('patients', { cohort }) : [];
    return { source: 'simulated', patients: fallback };
  }

  /**
   * Fetches longitudinal telemetry records for a patient from AWS API (or fallback provider).
   */
  async fetchPatientTelemetry(patientId, { windowDays = 14, from = '', to = '' } = {}) {
    if (this.baseUrl && this.mode !== 'local') {
      try {
        const qs = new URLSearchParams({ windowDays: String(windowDays) });
        if (from) qs.set('from', from);
        if (to) qs.set('to', to);
        const res = await this._request(`/api/v1/patients/${encodeURIComponent(patientId)}/telemetry?${qs.toString()}`);
        return {
          source: 'aws',
          patientId,
          records: res.records || [],
          signals: res.signals || {},
          safetyEvents: res.safetyEvents || []
        };
      } catch (err) {
        if (this.mode === 'aws' || !this.fallbackDataProvider) throw err;
      }
    }

    const fallback = this.fallbackDataProvider
      ? await this.fallbackDataProvider('telemetry', { patientId, windowDays, from, to })
      : { records: [], signals: {}, safetyEvents: [] };
    return { source: 'simulated', patientId, ...fallback };
  }

  /**
   * Evaluates a patient's personal baseline via AWS API or local BaselineEngine using the finalized schema.
   */
  async evaluateBaseline(payload) {
    const validation = validateBaselineRequest(payload);
    if (!validation.valid) {
      throw new ApiError(`Invalid baseline request: ${validation.errors.join(' ')}`, { status: 400, endpoint: '/baseline/evaluate' });
    }

    if (this.baseUrl && this.mode !== 'local') {
      try {
        return await this._request(`/api/v1/patients/${encodeURIComponent(payload.patientId)}/baseline/evaluate`, {
          method: 'POST',
          body: payload
        });
      } catch (err) {
        if (this.mode === 'aws') throw err;
      }
    }

    const profile = this.intelligenceLayer.baselineEngine.buildMetricBaselineProfile(payload.readings, {
      signalName: payload.signalKey,
      unit: payload.unit,
      measurementMethod: payload.measurementMethod,
      calibrated: payload.calibrated
    });
    const lifecycle = payload.context?.lifecycleParams
      ? this.intelligenceLayer.baselineEngine.evaluateLifecycleState(payload.context.lifecycleParams)
      : null;
    return formatBaselineApiResponse(payload.patientId, profile, lifecycle);
  }

  /**
   * Generates a structured SBAR & Clinical Intelligence report via AWS API or local intelligence layer.
   */
  async generateSbarReport(payload) {
    const validation = validateSbarRequest(payload);
    if (!validation.valid) {
      throw new ApiError(`Invalid SBAR request: ${validation.errors.join(' ')}`, { status: 400, endpoint: '/sbar/generate' });
    }

    if (this.baseUrl && this.mode !== 'local') {
      try {
        return await this._request(`/api/v1/patients/${encodeURIComponent(payload.patient.id)}/sbar/generate`, {
          method: 'POST',
          body: payload
        });
      } catch (err) {
        if (this.mode === 'aws') throw err;
      }
    }

    const analysis = this.intelligenceLayer.analyzePatient(payload);
    return formatSbarApiResponse(analysis, { sourceMode: this.baseUrl ? 'AWS_FALLBACK_SIMULATED' : 'LOCAL_API_SIMULATED' });
  }

  /**
   * Pushes a live telemetry tick to AWS ingestion endpoint (used in Live AWS Simulation mode).
   */
  async ingestLiveTick(patientId, tickPacket) {
    if (this.baseUrl && this.mode !== 'local') {
      try {
        return await this._request(`/api/v1/patients/${encodeURIComponent(patientId)}/telemetry/ingest`, {
          method: 'POST',
          body: tickPacket
        });
      } catch (err) {
        if (this.mode === 'aws') throw err;
      }
    }
    return {
      accepted: true,
      mode: 'simulated',
      patientId,
      ingestedAtUtc: new Date().toISOString(),
      packet: tickPacket
    };
  }
}

export const apiClient = new StealthEraApiClient();

