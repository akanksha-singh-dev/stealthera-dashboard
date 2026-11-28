/**
 * @file aws-backend-endpoints.test.js
 * @description End-to-end tests for all 6 AWS Lambda / API Gateway endpoints in backend/lambda.js.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handler } from '../backend/lambda.js';
import { API_SCHEMA_VERSION } from '../src/core/api-schemas.js';

test('AWS Lambda Handler — handles CORS preflight and all 6 API v1 endpoints', async () => {
  // 0. OPTIONS CORS preflight
  const corsRes = await handler({
    requestContext: { http: { method: 'OPTIONS' } },
    rawPath: '/api/v1/health'
  });
  assert.equal(corsRes.statusCode, 204);
  assert.equal(corsRes.headers['Access-Control-Allow-Origin'], '*');

  // 1. GET /api/v1/health
  const healthRes = await handler({
    requestContext: { http: { method: 'GET' } },
    rawPath: '/api/v1/health'
  });
  assert.equal(healthRes.statusCode, 200);
  const healthBody = JSON.parse(healthRes.body);
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.version, API_SCHEMA_VERSION);

  // 2. GET /api/v1/patients (with API Gateway stage prefix /prod)
  const patientsRes = await handler({
    requestContext: { http: { method: 'GET' }, stage: 'prod' },
    rawPath: '/prod/api/v1/patients'
  });
  assert.equal(patientsRes.statusCode, 200);
  const patientsBody = JSON.parse(patientsRes.body);
  assert.ok(patientsBody.patients.length >= 4);

  // 3. GET /api/v1/patients/EHS-PT-9041/telemetry
  const telRes = await handler({
    requestContext: { http: { method: 'GET' } },
    rawPath: '/api/v1/patients/EHS-PT-9041/telemetry'
  });
  assert.equal(telRes.statusCode, 200);
  const telBody = JSON.parse(telRes.body);
  assert.equal(telBody.patientId, 'EHS-PT-9041');
  assert.ok(telBody.records.length > 0);

  // 4. POST /api/v1/patients/EHS-PT-9041/baseline/evaluate
  const readings = Array.from({ length: 12 }, (_, i) => ({
    timestamp: `2026-11-${String(i + 1).padStart(2, '0')}T08:00:00Z`,
    value: 66 + (i % 3)
  }));
  const baseRes = await handler({
    requestContext: { http: { method: 'POST' } },
    rawPath: '/api/v1/patients/EHS-PT-9041/baseline/evaluate',
    body: JSON.stringify({ signalKey: 'RESTING_HR', unit: 'bpm', readings })
  });
  assert.equal(baseRes.statusCode, 200);
  const baseBody = JSON.parse(baseRes.body);
  assert.equal(baseBody.schemaVersion, API_SCHEMA_VERSION);
  assert.equal(baseBody.patientId, 'EHS-PT-9041');
  assert.ok(baseBody.normalRange.median > 0);

  // 5. POST /api/v1/patients/EHS-PT-9041/sbar/generate
  const sbarRes = await handler({
    requestContext: { http: { method: 'POST' } },
    rawPath: '/api/v1/patients/EHS-PT-9041/sbar/generate',
    body: JSON.stringify({
      patient: { id: 'EHS-PT-9041', name: 'Fatima Al-Mansouri', postOpDay: 14 },
      telemetryData: {
        RESTING_HR: [...readings, { timestamp: '2026-11-15T08:00:00Z', value: 102 }],
        TEMPERATURE: readings.map(r => ({ timestamp: r.timestamp, value: 36.6 }))
      }
    })
  });
  assert.equal(sbarRes.statusCode, 200);
  const sbarBody = JSON.parse(sbarRes.body);
  assert.equal(sbarBody.sourceMode, 'AWS_LIVE');
  assert.ok(sbarBody.sbar.situation);
  assert.ok(sbarBody.sbar.recommendation);

  // 6. POST /api/v1/patients/AWS-NEW-01/telemetry/ingest -> persists into telemetry store
  const ingestRes = await handler({
    requestContext: { http: { method: 'POST' } },
    rawPath: '/api/v1/patients/AWS-NEW-01/telemetry/ingest',
    body: JSON.stringify({
      timestamp: '2026-11-28T10:00:00Z',
      signals: { RESTING_HR: 78, TEMPERATURE: 36.7, SPO2: 98 }
    })
  });
  assert.equal(ingestRes.statusCode, 200);
  const ingestBody = JSON.parse(ingestRes.body);
  assert.equal(ingestBody.accepted, true);
  assert.equal(ingestBody.mode, 'aws');

  const newTelRes = await handler({
    requestContext: { http: { method: 'GET' } },
    rawPath: '/api/v1/patients/AWS-NEW-01/telemetry'
  });
  assert.equal(JSON.parse(newTelRes.body).records.length, 1);
});

