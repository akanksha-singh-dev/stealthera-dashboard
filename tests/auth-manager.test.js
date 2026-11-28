/**
 * @file auth-manager.test.js
 * @description Unit tests for Authentication State Management, Session Persistence,
 * and Protected Access Guards for StealthEra & EHS Portal.
 *
 * Run with: node --test tests/auth-manager.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthManager, AUTH_STORAGE_KEY, DEFAULT_CLINICAL_USER } from '../src/core/auth-manager.js';

// Mock storage implementation for node environment
class MockStorage {
  constructor() {
    this.store = {};
  }
  getItem(key) {
    return this.store[key] || null;
  }
  setItem(key, value) {
    this.store[key] = String(value);
  }
  removeItem(key) {
    delete this.store[key];
  }
  clear() {
    this.store = {};
  }
}

test('AuthManager — initializes unauthenticated when storage is empty', () => {
  const storage = new MockStorage();
  const auth = new AuthManager({ storage });

  assert.equal(auth.isAuthenticated(), false);
  const state = auth.getAuthState();
  assert.equal(state.isAuthenticated, false);
  assert.equal(state.currentUser, null);
  assert.equal(state.token, null);
});

test('AuthManager — restores authenticated session from storage if present', () => {
  const storage = new MockStorage();
  const preSaved = {
    isAuthenticated: true,
    currentUser: DEFAULT_CLINICAL_USER,
    token: 'test_token_123',
  };
  storage.setItem(AUTH_STORAGE_KEY, JSON.stringify(preSaved));

  const auth = new AuthManager({ storage });
  assert.equal(auth.isAuthenticated(), true);
  const state = auth.getAuthState();
  assert.equal(state.isAuthenticated, true);
  assert.equal(state.currentUser.name, 'Dr. Prasun');
  assert.equal(state.token, 'test_token_123');
});

test('AuthManager — login with valid email/password succeeds and stores session', () => {
  const storage = new MockStorage();
  const auth = new AuthManager({ storage });

  let notifiedState = null;
  auth.subscribe(state => {
    notifiedState = state;
  });

  const res = auth.login({
    email: 'dr.prasun@ehs.gov.ae',
    password: 'password123',
  });

  assert.equal(res.success, true);
  assert.ok(res.user);
  assert.equal(res.user.name, 'Dr. Prasun');
  assert.equal(auth.isAuthenticated(), true);

  // Storage should have the session
  const storedJson = storage.getItem(AUTH_STORAGE_KEY);
  assert.ok(storedJson, 'Session should be saved to storage');
  const stored = JSON.parse(storedJson);
  assert.equal(stored.isAuthenticated, true);
  assert.equal(stored.currentUser.name, 'Dr. Prasun');
  assert.ok(stored.token.startsWith('ehs_auth_token_'));

  // Subscriber should be notified
  assert.ok(notifiedState);
  assert.equal(notifiedState.isAuthenticated, true);
});

test('AuthManager — login with Google OAuth provider succeeds', () => {
  const storage = new MockStorage();
  const auth = new AuthManager({ storage });

  const res = auth.login({ provider: 'google' });
  assert.equal(res.success, true);
  assert.equal(auth.isAuthenticated(), true);
  assert.equal(res.user.name, 'Dr. Prasun (Google Auth)');
  assert.ok(auth.getAuthState().token.startsWith('ehs_oauth_token_'));
});

test('AuthManager — login validates required fields', () => {
  const storage = new MockStorage();
  const auth = new AuthManager({ storage });

  // Missing email
  const res1 = auth.login({ email: '', password: '123' });
  assert.equal(res1.success, false);
  assert.match(res1.error, /valid email/i);
  assert.equal(auth.isAuthenticated(), false);

  // Short password
  const res2 = auth.login({ email: 'test@ehs.gov.ae', password: '12' });
  assert.equal(res2.success, false);
  assert.match(res2.error, /at least 4 characters/i);
  assert.equal(auth.isAuthenticated(), false);
});

test('AuthManager — logout clears state, storage, and notifies listeners', () => {
  const storage = new MockStorage();
  const auth = new AuthManager({ storage });

  // Log in first
  auth.login({ email: 'dr.prasun@ehs.gov.ae', password: 'password123' });
  assert.equal(auth.isAuthenticated(), true);
  assert.ok(storage.getItem(AUTH_STORAGE_KEY));

  let notifiedState = null;
  auth.subscribe(state => {
    notifiedState = state;
  });

  // Log out
  const res = auth.logout();
  assert.equal(res.success, true);
  assert.equal(auth.isAuthenticated(), false);
  assert.equal(storage.getItem(AUTH_STORAGE_KEY), null);
  assert.equal(notifiedState.isAuthenticated, false);
  assert.equal(notifiedState.currentUser, null);
});
