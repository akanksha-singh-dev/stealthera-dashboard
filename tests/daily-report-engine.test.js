/**
 * @file daily-report-engine.test.js
 * @description Automated Unit & Integration Tests for Daily Health Intelligence Report Engine,
 * Multi-Domain Recovery Intelligence, and Baseline Lifecycle Controls.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DailyReportEngine, CONFIDENCE_GRADES, PERSISTENCE_CLASSES } from '../src/core/daily-report-engine.js';
import { RecoveryIntelligenceEngine, RECOVERY_TRAJECTORY_STATES } from '../src/core/recovery-intelligence.js';
import { BaselineEngine } from '../src/core/baseline-engine.js';
import { DeviationDetector } from '../src/core/deviation-detector.js';

test('DailyReportEngine — Reconciles daily metrics directly from minute-level observations', () => {
  const engine = new DailyReportEngine();

  // Create 60 minutes of synthetic telemetry
  const minuteRecords = [];
  for (let i = 0; i < 60; i++) {
    const minStr = String(i).padStart(2, '0');
    minuteRecords.push({
      timestamp: `2026-10-15T08:${minStr}:00Z`,
      heart_rate_bpm: 65 + (i % 5), // 65-69 bpm
      hrv_rmssd_ms: 45 + (i % 4),
      spo2_pct: 98,
      respiratory_rate_bpm: 14,
      steps_per_minute: i < 10 ? 25 : 0, // 10 active mins (250 steps), 50 resting mins
      activity_state: i < 10 ? 'active' : 'resting'
    });
  }

  const report = engine.generateDailyReport({
    patientId: 'P001',
    patientName: 'Amina Al-Mansoor',
    date: '2026-10-15',
    minuteRecords,
    personalBaselines: {
      resting_hr: { median: 66, mad: 2.0, robustSigma: 2.97 }
    }
  });

  assert.equal(report.patientId, 'P001');
  assert.equal(report.evaluationDate, '2026-10-15');
  assert.equal(report.derivedFeatures.activityAndMobility.dailySteps, 250);
  assert.equal(report.derivedFeatures.activityAndMobility.activeMinutes, 10);
  
  // Resting HR should only be calculated from the 50 resting minutes
  assert.equal(report.derivedFeatures.restingHeartRate.sampleCount, 50);
  assert.ok(report.derivedFeatures.restingHeartRate.dailyMedian >= 65 && report.derivedFeatures.restingHeartRate.dailyMedian <= 69);
  assert.equal(report.derivedFeatures.oxygenSaturation.dailyMedian, 98);
  assert.equal(report.derivedFeatures.oxygenSaturation.desatMinutesUnder90, 0);
});

test('DailyReportEngine — Correctly identifies charging and off-wrist states as data quality, not deterioration', () => {
  const engine = new DailyReportEngine({ expectedMinutesPerDay: 1440 });

  const minuteRecords = [];
  // 400 normal minutes
  for (let i = 0; i < 400; i++) {
    minuteRecords.push({
      timestamp: `2026-10-15T00:${String(i % 60).padStart(2, '0')}:00Z`,
      heart_rate_bpm: 64,
      steps_per_minute: 0,
      activity_state: 'resting',
      wear_state: 'worn'
    });
  }
  // 350 charging minutes
  for (let i = 0; i < 350; i++) {
    minuteRecords.push({
      timestamp: `2026-10-15T08:${String(i % 60).padStart(2, '0')}:00Z`,
      heart_rate_bpm: null,
      charging: true,
      wear_state: 'not_worn'
    });
  }

  const report = engine.generateDailyReport({
    patientId: 'P002',
    date: '2026-10-15',
    minuteRecords
  });

  assert.equal(report.qualityAudit.excludedBreakdown.chargingSlots, 350);
  assert.equal(report.qualityAudit.validSamples, 400);
  assert.equal(report.qualityAudit.operationalState, 'EXTENDED_CHARGING');
  assert.equal(report.reviewFlag.category, 'DATA_QUALITY_NOTE');
  assert.ok(report.reviewFlag.plainLanguageReason.includes('charging'));
});

test('DailyReportEngine — Flags sustained multi-day resting HR elevation with High Urgency', () => {
  const engine = new DailyReportEngine();

  // Today has elevated RHR of 82 bpm vs baseline 64 bpm
  const minuteRecords = [];
  for (let i = 0; i < 120; i++) {
    minuteRecords.push({
      timestamp: `2026-10-15T02:${String(i % 60).padStart(2, '0')}:00Z`,
      heart_rate_bpm: 82,
      steps_per_minute: 0,
      activity_state: 'resting'
    });
  }

  // 6 previous days history: last 2 days were also affected (3 consecutive total)
  const historicalComparisonDays = [
    { date: '2026-10-09', hasDeviation: false, qualityAudit: { isDayQualified: true } },
    { date: '2026-10-10', hasDeviation: false, qualityAudit: { isDayQualified: true } },
    { date: '2026-10-11', hasDeviation: false, qualityAudit: { isDayQualified: true } },
    { date: '2026-10-12', hasDeviation: false, qualityAudit: { isDayQualified: true } },
    { date: '2026-10-13', hasDeviation: true, qualityAudit: { isDayQualified: true } },
    { date: '2026-10-14', hasDeviation: true, qualityAudit: { isDayQualified: true } }
  ];

  const report = engine.generateDailyReport({
    patientId: 'P003',
    patientName: 'Fatima Al-Nuaimi',
    date: '2026-10-15',
    minuteRecords,
    personalBaselines: {
      resting_hr: { median: 64, mad: 2.0, robustSigma: 2.97, lifecycleState: 'established' }
    },
    historicalComparisonDays
  });

  assert.equal(report.baselineComparisons.restingHeartRate.isDeviation, true);
  assert.equal(report.baselineComparisons.restingHeartRate.direction, 'ELEVATED');
  assert.equal(report.persistenceAssessment.persistenceClass, PERSISTENCE_CLASSES.SUSTAINED);
  assert.equal(report.persistenceAssessment.isSustained, true);
  assert.equal(report.persistenceAssessment.consecutiveAffected, 3);
  assert.equal(report.reviewFlag.triggered, true);
  assert.equal(report.reviewFlag.urgency, 'HIGH');
  assert.equal(report.reviewFlag.category, 'SUSTAINED_PHYSIOLOGICAL_SHIFT');
  assert.ok(report.reviewFlag.plainLanguageReason.includes('persistently elevated'));
});

test('DailyReportEngine — Exports valid FHIR R4 Observation Bundle', () => {
  const engine = new DailyReportEngine();
  const minuteRecords = [
    { timestamp: '2026-10-15T12:00:00Z', heart_rate_bpm: 72, steps_per_minute: 0, activity_state: 'resting' }
  ];

  const report = engine.generateDailyReport({
    patientId: 'P004',
    date: '2026-10-15',
    minuteRecords,
    personalBaselines: {
      resting_hr: { median: 68, mad: 2.0 }
    }
  });

  const fhirBundle = engine.exportFHIRBundle(report);
  assert.equal(fhirBundle.resourceType, 'Bundle');
  assert.equal(fhirBundle.type, 'collection');
  assert.ok(fhirBundle.entry.length > 0);
  assert.equal(fhirBundle.entry[0].resource.resourceType, 'Observation');
  assert.equal(fhirBundle.entry[0].resource.code.coding[0].code, '8867-4');
});

test('BaselineEngine — Lifecycle evaluation and robust statistics (P05..P95, robust sigma)', () => {
  const engine = new BaselineEngine();
  const values = [60, 62, 63, 64, 65, 66, 67, 68, 70, 72, 75, 80];
  const stats = engine.calculateStats(values);

  assert.ok(stats.robustSigma > 0);
  assert.equal(stats.robustSigma, Number((1.4826 * stats.mad).toFixed(2)));
  assert.ok(stats.p05 <= stats.p15);
  assert.ok(stats.p15 <= stats.median);
  assert.ok(stats.median <= stats.p85);
  assert.ok(stats.p85 <= stats.p95);

  // Insufficient history (< 10 days or < 7 qualified days)
  const state1 = engine.evaluateLifecycleState({ calendarDays: 8, qualifiedDays: 5, coverageFraction: 0.85 });
  assert.equal(state1.state, 'insufficient');

  // Provisional baseline (12 days, 8 qualified, no clinical approval yet)
  const state2 = engine.evaluateLifecycleState({ calendarDays: 12, qualifiedDays: 8, coverageFraction: 0.88 });
  assert.equal(state2.state, 'provisional');

  // Established baseline (15 days, 11 qualified, clinician approved)
  const state3 = engine.evaluateLifecycleState({
    calendarDays: 15,
    qualifiedDays: 11,
    coverageFraction: 0.92,
    approvals: { clinicianApproved: true }
  });
  assert.equal(state3.state, 'established');
  assert.equal(state3.isEstablished, true);

  // Anti-contamination lock during active infection
  const freezeCheck = engine.isAntiContaminationFrozen({ hasSustainedDeterioration: true });
  assert.equal(freezeCheck.isFrozen, true);
  assert.ok(freezeCheck.reason.includes('Sustained physiological deterioration'));
});

test('RecoveryIntelligenceEngine — Tracks multi-domain trajectory toward baseline', () => {
  const engine = new RecoveryIntelligenceEngine();

  // Timeline of 7 days recovering from 85 bpm down to 65 bpm
  const restingHrTimeline = [
    { date: '2026-10-09', value: 85, valid: true },
    { date: '2026-10-10', value: 81, valid: true },
    { date: '2026-10-11', value: 76, valid: true },
    { date: '2026-10-12', value: 72, valid: true },
    { date: '2026-10-13', value: 68, valid: true },
    { date: '2026-10-14', value: 66, valid: true },
    { date: '2026-10-15', value: 65, valid: true }
  ];

  const fixedBaseline = { median: 64, mad: 2.0, p15: 61, p85: 67 };

  const evalResult = engine.evaluateDomainTrajectory({
    domainName: 'Resting Heart Rate',
    timeline: restingHrTimeline,
    fixedBaseline,
    direction: 'lower_is_better'
  });

  // Since values converged into the normal band (65 is within 61-67 for 3+ days), should be RETURNED_TO_BASELINE or TOWARD_BASELINE
  assert.ok(
    evalResult.trajectoryState === RECOVERY_TRAJECTORY_STATES.RETURNED_TO_BASELINE ||
    evalResult.trajectoryState === RECOVERY_TRAJECTORY_STATES.TOWARD_BASELINE
  );
  assert.equal(evalResult.isWithinBaselineBand, true);

  // Multi-domain comprehensive evaluation
  const comprehensive = engine.evaluateComprehensiveRecovery({
    patientId: 'P005',
    domainTimelines: {
      resting_hr: restingHrTimeline,
      daily_steps: [
        { date: '2026-10-09', value: 1200, valid: true },
        { date: '2026-10-10', value: 1800, valid: true },
        { date: '2026-10-11', value: 2400, valid: true },
        { date: '2026-10-12', value: 3100, valid: true },
        { date: '2026-10-13', value: 3800, valid: true },
        { date: '2026-10-14', value: 4200, valid: true },
        { date: '2026-10-15', value: 4500, valid: true }
      ]
    },
    fixedBaselines: {
      resting_hr: fixedBaseline,
      daily_steps: { median: 4500, mad: 400, p15: 3900, p85: 5100 }
    }
  });

  assert.equal(comprehensive.patientId, 'P005');
  assert.ok(comprehensive.overallConsensus.includes('RECOVERY') || comprehensive.overallConsensus.includes('IMPROVEMENT'));
  assert.ok(comprehensive.domainReports.resting_hr);
  assert.ok(comprehensive.domainReports.daily_steps);
});

test('DailyReportEngine — Reconciles sparse MongoDB-mapped records with cadenceMode auto', () => {
  const engine = new DailyReportEngine({ cadenceMode: 'auto' });
  const records = [];
  // 144 readings at 10-minute intervals across 24 hours
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m += 10) {
      records.push({
        timestamp: `2026-11-18T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`,
        signals: { RESTING_HR: 74, SPO2: 98, TEMPERATURE: 36.6, STEPS: 0, DAILY_STEPS: 3200 }
      });
    }
  }

  const report = engine.generateDailyReport({
    patientId: '860132065690232',
    date: '2026-11-18',
    records
  });

  assert.equal(report.qualityAudit.coveragePercent, 100);
  assert.equal(report.qualityAudit.isDayQualified, true);
  assert.equal(report.derivedFeatures.restingHeartRate.sampleCount, 144);
  assert.equal(report.derivedFeatures.restingHeartRate.dailyMedian, 74);
  assert.equal(report.derivedFeatures.oxygenSaturation.dailyMedian, 98);
});

