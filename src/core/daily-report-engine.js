/**
 * @file daily-report-engine.js
 * @description Patient-Specific Daily Health Intelligence Report Engine.
 * 
 * Reconciles authoritative daily telemetry features directly from minute-level observations
 * (per POC specification — never relying on unverified external daily aggregate tables).
 * Computes data-quality completeness, personal baseline deviation, multi-day persistence,
 * deterministic evidence confidence grading, and non-diagnostic clinical review flags.
 */

import { computeDescriptiveStats, formatIsoDate } from './weekly-report-engine.js';
import { BaselineEngine } from './baseline-engine.js';
import { DeviationDetector } from './deviation-detector.js';

export const CONFIDENCE_GRADES = {
  SUPPORTED: 'SUPPORTED',
  LIMITED: 'LIMITED',
  INSUFFICIENT: 'INSUFFICIENT'
};

export const PERSISTENCE_CLASSES = {
  SUSTAINED: 'sustained',
  REPEATED: 'repeated',
  ONE_OFF: 'one_off',
  NONE: 'none',
  INSUFFICIENT: 'insufficient'
};

export class DailyReportEngine {
  /**
   * @param {Object} [options]
   * @param {number} [options.expectedMinutesPerDay=1440] - Default full day expected minutes
   * @param {number} [options.minUsableCoverageFraction=0.8] - Required valid coverage fraction (80%)
   * @param {number} [options.madMultiplier=2.5] - MAD deviation threshold
   */
  constructor(options = {}) {
    this.expectedMinutesPerDay = options.expectedMinutesPerDay || 1440;
    this.minUsableCoverageFraction = options.minUsableCoverageFraction || 0.8;
    this.madMultiplier = options.madMultiplier || 2.5;
    this.cadenceMode = options.cadenceMode || 'minute'; // 'minute' | 'auto'
    this.baselineEngine = new BaselineEngine({ madMultiplier: this.madMultiplier });
    this.deviationDetector = new DeviationDetector({ minSustainedDays: 3 });
  }

  /**
   * Generates authoritative Daily Health Intelligence Report from minute-level telemetry.
   * 
   * @param {Object} params
   * @param {string} params.patientId - Unique patient identifier
   * @param {string} params.patientName - Display name
   * @param {string} params.date - Local calendar date string (YYYY-MM-DD)
   * @param {Array<Object>} params.minuteRecords - Minute telemetry records for this patient
   * @param {Object} [params.personalBaselines] - Established or provisional baselines { resting_hr, hrv, steps, spo2, sleep }
   * @param {Array<Object>} [params.historicalComparisonDays] - Previous 6-13 daily summary objects for persistence calculation
   * @param {Object} [params.patientContext] - Age, conditions, medications, mobility aid
   * @param {string} [params.timezone='Etc/UTC'] - Patient local IANA timezone
   * @returns {Object} Complete Daily Health Intelligence Report
   */
  generateDailyReport(params) {
    const {
      patientId = 'P001',
      patientName = 'Anonymous Patient',
      date = formatIsoDate(new Date()),
      minuteRecords = [],
      records = [],
      personalBaselines = {},
      historicalComparisonDays = [],
      patientContext = {},
      timezone = 'Etc/UTC',
      cadenceMode = this.cadenceMode,
      scheduledMinutesPerDay = null
    } = params;

    const sourceRecords = minuteRecords.length > 0 ? minuteRecords : records;

    // 1. Filter minute records belonging to this local date
    const dayRecords = sourceRecords.filter(r => {
      if (!r.timestamp && !r.minute_start_utc) return false;
      const ts = r.timestamp || r.minute_start_utc;
      const recDate = ts.slice(0, 10);
      return recDate === date;
    });

    // 2. Data Quality & Usability Audit (supports sparse watch cadence when cadenceMode === 'auto')
    const qualityAudit = this._computeQualityAudit(dayRecords, { cadenceMode, scheduledMinutesPerDay });

    // 3. Reconcile Daily Features Directly from Minute Streams
    const derivedFeatures = this._reconcileFeaturesFromMinutes(dayRecords);

    // 4. Compare Derived Features against Personal Baseline
    const baselineComparisons = this._compareAgainstBaselines(derivedFeatures, personalBaselines);

    // 5. Evaluate Multi-Day Persistence
    const persistenceAssessment = this._evaluatePersistence(
      derivedFeatures,
      baselineComparisons,
      historicalComparisonDays
    );

    // 6. Grade Evidence Confidence (Deterministic, non-probabilistic)
    const confidence = this._gradeEvidenceConfidence(qualityAudit, personalBaselines, derivedFeatures);

    // 7. Synthesize Non-Diagnostic Clinical Review Flag
    const reviewFlag = this._generateReviewFlag({
      patientId,
      patientName,
      date,
      qualityAudit,
      derivedFeatures,
      baselineComparisons,
      persistenceAssessment,
      confidence,
      patientContext
    });

    return {
      reportId: `DHR-${patientId}-${date}`,
      reportType: 'DAILY_HEALTH_INTELLIGENCE_REPORT',
      patientId,
      patientName,
      evaluationDate: date,
      timezone,
      generatedAtUtc: new Date().toISOString(),
      patientContext,
      qualityAudit,
      derivedFeatures,
      baselineComparisons,
      persistenceAssessment,
      confidence,
      reviewFlag,
      disclaimer: 'Personalized baseline intelligence output for care team decision-support and shift handover. Does not constitute an autonomous medical diagnosis.'
    };
  }

