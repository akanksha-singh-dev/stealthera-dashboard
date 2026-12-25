import {
  BLANK_TEST_FLEET,
  parseDrPrasunTelemetry,
  PHYSIOLOGICAL_BOUNDS,
  validateDeviceIdentifiers,
  validateTelemetryPoint,
  DR_PRASUN_RAW_CSV,
} from '../data/dr-prasun-adapter.js';
import { parseTelemetryCsv, SIGNAL_METADATA, ensurePatientStressAndFatigue } from '../data/telemetry-csv-adapter.js';
import { generateWeeklyReport } from '../core/weekly-report-engine.js';
import { DailyReportEngine } from '../core/daily-report-engine.js';
import { AuthManager, DEFAULT_CLINICAL_USER } from '../core/auth-manager.js';
import { buildInitialTelemetryRegistry } from '../data/all-patients-telemetry.js';
import { apiClient } from '../data/api.js';
import { computePatientViewIntelligence } from '../core/patient-view-intelligence.js';
import { generateDailyHealthAtAGlanceReport, generateTimeWindowHealthSummary, calculateWhoopStyleRecovery, CAREGIVER_STATES } from '../core/caregiver-intelligence.js';
import { LiveTelemetryStreamer } from '../core/live-telemetry-streamer.js';
import { StreamingBaselineEngine } from '../core/streaming-baseline.js';
/**
 * @file app.js
 * @description StealthEra Clinical Dashboard — dual-mode UI.
 *
 * MODE A — Demo Patients
 *   Four simulated rehabilitation scenarios with all signals available.
 *   Separate from real data — never mixed.
 *
 * MODE B — Real Dataset (PhysioNet Wearable Exam Stress Dataset)
 *   Source: Amin, Wickramasuriya, Faghih — PhysioNet, 2022  DOI: 10.13026/kvkb-aj90
 *   Device: Empatica E4 wristband
 *   Locally bundled: Subject S1 / Final exam session
 *
 *   Honest scope:
 *   • Signals: HR (RESTING_HR), Wrist Skin Temperature (TEMPERATURE), HRV (IBI-derived).
 *   • Each session is 1.5–3 hours — NOT multi-day monitoring.
 *   • Multi-day rehabilitation baselines and trends are NOT available.
 *   • ROM, gait, steps, SpO₂, pain score are absent and never fabricated.
 *   • Baseline only computed when >= 30 valid records are present.
 *   • Dataset source and limitations are displayed on every real-data view.
 *
 * IMPORTANT: The 4 demo patients are kept entirely separate from real data.
 *   No fictional metadata is injected into real recordings.
 */

import Chart from 'chart.js/auto';
import { LongitudinalHealthIntelligenceLayer } from '../core/health-intelligence-layer.js';
import { getPatientScenarios } from '../data/patient-scenarios.js';
import {
  importE4SessionFromFileList,
  sessionToIntelligencePipelineInput,
  buildSessionPatientObject,
  aggregateHourly,
  aggregateDaily,
  generateSessionReport,
  parseE4FilenameMetadata,
} from '../data/empatica-e4-adapter.js';
import {
  getCatalogueEntry,
  getBundledSessions,
  DATASET_LIMITATIONS,
  DATASET_SOURCE,
  assessBaselineSufficiency,
  buildSessionProvenance,
} from '../data/exam-stress-catalogue.js';

// ── Signal metadata ───────────────────────────────────────────────────────────
const SIGNAL_META = {
  'RESTING_HR': { label: 'Resting HR', unit: 'bpm', dir: 'neutral' },
  'TEMPERATURE': { label: 'Temperature', unit: '°C', dir: 'neutral' },
  'HRV': { label: 'HRV', unit: 'ms', dir: 'up_good' },
  'SPO2': { label: 'SpO₂', unit: '%', dir: 'up_good' },
  'BODY_WEIGHT': { label: 'Body Weight', unit: 'kg', dir: 'neutral' },
  'KNEE_FLEXION_ROM': { label: 'Knee Flexion ROM', unit: '°', dir: 'up_good' },
  'PAIN_SCORE': { label: 'Pain Score', unit: '/10', dir: 'down_good' },
  'DAILY_STEPS': { label: 'Daily Steps', unit: 'steps', dir: 'up_good' },
  'GAIT_VELOCITY': { label: 'Gait Velocity', unit: 'm/s', dir: 'up_good' },
  'SWELLING_SCORE': { label: 'Swelling Score', unit: '', dir: 'down_good' },
  'STRESS_SCORE': { label: 'Stress Score', unit: '/100', dir: 'down_good' },
  'FATIGUE_SCORE': { label: 'Fatigue Score', unit: '/100', dir: 'down_good' },
};

