/**
 * @file router.js
 * @description Framework-agnostic REST router implementing all 6 StealthEra AWS Backend endpoints
 * matching docs/API_JSON_SCHEMA.md (2026-11-v1). Shared by AWS Lambda (API Gateway) and ECS/Node server.
 */

import { LongitudinalHealthIntelligenceLayer } from '../src/core/health-intelligence-layer.js';
import { StreamingBaselineEngine } from '../src/core/streaming-baseline.js';
import {
  BaselinePersistenceStore,
  BaselineReconfigurationScheduler,
  EVIDENCE_BACKED_RULES,
  buildDailyRollups
} from '../src/core/baseline-scheduler.js';
import { MultiSignalAnomalyDetector } from '../src/core/ml-anomaly-detector.js';
import { EscalationService } from '../src/core/escalation-service.js';
import { computePatientViewIntelligence } from '../src/core/patient-view-intelligence.js';
import { calculateWhoopStyleRecovery } from '../src/core/caregiver-intelligence.js';
import {
  API_SCHEMA_VERSION,
  validateBaselineRequest,
  validateSbarRequest,
  formatBaselineApiResponse,
  formatSbarApiResponse
} from '../src/core/api-schemas.js';
import { BLANK_TEST_FLEET } from '../src/data/dr-prasun-adapter.js';
import { buildInitialTelemetryRegistry } from '../src/data/all-patients-telemetry.js';

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization'
};

export function createBackendStore(options = {}) {
  const registry = buildInitialTelemetryRegistry();
  const streamingEngines = new Map();
  const safetyEventsByPatient = new Map();
  const patients = [...BLANK_TEST_FLEET];

  const baselineStore = new BaselinePersistenceStore({
    mongoStore: options.mongoStore || null
  });

  return {
    patients,
    registry,
    streamingEngines,
    safetyEventsByPatient,
    mongoStore: options.mongoStore || null,
    intelligenceLayer: new LongitudinalHealthIntelligenceLayer(),
    baselineScheduler: new BaselineReconfigurationScheduler({ store: baselineStore }),
    escalationService: new EscalationService()
  };
}

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify(body)
  };
}

function getOrCreateStreamer(store, patientId) {
  if (!store.streamingEngines.has(patientId)) {
    store.streamingEngines.set(patientId, new StreamingBaselineEngine());
  }
  return store.streamingEngines.get(patientId);
}

/**
 * Handles an incoming HTTP request across all 6 StealthEra API v1 endpoints.
 * @param {Object} req
 * @param {string} req.method
 * @param {string} req.path
 * @param {Object} [req.query]
 * @param {Object} [req.headers]
 * @param {Object|string|null} [req.body]
 * @param {Object} [store]
 * @returns {Promise<{ statusCode: number, headers: Object, body: string }>}
 */
