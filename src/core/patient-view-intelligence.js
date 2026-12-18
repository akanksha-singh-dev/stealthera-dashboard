/**
 * @file patient-view-intelligence.js
 * @description Clinically & technically accurate intelligence engine for the
 * StealthEra Clinical Patient View and Caregiver View.
 * Strictly computes metrics from observed telemetry and NEVER fabricates missing
 * collections (sleep_results, gnss_tracks, alarms, sos_calls, routine logs).
 */

import { BaselineEngine } from './baseline-engine.js';
import { DeviationDetector } from './deviation-detector.js';
import { BASELINE_POLICY_CONFIG } from './baseline-config.js';

function median(arr) {
  if (!arr || arr.length === 0) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 !== 0 ? s[mid] : Number(((s[mid - 1] + s[mid]) / 2).toFixed(2));
}

function getLatestSignalValue(records, signalKey) {
  for (let i = records.length - 1; i >= 0; i--) {
    const val = records[i]?.signals?.[signalKey];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return { value: val, timestamp: records[i].timestamp };
    }
  }
  return null;
}

/**
 * Detects daytime unusual inactivity episodes ONLY when the watch is confirmed worn
 * and not charging/offline, preventing false alerts during off-wrist or sleep hours.
 */
export function detectDaytimeInactivityEpisodes(records = [], options = {}) {
  const startHour = options.daytimeStartHour ?? 8;
  const endHour = options.daytimeEndHour ?? 20;
  const minMediumMinutes = options.minMediumMinutes ?? 45;
  const minHighMinutes = options.minHighMinutes ?? 70;

  const episodes = [];
  let streakStart = null;
  let streakEnd = null;
  let prevSteps = null;

  for (const r of records) {
    const ts = new Date(r.timestamp);
    if (Number.isNaN(ts.getTime())) continue;

    const hour = ts.getUTCHours();
    const isDaytime = hour >= startHour && hour < endHour;
    const isWorn = r.is_on_wrist !== false && r.quality?.wear_state !== 'off_wrist' && r.quality?.wear_state !== 'not_worn';
    const isChargingOrOffline = r.charging === true || r.quality?.charging === true || r.quality?.device_offline === true;

    const curSteps = r.signals?.DAILY_STEPS;
    const stepDelta = r.signals?.STEPS !== undefined
      ? r.signals.STEPS
      : (typeof curSteps === 'number' && typeof prevSteps === 'number' && curSteps >= prevSteps ? curSteps - prevSteps : null);

    if (typeof curSteps === 'number') prevSteps = curSteps;

    if (!isDaytime || !isWorn || isChargingOrOffline || stepDelta === null) {
      if (streakStart && streakEnd) {
        const mins = Math.round((streakEnd - streakStart) / 60000);
        if (mins >= minMediumMinutes) {
          episodes.push({
            detectedAt: streakStart.toISOString(),
            endedAt: streakEnd.toISOString(),
            durationMinutes: mins,
            priority: mins >= minHighMinutes ? 'HIGH' : 'MEDIUM',
            title: 'Unusual Inactivity Detected',
            detail: `No significant movement detected for ${mins} mins while device worn.`
          });
        }
      }
      streakStart = null;
      streakEnd = null;
      continue;
    }

    if (stepDelta === 0) {
      if (!streakStart) streakStart = ts;
      streakEnd = ts;
    } else {
      if (streakStart && streakEnd) {
        const mins = Math.round((streakEnd - streakStart) / 60000);
        if (mins >= minMediumMinutes) {
          episodes.push({
            detectedAt: streakStart.toISOString(),
            endedAt: streakEnd.toISOString(),
            durationMinutes: mins,
            priority: mins >= minHighMinutes ? 'HIGH' : 'MEDIUM',
            title: 'Unusual Inactivity Detected',
            detail: `No significant movement detected for ${mins} mins while device worn.`
          });
        }
      }
      streakStart = null;
      streakEnd = null;
    }
  }

  if (streakStart && streakEnd) {
    const mins = Math.round((streakEnd - streakStart) / 60000);
    if (mins >= minMediumMinutes) {
      episodes.push({
        detectedAt: streakStart.toISOString(),
        endedAt: streakEnd.toISOString(),
        durationMinutes: mins,
        priority: mins >= minHighMinutes ? 'HIGH' : 'MEDIUM',
        title: 'Unusual Inactivity Detected',
        detail: `No significant movement detected for ${mins} mins while device worn.`
      });
    }
  }

  return episodes;
}

