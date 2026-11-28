/**
 * @file streaming-baseline.js
 * @description Streaming Baseline Engine with online rolling calculations,
 * circadian time-slot partitioning, real-world sensor noise rejection,
 * off-wrist charging gap detection, and real-time modified Z-score evaluation.
 */

import { RingBuffer } from './ring-buffer.js';
import { BASELINE_POLICY_CONFIG, getUtcCircadianSlot, isSignalArtifact } from './baseline-config.js';

export class StreamingBaselineEngine {
  /**
   * @param {Object} [options]
   * @param {number} [options.bufferCapacity=1000] - Max points per metric ring buffer
   * @param {number} [options.madMultiplier=2.5] - MAD multiplier for normal bounds
   * @param {number} [options.minSamplesForEstablished=25] - Minimum readings to exit 'PROVISIONAL' baseline
   * @param {number} [options.emaAlpha=0.2] - Weight for exponential moving average
   */
  constructor(options = {}) {
    this.bufferCapacity = options.bufferCapacity || 1000;
    this.madMultiplier = options.madMultiplier || BASELINE_POLICY_CONFIG.madMultiplier;
    this.minSamplesForEstablished = options.minSamplesForEstablished || 25;
    this.emaAlpha = options.emaAlpha || BASELINE_POLICY_CONFIG.emaAlpha;

    // Metric ring buffers: Map<signalKey, RingBuffer>
    this.buffers = {
      RESTING_HR: new RingBuffer(this.bufferCapacity),
      TEMPERATURE: new RingBuffer(this.bufferCapacity),
      SPO2: new RingBuffer(this.bufferCapacity),
      HRV: new RingBuffer(this.bufferCapacity),
      STEPS: new RingBuffer(this.bufferCapacity)
    };

    // Circadian ring buffers: Map<signalKey, { NIGHT, MORNING, AFTERNOON, EVENING }>
    this.circadianBuffers = {};
    for (const signal of ['RESTING_HR', 'TEMPERATURE', 'SPO2', 'HRV']) {
      this.circadianBuffers[signal] = {
        NIGHT: new RingBuffer(Math.floor(this.bufferCapacity / 2)),
        MORNING: new RingBuffer(Math.floor(this.bufferCapacity / 2)),
        AFTERNOON: new RingBuffer(Math.floor(this.bufferCapacity / 2)),
        EVENING: new RingBuffer(Math.floor(this.bufferCapacity / 2))
      };
    }

    // Latest EMA per signal
    this.emas = {};

    // Total ingested statistics
    this.stats = {
      totalPacketsReceived: 0,
      validWearPackets: 0,
      offBodyPackets: 0,
      artifactPacketsRejected: 0,
      activeAlertsCount: 0
    };
  }

  /**
   * Determines circadian time slot from Date or UTC ISO string.
   * @param {string|Date} timestamp
   * @returns {'NIGHT'|'MORNING'|'AFTERNOON'|'EVENING'}
   */
  getCircadianSlot(timestamp) {
    return getUtcCircadianSlot(timestamp);
  }

  /**
   * Evaluates if a live sensor reading is non-physiological or motion artifact.
   * @param {string} signal
   * @param {number} value
   * @returns {boolean} True if artifact noise
   */
  isArtifact(signal, value) {
    return isSignalArtifact(signal, value);
  }

  /**
   * Detects if device is taken off-body (e.g. charging or removed).
   * Couples ambient low temperature (< 30.0°C) with zero steps.
   * @param {Object} rawSignals
   * @returns {boolean}
   */
  isDeviceOffBody(rawSignals) {
    const temp = rawSignals.TEMPERATURE ?? rawSignals.temperature;
    const steps = rawSignals.STEPS ?? rawSignals.steps ?? 0;
    const hr = rawSignals.RESTING_HR ?? rawSignals.heartRate;

    // Ambient room temp typically 20-25°C while body is 35-38°C
    if (temp !== undefined && temp !== null && temp < 30.0 && steps === 0) {
      return true;
    }
    // Zero HR or optical PPG missing with zero steps
    if (hr !== undefined && hr !== null && hr === 0 && steps === 0) {
      return true;
    }
    return false;
  }

