/**
 * @file escalation-service.js
 * @description Alert Escalation, SMS/Webhook Notification Dispatcher, GPS Safe-Zone Verification,
 * and Labeled Feedback Collector (for future supervised ML training).
 */

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Haversine distance in metres between two GPS coordinates.
 */
export function calculateGpsDistanceMetres(lat1, lng1, lat2, lng2) {
  if ([lat1, lng1, lat2, lng2].some(v => typeof v !== 'number' || Number.isNaN(v))) {
    return null;
  }
  const R = 6371000;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  return Number((2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(1));
}

export class EscalationService {
  constructor(options = {}) {
    this.smsWebhookUrl = options.smsWebhookUrl || process.env.STEALTHERA_SMS_WEBHOOK_URL || '';
    this.alertsByPatient = new Map();
    this.feedbackLabels = [];
  }

  /**
   * Evaluates GPS coordinates against a patient's home Safe Zone.
   */
  verifyGpsSafeZone(gps = null, safeZone = null) {
    if (!gps || typeof gps.lat !== 'number' || typeof gps.lng !== 'number') {
      return { status: 'GPS_UNAVAILABLE', inSafeZone: null, distanceMetres: null };
    }
    if (!safeZone || typeof safeZone.lat !== 'number' || typeof safeZone.lng !== 'number') {
      return { status: 'NO_SAFE_ZONE_CONFIGURED', inSafeZone: null, distanceMetres: null, gps };
    }
    const radiusM = safeZone.radiusMetres || 200;
    const distanceMetres = calculateGpsDistanceMetres(gps.lat, gps.lng, safeZone.lat, safeZone.lng);
    const inSafeZone = distanceMetres <= radiusM;
    return {
      status: inSafeZone ? 'INSIDE_SAFE_ZONE' : 'OUTSIDE_SAFE_ZONE',
      inSafeZone,
      distanceMetres,
      radiusMetres: radiusM,
      gps
    };
  }

  /**
   * Dispatches an SMS/Webhook notification (uses configured webhook URL if set;
   * otherwise records a structured audit-ready dry-run payload without failing).
   */
  async dispatchSmsNotification({ patientId, phone, message, priority = 'HIGH', alertId }) {
    const payload = {
      alertId,
      patientId,
      to: phone || null,
      priority,
      message,
      dispatchedAtUtc: new Date().toISOString()
    };

    if (this.smsWebhookUrl && phone) {
      try {
        const res = await fetch(this.smsWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        return { mode: 'LIVE_WEBHOOK', delivered: res.ok, statusCode: res.status, payload };
      } catch (err) {
        return { mode: 'LIVE_WEBHOOK_ERROR', delivered: false, error: err.message, payload };
      }
    }

    return {
      mode: 'AUDIT_DRY_RUN',
      delivered: false,
      reason: phone ? 'STEALTHERA_SMS_WEBHOOK_URL not configured.' : 'Recipient phone number not provided.',
      payload
    };
  }

  /**
   * Creates an escalated alert with GPS verification and SMS dispatch.
   */
  async triggerAlert({
    patientId,
    title,
    message,
    priority = 'HIGH',
    phone = null,
    gps = null,
    safeZone = null,
    featuresSnapshot = null
  }) {
    const alertId = `ALT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const gpsCheck = this.verifyGpsSafeZone(gps, safeZone);
    const smsResult = await this.dispatchSmsNotification({
      patientId,
      phone,
      priority,
      alertId,
      message: `${title}: ${message}`
    });

    const alertRecord = {
      alertId,
      patientId,
      title,
      message,
      priority,
      status: gpsCheck.inSafeZone === false ? 'ESCALATED_OUTSIDE_SAFE_ZONE' : 'PENDING_CONFIRMATION',
      gpsCheck,
      smsResult,
      featuresSnapshot,
      createdAtUtc: new Date().toISOString(),
      response: null
    };

    if (!this.alertsByPatient.has(patientId)) this.alertsByPatient.set(patientId, []);
    this.alertsByPatient.get(patientId).push(alertRecord);
    return alertRecord;
  }

  /**
   * Records patient/nurse response (I_AM_GOOD, DIFFERENT_USER, NURSE_ACK)
   * and captures a labeled sample for future supervised ML training.
   */
  recordResponse({
    patientId,
    alertId = null,
    responseType,
    gps = null,
    safeZone = null,
    featuresSnapshot = null,
    notes = ''
  }) {
    const validTypes = ['I_AM_GOOD', 'DIFFERENT_USER', 'NURSE_ACK', 'NEED_HELP'];
    const normalizedType = validTypes.includes(responseType) ? responseType : 'NURSE_ACK';
    const gpsCheck = this.verifyGpsSafeZone(gps, safeZone);

    const list = this.alertsByPatient.get(patientId) || [];
    const target = alertId ? list.find(a => a.alertId === alertId) : list[list.length - 1];

    const responseObj = {
      responseType: normalizedType,
      respondedAtUtc: new Date().toISOString(),
      gpsCheck,
      notes
    };

    if (target) {
      target.response = responseObj;
      target.status = normalizedType === 'NEED_HELP'
        ? 'ESCALATED_EMERGENCY'
        : normalizedType === 'DIFFERENT_USER'
          ? 'EXCLUDED_DIFFERENT_USER'
          : normalizedType === 'I_AM_GOOD'
            ? 'RESOLVED_PATIENT_OK'
            : 'ACKNOWLEDGED_BY_NURSE';
    }

    // Label mapping for supervised ML (0 = false alarm / non-patient, 1 = confirmed clinical event)
    const mlLabel = (normalizedType === 'I_AM_GOOD' || normalizedType === 'DIFFERENT_USER') ? 0 : 1;
    const labeledEntry = {
      patientId,
      alertId: target?.alertId || alertId,
      responseType: normalizedType,
      mlLabel,
      features: featuresSnapshot || target?.featuresSnapshot || null,
      recordedAtUtc: responseObj.respondedAtUtc
    };
    this.feedbackLabels.push(labeledEntry);

    return {
      recorded: true,
      alertStatus: target?.status || 'RECORDED_STANDALONE',
      response: responseObj,
      labeledEntry
    };
  }

  getAlerts(patientId) {
    return this.alertsByPatient.get(patientId) || [];
  }

  getFeedbackDataset(patientId = null) {
    return patientId
      ? this.feedbackLabels.filter(f => f.patientId === patientId)
      : [...this.feedbackLabels];
  }
}

