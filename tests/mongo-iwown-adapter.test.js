/**
 * @file mongo-iwown-adapter.test.js
 * @description Tests for MongoDB (iwown_health) -> StealthEra canonical telemetry mapping.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  mapMongoSampleToTelemetryRecord,
  mapMongoSamplesBatch,
  mapMongoSleepResult,
  mapMongoSafetyEvents
} from '../src/data/mongo-iwown-adapter.js';

test('mongo-iwown-adapter — maps share_health_samples_all fields and derives step deltas & latency', () => {
  const docs = [
    {
      device_id: '860132065690232',
      ts: '2026-12-01T08:00:00Z',
      received_at: '2026-12-01T08:00:15Z',
      heart_rate_bpm: 72,
      hrv_rmssd_ms: 42,
      spo2_percent: 98,
      skin_temperature_c: 36.4,
      bp_systolic_mmhg: 122,
      bp_diastolic_mmhg: 78,
      daily_steps: 1000,
      charging: false,
      battery_percent: 88,
      hrv_sdnn_ms: 51
    },
    {
      device_id: '860132065690232',
      ts: '2026-12-01T08:01:00Z',
      received_at: '2026-12-01T08:01:10Z',
      heart_rate_bpm: 75,
      spo2_percent: null, // missingness preserved
      skin_temperature_c: 36.5,
      daily_steps: 1045,
      charging: false
    }
  ];

  const { records, telemetryData } = mapMongoSamplesBatch(docs, {
    deviceToParticipantMap: { '860132065690232': 'PT-IWOWN-01' }
  });

  assert.equal(records.length, 2);
  assert.equal(records[0].patientId, 'PT-IWOWN-01');
  assert.equal(records[0].signals.RESTING_HR, 72);
  assert.equal(records[0].signals.SPO2, 98);
  assert.equal(records[0].signals.SYSTOLIC_BP, 122);
  assert.equal(records[0].quality.data_latency_seconds, 15);
  assert.equal(records[0].quality.temperatureSource, 'skin_temperature_c');
  assert.equal(records[0].extras.hrv_sdnn_ms, 51);

  // Second record derives 45 steps/min delta and preserves missing SPO2 (not 0)
  assert.equal(records[1].signals.STEPS, 45);
  assert.equal(records[1].signals.SPO2, undefined);
  assert.equal(telemetryData.RESTING_HR.length, 2);
});

test('mongo-iwown-adapter — preserves sleep-level respiratory scope and separates safety events', () => {
  const sleep = mapMongoSleepResult({
    sleep_start: '2026-12-01T22:30:00Z',
    sleep_end: '2026-12-02T06:15:00Z',
    sleep_score: 84,
    respiratory_avg: 15.4
  });
  assert.equal(sleep.respiratoryAvgBpm, 15.4);
  assert.equal(sleep.respiratoryScope, 'SLEEP_LEVEL_ONLY');

  const events = mapMongoSafetyEvents({
    alarms: [{ device_id: '860132065690232', alarm_type: 'FALL', ts: '2026-12-02T09:00:00Z', acknowledged: false }],
    sosCalls: [{ device_id: '860132065690232', ts: '2026-12-02T10:00:00Z', acknowledged: true }]
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].eventType, 'FALL');
  assert.equal(events[1].eventType, 'MANUAL_SOS');
});

