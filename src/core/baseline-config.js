/**
 * @file baseline-config.js
 * @description Single source of truth for StealthEra Personal Baseline & Longitudinal Intelligence
 * policy defaults, circadian slots, sufficiency thresholds, and physiological artifact bounds.
 * Aligned with the StealthEra / Spline AI Working Framework specification.
 */

export const BASELINE_POLICY_CONFIG = {
  // Lifecycle & lookback windows
  defaultWindowSize: 14,              // 14-day initial observation window
  provisionalMinCalendarDays: 10,     // 10-15 day provisional baseline eligibility
  minQualifiedDays: 7,                // Minimum qualified days required
  minCoverageFraction: 0.8,           // >= 80% valid wear coverage for established state
  provisionalCoverageFloor: 0.6,      // < 60% coverage -> insufficient

  // Robust statistics & deviation thresholds
  madMultiplier: 2.5,                 // Normal band: Median +/- 2.5 * MAD
  modifiedZWarning: 2.5,              // |M_i| >= 2.5 -> WARNING
  modifiedZCritical: 3.5,             // |M_i| >= 3.5 -> CRITICAL

  // Exponential Moving Average (EMA)
  emaAlpha: 0.2,                      // Smoothing factor alpha = 0.2
  emaRole: 'TREND_SMOOTHING_ONLY',    // Smooths displayed trend; reference baseline uses Median/MAD

  // Sample sufficiency & persistence
  minSamplesForProvisional: 10,       // Minimum valid samples for provisional baseline
  minSamplesForEstablished: 30,       // Minimum valid samples for full-confidence established baseline
  minCircadianSamples: 3,             // Minimum observations per UTC circadian slot before fallback
  minSustainedDays: 3,                // Consecutive days required for sustained baseline shift
  minQualifiedComparisonDays: 5,      // Minimum qualified days for persistence classification

  // UTC Circadian buckets
  circadianSlots: {
    NIGHT: { startHourUtc: 0, endHourUtc: 6 },
    MORNING: { startHourUtc: 6, endHourUtc: 12 },
    AFTERNOON: { startHourUtc: 12, endHourUtc: 18 },
    EVENING: { startHourUtc: 18, endHourUtc: 24 }
  }
};

/**
 * Unified physiological validity bounds for artifact rejection across batch and streaming engines.
 */
export const CORE_SIGNAL_BOUNDS = {
  RESTING_HR: { min: 25, max: 220, unit: 'bpm' },
  HEART_RATE: { min: 25, max: 220, unit: 'bpm' },
  HRV: { min: 2, max: 250, unit: 'ms' },
  SPO2: { min: 50, max: 100, unit: '%' },
  TEMPERATURE: { min: 30.0, max: 43.0, unit: '°C' },
  RESPIRATORY_RATE: { min: 6, max: 50, unit: 'br/min' },
  SYSTOLIC_BP: { min: 40, max: 280, unit: 'mmHg' },
  DIASTOLIC_BP: { min: 20, max: 160, unit: 'mmHg' },
  KNEE_FLEXION_ROM: { min: -10, max: 160, unit: 'degrees' },
  PAIN_SCORE: { min: 0, max: 10, unit: 'NPRS' },
  DAILY_STEPS: { min: 0, max: 100000, unit: 'steps/day' },
  STEPS: { min: 0, max: 500, unit: 'steps/min' }, // Per-minute streaming tick threshold
  GAIT_VELOCITY: { min: 0.1, max: 4.0, unit: 'm/s' },
  SWELLING_SCORE: { min: 0, max: 3, unit: 'grade' },
  STRESS_SCORE: { min: 0, max: 100, unit: '/100' },
  FATIGUE_SCORE: { min: 0, max: 100, unit: '/100' },
  ECG_QTC: { min: 250, max: 700, unit: 'ms' },
  ECG_HR: { min: 25, max: 220, unit: 'bpm' }
};

/**
 * Resolves the UTC circadian slot for a given ISO timestamp or Date.
 * @param {string|Date} [timestamp]
 * @returns {'NIGHT'|'MORNING'|'AFTERNOON'|'EVENING'}
 */
export function getUtcCircadianSlot(timestamp) {
  const d = timestamp ? new Date(timestamp) : new Date();
  const hour = d.getUTCHours();
  if (hour >= 0 && hour < 6) return 'NIGHT';
  if (hour >= 6 && hour < 12) return 'MORNING';
  if (hour >= 12 && hour < 18) return 'AFTERNOON';
  return 'EVENING';
}

/**
 * Checks whether a single reading is non-physiological artifact noise.
 * @param {string} signalName
 * @param {number} value
 * @returns {boolean}
 */
export function isSignalArtifact(signalName, value) {
  if (value === null || value === undefined || typeof value !== 'number' || isNaN(value) || !isFinite(value)) {
    return true;
  }
  if (!signalName) return false;

  const upper = signalName.toUpperCase();
  const exact = CORE_SIGNAL_BOUNDS[upper];
  if (exact) {
    return value < exact.min || value > exact.max;
  }

  const matchedKey = Object.keys(CORE_SIGNAL_BOUNDS).find(k => upper.includes(k));
  if (matchedKey) {
    const b = CORE_SIGNAL_BOUNDS[matchedKey];
    return value < b.min || value > b.max;
  }
  return false;
}