  /**
   * Audits minute-level records for completeness, missingness, and artifact exclusions.
   * @private
   */
  _computeQualityAudit(dayRecords, options = {}) {
    const receivedSlots = dayRecords.length;
    const baseWindowMinutes = options.scheduledMinutesPerDay || this.expectedMinutesPerDay;

    let detectedCadenceMinutes = 1;
    if (options.cadenceMode === 'auto' && dayRecords.length >= 3) {
      const timestamps = dayRecords
        .map(r => new Date(r.timestamp || r.minute_start_utc).getTime())
        .filter(ms => Number.isFinite(ms))
        .sort((a, b) => a - b);
      const diffs = [];
      for (let i = 1; i < timestamps.length; i++) {
        const minDiff = Math.round((timestamps[i] - timestamps[i - 1]) / 60000);
        if (minDiff >= 1 && minDiff <= 60) diffs.push(minDiff);
      }
      if (diffs.length > 0) {
        diffs.sort((a, b) => a - b);
        detectedCadenceMinutes = diffs[Math.floor(diffs.length / 2)] || 1;
      }
    }

    const expectedSlots = options.cadenceMode === 'auto'
      ? Math.max(receivedSlots, Math.round(baseWindowMinutes / detectedCadenceMinutes))
      : this.expectedMinutesPerDay;
    const missingSlots = Math.max(0, expectedSlots - receivedSlots);
    const missingFraction = Number((missingSlots / expectedSlots).toFixed(3));

    let validSamples = 0;
    let chargingSlots = 0;
    let offWristSlots = 0;
    let poorContactSlots = 0;
    let motionArtifactSlots = 0;
    let offlineSlots = 0;

    dayRecords.forEach(r => {
      const q = this.deviationDetector.evaluateOperationalQuality(r);
      if (q.isQualityIssue) {
        if (q.qualityState === 'CHARGING') chargingSlots++;
        else if (q.qualityState === 'OFF_WRIST') offWristSlots++;
        else if (q.qualityState === 'POOR_CONTACT') poorContactSlots++;
        else if (q.qualityState === 'MOTION_ARTIFACT') motionArtifactSlots++;
        else if (q.qualityState === 'OFFLINE_TRANSPORT') offlineSlots++;
      } else {
        validSamples++;
      }
    });

    const totalExcluded = chargingSlots + offWristSlots + poorContactSlots + motionArtifactSlots;
    const coverageFraction = Number((validSamples / expectedSlots).toFixed(3));
    const coveragePercent = Number((coverageFraction * 100).toFixed(1));

    let operationalState = 'OPTIMAL';
    if (chargingSlots > 300) operationalState = 'EXTENDED_CHARGING';
    else if (offWristSlots > 300) operationalState = 'FREQUENT_OFF_WRIST';
    else if (coverageFraction < 0.6) operationalState = 'INSUFFICIENT_COVERAGE';
    else if (coverageFraction < this.minUsableCoverageFraction) operationalState = 'PARTIAL_COVERAGE';

    return {
      expectedSlots,
      receivedSlots,
      validSamples,
      missingSlots,
      missingFraction,
      coverageFraction,
      coveragePercent,
      operationalState,
      excludedBreakdown: {
        totalExcluded,
        chargingSlots,
        offWristSlots,
        poorContactSlots,
        motionArtifactSlots,
        offlineSlots
      },
      isDayQualified: coverageFraction >= this.minUsableCoverageFraction
    };
  }

