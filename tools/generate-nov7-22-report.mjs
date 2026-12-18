/**
 * @file generate-nov7-22-report.mjs
 * @description Generates a complete clinical report (JSON + Markdown) for real MongoDB device
 * 860132065690232 from 2026-11-07 to 2026-11-22.
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadDotEnv, MongoTelemetryStore } from '../backend/mongo-store.js';
import { generateWeeklyReport } from '../src/core/weekly-report-engine.js';
import { LongitudinalHealthIntelligenceLayer } from '../src/core/health-intelligence-layer.js';
import { formatBaselineApiResponse, formatSbarApiResponse } from '../src/core/api-schemas.js';

loadDotEnv();

const DEVICE_ID = '860132065690232';
const START_DATE = '2026-11-07';
const END_DATE = '2026-11-22';

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Number(((s[m - 1] + s[m]) / 2).toFixed(2));
}

async function main() {
  const store = new MongoTelemetryStore();
  const intelligence = new LongitudinalHealthIntelligenceLayer();

  try {
    const records = await store.getPatientTelemetryFromMongo(DEVICE_ID, {
      from: `${START_DATE}T00:00:00.000Z`,
      to: `${END_DATE}T23:59:59.999Z`,
      limit: 15000
    });

    const telemetryData = {};
    const byDate = {};
    for (const r of records) {
      const d = r.timestamp.slice(0, 10);
      if (!byDate[d]) byDate[d] = { records: 0, hr: [], spo2: [], temp: [], hrv: [], sbp: [], dbp: [], steps: [] };
      byDate[d].records++;
      const s = r.signals || {};
      if (s.RESTING_HR !== undefined) byDate[d].hr.push(s.RESTING_HR);
      if (s.SPO2 !== undefined) byDate[d].spo2.push(s.SPO2);
      if (s.TEMPERATURE !== undefined) byDate[d].temp.push(s.TEMPERATURE);
      if (s.HRV !== undefined) byDate[d].hrv.push(s.HRV);
      if (s.SYSTOLIC_BP !== undefined) byDate[d].sbp.push(s.SYSTOLIC_BP);
      if (s.DIASTOLIC_BP !== undefined) byDate[d].dbp.push(s.DIASTOLIC_BP);
      if (s.DAILY_STEPS !== undefined) byDate[d].steps.push(s.DAILY_STEPS);

      for (const [sig, val] of Object.entries(s)) {
        if (!telemetryData[sig]) telemetryData[sig] = [];
        telemetryData[sig].push({ timestamp: r.timestamp, value: val });
      }
    }

    const intelResult = intelligence.analyzePatient({
      patient: { id: DEVICE_ID, name: `IWOWN ${DEVICE_ID} (Dr. Prasun)` },
      telemetryData
    });

    const weeklyReport = generateWeeklyReport({
      patientId: DEVICE_ID,
      patientName: `IWOWN ${DEVICE_ID} (Dr. Prasun)`,
      records,
      startDate: START_DATE,
      endDate: END_DATE
    });

    const baselineApiProfiles = {};
    for (const [sig, prof] of Object.entries(intelResult.baselineProfiles || {})) {
      baselineApiProfiles[sig] = formatBaselineApiResponse(DEVICE_ID, prof);
    }

    const sbarReport = formatSbarApiResponse(intelResult, { sourceMode: 'MONGODB_LIVE' });

    const dailyBreakdown = Object.keys(byDate).sort().map(date => {
      const day = byDate[date];
      return {
        date,
        totalRecords: day.records,
        hrCount: day.hr.length,
        hrMedian: median(day.hr),
        spo2Median: median(day.spo2),
        tempMedian: median(day.temp),
        hrvMedian: median(day.hrv),
        bpMedian: day.sbp.length ? `${median(day.sbp)}/${median(day.dbp)}` : null,
        maxSteps: day.steps.length ? Math.max(...day.steps) : null
      };
    });

    const fullReport = {
      generatedAtUtc: new Date().toISOString(),
      deviceId: DEVICE_ID,
      period: { startDate: START_DATE, endDate: END_DATE, totalDaysWithData: dailyBreakdown.length },
      totalMongoRecords: records.length,
      baselineProfiles: baselineApiProfiles,
      sbarReport,
      weeklyTrendReport: weeklyReport,
      dailyBreakdown
    };

    const jsonPath = path.resolve(`docs/REPORT_${DEVICE_ID}_${START_DATE}_to_${END_DATE}.json`);
    const mdPath = path.resolve(`docs/REPORT_${DEVICE_ID}_${START_DATE}_to_${END_DATE}.md`);
    fs.writeFileSync(jsonPath, JSON.stringify(fullReport, null, 2), 'utf8');

    const mdLines = [
      `# Clinical Health Intelligence Report — Device \`${DEVICE_ID}\``,
      `**Period:** ${START_DATE} to ${END_DATE} (${dailyBreakdown.length} days) | **Total MongoDB Records:** ${records.length}`,
      ``,
      `## 1. Personal Baseline Profiles (14-Day MAD Model)`,
      `| Signal | Status | Samples | Median | Normal Range (2.5×MAD) | P15 – P85 | Circadian Slots |`,
      `| :--- | :--- | ---: | ---: | :--- | :--- | :--- |`,
      ...Object.entries(baselineApiProfiles).map(([sig, b]) =>
        `| ${sig} | ${b.sufficiency?.status || 'n/a'} | ${b.stats?.count || 0} | ${b.normalRange?.median ?? '—'} | ${b.normalRange?.lowerBound} – ${b.normalRange?.upperBound} | ${b.normalRange?.p15} – ${b.normalRange?.p85} | ${b.sufficiency?.sufficientCircadianSlots || 0}/4 |`
      ),
      ``,
      `## 2. SBAR Clinical Handoff`,
      `- **Risk Level:** ${sbarReport.riskAssessment?.riskLevel} (Score: ${sbarReport.riskAssessment?.compositeRiskScore}/100)`,
      `- **Situation:** ${sbarReport.sbar?.situation}`,
      `- **Background:** ${sbarReport.sbar?.background}`,
      `- **Assessment:** ${sbarReport.sbar?.assessment}`,
      `- **Recommendation:** ${sbarReport.sbar?.recommendation}`,
      ``,
      `## 3. Day-by-Day Real Telemetry Summary (${START_DATE} .. ${END_DATE})`,
      `| Date | Records | HR Samples | HR Median | SpO₂ Median | Temp Median | HRV Median | BP Median | Max Steps |`,
      `| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- | ---: |`,
      ...dailyBreakdown.map(d =>
        `| ${d.date} | ${d.totalRecords} | ${d.hrCount} | ${d.hrMedian ?? '—'} | ${d.spo2Median ?? '—'} | ${d.tempMedian ?? '—'} | ${d.hrvMedian ?? '—'} | ${d.bpMedian ?? '—'} | ${d.maxSteps ?? '—'} |`
      ),
      ``,
      `> *Generated directly from live MongoDB collection \`iwown_health.share_health_samples_all_devices\`.*`
    ];
    fs.writeFileSync(mdPath, mdLines.join('\n'), 'utf8');

    console.log(`Saved JSON report: ${jsonPath}`);
    console.log(`Saved Markdown report: ${mdPath}`);
    console.log(`Total records: ${records.length} | Days: ${dailyBreakdown.length}`);
  } finally {
    await store.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