/**
 * Computes comprehensive Clinical & Caregiver view intelligence from real telemetry.
 */
export function computePatientViewIntelligence({ patient = {}, records = [], extraCollections = {} } = {}) {
  const baselineEngine = new BaselineEngine();
  const deviationDetector = new DeviationDetector();

  const sorted = [...(records || [])]
    .filter(r => r && r.timestamp)
    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

  const lastRecord = sorted[sorted.length - 1] || null;
  const lastSyncIso = lastRecord?.timestamp || null;

  // Build time series per signal
  const seriesBySignal = {};
  const byDate = {};
  for (const r of sorted) {
    const dateStr = r.timestamp.slice(0, 10);
    if (!byDate[dateStr]) byDate[dateStr] = [];
    byDate[dateStr].push(r);

    for (const [sig, val] of Object.entries(r.signals || {})) {
      if (typeof val !== 'number' || !Number.isFinite(val)) continue;
      if (!seriesBySignal[sig]) seriesBySignal[sig] = [];
      seriesBySignal[sig].push({ timestamp: r.timestamp, value: val });
    }
  }

  const allDates = Object.keys(byDate).sort();
  const latestDate = allDates[allDates.length - 1] || null;

  // 1. Personal Baselines & Vitals Overview
  const vitalsKeys = ['RESTING_HR', 'SPO2', 'FATIGUE_SCORE', 'TEMPERATURE', 'SYSTOLIC_BP', 'DIASTOLIC_BP', 'HRV'];
  const baselineProfiles = {};
  const vitalsOverview = {};
  const attentionCards = [];

  for (const key of vitalsKeys) {
    const ts = seriesBySignal[key] || [];
    if (ts.length === 0) continue;
    const profile = baselineEngine.buildMetricBaselineProfile(ts, { signalName: key });
    baselineProfiles[key] = profile;

    const latest = getLatestSignalValue(sorted, key);
    if (!latest) continue;

    const dev = deviationDetector.detectAcuteDeviation(latest.value, profile);
    vitalsOverview[key] = {
      value: latest.value,
      timestamp: latest.timestamp,
      baselineMedian: profile.normalRange.median,
      normalRange: [profile.normalRange.lowerBound, profile.normalRange.upperBound],
      severity: dev.severity,
      statusLabel: dev.severity === 'NORMAL' ? 'Normal' : dev.severity === 'MILD' ? 'Mild Shift' : dev.severity,
      zScore: dev.zScore,
      sufficiencyStatus: profile.sufficiency.status
    };

    if (dev.severity === 'WARNING' || dev.severity === 'CRITICAL') {
      attentionCards.push({
        priority: dev.severity === 'CRITICAL' ? 'HIGH' : 'MEDIUM',
        timestamp: latest.timestamp,
        title: `${key.replace(/_/g, ' ')} ${dev.direction === 'HIGH' ? 'Elevated' : 'Depressed'}`,
        whatChanged: `Observed ${latest.value} vs personal baseline median ${profile.normalRange.median} (Z=${dev.zScore})`,
        suggestedFollowUp: 'Review patient trend, verify sensor wear/contact, and confirm symptoms.'
      });
    }
  }

  // 2. Activity Summary (latest day) + Hourly Steps Bar Chart
  const latestDayRecords = latestDate ? (byDate[latestDate] || []) : [];
  const hourlySteps = Array(24).fill(0);
  let latestDaySteps = 0;
  let latestDayDistanceM = 0;
  let latestDayCalories = 0;
  let activeMinutes = 0;
  let prevDayCumSteps = null;

  for (const r of latestDayRecords) {
    const hrIdx = new Date(r.timestamp).getUTCHours();
    const cumSteps = r.signals?.DAILY_STEPS;
    let delta = r.signals?.STEPS;
    if (delta === undefined && typeof cumSteps === 'number' && typeof prevDayCumSteps === 'number' && cumSteps >= prevDayCumSteps) {
      delta = cumSteps - prevDayCumSteps;
    }
    if (typeof cumSteps === 'number') {
      latestDaySteps = Math.max(latestDaySteps, cumSteps);
      prevDayCumSteps = cumSteps;
    }
    if (typeof delta === 'number' && delta > 0 && delta <= 500) {
      hourlySteps[hrIdx] += delta;
      activeMinutes += 1;
    }
    if (typeof r.extras?.distance_m === 'number') latestDayDistanceM = Math.max(latestDayDistanceM, r.extras.distance_m);
    if (typeof r.extras?.calories_kcal === 'number') latestDayCalories = Math.max(latestDayCalories, r.extras.calories_kcal);
  }

  // 3. Mobility Score (0-100) comparing recent 7d daily steps vs personal 14d baseline
  const dailyStepTotals = allDates.map(d => {
    const vals = (byDate[d] || []).map(r => r.signals?.DAILY_STEPS).filter(v => typeof v === 'number');
    return { date: d, steps: vals.length ? Math.max(...vals) : null };
  }).filter(x => x.steps !== null);

  let mobilityScore = null;
  let mobilityDeltaPts = null;
  let mobilityStatus = dailyStepTotals.length ? 'Stable' : 'Insufficient Data';
  if (dailyStepTotals.length >= 2) {
    const recent7 = dailyStepTotals.slice(-7).map(x => x.steps);
    const prior7 = dailyStepTotals.slice(-14, -7).map(x => x.steps);
    const baseMed = median(dailyStepTotals.map(x => x.steps)) || 1;
    const recentMean = recent7.reduce((a, b) => a + b, 0) / recent7.length;
    mobilityScore = Math.min(100, Math.max(0, Math.round((recentMean / Math.max(baseMed, 1000)) * 75)));
    if (prior7.length >= 2) {
      const priorMean = prior7.reduce((a, b) => a + b, 0) / prior7.length;
      const priorScore = Math.min(100, Math.max(0, Math.round((priorMean / Math.max(baseMed, 1000)) * 75)));
      mobilityDeltaPts = mobilityScore - priorScore;
      mobilityStatus = mobilityDeltaPts >= 3 ? 'Improving' : mobilityDeltaPts <= -5 ? 'Reduced' : 'Stable';
    }
  }

  // 4. Daytime Inactivity Detection (on-wrist & non-charging gated)
  const inactivityEpisodes = detectDaytimeInactivityEpisodes(latestDayRecords);
  for (const ep of inactivityEpisodes.slice(-2)) {
    attentionCards.push({
      priority: ep.priority,
      timestamp: ep.detectedAt,
      title: ep.title,
      whatChanged: ep.detail,
      suggestedFollowUp: 'Verify patient comfort and movement if worn continuously.'
    });
  }

  // 5. Recovery / Longitudinal Band Chart (defaults to RESTING_HR, or DAILY_STEPS if HR absent)
  const chartSignal = (seriesBySignal.RESTING_HR?.length >= 3) ? 'RESTING_HR' : 'DAILY_STEPS';
  const chartProfile = baselineProfiles[chartSignal] || null;
  const chartLower = chartProfile?.normalRange?.lowerBound ?? null;
  const chartUpper = chartProfile?.normalRange?.upperBound ?? null;
  const chartMedian = chartProfile?.normalRange?.median ?? null;
  const chartMad = chartProfile?.stats?.mad ?? 0;

  const trendDates = allDates.slice(-30);
  const trendObserved = [];
  const trendEma = [];
  const trendDeviations = [];
  const trendAlerts = [];
  let runningEma = null;

  for (const d of trendDates) {
    const vals = (byDate[d] || [])
      .map(r => (chartSignal === 'DAILY_STEPS' ? r.signals?.DAILY_STEPS : r.signals?.[chartSignal]))
      .filter(v => typeof v === 'number');
    const dayVal = chartSignal === 'DAILY_STEPS'
      ? (vals.length ? Math.max(...vals) : null)
      : median(vals);
    trendObserved.push(dayVal);

    if (dayVal !== null) {
      runningEma = runningEma === null
        ? dayVal
        : Number(((BASELINE_POLICY_CONFIG.emaAlpha * dayVal) + ((1 - BASELINE_POLICY_CONFIG.emaAlpha) * runningEma)).toFixed(2));
      trendEma.push(runningEma);
      const z = chartMedian !== null
        ? Math.abs(deviationDetector.calculateModifiedZScore(dayVal, chartMedian, chartMad))
        : 0;
      trendDeviations.push(z >= 2.5 ? dayVal : null);
      trendAlerts.push(z >= 3.5 ? dayVal : null);
    } else {
      trendEma.push(null);
      trendDeviations.push(null);
      trendAlerts.push(null);
    }
  }

  // 6. Weekly Summary (last 7 days vs prior 7 days)
  const weeklySummary = [];
  const compareSignals = [
    { key: 'RESTING_HR', label: 'Heart Rate', unit: 'bpm', better: 'lower' },
    { key: 'SPO2', label: 'SpO₂', unit: '%', better: 'higher' },
    { key: 'TEMPERATURE', label: 'Temperature', unit: '°C', better: 'neutral' },
    { key: 'HRV', label: 'HRV', unit: 'ms', better: 'higher' },
    { key: 'DAILY_STEPS', label: 'Mobility (Steps)', unit: 'steps', better: 'higher' }
  ];

  const recentDates = new Set(allDates.slice(-7));
  const priorDates = new Set(allDates.slice(-14, -7));

  for (const cfg of compareSignals) {
    const recentVals = [];
    const priorVals = [];
    for (const d of allDates) {
      const vals = (byDate[d] || []).map(r => r.signals?.[cfg.key]).filter(v => typeof v === 'number');
      if (!vals.length) continue;
      const dayStat = cfg.key === 'DAILY_STEPS' ? Math.max(...vals) : median(vals);
      if (recentDates.has(d)) recentVals.push(dayStat);
      else if (priorDates.has(d)) priorVals.push(dayStat);
    }
    if (recentVals.length > 0) {
      const recMed = median(recentVals);
      const priMed = median(priorVals);
      const pct = (priMed && priMed !== 0) ? Number((((recMed - priMed) / priMed) * 100).toFixed(1)) : null;
      let badge = 'Stable';
      if (pct !== null && Math.abs(pct) >= 5) {
        if (cfg.better === 'higher') badge = pct > 0 ? 'Improved' : 'Declining';
        else if (cfg.better === 'lower') badge = pct < 0 ? 'Improved' : 'Elevated';
        else badge = 'Shifted';
      }
      weeklySummary.push({
        label: cfg.label,
        currentMedian: recMed,
        unit: cfg.unit,
        percentChange: pct,
        status: priorVals.length === 0 ? 'Baseline Window' : badge
      });
    }
  }

  const anyHighAlert = attentionCards.some(c => c.priority === 'HIGH');
  const anyMedAlert = attentionCards.some(c => c.priority === 'MEDIUM');

  // 7. Wear Adherence (% of calendar days in window with valid on-wrist readings)
  let wearAdherencePct = null;
  if (allDates.length > 0) {
    const firstMs = new Date(allDates[0]).getTime();
    const lastMs = new Date(allDates[allDates.length - 1]).getTime();
    const spanDays = Math.max(1, Math.round((lastMs - firstMs) / 86400000) + 1);
    const activeWornDays = allDates.filter(d =>
      (byDate[d] || []).some(r => r.is_on_wrist !== false && r.charging !== true)
    ).length;
    wearAdherencePct = Math.min(100, Math.round((activeWornDays / spanDays) * 100));
  }

  // 8. 7-day sparklines for KPI cards
  const hrSparkline = trendDates.slice(-7).map(d => {
    const vals = (byDate[d] || []).map(r => r.signals?.RESTING_HR).filter(v => typeof v === 'number');
    return vals.length ? median(vals) : null;
  }).filter(v => v !== null);
  const stepsSparkline = dailyStepTotals.slice(-7).map(x => x.steps);
  const adherenceSparkline = trendDates.slice(-7).map(d => {
    const dayRecs = byDate[d] || [];
    const wornCount = dayRecs.filter(r => r.is_on_wrist !== false && r.charging !== true).length;
    return dayRecs.length ? Math.round((wornCount / dayRecs.length) * 100) : 0;
  });

  // Build per-signal trend charts so the chart metric dropdown can switch dynamically
  const buildTrendSeries = (sigKey) => {
    const prof = baselineProfiles[sigKey] || null;
    const lo = prof?.normalRange?.lowerBound ?? null;
    const hi = prof?.normalRange?.upperBound ?? null;
    const med = prof?.normalRange?.median ?? null;
    const mad = prof?.stats?.mad ?? 0;
    const obs = [];
    const ema = [];
    const devs = [];
    const alts = [];
    let rEma = null;
    for (const d of trendDates) {
      const vals = (byDate[d] || [])
        .map(r => (sigKey === 'DAILY_STEPS' ? r.signals?.DAILY_STEPS : r.signals?.[sigKey]))
        .filter(v => typeof v === 'number');
      const v = sigKey === 'DAILY_STEPS' ? (vals.length ? Math.max(...vals) : null) : median(vals);
      obs.push(v);
      if (v !== null) {
        rEma = rEma === null ? v : Number(((BASELINE_POLICY_CONFIG.emaAlpha * v) + ((1 - BASELINE_POLICY_CONFIG.emaAlpha) * rEma)).toFixed(2));
        ema.push(rEma);
        const z = med !== null ? Math.abs(deviationDetector.calculateModifiedZScore(v, med, mad)) : 0;
        devs.push(z >= 2.5 ? v : null);
        alts.push(z >= 3.5 ? v : null);
      } else {
        ema.push(null); devs.push(null); alts.push(null);
      }
    }
    return {
      signalKey: sigKey,
      dates: trendDates,
      observed: obs,
      emaTrend: ema,
      baselineLower: trendDates.map(() => lo),
      baselineUpper: trendDates.map(() => hi),
      deviations: devs,
      alerts: alts
    };
  };

  const trendChartsBySignal = {};
  for (const sigKey of ['RESTING_HR', 'DAILY_STEPS', 'SPO2', 'HRV', 'TEMPERATURE']) {
    if ((seriesBySignal[sigKey] || []).length > 0) {
      trendChartsBySignal[sigKey] = buildTrendSeries(sigKey);
    }
  }

  return {
    patient: {
      id: patient.id || lastRecord?.patientId || 'UNKNOWN',
      name: patient.nickname || patient.name || `Device ${patient.id || 'UNKNOWN'}`,
      deviceModel: patient.model || 'IWOWN-Watch',
      lastSyncedAt: lastSyncIso,
      isOnline: lastRecord ? !lastRecord.quality?.device_offline : false,
      batteryPercent: lastRecord?.quality?.battery_percent ?? patient.battery ?? null
    },
    overallStatus: {
      safetyStatus: anyHighAlert ? 'Attention Needed' : anyMedAlert ? 'Monitor' : 'Stable',
      safetyNote: anyHighAlert ? 'Active high-priority finding' : anyMedAlert ? 'Minor deviation detected' : 'No immediate risks',
      baselineStatus: anyHighAlert || anyMedAlert ? 'Deviation detected' : 'Within expected range',
      baselineWindowDays: allDates.length,
      mobilityStatus,
      mobilityScore,
      mobilityDeltaPts,
      wearAdherencePct
    },
    sparklines: {
      hr: hrSparkline,
      steps: stepsSparkline,
      adherence: adherenceSparkline
    },
    vitalsOverview,
    activitySummary: {
      date: latestDate,
      steps: latestDaySteps,
      distanceKm: latestDayDistanceM > 0 ? Number((latestDayDistanceM / 1000).toFixed(2)) : null,
      caloriesKcal: latestDayCalories > 0 ? Math.round(latestDayCalories) : null,
      activeMinutes,
      hourlySteps
    },
    trendChart: {
      signalKey: chartSignal,
      dates: trendDates,
      observed: trendObserved,
      emaTrend: trendEma,
      baselineLower: trendDates.map(() => chartLower),
      baselineUpper: trendDates.map(() => chartUpper),
      deviations: trendDeviations,
      alerts: trendAlerts
    },
    trendChartsBySignal,
    weeklySummary,
    attentionCards,
    recentEvents: attentionCards.slice(0, 5),
    pendingCollections: {
      sleep: { available: Boolean(extraCollections.sleepResults?.length), reason: 'Awaiting sleep_results collection access' },
      respiratory: { available: false, reason: 'Requires sleep_results.respiratory_avg' },
      location: { available: Boolean(extraCollections.gnssTracks?.length), reason: 'Awaiting gnss_tracks / geofence_events access' },
      sos: { available: Boolean(extraCollections.sosCalls?.length), reason: 'Awaiting alarms / sos_calls access' },
      routineAdherence: { available: false, reason: 'Requires patient onboarding routine & check-in logs' }
    }
  };
}

