/**
 * @file live-telemetry-streamer.js
 * @description Real-time live wearable telemetry streamer & simulator client.
 * Supports:
 * 1. High-frequency live streaming with configurable tick intervals (e.g. 50ms - 2000ms).
 * 2. Dataset Replay Mode: Replays actual wearable CSV/array records packet-by-packet.
 * 3. Synthetic Live Pulse Mode: Generates physiological circadian signals with natural jitter.
 * 4. Interactive Event Injection: Inject fever, acute tachycardia, charging gaps, and motion spikes on-the-fly.
 * 5. Event dispatching to subscribed listeners (UI, Logger, Alert Handlers).
 */

import { StreamingBaselineEngine } from './streaming-baseline.js';

export class LiveTelemetryStreamer {
  /**
   * @param {Object} [options]
   * @param {string} [options.patientId='LIVE-PT-001'] - Patient identifier
   * @param {string} [options.patientName='Fatima Al-Mansouri (Live)'] - Patient name
   * @param {string} [options.deviceModel='BioWatch-Pro-LTE'] - Wearable device
   * @param {number} [options.tickIntervalMs=1000] - Interval between streamed packets (ms)
   * @param {'SYNTHETIC'|'REPLAY'} [options.mode='SYNTHETIC'] - Ingestion mode
   * @param {Array<Object>} [options.records=[]] - Array of pre-loaded records for REPLAY mode
   * @param {StreamingBaselineEngine} [options.streamingEngine] - Optional custom engine instance
   */
  constructor(options = {}) {
    this.patientId = options.patientId || 'LIVE-PT-001';
    this.patientName = options.patientName || 'Fatima Al-Mansouri (Live)';
    this.deviceModel = options.deviceModel || 'BioWatch-Pro-LTE';
    this.tickIntervalMs = options.tickIntervalMs || 1000;
    this.mode = options.mode || 'SYNTHETIC';
    this.records = options.records || [];
    
    this.engine = options.streamingEngine || new StreamingBaselineEngine();
    
    this.timer = null;
    this.isRunning = false;
    this.isPaused = false;
    this.currentReplayIndex = 0;
    this.tickCount = 0;

    // Current physiological base states (for synthetic mode)
    this.syntheticState = {
      baseHr: 68.0,
      baseTemp: 36.6,
      baseSpo2: 98.0,
      baseHrv: 48.0,
      activeModifier: null, // 'TACHYCARDIA', 'FEVER', 'OFF_WRIST', 'MOTION_SPIKE'
      modifierTicksRemaining: 0
    };

    // Callback listeners
    this.listeners = {
      tick: [],
      alert: [],
      baselineUpdate: [],
      statusChange: []
    };
  }

  /**
   * Subscribes a callback to an event.
   * @param {'tick'|'alert'|'baselineUpdate'|'statusChange'} event
   * @param {Function} callback
   */
  on(event, callback) {
    if (this.listeners[event]) {
      this.listeners[event].push(callback);
    }
    return this;
  }

  /**
   * Unsubscribes a callback.
   * @param {'tick'|'alert'|'baselineUpdate'|'statusChange'} event
   * @param {Function} callback
   */
  off(event, callback) {
    if (this.listeners[event]) {
      this.listeners[event] = this.listeners[event].filter(cb => cb !== callback);
    }
    return this;
  }

  /**
   * Emits an event to registered listeners.
   * @private
   */
  _emit(event, data) {
    if (!this.listeners[event]) return;
    for (const cb of this.listeners[event]) {
      try {
        cb(data);
      } catch (err) {
        console.error(`[LiveTelemetryStreamer] Listener error on event '${event}':`, err);
      }
    }
  }

  /**
   * Starts live streaming at configured interval.
   */
  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.isPaused = false;
    this._emit('statusChange', { status: 'RUNNING', tickIntervalMs: this.tickIntervalMs });

