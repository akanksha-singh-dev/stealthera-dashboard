/**
 * @file api-and-schemas.test.js
 * @description Tests for StealthEraApiClient (AWS + Hybrid Simulation) and finalized SBAR / Baseline JSON schemas.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StealthEraApiClient, ApiError } from '../src/data/api.js';
import {
  API_SCHEMA_VERSION,
  validateBaselineRequest,
  validateSbarRequest
} from '../src/core/api-schemas.js';

test('API Schemas — validates Baseline and SBAR request payloads', () => {
  assert.equal(validateBaselineRequest(null).valid, false);
  assert.equal(validateBaselineRequest({ patientId: 'P1', signalKey: 'RESTING_HR', readings: [{ timestamp: '2026-11-01T08:00:00Z', value: 68 }] }).valid, true);

  assert.equal(validateSbarRequest({ patient: {} }).valid, false);
  assert.equal(validateSbarRequest({ patient: { id: 'P1' }, telemetryData: { RESTING_HR: [] } }).valid, true);
});

test('StealthEraApiClient — pulls from AWS endpoints when baseUrl is configured', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, auth: opts.headers.Authorization });
    if (url.endsWith('/api/v1/health')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    }
    if (url.includes('/api/v1/patients?')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ patients: [{ id: 'AWS-PT-01', nickname: 'Amina' }] }) };
    }
    if (url.includes('/telemetry?')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ records: [{ timestamp: '2026-11-28T06:00:00Z', signals: { RESTING_HR: 72 } }] })
      };
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ message: 'Not found' }) };
  };

  const client = new StealthEraApiClient({
    baseUrl: 'https://api.stealthera.aws.example.com/prod',
    authToken: 'test-token-123',
    mode: 'aws',
    fetchImpl: mockFetch
  });

  const health = await client.checkHealth();
  assert.equal(health.ok, true);
  assert.equal(health.mode, 'aws');

  const roster = await client.fetchPatients();
  assert.equal(roster.source, 'aws');
  assert.equal(roster.patients[0].id, 'AWS-PT-01');

  const tel = await client.fetchPatientTelemetry('AWS-PT-01', { windowDays: 14 });
  assert.equal(tel.source, 'aws');
  assert.equal(tel.records.length, 1);
  assert.equal(calls[0].auth, 'Bearer test-token-123');

  await assert.rejects(() => client.ingestLiveTick('AWS-PT-01', { timestamp: '2026-11-28T06:00:00Z' }), ApiError);
});

test('StealthEraApiClient — evaluates Baseline and SBAR JSON schemas in simulation mode', async () => {
  const client = new StealthEraApiClient({ mode: 'local' });

  const readings = Array.from({ length: 14 }, (_, i) => ({
    timestamp: `2026-11-${String(i + 1).padStart(2, '0')}T08:00:00Z`,
    value: i < 11 ? 64 + (i % 2) : 92
  }));

  const baselineRes = await client.evaluateBaseline({
    patientId: 'P-SIM-01',
    signalKey: 'RESTING_HR',
    unit: 'bpm',
    readings
  });

  assert.equal(baselineRes.schemaVersion, API_SCHEMA_VERSION);
  assert.equal(baselineRes.patientId, 'P-SIM-01');
  assert.equal(baselineRes.signalKey, 'RESTING_HR');
  assert.equal(baselineRes.version, 1);
  assert.equal(baselineRes.emaRole, 'TREND_SMOOTHING_ONLY');
  assert.ok(baselineRes.normalRange.median > 0);
  assert.ok(baselineRes.sufficiency.status === 'provisional' || baselineRes.sufficiency.status === 'established');

  const sbarRes = await client.generateSbarReport({
    patient: { id: 'P-SIM-01', name: 'Test Patient', postOpDay: 14, medications: ['Metoprolol'] },
    telemetryData: {
      RESTING_HR: readings,
      TEMPERATURE: readings.map((r, idx) => ({ timestamp: r.timestamp, value: idx < 11 ? 36.6 : 38.4 }))
    }
  });

  assert.equal(sbarRes.schemaVersion, API_SCHEMA_VERSION);
  assert.equal(sbarRes.patient.id, 'P-SIM-01');
  assert.ok(sbarRes.sbar.situation);
  assert.ok(sbarRes.sbar.background);
  assert.ok(sbarRes.sbar.assessment);
  assert.ok(sbarRes.sbar.recommendation);
  assert.ok(sbarRes.riskAssessment.compositeRiskScore >= 0);
});

