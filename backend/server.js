/**
 * @file server.js
 * @description Standalone Node.js HTTP server for AWS ECS / Fargate or local testing
 * using the exact same router as AWS Lambda.
 * Run with: npm run start:api
 */

import http from 'node:http';
import { createBackendStore, handleApiRequest } from './router.js';
import { loadDotEnv, MongoTelemetryStore } from './mongo-store.js';

loadDotEnv();

const PORT = Number(process.env.PORT || 3001);
const mongoStore = process.env.MONGODB_URI ? new MongoTelemetryStore() : null;
const store = createBackendStore({ mongoStore });

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const body = req.method === 'POST' || req.method === 'PUT' ? await readRequestBody(req) : null;

    const result = await handleApiRequest(
      {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        headers: req.headers,
        body
      },
      store
    );

    res.writeHead(result.statusCode, result.headers);
    res.end(result.body);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'INTERNAL_ERROR', message: err.message }));
  }
});

server.listen(PORT, () => {
  console.log(`StealthEra Clinical API listening on http://localhost:${PORT}`);
});

