/**
 * @file ml-anomaly-detector.js
 * @description Multi-Signal ML Anomaly Detector (Isolation Forest + Contextual RMS Distance)
 * and Dictionary-Based Model Validation Suite for StealthEra Longitudinal Intelligence.
 *
 * Combines:
 *  1. Unsupervised Isolation Forest (Liu et al., 2008) trained on clean 14-day personal baseline rollups.
 *  2. Robust Contextual RMS Distance over Median/MAD-standardized features (threshold = 1.41 ≈ sqrt(2)).
 *  3. Context-aware gating (suppresses false alarms during active exercise when resting vitals are stable).
 *  4. Per-feature contribution ranking ("drivers") for clinical explainability.
 */

export const ML_ANOMALY_CONFIG = {
  contextualDistanceThreshold: 1.41, // sqrt(2) normalized multi-signal RMS threshold
  isolationScoreThreshold: 0.62,     // Isolation Forest anomaly cutoff [0..1]
  nTrees: 50,
  maxSampleSize: 256,
  seed: 42
};

const SIGNAL_SCALES = {
  RESTING_HR: { minScale: 3.0, label: 'Resting HR', invert: false },
  HRV: { minScale: 5.0, label: 'HRV (RMSSD)', invert: true },
  TEMPERATURE: { minScale: 0.25, label: 'Skin Temperature', invert: false },
  DAILY_STEPS: { minScale: 500, label: 'Daily Steps', invert: true },
  SPO2: { minScale: 1.0, label: 'SpO₂', invert: true }
};

function createSeededRng(seed = 42) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function harmonicApprox(n) {
  if (n <= 1) return 0;
  if (n === 2) return 1;
  return 2.0 * (Math.log(n - 1) + 0.5772156649) - (2.0 * (n - 1)) / n;
}

/**
 * Standardizes an observation/rollup against personal Median/MAD baselines.
 */
export function extractNormalizedFeatures(observation = {}, baselines = {}) {
  const features = {};
  const availableKeys = [];

  for (const [key, cfg] of Object.entries(SIGNAL_SCALES)) {
    const rawVal = observation[key]
      ?? (key === 'RESTING_HR' ? observation.restingHrMedian : undefined)
      ?? (key === 'HRV' ? observation.hrvMedian : undefined)
      ?? (key === 'TEMPERATURE' ? observation.tempMedian : undefined)
      ?? (key === 'DAILY_STEPS' ? observation.dailyMaxSteps : undefined)
      ?? (key === 'SPO2' ? observation.spo2Median : undefined);

    const base = baselines[key];
    if (typeof rawVal !== 'number' || Number.isNaN(rawVal) || !base || typeof base.median !== 'number') {
      features[key] = null;
      continue;
    }

    const robustSigma = typeof base.robustSigma === 'number' && base.robustSigma > 0
      ? base.robustSigma
      : (typeof base.mad === 'number' && base.mad > 0 ? 1.4826 * base.mad : cfg.minScale);
    const scale = Math.max(robustSigma, cfg.minScale);
    const signedZ = (rawVal - base.median) / scale;
    const strainZ = cfg.invert ? -signedZ : signedZ;

    features[key] = {
      raw: rawVal,
      baselineMedian: base.median,
      signedZ: Number(signedZ.toFixed(3)),
      strainZ: Number(strainZ.toFixed(3))
    };
    availableKeys.push(key);
  }

  return { features, availableKeys };
}

class IsolationTree {
  constructor(maxDepth, rng) {
    this.maxDepth = maxDepth;
    this.rng = rng;
    this.root = null;
  }

  fit(rows, featureKeys) {
    this.root = this._buildNode(rows, featureKeys, 0);
  }

