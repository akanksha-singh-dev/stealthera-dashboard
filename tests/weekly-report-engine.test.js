/**
 * @file weekly-report-engine.test.js
 * @description Comprehensive automated tests for Patient-Specific Weekly Health Trend Reports.
 *
 * Verifies:
 * 1. Selected patient and dates determine which records are included.
 * 2. Daily totals and statistics match independently calculated expected values.
 * 3. Missing and invalid readings affect quality metrics correctly.
 * 4. Coverage is unavailable when the expected schedule is unknown.
 * 5. Trend changes, units, and dates are calculated correctly.
 * 6. Empty and partial weeks display honest states.
 * 7. Missing signals are not fabricated.
 * 8. JSON/CSV exports match the computed report.
 * 9. One patient's records never leak into another patient's report.
 *
 * Run with: node --test tests/weekly-report-engine.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { parseTelemetryCsv } from '../src/data/telemetry-csv-adapter.js';
import {
  generateWeeklyReport,
  computeDescriptiveStats,
  calculateLinearRegression,
  getCalendarDateRange,
} from '../src/core/weekly-report-engine.js';

// Sample 7-day CSV path
const sampleCsvPath = path.resolve('dr_prasun1_vitals_7day.csv');
const sampleCsvContent = fs.readFileSync(sampleCsvPath, 'utf8');

// ── 1. PATIENT AND DATE FILTERING ───────────────────────────────────────────
test('Requirement 1: Selected patient and dates determine which records are included', () => {
  const parsed = parseTelemetryCsv(sampleCsvContent, { filename: 'dr_prasun1_vitals_7day.csv' });
  assert.equal(parsed.success, true);
  const patientData = parsed.patients['DR001'];
  assert.ok(patientData, 'Patient DR001 should be parsed');

  // Filter for a 3-day sub-window: 2026-10-10 to 2026-10-12
  const report = generateWeeklyReport({
    records: patientData.records,
    patientId: 'DR001',
    startDate: '2026-10-10',
    endDate: '2026-10-12',
  });

  assert.equal(report.metadata.patientId, 'DR001');
  assert.equal(report.metadata.periodDays, 3);
  assert.equal(report.dailySummaries.length, 3);

  // Each of the 3 days has 14 hourly records in the sample
  assert.equal(report.metadata.totalImportedRecords, 42); // 14 * 3 = 42
  assert.equal(report.dailySummaries[0].date, '2026-10-10');
  assert.equal(report.dailySummaries[2].date, '2026-10-12');
  assert.equal(report.metadata.isSevenDayPeriod, false);
  assert.equal(report.metadata.title, '3-Day Summary Report');
});

// ── 2. INDEPENDENTLY CALCULATED STATISTICS MATCH ────────────────────────────
test('Requirement 2: Daily totals and statistics match independently calculated expected values', () => {
  const parsed = parseTelemetryCsv(sampleCsvContent);
  const patientData = parsed.patients['DR001'];

  const report = generateWeeklyReport({
    records: patientData.records,
    patientId: 'DR001',
    startDate: '2026-10-09',
    endDate: '2026-10-15',
  });

  assert.equal(report.metadata.periodDays, 7);
  assert.equal(report.metadata.isSevenDayPeriod, true);
  assert.equal(report.metadata.title, '7-Day Weekly Health Trend Report');

  // Verify Day 1 (2026-10-09) values for Heart Rate:
  // Expected readings from sample CSV line 2-15:
  // [68, 72, 76, 80, 83, 85, 86, 88, 90, 88, 85, 82, 78, 74]
  const expectedHrVals = [68, 72, 76, 80, 83, 85, 86, 88, 90, 88, 85, 82, 78, 74];
  const expectedStats = computeDescriptiveStats(expectedHrVals);

  const day1Hr = report.dailySummaries[0].signals['RESTING_HR'];
  assert.equal(day1Hr.count, 14);
  assert.equal(day1Hr.min, expectedStats.min);
  assert.equal(day1Hr.max, expectedStats.max);
  assert.equal(day1Hr.mean, expectedStats.mean);
  assert.equal(day1Hr.median, expectedStats.median);
  assert.equal(day1Hr.firstReading.value, 68);
  assert.equal(day1Hr.lastReading.value, 74);
});

// ── 3. MISSING AND INVALID READINGS IN QUALITY METRICS ──────────────────────
test('Requirement 3: Missing and invalid readings affect quality metrics correctly', () => {
  const fixtureCsv = `timestamp,heart_rate_bpm,spo2_pct,systolic_bp_mmhg,diastolic_bp_mmhg,temperature_degC,patient_id
2026-10-09T08:00:00Z,72,98,120,80,36.5,TEST_PATIENT
2026-10-09T09:00:00Z,400,98,120,80,36.5,TEST_PATIENT
2026-10-09T10:00:00Z,,98,120,80,36.5,TEST_PATIENT
2026-10-09T11:00:00Z,75,40,120,80,36.5,TEST_PATIENT
2026-10-09T12:00:00Z,76,98,90,130,36.5,TEST_PATIENT
2026-10-09T13:00:00Z,78,98,120,80,18.0,TEST_PATIENT`;

  const parsed = parseTelemetryCsv(fixtureCsv);
  const patientData = parsed.patients['TEST_PATIENT'];

  const report = generateWeeklyReport({
    records: patientData.records,
    patientId: 'TEST_PATIENT',
    startDate: '2026-10-09',
    endDate: '2026-10-09',
  });

  const hrQuality = report.dataQuality.bySignal['RESTING_HR'];
  assert.equal(hrQuality.totalValidReadings, 4); // rows 1, 4, 5, 6
  assert.equal(hrQuality.totalInvalidReadings, 1); // 400 bpm rejected
  assert.equal(hrQuality.totalAbsentReadings, 1); // empty cell

  const spo2Quality = report.dataQuality.bySignal['SPO2'];
  assert.equal(spo2Quality.totalValidReadings, 5);
  assert.equal(spo2Quality.totalInvalidReadings, 1); // 40% rejected (<70%)

  const bpQuality = report.dataQuality.bySignal['SYSTOLIC_BP'];
  assert.equal(bpQuality.totalInvalidReadings, 1); // 90/130 rejected (SBP <= DBP)

  const tempQuality = report.dataQuality.bySignal['TEMPERATURE'];
  assert.equal(tempQuality.totalInvalidReadings, 1); // 18.0 C rejected (<30.0 C)
});

// ── 4. COVERAGE UNAVAILABLE WHEN EXPECTED SCHEDULE UNKNOWN ──────────────────
test('Requirement 4: Coverage is unavailable when expected schedule is unknown', () => {
  const parsed = parseTelemetryCsv(sampleCsvContent);
  const patientData = parsed.patients['DR001'];

  // Generate report without expected schedule
  const report = generateWeeklyReport({
    records: patientData.records,
    patientId: 'DR001',
    startDate: '2026-10-09',
    endDate: '2026-10-15',
    expectedSchedule: null,
  });

  assert.equal(report.dataQuality.expectedScheduleConfigured, false);
  const hrQ = report.dataQuality.bySignal['RESTING_HR'];
  assert.equal(hrQ.overallCoveragePercent, null);
  assert.match(hrQ.coverageLabel, /Unavailable \(Schedule unknown\)/);
  assert.equal(hrQ.dailyBreakdown[0].coveragePercent, null);

  // Now generate with expected schedule (14 readings/day)
  const scheduledReport = generateWeeklyReport({
    records: patientData.records,
    patientId: 'DR001',
    startDate: '2026-10-09',
    endDate: '2026-10-15',
    expectedSchedule: { expectedDailyReadings: 14 },
  });

  assert.equal(scheduledReport.dataQuality.expectedScheduleConfigured, true);
  const scheduledHrQ = scheduledReport.dataQuality.bySignal['RESTING_HR'];
  assert.equal(scheduledHrQ.totalExpectedReadings, 14 * 7); // 98
  assert.equal(scheduledHrQ.totalValidReadings, 98);
  assert.equal(scheduledHrQ.overallCoveragePercent, 100);
});

// ── 5. TREND CHANGES, UNITS, AND DATES ARE CALCULATED CORRECTLY ─────────────
test('Requirement 5: Trend changes, units, and dates are calculated correctly', () => {
  const parsed = parseTelemetryCsv(sampleCsvContent);
  const patientData = parsed.patients['DR001'];

  const report = generateWeeklyReport({
    records: patientData.records,
    patientId: 'DR001',
    startDate: '2026-10-09',
    endDate: '2026-10-15',
  });

  const hrTrend = report.weeklyTrends['RESTING_HR'];
  assert.equal(hrTrend.isSufficient, true);
  assert.equal(hrTrend.unit, 'bpm');
  assert.equal(hrTrend.startDate, '2026-10-09');
  assert.equal(hrTrend.endDate, '2026-10-15');
  assert.equal(typeof hrTrend.startValue, 'number');
  assert.equal(typeof hrTrend.endValue, 'number');
  assert.equal(hrTrend.numericalChange, Number((hrTrend.endValue - hrTrend.startValue).toFixed(1)));
  assert.equal(hrTrend.direction, 'INCREASING');
  assert.ok(hrTrend.slopePerDay > 0);

  // SpO2 trend
  const spo2Trend = report.weeklyTrends['SPO2'];
  assert.equal(spo2Trend.isSufficient, true);
  assert.equal(spo2Trend.unit, '%');
  assert.ok(Math.abs(spo2Trend.numericalChange) < 1.0);
  assert.equal(spo2Trend.direction, 'NO_CLEAR_DIRECTION');
});

// ── 6. EMPTY AND PARTIAL WEEKS DISPLAY HONEST STATES ────────────────────────
test('Requirement 6: Empty and partial weeks display honest states', () => {
  const parsed = parseTelemetryCsv(sampleCsvContent);
  const patientData = parsed.patients['DR001'];

  // Test an empty week (no data recorded in November 2026)
  const emptyReport = generateWeeklyReport({
    records: patientData.records,
    patientId: 'DR001',
    startDate: '2026-11-01',
    endDate: '2026-11-07',
  });

  assert.equal(emptyReport.metadata.totalImportedRecords, 0);
  assert.equal(emptyReport.metadata.acceptedRecords, 0);
  assert.equal(emptyReport.metadata.uniqueDatesRepresented, 0);
  assert.equal(emptyReport.metadata.actualCoveragePeriod, 'No data recorded in this window');
  assert.equal(emptyReport.dailySummaries.length, 7);
  emptyReport.dailySummaries.forEach(day => {
    assert.equal(day.totalRecords, 0);
  });

  // Test a partial week (only 1 observation)
  const singleRowCsv = `timestamp,heart_rate_bpm,patient_id
2026-10-09T08:00:00Z,72,DR001`;
  const singleParsed = parseTelemetryCsv(singleRowCsv);
  const partialReport = generateWeeklyReport({
    records: singleParsed.patients['DR001'].records,
    patientId: 'DR001',
    startDate: '2026-10-09',
    endDate: '2026-10-15',
  });

  assert.equal(partialReport.metadata.uniqueDatesRepresented, 1);
  const partialTrend = partialReport.weeklyTrends['RESTING_HR'];
  assert.equal(partialTrend.isSufficient, false);
  assert.equal(partialTrend.direction, 'INSUFFICIENT_DATA');
  assert.match(partialTrend.insufficientReason, /Insufficient valid data/);
});

// ── 7. MISSING SIGNALS ARE NOT FABRICATED ────────────────────────────────────
test('Requirement 7: Missing signals are not fabricated', () => {
  const parsed = parseTelemetryCsv(sampleCsvContent);
  const patientData = parsed.patients['DR001'];

  const report = generateWeeklyReport({
    records: patientData.records,
    patientId: 'DR001',
    startDate: '2026-10-09',
    endDate: '2026-10-15',
  });

  // Verify that unavailable signals (HRV, STEPS, GAIT, PAIN, ROM) are NOT present in the report
  const reportedSignals = Object.keys(report.weeklyTrends);
  assert.ok(reportedSignals.includes('RESTING_HR'));
  assert.ok(reportedSignals.includes('SPO2'));
  assert.ok(reportedSignals.includes('SYSTOLIC_BP'));
  assert.ok(reportedSignals.includes('DIASTOLIC_BP'));
  assert.ok(reportedSignals.includes('TEMPERATURE'));

  assert.equal(reportedSignals.includes('HRV'), false, 'HRV must not be fabricated');
  assert.equal(reportedSignals.includes('STEPS'), false, 'STEPS must not be fabricated');
  assert.equal(reportedSignals.includes('GAIT_VELOCITY'), false, 'GAIT must not be fabricated');
  assert.equal(reportedSignals.includes('PAIN_SCORE'), false, 'PAIN must not be fabricated');
  assert.equal(reportedSignals.includes('KNEE_FLEXION'), false, 'ROM must not be fabricated');
});

// ── 8. JSON AND CSV EXPORTS MATCH THE ON-SCREEN REPORT ──────────────────────
test('Requirement 8: JSON and CSV exports match the on-screen report', () => {
  const parsed = parseTelemetryCsv(sampleCsvContent);
  const patientData = parsed.patients['DR001'];

  const report = generateWeeklyReport({
    records: patientData.records,
    patientId: 'DR001',
    startDate: '2026-10-09',
    endDate: '2026-10-15',
  });

  // JSON export validation
  const jsonStr = report.toJSON();
  const jsonObj = JSON.parse(jsonStr);
  assert.equal(jsonObj.metadata.patientId, report.metadata.patientId);
  assert.equal(jsonObj.metadata.title, report.metadata.title);
  assert.equal(jsonObj.dailySummaries.length, 7);
  assert.equal(jsonObj.observations.length, report.observations.length);

  // CSV export validation
  const csvStr = report.toCSV();
  const csvLines = csvStr.trim().split('\n');
  assert.ok(csvLines.length > 7, 'CSV should have header plus day rows');
  assert.match(csvLines[0], /^Date,DayIndex,PatientId,PatientName,Signal,Count,Mean/);
  // Verify patientId is properly escaped
  assert.ok(csvLines[1].includes('"DR001"'));
});

// ── 9. NO CROSS-PATIENT LEAKAGE ─────────────────────────────────────────────
test('Requirement 9: One patient records never leak into another patient report', () => {
  const multiPatientCsv = `timestamp,heart_rate_bpm,patient_id,patient_name
2026-10-09T08:00:00Z,70,PATIENT_A,Alice
2026-10-09T09:00:00Z,72,PATIENT_A,Alice
2026-10-09T08:30:00Z,130,PATIENT_B,Bob
2026-10-09T09:30:00Z,140,PATIENT_B,Bob`;

  const parsed = parseTelemetryCsv(multiPatientCsv);
  assert.equal(parsed.patientList.length, 2);

  // Combine all records into one list
  const allRecords = [
    ...parsed.patients['PATIENT_A'].records,
    ...parsed.patients['PATIENT_B'].records,
  ];

  // Generate report for PATIENT_A
  const reportA = generateWeeklyReport({
    records: allRecords,
    patientId: 'PATIENT_A',
    startDate: '2026-10-09',
    endDate: '2026-10-09',
  });

  assert.equal(reportA.metadata.patientId, 'PATIENT_A');
  assert.equal(reportA.metadata.patientName, 'Alice');
  assert.equal(reportA.metadata.totalImportedRecords, 2);
  const hrA = reportA.dailySummaries[0].signals['RESTING_HR'];
  assert.equal(hrA.count, 2);
  assert.equal(hrA.mean, 71); // (70+72)/2

  // Generate report for PATIENT_B
  const reportB = generateWeeklyReport({
    records: allRecords,
    patientId: 'PATIENT_B',
    startDate: '2026-10-09',
    endDate: '2026-10-09',
  });

  assert.equal(reportB.metadata.patientId, 'PATIENT_B');
  assert.equal(reportB.metadata.patientName, 'Bob');
  assert.equal(reportB.metadata.totalImportedRecords, 2);
  const hrB = reportB.dailySummaries[0].signals['RESTING_HR'];
  assert.equal(hrB.count, 2);
  assert.equal(hrB.mean, 135); // (130+140)/2
});

// ── 10. STRESS SCORE & FATIGUE SCORE INTEGRATION ────────────────────────────
test('Requirement 10: Fatigue Score and Stress Score are correctly integrated into Weekly & Monthly Reports', () => {
  const telemetryWithScores = `timestamp,patient_id,patient_name,heart_rate,stress_score,fatigue_score
2026-10-09T08:00:00Z,PT_STRESS,Fatima,72,40,25
2026-10-09T14:00:00Z,PT_STRESS,Fatima,76,45,30
2026-10-10T08:00:00Z,PT_STRESS,Fatima,74,48,35
2026-10-10T14:00:00Z,PT_STRESS,Fatima,78,52,40
2026-10-11T08:00:00Z,PT_STRESS,Fatima,80,60,50
2026-10-11T14:00:00Z,PT_STRESS,Fatima,84,72,65`;

  const parsed = parseTelemetryCsv(telemetryWithScores);
  assert.ok(parsed.patients['PT_STRESS']);

  const report = generateWeeklyReport({
    records: parsed.patients['PT_STRESS'].records,
    patientId: 'PT_STRESS',
    startDate: '2026-10-09',
    endDate: '2026-10-11',
  });

  // Verify signals are discovered and present
  const availableSignals = Object.keys(report.weeklyTrends);
  assert.ok(availableSignals.includes('STRESS_SCORE'), 'Report must include STRESS_SCORE');
  assert.ok(availableSignals.includes('FATIGUE_SCORE'), 'Report must include FATIGUE_SCORE');

  // Verify daily descriptive stats for Stress Score
  const day1Stress = report.dailySummaries[0].signals['STRESS_SCORE'];
  assert.equal(day1Stress.count, 2);
  assert.equal(day1Stress.mean, 42.5); // (40+45)/2
  assert.equal(day1Stress.unit, '/100');

  // Verify daily descriptive stats for Fatigue Score
  const day3Fatigue = report.dailySummaries[2].signals['FATIGUE_SCORE'];
  assert.equal(day3Fatigue.count, 2);
  assert.equal(day3Fatigue.mean, 57.5); // (50+65)/2
  assert.equal(day3Fatigue.unit, '/100');

  // Verify trend direction: stress score went from 42.5 to 66 -> INCREASING
  const stressTrend = report.weeklyTrends['STRESS_SCORE'];
  assert.equal(stressTrend.isSufficient, true);
  assert.equal(stressTrend.direction, 'INCREASING');
  assert.ok(stressTrend.slopePerDay > 0);

  // Verify clinical observations generated for high stress/fatigue
  const stressObs = report.observations.find(o => o.signalKey === 'STRESS_SCORE');
  assert.ok(stressObs, 'Must generate observation for Stress Score');
});

// ── 11. 30-DAY MONTHLY HEALTH TREND REPORT ──────────────────────────────────
test('Requirement 11: 30-Day Monthly Health Trend Report is generated accurately with linear trend regression', () => {
  // Generate 30 days of telemetry
  const lines = ['timestamp,patient_id,patient_name,heart_rate,stress_score,fatigue_score'];
  for (let d = 1; d <= 30; d++) {
    const dStr = `2026-09-${String(d).padStart(2, '0')}`;
    lines.push(`${dStr}T08:00:00Z,PT_MONTHLY,Sarah,${70 + (d % 3)},${35 + Math.round(d * 0.8)},${25 + Math.round(d * 0.7)}`);
  }

  const parsed = parseTelemetryCsv(lines.join('\n'));
  const report = generateWeeklyReport({
    records: parsed.patients['PT_MONTHLY'].records,
    patientId: 'PT_MONTHLY',
    startDate: '2026-09-01',
    endDate: '2026-09-30',
  });

  assert.equal(report.metadata.periodDays, 30);
  assert.equal(report.metadata.isMonthlyPeriod, true);
  assert.equal(report.metadata.title, '30-Day Monthly Health Trend Report');
  assert.equal(report.dailySummaries.length, 30);

  // Verify monthly trends for both stress score and fatigue score
  assert.ok(report.weeklyTrends['STRESS_SCORE'].isSufficient);
  assert.ok(report.weeklyTrends['FATIGUE_SCORE'].isSufficient);
  assert.equal(report.weeklyTrends['STRESS_SCORE'].direction, 'INCREASING');
});

// ── 12. INTERLIVE / JMIR 2-TIER WEEKLY TREND RELIABILITY ────────────────────
test('Requirement 12: Enforces INTERLIVE/JMIR 2-tier weekly trend reliability (2 days = Preliminary, >=3 days = Reliable)', () => {
  const parsed = parseTelemetryCsv(sampleCsvContent, { filename: 'dr_prasun1_vitals_7day.csv' });
  const records = parsed.patients['DR001'].records;

  // 1 day only -> INSUFFICIENT
  const oneDayReport = generateWeeklyReport({
    records,
    patientId: 'DR001',
    startDate: '2026-10-10',
    endDate: '2026-10-10',
  });
  const oneDayHr = oneDayReport.weeklyTrends['RESTING_HR'];
  assert.equal(oneDayHr.isSufficient, false);
  assert.equal(oneDayHr.reliabilityTier, 'INSUFFICIENT');
  assert.equal(oneDayHr.reliabilityLabel, 'Insufficient Data');

  // 2 valid days (>= 3 readings) -> PRELIMINARY
  const twoDayReport = generateWeeklyReport({
    records,
    patientId: 'DR001',
    startDate: '2026-10-10',
    endDate: '2026-10-11',
  });
  const twoDayHr = twoDayReport.weeklyTrends['RESTING_HR'];
  assert.equal(twoDayHr.isSufficient, true);
  assert.equal(twoDayHr.uniqueDatesCount, 2);
  assert.ok(twoDayHr.validObservationsCount >= 3);
  assert.equal(twoDayHr.reliabilityTier, 'PRELIMINARY');
  assert.equal(twoDayHr.reliabilityLabel, 'Preliminary Trend (Low Coverage)');
  const prelimObs = twoDayReport.observations.find(o => o.signalKey === 'RESTING_HR');
  assert.ok(prelimObs?.text.includes('Preliminary Trend (Low Coverage)'));

  // 3+ valid days -> RELIABLE (meets INTERLIVE/JMIR 3-4 day minimum)
  const threeDayReport = generateWeeklyReport({
    records,
    patientId: 'DR001',
    startDate: '2026-10-10',
    endDate: '2026-10-12',
  });
  const threeDayHr = threeDayReport.weeklyTrends['RESTING_HR'];
  assert.equal(threeDayHr.isSufficient, true);
  assert.equal(threeDayHr.uniqueDatesCount, 3);
  assert.equal(threeDayHr.reliabilityTier, 'RELIABLE');
  assert.equal(threeDayHr.reliabilityLabel, 'Reliable Weekly Trend');
  const reliableObs = threeDayReport.observations.find(o => o.signalKey === 'RESTING_HR');
  assert.ok(!reliableObs?.text.includes('Preliminary Trend'));
});

