/**
 * @file weekly-report-engine.js
 * @description Core calculation engine for Patient-Specific Weekly Health Trend Reports.
 *
 * Computes data quality metrics, descriptive statistics, directional trends,
 * and explainable cautious observations from validated imported wearable telemetry.
 * Completely decoupled from UI rendering to allow rigorous automated testing.
 */

import { SIGNAL_METADATA } from '../data/telemetry-csv-adapter.js';

// Clinical significance thresholds for trend direction determination
export const TREND_THRESHOLDS = {
  RESTING_HR: { minDelta: 2.0, minSlopePerDay: 0.4 },      // bpm
  SPO2: { minDelta: 1.0, minSlopePerDay: 0.2 },            // %
  SYSTOLIC_BP: { minDelta: 3.0, minSlopePerDay: 0.6 },     // mmHg
  DIASTOLIC_BP: { minDelta: 2.0, minSlopePerDay: 0.4 },    // mmHg
  TEMPERATURE: { minDelta: 0.2, minSlopePerDay: 0.04 },    // °C
  STRESS_SCORE: { minDelta: 5.0, minSlopePerDay: 1.0 },    // /100
  FATIGUE_SCORE: { minDelta: 5.0, minSlopePerDay: 1.0 },   // /100
  HRV: { minDelta: 4.0, minSlopePerDay: 0.8 },             // ms
  DAILY_STEPS: { minDelta: 250, minSlopePerDay: 50 },      // steps
  DEFAULT: { minDelta: 0.1, minSlopePerDay: 0.02 },
};

/**
 * 2-tier Weekly Trend Reliability standard (INTERLIVE Consortium / JMIR):
 * - Mathematical floor: >= 2 distinct days & >= 3 valid readings (df = n - 2 >= 1 for OLS)
 * - Clinical reliability floor: >= 3 valid days in a 7-day window (INTERLIVE/JMIR 3-4 day standard)
 */
export const WEEKLY_TREND_RELIABILITY = {
  minValidDaysForMathematicalTrend: 2,
  minValidReadings: 3,
  minValidDaysForReliableTrend: 3,
};

/**
 * Basic descriptive statistics over a numeric array.
 * @param {number[]} values
 * @param {number} [decimalPlaces=1]
 * @returns {{ count: number, mean: number|null, median: number|null, min: number|null, max: number|null, stdDev: number|null }}
 */
export function computeDescriptiveStats(values, decimalPlaces = 1) {
  if (!values || values.length === 0) {
    return { count: 0, mean: null, median: null, min: null, max: null, stdDev: null };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / n;
  const variance = sorted.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (n > 1 ? n - 1 : 1);
  const mid = Math.floor(n / 2);
  const median = n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];

  return {
    count: n,
    mean: Number(mean.toFixed(decimalPlaces)),
    median: Number(median.toFixed(decimalPlaces)),
    min: Number(sorted[0].toFixed(decimalPlaces)),
    max: Number(sorted[n - 1].toFixed(decimalPlaces)),
    stdDev: Number(Math.sqrt(variance).toFixed(decimalPlaces + 1)),
  };
}

/**
 * Calculates Ordinary Least Squares (OLS) linear regression trend slope per day.
 * @param {Array<{ timestamp: string|Date, value: number }>} points
 * @returns {{ slopePerDay: number, rSquared: number }}
 */
export function calculateLinearRegression(points) {
  if (!points || points.length < 2) {
    return { slopePerDay: 0, rSquared: 0 };
  }

  const sorted = [...points].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  const startMs = new Date(sorted[0].timestamp).getTime();
  const coords = sorted.map(p => ({
    xDays: (new Date(p.timestamp).getTime() - startMs) / (1000 * 60 * 60 * 24),
    y: p.value,
  }));

  const n = coords.length;
  let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0, sumYY = 0;

  coords.forEach(c => {
    sumX += c.xDays;
    sumY += c.y;
    sumXY += (c.xDays * c.y);
    sumXX += (c.xDays * c.xDays);
    sumYY += (c.y * c.y);
  });

  const denominator = (n * sumXX - sumX * sumX);
  const slope = denominator !== 0 ? (n * sumXY - sumX * sumY) / denominator : 0;
  const intercept = (sumY - slope * sumX) / n;

  const yMean = sumY / n;
  const ssTot = coords.reduce((acc, c) => acc + Math.pow(c.y - yMean, 2), 0);
  const ssRes = coords.reduce((acc, c) => acc + Math.pow(c.y - (slope * c.xDays + intercept), 2), 0);
  const rSquared = ssTot > 0 ? Math.max(0, 1 - (ssRes / ssTot)) : 0;

  return {
    slopePerDay: Number(slope.toFixed(3)),
    rSquared: Number(rSquared.toFixed(2)),
  };
}

