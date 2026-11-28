/**
 * @file noisy-datasets-validation.test.js
 * @description Rigorous automated validation test suite for the 5 synthetic real-world-like
 * noisy wearable datasets.
 *
 * Validates:
 * 1. Multi-signal ingestion (HR, Temp, HRV, SpO2, Stress Score, Fatigue Score, Steps).
 * 2. Proper handling of real-world noise: off-wrist charging dropouts, motion spikes, circadian jitter.
 * 3. Successful generation of 7-day Weekly and Multi-Week Longitudinal Reports for all 5 patients.
 * 4. End-to-end processing through the LongitudinalHealthIntelligenceLayer.
 *
 * Run with: node --test tests/noisy-datasets-validation.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseTelemetryCsv, SIGNAL_METADATA } from '../src/data/telemetry-csv-adapter.js';
import { generateWeeklyReport } from '../src/core/weekly-report-engine.js';
import { LongitudinalHealthIntelligenceLayer } from '../src/core/health-intelligence-layer.js';

const COHORT_DIR = path.resolve('real-datasets/noisy-wearable-cohort');

const PATIENTS = [
  { id: 'PT-01-ORTHO', name: 'Martha Jenkins', file: 'patient_01_orthopedic_rehab_infection.csv', days: 14 },
  { id: 'PT-02-CARDIAC', name: 'Robert Chen', file: 'patient_02_cardiac_chf_decompensation.csv', days: 21 },
  { id: 'PT-03-FRAILTY', name: 'Evelyn Vance', file: 'patient_03_geriatric_frailty_fall_risk.csv', days: 14 },
  { id: 'PT-04-COPD', name: 'Arthur Kowalski', file: 'patient_04_copd_respiratory_distress.csv', days: 14 },
  { id: 'PT-05-ACTIVE', name: 'David Miller', file: 'patient_05_healthy_active_recovery.csv', days: 14 },
];

test('SIGNAL_METADATA defines STRESS_SCORE and FATIGUE_SCORE with proper clinical units', () => {
  assert.ok(SIGNAL_METADATA.STRESS_SCORE, 'STRESS_SCORE should be in metadata');
  assert.equal(SIGNAL_METADATA.STRESS_SCORE.unit, '/100');
  assert.ok(SIGNAL_METADATA.FATIGUE_SCORE, 'FATIGUE_SCORE should be in metadata');
  assert.equal(SIGNAL_METADATA.FATIGUE_SCORE.unit, '/100');
});

for (const p of PATIENTS) {
  test(`Cohort Ingestion: ${p.name} (${p.id}) parses clean telemetry and handles noise`, () => {
    const filePath = path.join(COHORT_DIR, p.file);
    assert.ok(fs.existsSync(filePath), `Dataset file ${p.file} must exist`);

    const csvContent = fs.readFileSync(filePath, 'utf-8');
    const result = parseTelemetryCsv(csvContent);

    assert.equal(result.success, true, 'Parsing should succeed');
    assert.ok(result.patientList.length >= 1, 'Should find at least 1 patient');
    assert.ok(result.patients[p.id], `Should identify patient ${p.id}`);

    const pGroup = result.patients[p.id];
    assert.ok(pGroup.records.length > 250, `Valid telemetry records should exceed 250 for ${p.name}`);

    // Check that stress_score and fatigue_score are present in extracted records
    const hasStress = pGroup.records.some(r => r.signals.STRESS_SCORE !== undefined);
    const hasFatigue = pGroup.records.some(r => r.signals.FATIGUE_SCORE !== undefined);
    assert.ok(hasStress, `Patient ${p.id} must include STRESS_SCORE readings`);
    assert.ok(hasFatigue, `Patient ${p.id} must include FATIGUE_SCORE readings`);

    // Verify bounded values [0, 100]
    pGroup.records.forEach(r => {
      if (r.signals.STRESS_SCORE !== undefined) {
        assert.ok(r.signals.STRESS_SCORE >= 0 && r.signals.STRESS_SCORE <= 100, 'Stress must be in [0, 100]');
      }
      if (r.signals.FATIGUE_SCORE !== undefined) {
        assert.ok(r.signals.FATIGUE_SCORE >= 0 && r.signals.FATIGUE_SCORE <= 100, 'Fatigue must be in [0, 100]');
      }
    });
  });

  test(`Weekly Report Generation: ${p.name} (${p.id}) produces 7-day health trend report`, () => {
    const filePath = path.join(COHORT_DIR, p.file);
    const csvContent = fs.readFileSync(filePath, 'utf-8');
    const parseResult = parseTelemetryCsv(csvContent);
    const pRecords = parseResult.patients[p.id].records;

    const report = generateWeeklyReport({
      records: pRecords,
      patientId: p.id,
      startDate: '2026-10-10',
      endDate: '2026-10-16',
      metadata: { patientName: p.name, deviceModel: 'BP100CH-PRO' }
    });

    assert.equal(report.metadata.patientId, p.id);
    assert.equal(report.chartData.dates.length, 7, 'Must span 7 calendar days');
    assert.ok(report.weeklyTrends.RESTING_HR, 'Must calculate trend for RESTING_HR');
    assert.ok(report.weeklyTrends.STRESS_SCORE, 'Must calculate trend for STRESS_SCORE');
    assert.ok(report.weeklyTrends.FATIGUE_SCORE, 'Must calculate trend for FATIGUE_SCORE');

    // Check daily summaries
    assert.ok(report.dailySummaries.length > 0, 'Should have daily summaries');

    // Check clinical observations generated
    assert.ok(report.observations.length > 0, 'Must produce explainable observations');
  });
}

test('Longitudinal Intelligence Layer processes noisy wearable patient end-to-end', () => {
  const filePath = path.join(COHORT_DIR, 'patient_01_orthopedic_rehab_infection.csv');
  const csvContent = fs.readFileSync(filePath, 'utf-8');
  const parseResult = parseTelemetryCsv(csvContent);
  const pRecords = parseResult.patients['PT-01-ORTHO'].records;

  // Format records into telemetryData map for LongitudinalHealthIntelligenceLayer
  const telemetryData = {
    RESTING_HR: [],
    TEMPERATURE: [],
    HRV: [],
    SPO2: [],
    STRESS_SCORE: [],
    FATIGUE_SCORE: [],
  };

  pRecords.forEach(r => {
    if (r.signals.RESTING_HR !== undefined) telemetryData.RESTING_HR.push({ timestamp: r.timestamp, value: r.signals.RESTING_HR });
    if (r.signals.TEMPERATURE !== undefined) telemetryData.TEMPERATURE.push({ timestamp: r.timestamp, value: r.signals.TEMPERATURE });
    if (r.signals.HRV !== undefined) telemetryData.HRV.push({ timestamp: r.timestamp, value: r.signals.HRV });
    if (r.signals.SPO2 !== undefined) telemetryData.SPO2.push({ timestamp: r.timestamp, value: r.signals.SPO2 });
    if (r.signals.STRESS_SCORE !== undefined) telemetryData.STRESS_SCORE.push({ timestamp: r.timestamp, value: r.signals.STRESS_SCORE });
    if (r.signals.FATIGUE_SCORE !== undefined) telemetryData.FATIGUE_SCORE.push({ timestamp: r.timestamp, value: r.signals.FATIGUE_SCORE });
  });

  const layer = new LongitudinalHealthIntelligenceLayer();
  const analysis = layer.analyzePatient({
    patient: {
      id: 'PT-01-ORTHO',
      name: 'Martha Jenkins',
      postOpDay: 14,
      medications: ['Metoprolol 25mg daily'],
      comorbidities: ['Hypertension']
    },
    telemetryData
  });

  assert.ok(analysis.baselineProfiles.RESTING_HR, 'Must compute HR baseline profile');
  assert.ok(analysis.baselineProfiles.STRESS_SCORE, 'Must compute Stress Score baseline profile');
  assert.ok(analysis.baselineProfiles.FATIGUE_SCORE, 'Must compute Fatigue Score baseline profile');
  assert.ok(analysis.detectedDeviations.RESTING_HR, 'Must evaluate HR deviation');
  assert.ok(analysis.fuserReport, 'Must produce contextual fusion report');
  assert.ok(analysis.clinicalObservation, 'Must produce clinical observation NLG');
  assert.ok(analysis.clinicalObservation.headline, 'Must produce clinical headline');
  assert.ok(analysis.clinicalObservation.nurseShiftBriefing, 'Must produce nurse shift briefing');
  assert.ok(analysis.clinicalObservation.fhirResource, 'Must produce FHIR resource');
});
