/**
 * @file caregiver-intelligence.js
 * @description TRUST AI — Caregiver Longitudinal Intelligence Layer.
 * Translates personal baselines and multi-signal telemetry into 5 caregiver-friendly states
 * (Stable, Improving, Change observed, Worth checking, Not enough data),
 * enforces comparable-context comparisons, and builds the 5-section "Daily Health at a Glance" report.
 */

import { BaselineEngine } from './baseline-engine.js';
import { DeviationDetector } from './deviation-detector.js';
import { isSignalArtifact } from './baseline-config.js';

export const CAREGIVER_STATES = {
  STABLE: 'Stable',
  IMPROVING: 'Improving',
  CHANGE_OBSERVED: 'Change observed',
  WORTH_CHECKING: 'Worth checking',
  NOT_ENOUGH_DATA: 'Not enough data'
};

function mean(arr) {
  if (!arr || arr.length === 0) return null;
  return Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2));
}

function median(arr) {
  if (!arr || arr.length === 0) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 !== 0 ? s[m] : Number(((s[m - 1] + s[m]) / 2).toFixed(2));
}

function pctChange(current, baseline) {
  if (current === null || baseline === null || baseline === 0) return null;
  return Number((((current - baseline) / baseline) * 100).toFixed(1));
}

function isRecordWornAndOnline(r) {
  if (!r) return false;
  const charging = r.charging === true || r.quality?.charging === true;
  const offline = r.quality?.device_offline === true || r.device_offline === true;
  const offWrist = r.is_on_wrist === false || r.wear_state === 'off_wrist' || r.wear_state === 'not_worn'
    || r.quality?.wear_state === 'off_wrist' || r.quality?.wear_state === 'not_worn';
  return !charging && !offline && !offWrist;
}

function isRecordResting(r) {
  const state = (r.activity_state || r.state || '').toLowerCase();
  if (state === 'active' || state === 'exercise' || state === 'walking' || state === 'running') return false;
  if (state === 'resting' || state === 'sleeping' || state === 'sedentary') return true;
  const stepRate = r.signals?.STEPS ?? r.steps_per_minute;
  if (typeof stepRate === 'number') return stepRate <= 5;
  return true;
}

function hasPoorPpgContact(r) {
  const ppg = r.ppg_contact_quality ?? r.quality?.ppg_contact_quality ?? r.contact_quality;
  const qScore = r.quality?.signal_quality_score ?? r.quality?.score ?? r.signal_quality_score;
  if (typeof ppg === 'number' && ppg < 0.5) return true;
  if (typeof qScore === 'number' && qScore < 50) return true;
  if (r.poor_contact === true) return true;
  return false;
}

/**
 * Module 1: Monitoring Quality & Adherence
 * Separates device non-wear, charging, poor contact, and missingness from health changes.
 */
export function evaluateMonitoringQualityAndAdherence(records = [], options = {}) {
  const minQualifiedDays = options.minQualifiedDays ?? 5;
  const minRecordsPerQualifiedDay = options.minRecordsPerQualifiedDay ?? 6;
  const minCoveragePct = options.minCoveragePct ?? 60;

  const totalRecords = records.length;
  const validHoursSet = new Set();
  const byDate = {};
  let wornRecords = 0;
  let chargingRecords = 0;
  let offWristRecords = 0;
  let poorContactRecords = 0;

  for (const r of records) {
    if (!r?.timestamp) continue;
    const dateStr = r.timestamp.slice(0, 10);
    const hourKey = r.timestamp.slice(0, 13);
    if (!byDate[dateStr]) byDate[dateStr] = { total: 0, worn: 0 };
    byDate[dateStr].total++;

    if (r.charging === true || r.quality?.charging === true) chargingRecords++;
    if (r.is_on_wrist === false || r.wear_state === 'off_wrist' || r.wear_state === 'not_worn' || r.quality?.wear_state === 'off_wrist' || r.quality?.wear_state === 'not_worn') {
      offWristRecords++;
    }
    if (hasPoorPpgContact(r)) poorContactRecords++;

    if (isRecordWornAndOnline(r)) {
      wornRecords++;
      byDate[dateStr].worn++;
      validHoursSet.add(hourKey);
    }
  }

  const dates = Object.keys(byDate).sort();
  const spanDays = dates.length >= 2
    ? Math.max(1, Math.round((new Date(dates[dates.length - 1]) - new Date(dates[0])) / 86400000) + 1)
    : dates.length;
  const qualifiedDays = dates.filter(d => byDate[d].worn >= minRecordsPerQualifiedDay).length;
  const wearCoveragePct = totalRecords > 0 ? Math.round((wornRecords / totalRecords) * 100) : 0;
  const dayAdherencePct = spanDays > 0 ? Math.min(100, Math.round((qualifiedDays / spanDays) * 100)) : 0;
  const isBaselineUpdateAllowed = qualifiedDays >= minQualifiedDays && wearCoveragePct >= minCoveragePct;

  return {
    module: 'Monitoring Quality & Adherence',
    state: isBaselineUpdateAllowed ? CAREGIVER_STATES.STABLE : CAREGIVER_STATES.NOT_ENOUGH_DATA,
    totalRecords,
    wornRecords,
    chargingRecords,
    offWristRecords,
    poorContactRecords,
    validHoursCount: validHoursSet.size,
    qualifiedDays,
    spanDays,
    wearCoveragePct,
    dayAdherencePct,
    isBaselineUpdateAllowed,
    message: isBaselineUpdateAllowed
      ? `Reliable monitoring across ${qualifiedDays} qualified days (${validHoursSet.size} valid hours, ${wearCoveragePct}% worn).`
      : 'There is not enough reliable data to update this baseline yet.'
  };
}

/**
 * Module 2: Cardiac Pattern Intelligence (Comparable-Context Resting HR & HRV)
 * Strictly avoids labelling HR/HRV shifts as stress, burnout, or cardiac diagnoses.
 */
