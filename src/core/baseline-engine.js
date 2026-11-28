/**
 * @file baseline-engine.js
 * @description Longitudinal Baseline Engine for learning individual patient normal patterns.
 * Computes robust statistical baselines, circadian time-of-day normal ranges, 
 * exponential moving averages, and expected recovery trajectory curves.
 */

import { BASELINE_POLICY_CONFIG, getUtcCircadianSlot, isSignalArtifact } from './baseline-config.js';

export class BaselineEngine {
  /**
   * @param {Object} [options]
   * @param {number} [options.defaultWindowSize=14] - Default lookback window in days
   * @param {number} [options.madMultiplier=2.5] - Multiplier for MAD bounds (default ~98.7% normal range)
   * @param {number} [options.emaAlpha=0.2] - Weight for exponential moving average
   * @param {number} [options.minSamplesForProvisional=10] - Minimum valid readings for provisional baseline
   * @param {number} [options.minSamplesForEstablished=30] - Minimum valid readings for established baseline
   * @param {number} [options.minCircadianSamples=3] - Minimum observations per circadian bucket
   */
  constructor(options = {}) {
    this.defaultWindowSize = options.defaultWindowSize || BASELINE_POLICY_CONFIG.defaultWindowSize;
    this.madMultiplier = options.madMultiplier || BASELINE_POLICY_CONFIG.madMultiplier;
    this.emaAlpha = options.emaAlpha || BASELINE_POLICY_CONFIG.emaAlpha;
    this.minSamplesForProvisional = options.minSamplesForProvisional || BASELINE_POLICY_CONFIG.minSamplesForProvisional;
    this.minSamplesForEstablished = options.minSamplesForEstablished || BASELINE_POLICY_CONFIG.minSamplesForEstablished;
    this.minCircadianSamples = options.minCircadianSamples || BASELINE_POLICY_CONFIG.minCircadianSamples;
  }

  /**
   * Calculates basic descriptive statistics (Mean, Median, StdDev, MAD, IQR) for an array of numbers.
   * @param {number[]} values 
   * @returns {Object} Statistical summary
   */
  calculateStats(values) {
    if (!values || values.length === 0) {
      return { count: 0, mean: 0, median: 0, stdDev: 0, mad: 0, iqr: 0, min: 0, max: 0 };
    }

    const cleanValues = values.filter(v => typeof v === 'number' && !isNaN(v) && isFinite(v));
    if (cleanValues.length === 0) {
      return { count: 0, mean: 0, median: 0, stdDev: 0, mad: 0, iqr: 0, min: 0, max: 0 };
    }

    const sorted = [...cleanValues].sort((a, b) => a - b);
    const count = sorted.length;
    
    // Mean
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const mean = sum / count;

    // Median
    const median = this._percentile(sorted, 50);

    // Standard Deviation
    const variance = sorted.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (count > 1 ? count - 1 : 1);
    const stdDev = Math.sqrt(variance);

    // Median Absolute Deviation (MAD)
    const absoluteDeviations = sorted.map(v => Math.abs(v - median)).sort((a, b) => a - b);
    const mad = this._percentile(absoluteDeviations, 50);

    // Robust Sigma = 1.4826 * MAD (Standard normal equivalent)
    const robustSigma = Number((1.4826 * mad).toFixed(2));

    // IQR (Interquartile Range)
    const q1 = this._percentile(sorted, 25);
    const q3 = this._percentile(sorted, 75);
    const iqr = q3 - q1;

    return {
      count,
      mean: Number(mean.toFixed(2)),
      median: Number(median.toFixed(2)),
      stdDev: Number(stdDev.toFixed(2)),
      mad: Number(mad.toFixed(2)),
      robustSigma,
      iqr: Number(iqr.toFixed(2)),
      min: sorted[0],
      max: sorted[sorted.length - 1],
      p05: Number(this._percentile(sorted, 5).toFixed(2)),
      p15: Number(this._percentile(sorted, 15).toFixed(2)),
      p25: Number(q1.toFixed(2)),
      p75: Number(q3.toFixed(2)),
      p85: Number(this._percentile(sorted, 85).toFixed(2)),
      p95: Number(this._percentile(sorted, 95).toFixed(2))
    };
  }

