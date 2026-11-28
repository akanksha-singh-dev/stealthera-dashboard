/**
 * @file streaming-baseline-and-streamer.test.js
 * @description Comprehensive test suite for RingBuffer, StreamingBaselineEngine,
 * and LiveTelemetryStreamer with online baseline updates and noise validation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { RingBuffer } from '../src/core/ring-buffer.js';
import { StreamingBaselineEngine } from '../src/core/streaming-baseline.js';
import { LiveTelemetryStreamer } from '../src/core/live-telemetry-streamer.js';
import { parseTelemetryCsv } from '../src/data/telemetry-csv-adapter.js';

test('RingBuffer — basic operations and capacity wrapping', () => {
  const rb = new RingBuffer(5);
  assert.equal(rb.size, 0);
  assert.equal(rb.capacity, 5);
  assert.equal(rb.peekLatest(), null);
  assert.equal(rb.peekOldest(), null);

  // Push 3 items
  rb.push(10).push(20).push(30);
  assert.equal(rb.size, 3);
  assert.equal(rb.peekOldest(), 10);
  assert.equal(rb.peekLatest(), 30);
  assert.deepEqual(rb.toArray(), [10, 20, 30]);

  // Push 3 more items (exceeding capacity 5, oldest 10 should be evicted)
  rb.push(40).push(50).push(60);
  assert.equal(rb.size, 5, 'Size must not exceed capacity');
  assert.equal(rb.peekOldest(), 20, 'Oldest item should now be 20');
  assert.equal(rb.peekLatest(), 60, 'Latest item should be 60');
  assert.deepEqual(rb.toArray(), [20, 30, 40, 50, 60]);

  // getLatest(3)
  assert.deepEqual(rb.getLatest(3), [40, 50, 60]);

  // Clear
  rb.clear();
  assert.equal(rb.size, 0);
  assert.deepEqual(rb.toArray(), []);
});

test('RingBuffer — rolling statistics calculation (Mean, Median, MAD, StdDev)', () => {
  const rb = new RingBuffer(10);
  // Numbers: 60, 62, 64, 66, 68 -> Mean=64, Median=64, MAD=2
  [60, 62, 64, 66, 68].forEach(v => rb.push(v));

  const stats = rb.calculateStats();
  assert.equal(stats.count, 5);
  assert.equal(stats.mean, 64);
  assert.equal(stats.median, 64);
  assert.equal(stats.mad, 2);
  assert.equal(stats.min, 60);
  assert.equal(stats.max, 68);
  assert.ok(stats.stdDev > 0);

  // Works with objects with .value property
  const rbObj = new RingBuffer(5);
  [{ value: 70 }, { value: 72 }, { value: 74 }].forEach(o => rbObj.push(o));
  const objStats = rbObj.calculateStats();
  assert.equal(objStats.count, 3);
  assert.equal(objStats.mean, 72);
  assert.equal(objStats.median, 72);
});

test('StreamingBaselineEngine — baseline initialization and online updates', () => {
  const engine = new StreamingBaselineEngine({ bufferCapacity: 100, minSamplesForEstablished: 15 });

  // Stream 20 stable resting HR ticks (around 70 bpm)
  for (let i = 0; i < 20; i++) {
    const tickRes = engine.ingestTick({
      timestamp: `2026-10-31T10:${String(i).padStart(2, '0')}:00Z`,
      signals: {
        RESTING_HR: 70 + (i % 3) - 1, // 69, 70, 71
        TEMPERATURE: 36.6,
        SPO2: 98,
        STEPS: 0
      }
    });

    assert.equal(tickRes.status, 'VALID_WEAR');
    assert.equal(tickRes.cleanSignals.RESTING_HR !== undefined, true);
  }

  const snapshot = engine.getBaselineSnapshot();
  const hrBase = snapshot.baselines.RESTING_HR;

  assert.equal(hrBase.sampleCount, 20);
  assert.equal(hrBase.isEstablished, true, 'Should be established after >= 15 samples');
  assert.equal(hrBase.median, 70);
  assert.ok(hrBase.lowerBound < 70);
  assert.ok(hrBase.upperBound > 70);
});

test('StreamingBaselineEngine — filters off-wrist charging and sensor artifacts without poisoning baseline', () => {
  const engine = new StreamingBaselineEngine({ bufferCapacity: 100 });

  // Stream 10 clean ticks
  for (let i = 0; i < 10; i++) {
    engine.ingestTick({
      timestamp: `2026-10-31T10:${String(i).padStart(2, '0')}:00Z`,
      signals: { RESTING_HR: 68, TEMPERATURE: 36.5, STEPS: 0 }
    });
  }

  const baselineBefore = engine.getBaselineSnapshot().baselines.TEMPERATURE.median;
  assert.equal(baselineBefore, 36.5);

  // Ingest off-wrist charging tick (ambient temp 23.5°C, steps 0)
  const offWristTick = engine.ingestTick({
    timestamp: '2026-10-31T10:15:00Z',
    signals: { RESTING_HR: 0, TEMPERATURE: 23.5, STEPS: 0 }
  });

  assert.equal(offWristTick.status, 'DEVICE_OFF_BODY', 'Must detect off-wrist condition');
  assert.equal(engine.stats.offBodyPackets, 1);

  // Ingest extreme optical PPG motion artifact (HR 238)
  const artifactTick = engine.ingestTick({
    timestamp: '2026-10-31T10:16:00Z',
    signals: { RESTING_HR: 238.5, TEMPERATURE: 36.6, STEPS: 0 }
  });

  assert.equal(artifactTick.rejectedSignals.RESTING_HR, 238.5, 'Must reject HR > 220 bpm');
  assert.equal(engine.stats.artifactPacketsRejected, 1);

  // Verify baseline is NOT poisoned by 23.5C or 238.5 bpm
  const baselineAfter = engine.getBaselineSnapshot().baselines.TEMPERATURE.median;
  assert.equal(baselineAfter, 36.5, 'Baseline median must remain untainted');
});

test('StreamingBaselineEngine — triggers real-time alerts on acute tachycardia and fever', () => {
  const engine = new StreamingBaselineEngine({ bufferCapacity: 100, minSamplesForEstablished: 10 });

  // Feed 15 baseline points at HR ~70
  for (let i = 0; i < 15; i++) {
    engine.ingestTick({
      timestamp: `2026-10-31T10:${String(i).padStart(2, '0')}:00Z`,
      signals: { RESTING_HR: 70, TEMPERATURE: 36.6 }
    });
  }

  // Acute tachycardia spike: HR = 125 bpm
  const spikeTick = engine.ingestTick({
    timestamp: '2026-10-31T10:20:00Z',
    signals: { RESTING_HR: 125, TEMPERATURE: 36.6 }
  });

  assert.ok(spikeTick.alerts.length > 0, 'Must trigger alert for sudden HR 125 spike');
  assert.equal(spikeTick.alerts[0].signal, 'RESTING_HR');
  assert.equal(spikeTick.alerts[0].direction, 'ELEVATED');
  assert.ok(spikeTick.alerts[0].modifiedZ >= 2.5);
});

test('LiveTelemetryStreamer — synthetic generation and event injection', () => {
  const streamer = new LiveTelemetryStreamer({
    patientId: 'TEST-STREAMER-01',
    mode: 'SYNTHETIC',
    tickIntervalMs: 50
  });

  // Collect ticks
  const tickEvents = [];
  const alertEvents = [];

  streamer.on('tick', data => tickEvents.push(data));
  streamer.on('alert', alert => alertEvents.push(alert));

  // Run 10 ticks manually
  for (let i = 0; i < 10; i++) {
    streamer.tick();
  }

  assert.equal(tickEvents.length, 10);
  assert.equal(tickEvents[0].patientId, 'TEST-STREAMER-01');
  assert.ok(tickEvents[0].packet.signals.RESTING_HR > 50 && tickEvents[0].packet.signals.RESTING_HR < 100);

  // Inject Acute Tachycardia Event
  streamer.injectEvent('ACUTE_TACHYCARDIA', { durationTicks: 3 });

  // Run next 5 ticks
  for (let i = 0; i < 5; i++) {
    streamer.tick();
  }

  // Verify tachycardia was emitted and alert was fired
  const tachycardiaTicks = tickEvents.slice(10, 13);
  tachycardiaTicks.forEach(t => {
    assert.ok(t.packet.signals.RESTING_HR >= 120, `HR should be elevated (got ${t.packet.signals.RESTING_HR})`);
  });
  assert.ok(alertEvents.length > 0, 'Should have received tachycardia alerts');
});

test('LiveTelemetryStreamer — replay mode from actual CSV dataset', () => {
  const CSV_PATH = path.resolve('real-datasets/real_noisy_validation_patient.csv');
  assert.ok(fs.existsSync(CSV_PATH), 'Validation CSV must exist');

  const csvContent = fs.readFileSync(CSV_PATH, 'utf-8');
  const parseResult = parseTelemetryCsv(csvContent);
  const records = parseResult.patients['REAL-PT-909'].records;

  assert.ok(records.length > 50);

  const streamer = new LiveTelemetryStreamer({
    patientId: 'REAL-PT-909',
    mode: 'REPLAY',
    records: records.slice(0, 30) // replay first 30 records
  });

  let replayedCount = 0;
  streamer.on('tick', () => replayedCount++);

  for (let i = 0; i < 25; i++) {
    streamer.tick();
  }

  assert.equal(replayedCount, 25);
  const snapshot = streamer.engine.getBaselineSnapshot();
  assert.ok(snapshot.baselines.RESTING_HR.sampleCount > 0);
});

test('LiveTelemetryStreamer — lifecycle controls (start, pause, resume, speed, stop)', (t, done) => {
  const streamer = new LiveTelemetryStreamer({
    tickIntervalMs: 20
  });

  let ticks = 0;
  streamer.on('tick', () => {
    ticks++;
    if (ticks === 3) {
      streamer.pause();
      assert.equal(streamer.isPaused, true);
      
      const ticksAtPause = ticks;
      setTimeout(() => {
        // Confirm no new ticks arrived while paused
        assert.equal(ticks, ticksAtPause);
        
        // Resume
        streamer.resume();
        assert.equal(streamer.isPaused, false);

        setTimeout(() => {
          assert.ok(ticks > ticksAtPause);
          streamer.stop();
          assert.equal(streamer.isRunning, false);
          done();
        }, 50);
      }, 50);
    }
  });

  streamer.start();
  assert.equal(streamer.isRunning, true);
});
