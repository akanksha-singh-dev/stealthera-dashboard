/**
 * @file deviation-detector.js
 * @description Meaningful Deviation & Trend Detection Engine.
 * Detects acute spikes, sustained baseline shifts, trend slopes, 
 * trajectory lags, and filters artifact noise.
 */

import { BASELINE_POLICY_CONFIG, isSignalArtifact } from './baseline-config.js';

export class DeviationDetector {
  /**
   * @param {Object} [options]
   * @param {number} [options.modifiedZWarning=2.5] - Modified Z threshold for Warning
   * @param {number} [options.modifiedZCritical=3.5] - Modified Z threshold for Critical
   * @param {number} [options.minSustainedDays=3] - Days required to declare sustained baseline shift
   */
  constructor(options = {}) {
    this.modifiedZWarning = options.modifiedZWarning || BASELINE_POLICY_CONFIG.modifiedZWarning;
    this.modifiedZCritical = options.modifiedZCritical || BASELINE_POLICY_CONFIG.modifiedZCritical;
    this.minSustainedDays = options.minSustainedDays || BASELINE_POLICY_CONFIG.minSustainedDays;
  }

  /**
   * Computes Modified Z-Score using Median Absolute Deviation (MAD).
   * Modified Z = 0.6745 * (x - median) / MAD
   * @param {number} value 
   * @param {number} median 
   * @param {number} mad 
   * @returns {number} Modified Z score
   */
  calculateModifiedZScore(value, median, mad) {
    if (!mad || mad === 0) {
      // Fallback if zero variance: use simple % difference or standard Z substitute
      const diff = value - median;
      if (Math.abs(diff) < 1e-5) return 0;
      return (diff / (Math.abs(median) * 0.05 || 1.0)) * 0.6745;
    }
    return (0.6745 * (value - median)) / mad;
  }

  /**
   * Evaluates if a single reading or latest observation is a physiological artifact or true anomaly.
   * @param {number} value 
   * @param {string} signalName 
   * @returns {boolean} True if artifact noise
   */
  isArtifactNoise(value, signalName) {
    return isSignalArtifact(signalName, value);
  }

  /**
   * Detects acute deviation for a given reading against a baseline profile.
   * @param {number} value 
   * @param {Object} baselineProfile - Output from BaselineEngine.buildMetricBaselineProfile
   * @param {string} [timeOfDay] - 'NIGHT', 'MORNING', 'AFTERNOON', 'EVENING'
   * @returns {Object} Acute deviation report
   */
  detectAcuteDeviation(value, baselineProfile, timeOfDay = null) {
    if (this.isArtifactNoise(value, baselineProfile.signalName)) {
      return {
        isDeviation: false,
        severity: 'ARTIFACT_NOISE',
        direction: 'NONE',
        zScore: 0,
        dataQuality: 'REJECTED_ARTIFACT',
        message: `Reading ${value} rejected as non-physiological artifact.`,
        baselineValue: baselineProfile.stats.median,
        deviationValue: value
      };
    }

    // Determine baseline median & mad (circadian-adjusted if sufficient observations exist)
    let median = baselineProfile.stats.median;
    let mad = baselineProfile.stats.mad;
    let circadianUsed = false;

    if (
      timeOfDay &&
      baselineProfile.circadian &&
      baselineProfile.circadian[timeOfDay] &&
      baselineProfile.circadian[timeOfDay].count >= BASELINE_POLICY_CONFIG.minCircadianSamples
    ) {
      median = baselineProfile.circadian[timeOfDay].median;
      mad = baselineProfile.circadian[timeOfDay].mad;
      circadianUsed = true;
    }

    const zScore = this.calculateModifiedZScore(value, median, mad);
    const absZ = Math.abs(zScore);

    let severity = 'NORMAL';
    let isDeviation = false;

    if (absZ >= this.modifiedZCritical) {
      severity = 'CRITICAL';
      isDeviation = true;
    } else if (absZ >= this.modifiedZWarning) {
      severity = 'WARNING';
      isDeviation = true;
    } else if (value < baselineProfile.normalRange.lowerBound || value > baselineProfile.normalRange.upperBound) {
      severity = 'MILD';
      isDeviation = true;
    }

    const direction = value > median ? 'HIGH' : value < median ? 'LOW' : 'STABLE';

    return {
      isDeviation,
      severity,
      direction,
      zScore: Number(zScore.toFixed(2)),
      deviationDelta: Number((value - median).toFixed(2)),
      percentChange: median !== 0 ? Number((((value - median) / median) * 100).toFixed(1)) : 0,
      baselineMedian: median,
      observedValue: value,
      circadianUsed,
      dataQuality: 'VALID',
      normalRange: baselineProfile.normalRange,
      message: isDeviation 
        ? `${baselineProfile.signalName} is significantly ${direction.toLowerCase()} (${value} vs baseline ${median}, Z=${zScore.toFixed(1)})`
        : `${baselineProfile.signalName} within expected normal baseline.`
    };
  }