  /**
   * Reconciles daily aggregates directly from minute observations.
   * Gated: Resting HR only when steps == 0 or state == resting/sleeping.
   * @private
   */
  _reconcileFeaturesFromMinutes(dayRecords) {
    const restingHrValues = [];
    const allHrValues = [];
    const hrvValues = [];
    const spo2Values = [];
    const rrValues = [];
    const skinTempValues = [];
    let totalSteps = 0;
    let activeMinutes = 0;
    let sleepMinutes = 0;
    let awakeInBedMinutes = 0;

    let maxCumulativeSteps = 0;

    dayRecords.forEach(r => {
      const sig = r.signals || {};
      const hr = Number(sig.RESTING_HR ?? r.heart_rate_bpm ?? r.hr ?? r.resting_hr ?? 0);
      const hrv = Number(sig.HRV ?? r.hrv_rmssd_ms ?? r.hrv ?? 0);
      const spo2 = Number(sig.SPO2 ?? r.spo2_pct ?? r.spo2 ?? 0);
      const rr = Number(sig.RESPIRATORY_RATE ?? r.respiratory_rate_bpm ?? r.respiratory_rate ?? 0);
      const temp = Number(sig.TEMPERATURE ?? r.wrist_skin_temperature_c ?? r.temperature ?? 0);
      const rawSteps = sig.STEPS ?? r.steps_per_minute ?? r.steps;
      const hasStepRate = rawSteps !== undefined && rawSteps !== null;
      const steps = hasStepRate ? Number(rawSteps) : 0;
      const cumSteps = Number(sig.DAILY_STEPS ?? 0);
      if (cumSteps > maxCumulativeSteps) maxCumulativeSteps = cumSteps;

      const state = (r.activity_state || r.state || '').toLowerCase();
      const sleepState = (r.sleep_state || '').toLowerCase();

      // Step accumulation
      if (steps > 0) {
        totalSteps += steps;
        activeMinutes++;
      }

      // HR filtering
      if (hr > 25 && hr < 220) {
        allHrValues.push(hr);
        // Resting Gating: steps must be 0 (or not reported in packet) and state must not be active
        if ((!hasStepRate || steps === 0) && state !== 'active' && state !== 'exercise' && state !== 'walking') {
          restingHrValues.push(hr);
        }
      }

      // HRV
      if (hrv > 2 && hrv < 250) {
        hrvValues.push(hrv);
      }

      // SpO2
      if (spo2 >= 50 && spo2 <= 100) {
        spo2Values.push(spo2);
      }

      // RR
      if (rr >= 6 && rr <= 45) {
        rrValues.push(rr);
      }

      // Skin Temperature
      if (temp >= 25.0 && temp <= 42.0) {
        skinTempValues.push(temp);
      }

      // Sleep detection
      if (sleepState === 'sleeping' || sleepState === 'asleep' || state === 'sleeping') {
        sleepMinutes++;
      } else if (r.in_bed === true && state === 'resting') {
        awakeInBedMinutes++;
      }
    });

    // Compute robust statistics
    const rhrStats = computeDescriptiveStats(restingHrValues, 1);
    const hrvStats = computeDescriptiveStats(hrvValues, 1);
    const spo2Stats = computeDescriptiveStats(spo2Values, 1);
    const rrStats = computeDescriptiveStats(rrValues, 1);
    const tempStats = computeDescriptiveStats(skinTempValues, 2);

    // SpO2 Desaturation count (minutes < 90%)
    const desatMinutesUnder90 = spo2Values.filter(v => v < 90).length;
    const desatMinutesUnder95 = spo2Values.filter(v => v < 95).length;

    if (totalSteps === 0 && maxCumulativeSteps > 0) {
      totalSteps = maxCumulativeSteps;
    }

    // Sleep Efficiency
    const inBedTotal = sleepMinutes + awakeInBedMinutes;
    const sleepEfficiencyPct = inBedTotal > 0 ? Number(((sleepMinutes / inBedTotal) * 100).toFixed(1)) : null;

    return {
      restingHeartRate: {
        dailyMedian: rhrStats.median,
        mean: rhrStats.mean,
        sampleCount: rhrStats.count,
        min: rhrStats.min,
        max: rhrStats.max,
        unit: 'bpm'
      },
      heartRateVariability: {
        nightlyMedian: hrvStats.median,
        sampleCount: hrvStats.count,
        unit: 'ms'
      },
      oxygenSaturation: {
        dailyMedian: spo2Stats.median,
        min: spo2Stats.min,
        desatMinutesUnder90,
        desatMinutesUnder95,
        sampleCount: spo2Stats.count,
        unit: '%'
      },
      respiratoryRate: {
        dailyMedian: rrStats.median,
        sampleCount: rrStats.count,
        unit: '/min'
      },
      skinTemperature: {
        dailyMedian: tempStats.median,
        sampleCount: tempStats.count,
        unit: '°C'
      },
      activityAndMobility: {
        dailySteps: totalSteps,
        activeMinutes,
        sedentaryMinutes: Math.max(0, dayRecords.length - activeMinutes - sleepMinutes)
      },
      sleepSummary: {
        sleepDurationMinutes: sleepMinutes,
        sleepDurationHours: Number((sleepMinutes / 60).toFixed(1)),
        awakeInBedMinutes,
        sleepEfficiencyPct
      }
    };
  }

