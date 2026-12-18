/**
 * @file mongo-store.js
 * @description Live MongoDB Atlas store for StealthEra (`iwown_health.share_health_samples_all`),
 * mapping real IWOWN smartwatch documents through src/data/mongo-iwown-adapter.js.
 */

import fs from 'node:fs';
import path from 'node:path';
import { MongoClient } from 'mongodb';
import { mapMongoSamplesBatch } from '../src/data/mongo-iwown-adapter.js';

export function loadDotEnv(envPath = path.resolve(process.cwd(), '.env')) {
  try {
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim();
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (_) { /* ignore missing .env */ }
}

export class MongoTelemetryStore {
  constructor(options = {}) {
    this.uri = options.uri || process.env.MONGODB_URI || '';
    this.dbName = options.dbName || process.env.MONGODB_DB || 'iwown_health';
    this.collectionName = options.collectionName || process.env.MONGODB_COLLECTION || 'share_health_samples_all_devices';
    this.client = null;
    this.connected = false;
    this.lastError = null;
  }

  async connect() {
    if (!this.uri) {
      throw new Error('MONGODB_URI is not configured.');
    }
    if (!this.client) {
      this.client = new MongoClient(this.uri, { serverSelectionTimeoutMS: 8000 });
    }
    if (!this.connected) {
      await this.client.connect();
      this.connected = true;
    }
    return this.client.db(this.dbName).collection(this.collectionName);
  }

  async listPatientsFromMongo(limit = 25) {
    const col = await this.connect();
    const deviceIds = await col.distinct('device_id');
    const patients = [];

    for (const devId of deviceIds.slice(0, limit)) {
      const latest = await col.find({ device_id: devId }).sort({ ts: -1 }).limit(1).toArray();
      const earliest = await col.find({ device_id: devId }, { projection: { ts: 1 } }).sort({ ts: 1 }).limit(1).toArray();
      const doc = latest[0] || {};
      patients.push({
        id: String(devId),
        deviceId: String(devId),
        nickname: doc.participant_name || `IWOWN ${devId}`,
        model: doc.device_model || 'IWOWN-Watch',
        status: doc.device_offline ? 'offline' : 'online',
        heartRate: doc.heart_rate_bpm ?? null,
        spo2: doc.spo2_percent ?? null,
        tempC: doc.body_temperature_c ?? doc.skin_temperature_c ?? null,
        battery: doc.battery_percent ?? null,
        firstSeenAt: earliest[0]?.ts || doc.ts || null,
        lastUpload: doc.ts || null,
        category: 'MongoDB Live Cohort'
      });
    }
    return patients;
  }

  async getPatientTelemetryFromMongo(patientId, { from = '', to = '', limit } = {}) {
    const col = await this.connect();
    const filter = {
      $or: [{ device_id: patientId }, { participant_id: patientId }]
    };
    if (from || to) {
      filter.ts = {};
      if (from) filter.ts.$gte = new Date(from.length === 10 ? `${from}T00:00:00.000Z` : from);
      if (to) filter.ts.$lte = new Date(to.length === 10 ? `${to}T23:59:59.999Z` : to);
    }

    const effectiveLimit = limit || (from || to ? 15000 : 12000);
    const docs = await col.find(filter).sort({ ts: -1 }).limit(effectiveLimit).toArray();
    const { records } = mapMongoSamplesBatch(docs);
    return records;
  }

  async close() {
    if (this.client) {
      await this.client.close();
      this.connected = false;
    }
  }
}

