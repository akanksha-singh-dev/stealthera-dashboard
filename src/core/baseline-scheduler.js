/**
 * @file baseline-scheduler.js
 * @description 2–3 Day Scheduled Baseline Reconfiguration, Pre-Aggregated Daily Rollups,
 * and Versioned Baseline Persistence with Evidence-Backed Anti-Contamination Safeguards.
 */

import fs from 'node:fs';
import path from 'node:path';
import { BASELINE_POLICY_CONFIG, isSignalArtifact } from './baseline-config.js';
import { BaselineEngine } from './baseline-engine.js';
import { DeviationDetector } from './deviation-detector.js';

export const EVIDENCE_BACKED_RULES = {
  robustBaseline: {
    rule: 'Median +/- 2.5 * MAD; Modified Z-Score critical >= 3.5',
    citation: 'Iglewicz, B., & Hoaglin, D. C. (1993). How to Detect and Handle Outliers. ASQC Vol. 16.'
  },
  rollingWindow: {
    rule: '14-day rolling baseline window (7-day minimum qualified)',
    citation: 'Mishra et al. (2020), Nature Biomedical Engineering; PBHS (2024), JMIR.'
  },
  coverageAndValidDays: {
    rule: '>= 60% daily valid wear coverage across >= 3 valid days (no synthetic interpolation)',
    citation: 'INTERLIVE Network (Schumann et al., 2025, Sports Medicine); PBHS (2024), JMIR.'
  },
  antiContaminationFreeze: {
    rule: 'Block baseline updates during 3+ consecutive days of sustained deterioration or active illness',
    citation: 'npj Digital Medicine / JMIR remote surveillance literature ("new normal trap" prevention).'
  },
  reconfigurationCadence: {
    rule: 'Controlled reconfiguration every 48–72 hours (2–3 days) with versioned archiving',
    citation: 'StealthEra / Spline AI Working Framework + longitudinal adaptive baseline policy.'
  }
};

function computeMedian(values, decimals = 2) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const med = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return Number(med.toFixed(decimals));
}

function extractSignalValue(record, key) {
  if (!record) return null;
  const val = record.signals?.[key];
  return typeof val === 'number' && !Number.isNaN(val) && Number.isFinite(val) ? val : null;
}

function isRestingRecord(record) {
  const steps = extractSignalValue(record, 'STEPS') ?? record.steps_per_minute ?? 0;
  const state = String(record.activity_state || record.context?.activity || '').toLowerCase();
  if (state === 'active' || state === 'exercise' || state === 'walking') return false;
  return steps <= 5;
}

/**
 * Aggregates raw telemetry into clean per-day rollups (resting HR, active HR, HRV, SpO2, Temp, Steps, Coverage %).
 * Eliminates raw-document re-scans for 7D/30D views and baseline reconfiguration.
 */
