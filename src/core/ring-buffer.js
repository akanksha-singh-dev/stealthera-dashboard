/**
 * @file ring-buffer.js
 * @description In-memory circular RingBuffer with O(1) push and eviction.
 * Provides rolling window statistics (mean, variance via Welford's algorithm,
 * median, MAD, min, max, percentiles) for high-frequency streaming telemetry.
 */

export class RingBuffer {
  /**
   * @param {number} capacity - Maximum number of items the buffer holds before overwriting.
   */
  constructor(capacity = 1000) {
    if (capacity <= 0 || !Number.isInteger(capacity)) {
      throw new Error(`RingBuffer capacity must be a positive integer, got: ${capacity}`);
    }
    this._capacity = capacity;
    this._buffer = new Array(capacity);
    this._head = 0;
    this._tail = 0;
    this._size = 0;

    // Running Welford accumulators for numeric streams
    this._runningCount = 0;
    this._runningMean = 0;
    this._runningM2 = 0;
  }

  /**
   * Returns current count of items in buffer.
   * @returns {number}
   */
  get size() {
    return this._size;
  }

  /**
   * Returns total capacity of the buffer.
   * @returns {number}
   */
  get capacity() {
    return this._capacity;
  }

  /**
   * Pushes an item into the buffer. If buffer is full, overwrites oldest element (O(1)).
   * @param {*} item - Reading object or numeric value
   * @returns {RingBuffer} this
   */
  push(item) {
    const isFull = this._size === this._capacity;

    if (isFull) {
      // Overwriting oldest at tail
      this._tail = (this._tail + 1) % this._capacity;
    } else {
      this._size++;
    }

    this._buffer[this._head] = item;
    this._head = (this._head + 1) % this._capacity;

    return this;
  }

  /**
   * Peeks the most recently pushed item.
   * @returns {*|null}
   */
  peekLatest() {
    if (this._size === 0) return null;
    const lastIndex = (this._head - 1 + this._capacity) % this._capacity;
    return this._buffer[lastIndex];
  }

  /**
   * Peeks the oldest item currently in the buffer.
   * @returns {*|null}
   */
  peekOldest() {
    if (this._size === 0) return null;
    return this._buffer[this._tail];
  }

  /**
   * Returns the last N elements in chronological order.
   * @param {number} n
   * @returns {Array}
   */
  getLatest(n = 10) {
    if (this._size === 0) return [];
    const count = Math.min(n, this._size);
    const result = new Array(count);

    for (let i = 0; i < count; i++) {
      const idx = (this._head - count + i + this._capacity) % this._capacity;
      result[i] = this._buffer[idx];
    }
    return result;
  }

  /**
   * Exports all buffered elements in chronological order (oldest to newest).
   * @returns {Array}
   */
  toArray() {
    if (this._size === 0) return [];
    const result = new Array(this._size);
    for (let i = 0; i < this._size; i++) {
      const idx = (this._tail + i) % this._capacity;
      result[i] = this._buffer[idx];
    }
    return result;
  }

  /**
   * Clears all items in buffer and resets state.
   */
  clear() {
    this._head = 0;
    this._tail = 0;
    this._size = 0;
    this._buffer = new Array(this._capacity);
    this._runningCount = 0;
    this._runningMean = 0;
    this._runningM2 = 0;
  }

  /**
   * Computes statistical summary (mean, median, stdDev, MAD, IQR, min, max, p15, p85)
   * over the current buffer values.
   * Supports both raw numbers and objects with a .value property.
   * @returns {Object}
   */
  calculateStats() {
    if (this._size === 0) {
      return { count: 0, mean: 0, median: 0, stdDev: 0, mad: 0, iqr: 0, min: 0, max: 0, p15: 0, p85: 0 };
    }

    const values = [];
    for (let i = 0; i < this._size; i++) {
      const item = this._buffer[(this._tail + i) % this._capacity];
      const val = typeof item === 'number' ? item : (item && typeof item.value === 'number' ? item.value : null);
      if (val !== null && !isNaN(val) && isFinite(val)) {
        values.push(val);
      }
    }

    const count = values.length;
    if (count === 0) {
      return { count: 0, mean: 0, median: 0, stdDev: 0, mad: 0, iqr: 0, min: 0, max: 0, p15: 0, p85: 0 };
    }

    const sorted = [...values].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const mean = sum / count;

    const median = this._percentile(sorted, 50);

    const variance = count > 1
      ? sorted.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (count - 1)
      : 0;
    const stdDev = Math.sqrt(variance);

    const absoluteDeviations = sorted.map(v => Math.abs(v - median)).sort((a, b) => a - b);
    const mad = this._percentile(absoluteDeviations, 50);

    const q1 = this._percentile(sorted, 25);
    const q3 = this._percentile(sorted, 75);
    const iqr = q3 - q1;

    return {
      count,
      mean: Number(mean.toFixed(2)),
      median: Number(median.toFixed(2)),
      stdDev: Number(stdDev.toFixed(2)),
      mad: Number(mad.toFixed(2)),
      iqr: Number(iqr.toFixed(2)),
      min: sorted[0],
      max: sorted[count - 1],
      p15: Number(this._percentile(sorted, 15).toFixed(2)),
      p85: Number(this._percentile(sorted, 85).toFixed(2))
    };
  }

  /**
   * Helper for computing percentile with linear interpolation.
   * @private
   */
  _percentile(sortedArr, p) {
    if (sortedArr.length === 0) return 0;
    if (p <= 0) return sortedArr[0];
    if (p >= 100) return sortedArr[sortedArr.length - 1];

    const index = (p / 100) * (sortedArr.length - 1);
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    const weight = index - lower;

    if (lower === upper) return sortedArr[lower];
    return sortedArr[lower] * (1 - weight) + sortedArr[upper] * weight;
  }
}
