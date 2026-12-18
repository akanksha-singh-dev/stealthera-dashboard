/**
 * @file caregiver-scenarios.test.js
 * @description Verifies all 8 caregiver longitudinal intelligence scenarios and the
 * 5-section "Daily Health at a Glance" report from the TRUST AI working note.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAREGIVER_STATES,
  evaluateMonitoringQualityAndAdherence,
  evaluateCardiacPattern,
  evaluateMobilityAndActivity,
  evaluateOxygenAndRespiratorySafety,
  generateDailyHealthAtAGlanceReport,
  generateTimeWindowHealthSummary,
  calculateWhoopStyleRecovery
} from '../src/core/caregiver-intelligence.js';

function makeDayRecords(dateStr, count, builder) {
  return Array.from({ length: count }, (_, i) => {
    const h = String(8 + (i % 10)).padStart(2, '0');
    const m = String((i * 5) % 60).padStart(2, '0');
    return {
      timestamp: `${dateStr}T${h}:${m}:00Z`,
      is_on_wrist: true,
      charging: false,
      activity_state: 'resting',
      ...builder(i)
    };
  });
}

test('Scenario 1: Resting HR average moves from 100 to 105 across comparable weeks', () => {
  const records = [
    ...makeDayRecords('2026-11-01', 4, () => ({ signals: { RESTING_HR: 100, STEPS: 0 } })),
    ...makeDayRecords('2026-11-02', 4, () => ({ signals: { RESTING_HR: 100, STEPS: 0 } })),
    ...makeDayRecords('2026-11-08', 4, () => ({ signals: { RESTING_HR: 105, STEPS: 0 } })),
    ...makeDayRecords('2026-11-09', 4, () => ({ signals: { RESTING_HR: 105, STEPS: 0 } }))
  ];
  const res = evaluateCardiacPattern(records);
  assert.equal(res.state, CAREGIVER_STATES.CHANGE_OBSERVED);
  assert.match(res.caregiverMessage, /Resting heart rate is higher than the person's usual pattern/i);
});

test('Scenario 2: HR rises during active periods while resting HR is unchanged', () => {
  const records = [
    ...makeDayRecords('2026-11-01', 3, () => ({ activity_state: 'resting', signals: { RESTING_HR: 70, STEPS: 0 } })),
    ...makeDayRecords('2026-11-02', 3, () => ({ activity_state: 'resting', signals: { RESTING_HR: 70, STEPS: 0 } })),
    ...makeDayRecords('2026-11-03', 3, () => ({ activity_state: 'resting', signals: { RESTING_HR: 71, STEPS: 0 } })),
    ...makeDayRecords('2026-11-03', 3, () => ({ activity_state: 'active', signals: { RESTING_HR: 118, STEPS: 90 } }))
  ];
  const res = evaluateCardiacPattern(records);
  assert.equal(res.state, CAREGIVER_STATES.STABLE);
  assert.match(res.caregiverMessage, /coincides with more activity/i);
});

test('Scenario 3: HRV trends down while resting HR trends up over comparable days (non-diagnostic)', () => {
  const records = [
    ...makeDayRecords('2026-11-01', 4, () => ({ signals: { RESTING_HR: 68, HRV: 55, STEPS: 0 } })),
    ...makeDayRecords('2026-11-02', 4, () => ({ signals: { RESTING_HR: 69, HRV: 54, STEPS: 0 } })),
    ...makeDayRecords('2026-11-03', 4, () => ({ signals: { RESTING_HR: 78, HRV: 36, STEPS: 0 } })),
    ...makeDayRecords('2026-11-04', 4, () => ({ signals: { RESTING_HR: 80, HRV: 34, STEPS: 0 } }))
  ];
  const res = evaluateCardiacPattern(records);
  assert.equal(res.state, CAREGIVER_STATES.WORTH_CHECKING);
  assert.match(res.caregiverMessage, /Two measures have shifted/i);
  assert.equal(/stress|burnout|cardiac condition/i.test(res.caregiverMessage), false);
});

test('Scenario 4: Activity is lower for several days after checking wear-time/off-wrist', () => {
  const records = [
    ...makeDayRecords('2026-11-01', 3, () => ({ signals: { DAILY_STEPS: 5000 } })),
    ...makeDayRecords('2026-11-02', 3, () => ({ signals: { DAILY_STEPS: 4800 } })),
    ...makeDayRecords('2026-11-03', 3, () => ({ signals: { DAILY_STEPS: 2100 } })),
    ...makeDayRecords('2026-11-04', 2, () => ({ signals: { DAILY_STEPS: 2000 } })),
    { timestamp: '2026-11-04T15:00:00Z', is_on_wrist: false, charging: true, signals: {} }
  ];
  const q = evaluateMonitoringQualityAndAdherence(records);
  const mob = evaluateMobilityAndActivity(records, q);
  assert.equal(mob.state, CAREGIVER_STATES.WORTH_CHECKING);
  assert.match(mob.caregiverMessage, /confirming the device was worn/i);
});

test('Scenario 5: Night-time respiratory changes while sleep-session data is missing', () => {
  const records = [
    { timestamp: '2026-11-10T02:00:00Z', is_on_wrist: true, signals: { RESPIRATORY_RATE: 21 } },
    { timestamp: '2026-11-10T03:00:00Z', is_on_wrist: true, signals: { RESPIRATORY_RATE: 22 } }
  ];
  const { respiratoryResult } = evaluateOxygenAndRespiratorySafety(records, { sleepSessions: [], respiratoryBaselineMean: 15 });
  assert.equal(respiratoryResult.state, CAREGIVER_STATES.CHANGE_OBSERVED);
  assert.equal(respiratoryResult.sleepDataComplete, false);
  assert.match(respiratoryResult.caregiverMessage, /sleep information is incomplete/i);
});

test('Scenario 6: Low SpO2 value appears with poor sensor contact', () => {
  const records = [
    { timestamp: '2026-11-10T10:00:00Z', is_on_wrist: true, ppg_contact_quality: 0.25, signals: { SPO2: 88 } }
  ];
  const { spo2Result } = evaluateOxygenAndRespiratorySafety(records);
  assert.equal(spo2Result.unconfirmedLowReading, true);
  assert.match(spo2Result.caregiverMessage, /Check the device fit and repeat/i);
});

test('Scenario 7: Mobility indicators improve over two weeks', () => {
  const records = [
    ...makeDayRecords('2026-11-01', 3, () => ({ signals: { DAILY_STEPS: 2500 } })),
    ...makeDayRecords('2026-11-02', 3, () => ({ signals: { DAILY_STEPS: 2700 } })),
    ...makeDayRecords('2026-11-08', 3, () => ({ signals: { DAILY_STEPS: 4100 } })),
    ...makeDayRecords('2026-11-09', 3, () => ({ signals: { DAILY_STEPS: 4300 } }))
  ];
  const mob = evaluateMobilityAndActivity(records, {});
  assert.equal(mob.state, CAREGIVER_STATES.IMPROVING);
  assert.match(mob.caregiverMessage, /Mobility indicators have improved/i);
});

test('Scenario 8: Coverage below required level blocks baseline update', () => {
  const records = [
    { timestamp: '2026-11-01T10:00:00Z', is_on_wrist: true, signals: { RESTING_HR: 70 } },
    { timestamp: '2026-11-02T10:00:00Z', is_on_wrist: false, charging: true, signals: {} }
  ];
  const q = evaluateMonitoringQualityAndAdherence(records);
  assert.equal(q.state, CAREGIVER_STATES.NOT_ENOUGH_DATA);
  assert.equal(q.isBaselineUpdateAllowed, false);
  assert.match(q.message, /not enough reliable data to update this baseline yet/i);
});

test('5-Section Daily Health at a Glance Report & Simple Indicators', () => {
  const records = [];
  for (let d = 1; d <= 6; d++) {
    records.push(...makeDayRecords(`2026-11-0${d}`, 6, i => ({
      signals: { RESTING_HR: d >= 5 ? 82 : 68, HRV: d >= 5 ? 32 : 50, SPO2: 98, TEMPERATURE: 36.6, DAILY_STEPS: 4000, STEPS: i === 0 ? 30 : 0 }
    })));
  }
  const report = generateDailyHealthAtAGlanceReport({
    patient: { id: 'PT-CG-01', nickname: 'Arun Kumar' },
    records,
    reportingDate: '2026-11-06'
  });

  const g = report.dailyHealthAtAGlance;
  assert.equal(g.section1_patientOverview.reportingDate, '2026-11-06');
  assert.equal(g.section1_patientOverview.monitoringStatus, 'Reliable monitoring');
  assert.ok(g.section2_vitalIndicators.heartRate.percentDeviationFromBaseline !== null);
  assert.ok(g.section2_vitalIndicators.heartRate.changeVsPreviousEquivalentPeriod !== null);
  assert.equal(g.section2_vitalIndicators.heartRate.interpretation, 'Higher than usual pattern');
  assert.equal(g.section2_vitalIndicators.hrv.interpretation, 'Change in HRV pattern');
  assert.ok(report.simpleIndicators.validHoursCount > 0);
  assert.equal(report.simpleIndicators.qualifiedMonitoringDays, 6);
  assert.equal(g.section3_activitySnapshot.steps, 4000);
  assert.ok(g.section3_activitySnapshot.activityDurationMinutes >= 1);
  assert.ok(g.section4_whatStoodOut.length >= 1);
  assert.match(g.section5_caregiverSummary.summary, /higher resting heart rate and lower HRV/i);
  assert.match(g.section5_caregiverSummary.summary, /Data coverage was adequate/i);

  // Verify 7-row Indicator Table
  assert.equal(report.indicatorTable.length, 7);
  assert.deepEqual(
    report.indicatorTable.map(r => r.indicator),
    ['Heart rate', 'HRV (RMSSD)', 'SpO₂', 'Respiratory rate', 'Wrist temperature', 'Activity', 'Data coverage']
  );
});

test('Comparable-context rule: active-hour HR does not corrupt resting HR baseline or average', () => {
  const records = [];
  for (let d = 1; d <= 6; d++) {
    records.push(...makeDayRecords(`2026-11-0${d}`, 6, i => ({
      activity_state: i === 5 ? 'active' : 'resting',
      signals: {
        RESTING_HR: i === 5 ? 140 : 68,
        HRV: 50,
        SPO2: 98,
        TEMPERATURE: 36.6,
        DAILY_STEPS: 4000,
        STEPS: i === 5 ? 80 : 0
      }
    })));
  }
  const report = generateDailyHealthAtAGlanceReport({
    patient: { id: 'PT-CG-02', nickname: 'Comparable Context' },
    records,
    reportingDate: '2026-11-06'
  });

  const hrInd = report.dailyHealthAtAGlance.section2_vitalIndicators.heartRate;
  assert.equal(hrInd.currentAverage, 68);
  assert.equal(hrInd.highestObserved, 68);
  assert.equal(hrInd.interpretation, 'Within usual pattern');
});

test('Time-Window Health Summary supports 1-hour, 8-hour, and 24-hour Caregiver PDF structure', () => {
  const records = [];
  for (let d = 1; d <= 5; d++) {
    const day = `2026-12-0${d}`;
    records.push({ timestamp: `${day}T09:00:00.000Z`, signals: { RESTING_HR: 85, HRV: 190, SPO2: 97, SKIN_TEMPERATURE: 31.4, DAILY_STEPS: 1200, STEPS: 20 } });
    records.push({ timestamp: `${day}T20:00:00.000Z`, signals: { RESTING_HR: 78, HRV: 210, SPO2: 98, SKIN_TEMPERATURE: 31.2, DAILY_STEPS: 1500, STEPS: 5 } });
    records.push({ timestamp: `${day}T22:30:00.000Z`, signals: { RESTING_HR: 76, HRV: 220, SPO2: 98, SKIN_TEMPERATURE: 31.1, DAILY_STEPS: 1500, STEPS: 0 } });
  }

  const s24 = generateTimeWindowHealthSummary({
    patient: { id: '860132061418273', nickname: 'Agnelo' },
    records,
    windowHours: 24
  });
  assert.equal(s24.title, 'Daily Health at a Glance');
  assert.equal(s24.patientOverview.participant, 'Agnelo');
  assert.ok(s24.vitalCards.heartRate.currentAverage > 0);
  assert.ok(s24.vitalCards.hrv.currentAverage > 0);
  assert.ok(s24.vitalCards.spo2.currentAverage > 0);
  assert.ok(s24.vitalCards.activeHourHr.currentAverage !== null);
  assert.ok(s24.vitalCards.restingHourHr.currentAverage !== null);
  assert.ok(s24.vitalCards.wristSkinTemp.currentAverage > 0);
  assert.ok(s24.samplingEvidence.rows.length > 0);

  const s8 = generateTimeWindowHealthSummary({ patient: { id: '860132061418273', nickname: 'Agnelo' }, records, windowHours: 8 });
  assert.equal(s8.title, '8-hour healthcare summary');

  const s1 = generateTimeWindowHealthSummary({ patient: { id: '860132061418273', nickname: 'Agnelo' }, records, windowHours: 1 });
  assert.equal(s1.title, '1-hour healthcare summary');
  assert.equal(s1.samplingEvidence.pointsCount, 1);
});

test('WHOOP-style Recovery calculator prioritizes HRV and returns 0-100% score', () => {
  const records = [];
  for (let d = 1; d <= 5; d++) {
    const day = `2026-12-0${d}`;
    records.push({
      timestamp: `${day}T22:00:00.000Z`,
      activity_state: 'resting',
      signals: { RESTING_HR: d === 5 ? 72 : 80, HRV: d === 5 ? 230 : 170, SPO2: 98, SKIN_TEMPERATURE: 36.5, STRESS_SCORE: 25 }
    });
  }
  const rec = calculateWhoopStyleRecovery({ records, windowHours: 24 });
  assert.ok(rec.recoveryPct >= 67 && rec.recoveryPct <= 100);
  assert.equal(rec.accentColor, '#39ff14');
  assert.equal(rec.factors[0].name, 'HRV (Primary Driver)');
});