  _buildNode(rows, featureKeys, depth) {
    if (depth >= this.maxDepth || rows.length <= 1) {
      return { isLeaf: true, size: rows.length };
    }

    const validCols = featureKeys.filter(k => {
      const vals = rows.map(r => r[k]).filter(v => v !== null && v !== undefined);
      if (vals.length < 2) return false;
      return Math.max(...vals) > Math.min(...vals);
    });

    if (validCols.length === 0) {
      return { isLeaf: true, size: rows.length };
    }

    const splitAttr = validCols[Math.floor(this.rng() * validCols.length)];
    const colVals = rows.map(r => r[splitAttr]).filter(v => v !== null && v !== undefined);
    const minVal = Math.min(...colVals);
    const maxVal = Math.max(...colVals);
    const splitVal = minVal + this.rng() * (maxVal - minVal);

    const left = [];
    const right = [];
    for (const r of rows) {
      const v = r[splitAttr];
      if (v === null || v === undefined) {
        (this.rng() < 0.5 ? left : right).push(r);
      } else if (v < splitVal) {
        left.push(r);
      } else {
        right.push(r);
      }
    }

    if (left.length === 0 || right.length === 0) {
      return { isLeaf: true, size: rows.length };
    }

    return {
      isLeaf: false,
      splitAttr,
      splitVal,
      left: this._buildNode(left, featureKeys, depth + 1),
      right: this._buildNode(right, featureKeys, depth + 1)
    };
  }

  pathLength(row, node = this.root, depth = 0) {
    if (!node || node.isLeaf) {
      return depth + harmonicApprox(node?.size || 1);
    }
    const v = row[node.splitAttr];
    if (v === null || v === undefined) {
      return 0.5 * (this.pathLength(row, node.left, depth + 1) + this.pathLength(row, node.right, depth + 1));
    }
    return v < node.splitVal
      ? this.pathLength(row, node.left, depth + 1)
      : this.pathLength(row, node.right, depth + 1);
  }
}

export class MultiSignalAnomalyDetector {
  constructor(options = {}) {
    this.contextualDistanceThreshold = options.contextualDistanceThreshold ?? ML_ANOMALY_CONFIG.contextualDistanceThreshold;
    this.isolationScoreThreshold = options.isolationScoreThreshold ?? ML_ANOMALY_CONFIG.isolationScoreThreshold;
    this.nTrees = options.nTrees ?? ML_ANOMALY_CONFIG.nTrees;
    this.seed = options.seed ?? ML_ANOMALY_CONFIG.seed;
    this.trees = [];
    this.sampleSize = 0;
    this.isFitted = false;
  }

  fit(healthyObservations = [], baselines = {}) {
    const featureKeys = Object.keys(SIGNAL_SCALES);
    const vectors = healthyObservations
      .map(obs => {
        const { features, availableKeys } = extractNormalizedFeatures(obs, baselines);
        if (availableKeys.length === 0) return null;
        const vec = {};
        for (const k of featureKeys) {
          vec[k] = features[k] ? features[k].signedZ : null;
        }
        return vec;
      })
      .filter(Boolean);

    if (vectors.length < 3) {
      this.isFitted = false;
      this.trees = [];
      return { fitted: false, sampleCount: vectors.length };
    }

    const rng = createSeededRng(this.seed);
    this.sampleSize = Math.min(ML_ANOMALY_CONFIG.maxSampleSize, vectors.length);
    const maxDepth = Math.ceil(Math.log2(Math.max(2, this.sampleSize)));
    this.trees = [];

    for (let t = 0; t < this.nTrees; t++) {
      const subsample = [];
      for (let i = 0; i < this.sampleSize; i++) {
        subsample.push(vectors[Math.floor(rng() * vectors.length)]);
      }
      const tree = new IsolationTree(maxDepth, rng);
      tree.fit(subsample, featureKeys);
      this.trees.push(tree);
    }

    this.isFitted = true;
    return { fitted: true, sampleCount: vectors.length, nTrees: this.nTrees };
  }