export async function handleApiRequest(req, store = createBackendStore()) {
  const method = (req.method || 'GET').toUpperCase();
  const path = (req.path || '/').replace(/\/+$/, '') || '/';
  const query = req.query || {};
  const headers = req.headers || {};

  if (method === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  // Optional Bearer token enforcement when STEALTHERA_API_TOKEN is configured
  const requiredToken = process.env.STEALTHERA_API_TOKEN || '';
  if (requiredToken && path !== '/api/v1/health') {
    const authHeader = headers.authorization || headers.Authorization || '';
    if (authHeader !== `Bearer ${requiredToken}`) {
      return jsonResponse(401, { error: 'UNAUTHORIZED', message: 'Valid Bearer token required.' });
    }
  }

  let parsedBody = req.body;
  if (typeof parsedBody === 'string' && parsedBody.trim()) {
    try {
      parsedBody = JSON.parse(parsedBody);
    } catch {
      return jsonResponse(400, { error: 'INVALID_JSON', message: 'Request body must be valid JSON.' });
    }
  }

  // 0. GET / (root info endpoint for browser/load-balancer checks)
  if (method === 'GET' && path === '/') {
    return jsonResponse(200, {
      ok: true,
      service: 'stealthera-clinical-api',
      version: API_SCHEMA_VERSION,
      message: 'StealthEra Clinical API is running. Open the dashboard via Vite (npm run dev) and connect it to this base URL.',
      endpoints: [
        'GET /api/v1/health',
        'GET /api/v1/patients',
        'GET /api/v1/patients/{patientId}/telemetry',
        'POST /api/v1/patients/{patientId}/baseline/evaluate',
        'POST /api/v1/patients/{patientId}/sbar/generate',
        'POST /api/v1/patients/{patientId}/telemetry/ingest'
      ]
    });
  }

  // 1. GET /api/v1/health
  if (method === 'GET' && path === '/api/v1/health') {
    return jsonResponse(200, {
      ok: true,
      service: 'stealthera-clinical-api',
      version: API_SCHEMA_VERSION,
      storage: store.mongoStore ? 'mongodb+fallback' : 'memory',
      timestampUtc: new Date().toISOString()
    });
  }

  // 2. GET /api/v1/patients
  if (method === 'GET' && path === '/api/v1/patients') {
    if (store.mongoStore) {
      try {
        const mongoPatients = await store.mongoStore.listPatientsFromMongo();
        if (mongoPatients.length > 0) {
          return jsonResponse(200, {
            schemaVersion: API_SCHEMA_VERSION,
            source: 'mongodb',
            count: mongoPatients.length,
            patients: mongoPatients
          });
        }
      } catch (err) {
        store.mongoStore.lastError = err.message;
      }
    }

    const cohort = (query.cohort || 'all').toLowerCase();
    const filtered = cohort === 'all'
      ? store.patients
      : store.patients.filter(p => (p.category || '').toLowerCase().includes(cohort));
    return jsonResponse(200, {
      schemaVersion: API_SCHEMA_VERSION,
      source: 'memory',
      ...(store.mongoStore?.lastError ? { mongoNotice: store.mongoStore.lastError } : {}),
      count: filtered.length,
      patients: filtered
    });
  }

  // Match /api/v1/patients/:patientId/...
  const patientMatch = path.match(/^\/api\/v1\/patients\/([^/]+)\/(telemetry|intelligence|baseline\/evaluate|baseline\/reconfigure|baseline\/history|anomaly\/evaluate|alerts\/escalate|alerts\/respond|alerts\/feedback|sbar\/generate|telemetry\/ingest)$/);
  if (!patientMatch) {
    return jsonResponse(404, { error: 'NOT_FOUND', message: `Route not found: ${method} ${path}` });
  }

  const patientId = decodeURIComponent(patientMatch[1]);
  const action = patientMatch[2];

  // 3. GET /api/v1/patients/:patientId/telemetry
  if (method === 'GET' && action === 'telemetry') {
    if (store.mongoStore) {
      try {
        const mongoRecords = await store.mongoStore.getPatientTelemetryFromMongo(patientId, {
          from: query.from,
          to: query.to
        });
        if (mongoRecords.length > 0) {
          return jsonResponse(200, {
            schemaVersion: API_SCHEMA_VERSION,
            source: 'mongodb',
            patientId,
            recordCount: mongoRecords.length,
            records: mongoRecords,
            safetyEvents: store.safetyEventsByPatient.get(patientId) || []
          });
        }
      } catch (err) {
        store.mongoStore.lastError = err.message;
      }
    }

    const bucket = store.registry.patients?.[patientId]
      || (patientId === 'DR001' ? store.registry.patients?.['EHS-PT-9041'] : null);
    let records = bucket?.records ? [...bucket.records] : [];

    if (query.from) {
      const fromMs = new Date(query.from).getTime();
      if (!Number.isNaN(fromMs)) records = records.filter(r => new Date(r.timestamp).getTime() >= fromMs);
    }
    if (query.to) {
      const toMs = new Date(query.to).getTime();
      if (!Number.isNaN(toMs)) records = records.filter(r => new Date(r.timestamp).getTime() <= toMs);
    }

    const safetyEvents = store.safetyEventsByPatient.get(patientId) || [];
    return jsonResponse(200, {
      schemaVersion: API_SCHEMA_VERSION,
      patientId,
      recordCount: records.length,
      records,
      safetyEvents
    });
  }

  // 4. POST /api/v1/patients/:patientId/baseline/evaluate
  if (method === 'POST' && action === 'baseline/evaluate') {
    const payload = { ...(parsedBody || {}), patientId: parsedBody?.patientId || patientId };
    const validation = validateBaselineRequest(payload);
    if (!validation.valid) {
      return jsonResponse(400, { error: 'VALIDATION_ERROR', message: validation.errors.join(' ') });
    }

    const profile = store.intelligenceLayer.baselineEngine.buildMetricBaselineProfile(payload.readings, {
      signalName: payload.signalKey,
      unit: payload.unit,
      measurementMethod: payload.measurementMethod,
      calibrated: payload.calibrated
    });
    const lifecycle = payload.context?.lifecycleParams
      ? store.intelligenceLayer.baselineEngine.evaluateLifecycleState(payload.context.lifecycleParams)
      : null;

    return jsonResponse(200, formatBaselineApiResponse(patientId, profile, lifecycle));
  }

  // 5. POST /api/v1/patients/:patientId/baseline/reconfigure
  if (method === 'POST' && action === 'baseline/reconfigure') {
    const signalKey = parsedBody?.signalKey || 'RESTING_HR';
    let records = Array.isArray(parsedBody?.records) ? parsedBody.records : null;

    if (!records && store.mongoStore?.uri) {
      try {
        records = await store.mongoStore.getPatientTelemetryFromMongo(patientId, { limit: 15000 });
      } catch (_) { /* fall back to local registry */ }
    }
    if (!records) {
      records = store.registry.patients[patientId]?.records || [];
    }

    const result = await store.baselineScheduler.reconfigurePatientSignal({
      patientId,
      signalKey,
      records,
      force: Boolean(parsedBody?.force),
      expectedCadenceMinutes: parsedBody?.expectedCadenceMinutes || null,
      context: parsedBody?.context || {}
    });

    return jsonResponse(200, {
      apiVersion: API_SCHEMA_VERSION,
      ...result
    });
  }

  // 6. GET /api/v1/patients/:patientId/baseline/history
  if (method === 'GET' && action === 'baseline/history') {
    const signalKey = req.query?.signalKey || 'RESTING_HR';
    const history = store.baselineScheduler.store.getHistory(patientId, signalKey);
    const current = store.baselineScheduler.store.get(patientId, signalKey);
    return jsonResponse(200, {
      apiVersion: API_SCHEMA_VERSION,
      patientId,
      signalKey,
      current,
      history,
      evidenceCitations: EVIDENCE_BACKED_RULES
    });
  }

  // 7. POST /api/v1/patients/:patientId/anomaly/evaluate
  if (method === 'POST' && action === 'anomaly/evaluate') {
    const observation = parsedBody?.observation || {};
    const baselines = parsedBody?.baselines || {};
    const trainingRollups = Array.isArray(parsedBody?.trainingRollups) ? parsedBody.trainingRollups : [];
    const detector = new MultiSignalAnomalyDetector();
    if (trainingRollups.length >= 3) {
      detector.fit(trainingRollups, baselines);
    }
    const evaluation = detector.evaluate(observation, baselines, parsedBody?.context || {});
    return jsonResponse(200, {
      apiVersion: API_SCHEMA_VERSION,
      patientId,
      evaluatedAtUtc: new Date().toISOString(),
      ...evaluation
    });
  }

  // 2b. GET /api/v1/patients/:patientId/intelligence (Unified Platform API)
  if (method === 'GET' && action === 'intelligence') {
    let records = null;
    if (store.mongoStore?.uri) {
      try {
        records = await store.mongoStore.getPatientTelemetryFromMongo(patientId, {
          from: query.from,
          to: query.to,
          limit: 15000
        });
      } catch (_) { /* fall back to local registry */ }
    }
    if (!records || records.length === 0) {
      const bucket = store.registry.patients?.[patientId]
        || (patientId === 'DR001' ? store.registry.patients?.['EHS-PT-9041'] : null);
      records = bucket?.records ? [...bucket.records] : [];
    }

    const rollups = buildDailyRollups(records);
    const baselineProfile = store.intelligenceLayer.baselineEngine.buildMetricBaselineProfile(
      records.map(r => ({ timestamp: r.timestamp, value: r.signals?.RESTING_HR })).filter(x => typeof x.value === 'number'),
      { signalName: 'RESTING_HR', unit: 'bpm' }
    );
    const overview = computePatientViewIntelligence({ patientId, records });
    const recovery = calculateWhoopStyleRecovery({ records });

    const latestRollup = rollups[rollups.length - 1] || {};
    const histRollups = rollups.length >= 2 ? rollups.slice(0, -1) : rollups;
    const calcMedStats = (arr, minSig) => {
      const clean = arr.filter(v => typeof v === 'number' && !Number.isNaN(v)).sort((a, b) => a - b);
      if (!clean.length) return null;
      const mid = Math.floor(clean.length / 2);
      const med = clean.length % 2 === 0 ? (clean[mid - 1] + clean[mid]) / 2 : clean[mid];
      const devs = clean.map(v => Math.abs(v - med)).sort((a, b) => a - b);
      const mMid = Math.floor(devs.length / 2);
      const mad = devs.length % 2 === 0 ? (devs[mMid - 1] + devs[mMid]) / 2 : devs[mMid];
      return { median: Number(med.toFixed(2)), robustSigma: Math.max(minSig, Number((1.4826 * mad).toFixed(2))) };
    };
    const detector = new MultiSignalAnomalyDetector();
    const baselinesMap = {
      RESTING_HR: baselineProfile.stats?.count ? baselineProfile.stats : calcMedStats(histRollups.map(d => d.restingHrMedian), 3.0),
      HRV: calcMedStats(histRollups.map(d => d.hrvMedian), 5.0),
      TEMPERATURE: calcMedStats(histRollups.map(d => d.tempMedian), 0.25),
      DAILY_STEPS: calcMedStats(histRollups.map(d => d.dailyMaxSteps), 500),
      SPO2: calcMedStats(histRollups.map(d => d.spo2Median), 1.0)
    };
    if (rollups.length >= 4) detector.fit(histRollups, baselinesMap);
    const mlAnomaly = detector.evaluate(latestRollup, baselinesMap);

    return jsonResponse(200, {
      apiVersion: API_SCHEMA_VERSION,
      patientId,
      generatedAtUtc: new Date().toISOString(),
      recordCount: records.length,
      overview,
      recovery,
      baseline: baselineProfile,
      latestDailyRollup: latestRollup,
      mlAnomaly,
      alerts: store.escalationService.getAlerts(patientId)
    });
  }

  // 7b. POST /api/v1/patients/:patientId/alerts/escalate
  if (method === 'POST' && action === 'alerts/escalate') {
    const alert = await store.escalationService.triggerAlert({
      patientId,
      title: parsedBody?.title || 'Clinical Deviation Alert',
      message: parsedBody?.message || 'Physiological deviation detected.',
      priority: parsedBody?.priority || 'HIGH',
      phone: parsedBody?.phone || null,
      gps: parsedBody?.gps || null,
      safeZone: parsedBody?.safeZone || null,
      featuresSnapshot: parsedBody?.featuresSnapshot || null
    });
    return jsonResponse(200, { apiVersion: API_SCHEMA_VERSION, alert });
  }

  // 7c. POST /api/v1/patients/:patientId/alerts/respond
  if (method === 'POST' && action === 'alerts/respond') {
    const res = store.escalationService.recordResponse({
      patientId,
      alertId: parsedBody?.alertId || null,
      responseType: parsedBody?.responseType || 'NURSE_ACK',
      gps: parsedBody?.gps || null,
      safeZone: parsedBody?.safeZone || null,
      featuresSnapshot: parsedBody?.featuresSnapshot || null,
      notes: parsedBody?.notes || ''
    });
    return jsonResponse(200, { apiVersion: API_SCHEMA_VERSION, ...res });
  }

  // 7d. GET /api/v1/patients/:patientId/alerts/feedback
  if (method === 'GET' && action === 'alerts/feedback') {
    const entries = store.escalationService.getFeedbackDataset(patientId);
    return jsonResponse(200, {
      apiVersion: API_SCHEMA_VERSION,
      patientId,
      count: entries.length,
      entries
    });
  }

  // 8. POST /api/v1/patients/:patientId/sbar/generate
  if (method === 'POST' && action === 'sbar/generate') {
    const payload = {
      ...(parsedBody || {}),
      patient: { ...(parsedBody?.patient || {}), id: parsedBody?.patient?.id || patientId }
    };
    const validation = validateSbarRequest(payload);
    if (!validation.valid) {
      return jsonResponse(400, { error: 'VALIDATION_ERROR', message: validation.errors.join(' ') });
    }

    const analysis = store.intelligenceLayer.analyzePatient(payload);
    return jsonResponse(200, formatSbarApiResponse(analysis, { sourceMode: 'AWS_LIVE' }));
  }

  // 6. POST /api/v1/patients/:patientId/telemetry/ingest
  if (method === 'POST' && action === 'telemetry/ingest') {
    if (!parsedBody || !parsedBody.signals || typeof parsedBody.signals !== 'object') {
      return jsonResponse(400, { error: 'VALIDATION_ERROR', message: 'Packet must include signals object.' });
    }

    const timestamp = parsedBody.timestamp || new Date().toISOString();
    const streamer = getOrCreateStreamer(store, patientId);
    const evaluation = streamer.ingestTick({ patientId, timestamp, signals: parsedBody.signals });

    if (!store.registry.patients[patientId]) {
      store.registry.patients[patientId] = { patientId, records: [] };
    }
    store.registry.patients[patientId].records.push({
      timestamp,
      signals: parsedBody.signals,
      quality: { wear_state: evaluation.status === 'DEVICE_OFF_BODY' ? 'not_worn' : 'worn' }
    });

    return jsonResponse(200, {
      accepted: true,
      mode: 'aws',
      patientId,
      ingestedAtUtc: new Date().toISOString(),
      evaluation
    });
  }

  return jsonResponse(405, { error: 'METHOD_NOT_ALLOWED', message: `${method} not allowed on ${path}` });
}

