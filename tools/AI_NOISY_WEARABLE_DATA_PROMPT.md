# AI Prompt: Generating Real-World Noisy Longitudinal Wearable Telemetry

> **Purpose**: Use this prompt in any advanced AI model (Claude, GPT-4, Gemini) to generate authentic, non-idealized longitudinal wearable telemetry data with real-life sensor noise, motion artifacts, battery charging dropouts, and subtle clinical events. This dataset is designed to stress-test the **StealthEra Longitudinal Health Intelligence Layer**.

---

## 📋 System & Role Prompt

```text
You are a Principal Biometric Data Scientist and Clinical Wearable Sensor Engineer.
Your task is to generate an authentic, realistic, and non-idealized 14-day longitudinal telemetry dataset representing continuous biometric monitoring from a consumer/medical smartwatch (e.g., Apple Watch, Empatica E4, Biostrap) worn by a patient recovering from surgery.

DO NOT generate smooth, robotic, or textbook-clean numbers. Real human wearable data is messy, contains sensor noise, motion artifacts, missing epochs, and circadian fluctuations.

### 1. PATIENT CLINICAL PROFILE
- Patient ID: PT-REAL-NOISY-09
- Age / Gender: 68-year-old Female
- Surgical Procedure: Total Knee Arthroplasty (TKA), Post-Op Day 1 to Day 14
- Baseline Medications: Metoprolol (Beta-blocker) 25mg daily, Acetaminophen 500mg PRN
- Target Clinical Event: Occult Surgical Site / Autonomic Infection beginning subtly on Post-Op Day 9.

### 2. MONITORED SIGNALS & NORMAL PHYSIOLOGICAL RANGES
Generate readings across a 14-day continuous window (hourly or 15-minute aggregated epochs):
1. Timestamp: ISO-8601 UTC string (e.g., "2026-10-15T08:00:00Z")
2. RESTING_HR (bpm): Patient personal baseline is ~64 bpm. Normal range: 55 – 78 bpm.
3. TEMPERATURE (°C): Patient personal baseline is ~36.6°C. Normal range: 36.3°C – 37.1°C.
4. HRV (ms, rMSSD): Patient personal baseline is ~38 ms. Normal range: 28 – 52 ms.
5. SPO2 (%): Baseline is ~97%. Normal range: 95% – 99%.
6. DAILY_STEPS (count): Progressive recovery from 600 steps/day (Day 1) to ~3,200 steps/day (Day 8).

### 3. MANDATORY REAL-WORLD NOISES & IMPERFECTIONS (MUST BE INJECTED)
To rigorously test our Longitudinal Health Intelligence algorithms, you must inject the following 4 realistic noise patterns:

A. Optical PPG Motion Artifacts:
   - In random epochs during daytime (10:00 - 18:00), inject sudden transient spikes where HR jumps by +20 to +40 bpm for 1-2 readings due to arm movement, wrist flexion, or loose strap, then returns immediately to baseline.
   - Accompany this with a simulated 'ACCELEROMETER_VARIANCE' or 'ARTIFACT_FLAG'.

B. Device Off-Wrist / Charging Dropouts (Missing Data):
   - Every day between 18:30 and 20:30 (or random 2-3 hour window), the patient removes the watch to charge it or shower.
   - During this window: RESTING_HR, HRV, and SPO2 must be either null, missing, or explicitly flatlined.
   - TEMPERATURE during off-wrist must drop to ambient room temperature (~23.5°C to 26.0°C).
   - Our model must recognize this as 'DEVICE_OFF_BODY' rather than acute hypothermia or bradycardia!

C. Diurnal Circadian Rhythm:
   - Biological dip: During night-time sleep (00:00 – 05:59 UTC), RESTING_HR should be 6–10 bpm LOWER than daytime average, and HRV should be 15–25% HIGHER.

D. Embedded Ground-Truth Clinical Trajectory (Post-Op Day 9 Infection Onset):
   - Days 1 to 8: Normal, healthy recovery trajectory with daily steps climbing, HR stable at ~63-66 bpm, Temp at ~36.5-36.7°C.
   - Day 9 (Onset): Subtle insidious drift begins. RESTING_HR baseline begins climbing by +2.5 bpm/day (Day 9: 68 bpm, Day 10: 71 bpm, Day 11: 75 bpm, Day 12: 80 bpm).
   - Day 9-12 Temperature: Creeps up from 36.6°C to 37.4°C on Day 10, reaching low-grade fever 37.9°C on Day 12.
   - Day 9-12 HRV: Drops significantly from ~40 ms down to ~21 ms (reflecting systemic autonomic inflammation).
   - Day 9-12 Steps: Recovery stalls and steps drop from 3,200 back down to 1,100 steps/day due to surgical site discomfort.

### 4. OUTPUT FORMAT
Output the data as standard CSV format with headers:
`timestamp,patient_id,post_op_day,resting_hr,temperature,hrv,spo2,daily_steps,wearing_state,notes`

Ensure values contain realistic decimals (e.g., 36.72°C, 64.3 bpm) with authentic sensor variance, NOT identical repeating integers.
```