export function evaluateCardiacPattern(records = [], baselineProfiles = {}, options = {}) {
  const restingHrSeries = [];
  const activeHrSeries = [];
  const hrvSeries = [];

  for (const r of records) {
    if (!isRecordWornAndOnline(r) || hasPoorPpgContact(r)) continue;
    const hr = r.signals?.RESTING_HR ?? r.heart_rate_bpm;
    const hrv = r.signals?.HRV ?? r.hrv_rmssd_ms;

    if (typeof hr === 'number' && !isSignalArtifact('RESTING_HR', hr)) {
      if (isRecordResting(r)) restingHrSeries.push({ timestamp: r.timestamp, value: hr });
      else activeHrSeries.push({ timestamp: r.timestamp, value: hr });
    }
    if (typeof hrv === 'number' && !isSignalArtifact('HRV', hrv) && isRecordResting(r)) {
      hrvSeries.push({ timestamp: r.timestamp, value: hrv });
    }
  }

  if (restingHrSeries.length < 3) {
    return {
      module: 'Cardiac Pattern Intelligence',
      state: CAREGIVER_STATES.NOT_ENOUGH_DATA,
      caregiverMessage: 'Not enough resting heart rate observations in comparable windows for a fair check.'
    };
  }

  // Split into baseline (prior) vs recent comparable window (last 7 days vs prior, or 2nd half vs 1st half)
  const sortedDates = [...new Set(restingHrSeries.map(p => p.timestamp.slice(0, 10)))].sort();
  const splitIdx = sortedDates.length >= 4 ? Math.floor(sortedDates.length / 2) : Math.max(1, sortedDates.length - 1);
  const priorDates = new Set(sortedDates.slice(0, splitIdx));
  const recentDates = new Set(sortedDates.slice(splitIdx));

  const priorRhr = restingHrSeries.filter(p => priorDates.has(p.timestamp.slice(0, 10))).map(p => p.value);
  const recentRhr = restingHrSeries.filter(p => recentDates.has(p.timestamp.slice(0, 10))).map(p => p.value);
  const priorHrv = hrvSeries.filter(p => priorDates.has(p.timestamp.slice(0, 10))).map(p => p.value);
  const recentHrv = hrvSeries.filter(p => recentDates.has(p.timestamp.slice(0, 10))).map(p => p.value);
  const activeHrMean = mean(activeHrSeries.map(p => p.value));

  const baseRhrMean = baselineProfiles?.RESTING_HR?.stats?.mean ?? mean(priorRhr);
  const curRhrMean = mean(recentRhr);
  const rhrDelta = (curRhrMean !== null && baseRhrMean !== null) ? Number((curRhrMean - baseRhrMean).toFixed(1)) : 0;

  const baseHrvMean = baselineProfiles?.HRV?.stats?.mean ?? mean(priorHrv);
  const curHrvMean = mean(recentHrv);
  const hrvDelta = (curHrvMean !== null && baseHrvMean !== null) ? Number((curHrvMean - baseHrvMean).toFixed(1)) : 0;

  const rhrElevated = rhrDelta >= (options.minRhrDeltaBpm ?? 3.0) && recentDates.size >= 2;
  const hrvSuppressed = baseHrvMean !== null && curHrvMean !== null && hrvDelta <= -(options.minHrvDropMs ?? 5.0) && recentDates.size >= 2;
  const activeHrSpikedOnly = !rhrElevated && activeHrMean !== null && baseRhrMean !== null && (activeHrMean - baseRhrMean) >= 15;

  let state = CAREGIVER_STATES.STABLE;
  let caregiverMessage = 'Resting heart rate and HRV remain broadly within the person\'s usual pattern.';

  if (rhrElevated && hrvSuppressed) {
    state = CAREGIVER_STATES.WORTH_CHECKING;
    caregiverMessage = 'Two measures have shifted from the usual pattern. Consider checking in and reviewing the person\'s recent routine.';
  } else if (rhrElevated) {
    state = CAREGIVER_STATES.CHANGE_OBSERVED;
    caregiverMessage = 'Resting heart rate is higher than the person\'s usual pattern. It may be useful to check recent activity, symptoms or changes in routine.';
  } else if (activeHrSpikedOnly) {
    state = CAREGIVER_STATES.STABLE;
    caregiverMessage = 'The higher heart rate coincides with more activity; resting heart rate remains broadly consistent.';
  }

  return {
    module: 'Cardiac Pattern Intelligence',
    state,
    restingHrBaselineMean: baseRhrMean,
    restingHrCurrentMean: curRhrMean,
    restingHrDeltaBpm: rhrDelta,
    activeHrMean,
    hrvBaselineMean: baseHrvMean,
    hrvCurrentMean: curHrvMean,
    hrvDeltaMs: hrvDelta,
    comparableDaysCount: sortedDates.length,
    caregiverMessage
  };
}

/**
 * Module 3: Mobility & Activity Intelligence
 * Checks wear-time & charging before interpreting lower activity; compares equivalent periods.
 */
export function evaluateMobilityAndActivity(records = [], qualitySummary = {}) {
  const byDate = {};
  for (const r of records) {
    if (!r?.timestamp) continue;
    const d = r.timestamp.slice(0, 10);
    if (!byDate[d]) byDate[d] = { steps: [], wornCount: 0, totalCount: 0 };
    byDate[d].totalCount++;
    if (isRecordWornAndOnline(r)) {
      byDate[d].wornCount++;
      const s = r.signals?.DAILY_STEPS;
      if (typeof s === 'number' && s >= 0) byDate[d].steps.push(s);
    }
  }

  const days = Object.keys(byDate).sort().filter(d => byDate[d].steps.length > 0);
  if (days.length < 4) {
    return {
      module: 'Mobility & Activity Intelligence',
      state: CAREGIVER_STATES.NOT_ENOUGH_DATA,
      caregiverMessage: 'Not enough worn activity days to compare mobility over equivalent periods.'
    };
  }

  const mid = Math.floor(days.length / 2);
  const priorDaily = days.slice(0, mid).map(d => Math.max(...byDate[d].steps));
  const recentDaily = days.slice(mid).map(d => Math.max(...byDate[d].steps));
  const priorAvg = mean(priorDaily);
  const recentAvg = mean(recentDaily);
  const pct = pctChange(recentAvg, priorAvg);

  let state = CAREGIVER_STATES.STABLE;
  let caregiverMessage = 'Daily movement and step counts are broadly consistent with the person\'s usual pattern.';

  if (pct !== null && pct >= 10) {
    state = CAREGIVER_STATES.IMPROVING;
    caregiverMessage = 'Mobility indicators have improved compared with the previous period.';
  } else if (pct !== null && pct <= -15) {
    state = CAREGIVER_STATES.WORTH_CHECKING;
    const lowWearNote = (qualitySummary.offWristRecords > 0 || qualitySummary.chargingRecords > 0)
      ? ' It may be worth confirming the device was worn and asking whether the person\'s routine or mobility has changed.'
      : ' It may be worth asking whether the person\'s routine or mobility has changed.';
    caregiverMessage = `Activity has been lower than usual.${lowWearNote}`;
  }

  return {
    module: 'Mobility & Activity Intelligence',
    state,
    priorPeriodAvgSteps: priorAvg,
    recentPeriodAvgSteps: recentAvg,
    percentChange: pct,
    daysCompared: days.length,
    caregiverMessage
  };
}

