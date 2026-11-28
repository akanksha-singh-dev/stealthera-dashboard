/**
 * @file api-schemas.js
 * @description Finalized Request/Response JSON Schema contracts & formatters
 * for StealthEra Personal Baseline and SBAR Clinical Intelligence APIs.
 */

export const API_SCHEMA_VERSION = '2026-11-v1';

export const BASELINE_REQUEST_CONTRACT = {
  endpoint: 'POST /api/v1/patients/{patientId}/baseline/evaluate',
  requiredFields: ['patientId', 'signalKey', 'readings'],
  optionalFields: ['unit', 'windowDays', 'measurementMethod', 'calibrated', 'context']
};

export const SBAR_REQUEST_CONTRACT = {
  endpoint: 'POST /api/v1/patients/{patientId}/sbar/generate',
  requiredFields: ['patient', 'telemetryData'],
  optionalFields: ['latestReadings', 'safetyEvents', 'timezone']
};

/**
 * Validates incoming Baseline evaluation request payload.
 * @param {Object} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateBaselineRequest(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['Payload must be a JSON object.'] };
  }
  if (!payload.patientId || typeof payload.patientId !== 'string') {
    errors.push('patientId (string) is required.');
  }
  if (!payload.signalKey || typeof payload.signalKey !== 'string') {
    errors.push('signalKey (string) is required.');
  }
  if (!Array.isArray(payload.readings)) {
    errors.push('readings (Array<{ timestamp, value }>) is required.');
  } else {
    const invalidIdx = payload.readings.findIndex(
      r => !r || !r.timestamp || typeof r.value !== 'number' || Number.isNaN(r.value)
    );
    if (invalidIdx !== -1) {
      errors.push(`readings[${invalidIdx}] must contain valid timestamp and numeric value.`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validates incoming SBAR generation request payload.
 * @param {Object} payload
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateSbarRequest(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['Payload must be a JSON object.'] };
  }
  if (!payload.patient || typeof payload.patient !== 'object' || !payload.patient.id) {
    errors.push('patient.id (string) is required.');
  }
  if (!payload.telemetryData || typeof payload.telemetryData !== 'object') {
    errors.push('telemetryData (map of signalKey -> readings[]) is required.');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Formats BaselineEngine profile output into the finalized API Response JSON schema.
 * @param {string} patientId
 * @param {Object} profile - Output from BaselineEngine.buildMetricBaselineProfile
 * @param {Object} [lifecycle] - Output from BaselineEngine.evaluateLifecycleState
 * @returns {Object}
 */
export function formatBaselineApiResponse(patientId, profile, lifecycle = null) {
  return {
    schemaVersion: API_SCHEMA_VERSION,
    generatedAtUtc: new Date().toISOString(),
    patientId,
    signalKey: profile.signalName,
    unit: profile.unit || '',
    version: profile.version || 1,
    previousVersions: profile.previousVersions || [],
    emaRole: profile.emaRole || 'TREND_SMOOTHING_ONLY',
    latestEMA: profile.latestEMA,
    sufficiency: profile.sufficiency || {
      status: 'insufficient',
      sampleCount: profile.sampleCount || 0
    },
    ...(profile.bpMetadata ? { bpMetadata: profile.bpMetadata } : {}),
    normalRange: profile.normalRange,
    stats: profile.stats,
    circadian: profile.circadian,
    lifecycle: lifecycle || {
      state: profile.sufficiency?.status || 'provisional',
      isEstablished: profile.sufficiency?.status === 'established'
    },
    lastUpdated: profile.lastUpdated
  };
}

/**
 * Formats LongitudinalHealthIntelligenceLayer output into the finalized SBAR API Response JSON schema.
 * @param {Object} analysisResult - Output from LongitudinalHealthIntelligenceLayer.analyzePatient
 * @param {Object} [options]
 * @param {string} [options.sourceMode='AWS_LIVE']
 * @returns {Object}
 */
export function formatSbarApiResponse(analysisResult, options = {}) {
  const obs = analysisResult?.clinicalObservation || {};
  const fuser = analysisResult?.fuserReport || {};
  const briefing = obs.nurseShiftBriefing || {};

  return {
    schemaVersion: API_SCHEMA_VERSION,
    reportId: obs.reportId || `SBAR-${obs.patientId || 'UNKNOWN'}-${Date.now()}`,
    generatedAtUtc: obs.timestamp || new Date().toISOString(),
    sourceMode: options.sourceMode || 'AWS_LIVE',
    patient: {
      id: obs.patientId || fuser.patientContext?.id || 'UNKNOWN',
      name: obs.patientName || 'Unknown Patient',
      postOpDay: obs.postOpDay ?? null,
      medications: fuser.patientContext?.medications || [],
      comorbidities: fuser.patientContext?.comorbidities || []
    },
    riskAssessment: {
      compositeRiskScore: fuser.compositeRiskScore ?? obs.compositeRiskScore ?? 0,
      riskLevel: fuser.riskLevel || obs.riskLevel || 'LOW',
      trajectoryClassification: fuser.trajectoryClassification || obs.trajectoryClassification || 'STABLE',
      primaryDriver: fuser.primaryDriver || obs.primaryDriver || 'Within Baseline',
      synergyIndices: fuser.synergyIndices || {}
    },
    sbar: {
      situation: briefing.sbarHandoff?.situation || obs.headline || '',
      background: briefing.sbarHandoff?.background || '',
      assessment: briefing.sbarHandoff?.assessment || obs.summaryMessage || '',
      recommendation: briefing.sbarHandoff?.recommendation || ''
    },
    clinicalBriefing: {
      stabilityScore: briefing.stabilityScore ?? null,
      stabilityStatus: briefing.stabilityStatus || null,
      urgencyLevel: briefing.urgencyLevel || 'ROUTINE',
      whatThisMeans: briefing.whatThisMeans || '',
      whyItMatters: briefing.whyItMatters || '',
      bedsideChecklist: briefing.bedsideChecklist || [],
      differentials: briefing.differentials || [],
      recommendedActions: obs.recommendedActions || []
    },
    evidenceItems: obs.evidenceItems || [],
    baselineProfiles: analysisResult?.baselineProfiles || {},
    fhirResource: obs.fhirResource || null,
    disclaimer: 'Decision-support output for caregiver and clinical review. Does not constitute an autonomous medical diagnosis.'
  };
}