  /**
   * Computes Exponential Moving Average (EMA) baseline over time-series data.
   * @param {Array<{timestamp: string|Date, value: number}>} timeSeries 
   * @param {number} [alpha] 
   * @returns {number[]} Array of EMA values matching timeSeries order
   */
  calculateEMA(timeSeries, alpha = this.emaAlpha) {
    if (!timeSeries || timeSeries.length === 0) return [];
    
    const emaValues = [];
    let currentEMA = timeSeries[0].value;
    
    for (let i = 0; i < timeSeries.length; i++) {
      const val = timeSeries[i].value;
      if (i === 0) {
        currentEMA = val;
      } else {
        currentEMA = (alpha * val) + ((1 - alpha) * currentEMA);
      }
      emaValues.push(Number(currentEMA.toFixed(2)));
    }
    
    return emaValues;
  }

  /**
   * Partitions data into circadian (time-of-day) buckets and computes separate baselines.
   * Buckets: NIGHT (00-06), MORNING (06-12), AFTERNOON (12-18), EVENING (18-24)
   * @param {Array<{timestamp: string|Date, value: number}>} readings 
   * @returns {Object.<string, Object>} Baseline stats per circadian slot
   */
  computeCircadianBaseline(readings) {
    const buckets = {
      NIGHT: [],
      MORNING: [],
      AFTERNOON: [],
      EVENING: []
    };

    readings.forEach(r => {
      const slot = getUtcCircadianSlot(r.timestamp);
      buckets[slot].push(r.value);
    });

    const result = {};
    for (const [slot, values] of Object.entries(buckets)) {
      const slotStats = this.calculateStats(values);
      result[slot] = {
        ...slotStats,
        isSufficient: slotStats.count >= this.minCircadianSamples
      };
    }
    return result;
  }

  /**
   * Computes individual baseline profile for a metric over a longitudinal dataset.
   * Applies physiological quality gating first, computes robust MAD bounds, circadian
   * sufficiency flags, EMA trend smoothing, and baseline version metadata.
   * @param {Array<{timestamp: string|Date, value: number}>} readings 
   * @param {Object} [config]
   * @param {string} [config.signalName]
   * @param {string} [config.unit]
   * @param {string} [config.measurementMethod] - e.g. 'cuff', 'estimated', 'ppg', 'ecg_derived'
   * @param {boolean} [config.calibrated] - Whether BP/device estimate is calibrated against reference
   * @param {number} [config.version] - Baseline version number
   * @param {Array<Object>} [config.previousVersions] - Prior version snapshots for audit trail
   * @returns {Object} Complete Baseline Profile
   */
  buildMetricBaselineProfile(readings, config = {}) {
    const signalName = config.signalName || 'Unknown Metric';
    const validReadings = (readings || []).filter(r => r && !isSignalArtifact(signalName, r.value));
    const rejectedArtifacts = (readings || []).length - validReadings.length;

    const stats = this.calculateStats(validReadings.map(r => r.value));
    
    // Robust bounds: median +/- (madMultiplier * MAD)
    // If MAD is zero (flat signal), fallback to 5% of median or stdDev
    const madBuffer = stats.mad > 0 ? (stats.mad * this.madMultiplier) : Math.max(stats.stdDev * 1.5, Math.abs(stats.median) * 0.05, 1);
    
    const lowerBound = Number(Math.max(0, stats.median - madBuffer).toFixed(2));
    const upperBound = Number((stats.median + madBuffer).toFixed(2));

    const circadian = this.computeCircadianBaseline(validReadings);
    const emaSeries = this.calculateEMA(validReadings);

    const sufficientCircadianSlots = Object.values(circadian).filter(c => c.isSufficient).length;
    const sufficiencyStatus = stats.count >= this.minSamplesForEstablished
      ? 'established'
      : stats.count >= this.minSamplesForProvisional
        ? 'provisional'
        : 'insufficient';

    const isBpSignal = /BP/i.test(signalName);
    const bpMetadata = isBpSignal ? {
      measurementMethod: config.measurementMethod || 'unspecified',
      calibrated: Boolean(config.calibrated),
      suitableForClinicalBaseline: config.measurementMethod === 'cuff' || Boolean(config.calibrated)
    } : null;

    return {
      signalName,
      unit: config.unit || '',
      version: config.version || 1,
      previousVersions: config.previousVersions || [],
      sampleCount: stats.count,
      rejectedArtifacts,
      sufficiency: {
        status: sufficiencyStatus,
        sampleCount: stats.count,
        minSamplesForProvisional: this.minSamplesForProvisional,
        minSamplesForEstablished: this.minSamplesForEstablished,
        sufficientCircadianSlots,
        hasAdequateCircadianCoverage: sufficientCircadianSlots === 4,
        isSufficientForBaseline: stats.count >= this.minSamplesForProvisional
      },
      emaRole: BASELINE_POLICY_CONFIG.emaRole,
      ...(bpMetadata ? { bpMetadata } : {}),
      stats,
      normalRange: {
        lowerBound,
        upperBound,
        median: stats.median,
        p15: stats.p15,
        p85: stats.p85
      },
      circadian,
      latestEMA: emaSeries.length > 0 ? emaSeries[emaSeries.length - 1] : stats.median,
      lastUpdated: validReadings.length > 0 ? validReadings[validReadings.length - 1].timestamp : null
    };
  }