  /**
   * Compares today's derived features with personal baseline values.
   * @private
   */
  _compareAgainstBaselines(features, baselines = {}) {
    const comparisons = {};

    // Helper for comparing single feature
    const compareMetric = (metricKey, observed, baseProfile, unit, directionPref = 'both') => {
      if (!baseProfile || observed === null || observed === undefined) {
        return {
          status: 'NO_BASELINE',
          observed,
          baselineMedian: null,
          delta: null,
          percentChange: null,
          direction: 'UNKNOWN',
          isDeviation: false,
          unit
        };
      }

      const median = baseProfile.stats?.median || baseProfile.median || 0;
      const mad = baseProfile.stats?.mad || baseProfile.mad || Math.max(1, Math.abs(median) * 0.05);
      const robustSigma = baseProfile.stats?.robustSigma || baseProfile.robustSigma || Number((1.4826 * mad).toFixed(2));
      const threshold = Math.max(this.madMultiplier * robustSigma, 2.0);

      const delta = Number((observed - median).toFixed(2));
      const percentChange = median !== 0 ? Number(((delta / median) * 100).toFixed(1)) : 0;
      const isDeviation = Math.abs(delta) >= threshold;

      let direction = 'NORMAL';
      if (delta > threshold) direction = 'ELEVATED';
      else if (delta < -threshold) direction = 'SUPPRESSED';

      return {
        status: isDeviation ? 'DEVIATION' : 'NORMAL',
        observed,
        baselineMedian: median,
        baselineBand: [
          Number((median - threshold).toFixed(1)),
          Number((median + threshold).toFixed(1))
        ],
        delta,
        percentChange,
        direction,
        isDeviation,
        threshold,
        unit
      };
    };

    comparisons.restingHeartRate = compareMetric(
      'resting_hr',
      features.restingHeartRate.dailyMedian,
      baselines.resting_hr || baselines.restingHeartRate,
      'bpm'
    );

    comparisons.heartRateVariability = compareMetric(
      'hrv',
      features.heartRateVariability.nightlyMedian,
      baselines.hrv || baselines.heartRateVariability,
      'ms',
      'low'
    );

    comparisons.oxygenSaturation = compareMetric(
      'spo2',
      features.oxygenSaturation.dailyMedian,
      baselines.spo2 || baselines.oxygenSaturation,
      '%',
      'low'
    );

    comparisons.dailySteps = compareMetric(
      'daily_steps',
      features.activityAndMobility.dailySteps,
      baselines.daily_steps || baselines.steps,
      'steps',
      'low'
    );

    comparisons.sleepDuration = compareMetric(
      'sleep_duration',
      features.sleepSummary.sleepDurationMinutes,
      baselines.sleep || baselines.sleep_duration,
      'min',
      'low'
    );

    return comparisons;
  }

