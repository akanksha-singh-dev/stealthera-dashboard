/**
 * @file baseline-scheduler.test.js
 * @description Automated tests for 2–3 day scheduled baseline reconfiguration,
 * pre-aggregated daily rollups, versioned persistence, and anti-contamination freeze.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDailyRollups,
  BaselinePersistenceStore,
  BaselineReconfigurationScheduler
} from '../src/core/baseline-scheduler.js';
import { createBackendStore, handleApiRequest } from '../backend/router.js';

function makeDayRecords(dateStr, {
  count = 120,
  hr = 76,
  hrv = 62,
  spo2 = 98,
  temp = 36.5,
  stepsPerTick = 0,
  charging = false
} = {}) {
  const recs = [];
  const baseMs = new Date(`${dateStr}T00:00:00.000Z`).getTime();
  for (let i = 0; i < count; i++) {
    const ts = new Date(baseMs + i * 10 * 60000).toISOString();
    recs.push({
      timestamp: ts,
      charging,
      signals: {
        RESTING_HR: hr + (i % 7) - 3,
        HRV: hrv + (i % 4),
        SPO2: spo2,
        TEMPERATURE: temp,
        STEPS: stepsPerTick,
        DAILY_STEPS: i * 10
      }
    });
  }
  return recs;
}

function makeMultiDaySeries(startDateStr, days, fn) {
  const all = [];
  const start = new Date(`${startDateStr}T00:00:00.000Z`);
  for (let d = 0; d < days; d++) {
    const cur = new Date(start.getTime() + d * 86400000);
    const dateStr = cur.toISOString().slice(0, 10);
    all.push(...makeDayRecords(dateStr, fn(d, dateStr)));
  }
  return all;
}

test('buildDailyRollups computes clean per-day metrics, resting vs active HR, and coverage %', () => {
  const recs = [
    ...makeDayRecords('2026-12-01', { count: 120, hr: 75, stepsPerTick: 0 }),
    ...makeDayRecords('2026-12-02', { count: 30, hr: 115, stepsPerTick: 40 })
  ];
  const rollups = buildDailyRollups(recs, { expectedCadenceMinutes: 10 });
  assert.equal(rollups.length, 2);
  assert.equal(rollups[0].isQualifiedDay, true);
  assert.ok(rollups[0].coveragePercent >= 80);
  assert.equal(rollups[0].restingHrMedian, 75);
  assert.equal(rollups[0].activeHrMedian, null);

  assert.equal(rollups[1].isQualifiedDay, false);
  assert.ok(rollups[1].coveragePercent < 60);
  assert.equal(rollups[1].activeHrMedian, 115);
  assert.equal(rollups[1].restingHrMedian, null);
});

test('BaselineReconfigurationScheduler enforces 48h cadence, versions healthy updates, and blocks sustained deterioration', async () => {
  const store = new BaselinePersistenceStore();
  const scheduler = new BaselineReconfigurationScheduler({
    reconfigIntervalHours: 48,
    store
  });

  // 1. Initial 14-day healthy baseline (~82 bpm)
  const initialRecords = makeMultiDaySeries('2026-12-01', 14, () => ({ count: 120, hr: 82 }));
  const t1 = new Date('2026-12-14T23:59:00.000Z');
  const res1 = await scheduler.reconfigurePatientSignal({
    patientId: '860132061418273',
    signalKey: 'RESTING_HR',
    records: initialRecords,
    now: t1,
    expectedCadenceMinutes: 10
  });
  assert.equal(res1.status, 'UPDATED');
  assert.equal(res1.updated, true);
  assert.equal(res1.profile.version, 1);
  assert.equal(res1.profile.normalRange.median, 82);
  assert.ok(res1.evidenceCitations.robustBaseline);

  // 2. Re-run after 24h -> SKIPPED_CADENCE (2–3 day rule)
  const tTooSoon = new Date('2026-12-15T23:59:00.000Z');
  const resTooSoon = await scheduler.reconfigurePatientSignal({
    patientId: '860132061418273',
    signalKey: 'RESTING_HR',
    records: initialRecords,
    now: tTooSoon,
    expectedCadenceMinutes: 10
  });
  assert.equal(resTooSoon.status, 'SKIPPED_CADENCE');
  assert.equal(resTooSoon.updated, false);

  // 3. Re-run after 72h with healthy improved HR (79 bpm, within normal band) -> UPDATED v2
  const improvedRecords = [
    ...makeMultiDaySeries('2026-12-04', 11, () => ({ count: 120, hr: 82 })),
    ...makeMultiDaySeries('2026-12-15', 3, () => ({ count: 120, hr: 79 }))
  ];
  const t2 = new Date('2026-12-17T23:59:00.000Z');
  const res2 = await scheduler.reconfigurePatientSignal({
    patientId: '860132061418273',
    signalKey: 'RESTING_HR',
    records: improvedRecords,
    now: t2,
    expectedCadenceMinutes: 10
  });
  assert.equal(res2.status, 'UPDATED');
  assert.equal(res2.profile.version, 2);
  assert.equal(res2.profile.previousVersions.length, 1);
  assert.equal(res2.profile.previousVersions[0].version, 1);

  // 4. Re-run after another 72h during 3 consecutive days of acute tachycardia (118 bpm) -> FROZEN
  const sickRecords = [
    ...makeMultiDaySeries('2026-12-07', 11, () => ({ count: 120, hr: 81 })),
    ...makeMultiDaySeries('2026-12-18', 3, () => ({ count: 120, hr: 118 }))
  ];
  const t3 = new Date('2026-12-20T23:59:00.000Z');
  const res3 = await scheduler.reconfigurePatientSignal({
    patientId: '860132061418273',
    signalKey: 'RESTING_HR',
    records: sickRecords,
    now: t3,
    expectedCadenceMinutes: 10
  });
  assert.equal(res3.status, 'FROZEN_ANTI_CONTAMINATION');
  assert.equal(res3.blocked, true);
  assert.equal(res3.profile.version, 2); // Prior healthy baseline preserved!
});

test('BaselineReconfigurationScheduler blocks updates when fewer than 3 qualified days exist', async () => {
  const scheduler = new BaselineReconfigurationScheduler();
  const sparseRecords = makeMultiDaySeries('2026-12-01', 2, () => ({ count: 120, hr: 78 }));
  const res = await scheduler.reconfigurePatientSignal({
    patientId: 'SPARSE_01',
    signalKey: 'RESTING_HR',
    records: sparseRecords,
    now: new Date('2026-12-03T12:00:00.000Z'),
    expectedCadenceMinutes: 10
  });
  assert.equal(res.status, 'BLOCKED_INSUFFICIENT_DAYS');
  assert.equal(res.blocked, true);
});

test('Backend router exposes POST /baseline/reconfigure and GET /baseline/history', async () => {
  const store = createBackendStore();
  const now = new Date();
  const startDate = new Date(now.getTime() - 5 * 86400000).toISOString().slice(0, 10);
  const records = makeMultiDaySeries(startDate, 5, () => ({ count: 120, hr: 79 }));

  const postRes = await handleApiRequest({
    method: 'POST',
    path: '/api/v1/patients/TEST_8273/baseline/reconfigure',
    body: { signalKey: 'RESTING_HR', records, expectedCadenceMinutes: 10 }
  }, store);

  assert.equal(postRes.statusCode, 200);
  const postBody = JSON.parse(postRes.body);
  assert.equal(postBody.status, 'UPDATED');
  assert.equal(postBody.profile.version, 1);

  const histRes = await handleApiRequest({
    method: 'GET',
    path: '/api/v1/patients/TEST_8273/baseline/history',
    query: { signalKey: 'RESTING_HR' }
  }, store);
  assert.equal(histRes.statusCode, 200);
  const histBody = JSON.parse(histRes.body);
  assert.equal(histBody.history.length, 1);
  assert.equal(histBody.history[0].isCurrent, true);
});
