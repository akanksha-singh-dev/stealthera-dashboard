/**
 * @file real-noisy-data-validation.test.js
 * @description Rigorous end-to-end validation test suite evaluating StealthEra's 
 * Clinical Intelligence Engines against real-world noisy wearable telemetry.
 *
 * Validates:
 * 1. Handling of missing timestamps, missing SpO2, and missing HRV without crashing.
 * 2. Strict rejection of off-body charging ambient temps (22-24°C) and optical PPG spikes (>220 bpm).
 * 3. Accurate Weekly Report generation for Week 1 (Stable Baseline) vs Week 2 (Subacute Infection).
 * 4. Longitudinal Health Intelligence Layer multi-signal synergy score & SBAR generation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { parseTelemetryCsv } from '../src/data/telemetry-csv-adapter.js';
import { generateWeeklyReport } from '../src/core/weekly-report-engine.js';
import { LongitudinalHealthIntelligenceLayer } from '../src/core/health-intelligence-layer.js';

const CSV_PATH = path.resolve('real-datasets/real_noisy_validation_patient.csv');

test('Validation 1: Raw Telemetry Parsing & Real-World Noise Rejection', () => {
  assert.ok(fs.existsSync(CSV_PATH), 'Validation dataset CSV must exist');
  const csvContent = fs.readFileSync(CSV_PATH, 'utf-8');
  const parseResult = parseTelemetryCsv(csvContent);

  assert.equal(parseResult.success, true, 'Parser must succeed on dirty dataset');
  assert.ok(parseResult.patients['REAL-PT-909'], 'Patient REAL-PT-909 must be recognized');

  const pGroup = parseResult.patients['REAL-PT-909'];
  assert.ok(pGroup.records.length > 200, `Must accept valid telemetry rows (accepted: ${pGroup.records.length})`);

  // Verify that extreme non-physiological motion artifact (HR 238.5) was rejected
  pGroup.records.forEach(r => {
    if (r.signals.RESTING_HR !== undefined) {
      assert.ok(r.signals.RESTING_HR <= 220 && r.signals.RESTING_HR >= 30, 
        `HR must be within physiological bounds (found: ${r.signals.RESTING_HR})`);
    }
  });

  // Verify that off-wrist ambient temperature (e.g. 22-24°C during charging) was rejected
  pGroup.records.forEach(r => {
    if (r.signals.TEMPERATURE !== undefined) {
      assert.ok(r.signals.TEMPERATURE >= 30.0 && r.signals.TEMPERATURE <= 42.5,
        `Temperature must be physiological body temp (found: ${r.signals.TEMPERATURE})`);
    }
  });

  // Verify that intermittent missing SpO2 and HRV are handled gracefully
  const hasSpO2 = pGroup.records.some(r => r.signals.SPO2 !== undefined);
  const hasHrv = pGroup.records.some(r => r.signals.HRV !== undefined);
  assert.ok(hasSpO2, 'Must extract valid SpO2 when available');
  assert.ok(hasHrv, 'Must extract valid HRV when available');
});

test('Validation 2: Week 1 Weekly Report (Days 1-7: Stable Baseline with Charging Gaps)', () => {
  const csvContent = fs.readFileSync(CSV_PATH, 'utf-8');
  const parseResult = parseTelemetryCsv(csvContent);
  const records = parseResult.patients['REAL-PT-909'].records;

  const week1Report = generateWeeklyReport({
    records,
    patientId: 'REAL-PT-909',
    startDate: '2026-10-15',
    endDate: '2026-10-21',
    metadata: { patientName: 'Vikram Malhotra', deviceModel: 'BioWatch-Pro-LTE' }
  });

  assert.equal(week1Report.metadata.patientId, 'REAL-PT-909');
  assert.equal(week1Report.chartData.dates.length, 7, 'Must span 7 calendar days');

  // Verify honest data representation: Day 6 had night gaps, Day 3 had charging gap
  assert.ok(week1Report.metadata.datesRepresentedRatio, 'Must report dates represented ratio');
  assert.ok(week1Report.dailySummaries.length === 7, 'Must produce daily summaries for all 7 days');
  assert.ok(week1Report.observations.length > 0, 'Must produce explainable observations');

  // In Week 1, resting HR should be stable
  const hrTrend = week1Report.weeklyTrends.RESTING_HR;
  assert.ok(hrTrend, 'HR trend must exist');
  assert.ok(hrTrend.startValue < 75, `Week 1 baseline HR should be normal (got ${hrTrend.startValue})`);
});

test('Validation 3: Week 2 Weekly Report (Days 8-14: Subacute Physiological Infection Shift)', () => {
  const csvContent = fs.readFileSync(CSV_PATH, 'utf-8');
  const parseResult = parseTelemetryCsv(csvContent);
  const records = parseResult.patients['REAL-PT-909'].records;

  const week2Report = generateWeeklyReport({
    records,
    patientId: 'REAL-PT-909',
    startDate: '2026-10-22',
    endDate: '2026-10-28',
    metadata: { patientName: 'Vikram Malhotra', deviceModel: 'BioWatch-Pro-LTE' }
  });

  assert.equal(week2Report.chartData.dates.length, 7);

  // In Week 2, resting HR and temperature should show directional INCREASING shift
  const hrTrend = week2Report.weeklyTrends.RESTING_HR;
  const tempTrend = week2Report.weeklyTrends.TEMPERATURE;

  assert.ok(hrTrend, 'HR trend must be calculated');
  assert.ok(tempTrend, 'Temp trend must be calculated');
  assert.equal(hrTrend.direction, 'INCREASING', 'HR should exhibit an increasing trend during infection');
  assert.equal(tempTrend.direction, 'INCREASING', 'Temp should exhibit an increasing trend during infection');

  // Verify JSON and CSV export validity
  const jsonExport = week2Report.toJSON();
  const csvExport = week2Report.toCSV();
  assert.ok(jsonExport.includes('REAL-PT-909'), 'JSON export must include patient ID');
  assert.ok(csvExport.includes('REAL-PT-909'), 'CSV export must include patient ID');
});

test('Validation 4: Longitudinal Intelligence Layer Pipeline, Synergy & SBAR Synthesis', () => {
  const csvContent = fs.readFileSync(CSV_PATH, 'utf-8');
  const parseResult = parseTelemetryCsv(csvContent);
  const records = parseResult.patients['REAL-PT-909'].records;

  // Format telemetry map for intelligence layer
  const telemetryData = {
    RESTING_HR: [],
    TEMPERATURE: [],
    HRV: [],
    SPO2: [],
    DAILY_STEPS: [],
    STRESS_SCORE: [],
    FATIGUE_SCORE: []
  };

  records.forEach(r => {
    for (const [sig, val] of Object.entries(r.signals)) {
      if (telemetryData[sig] && val !== undefined) {
        telemetryData[sig].push({ timestamp: r.timestamp, value: val });
      }
    }
  });

  const intelligenceLayer = new LongitudinalHealthIntelligenceLayer();
  const result = intelligenceLayer.analyzePatient({
    patient: {
      id: 'REAL-PT-909',
      name: 'Vikram Malhotra',
      postOpDay: 14,
      condition: 'Post-Op Knee Replacement (TKA)',
      medications: ['Acetaminophen 1000mg', 'Rivaroxaban 10mg']
    },
    telemetryData
  });

  const obs = result.clinicalObservation;
  assert.ok(obs.reportId, 'Must generate report ID');
  assert.ok(obs.compositeRiskScore >= 40, `Composite risk should elevate for day 14 infection (got ${obs.compositeRiskScore})`);
  assert.ok(obs.nurseShiftBriefing, 'Must generate nurse shift briefing');
  assert.ok(obs.nurseShiftBriefing.sbarHandoff, 'Must include clinical SBAR handover');
  assert.ok(obs.nurseShiftBriefing.sbarHandoff.situation, 'SBAR situation must be populated');
  assert.ok(obs.fhirResource, 'Must generate FHIR R4 RiskAssessment');
  assert.equal(obs.fhirResource.resourceType, 'RiskAssessment');
});