    this.timer = setInterval(() => {
      this.tick();
    }, this.tickIntervalMs);
  }

  /**
   * Pauses the live stream.
   */
  pause() {
    if (!this.isRunning || this.isPaused) return;
    this.isPaused = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this._emit('statusChange', { status: 'PAUSED' });
  }

  /**
   * Resumes streaming from pause.
   */
  resume() {
    if (!this.isRunning || !this.isPaused) return;
    this.isPaused = false;
    this._emit('statusChange', { status: 'RUNNING' });
    this.timer = setInterval(() => {
      this.tick();
    }, this.tickIntervalMs);
  }

  /**
   * Stops the stream and resets counters.
   */
  stop() {
    this.isRunning = false;
    this.isPaused = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.currentReplayIndex = 0;
    this._emit('statusChange', { status: 'STOPPED' });
  }

  /**
   * Updates tick interval speed dynamically.
   * @param {number} newIntervalMs
   */
  setSpeed(newIntervalMs) {
    this.tickIntervalMs = Math.max(10, newIntervalMs);
    if (this.isRunning && !this.isPaused) {
      clearInterval(this.timer);
      this.timer = setInterval(() => {
        this.tick();
      }, this.tickIntervalMs);
      this._emit('statusChange', { status: 'SPEED_UPDATED', tickIntervalMs: this.tickIntervalMs });
    }
  }

  /**
   * Generates or fetches the next packet and evaluates it against StreamingBaselineEngine.
   * Can be called manually for step-by-step test execution.
   * @returns {Object} Evaluation report
   */
  tick() {
    this.tickCount++;
    let packet;

    if (this.mode === 'REPLAY') {
      packet = this._nextReplayPacket();
    } else {
      packet = this._nextSyntheticPacket();
    }

    // Ingest into streaming baseline engine
    const evaluation = this.engine.ingestTick(packet);
    const snapshot = this.engine.getBaselineSnapshot();

    const result = {
      tickNumber: this.tickCount,
      patientId: this.patientId,
      patientName: this.patientName,
      deviceModel: this.deviceModel,
      packet,
      evaluation,
      baselineSnapshot: snapshot
    };

    // Emit tick event
    this._emit('tick', result);

    // If alerts were generated, emit alert event
    if (evaluation.alerts && evaluation.alerts.length > 0) {
      for (const alert of evaluation.alerts) {
        this._emit('alert', {
          patientId: this.patientId,
          patientName: this.patientName,
          ...alert
        });
      }
    }

    // Emit baseline update
    this._emit('baselineUpdate', snapshot);

    return result;
  }

  /**
   * Injects an on-demand clinical anomaly or sensor event into the live stream.
   * @param {'ACUTE_TACHYCARDIA'|'FEVER_SPIKE'|'OFF_WRIST_CHARGING'|'MOTION_SPIKE'|'RESET_NORMAL'} eventType
   * @param {Object} [options]
   * @param {number} [options.durationTicks=10] - Number of ticks the condition lasts
   */
  injectEvent(eventType, options = {}) {
    const duration = options.durationTicks || 12;

    switch (eventType) {
      case 'ACUTE_TACHYCARDIA':
        this.syntheticState.activeModifier = 'TACHYCARDIA';
        this.syntheticState.modifierTicksRemaining = duration;
        break;
      case 'FEVER_SPIKE':
        this.syntheticState.activeModifier = 'FEVER';
        this.syntheticState.modifierTicksRemaining = duration;
        break;
      case 'OFF_WRIST_CHARGING':
        this.syntheticState.activeModifier = 'OFF_WRIST';
        this.syntheticState.modifierTicksRemaining = duration;
        break;
      case 'MOTION_SPIKE':
        this.syntheticState.activeModifier = 'MOTION_SPIKE';
        this.syntheticState.modifierTicksRemaining = 2; // short spike
        break;
      case 'RESET_NORMAL':
      default:
        this.syntheticState.activeModifier = null;
        this.syntheticState.modifierTicksRemaining = 0;
        break;
    }

    return {
      activeModifier: this.syntheticState.activeModifier,
      ticksRemaining: this.syntheticState.modifierTicksRemaining
    };
  }

  /**
   * Generates next synthetic physiological packet.
   * @private
   */
  _nextSyntheticPacket() {
    const now = new Date();
    const hour = now.getUTCHours() + (now.getUTCMinutes() / 60);

    // Circadian diurnal wave: dips at night (4am), peaks afternoon (2-4pm)
    // cos((hour - 15) * 2 * pi / 24) is +1 at 3pm, -1 at 3am
    const circadianFactor = Math.cos((hour - 15) * (2 * Math.PI / 24));
    
    // Base vital values with circadian modulation
    let hr = this.syntheticState.baseHr + (circadianFactor * 5.0) + this._gaussianJitter(0, 1.8);
    let temp = this.syntheticState.baseTemp + (circadianFactor * 0.35) + this._gaussianJitter(0, 0.08);
    let spo2 = this.syntheticState.baseSpo2 + this._gaussianJitter(0, 0.4);
    let hrv = this.syntheticState.baseHrv - (circadianFactor * 6.0) + this._gaussianJitter(0, 2.5);
    let steps = (hour >= 7 && hour <= 21) ? Math.max(0, Math.round(15 + this._gaussianJitter(0, 12))) : 0;

    // Apply active modifiers
    if (this.syntheticState.modifierTicksRemaining > 0 && this.syntheticState.activeModifier) {
      this.syntheticState.modifierTicksRemaining--;

      switch (this.syntheticState.activeModifier) {
        case 'TACHYCARDIA':
          hr = 132.0 + this._gaussianJitter(0, 4.0); // acute tachycardia
          hrv = 18.0 + this._gaussianJitter(0, 2.0); // stressed low HRV
          steps = 0; // sudden resting spike!
          break;
        case 'FEVER_SPIKE':
          temp = 39.1 + this._gaussianJitter(0, 0.15); // high febrile temp
          hr += 18.0; // physiological coupling: ~10 bpm per degree C
          break;
        case 'OFF_WRIST':
          temp = 23.2 + this._gaussianJitter(0, 0.2); // ambient room temp
          steps = 0;
          hr = 0;
          break;
        case 'MOTION_SPIKE':
          hr = 238.0; // optical PPG motion artifact (unphysiological spike)
          break;
      }

      if (this.syntheticState.modifierTicksRemaining === 0) {
        this.syntheticState.activeModifier = null;
      }
    }

    return {
      timestamp: now.toISOString(),
      patientId: this.patientId,
      signals: {
        RESTING_HR: Number(Math.max(0, hr).toFixed(1)),
        TEMPERATURE: Number(temp.toFixed(2)),
        SPO2: Number(Math.min(100, Math.max(70, spo2)).toFixed(1)),
        HRV: Number(Math.max(5, hrv).toFixed(1)),
        STEPS: steps
      }
    };
  }

  /**
   * Fetches the next packet from pre-loaded records array in replay mode.
   * @private
   */
  _nextReplayPacket() {
    if (!this.records || this.records.length === 0) {
      return this._nextSyntheticPacket();
    }

    const record = this.records[this.currentReplayIndex];
    this.currentReplayIndex = (this.currentReplayIndex + 1) % this.records.length;

    const signals = record.signals || {};
    return {
      timestamp: record.timestamp || new Date().toISOString(),
      patientId: record.patientId || this.patientId,
      signals: { ...signals }
    };
  }

  /**
   * Generates Gaussian random jitter using Box-Muller transform.
   * @private
   */
  _gaussianJitter(mean = 0, stdDev = 1) {
    const u1 = Math.max(1e-6, Math.random());
    const u2 = Math.random();
    const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
    return mean + z0 * stdDev;
  }
}