  /**
   * Performs Linear Regression to compute trend slope and direction over a window of readings.
   * @param {Array<{timestamp: string|Date, value: number}>} timeSeries 
   * @returns {Object} Linear trend details (slope, R-squared, direction)
   */
  calculateTrendSlope(timeSeries) {
    if (!timeSeries || timeSeries.length < 2) {
      return { slope: 0, rSquared: 0, direction: 'STABLE', changePerDay: 0 };
    }

    const validSeries = timeSeries.filter(d => typeof d.value === 'number' && !isNaN(d.value));
    if (validSeries.length < 2) return { slope: 0, rSquared: 0, direction: 'STABLE', changePerDay: 0 };

    const startTime = new Date(validSeries[0].timestamp).getTime();
    const points = validSeries.map(d => ({
      xDays: (new Date(d.timestamp).getTime() - startTime) / (1000 * 60 * 60 * 24),
      y: d.value
    }));

    const n = points.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0, sumYY = 0;

    points.forEach(p => {
      sumX += p.xDays;
      sumY += p.y;
      sumXY += (p.xDays * p.y);
      sumXX += (p.xDays * p.xDays);
      sumYY += (p.y * p.y);
    });

    const slope = (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX || 1);
    const intercept = (sumY - slope * sumX) / n;

    // R-squared
    const yMean = sumY / n;
    const ssTot = points.reduce((acc, p) => acc + Math.pow(p.y - yMean, 2), 0);
    const ssRes = points.reduce((acc, p) => acc + Math.pow(p.y - (slope * p.xDays + intercept), 2), 0);
    const rSquared = ssTot > 0 ? Math.max(0, 1 - (ssRes / ssTot)) : 0;

    let direction = 'STABLE';
    if (Math.abs(slope) > 0.05) {
      direction = slope > 0 ? 'INCREASING' : 'DECREASING';
    }

    return {
      slope: Number(slope.toFixed(3)), // unit change per day
      intercept: Number(intercept.toFixed(2)),
      rSquared: Number(rSquared.toFixed(2)),
      direction,
      totalDays: Number(points[points.length - 1].xDays.toFixed(1)),
      changePerDay: Number(slope.toFixed(2))
    };
  }

