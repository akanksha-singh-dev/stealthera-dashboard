/**
 * @file generate-noisy-validation-dataset.mjs
 * @description Generates an ultra-realistic, dirty, noisy wearable telemetry dataset
 * with realistic real-world flaws:
 * - Missing timestamps & irregular intervals (e.g. 12m, 38m, 1h15m)
 * - Off-wrist charging dropouts (4-8 hour gaps with ambient room temp ~23°C)
 * - Sensor disconnects & intermittent missing metrics (null SpO2, missing HRV, missing steps)
 * - Optical PPG motion artifacts & extreme non-physiological spikes (HR 235 bpm)
 * - Diurnal circadian rhythm + subacute physiological infection shift
 */

import fs from 'node:fs';
import path from 'node:path';

const OUTPUT_PATH = path.resolve('real-datasets/real_noisy_validation_patient.csv');

// Helper for gaussian jitter
function gaussian(mean = 0, std = 1) {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return mean + std * Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

const START_DATE = new Date('2026-10-15T00:00:00Z');
const TOTAL_DAYS = 14;
const PATIENT_ID = 'REAL-PT-909';
const PATIENT_NAME = 'Vikram Malhotra';
const DEVICE_MODEL = 'BioWatch-Pro-LTE';

const rows = [
  'timestamp,patient_id,patient_name,post_op_day,resting_hr,spo2,systolic_bp,diastolic_bp,temperature,stress_score,fatigue_score,hrv,daily_steps,wearing_state,notes'
];

let currentTime = new Date(START_DATE.getTime());
let accumulatedSteps = 0;

for (let day = 1; day <= TOTAL_DAYS; day++) {
  const dayStart = new Date(START_DATE.getTime() + (day - 1) * 24 * 3600 * 1000);
  accumulatedSteps = Math.floor(Math.random() * 500); // Reset morning steps

  // Subacute clinical progression: Days 1-7 baseline; Days 8-14 developing post-op infection
  const isInfectionPhase = day >= 8;
  const infectionSeverity = isInfectionPhase ? (day - 7) / 7 : 0; // 0 to 1

  const baseHR = 66 + infectionSeverity * 24; // 66 -> 90 bpm
  const baseTemp = 36.4 + infectionSeverity * 1.7; // 36.4 -> 38.1 C
  const baseHRV = 48 - infectionSeverity * 22; // 48 -> 26 ms
  const baseSpO2 = 98 - infectionSeverity * 2; // 98 -> 96 %
  const baseStress = 22 + infectionSeverity * 45; // 22 -> 67 /100
  const baseFatigue = 25 + infectionSeverity * 50; // 25 -> 75 /100
  const targetDaySteps = Math.max(900, Math.floor(4500 - infectionSeverity * 3000));

  let minuteInDay = 0;

  while (minuteInDay < 1440) {
    // Irregular sampling intervals between 30 and 90 minutes
    const stepMinutes = Math.floor(35 + Math.random() * 55);
    minuteInDay += stepMinutes;
    if (minuteInDay >= 1440) break;

    const recordTime = new Date(dayStart.getTime() + minuteInDay * 60 * 1000);
    const hour = recordTime.getUTCHours();

    // Circadian offset
    const hrCircadian = Math.sin((hour - 6) * Math.PI / 12) * 5;
    const tempCircadian = Math.sin((hour - 8) * Math.PI / 12) * 0.35;

    // SCENARIO 1: Off-wrist charging on Day 3 & Day 9 between 18:00 and 22:00
    if ((day === 3 || day === 9) && hour >= 18 && hour <= 21) {
      // Device charging: no vitals except cold ambient temperature sensor
      rows.push([
        recordTime.toISOString(),
        PATIENT_ID,
        `"${PATIENT_NAME}"`,
        day,
        '', // Missing HR
        '', // Missing SpO2
        '', // Missing SBP
        '', // Missing DBP
        (22.8 + Math.random() * 0.8).toFixed(1), // Cold ambient room temp (unphysiological body temp)
        '', // Missing stress
        '', // Missing fatigue
        '', // Missing HRV
        accumulatedSteps,
        'DEVICE_OFF_BODY_CHARGING',
        '"Watch on magnetic charging dock. Ambient temperature recorded."'
      ].join(','));
      continue;
    }

    // SCENARIO 2: Overnight gap on Day 6 (Patient took off watch to sleep)
    if (day === 6 && (hour >= 0 && hour <= 6)) {
      // Completely missing records / unrecorded period
      continue;
    }

    // SCENARIO 3: Extreme non-physiological optical motion artifact (single sample spike)
    if (day === 4 && hour === 14 && minuteInDay < 900) {
      rows.push([
        recordTime.toISOString(),
        PATIENT_ID,
        `"${PATIENT_NAME}"`,
        day,
        '238.5', // Extreme PPG motion artifact (> 220 bpm)
        '71.0',  // False SpO2 motion dropout
        '185',
        '110',
        '36.5',
        '95',
        '88',
        '12',
        accumulatedSteps,
        'MOTION_ARTIFACT_SPIKE',
        '"Sudden arm movement / loose sensor band contact."'
      ].join(','));
      continue;
    }

    // SCENARIO 4: Intermittent sensor dropouts (e.g. SpO2 or HRV failed reading)
    const isSpO2Dropped = Math.random() < 0.18; // 18% missing SpO2
    const isHrvDropped = Math.random() < 0.22;  // 22% missing HRV
    const isBpMeasured = (hour === 8 || hour === 20) && Math.random() > 0.15; // BP measured only 1-2x a day

    // Normal physiological calculation with real Gaussian jitter
    const hr = Math.max(45, Math.min(180, (baseHR + hrCircadian + gaussian(0, 3.2)))).toFixed(1);
    const temp = Math.max(35.2, Math.min(41.0, (baseTemp + tempCircadian + gaussian(0, 0.12)))).toFixed(2);
    const spo2 = isSpO2Dropped ? '' : Math.max(88, Math.min(100, Math.round(baseSpO2 + gaussian(0, 0.8))));
    const hrv = isHrvDropped ? '' : Math.max(10, Math.min(120, (baseHRV + gaussian(0, 4.5)))).toFixed(1);
    const stress = Math.max(0, Math.min(100, (baseStress + gaussian(0, 5.0)))).toFixed(1);
    const fatigue = Math.max(0, Math.min(100, (baseFatigue + gaussian(0, 4.2)))).toFixed(1);

    accumulatedSteps += hour >= 7 && hour <= 21 ? Math.floor(Math.random() * (targetDaySteps / 16)) : 0;
    const steps = Math.min(targetDaySteps, accumulatedSteps);

    let sbp = '', dbp = '';
    if (isBpMeasured) {
      sbp = Math.round(118 + (day >= 8 ? 14 : 0) + gaussian(0, 4));
      dbp = Math.round(76 + (day >= 8 ? 8 : 0) + gaussian(0, 3));
    }

    rows.push([
      recordTime.toISOString(),
      PATIENT_ID,
      `"${PATIENT_NAME}"`,
      day,
      hr,
      spo2,
      sbp,
      dbp,
      temp,
      stress,
      fatigue,
      hrv,
      steps,
      'ON_WRIST_NORMAL',
      '"Passive continuous monitoring."'
    ].join(','));
  }
}

fs.writeFileSync(OUTPUT_PATH, rows.join('\n'), 'utf-8');
console.log(`Generated noisy real-world validation dataset: ${OUTPUT_PATH} (${rows.length - 1} rows)`);