  /**
   * Ingests a single live telemetry packet and performs online baseline update + acute deviation evaluation.
   * @param {Object} packet
   * @param {string} [packet.timestamp] - ISO-8601 UTC timestamp
   * @param {Object} packet.signals - Map of vital signals { RESTING_HR, TEMPERATURE, SPO2, HRV, STEPS }
   * @param {string} [packet.patientId] - Patient ID
   * @returns {Object} Comprehensive evaluation result
   */
  ingestTick(packet) {
    this.stats.totalPacketsReceived++;
    const timestamp = packet.timestamp || new Date().toISOString();
    const rawSignals = packet.signals || {};
    const circadianSlot = this.getCircadianSlot(timestamp);

    // 1. Check for off-wrist charging condition
    const isOffBody = this.isDeviceOffBody(rawSignals);
    if (isOffBody) {
      this.stats.offBodyPackets++;
      return {
        timestamp,
        status: 'DEVICE_OFF_BODY',
        circadianSlot,
        message: 'Device off-wrist or charging detected. Filtered to prevent baseline pollution.',
        cleanSignals: {},
        deviations: {},
        alerts: []
      };
    }

    // 2. Validate signals & filter artifacts
    const cleanSignals = {};
    const rejectedSignals = {};

    for (const [key, val] of Object.entries(rawSignals)) {
      const normKey = key.toUpperCase();
      if (this.isArtifact(normKey, val)) {
        rejectedSignals[normKey] = val;
        this.stats.artifactPacketsRejected++;
      } else {
        cleanSignals[normKey] = val;
      }
    }

    this.stats.validWearPackets++;

    // 3. Online Baseline Updates for clean signals
    const deviations = {};
    const alerts = [];

    for (const [signal, val] of Object.entries(cleanSignals)) {
      if (!this.buffers[signal]) {
        this.buffers[signal] = new RingBuffer(this.bufferCapacity);
      }

      const buffer = this.buffers[signal];

      // Update EMA
      if (this.emas[signal] === undefined) {
        this.emas[signal] = val;
      } else {
        this.emas[signal] = Number(((this.emaAlpha * val) + ((1 - this.emaAlpha) * this.emas[signal])).toFixed(2));
      }

      // Check current baseline before pushing current point (prefer circadian slot if sufficient)
      const circadianBuf = this.circadianBuffers[signal]?.[circadianSlot];
      const circadianStats = circadianBuf ? circadianBuf.calculateStats() : null;
      const useCircadian = Boolean(circadianStats && circadianStats.count >= BASELINE_POLICY_CONFIG.minCircadianSamples);

      const globalStats = buffer.calculateStats();
      const prevStats = useCircadian ? circadianStats : globalStats;
      const hasBaseline = globalStats.count >= 5;

      let baselineBounds = null;
      let modifiedZ = 0;
      let deviationLevel = 'NORMAL';

      if (hasBaseline) {
        const madBuffer = prevStats.mad > 0
          ? prevStats.mad * this.madMultiplier
          : Math.max(prevStats.stdDev * 1.5, Math.abs(prevStats.median) * 0.05, 1);

        const lowerBound = Number(Math.max(0, prevStats.median - madBuffer).toFixed(2));
        const upperBound = Number((prevStats.median + madBuffer).toFixed(2));

        baselineBounds = {
          median: prevStats.median,
          mad: prevStats.mad,
          lowerBound,
          upperBound,
          isEstablished: globalStats.count >= this.minSamplesForEstablished,
          sampleCount: globalStats.count,
          circadianSlot,
          circadianUsed: useCircadian
        };

        // Calculate Modified Z-Score: 0.6745 * (x - median) / MAD
        const mad = prevStats.mad || (prevStats.median * 0.05) || 1;
        modifiedZ = Number(((0.6745 * (val - prevStats.median)) / mad).toFixed(2));

        if (Math.abs(modifiedZ) >= 3.5 || val > upperBound * 1.05 || val < lowerBound * 0.95) {
          deviationLevel = 'CRITICAL';
        } else if (Math.abs(modifiedZ) >= 2.5 || val > upperBound || val < lowerBound) {
          deviationLevel = 'WARNING';
        }

        if (deviationLevel !== 'NORMAL') {
          const alert = {
            signal,
            value: val,
            baselineMedian: prevStats.median,
            modifiedZ,
            level: deviationLevel,
            direction: val > prevStats.median ? 'ELEVATED' : 'DEPRESSED',
            timestamp,
            circadianSlot
          };
          alerts.push(alert);
          this.stats.activeAlertsCount++;
        }
      }

      // Now push into global buffer and circadian buffer
      buffer.push({ timestamp, value: val });
      if (this.circadianBuffers[signal] && this.circadianBuffers[signal][circadianSlot]) {
        this.circadianBuffers[signal][circadianSlot].push({ timestamp, value: val });
      }

      deviations[signal] = {
        value: val,
        modifiedZ,
        level: deviationLevel,
        baseline: baselineBounds,
        latestEMA: this.emas[signal]
      };
    }

    return {
      timestamp,
      status: 'VALID_WEAR',
      circadianSlot,
      cleanSignals,
      rejectedSignals,
      deviations,
      alerts,
      isProvisional: (this.buffers.RESTING_HR?.size || 0) < this.minSamplesForEstablished
    };
  }

  /**
   * Returns complete snapshot of all signal baselines and health summary.
   * @returns {Object}
   */
  getBaselineSnapshot() {
    const snapshot = {};
    for (const [signal, buffer] of Object.entries(this.buffers)) {
      const stats = buffer.calculateStats();
      const madBuffer = stats.mad > 0
        ? stats.mad * this.madMultiplier
        : Math.max(stats.stdDev * 1.5, Math.abs(stats.median) * 0.05, 1);

      snapshot[signal] = {
        sampleCount: stats.count,
        isEstablished: stats.count >= this.minSamplesForEstablished,
        mean: stats.mean,
        median: stats.median,
        mad: stats.mad,
        stdDev: stats.stdDev,
        min: stats.min,
        max: stats.max,
        lowerBound: Number(Math.max(0, stats.median - madBuffer).toFixed(2)),
        upperBound: Number((stats.median + madBuffer).toFixed(2)),
        latestEMA: this.emas[signal] ?? stats.median,
        recentPoints: buffer.getLatest(15).map(p => (typeof p === 'number' ? p : p.value))
      };
    }
    return {
      baselines: snapshot,
      engineStats: { ...this.stats },
      bufferCapacity: this.bufferCapacity
    };
  }

  /**
   * Resets all buffers and statistics.
   */
  reset() {
    for (const buffer of Object.values(this.buffers)) {
      buffer.clear();
    }
    for (const slotMap of Object.values(this.circadianBuffers)) {
      for (const buf of Object.values(slotMap)) {
        buf.clear();
      }
    }
    this.emas = {};
    this.stats = {
      totalPacketsReceived: 0,
      validWearPackets: 0,
      offBodyPackets: 0,
      artifactPacketsRejected: 0,
      activeAlertsCount: 0
    };
  }
}