  /**
   * Evaluates multi-day persistence across the previous comparison window.
   * @private
   */
  _evaluatePersistence(derivedFeatures, baselineComparisons, historicalDays = []) {
    const todayAffected = baselineComparisons.restingHeartRate.isDeviation ||
      baselineComparisons.oxygenSaturation.isDeviation ||
      baselineComparisons.dailySteps.isDeviation;

    // Build timeline of recent days
    const comparisonHistory = historicalDays.map(d => ({
      date: d.date,
      valid: d.qualityAudit?.isDayQualified !== false,
      affected: d.hasDeviation === true
    }));

    // Include today
    comparisonHistory.push({
      date: 'today',
      valid: true,
      affected: todayAffected
    });

    return this.deviationDetector.classifyPersistence(comparisonHistory, 3, 5);
  }

  /**
   * Grades evidence confidence: SUPPORTED, LIMITED, or INSUFFICIENT.
   * @private
   */
  _gradeEvidenceConfidence(qualityAudit, baselines, derivedFeatures) {
    const hasBaseline = baselines.resting_hr || baselines.restingHeartRate;
    const isProvisional = hasBaseline && hasBaseline.lifecycleState === 'provisional';

    if (qualityAudit.coverageFraction < 0.6 || !hasBaseline) {
      return {
        grade: CONFIDENCE_GRADES.INSUFFICIENT,
        reason: 'Data coverage below 60% or personal baseline not established.',
        coveragePercent: qualityAudit.coveragePercent,
        usable: false
      };
    }

    if (qualityAudit.coverageFraction < this.minUsableCoverageFraction || isProvisional) {
      return {
        grade: CONFIDENCE_GRADES.LIMITED,
        reason: 'Provisional baseline or partial coverage (60%–79%). Findings are informative but require care team verification.',
        coveragePercent: qualityAudit.coveragePercent,
        usable: true
      };
    }

    return {
      grade: CONFIDENCE_GRADES.SUPPORTED,
      reason: 'Full data coverage (>80%) with established personal baseline profile and robust signal quality.',
      coveragePercent: qualityAudit.coveragePercent,
      usable: true
    };
  }

