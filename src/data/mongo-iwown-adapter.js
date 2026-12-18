/**
 * @file mongo-iwown-adapter.js
 * @description Maps StealthEra MongoDB (`iwown_health.share_health_samples_all` and related collections)
 * into StealthEra's canonical longitudinal telemetry records, strictly following the
 * "MongoDB–CSV Data Mapping & Additional Data Availability" specification.
 */

import { isSignalArtifact } from '../core/baseline-config.js';

function toFiniteNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function toIsoUtc(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Maps a single MongoDB `share_health_samples_all` document into a StealthEra canonical record.
 * Preserves missingness (never encodes missing values as 0) and distinguishes body vs skin temperature.
 *
 * @param {Object} doc - Raw MongoDB document
 * @param {Object} [options]
 * @param {Map|Object} [options.deviceToParticipantMap] - Maps device_id -> participant_id
 * @param {number|null} [options.prevCumulativeSteps] - Previous cumulative daily steps for delta calculation
 * @returns {{ record: Object|null, cumulativeSteps: number|null }}
 */
export function mapMongoSampleToTelemetryRecord(doc = {}, options = {}) {
  const timestamp = toIsoUtc(doc.ts || doc.timestamp || doc.recorded_at || doc.createdAt);
  if (!timestamp) return { record: null, cumulativeSteps: options.prevCumulativeSteps ?? null };

  const deviceId = String(doc.device_id || doc.deviceId || doc.imei || 'UNKNOWN_DEVICE');
  const mapObj = options.deviceToParticipantMap || {};
  const participantId = (mapObj instanceof Map ? mapObj.get(deviceId) : mapObj[deviceId])
    || doc.participant_id
    || deviceId;

  const receivedAt = toIsoUtc(doc.received_at);
  const dataLatencySeconds = receivedAt
    ? Math.max(0, Math.round((new Date(receivedAt).getTime() - new Date(timestamp).getTime()) / 1000))
    : null;

  const signals = {};

  const hr = toFiniteNumber(doc.heart_rate_bpm);
  if (hr !== null && !isSignalArtifact('RESTING_HR', hr)) signals.RESTING_HR = hr;

  const hrv = toFiniteNumber(doc.hrv_rmssd_ms);
  if (hrv !== null && !isSignalArtifact('HRV', hrv)) signals.HRV = hrv;

  const spo2 = toFiniteNumber(doc.spo2_percent ?? doc.spo2_pct);
  if (spo2 !== null && !isSignalArtifact('SPO2', spo2)) signals.SPO2 = spo2;

  const bodyTemp = toFiniteNumber(doc.body_temperature_c);
  const skinTemp = toFiniteNumber(doc.skin_temperature_c);
  const chosenTemp = bodyTemp ?? skinTemp;
  if (chosenTemp !== null && !isSignalArtifact('TEMPERATURE', chosenTemp)) {
    signals.TEMPERATURE = chosenTemp;
  }

  const sbp = toFiniteNumber(doc.bp_systolic_mmhg);
  const dbp = toFiniteNumber(doc.bp_diastolic_mmhg);
  if (sbp !== null && !isSignalArtifact('SYSTOLIC_BP', sbp)) signals.SYSTOLIC_BP = sbp;
  if (dbp !== null && !isSignalArtifact('DIASTOLIC_BP', dbp)) signals.DIASTOLIC_BP = dbp;

  const fatigue = toFiniteNumber(doc.fatigue);
  if (fatigue !== null && !isSignalArtifact('FATIGUE_SCORE', fatigue)) signals.FATIGUE_SCORE = fatigue;

  const stress = toFiniteNumber(doc.stress_proxy_0_100 ?? doc.pressure);
  if (stress !== null && !isSignalArtifact('STRESS_SCORE', stress)) signals.STRESS_SCORE = stress;

  // Steps rule (Doc Note #2): do NOT treat cumulative daily steps as steps_per_minute
  let stepsPerMinute = toFiniteNumber(doc.steps_per_minute);
  const cumulativeSteps = toFiniteNumber(doc.daily_steps ?? doc.steps_cumulative ?? doc.steps);
  if (stepsPerMinute === null && cumulativeSteps !== null && options.prevCumulativeSteps !== null && options.prevCumulativeSteps !== undefined) {
    const delta = cumulativeSteps - options.prevCumulativeSteps;
    if (delta >= 0 && delta <= 500) {
      stepsPerMinute = delta;
    }
  }
  if (stepsPerMinute !== null && !isSignalArtifact('STEPS', stepsPerMinute)) {
    signals.STEPS = stepsPerMinute;
  }
  if (cumulativeSteps !== null && cumulativeSteps >= 0) {
    signals.DAILY_STEPS = cumulativeSteps;
  }

  const isCharging = doc.charging === true;
  const isOffline = doc.device_offline === true || doc.device_status === 'offline';

  const validationDetails = {};
  for (const [sigKey, val] of Object.entries(signals)) {
    validationDetails[sigKey] = { status: 'VALID', value: val };
  }

  return {
    cumulativeSteps: cumulativeSteps ?? options.prevCumulativeSteps ?? null,
    record: {
      timestamp,
      date: timestamp.slice(0, 10),
      patientId: participantId,
      deviceId,
      charging: isCharging,
      wear_state: isCharging ? 'not_worn' : (doc.wear_state || (doc.quality?.worn === false ? 'off_wrist' : 'worn')),
      is_on_wrist: doc.quality?.worn !== false && !isCharging,
      signals,
      validationDetails,
      quality: {
        charging: isCharging,
        device_offline: isOffline,
        wear_state: isCharging ? 'not_worn' : (doc.wear_state || (doc.quality?.worn === false ? 'off_wrist' : 'worn')),
        battery_percent: toFiniteNumber(doc.battery_percent),
        signal_quality_score: toFiniteNumber(doc.quality?.score ?? doc.signal_quality_score),
        data_latency_seconds: dataLatencySeconds,
        temperatureSource: bodyTemp !== null ? 'body_temperature_c' : (skinTemp !== null ? 'skin_temperature_c' : null)
      },
      extras: {
        hrv_mean_ms: toFiniteNumber(doc.hrv_mean_ms),
        hrv_sdnn_ms: toFiniteNumber(doc.hrv_sdnn_ms),
        hrv_pnn50: toFiniteNumber(doc.hrv_pnn50),
        bp_pulse_bpm: toFiniteNumber(doc.bp_pulse_bpm),
        heart_rate_min: toFiniteNumber(doc.heart_rate_min),
        heart_rate_max: toFiniteNumber(doc.heart_rate_max),
        spo2_min: toFiniteNumber(doc.spo2_min),
        spo2_max: toFiniteNumber(doc.spo2_max),
        af_value: doc.af_value ?? null,
        af_manual: doc.af_manual ?? null,
        activity_code: doc.activity_code ?? doc.pedo_type ?? null
      }
    }
  };
}

/**
 * Maps an array of MongoDB `share_health_samples_all` documents (sorted chronologically)
 * into StealthEra longitudinal records and per-signal time-series arrays.
 *
 * @param {Array<Object>} docs
 * @param {Object} [options]
 * @returns {{ records: Array<Object>, telemetryData: Object.<string, Array<{timestamp: string, value: number}>> }}
 */
export function mapMongoSamplesBatch(docs = [], options = {}) {
  const sorted = [...docs].sort((a, b) => new Date(a.ts || a.timestamp || 0) - new Date(b.ts || b.timestamp || 0));
  const records = [];
  const telemetryData = {};
  let prevCumulativeSteps = null;

  for (const doc of sorted) {
    const { record, cumulativeSteps } = mapMongoSampleToTelemetryRecord(doc, {
      ...options,
      prevCumulativeSteps
    });
    prevCumulativeSteps = cumulativeSteps;
    if (!record) continue;
    records.push(record);

    for (const [sigKey, val] of Object.entries(record.signals)) {
      if (!telemetryData[sigKey]) telemetryData[sigKey] = [];
      telemetryData[sigKey].push({ timestamp: record.timestamp, value: val });
    }
  }

  return { records, telemetryData };
}

/**
 * Maps MongoDB `sleep_results` document, preserving sleep-level respiratory_avg semantics
 * (Doc Note #3: sleep-analysis output, not continuous minute-level respiratory rate).
 */
export function mapMongoSleepResult(sleepDoc = {}) {
  return {
    sleepStart: toIsoUtc(sleepDoc.sleep_start || sleepDoc.start_time || sleepDoc.ts),
    sleepEnd: toIsoUtc(sleepDoc.sleep_end || sleepDoc.end_time),
    sleepScore: toFiniteNumber(sleepDoc.sleep_score),
    deepSleepMinutes: toFiniteNumber(sleepDoc.deep_sleep ?? sleepDoc.deep_minutes),
    lightSleepMinutes: toFiniteNumber(sleepDoc.light_sleep ?? sleepDoc.light_minutes),
    remSleepMinutes: toFiniteNumber(sleepDoc.rem_sleep ?? sleepDoc.rem_minutes),
    awakeMinutes: toFiniteNumber(sleepDoc.awake_duration ?? sleepDoc.awake_minutes),
    respiratoryAvgBpm: toFiniteNumber(sleepDoc.respiratory_avg),
    respiratoryScope: 'SLEEP_LEVEL_ONLY',
    completionStatus: sleepDoc.completion_status || 'unknown'
  };
}

/**
 * Normalizes separate MongoDB event collections (`alarms`, `sos_calls`, `geofence_events`)
 * into discrete safety event records compatible with BaselineEngine.summarizeSafetyEvents().
 */
export function mapMongoSafetyEvents({ alarms = [], sosCalls = [], geofenceEvents = [] } = {}) {
  const events = [];

  for (const a of alarms) {
    events.push({
      eventType: a.alarm_type || a.type || 'FALL_ALARM',
      deviceId: a.device_id || a.deviceId || null,
      occurredAt: toIsoUtc(a.occurred_at || a.ts),
      detectedAt: toIsoUtc(a.detected_at || a.ts),
      ingestedAt: toIsoUtc(a.received_at),
      confidence: toFiniteNumber(a.confidence),
      status: a.status || 'OPEN',
      acknowledged: Boolean(a.acknowledged)
    });
  }

  for (const s of sosCalls) {
    events.push({
      eventType: 'MANUAL_SOS',
      deviceId: s.device_id || s.deviceId || null,
      occurredAt: toIsoUtc(s.occurred_at || s.ts),
      detectedAt: toIsoUtc(s.detected_at || s.ts),
      ingestedAt: toIsoUtc(s.received_at),
      confidence: 1.0,
      status: s.status || 'OPEN',
      acknowledged: Boolean(s.acknowledged)
    });
  }

  for (const g of geofenceEvents) {
    events.push({
      eventType: g.event_type || 'GEOFENCE_EVENT',
      deviceId: g.device_id || g.deviceId || null,
      occurredAt: toIsoUtc(g.occurred_at || g.ts),
      detectedAt: toIsoUtc(g.detected_at || g.ts),
      ingestedAt: toIsoUtc(g.received_at),
      confidence: toFiniteNumber(g.confidence),
      status: g.status || 'OPEN',
      acknowledged: Boolean(g.acknowledged)
    });
  }

  return events.sort((a, b) => new Date(a.occurredAt || 0) - new Date(b.occurredAt || 0));
}

