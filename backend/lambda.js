/**
 * @file lambda.js
 * @description AWS Lambda entrypoint supporting both API Gateway HTTP API (v2) and REST API (v1) events.
 */

import { createBackendStore, handleApiRequest } from './router.js';

// Reused across warm Lambda invocations
const warmStore = createBackendStore();

export async function handler(event = {}) {
  const method = event.requestContext?.http?.method || event.httpMethod || 'GET';
  const rawPath = event.rawPath || event.path || '/';
  const stage = event.requestContext?.stage;
  const path = stage && stage !== '$default' && rawPath.startsWith(`/${stage}/`)
    ? rawPath.slice(stage.length + 1)
    : rawPath;

  return handleApiRequest(
    {
      method,
      path,
      query: event.queryStringParameters || {},
      headers: event.headers || {},
      body: event.body || null
    },
    warmStore
  );
}

