import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInitialTelemetryRegistry } from '../src/data/all-patients-telemetry.js';
import { generateWeeklyReport } from '../src/core/weekly-report-engine.js';

test('Multi-Patient Registry: contains all fleet, telecare, noisy cohort, and demo patients', () => {
  const registry = buildInitialTelemetryRegistry();
  assert.ok(registry.patientList.length >= 15, `Expected >= 15 patients, got ${registry.patientList.length}`);

  const ids = registry.patientList.map(p => p.patientId);
  // Fleet watches
  assert.ok(ids.includes('DR001'), 'Includes Dr. Prasun');
  assert.ok(ids.includes('HT002'), 'Includes Heitor');
  assert.ok(ids.includes('JS003'), 'Includes Joseph');
  assert.ok(ids.includes('GL004'), 'Includes Guilherme');

  // Telecare cohort
  assert.ok(ids.includes('EHS-PT-9041'), 'Includes Fatima');
  assert.ok(ids.includes('EHS-PT-9042'), 'Includes Omar');
  assert.ok(ids.includes('EHS-PT-9043'), 'Includes Mariam');

  // Noisy wearable cohort
  assert.ok(ids.includes('PT-01-ORTHO'), 'Includes Martha Jenkins');
  assert.ok(ids.includes('PT-02-CARDIAC'), 'Includes Robert Chen');

  // Demo scenarios
  assert.ok(ids.includes('PAT-TKA-101'), 'Includes Sarah Jenkins');
});

test('Multi-Patient Reports: every fleet patient produces valid, isolated 7-day reports', () => {
  const registry = buildInitialTelemetryRegistry();
  const fleetIds = ['DR001', 'HT002', 'JS003', 'GL004'];

  fleetIds.forEach(id => {
    const bucket = registry.patients[id];
    assert.ok(bucket, `Bucket exists for ${id}`);
    assert.ok(bucket.records.length >= 90, `Records exist for ${id}: ${bucket.records.length}`);

    const report = generateWeeklyReport({
      records: bucket.records,
      patientId: id,
      startDate: '2026-10-09',
      endDate: '2026-10-15',
    });

    assert.equal(report.metadata.patientId, id);
    assert.equal(report.metadata.patientName, bucket.patientName);
    assert.equal(report.metadata.datesRepresentedRatio, '7 of 7 days');
    assert.ok(report.dailySummaries.length > 0, `Daily summaries present for ${id}`);
    assert.ok(report.observations.length > 0, `Observations present for ${id}`);
  });
});

test('Multi-Patient Reports: telecare cohort patients generate specific isolated reports', () => {
  const registry = buildInitialTelemetryRegistry();
  const telecareIds = ['EHS-PT-9041', 'EHS-PT-9042', 'EHS-PT-9043'];

  telecareIds.forEach(id => {
    const bucket = registry.patients[id];
    assert.ok(bucket, `Bucket exists for ${id}`);

    const report = generateWeeklyReport({
      records: bucket.records,
      patientId: id,
      startDate: '2026-10-09',
      endDate: '2026-10-15',
    });

    assert.equal(report.metadata.patientId, id);
    assert.equal(report.metadata.patientName, bucket.patientName);
    assert.equal(report.metadata.datesRepresentedRatio, '7 of 7 days');
  });
});