/**
 * Checks SpO2 quality & repeat-reading confirmation (Doc Scenario 6),
 * plus night-time respiratory vs missing sleep-session handling (Doc Scenario 5).
 */
export function evaluateOxygenAndRespiratorySafety(records = [], options = {}) {
  const spo2Readings = [];
  const lowPoorContact = [];
  const nightRrValues = [];

  for (const r of records) {
    const spo2 = r.signals?.SPO2 ?? r.spo2_percent ?? r.spo2_pct;
    const rr = r.signals?.RESPIRATORY_RATE ?? r.respiratory_rate_bpm;
    const poorContact = hasPoorPpgContact(r);

    if (typeof spo2 === 'number' && !isSignalArtifact('SPO2', spo2)) {
      if (spo2 < 93 && poorContact) {
        lowPoorContact.push({ timestamp: r.timestamp, value: spo2 });
      } else if (!poorContact && isRecordWornAndOnline(r)) {
        spo2Readings.push({ timestamp: r.timestamp, value: spo2 });
      }
    }

    if (typeof rr === 'number' && !isSignalArtifact('RESPIRATORY_RATE', rr) && !poorContact) {
      const hrUtc = new Date(r.timestamp).getUTCHours();
      if (hrUtc >= 0 && hrUtc < 6) nightRrValues.push(rr);
    }
  }

  const spo2Result = lowPoorContact.length > 0 && spo2Readings.filter(x => x.value < 93).length < 2
    ? {
        state: CAREGIVER_STATES.CHANGE_OBSERVED,
        unconfirmedLowReading: true,
        caregiverMessage: 'This reading could not be confirmed. Check the device fit and repeat the measurement.'
      }
    : {
        state: spo2Readings.length > 0 ? CAREGIVER_STATES.STABLE : CAREGIVER_STATES.NOT_ENOUGH_DATA,
        unconfirmedLowReading: false,
        averageSpo2: mean(spo2Readings.map(x => x.value)),
        caregiverMessage: spo2Readings.length > 0
          ? 'Quality-checked SpO₂ observations remain within the usual pattern.'
          : 'Not enough quality-checked SpO₂ readings available.'
      };

  const hasSleepSessions = Boolean(options.sleepSessions && options.sleepSessions.length > 0);
  const rrBaseline = options.respiratoryBaselineMean ?? 15;
  const curNightRr = mean(nightRrValues);
  const rrChanged = curNightRr !== null && Math.abs(curNightRr - rrBaseline) >= 2.0;

  const respiratoryResult = rrChanged && !hasSleepSessions
    ? {
        state: CAREGIVER_STATES.CHANGE_OBSERVED,
        sleepDataComplete: false,
        caregiverMessage: 'Night-time respiratory observations differ from the usual pattern; sleep information is incomplete.'
      }
    : {
        state: curNightRr !== null ? CAREGIVER_STATES.STABLE : CAREGIVER_STATES.NOT_ENOUGH_DATA,
        sleepDataComplete: hasSleepSessions,
        averageNightRr: curNightRr,
        caregiverMessage: curNightRr !== null
          ? 'Night-time respiratory observations are consistent with the usual pattern.'
          : 'Respiratory rate observations not available in this dataset.'
      };

  return { spo2Result, respiratoryResult };
}

/**
 * Generates the 5-Section One-Page "Daily Health at a Glance" Report + Extra Indicators.
 */