  /**
   * Detects multi-day sustained baseline shifts or steady drift.
   * @param {Array<{timestamp: string|Date, value: number}>} recentReadings - Last N days (e.g. 7 days)
   * @param {Object} baselineProfile - Historic baseline
   * @returns {Object} Sustained shift details
   */
  detectSustainedShift(recentReadings, baselineProfile) {
    if (!recentReadings || recentReadings.length < this.minSustainedDays) {
      return { hasSustainedShift: false, shiftType: 'INSUFFICIENT_DATA' };
    }

    const trend = this.calculateTrendSlope(recentReadings);
    
    // Calculate how many recent readings consecutive out of bounds
    const median = baselineProfile.stats.median;
    const mad = baselineProfile.stats.mad;
    const lower = baselineProfile.normalRange.lowerBound;
    const upper = baselineProfile.normalRange.upperBound;

    let consecutiveHigh = 0;
    let consecutiveLow = 0;

    recentReadings.forEach(r => {
      if (r.value > upper) {
        consecutiveHigh++;
        consecutiveLow = 0;
      } else if (r.value < lower) {
        consecutiveLow++;
        consecutiveHigh = 0;
      } else {
        consecutiveHigh = 0;
        consecutiveLow = 0;
      }
    });

    const isSustainedHigh = consecutiveHigh >= this.minSustainedDays;
    const isSustainedLow = consecutiveLow >= this.minSustainedDays;
    const hasSustainedShift = isSustainedHigh || isSustainedLow || (trend.rSquared > 0.65 && Math.abs(trend.slope) > 0.1);

    const shiftType = isSustainedHigh ? 'SUSTAINED_HIGH_DRIFT' 
      : isSustainedLow ? 'SUSTAINED_LOW_DRIFT'
      : (trend.direction !== 'STABLE' && trend.rSquared > 0.65) ? `STEADY_${trend.direction}_TREND`
      : 'STABLE_VARIATION';

    return {
      hasSustainedShift,
      shiftType,
      trend,
      consecutiveOutOfBoundDays: Math.max(consecutiveHigh, consecutiveLow),
      baselineMedian: median,
      recentMedian: Number((recentReadings.reduce((a, b) => a + b.value, 0) / recentReadings.length).toFixed(2))
    };
  }

  /**
   * Detects trajectory lag/stall compared to post-op / rehabilitation recovery targets.
   * @param {number} observedValue 
   * @param {number} postOpDay 
   * @param {string} metricType 
   * @param {Object} baselineEngine 
   * @returns {Object} Trajectory analysis
   */
  evaluateTrajectoryLag(observedValue, postOpDay, metricType, baselineEngine) {
    const expected = baselineEngine.getExpectedTrajectoryBaseline(postOpDay, metricType);
    const delta = observedValue - expected.expected;
    const isBelowLower = observedValue < expected.lowerBound;
    const isAboveUpper = observedValue > expected.upperBound;

    let status = 'ON_TRACK';
    // For ROM / Steps / Velocity: below expected is negative lag
    // For Pain: above expected is negative lag
    if (metricType === 'PAIN_SCORE') {
      if (isAboveUpper) status = 'EXCESSIVE_PAIN_STALL';
      else if (observedValue <= expected.expected) status = 'OPTIMAL_PAIN_REDUCTION';
    } else {
      if (isBelowLower) status = 'RECOVERY_LAG_STALLED';
      else if (observedValue >= expected.upperBound) status = 'ACCELERATED_RECOVERY';
    }

    return {
      status,
      postOpDay,
      observedValue,
      expectedTarget: expected.expected,
      expectedBounds: [expected.lowerBound, expected.upperBound],
      deltaFromExpected: Number(delta.toFixed(2)),
      unit: expected.unit
    };
  }

