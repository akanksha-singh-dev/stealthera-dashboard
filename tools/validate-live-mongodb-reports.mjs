/**
 * @file validate-live-mongodb-reports.mjs
 * @description Pulls real smartwatch telemetry from MongoDB (`iwown_health.share_health_samples_all_devices`),
 * runs DailyReportEngine, WeeklyReportEngine, and LongitudinalHealthIntelligenceLayer (Baseline + SBAR),
 * and prints an honest validation report per device.
 */

import { loadDotEnv, MongoTelemetryStore } from '../backend/mongo-store.js';
import { DailyReportEngine } from '../src/core/daily-report-engine.js';
import { generateWeeklyReport } from '../src/core/weekly-report-engine.js';
import { LongitudinalHealthIntelligenceLayer } from '../src/core/health-intelligence-layer.js';

loadDotEnv();

async function main() {
  const store = new MongoTelemetryStore();
  const dailyEngine = new DailyReportEngine({ cadenceMode: 'auto' });
  const intelligence = new LongitudinalHealthIntelligenceLayer();

  try {
    const targetId = process.argv[2] || '860132065690232';
    const fromArg = process.argv[3] || '2026-11-07T00:00:00.000Z';
    const toArg = process.argv[4] || '2026-11-22T23:59:59.999Z';
    const bestDevice = { id: targetId, nickname: `IWOWN ${targetId}` };
    const bestRecords = await store.getPatientTelemetryFromMongo(targetId, {
      from: fromArg,
      to: toArg,
      limit: 15000
    });
    const signalsPresent = [...new Set(bestRecords.flatMap(r => Object.keys(r.signals || {})))];
    const uniqueDays = [...new Set(bestRecords.map(r => r.timestamp.slice(0, 10)))].sort();
    console.log(`\nLoaded ${bestRecords.length} live MongoDB records for ${targetId} (${uniqueDays.length} days: ${uniqueDays[0]} .. ${uniqueDays[uniqueDays.length - 1]}) | signals: [${signalsPresent.join(', ')}]`);

    if (!bestDevice || bestRecords.length === 0) {
      console.log('\nNo device with RESTING_HR records found.');
      return;
    }

    const dates = [...new Set(bestRecords.map(r => r.timestamp.slice(0, 10)))].sort();
    const latestDate = dates[dates.length - 1];
    const startDate = dates[Math.max(0, dates.length - 7)];

    // Build telemetryData map for LongitudinalHealthIntelligenceLayer
    const telemetryData = {};
    for (const r of bestRecords) {
      for (const [sig, val] of Object.entries(r.signals || {})) {
        if (!telemetryData[sig]) telemetryData[sig] = [];
        telemetryData[sig].push({ timestamp: r.timestamp, value: val });
      }
    }

    const intelResult = intelligence.analyzePatient({
      patient: { id: bestDevice.id, name: bestDevice.nickname },
      telemetryData
    });

    const dailyReport = dailyEngine.generateDailyReport({
      patientId: bestDevice.id,
      patientName: bestDevice.nickname,
      date: latestDate,
      records: bestRecords
    });

    const weeklyReport = generateWeeklyReport({
      patientId: bestDevice.id,
      patientName: bestDevice.nickname,
      records: bestRecords,
      startDate,
      endDate: latestDate
    });

    console.log(`\n=== REAL MONGODB REPORT VERIFICATION FOR ${bestDevice.id} ===`);
    console.log('1. Baseline Sufficiency:', JSON.stringify(intelResult.baselineProfiles?.RESTING_HR?.sufficiency, null, 2));
    console.log('2. Baseline Normal Range (RHR):', JSON.stringify(intelResult.baselineProfiles?.RESTING_HR?.normalRange, null, 2));
    console.log('3. Daily Report Summary:', JSON.stringify({
      date: dailyReport.evaluationDate,
      coveragePercent: dailyReport.qualityAudit?.coveragePercent,
      operationalState: dailyReport.qualityAudit?.operationalState,
      confidence: dailyReport.confidence,
      derivedFeatures: dailyReport.derivedFeatures
    }, null, 2));
    console.log('4. Weekly Report Summary:', JSON.stringify({
      period: `${weeklyReport.metadata?.startDate} .. ${weeklyReport.metadata?.endDate}`,
      totalImportedRecords: weeklyReport.metadata?.totalImportedRecords,
      acceptedRecordsCount: weeklyReport.metadata?.acceptedRecordsCount,
      weeklyTrends: Object.entries(weeklyReport.weeklyTrends || {}).map(([k, v]) => ({
        signal: k,
        isSufficient: v.isSufficient,
        validObservationsCount: v.validObservationsCount,
        direction: v.direction,
        slopePerDay: v.slopePerDay
      }))
    }, null, 2));
    console.log('5. SBAR Handoff:', JSON.stringify(intelResult.clinicalObservation?.nurseShiftBriefing?.sbarHandoff, null, 2));
  } finally {
    await store.close();
  }
}

main().catch(err => {
  console.error('Validation failed:', err);
  process.exit(1);
});

