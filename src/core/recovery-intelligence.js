/**
 * @file recovery-intelligence.js
 * @description Longitudinal Multi-Domain Recovery & Trajectory Intelligence Engine.
 * 
 * Tracks physiological, autonomic, sleep, and functional mobility recovery
 * against a fixed, pre-event personal baseline without allowing active deterioration
 * to contaminate the reference baseline. Avoids arbitrary single composite recovery scores
 * in favor of transparent, domain-level evidence.
 */

export const RECOVERY_TRAJECTORY_STATES = {
  STABLE: 'STABLE',
  TOWARD_BASELINE: 'TOWARD_BASELINE',
  FURTHER_FROM_BASELINE: 'FURTHER_FROM_BASELINE',
  RETURNED_TO_BASELINE: 'RETURNED_TO_BASELINE',
  UNCERTAIN: 'UNCERTAIN'
};

export class RecoveryIntelligenceEngine {
  /**
   * @param {Object} [options]
   * @param {number} [options.stabilityBandMultiplier=1.5] - MAD multiplier for normal recovery band
   * @param {number} [options.minConsecutiveDays=3] - Consecutive days required for trajectory state
   */
  constructor(options = {}) {
    this.stabilityBandMultiplier = options.stabilityBandMultiplier || 1.5;
    this.minConsecutiveDays = options.minConsecutiveDays || 3;
  }

  /**
   * Evaluates recovery trajectory for a specific domain across a timeline of daily features.
   * Compares each day's observed value with a frozen pre-event baseline.
   * 
   * @param {Object} params
   * @param {string} params.domainName - 'autonomic_rhr', 'autonomic_hrv', 'sleep_duration', 'mobility_steps'
   * @param {Array<{ date: string, value: number, valid: boolean }>} params.timeline - Daily feature values
   * @param {Object} params.fixedBaseline - Pre-event personal baseline { median, mad, p15, p85 }
   * @param {string} [params.direction='higher_is_better'] - 'higher_is_better' (HRV, steps, sleep) or 'lower_is_better' (RHR, pain)
   * @returns {Object} Domain recovery trajectory report
   */
  evaluateDomainTrajectory(params) {
    const {
      domainName,
      timeline = [],
      fixedBaseline = {},
      direction = 'higher_is_better'
    } = params;

    const median = fixedBaseline.median || 0;
    const mad = fixedBaseline.mad || Math.max(1, Math.abs(median) * 0.05);
    const band = {
      lower: fixedBaseline.p15 !== undefined ? fixedBaseline.p15 : median - (this.stabilityBandMultiplier * mad),
      upper: fixedBaseline.p85 !== undefined ? fixedBaseline.p85 : median + (this.stabilityBandMultiplier * mad)
    };

    const validDays = timeline.filter(t => t.valid !== false && typeof t.value === 'number' && !isNaN(t.value));
    if (validDays.length < 2) {
      return {
        domainName,
        trajectoryState: RECOVERY_TRAJECTORY_STATES.UNCERTAIN,
        evidenceCount: validDays.length,
        summary: `Insufficient data (${validDays.length} valid days) to establish recovery trajectory.`,
        latestDistance: null,
        trendSlope: 0,
        fixedBaseline
      };
    }

    // Calculate distance to fixed baseline for each point
    const distances = validDays.map(d => ({
      date: d.date,
      value: d.value,
      // absolute distance to median
      distToMedian: Math.abs(d.value - median),
      // signed delta
      delta: d.value - median,
      isWithinBand: d.value >= band.lower && d.value <= band.upper
    }));

    const latest = distances[distances.length - 1];
    const initial = distances[0];

    // Compute distance change over time (regression slope of distance to baseline)
    const n = distances.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
    distances.forEach((pt, idx) => {
      sumX += idx;
      sumY += pt.distToMedian;
      sumXY += idx * pt.distToMedian;
      sumXX += idx * idx;
    });

    const distSlope = (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX || 1);

    // Evaluate trajectory state
    let trajectoryState = RECOVERY_TRAJECTORY_STATES.STABLE;
    let summary = '';

    const consecutiveWithinBand = distances.slice(-this.minConsecutiveDays).every(d => d.isWithinBand);
    if (consecutiveWithinBand && distances.length >= this.minConsecutiveDays) {
      trajectoryState = RECOVERY_TRAJECTORY_STATES.RETURNED_TO_BASELINE;
      summary = `${domainName} has sustained return within personal baseline band (${band.lower} - ${band.upper}).`;
    } else if (distSlope < -0.15) {
      // Distance to baseline is shrinking -> moving toward normal
      trajectoryState = RECOVERY_TRAJECTORY_STATES.TOWARD_BASELINE;
      summary = `${domainName} shows sustained recovery trajectory, steadily converging toward personal baseline.`;
    } else if (distSlope > 0.15) {
      // Distance to baseline is growing -> deviating further
      trajectoryState = RECOVERY_TRAJECTORY_STATES.FURTHER_FROM_BASELINE;
      summary = `${domainName} is deteriorating further from baseline (divergence slope: +${distSlope.toFixed(2)}/day).`;
    } else if (latest.isWithinBand) {
      trajectoryState = RECOVERY_TRAJECTORY_STATES.STABLE;
      summary = `${domainName} is currently stable within personal variability bounds.`;
    } else {
      trajectoryState = RECOVERY_TRAJECTORY_STATES.UNCERTAIN;
      summary = `${domainName} exhibits plateaued or fluctuating pattern outside normal envelope.`;
    }

    return {
      domainName,
      trajectoryState,
      evidenceCount: validDays.length,
      latestValue: latest.value,
      latestDelta: Number(latest.delta.toFixed(2)),
      latestDistanceToBaseline: Number(latest.distToMedian.toFixed(2)),
      distanceSlopePerDay: Number(distSlope.toFixed(3)),
      isWithinBaselineBand: latest.isWithinBand,
      baselineBand: band,
      summary,
      dailyDistances: distances
    };
  }