  /**
   * Generates actionable, plain-language non-diagnostic clinical review flag.
   * @private
   */
  _generateReviewFlag(context) {
    const {
      patientName,
      derivedFeatures,
      baselineComparisons,
      persistenceAssessment,
      confidence,
      qualityAudit
    } = context;

    const rhrComp = baselineComparisons.restingHeartRate;
    const spo2Comp = baselineComparisons.oxygenSaturation;
    const stepsComp = baselineComparisons.dailySteps;

    // Check for high urgency sustained shifts
    if (persistenceAssessment.isSustained && rhrComp.isDeviation) {
      return {
        triggered: true,
        urgency: 'HIGH',
        category: 'SUSTAINED_PHYSIOLOGICAL_SHIFT',
        headline: `Sustained Resting Heart Rate Elevation (${persistenceAssessment.consecutiveAffected} Consecutive Days)`,
        plainLanguageReason: `Resting heart rate (${rhrComp.observed} bpm) has remained persistently elevated by ${rhrComp.delta > 0 ? '+' : ''}${rhrComp.delta} bpm above personal baseline (${rhrComp.baselineMedian} bpm) across ${persistenceAssessment.consecutiveAffected} consecutive days alongside a ${stepsComp.percentChange}% change in daily mobility. Recommend clinician nursing review for subacute decompensation or infection.`,
        suggestedAction: 'Review clinical shift vitals, assess for early infection/fatigue, and correlate with hydration.'
      };
    }

    // Check for SpO2 desaturation
    if (spo2Comp.isDeviation || derivedFeatures.oxygenSaturation.desatMinutesUnder90 > 5) {
      return {
        triggered: true,
        urgency: 'HIGH',
        category: 'RESPIRATORY_DESATURATION',
        headline: `Nocturnal/Resting SpO2 Desaturation Observed`,
        plainLanguageReason: `Oxygen saturation dipped to ${derivedFeatures.oxygenSaturation.min}% with ${derivedFeatures.oxygenSaturation.desatMinutesUnder90} minutes observed below 90% SpO2 (Baseline median: ${spo2Comp.baselineMedian}%).`,
        suggestedAction: 'Check sensor position and verify room air pulse oximeter spot-reading.'
      };
    }

    // Single-day transient spike
    if (persistenceAssessment.persistenceClass === PERSISTENCE_CLASSES.ONE_OFF) {
      return {
        triggered: true,
        urgency: 'INFO',
        category: 'TRANSIENT_VARIATION',
        headline: `Isolated 1-Day Baseline Fluctuation`,
        plainLanguageReason: `Single-day departure noted in vital telemetry (${rhrComp.isDeviation ? 'RHR: ' + rhrComp.observed + ' bpm' : 'Mobility: ' + stepsComp.observed + ' steps'}). Historical multi-day trend remains non-sustained.`,
        suggestedAction: 'Routine monitoring; observe next 24-48 hours for recurrence.'
      };
    }

    // Data quality alert
    if (qualityAudit.operationalState !== 'OPTIMAL') {
      return {
        triggered: true,
        urgency: 'INFO',
        category: 'DATA_QUALITY_NOTE',
        headline: `Telemetry Quality Note: ${qualityAudit.operationalState.replace(/_/g, ' ')}`,
        plainLanguageReason: `Day had ${qualityAudit.coveragePercent}% valid coverage. ${qualityAudit.excludedBreakdown.chargingSlots} minutes charging, ${qualityAudit.excludedBreakdown.offWristSlots} minutes off-wrist. Data-quality limitation, not physiological deterioration.`,
        suggestedAction: 'Ensure watch is placed on resident wrist after morning charging.'
      };
    }

    return {
      triggered: false,
      urgency: 'NONE',
      category: 'STABLE_MONITORING',
      headline: 'Vitals Stable Within Personal Baseline',
      plainLanguageReason: `${patientName} telemetry parameters are within their normal personal baseline bounds. No sustained deviations observed.`,
      suggestedAction: 'Continue standard care pathway.'
    };
  }