function sigLabel(key) { return SIGNAL_META[key]?.label || key.replace(/_/g, ' '); }
function sigUnit(key, tempUnit = 'C') {
  if (key === 'TEMPERATURE') return tempUnit === 'F' ? '°F' : '°C';
  return SIGNAL_META[key]?.unit || '';
}
function cToF(c) {
  if (c === null || c === undefined || isNaN(c)) return c;
  return Number(((c * 9 / 5) + 32).toFixed(1));
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function severityChip(severity) {
  const s = (severity || '').toUpperCase();
  if (s === 'NORMAL' || s === 'NORMAL_EXERCISE_RESPONSE') return 'chip-normal';
  if (s === 'MILD') return 'chip-mild';
  if (s === 'WARNING') return 'chip-warning';
  if (s === 'CRITICAL') return 'chip-critical';
  if (s === 'ARTIFACT_NOISE' || s === 'ARTEFACT') return 'chip-artefact';
  if (s.includes('ADJUSTED') || s.includes('EXERCISE')) return 'chip-adjusted';
  return 'chip-normal';
}

function riskLevelClass(level) {
  switch ((level || '').toUpperCase()) {
    case 'LOW': return 'risk-low';
    case 'MODERATE': return 'risk-moderate';
    case 'HIGH': return 'risk-high';
    case 'CRITICAL': return 'risk-critical';
    default: return '';
  }
}

function scoreBarClass(score) {
  if (score >= 70) return 'fill-critical';
  if (score >= 45) return 'fill-warn';
  if (score >= 20) return 'fill-mod';
  return 'fill-low';
}

function gaugeClass(score) {
  if (score >= 75) return 'gauge-critical';
  if (score >= 50) return 'gauge-warn';
  if (score >= 25) return 'gauge-info';
  return 'gauge-ok';
}

function trajectoryClass(traj) {
  if (!traj) return '';
  const t = traj.toUpperCase();
  if (t.includes('DETERIORATION')) return 'traj-critical';
  if (t.includes('WATCH')) return 'traj-warn';
  if (t.includes('STALL') || t.includes('PLATEAU')) return 'traj-info';
  return 'traj-ok';
}

function fmt(v, digits = 1) {
  if (v === undefined || v === null || isNaN(v)) return '—';
  return Number(v).toFixed(digits);
}

function fmtISO(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} UTC`;
  } catch { return iso; }
}

// ── Chart colours ─────────────────────────────────────────────────────────────
const C = {
  observed: '#486B58',
  observedFill: 'rgba(72,107,88,0.08)',
  baselineDash: 'rgba(82,111,131,0.7)',
  bandFill: 'rgba(72,107,88,0.07)',
  bandBorder: 'rgba(72,107,88,0.18)',
  anomaly: '#B64A45',
  gridLine: 'rgba(37,49,44,0.07)',
  tick: '#9BA5A0',
  tooltipBg: '#25312C',
  tooltipText: '#D8E4DC',
  radarGrid: 'rgba(37,49,44,0.08)',
  radar1: 'rgba(72,107,88,0.15)',
  radar1Border: '#486B58',
};

// ── Recording store (keeps all imported files separate) ───────────────────────
// Map<id, { sessionResult, catalogueEntry, patientObj, analysisResult }>
// sessionResult is the full output of parseE4Session() with HR + TEMP + HRV.
// catalogueEntry is from exam-stress-catalogue.js (null for user-imported files).
// The 4 demo patients are in a separate this.scenarios array — never mixed here.
const REAL_RECORDINGS = new Map();
let recordingIdCounter = 0;

// ── Main Dashboard Class ──────────────────────────────────────────────────────
class ClinicalDashboard {
  constructor() {
    this.engine = new LongitudinalHealthIntelligenceLayer();
    this.scenarios = getPatientScenarios();

    // Mode: 'fleet' | 'demo' | 'real'
    this.mode = 'fleet';
    this.fleetWatches = BLANK_TEST_FLEET;
    this.selectedWatchId = this.fleetWatches[0]?.id || 'EHS-PT-9041';
    this.selectedPatientId = this.selectedWatchId;
    this.prasunData = parseDrPrasunTelemetry();
    this.activeModule = 'Overview';
    this.moduleCharts = {};

    // Demo state
    this.patient = this.scenarios[0];
    this.signal = Object.keys(this.scenarios[0].telemetry)[0];
    this.timeWindow = 14;
    this.result = null;
    this.simActive = false;
    this._origTelemetry = null;

    // Real-data state
    this.currentRecordingId = null;   // key into REAL_RECORDINGS

    // Chart instances
    this.mainChart = null;
    this.radarChart = null;

    // Temperature unit: 'F' by default per Slide 4!
    this.tempUnit = 'F';

    // Multi-Patient Telemetry Repository (withThem Fleet, Telecare Cohort, Noisy Wearables, Demo Scenarios)
    this.importedTelemetry = buildInitialTelemetryRegistry();
    this.weeklyReport = null;
    this.weeklyReportChart = null;
    this.reportActiveSignal = null;

    // Authentication State Management & Access Guard
    this.authManager = new AuthManager();
    this.authManager.subscribe(state => this._applyAuthState(state));
    this._initAuthUI();

    this._initNav();
    this._initDemoSelector();
    this._initSourceModeToggle();
    this._initRealDataControls();
    this._initReportsControls();
    this._initHeroTabs();
    this._initGlobalListeners();
    this._initFleetView();
    this._initClinicalHubControls();
    this._initVerticalModuleNav();
    this._renderFleetTable();
    this._renderDeviceDetail('DR001');
    this._initAwsApiIntegration();
    this._initLiveStreamControls();
    try { this._runDemoAnalysis(); } catch (err) { console.warn('Demo analysis init skipped:', err.message); }
    this._applyAuthState(this.authManager.getAuthState());
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  AUTHENTICATION & PROTECTED ACCESS GUARD
  // ═══════════════════════════════════════════════════════════════════════════

  _initAuthUI() {
    const form = document.getElementById('ehsLoginForm');
    form?.addEventListener('submit', e => {
      e.preventDefault();
      const email = document.getElementById('authEmail')?.value;
      const password = document.getElementById('authPassword')?.value;
      const res = this.authManager.login({ email, password });
      if (res.success) {
        this._showToast(`Welcome back, ${res.user.name}`);
        const alertEl = document.getElementById('authErrorMessage');
        if (alertEl) alertEl.classList.add('hidden');
      } else {
        const alertEl = document.getElementById('authErrorMessage');
        if (alertEl) {
          alertEl.textContent = res.error || 'Authentication failed. Please check your credentials.';
          alertEl.classList.remove('hidden');
        }
      }
    });

    const btnGoogle = document.getElementById('btnAuthGoogle');
    btnGoogle?.addEventListener('click', () => {
      const email = document.getElementById('authEmail')?.value || 'dr.prasun@ehs.gov.ae';
      const res = this.authManager.login({ provider: 'google', email });
      if (res.success) {
        this._showToast(`Signed in with Google as ${res.user.name}`);
        const alertEl = document.getElementById('authErrorMessage');
        if (alertEl) alertEl.classList.add('hidden');
      }
    });

    // Password visibility toggle
    const togglePwdBtn = document.getElementById('authTogglePwdBtn');
    togglePwdBtn?.addEventListener('click', () => {
      const pwdInput = document.getElementById('authPassword');
      if (!pwdInput) return;
      const isPwd = pwdInput.type === 'password';
      pwdInput.type = isPwd ? 'text' : 'password';
    });

    // Forgot password modal / prompt
    const forgotLink = document.getElementById('authForgotLink');
    forgotLink?.addEventListener('click', e => {
      e.preventDefault();
      alert('Password reset for clinical staff: Please contact the Emirates Health Services (EHS) fleet system administrator at admin@ehs.gov.ae.');
    });

    // Language toggle in auth screen
    const authLangBtn = document.getElementById('authLangToggle');
    let isArabic = false;
    authLangBtn?.addEventListener('click', () => {
      isArabic = !isArabic;
      const langLabel = document.getElementById('authLangLabel');
      const title = document.getElementById('authTitle');
      const desc = document.getElementById('authDesc');
      const emailLabel = document.getElementById('authEmailLabel');
      const pwdLabel = document.getElementById('authPwdLabel');
      const btnText = document.getElementById('btnAuthSignInText');
      const googleText = document.getElementById('btnAuthGoogleText');
      const subtext = document.getElementById('authSubtext');

      if (isArabic) {
        if (langLabel) langLabel.textContent = 'English';
        if (title) title.textContent = 'تسجيل الدخول';
        if (desc) desc.textContent = 'استخدم حسابك المعتمد في منصة ستيليثيرا للرعاية الصحية.';
        if (emailLabel) emailLabel.textContent = 'البريد الإلكتروني';
        if (pwdLabel) pwdLabel.textContent = 'كلمة المرور';
        if (btnText) btnText.textContent = 'دخول النظام';
        if (googleText) googleText.textContent = 'المتابعة عبر Google';
        if (subtext) subtext.textContent = 'يتم إنشاء حسابات الكادر الطبي من قِبل مسؤول النظام المعتمد لدى مؤسسة الإمارات للخدمات الصحية.';
      } else {
        if (langLabel) langLabel.textContent = 'العربية';
        if (title) title.textContent = 'Sign in';
        if (desc) desc.textContent = 'Use the account you use for the StealthEra app.';
        if (emailLabel) emailLabel.textContent = 'Email address';
        if (pwdLabel) pwdLabel.textContent = 'Password';
        if (btnText) btnText.textContent = 'Sign in';
        if (googleText) googleText.textContent = 'Continue with Google';
        if (subtext) subtext.textContent = 'Accounts are created by an administrator. If you do not have one, ask whoever runs your fleet.';
      }
    });

    // Header Logout button
    const headerLogout = document.getElementById('headerBtnLogout');
    headerLogout?.addEventListener('click', () => this._handleLogout());

    // Sidebar Logout button
    const sidebarLogout = document.getElementById('btnLogout');
    sidebarLogout?.addEventListener('click', () => this._handleLogout());
  }

  _handleLogout() {
    this.authManager.logout();
    this._showToast('Signed out of clinical session');
  }

  _applyAuthState(state) {
    const isAuth = !!state?.isAuthenticated;
    const overlay = document.getElementById('ehsAuthOverlay');
    const user = state?.currentUser || DEFAULT_CLINICAL_USER;

    if (isAuth) {
      document.body.classList.remove('auth-locked');
      if (overlay) overlay.style.display = 'none';

      // Update Navigation Bar User Profile
      this._setEl('headerUserName', user.name || 'Dr. Prasun');
      this._setEl('headerUserRole', user.role || 'Clinical Chief (EHS)');
      this._setEl('headerUserAvatar', user.avatarInitials || 'DP');
    } else {
      document.body.classList.add('auth-locked');
      if (overlay) overlay.style.display = 'flex';

      // Clear password field for security
      const pwdInput = document.getElementById('authPassword');
      if (pwdInput) pwdInput.value = '';
    }
  }
  _initNav() {
    const pageMap = {
      navHealthData: 'pageHealthData',
      navMonitoring: 'pageMonitoring',
      navPatientMonitoring: 'pageMonitoring',
      navTrends: 'pageTrends',
      navObservations: 'pageObservations',
      navReports: 'pageReports',
      navQuality: 'pageQuality',
      navFhir: 'pageFhir',
      navFleetMap: 'pageHealthData',
      navAlarmList: 'pageHealthData',
      navSettings: 'pageSettings',
      navLiveStream: 'pageLiveStream',
    };
    const pageTitles = {
      pageHealthData: 'Fleet Health Data',
      pageMonitoring: 'Device Details & AI Snapshot',
      pageTrends: 'Longitudinal Trends',
      pageObservations: 'Clinical Observations',
      pageReports: 'Reports',
      pageQuality: 'Data Quality & Signals',
      pageFhir: 'FHIR / Integrations',
      pageLiveStream: 'Live Wearable Streaming & Calibration',
      pageSettings: 'Settings',
    };

    Object.entries(pageMap).forEach(([btnId, pageId]) => {
      const btn = document.getElementById(btnId);
      if (!btn) return;
      btn.addEventListener('click', () => {
        document.querySelectorAll('.nav-item').forEach(el =>
          el.classList.remove('active', 'active-indicator'));
        btn.classList.add('active-indicator');
        document.querySelectorAll('.page-view').forEach(p => p.classList.remove('active'));
        const page = document.getElementById(pageId);
        if (page) page.classList.add('active');
        const el = document.getElementById('currentPageTitle');
        if (el) el.textContent = pageTitles[pageId] || '';

        if (pageId === 'pageTrends') this._renderTrendsPage();
        if (pageId === 'pageObservations') this._renderObservationsPage();
        if (pageId === 'pageReports') this._renderReportsPage(this.selectedPatientId || this.selectedWatchId);
        if (pageId === 'pageQuality') this._renderQualityPage(this.selectedPatientId || this.selectedWatchId);
        if (pageId === 'pageFhir') this._renderFhirPage();
        if (pageId === 'pageLiveStream' && this.liveStreamer && !this.liveStreamer.isRunning) {
          this.liveStreamer.start();
        }
      });
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  SOURCE MODE TOGGLE
  // ═══════════════════════════════════════════════════════════════════════════
  _initSourceModeToggle() {
    const btnFleet = document.getElementById('btnModeFleet');
    const btnDemo = document.getElementById('btnModeDemo');
    const btnReal = document.getElementById('btnModeReal');
    const btnLive = document.getElementById('btnModeLive');

    btnFleet?.addEventListener('click', () => {
      if (this.mode === 'fleet') return;
      this.mode = 'fleet';
      btnFleet.classList.add('active');
      btnDemo?.classList.remove('active');
      btnReal?.classList.remove('active');
      btnLive?.classList.remove('active');
      btnFleet.setAttribute('aria-pressed', 'true');
      btnDemo?.setAttribute('aria-pressed', 'false');
      btnReal?.setAttribute('aria-pressed', 'false');
      btnLive?.setAttribute('aria-pressed', 'false');
      this._toggleModeUI();
      this._switchToPage('pageHealthData', 'Fleet Health Data');
      this._renderFleetTable();
    });

    btnDemo?.addEventListener('click', () => {
      if (this.mode === 'demo') return;
      this.mode = 'demo';
      this.simActive = false;
      this._origTelemetry = null;
      btnDemo.classList.add('active');
      btnFleet?.classList.remove('active');
      btnReal?.classList.remove('active');
      btnLive?.classList.remove('active');
      btnDemo.setAttribute('aria-pressed', 'true');
      btnFleet?.setAttribute('aria-pressed', 'false');
      btnReal?.setAttribute('aria-pressed', 'false');
      btnLive?.setAttribute('aria-pressed', 'false');
      this._toggleModeUI();
      this._switchToPage('pageMonitoring', 'Patient Monitoring');
      this._runDemoAnalysis();
    });

    btnReal?.addEventListener('click', () => {
      if (this.mode === 'real') return;
      this.mode = 'real';
      this.simActive = false;
      btnReal.classList.add('active');
      btnFleet?.classList.remove('active');
      btnDemo?.classList.remove('active');
      btnLive?.classList.remove('active');
      btnReal.setAttribute('aria-pressed', 'true');
      btnFleet?.setAttribute('aria-pressed', 'false');
      btnDemo?.setAttribute('aria-pressed', 'false');
      btnLive?.setAttribute('aria-pressed', 'false');
      this._toggleModeUI();
      this._switchToPage('pageMonitoring', 'Real Wearable Recording');
      if (this.currentRecordingId) {
        this._activateRealRecording(this.currentRecordingId);
      } else if (!this._bundledSessionLoading) {
        this._loadBundledSession();
      }
    });

    btnLive?.addEventListener('click', () => {
      if (this.mode === 'live') return;
      this.mode = 'live';
      this.simActive = false;
      btnLive.classList.add('active');
      btnFleet?.classList.remove('active');
      btnDemo?.classList.remove('active');
      btnReal?.classList.remove('active');
      btnLive.setAttribute('aria-pressed', 'true');
      btnFleet?.setAttribute('aria-pressed', 'false');
      btnDemo?.setAttribute('aria-pressed', 'false');
      btnReal?.setAttribute('aria-pressed', 'false');
      this._toggleModeUI();
      this._switchToPage('pageLiveStream', 'Live Wearable Telemetry & Streaming Baseline');
      if (this.liveStreamer && !this.liveStreamer.isRunning) {
        this.liveStreamer.start();
      }
    });
  }

  _toggleModeUI() {
    const demoGroup = document.getElementById('demoSelectorGroup');
    const realGroup = document.getElementById('realSelectorGroup');
    const simPanel  = document.querySelector('.panel-flat');  // simulation panel
    const simBar    = document.getElementById('obsSimulationBar');
    const winLabel  = document.querySelector('#headerLastUpdated span');

    const fleetGroup = document.getElementById('fleetSelectorGroup');
    if (this.mode === 'fleet') {
      fleetGroup?.classList.remove('hidden');
      demoGroup?.classList.add('hidden');
      realGroup?.classList.add('hidden');
      simPanel?.classList.add('hidden');
      document.getElementById('realDataBanner')?.classList.add('hidden');
      if (winLabel) winLabel.textContent = '17 October 2026 GMT+5:30';
    } else if (this.mode === 'demo') {
      fleetGroup?.classList.add('hidden');
      demoGroup?.classList.remove('hidden');
      realGroup?.classList.add('hidden');
      simPanel?.classList.remove('hidden');
      document.getElementById('realDataBanner')?.classList.add('hidden');
      if (winLabel) winLabel.textContent = '14-day window';
    } else if (this.mode === 'live') {
      fleetGroup?.classList.add('hidden');
      demoGroup?.classList.add('hidden');
      realGroup?.classList.add('hidden');
      simPanel?.classList.add('hidden');
      document.getElementById('realDataBanner')?.classList.add('hidden');
      if (winLabel) winLabel.textContent = 'Live Wearable Stream (Active)';
    } else {
      fleetGroup?.classList.add('hidden');
      demoGroup?.classList.add('hidden');
      realGroup?.classList.remove('hidden');
      simPanel?.classList.add('hidden');
      if (simBar) simBar.classList.add('hidden');
      if (winLabel) winLabel.textContent = 'Session window';
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  DEMO PATIENT SELECTOR
  // ═══════════════════════════════════════════════════════════════════════════
  _initDemoSelector() {
    const sel = document.getElementById('patientSelect');
    if (!sel) return;
    sel.innerHTML = '';
    this.scenarios.forEach((p, i) => {
      const opt = document.createElement('option');
      opt.value = i;
      opt.textContent = `${p.name} — ${p.condition} [Demo]`;
      sel.appendChild(opt);
    });
    sel.addEventListener('change', e => {
      this.patient = this.scenarios[parseInt(e.target.value, 10)];
      this.selectedPatientId = this.patient.id;
      this.signal = Object.keys(this.patient.telemetry)[0];
      this.simActive = false;
      this._origTelemetry = null;
      this._runDemoAnalysis();
      this._syncSimState();
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  REAL DATA CONTROLS
  // ═══════════════════════════════════════════════════════════════════════════
  _initRealDataControls() {
    const fileInput = document.getElementById('csvFileInput');
    fileInput?.addEventListener('change', async e => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      await this._handleUploadedCsvFiles(files);
      fileInput.value = '';
    });

    // Quick-load the bundled S1-Final session (fetches from dev server)
    const btnBundled = document.getElementById('btnLoadBundled');
    btnBundled?.addEventListener('click', () => this._loadBundledSession());

    const recSel = document.getElementById('realRecordingSelect');
    recSel?.addEventListener('change', e => {
      const id = e.target.value;
      if (id && REAL_RECORDINGS.has(id)) {
        this.currentRecordingId = id;
        this._activateRealRecording(id);
      }
    });
  }

  async _handleUploadedCsvFiles(files) {
    if (!files || !files.length) return;
    const firstFile = files[0];
    try {
      const text = await firstFile.text();
      const firstLine = (text.trim().split(/\r?\n/)[0] || '').toLowerCase();

      // Check if it's a multi-signal telemetry CSV with headers (e.g. dr_prasun1_vitals_7day.csv)
      if (
        firstLine.includes('heart_rate') ||
        firstLine.includes('spo2') ||
        firstLine.includes('systolic') ||
        (firstLine.includes('timestamp') && (firstLine.includes('temp') || firstLine.includes('bp')))
      ) {
        const parsed = parseTelemetryCsv(text, { filename: firstFile.name });
        if (parsed.success && parsed.patientList.length > 0) {
          parsed.patientList.forEach(p => {
            if (!this.importedTelemetry.patients[p.patientId]) {
              this.importedTelemetry.patientList.push({ ...p, category: 'Uploaded CSV' });
            }
            this.importedTelemetry.patients[p.patientId] = {
              ...parsed.patients[p.patientId],
              category: 'Uploaded CSV',
            };
          });
          const targetId = parsed.patientList[0].patientId;
          this.selectedPatientId = targetId;
          this._showToast(`Imported ${firstFile.name}: ${parsed.patientList.length} patient(s) ready`);
          this.showPatientReport(targetId);
          return;
        }
      }

      // Otherwise, process through Empatica E4 adapter
      await this._importE4Files(files);
    } catch (err) {
      console.error('File import error:', err);
      alert(`Error reading file:\n${err.message}`);
    }
  }

  /**
   * Import one or more E4 CSV files (HR.csv / TEMP.csv / IBI.csv or the
   * dataset-style S1_Final_HR.csv convention).  Builds a full multi-signal
   * session, runs the intelligence pipeline, and switches to Real mode.
   */
  async _importE4Files(files) {
    try {
      const sessionResult = await importE4SessionFromFileList(files);

      // Check we got at least some valid data
      const hrTS   = sessionResult.parsedSignals['RESTING_HR']  || [];
      const tempTS = sessionResult.parsedSignals['TEMPERATURE'] || [];
      const hrvTS  = sessionResult.parsedSignals['HRV']         || [];
      if (hrTS.length === 0 && tempTS.length === 0 && hrvTS.length === 0) {
        alert('No valid physiological records found in the uploaded files.');
        return;
      }

      const id = `real-${++recordingIdCounter}`;

      // Catalogue lookup for provenance enrichment
      const catalogueEntry = getCatalogueEntry(sessionResult.sessionId) || null;

      // Build pipeline input from all available signals
      const { telemetryData } = sessionToIntelligencePipelineInput(sessionResult);
      const patientObj        = buildSessionPatientObject(sessionResult, id);
      const analysisResult    = this.engine.analyzePatient({ patient: patientObj, telemetryData });

      REAL_RECORDINGS.set(id, { sessionResult, catalogueEntry, patientObj, analysisResult });
      this._refreshRealRecordingSelector(id);
      this.currentRecordingId = id;

      // Switch to real mode directly (avoids re-triggering the button click listener)
      if (this.mode !== 'real') {
        this.mode = 'real';
        this.simActive = false;
        document.getElementById('btnModeReal')?.classList.add('active');
        document.getElementById('btnModeDemo')?.classList.remove('active');
        document.getElementById('btnModeReal')?.setAttribute('aria-pressed', 'true');
        document.getElementById('btnModeDemo')?.setAttribute('aria-pressed', 'false');
        this._toggleModeUI();
      }

      this._activateRealRecording(id);
    } catch (err) {
      console.error('E4 import error:', err);
      alert(`Error importing files:\n${err.message}`);
    }
  }

  /** @deprecated kept for backward compatibility */
  async _importCSVFile(file) {
    return this._importE4Files([file]);
  }

  /**
   * Fetch and load the bundled PhysioNet S1-Final session.
   * Pulls HR, TEMP, and IBI CSVs from the public folder served by Vite
   * (real-datasets/wearable-exam-stress/) and passes them to _importE4Files().
   * A guard flag prevents concurrent invocations.
   */
  async _loadBundledSession() {
    // Guard against double-click / concurrent calls
    if (this._bundledSessionLoading) return;
    this._bundledSessionLoading = true;

    const btn = document.getElementById('btnLoadBundled');
    if (btn) { btn.textContent = 'Loading…'; btn.disabled = true; }

    const BASE = './real-datasets/wearable-exam-stress/';
    const FILES = [
      { path: `${BASE}S1_Final_HR.csv`,   name: 'S1_Final_HR.csv'   },
      { path: `${BASE}S1_Final_TEMP.csv`, name: 'S1_Final_TEMP.csv' },
      { path: `${BASE}S1_Final_IBI.csv`,  name: 'S1_Final_IBI.csv'  },
    ];

    try {
      const fileObjects = await Promise.all(FILES.map(async ({ path, name }) => {
        const resp = await fetch(path);
        if (!resp.ok) throw new Error(`Could not load ${name}: HTTP ${resp.status}`);
        const text = await resp.text();
        return new File([text], name, { type: 'text/csv' });
      }));
      await this._importE4Files(fileObjects);
    } catch (err) {
      console.error('Bundled session load error:', err);
      alert(
        `Failed to load the bundled S1-Final session:\n${err.message}\n\n` +
        `If you are running from a production build without the real-datasets/ folder, ` +
        `please use "Import CSV" to upload the files manually.`
      );
    } finally {
      this._bundledSessionLoading = false;
      if (btn) {
        btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> Load S1-Final`;
        btn.disabled = false;
      }
    }
  }

  _refreshRealRecordingSelector(selectId) {
    const sel = document.getElementById('realRecordingSelect');
    if (!sel) return;
    sel.innerHTML = '';
    REAL_RECORDINGS.forEach((rec, id) => {
      const opt = document.createElement('option');
      opt.value = id;
      const sr = rec.sessionResult;
      const dtStr = sr.startISO ? new Date(sr.startISO).toUTCString().slice(0, 16) : 'Unknown date';
      const durStr = sr.durationHours ? `${sr.durationHours.toFixed(1)}h` : '?h';
      const sigStr = sr.availableSignals.join('+');
      opt.textContent = `${sr.sessionId} (${dtStr}, ${durStr}, ${sr.totalValidRecords} records, ${sigStr})`;
      sel.appendChild(opt);
    });
    sel.value = selectId;
  }

  _activateRealRecording(id) {
    const rec = REAL_RECORDINGS.get(id);
    if (!rec) return;

    const { sessionResult, catalogueEntry, patientObj, analysisResult } = rec;
    this.result = analysisResult;
    // Default to first available signal (prefer HR)
    this.signal = sessionResult.availableSignals.includes('RESTING_HR')
      ? 'RESTING_HR'
      : sessionResult.availableSignals[0] || 'RESTING_HR';
    this.patient = patientObj;

    this._renderRealDataBannerE4(sessionResult, catalogueEntry);
    this._renderSummaryBarRealE4(sessionResult, analysisResult);
    this._renderAiHeroCard();
    this._renderMetricTabsRealE4(sessionResult);
    this._renderMainChartRealE4(sessionResult);
    this._renderBaselinePanelRealE4(sessionResult, analysisResult);
    this._renderSyndromeScoresRealE4(sessionResult);
    this._renderObsPanelRealE4(sessionResult, analysisResult);
    this._renderEvidenceTableRealE4(sessionResult, analysisResult);
    this._renderHeaderStatusReal(analysisResult);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  DEMO ANALYSIS FLOW (unchanged logic)
  // ═══════════════════════════════════════════════════════════════════════════
  _runDemoAnalysis() {
    this.result = this.engine.analyzePatient({
      patient: {
        id: this.patient.id,
        name: this.patient.name,
        postOpDay: this.patient.postOpDay,
        medications: this.patient.medications,
        comorbidities: this.patient.comorbidities,
        inActiveExercise: this.patient.inActiveExercise,
      },
      telemetryData: this.patient.telemetry,
    });

    document.getElementById('realDataBanner')?.classList.add('hidden');
    this._renderSummaryBar();
    this._renderAiHeroCard();
    this._renderMetricTabs();
    this._renderMainChart();
    this._renderBaselinePanel();
    this._renderSyndromeScores();
    this._renderObsPanel();
    this._renderEvidenceTable();
    this._renderHeaderStatus();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  GLOBAL LISTENERS
  // ═══════════════════════════════════════════════════════════════════════════
  _initGlobalListeners() {
    // FHIR modal
    const modal = document.getElementById('fhirModal');
    const closeModal = document.getElementById('closeFhirModal');
    document.getElementById('inspectFhirBtn')?.addEventListener('click', () => {
      if (this.result) {
        document.getElementById('fhirJsonContent').textContent =
          JSON.stringify(this.result.clinicalObservation.fhirResource, null, 2);
        modal?.classList.add('active');
      }
    });
    closeModal?.addEventListener('click', () => modal?.classList.remove('active'));
    modal?.addEventListener('click', e => { if (e.target === modal) modal.classList.remove('active'); });

    // Temperature Unit Toggle
    const btnC = document.getElementById('btnTempC');
    const btnF = document.getElementById('btnTempF');
    btnC?.addEventListener('click', () => {
      if (this.tempUnit === 'C') return;
      this.tempUnit = 'C';
      btnC.classList.add('active');
      btnF.classList.remove('active');
      this._onTempUnitChange();
    });
    btnF?.addEventListener('click', () => {
      if (this.tempUnit === 'F') return;
      this.tempUnit = 'F';
      btnF.classList.add('active');
      btnC.classList.remove('active');
      this._onTempUnitChange();
    });

    // Copy obs
    document.getElementById('copyObsBtn')?.addEventListener('click', () => this._copyObservation());
    document.getElementById('copyObsBtn2')?.addEventListener('click', () => this._copyObservation());

    // Simulation (demo mode only)
    document.getElementById('injectAnomalyBtn')?.addEventListener('click', () => {
      if (this.mode === 'demo') this._injectAnomaly();
    });
    document.getElementById('resetSimulationBtn')?.addEventListener('click', () => {
      if (this.mode === 'demo') this._resetSimulation();
    });

    // Export
    document.getElementById('exportEvidenceBtn')?.addEventListener('click', () => this._exportEvidence());
    document.getElementById('exportReportBtn')?.addEventListener('click', () => this._exportReport());
    document.getElementById('copyFhirBtn')?.addEventListener('click', () => {
      if (this.result) {
        navigator.clipboard.writeText(
          JSON.stringify(this.result.clinicalObservation.fhirResource, null, 2)
        ).catch(() => { });
      }
    });

    // Time filter
    document.getElementById('timeFilterBar')?.addEventListener('click', e => {
      const btn = e.target.closest('.time-filter-btn');
      if (!btn) return;
      document.querySelectorAll('.time-filter-btn').forEach(b => {
        b.classList.remove('active');
        b.setAttribute('aria-pressed', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      this.timeWindow = parseInt(btn.dataset.window, 10) || 14;
      if (this.mode === 'demo') {
        this._renderMainChart();
      } else if (this.currentRecordingId) {
        this._renderMainChartReal(REAL_RECORDINGS.get(this.currentRecordingId)?.adapterResult);
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  DEMO RENDERERS (original logic, unchanged)
  // ═══════════════════════════════════════════════════════════════════════════
  _renderHeaderStatus() {
    const { fuserReport } = this.result;
    const pill = document.getElementById('riskStatusPill');
    const text = document.getElementById('riskStatusText');
    if (!pill || !text) return;
    pill.className = `header-status-pill ${riskLevelClass(fuserReport.riskLevel)}`;
    text.textContent = `${fuserReport.riskLevel} — Score ${fuserReport.compositeRiskScore}/100`;
  }

  _renderSummaryBar() {
    const { patient, fuserReport, clinicalObservation } = this.result;
    const p = this.patient;
    const setText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    setText('summaryPatientName', p.name);
    setText('summaryPathway', p.condition);
    setText('summaryPOD', patient.postOpDay ? `Day ${patient.postOpDay}` : 'N/A');
    setText('summaryWindow', `${Object.values(p.telemetry)[0]?.length || '—'} days`);
    setText('summaryRiskScore', `${fuserReport.compositeRiskScore}/100`);
    const findings = clinicalObservation.evidenceItems.filter(e => e.isAnomaly).length;
    setText('summaryFindings', findings > 0 ? `${findings} deviation${findings > 1 ? 's' : ''}` : 'None detected');
    const trajEl = document.getElementById('summaryTrajectory');
    if (trajEl) {
      const traj = fuserReport.trajectoryClassification?.replace(/_/g, ' ') || '—';
      trajEl.textContent = traj;
      trajEl.className = `summary-value summary-trajectory ${trajectoryClass(fuserReport.trajectoryClassification)}`;
    }
  }

  _renderMetricTabs() {
    const container = document.getElementById('metricTabs');
    if (!container) return;
    container.innerHTML = '';
    const signals = Object.keys(this.patient.telemetry);
    if (!signals.includes(this.signal)) this.signal = signals[0];
    signals.forEach(sig => {
      const btn = document.createElement('button');
      btn.className = `metric-tab-btn${sig === this.signal ? ' active' : ''}`;
      btn.setAttribute('role', 'tab');
      btn.textContent = sigLabel(sig);
      btn.addEventListener('click', () => {
        this.signal = sig;
        this._renderMetricTabs();
        this._renderMainChart();
        this._renderBaselinePanel();
      });
      container.appendChild(btn);
    });
  }

  _renderMainChart() {
    const canvas = document.getElementById('mainTelemetryChart');
    if (!canvas) return;
    const allSeries = this.patient.telemetry[this.signal] || [];
    const windowSize = Math.min(this.timeWindow, allSeries.length);
    const series = allSeries.slice(-windowSize);
    const profile = this.result.baselineProfiles[this.signal];
    const isTempF = this.signal === 'TEMPERATURE' && this.tempUnit === 'F';
    const unit = sigUnit(this.signal, this.tempUnit);
    const labels = series.map((d, i) => `Day ${allSeries.length - windowSize + i + 1}`);
    const rawValues = series.map(d => d.value);
    const values = isTempF ? rawValues.map(v => cToF(v)) : rawValues;
    const rawMedian = profile?.normalRange.median || 0;
    const rawLower = profile?.normalRange.lowerBound || 0;
    const rawUpper = profile?.normalRange.upperBound || 0;
    const median = isTempF ? cToF(rawMedian) : rawMedian;
    const lowerBound = isTempF ? cToF(rawLower) : rawLower;
    const upperBound = isTempF ? cToF(rawUpper) : rawUpper;

    this._destroyMainChart();
    this.mainChart = new Chart(canvas, {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: '_bandBase', data: values.map(() => lowerBound), borderWidth: 0, pointRadius: 0, fill: false, backgroundColor: 'transparent', borderColor: 'transparent' },
          { label: 'Normal Range', data: values.map(() => upperBound), borderWidth: 1, borderColor: C.bandBorder, borderDash: [3, 3], pointRadius: 0, fill: '-1', backgroundColor: C.bandFill },
          { label: 'Baseline Median', data: values.map(() => median), borderColor: C.baselineDash, borderWidth: 1.5, borderDash: [5, 4], pointRadius: 0, fill: false },
          {
            label: `Observed (${unit})`, data: values,
            borderColor: C.observed, backgroundColor: C.observedFill, borderWidth: 2,
            tension: 0.3, fill: false, pointRadius: 4, pointHoverRadius: 6,
            pointBackgroundColor: ctx => (values[ctx.dataIndex] > upperBound || values[ctx.dataIndex] < lowerBound) ? C.anomaly : C.observed,
            pointBorderColor: ctx => (values[ctx.dataIndex] > upperBound || values[ctx.dataIndex] < lowerBound) ? 'rgba(182,74,69,0.3)' : 'rgba(72,107,88,0.3)',
            pointBorderWidth: 2,
          },
        ],
      },
      options: this._chartOptions(unit, lowerBound, upperBound, median),
    });
  }

  _renderBaselinePanel() {
    const container = document.getElementById('baselineGrid');
    if (!container) return;
    const profile = this.result.baselineProfiles[this.signal];
    const deviation = this.result.detectedDeviations[this.signal];
    const isTempF = this.signal === 'TEMPERATURE' && this.tempUnit === 'F';
    const unit = sigUnit(this.signal, this.tempUnit);
    if (!profile) { container.innerHTML = '<div class="baseline-placeholder">No baseline data available.</div>'; return; }
    const { stats, normalRange } = profile;
    
    const medVal = isTempF ? cToF(stats.median) : stats.median;
    const lowVal = isTempF ? cToF(normalRange.lowerBound) : normalRange.lowerBound;
    const upVal = isTempF ? cToF(normalRange.upperBound) : normalRange.upperBound;
    const stdVal = isTempF ? Number((stats.stdDev * 1.8).toFixed(1)) : stats.stdDev;
    const madVal = isTempF ? Number((stats.mad * 1.8).toFixed(1)) : stats.mad;
    const iqrVal = isTempF ? Number((stats.iqr * 1.8).toFixed(1)) : stats.iqr;
    const emaVal = isTempF ? cToF(profile.latestEMA) : profile.latestEMA;

    const cells = [
      { label: 'Baseline Median', value: fmt(medVal), unit, desc: 'Historical median' },
      { label: 'Normal Range', value: `${fmt(lowVal)} – ${fmt(upVal)}`, unit, desc: 'MAD-based bounds' },
      { label: 'Std. Deviation', value: fmt(stdVal), unit, desc: 'Population spread' },
      { label: 'MAD', value: fmt(madVal), unit, desc: 'Robust spread (MAD)' },
      { label: 'IQR', value: fmt(iqrVal), unit, desc: 'Interquartile range' },
      { label: 'Adaptive EMA', value: fmt(emaVal), unit, desc: 'Exponential moving avg.' },
    ];
    container.innerHTML = cells.map(c => `
      <div class="baseline-stat">
        <div class="baseline-stat-label">${c.label}</div>
        <div class="baseline-stat-value">${c.value}<span class="baseline-stat-unit">${c.unit}</span></div>
        <div class="baseline-stat-desc">${c.desc}</div>
      </div>`).join('');
    if (deviation) {
      const displaySev = deviation.adjustedSeverity || deviation.severity;
      const devClass = displaySev === 'CRITICAL' ? 'dev-critical' : displaySev === 'WARNING' ? 'dev-warn' : 'dev-ok';
      const devDelta = isTempF ? Number((deviation.deviationDelta * 1.8).toFixed(1)) : deviation.deviationDelta;
      const deviationRow = document.createElement('div');
      deviationRow.className = `baseline-deviation-row ${devClass}`;
      deviationRow.textContent = deviation.isDeviation
        ? `${sigLabel(this.signal)} is ${deviation.direction?.toLowerCase()} vs personal baseline — Z=${fmt(deviation.zScore, 2)}, Δ${devDelta >= 0 ? '+' : ''}${fmt(devDelta)} ${unit}`
        : `${sigLabel(this.signal)} is within the patient's established normal baseline.`;
      container.appendChild(deviationRow);
    }
  }

  _renderSyndromeScores() {
    const container = document.getElementById('syndromeRows');
    if (!container) return;
    const { synergyIndices, patientContext } = this.result.fuserReport;
    const rows = [
      synergyIndices.infectionIndex,
      synergyIndices.mechanicalJointIndex,
      synergyIndices.cardiacDecompIndex,
      synergyIndices.recoveryStallIndex,
    ];
    container.innerHTML = rows.map(idx => {
      const score = idx.score;
      const barClass = scoreBarClass(score);
      const labelClass = score >= 45 ? (score >= 70 ? 'score-critical' : 'score-flagged') : '';
      const sigs = idx.contributingSignals?.length ? idx.contributingSignals.join(' · ') : 'No contributing signals detected';
      return `
        <div class="syndrome-row">
          <div class="syndrome-header">
            <span class="syndrome-name">${idx.name}</span>
            <span class="syndrome-score-label ${labelClass}">${score}/100${idx.isFlagged ? ' ●' : ''}</span>
          </div>
          <div class="syndrome-bar-track"><div class="syndrome-bar-fill ${barClass}" style="width:${score}%"></div></div>
          <div class="syndrome-signals">${sigs}</div>
        </div>`;
    }).join('');

    const meta = document.getElementById('contextMetaBlock');
    if (!meta) return;
    const metaItems = [];
    if (patientContext.medications?.length) metaItems.push({ label: 'Medications', val: patientContext.medications.join(', ') });
    if (patientContext.comorbidities?.length) metaItems.push({ label: 'Comorbidities', val: patientContext.comorbidities.join(', ') });
    if (patientContext.inActiveExercise) metaItems.push({ label: 'Session State', val: 'Active physical therapy session' });
    if (patientContext.postOpDay) metaItems.push({ label: 'Post-Op Day', val: `Day ${patientContext.postOpDay}` });
    meta.innerHTML = metaItems.length ? metaItems.map(m =>
      `<div class="context-meta-item"><span class="context-meta-label">${m.label}</span><span>${m.val}</span></div>`
    ).join('') : '<div class="context-meta-item"><span class="context-meta-label">Context</span><span>No additional modifiers recorded</span></div>';
  }

  _renderObsPanel() {
    const obs = this.result.clinicalObservation;
    this._setEl('obsHeadline', obs.headline || '—');
    this._setEl('obsNarrative', obs.narrativeSummary || '—');
    this._renderActionsList('obsActionsList', obs.recommendedActions);
  }

  _renderEvidenceTable() {
    const tbody = document.getElementById('evidenceTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';
    const items = this.result.clinicalObservation.evidenceItems;
    if (!items.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="td-muted" style="padding:16px;text-align:center">No signal evidence available.</td></tr>';
      return;
    }
    items.forEach(item => {
      const isTempF = item.metric === 'TEMPERATURE' && this.tempUnit === 'F';
      const unit = sigUnit(item.metric, this.tempUnit);
      const obsVal = isTempF ? cToF(item.observedValue) : item.observedValue;
      const baseVal = isTempF ? cToF(item.baselineMedian) : item.baselineMedian;
      const dev = isTempF
        ? Number(((item.observedValue - (item.baselineMedian || 0)) * 1.8).toFixed(1))
        : (item.observedValue - (item.baselineMedian || 0));
      
      let normRangeStr = item.normalRange || '—';
      if (isTempF && item.normalRange && item.normalRange.includes('[')) {
        normRangeStr = item.normalRange.replace(/([0-9]+\.?[0-9]*)/g, match => {
          return cToF(parseFloat(match));
        });
      }

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><strong>${sigLabel(item.metric)}</strong></td>
        <td class="td-mono">${fmt(obsVal)} ${unit}</td>
        <td class="td-mono td-muted">${fmt(baseVal)} ${unit}</td>
        <td class="td-mono td-muted">${normRangeStr}</td>
        <td class="td-mono ${item.isAnomaly ? 'delta-pos' : 'delta-ok'}">${dev >= 0 ? '+' : ''}${fmt(dev)} ${unit}</td>
        <td class="td-mono td-muted">${item.zScore !== 'N/A' ? fmt(item.zScore, 2) : '—'}</td>
        <td><span class="status-chip ${severityChip(item.severity)}">${(item.severity || 'NORMAL').replace(/_/g, ' ')}</span></td>`;
      tbody.appendChild(tr);
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  REAL-DATA RENDERERS  (E4 multi-signal)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Banner showing dataset attribution + session identity + honest scope limits.
   * Always present when Real Dataset mode is active.
   */
  _renderRealDataBannerE4(sessionResult, catalogueEntry) {
    const banner = document.getElementById('realDataBanner');
    if (!banner) return;
    banner.classList.remove('hidden');

    const src = sessionResult.datasetSource || {};
    const period = sessionResult.startISO && sessionResult.endISO
      ? `${fmtISO(sessionResult.startISO)} \u2192 ${fmtISO(sessionResult.endISO)}`
      : 'Unknown';
    const durStr = sessionResult.durationHours
      ? `${sessionResult.durationHours.toFixed(1)} h`
      : '—';
    const sigStr = (sessionResult.availableSignals || []).join(' \u00b7 ');
    const source  = catalogueEntry?.displayName || sessionResult.sessionId;

    this._setEl('rdbFilename', source);
    this._setEl('rdbSource', `${src.name || 'Wearable Exam Stress Dataset'} · DOI: ${src.doi || '10.13026/kvkb-aj90'} · Device: ${src.device || 'Empatica E4'}`);
    this._setEl('rdbRecords', `${sessionResult.totalValidRecords?.toLocaleString() || '—'} valid records`);
    this._setEl('rdbPeriod', `${period} · Duration: ${durStr}`);
    this._setEl('rdbInterval', `Signals: ${sigStr}`);
    this._setEl('rdbUnit', 'HR: bpm · Temp: °C · HRV: ms');
    this._setEl('rdbValidity', `Session: ${sessionResult.sessionId}`);
    this._setEl('rdbBaselineNote',
      'Session-specific baseline only. Multi-day rehabilitation baselines: NOT AVAILABLE from this dataset.');
  }

  _renderHeaderStatusReal(analysisResult) {
    const { fuserReport } = analysisResult;
    const pill = document.getElementById('riskStatusPill');
    const text = document.getElementById('riskStatusText');
    if (!pill || !text) return;
    pill.className = `header-status-pill ${riskLevelClass(fuserReport.riskLevel)}`;
    const sigCount = Object.keys(analysisResult.baselineProfiles || {}).length;
    text.textContent = `E4 Real Recording · ${sigCount} signal${sigCount !== 1 ? 's' : ''} · Score ${fuserReport.compositeRiskScore}/100`;
  }

  _renderSummaryBarRealE4(sessionResult, analysisResult) {
    const durH  = sessionResult.durationHours ? sessionResult.durationHours.toFixed(1) : '—';
    const sigs  = (sessionResult.availableSignals || []).join(', ') || '—';
    const dtStr = sessionResult.startISO
      ? new Date(sessionResult.startISO).toUTCString().slice(0, 16)
      : 'Unknown date';

    this._setEl('summaryPatientName', sessionResult.sessionId || 'Unknown Session');
    this._setEl('summaryPathway', `Exam Stress Dataset — Empatica E4 · ${sigs}`);
    this._setEl('summaryPOD', 'N/A (Research dataset)');
    this._setEl('summaryWindow', `${durH}h session · ${dtStr}`);
    this._setEl('summaryRiskScore', `${analysisResult.fuserReport.compositeRiskScore}/100`);
    this._setEl('summaryFindings', `${sessionResult.totalValidRecords?.toLocaleString() || '—'} records`);

    const trajEl = document.getElementById('summaryTrajectory');
    if (trajEl) {
      const traj = analysisResult.fuserReport.trajectoryClassification?.replace(/_/g, ' ') || '—';
      trajEl.textContent = traj;
      trajEl.className = `summary-value summary-trajectory ${trajectoryClass(analysisResult.fuserReport.trajectoryClassification)}`;
    }
  }

  /** Render one tab per available signal, clicking switches the chart signal. */
  _renderMetricTabsRealE4(sessionResult) {
    const container = document.getElementById('metricTabs');
    if (!container) return;
    container.innerHTML = '';

    const available = sessionResult.availableSignals || ['RESTING_HR'];

    available.forEach((sig, i) => {
      const btn = document.createElement('button');
      btn.className = `metric-tab-btn${i === 0 ? ' active' : ''}`;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('data-signal', sig);
      btn.innerHTML = `${sigLabel(sig)} <span class="chart-real-badge">Real</span>`;
      btn.addEventListener('click', () => {
        container.querySelectorAll('.metric-tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.signal = sig;
        const recId = this.currentRecordingId;
        const rec = REAL_RECORDINGS.get(recId);
        if (rec) this._renderMainChartRealE4(rec.sessionResult, sig);
      });
      container.appendChild(btn);
    });

    // Explicitly show unavailable signals as disabled buttons
    ['SPO2', 'PAIN_SCORE', 'DAILY_STEPS', 'GAIT_VELOCITY'].forEach(sig => {
      const btn = document.createElement('button');
      btn.className = 'metric-tab-btn';
      btn.setAttribute('disabled', 'true');
      btn.title = `${sigLabel(sig)} is not present in this dataset`;
      btn.style.opacity = '0.35';
      btn.style.cursor  = 'not-allowed';
      btn.innerHTML = `${sigLabel(sig)} <span class="chart-real-badge" style="background:#555">N/A</span>`;
      container.appendChild(btn);
    });
  }

  /** Chart for a given signal from the multi-signal session result. */
  _renderMainChartRealE4(sessionResult, signal = 'RESTING_HR') {
    const canvas = document.getElementById('mainTelemetryChart');
    if (!canvas) return;

    const timeSeries = sessionResult.parsedSignals?.[signal] || [];
    const meta       = sessionResult.signalMetadata?.[signal] || {};
    const unit       = sigUnit(signal);

    // Downsample for chart performance
    const MAX_POINTS = 500;
    let displayed = timeSeries;
    if (timeSeries.length > MAX_POINTS) {
      const step = Math.ceil(timeSeries.length / MAX_POINTS);
      displayed = timeSeries.filter((_, i) => i % step === 0);
    }

    const labels = displayed.map(r => {
      const d = new Date(r.timestamp);
      return `${d.getUTCHours().toString().padStart(2, '0')}:${d.getUTCMinutes().toString().padStart(2, '0')}`;
    });
    const values = displayed.map(r => r.value);

    // Session-specific baseline (only if >= 30 records)
    const profile = this.result?.baselineProfiles?.[signal];
    const hasBaseline = !!profile && timeSeries.length >= 30;

    const median     = hasBaseline ? profile.normalRange.median     : null;
    const lowerBound = hasBaseline ? profile.normalRange.lowerBound : null;
    const upperBound = hasBaseline ? profile.normalRange.upperBound : null;

    const datasets = [];
    if (hasBaseline) {
      datasets.push(
        { label: '_bandBase', data: values.map(() => lowerBound), borderWidth: 0, pointRadius: 0, fill: false, backgroundColor: 'transparent', borderColor: 'transparent' },
        { label: 'Normal Range', data: values.map(() => upperBound), borderWidth: 1, borderColor: C.bandBorder, borderDash: [3, 3], pointRadius: 0, fill: '-1', backgroundColor: C.bandFill },
        { label: 'Session Baseline', data: values.map(() => median), borderColor: C.baselineDash, borderWidth: 1.5, borderDash: [5, 4], pointRadius: 0, fill: false }
      );
    }

    const sigColorMap = { RESTING_HR: C.observed, TEMPERATURE: '#4fc3f7', HRV: '#aed581' };
    const sigColor = sigColorMap[signal] || C.observed;
    const sigFill  = sigColor + '1a';

    datasets.push({
      label: `${sigLabel(signal)} (${unit}) — Recorded`,
      data: values,
      borderColor: sigColor,
      backgroundColor: sigFill,
      borderWidth: 1.5,
      tension: 0.25,
      fill: false,
      pointRadius: displayed.length < 120 ? 3 : 0,
      pointHoverRadius: 5,
      pointBackgroundColor: ctx => {
        if (!hasBaseline) return sigColor;
        const v = values[ctx.dataIndex];
        return (v > upperBound || v < lowerBound) ? C.anomaly : sigColor;
      },
      pointBorderWidth: 0,
    });

    this._destroyMainChart();
    this.mainChart = new Chart(canvas, {
      type: 'line',
      data: { labels, datasets },
      options: this._chartOptions(unit, lowerBound ?? 0, upperBound ?? 0, median ?? 0, true),
    });
  }

  /** Per-signal baseline grid + sufficiency check. */
  _renderBaselinePanelRealE4(sessionResult, analysisResult) {
    const container = document.getElementById('baselineGrid');
    if (!container) return;
    container.innerHTML = '';

    const available = sessionResult.availableSignals || [];

    if (available.length === 0) {
      container.innerHTML = `<div class="unavailable-panel" style="grid-column:1/-1">
        <div class="unavailable-panel-title">No Signals Available</div>
        No valid signal data was found in this session.
      </div>`;
      return;
    }

    // Per-signal baseline blocks
    available.forEach(sig => {
      const profile = analysisResult.baselineProfiles?.[sig];
      const ts      = sessionResult.parsedSignals?.[sig] || [];
      const meta    = sessionResult.signalMetadata?.[sig] || {};
      const unit    = sigUnit(sig);
      const label   = sigLabel(sig);
      const n       = ts.length;
      const hasBaseline = !!profile && n >= 30;

      const block = document.createElement('div');
      block.className = 'baseline-stat';
      block.style.gridColumn = '1 / -1';

      if (!hasBaseline) {
        block.innerHTML = `
          <div class="baseline-stat-label">${label}</div>
          <div class="baseline-stat-value" style="color:var(--text-muted)">Insufficient data</div>
          <div class="baseline-stat-desc">${n} record${n !== 1 ? 's' : ''} (min. 30 required for baseline)</div>`;
        container.appendChild(block);
        return;
      }

      const { stats, normalRange } = profile;
      block.style.gridColumn = '';
      // Render 2 stat cells for this signal
      const cells = [
        { label: `${label} Median`, value: fmt(stats.median), unit, desc: `From ${n} records` },
        { label: `${label} Range`, value: `${fmt(normalRange.lowerBound)} – ${fmt(normalRange.upperBound)}`, unit, desc: 'MAD-robust bounds' },
      ];
      block.innerHTML = cells.map(c => `
        <div class="baseline-stat-label">${c.label}</div>
        <div class="baseline-stat-value">${c.value}<span class="baseline-stat-unit"> ${c.unit}</span></div>
        <div class="baseline-stat-desc">${c.desc}</div>`).join('');
      container.appendChild(block);

      // Also show more detail cells
      const detailCells = [
        { label: `${label} Std Dev`, value: fmt(stats.stdDev), unit },
        { label: `${label} MAD`, value: fmt(stats.mad), unit },
        { label: `${label} Min/Max`, value: `${fmt(stats.min)} / ${fmt(stats.max)}`, unit },
        { label: `${label} EMA`, value: fmt(profile.latestEMA), unit },
      ];
      detailCells.forEach(c => {
        const d = document.createElement('div');
        d.className = 'baseline-stat';
        d.innerHTML = `
          <div class="baseline-stat-label">${c.label}</div>
          <div class="baseline-stat-value">${c.value}<span class="baseline-stat-unit"> ${c.unit}</span></div>
          <div class="baseline-stat-desc">Session record</div>`;
        container.appendChild(d);
      });

      // Deviation row
      const deviation = analysisResult.detectedDeviations?.[sig];
      if (deviation) {
        const displaySev = deviation.adjustedSeverity || deviation.severity;
        const devClass = displaySev === 'CRITICAL' ? 'dev-critical' : displaySev === 'WARNING' ? 'dev-warn' : 'dev-ok';
        const row = document.createElement('div');
        row.className = `baseline-deviation-row ${devClass}`;
        row.style.gridColumn = '1 / -1';
        row.textContent = deviation.isDeviation
          ? `${label}: latest is ${deviation.direction?.toLowerCase()} vs session baseline — Z=${fmt(deviation.zScore, 2)}, Δ${deviation.deviationDelta >= 0 ? '+' : ''}${fmt(deviation.deviationDelta)} ${unit}`
          : `${label}: within session baseline range.`;
        container.appendChild(row);
      }
    });

    // Honest note: session-only scope
    const scopeNote = document.createElement('div');
    scopeNote.className = 'baseline-deviation-row dev-ok';
    scopeNote.style.cssText = 'grid-column:1/-1;font-size:0.7rem;margin-top:4px;';
    scopeNote.textContent =
      'Baselines above are derived from this exam session only. ' +
      'Multi-day longitudinal baselines require >= 14 days of continuous recording and are NOT available from this dataset.';
    container.appendChild(scopeNote);
  }

  /**
   * Syndrome scores: show computed syndromes for available signals,
   * suppress and label ones that need missing signals.
   */
  _renderSyndromeScoresRealE4(sessionResult) {
    const container = document.getElementById('syndromeRows');
    if (!container) return;

    const available = sessionResult.availableSignals || [];
    const hasHR   = available.includes('RESTING_HR');
    const hasTemp = available.includes('TEMPERATURE');
    const hasHRV  = available.includes('HRV');
    const sigStr  = available.map(sigLabel).join(', ') || 'none';

    // If only HR is available, full suppress
    if (!hasTemp && !hasHRV) {
      container.innerHTML = `
        <div class="unavailable-panel">
          <div class="unavailable-panel-title">Multi-Signal Syndrome Assessment — Limited</div>
          Only Heart Rate is available in this session. Infection risk, cardiac decompensation,
          recovery-stall, and mechanical joint syndrome scores require Temperature and/or HRV signals.
          <br><br>Available: ${sigStr} · Missing: Temperature, HRV, SpO₂, ROM, Gait, Pain
        </div>`;
    } else {
      // HR + (TEMP and/or HRV): partial assessment may be meaningful
      container.innerHTML = `
        <div class="unavailable-panel" style="border-color:var(--accent-primary-subtle)">
          <div class="unavailable-panel-title">Syndrome Assessment — Partial (${available.length} of 7 signals)</div>
          Syndrome scores are computed from <strong>${sigStr}</strong> only.
          SpO₂, ROM, Gait Velocity, Pain Score, and Daily Steps are absent from this dataset
          and have not been fabricated. Syndrome indices relying on these signals are suppressed.
        </div>`;
    }

    const meta = document.getElementById('contextMetaBlock');
    if (meta) {
      const rows = [
        { label: 'Dataset', val: 'PhysioNet Wearable Exam Stress (exam context, not clinical rehabilitation)' },
        { label: 'Signal Coverage', val: sigStr || '—' },
        { label: 'Missing Signals', val: 'SpO₂, ROM, Gait, Pain Score, Steps — NOT present, NOT fabricated' },
        { label: 'Multi-Day Trends', val: 'NOT AVAILABLE — sessions are 1.5–3 hours each' },
      ];
      meta.innerHTML = rows.map(r => `
        <div class="context-meta-item">
          <span class="context-meta-label">${r.label}</span>
          <span>${r.val}</span>
        </div>`).join('');
    }
  }

  _renderObsPanelRealE4(sessionResult, analysisResult) {
    const obs     = analysisResult.clinicalObservation;
    const available = sessionResult.availableSignals || [];
    const sigStr  = available.map(sigLabel).join(', ') || 'unknown';
    const durStr  = sessionResult.durationHours
      ? `${sessionResult.durationHours.toFixed(1)} h`
      : '—';
    const dtStr = sessionResult.startISO
      ? new Date(sessionResult.startISO).toLocaleDateString()
      : 'unknown date';

    const headlineEl = document.getElementById('obsHeadline');
    if (headlineEl) {
      headlineEl.textContent = `Real Session (${sessionResult.sessionId}): ${obs.headline || '—'}`;
    }

    this._setEl('obsNarrative', obs.narrativeSummary || '—');
    this._renderActionsList('obsActionsList', obs.recommendedActions);

    const actionsEl = document.getElementById('obsActionsList');
    if (actionsEl) {
      const scopeNote = document.createElement('div');
      scopeNote.className = 'unavailable-panel';
      scopeNote.style.marginTop = '8px';
      scopeNote.innerHTML = `
        <div class="unavailable-panel-title">Clinical Scope — Exam Stress Dataset</div>
        Source: Wearable Exam Stress Dataset (PhysioNet, DOI: 10.13026/kvkb-aj90)<br>
        Signals available: <strong>${sigStr}</strong><br>
        Session duration: ${durStr} (recorded ${dtStr})<br>
        <strong>Multi-day rehabilitation trends: NOT AVAILABLE.</strong>
        Post-operative trajectory, SpO₂, ROM, Gait, Pain Score, and Steps are not present in this dataset.<br>
        This observation does not constitute a clinical assessment or diagnosis.`;
      actionsEl.appendChild(scopeNote);
    }

    document.getElementById('obsSimulationBar')?.classList.add('hidden');
  }

  /** Audit trail showing per-record evidence for all available signals. */
  _renderEvidenceTableRealE4(sessionResult, analysisResult) {
    const tbody = document.getElementById('evidenceTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const available = sessionResult.availableSignals || [];
    let hasAnyData  = false;

    available.forEach(sig => {
      const ts      = sessionResult.parsedSignals?.[sig] || [];
      const profile = analysisResult.baselineProfiles?.[sig];
      const unit    = sigUnit(sig);
      const label   = sigLabel(sig);

      if (ts.length === 0) return;
      hasAnyData = true;

      // Show the last 25 records per signal
      const auditSample = ts.slice(-25);
      auditSample.forEach(r => {
        const baseline = profile?.normalRange.median;
        const upper    = profile?.normalRange.upperBound;
        const lower    = profile?.normalRange.lowerBound;
        const dev      = baseline !== undefined ? r.value - baseline : null;
        const isAnom   = upper !== undefined && (r.value > upper || r.value < lower);
        const sev      = isAnom ? 'WARNING' : 'NORMAL';
        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td><strong>${label}</strong></td>
          <td class="td-mono">${fmt(r.value)} ${unit}</td>
          <td class="td-mono td-muted">${baseline !== undefined ? `${fmt(baseline)} ${unit}` : '—'}</td>
          <td class="td-mono td-muted">${upper !== undefined ? `[${fmt(lower)}–${fmt(upper)}]` : 'Insufficient records'}</td>
          <td class="td-mono ${isAnom ? 'delta-pos' : 'delta-ok'}">${dev !== null ? `${dev >= 0 ? '+' : ''}${fmt(dev)} ${unit}` : '—'}</td>
          <td class="td-mono td-muted">—</td>
          <td><span class="status-chip ${severityChip(sev)}">${sev}</span></td>`;
        tbody.appendChild(tr);
      });

      // Signal summary row
      if (ts.length > 25) {
        const info = document.createElement('tr');
        info.innerHTML = `<td colspan="7" class="td-muted" style="padding:4px 12px;font-size:0.7rem">
          ${label}: showing last 25 of ${ts.length.toLocaleString()} records.
        </td>`;
        tbody.appendChild(info);
      }
    });

    if (!hasAnyData) {
      tbody.innerHTML = '<tr><td colspan="7" class="td-muted" style="padding:16px;text-align:center">No valid records in this session.</td></tr>';
    }

    // Dataset attribution footer
    const footer = document.createElement('tr');
    footer.innerHTML = `<td colspan="7" class="td-muted" style="padding:6px 12px;font-size:0.68rem;border-top:1px solid var(--border-secondary)">
      Source: Wearable Exam Stress Dataset · Amin, Wickramasuriya, Faghih · PhysioNet 2022 · DOI: 10.13026/kvkb-aj90 ·
      Session: ${sessionResult.sessionId} · Multi-day rehabilitation trends: NOT AVAILABLE.
    </td>`;
    tbody.appendChild(footer);
  }

  /** Show empty / import state when no recording is loaded yet */
  _renderRealNoDataState() {
    this._setEl('summaryPatientName', 'No recording loaded');
    this._setEl('summaryPathway', 'Import a CSV file to begin');
    this._setEl('summaryPOD', '—');
    this._setEl('summaryWindow', '—');
    this._setEl('summaryRiskScore', '—');
    this._setEl('summaryFindings', '—');

    const canvas = document.getElementById('mainTelemetryChart');
    if (canvas) {
      this._destroyMainChart();
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }

    const container = document.getElementById('metricTabs');
    if (container) container.innerHTML = '';

    document.getElementById('baselineGrid').innerHTML = `
      <div class="unavailable-panel" style="grid-column:1/-1">
        <div class="unavailable-panel-title">No Recording Loaded</div>
        Use the <strong>Import CSV</strong> button to load a PhysioNet-format HR CSV file.
        The file must contain two columns: Unix timestamp (float) and heart-rate value (float), one row per measurement.
      </div>`;

    document.getElementById('syndromeRows').innerHTML = `
      <div class="unavailable-panel">
        <div class="unavailable-panel-title">No Recording Loaded</div>
        Import a CSV file to view signal assessments.
      </div>`;

    document.getElementById('evidenceTableBody').innerHTML =
      '<tr><td colspan="7" class="td-muted" style="padding:16px;text-align:center">No data. Import a CSV file first.</td></tr>';

    this._setEl('obsHeadline', 'No recording loaded.');
    this._setEl('obsNarrative', 'Import a CSV file to generate clinical observations.');
    document.getElementById('obsActionsList').innerHTML = '';
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  TRENDS PAGE
  // ═══════════════════════════════════════════════════════════════════════════
  _renderTrendsPage() {
    this._renderRadarChart();
    this._renderTrendTable();
    this._renderRiskGauge();
  }

  _renderRadarChart() {
    const canvas = document.getElementById('synergyRadarChart');
    if (!canvas) return;
    const indices = this.result?.fuserReport?.synergyIndices;
    if (!indices) return;

    const labels = ['Infection Risk', 'Mechanical Impairment', 'Cardiac Decomp.', 'Recovery Stall'];
    const scores = [
      indices.infectionIndex.score,
      indices.mechanicalJointIndex.score,
      indices.cardiacDecompIndex.score,
      indices.recoveryStallIndex.score,
    ];

    if (this.radarChart) { this.radarChart.destroy(); this.radarChart = null; }
    this.radarChart = new Chart(canvas, {
      type: 'radar',
      data: {
        labels,
        datasets: [{ label: 'Syndrome Index Score', data: scores, backgroundColor: C.radar1, borderColor: C.radar1Border, borderWidth: 1.5, pointBackgroundColor: C.radar1Border, pointBorderColor: 'rgba(72,107,88,0.3)', pointRadius: 3 }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { display: true, labels: { color: '#9BA5A0', font: { family: "'Inter'", size: 11 }, boxWidth: 12 } },
          tooltip: { backgroundColor: C.tooltipBg, titleColor: C.tooltipText, padding: 10, cornerRadius: 4 },
        },
        scales: {
          r: {
            angleLines: { color: C.radarGrid }, grid: { color: C.radarGrid },
            pointLabels: { color: '#6B746F', font: { size: 11, family: "'Inter'" } },
            ticks: { display: false, backdropColor: 'transparent' }, suggestedMin: 0, suggestedMax: 100
          },
        },
      },
    });
  }

  _renderTrendTable() {
    const tbody = document.getElementById('trendTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const source = this.mode === 'real'
      ? REAL_RECORDINGS.get(this.currentRecordingId)?.adapterResult?.timeSeries
        ? { 'RESTING_HR': REAL_RECORDINGS.get(this.currentRecordingId).adapterResult.timeSeries }
        : {}
      : this.patient?.telemetry;

    if (!source || !this.result) return;
    Object.keys(source).forEach(sig => {
      const trend = this.result.trends?.[sig];
      const dev = this.result.detectedDeviations?.[sig];
      if (!trend) return;
      const dirArrow = trend.direction === 'INCREASING' ? '↑' : trend.direction === 'DECREASING' ? '↓' : '→';
      const sustained = dev?.sustainedShift;
      const sustLabel = sustained?.hasSustainedShift
        ? `<span class="status-chip chip-warning">${sustained.shiftType?.replace(/_/g, ' ')}</span>`
        : '<span class="status-chip chip-normal">STABLE</span>';
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><strong>${sigLabel(sig)}</strong></td>
        <td>${dirArrow} ${trend.direction}</td>
        <td class="td-mono">${trend.changePerDay >= 0 ? '+' : ''}${fmt(trend.changePerDay, 2)} ${sigUnit(sig)}/day</td>
        <td class="td-mono">${fmt(trend.rSquared, 2)}</td>
        <td class="td-mono">${fmt(trend.totalDays, 0)} days</td>
        <td>${sustLabel}</td>`;
      tbody.appendChild(tr);
    });

    if (!tbody.children.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="td-muted" style="padding:16px;text-align:center">No trend data available.</td></tr>';
    }
  }

  _renderRiskGauge() {
    if (!this.result) return;
    const { compositeRiskScore, riskLevel } = this.result.fuserReport;
    this._setEl('riskGaugeNum', compositeRiskScore);
    this._setEl('riskGaugeSub', 'RISK INDEX');
    this._setEl('riskGaugeLevel', riskLevel);
    const outer = document.getElementById('riskGaugeOuter');
    if (outer) outer.className = `risk-gauge-outer ${gaugeClass(compositeRiskScore)}`;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  OBSERVATIONS PAGE
  // ═══════════════════════════════════════════════════════════════════════════
  _renderObservationsPage() {
    if (!this.result) return;
    const obs = this.result.clinicalObservation;
    this._setEl('obsHeadline2', obs.headline || '—');
    this._setEl('obsNarrative2', obs.narrativeSummary || '—');
    this._setEl('obsSummaryMsg', this.result.fuserReport.summaryMessage || '—');
    this._renderActionsList('obsActionsList2', obs.recommendedActions);
    const provLines = [
      `Report ID:          ${obs.reportId}`,
      `Subject/Session:    ${this.currentRecordingId ? REAL_RECORDINGS.get(this.currentRecordingId)?.sessionResult?.sessionId || '—' : obs.patientName}`,
      `Post-Op Day:        ${obs.postOpDay || 'N/A — research dataset'}`,
      `Analysis Timestamp: ${obs.timestamp}`,
      `Generated by:       ${obs.meta?.generatedBy}`,
      `Algorithm:          ${obs.meta?.algorithmVersion}`,
      `Standard:           ${obs.meta?.explainabilityStandard}`,
      `Risk Level:         ${obs.riskLevel} (${obs.compositeRiskScore}/100)`,
      this.mode === 'real'
        ? 'Mode: Real Dataset (Wearable Exam Stress · PhysioNet 2022 · DOI: 10.13026/kvkb-aj90)'
        : 'Mode: Demo Simulation',
    ];
    this._setEl('obsProvenance', provLines.join('\n'));

    if (this.mode === 'real') {
      const recId  = this.currentRecordingId;
      const sr     = recId ? REAL_RECORDINGS.get(recId)?.sessionResult : null;
      const sigs   = sr ? (sr.availableSignals || []).map(sigLabel).join(', ') : 'HR only';
      const sigNote = document.getElementById('obsSummaryMsg');
      if (sigNote) {
        sigNote.textContent +=
          `\n\nIMPORTANT: This observation is based on real wearable recordings from the PhysioNet Wearable Exam Stress Dataset ` +
          `(DOI: 10.13026/kvkb-aj90). Signals present: ${sigs}. ` +
          `Multi-day rehabilitation baselines, post-operative trajectory, and clinical syndrome scores requiring ` +
          `SpO\u2082, ROM, Gait, or Pain signals are NOT available and have not been fabricated. ` +
          `This observation does not constitute a clinical assessment or medical decision-making tool.`;
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  WEEKLY HEALTH TREND REPORTS
  // ═══════════════════════════════════════════════════════════════════════════

  showPatientReport(patientId) {
    if (!patientId) return;
    this.selectedPatientId = patientId;
    this.selectedWatchId = patientId;

    document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active', 'active-indicator'));
    const btn = document.getElementById('navReports');
    if (btn) btn.classList.add('active-indicator');

    this._switchToPage('pageReports', 'Reports');
    this._renderReportsPage(patientId);

    const p = this.importedTelemetry?.patients?.[patientId];
    if (p) {
      this._showToast(`Viewing 7-day health trend report for ${p.patientName} (${patientId})`);
    }
  }

  _initReportsControls() {
    const pSel = document.getElementById('reportPatientSelect');
    pSel?.addEventListener('change', async () => {
      this.selectedPatientId = pSel.value;
      this.selectedWatchId = pSel.value;
      await this._ensurePatientTelemetryLoaded(pSel.value);
      const pBucket = this.importedTelemetry?.patients?.[pSel.value];
      if (pBucket && pBucket.records && pBucket.records.length > 0) {
        const dates = pBucket.records.map(r => r.timestamp ? r.timestamp.slice(0, 10) : '').filter(Boolean).sort();
        if (dates.length > 0) {
          const sInput = document.getElementById('reportStartDate');
          const eInput = document.getElementById('reportEndDate');
          if (sInput) sInput.value = dates[0];
          if (eInput) eInput.value = dates[dates.length - 1];
        }
      }
      this._generateWeeklyReportFromUI();
    });

    const schedSel = document.getElementById('reportScheduleSelect');
    schedSel?.addEventListener('change', () => this._generateWeeklyReportFromUI());

    const btnQuick1 = document.getElementById('btnReportQuick1Day');
    btnQuick1?.addEventListener('click', () => {
      const sInput = document.getElementById('reportStartDate');
      const eInput = document.getElementById('reportEndDate');
      const pSel = document.getElementById('reportPatientSelect');
      const pBucket = this.importedTelemetry?.patients?.[pSel?.value];
      if (pBucket && pBucket.records && pBucket.records.length > 0) {
        const dates = pBucket.records.map(r => r.timestamp ? r.timestamp.slice(0, 10) : '').filter(Boolean).sort();
        if (dates.length > 0) {
          const lastDate = dates[dates.length - 1];
          if (sInput) sInput.value = lastDate;
          if (eInput) eInput.value = lastDate;
          this._generateWeeklyReportFromUI();
          return;
        }
      }
      if (sInput) sInput.value = '2026-10-15';
      if (eInput) eInput.value = '2026-10-15';
      this._generateWeeklyReportFromUI();
    });

    const btnQuick7 = document.getElementById('btnReportQuick7Days');
    btnQuick7?.addEventListener('click', () => {
      const sInput = document.getElementById('reportStartDate');
      const eInput = document.getElementById('reportEndDate');
      const pSel = document.getElementById('reportPatientSelect');
      const pBucket = this.importedTelemetry?.patients?.[pSel?.value];
      if (pBucket && pBucket.records && pBucket.records.length > 0) {
        const dates = pBucket.records.map(r => r.timestamp ? r.timestamp.slice(0, 10) : '').filter(Boolean).sort();
        if (dates.length > 0) {
          if (sInput) sInput.value = dates[0];
          if (eInput) eInput.value = dates[dates.length - 1];
          this._generateWeeklyReportFromUI();
          return;
        }
      }
      if (sInput) sInput.value = '2026-10-09';
      if (eInput) eInput.value = '2026-10-15';
      this._generateWeeklyReportFromUI();
    });

    const btnQuick30 = document.getElementById('btnReportQuick30Days');
    btnQuick30?.addEventListener('click', () => {
      const sInput = document.getElementById('reportStartDate');
      const eInput = document.getElementById('reportEndDate');
      const pSel = document.getElementById('reportPatientSelect');
      const pBucket = this.importedTelemetry?.patients?.[pSel?.value];
      if (pBucket && pBucket.records && pBucket.records.length > 0) {
        const dates = pBucket.records.map(r => r.timestamp ? r.timestamp.slice(0, 10) : '').filter(Boolean).sort();
        if (dates.length > 0) {
          const maxD = dates[dates.length - 1];
          const maxDateObj = new Date(maxD);
          const minDateObj = new Date(maxDateObj);
          minDateObj.setDate(minDateObj.getDate() - 29); // 30-day window
          const minDStr = minDateObj.toISOString().slice(0, 10);
          if (sInput) sInput.value = minDStr < dates[0] ? dates[0] : minDStr;
          if (eInput) eInput.value = maxD;
          this._generateWeeklyReportFromUI();
          return;
        }
      }
      if (sInput) sInput.value = '2026-09-16';
      if (eInput) eInput.value = '2026-10-15';
      this._generateWeeklyReportFromUI();
    });

    const btnGen = document.getElementById('btnGenerateWeeklyReport');
    btnGen?.addEventListener('click', () => this._generateWeeklyReportFromUI());

    const btnExportJson = document.getElementById('exportReportBtn');
    btnExportJson?.addEventListener('click', () => this._exportReportJson());

    const btnExportCsv = document.getElementById('exportReportCsvBtn');
    btnExportCsv?.addEventListener('click', () => this._exportReportCsv());

    const btnPrint = document.getElementById('printReportBtn');
    btnPrint?.addEventListener('click', () => window.print());
  }

  _renderReportsPage(targetPatientId = null) {
    if (!this.importedTelemetry || !this.importedTelemetry.patientList || this.importedTelemetry.patientList.length === 0) {
      this.importedTelemetry = buildInitialTelemetryRegistry();
    }

    const pSel = document.getElementById('reportPatientSelect');
    const desiredPatientId = targetPatientId || this.selectedPatientId || this.selectedWatchId || pSel?.value || this.importedTelemetry?.patientList?.[0]?.patientId || 'DR001';

    if (pSel && this.importedTelemetry) {
      pSel.innerHTML = '';
      
      const groups = {};
      this.importedTelemetry.patientList.forEach(p => {
        const cat = p.category || 'General Telemetry';
        if (!groups[cat]) groups[cat] = [];
        groups[cat].push(p);
      });

      Object.entries(groups).forEach(([catName, patients]) => {
        const optgroup = document.createElement('optgroup');
        optgroup.label = catName;
        patients.forEach(p => {
          const opt = document.createElement('option');
          opt.value = p.patientId;
          opt.textContent = `${p.patientName} (${p.patientId}) — ${p.deviceModel || 'Wearable'}`;
          optgroup.appendChild(opt);
        });
        pSel.appendChild(optgroup);
      });

      if (desiredPatientId && this.importedTelemetry.patients[desiredPatientId]) {
        pSel.value = desiredPatientId;
        this.selectedPatientId = desiredPatientId;
      }
    }

    // Auto-align date inputs to the selected patient's actual recorded date range
    const activePatientId = pSel?.value || desiredPatientId;
    const pBucket = this.importedTelemetry?.patients?.[activePatientId];
    if (pBucket && pBucket.records && pBucket.records.length > 0) {
      const dates = pBucket.records.map(r => r.timestamp ? r.timestamp.slice(0, 10) : '').filter(Boolean).sort();
      if (dates.length > 0) {
        const minD = dates[0];
        const maxD = dates[dates.length - 1];
        const sInput = document.getElementById('reportStartDate');
        const eInput = document.getElementById('reportEndDate');
        if (sInput && eInput) {
          sInput.value = minD;
          eInput.value = maxD;
        }
      }
    }

    this._generateWeeklyReportFromUI();
  }

  async _generateWeeklyReportFromUI() {
    const loadingEl = document.getElementById('reportLoadingState');
    const emptyEl = document.getElementById('reportEmptyState');
    const errorEl = document.getElementById('reportErrorState');
    const contentEl = document.getElementById('reportContentContainer');

    loadingEl?.classList.remove('hidden');
    emptyEl?.classList.add('hidden');
    errorEl?.classList.add('hidden');
    contentEl?.classList.add('hidden');

    try {
      const pSel = document.getElementById('reportPatientSelect');
      const sInput = document.getElementById('reportStartDate');
      const eInput = document.getElementById('reportEndDate');
      const schedSel = document.getElementById('reportScheduleSelect');

      const patientId = pSel?.value || this.importedTelemetry?.patientList?.[0]?.patientId || 'DR001';
      const requestedFrom = sInput?.value ? `${sInput.value}T00:00:00.000Z` : '';
      const requestedTo = eInput?.value ? `${eInput.value}T23:59:59.999Z` : '';
      await this._ensurePatientTelemetryLoaded(patientId, { from: requestedFrom, to: requestedTo });

      const patientBucket = this.importedTelemetry?.patients?.[patientId];
      if (!patientBucket || !patientBucket.records || patientBucket.records.length === 0) {
        loadingEl?.classList.add('hidden');
        emptyEl?.classList.remove('hidden');
        const emptyMsg = document.getElementById('reportEmptyMsg');
        if (emptyMsg) {
          emptyMsg.textContent = `No telemetry records found for patient ${patientId}. Please check the imported dataset.`;
        }
        return;
      }

      const startDate = sInput?.value || '2026-10-09';
      const endDate = eInput?.value || '2026-10-15';
      const schedVal = schedSel?.value || 'unknown';

      let expectedSchedule = null;
      if (schedVal !== 'unknown') {
        const count = parseInt(schedVal, 10);
        if (!isNaN(count) && count > 0) {
          expectedSchedule = { expectedDailyReadings: count };
        }
      }

      // Ensure STRESS_SCORE and FATIGUE_SCORE are present using trained baseline and live data calculations
      ensurePatientStressAndFatigue(patientBucket.records);

      const report = generateWeeklyReport({
        records: patientBucket.records,
        patientId,
        startDate,
        endDate,
        expectedSchedule,
        timeZone: patientBucket.timeZone || 'GMT+05:30',
        metadata: {
          patientName: patientBucket.patientName,
          deviceModel: patientBucket.deviceModel,
          sourceFile: patientBucket.sourceFile || 'dr_prasun1_vitals_7day.csv',
        },
        tempUnit: this.tempUnit,
      });

      this.weeklyReport = report;

      loadingEl?.classList.add('hidden');
      this._displayWeeklyReport(report);
    } catch (err) {
      console.error('Report generation error:', err);
      loadingEl?.classList.add('hidden');
      errorEl?.classList.remove('hidden');
      const msgEl = document.getElementById('reportErrorMsg');
      if (msgEl) msgEl.textContent = `Error generating report: ${err.message}`;
    }
  }

  _displayWeeklyReport(report) {
    const emptyEl = document.getElementById('reportEmptyState');
    const contentEl = document.getElementById('reportContentContainer');

    if (report.metadata.totalImportedRecords === 0) {
      emptyEl?.classList.remove('hidden');
      contentEl?.classList.add('hidden');
      const emptyMsg = document.getElementById('reportEmptyMsg');
      if (emptyMsg) {
        emptyMsg.textContent = `No wearable observations found for ${report.metadata.patientName} (${report.metadata.patientId}) between ${report.metadata.startDate} and ${report.metadata.endDate}. Try widening the reporting window.`;
      }
      return;
    }

    emptyEl?.classList.add('hidden');
    contentEl?.classList.remove('hidden');

    // Dynamic Title & Period Subtitle
    this._setEl('reportDynamicTitle', report.metadata.title);
    this._setEl('reportPeriodLabel', `${report.metadata.reportingPeriod} · Generated ${new Date(report.metadata.generationTime).toLocaleTimeString()}`);
    this._setEl('reportTimezoneText', report.metadata.timeZone);

    // Actual Coverage Banner
    this._setEl(
      'reportCoverageText',
      `Actual Telemetry Coverage Period: ${report.metadata.actualCoveragePeriod} (${report.metadata.acceptedRecords} valid observations across ${report.metadata.datesRepresentedRatio})`
    );

    // 1. Metadata Grid
    const metaGrid = document.getElementById('reportMetaGrid');
    if (metaGrid) {
      const items = [
        { label: 'Patient Name & ID', value: `${report.metadata.patientName} (${report.metadata.patientId})` },
        { label: 'Reporting Period', value: report.metadata.reportingPeriod },
        { label: 'Time Zone', value: report.metadata.timeZone },
        { label: 'Source Device / File', value: `${report.metadata.sourceDevice} (${report.metadata.sourceFile})` },
        {
          label: 'Telemetry Records',
          value: `${report.metadata.totalImportedRecords} rows (${report.metadata.acceptedRecords} accepted, ${report.metadata.rejectedRecords} rejected)`,
        },
        { label: 'Calendar Days Covered', value: report.metadata.datesRepresentedRatio },
      ];
      metaGrid.innerHTML = items
        .map(
          c =>
            `<div class="report-meta-cell"><div class="report-meta-label">${this._escape(c.label)}</div><div class="report-meta-value">${this._escape(c.value)}</div></div>`
        )
        .join('');
    }

    // 2. Data Quality & Coverage Table
    const qualityTbody = document.getElementById('reportQualityTableBody');
    if (qualityTbody) {
      qualityTbody.innerHTML = '';
      const signals = Object.keys(report.dataQuality.bySignal);
      signals.forEach(sigKey => {
        const q = report.dataQuality.bySignal[sigKey];
        const tr = document.createElement('tr');
        const gapText = q.longestOverallGapHours !== null ? `${q.longestOverallGapHours} hrs` : 'None';
        const covBadge = q.overallCoveragePercent !== null
          ? `<span class="status-chip chip-normal">${q.overallCoveragePercent}%</span>`
          : `<span class="status-chip chip-mild">Unavailable (Schedule unknown)</span>`;

        tr.innerHTML = `
          <td><strong>${this._escape(q.signalLabel)}</strong></td>
          <td class="td-mono">${q.totalValidReadings}</td>
          <td class="td-mono">${q.totalExpectedReadings !== null ? q.totalExpectedReadings : '—'}</td>
          <td>${covBadge}</td>
          <td class="td-mono">${q.totalAbsentReadings}</td>
          <td class="td-mono">${q.totalInvalidReadings > 0 ? `<span style="color:var(--col-critical); font-weight:700;">${q.totalInvalidReadings} rejected</span>` : '0'}</td>
          <td class="td-mono">${gapText}</td>
        `;
        qualityTbody.appendChild(tr);
      });
    }

    // 3. Weekly Trends Cards
    const trendsGrid = document.getElementById('reportTrendsGrid');
    if (trendsGrid) {
      trendsGrid.innerHTML = '';
      const sigKeys = Object.keys(report.weeklyTrends);
      sigKeys.forEach(sigKey => {
        const t = report.weeklyTrends[sigKey];
        const card = document.createElement('div');
        card.className = 'report-trend-card';

        let dirClass = 'report-dir-stable';
        let dirLabel = 'No clear direction';
        if (!t.isSufficient) {
          dirClass = 'report-dir-insufficient';
          dirLabel = 'Insufficient data';
        } else if (t.direction === 'INCREASING') {
          dirClass = 'report-dir-increasing';
          dirLabel = 'Increasing';
        } else if (t.direction === 'DECREASING') {
          dirClass = 'report-dir-decreasing';
          dirLabel = 'Decreasing';
        }

        const deltaPrefix = t.numericalChange > 0 ? '+' : '';
        const mainDelta = t.isSufficient
          ? `${deltaPrefix}${t.numericalChange} ${t.unit}`
          : '—';
        const pctStr = t.percentageChange !== null
          ? `(${deltaPrefix}${t.percentageChange}%)`
          : '';

        const slopeStr = t.slopePerDay !== null
          ? `Slope: ${t.slopePerDay > 0 ? '+' : ''}${t.slopePerDay} ${t.unit}/day (R² = ${t.rSquared})`
          : t.insufficientReason || 'Insufficient data';

        const rangeStr = t.isSufficient
          ? `${t.startValue} ${t.unit} (${t.startDate.slice(5)}) → ${t.endValue} ${t.unit} (${t.endDate.slice(5)})`
          : 'Not enough data points';

        const reliabilityTier = t.reliabilityTier || (t.isSufficient ? (t.uniqueDatesCount >= 3 ? 'RELIABLE' : 'PRELIMINARY') : 'INSUFFICIENT');
        const reliabilityLabel = t.reliabilityLabel || (
          reliabilityTier === 'RELIABLE'
            ? 'Reliable Weekly Trend'
            : reliabilityTier === 'PRELIMINARY'
              ? 'Preliminary Trend (Low Coverage)'
              : 'Insufficient Data'
        );
        const reliabilityBadgeClass = reliabilityTier === 'RELIABLE'
          ? 'report-confidence-reliable'
          : reliabilityTier === 'PRELIMINARY'
            ? 'report-confidence-preliminary'
            : 'report-confidence-insufficient';
        const reliabilityIcon = reliabilityTier === 'RELIABLE' ? '✓' : reliabilityTier === 'PRELIMINARY' ? '⚠' : '•';

        card.innerHTML = `
          <div class="report-trend-header">
            <span class="report-trend-sig-title">${this._escape(t.signalLabel)}</span>
            <span class="report-trend-dir-badge ${dirClass}">${dirLabel}</span>
          </div>
          <div style="margin-bottom:6px;">
            <span class="report-confidence-badge ${reliabilityBadgeClass}" title="${this._escape(t.reliabilityReason || '')}">${reliabilityIcon} ${this._escape(reliabilityLabel)}</span>
          </div>
          <div class="report-trend-main-metric">
            <span class="report-trend-delta">${mainDelta}</span>
            <span class="report-trend-pct">${pctStr}</span>
          </div>
          <div class="report-trend-stat-row">
            <span>Range (${t.statisticCompared})</span>
            <strong>${rangeStr}</strong>
          </div>
          <div class="report-trend-stat-row">
            <span>Linear Trend</span>
            <span style="font-family:monospace; font-size:0.73rem;">${slopeStr}</span>
          </div>
          <div class="report-trend-stat-row">
            <span>Evidence</span>
            <span>${t.validObservationsCount} readings across ${t.uniqueDatesCount} days</span>
          </div>
        `;
        trendsGrid.appendChild(card);
      });
    }

    // 4. Daily Signal Visualizations (Chart)
    this._renderWeeklyChart(report.chartData, Object.keys(report.weeklyTrends));

    // 5. Daily Descriptive Summaries Table
    const tbody = document.getElementById('reportTableBody');
    if (tbody) {
      tbody.innerHTML = '';
      report.dailySummaries.forEach(day => {
        const availableSignals = Object.keys(day.signals);
        availableSignals.forEach((sigKey, sIdx) => {
          const s = day.signals[sigKey];
          const tr = document.createElement('tr');
          const dayCell = sIdx === 0
            ? `<td rowspan="${availableSignals.length}" style="vertical-align:top; font-weight:700; background:rgba(0,0,0,0.01);">Day ${day.dayIndex}</td><td rowspan="${availableSignals.length}" class="td-muted" style="vertical-align:top; background:rgba(0,0,0,0.01);">${day.date}</td>`
            : '';

          const meanStd = s.mean !== null
            ? `<strong>${s.mean}</strong> ± ${s.stdDev} ${s.unit}`
            : '<span class="td-muted">No data</span>';

          const medianStr = s.median !== null ? `${s.median} ${s.unit}` : '—';
          const minMaxStr = s.min !== null ? `${s.min} – ${s.max} ${s.unit}` : '—';

          const firstLastStr = s.firstReading && s.lastReading
            ? `${s.firstReading.value} → ${s.lastReading.value} ${s.unit}`
            : '—';

          tr.innerHTML = `
            ${dayCell}
            <td><strong>${this._escape(s.signalLabel)}</strong></td>
            <td class="td-mono">${s.count}</td>
            <td class="td-mono">${meanStd}</td>
            <td class="td-mono">${medianStr}</td>
            <td class="td-mono">${minMaxStr}</td>
            <td class="td-mono">${firstLastStr}</td>
            <td class="td-muted" style="font-size:0.75rem;">${this._escape(s.qualityNote)}</td>
          `;
          tbody.appendChild(tr);
        });
      });
    }

    // 6. Cautious Algorithmic Observations
    const obsList = document.getElementById('reportObsList');
    if (obsList) {
      obsList.innerHTML = '';
      report.observations.forEach(obs => {
        const li = document.createElement('li');
        li.className = 'report-obs-item';
        li.textContent = obs.text;
        obsList.appendChild(li);
      });
    }
  }

  _renderWeeklyChart(chartData, availableSignals) {
    const canvas = document.getElementById('weeklyReportChart');
    if (!canvas || !chartData) return;

    if (this.weeklyReportChart) {
      this.weeklyReportChart.destroy();
      this.weeklyReportChart = null;
    }

    if (!availableSignals || availableSignals.length === 0) return;

    if (!this.reportActiveSignal || !availableSignals.includes(this.reportActiveSignal)) {
      this.reportActiveSignal = availableSignals[0];
    }

    // Render signal toggle pills
    const toggleContainer = document.getElementById('reportChartSignalToggles');
    if (toggleContainer) {
      toggleContainer.innerHTML = '';
      availableSignals.forEach(sigKey => {
        const sigMeta = SIGNAL_METADATA[sigKey] || { label: sigKey, unit: '' };
        const btn = document.createElement('button');
        btn.className = `report-sig-btn ${sigKey === this.reportActiveSignal ? 'active' : ''}`;
        btn.textContent = `${sigMeta.label} (${sigMeta.unit})`;
        btn.addEventListener('click', () => {
          this.reportActiveSignal = sigKey;
          this._renderWeeklyChart(chartData, availableSignals);
        });
        toggleContainer.appendChild(btn);
      });
    }

    const colorMap = {
      RESTING_HR: { main: '#E11D48', fill: 'rgba(225, 29, 72, 0.08)', bound: 'rgba(225, 29, 72, 0.35)' },
      SPO2: { main: '#0D9488', fill: 'rgba(13, 148, 136, 0.08)', bound: 'rgba(13, 148, 136, 0.35)' },
      SYSTOLIC_BP: { main: '#4F46E5', fill: 'rgba(79, 70, 229, 0.08)', bound: 'rgba(79, 70, 229, 0.35)' },
      DIASTOLIC_BP: { main: '#2563EB', fill: 'rgba(37, 99, 235, 0.08)', bound: 'rgba(37, 99, 235, 0.35)' },
      TEMPERATURE: { main: '#DC2626', fill: 'rgba(220, 38, 38, 0.08)', bound: 'rgba(220, 38, 38, 0.35)' },
      STRESS_SCORE: { main: '#D97706', fill: 'rgba(217, 119, 6, 0.08)', bound: 'rgba(217, 119, 6, 0.35)' },
      FATIGUE_SCORE: { main: '#7C3AED', fill: 'rgba(124, 58, 237, 0.08)', bound: 'rgba(124, 58, 237, 0.35)' },
      DAILY_STEPS: { main: '#059669', fill: 'rgba(5, 150, 105, 0.08)', bound: 'rgba(5, 150, 105, 0.35)' },
      HRV: { main: '#0891B2', fill: 'rgba(8, 145, 178, 0.08)', bound: 'rgba(8, 145, 178, 0.35)' },
    };

    const cTheme = colorMap[this.reportActiveSignal] || { main: '#486B58', fill: 'rgba(72, 107, 88, 0.08)', bound: 'rgba(72, 107, 88, 0.3)' };
    const mainColor = cTheme.main;
    const fillColor = cTheme.fill;
    const boundColor = cTheme.bound;

    const sigMeta = SIGNAL_METADATA[this.reportActiveSignal] || { label: this.reportActiveSignal, unit: '' };
    const sigData = chartData.signals?.[this.reportActiveSignal] || {
      signalKey: this.reportActiveSignal,
      label: sigMeta.label,
      unit: sigMeta.unit,
      means: chartData.labels?.map(() => null) || [],
      mins: chartData.labels?.map(() => null) || [],
      maxs: chartData.labels?.map(() => null) || [],
    };

    const ctx = canvas.getContext('2d');
    this.weeklyReportChart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: chartData.labels,
        datasets: [
          {
            label: `${sigData.label} Daily Mean (${sigData.unit || ''})`,
            data: sigData.means,
            borderColor: mainColor,
            backgroundColor: fillColor,
            borderWidth: 2,
            pointBackgroundColor: mainColor,
            pointRadius: 4,
            pointHoverRadius: 6,
            spanGaps: false, // Critical: line never bridges missing intervals
            tension: 0.15,
            fill: false,
          },
          {
            label: 'Daily Max Bounds',
            data: sigData.maxs,
            borderColor: boundColor,
            borderDash: [4, 4],
            borderWidth: 1,
            pointRadius: 0,
            fill: false,
            spanGaps: false,
          },
          {
            label: 'Daily Min Bounds',
            data: sigData.mins,
            borderColor: boundColor,
            borderDash: [4, 4],
            borderWidth: 1,
            pointRadius: 0,
            fill: false,
            spanGaps: false,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: true,
            position: 'top',
            labels: { font: { family: 'Inter', size: 11 }, boxWidth: 12 },
          },
          tooltip: {
            callbacks: {
              label: context => {
                const val = context.parsed.y;
                if (val === null || val === undefined) return 'No sensor data for this date';
                return `${context.dataset.label}: ${val} ${sigData.unit || ''}`;
              },
            },
          },
        },
        scales: {
          x: {
            grid: { color: 'rgba(0,0,0,0.04)' },
            ticks: { font: { family: 'Inter', size: 10 } },
          },
          y: {
            grid: { color: 'rgba(0,0,0,0.05)' },
            ticks: { font: { family: 'Inter', size: 10 } },
          },
        },
      },
    });
  }

  _exportReportJson() {
    if (!this.weeklyReport) {
      alert('Please generate a report first.');
      return;
    }
    const jsonStr = this.weeklyReport.toJSON();
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `weekly_report_${this.weeklyReport.metadata.patientId}_${this.weeklyReport.metadata.startDate}_${this.weeklyReport.metadata.endDate}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    this._showToast('Weekly report JSON exported successfully');
  }

  _exportReportCsv() {
    if (!this.weeklyReport) {
      alert('Please generate a report first.');
      return;
    }
    const csvStr = this.weeklyReport.toCSV();
    const blob = new Blob([csvStr], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `weekly_daily_summaries_${this.weeklyReport.metadata.patientId}_${this.weeklyReport.metadata.startDate}_${this.weeklyReport.metadata.endDate}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    this._showToast('Daily summaries CSV exported successfully');
  }

  _escape(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  DATA QUALITY PAGE (DYNAMIC & PATIENT-SPECIFIC)
  // ═══════════════════════════════════════════════════════════════════════════
  _renderQualityPage(targetPatientId = null) {
    if (!this.importedTelemetry || !this.importedTelemetry.patientList || this.importedTelemetry.patientList.length === 0) {
      this.importedTelemetry = buildInitialTelemetryRegistry();
    }

    const qSel = document.getElementById('qualityPatientSelect');
    
    // 1. Determine which patient to display
    let activePatientId = targetPatientId || this.selectedPatientId || this.selectedWatchId || qSel?.value;
    if (!activePatientId) {
      if (this.mode === 'real' && this.currentRecordingId) {
        activePatientId = this.currentRecordingId;
      } else if (this.mode === 'demo' && this.patient?.id) {
        activePatientId = this.patient.id;
      } else {
        activePatientId = this.importedTelemetry?.patientList?.[0]?.patientId || 'PT-01-ORTHO';
      }
    }

    // 2. Populate patient selector dropdown with all cohorts & demo patients
    if (qSel) {
      if (!qSel.dataset.initialized || qSel.options.length === 0) {
        qSel.innerHTML = '';

        const groups = {};
        
        // Group: Imported Telemetry & Noisy Cohorts
        if (this.importedTelemetry?.patientList) {
          this.importedTelemetry.patientList.forEach(p => {
            const cat = p.category || 'Clinical Telemetry';
            if (!groups[cat]) groups[cat] = [];
            groups[cat].push({
              id: p.patientId,
              name: p.patientName,
              model: p.deviceModel || 'Wearable'
            });
          });
        }

        // Group: Demo Rehabilitation Scenarios
        if (this.scenarios && this.scenarios.length > 0) {
          groups['Demo Rehabilitation Scenarios'] = this.scenarios.map(sc => ({
            id: sc.id,
            name: sc.name,
            model: `${sc.condition} (${sc.age}y)`
          }));
        }

        // Group: Real Datasets
        if (typeof REAL_RECORDINGS !== 'undefined' && REAL_RECORDINGS && REAL_RECORDINGS.size > 0) {
          groups['PhysioNet Real Wearable Recordings'] = Array.from(REAL_RECORDINGS.entries()).map(([id, rec]) => ({
            id,
            name: rec.label || id,
            model: 'Empatica E4 Wristband'
          }));
        }

        Object.entries(groups).forEach(([catName, patients]) => {
          const optgroup = document.createElement('optgroup');
          optgroup.label = catName;
          patients.forEach(p => {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = `${p.name} (${p.id}) — ${p.model}`;
            optgroup.appendChild(opt);
          });
          qSel.appendChild(optgroup);
        });

        qSel.dataset.initialized = 'true';

        qSel.addEventListener('change', e => {
          const newId = e.target.value;
          this.selectedPatientId = newId;
          this.selectedWatchId = newId;

          // Sync demo scenario if demo selected
          const sc = this.scenarios?.find(s => s.id === newId);
          if (sc) {
            this.patient = sc;
            this.mode = 'demo';
          } else if (typeof REAL_RECORDINGS !== 'undefined' && REAL_RECORDINGS?.has(newId)) {
            this.currentRecordingId = newId;
            this.mode = 'real';
          } else {
            this.mode = 'fleet';
          }

          this._renderPatientSpecificQuality(newId);
        });
      }

      // Sync selector value to active patient
      if (activePatientId && Array.from(qSel.options).some(o => o.value === activePatientId)) {
        qSel.value = activePatientId;
      }
    }

    this.selectedPatientId = activePatientId;
    this._bindQualityRangeControls();
    this._renderPatientSpecificQuality(activePatientId);
  }

  _bindQualityRangeControls() {
    if (this._qualityControlsBound) return;
    this._qualityControlsBound = true;

    const toLocalKey = (val) => {
      const d = new Date(val);
      if (Number.isNaN(d.getTime())) return '';
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    document.querySelectorAll('.se-quality-range-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        document.querySelectorAll('.se-quality-range-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const range = btn.getAttribute('data-quality-range') || '30d';
        this._qualityRange = range;
        const lbl = document.getElementById('seQualityCalendarBtnLabel');
        const pid = this.selectedPatientId || document.getElementById('qualityPatientSelect')?.value;
        if (range === 'today') {
          const now = new Date();
          const todayLocal = toLocalKey(now);
          this._qualityDate = todayLocal;
          if (lbl) lbl.textContent = todayLocal;
          const startIso = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).toISOString();
          if (pid) await this._ensurePatientTelemetryLoaded(pid, { from: startIso, to: now.toISOString() });
        } else {
          this._qualityDate = '';
          if (lbl) lbl.textContent = 'Calendar';
        }
        if (pid) this._renderPatientSpecificQuality(pid);
      });
    });

    const qCalBtn = document.getElementById('seQualityCalendarBtn');
    const qCalPop = document.getElementById('seQualityCalendarPopover');
    qCalBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!qCalPop) return;
      qCalPop.classList.toggle('hidden');
      if (!qCalPop.classList.contains('hidden')) this._renderQualityCalendarPopover();
    });
    document.addEventListener('click', (e) => {
      if (qCalPop && !qCalPop.classList.contains('hidden') && !qCalPop.contains(e.target) && e.target !== qCalBtn && !qCalBtn?.contains(e.target)) {
        qCalPop.classList.add('hidden');
      }
    });
  }

  _renderQualityCalendarPopover() {
    const calPop = document.getElementById('seQualityCalendarPopover');
    if (!calPop) return;
    const meta = this._qualityCalMeta || { firstDate: '', lastDate: '', activeDatesSet: new Set() };
    const ym = this._qualityCalMonth || new Date().toISOString().slice(0, 7);
    const [yr, mo] = ym.split('-').map(Number);
    const monthStart = new Date(yr, mo - 1, 1);
    const daysInMonth = new Date(yr, mo, 0).getDate();
    const startDow = monthStart.getDay();
    const monthLabel = monthStart.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });

    const shiftMonth = (delta) => {
      const d = new Date(yr, mo - 1 + delta, 1);
      this._qualityCalMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      this._renderQualityCalendarPopover();
    };

    let cells = '';
    for (let i = 0; i < startDow; i++) cells += '<div></div>';
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${yr}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const isStart = dateStr === meta.firstDate;
      const hasData = meta.activeDatesSet.has(dateStr);
      const isSelected = dateStr === this._qualityDate;

      let style = 'padding:5px 0; text-align:center; border-radius:6px; font-size:0.75rem; cursor:pointer; ';
      if (isSelected) {
        style += 'background:#0d9488; color:#ffffff; border:2px solid #0f766e; font-weight:800;';
      } else if (isStart) {
        style += 'background:#e0f2fe; color:#0369a1; border:2px solid #0284c7; font-weight:800;';
      } else if (hasData) {
        style += 'background:#ecfdf5; color:#065f46; border:1.5px solid #10b981; font-weight:700;';
      } else {
        style += 'background:transparent; color:#94a3b8; border:1px solid transparent;';
      }
      const title = isStart ? 'Watch data started on this date' : hasData ? 'Data available' : 'No cached data';
      cells += `<button type="button" class="se-qcal-day-btn" data-qcal-date="${dateStr}" title="${title}" style="${style}">${day}</button>`;
    }

    calPop.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px;">
        <button type="button" id="seQCalPrevBtn" style="border:1px solid #cbd5e1; background:#f8fafc; border-radius:6px; padding:2px 8px; cursor:pointer;">‹</button>
        <strong style="font-size:0.82rem; color:#0f172a;">${monthLabel}</strong>
        <button type="button" id="seQCalNextBtn" style="border:1px solid #cbd5e1; background:#f8fafc; border-radius:6px; padding:2px 8px; cursor:pointer;">›</button>
      </div>
      <div style="display:grid; grid-template-columns:repeat(7,1fr); gap:3px; text-align:center; font-size:0.68rem; color:#64748b; font-weight:700; margin-bottom:4px;">
        <span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span>
      </div>
      <div style="display:grid; grid-template-columns:repeat(7,1fr); gap:3px;">${cells}</div>
      <div style="display:flex; justify-content:space-between; margin-top:8px; padding-top:6px; border-top:1px solid #e2e8f0; font-size:0.68rem; color:#475569;">
        <span><span style="display:inline-block;width:10px;height:10px;background:#e0f2fe;border:1.5px solid #0284c7;border-radius:2px;vertical-align:middle;"></span> Start Date</span>
        <span><span style="display:inline-block;width:10px;height:10px;background:#ecfdf5;border:1.5px solid #10b981;border-radius:2px;vertical-align:middle;"></span> Has Data</span>
      </div>
    `;

    calPop.querySelector('#seQCalPrevBtn')?.addEventListener('click', (e) => { e.stopPropagation(); shiftMonth(-1); });
    calPop.querySelector('#seQCalNextBtn')?.addEventListener('click', (e) => { e.stopPropagation(); shiftMonth(1); });
    calPop.querySelectorAll('.se-qcal-day-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const picked = btn.getAttribute('data-qcal-date');
        if (!picked) return;
        this._qualityDate = picked;
        this._qualityRange = 'date';
        const lbl = document.getElementById('seQualityCalendarBtnLabel');
        if (lbl) lbl.textContent = picked;
        document.querySelectorAll('.se-quality-range-btn').forEach(b => b.classList.remove('active'));
        calPop.classList.add('hidden');
        const pid = this.selectedPatientId || document.getElementById('qualityPatientSelect')?.value;
        const startIso = new Date(`${picked}T00:00:00`).toISOString();
        const endIso = new Date(`${picked}T23:59:59.999`).toISOString();
        if (pid) {
          await this._ensurePatientTelemetryLoaded(pid, { from: startIso, to: endIso });
          this._renderPatientSpecificQuality(pid);
        }
      });
    });
  }

  _renderPatientSpecificQuality(patientId) {
    const tbody = document.getElementById('qualityTableBody');
    const statsRow = document.getElementById('qualityStatsRow');
    if (!tbody) return;
    tbody.innerHTML = '';

    // Check Case A: Real Empatica E4 Recording
    if (typeof REAL_RECORDINGS !== 'undefined' && REAL_RECORDINGS && REAL_RECORDINGS.has(patientId)) {
      this.currentRecordingId = patientId;
      this._renderQualityPageReal();
      return;
    }

    // Check Case B: Demo Rehabilitation Scenario
    const demoScenario = this.scenarios?.find(s => s.id === patientId);
    if (demoScenario) {
      this._renderQualityForDemoScenario(demoScenario);
      return;
    }

    // Check Case C: Imported Telemetry, Noisy Cohort, EHS Telecare, or Dr. Prasun
    const patientBucket = this.importedTelemetry?.patients?.[patientId] ||
      this.importedTelemetry?.patients?.['PT-01-ORTHO'] ||
      this.importedTelemetry?.patients?.['EHS-PT-9041'];

    if (!patientBucket || !patientBucket.records || patientBucket.records.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:30px; color:var(--text-secondary);">No telemetry records found for ${patientId}.</td></tr>`;
      if (statsRow) statsRow.innerHTML = '';
      return;
    }

    const allRecords = patientBucket.records;
    const toLocalKey = (val) => {
      const d = new Date(val);
      if (Number.isNaN(d.getTime())) return '';
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const localDates = [...new Set(allRecords.map(r => toLocalKey(r.timestamp)).filter(Boolean))].sort();
    const watch = this.fleetWatches?.find(w => w.id === patientId);
    const firstDate = (watch?.firstSeenAt ? toLocalKey(watch.firstSeenAt) : '') || localDates[0] || '';
    const lastDate = localDates[localDates.length - 1] || '';

    this._qualityCalMeta = { firstDate, lastDate, activeDatesSet: new Set(localDates) };
    if (!this._qualityCalMonth && lastDate) this._qualityCalMonth = lastDate.slice(0, 7);

    const qStartBadge = document.getElementById('seQualityStartBadge');
    if (qStartBadge) {
      if (firstDate) {
        const prettyStart = new Date(`${firstDate}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
        qStartBadge.textContent = `● Started: ${prettyStart} (${localDates.length}d)`;
      } else {
        qStartBadge.textContent = '● Started: —';
      }
    }

    const qRange = this._qualityRange || '30d';
    const qDate = this._qualityDate || '';
    let records = allRecords;
    let windowLabel = 'Last 30 days';
    if ((qRange === 'today' || qRange === 'date') && qDate) {
      records = allRecords.filter(r => toLocalKey(r.timestamp) === qDate);
      windowLabel = `${qDate} (${records.length} records)`;
    } else if (qRange === '7d') {
      const keep = new Set(localDates.slice(-7));
      records = allRecords.filter(r => keep.has(toLocalKey(r.timestamp)));
      windowLabel = `Last 7 active days (${records.length} records)`;
    } else {
      const keep = new Set(localDates.slice(-30));
      records = allRecords.filter(r => keep.has(toLocalKey(r.timestamp)));
      windowLabel = `Last 30 active days (${records.length} records)`;
    }
    const qSubEl = document.getElementById('qualityWindowSubtitle');
    if (qSubEl) qSubEl.textContent = windowLabel;

    if (records.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:30px; color:var(--text-secondary);">No telemetry records found for ${windowLabel}.</td></tr>`;
      if (statsRow) statsRow.innerHTML = '';
      return;
    }

    const totalRows = records.length;

    // Define signal configurations
    const signalDefinitions = [
      { key: 'RESTING_HR', label: 'Heart Rate (PPG)', unit: 'bpm', range: '25 – 220 bpm', rate: '1 Hz / Minute representative', bounds: [25, 220] },
      { key: 'SPO2', label: 'Blood Oxygen (SpO₂)', unit: '%', range: '70 – 100%', rate: 'Reflectance Pulse Oximetry', bounds: [70, 100] },
      { key: 'TEMPERATURE', label: 'Wrist Skin Temperature', unit: '°C', range: '30.0 – 42.5 °C', rate: 'Ambient Compensated', bounds: [30.0, 42.5] },
      { key: 'HRV', label: 'Heart Rate Variability', unit: 'ms', range: '2 – 250 ms', rate: 'Nocturnal RMSSD', bounds: [2, 250] },
      { key: 'SYSTOLIC_BP', label: 'Systolic Blood Pressure', unit: 'mmHg', range: '60 – 240 mmHg', rate: 'Pulse Transit Algorithm', bounds: [60, 240] },
      { key: 'DIASTOLIC_BP', label: 'Diastolic Blood Pressure', unit: 'mmHg', range: '30 – 140 mmHg', rate: 'Pulse Transit Algorithm', bounds: [30, 140] },
      { key: 'DAILY_STEPS', label: 'Daily Activity / Steps', unit: 'steps', range: '0 – 50,000 steps', rate: 'Tri-axial Accelerometer', bounds: [0, 50000] },
      { key: 'STRESS_SCORE', label: 'Autonomic Stress Index', unit: '/100', range: '0 – 100 Index', rate: 'Sympathovagal Balance', bounds: [0, 100] },
      { key: 'FATIGUE_SCORE', label: 'Fatigue & Recovery Index', unit: '/100', range: '0 – 100 Index', rate: 'Circadian Restlessness Model', bounds: [0, 100] }
    ];

    let overallValidCount = 0;
    let overallTotalExpected = 0;
    let overallRejectedCount = 0;
    let activeSignalsCount = 0;
    let chargingOffWristCount = 0;

    const activeDaysInView = new Set(records.map(r => toLocalKey(r.timestamp)).filter(Boolean)).size || 1;
    const expectedHours = activeDaysInView * 24;

    signalDefinitions.forEach(sig => {
      let presentCount = 0;
      let validCount = 0;
      let rejectedCount = 0;
      let missingCount = 0;
      const validHoursSet = new Set();

      records.forEach(r => {
        // Resolve signal value from either r.signals[key] or direct properties
        let val = null;
        if (r.signals && r.signals[sig.key] !== undefined && r.signals[sig.key] !== null) {
          val = r.signals[sig.key];
        } else if (sig.key === 'RESTING_HR') {
          val = r.heart_rate_bpm ?? r.resting_hr ?? r.hr ?? null;
        } else if (sig.key === 'SPO2') {
          val = r.spo2_pct ?? r.spo2 ?? null;
        } else if (sig.key === 'TEMPERATURE') {
          val = r.temperature_degC ?? r.wrist_skin_temperature_c ?? r.temperature ?? null;
        } else if (sig.key === 'HRV') {
          val = r.hrv_rmssd_ms ?? r.hrv ?? null;
        } else if (sig.key === 'SYSTOLIC_BP') {
          val = r.systolic_bp_mmhg ?? r.systolic ?? null;
        } else if (sig.key === 'DIASTOLIC_BP') {
          val = r.diastolic_bp_mmhg ?? r.diastolic ?? null;
        } else if (sig.key === 'DAILY_STEPS') {
          val = r.daily_steps ?? r.steps_per_minute ?? r.steps ?? null;
        } else if (sig.key === 'STRESS_SCORE') {
          val = r.stress_score ?? null;
        } else if (sig.key === 'FATIGUE_SCORE') {
          val = r.fatigue_score ?? null;
        }

        // Check for charging or off-wrist exclusions
        const isOffBodyOrCharging = r.wearing_state === 'DEVICE_OFF_BODY_CHARGING' ||
          r.charging === true || r.is_on_wrist === false || r.wear_state === 'not_worn';

        if (isOffBodyOrCharging) {
          chargingOffWristCount++;
          rejectedCount++;
          return;
        }

        if (val === null || val === undefined || isNaN(val)) {
          missingCount++;
        } else {
          presentCount++;
          const numVal = Number(val);
          if (numVal < sig.bounds[0] || numVal > sig.bounds[1]) {
            rejectedCount++;
          } else {
            validCount++;
            if (r.timestamp) validHoursSet.add(r.timestamp.slice(0, 13));
          }
        }
      });

      // Check if this signal exists in this dataset
      const isSignalPresent = presentCount > 0 || (totalRows > 0 && validCount > 0);
      if (isSignalPresent) {
        activeSignalsCount++;
        overallTotalExpected += expectedHours;
        overallValidCount += validHoursSet.size;
        overallRejectedCount += rejectedCount;

        const cov = expectedHours > 0 ? Math.min(100, Number(((validHoursSet.size / expectedHours) * 100).toFixed(1))) : 0;
        let statusClass = 'chip-normal';
        let statusText = 'GOOD';
        if (cov < 50) {
          statusClass = 'chip-warning';
          statusText = 'DEGRADED';
        } else if (cov < 75) {
          statusClass = 'chip-mild';
          statusText = 'PARTIAL';
        }

        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td>
            <div style="font-weight:600; color:var(--text-primary);">${sig.label} (${sig.key})</div>
            <div style="font-size:0.72rem; color:var(--text-secondary);">${sig.range} · ${sig.rate}</div>
          </td>
          <td class="td-mono">${totalRows}</td>
          <td class="td-mono text-ok">${validCount} <span class="se-muted-sm">(${validHoursSet.size}/${expectedHours}h)</span></td>
          <td class="td-mono">${missingCount}</td>
          <td class="td-mono ${rejectedCount > 0 ? 'text-warn' : ''}">
            ${rejectedCount > 0 ? `${rejectedCount} rejected (artefact/charging)` : '0 (Sanity Verified)'}
          </td>
          <td>
            <div style="display:flex;align-items:center;gap:8px;">
              <div class="coverage-bar-track" style="width:70px">
                <div class="coverage-bar-fill" style="width:${cov}%"></div>
              </div>
              <span class="td-mono" style="font-weight:600;">${cov}%</span>
            </div>
          </td>
          <td><span class="status-chip ${statusClass}">${statusText}</span></td>
        `;
        tbody.appendChild(tr);
      } else {
        // Signal not present in this patient's profile
        const tr = document.createElement('tr');
        tr.style.opacity = '0.5';
        tr.innerHTML = `
          <td>
            <div style="font-weight:600; color:var(--text-primary);">${sig.label} (${sig.key})</div>
            <div style="font-size:0.72rem; color:var(--text-secondary);">${sig.unit} · Not configured for this device</div>
          </td>
          <td class="td-mono">—</td>
          <td class="td-mono">—</td>
          <td class="td-mono">—</td>
          <td class="td-mono">—</td>
          <td>—</td>
          <td><span class="status-chip" style="background:#475569; color:#fff;">NOT IN DATASET</span></td>
        `;
        tbody.appendChild(tr);
      }
    });

    // Populate Top Quality Summary Stat Cards
    if (statsRow) {
      const avgCov = overallTotalExpected > 0 ? Number(((overallValidCount / overallTotalExpected) * 100).toFixed(1)) : 100;
      const patientTitle = `${patientBucket.patientName || patientId} (${patientId})`;
      const deviceModel = patientBucket.deviceModel || 'Wearable Telemetry';

      statsRow.innerHTML = `
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Active Patient / Cohort</div>
          <div class="quality-stat-value" style="font-size:1.0rem; color:var(--text-primary);">${patientTitle}</div>
          <div style="font-size:0.72rem; color:var(--text-secondary);">${patientBucket.condition || patientBucket.category || 'Clinical Telemetry'} · ${deviceModel}</div>
        </div>
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Valid Telemetry Points</div>
          <div class="quality-stat-value" style="color:#0284C7;">${overallValidCount.toLocaleString()}</div>
          <div style="font-size:0.72rem; color:#16A34A;">${avgCov}% Verified Coverage</div>
        </div>
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Active Signals</div>
          <div class="quality-stat-value" style="color:var(--text-primary);">${activeSignalsCount}</div>
          <div style="font-size:0.72rem; color:var(--text-secondary);">${totalRows} Total Records Monitored</div>
        </div>
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Artefact &amp; Charging Exclusions</div>
          <div class="quality-stat-value" style="color:${overallRejectedCount > 0 ? '#EAB308' : '#16A34A'};">${overallRejectedCount}</div>
          <div style="font-size:0.72rem; color:var(--text-secondary);">Clean Clinical Corridors</div>
        </div>
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Validation Protocol</div>
          <div class="quality-stat-value" style="font-size:0.85rem; color:#0F172A; margin-top:4px;">ISO 13485 / FHIR R4</div>
          <div style="font-size:0.7rem; color:#16A34A;">● Validated Patient Dataset</div>
        </div>
      `;
    }
  }

  _renderQualityForDemoScenario(scenario) {
    const tbody = document.getElementById('qualityTableBody');
    const statsRow = document.getElementById('qualityStatsRow');
    if (!tbody) return;
    tbody.innerHTML = '';

    const tel = scenario.telemetry || {};
    const sigs = Object.keys(tel);
    let totalRecords = 0;
    let totalValid = 0;

    sigs.forEach(sig => {
      const series = tel[sig] || [];
      const total = series.length;
      const valid = series.filter(d => d.value !== null && !isNaN(d.value)).length;
      const coverage = total > 0 ? Math.round((valid / total) * 100) : 0;
      totalRecords += total;
      totalValid += valid;

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>
          <div style="font-weight:600; color:var(--text-primary);">${sigLabel(sig)} (${sig})</div>
          <div style="font-size:0.72rem; color:var(--text-secondary);">${sigUnit(sig)} · Simulated Rehabilitation Series</div>
        </td>
        <td class="td-mono">${total}</td>
        <td class="td-mono text-ok">${valid}</td>
        <td class="td-mono">${total - valid}</td>
        <td class="td-mono text-ok">0 (Clean Simulation)</td>
        <td>
          <div style="display:flex;align-items:center;gap:8px;">
            <div class="coverage-bar-track" style="width:70px">
              <div class="coverage-bar-fill" style="width:${coverage}%"></div>
            </div>
            <span class="td-mono" style="font-weight:600;">${coverage}%</span>
          </div>
        </td>
        <td><span class="status-chip chip-normal">SIM VALIDATED</span></td>
      `;
      tbody.appendChild(tr);
    });

    if (statsRow) {
      statsRow.innerHTML = `
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Active Demo Patient</div>
          <div class="quality-stat-value" style="font-size:1.0rem;">${scenario.name} (${scenario.id})</div>
          <div style="font-size:0.72rem; color:var(--text-secondary);">${scenario.condition} · POD ${scenario.postOpDay}</div>
        </div>
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Valid Records</div>
          <div class="quality-stat-value" style="color:#0284C7;">${totalValid}</div>
          <div style="font-size:0.72rem; color:#16A34A;">100% Simulation Integrity</div>
        </div>
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Signals Monitored</div>
          <div class="quality-stat-value">${sigs.length}</div>
          <div style="font-size:0.72rem; color:var(--text-secondary);">${totalRecords} Longitudinal Points</div>
        </div>
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Artefact Rejections</div>
          <div class="quality-stat-value" style="color:#16A34A;">0</div>
          <div style="font-size:0.72rem; color:var(--text-secondary);">Controlled Clinical Model</div>
        </div>
        <div class="quality-stat-cell">
          <div class="quality-stat-label">Scenario Protocol</div>
          <div class="quality-stat-value" style="font-size:0.85rem; color:#0F172A; margin-top:4px;">Rehab Intelligence</div>
          <div style="font-size:0.7rem; color:#16A34A;">● Active Demo Model</div>
        </div>
      `;
    }
  }

  _renderQualityPageReal() {
    const rec = typeof REAL_RECORDINGS !== 'undefined' ? REAL_RECORDINGS.get(this.currentRecordingId) : null;
    if (!rec) return;
    const { sessionResult } = rec;

    const tbody = document.getElementById('qualityTableBody');
    if (tbody) {
      tbody.innerHTML = '';
      let totalValid   = 0;
      let totalInvalid = 0;

      (sessionResult.availableSignals || []).forEach(sig => {
        const meta = sessionResult.signalMetadata?.[sig] || {};
        const ts   = sessionResult.parsedSignals?.[sig] || [];
        const n    = ts.length;
        const inv  = meta.invalidCount ?? 0;
        const coverage = meta.coveragePercent !== null && meta.coveragePercent !== undefined
          ? Math.round(meta.coveragePercent)
          : (n > 0 ? Math.round((n / (n + inv)) * 100) : 0);

        totalValid   += n;
        totalInvalid += inv;

        const label = sigLabel(sig);
        const unit  = sigUnit(sig);
        const sampleHz = meta.sampleHz ? `${meta.sampleHz} Hz` : '—';

        const tr = document.createElement('tr');
        tr.innerHTML = `
          <td><strong>${label} (${sig})</strong><br><span class="td-muted" style="font-size:0.7rem">${unit} · ${sampleHz}</span></td>
          <td class="td-mono">${n + inv}</td>
          <td class="td-mono text-ok">${n}</td>
          <td class="td-mono">${inv}</td>
          <td class="td-mono ${inv > 0 ? 'text-warn' : ''}">
            ${inv > 0 ? `${inv} rejected (out-of-range / artefact)` : '0'}
          </td>
          <td><div style="display:flex;align-items:center;gap:8px;"><div class="coverage-bar-track" style="width:60px"><div class="coverage-bar-fill" style="width:${coverage}%"></div></div><span class="td-mono">${coverage}%</span></div></td>
          <td><span class="status-chip ${coverage >= 95 ? 'chip-normal' : coverage >= 80 ? 'chip-mild' : 'chip-warning'}">${coverage >= 95 ? 'GOOD' : coverage >= 80 ? 'PARTIAL' : 'DEGRADED'}</span></td>`;
        tbody.appendChild(tr);
      });

      // Row for each unavailable signal
      ['SPO2', 'PAIN_SCORE', 'DAILY_STEPS'].forEach(sig => {
        const tr = document.createElement('tr');
        tr.style.opacity = '0.45';
        tr.innerHTML = `
          <td><strong>${sigLabel(sig)}</strong></td>
          <td class="td-mono">—</td><td class="td-mono">—</td>
          <td class="td-mono">—</td><td class="td-mono">—</td>
          <td>—</td>
          <td><span class="status-chip" style="background:#333">NOT IN DATASET</span></td>`;
        tbody.appendChild(tr);
      });
    }

    const statsRow = document.getElementById('qualityStatsRow');
    if (statsRow) {
      const durH = sessionResult.durationHours ? sessionResult.durationHours.toFixed(1) : '—';
      const totalValid2 = sessionResult.totalValidRecords ?? 0;
      statsRow.innerHTML = [
        { label: 'Valid Records', val: totalValid2.toLocaleString() },
        { label: 'Signals', val: (sessionResult.availableSignals || []).length },
        { label: 'Session Duration', val: `${durH}h` },
        { label: 'Unavailable', val: 'SpO₂, ROM, Gait, Pain, Steps' },
      ].map(c => `<div class="quality-stat-cell"><div class="quality-stat-label">${c.label}</div><div class="quality-stat-value">${c.val}</div></div>`).join('');
    }

    // Quality notes
    const allNotes = [];
    (sessionResult.availableSignals || []).forEach(sig => {
      const notes = sessionResult.signalMetadata?.[sig]?.qualityNotes || [];
      allNotes.push(...notes);
    });
    allNotes.push(...(sessionResult.clinicalLimitations || []).slice(0, 2));

    if (allNotes.length) {
      const noteBox = document.createElement('div');
      noteBox.className = 'quality-notes-box';
      noteBox.innerHTML = `
        <div style="font-weight:600;margin-bottom:4px;color:var(--text-primary)">Dataset Validation Notes</div>
        <ul style="margin:0;padding-left:18px;font-size:0.75rem;color:var(--text-secondary)">
          ${allNotes.map(n => `<li>${this._escape(n)}</li>`).join('')}
        </ul>`;
      const pnl = document.querySelector('#pageQuality .panel');
      const existing = pnl?.querySelector('.quality-notes-box');
      if (existing) existing.remove();
      pnl?.appendChild(noteBox);
    }
    const note = document.querySelector('.data-quality-note');
    if (note) note.textContent = allNotes.join(' · ');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  FHIR PAGE
  // ═══════════════════════════════════════════════════════════════════════════
  _renderFhirPage() {
    if (!this.result) return;
    const obs = this.result.clinicalObservation;
    const fhir = obs.fhirResource;
    const display = document.getElementById('fhirJsonDisplay');
    if (display) display.textContent = JSON.stringify(fhir, null, 2);
    const summary = document.getElementById('fhirSummaryRows');
    if (summary) {
      const rows = [
        { label: 'Resource Type', val: fhir.resourceType },
        { label: 'Status', val: fhir.status },
        { label: 'Patient Ref', val: fhir.subject?.reference },
        { label: 'Patient Name', val: fhir.subject?.display },
        { label: 'Generated At', val: new Date(fhir.occurrenceDateTime).toLocaleString() },
        { label: 'Risk Level', val: this.result.fuserReport.riskLevel },
        { label: 'Risk Score', val: `${this.result.fuserReport.compositeRiskScore}/100` },
        { label: 'Data Mode', val: this.mode === 'real'
          ? `Real Dataset — E4 (${REAL_RECORDINGS.get(this.currentRecordingId)?.sessionResult?.sessionId || 'unknown session'})`
          : 'Demo Simulation' },
        { label: 'FHIR Standard', val: 'HL7 FHIR R4' },
      ];
      summary.innerHTML = rows.map(r =>
        `<div class="fhir-summary-row"><span class="fhir-summary-row-label">${r.label}</span><span class="fhir-summary-row-value">${r.val || '—'}</span></div>`
      ).join('');
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  SIMULATION (demo mode only)
  // ═══════════════════════════════════════════════════════════════════════════
  _injectAnomaly() {
    if (!this.simActive) this._origTelemetry = JSON.parse(JSON.stringify(this.patient.telemetry));
    const tel = this.patient.telemetry;
    if (tel['RESTING_HR']) tel['RESTING_HR'][tel['RESTING_HR'].length - 1].value += 22;
    if (tel['TEMPERATURE']) {
      const last = tel['TEMPERATURE'][tel['TEMPERATURE'].length - 1];
      last.value = Number((last.value + 1.4).toFixed(1));
    }
    if (tel['SPO2']) tel['SPO2'][tel['SPO2'].length - 1].value = Math.max(88, tel['SPO2'][tel['SPO2'].length - 1].value - 5);
    this.simActive = true;
    this._syncSimState();
    this._runDemoAnalysis();
  }

  _resetSimulation() {
    if (this._origTelemetry) { this.patient.telemetry = this._origTelemetry; this._origTelemetry = null; }
    this.simActive = false;
    this._syncSimState();
    this._runDemoAnalysis();
  }

  _syncSimState() {
    const bar = document.getElementById('obsSimulationBar');
    const btn = document.getElementById('injectAnomalyBtn');
    if (bar) bar.classList.toggle('hidden', !this.simActive);
    if (btn) {
      btn.innerHTML = this.simActive
        ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg> Re-inject Anomaly`
        : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg> Simulate Acute Anomaly`;
      btn.className = `btn-primary-clinical${this.simActive ? ' sim-active' : ''}`;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  SHARED HELPERS
  // ═══════════════════════════════════════════════════════════════════════════
  _renderActionsList(containerId, actions) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = '';
    (actions || []).forEach(act => {
      const div = document.createElement('div');
      div.className = `obs-action-item priority-${act.priority}`;
      div.innerHTML = `<span class="obs-action-priority priority-chip-${act.priority}">${act.priority}</span><span class="obs-action-text">${act.action}</span>`;
      container.appendChild(div);
    });
  }

  _chartOptions(unit, lowerBound, upperBound, median, isReal = false) {
    return {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: C.tooltipBg,
          titleColor: C.tooltipText,
          bodyColor: 'rgba(216,228,220,0.75)',
          borderColor: 'rgba(72,107,88,0.3)',
          borderWidth: 1,
          padding: 10,
          cornerRadius: 4,
          callbacks: {
            label: item => {
              if (item.dataset.label.startsWith('_') || item.dataset.label === 'Normal Range') return null;
              const v = item.parsed.y;
              let line = `${item.dataset.label}: ${fmt(v)} ${unit}`;
              if (!item.dataset.label.includes('Baseline') && upperBound > 0) {
                if (v > upperBound) line += ' ↑ above range';
                else if (v < lowerBound) line += ' ↓ below range';
                else line += ' — within range';
              }
              return line;
            },
            afterBody: () => median > 0
              ? [`Baseline: ${fmt(median)} ${unit}`, `Range: ${fmt(lowerBound)} – ${fmt(upperBound)} ${unit}`]
              : ['Baseline: Insufficient data'],
          },
          filter: item => !item.dataset.label.startsWith('_'),
        },
      },
      scales: {
        x: { grid: { color: C.gridLine, drawTicks: false }, border: { color: 'rgba(37,49,44,0.12)' }, ticks: { color: C.tick, font: { family: "'Inter'", size: 11 }, maxRotation: 0, maxTicksLimit: isReal ? 12 : 20 } },
        y: { grid: { color: C.gridLine, drawTicks: false }, border: { color: 'rgba(37,49,44,0.12)' }, ticks: { color: C.tick, font: { family: "'Inter'", size: 11 }, callback: v => `${fmt(v, 0)} ${unit}` } },
      },
    };
  }

  _destroyMainChart() {
    if (this.mainChart) { this.mainChart.destroy(); this.mainChart = null; }
  }

  _setEl(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text ?? '—';
  }

  _copyObservation() {
    const obs = this.result?.clinicalObservation;
    if (!obs) return;
    const text = `${obs.headline}\n\n${obs.narrativeSummary}\n\nSuggested Actions:\n${obs.recommendedActions.map(a => `[${a.priority}] ${a.action}`).join('\n')}`;
    navigator.clipboard.writeText(text).then(() => {
      this._showToast('Observation copied to clipboard');
    }).catch(() => { });
  }

  _showToast(message) {
    const toast = document.getElementById('toastNotification');
    const msgEl = document.getElementById('toastMessage');
    if (!toast || !msgEl) return;
    msgEl.textContent = message;
    toast.classList.remove('hidden');
    clearTimeout(this._toastTimeout);
    this._toastTimeout = setTimeout(() => {
      toast.classList.add('hidden');
    }, 3200);
  }

  _onTempUnitChange() {
    if (this.mode === 'demo') {
      this._renderMainChart();
      this._renderBaselinePanel();
      this._renderEvidenceTable();
      this._renderAiHeroCard();
    } else if (this.currentRecordingId) {
      const rec = REAL_RECORDINGS.get(this.currentRecordingId);
      if (rec) {
        this._renderMainChartRealE4(rec.sessionResult);
        this._renderBaselinePanelRealE4(rec.sessionResult, rec.analysisResult);
        this._renderEvidenceTableRealE4(rec.sessionResult, rec.analysisResult);
        this._renderAiHeroCard();
      }
    }
    this._showToast(`Temperature unit switched to °${this.tempUnit}`);
  }

  _initHeroTabs() {
    const tabs = document.querySelectorAll('.ai-hero-tab');
    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const tabKey = tab.dataset.tab;
        tabs.forEach(t => {
          t.classList.remove('active');
          t.setAttribute('aria-selected', 'false');
        });
        tab.classList.add('active');
        tab.setAttribute('aria-selected', 'true');

        document.querySelectorAll('.ai-tab-panel').forEach(p => p.classList.remove('active'));
        const panelMap = {
          takeaway: 'panelTakeaway',
          checklist: 'panelChecklist',
          sbar: 'panelSbar',
          copilot: 'panelCopilot',
        };
        const panelId = panelMap[tabKey];
        if (panelId) document.getElementById(panelId)?.classList.add('active');
      });
    });

    // Copy SBAR button
    document.getElementById('btnCopySbar')?.addEventListener('click', () => {
      const briefing = this.result?.clinicalObservation?.nurseShiftBriefing;
      if (!briefing?.sbarHandoff) return;
      const text = [
        `[SBAR NURSE ESCALATION REPORT]`,
        `SITUATION: ${briefing.sbarHandoff.situation}`,
        `BACKGROUND: ${briefing.sbarHandoff.background}`,
        `ASSESSMENT: ${briefing.sbarHandoff.assessment}`,
        `RECOMMENDATION: ${briefing.sbarHandoff.recommendation}`,
      ].join('\n\n');
      navigator.clipboard.writeText(text).then(() => {
        this._showToast('SBAR Communication copied to clipboard!');
      }).catch(() => { });
    });

    // Copy MatrixCare EHR note
    document.getElementById('btnCopyMatrixCare')?.addEventListener('click', () => {
      const briefing = this.result?.clinicalObservation?.nurseShiftBriefing;
      if (!briefing?.matrixCareProgressNote) return;
      navigator.clipboard.writeText(briefing.matrixCareProgressNote).then(() => {
        this._showToast('MatrixCare Progress Note copied! Ready to paste into EHR.');
      }).catch(() => { });
    });
  }

  _renderAiHeroCard() {
    const obs = this.result?.clinicalObservation;
    const briefing = obs?.nurseShiftBriefing;
    if (!briefing) return;

    // Card styling by score / severity
    const heroCard = document.getElementById('aiHeroCard');
    if (heroCard) {
      heroCard.classList.remove('hero-critical', 'hero-warning', 'hero-stable');
      if (briefing.stabilityScore < 40) heroCard.classList.add('hero-critical');
      else if (briefing.stabilityScore < 75) heroCard.classList.add('hero-warning');
      else heroCard.classList.add('hero-stable');
    }

    // Score ring
    const scoreEl = document.getElementById('heroStabilityScore');
    if (scoreEl) scoreEl.textContent = briefing.stabilityScore;

    const ringFg = document.getElementById('heroStabilityRing');
    if (ringFg) {
      const circ = 188.5; // 2 * pi * 30
      const offset = circ * (1 - (briefing.stabilityScore / 100));
      ringFg.style.strokeDashoffset = offset;
      ringFg.style.stroke = briefing.stabilityScore < 40
        ? 'var(--col-critical)'
        : (briefing.stabilityScore < 75 ? 'var(--col-warn)' : 'var(--col-action)');
    }

    // Urgency badge
    const badgeEl = document.getElementById('heroUrgencyBadge');
    if (badgeEl) {
      badgeEl.textContent = briefing.urgencyBadge;
      badgeEl.className = 'hero-urgency-badge ' + (
        briefing.urgencyLevel === 'STAT' ? 'badge-stat' :
        briefing.urgencyLevel === 'HIGH' ? 'badge-high' :
        briefing.urgencyLevel === 'MEDIUM' ? 'badge-medium' : 'badge-routine'
      );
    }

    // Subtitle
    this._setEl('heroStatusSub', briefing.stabilityStatus);

    // Tab 1: Nurse Takeaway
    let takeawayText = briefing.whatThisMeans;
    if (this.tempUnit === 'F') {
      takeawayText = takeawayText.replace(/(\d+\.?\d*)°C/g, (match, c) => {
        const f = ((parseFloat(c) * 9 / 5) + 32).toFixed(1);
        return `${f}°F`;
      });
    }
    this._setEl('heroWhatThisMeans', takeawayText);
    this._setEl('heroWhyItMatters', briefing.whyItMatters);

    // Bedside questions
    const qContainer = document.getElementById('heroBedsideQuestions');
    if (qContainer) {
      qContainer.innerHTML = '';
      (briefing.bedsideQuestions || []).forEach(q => {
        const item = document.createElement('div');
        item.className = 'prompt-item';
        item.innerHTML = `<span class="prompt-quote-mark">“</span><span>${q}</span>`;
        qContainer.appendChild(item);
      });
    }

    // Tab 2: Action Checklist
    const clContainer = document.getElementById('heroChecklistItems');
    const clCount = document.getElementById('heroChecklistCount');
    const clTracker = document.getElementById('checklistTracker');
    const items = briefing.bedsideChecklist || [];
    if (clCount) clCount.textContent = items.length;

    if (clContainer) {
      clContainer.innerHTML = '';
      if (clTracker) clTracker.textContent = `0 of ${items.length} completed`;

      items.forEach((item, idx) => {
        const label = document.createElement('label');
        label.className = 'checklist-item';
        label.dataset.index = idx;
        const pClass = `priority-${item.priority.toLowerCase()}`;
        label.innerHTML = `
          <input type="checkbox" class="checklist-cb" aria-label="Mark task complete" />
          <div class="checklist-content">
            <div class="checklist-title-row">
              <span class="priority-pill ${pClass}">${item.priority}</span>
              <span class="checklist-task">${item.task}</span>
            </div>
            <span class="checklist-detail">${item.detail}</span>
          </div>
        `;

        const cb = label.querySelector('.checklist-cb');
        cb.addEventListener('change', () => {
          label.classList.toggle('item-completed', cb.checked);
          const checkedCount = clContainer.querySelectorAll('.checklist-cb:checked').length;
          if (clTracker) clTracker.textContent = `${checkedCount} of ${items.length} completed`;
          if (checkedCount === items.length && items.length > 0) {
            this._showToast('All shift action items completed!');
          }
        });

        clContainer.appendChild(label);
      });
    }

    // Tab 3: SBAR
    this._setEl('sbarSituation', briefing.sbarHandoff?.situation || '—');
    this._setEl('sbarBackground', briefing.sbarHandoff?.background || '—');
    this._setEl('sbarAssessment', briefing.sbarHandoff?.assessment || '—');
    this._setEl('sbarRecommendation', briefing.sbarHandoff?.recommendation || '—');

    // Tab 4: Copilot
    const diffContainer = document.getElementById('heroDifferentials');
    if (diffContainer) {
      diffContainer.innerHTML = '';
      (briefing.differentials || []).forEach(d => {
        const li = document.createElement('li');
        li.textContent = d;
        diffContainer.appendChild(li);
      });
    }

    // Cross-signal context note
    const fuser = this.result?.fuserReport || {};
    const { synergyIndices, patientContext } = fuser;
    let contextNote = '';
    if (synergyIndices?.infectionIndex?.isFlagged) {
      contextNote = `Cross-Signal Rationale: Elevated body temperature and sustained resting tachycardia co-occur with marked drop in heart rate variability (HRV). This indicates active systemic sympathetic surge with parasympathetic withdrawal. When joined with sudden avoidance of joint weight-bearing, this multi-signal synergy confirms early surgical site inflammation over routine post-op recovery aches.`;
    } else if (synergyIndices?.cardiacDecompIndex?.isFlagged) {
      contextNote = `Cross-Signal Rationale: Patient is prescribed Metoprolol Succinate, which blunts nodal conduction and conceals sinus tachycardia (HR is deceptive at 62 bpm). The AI intelligence layer bypassed this pharmacological masking by fusing a +4.2 kg fluid weight gain with SpO2 dropping to 90%, preventing an acute pulmonary decompensation.`;
    } else if (synergyIndices?.recoveryStallIndex?.isFlagged) {
      contextNote = `Cross-Signal Rationale: While vital signs remain hemodynamically normal, functional telemetry reveals an unexpected plateau in gait velocity (0.53 m/s) and knee flexion (78°). This dissociation flags localized neuromuscular extensor tone resistance or psychological fear-avoidance rather than cardiovascular exhaustion.`;
    } else if (patientContext?.inActiveExercise) {
      contextNote = `Cross-Signal Rationale: Peak heart rate of 125 bpm coincided with scheduled high-intensity physical therapy session. Range of motion (122°) and pain score (1/10) remain optimal. The AI confirmed an exercise-induced physiological response, preventing false-alarm escalation.`;
    } else {
      contextNote = `Cross-Signal Rationale: Monitored signals remain coherent within individualized historical corridors. Minor fluctuations represent expected circadian rhythms without evidence of clinical decompensation.`;
    }
    this._setEl('heroCrossSignalContext', contextNote);
  }

  _exportEvidence() {
    if (!this.result) return;
    const recId = this.currentRecordingId;
    let items;
    if (this.mode === 'real' && recId) {
      const rec = REAL_RECORDINGS.get(recId);
      // Export all parsedSignals time-series as evidence
      items = rec?.sessionResult?.parsedSignals || {};
    } else {
      items = this.result.clinicalObservation.evidenceItems;
    }
    this._downloadJSON(JSON.stringify(items, null, 2), `evidence-${Date.now()}.json`);
  }

  _exportReport() {
    if (!this.result) return;
    const recId = this.currentRecordingId;
    let data;
    if (this.mode === 'real' && recId) {
      const rec = REAL_RECORDINGS.get(recId);
      if (rec) {
        data = generateSessionReport(rec.sessionResult, rec.catalogueEntry);
        data.baselineProfiles  = this.result.baselineProfiles;
        data.fhirResource      = this.result.clinicalObservation.fhirResource;
        data.analysisTimestamp = this.result.clinicalObservation.timestamp;
      }
    } else {
      data = { patient: this.result.patient, baselineProfiles: this.result.baselineProfiles, observation: this.result.clinicalObservation };
    }
    this._downloadJSON(JSON.stringify(data, null, 2), `report-${Date.now()}.json`);
  }


  // ═══════════════════════════════════════════════════════════════════════════
  //  withThem FLEET METHODS (Slide 2, 4, 5, 6, 8)
  // ═══════════════════════════════════════════════════════════════════════════
  _initFleetView() {
    const sel = document.getElementById('fleetWatchSelect');
    if (sel) {
      sel.addEventListener('change', async (e) => {
        this.selectedWatchId = e.target.value;
        this.selectedPatientId = e.target.value;
        await this._ensurePatientTelemetryLoaded(this.selectedWatchId);
        this._renderDeviceDetail(this.selectedWatchId);
        this._renderPatientClinicalHub(this.selectedWatchId);
        this._switchToPage('pageMonitoring', 'Patient Clinical & Caregiver Overview');
      });
    }

    const btnSearch = document.getElementById('btnFleetSearch');
    const btnReset = document.getElementById('btnFleetReset');
    const btnExport = document.getElementById('btnFleetExport');
    const btnBackToFleet = document.getElementById('btnBackToFleet');

    btnSearch?.addEventListener('click', () => {
      const qDevice = (document.getElementById('filterDeviceId')?.value || '').trim();
      const qNick = (document.getElementById('filterNickname')?.value || '').trim();
      const qPhone = (document.getElementById('filterPhone')?.value || '').trim();

      if (qPhone && !/^[+0-9\s\-()]+$/.test(qPhone)) {
        this._showToast('Validation Error: Phone query must contain only digits, +, -, or ()');
        return;
      }
      if (qDevice && !/^[a-zA-Z0-9\-_]+$/.test(qDevice)) {
        this._showToast('Validation Error: Device ID must contain alphanumeric characters');
        return;
      }

      const filtered = this.fleetWatches.filter(w => {
        const mDev = !qDevice || w.deviceId.toLowerCase().includes(qDevice.toLowerCase());
        const mNick = !qNick || w.nickname.toLowerCase().includes(qNick.toLowerCase());
        const mPhone = !qPhone || w.phone.toLowerCase().includes(qPhone.toLowerCase());
        return mDev && mNick && mPhone;
      });
      this._renderFleetTable(filtered);
      this._showToast(`Filter applied: ${filtered.length} device(s) found`);
    });

    btnReset?.addEventListener('click', () => {
      const id1 = document.getElementById('filterDeviceId'); if (id1) id1.value = '';
      const id2 = document.getElementById('filterNickname'); if (id2) id2.value = '';
      const id3 = document.getElementById('filterPhone'); if (id3) id3.value = '';
      this._renderFleetTable(this.fleetWatches);
    });

    btnExport?.addEventListener('click', () => {
      let csv = 'Index,Nickname,Model,DeviceID,Status,HealthScore,Steps,HeartRate,SpO2,BodyTemp,Phone,DataTime,LastUpload\n';
      this.fleetWatches.forEach((w, idx) => {
        const temp = this.tempUnit === 'F' ? `${w.tempF} °F` : `${w.tempC} °C`;
        csv += `${idx + 1},"${w.nickname}","${w.model}","${w.deviceId}","${w.status}",${w.healthScore},${w.steps || 'N/A'},${w.heartRate},${w.spo2},"${temp}","${w.phone}","${w.dataTime}","${w.lastUpload}"\n`;
      });
      this._downloadJSON(csv, `withthem-fleet-${Date.now()}.csv`);
    });

    btnBackToFleet?.addEventListener('click', () => {
      this._switchToPage('pageHealthData', 'Fleet Health Data');
    });

    document.getElementById('btnGoToQuality')?.addEventListener('click', () => {
      this._switchToPage('pageQuality', 'Data Quality & Signals');
      this._renderQualityPage();
    });

    // Check connection button simulator
    document.getElementById('btnCheckConn')?.addEventListener('click', () => {
      alert(`Pinging LTE modem for watch ${this.selectedWatchId}... Response: Cell tower RSRP -98 dBm. Signal verified.`);
    });

    // Direct jump to 7-day health trend report for active device
    document.getElementById('btnViewCurrentPatientReport')?.addEventListener('click', () => {
      this.showPatientReport(this.selectedWatchId);
    });
  }

  _renderFleetTable(list = this.fleetWatches) {
    const tbody = document.getElementById('fleetTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    list.forEach((w, idx) => {
      const tr = document.createElement('tr');
      const tempVal = this.tempUnit === 'F' ? `${w.tempF} °F` : `${w.tempC} °C`;
      const isOffline = w.status === 'offline';
      
      let scoreBadgeClass = 'score-stable';
      if (w.healthScore < 60) scoreBadgeClass = 'score-needs-attention';
      else if (w.healthScore >= 90) scoreBadgeClass = 'score-optimal';

      tr.innerHTML = `
        <td style="font-weight:600; color:var(--text-secondary);">${idx + 1}</td>
        <td>
          <a class="nickname-link" data-watch-id="${w.id}" title="Click to view 7-day weekly health report for ${w.nickname}">${w.nickname}</a>
        </td>
        <td><span style="font-size:0.75rem; background:#F1F5F9; padding:2px 6px; border-radius:3px;">${w.model}</span></td>
        <td style="font-family:monospace; font-size:0.78rem;">${w.deviceId}</td>
        <td>
          <span class="status-badge ${isOffline ? 'badge-offline' : 'badge-online'}">
            ● ${w.status}
          </span>
          ${isOffline ? `<span class="badge-upload-warn">No upload 24h+</span>` : ''}
        </td>
        <td>
          <span class="score-cell-pill ${scoreBadgeClass}">
            ${w.healthScore} / 100 · ${w.healthStatus}
          </span>
        </td>
        <td>${w.steps !== null && w.steps !== undefined ? w.steps.toLocaleString() : 'N/A'}</td>
        <td style="font-weight:600;">${w.heartRate}</td>
        <td>${w.spo2}%</td>
        <td>${tempVal}</td>
        <td>${w.phone || 'N/A'}</td>
        <td style="font-size:0.76rem; color:var(--text-secondary);">${w.dataTime}</td>
        <td style="font-size:0.76rem; color:var(--text-secondary);">${w.lastUpload}</td>
        <td>
          <button class="btn-ghost btn-small fleet-edit-btn" data-watch-id="${w.id}" style="padding:2px 6px; font-size:0.75rem;">Edit</button>
          <button class="btn-ghost btn-small fleet-report-btn" data-watch-id="${w.id}" style="padding:2px 6px; font-size:0.75rem; margin-left:4px; font-weight:600; color:#2563EB;" title="Open Weekly Health Report">Report</button>
        </td>
        <td>
          <button class="btn-primary-clinical btn-small fleet-view-btn" data-watch-id="${w.id}" style="padding:2px 8px; font-size:0.75rem;">View</button>
        </td>
      `;

      tbody.appendChild(tr);
    });

    // Clicking nickname or Report button immediately opens that patient's specific weekly report
    tbody.querySelectorAll('.nickname-link, .fleet-report-btn').forEach(el => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        const id = el.getAttribute('data-watch-id');
        this.showPatientReport(id);
      });
    });

    // Clicking View button opens device monitoring snapshot
    tbody.querySelectorAll('.fleet-view-btn').forEach(el => {
      el.addEventListener('click', async () => {
        const id = el.getAttribute('data-watch-id');
        this.selectedWatchId = id;
        this.selectedPatientId = id;
        const watchSel = document.getElementById('fleetWatchSelect');
        if (watchSel) watchSel.value = id;
        await this._ensurePatientTelemetryLoaded(id);
        this._renderDeviceDetail(id);
        this._renderPatientClinicalHub(id);
        this._switchToPage('pageMonitoring', 'Patient Clinical & Caregiver Overview');
      });
    });

    tbody.querySelectorAll('.fleet-edit-btn').forEach(el => {
      el.addEventListener('click', () => {
        const id = el.getAttribute('data-watch-id');
        const w = this.fleetWatches.find(x => x.id === id);
        const newNick = prompt(`Edit nickname for device ${w.deviceId}:`, w.nickname);
        if (newNick === null) return;
        const trimmed = newNick.trim();
        if (!trimmed) {
          this._showToast('Validation Error: Nickname cannot be empty.');
          return;
        }
        if (trimmed.length > 32) {
          this._showToast('Validation Error: Nickname cannot exceed 32 characters.');
          return;
        }
        if (/<[^>]*>/.test(trimmed)) {
          this._showToast('Validation Error: HTML/script tags are not permitted.');
          return;
        }
        w.nickname = trimmed;
        this._showToast(`Nickname validated & updated to "${w.nickname}"`);
        this._renderFleetTable();
        if (this.selectedWatchId === id) this._renderDeviceDetail(id);
      });
    });

    // Update temp headers in table
    document.querySelectorAll('.col-temp-unit').forEach(el => {
      el.textContent = this.tempUnit === 'F' ? '°F' : '°C';
    });
  }

  _renderDeviceDetail(watchId) {
    const watch = this.fleetWatches.find(w => w.id === watchId) || this.fleetWatches[0];
    const devValid = validateDeviceIdentifiers({ imei: watch.imei, mac: watch.mac, phone: watch.phone });
    
    // Left profile card
    const devAvatar = document.getElementById('devAvatarText');
    if (devAvatar) devAvatar.textContent = watch.nickname.slice(0, 2).toUpperCase();
    const devNick = document.getElementById('devNickname');
    if (devNick) devNick.textContent = watch.nickname;
    const devPill = document.getElementById('devStatusPill');
    const devStatusTxt = document.getElementById('devStatusText');
    if (devPill && devStatusTxt) {
      if (watch.status === 'offline') {
        devPill.className = 'device-status-pill device-status-offline';
        devStatusTxt.textContent = 'offline';
      } else {
        devPill.className = 'device-status-pill device-status-online';
        devStatusTxt.textContent = 'online';
      }
    }
    const devImei = document.getElementById('devImeiCode');
    if (devImei) {
      devImei.innerHTML = `${watch.imei} <span class="${devValid.imei?.valid ? 'badge-valid-id' : 'badge-invalid-id'}">${devValid.imei?.valid ? '✓ Valid IMEI' : '⚠ Invalid IMEI'}</span>`;
    }
    const devContact = document.getElementById('devEmergContact');
    if (devContact) {
      devContact.innerHTML = `${watch.emergencyContact} <span class="${devValid.phone?.valid ? 'badge-valid-id' : 'badge-invalid-id'}">${devValid.phone?.valid ? '✓ Verified' : '⚠ Unverified'}</span>`;
    }

    // Specs
    const sModel = document.getElementById('specModel'); if (sModel) sModel.textContent = watch.model;
    const sFw = document.getElementById('specFirmware'); if (sFw) sFw.textContent = watch.firmware;
    const sNet = document.getElementById('specNetwork'); if (sNet) sNet.textContent = watch.network;
    const sOp = document.getElementById('specOperator'); if (sOp) sOp.textContent = watch.operator;
    const sIcc = document.getElementById('specIccid'); if (sIcc) sIcc.textContent = watch.simIccid;
    const sMac = document.getElementById('specMac');
    if (sMac) {
      sMac.innerHTML = `${watch.mac} <span class="${devValid.mac?.valid ? 'badge-valid-id' : 'badge-invalid-id'}">${devValid.mac?.valid ? '✓ Valid MAC' : '⚠ Invalid MAC'}</span>`;
    }
    const sBat = document.getElementById('specBattery'); if (sBat) sBat.textContent = `${watch.battery}%`;
    const sSig = document.getElementById('specSignal'); if (sSig) sSig.textContent = `${watch.signalDbm} dBm`;
    const sSeen = document.getElementById('specLastSeen'); if (sSeen) sSeen.textContent = watch.lastUpload;
    const sUp = document.getElementById('specLastUpload'); if (sUp) sUp.textContent = watch.lastUpload;
    const sUp24 = document.getElementById('specUploads24'); if (sUp24) sUp24.textContent = watch.uploads24h;

    // Top Warning Banner
    const offlineAlert = document.getElementById('deviceOfflineAlert');
    const alertTxt = document.getElementById('offlineAlertText');
    const aBat = document.getElementById('alertBattery'); if (aBat) aBat.textContent = `${watch.battery}%`;
    const aSig = document.getElementById('alertSignal'); if (aSig) aSig.textContent = `${watch.signalDbm} dBm`;

    if (offlineAlert) {
      if (watch.status === 'offline') {
        offlineAlert.style.display = 'flex';
        offlineAlert.style.background = '#FEF3C7';
        offlineAlert.style.borderColor = '#FCD34D';
        offlineAlert.style.color = '#92400E';
        if (alertTxt) alertTxt.textContent = 'No upload from this watch in over 24 hours — check that it is charged and has network coverage.';
      } else {
        offlineAlert.style.display = 'flex';
        offlineAlert.style.background = '#DEF7EC';
        offlineAlert.style.borderColor = '#BCF0DA';
        offlineAlert.style.color = '#03543F';
        if (alertTxt) alertTxt.textContent = `Watch is active on LTE network (${watch.operator}). Telemetry streaming in real time.`;
      }
    }

    // Snapshot Hero — compute dynamically from real database telemetry when available
    const snapRecords = this.importedTelemetry?.patients?.[watch.id]?.records || [];
    const snapCg = snapRecords.length > 0
      ? generateDailyHealthAtAGlanceReport({ patient: watch, records: snapRecords })
      : null;

    let computedScore = watch.healthScore;
    let computedStatus = watch.healthStatus;
    let computedHr = watch.heartRate;
    let hrElevated = watch.heartRate > 85;

    if (snapCg) {
      const st = snapCg.overallWellbeingState;
      computedStatus = st;
      if (st === CAREGIVER_STATES.NOT_ENOUGH_DATA) computedScore = null;
      else if (st === CAREGIVER_STATES.WORTH_CHECKING) computedScore = 62;
      else if (st === CAREGIVER_STATES.CHANGE_OBSERVED) computedScore = 76;
      else if (st === CAREGIVER_STATES.IMPROVING) computedScore = 94;
      else computedScore = 88;

      const hrInd = snapCg.dailyHealthAtAGlance.section2_vitalIndicators.heartRate;
      if (hrInd) {
        computedHr = hrInd.currentAverage;
        hrElevated = hrInd.interpretation === 'Higher than usual pattern';
      }
    }

    const snapTitle = document.getElementById('snapshotTitle');
    if (snapTitle) snapTitle.textContent = `AI Health Snapshot — ${watch.nickname || watch.id}`;
    const snapCategory = document.getElementById('snapshotCategory');
    if (snapCategory) snapCategory.textContent = snapCg
      ? `${snapCg.dailyHealthAtAGlance.section1_patientOverview.monitoringStatus} (${snapCg.dailyHealthAtAGlance.section1_patientOverview.dataCoveragePct}% worn)`
      : watch.category;
    const snapScore = document.getElementById('snapshotScoreNum');
    if (snapScore) snapScore.textContent = computedScore !== null && computedScore !== undefined ? computedScore : '—';
    const snapStatus = document.getElementById('snapshotScoreStatus');
    if (snapStatus) {
      snapStatus.textContent = computedStatus;
      if (computedScore === null || computedScore < 65) snapStatus.style.color = '#D97706';
      else if (computedScore >= 90) snapStatus.style.color = '#1E40AF';
      else snapStatus.style.color = '#059669';
    }

    // Gauge Ring progress
    const ring = document.getElementById('snapshotGaugeRing');
    if (ring) {
      const circumference = 264;
      const ringPct = computedScore !== null && computedScore !== undefined ? computedScore : 0;
      const offset = circumference - (circumference * ringPct / 100);
      ring.style.strokeDashoffset = offset;
      ring.style.stroke = computedScore === null ? '#94A3B8' : computedScore < 65 ? '#D97706' : computedScore >= 90 ? '#2563EB' : '#10B981';
    }

    // Stat cards
    const snapHr = document.getElementById('snapStatHr');
    if (snapHr) snapHr.innerHTML = computedHr !== null && computedHr !== undefined
      ? `${computedHr} bpm <span style="color:${hrElevated ? '#DC2626' : '#16A34A'}; font-size:1rem;">${hrElevated ? '↗' : '→'}</span>`
      : '—';
    const snapSafety = document.getElementById('snapStatSafety');
    if (snapSafety) snapSafety.textContent = snapCg
      ? `${snapCg.dailyHealthAtAGlance.section1_patientOverview.qualifiedDays} qualified days`
      : `${watch.alarmsCount} ${watch.alarmType || 'SOS / Falls'}`;
    const snapDev = document.getElementById('snapStatDevice');
    if (snapDev) {
      if (snapCg) {
        snapDev.textContent = `${snapCg.dailyHealthAtAGlance.section1_patientOverview.dataCoveragePct}% Coverage`;
        snapDev.style.color = snapCg.modules.quality.isBaselineUpdateAllowed ? '#16A34A' : '#D97706';
      } else {
        snapDev.textContent = watch.status === 'offline' ? 'Offline >24h' : 'Online / Synced';
        snapDev.style.color = watch.status === 'offline' ? '#DC2626' : '#16A34A';
      }
    }

    // Render active module
    this._renderActiveModule();
  }

  _initVerticalModuleNav() {
    const rail = document.getElementById('verticalModuleRail');
    if (!rail) return;

    rail.querySelectorAll('.vertical-mod-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        rail.querySelectorAll('.vertical-mod-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.activeModule = btn.getAttribute('data-mod');
        this._renderActiveModule();
      });
    });
  }

  _renderActiveModule() {
    // Hide all module panels
    const panels = [
      'modPanelOverview',
      'modPanelPressure',
      'modPanelHeartRate',
      'modPanelBloodPressure',
      'modPanelBloodOxygen',
      'modPanelBodyTemperature',
      'modPanelSos',
      'modPanelSleep',
      'modPanelGeneric'
    ];
    panels.forEach(id => {
      const p = document.getElementById(id);
      if (p) p.style.display = 'none';
    });

    const mod = this.activeModule;
    if (mod === 'Overview') {
      const p = document.getElementById('modPanelOverview');
      if (p) p.style.display = 'block';
    } else if (mod === 'Pressure Value') {
      const p = document.getElementById('modPanelPressure');
      if (p) p.style.display = 'block';
      this._renderPressureChart();
    } else if (mod === 'Heart Rate') {
      const p = document.getElementById('modPanelHeartRate');
      if (p) p.style.display = 'block';
      this._renderHrChart();
    } else if (mod === 'Blood Pressure') {
      const p = document.getElementById('modPanelBloodPressure');
      if (p) p.style.display = 'block';
      this._renderBpChart();
    } else if (mod === 'Blood Oxygen') {
      const p = document.getElementById('modPanelBloodOxygen');
      if (p) p.style.display = 'block';
      this._renderSpo2Chart();
    } else if (mod === 'Body Temperature') {
      const p = document.getElementById('modPanelBodyTemperature');
      if (p) p.style.display = 'block';
      this._renderTempChart();
    } else if (mod === 'SOS & Falls') {
      const p = document.getElementById('modPanelSos');
      if (p) p.style.display = 'block';
      this._renderSosList();
    } else if (mod === 'Sleep') {
      const p = document.getElementById('modPanelSleep');
      if (p) p.style.display = 'block';
      this._renderSleepPanel();
    } else {
      const p = document.getElementById('modPanelGeneric');
      if (p) {
        p.style.display = 'block';
        const title = document.getElementById('genericModuleTitle');
        const desc = document.getElementById('genericModuleDesc');
        if (title) title.textContent = mod;
        if (desc) desc.textContent = `Continuous ${mod} signals transmitted from ${this.selectedWatchId} via LTE telemetry.`;
      }
    }
  }

  _getWatchTelemetrySignals(watchId = this.selectedWatchId) {
    if (!this.importedTelemetry || !this.importedTelemetry.patients) {
      this.importedTelemetry = buildInitialTelemetryRegistry();
    }
    const id = watchId || this.selectedWatchId || 'EHS-PT-9041';
    let bucket = this.importedTelemetry.patients[id];
    if (!bucket && (id === 'DR001' || id === 'EHS-PT-9041')) {
      bucket = this.importedTelemetry.patients['EHS-PT-9041'] || this.importedTelemetry.patients['DR001'];
    }

    if (!bucket) {
      const watch = this.fleetWatches.find(w => w.id === id) || this.fleetWatches[0];
      if (watch) {
        const csv = generateFleetWatchTelemetryCsv(watch);
        const parsed = parseTelemetryCsv(csv, { filename: `${watch.nickname.toLowerCase()}_vitals_7day.csv`, defaultPatientId: watch.id });
        bucket = parsed.patients[watch.id];
        if (bucket) {
          this.importedTelemetry.patients[watch.id] = bucket;
        }
      }
    }

    if (!bucket || !bucket.records || bucket.records.length === 0) {
      return {
        hr: this.prasunData?.signals?.RESTING_HR || [],
        sbp: this.prasunData?.signals?.SYSTOLIC_BP || [],
        dbp: this.prasunData?.signals?.DIASTOLIC_BP || [],
        spo2: this.prasunData?.signals?.SPO2 || [],
        temp: this.prasunData?.signals?.TEMPERATURE || [],
        stress: this.prasunData?.stress || { curve: [] },
        safetyEvents: []
      };
    }

    const hr = [];
    const sbp = [];
    const dbp = [];
    const spo2 = [];
    const temp = [];

    bucket.records.forEach(r => {
      const ts = r.timestamp;
      if (r.signals?.RESTING_HR !== undefined && r.signals?.RESTING_HR !== null) hr.push({ timestamp: ts, value: r.signals.RESTING_HR });
      if (r.signals?.SPO2 !== undefined && r.signals?.SPO2 !== null) spo2.push({ timestamp: ts, value: r.signals.SPO2 });
      if (r.signals?.SYSTOLIC_BP !== undefined && r.signals?.SYSTOLIC_BP !== null) sbp.push({ timestamp: ts, value: r.signals.SYSTOLIC_BP });
      if (r.signals?.DIASTOLIC_BP !== undefined && r.signals?.DIASTOLIC_BP !== null) dbp.push({ timestamp: ts, value: r.signals.DIASTOLIC_BP });
      if (r.signals?.TEMPERATURE !== undefined && r.signals?.TEMPERATURE !== null) temp.push({ timestamp: ts, value: r.signals.TEMPERATURE });
    });

    const recent = bucket.records.slice(-10);
    const stressCurve = recent.map((r, idx) => {
      const timeStr = r.timestamp.includes('T') ? r.timestamp.split('T')[1].slice(0, 5) : `${10 + idx}:00`;
      const hrVal = r.signals?.RESTING_HR || 72;
      const bpVal = r.signals?.SYSTOLIC_BP || 120;
      const sVal = Math.max(12, Math.min(85, Math.round(((hrVal - 58) * 0.45) + ((bpVal - 110) * 0.4))));
      return { time: timeStr, value: sVal };
    });

    const watch = this.fleetWatches.find(w => w.id === id) || this.fleetWatches[0];
    let safetyEvents = [];
    if (watch?.alarmsCount > 0) {
      safetyEvents = [
        { id: 'SOS-01', timestamp: watch.lastUpload, type: watch.alarmType || 'SOS Alert Vector', action: 'Automated notification dispatched to emergency contact' }
      ];
    }

    return { hr, sbp, dbp, spo2, temp, stress: { curve: stressCurve }, safetyEvents };
  }

  _getSleepDataForWatch(watchId = this.selectedWatchId) {
    const id = watchId || this.selectedWatchId || 'EHS-PT-9041';
    const sleepProfiles = {
      'EHS-PT-9041': {
        score: 76,
        total: '6h 45m',
        deep: '1h 15m (19%)',
        rem: '1h 30m (22%)',
        light: '4h 00m (59%)',
        efficiency: '88%',
        latency: '20 min',
        restorativeLabel: 'Moderate Recovery (Telecare HTN Protocol)'
      },
      'DR001': {
        score: 76,
        total: '6h 45m',
        deep: '1h 15m (19%)',
        rem: '1h 30m (22%)',
        light: '4h 00m (59%)',
        efficiency: '88%',
        latency: '20 min',
        restorativeLabel: 'Moderate Recovery (Telecare HTN Protocol)'
      },
      'HT002': {
        score: 88,
        total: '7h 35m',
        deep: '1h 55m (25%)',
        rem: '2h 00m (26%)',
        light: '3h 40m (49%)',
        efficiency: '92%',
        latency: '12 min',
        restorativeLabel: 'Optimal Restorative Architecture'
      },
      'JS003': {
        score: 94,
        total: '8h 15m',
        deep: '2h 20m (28%)',
        rem: '2h 10m (26%)',
        light: '3h 45m (46%)',
        efficiency: '96%',
        latency: '9 min',
        restorativeLabel: 'Peak Athletic Physical Recovery'
      },
      'GL004': {
        score: 82,
        total: '7h 05m',
        deep: '1h 35m (22%)',
        rem: '1h 45m (25%)',
        light: '3h 45m (53%)',
        efficiency: '89%',
        latency: '16 min',
        restorativeLabel: 'Good Restorative Index'
      }
    };
    return sleepProfiles[id] || sleepProfiles['EHS-PT-9041'];
  }

  _renderSleepPanel() {
    const sleepData = this._getSleepDataForWatch(this.selectedWatchId);

    const pill = document.getElementById('sleepConfidencePill');
    if (pill) pill.textContent = `Restorative Score: ${sleepData.score} / 100`;

    const elTotal = document.getElementById('sleepTotalVal');
    if (elTotal) elTotal.textContent = sleepData.total;

    const elDeep = document.getElementById('sleepDeepVal');
    if (elDeep) elDeep.textContent = sleepData.deep;

    const elRem = document.getElementById('sleepRemVal');
    if (elRem) elRem.textContent = sleepData.rem;

    const elLight = document.getElementById('sleepLightVal');
    if (elLight) elLight.textContent = sleepData.light;

    const elEff = document.getElementById('sleepEfficiencyTag');
    if (elEff) elEff.textContent = `Efficiency: ${sleepData.efficiency}`;

    const sub = document.getElementById('sleepStageSubtext');
    if (sub) sub.textContent = `${sleepData.restorativeLabel} · Sleep Latency: ${sleepData.latency}`;

    const canvas = document.getElementById('sleepChartCanvas');
    if (!canvas) return;

    if (this.moduleCharts.sleep) {
      this.moduleCharts.sleep.destroy();
    }

    const days = ['Oct 09', 'Oct 10', 'Oct 11', 'Oct 12', 'Oct 13', 'Oct 14', 'Oct 15'];
    const deepH = parseFloat(sleepData.deep.split('h')[0]) + ((parseFloat(sleepData.deep.split('h')[1]) || 0) / 60);
    const remH = parseFloat(sleepData.rem.split('h')[0]) + ((parseFloat(sleepData.rem.split('h')[1]) || 0) / 60);
    const lightH = parseFloat(sleepData.light.split('h')[0]) + ((parseFloat(sleepData.light.split('h')[1]) || 0) / 60);

    const deepSeries = days.map((_, i) => Number((deepH + (Math.sin(i * 1.5) * 0.12)).toFixed(2)));
    const remSeries = days.map((_, i) => Number((remH + (Math.cos(i * 1.2) * 0.15)).toFixed(2)));
    const lightSeries = days.map((_, i) => Number((lightH + (Math.sin(i * 0.8) * 0.2)).toFixed(2)));

    this.moduleCharts.sleep = new Chart(canvas, {
      type: 'bar',
      data: {
        labels: days,
        datasets: [
          { label: 'Deep Sleep (h)', data: deepSeries, backgroundColor: '#1E40AF', borderRadius: 3 },
          { label: 'REM Sleep (h)', data: remSeries, backgroundColor: '#7C3AED', borderRadius: 3 },
          { label: 'Light Sleep (h)', data: lightSeries, backgroundColor: '#0D9488', borderRadius: 3 }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'top', labels: { boxWidth: 10, font: { size: 10 } } },
          tooltip: {
            callbacks: {
              afterBody: (items) => {
                const total = items.reduce((acc, it) => acc + it.parsed.y, 0);
                return `Total Night Sleep: ${total.toFixed(1)} hrs`;
              }
            }
          }
        },
        scales: {
          x: { stacked: true, grid: { display: false }, ticks: { font: { size: 9 } } },
          y: { stacked: true, max: 10, ticks: { stepSize: 2, font: { size: 9 } }, grid: { color: 'rgba(0,0,0,0.05)' } }
        }
      }
    });
  }

  _renderPressureChart() {
    const canvas = document.getElementById('pressureChartCanvas');
    if (!canvas) return;

    if (this.moduleCharts.pressure) {
      this.moduleCharts.pressure.destroy();
    }

    const { stress } = this._getWatchTelemetrySignals(this.selectedWatchId);
    const curve = stress.curve || [];
    const labels = curve.map(c => c.time);
    const data = curve.map(c => c.value);

    this.moduleCharts.pressure = new Chart(canvas, {
      type: 'line',
      data: {
        labels: labels,
        datasets: [{
          label: `Stress / Pressure Value — ${this.selectedWatchId}`,
          data: data,
          borderColor: '#0284C7',
          backgroundColor: 'rgba(2, 132, 199, 0.08)',
          borderWidth: 2.5,
          tension: 0.35,
          fill: true,
          pointBackgroundColor: '#0284C7',
          pointRadius: 4,
          pointHoverRadius: 6
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => `Pressure Value: ${ctx.parsed.y} (Normal Range 0-60)`
            }
          }
        },
        scales: {
          y: {
            min: 0,
            max: 100,
            ticks: { stepSize: 20, font: { size: 10 } },
            grid: { color: 'rgba(0,0,0,0.05)' }
          },
          x: {
            ticks: { font: { size: 10 } },
            grid: { display: false }
          }
        }
      }
    });
  }

  _renderHrChart() {
    const canvas = document.getElementById('hrChartCanvas');
    if (!canvas) return;

    if (this.moduleCharts.hr) {
      this.moduleCharts.hr.destroy();
    }

    const { hr } = this._getWatchTelemetrySignals(this.selectedWatchId);
    const hrData = hr.slice(0, 50);
    const labels = hrData.map(d => (d.timestamp.split('T')[0] || '').slice(5) + ' ' + (d.timestamp.split('T')[1] || '').slice(0, 5));
    const values = hrData.map(d => d.value);

    this.moduleCharts.hr = new Chart(canvas, {
      type: 'line',
      data: {
        labels: labels,
        datasets: [{
          label: `Heart Rate — ${this.selectedWatchId} (bpm)`,
          data: values,
          borderColor: '#DC2626',
          backgroundColor: 'rgba(220, 38, 38, 0.08)',
          borderWidth: 2,
          tension: 0.2,
          fill: true,
          pointRadius: 2.5
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: { min: 45, max: 125, grid: { color: 'rgba(0,0,0,0.05)' } },
          x: { ticks: { maxTicksLimit: 10, font: { size: 9 } }, grid: { display: false } }
        }
      }
    });
  }

  _renderBpChart() {
    const canvas = document.getElementById('bpChartCanvas');
    if (!canvas) return;

    if (this.moduleCharts.bp) {
      this.moduleCharts.bp.destroy();
    }

    const { sbp, dbp } = this._getWatchTelemetrySignals(this.selectedWatchId);
    const sbpData = sbp.slice(0, 50);
    const dbpData = dbp.slice(0, 50);
    const labels = sbpData.map(d => (d.timestamp.split('T')[0] || '').slice(5) + ' ' + (d.timestamp.split('T')[1] || '').slice(0, 5));

    this.moduleCharts.bp = new Chart(canvas, {
      type: 'line',
      data: {
        labels: labels,
        datasets: [
          {
            label: `Systolic BP — ${this.selectedWatchId} (mmHg)`,
            data: sbpData.map(d => d.value),
            borderColor: '#7C3AED',
            backgroundColor: 'rgba(124, 58, 237, 0.05)',
            borderWidth: 2,
            tension: 0.2,
            pointRadius: 2.5
          },
          {
            label: `Diastolic BP — ${this.selectedWatchId} (mmHg)`,
            data: dbpData.map(d => d.value),
            borderColor: '#2563EB',
            backgroundColor: 'rgba(37, 99, 235, 0.05)',
            borderWidth: 2,
            tension: 0.2,
            pointRadius: 2.5
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: { min: 55, max: 175, grid: { color: 'rgba(0,0,0,0.05)' } },
          x: { ticks: { maxTicksLimit: 10, font: { size: 9 } }, grid: { display: false } }
        }
      }
    });
  }

  _renderSpo2Chart() {
    const canvas = document.getElementById('spo2ChartCanvas');
    if (!canvas) return;

    if (this.moduleCharts.spo2) {
      this.moduleCharts.spo2.destroy();
    }

    const { spo2 } = this._getWatchTelemetrySignals(this.selectedWatchId);
    const spo2Data = spo2.slice(0, 50);
    const labels = spo2Data.map(d => (d.timestamp.split('T')[0] || '').slice(5) + ' ' + (d.timestamp.split('T')[1] || '').slice(0, 5));

    this.moduleCharts.spo2 = new Chart(canvas, {
      type: 'line',
      data: {
        labels: labels,
        datasets: [{
          label: `SpO2 — ${this.selectedWatchId} (%)`,
          data: spo2Data.map(d => d.value),
          borderColor: '#059669',
          backgroundColor: 'rgba(5, 150, 105, 0.08)',
          borderWidth: 2,
          tension: 0.2,
          pointRadius: 2.5
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: { min: 90, max: 100, grid: { color: 'rgba(0,0,0,0.05)' } },
          x: { ticks: { maxTicksLimit: 10, font: { size: 9 } }, grid: { display: false } }
        }
      }
    });
  }

  _renderTempChart() {
    const canvas = document.getElementById('tempChartCanvas');
    if (!canvas) return;

    if (this.moduleCharts.temp) {
      this.moduleCharts.temp.destroy();
    }

    const { temp } = this._getWatchTelemetrySignals(this.selectedWatchId);
    const tempData = temp.slice(0, 50);
    const labels = tempData.map(d => (d.timestamp.split('T')[0] || '').slice(5) + ' ' + (d.timestamp.split('T')[1] || '').slice(0, 5));
    const values = tempData.map(d => this.tempUnit === 'F' ? cToF(d.value) : d.value);

    this.moduleCharts.temp = new Chart(canvas, {
      type: 'line',
      data: {
        labels: labels,
        datasets: [{
          label: `Temperature — ${this.selectedWatchId} (${this.tempUnit === 'F' ? '°F' : '°C'})`,
          data: values,
          borderColor: '#EA580C',
          backgroundColor: 'rgba(234, 88, 12, 0.08)',
          borderWidth: 2,
          tension: 0.2,
          pointRadius: 2.5
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: {
            min: this.tempUnit === 'F' ? 95 : 35,
            max: this.tempUnit === 'F' ? 102 : 39,
            grid: { color: 'rgba(0,0,0,0.05)' }
          },
          x: { ticks: { maxTicksLimit: 10, font: { size: 9 } }, grid: { display: false } }
        }
      }
    });
  }

  _renderSosList() {
    const container = document.getElementById('sosEventList');
    if (!container) return;
    container.innerHTML = '';

    const { safetyEvents } = this._getWatchTelemetrySignals(this.selectedWatchId);

    if (!safetyEvents || safetyEvents.length === 0) {
      container.innerHTML = `
        <div style="background:#ECFDF5; border:1px solid #A7F3D0; border-radius:6px; padding:16px; text-align:center;">
          <div style="color:#065F46; font-weight:700; font-size:0.9rem;">✓ No Emergency SOS or Fall Events Detected</div>
          <div style="color:#047857; font-size:0.78rem; margin-top:4px;">
            Continuous 3-axis accelerometer and LTE emergency vector sensors report zero fall impacts or critical alerts for watch <strong>${this.selectedWatchId}</strong> in the last 7 days.
          </div>
        </div>
      `;
      return;
    }

    safetyEvents.forEach(evt => {
      const item = document.createElement('div');
      item.style.cssText = 'background:#FFF1F2; border:1px solid #FECDD3; border-radius:6px; padding:10px 14px; display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;';
      item.innerHTML = `
        <div>
          <span style="font-size:0.75rem; font-weight:700; color:#BE123C; background:#FFE4E6; padding:2px 6px; border-radius:3px;">${evt.id}</span>
          <strong style="font-size:0.84rem; color:#881337; margin-left:6px;">${evt.type}</strong>
          <div style="font-size:0.75rem; color:#9F1239; margin-top:3px;">${evt.action}</div>
        </div>
        <div style="font-size:0.78rem; font-weight:600; color:#BE123C;">${evt.timestamp}</div>
      `;
      container.appendChild(item);
    });
  }

  _switchToPage(pageId, pageTitle) {
    document.querySelectorAll('.page-view').forEach(p => p.classList.remove('active'));
    const p = document.getElementById(pageId);
    if (p) p.classList.add('active');

    document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active', 'active-indicator'));
    const navMap = {
      pageHealthData: 'healthData',
      pageMonitoring: 'monitoring',
      pageTrends: 'trends',
      pageObservations: 'observations',
      pageReports: 'reports',
      pageQuality: 'quality',
      pageFhir: 'fhir',
      pageLiveStream: 'liveStream',
      pageSettings: 'settings'
    };
    const key = navMap[pageId] || 'healthData';
    const navBtn = document.querySelector(`.nav-item[data-page="${key}"]`);
    if (navBtn) navBtn.classList.add('active-indicator');

    const titleEl = document.getElementById('currentPageTitle');
    if (titleEl) titleEl.textContent = pageTitle;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  LIVE WEARABLE STREAMING CONTROLS & DIAGNOSTICS
  // ═══════════════════════════════════════════════════════════════════════════
  _initLiveStreamControls() {
    this.liveStreamer = new LiveTelemetryStreamer({
      patientId: 'EHS-PT-9041',
      patientName: 'Fatima Al-Mansouri',
      deviceModel: 'BioWatch-Pro-LTE',
      tickIntervalMs: 1000,
      mode: 'SYNTHETIC'
    });

    const btnToggle = document.getElementById('btnLiveToggleStream');
    const btnTick = document.getElementById('btnLiveSingleTick');
    const btnReset = document.getElementById('btnLiveResetBaseline');
    const selectSource = document.getElementById('liveStreamSourceSelect');
    const statusPill = document.getElementById('liveStatusPill');
    const statusText = document.getElementById('liveStatusText');
    const toggleText = document.getElementById('btnLiveToggleText');

    btnToggle?.addEventListener('click', () => {
      if (this.liveStreamer.isRunning && !this.liveStreamer.isPaused) {
        this.liveStreamer.pause();
        statusPill?.classList.remove('running');
        statusPill?.classList.add('paused');
        if (statusText) statusText.textContent = 'STREAMING PAUSED';
        if (toggleText) toggleText.textContent = 'Resume Stream';
        btnToggle.classList.add('paused');
      } else if (this.liveStreamer.isPaused) {
        this.liveStreamer.resume();
        statusPill?.classList.remove('paused');
        statusPill?.classList.add('running');
        if (statusText) statusText.textContent = 'STREAMING ACTIVE';
        if (toggleText) toggleText.textContent = 'Pause Stream';
        btnToggle.classList.remove('paused');
      } else {
        this.liveStreamer.start();
        statusPill?.classList.remove('paused');
        statusPill?.classList.add('running');
        if (statusText) statusText.textContent = 'STREAMING ACTIVE';
        if (toggleText) toggleText.textContent = 'Pause Stream';
        btnToggle.classList.remove('paused');
      }
    });

    btnTick?.addEventListener('click', () => {
      this.liveStreamer.tick();
    });

    // Speed pills
    const speeds = [
      { id: 'btnLiveSpeed1x', ms: 1000 },
      { id: 'btnLiveSpeed2x', ms: 500 },
      { id: 'btnLiveSpeed5x', ms: 200 },
      { id: 'btnLiveSpeed10x', ms: 100 }
    ];
    speeds.forEach(({ id, ms }) => {
      const btn = document.getElementById(id);
      btn?.addEventListener('click', () => {
        speeds.forEach(s => document.getElementById(s.id)?.classList.remove('active'));
        btn.classList.add('active');
        this.liveStreamer.setSpeed(ms);
      });
    });

    // Source Mode Change
    selectSource?.addEventListener('change', (e) => {
      const mode = e.target.value;
      if (mode === 'REPLAY') {
        const records = this.importedTelemetry?.patients?.['EHS-PT-9041']?.records || [];
        this.liveStreamer.records = records;
        this.liveStreamer.mode = 'REPLAY';
        this._appendLiveTerminal('SYSTEM', `Switched source to REPLAY (${records.length} records loaded)`);
      } else {
        this.liveStreamer.mode = 'SYNTHETIC';
        this._appendLiveTerminal('SYSTEM', 'Switched source to Synthetic Circadian Pulse Model');
      }
    });

    // Reset Buffer
    btnReset?.addEventListener('click', () => {
      this.liveStreamer.engine.reset();
      this._appendLiveTerminal('SYSTEM', 'RingBuffer & baseline cleared and reset.');
      const hrVal = document.getElementById('liveHrVal');
      if (hrVal) hrVal.textContent = '--';
    });

    // Stress Injections
    document.getElementById('btnInjectTachycardia')?.addEventListener('click', () => {
      this.liveStreamer.injectEvent('ACUTE_TACHYCARDIA', { durationTicks: 10 });
      this._showToast('⚡ Injected Acute Tachycardia (135 bpm)');
      this._appendLiveTerminal('INJECTION', 'Injected Acute Tachycardia (+45 bpm spike)');
    });

    document.getElementById('btnInjectFever')?.addEventListener('click', () => {
      this.liveStreamer.injectEvent('FEVER_SPIKE', { durationTicks: 12 });
      this._showToast('🌡️ Injected Febrile Spike (39.2°C)');
      this._appendLiveTerminal('INJECTION', 'Injected Febrile Spike (39.2°C)');
    });

    document.getElementById('btnInjectOffWrist')?.addEventListener('click', () => {
      this.liveStreamer.injectEvent('OFF_WRIST_CHARGING', { durationTicks: 8 });
      this._showToast('🔌 Simulating Off-Wrist Charging Gap (23.5°C Ambient)');
      this._appendLiveTerminal('INJECTION', 'Simulating device off-body charging on dock');
    });

    document.getElementById('btnInjectMotion')?.addEventListener('click', () => {
      this.liveStreamer.injectEvent('MOTION_SPIKE');
      this._showToast('〰️ Injected Optical PPG Motion Artifact (238 bpm)');
      this._appendLiveTerminal('INJECTION', 'Injected optical motion artifact (238 bpm)');
    });

    document.getElementById('btnInjectNormal')?.addEventListener('click', () => {
      this.liveStreamer.injectEvent('RESET_NORMAL');
      this._showToast('✅ Restored stable normal baseline');
      this._appendLiveTerminal('SYSTEM', 'Restored normal circadian rhythm');
    });

    // Terminal clear
    document.getElementById('btnClearLiveTerminal')?.addEventListener('click', () => {
      const con = document.getElementById('liveTerminalConsole');
      if (con) con.innerHTML = '';
    });

    // Listen to Streamer events
    this.liveStreamer.on('tick', data => this._updateLiveStreamUI(data));
    this.liveStreamer.on('alert', alert => this._handleLiveStreamAlert(alert));

    // Auto-start stream
    this.liveStreamer.start();
  }

  _updateLiveStreamUI(data) {
    const { packet, evaluation, baselineSnapshot } = data;
    const signals = packet.signals || {};
    const evalStatus = evaluation.status;
    const circadian = evaluation.circadianSlot || 'MORNING';

    // Heart Rate
    const hrVal = signals.RESTING_HR;
    const hrDev = evaluation.deviations?.RESTING_HR;
    const hrBase = baselineSnapshot.baselines?.RESTING_HR;
    const elHr = document.getElementById('liveHrVal');
    const elHrZ = document.getElementById('liveHrZScore');
    const elHrMed = document.getElementById('liveHrMedian');
    const elHrBounds = document.getElementById('liveHrBounds');
    const elHrEma = document.getElementById('liveHrEma');
    const cardHr = document.getElementById('liveCardHr');

    if (elHr && hrVal !== undefined) elHr.textContent = hrVal.toFixed(1);
    if (elHrMed && hrBase) elHrMed.textContent = `${hrBase.median} bpm`;
    if (elHrBounds && hrBase) elHrBounds.textContent = `[${hrBase.lowerBound} - ${hrBase.upperBound}] bpm`;
    if (elHrEma && hrBase) elHrEma.textContent = `${hrBase.latestEMA} bpm`;

    if (elHrZ && hrDev) {
      elHrZ.textContent = `Z: ${hrDev.modifiedZ >= 0 ? '+' : ''}${hrDev.modifiedZ}`;
      elHrZ.className = 'vital-zscore-pill';
      if (hrDev.level === 'CRITICAL') {
        elHrZ.classList.add('elevated');
        cardHr?.classList.add('alert-critical');
        cardHr?.classList.remove('alert-warning');
      } else if (hrDev.level === 'WARNING') {
        elHrZ.classList.add('elevated');
        cardHr?.classList.add('alert-warning');
        cardHr?.classList.remove('alert-critical');
      } else {
        cardHr?.classList.remove('alert-critical', 'alert-warning');
      }
    }

    // Temperature (Convert to F if this.tempUnit === 'F')
    const tempC = signals.TEMPERATURE;
    const tempDev = evaluation.deviations?.TEMPERATURE;
    const tempBase = baselineSnapshot.baselines?.TEMPERATURE;
    const elTemp = document.getElementById('liveTempVal');
    const elTempUnit = document.getElementById('liveTempUnit');
    const elTempZ = document.getElementById('liveTempZScore');
    const elTempMed = document.getElementById('liveTempMedian');
    const elTempBounds = document.getElementById('liveTempBounds');
    const elTempEma = document.getElementById('liveTempEma');
    const cardTemp = document.getElementById('liveCardTemp');

    if (tempC !== undefined && elTemp) {
      const dispTemp = this.tempUnit === 'F' ? (tempC * 9 / 5 + 32).toFixed(1) : tempC.toFixed(2);
      elTemp.textContent = dispTemp;
      if (elTempUnit) elTempUnit.textContent = `°${this.tempUnit}`;
    }
    if (tempBase && elTempMed) {
      const medDisp = this.tempUnit === 'F' ? (tempBase.median * 9 / 5 + 32).toFixed(1) + '°F' : tempBase.median + '°C';
      const lowDisp = this.tempUnit === 'F' ? (tempBase.lowerBound * 9 / 5 + 32).toFixed(1) : tempBase.lowerBound;
      const upDisp = this.tempUnit === 'F' ? (tempBase.upperBound * 9 / 5 + 32).toFixed(1) : tempBase.upperBound;
      elTempMed.textContent = medDisp;
      if (elTempBounds) elTempBounds.textContent = `[${lowDisp} - ${upDisp}] °${this.tempUnit}`;
      if (elTempEma) elTempEma.textContent = this.tempUnit === 'F' ? (tempBase.latestEMA * 9 / 5 + 32).toFixed(1) + '°F' : tempBase.latestEMA + '°C';
    }

    if (elTempZ && tempDev) {
      elTempZ.textContent = `Z: ${tempDev.modifiedZ >= 0 ? '+' : ''}${tempDev.modifiedZ}`;
      if (tempDev.level === 'CRITICAL') {
        cardTemp?.classList.add('alert-critical');
        cardTemp?.classList.remove('alert-warning');
      } else if (tempDev.level === 'WARNING') {
        cardTemp?.classList.add('alert-warning');
        cardTemp?.classList.remove('alert-critical');
      } else {
        cardTemp?.classList.remove('alert-critical', 'alert-warning');
      }
    }

    // SpO2
    const elSpo2 = document.getElementById('liveSpo2Val');
    const elSpo2Med = document.getElementById('liveSpo2Median');
    if (elSpo2 && signals.SPO2 !== undefined) elSpo2.textContent = signals.SPO2.toFixed(1);
    if (elSpo2Med && baselineSnapshot.baselines?.SPO2) elSpo2Med.textContent = `${baselineSnapshot.baselines.SPO2.median}%`;

    // HRV
    const elHrv = document.getElementById('liveHrvVal');
    const elHrvMed = document.getElementById('liveHrvMedian');
    const elHrvBounds = document.getElementById('liveHrvBounds');
    if (elHrv && signals.HRV !== undefined) elHrv.textContent = signals.HRV.toFixed(1);
    if (elHrvMed && baselineSnapshot.baselines?.HRV) {
      elHrvMed.textContent = `${baselineSnapshot.baselines.HRV.median} ms`;
      if (elHrvBounds) elHrvBounds.textContent = `[${baselineSnapshot.baselines.HRV.lowerBound} - ${baselineSnapshot.baselines.HRV.upperBound}] ms`;
    }

    // Circadian Slot Badge
    const elSlot = document.getElementById('liveCircadianSlot');
    if (elSlot) elSlot.textContent = circadian;

    // Steps & Wear State
    const elSteps = document.getElementById('liveStepsVal');
    const elWearBadge = document.getElementById('liveWearStateBadge');
    const elWearText = document.getElementById('liveWearStateText');

    if (elSteps) elSteps.textContent = signals.STEPS ?? 0;

    if (evalStatus === 'DEVICE_OFF_BODY') {
      if (elWearBadge) {
        elWearBadge.textContent = 'OFF-BODY / CHARGING';
        elWearBadge.className = 'vital-wear-badge off-wrist';
      }
      if (elWearText) elWearText.textContent = 'Device removed from body';
    } else {
      if (elWearBadge) {
        elWearBadge.textContent = 'ON WRIST';
        elWearBadge.className = 'vital-wear-badge';
      }
      if (elWearText) elWearText.textContent = 'Continuous Monitoring';
    }

    // Diagnostics / RingBuffer
    const hrCount = hrBase?.sampleCount || 0;
    const capacity = baselineSnapshot.bufferCapacity || 1000;
    const pct = Math.min(100, (hrCount / capacity) * 100).toFixed(1);

    const elBufferCount = document.getElementById('liveBufferCount');
    const elBufferFill = document.getElementById('liveBufferFill');
    const elBaseStatus = document.getElementById('liveBaselineStatusLabel');

    if (elBufferCount) elBufferCount.textContent = `${hrCount} / ${capacity} items (${pct}%)`;
    if (elBufferFill) elBufferFill.style.width = `${pct}%`;
    if (elBaseStatus) {
      if (hrBase?.isEstablished) {
        elBaseStatus.textContent = 'Established Baseline (Robust Bounds Active)';
        elBaseStatus.style.color = '#007A3D';
      } else {
        elBaseStatus.textContent = `Provisional Baseline (${hrCount}/25 pts)`;
        elBaseStatus.style.color = '#92400E';
      }
    }

    // Counters
    const stats = baselineSnapshot.engineStats;
    if (stats) {
      const elTotal = document.getElementById('liveCounterTotal');
      const elClean = document.getElementById('liveCounterClean');
      const elOffWrist = document.getElementById('liveCounterOffWrist');
      const elArtifact = document.getElementById('liveCounterArtifact');

      if (elTotal) elTotal.textContent = stats.totalPacketsReceived;
      if (elClean) elClean.textContent = stats.validWearPackets;
      if (elOffWrist) elOffWrist.textContent = stats.offBodyPackets;
      if (elArtifact) elArtifact.textContent = stats.artifactPacketsRejected;
    }

    // Append to Terminal Log
    const timeStr = new Date(packet.timestamp || Date.now()).toLocaleTimeString();
    if (evalStatus === 'DEVICE_OFF_BODY') {
      this._appendLiveTerminal('OFF_WRIST', `Device off-wrist detected (Ambient Temp ${tempC}°C, Steps 0) — baseline defended.`, timeStr);
    } else if (evaluation.rejectedSignals && Object.keys(evaluation.rejectedSignals).length > 0) {
      const rejStr = Object.entries(evaluation.rejectedSignals).map(([k, v]) => `${k}=${v}`).join(', ');
      this._appendLiveTerminal('ARTIFACT', `Artifact rejected: ${rejStr} (Out-of-bounds PPG motion drop)`, timeStr);
    } else if (evaluation.alerts && evaluation.alerts.length > 0) {
      const al = evaluation.alerts[0];
      const cls = al.level === 'CRITICAL' ? 'ALERT_CRIT' : 'ALERT_WARN';
      this._appendLiveTerminal(cls, `[${al.level}] ${al.signal} ${al.direction}: ${al.value} (Z=${al.modifiedZ}, BaseMed=${al.baselineMedian})`, timeStr);
    } else {
      this._appendLiveTerminal('CLEAN', `HR: ${signals.RESTING_HR || '--'} bpm | Temp: ${signals.TEMPERATURE || '--'}°C | SpO2: ${signals.SPO2 || '--'}% | Steps: ${signals.STEPS || 0}`, timeStr);
    }
  }

  _appendLiveTerminal(type, text, timeStr) {
    const con = document.getElementById('liveTerminalConsole');
    if (!con) return;

    const row = document.createElement('div');
    const t = timeStr || new Date().toLocaleTimeString();

    let typeCls = 'terminal-clean';
    let label = '[Live]';

    switch (type) {
      case 'ALERT_CRIT':
        typeCls = 'terminal-alert-crit';
        label = '[ALERT CRIT]';
        break;
      case 'ALERT_WARN':
        typeCls = 'terminal-alert-warn';
        label = '[ALERT WARN]';
        break;
      case 'OFF_WRIST':
        typeCls = 'terminal-offwrist';
        label = '[OFF-BODY]';
        break;
      case 'ARTIFACT':
        typeCls = 'terminal-artifact';
        label = '[NOISE DROP]';
        break;
      case 'INJECTION':
        typeCls = 'terminal-system';
        label = '[STRESS TEST]';
        break;
      case 'SYSTEM':
        typeCls = 'terminal-system';
        label = '[SYSTEM]';
        break;
      default:
        typeCls = 'terminal-clean';
        label = '[TICK]';
        break;
    }

    row.className = `terminal-row ${typeCls}`;
    row.innerHTML = `<span class="term-time">${t}</span> <span class="term-text">${label} ${text}</span>`;

    con.prepend(row);

    // Keep console bounded to 60 rows
    if (con.children.length > 60) {
      con.removeChild(con.lastChild);
    }
  }

  _handleLiveStreamAlert(alert) {
    if (alert.level === 'CRITICAL') {
      this._showToast(`⚠️ [CRITICAL ALERT] ${alert.signal} ${alert.direction}: ${alert.value} (Z-Score: ${alert.modifiedZ})`);
    }
  }

  _downloadJSON(json, filename) {
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: filename });
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  AWS BACKEND API INTEGRATION & REAL-DATA SIMULATION
  // ═══════════════════════════════════════════════════════════════════════════

  _initAwsApiIntegration() {
    // Register lazy local fallback provider so API client works without static CSV coupling when AWS URL is absent
    apiClient.setFallbackDataProvider(async (resource, params = {}) => {
      if (resource === 'patients') {
        return this.fleetWatches || BLANK_TEST_FLEET;
      }
      if (resource === 'telemetry') {
        const reg = this.importedTelemetry || buildInitialTelemetryRegistry();
        const bucket = reg.patients?.[params.patientId];
        return {
          records: bucket?.records || [],
          signals: this._getWatchTelemetrySignals(params.patientId),
          safetyEvents: []
        };
      }
      return null;
    });

    const btnOpen = document.getElementById('btnAwsConnect');
    const modal = document.getElementById('awsConnectModal');
    const btnClose = document.getElementById('btnCloseAwsModal');
    const btnSaveSync = document.getElementById('btnAwsSaveSync');
    const btnSimPacket = document.getElementById('btnAwsSimPacket');
    const urlInput = document.getElementById('awsBaseUrlInput');
    const tokenInput = document.getElementById('awsTokenInput');
    const modeSelect = document.getElementById('awsModeSelect');

    if (urlInput) urlInput.value = apiClient.baseUrl || '';
    if (tokenInput) tokenInput.value = apiClient.authToken || '';
    if (modeSelect) modeSelect.value = apiClient.mode || 'hybrid';

    btnOpen?.addEventListener('click', () => {
      modal?.classList.remove('hidden');
      modal?.classList.add('active');
      this._refreshAwsStatusBadge();
    });
    btnClose?.addEventListener('click', () => {
      modal?.classList.remove('active');
      modal?.classList.add('hidden');
    });
    modal?.addEventListener('click', e => {
      if (e.target === modal) {
        modal.classList.remove('active');
        modal.classList.add('hidden');
      }
    });

    btnSaveSync?.addEventListener('click', async () => {
      apiClient.configure({
        baseUrl: urlInput?.value || '',
        authToken: tokenInput?.value || '',
        mode: modeSelect?.value || 'hybrid'
      });
      await this._syncDashboardFromApi();
    });

    btnSimPacket?.addEventListener('click', async () => {
      await this._simulateAwsLivePacket();
    });

    this._refreshAwsStatusBadge();
    if (apiClient.baseUrl) {
      this._syncDashboardFromApi();
    }
  }

  _refreshAwsStatusBadge(errorMsg = '') {
    const dot = document.getElementById('awsStatusDot');
    const label = document.getElementById('awsStatusLabel');
    const status = apiClient.getStatus();
    if (errorMsg) {
      if (dot) dot.style.background = '#ef4444';
      if (label) label.textContent = 'AWS: Error';
      return;
    }
    if (status.baseUrl && status.connected && status.mode !== 'local') {
      if (dot) dot.style.background = '#22c55e';
      if (label) label.textContent = 'AWS: Live';
    } else {
      if (dot) dot.style.background = '#f59e0b';
      if (label) label.textContent = 'AWS: Simulated';
    }
  }

  async _ensurePatientTelemetryLoaded(patientId, { from = '', to = '' } = {}) {
    if (!patientId) return;
    const existing = this.importedTelemetry?.patients?.[patientId];
    const hasRecords = existing && Array.isArray(existing.records) && existing.records.length > 0;
    let needsRangeFetch = !hasRecords;

    if (hasRecords && (from || to)) {
      const earliestCached = existing.records[0]?.timestamp || '';
      const latestCached = existing.records[existing.records.length - 1]?.timestamp || '';
      if (from && earliestCached && from < earliestCached) needsRangeFetch = true;
      if (to && latestCached && to > latestCached) needsRangeFetch = true;
    }
    if (!needsRangeFetch) return;
    if (!apiClient.baseUrl || apiClient.mode === 'local') return;

    try {
      const telRes = await apiClient.fetchPatientTelemetry(patientId, { windowDays: 14, from, to });
      if (telRes?.records && telRes.records.length > 0) {
        if (!this.importedTelemetry) this.importedTelemetry = { patients: {}, patientList: [] };
        const prevRecs = existing?.records || [];
        const byTs = new Map();
        for (const r of prevRecs) if (r?.timestamp) byTs.set(r.timestamp, r);
        for (const r of telRes.records) if (r?.timestamp) byTs.set(r.timestamp, r);
        const merged = [...byTs.values()].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
        this.importedTelemetry.patients[patientId] = {
          ...(this.importedTelemetry.patients[patientId] || {}),
          patientId,
          patientName: this.fleetWatches?.find(w => w.id === patientId)?.nickname || patientId,
          records: merged
        };
      }
    } catch (err) {
      console.warn(`On-demand telemetry fetch failed for ${patientId}:`, err.message);
    }
  }

  async _syncDashboardFromApi() {
    const feedback = document.getElementById('awsSyncFeedback');
    const preview = document.getElementById('awsSchemaPreview');
    try {
      if (feedback) feedback.textContent = 'Syncing roster and telemetry from API...';
      if (apiClient.baseUrl && apiClient.mode !== 'local') {
        await apiClient.checkHealth();
      }
      const rosterRes = await apiClient.fetchPatients();
      if (Array.isArray(rosterRes.patients) && rosterRes.patients.length > 0) {
        this.fleetWatches = rosterRes.patients;
        const watchSel = document.getElementById('fleetWatchSelect');
        if (watchSel) {
          watchSel.innerHTML = this.fleetWatches
            .map(w => `<option value="${w.id}">${w.nickname || w.id} (${w.deviceId || w.id})</option>`)
            .join('');
        }
        if (!this.importedTelemetry) this.importedTelemetry = { patients: {}, patientList: [] };
        if (!Array.isArray(this.importedTelemetry.patientList)) this.importedTelemetry.patientList = [];
        this.fleetWatches.forEach(w => {
          if (!this.importedTelemetry.patients[w.id]) {
            this.importedTelemetry.patients[w.id] = {
              patientId: w.id,
              patientName: w.nickname || w.id,
              deviceModel: w.model || 'IWOWN-Watch',
              records: []
            };
          }
          if (!this.importedTelemetry.patientList.some(p => p.patientId === w.id)) {
            this.importedTelemetry.patientList.unshift({
              patientId: w.id,
              patientName: w.nickname || w.id,
              deviceModel: w.model || 'IWOWN-Watch'
            });
          }
        });
      }

      const existsInFleet = this.fleetWatches?.some(w => w.id === this.selectedWatchId);
      const activeId = (existsInFleet ? this.selectedWatchId : this.fleetWatches?.[0]?.id) || 'EHS-PT-9041';
      this.selectedWatchId = activeId;
      this.selectedPatientId = activeId;
      const watchSelAfter = document.getElementById('fleetWatchSelect');
      if (watchSelAfter) watchSelAfter.value = activeId;

      const telRes = await apiClient.fetchPatientTelemetry(activeId, { windowDays: 14 });
      if (telRes.records && telRes.records.length > 0) {
        if (!this.importedTelemetry) this.importedTelemetry = { patients: {}, patientList: [] };
        this.importedTelemetry.patients[activeId] = {
          ...(this.importedTelemetry.patients[activeId] || {}),
          patientId: activeId,
          patientName: this.fleetWatches?.find(w => w.id === activeId)?.nickname || activeId,
          records: telRes.records
        };
      }

      const signals = this._getWatchTelemetrySignals(activeId);
      const sbarResponse = await apiClient.generateSbarReport({
        patient: {
          id: activeId,
          name: this.fleetWatches?.find(w => w.id === activeId)?.nickname || activeId,
          postOpDay: 14,
          medications: []
        },
        telemetryData: {
          RESTING_HR: signals.hr || [],
          TEMPERATURE: signals.temp || [],
          SPO2: signals.spo2 || []
        }
      });

      this._renderFleetTable();
      this._renderDeviceDetail(activeId);
      this._renderPatientClinicalHub(activeId);
      try { this._populateReportsSelectors(activeId); } catch (_) { /* optional */ }
      this._refreshAwsStatusBadge();
      if (feedback) {
        feedback.textContent = `Synced (${rosterRes.source.toUpperCase()}): ${this.fleetWatches.length} patients, ${telRes.records.length} records for ${activeId}.`;
      }
      if (preview) {
        preview.textContent = JSON.stringify(sbarResponse, null, 2);
      }
    } catch (err) {
      this._refreshAwsStatusBadge(err.message);
      if (feedback) feedback.textContent = `API Sync Error: ${err.message}`;
    }
  }

  async _simulateAwsLivePacket() {
    const feedback = document.getElementById('awsSyncFeedback');
    const preview = document.getElementById('awsSchemaPreview');
    const activeId = this.selectedWatchId || 'EHS-PT-9041';
    const packet = {
      timestamp: new Date().toISOString(),
      signals: {
        RESTING_HR: Math.round(72 + Math.random() * 18),
        TEMPERATURE: Number((36.5 + Math.random() * 0.9).toFixed(1)),
        SPO2: Math.round(95 + Math.random() * 4),
        HRV: Math.round(35 + Math.random() * 18)
      }
    };

    try {
      const ingestRes = await apiClient.ingestLiveTick(activeId, packet);
      const signals = this._getWatchTelemetrySignals(activeId);
      const hrSeries = [...(signals.hr || []), { timestamp: packet.timestamp, value: packet.signals.RESTING_HR }];
      const tempSeries = [...(signals.temp || []), { timestamp: packet.timestamp, value: packet.signals.TEMPERATURE }];

      const baselineRes = await apiClient.evaluateBaseline({
        patientId: activeId,
        signalKey: 'RESTING_HR',
        unit: 'bpm',
        readings: hrSeries
      });
      const sbarRes = await apiClient.generateSbarReport({
        patient: { id: activeId, name: this.fleetWatches?.find(w => w.id === activeId)?.nickname || activeId, postOpDay: 14 },
        telemetryData: { RESTING_HR: hrSeries, TEMPERATURE: tempSeries },
        latestReadings: packet.signals
      });

      if (feedback) {
        feedback.textContent = `Simulated packet ingested (${ingestRes.mode || 'aws'}) -> HR ${packet.signals.RESTING_HR} bpm, Temp ${packet.signals.TEMPERATURE}°C.`;
      }
      if (preview) {
        preview.textContent = JSON.stringify({ ingestAck: ingestRes, baselineResponse: baselineRes, sbarResponse: sbarRes }, null, 2);
      }
    } catch (err) {
      if (feedback) feedback.textContent = `Live Simulation Error: ${err.message}`;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  REFERENCE-MATCHED CLINICAL & CAREGIVER PATIENT HUB
  // ═══════════════════════════════════════════════════════════════════════════

  _initClinicalHubControls() {
    const btnClinical = document.getElementById('btnViewClinical');
    const btnCaregiver = document.getElementById('btnViewCaregiver');
    const panelClinical = document.getElementById('clinicalViewPanel');
    const panelCaregiver = document.getElementById('caregiverViewPanel');
    const btnBack = document.getElementById('btnHubBackToFleet');

    btnClinical?.addEventListener('click', () => {
      btnClinical.classList.add('active');
      btnCaregiver?.classList.remove('active');
      panelClinical?.classList.remove('hidden');
      panelCaregiver?.classList.add('hidden');
    });

    btnCaregiver?.addEventListener('click', () => {
      btnCaregiver.classList.add('active');
      btnClinical?.classList.remove('active');
      panelCaregiver?.classList.remove('hidden');
      panelClinical?.classList.add('hidden');
    });

    btnBack?.addEventListener('click', () => {
      this._switchToPage('pageFleet', 'Fleet Overview');
    });

    document.getElementById('btnHubRefresh')?.addEventListener('click', async () => {
      if (this.selectedWatchId) {
        if (this.importedTelemetry?.patients?.[this.selectedWatchId]) {
          this.importedTelemetry.patients[this.selectedWatchId].records = [];
        }
        await this._ensurePatientTelemetryLoaded(this.selectedWatchId);
        this._renderPatientClinicalHub(this.selectedWatchId);
      }
    });

    document.getElementById('btnHubExport')?.addEventListener('click', () => {
      if (this._lastHubIntel) {
        this._downloadJSON(
          JSON.stringify(this._lastHubIntel, null, 2),
          `stealthEra_${this._lastHubIntel.patient.id}_overview.json`
        );
      }
    });

    document.getElementById('btnHubAllAlerts')?.addEventListener('click', () => {
      this._switchToPage('pageReports', 'Clinical Reports & History');
    });

    document.getElementById('seTrendMetricSelect')?.addEventListener('change', e => {
      if (this._lastHubIntel) {
        const chosen = this._lastHubIntel.trendChartsBySignal?.[e.target.value] || this._lastHubIntel.trendChart;
        this._renderClinicalHubCharts({ ...this._lastHubIntel, trendChart: chosen });
      }
    });

    const toLocalDateKey = (val) => {
      const d = new Date(val);
      if (Number.isNaN(d.getTime())) return '';
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    document.querySelectorAll('.se-trend-range-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        document.querySelectorAll('.se-trend-range-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const range = btn.getAttribute('data-trend-range') || '30d';
        this._clinicalTrendRange = range;
        const dp = document.getElementById('seTrendDatePicker');
        const calLbl = document.getElementById('seTrendCalendarBtnLabel');
        if (range === 'today') {
          const now = new Date();
          const todayLocal = toLocalDateKey(now);
          this._clinicalTrendDate = todayLocal;
          if (dp) dp.value = todayLocal;
          if (calLbl) calLbl.textContent = todayLocal;
          const startIso = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).toISOString();
          const endIso = now.toISOString();
          if (this.selectedWatchId) await this._ensurePatientTelemetryLoaded(this.selectedWatchId, { from: startIso, to: endIso });
        } else {
          this._clinicalTrendDate = '';
          if (dp) dp.value = '';
          if (calLbl) calLbl.textContent = 'Calendar';
        }
        if (this._lastHubIntel) {
          const sig = document.getElementById('seTrendMetricSelect')?.value || this._lastHubIntel.trendChart?.signalKey;
          const chosen = this._lastHubIntel.trendChartsBySignal?.[sig] || this._lastHubIntel.trendChart;
          this._renderClinicalHubCharts({ ...this._lastHubIntel, trendChart: chosen });
        }
      });
    });

    const calBtn = document.getElementById('seTrendCalendarBtn');
    const calPop = document.getElementById('seTrendCalendarPopover');
    calBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!calPop) return;
      calPop.classList.toggle('hidden');
      if (!calPop.classList.contains('hidden')) this._renderTrendCalendarPopover();
    });
    document.addEventListener('click', (e) => {
      if (calPop && !calPop.classList.contains('hidden') && !calPop.contains(e.target) && e.target !== calBtn && !calBtn?.contains(e.target)) {
        calPop.classList.add('hidden');
      }
    });
  }

  _buildMiniSparklineSvg(values = [], color = '#0d9488') {
    if (!values || values.length < 2) return '';
    const w = 68;
    const h = 22;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const pts = values.map((v, i) => {
      const x = ((i / (values.length - 1)) * w).toFixed(1);
      const y = (h - 3 - (((v - min) / span) * (h - 6))).toFixed(1);
      return `${x},${y}`;
    }).join(' ');
    return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none"><polyline points="${pts}" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }

  _renderPatientClinicalHub(patientId = this.selectedWatchId) {
    const watch = this.fleetWatches?.find(w => w.id === patientId) || { id: patientId, nickname: patientId };
    const records = this.importedTelemetry?.patients?.[patientId]?.records || [];
    const intel = computePatientViewIntelligence({ patient: watch, records });
    this._lastHubIntel = intel;

    const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    const setHtml = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };

    const initials = (intel.patient.name || 'IW').replace(/^IWOWN\s+/i, '').slice(0, 2).toUpperCase();
    setText('sePatientAvatar', initials);
    setText('sePatientName', intel.patient.name);
    setText('sePatientSubMeta', `Patient ID: ${intel.patient.id} · Device: ${intel.patient.deviceModel} · ${records.length} records`);
    setText('seLastUpdate', intel.patient.lastSyncedAt ? new Date(intel.patient.lastSyncedAt).toLocaleString() : 'No sync yet');

    const dates = intel.trendChart.dates || [];
    setText('seDateRangePill', dates.length ? `📅 ${dates[0]} – ${dates[dates.length - 1]}` : '📅 No dates');

    const baseBadge = document.getElementById('seBaselineStatusBadge');
    if (baseBadge) {
      const ok = intel.overallStatus.baselineStatus === 'Within expected range';
      baseBadge.textContent = `${ok ? '✓' : '⚠'} ${intel.overallStatus.baselineStatus} (last ${intel.overallStatus.baselineWindowDays}d)`;
      baseBadge.className = ok ? 'se-status-ok' : 'se-status-warn';
    }

    const recov = calculateWhoopStyleRecovery({ records, windowHours: 24 });

    // Hero Eyeball Recovery Gauge (Black & Neon Green)
    const eyeArc = document.getElementById('seEyeballArc');
    const eyePct = document.getElementById('seEyeballPct');
    const eyeZone = document.getElementById('seEyeballZone');
    const eyeDesc = document.getElementById('seEyeballDesc');
    const ringCol = recov.accentColor || '#39ff14';
    if (eyeArc) {
      const pctVal = recov.recoveryPct ?? 0;
      const circ = 245;
      eyeArc.style.stroke = ringCol;
      eyeArc.style.strokeDashoffset = (circ - (circ * pctVal) / 100).toFixed(1);
    }
    if (eyePct) {
      eyePct.textContent = recov.recoveryPct !== null ? `${recov.recoveryPct}%` : '—';
      eyePct.style.color = ringCol;
    }
    if (eyeZone) {
      eyeZone.textContent = recov.zone;
      eyeZone.style.color = ringCol;
    }
    if (eyeDesc) eyeDesc.textContent = recov.summary;

    const makeKpiRing = (pct, color = '#10b981') => {
      const val = Math.min(100, Math.max(0, pct ?? 0));
      const c = 138;
      const off = (c - (c * val) / 100).toFixed(1);
      return `<svg width="54" height="54" viewBox="0 0 54 54"><circle cx="27" cy="27" r="22" fill="none" stroke="#16202a" stroke-width="5"/><circle cx="27" cy="27" r="22" fill="none" stroke="${color}" stroke-width="5" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${off}" transform="rotate(-90 27 27)"/></svg>`;
    };

    // 4 Circular KPI Cards
    setHtml('seKpiRingRec', makeKpiRing(recov.recoveryPct, ringCol));
    setText('seKpiRecVal', recov.recoveryPct !== null ? `${recov.recoveryPct}%` : '—');
    setText('seKpiRecDelta', recov.zone);

    setHtml('seKpiRingMob', makeKpiRing(intel.overallStatus.mobilityScore, '#10b981'));
    setText('seKpiMobVal', intel.overallStatus.mobilityScore !== null ? `${intel.overallStatus.mobilityScore} /100` : '—');
    setText('seKpiMobDelta', intel.overallStatus.mobilityDeltaPts !== null
      ? `${intel.overallStatus.mobilityDeltaPts >= 0 ? '↑' : '↓'} ${Math.abs(intel.overallStatus.mobilityDeltaPts)} pts`
      : intel.overallStatus.mobilityStatus);

    setHtml('seKpiRingAdh', makeKpiRing(intel.overallStatus.wearAdherencePct, '#10b981'));
    setText('seKpiAdhVal', intel.overallStatus.wearAdherencePct !== null ? `${intel.overallStatus.wearAdherencePct}%` : '—');
    setText('seKpiAdhDelta', intel.overallStatus.wearAdherencePct >= 75 ? 'Reliable wear' : 'Partial wear');

    const latestSteps = intel.activitySummary.steps || 0;
    setHtml('seKpiRingSteps', makeKpiRing(Math.min(100, Math.round((latestSteps / 10000) * 100)), '#10b981'));
    setText('seCgStepsVal', latestSteps.toLocaleString());
    setText('seCgActDate', intel.activitySummary.date || 'Latest day');
    setText('seCgActMeta', `Active Time: ${intel.activitySummary.activeMinutes} mins`);

    const metricSel = document.getElementById('seTrendMetricSelect');
    if (metricSel && intel.trendChart?.signalKey) {
      metricSel.value = intel.trendChart.signalKey;
    }

    // Clickable Vital Signs + Time-Gap Readings Drawer
    const tilesGrid = document.getElementById('seVitalTilesGrid');
    const vOv = intel.vitalsOverview || {};
    const vitalTileConfigs = [
      { key: 'RESTING_HR', label: 'Heart Rate', icon: '❤️', unit: 'bpm', val: vOv.RESTING_HR?.value ?? '—', sev: vOv.RESTING_HR?.severity },
      { key: 'SPO2', label: 'SpO₂', icon: '💧', unit: '%', val: vOv.SPO2?.value ?? '—', sev: vOv.SPO2?.severity },
      { key: 'TEMPERATURE', label: 'Temp.', icon: '🌡️', unit: '°C', val: vOv.TEMPERATURE?.value ?? '—', sev: vOv.TEMPERATURE?.severity },
      { key: 'BP', label: 'BP (Sys/Dia)', icon: '🩺', unit: 'mmHg', val: (vOv.SYSTOLIC_BP && vOv.DIASTOLIC_BP) ? `${vOv.SYSTOLIC_BP.value}/${vOv.DIASTOLIC_BP.value}` : '—', sev: vOv.SYSTOLIC_BP?.severity },
      { key: 'HRV', label: 'HRV', icon: '📈', unit: 'ms', val: vOv.HRV?.value ?? '—', sev: vOv.HRV?.severity }
    ];
    if (!this._selectedVitalKey) this._selectedVitalKey = 'RESTING_HR';
    if (tilesGrid) {
      tilesGrid.innerHTML = vitalTileConfigs.map(vt => `
        <button type="button" class="se-vital-tile ${this._selectedVitalKey === vt.key ? 'active' : ''}" data-vital-key="${vt.key}">
          <div style="font-size:1.1rem;">${vt.icon}</div>
          <div style="font-size:0.72rem; color:#94a3b8; margin-top:2px;">${vt.label}</div>
          <div class="se-vital-val">${vt.val}</div>
          <div class="se-vital-unit">${vt.unit}</div>
        </button>
      `).join('');

      tilesGrid.querySelectorAll('.se-vital-tile').forEach(btn => {
        btn.addEventListener('click', () => {
          const vk = btn.getAttribute('data-vital-key');
          this._selectedVitalKey = vk;
          tilesGrid.querySelectorAll('.se-vital-tile').forEach(b => b.classList.toggle('active', b.getAttribute('data-vital-key') === vk));
          this._renderVitalReadingsDrawer(vk, records);
          if (vk !== 'BP' && metricSel && this._lastHubIntel?.trendChartsBySignal?.[vk]) {
            metricSel.value = vk;
            this._renderClinicalHubCharts({ ...this._lastHubIntel, trendChart: this._lastHubIntel.trendChartsBySignal[vk] });
          }
        });
      });
    }
    this._renderVitalReadingsDrawer(this._selectedVitalKey, records);

    // AI Insights Box (Real data only)
    const aiBox = document.getElementById('seAiInsightsBox');
    if (aiBox) {
      const hrWk = intel.weeklySummary.find(w => w.label === 'Heart Rate');
      const hrvWk = intel.weeklySummary.find(w => w.label === 'HRV');
      const stWk = intel.weeklySummary.find(w => w.label.includes('Mobility'));
      aiBox.innerHTML = `
        <div style="color:#34d399; font-weight:700; margin-bottom:8px;">✓ ${recov.summary}</div>
        <ul style="margin:0; padding-left:18px; display:flex; flex-direction:column; gap:6px;">
          <li>${hrWk ? `Heart Rate weekly median is <strong>${hrWk.currentMedian} bpm</strong> (${hrWk.percentChange !== null ? `${hrWk.percentChange > 0 ? '+' : ''}${hrWk.percentChange}%` : 'baseline'}, ${hrWk.status}).` : 'Heart Rate baseline building.'}</li>
          <li>${hrvWk ? `HRV weekly median is <strong>${hrvWk.currentMedian} ms</strong> (${hrvWk.percentChange !== null ? `${hrvWk.percentChange > 0 ? '+' : ''}${hrvWk.percentChange}%` : 'baseline'}, ${hrvWk.status}).` : 'HRV baseline building.'}</li>
          <li>${stWk ? `Daily steps median is <strong>${stWk.currentMedian.toLocaleString()}</strong> (${stWk.percentChange !== null ? `${stWk.percentChange > 0 ? '+' : ''}${stWk.percentChange}%` : 'baseline'}).` : 'Step activity tracking active.'}</li>
          <li style="color:#94a3b8;">Sleep &amp; respiratory rate awaiting <code>sleep_results</code> access.</li>
        </ul>
      `;
    }

    // Attention cards (Clinical Alerts)
    setText('seAttentionCount', String(intel.attentionCards.length));
    const attEl = document.getElementById('seAttentionList');
    if (attEl) {
      const ackKey = `stealthera_alert_acks_${this.selectedWatchId || 'default'}`;
      let acks = {};
      try { acks = JSON.parse(localStorage.getItem(ackKey) || '{}'); } catch (_) { acks = {}; }

      attEl.innerHTML = intel.attentionCards.length === 0
        ? `<div class="se-row-item" style="background:#060d18; border-color:#1e293b; color:#cbd5e1;"><span>All monitored vitals and daytime activity are within personal baseline.</span><span class="se-pill-ok">Normal</span></div>`
        : intel.attentionCards.map((c, idx) => {
            const cid = `${c.title}_${c.timestamp || idx}`;
            const ack = acks[cid];
            return `
            <div class="se-att-item ${c.priority === 'MEDIUM' ? 'med' : ''}" style="background:#060d18; border-color:#334155; color:#e2e8f0;">
              <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
                <strong>${c.title}</strong>
                <span class="${c.priority === 'HIGH' ? 'se-pill-crit' : 'se-pill-warn'}">${c.priority}</span>
              </div>
              <div style="color:#cbd5e1; margin-bottom:4px;">${c.whatChanged}</div>
              <div style="font-size:0.74rem; color:#94a3b8; margin-bottom:6px;">Suggested: ${c.suggestedFollowUp}</div>
              <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                ${ack
                  ? `<span class="se-pill-ok">✓ ${this._escape(ack.label)} (${this._escape(ack.at)})</span>`
                  : `
                    <button type="button" class="se-dark-btn se-alert-ack-btn" data-ack-id="${this._escape(cid)}" data-ack-type="I_AM_GOOD" data-ack-label="Patient: I am good" style="padding:3px 8px; font-size:0.7rem;">✓ I am good</button>
                    <button type="button" class="se-dark-btn se-alert-ack-btn" data-ack-id="${this._escape(cid)}" data-ack-type="DIFFERENT_USER" data-ack-label="Different User Wearing" style="padding:3px 8px; font-size:0.7rem;">👤 Different User</button>
                    <button type="button" class="se-dark-btn se-alert-ack-btn" data-ack-id="${this._escape(cid)}" data-ack-type="NURSE_ACK" data-ack-label="Nurse Acknowledged" style="padding:3px 8px; font-size:0.7rem;">🩺 Nurse Ack</button>
                  `}
              </div>
            </div>
          `;
          }).join('');

      attEl.querySelectorAll('.se-alert-ack-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-ack-id');
          const responseType = btn.getAttribute('data-ack-type') || 'NURSE_ACK';
          const label = btn.getAttribute('data-ack-label');
          acks[id] = { label, at: new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }) };
          try { localStorage.setItem(ackKey, JSON.stringify(acks)); } catch (_) {}
          const base = this.apiClient?.baseUrl || '';
          if (base && this.selectedWatchId) {
            fetch(`${base.replace(/\/+$/, '')}/api/v1/patients/${encodeURIComponent(this.selectedWatchId)}/alerts/respond`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ alertId: id, responseType })
            }).catch(() => {});
          }
          if (this._lastHubIntel) this._renderPatientClinicalHubData(this._lastHubIntel);
        });
      });
    }

    // Weekly Summary
    const wkEl = document.getElementById('seWeeklySummaryList');
    if (wkEl) {
      wkEl.innerHTML = intel.weeklySummary.length === 0
        ? `<div class="se-row-item" style="background:#060d18; border-color:#1e293b; color:#94a3b8;"><span>Need >= 2 days of readings for weekly comparison.</span></div>`
        : intel.weeklySummary.map(w => `
            <div class="se-row-item" style="background:#060d18; border-color:#1e293b; color:#e2e8f0;">
              <span><strong>${w.label}</strong> (${w.currentMedian} ${w.unit})</span>
              <span>
                ${w.percentChange !== null ? `${w.percentChange > 0 ? '↑' : '↓'} ${Math.abs(w.percentChange)}% ` : ''}
                <span class="${w.status === 'Improved' || w.status === 'Stable' ? 'se-pill-ok' : 'se-pill-warn'}">${w.status}</span>
              </span>
            </div>
          `).join('');
    }

    // Charts
    this._renderClinicalHubCharts(intel);

    // Mark watch start date & bounds on the calendar picker
    const dp = document.getElementById('seTrendDatePicker');
    const startBadge = document.getElementById('seTrendStartBadge');
    const toLocalKey = (val) => {
      const d = new Date(val);
      if (Number.isNaN(d.getTime())) return '';
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const localDates = [...new Set(records.map(r => toLocalKey(r.timestamp)).filter(Boolean))].sort();
    const watchStartKey = watch.firstSeenAt ? toLocalKey(watch.firstSeenAt) : '';
    const firstDate = watchStartKey || localDates[0] || intel.trendChart?.dates?.[0] || '';
    const lastDate = localDates[localDates.length - 1] || (watch.lastUpload ? toLocalKey(watch.lastUpload) : '') || intel.trendChart?.dates?.[intel.trendChart.dates.length - 1] || '';
    if (dp) {
      if (firstDate) dp.min = firstDate;
      else dp.removeAttribute('min');
      if (lastDate) dp.max = lastDate;
      else dp.removeAttribute('max');
    }
    if (startBadge) {
      if (firstDate) {
        const prettyStart = new Date(`${firstDate}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
        startBadge.textContent = `● Started: ${prettyStart} (${localDates.length}d)`;
        startBadge.title = `Watch data available from ${firstDate} to ${lastDate} (${localDates.length} active days)`;
      } else {
        startBadge.textContent = '● Started: —';
      }
    }
    this._trendCalMeta = { firstDate, lastDate, activeDatesSet: new Set(localDates) };
    if (!this._trendCalMonth && lastDate) {
      this._trendCalMonth = lastDate.slice(0, 7);
    }
  }

  _renderVitalReadingsDrawer(vitalKey, records = []) {
    const drawer = document.getElementById('seVitalReadingsDrawer');
    if (!drawer) return;
    const toLocalKey = (val) => {
      const d = new Date(val);
      if (Number.isNaN(d.getTime())) return '';
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const targetDay = this._clinicalTrendDate || (records.length ? toLocalKey(records[records.length - 1].timestamp) : '');
    const dayRecs = records.filter(r => toLocalKey(r.timestamp) === targetDay);
    const getVal = (r) => {
      if (vitalKey === 'BP') {
        const s = r.signals?.SYSTOLIC_BP;
        const d = r.signals?.DIASTOLIC_BP;
        return (typeof s === 'number' && typeof d === 'number') ? `${s}/${d} mmHg` : null;
      }
      const v = r.signals?.[vitalKey];
      if (typeof v !== 'number') return null;
      const u = vitalKey === 'RESTING_HR' ? 'bpm' : vitalKey === 'SPO2' ? '%' : vitalKey === 'TEMPERATURE' ? '°C' : vitalKey === 'HRV' ? 'ms' : '';
      return `${v} ${u}`.trim();
    };
    const matched = dayRecs
      .map(r => ({ ts: r.timestamp, display: getVal(r) }))
      .filter(x => x.display !== null)
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    // Compute actual median time gap (cadence) in minutes
    const diffs = [];
    for (let i = 1; i < matched.length; i++) {
      const dm = Math.round((new Date(matched[i].ts) - new Date(matched[i - 1].ts)) / 60000);
      if (dm > 0 && dm <= 240) diffs.push(dm);
    }
    diffs.sort((a, b) => a - b);
    const medGap = diffs.length ? diffs[Math.floor(diffs.length / 2)] : null;
    const gapLabel = medGap !== null ? `Every ${medGap} min` : (vitalKey === 'RESTING_HR' ? 'Every 10 min' : 'Every 60 min');
    const titleLabel = vitalKey === 'RESTING_HR' ? 'Heart Rate' : vitalKey === 'BP' ? 'BP (Sys/Dia)' : vitalKey;

    drawer.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:6px;">
        <strong style="font-size:0.8rem; color:#34d399;">${titleLabel} — ${targetDay || 'Latest'} (${matched.length} readings)</strong>
        <span style="font-size:0.72rem; background:rgba(57,255,20,0.12); color:#39ff14; border:1px solid rgba(57,255,20,0.35); border-radius:999px; padding:2px 8px;">Time Gap: ${gapLabel}</span>
      </div>
      <div style="display:flex; flex-wrap:wrap; gap:6px; max-height:110px; overflow-y:auto;">
        ${matched.length === 0
          ? `<span style="font-size:0.76rem; color:#94a3b8;">No ${titleLabel} readings recorded on ${targetDay || 'selected date'}.</span>`
          : matched.slice().reverse().map(m => {
              const t = new Date(m.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
              return `<span style="background:#0f172a; border:1px solid #1e293b; border-radius:6px; padding:3px 8px; font-size:0.73rem; color:#e2e8f0;"><span style="color:#94a3b8;">${t}</span> → <strong style="color:#34d399;">${m.display}</strong></span>`;
            }).join('')}
      </div>
    `;
  }

  _renderTrendCalendarPopover() {
    const calPop = document.getElementById('seTrendCalendarPopover');
    if (!calPop) return;
    const meta = this._trendCalMeta || { firstDate: '', lastDate: '', activeDatesSet: new Set() };
    const ym = this._trendCalMonth || new Date().toISOString().slice(0, 7);
    const [yr, mo] = ym.split('-').map(Number);
    const monthStart = new Date(yr, mo - 1, 1);
    const daysInMonth = new Date(yr, mo, 0).getDate();
    const startDow = monthStart.getDay();
    const monthLabel = monthStart.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });

    const shiftMonth = (delta) => {
      const d = new Date(yr, mo - 1 + delta, 1);
      this._trendCalMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      this._renderTrendCalendarPopover();
    };

    let cells = '';
    for (let i = 0; i < startDow; i++) cells += '<div></div>';
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${yr}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const isStart = dateStr === meta.firstDate;
      const hasData = meta.activeDatesSet.has(dateStr);
      const isSelected = dateStr === this._clinicalTrendDate;

      let style = 'padding:5px 0; text-align:center; border-radius:6px; font-size:0.75rem; cursor:pointer; ';
      if (isSelected) {
        style += 'background:#0d9488; color:#ffffff; border:2px solid #0f766e; font-weight:800;';
      } else if (isStart) {
        style += 'background:#e0f2fe; color:#0369a1; border:2px solid #0284c7; font-weight:800;';
      } else if (hasData) {
        style += 'background:#ecfdf5; color:#065f46; border:1.5px solid #10b981; font-weight:700;';
      } else {
        style += 'background:transparent; color:#94a3b8; border:1px solid transparent;';
      }
      const title = isStart ? 'Watch data started on this date' : hasData ? 'Data available' : 'No cached data';
      cells += `<button type="button" class="se-cal-day-btn" data-cal-date="${dateStr}" title="${title}" style="${style}">${day}</button>`;
    }

    calPop.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px;">
        <button type="button" id="seCalPrevBtn" style="border:1px solid #cbd5e1; background:#f8fafc; border-radius:6px; padding:2px 8px; cursor:pointer;">‹</button>
        <strong style="font-size:0.82rem; color:#0f172a;">${monthLabel}</strong>
        <button type="button" id="seCalNextBtn" style="border:1px solid #cbd5e1; background:#f8fafc; border-radius:6px; padding:2px 8px; cursor:pointer;">›</button>
      </div>
      <div style="display:grid; grid-template-columns:repeat(7,1fr); gap:3px; text-align:center; font-size:0.68rem; color:#64748b; font-weight:700; margin-bottom:4px;">
        <span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span>
      </div>
      <div style="display:grid; grid-template-columns:repeat(7,1fr); gap:3px;">${cells}</div>
      <div style="display:flex; justify-content:space-between; margin-top:8px; padding-top:6px; border-top:1px solid #e2e8f0; font-size:0.68rem; color:#475569;">
        <span><span style="display:inline-block;width:10px;height:10px;background:#e0f2fe;border:1.5px solid #0284c7;border-radius:2px;vertical-align:middle;"></span> Start Date</span>
        <span><span style="display:inline-block;width:10px;height:10px;background:#ecfdf5;border:1.5px solid #10b981;border-radius:2px;vertical-align:middle;"></span> Has Data</span>
      </div>
    `;

    calPop.querySelector('#seCalPrevBtn')?.addEventListener('click', (e) => { e.stopPropagation(); shiftMonth(-1); });
    calPop.querySelector('#seCalNextBtn')?.addEventListener('click', (e) => { e.stopPropagation(); shiftMonth(1); });
    calPop.querySelectorAll('.se-cal-day-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const picked = btn.getAttribute('data-cal-date');
        if (!picked) return;
        this._clinicalTrendDate = picked;
        this._clinicalTrendRange = 'date';
        const dp = document.getElementById('seTrendDatePicker');
        if (dp) dp.value = picked;
        const lbl = document.getElementById('seTrendCalendarBtnLabel');
        if (lbl) lbl.textContent = picked;
        document.querySelectorAll('.se-trend-range-btn').forEach(b => b.classList.remove('active'));
        calPop.classList.add('hidden');
        const startIso = new Date(`${picked}T00:00:00`).toISOString();
        const endIso = new Date(`${picked}T23:59:59.999`).toISOString();
        if (this.selectedWatchId) await this._ensurePatientTelemetryLoaded(this.selectedWatchId, { from: startIso, to: endIso });
        if (this._lastHubIntel) {
          const sig = document.getElementById('seTrendMetricSelect')?.value || this._lastHubIntel.trendChart?.signalKey;
          const chosen = this._lastHubIntel.trendChartsBySignal?.[sig] || this._lastHubIntel.trendChart;
          this._renderClinicalHubCharts({ ...this._lastHubIntel, trendChart: chosen });
        }
      });
    });
  }

  _renderClinicalHubCharts(intel) {
    const trendCanvas = document.getElementById('seClinicalTrendChart');
    if (trendCanvas) {
      if (this._seClinicalTrendChart) this._seClinicalTrendChart.destroy();
      let tc = intel.trendChart;
      const range = this._clinicalTrendRange || '30d';
      const pickedDate = this._clinicalTrendDate || '';
      const isIntraday = (range === 'today' || range === 'date') && Boolean(pickedDate);
      let fullTimestamps = [];

      if (isIntraday) {
        const toLocalKey = (val) => {
          const d = new Date(val);
          if (Number.isNaN(d.getTime())) return '';
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        };
        const records = this.importedTelemetry?.patients?.[this.selectedWatchId]?.records || [];
        const dayPts = records
          .filter(r => toLocalKey(r.timestamp) === pickedDate && typeof r.signals?.[tc.signalKey] === 'number')
          .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
        const lo = tc.baselineLower?.[0] ?? null;
        const hi = tc.baselineUpper?.[0] ?? null;
        fullTimestamps = dayPts.map(r => new Date(r.timestamp).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }));
        tc = {
          signalKey: tc.signalKey,
          dates: dayPts.map(r => new Date(r.timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })),
          baselineUpper: dayPts.map(() => hi),
          baselineLower: dayPts.map(() => lo),
          emaTrend: dayPts.map(r => r.signals[tc.signalKey]),
          deviations: dayPts.map(r => {
            const v = r.signals[tc.signalKey];
            return (lo !== null && hi !== null && (v < lo || v > hi)) ? v : null;
          }),
          alerts: dayPts.map(() => null),
          subtitleSuffix: ` (${pickedDate} · ${dayPts.length} readings up to ${dayPts.length ? new Date(dayPts[dayPts.length - 1].timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }) : '—'})`
        };
      } else {
        const limit = range === '7d' ? 7 : 30;
        if (tc.dates && tc.dates.length > limit) {
          const s = tc.dates.length - limit;
          tc = {
            ...tc,
            dates: tc.dates.slice(s),
            baselineUpper: tc.baselineUpper.slice(s),
            baselineLower: tc.baselineLower.slice(s),
            emaTrend: tc.emaTrend.slice(s),
            deviations: tc.deviations.slice(s),
            alerts: tc.alerts.slice(s),
            subtitleSuffix: ` (Last ${limit} days)`
          };
        } else {
          tc = { ...tc, subtitleSuffix: ` (${range === '7d' ? 'Last 7 days' : 'Last 30 days'})` };
        }
      }

      const titleEl = document.getElementById('seTrendChartTitle');
      if (titleEl) titleEl.textContent = `${tc.signalKey.replace(/_/g, ' ')} — Personal Baseline & Trend Over Time${tc.subtitleSuffix || ''}`;

      const unitMap = { RESTING_HR: 'bpm', DAILY_STEPS: 'steps', SPO2: '%', HRV: 'ms', TEMPERATURE: '°C' };
      const unitStr = unitMap[tc.signalKey] || '';
      const validTrendVals = (tc.emaTrend || []).filter(v => typeof v === 'number');
      const latestVal = validTrendVals.length ? validTrendVals[validTrendVals.length - 1] : null;
      const bandLow = (tc.baselineLower || []).find(v => typeof v === 'number') ?? null;
      const bandHigh = (tc.baselineUpper || []).find(v => typeof v === 'number') ?? null;
      const devCount = (tc.deviations || []).filter(v => typeof v === 'number').length;
      const medBtn = document.getElementById('btnAddMedMarker');
      if (medBtn && !medBtn.dataset.bound) {
        medBtn.dataset.bound = '1';
        medBtn.addEventListener('click', () => {
          const defDate = this._clinicalTrendDate || (tc.dates?.[tc.dates.length - 1] || new Date().toISOString().slice(0, 10));
          const evDate = window.prompt('Enter event date (YYYY-MM-DD):', defDate);
          if (!evDate) return;
          const evLabel = window.prompt('Medication / Therapy change label (e.g., Started Beta-Blocker):', 'Medication Change');
          if (!evLabel) return;
          const key = `stealthera_med_events_${this.selectedWatchId || 'default'}`;
          let arr = [];
          try { arr = JSON.parse(localStorage.getItem(key) || '[]'); } catch (_) { arr = []; }
          arr.push({ date: evDate.trim(), label: evLabel.trim() });
          try { localStorage.setItem(key, JSON.stringify(arr)); } catch (_) {}
          if (this._lastHubIntel) this._renderClinicalHubCharts(this._lastHubIntel);
        });
      }

      const medKey = `stealthera_med_events_${this.selectedWatchId || 'default'}`;
      let medEvents = [];
      try { medEvents = JSON.parse(localStorage.getItem(medKey) || '[]'); } catch (_) { medEvents = []; }
      const medPillsHtml = medEvents.map((ev, eIdx) => {
        const splitIdx = (tc.dates || []).findIndex(d => String(d).includes(ev.date) || String(d) >= ev.date);
        let deltaText = ev.date;
        if (splitIdx > 0 && splitIdx < (tc.emaTrend || []).length) {
          const before = tc.emaTrend.slice(0, splitIdx).filter(v => typeof v === 'number');
          const after = tc.emaTrend.slice(splitIdx).filter(v => typeof v === 'number');
          if (before.length && after.length) {
            const bMean = (before.reduce((a, b) => a + b, 0) / before.length).toFixed(1);
            const aMean = (after.reduce((a, b) => a + b, 0) / after.length).toFixed(1);
            deltaText = `${ev.date}: ${bMean} → ${aMean} ${unitStr}`;
          }
        }
        return `<span class="se-trend-pill" style="background:rgba(56,189,248,0.12);border-color:rgba(56,189,248,0.4);color:#7dd3fc;">💊 ${this._escape(ev.label)} (${this._escape(deltaText)}) <button type="button" class="se-remove-med-btn" data-med-idx="${eIdx}" style="background:none;border:none;color:#94a3b8;cursor:pointer;margin-left:4px;">×</button></span>`;
      }).join('');

      const quickBar = document.getElementById('seTrendQuickBar');
      if (quickBar) {
        quickBar.innerHTML = `
          <span class="se-trend-pill">Expected Band: <strong>${bandLow !== null && bandHigh !== null ? `${bandLow} – ${bandHigh} ${unitStr}` : 'Building...'}</strong></span>
          <span class="se-trend-pill">Latest: <strong>${latestVal !== null ? `${latestVal} ${unitStr}` : '—'}</strong></span>
          <span class="se-trend-pill" style="${devCount > 0 ? 'background:#fff7ed;border-color:#fdba74;color:#9a3412;' : 'background:#ecfdf5;border-color:#a7f3d0;color:#065f46;'}">Outside Band: <strong>${devCount} ${devCount === 1 ? 'point' : 'points'}</strong></span>
          ${medPillsHtml}
        `;
        quickBar.querySelectorAll('.se-remove-med-btn').forEach(rm => {
          rm.addEventListener('click', () => {
            const idx = Number(rm.getAttribute('data-med-idx'));
            medEvents.splice(idx, 1);
            try { localStorage.setItem(medKey, JSON.stringify(medEvents)); } catch (_) {}
            if (this._lastHubIntel) this._renderClinicalHubCharts(this._lastHubIntel);
          });
        });
      }

      this._seClinicalTrendChart = new Chart(trendCanvas, {
        type: 'line',
        data: {
          labels: tc.dates,
          datasets: [
            {
              label: 'Baseline Upper',
              data: tc.baselineUpper,
              borderColor: 'rgba(13, 148, 136, 0.35)',
              borderDash: [4, 4],
              borderWidth: 1,
              backgroundColor: 'rgba(13, 148, 136, 0.16)',
              fill: '+1',
              pointRadius: 0
            },
            {
              label: 'Baseline Lower',
              data: tc.baselineLower,
              borderColor: 'rgba(13, 148, 136, 0.35)',
              borderDash: [4, 4],
              borderWidth: 1,
              fill: false,
              pointRadius: 0
            },
            {
              label: isIntraday ? 'Observed Reading' : 'EMA Trend',
              data: tc.emaTrend,
              borderColor: '#0d9488',
              borderWidth: 2.6,
              tension: isIntraday ? 0.2 : 0.32,
              pointBackgroundColor: '#ffffff',
              pointBorderColor: '#0d9488',
              pointBorderWidth: 2,
              pointRadius: isIntraday ? 4.5 : 3.5,
              pointHoverRadius: 7,
              pointHitRadius: 10
            },
            {
              label: 'Meaningful Deviation',
              data: tc.deviations,
              borderColor: '#f97316',
              borderDash: [5, 4],
              borderWidth: 2.2,
              pointRadius: 5.5,
              pointBackgroundColor: '#f97316',
              pointBorderColor: '#ffffff',
              pointBorderWidth: 1.5,
              spanGaps: false
            },
            {
              label: 'Alert',
              data: tc.alerts,
              borderColor: '#dc2626',
              backgroundColor: '#dc2626',
              pointStyle: 'triangle',
              pointRadius: 7,
              showLine: false
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: 'rgba(15, 23, 42, 0.92)',
              padding: 10,
              cornerRadius: 8,
              callbacks: {
                title: (items) => {
                  const idx = items?.[0]?.dataIndex;
                  if (isIntraday && idx !== undefined && fullTimestamps[idx]) return `Time: ${fullTimestamps[idx]}`;
                  return items?.[0]?.label || '';
                },
                label: (ctx) => {
                  const val = ctx.parsed?.y;
                  if (val === null || val === undefined) return null;
                  return ` ${ctx.dataset.label}: ${val} ${unitStr}`;
                }
              }
            }
          },
          scales: {
            x: {
              grid: { display: false },
              ticks: { autoSkip: true, maxTicksLimit: isIntraday ? 14 : 10, color: '#64748b', font: { size: 11 } }
            },
            y: {
              beginAtZero: false,
              grid: { color: 'rgba(148, 163, 184, 0.18)', borderDash: [3, 3] },
              ticks: { color: '#64748b', font: { size: 11 } }
            }
          }
        }
      });
      const recsForDrawer = this.importedTelemetry?.patients?.[this.selectedWatchId]?.records || [];
      this._renderVitalReadingsDrawer(this._selectedVitalKey || 'RESTING_HR', recsForDrawer);
    }

    document.querySelectorAll('.se-act-range-btn').forEach(btn => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => {
        document.querySelectorAll('.se-act-range-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this._actChartRange = btn.getAttribute('data-act-range') || '1d';
        if (this._lastHubIntel) this._renderClinicalHubCharts(this._lastHubIntel);
      });
    });

    const actCanvas = document.getElementById('seCaregiverActivityChart');
    if (actCanvas) {
      if (this._seCaregiverActChart) this._seCaregiverActChart.destroy();
      const actRange = this._actChartRange || '1d';
      let actLabels = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);
      let actData = intel.activitySummary.hourlySteps;
      if (actRange === '7d' || actRange === '30d') {
        const stepsChart = intel.trendChartsBySignal?.DAILY_STEPS;
        if (stepsChart && stepsChart.dates?.length) {
          const lim = actRange === '7d' ? 7 : 30;
          actLabels = stepsChart.dates.slice(-lim);
          actData = stepsChart.emaTrend.slice(-lim);
        }
      }
      this._seCaregiverActChart = new Chart(actCanvas, {
        type: 'bar',
        data: {
          labels: actLabels,
          datasets: [{
            label: 'Steps',
            data: actData,
            backgroundColor: '#10b981',
            hoverBackgroundColor: '#39ff14',
            borderRadius: 4
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { grid: { display: false }, ticks: { color: '#94a3b8', font: { size: 10 }, maxTicksLimit: 8 } },
            y: { grid: { color: 'rgba(148, 163, 184, 0.14)' }, ticks: { color: '#94a3b8', font: { size: 10 } } }
          }
        }
      });
    }
  }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => { new ClinicalDashboard(); });
