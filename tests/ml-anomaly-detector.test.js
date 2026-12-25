/**
 * @file ml-anomaly-detector.test.js
 * @description Dictionary-based validation & unit tests for MultiSignalAnomalyDetector
 * (Isolation Forest + 1.41 Contextual RMS Distance + Context Gating).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MultiSignalAnomalyDetector,
  extractNormalizedFeatures
} from '../src/core/ml-anomaly-detector.js';

const BASELINES = {
  RESTING_HR: { median: 78, robustSigma: 4.0 },
  HRV: { median: 65, robustSigma: 8.0 },
  TEMPERATURE: { median: 36.5, robustSigma: 0.25 },
  DAILY_STEPS: { median: 6000, robustSigma: 800 },
  SPO2: { median: 98, robustSigma: 1.0 }
};

function makeHealthyTrainingRollups() {
  return [
    { RESTING_HR: 77, HRV: 66, TEMPERATURE: 36.45, DAILY_STEPS: 6200, SPO2: 98 },
    { RESTING_HR: 79, HRV: 64, TEMPERATURE: 36.52, DAILY_STEPS: 5800, SPO2: 98 },
    { RESTING_HR: 78, HRV: 67, TEMPERATURE: 36.48, DAILY_STEPS: 6100, SPO2: 99 },
    { RESTING_HR: 76, HRV: 68, TEMPERATURE: 36.50, DAILY_STEPS: 6400, SPO2: 98 },
    { RESTING_HR: 80, HRV: 62, TEMPERATURE: 36.55, DAILY_STEPS: 5600, SPO2: 97 },
    { RESTING_HR: 78, HRV: 65, TEMPERATURE: 36.49, DAILY_STEPS: 5900, SPO2: 98 },
    { RESTING_HR: 77, HRV: 66, TEMPERATURE: 36.51, DAILY_STEPS: 6300, SPO2: 98 },
    { RESTING_HR: 79, HRV: 63, TEMPERATURE: 36.47, DAILY_STEPS: 6000, SPO2: 98 }
  ];
}

test('extractNormalizedFeatures skips missing signals without fabricating values', () => {
  const { features, availableKeys } = extractNormalizedFeatures(
    { RESTING_HR: 84, TEMPERATURE: 36.7 },
    BASELINES
  );
  assert.deepEqual(availableKeys, ['RESTING_HR', 'TEMPERATURE']);
  assert.equal(features.HRV, null);
  assert.equal(features.SPO2, null);
  assert.equal(features.RESTING_HR.signedZ, 1.5);
});

test('MultiSignalAnomalyDetector passes Dictionary-Based Validation Suite across clinical cases', () => {
  const detector = new MultiSignalAnomalyDetector();
  const fitRes = detector.fit(makeHealthyTrainingRollups(), BASELINES);
  assert.equal(fitRes.fitted, true);

  const dictionaryCases = [
    {
      id: 'CASE_NORMAL_REST',
      description: 'Normal resting day within personal baseline',
      observation: { RESTING_HR: 79, HRV: 64, TEMPERATURE: 36.52, DAILY_STEPS: 5900, SPO2: 98 },
      expectedAnomaly: false
    },
    {
      id: 'CASE_ACTIVE_EXERCISE_SUPPRESSED',
      description: 'Elevated HR during active exercise with normal Temp/SpO2 is suppressed',
      observation: { RESTING_HR: 112, HRV: 58, TEMPERATURE: 36.6, DAILY_STEPS: 9500, SPO2: 98 },
      context: { isActiveExercise: true },
      expectedAnomaly: false
    },
    {
      id: 'CASE_MULTI_SIGNAL_EARLY_WARNING',
      description: 'Subtle combined shift across HR + HRV + Temp + Steps breaches 1.41 contextual threshold',
      observation: { RESTING_HR: 86, HRV: 49, TEMPERATURE: 37.0, DAILY_STEPS: 3200, SPO2: 96 },
      expectedAnomaly: true
    },
    {
      id: 'CASE_ACUTE_FEVER_TACHYCARDIA',
      description: 'High fever + tachycardia flagged as HIGH anomaly with RESTING_HR/TEMPERATURE driver',
      observation: { RESTING_HR: 108, HRV: 35, TEMPERATURE: 38.2, DAILY_STEPS: 1200, SPO2: 94 },
      expectedAnomaly: true
    },
    {
      id: 'CASE_SPARSE_MISSING_SIGNALS',
      description: 'Sparse watch with only HR + Temp (normal) does not false-alarm',
      observation: { RESTING_HR: 79, TEMPERATURE: 36.5 },
      expectedAnomaly: false
    }
  ];

  const report = detector.validateAgainstDictionary(dictionaryCases, BASELINES);
  assert.equal(report.total, 5);
  assert.equal(report.passed, 5);
  assert.equal(report.accuracy, 1);
  assert.equal(report.precision, 1);
  assert.equal(report.recall, 1);
});