export function generateDailyHealthAtAGlanceReport({
  patient = {},
  records = [],
  reportingDate = null,
  sleepSessions = []
} = {}) {
  const baselineEngine = new BaselineEngine();
  const sorted = [...records].filter(r => r?.timestamp).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  const allDates = [...new Set(sorted.map(r => r.timestamp.slice(0, 10)))].sort();
  const targetDate = reportingDate || allDates[allDates.length - 1] || null;

  const baselineProfiles = {};
  const simpleIndicators = {};
  const restingOnlyKeys = new Set(['RESTING_HR', 'HRV', 'RESPIRATORY_RATE']);
  const vitalsKeys = ['RESTING_HR', 'HRV', 'SPO2', 'TEMPERATURE', 'RESPIRATORY_RATE'];

  const quality = evaluateMonitoringQualityAndAdherence(sorted);

  for (const key of vitalsKeys) {
    const cleanSeries = sorted
      .filter(r => {
        if (!isRecordWornAndOnline(r) || hasPoorPpgContact(r)) return false;
        if (typeof r.signals?.[key] !== 'number') return false;
        if (restingOnlyKeys.has(key) && !isRecordResting(r)) return false;
        return true;
      })
      .map(r => ({ timestamp: r.timestamp, value: r.signals[key] }));
    if (cleanSeries.length === 0) continue;

    // Prefer prior days for established baseline when >= 2 prior days exist; otherwise all clean points
    const priorSeries = targetDate
      ? cleanSeries.filter(p => p.timestamp.slice(0, 10) < targetDate)
      : [];
    const priorDatesCount = new Set(priorSeries.map(p => p.timestamp.slice(0, 10))).size;
    const baselineInput = priorDatesCount >= 2 ? priorSeries : cleanSeries;

    const prof = baselineEngine.buildMetricBaselineProfile(baselineInput, { signalName: key });
    baselineProfiles[key] = prof;

    const targetPoints = cleanSeries.filter(p => p.timestamp.slice(0, 10) === targetDate).map(p => p.value);
    const evalPoints = targetPoints.length ? targetPoints : cleanSeries.map(p => p.value);
    const curAvg = mean(evalPoints);
    const baseMed = prof.normalRange.median;
    const devPct = pctChange(curAvg, baseMed);
    const outOfRangeCount = evalPoints
      .filter(v => v < prof.normalRange.lowerBound || v > prof.normalRange.upperBound).length;

    // Change compared with the previous equivalent period (split sorted days into 2 equal halves)
    const sigDates = [...new Set(cleanSeries.map(p => p.timestamp.slice(0, 10)))].sort();
    let changeVsPrev = null;
    if (sigDates.length >= 2) {
      const mid = Math.floor(sigDates.length / 2);
      const prevDates = new Set(sigDates.slice(0, mid));
      const curDates = new Set(sigDates.slice(mid));
      const prevVals = cleanSeries.filter(p => prevDates.has(p.timestamp.slice(0, 10))).map(p => p.value);
      const curVals = cleanSeries.filter(p => curDates.has(p.timestamp.slice(0, 10))).map(p => p.value);
      const prevAvg = mean(prevVals);
      const recentAvg = mean(curVals);
      if (prevAvg !== null && recentAvg !== null) {
        changeVsPrev = {
          previousAverage: prevAvg,
          currentAverage: recentAvg,
          delta: Number((recentAvg - prevAvg).toFixed(2)),
          percentChange: pctChange(recentAvg, prevAvg)
        };
      }
    }

    const validHoursForSig = new Set(cleanSeries.map(p => p.timestamp.slice(0, 13))).size;
    const validLowCount = key === 'SPO2' ? evalPoints.filter(v => v < 93).length : undefined;

    // Caregiver-friendly interpretation
    let interpretation = 'Within usual pattern';
    if (key === 'RESTING_HR') {
      if (devPct !== null && devPct >= 5) interpretation = 'Higher than usual pattern';
      else if (devPct !== null && devPct <= -5) interpretation = 'Lower than usual pattern';
    } else if (key === 'HRV') {
      if (devPct !== null && Math.abs(devPct) >= 10) interpretation = 'Change in HRV pattern';
    } else if (key === 'SPO2') {
      if (validLowCount > 0) interpretation = 'Readings requiring review';
    } else if (key === 'TEMPERATURE') {
      if (devPct !== null && Math.abs(curAvg - baseMed) >= 0.4) {
        interpretation = 'Change from personal wrist-temperature pattern';
      }
    } else if (key === 'RESPIRATORY_RATE') {
      if (devPct !== null && Math.abs(curAvg - baseMed) >= 2.0) {
        interpretation = 'Change in respiratory pattern';
      }
    }

    simpleIndicators[key] = {
      currentAverage: curAvg,
      baselineMedian: baseMed,
      percentDeviationFromBaseline: devPct,
      observationsOutsideUsualRange: outOfRangeCount,
      validHoursCount: validHoursForSig,
      highestObserved: Math.max(...evalPoints),
      lowestObserved: Math.min(...evalPoints),
      changeVsPreviousEquivalentPeriod: changeVsPrev,
      interpretation,
      ...(key === 'SPO2' ? { validLowObservations: validLowCount } : {})
    };
  }

  const cardiac = evaluateCardiacPattern(sorted, baselineProfiles);
  const mobility = evaluateMobilityAndActivity(sorted, quality);
  const { spo2Result, respiratoryResult } = evaluateOxygenAndRespiratorySafety(sorted, { sleepSessions });

  if (simpleIndicators.SPO2 && spo2Result.unconfirmedLowReading) {
    simpleIndicators.SPO2.interpretation = 'Readings requiring review';
  }

  // Overall Wellbeing State
  const states = [quality.state, cardiac.state, mobility.state, spo2Result.state];
  let overallState = CAREGIVER_STATES.STABLE;
  if (!quality.isBaselineUpdateAllowed) overallState = CAREGIVER_STATES.NOT_ENOUGH_DATA;
  else if (states.includes(CAREGIVER_STATES.WORTH_CHECKING)) overallState = CAREGIVER_STATES.WORTH_CHECKING;
  else if (states.includes(CAREGIVER_STATES.CHANGE_OBSERVED)) overallState = CAREGIVER_STATES.CHANGE_OBSERVED;
  else if (states.includes(CAREGIVER_STATES.IMPROVING)) overallState = CAREGIVER_STATES.IMPROVING;

  // Section 4: What Stood Out (top 2-3 meaningful findings)
  const whatStoodOut = [cardiac, mobility, spo2Result, respiratoryResult]
    .filter(m => m.state === CAREGIVER_STATES.WORTH_CHECKING || m.state === CAREGIVER_STATES.CHANGE_OBSERVED || m.state === CAREGIVER_STATES.IMPROVING)
    .map(m => ({ state: m.state, summary: m.caregiverMessage }))
    .slice(0, 3);

  if (whatStoodOut.length === 0) {
    whatStoodOut.push({ state: overallState, summary: quality.isBaselineUpdateAllowed ? 'Observations remain consistent with personal baseline.' : quality.message });
  }

  // Activity Snapshot for targetDate
  const dayRecs = targetDate ? sorted.filter(r => r.timestamp.slice(0, 10) === targetDate) : [];
  const stepVals = dayRecs.map(r => r.signals?.DAILY_STEPS).filter(v => typeof v === 'number');
  const activeRecs = dayRecs.filter(r => (typeof r.signals?.STEPS === 'number' && r.signals.STEPS > 0) || !isRecordResting(r));
  const activeMins = activeRecs.length;
  // Estimate activity duration across active intervals (minimum 1 min per active sample)
  const activityDurationMinutes = activeMins;
  const activityInterpretation = mobility.state === CAREGIVER_STATES.IMPROVING
    ? 'More active than usual'
    : mobility.state === CAREGIVER_STATES.WORTH_CHECKING
      ? 'Less active than usual'
      : mobility.state === CAREGIVER_STATES.NOT_ENOUGH_DATA
        ? 'Not enough data'
        : 'Broadly usual';
  const monitoringInterpretation = quality.isBaselineUpdateAllowed ? 'Reliable monitoring' : 'Incomplete monitoring';

  // Build Indicator Table matching the exact Google Doc specification
  const indicatorTable = [
    {
      indicator: 'Heart rate',
      whatToDisplay: simpleIndicators.RESTING_HR
        ? `${simpleIndicators.RESTING_HR.currentAverage} bpm vs ${simpleIndicators.RESTING_HR.baselineMedian} bpm baseline`
        : 'No resting HR data',
      interpretation: simpleIndicators.RESTING_HR?.interpretation || 'Not enough data',
      percentDeviation: simpleIndicators.RESTING_HR?.percentDeviationFromBaseline ?? null
    },
    {
      indicator: 'HRV (RMSSD)',
      whatToDisplay: simpleIndicators.HRV
        ? `${simpleIndicators.HRV.currentAverage} ms vs ${simpleIndicators.HRV.baselineMedian} ms baseline`
        : 'No resting HRV data',
      interpretation: simpleIndicators.HRV?.interpretation || 'Not enough data',
      percentDeviation: simpleIndicators.HRV?.percentDeviationFromBaseline ?? null
    },
    {
      indicator: 'SpO₂',
      whatToDisplay: simpleIndicators.SPO2
        ? `${simpleIndicators.SPO2.currentAverage}% avg (${simpleIndicators.SPO2.validLowObservations} valid low <93%)`
        : 'No quality-checked SpO₂ data',
      interpretation: simpleIndicators.SPO2?.interpretation || 'Not enough data',
      percentDeviation: simpleIndicators.SPO2?.percentDeviationFromBaseline ?? null
    },
    {
      indicator: 'Respiratory rate',
      whatToDisplay: simpleIndicators.RESPIRATORY_RATE
        ? `${simpleIndicators.RESPIRATORY_RATE.currentAverage} br/min during rest`
        : 'Not available in current dataset',
      interpretation: simpleIndicators.RESPIRATORY_RATE?.interpretation || 'Not enough data',
      percentDeviation: simpleIndicators.RESPIRATORY_RATE?.percentDeviationFromBaseline ?? null
    },
    {
      indicator: 'Wrist temperature',
      whatToDisplay: simpleIndicators.TEMPERATURE
        ? `${simpleIndicators.TEMPERATURE.currentAverage} °C vs ${simpleIndicators.TEMPERATURE.baselineMedian} °C baseline`
        : 'No wrist temperature data',
      interpretation: simpleIndicators.TEMPERATURE?.interpretation || 'Not enough data',
      percentDeviation: simpleIndicators.TEMPERATURE?.percentDeviationFromBaseline ?? null
    },
    {
      indicator: 'Activity',
      whatToDisplay: `${stepVals.length ? Math.max(...stepVals).toLocaleString() : '—'} steps · ${activeMins} active mins`,
      interpretation: activityInterpretation,
      percentDeviation: mobility.percentChange ?? null
    },
    {
      indicator: 'Data coverage',
      whatToDisplay: `${quality.wearCoveragePct}% worn · ${quality.qualifiedDays} qualified days`,
      interpretation: monitoringInterpretation,
      percentDeviation: null
    }
  ];

  // Build cohesive evidence-based Caregiver Summary (Section 5)
  const summaryParts = [];
  if (cardiac.state === CAREGIVER_STATES.WORTH_CHECKING) {
    summaryParts.push("Today's observations show a higher resting heart rate and lower HRV compared with the individual's established baseline.");
  } else if (cardiac.state === CAREGIVER_STATES.CHANGE_OBSERVED) {
    summaryParts.push(cardiac.caregiverMessage);
  }
  if (mobility.state === CAREGIVER_STATES.STABLE) {
    summaryParts.push('Activity levels remained broadly within their usual range.');
  } else if (mobility.state !== CAREGIVER_STATES.NOT_ENOUGH_DATA) {
    summaryParts.push(mobility.caregiverMessage);
  }
  summaryParts.push(
    quality.isBaselineUpdateAllowed
      ? `Data coverage was adequate for this comparison (${quality.wearCoveragePct}% across ${quality.qualifiedDays} qualified days).`
      : 'Data coverage was limited for a full comparison.'
  );
  if (overallState === CAREGIVER_STATES.WORTH_CHECKING || overallState === CAREGIVER_STATES.CHANGE_OBSERVED) {
    summaryParts.push('A caregiver check-in may help establish whether there have been changes in routine, activity or general wellbeing.');
  } else if (summaryParts.length === 1) {
    summaryParts.unshift('All available vital and activity indicators remain broadly within the personal baseline.');
  }

  return {
    overallWellbeingState: overallState,
    modules: { quality, cardiac, mobility, spo2Result, respiratoryResult },
    indicatorTable,
    simpleIndicators: {
      ...simpleIndicators,
      validHoursCount: quality.validHoursCount,
      qualifiedMonitoringDays: quality.qualifiedDays
    },
    dailyHealthAtAGlance: {
      section1_patientOverview: {
        patientId: patient.id || 'UNKNOWN',
        patientName: patient.name || patient.nickname || `Device ${patient.id || 'UNKNOWN'}`,
        reportingDate: targetDate,
        baselinePeriod: allDates.length ? `${allDates[0]} to ${allDates[allDates.length - 1]}` : 'N/A',
        dataCoveragePct: quality.wearCoveragePct,
        qualifiedDays: quality.qualifiedDays,
        validHoursCount: quality.validHoursCount,
        monitoringStatus: monitoringInterpretation
      },
      section2_vitalIndicators: {
        heartRate: simpleIndicators.RESTING_HR || null,
        hrv: simpleIndicators.HRV || null,
        spo2: simpleIndicators.SPO2 || null,
        respiratoryRate: simpleIndicators.RESPIRATORY_RATE || null,
        wristTemperature: simpleIndicators.TEMPERATURE || null
      },
      section3_activitySnapshot: {
        steps: stepVals.length ? Math.max(...stepVals) : null,
        activeMinutes: activeMins,
        activityDurationMinutes,
        availableMovementObservations: dayRecs.filter(r => typeof r.signals?.DAILY_STEPS === 'number' || typeof r.signals?.STEPS === 'number').length,
        mobilityState: mobility.state,
        interpretation: activityInterpretation,
        changeVsPreviousEquivalentPeriodPct: mobility.percentChange ?? null
      },
      section4_whatStoodOut: whatStoodOut,
      section5_caregiverSummary: {
        state: overallState,
        summary: summaryParts.join(' '),
        disclaimer: 'Caregiver decision-support summary based only on available observations; not a medical diagnosis.'
      }
    }
  };
}