  /**
   * Evaluates comprehensive multi-domain recovery report across all physiological channels.
   * Combines Cardiac, Autonomic, Sleep, and Mobility domains transparently.
   * 
   * @param {Object} params
   * @param {string} params.patientId
   * @param {Object} params.domainTimelines - Map of domain -> array of daily points
   * @param {Object} params.fixedBaselines - Map of domain -> baseline stats
   * @param {Object} [params.clinicalContext] - Post-op day, known conditions, medications
   * @returns {Object} Comprehensive multi-domain recovery evaluation
   */
  evaluateComprehensiveRecovery(params) {
    const {
      patientId = 'P001',
      domainTimelines = {},
      fixedBaselines = {},
      clinicalContext = {}
    } = params;

    const domainReports = {};
    const states = [];

    // 1. Resting Heart Rate (lower is better, toward baseline)
    if (domainTimelines.resting_hr && fixedBaselines.resting_hr) {
      domainReports.resting_hr = this.evaluateDomainTrajectory({
        domainName: 'Resting Heart Rate',
        timeline: domainTimelines.resting_hr,
        fixedBaseline: fixedBaselines.resting_hr,
        direction: 'lower_is_better'
      });
      states.push(domainReports.resting_hr.trajectoryState);
    }

    // 2. HRV (higher is better, toward baseline)
    if (domainTimelines.hrv && fixedBaselines.hrv) {
      domainReports.hrv = this.evaluateDomainTrajectory({
        domainName: 'Heart Rate Variability',
        timeline: domainTimelines.hrv,
        fixedBaseline: fixedBaselines.hrv,
        direction: 'higher_is_better'
      });
      states.push(domainReports.hrv.trajectoryState);
    }

    // 3. Sleep Duration (higher/consistent is better)
    if (domainTimelines.sleep_duration && fixedBaselines.sleep_duration) {
      domainReports.sleep_duration = this.evaluateDomainTrajectory({
        domainName: 'Sleep Duration',
        timeline: domainTimelines.sleep_duration,
        fixedBaseline: fixedBaselines.sleep_duration,
        direction: 'higher_is_better'
      });
      states.push(domainReports.sleep_duration.trajectoryState);
    }

    // 4. Daily Steps / Mobility (higher is better)
    if (domainTimelines.daily_steps && fixedBaselines.daily_steps) {
      domainReports.daily_steps = this.evaluateDomainTrajectory({
        domainName: 'Daily Steps',
        timeline: domainTimelines.daily_steps,
        fixedBaseline: fixedBaselines.daily_steps,
        direction: 'higher_is_better'
      });
      states.push(domainReports.daily_steps.trajectoryState);
    }

    // Overall qualitative consensus (No single black-box score!)
    const towardCount = states.filter(s => s === RECOVERY_TRAJECTORY_STATES.TOWARD_BASELINE || s === RECOVERY_TRAJECTORY_STATES.RETURNED_TO_BASELINE).length;
    const furtherCount = states.filter(s => s === RECOVERY_TRAJECTORY_STATES.FURTHER_FROM_BASELINE).length;

    let overallConsensus = 'STABLE_OR_MIXED';
    let plainLanguageSummary = '';

    if (furtherCount >= 2) {
      overallConsensus = 'MULTISYSTEM_DETERIORATION';
      plainLanguageSummary = `Multi-system departure observed: ${furtherCount} clinical domains drifting further from baseline. Careful clinical review recommended.`;
    } else if (towardCount >= 3) {
      overallConsensus = 'STRONG_CONVERGENT_RECOVERY';
      plainLanguageSummary = `Consistent positive recovery trajectory demonstrated across ${towardCount} domains returning toward personal baseline.`;
    } else if (towardCount > furtherCount) {
      overallConsensus = 'PROGRESSIVE_IMPROVEMENT';
      plainLanguageSummary = `Autonomic and physical recovery trending toward personal baseline with minor persistent domain variations.`;
    } else {
      overallConsensus = 'EQUIVOCAL_OR_STABLE';
      plainLanguageSummary = `Parameters remain in steady post-baseline maintenance with no sustained acute directional departures.`;
    }

    return {
      patientId,
      evaluatedAt: new Date().toISOString(),
      overallConsensus,
      plainLanguageSummary,
      clinicalContext,
      domainReports,
      disclaimer: 'Non-diagnostic multi-domain trajectory evaluation for care team longitudinal review.'
    };
  }
}

