/**
 * @file patient-view-intelligence.test.js
 * @description Tests for clinically accurate Patient & Caregiver view calculations.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectDaytimeInactivityEpisodes,
  computePatientViewIntelligence
} from '../src/core/patient-view-intelligence.js';

test('detectDaytimeInactivityEpisodes — ignores off-wrist/charging and flags true on-wrist inactivity', () => {
  const offWristRecords = [
    { timestamp: '2026-11-20T10:00:00Z', is_on_wrist: false, charging: true, signals: { STEPS: 0 } },
    { timestamp: '2026-11-20T11:00:00Z', is_on_wrist: false, charging: true, signals: { STEPS: 0 } }
  ];
  assert.equal(detectDaytimeInactivityEpisodes(offWristRecords).length, 0);

  const onWristInactivity = [
    { timestamp: '2026-11-20T10:00:00Z', is_on_wrist: true, charging: false, signals: { STEPS: 0 } },
    { timestamp: '2026-11-20T10:50:00Z', is_on_wrist: true, charging: false, signals: { STEPS: 0 } }
  ];
  const eps = detectDaytimeInactivityEpisodes(onWristInactivity);
  assert.equal(eps.length, 1);
  assert.equal(eps[0].durationMinutes, 50);
  assert.equal(eps[0].priority, 'MEDIUM');
});

test('computePatientViewIntelligence — computes Vitals, Mobility, Trend Band, Weekly Summary & honest pending states', () => {
  const records = [];
  for (let d = 1; d <= 14; d++) {
    const dateStr = `2026-11-${String(d).padStart(2, '0')}`;
    records.push({
      timestamp: `${dateStr}T09:00:00Z`,
      is_on_wrist: true,
      charging: false,
      signals: {
        RESTING_HR: d === 14 ? 115 : 70 + (d % 3),
        SPO2: 98,
        TEMPERATURE: 36.6,
        DAILY_STEPS: d <= 7 ? 3000 : 4200,
        STEPS: 120
      },
      extras: { distance_m: 2800, calories_kcal: 220 }
    });
  }

  const view = computePatientViewIntelligence({
    patient: { id: '860132065690232', nickname: 'IWOWN 860132065690232' },
    records
  });

  assert.equal(view.patient.id, '860132065690232');
  assert.ok(view.vitalsOverview.RESTING_HR);
  assert.equal(view.vitalsOverview.SPO2.statusLabel, 'Normal');
  assert.ok(view.overallStatus.mobilityScore > 0);
  assert.equal(view.activitySummary.steps, 4200);
  assert.equal(view.activitySummary.distanceKm, 2.8);
  assert.equal(view.trendChart.dates.length, 14);
  assert.ok(view.weeklySummary.length >= 3);
  assert.equal(view.pendingCollections.sleep.available, false);
  assert.equal(view.pendingCollections.sos.available, false);
  assert.equal(view.pendingCollections.location.available, false);
});