  /**
   * Classifies longitudinal multi-day persistence according to clinical telemetry specification:
   * - 'sustained': at least 3 consecutive affected days AND >= 5 qualified comparison days
   * - 'repeated': at least 2 affected days without consecutive 3-day streak
   * - 'one_off': exactly 1 affected day
   * - 'none': 0 affected days
   * - 'insufficient': fewer than 5 valid comparison days
   * @param {Array<{ affected: boolean, valid: boolean, date: string }>} dailyHistory 
   * @param {number} [minConsecutive=3]
   * @param {number} [minQualified=5]
   * @returns {{ persistenceClass: string, affectedDays: number, validDays: number, consecutiveAffected: number, isSustained: boolean }}
   */
  classifyPersistence(dailyHistory = [], minConsecutive = 3, minQualified = 5) {
    if (!dailyHistory || dailyHistory.length === 0) {
      return {
        persistenceClass: 'insufficient',
        affectedDays: 0,
        validDays: 0,
        consecutiveAffected: 0,
        isSustained: false,
        explanation: 'No daily comparison history available.'
      };
    }

    const validDays = dailyHistory.filter(d => d.valid !== false);
    const validCount = validDays.length;

    let longestStreak = 0;
    let currentStreak = 0;
    let totalAffected = 0;

    dailyHistory.forEach(d => {
      if (d.valid !== false && d.affected) {
        totalAffected++;
        currentStreak++;
        if (currentStreak > longestStreak) longestStreak = currentStreak;
      } else {
        currentStreak = 0;
      }
    });

    if (validCount < minQualified) {
      return {
        persistenceClass: 'insufficient',
        affectedDays: totalAffected,
        validDays: validCount,
        consecutiveAffected: longestStreak,
        isSustained: false,
        explanation: `Insufficient qualified comparison periods: ${validCount}/${minQualified} days.`
      };
    }

    if (longestStreak >= minConsecutive) {
      return {
        persistenceClass: 'sustained',
        affectedDays: totalAffected,
        validDays: validCount,
        consecutiveAffected: longestStreak,
        isSustained: true,
        explanation: `Sustained multi-day shift: ${longestStreak} consecutive affected days across ${validCount} valid days.`
      };
    }

    if (totalAffected >= 2) {
      return {
        persistenceClass: 'repeated',
        affectedDays: totalAffected,
        validDays: validCount,
        consecutiveAffected: longestStreak,
        isSustained: false,
        explanation: `Repeated deviation: ${totalAffected} affected days observed without sustained consecutive streak.`
      };
    }

    if (totalAffected === 1) {
      return {
        persistenceClass: 'one_off',
        affectedDays: 1,
        validDays: validCount,
        consecutiveAffected: 1,
        isSustained: false,
        explanation: 'Isolated one-off fluctuation; no multi-day persistence observed.'
      };
    }

    return {
      persistenceClass: 'none',
      affectedDays: 0,
      validDays: validCount,
      consecutiveAffected: 0,
      isSustained: false,
      explanation: 'All readings remained within expected personal baseline band.'
    };
  }

  /**
   * Distinguishes technical data-quality states from physiological patient deterioration.
   * Charging, off-wrist, poor contact, or network offline are treated as reliability states.
   * @param {Object} record - Wearable minute telemetry row
   * @returns {{ isQualityIssue: boolean, qualityState: string, reason: string }}
   */
  evaluateOperationalQuality(record = {}) {
    if (record.charging === true) {
      return { isQualityIssue: true, qualityState: 'CHARGING', reason: 'Device connected to charger. Vitals excluded.' };
    }
    if (record.wear_state === 'not_worn' || record.wear_status === 'off_wrist' || record.is_on_wrist === false) {
      return { isQualityIssue: true, qualityState: 'OFF_WRIST', reason: 'Device off-wrist. Excluded from physiological baseline.' };
    }
    if (record.poor_contact === true || (record.contact_quality !== undefined && record.contact_quality < 0.5)) {
      return { isQualityIssue: true, qualityState: 'POOR_CONTACT', reason: 'Poor optical sensor contact. Reading unreliable.' };
    }
    if (record.motion_artifact === true || (record.imu_quality !== undefined && record.imu_quality < 0.4)) {
      return { isQualityIssue: true, qualityState: 'MOTION_ARTIFACT', reason: 'High motion artifact detected during measurement.' };
    }
    if (record.network_state === 'offline' || record.is_offline === true) {
      return { isQualityIssue: true, qualityState: 'OFFLINE_TRANSPORT', reason: 'Device offline. Delivery latency delayed; locally buffered.' };
    }
    return { isQualityIssue: false, qualityState: 'VALID_TELEMETRY', reason: 'Quality checks passed.' };
  }
}