  /**
   * Exports Daily Report as structured FHIR R4 Observation Bundle.
   * @param {Object} report - Output from generateDailyReport
   * @returns {Object} FHIR R4 Bundle
   */
  exportFHIRBundle(report) {
    const fhirObservations = [];

    // RHR Observation
    if (report.derivedFeatures.restingHeartRate.dailyMedian !== null) {
      fhirObservations.push({
        resourceType: 'Observation',
        id: `obs-rhr-${report.patientId}-${report.evaluationDate}`,
        status: 'final',
        category: [{
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
            code: 'vital-signs',
            display: 'Vital Signs'
          }]
        }],
        code: {
          coding: [{
            system: 'http://loinc.org',
            code: '8867-4',
            display: 'Heart rate'
          }],
          text: 'Resting Heart Rate Daily Median'
        },
        subject: { reference: `Patient/${report.patientId}` },
        effectiveDateTime: `${report.evaluationDate}T12:00:00Z`,
        valueQuantity: {
          value: report.derivedFeatures.restingHeartRate.dailyMedian,
          unit: 'beats/minute',
          system: 'http://unitsofmeasure.org',
          code: '/min'
        },
        interpretation: [{
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation',
            code: report.baselineComparisons.restingHeartRate.direction === 'ELEVATED' ? 'H' : report.baselineComparisons.restingHeartRate.direction === 'SUPPRESSED' ? 'L' : 'N'
          }]
        }],
        note: [{ text: report.reviewFlag.plainLanguageReason }]
      });
    }

    return {
      resourceType: 'Bundle',
      id: `bundle-daily-${report.patientId}-${report.evaluationDate}`,
      type: 'collection',
      timestamp: report.generatedAtUtc,
      entry: fhirObservations.map(obs => ({ resource: obs }))
    };
  }

  /**
   * Generates a concise, dual-audience daily summary tailored specifically for:
   * 1. Caregivers & Nursing Staff (actionable, plain English, immediate bedside tasks)
   * 2. Doctors & Clinicians (evidence-backed deviations, persistence, and differential triggers)
   * 
   * @param {Object} report - Output from generateDailyReport
   * @returns {Object} Structured concise summary with markdown formatting
   */
  generateConciseDailySummary(report) {
    const {
      patientId,
      patientName,
      evaluationDate,
      derivedFeatures,
      baselineComparisons,
      persistenceAssessment,
      confidence,
      qualityAudit,
      reviewFlag
    } = report;

    const rhr = derivedFeatures.restingHeartRate;
    const hrv = derivedFeatures.heartRateVariability;
    const spo2 = derivedFeatures.oxygenSaturation;
    const steps = derivedFeatures.activityAndMobility;
    const sleep = derivedFeatures.sleepSummary;

    // Traffic light status
    let statusPill = '🟢 STABLE';
    let urgencyLevel = 'NORMAL';
    if (reviewFlag.urgency === 'HIGH') {
      statusPill = '🔴 ATTENTION REQUIRED';
      urgencyLevel = 'CRITICAL';
    } else if (reviewFlag.urgency === 'MEDIUM' || reviewFlag.category === 'TRANSIENT_VARIATION') {
      statusPill = '🟡 MONITOR / CAUTION';
      urgencyLevel = 'WARNING';
    }

    // Caregiver-specific action recommendations
    const bedsideActions = [];
    if (reviewFlag.urgency === 'HIGH') {
      if (baselineComparisons.restingHeartRate.isDeviation) {
        bedsideActions.push('Perform immediate bedside spot-check of pulse, BP, and axillary temperature.');
        bedsideActions.push('Assess for signs of infection (cough, surgical site redness/warmth, dysuria).');
        bedsideActions.push('Encourage oral hydration and report to shift charge nurse.');
      }
      if (spo2.desatMinutesUnder90 > 0 || baselineComparisons.oxygenSaturation.isDeviation) {
        bedsideActions.push('Verify room air pulse oximeter reading; reposition resident upright.');
      }
    } else if (qualityAudit.operationalState !== 'OPTIMAL') {
      bedsideActions.push(`Check watch fit and placement: ${qualityAudit.excludedBreakdown.offWristSlots} mins off-wrist recorded.`);
      bedsideActions.push('Ensure watch is properly docked and charged during morning wash routine.');
    } else {
      bedsideActions.push('Maintain scheduled mobility routine and hydration.');
      bedsideActions.push('Standard resident shift monitoring.');
    }

    // Doctor-specific deviations
    const doctorDeviations = [];
    Object.entries(baselineComparisons).forEach(([key, comp]) => {
      if (comp.isDeviation) {
        doctorDeviations.push({
          metric: key,
          observed: comp.observed,
          baselineMedian: comp.baselineMedian,
          delta: `${comp.delta > 0 ? '+' : ''}${comp.delta} ${comp.unit}`,
          percentChange: `${comp.percentChange > 0 ? '+' : ''}${comp.percentChange}%`,
          direction: comp.direction,
          threshold: comp.threshold
        });
      }
    });

    // Doctor differential considerations (Non-diagnostic clinical decision support)
    const differentialTriggers = [];
    if (persistenceAssessment.isSustained && baselineComparisons.restingHeartRate.direction === 'ELEVATED') {
      differentialTriggers.push('Sustained subacute systemic stress: Correlate with early surgical site infection, UTI, or cardiopulmonary decompensation.');
      differentialTriggers.push('Medication review: Confirm recent titration or missed doses (e.g. beta-blockers).');
    }
    if (spo2.desatMinutesUnder90 > 5) {
      differentialTriggers.push('Nocturnal desaturation: Evaluate for sleep-disordered breathing / hypoventilation vs sensor dislodgement.');
    }
    if (steps.dailySteps < 1000 && baselineComparisons.dailySteps.isDeviation) {
      differentialTriggers.push('Acute mobility suppression: Assess pain levels, joint swelling, or orthostatic fatigue.');
    }

    // Formatted Concise Text for direct rendering
    const formattedMarkdown = `
### Daily Physiological Summary: ${patientName} (${patientId})
**Date:** ${evaluationDate} | **Status:** ${statusPill} | **Confidence:** ${confidence.grade} (${qualityAudit.coveragePercent}% coverage)

---

#### 📋 FOR CAREGIVERS & NURSES (Shift Handover)
* **What Changed Today:** ${reviewFlag.plainLanguageReason}
* **Vitals at a Glance:**
  * Resting Heart Rate: **${rhr.dailyMedian !== null ? rhr.dailyMedian + ' bpm' : '—'}** (${baselineComparisons.restingHeartRate.direction})
  * Blood Oxygen (SpO₂): **${spo2.dailyMedian !== null ? spo2.dailyMedian + '%' : '—'}** (Min: ${spo2.min !== null ? spo2.min + '%' : '—'})
  * Daily Steps: **${steps.dailySteps.toLocaleString()} steps** (${steps.activeMinutes} active mins)
  * Sleep: **${sleep.sleepDurationHours} hours** (${sleep.sleepEfficiencyPct !== null ? sleep.sleepEfficiencyPct + '% efficiency' : 'efficiency unrecorded'})
* **Immediate Bedside Actions:**
${bedsideActions.map(a => `  - ${a}`).join('\n')}

---

#### 🩺 FOR DOCTORS & CLINICIANS (Clinical Evidence & Trajectory)
* **Baseline Deviations:**
${doctorDeviations.length > 0
        ? doctorDeviations.map(d => `  - **${d.metric}:** Observed ${d.observed} vs Baseline ${d.baselineMedian} (Δ ${d.delta}, ${d.percentChange}, ${d.direction})`).join('\n')
        : '  - All core telemetry features remained within personal baseline bands.'}
* **Persistence & Trend:** ${persistenceAssessment.explanation}
* **Quality & Exclusions:** ${qualityAudit.validSamples} valid minutes (${qualityAudit.coveragePercent}% coverage). Excluded: ${qualityAudit.excludedBreakdown.chargingSlots}m charging, ${qualityAudit.excludedBreakdown.offWristSlots}m off-wrist, ${qualityAudit.excludedBreakdown.motionArtifactSlots}m motion artifacts.
* **Differential Considerations (Decision-Support):**
${differentialTriggers.length > 0 ? differentialTriggers.map(t => `  - ${t}`).join('\n') : '  - Telemetry stable. No acute clinical escalation indicated.'}
`.trim();

    return {
      patientId,
      patientName,
      date: evaluationDate,
      statusPill,
      urgencyLevel,
      forCaregivers: {
        headline: reviewFlag.headline,
        summary: reviewFlag.plainLanguageReason,
        vitalsSnapshot: {
          restingHeartRate: `${rhr.dailyMedian} bpm`,
          spo2: `${spo2.dailyMedian}%`,
          dailySteps: `${steps.dailySteps} steps`,
          sleepDuration: `${sleep.sleepDurationHours} hrs`
        },
        bedsideActions
      },
      forDoctors: {
        headline: reviewFlag.headline,
        baselineDeviations: doctorDeviations,
        persistence: persistenceAssessment,
        telemetryQuality: {
          coveragePercent: qualityAudit.coveragePercent,
          validMinutes: qualityAudit.validSamples,
          excludedMinutes: qualityAudit.excludedBreakdown.totalExcluded
        },
        differentialTriggers
      },
      formattedMarkdown
    };
  }
}
