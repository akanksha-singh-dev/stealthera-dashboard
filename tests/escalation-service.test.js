/**
 * @file escalation-service.test.js
 * @description Tests for Alert Escalation, SMS/Webhook Dispatch, GPS Safe-Zone Verification,
 * ML Feedback Labeling, and Unified /intelligence Platform API.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { EscalationService } from '../src/core/escalation-service.js';
import { createBackendStore, handleApiRequest } from '../backend/router.js';

test('EscalationService verifies GPS Safe Zone and records SMS dry-run + ML feedback labels', async () => {
  const svc = new EscalationService();
  const safeZone = { lat: 28.6139, lng: 77.2090, radiusMetres: 200 };

  // Inside safe zone
  const inside = svc.verifyGpsSafeZone({ lat: 28.6142, lng: 77.2092 }, safeZone);
  assert.equal(inside.status, 'INSIDE_SAFE_ZONE');
  assert.equal(inside.inSafeZone, true);

  // Outside safe zone (~1.1 km away)
  const alert = await svc.triggerAlert({
    patientId: '860132061418273',
    title: 'High RHR Deviation',
    message: 'Resting HR 118 bpm',
    priority: 'HIGH',
    phone: '+919876543210',
    gps: { lat: 28.6240, lng: 77.2090 },
    safeZone,
    featuresSnapshot: { rhrZ: 3.1, tempZ: 0.4 }
  });

  assert.equal(alert.status, 'ESCALATED_OUTSIDE_SAFE_ZONE');
  assert.equal(alert.smsResult.mode, 'AUDIT_DRY_RUN');

  // Patient responds I_AM_GOOD -> mlLabel = 0 (false alarm / benign)
  const resp = svc.recordResponse({
    patientId: '860132061418273',
    alertId: alert.alertId,
    responseType: 'I_AM_GOOD'
  });
  assert.equal(resp.alertStatus, 'RESOLVED_PATIENT_OK');
  assert.equal(resp.labeledEntry.mlLabel, 0);

  // Nurse confirms another alert -> mlLabel = 1
  const resp2 = svc.recordResponse({
    patientId: '860132061418273',
    responseType: 'NURSE_ACK',
    featuresSnapshot: { rhrZ: 3.4, tempZ: 2.1 }
  });
  assert.equal(resp2.labeledEntry.mlLabel, 1);
  assert.equal(svc.getFeedbackDataset('860132061418273').length, 2);
});

test('Backend router serves unified /intelligence and alert escalation/feedback endpoints', async () => {
  const store = createBackendStore();

  const intelRes = await handleApiRequest({
    method: 'GET',
    path: '/api/v1/patients/EHS-PT-9041/intelligence'
  }, store);
  assert.equal(intelRes.statusCode, 200);
  const intelBody = JSON.parse(intelRes.body);
  assert.equal(intelBody.patientId, 'EHS-PT-9041');
  assert.ok(intelBody.overview);
  assert.ok(intelBody.recovery);
  assert.ok(intelBody.mlAnomaly);

  const escRes = await handleApiRequest({
    method: 'POST',
    path: '/api/v1/patients/EHS-PT-9041/alerts/escalate',
    body: { title: 'Test Alert', message: 'Check patient', priority: 'MEDIUM' }
  }, store);
  assert.equal(escRes.statusCode, 200);
  const escBody = JSON.parse(escRes.body);
  assert.ok(escBody.alert.alertId);

  const respRes = await handleApiRequest({
    method: 'POST',
    path: '/api/v1/patients/EHS-PT-9041/alerts/respond',
    body: { alertId: escBody.alert.alertId, responseType: 'DIFFERENT_USER' }
  }, store);
  assert.equal(respRes.statusCode, 200);
  assert.equal(JSON.parse(respRes.body).alertStatus, 'EXCLUDED_DIFFERENT_USER');

  const fbRes = await handleApiRequest({
    method: 'GET',
    path: '/api/v1/patients/EHS-PT-9041/alerts/feedback'
  }, store);
  assert.equal(fbRes.statusCode, 200);
  assert.equal(JSON.parse(fbRes.body).count, 1);
});