  /**
   * Computes expected recovery baseline trajectory curve based on clinical protocol models.
   * e.g. Post-Op recovery: knee ROM increases over post-op days 1..14; pain score decreases.
   * @param {number} postOpDay 
   * @param {string} metricType - 'KNEE_FLEXION_ROM', 'GAIT_VELOCITY', 'PAIN_SCORE', 'DAILY_STEPS'
   * @returns {Object} Expected mean and acceptable variance range for that post-op day
   */
  getExpectedTrajectoryBaseline(postOpDay, metricType) {
    const day = Math.max(1, Math.min(90, postOpDay));
    
    switch (metricType) {
      case 'KNEE_FLEXION_ROM': {
        // Sigmoidal recovery from 60 deg on Day 1 to ~115 deg on Day 14+
        const expectedDeg = 65 + (50 / (1 + Math.exp(-0.35 * (day - 6))));
        const margin = Math.max(5, 15 - (day * 0.5));
        return {
          expected: Number(expectedDeg.toFixed(1)),
          lowerBound: Number((expectedDeg - margin).toFixed(1)),
          upperBound: Number((expectedDeg + margin).toFixed(1)),
          unit: 'degrees'
        };
      }
      case 'PAIN_SCORE': {
        // Exponential decrease from ~7 on Day 1 down to ~1.5 on Day 14
        const expectedPain = 1.5 + (6 * Math.exp(-0.25 * (day - 1)));
        return {
          expected: Number(expectedPain.toFixed(1)),
          lowerBound: 0,
          upperBound: Number(Math.min(10, expectedPain + 2.0).toFixed(1)),
          unit: 'NPRS (0-10)'
        };
      }
      case 'GAIT_VELOCITY': {
        // Recovery in m/s from 0.4 m/s to 1.1 m/s
        const expectedVel = 0.4 + (0.75 * (1 - Math.exp(-0.15 * day)));
        return {
          expected: Number(expectedVel.toFixed(2)),
          lowerBound: Number(Math.max(0.2, expectedVel - 0.18).toFixed(2)),
          upperBound: Number((expectedVel + 0.25).toFixed(2)),
          unit: 'm/s'
        };
      }
      case 'DAILY_STEPS': {
        // Step progression from 800 steps to 6000+ steps over 30 days
        const expectedSteps = 800 + (6000 * (1 - Math.exp(-0.08 * day)));
        return {
          expected: Math.round(expectedSteps),
          lowerBound: Math.round(Math.max(300, expectedSteps * 0.65)),
          upperBound: Math.round(expectedSteps * 1.45),
          unit: 'steps/day'
        };
      }
      default:
        return { expected: 0, lowerBound: 0, upperBound: 100, unit: 'units' };
    }
  }