  evaluate(observation = {}, baselines = {}, context = {}) {
    const { features, availableKeys } = extractNormalizedFeatures(observation, baselines);
    if (availableKeys.length === 0) {
      return {
        isAnomaly: false,
        riskLevel: 'INSUFFICIENT_DATA',
        contextualDistance: null,
        isolationScore: null,
        hybridRiskScore: null,
        availableSignalsCount: 0,
        topDrivers: [],
        contextSuppressed: false
      };
    }

    // 1. Contextual RMS Distance across available standardized features
    const sumSq = availableKeys.reduce((acc, k) => acc + Math.pow(features[k].signedZ, 2), 0);
    const contextualDistance = Number(Math.sqrt(sumSq / availableKeys.length).toFixed(3));

    // 2. Isolation Forest Score (if fitted)
    let isolationScore = null;
    if (this.isFitted && this.trees.length > 0 && this.sampleSize >= 2) {
      const vec = {};
      for (const k of Object.keys(SIGNAL_SCALES)) {
        vec[k] = features[k] ? features[k].signedZ : null;
      }
      const avgPath = this.trees.reduce((acc, tree) => acc + tree.pathLength(vec), 0) / this.trees.length;
      const cNorm = harmonicApprox(this.sampleSize);
      isolationScore = cNorm > 0 ? Number(Math.pow(2, -avgPath / cNorm).toFixed(3)) : 0.5;
    }

    // 3. Context-aware gating: active exercise with normal Temp/SpO2 should not trigger resting illness alarm
    const tempZ = Math.abs(features.TEMPERATURE?.signedZ ?? 0);
    const spo2Z = Math.abs(features.SPO2?.signedZ ?? 0);
    const isActiveContext = Boolean(context.isActiveExercise || context.activityState === 'active');
    const contextSuppressed = isActiveContext && tempZ < 1.5 && spo2Z < 1.5;

    const distBreached = contextualDistance >= this.contextualDistanceThreshold;
    const iforestBreached = isolationScore !== null && isolationScore >= this.isolationScoreThreshold;

    const normalizedDist = Math.min(1, contextualDistance / (this.contextualDistanceThreshold * 1.5));
    const hybridRiskScore = isolationScore !== null
      ? Number(((0.55 * normalizedDist) + (0.45 * isolationScore)).toFixed(3))
      : Number(normalizedDist.toFixed(3));

    const isAnomaly = !contextSuppressed && (distBreached || iforestBreached);
    let riskLevel = 'NORMAL';
    if (contextSuppressed) {
      riskLevel = 'NORMAL_ACTIVE_CONTEXT';
    } else if (isAnomaly) {
      riskLevel = (distBreached && iforestBreached) || contextualDistance >= this.contextualDistanceThreshold * 1.35
        ? 'HIGH'
        : 'WATCH';
    }

    const topDrivers = availableKeys
      .map(k => ({
        signalKey: k,
        label: SIGNAL_SCALES[k].label,
        raw: features[k].raw,
        baselineMedian: features[k].baselineMedian,
        zScore: features[k].signedZ,
        absZ: Math.abs(features[k].signedZ)
      }))
      .sort((a, b) => b.absZ - a.absZ)
      .slice(0, 3);

    return {
      isAnomaly,
      riskLevel,
      contextualDistance,
      contextualDistanceThreshold: this.contextualDistanceThreshold,
      isolationScore,
      isolationScoreThreshold: this.isolationScoreThreshold,
      hybridRiskScore,
      availableSignalsCount: availableKeys.length,
      topDrivers,
      contextSuppressed
    };
  }

  /**
   * Dictionary-based validation: tests expected clinical scenarios against model decisions.
   */
  validateAgainstDictionary(dictionaryCases = [], baselines = {}) {
    let passed = 0;
    let tp = 0;
    let fp = 0;
    let tn = 0;
    let fn = 0;

    const results = dictionaryCases.map(tc => {
      const out = this.evaluate(tc.observation, baselines, tc.context || {});
      const actual = Boolean(out.isAnomaly);
      const expected = Boolean(tc.expectedAnomaly);
      const driverMatch = !tc.expectedTopDriver || out.topDrivers[0]?.signalKey === tc.expectedTopDriver;
      const ok = actual === expected && driverMatch;

      if (ok) passed++;
      if (expected && actual) tp++;
      else if (!expected && actual) fp++;
      else if (!expected && !actual) tn++;
      else if (expected && !actual) fn++;

      return {
        id: tc.id,
        description: tc.description,
        expectedAnomaly: expected,
        actualAnomaly: actual,
        riskLevel: out.riskLevel,
        contextualDistance: out.contextualDistance,
        isolationScore: out.isolationScore,
        topDriver: out.topDrivers[0]?.signalKey || null,
        passed: ok
      };
    });

    const total = dictionaryCases.length;
    return {
      total,
      passed,
      failed: total - passed,
      accuracy: total > 0 ? Number((passed / total).toFixed(3)) : 0,
      precision: (tp + fp) > 0 ? Number((tp / (tp + fp)).toFixed(3)) : 1,
      recall: (tp + fn) > 0 ? Number((tp / (tp + fn)).toFixed(3)) : 1,
      results
    };
  }
}

