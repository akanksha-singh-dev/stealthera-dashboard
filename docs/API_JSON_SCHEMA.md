# StealthEra Baseline & SBAR API JSON Schema (`2026-11-v1`)

This document defines the finalized REST endpoints and JSON request/response contracts between the StealthEra Clinical Dashboard (`src/data/api.js`) and the AWS Backend.

---

## 1. Health & Roster Endpoints

### `GET /api/v1/health`
Response `200 OK`:
```json
{
  "ok": true,
  "service": "stealthera-clinical-api",
  "version": "2026-11-v1",
  "timestampUtc": "2026-11-28T06:45:00Z"
}
```

### `GET /api/v1/patients?cohort=all`
Response `200 OK`:
```json
{
  "patients": [
    {
      "id": "EHS-PT-9041",
      "nickname": "Fatima Al-Mansouri",
      "deviceId": "868132067168559",
      "model": "EHS-Band Pro X",
      "status": "online",
      "heartRate": 82,
      "spo2": 96,
      "tempC": 36.7
    }
  ]
}
```

### `GET /api/v1/patients/{patientId}/telemetry?windowDays=14`
Response `200 OK`:
```json
{
  "patientId": "EHS-PT-9041",
  "records": [
    {
      "timestamp": "2026-11-28T06:00:00Z",
      "signals": {
        "RESTING_HR": 74,
        "SPO2": 98,
        "TEMPERATURE": 36.6,
        "HRV": 42,
        "DAILY_STEPS": 5400
      },
      "quality": {
        "wear_state": "worn",
        "charging": false,
        "contact_quality": 0.96
      }
    }
  ],
  "safetyEvents": []
}
```

---

## 2. Personal Baseline Evaluation

### `POST /api/v1/patients/{patientId}/baseline/evaluate`

#### Request JSON
```json
{
  "patientId": "EHS-PT-9041",
  "signalKey": "RESTING_HR",
  "unit": "bpm",
  "windowDays": 14,
  "measurementMethod": "ppg",
  "calibrated": true,
  "readings": [
    { "timestamp": "2026-11-15T08:00:00Z", "value": 64 },
    { "timestamp": "2026-11-16T08:00:00Z", "value": 65 }
  ],
  "context": {
    "lifecycleParams": {
      "calendarDays": 14,
      "qualifiedDays": 12,
      "coverageFraction": 0.88,
      "approvals": { "clinicianApproved": true }
    }
  }
}
```

#### Response JSON
```json
{
  "schemaVersion": "2026-11-v1",
  "generatedAtUtc": "2026-11-28T06:45:00Z",
  "patientId": "EHS-PT-9041",
  "signalKey": "RESTING_HR",
  "unit": "bpm",
  "version": 1,
  "previousVersions": [],
  "emaRole": "TREND_SMOOTHING_ONLY",
  "latestEMA": 64.6,
  "sufficiency": {
    "status": "established",
    "sampleCount": 32,
    "minSamplesForProvisional": 10,
    "minSamplesForEstablished": 30,
    "sufficientCircadianSlots": 4,
    "hasAdequateCircadianCoverage": true,
    "isSufficientForBaseline": true
  },
  "normalRange": {
    "lowerBound": 59.5,
    "upperBound": 69.5,
    "median": 64.5,
    "p15": 62.0,
    "p85": 67.0
  },
  "stats": {
    "count": 32,
    "mean": 64.6,
    "median": 64.5,
    "stdDev": 2.1,
    "mad": 2.0,
    "robustSigma": 2.97,
    "iqr": 3.0,
    "p15": 62.0,
    "p85": 67.0
  },
  "circadian": {
    "NIGHT": { "count": 8, "median": 59.0, "mad": 1.5, "isSufficient": true },
    "MORNING": { "count": 8, "median": 64.5, "mad": 2.0, "isSufficient": true },
    "AFTERNOON": { "count": 8, "median": 68.0, "mad": 2.0, "isSufficient": true },
    "EVENING": { "count": 8, "median": 65.0, "mad": 1.5, "isSufficient": true }
  },
  "lifecycle": {
    "state": "established",
    "isEstablished": true
  },
  "lastUpdated": "2026-11-28T06:00:00Z"
}
```

---

## 3. SBAR & Clinical Intelligence Generation

### `POST /api/v1/patients/{patientId}/sbar/generate`

#### Request JSON
```json
{
  "patient": {
    "id": "EHS-PT-9041",
    "name": "Fatima Al-Mansouri",
    "postOpDay": 14,
    "medications": ["Metoprolol"],
    "comorbidities": ["Hypertension"],
    "inActiveExercise": false
  },
  "telemetryData": {
    "RESTING_HR": [
      { "timestamp": "2026-11-27T08:00:00Z", "value": 66 },
      { "timestamp": "2026-11-28T08:00:00Z", "value": 96 }
    ],
    "TEMPERATURE": [
      { "timestamp": "2026-11-27T08:00:00Z", "value": 36.6 },
      { "timestamp": "2026-11-28T08:00:00Z", "value": 38.4 }
    ]
  },
  "latestReadings": {
    "RESTING_HR": 96,
    "TEMPERATURE": 38.4
  }
}
```

#### Response JSON
```json
{
  "schemaVersion": "2026-11-v1",
  "reportId": "OBS-EHS-PT-9041-XYZ",
  "generatedAtUtc": "2026-11-28T06:45:00Z",
  "sourceMode": "AWS_LIVE",
  "patient": {
    "id": "EHS-PT-9041",
    "name": "Fatima Al-Mansouri",
    "postOpDay": 14,
    "medications": ["Metoprolol"],
    "comorbidities": ["Hypertension"]
  },
  "riskAssessment": {
    "compositeRiskScore": 82,
    "riskLevel": "CRITICAL",
    "trajectoryClassification": "MULTI_SYSTEM_DETERIORATION",
    "primaryDriver": "Systemic Infection / Inflammatory Synergy",
    "synergyIndices": {}
  },
  "sbar": {
    "situation": "Fatima Al-Mansouri (65yo F, POD 14) is exhibiting a [CRITICAL] alert...",
    "background": "Admitted for Post-Op Rehabilitation. Active medications: Metoprolol...",
    "assessment": "Latest telemetry: HR 96 bpm (+30), Temp 38.4°C (+1.8)...",
    "recommendation": "Request immediate provider bedside review..."
  },
  "clinicalBriefing": {
    "stabilityScore": 18,
    "stabilityStatus": "CRITICAL_INSTABILITY",
    "urgencyLevel": "IMMEDIATE_ESCALATION",
    "whatThisMeans": "...",
    "whyItMatters": "...",
    "bedsideChecklist": [],
    "differentials": [],
    "recommendedActions": []
  },
  "evidenceItems": [],
  "baselineProfiles": {},
  "fhirResource": {},
  "disclaimer": "Decision-support output for caregiver and clinical review. Does not constitute an autonomous medical diagnosis."
}
```