  /**
   * Evaluates the baseline lifecycle state based on observation history and data quality.
   * States: 'insufficient' | 'provisional' | 'established' | 'paused' | 'rebaseline_required'
   * @param {Object} params
   * @param {number} params.calendarDays - Calendar days since enrollment
   * @param {number} params.qualifiedDays - Number of days meeting minimum valid coverage
   * @param {number} params.coverageFraction - Overall valid data coverage ratio (0.0 to 1.0)
   * @param {Object} [params.approvals] - Clinical and operational approvals
   * @param {boolean} [params.qualityPaused] - Data quality issues or prolonged gap
   * @param {boolean} [params.deviceChanged] - Hardware or algorithm change
   * @returns {{ state: string, description: string, isEstablished: boolean }}
   */
  evaluateLifecycleState(params = {}) {
    const {
      calendarDays = 0,
      qualifiedDays = 0,
      coverageFraction = 0,
      approvals = {},
      qualityPaused = false,
      deviceChanged = false
    } = params;

    if (deviceChanged) {
      return {
        state: 'rebaseline_required',
        description: 'Device model or firmware algorithm changed. Prior baseline invalidated; re-baselining required.',
        isEstablished: false
      };
    }

    if (qualityPaused) {
      return {
        state: 'paused',
        description: 'Prolonged telemetry gap or sensor quality degradation. Baseline evaluation temporarily paused.',
        isEstablished: false
      };
    }

    if (qualifiedDays < 7 || calendarDays < 10 || coverageFraction < 0.6) {
      return {
        state: 'insufficient',
        description: `Baseline not established: requires at least 10 calendar days and 7 qualified days with >=80% coverage (Current: ${calendarDays}d / ${qualifiedDays} qualified, ${(coverageFraction * 100).toFixed(1)}% coverage).`,
        isEstablished: false
      };
    }

    if (calendarDays >= 14 && qualifiedDays >= 7 && coverageFraction >= 0.8 && approvals.clinicianApproved) {
      return {
        state: 'established',
        description: 'Personal baseline established and clinician approved. Active longitudinal monitoring enabled.',
        isEstablished: true
      };
    }

    return {
      state: 'provisional',
      description: 'Provisional candidate baseline established with qualified evidence. Awaiting clinical review and 14-day completion.',
      isEstablished: false
    };
  }

  /**
   * Anti-contamination protection: prevents acute illness, deterioration, or prolonged gaps
   * from silently updating the reference baseline and normalizing pathology.
   * @param {Object} context
   * @param {boolean} [context.hasActiveAcuteIllness]
   * @param {boolean} [context.hasSustainedDeterioration]
   * @param {boolean} [context.hasRecentHospitalization]
   * @returns {{ isFrozen: boolean, reason: string|null }}
   */
  isAntiContaminationFrozen(context = {}) {
    if (context.hasActiveAcuteIllness) {
      return { isFrozen: true, reason: 'Active acute illness episode reported. Baseline updates blocked.' };
    }
    if (context.hasSustainedDeterioration) {
      return { isFrozen: true, reason: 'Sustained physiological deterioration in progress. Prevented from poisoning normal baseline.' };
    }
    if (context.hasRecentHospitalization) {
      return { isFrozen: true, reason: 'Recent hospitalization/discharge under review. Active reference locked.' };
    }
    return { isFrozen: false, reason: null };
  }