/**
 * Formats a date into YYYY-MM-DD.
 * @param {Date|string} d
 * @returns {string}
 */
export function formatIsoDate(d) {
  const dt = typeof d === 'string' ? new Date(d) : d;
  if (isNaN(dt.getTime())) return '';
  return dt.toISOString().slice(0, 10);
}

/**
 * Generates an array of all consecutive ISO dates in [startDate, endDate] inclusive.
 * @param {string} startDate - YYYY-MM-DD
 * @param {string} endDate - YYYY-MM-DD
 * @returns {string[]} Array of YYYY-MM-DD strings
 */
export function getCalendarDateRange(startDate, endDate) {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || start > end) {
    return [];
  }

  const dates = [];
  const cur = new Date(start);
  while (cur <= end) {
    dates.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

/**
 * Generates a complete patient-specific weekly report.
 *
 * @param {Object} params
 * @param {Array<Object>} params.records - Array of parsed record objects from telemetry-csv-adapter
 * @param {string} params.patientId - Target patient ID (strictly filtered)
 * @param {string} params.startDate - YYYY-MM-DD (inclusive start)
 * @param {string} params.endDate - YYYY-MM-DD (inclusive end)
 * @param {Object|null} [params.expectedSchedule] - Optional expected schedule { expectedDailyReadings: number }
 * @param {string} [params.timeZone] - Visible reporting timezone (e.g. GMT+05:30)
 * @param {Object} [params.metadata] - Extra metadata (patientName, deviceModel, sourceFile)
 * @param {string} [params.tempUnit='C'] - 'C' or 'F' for temperature display
 * @returns {Object} Complete report object
 */
export function generateWeeklyReport(params) {
  const {
    records = [],
    patientId,
    startDate,
    endDate,
    expectedSchedule = null,
    timeZone = 'UTC',
    metadata = {},
    tempUnit = 'C',
  } = params;

  if (!patientId) {
    throw new Error('generateWeeklyReport requires a valid patientId');
  }
  if (!startDate || !endDate) {
    throw new Error('generateWeeklyReport requires startDate and endDate');
  }

  const calendarDates = getCalendarDateRange(startDate, endDate);
  const periodDays = calendarDates.length;
  const isOneDayPeriod = periodDays === 1;
  const isSevenDayPeriod = periodDays === 7;
  const isMonthlyPeriod = periodDays >= 28 && periodDays <= 31;
  const reportTitle = isOneDayPeriod
    ? 'Daily Health Intelligence Report'
    : isSevenDayPeriod
    ? '7-Day Weekly Health Trend Report'
    : isMonthlyPeriod
    ? `${periodDays}-Day Monthly Health Trend Report`
    : `${periodDays}-Day Summary Report`;

  // Explicit inclusive boundaries: 00:00:00 to 23:59:59.999 UTC for date comparison
  const windowStartMs = new Date(`${startDate}T00:00:00.000Z`).getTime();
  const windowEndMs = new Date(`${endDate}T23:59:59.999Z`).getTime();

  // 1. FILTER STRICTLY BY PATIENT AND DATE WINDOW
  // Crucial: records from another patient are strictly excluded to prevent leakage
  const filteredRecords = records.filter(r => {
    if (r.patientId !== patientId) return false;
    const recMs = new Date(r.timestamp).getTime();
    return recMs >= windowStartMs && recMs <= windowEndMs;
  });

  // Sort chronologically ascending
  filteredRecords.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  // 2. DISCOVER AVAILABLE SIGNALS (Only signals present in filtered records)
  const availableSignalsSet = new Set();
  filteredRecords.forEach(r => {
    Object.keys(r.signals || {}).forEach(s => availableSignalsSet.add(s));
    Object.keys(r.validationDetails || {}).forEach(s => availableSignalsSet.add(s));
  });
  const CANONICAL_SIGNAL_ORDER = [
    'RESTING_HR',
    'SPO2',
    'SYSTOLIC_BP',
    'DIASTOLIC_BP',
    'TEMPERATURE',
    'STRESS_SCORE',
    'FATIGUE_SCORE',
    'DAILY_STEPS',
    'HRV',
  ];
  const availableSignals = Array.from(availableSignalsSet).sort((a, b) => {
    const idxA = CANONICAL_SIGNAL_ORDER.indexOf(a);
    const idxB = CANONICAL_SIGNAL_ORDER.indexOf(b);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return a.localeCompare(b);
  });

  // Group records by calendar date (YYYY-MM-DD from record timestamp)
  const recordsByDate = {};
  calendarDates.forEach(d => {
    recordsByDate[d] = [];
  });

  const duplicateTimestampsSet = new Set();
  const seenTimestamps = new Set();

  filteredRecords.forEach(r => {
    const dStr = formatIsoDate(r.timestamp);
    if (recordsByDate[dStr]) {
      recordsByDate[dStr].push(r);
    }
    if (seenTimestamps.has(r.timestamp)) {
      duplicateTimestampsSet.add(r.timestamp);
    } else {
      seenTimestamps.add(r.timestamp);
    }
  });

  // Calculate actual period covered by available valid readings
  let actualCoverageStart = null;
  let actualCoverageEnd = null;
  if (filteredRecords.length > 0) {
    actualCoverageStart = filteredRecords[0].timestamp;
    actualCoverageEnd = filteredRecords[filteredRecords.length - 1].timestamp;
  }

  // 3. SECTION 1: REPORT METADATA
  const totalImportedRecords = filteredRecords.length;
  let acceptedRecordsCount = 0;
  let rejectedRecordsCount = 0;

  filteredRecords.forEach(r => {
    const hasValid = Object.values(r.validationDetails || {}).some(v => v.status === 'VALID');
    const hasInvalid = Object.values(r.validationDetails || {}).some(v => v.status === 'INVALID');
    if (hasValid) acceptedRecordsCount++;
    if (hasInvalid) rejectedRecordsCount++;
  });

  const datesWithValidReadings = new Set();
  filteredRecords.forEach(r => {
    const hasValid = Object.values(r.validationDetails || {}).some(v => v.status === 'VALID');
    if (hasValid) {
      datesWithValidReadings.add(formatIsoDate(r.timestamp));
    }
  });

  const reportMetadata = {
    title: reportTitle,
    patientId,
    patientName: metadata.patientName || filteredRecords[0]?.patientName || patientId,
    reportingPeriod: `${startDate} to ${endDate} (${periodDays} days)`,
    startDate,
    endDate,
    periodDays,
    isSevenDayPeriod,
    isMonthlyPeriod,
    title: reportTitle,
    generationTime: new Date().toISOString(),
    timeZone,
    sourceDevice: metadata.deviceModel || filteredRecords[0]?.deviceModel || 'Unknown Device',
    sourceFile: metadata.sourceFile || 'Imported Wearable Records',
    totalImportedRecords,
    acceptedRecords: acceptedRecordsCount,
    rejectedRecords: rejectedRecordsCount,
    uniqueDatesRepresented: datesWithValidReadings.size,
    totalPeriodCalendarDays: periodDays,
    datesRepresentedRatio: `${datesWithValidReadings.size} of ${periodDays} days`,
    actualCoveragePeriod: actualCoverageStart && actualCoverageEnd
      ? `${actualCoverageStart} → ${actualCoverageEnd}`
      : 'No data recorded in this window',
    actualCoverageStart,
    actualCoverageEnd,
  };

  // 4. SECTION 2: DATA QUALITY AND COVERAGE
  const dataQuality = {
    expectedScheduleConfigured: !!(expectedSchedule && expectedSchedule.expectedDailyReadings),
    expectedScheduleDescription: expectedSchedule?.expectedDailyReadings
      ? `${expectedSchedule.expectedDailyReadings} readings per day`
      : 'Unknown / Unconfigured (Schedule not specified in telemetry stream)',
    duplicateRecordsCount: duplicateTimestampsSet.size,
    bySignal: {},
  };

  availableSignals.forEach(sigKey => {
    const sigMeta = SIGNAL_METADATA[sigKey] || { label: sigKey, unit: '' };
    const daysQuality = [];
    let totalValidSig = 0;
    let totalAbsentSig = 0;
    let totalInvalidSig = 0;
    let allValidTimestamps = [];

    calendarDates.forEach((dateStr, dIdx) => {
      const dayRecords = recordsByDate[dateStr] || [];
      const validPoints = [];
      let absentCount = 0;
      let invalidCount = 0;
      const daySeenTs = new Set();
      let dayDupCount = 0;

      dayRecords.forEach(r => {
        if (daySeenTs.has(r.timestamp)) {
          dayDupCount++;
        } else {
          daySeenTs.add(r.timestamp);
        }

        const v = r.validationDetails?.[sigKey];
        if (!v || v.status === 'ABSENT') {
          absentCount++;
        } else if (v.status === 'INVALID') {
          invalidCount++;
        } else if (v.status === 'VALID') {
          validPoints.push({ timestamp: r.timestamp, value: v.value });
          allValidTimestamps.push(new Date(r.timestamp).getTime());
        }
      });

      totalValidSig += validPoints.length;
      totalAbsentSig += absentCount;
      totalInvalidSig += invalidCount;

      // Calculate longest gap in this day between consecutive readings
      let maxGapHours = null;
      if (validPoints.length >= 2) {
        let maxMs = 0;
        for (let i = 1; i < validPoints.length; i++) {
          const diff = new Date(validPoints[i].timestamp).getTime() - new Date(validPoints[i - 1].timestamp).getTime();
          if (diff > maxMs) maxMs = diff;
        }
        maxGapHours = Number((maxMs / (1000 * 60 * 60)).toFixed(1));
      }

      const expectedReadings = expectedSchedule?.expectedDailyReadings || null;
      let coveragePercent = null;
      let unreceivedExpected = null;

      if (expectedReadings !== null && expectedReadings > 0) {
        coveragePercent = Number(((validPoints.length / expectedReadings) * 100).toFixed(1));
        unreceivedExpected = Math.max(0, expectedReadings - validPoints.length);
      }

      daysQuality.push({
        date: dateStr,
        dayIndex: dIdx + 1,
        expectedReadings,
        validReadings: validPoints.length,
        missingAbsentFromSource: absentCount,
        invalidInSource: invalidCount,
        unreceivedExpected,
        duplicateTimestamps: dayDupCount,
        longestObservedGapHours: maxGapHours,
        coveragePercent,
        coverageStatus: expectedReadings !== null
          ? `${coveragePercent}%`
          : 'Unavailable (Schedule unknown)',
      });
    });

    // Calculate longest gap across the whole period for this signal
    allValidTimestamps.sort((a, b) => a - b);
    let longestOverallGapHours = null;
    let longestGapStart = null;
    let longestGapEnd = null;
    if (allValidTimestamps.length >= 2) {
      let maxMs = 0;
      for (let i = 1; i < allValidTimestamps.length; i++) {
        const diff = allValidTimestamps[i] - allValidTimestamps[i - 1];
        if (diff > maxMs) {
          maxMs = diff;
          longestGapStart = new Date(allValidTimestamps[i - 1]).toISOString();
          longestGapEnd = new Date(allValidTimestamps[i]).toISOString();
        }
      }
      longestOverallGapHours = Number((maxMs / (1000 * 60 * 60)).toFixed(1));
    }

    const totalExpected = expectedSchedule?.expectedDailyReadings
      ? expectedSchedule.expectedDailyReadings * periodDays
      : null;

    const overallCoveragePercent = totalExpected !== null && totalExpected > 0
      ? Number(((totalValidSig / totalExpected) * 100).toFixed(1))
      : null;

    dataQuality.bySignal[sigKey] = {
      signalKey: sigKey,
      signalLabel: sigMeta.label,
      unit: sigMeta.unit,
      totalValidReadings: totalValidSig,
      totalAbsentReadings: totalAbsentSig,
      totalInvalidReadings: totalInvalidSig,
      totalExpectedReadings: totalExpected,
      overallCoveragePercent,
      coverageLabel: overallCoveragePercent !== null
        ? `${overallCoveragePercent}%`
        : 'Unavailable (Schedule unknown)',
      longestOverallGapHours,
      longestGapStart,
      longestGapEnd,
      dailyBreakdown: daysQuality,
    };
  });

  // 5. SECTION 3: DAILY SUMMARIES
  // For each calendar date and available signal, compute stats from valid readings
  const dailySummaries = [];
  const dailySummariesByDate = {};

  calendarDates.forEach((dateStr, dIdx) => {
    const dayRecords = recordsByDate[dateStr] || [];
    const daySummary = {
      date: dateStr,
      dayIndex: dIdx + 1,
      totalRecords: dayRecords.length,
      signals: {},
    };

    availableSignals.forEach(sigKey => {
      const sigMeta = SIGNAL_METADATA[sigKey] || { label: sigKey, unit: '' };
      const validPoints = [];
      let rejectedCount = 0;

      dayRecords.forEach(r => {
        const v = r.validationDetails?.[sigKey];
        if (v?.status === 'VALID') {
          validPoints.push({ timestamp: r.timestamp, value: v.value });
        } else if (v?.status === 'INVALID') {
          rejectedCount++;
        }
      });

      const values = validPoints.map(p => p.value);
      const stats = computeDescriptiveStats(values, sigKey === 'TEMPERATURE' ? 2 : 1);

      let qualityNote = '';
      if (stats.count === 0) {
        qualityNote = 'No valid sensor readings recorded for this date';
      } else {
        qualityNote = `${stats.count} valid reading${stats.count === 1 ? '' : 's'}`;
        if (rejectedCount > 0) {
          qualityNote += ` (${rejectedCount} non-physiological reading${rejectedCount === 1 ? '' : 's'} rejected)`;
        }
      }

      daySummary.signals[sigKey] = {
        signalKey: sigKey,
        signalLabel: sigMeta.label,
        unit: sigMeta.unit,
        count: stats.count,
        mean: stats.mean,
        median: stats.median,
        min: stats.min,
        max: stats.max,
        stdDev: stats.stdDev,
        firstReading: validPoints.length > 0 ? validPoints[0] : null,
        lastReading: validPoints.length > 0 ? validPoints[validPoints.length - 1] : null,
        qualityNote,
      };
    });

    dailySummaries.push(daySummary);
    dailySummariesByDate[dateStr] = daySummary;
  });

  // 6. SECTION 4: WEEKLY TRENDS
  // Direction and magnitude of changes across the period
  const weeklyTrends = {};

  availableSignals.forEach(sigKey => {
    const sigMeta = SIGNAL_METADATA[sigKey] || { label: sigKey, unit: '' };
    const threshold = TREND_THRESHOLDS[sigKey] || TREND_THRESHOLDS.DEFAULT;

    // Collect all valid daily summaries that had data
    const representedDays = dailySummaries.filter(d => d.signals[sigKey]?.count > 0);
    const validPoints = [];
    filteredRecords.forEach(r => {
      const v = r.validationDetails?.[sigKey];
      if (v?.status === 'VALID') {
        validPoints.push({ timestamp: r.timestamp, value: v.value });
      }
    });

    // Need at least 2 distinct days AND at least 3 valid observations for a mathematical trend (df = n - 2 >= 1)
    const isSufficient =
      representedDays.length >= WEEKLY_TREND_RELIABILITY.minValidDaysForMathematicalTrend &&
      validPoints.length >= WEEKLY_TREND_RELIABILITY.minValidReadings;

    if (!isSufficient) {
      weeklyTrends[sigKey] = {
        signalKey: sigKey,
        signalLabel: sigMeta.label,
        unit: sigMeta.unit,
        isSufficient: false,
        reliabilityTier: 'INSUFFICIENT',
        reliabilityLabel: 'Insufficient Data',
        reliabilityReason: `Below minimum threshold (${validPoints.length} reading${validPoints.length === 1 ? '' : 's'} across ${representedDays.length} day${representedDays.length === 1 ? '' : 's'}; minimum 3 readings across 2 days required).`,
        insufficientReason: `Insufficient valid data for reliable weekly trend (${validPoints.length} reading${validPoints.length === 1 ? '' : 's'} across ${representedDays.length} day${representedDays.length === 1 ? '' : 's'}; minimum 3 readings across 2 days required).`,
        validObservationsCount: validPoints.length,
        uniqueDatesCount: representedDays.length,
        direction: 'INSUFFICIENT_DATA',
        numericalChange: null,
        percentageChange: null,
        slopePerDay: null,
        rSquared: null,
        startValue: null,
        endValue: null,
        startDate: null,
        endDate: null,
        statisticCompared: 'First-day mean vs last-day mean',
      };
      return;
    }

    const isReliable = representedDays.length >= WEEKLY_TREND_RELIABILITY.minValidDaysForReliableTrend;
    const reliabilityTier = isReliable ? 'RELIABLE' : 'PRELIMINARY';
    const reliabilityLabel = isReliable ? 'Reliable Weekly Trend' : 'Preliminary Trend (Low Coverage)';
    const reliabilityReason = isReliable
      ? `Meets INTERLIVE / JMIR 7-day free-living minimum (${representedDays.length} valid days >= 3).`
      : `2 valid days (>= 3 readings): preliminary only, below INTERLIVE / JMIR 3–4 valid-day reliability floor.`;

    const firstDay = representedDays[0];
    const lastDay = representedDays[representedDays.length - 1];
    const startVal = firstDay.signals[sigKey].mean;
    const endVal = lastDay.signals[sigKey].mean;

    const numericalChange = Number((endVal - startVal).toFixed(sigKey === 'TEMPERATURE' ? 2 : 1));

    // Percentage change only when start value is nonzero and mathematically meaningful
    let percentageChange = null;
    if (startVal !== null && startVal !== 0 && sigKey !== 'TEMPERATURE') {
      percentageChange = Number((((endVal - startVal) / Math.abs(startVal)) * 100).toFixed(1));
    }

    // Linear regression slope over all valid individual points
    const reg = calculateLinearRegression(validPoints);

    // Trend direction based on signal-specific significance threshold
    let direction = 'NO_CLEAR_DIRECTION';
    if (Math.abs(numericalChange) >= threshold.minDelta || Math.abs(reg.slopePerDay) >= threshold.minSlopePerDay) {
      direction = numericalChange > 0 ? 'INCREASING' : 'DECREASING';
    }

    weeklyTrends[sigKey] = {
      signalKey: sigKey,
      signalLabel: sigMeta.label,
      unit: sigMeta.unit,
      isSufficient: true,
      reliabilityTier,
      reliabilityLabel,
      reliabilityReason,
      direction,
      numericalChange,
      percentageChange,
      slopePerDay: reg.slopePerDay,
      rSquared: reg.rSquared,
      startValue: startVal,
      endValue: endVal,
      startDate: firstDay.date,
      endDate: lastDay.date,
      statisticCompared: 'First-day mean vs last-day mean',
      validObservationsCount: validPoints.length,
      uniqueDatesCount: representedDays.length,
      thresholdUsed: threshold,
    };
  });

  // 7. SECTION 5: CAUTIOUS OBSERVATIONS (ALGORITHMIC NLG)
  // Generates concise, factual statements strictly using computed numbers and dates
  const observations = [];

  // Observation on overall representation
  observations.push({
    category: 'DATA_COVERAGE',
    text: `Wearable telemetry for patient ${reportMetadata.patientName} (${patientId}) spans ${startDate} to ${endDate} (${periodDays} calendar days). Valid data was recorded on ${datesWithValidReadings.size} of ${periodDays} days (${totalImportedRecords} total imported rows, ${acceptedRecordsCount} accepted).`,
  });

  // Signal-by-signal trend observations
  availableSignals.forEach(sigKey => {
    const trend = weeklyTrends[sigKey];
    const sigMeta = SIGNAL_METADATA[sigKey] || { label: sigKey, unit: '' };
    const q = dataQuality.bySignal[sigKey];

    if (!trend.isSufficient) {
      observations.push({
        category: 'TREND_INSUFFICIENT',
        signalKey: sigKey,
        text: `${sigMeta.label}: Insufficient valid readings were available to estimate a reliable weekly trend (${trend.validObservationsCount} observation${trend.validObservationsCount === 1 ? '' : 's'} across ${trend.uniqueDatesCount} day${trend.uniqueDatesCount === 1 ? '' : 's'}).`,
      });
      return;
    }

    const dirText = trend.direction === 'INCREASING'
      ? 'increased'
      : trend.direction === 'DECREASING'
      ? 'decreased'
      : 'showed no clear directional drift (remained stable)';

    const sign = trend.numericalChange > 0 ? '+' : '';
    let pctText = trend.percentageChange !== null ? ` (${sign}${trend.percentageChange}%)` : '';
    const slopeText = trend.slopePerDay !== 0 ? ` with a linear regression slope of ${trend.slopePerDay > 0 ? '+' : ''}${trend.slopePerDay} ${sigMeta.unit}/day` : '';

    const reliabilityNote = trend.reliabilityTier === 'PRELIMINARY'
      ? ` [Preliminary Trend (Low Coverage): ${trend.uniqueDatesCount} valid days, below INTERLIVE/JMIR 3–4 day reliability floor]`
      : '';

    observations.push({
      category: 'PHYSIOLOGICAL_TREND',
      signalKey: sigKey,
      text: `${sigMeta.label} daily mean ${dirText} by ${sign}${trend.numericalChange} ${sigMeta.unit}${pctText} between the first represented day (${trend.startDate}: ${trend.startValue} ${sigMeta.unit}) and the last represented day (${trend.endDate}: ${trend.endValue} ${sigMeta.unit})${slopeText}. Based on ${trend.validObservationsCount} valid measurements across ${trend.uniqueDatesCount} calendar days.${reliabilityNote}`,
    });

    // Specific clinical insights for STRESS_SCORE and FATIGUE_SCORE
    if (sigKey === 'STRESS_SCORE' && trend.isSufficient) {
      if (trend.endValue >= 65 || trend.direction === 'INCREASING') {
        observations.push({
          category: 'CLINICAL_STRESS',
          signalKey: 'STRESS_SCORE',
          text: `Autonomic Stress Score registered ${trend.endValue}/100 (${trend.direction === 'INCREASING' ? 'upward trend' : 'sustained elevation'}). Recommend reviewing sympathetic tone, sleep quality, and clinical decompensation triggers.`,
        });
      }
    }
    if (sigKey === 'FATIGUE_SCORE' && trend.isSufficient) {
      if (trend.endValue >= 60 || trend.direction === 'INCREASING') {
        observations.push({
          category: 'CLINICAL_FATIGUE',
          signalKey: 'FATIGUE_SCORE',
          text: `Patient Fatigue Score registered ${trend.endValue}/100 (${trend.direction === 'INCREASING' ? 'progressive accumulation' : 'notable fatigue'}). Consider pacing physical therapy exercises and monitoring rest intervals.`,
        });
      }
    }
  });

  // Longest gap observation
  let maxPeriodGapHours = 0;
  let maxGapSignal = '';
  let maxGapDetails = null;

  Object.values(dataQuality.bySignal).forEach(q => {
    if (q.longestOverallGapHours && q.longestOverallGapHours > maxPeriodGapHours) {
      maxPeriodGapHours = q.longestOverallGapHours;
      maxGapSignal = q.signalLabel;
      maxGapDetails = { start: q.longestGapStart, end: q.longestGapEnd };
    }
  });

  if (maxPeriodGapHours > 0) {
    observations.push({
      category: 'DATA_GAP',
      text: `A maximum data recording gap of ${maxPeriodGapHours} hours occurred in ${maxGapSignal} monitoring between ${maxGapDetails?.start ? new Date(maxGapDetails.start).toLocaleString() : 'N/A'} and ${maxGapDetails?.end ? new Date(maxGapDetails.end).toLocaleString() : 'N/A'}.`,
    });
  }

  // Quality / Schedule observation
  if (!dataQuality.expectedScheduleConfigured) {
    observations.push({
      category: 'SCHEDULE_NOTE',
      text: 'Expected telemetry sampling schedule is unconfigured for this wearable source; data completeness percentages are marked as unavailable rather than assumed complete.',
    });
  }

  // 8. SECTION 6: VISUALIZATIONS DATA
  // Chart-ready daily trend series with visible gaps (null for missing days)
  const chartData = {
    labels: calendarDates.map((d, i) => `Day ${i + 1} (${d.slice(5)})`),
    dates: calendarDates,
    signals: {},
  };

  availableSignals.forEach(sigKey => {
    const sigMeta = SIGNAL_METADATA[sigKey] || { label: sigKey, unit: '' };
    const means = [];
    const mins = [];
    const maxs = [];

    calendarDates.forEach(dateStr => {
      const daySummary = dailySummariesByDate[dateStr];
      const s = daySummary?.signals[sigKey];
      if (s && s.count > 0 && s.mean !== null) {
        means.push(s.mean);
        mins.push(s.min);
        maxs.push(s.max);
      } else {
        // Explicit null produces visible gaps in charts without falsely connecting missing days
        means.push(null);
        mins.push(null);
        maxs.push(null);
      }
    });

    chartData.signals[sigKey] = {
      signalKey: sigKey,
      label: sigMeta.label,
      unit: sigMeta.unit,
      means,
      mins,
      maxs,
    };
  });

  // 9. COMPOSE AND RETURN COMPLETE REPORT OBJECT
  return {
    metadata: reportMetadata,
    dataQuality,
    dailySummaries,
    weeklyTrends,
    observations,
    chartData,
    limitations: [
      'Observations are algorithmic statistical summaries for clinician review and do not constitute automated medical diagnoses.',
      'Missing days and time gaps reflect absent sensor uploads and must not be interpreted as normal physiological values.',
      'Linear regression slopes reflect overall directional drift and do not imply constant rate of physiological change.',
    ],
    // Export helpers
    toJSON() {
      return JSON.stringify(
        {
          metadata: reportMetadata,
          dataQuality,
          weeklyTrends,
          dailySummaries,
          observations,
          limitations: this.limitations,
        },
        null,
        2
      );
    },
    toCSV() {
      const headers = [
        'Date',
        'DayIndex',
        'PatientId',
        'PatientName',
        'Signal',
        'Count',
        'Mean',
        'Median',
        'Min',
        'Max',
        'Unit',
        'FirstReadingTime',
        'FirstReadingValue',
        'LastReadingTime',
        'LastReadingValue',
        'QualityNotes',
      ];

      const rows = [];
      dailySummaries.forEach(day => {
        availableSignals.forEach(sigKey => {
          const s = day.signals[sigKey];
          if (!s) return;
          rows.push([
            day.date,
            day.dayIndex,
            `"${reportMetadata.patientId}"`,
            `"${reportMetadata.patientName.replace(/"/g, '""')}"`,
            `"${s.signalLabel}"`,
            s.count,
            s.mean !== null ? s.mean : '',
            s.median !== null ? s.median : '',
            s.min !== null ? s.min : '',
            s.max !== null ? s.max : '',
            `"${s.unit}"`,
            s.firstReading ? `"${s.firstReading.timestamp}"` : '',
            s.firstReading ? s.firstReading.value : '',
            s.lastReading ? `"${s.lastReading.timestamp}"` : '',
            s.lastReading ? s.lastReading.value : '',
            `"${(s.qualityNote || '').replace(/"/g, '""')}"`,
          ].join(','));
        });
      });

      return [headers.join(','), ...rows].join('\n');
    },
  };
}
