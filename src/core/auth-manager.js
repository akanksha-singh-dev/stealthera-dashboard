/**
 * @file auth-manager.js
 * @description Authentication State Management and Access Guard for StealthEra & EHS Portal.
 *
 * Manages user credentials validation, session persistence (localStorage/sessionStorage),
 * login/logout transitions, role metadata, and protected dashboard view guards.
 */

export const AUTH_STORAGE_KEY = 'stealthera_ehs_auth_session';

export const DEFAULT_CLINICAL_USER = {
  name: 'Dr. Prasun',
  email: 'dr.prasun@ehs.gov.ae',
  role: 'Clinical Chief / Tele-Care Lead',
  organization: 'Emirates Health Services (EHS)',
  avatarInitials: 'DP',
};

export class AuthManager {
  /**
   * @param {Object} [options]
   * @param {Storage} [options.storage] - Storage implementation (defaults to localStorage if available)
   */
  constructor(options = {}) {
    this.storage = options.storage || (typeof window !== 'undefined' ? window.localStorage : null);
    this.state = this._loadInitialState();
    this.listeners = [];
  }

  /**
   * Loads initial authentication state from storage.
   * @private
   * @returns {{ isAuthenticated: boolean, currentUser: Object|null, token: string|null }}
   */
  _loadInitialState() {
    if (!this.storage) {
      return { isAuthenticated: false, currentUser: null, token: null };
    }

    try {
      const saved = this.storage.getItem(AUTH_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.isAuthenticated && parsed.token) {
          return {
            isAuthenticated: true,
            currentUser: parsed.currentUser || DEFAULT_CLINICAL_USER,
            token: parsed.token,
          };
        }
      }
    } catch (e) {
      console.warn('Failed to parse saved auth session:', e);
    }

    return { isAuthenticated: false, currentUser: null, token: null };
  }

  /**
   * Saves current authentication state to persistent storage.
   * @private
   */
  _persistState() {
    if (!this.storage) return;
    try {
      if (this.state.isAuthenticated) {
        this.storage.setItem(AUTH_STORAGE_KEY, JSON.stringify(this.state));
      } else {
        this.storage.removeItem(AUTH_STORAGE_KEY);
      }
    } catch (e) {
      console.warn('Failed to persist auth session:', e);
    }
  }

  /**
   * Subscribes to authentication state changes.
   * @param {Function} callback
   * @returns {Function} Unsubscribe function
   */
  subscribe(callback) {
    this.listeners.push(callback);
    return () => {
      this.listeners = this.listeners.filter(l => l !== callback);
    };
  }

  /**
   * Notifies all registered listeners of a state change.
   * @private
   */
  _notify() {
    this._persistState();
    this.listeners.forEach(fn => {
      try {
        fn(this.getAuthState());
      } catch (err) {
        console.error('Auth state listener error:', err);
      }
    });
  }

  /**
   * Returns a copy of the current authentication state.
   * @returns {{ isAuthenticated: boolean, currentUser: Object|null, token: string|null }}
   */
  getAuthState() {
    return {
      isAuthenticated: this.state.isAuthenticated,
      currentUser: this.state.currentUser ? { ...this.state.currentUser } : null,
      token: this.state.token,
    };
  }

  /**
   * Checks whether the current user is authenticated.
   * @returns {boolean}
   */
  isAuthenticated() {
    return !!this.state.isAuthenticated;
  }

  /**
   * Authenticates user via email/password or OAuth provider.
   *
   * @param {Object} credentials
   * @param {string} [credentials.email]
   * @param {string} [credentials.password]
   * @param {string} [credentials.provider] - 'google' | 'password'
   * @returns {{ success: boolean, user?: Object, error?: string }}
   */
  login(credentials = {}) {
    const { email, password, provider = 'password' } = credentials;

    if (provider === 'google') {
      const googleUser = {
        name: 'Dr. Prasun (Google Auth)',
        email: email || 'dr.prasun@ehs.gov.ae',
        role: 'Verified Physician (EHS)',
        organization: 'Emirates Health Services',
        avatarInitials: 'DP',
      };

      this.state = {
        isAuthenticated: true,
        currentUser: googleUser,
        token: `ehs_oauth_token_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
      };

      this._notify();
      return { success: true, user: googleUser };
    }

    // Email/Password login validation
    const trimmedEmail = (email || '').trim().toLowerCase();
    if (!trimmedEmail) {
      return { success: false, error: 'Please enter a valid email address.' };
    }

    if (!password || password.trim().length < 4) {
      return { success: false, error: 'Password must be at least 4 characters long.' };
    }

    // Construct personalized user based on email or default to Dr. Prasun
    let userName = DEFAULT_CLINICAL_USER.name;
    let initials = DEFAULT_CLINICAL_USER.avatarInitials;

    if (trimmedEmail.includes('prasun')) {
      userName = 'Dr. Prasun';
      initials = 'DP';
    } else if (trimmedEmail.includes('@')) {
      const localPart = trimmedEmail.split('@')[0];
      userName = localPart
        .split(/[._-]/)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
      initials = userName
        .split(' ')
        .map(w => w[0])
        .join('')
        .slice(0, 2)
        .toUpperCase();
    }

    const clinicalUser = {
      name: userName,
      email: trimmedEmail,
      role: 'Clinical Chief / Tele-Care Specialist',
      organization: 'Emirates Health Services (EHS)',
      avatarInitials: initials || 'EH',
    };

    this.state = {
      isAuthenticated: true,
      currentUser: clinicalUser,
      token: `ehs_auth_token_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
    };

    this._notify();
    return { success: true, user: clinicalUser };
  }

  /**
   * Logs out the current user and clears persistent session.
   * @returns {{ success: boolean }}
   */
  logout() {
    this.state = {
      isAuthenticated: false,
      currentUser: null,
      token: null,
    };
    this._notify();
    return { success: true };
  }
}