  /**
   * Controlled baseline update with anti-contamination safeguards and versioned audit trail.
   * Retains prior baseline versions and blocks silent updates during acute illness, deterioration,
   * poor quality, or prolonged telemetry gaps.
   * @param {Object} currentProfile - Existing baseline profile
   * @param {Array<{timestamp: string|Date, value: number}>} newReadings - New window readings
   * @param {Object} [context] - Freeze/quality context & update reason
   * @returns {{ updated: boolean, blocked: boolean, reason: string|null, profile: Object }}
   */
  updateBaselineWithSafeguards(currentProfile, newReadings, context = {}) {
    const freezeCheck = this.isAntiContaminationFrozen(context);
    if (freezeCheck.isFrozen) {
      return { updated: false, blocked: true, reason: freezeCheck.reason, profile: currentProfile };
    }

    if (context.qualityPaused || (context.coverageFraction !== undefined && context.coverageFraction < BASELINE_POLICY_CONFIG.provisionalCoverageFloor)) {
      return {
        updated: false,
        blocked: true,
        reason: 'Poor data quality or prolonged telemetry gap. Baseline update blocked to preserve reference integrity.',
        profile: currentProfile
      };
    }

    const priorSnapshot = currentProfile ? {
      version: currentProfile.version || 1,
      archivedAt: new Date().toISOString(),
      sampleCount: currentProfile.sampleCount,
      normalRange: currentProfile.normalRange,
      lastUpdated: currentProfile.lastUpdated,
      reason: context.updateReason || 'Scheduled controlled baseline update'
    } : null;

    const previousVersions = [
      ...(currentProfile?.previousVersions || []),
      ...(priorSnapshot ? [priorSnapshot] : [])
    ];

    const updatedProfile = this.buildMetricBaselineProfile(newReadings, {
      signalName: currentProfile?.signalName || context.signalName,
      unit: currentProfile?.unit || context.unit,
      measurementMethod: currentProfile?.bpMetadata?.measurementMethod || context.measurementMethod,
      calibrated: currentProfile?.bpMetadata?.calibrated ?? context.calibrated,
      version: (currentProfile?.version || 0) + 1,
      previousVersions
    });

    return {
      updated: true,
      blocked: false,
      reason: context.updateReason || 'Controlled baseline updated and versioned.',
      profile: updatedProfile
    };
  }

  /**
   * Summarizes discrete safety events (falls, near-falls, SOS, geofence) as separate
   * event history records rather than vital-sign averages.
   * @param {Array<Object>} events
   * @returns {Object} Structured event summary
   */
  summarizeSafetyEvents(events = []) {
    const normalized = (events || []).map(e => ({
      eventType: e.eventType || e.type || 'UNKNOWN_EVENT',
      occurredAt: e.occurredAt || e.timestamp || null,
      detectedAt: e.detectedAt || e.timestamp || null,
      ingestedAt: e.ingestedAt || null,
      confidence: e.confidence ?? null,
      status: e.status || 'OPEN',
      acknowledged: Boolean(e.acknowledged || e.status === 'ACKNOWLEDGED' || e.status === 'RESOLVED')
    }));

    return {
      totalEvents: normalized.length,
      unacknowledgedCount: normalized.filter(e => !e.acknowledged).length,
      byType: normalized.reduce((acc, e) => {
        acc[e.eventType] = (acc[e.eventType] || 0) + 1;
        return acc;
      }, {}),
      latestEvent: normalized.length > 0 ? normalized[normalized.length - 1] : null,
      events: normalized
    };
  }

  /**
   * Percentile helper (interpolated)
   * @private
   */
  _percentile(sortedArr, p) {
    if (sortedArr.length === 0) return 0;
    if (sortedArr.length === 1) return sortedArr[0];
    const index = (p / 100) * (sortedArr.length - 1);
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    const weight = index - lower;
    if (upper >= sortedArr.length) return sortedArr[sortedArr.length - 1];
    return sortedArr[lower] * (1 - weight) + sortedArr[upper] * weight;
  }
}