export function buildDailyRollups(records = [], options = {}) {
  const minCoverageFraction = options.minCoverageFraction ?? BASELINE_POLICY_CONFIG.provisionalCoverageFloor;
  const detector = options.detector || new DeviationDetector();
  const byDate = new Map();

  for (const rec of records) {
    if (!rec?.timestamp) continue;
    const dateKey = String(rec.timestamp).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
    if (!byDate.has(dateKey)) byDate.set(dateKey, []);
    byDate.get(dateKey).push(rec);
  }

  const dates = [...byDate.keys()].sort();
  if (dates.length === 0) return [];

  // Infer median inter-sample cadence (default 10 min for sparse watches, 1 min for dense streams)
  const sortedTs = records
    .map(r => new Date(r.timestamp).getTime())
    .filter(t => !Number.isNaN(t))
    .sort((a, b) => a - b);
  const gapsMin = [];
  for (let i = 1; i < sortedTs.length; i++) {
    const diff = (sortedTs[i] - sortedTs[i - 1]) / 60000;
    if (diff >= 1 && diff <= 120) gapsMin.push(diff);
  }
  const inferredCadenceMin = options.expectedCadenceMinutes || computeMedian(gapsMin, 1) || 10;

  return dates.map(date => {
    const dayRecs = byDate.get(date);
    const restingHrs = [];
    const activeHrs = [];
    const hrvs = [];
    const spo2s = [];
    const temps = [];
    const stepsList = [];
    const validHours = new Set();
    let validRecords = 0;

    for (const r of dayRecs) {
      const q = detector.evaluateOperationalQuality(r);
      if (q.isQualityIssue) continue;
      validRecords++;
      if (r.timestamp) validHours.add(String(r.timestamp).slice(0, 13));

      const hr = extractSignalValue(r, 'RESTING_HR') ?? extractSignalValue(r, 'HEART_RATE');
      if (hr !== null && !isSignalArtifact('RESTING_HR', hr)) {
        if (isRestingRecord(r)) restingHrs.push(hr);
        else activeHrs.push(hr);
      }
      const hrv = extractSignalValue(r, 'HRV');
      if (hrv !== null && !isSignalArtifact('HRV', hrv)) hrvs.push(hrv);

      const spo2 = extractSignalValue(r, 'SPO2');
      if (spo2 !== null && !isSignalArtifact('SPO2', spo2)) spo2s.push(spo2);

      const temp = extractSignalValue(r, 'TEMPERATURE') ?? extractSignalValue(r, 'SKIN_TEMPERATURE');
      if (temp !== null && !isSignalArtifact('TEMPERATURE', temp)) temps.push(temp);

      const dailySteps = extractSignalValue(r, 'DAILY_STEPS');
      if (dailySteps !== null && !isSignalArtifact('DAILY_STEPS', dailySteps)) stepsList.push(dailySteps);
    }

    const expectedSlots = Math.max(dayRecs.length, Math.round(1440 / inferredCadenceMin));
    const slotCoverage = Math.min(1, validRecords / Math.max(1, expectedSlots));
    const hourlyCoverage = Math.min(1, validHours.size / 24);
    const rawCoverage = options.expectedCadenceMinutes ? slotCoverage : Math.max(slotCoverage, hourlyCoverage);
    const coverageFraction = Number(rawCoverage.toFixed(3));
    const coveragePercent = Number((coverageFraction * 100).toFixed(1));

    return {
      date,
      totalRecords: dayRecs.length,
      validRecords,
      validHours: validHours.size,
      expectedSlots,
      coverageFraction,
      coveragePercent,
      isQualifiedDay: coverageFraction >= minCoverageFraction,
      restingHrMedian: computeMedian(restingHrs, 1),
      activeHrMedian: computeMedian(activeHrs, 1),
      hrvMedian: computeMedian(hrvs, 1),
      spo2Median: computeMedian(spo2s, 1),
      tempMedian: computeMedian(temps, 2),
      dailyMaxSteps: stepsList.length > 0 ? Math.max(...stepsList) : null
    };
  });
}

/**
 * Versioned baseline persistence supporting in-memory, optional JSON file cache, and optional MongoDB.
 */
export class BaselinePersistenceStore {
  constructor(options = {}) {
    this.storagePath = options.storagePath || null;
    this.mongoStore = options.mongoStore || null;
    this.collectionName = options.collectionName || 'patient_baselines';
    this.records = new Map();

    if (this.storagePath && fs.existsSync(this.storagePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.storagePath, 'utf8'));
        if (raw && typeof raw === 'object') {
          Object.entries(raw).forEach(([k, v]) => this.records.set(k, v));
        }
      } catch (_) { /* ignore corrupt cache */ }
    }
  }

  _key(patientId, signalKey) {
    return `${patientId}::${signalKey}`;
  }

  get(patientId, signalKey = 'RESTING_HR') {
    return this.records.get(this._key(patientId, signalKey)) || null;
  }

  async save(patientId, signalKey, entry) {
    const k = this._key(patientId, signalKey);
    this.records.set(k, entry);

    if (this.storagePath) {
      fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
      const obj = Object.fromEntries(this.records.entries());
      fs.writeFileSync(this.storagePath, JSON.stringify(obj, null, 2), 'utf8');
    }

    if (this.mongoStore?.connected && this.mongoStore?.client) {
      const col = this.mongoStore.client.db(this.mongoStore.dbName).collection(this.collectionName);
      await col.updateOne(
        { patientId, signalKey },
        { $set: { patientId, signalKey, ...entry } },
        { upsert: true }
      );
    }

    return entry;
  }

  getHistory(patientId, signalKey = 'RESTING_HR') {
    const current = this.get(patientId, signalKey);
    if (!current) return [];
    return [
      ...(current.profile?.previousVersions || []),
      {
        version: current.profile?.version || 1,
        archivedAt: null,
        isCurrent: true,
        sampleCount: current.profile?.sampleCount,
        normalRange: current.profile?.normalRange,
        lastUpdated: current.lastReconfiguredAt
      }
    ];
  }
}