/**
 * Generates the 1-Hour, 8-Hour, or 24-Hour ("Daily Health at a Glance") Caregiver Summary
 * matching the 6-card Vital Indicators + Patient Overview + Activity Snapshot + Sampling Evidence layout.
 */
export function generateTimeWindowHealthSummary({
  patient = {},
  records = [],
  windowHours = 24,
  referenceTime = null
} = {}) {
  const baselineEngine = new BaselineEngine();
  const sorted = [...records].filter(r => r?.timestamp).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

  const endMs = referenceTime
    ? new Date(referenceTime).getTime()
    : (sorted.length ? new Date(sorted[sorted.length - 1].timestamp).getTime() : Date.now());
  const startMs = endMs - (windowHours * 3600000);
  const effectiveEndMs = endMs;

  const windowRecs = sorted.filter(r => {
    const t = new Date(r.timestamp).getTime();
    return t >= startMs && t <= effectiveEndMs;
  });

  const allDates = [...new Set(sorted.map(r => r.timestamp.slice(0, 10)))].sort();
  const title = windowHours === 1
    ? '1-hour healthcare summary'
    : windowHours === 8
      ? '8-hour healthcare summary'
      : 'Daily Health at a Glance';

  const fmtTime = (ts) => {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const buildCard = (label, unit, extractor, { minValidDays = 2, checkLowThreshold = null } = {}) => {
    const allClean = sorted
      .filter(r => isRecordWornAndOnline(r) && !hasPoorPpgContact(r))
      .map(r => ({ timestamp: r.timestamp, value: extractor(r) }))
      .filter(p => typeof p.value === 'number');

    const winClean = windowRecs
      .filter(r => isRecordWornAndOnline(r) && !hasPoorPpgContact(r))
      .map(r => ({ timestamp: r.timestamp, value: extractor(r) }))
      .filter(p => typeof p.value === 'number');

    const baseDays = new Set(allClean.map(p => p.timestamp.slice(0, 10))).size;
    const prof = allClean.length > 0 ? baselineEngine.buildMetricBaselineProfile(allClean) : null;
    const personalBaseline = (prof && baseDays >= minValidDays) ? prof.normalRange.median : null;
    const currentAvg = mean(winClean.map(p => p.value));
    const baselineMatchedAvg = personalBaseline !== null ? mean(allClean.map(p => p.value)) : null;
    const devPct = (currentAvg !== null && personalBaseline !== null && personalBaseline !== 0)
      ? Number((((currentAvg - personalBaseline) / personalBaseline) * 100).toFixed(1))
      : null;

    const vals = winClean.map(p => p.value);
    const minVal = vals.length ? Math.min(...vals) : null;
    const maxVal = vals.length ? Math.max(...vals) : null;
    const minPt = vals.length ? winClean.find(p => p.value === minVal) : null;
    const maxPt = vals.length ? winClean.find(p => p.value === maxVal) : null;
    const hoursWithValid = new Set(winClean.map(p => p.timestamp.slice(0, 13))).size;
    const outsideUsual = (prof && vals.length)
      ? vals.filter(v => v < prof.normalRange.lowerBound || v > prof.normalRange.upperBound).length
      : 0;
    const belowPersonalRange = checkLowThreshold !== null && vals.length
      ? vals.filter(v => v < checkLowThreshold).length
      : null;

    let directionText = 'Baseline comparison unavailable';
    if (devPct !== null) {
      directionText = devPct > 0 ? 'Above personal baseline' : devPct < 0 ? 'Below personal baseline' : 'Within personal baseline';
    }

    let narrative = `${label} not available in this window.`;
    if (vals.length > 0) {
      const rangeStr = `${minVal}–${maxVal} ${unit}`;
      const extremeNote = checkLowThreshold !== null || label.includes('temperature') || label.includes('Oxygen')
        ? `lowest ${minVal}${unit} at ${fmtTime(minPt.timestamp)}`
        : `highest observed ${maxVal} ${unit} at ${fmtTime(maxPt.timestamp)}`;
      narrative = `${label} ranged ${rangeStr}${personalBaseline === null ? ', baseline insufficient data' : ''}; ${extremeNote}.`;
    }

    return {
      label,
      unit,
      deviationPct: devPct,
      directionText,
      currentAverage: currentAvg,
      personalBaseline,
      baselineMatchedAverage: baselineMatchedAvg,
      observedRange: vals.length ? `${minVal}–${maxVal} ${unit}` : null,
      hoursWithValidReadings: hoursWithValid,
      outsideUsualRange: outsideUsual,
      validReadingsBelowPersonalRange: belowPersonalRange,
      qualifiedBaselineDays: baseDays,
      narrative
    };
  };

  const hrCard = buildCard('Heart rate (HR)', 'bpm', r => r.signals?.RESTING_HR);
  const hrvCard = buildCard('Heart rate variability (HRV)', 'ms', r => r.signals?.HRV);
  const spo2Card = buildCard('Oxygen saturation (SpO2)', '%', r => r.signals?.SPO2, { checkLowThreshold: 93 });
  const activeHrCard = buildCard('Active-hour heart rate', 'bpm', r => {
    const h = new Date(r.timestamp).getHours();
    return (h >= 6 && h < 18) ? r.signals?.RESTING_HR : null;
  });
  const restingHrCard = buildCard('Resting-hour heart rate', 'bpm', r => {
    const h = new Date(r.timestamp).getHours();
    return (h >= 18 || h < 6) ? r.signals?.RESTING_HR : null;
  });
  const tempCard = buildCard('Wrist skin temperature', '°C', r => r.signals?.SKIN_TEMPERATURE ?? r.signals?.TEMPERATURE);

  // Activity Snapshot
  const dailyStepsArr = windowRecs.map(r => r.signals?.DAILY_STEPS).filter(v => typeof v === 'number');
  const stepReadingArr = windowRecs.map(r => r.signals?.STEPS).filter(v => typeof v === 'number');
  const movementObs = windowRecs.filter(r => typeof r.signals?.DAILY_STEPS === 'number' || typeof r.signals?.STEPS === 'number').length;

  // What Stood Out (top 3 absolute % deviations)
  const whatStoodOut = [hrvCard, hrCard, tempCard, spo2Card]
    .filter(c => c.deviationPct !== null)
    .sort((a, b) => Math.abs(b.deviationPct) - Math.abs(a.deviationPct))
    .slice(0, 3)
    .map(c => `${c.label} ${c.deviationPct > 0 ? '+' : ''}${c.deviationPct}% relative to the matched baseline.`);

  const totalExpectedMins = windowHours * 60;
  const minutesWithSourcePct = totalExpectedMins > 0 ? Math.min(100, Math.round((windowRecs.length / totalExpectedMins) * 100)) : 0;

  const hasAnySevere = [hrCard, hrvCard, spo2Card, tempCard].some(c => c.deviationPct !== null && Math.abs(c.deviationPct) >= 15);
  const caregiverSummary = windowRecs.length === 0
    ? 'No observations available in the selected time window.'
    : minutesWithSourcePct < 20
      ? 'Routine check-in recommended based on limited data availability. Monitor for continued signal integrity.'
      : hasAnySevere
        ? 'Routine check-in shows noticeable variation in one or more vitals; consider checking recent routine and device fit.'
        : 'Routine check-in shows stable vitals with some missing data episodes. No concerning trends identified.';

  const overallSummary = windowRecs.length === 0
    ? 'Insufficient data in the selected window.'
    : 'Vital signs show variability within expected ranges, with consistent monitoring and occasional data gaps.';

  return {
    title,
    windowHours,
    windowStartIso: new Date(startMs).toISOString(),
    windowEndIso: new Date(effectiveEndMs).toISOString(),
    patientOverview: {
      participant: patient.name || patient.nickname || `Device ${patient.id || 'UNKNOWN'}`,
      device: patient.deviceId || patient.id || 'UNKNOWN',
      reportingDate: new Date(endMs).toISOString().slice(0, 10),
      baselineHistoryPeriod: allDates.length ? `${allDates[0]} to ${allDates[allDates.length - 1]}` : 'N/A'
    },
    vitalCards: {
      heartRate: hrCard,
      hrv: hrvCard,
      spo2: spo2Card,
      activeHourHr: activeHrCard,
      restingHourHr: restingHrCard,
      wristSkinTemp: tempCard
    },
    activitySnapshot: {
      recordedSteps: dailyStepsArr.length ? Math.max(...dailyStepsArr) : null,
      latestDeviceStepReading: stepReadingArr.length ? stepReadingArr[stepReadingArr.length - 1] : null,
      recordedActiveMinutes: stepReadingArr.filter(s => s > 0).length || null,
      movementObservations: movementObs
    },
    whatStoodOut,
    caregiverSummary,
    overallSummary,
    samplingEvidence: {
      pointsCount: windowRecs.length,
      minutesWithSourcePct,
      rows: windowRecs.slice(-60).reverse().map(r => ({
        timestamp: r.timestamp,
        hr: r.signals?.RESTING_HR ?? null,
        hrBaseline: hrCard.personalBaseline,
        hrv: r.signals?.HRV ?? null,
        hrvBaseline: hrvCard.personalBaseline,
        spo2: r.signals?.SPO2 ?? null,
        spo2Baseline: spo2Card.personalBaseline,
        temp: r.signals?.SKIN_TEMPERATURE ?? r.signals?.TEMPERATURE ?? null,
        tempBaseline: tempCard.personalBaseline
      }))
    }
  };
}

/**
 * Calculates WHOOP-style Recovery (0-100%) using HRV (biggest weight), Resting HR,
 * SpO2, Skin Temperature, Stress/Fatigue, and optional Sleep/Respiratory signals.
 */
export function calculateWhoopStyleRecovery({
  records = [],
  sleepSessions = [],
  windowHours = 24
} = {}) {
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const sorted = [...records].filter(r => r?.timestamp).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  if (sorted.length === 0) {
    return {
      recoveryPct: null,
      zone: 'No Data',
      accentColor: '#39ff14',
      summary: 'No telemetry records available to calculate Recovery.',
      factors: []
    };
  }

  const endMs = new Date(sorted[sorted.length - 1].timestamp).getTime();
  const startMs = endMs - (windowHours * 3600000);
  const cleanAll = sorted.filter(r => isRecordWornAndOnline(r) && !hasPoorPpgContact(r));
  const cleanWin = cleanAll.filter(r => {
    const t = new Date(r.timestamp).getTime();
    return t >= startMs && t <= endMs;
  });
  const restingWin = cleanWin.filter(r => isRecordResting(r));
  const evalPool = restingWin.length >= 3 ? restingWin : cleanWin;

  const extractVals = (arr, fn) => arr.map(fn).filter(v => typeof v === 'number' && !Number.isNaN(v));

  const baseHrv = median(extractVals(cleanAll, r => r.signals?.HRV));
  const curHrv = mean(extractVals(evalPool, r => r.signals?.HRV));

  const baseRhr = median(extractVals(cleanAll.filter(isRecordResting), r => r.signals?.RESTING_HR))
    ?? median(extractVals(cleanAll, r => r.signals?.RESTING_HR));
  const curRhr = mean(extractVals(evalPool, r => r.signals?.RESTING_HR));

  const curSpo2 = mean(extractVals(evalPool, r => r.signals?.SPO2));
  const baseTemp = median(extractVals(cleanAll, r => r.signals?.SKIN_TEMPERATURE ?? r.signals?.TEMPERATURE));
  const curTemp = mean(extractVals(evalPool, r => r.signals?.SKIN_TEMPERATURE ?? r.signals?.TEMPERATURE));
  const baseRr = median(extractVals(cleanAll, r => r.signals?.RESPIRATORY_RATE));
  const curRr = mean(extractVals(evalPool, r => r.signals?.RESPIRATORY_RATE));
  const curStress = mean(extractVals(evalPool, r => r.signals?.STRESS_SCORE ?? r.signals?.FATIGUE_SCORE));

  const latestSleep = sleepSessions.length ? sleepSessions[sleepSessions.length - 1] : null;
  const sleepPerf = typeof latestSleep?.sleepScore === 'number' ? latestSleep.sleepScore : null;

  const factors = [];
  let weightedSum = 0;
  let totalWeight = 0;

  // 1. HRV (Biggest Influence — weight 50)
  if (curHrv !== null && baseHrv !== null && baseHrv > 0) {
    const score = clamp(65 + ((curHrv - baseHrv) / baseHrv) * 120, 5, 100);
    weightedSum += score * 50;
    totalWeight += 50;
    factors.push({
      name: 'HRV (Primary Driver)',
      weightPct: 50,
      value: `${curHrv} ms`,
      baseline: `${baseHrv} ms`,
      score: Math.round(score),
      available: true
    });
  } else {
    factors.push({ name: 'HRV (Primary Driver)', weightPct: 50, value: '—', baseline: '—', score: null, available: false });
  }

  // 2. Resting HR (weight 25)
  if (curRhr !== null && baseRhr !== null) {
    const score = clamp(75 - (curRhr - baseRhr) * 4, 5, 100);
    weightedSum += score * 25;
    totalWeight += 25;
    factors.push({
      name: 'Resting Heart Rate',
      weightPct: 25,
      value: `${curRhr} bpm`,
      baseline: `${baseRhr} bpm`,
      score: Math.round(score),
      available: true
    });
  } else {
    factors.push({ name: 'Resting Heart Rate', weightPct: 25, value: '—', baseline: '—', score: null, available: false });
  }

  // 3. SpO2 (weight 10)
  if (curSpo2 !== null) {
    const score = clamp(100 - Math.max(0, 97 - curSpo2) * 15, 10, 100);
    weightedSum += score * 10;
    totalWeight += 10;
    factors.push({
      name: 'SpO₂',
      weightPct: 10,
      value: `${curSpo2}%`,
      baseline: '≥97%',
      score: Math.round(score),
      available: true
    });
  } else {
    factors.push({ name: 'SpO₂', weightPct: 10, value: '—', baseline: '≥97%', score: null, available: false });
  }

  // 4. Skin / Wrist Temperature (weight 10)
  if (curTemp !== null && baseTemp !== null) {
    const score = clamp(100 - Math.abs(curTemp - baseTemp) * 45, 15, 100);
    weightedSum += score * 10;
    totalWeight += 10;
    factors.push({
      name: 'Skin Temperature',
      weightPct: 10,
      value: `${curTemp} °C`,
      baseline: `${baseTemp} °C`,
      score: Math.round(score),
      available: true
    });
  } else {
    factors.push({ name: 'Skin Temperature', weightPct: 10, value: '—', baseline: '—', score: null, available: false });
  }

  // 5. Stress / Fatigue Modifier (weight 5)
  if (curStress !== null) {
    const score = clamp(100 - curStress, 10, 100);
    weightedSum += score * 5;
    totalWeight += 5;
    factors.push({
      name: 'Stress / Fatigue',
      weightPct: 5,
      value: `${curStress}/100`,
      baseline: 'Lower is better',
      score: Math.round(score),
      available: true
    });
  }

  // 6. Respiratory Rate & Sleep Performance (optional until sleep_results unlocked)
  if (curRr !== null && baseRr !== null) {
    const score = clamp(100 - Math.abs(curRr - baseRr) * 12, 15, 100);
    weightedSum += score * 15;
    totalWeight += 15;
    factors.push({ name: 'Respiratory Rate', weightPct: 15, value: `${curRr} br/min`, baseline: `${baseRr} br/min`, score: Math.round(score), available: true });
  } else {
    factors.push({ name: 'Respiratory Rate', weightPct: 15, value: 'Pending', baseline: 'Awaiting RR', score: null, available: false });
  }

  if (sleepPerf !== null) {
    weightedSum += clamp(sleepPerf, 0, 100) * 20;
    totalWeight += 20;
    factors.push({ name: 'Sleep Performance', weightPct: 20, value: `${sleepPerf}%`, baseline: '100%', score: Math.round(sleepPerf), available: true });
  } else {
    factors.push({ name: 'Sleep Performance', weightPct: 20, value: 'Pending', baseline: 'Awaiting sleep_results', score: null, available: false });
  }

  const recoveryPct = totalWeight > 0 ? Math.round(weightedSum / totalWeight) : null;
  let zone = 'Not Enough Data';
  let accentColor = '#39ff14';
  if (recoveryPct !== null) {
    if (recoveryPct >= 67) {
      zone = 'Green · Primed';
      accentColor = '#39ff14';
    } else if (recoveryPct >= 34) {
      zone = 'Yellow · Moderate';
      accentColor = '#facc15';
    } else {
      zone = 'Red · Rest Needed';
      accentColor = '#ef4444';
    }
  }

  const summary = recoveryPct === null
    ? 'Insufficient clean resting observations to calculate Recovery.'
    : `Recovery is ${recoveryPct}% (${zone}) — primarily driven by HRV${curHrv !== null && baseHrv !== null ? ` (${curHrv} ms vs ${baseHrv} ms baseline)` : ''}, resting HR, SpO₂, and skin temperature.`;

  return {
    recoveryPct,
    zone,
    accentColor,
    summary,
    factors
  };
}