/**
 * Automated 2–3 day baseline reconfiguration engine with evidence-backed safeguards.
 */
export class BaselineReconfigurationScheduler {
  constructor(options = {}) {
    this.reconfigIntervalHours = options.reconfigIntervalHours ?? 48; // 2–3 day cadence (48–72h)
    this.windowDays = options.windowDays ?? BASELINE_POLICY_CONFIG.defaultWindowSize; // 14 days
    this.minCoverageFraction = options.minCoverageFraction ?? BASELINE_POLICY_CONFIG.provisionalCoverageFloor; // 60%
    this.minValidDays = options.minValidDays ?? 3; // INTERLIVE / JMIR minimum valid days
    this.baselineEngine = options.baselineEngine || new BaselineEngine();
    this.detector = options.detector || new DeviationDetector();
    this.store = options.store || new BaselinePersistenceStore();
    this._timer = null;
  }

  /**
   * Evaluates and safely reconfigures a single patient's signal baseline if >= 48–72h elapsed
   * and all evidence-backed quality & anti-contamination checks pass.
   */
  async reconfigurePatientSignal({
    patientId,
    signalKey = 'RESTING_HR',
    records = [],
    now = new Date(),
    force = false,
    expectedCadenceMinutes = null,
    context = {}
  }) {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowMs = nowDate.getTime();
    const existing = this.store.get(patientId, signalKey);
    const currentProfile = existing?.profile || null;

    if (existing && !force) {
      const elapsedHours = (nowMs - new Date(existing.lastReconfiguredAt).getTime()) / 3600000;
      if (elapsedHours < this.reconfigIntervalHours) {
        return {
          patientId,
          signalKey,
          status: 'SKIPPED_CADENCE',
          updated: false,
          blocked: false,
          reason: `Reconfiguration cadence is ${this.reconfigIntervalHours}h (2–3 days). Only ${elapsedHours.toFixed(1)}h elapsed since last update.`,
          nextEligibleAt: new Date(new Date(existing.lastReconfiguredAt).getTime() + this.reconfigIntervalHours * 3600000).toISOString(),
          profile: currentProfile
        };
      }
    }

    // Filter to trailing 14-day window
    const windowStartMs = nowMs - (this.windowDays * 86400000);
    const windowRecords = records.filter(r => {
      const t = new Date(r?.timestamp).getTime();
      return !Number.isNaN(t) && t >= windowStartMs && t <= nowMs;
    });

    const dailyRollups = buildDailyRollups(windowRecords, {
      minCoverageFraction: this.minCoverageFraction,
      expectedCadenceMinutes,
      detector: this.detector
    });

    const qualifiedDays = dailyRollups.filter(d => d.isQualifiedDay);
    const avgCoverageFraction = dailyRollups.length > 0
      ? Number((dailyRollups.reduce((s, d) => s + d.coverageFraction, 0) / dailyRollups.length).toFixed(3))
      : 0;

    // Gate 1: INTERLIVE / JMIR minimum valid days (>= 3 qualified days)
    if (qualifiedDays.length < this.minValidDays) {
      return {
        patientId,
        signalKey,
        status: 'BLOCKED_INSUFFICIENT_DAYS',
        updated: false,
        blocked: true,
        reason: `Need at least ${this.minValidDays} qualified days (>=${Math.round(this.minCoverageFraction * 100)}% coverage) in the 14-day window; found ${qualifiedDays.length}.`,
        dailyRollups,
        profile: currentProfile
      };
    }

    // Gate 2: Overall window coverage floor (>= 60%)
    if (avgCoverageFraction < this.minCoverageFraction) {
      return {
        patientId,
        signalKey,
        status: 'BLOCKED_LOW_COVERAGE',
        updated: false,
        blocked: true,
        reason: `Window coverage ${(avgCoverageFraction * 100).toFixed(1)}% is below ${Math.round(this.minCoverageFraction * 100)}% minimum floor.`,
        dailyRollups,
        profile: currentProfile
      };
    }

    // Gate 3: Automatic Anti-Contamination Check against existing healthy baseline
    const qualifiedDateSet = new Set(qualifiedDays.map(d => d.date));
    const signalReadings = [];
    const dailyMedianSeries = [];

    for (const d of qualifiedDays) {
      const val = signalKey === 'RESTING_HR' ? d.restingHrMedian
        : signalKey === 'HRV' ? d.hrvMedian
        : signalKey === 'SPO2' ? d.spo2Median
        : signalKey === 'TEMPERATURE' ? d.tempMedian
        : signalKey === 'DAILY_STEPS' ? d.dailyMaxSteps
        : null;
      if (val !== null) dailyMedianSeries.push({ timestamp: `${d.date}T12:00:00.000Z`, value: val });
    }

    for (const r of windowRecords) {
      const dateKey = String(r.timestamp).slice(0, 10);
      if (!qualifiedDateSet.has(dateKey)) continue;
      if (this.detector.evaluateOperationalQuality(r).isQualityIssue) continue;
      if (signalKey === 'RESTING_HR' && !isRestingRecord(r)) continue;
      const v = extractSignalValue(r, signalKey);
      if (v !== null && !isSignalArtifact(signalKey, v)) {
        signalReadings.push({ timestamp: r.timestamp, value: v });
      }
    }

    let autoSustainedDeterioration = false;
    if (currentProfile && dailyMedianSeries.length >= BASELINE_POLICY_CONFIG.minSustainedDays) {
      const recentSlice = dailyMedianSeries.slice(-BASELINE_POLICY_CONFIG.minSustainedDays);
      const shift = this.detector.detectSustainedShift(recentSlice, currentProfile);
      if (shift.hasSustainedShift && (shift.shiftType === 'SUSTAINED_HIGH_DRIFT' || shift.shiftType === 'SUSTAINED_LOW_DRIFT')) {
        autoSustainedDeterioration = true;
      }
    }

    const updateResult = this.baselineEngine.updateBaselineWithSafeguards(currentProfile, signalReadings, {
      signalName: signalKey,
      coverageFraction: avgCoverageFraction,
      hasActiveAcuteIllness: Boolean(context.hasActiveAcuteIllness),
      hasSustainedDeterioration: Boolean(context.hasSustainedDeterioration || autoSustainedDeterioration),
      hasRecentHospitalization: Boolean(context.hasRecentHospitalization),
      updateReason: `Scheduled ${this.reconfigIntervalHours}h baseline reconfiguration (${qualifiedDays.length} qualified days, ${(avgCoverageFraction * 100).toFixed(1)}% coverage)`
    });

    if (updateResult.blocked || !updateResult.updated) {
      return {
        patientId,
        signalKey,
        status: 'FROZEN_ANTI_CONTAMINATION',
        updated: false,
        blocked: true,
        reason: updateResult.reason,
        dailyRollups,
        profile: currentProfile
      };
    }

    const entry = {
      lastReconfiguredAt: nowDate.toISOString(),
      nextEligibleAt: new Date(nowMs + this.reconfigIntervalHours * 3600000).toISOString(),
      reconfigIntervalHours: this.reconfigIntervalHours,
      qualifiedDaysCount: qualifiedDays.length,
      avgCoverageFraction,
      dailyRollups,
      profile: updateResult.profile,
      evidenceCitations: EVIDENCE_BACKED_RULES
    };

    await this.store.save(patientId, signalKey, entry);

    return {
      patientId,
      signalKey,
      status: 'UPDATED',
      updated: true,
      blocked: false,
      reason: updateResult.reason,
      dailyRollups,
      profile: updateResult.profile,
      nextEligibleAt: entry.nextEligibleAt,
      evidenceCitations: EVIDENCE_BACKED_RULES
    };
  }

  /**
   * Runs a background reconfiguration sweep across a batch of patients every 2–3 days.
   */
  startPeriodicSchedule(fetchBatchFn) {
    this.stopPeriodicSchedule();
    const intervalMs = this.reconfigIntervalHours * 3600000;
    this._timer = setInterval(async () => {
      try {
        const items = await fetchBatchFn();
        for (const item of items || []) {
          await this.reconfigurePatientSignal(item);
        }
      } catch (_) { /* background sweep errors are non-fatal */ }
    }, intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
    return this._timer;
  }

  stopPeriodicSchedule() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

