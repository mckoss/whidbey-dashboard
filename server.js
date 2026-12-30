import express from 'express';
import compression from 'compression';
import fetch from 'node-fetch';
import { OAuth2Client } from 'google-auth-library';
import morgan from 'morgan';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'fs';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';
import {
  FERRY_PREDICTION_MODEL_ID,
  buildOperationalDeparturePredictions,
  summarizeSixtyMinuteAccuracy,
} from './ferry-prediction-model.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = resolve(process.env.CONFIG_FILE || join(__dirname, 'config.json'));

// package.json is the single source of truth for the version string;
// the client reads it via /api/config and renders it in the header.
const pkg = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8'));

const app = express();
app.set('trust proxy', true);
const rootConfig = loadRootConfig();
const dataDir = resolve(configValue('dataDir', 'data'));
const configuredSessionSecret = String(configValue('sessionSecret', '')).trim();
const CONFIG = {
  configFile: CONFIG_FILE,
  port: Number(configValue('port', 3000)),
  dataDir,
  cacheFile: join(dataDir, 'cache.json'),
  messageFile: join(dataDir, 'messages.json'),
  alertContextFile: join(dataDir, 'alert-context.json'),
  analyticsDir: join(dataDir, 'analytics'),
  analyticsSeenIpFile: join(dataDir, 'analytics', 'known-ips.json'),
  analyticsGeoUrl: String(configValue('analyticsGeoUrl', 'https://ipapi.co/{ip}/json/')).trim(),
  ferryHistoryDir: join(dataDir, 'ferry-history'),
  wsfApiKey: String(configValue('wsfApiKey', '')).trim(),
  wsfApiMinIntervalMs: Number(configValue('wsfApiMinIntervalMs', 60 * 1000)),
  wsfRawLogDir: resolve(configValue('wsfRawLogDir', join(dataDir, 'wsf-raw'))),
  googleClientId: String(configValue('googleClientId', '')).trim(),
  adminUsers: parseAuthorizedUsers(configValue('adminUsers', [])),
  adminTestTokens: parseJsonObject(configValue('adminTestTokens', {})),
  sessionSecret: configuredSessionSecret || randomUUID(),
  sessionSecretConfigured: Boolean(configuredSessionSecret),
  noaaStation: String(configValue('noaaStation', '9445526')),
  // Gauge whose measured-minus-predicted water level adjusts the tide chart.
  tideSurgeStation: String(configValue('tideSurgeStation', '9447130')),
  noaaBaseUrl: String(configValue('noaaBaseUrl', 'https://api.tidesandcurrents.noaa.gov')).replace(/\/+$/, ''),
  nwsBaseUrl: String(configValue('nwsBaseUrl', 'https://api.weather.gov')).replace(/\/+$/, ''),
  nwsUserAgent: String(configValue('nwsUserAgent', 'whidbey-dashboard (mckoss.com)')).trim(),
  openMeteoBaseUrl: String(configValue('openMeteoBaseUrl', 'https://api.open-meteo.com')).replace(/\/+$/, ''),
  metNorwayBaseUrl: String(configValue('metNorwayBaseUrl', 'https://api.met.no')).replace(/\/+$/, ''),
  lat: Number(configValue('lat', 47.9748)),
  lon: Number(configValue('lon', -122.3534)),
  wsfDepartingTerminal: Number(configValue('wsfDepartingTerminal', 5)),
  wsfArrivingTerminal: Number(configValue('wsfArrivingTerminal', 14)),
  wsfRouteId: Number(configValue('wsfRouteId', 7)),
  timezone: String(configValue('timezone', 'America/Los_Angeles')),
  ferryHistorySampleMs: Number(configValue('ferryHistorySampleMs', 60 * 1000)),
  ferryHistoryDayStartHour: Number(configValue('ferryHistoryDayStartHour', 2)),
};
const WSF_API_MIN_INTERVAL_MS = Math.max(60 * 1000, CONFIG.wsfApiMinIntervalMs || 0);

const FERRY_ROUTES = {
  whidbey: {
    key: 'whidbey',
    title: 'South Whidbey Island',
    historyTitle: 'Ferry History',
    apiPrefix: '/api/ferry',
    dashboardPath: '/',
    historyPath: '/ferry-history',
    routeId: CONFIG.wsfRouteId,
    historyDir: CONFIG.ferryHistoryDir,
    crossingEstimateMs: 20 * 60 * 1000,
    weather: { label: 'Clinton, WA', lat: CONFIG.lat, lon: CONFIG.lon, cacheKey: 'weather' },
    tides: { label: 'Hansville', station: CONFIG.noaaStation, cacheKey: 'tides', surgeStation: CONFIG.tideSurgeStation, surgeLabel: 'Seattle' },
    seawater: { label: 'Port Townsend', station: '9444900', cacheKey: 'seawater_temperature_whidbey' },
    primary: { slug: 'clinton', name: 'Clinton', id: CONFIG.wsfDepartingTerminal, lat: 47.9755, lon: -122.3493 },
    secondary: { slug: 'mukilteo', name: 'Mukilteo', id: CONFIG.wsfArrivingTerminal, lat: 47.9485, lon: -122.3046 },
  },
  bainbridge: {
    key: 'bainbridge',
    title: 'Bainbridge Ferry',
    historyTitle: 'Bainbridge Ferry History',
    apiPrefix: '/api/bainbridge/ferry',
    dashboardPath: '/bainbridge',
    historyPath: '/bainbridge/ferry-history',
    routeId: 5,
    historyDir: join(dataDir, 'ferry-history-bainbridge'),
    crossingEstimateMs: 35 * 60 * 1000,
    weather: { label: 'Bainbridge Island, WA', lat: 47.6262, lon: -122.5212, cacheKey: 'weather_bainbridge' },
    tides: { label: 'Seattle', station: '9447130', cacheKey: 'tides_bainbridge', surgeStation: '9447130', surgeLabel: 'Seattle' },
    primary: { slug: 'seattle', name: 'Seattle', id: 7, lat: 47.602501, lon: -122.340472 },
    secondary: { slug: 'bainbridge', name: 'Bainbridge Island', id: 3, lat: 47.622339, lon: -122.509617 },
    historyDisplay: {
      leftTerminalSlug: 'bainbridge',
      rightTerminalSlug: 'seattle',
      terminalLabelLines: {
        bainbridge: ['Bainbridge', 'Island'],
      },
    },
  },
};
const DEFAULT_FERRY_ROUTE = FERRY_ROUTES.whidbey;
const WEATHER_CACHE_SCHEMA = 'multi-source-v3';
const WEATHER_TTL_MS = 60 * 60 * 1000;
// A forecast issued longer ago than this is treated as stale and the next
// weather source is tried instead.
const WEATHER_MAX_AGE_MS = 4 * 60 * 60 * 1000;
// Ignore NWS station observations older than this; use the forecast hour.
const NWS_OBSERVATION_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const WEATHER_SOURCE_TIMEOUT_MS = 25 * 1000;
// A background refresh that never settles must not block future refreshes.
const BACKGROUND_REFRESH_TIMEOUT_MS = 90 * 1000;
// How long a request waits for a fresh forecast when the cached one is too old.
const WEATHER_WAIT_FOR_FRESH_MS = 20 * 1000;
const WEATHER_KEEP_FRESH_INTERVAL_MS = 5 * 60 * 1000;
const SEAWATER_TEMPERATURE_CACHE_MS = 10 * 60 * 1000;
const TIDE_CACHE_MS = 2 * 60 * 60 * 1000;
// NOAA posts measured water levels every 6 minutes.
const TIDE_SURGE_CACHE_MS = 6 * 60 * 1000;
const TIDE_SURGE_LOOKBACK_MS = 3 * 60 * 60 * 1000;
// A gauge reading older than this is not used to adjust the tide.
const TIDE_SURGE_MAX_AGE_MS = 45 * 60 * 1000;
// How long a tide request waits for a first gauge reading after startup.
const TIDE_SURGE_WAIT_MS = 8 * 1000;
const TERMINAL_NAMES = new Map(Object.values(FERRY_ROUTES).flatMap(route => [
  [route.primary.id, route.primary.name],
  [route.secondary.id, route.secondary.name],
]));
const TERMINAL_IDS_BY_NAME = new Map(Object.values(FERRY_ROUTES).flatMap(route => [
  [route.primary.name, route.primary.id],
  [route.secondary.name, route.secondary.id],
]));

const ADMIN_SESSION_COOKIE = 'whidbey_admin_session';
const ADMIN_SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

if (!CONFIG.sessionSecretConfigured && process.env.NODE_ENV !== 'test') {
  console.warn('[auth] sessionSecret is not configured; admin sessions will not survive server restarts or deploys.');
}

// ── Request logging (stdout → Railway Log Explorer) ───────────────────
app.use(morgan('combined'));
// Compress at the origin: Railway meters egress on bytes leaving the
// container (before its edge gzips), so origin compression is what
// actually reduces the bill.
app.use(compression());
app.use(express.json({ limit: '16kb' }));

app.post('/api/analytics/view', (req, res) => {
  try {
    const actorInfo = analyticsAdmin(req);
    const event = analyticsEventFromBody(req.body);
    const ip = clientIp(req);
    recordFirstSeenIp(req, actorInfo);
    appendAnalyticsLog(actorInfo.actor === 'admin' ? 'admin-views' : 'public-views', {
      ...event,
      ip,
      actor: actorInfo.actor,
      adminEmail: actorInfo.adminEmail,
      referrer: String(req.get('referer') || '').slice(0, 240),
    });
    res.status(204).end();
  } catch (e) {
    res.status(e.statusCode || 400).json({ error: e.message });
  }
});

// ── Cache: memory first, persisted for restart/deploy continuity ────────
const cache = loadPersistentCache();

function getCached(key) {
  const entry = cache[key];
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) return null;
  return entry;
}

function setCache(key, data, ttlMs) {
  cache[key] = { data, cachedAt: Date.now(), expiresAt: Date.now() + ttlMs, stale: false };
  writePersistentCache();
}

function clearCache(key) {
  if (cache[key]) {
    delete cache[key];
    writePersistentCache();
  }
}

function getStale(key) {
  return cache[key] || null;
}

function loadPersistentCache() {
  try {
    if (!existsSync(CONFIG.cacheFile)) return {};
    const parsed = JSON.parse(readFileSync(CONFIG.cacheFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      console.log(`[cache] loaded ${Object.keys(parsed).length} persisted entries from ${CONFIG.cacheFile}`);
      return parsed;
    }
  } catch (e) {
    console.warn(`[cache] ignoring persisted cache: ${e.message}`);
  }
  return {};
}

function writePersistentCache() {
  try {
    mkdirSync(CONFIG.dataDir, { recursive: true });
    writeFileSync(CONFIG.cacheFile, JSON.stringify(cache, null, 2));
  } catch (e) {
    console.warn(`[cache] could not persist cache: ${e.message}`);
  }
}

function loadRootConfig() {
  try {
    if (process.env.CONFIG_JSON) {
      const parsed = JSON.parse(process.env.CONFIG_JSON);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    }
    if (!existsSync(CONFIG_FILE)) return {};
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    const source = process.env.CONFIG_JSON ? 'CONFIG_JSON' : CONFIG_FILE;
    console.warn(`[config] ignoring ${source}: ${e.message}`);
    return {};
  }
}

function configValue(key, defaultValue = null) {
  const value = rootConfig[key];
  if (value !== undefined && value !== null && value !== '') return value;
  return defaultValue;
}

function parseJsonObject(value) {
  if (!value) return {};
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    console.warn(`[config] invalid JSON object: ${e.message}`);
    return {};
  }
}

function parseAuthorizedUsers(value) {
  if (!value) return [];
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed)
      ? parsed.map(user => String(user).trim().toLowerCase()).filter(Boolean)
      : [];
  } catch (e) {
    console.warn(`[config] invalid adminUsers JSON: ${e.message}`);
    return [];
  }
}

function googleClientId() {
  return CONFIG.googleClientId;
}

function adminUsers() {
  return new Set(CONFIG.adminUsers);
}

function parseAdminTestTokens() {
  if (process.env.NODE_ENV !== 'test') return {};
  return CONFIG.adminTestTokens;
}

const googleClients = new Map();

function googleClientFor(clientId) {
  if (!googleClients.has(clientId)) {
    googleClients.set(clientId, new OAuth2Client(clientId));
  }
  return googleClients.get(clientId);
}

function bearerToken(req) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function parseCookies(req) {
  const header = req.get('cookie') || '';
  return Object.fromEntries(header
    .split(';')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => {
      const index = part.indexOf('=');
      if (index === -1) return [part, ''];
      const key = part.slice(0, index);
      const value = part.slice(index + 1);
      try {
        return [key, decodeURIComponent(value)];
      } catch {
        return [key, value];
      }
    }));
}

function signSessionPayload(payload) {
  return createHmac('sha256', CONFIG.sessionSecret)
    .update(payload)
    .digest('base64url');
}

function createAdminSession(admin) {
  const expiresAt = Date.now() + ADMIN_SESSION_DURATION_MS;
  const payload = Buffer.from(JSON.stringify({
    email: admin.email,
    exp: expiresAt,
  })).toString('base64url');
  return {
    cookieValue: `${payload}.${signSessionPayload(payload)}`,
    expiresAt,
  };
}

function verifyAdminSessionCookie(req) {
  const value = parseCookies(req)[ADMIN_SESSION_COOKIE] || '';
  const [payload, signature] = value.split('.');
  if (!payload || !signature) return null;

  const expected = signSessionPayload(payload);
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) {
    return null;
  }

  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const email = String(session.email || '').trim().toLowerCase();
    if (!email || !session.exp || Date.now() > Number(session.exp)) return null;
    const users = adminUsers();
    if (users.size === 0 || !users.has(email)) return null;
    return { email, emailVerified: true, expiresAt: Number(session.exp) };
  } catch {
    return null;
  }
}

function adminCookieOptions(req) {
  return {
    httpOnly: true,
    secure: req.secure || req.get('x-forwarded-proto') === 'https',
    sameSite: 'lax',
    maxAge: ADMIN_SESSION_DURATION_MS,
    path: '/',
  };
}

function setAdminSessionCookie(req, res, admin) {
  const session = createAdminSession(admin);
  res.cookie(ADMIN_SESSION_COOKIE, session.cookieValue, adminCookieOptions(req));
  return session;
}

function clearAdminSessionCookie(req, res) {
  res.clearCookie(ADMIN_SESSION_COOKIE, {
    httpOnly: true,
    secure: req.secure || req.get('x-forwarded-proto') === 'https',
    sameSite: 'lax',
    path: '/',
  });
}

function assertAuthorizedAdmin(admin) {
  const users = adminUsers();
  return admin?.emailVerified && admin.email && users.size > 0 && users.has(admin.email);
}

async function verifyAdminToken(token) {
  const testTokens = parseAdminTestTokens();
  if (testTokens[token]) {
    return { email: String(testTokens[token]).trim().toLowerCase(), emailVerified: true };
  }

  const clientId = googleClientId();
  if (!clientId) {
    throw Object.assign(new Error('Google Sign-In is not configured.'), { statusCode: 503 });
  }

  const ticket = await googleClientFor(clientId).verifyIdToken({
    idToken: token,
    audience: clientId,
  });
  const payload = ticket.getPayload();
  return {
    email: String(payload?.email || '').trim().toLowerCase(),
    emailVerified: payload?.email_verified === true,
  };
}

async function requireAdmin(req, res, next) {
  try {
    const sessionAdmin = verifyAdminSessionCookie(req);
    if (sessionAdmin) {
      req.admin = sessionAdmin;
      return next();
    }

    const token = bearerToken(req);
    if (!token) return res.status(401).json({ error: 'Google sign-in is required.' });

    const admin = await verifyAdminToken(token);
    if (!assertAuthorizedAdmin(admin)) {
      return res.status(403).json({ error: 'Not authorized to manage crawl messages.' });
    }

    req.admin = admin;
    setAdminSessionCookie(req, res, admin);
    next();
  } catch (e) {
    const statusCode = e.statusCode || 401;
    res.status(statusCode).json({ error: e.message || 'Google sign-in failed.' });
  }
}

function requireAdminPage(req, res, next) {
  const admin = verifyAdminSessionCookie(req);
  if (!admin) return res.redirect('/admin');
  req.admin = admin;
  next();
}

function loadUserMessages() {
  try {
    if (!existsSync(CONFIG.messageFile)) return [];
    const parsed = JSON.parse(readFileSync(CONFIG.messageFile, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(m => m && typeof m === 'object' && typeof m.text === 'string')
      .map(m => ({
        id: String(m.id || ''),
        text: stripHtml(m.text).slice(0, 280),
        startDate: sanitizeMessageDate(m.startDate),
        endDate: sanitizeMessageDate(m.endDate),
        color: normalizeCssColor(m.color || ''),
        routeKeys: normalizeMessageRouteKeys(m.routeKeys),
        createdAt: m.createdAt || null,
        updatedAt: m.updatedAt || null,
      }))
      .filter(m => m.id && m.text);
  } catch (e) {
    console.warn(`[messages] ignoring persisted messages: ${e.message}`);
    return [];
  }
}

function normalizeMessageRouteKeys(value) {
  const allRouteKeys = Object.keys(FERRY_ROUTES);
  if (value === null || value === undefined || value === '') return allRouteKeys;
  const rawKeys = Array.isArray(value) ? value : String(value).split(',');
  const keys = [...new Set(rawKeys
    .map(key => String(key || '').trim().toLowerCase())
    .filter(key => FERRY_ROUTES[key]))];
  return keys.length ? keys : allRouteKeys;
}

function messageRouteKeysFromBody(body = {}) {
  const raw = body.routeKeys ?? body.routeKey ?? body.routes;
  if (raw === null || raw === undefined || raw === '') return Object.keys(FERRY_ROUTES);
  const rawKeys = Array.isArray(raw) ? raw : String(raw).split(',');
  const keys = [...new Set(rawKeys
    .map(key => String(key || '').trim().toLowerCase())
    .filter(Boolean))];
  if (!keys.length) {
    const error = new Error('At least one crawl message feed must be selected.');
    error.statusCode = 400;
    throw error;
  }
  const invalid = keys.find(key => !FERRY_ROUTES[key]);
  if (invalid) {
    const error = new Error(`Unknown crawl message feed: ${invalid}.`);
    error.statusCode = 400;
    throw error;
  }
  return keys;
}

function messageRouteKeyFromQuery(value) {
  const key = String(value || '').trim().toLowerCase();
  if (!key) return '';
  if (FERRY_ROUTES[key]) return key;
  const error = new Error(`Unknown crawl message feed: ${key}.`);
  error.statusCode = 400;
  throw error;
}

function userMessageAppliesToRoute(message = {}, routeKey = '') {
  if (!routeKey) return true;
  return normalizeMessageRouteKeys(message.routeKeys).includes(routeKey);
}

function sanitizeMessageDate(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() + 1 !== Number(month) ||
    date.getUTCDate() !== Number(day)
  ) {
    return null;
  }
  return text;
}

function messageScheduleFromBody(body = {}) {
  const startDate = sanitizeMessageDate(body.startDate);
  const endDate = sanitizeMessageDate(body.endDate);
  const color = normalizeCssColor(body.color || '');
  const routeKeys = messageRouteKeysFromBody(body);
  if (body.startDate && !startDate) {
    const error = new Error('Start date must use YYYY-MM-DD.');
    error.statusCode = 400;
    throw error;
  }
  if (body.endDate && !endDate) {
    const error = new Error('End date must use YYYY-MM-DD.');
    error.statusCode = 400;
    throw error;
  }
  if (startDate && endDate && startDate > endDate) {
    const error = new Error('Start date must be on or before end date.');
    error.statusCode = 400;
    throw error;
  }
  return { startDate, endDate, color, routeKeys };
}

function formatCalendarDate(d) {
  const s = d.toLocaleString('sv-SE', { timeZone: CONFIG.timezone });
  return s.slice(0, 10);
}

function isUserMessageActive(message, today = formatCalendarDate(new Date())) {
  if (message.startDate && today < message.startDate) return false;
  if (message.endDate && today > message.endDate) return false;
  return true;
}

function writeUserMessages(messages) {
  mkdirSync(CONFIG.dataDir, { recursive: true });
  writeFileSync(CONFIG.messageFile, JSON.stringify(messages, null, 2));
}

const DEFAULT_FERRY_ALERT_CONTEXTS = [
  {
    id: 'low-tide-loading-restrictions',
    query: 'Low Tide loading restrictions',
    additionalInfo: 'oversized/low-clearance vehicles may be delayed Jun 13-18',
  },
  {
    id: 'pets-on-washington-state-ferries-effective-may-20',
    query: 'Pets on Washington State Ferries effective May 20',
    additionalInfo: 'new pet areas/rules take effect July 1',
  },
  {
    id: 'construction-activity-at-clinton-terminal-june-8-july-3',
    query: 'Construction activity at Clinton terminal June 8 - July 3',
    additionalInfo: 'soil testing; operations continue',
  },
];

function normalizeAlertContext(entry = {}) {
  const query = stripHtml(entry.query ?? entry.title ?? '').slice(0, 160);
  const additionalInfo = stripHtml(entry.additionalInfo || '').slice(0, 220);
  const color = normalizeCssColor(entry.color || '');
  if (!query || !additionalInfo) return null;
  return {
    id: String(entry.id || randomUUID()),
    query,
    additionalInfo,
    color,
    createdAt: entry.createdAt || new Date().toISOString(),
    updatedAt: entry.updatedAt || entry.createdAt || new Date().toISOString(),
  };
}

function normalizeCssColor(value = '') {
  const color = stripHtml(value).slice(0, 80).trim();
  if (!color) return '';
  return /^[a-zA-Z0-9#(),.%\s/+_-]+$/.test(color) ? color : '';
}

function loadAlertContexts() {
  try {
    if (!existsSync(CONFIG.alertContextFile)) {
      return DEFAULT_FERRY_ALERT_CONTEXTS
        .map(entry => normalizeAlertContext(entry))
        .filter(Boolean);
    }
    const parsed = JSON.parse(readFileSync(CONFIG.alertContextFile, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('alert context file is not an array');
    return parsed.map(entry => normalizeAlertContext(entry)).filter(Boolean);
  } catch (e) {
    console.warn(`[alert-context] ignoring persisted alert contexts: ${e.message}`);
    return DEFAULT_FERRY_ALERT_CONTEXTS
      .map(entry => normalizeAlertContext(entry))
      .filter(Boolean);
  }
}

function writeAlertContexts(contexts) {
  mkdirSync(CONFIG.dataDir, { recursive: true });
  writeFileSync(CONFIG.alertContextFile, JSON.stringify(contexts, null, 2));
  clearCache('ferry_alerts');
  for (const route of Object.values(FERRY_ROUTES)) {
    clearCache(`${route.key}_ferry_alerts`);
  }
}

function ferryAlertContext(...messageParts) {
  const message = messageParts
    .map(part => String(part || '').trim())
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (!message) return {};
  return loadAlertContexts().find(entry => message.includes(entry.query.toLowerCase())) || {};
}

// ── Analytics: append-only page view and first-seen IP logs ─────────────
const analyticsSeenIps = loadAnalyticsSeenIps();
const analyticsGeoLookups = new Map();

function loadAnalyticsSeenIps() {
  try {
    if (!existsSync(CONFIG.analyticsSeenIpFile)) return new Set();
    const parsed = JSON.parse(readFileSync(CONFIG.analyticsSeenIpFile, 'utf8'));
    return new Set(Array.isArray(parsed) ? parsed.map(ip => String(ip)).filter(Boolean) : []);
  } catch (e) {
    console.warn(`[analytics] ignoring known IP file: ${e.message}`);
    return new Set();
  }
}

function writeAnalyticsSeenIps() {
  try {
    mkdirSync(dirname(CONFIG.analyticsSeenIpFile), { recursive: true });
    writeFileSync(CONFIG.analyticsSeenIpFile, JSON.stringify([...analyticsSeenIps].sort(), null, 2));
  } catch (e) {
    console.warn(`[analytics] could not persist known IPs: ${e.message}`);
  }
}

function analyticsLogDatePath(kind, now = new Date()) {
  const date = formatCalendarDate(now);
  const [year, month] = date.split('-');
  return join(CONFIG.analyticsDir, kind, year, month, `${date}.jsonl`);
}

function appendAnalyticsLog(kind, entry) {
  try {
    const file = analyticsLogDatePath(kind);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({
      recordedAt: new Date().toISOString(),
      ...entry,
    })}\n`);
  } catch (e) {
    console.warn(`[analytics] could not append ${kind} log: ${e.message}`);
  }
}

function listAnalyticsLogFiles(dir = CONFIG.analyticsDir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const filePath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listAnalyticsLogFiles(filePath));
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push(filePath);
    }
  }
  return files;
}

function readAnalyticsJsonLines(filePath) {
  try {
    return readFileSync(filePath, 'utf8')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch (e) {
    console.warn(`[analytics] could not read ${filePath}: ${e.message}`);
    return [];
  }
}

function recentAnalyticsEvents(limit = 200) {
  const boundedLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
  return allAnalyticsEvents().slice(0, boundedLimit);
}

function allAnalyticsEvents() {
  const files = listAnalyticsLogFiles()
    .map(filePath => {
      try {
        return { filePath, mtimeMs: statSync(filePath).mtimeMs };
      } catch {
        return { filePath, mtimeMs: 0 };
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const geoByIp = new Map();
  const events = [];
  for (const file of files) {
    for (const event of readAnalyticsJsonLines(file.filePath)) {
      if (event.event === 'ip_geo' && event.ip && event.geo) geoByIp.set(event.ip, event.geo);
      events.push({
        ...event,
        log: file.filePath.startsWith(CONFIG.analyticsDir)
          ? file.filePath.slice(CONFIG.analyticsDir.length + 1)
          : file.filePath,
      });
    }
  }
  return events
    .map(event => ({
      ...event,
      geo: event.geo || (event.ip ? geoByIp.get(event.ip) || null : null),
    }))
    .sort((a, b) => Date.parse(b.recordedAt || '') - Date.parse(a.recordedAt || ''));
}

function currentAnalyticsConnections(nowMs = Date.now()) {
  const CONNECTION_STALE_MS = 75 * 60 * 1000;
  const byView = new Map();
  for (const event of allAnalyticsEvents()) {
    if (!event.viewId || !['view_start', 'view_heartbeat', 'view_end'].includes(event.event)) continue;
    const recordedMs = Date.parse(event.recordedAt || '');
    if (!Number.isFinite(recordedMs)) continue;
    const existing = byView.get(event.viewId) || { first: event, last: event, firstMs: recordedMs, lastMs: recordedMs };
    if (recordedMs < existing.firstMs) {
      existing.first = event;
      existing.firstMs = recordedMs;
    }
    // JSONL order is event order. If start/end land in the same millisecond,
    // the later line must win or an already-ended view appears connected.
    if (recordedMs >= existing.lastMs) {
      existing.last = event;
      existing.lastMs = recordedMs;
    }
    byView.set(event.viewId, existing);
  }

  const connections = [...byView.values()]
    .filter(view => view.last.event !== 'view_end' && nowMs - view.lastMs <= CONNECTION_STALE_MS)
    .map(view => ({
      viewId: view.last.viewId,
      sessionId: view.last.sessionId || view.first.sessionId || '',
      page: view.last.page || view.first.page || '',
      ip: view.last.ip || view.first.ip || '',
      actor: view.last.actor || view.first.actor || 'public',
      adminEmail: view.last.adminEmail || view.first.adminEmail || null,
      startedAt: view.first.recordedAt,
      lastSeenAt: view.last.recordedAt,
      durationMs: Math.max(Number(view.last.elapsedMs) || 0, nowMs - view.firstMs),
      userAgent: view.last.userAgent || view.first.userAgent || '',
    }))
    .sort((a, b) => Date.parse(b.lastSeenAt || '') - Date.parse(a.lastSeenAt || ''));

  return {
    count: connections.length,
    listed: connections.length < 10,
    connections: connections.length < 10 ? connections : [],
  };
}

function clientIp(req) {
  const forwarded = String(req.get('x-forwarded-for') || '')
    .split(',')
    .map(part => part.trim())
    .find(Boolean);
  const raw = forwarded || req.ip || req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/, '');
}

function isPrivateIp(ip) {
  if (!ip || ip === '::1' || ip === '127.0.0.1' || ip === 'localhost') return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|169\.254\.)/.test(ip)) return true;
  if (/^(fc|fd|fe80):/i.test(ip)) return true;
  return false;
}

function analyticsAdmin(req) {
  const admin = verifyAdminSessionCookie(req);
  return admin ? { actor: 'admin', adminEmail: admin.email } : { actor: 'public', adminEmail: null };
}

function sanitizeAnalyticsPath(value) {
  const text = String(value || '').trim().slice(0, 240);
  return text.startsWith('/') ? text : '/';
}

function sanitizeAnalyticsId(value) {
  return String(value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

function analyticsEventFromBody(body = {}) {
  const event = String(body.event || '').trim();
  if (!['view_start', 'view_heartbeat', 'view_end'].includes(event)) {
    const error = new Error('Unsupported analytics event.');
    error.statusCode = 400;
    throw error;
  }
  return {
    event,
    page: sanitizeAnalyticsPath(body.page),
    sessionId: sanitizeAnalyticsId(body.sessionId),
    viewId: sanitizeAnalyticsId(body.viewId),
    elapsedMs: Math.max(0, Math.min(30 * 24 * 60 * 60 * 1000, Number(body.elapsedMs) || 0)),
    userAgent: String(body.userAgent || '').slice(0, 240),
  };
}

async function geolocateIp(ip) {
  if (!CONFIG.analyticsGeoUrl || isPrivateIp(ip)) return null;
  const url = CONFIG.analyticsGeoUrl.replace('{ip}', encodeURIComponent(ip));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return {
      city: data.city || null,
      region: data.region || data.region_code || null,
      country: data.country_name || data.country || null,
      latitude: typeof data.latitude === 'number' ? data.latitude : null,
      longitude: typeof data.longitude === 'number' ? data.longitude : null,
      org: data.org || data.asn || null,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function recordFirstSeenIp(req, actorInfo) {
  const ip = clientIp(req);
  if (!ip || analyticsSeenIps.has(ip)) return;
  analyticsSeenIps.add(ip);
  writeAnalyticsSeenIps();
  appendAnalyticsLog('ips', {
    event: 'ip_seen',
    ip,
    privateIp: isPrivateIp(ip),
    actor: actorInfo.actor,
    adminEmail: actorInfo.adminEmail,
    userAgent: String(req.get('user-agent') || '').slice(0, 240),
  });
  if (isPrivateIp(ip) || analyticsGeoLookups.has(ip)) return;
  const lookup = geolocateIp(ip)
    .then(geo => appendAnalyticsLog('ips', {
      event: 'ip_geo',
      ip,
      geo,
    }))
    .catch(e => appendAnalyticsLog('ips', {
      event: 'ip_geo_error',
      ip,
      error: e.message,
    }))
    .finally(() => analyticsGeoLookups.delete(ip));
  analyticsGeoLookups.set(ip, lookup);
}

function analyticsScriptHtml() {
  return `<script>
(() => {
  const endpoint = '/api/analytics/view';
  const sessionKey = 'whidbey-dashboard-analytics-session';
  let sessionId = localStorage.getItem(sessionKey);
  if (!sessionId) {
    sessionId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(36).slice(2);
    localStorage.setItem(sessionKey, sessionId);
  }
  const viewId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(36).slice(2);
  const startedAt = Date.now();
  function payload(event) {
    return JSON.stringify({
      event,
      page: location.pathname + location.search.slice(0, 200),
      sessionId,
      viewId,
      elapsedMs: Date.now() - startedAt,
      userAgent: navigator.userAgent
    });
  }
  function send(event, beacon = false) {
    const body = payload(event);
    if (beacon && navigator.sendBeacon) {
      navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }));
      return;
    }
    fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, credentials: 'same-origin', keepalive: beacon }).catch(() => {});
  }
  send('view_start');
  setInterval(() => send('view_heartbeat'), 60 * 60 * 1000);
  addEventListener('pagehide', () => send('view_end', true));
})();
</script>`;
}

function injectAnalyticsScript(html) {
  if (html.includes('/api/analytics/view')) return html;
  const script = analyticsScriptHtml();
  return html.includes('</body>') ? html.replace('</body>', `${script}\n</body>`) : `${html}\n${script}`;
}

// ── Fetch with retry ────────────────────────────────────────────────────
async function fetchWithRetry(url, options = {}, retries = 1) {
  const { timeoutMs = 8000, ...fetchOptions } = options;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...fetchOptions, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  } catch (err) {
    const message = err.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : err.message;
    if (retries > 0) {
      console.warn(`[retry] ${url} — ${message}`);
      await new Promise(r => setTimeout(r, 1000));
      return fetchWithRetry(url, options, retries - 1);
    }
    throw new Error(message);
  } finally {
    clearTimeout(timeout);
  }
}

// Like fetchWithRetry, but the timeout also covers reading the JSON body, so a
// response that stalls mid-body cannot hang the caller forever.
async function fetchJsonWithRetry(url, options = {}, retries = 1) {
  const { timeoutMs = 8000, ...fetchOptions } = options;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...fetchOptions, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    const message = err.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : err.message;
    if (retries > 0) {
      console.warn(`[retry] ${url} — ${message}`);
      await new Promise(r => setTimeout(r, 1000));
      return fetchJsonWithRetry(url, options, retries - 1);
    }
    throw new Error(message);
  } finally {
    clearTimeout(timeout);
  }
}

function withDeadline(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

const wsfFetchesInFlight = new Map();
const wsfFetchAttempts = new Map();

function stableJson(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return JSON.stringify(value);
  }
  return JSON.stringify(Object.keys(value).sort().reduce((out, key) => {
    out[key] = value[key];
    return out;
  }, {}));
}

function wsfRequestPath(url) {
  try {
    const parsed = new URL(url);
    return parsed.pathname;
  } catch {
    return '';
  }
}

function wsfRawCacheKey(api, params = {}) {
  return `wsf_raw:${api}:${stableJson(params)}`;
}

function wsfRawLogFileForMs(ms = Date.now()) {
  const date = ferryHistoryDateForMs(ms);
  const [year, month] = date.split('-');
  return join(CONFIG.wsfRawLogDir, year, month, `${date}-wsfdata.jsonl`);
}

function appendWsfRawLog(entry) {
  const recordedMs = Date.parse(entry?.recordedAt || '');
  const logFile = wsfRawLogFileForMs(Number.isFinite(recordedMs) ? recordedMs : Date.now());
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
  } catch (e) {
    console.warn(`[wsf-raw-log] failed to append ${logFile}: ${e.message}`);
  }
}

async function fetchWsfJson(api, params, url) {
  const startedAt = Date.now();
  const request = {
    api,
    params,
    path: wsfRequestPath(url),
  };

  try {
    const response = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, 0);
    const data = await response.json();
    appendWsfRawLog({
      recordedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      request,
      http: {
        status: response.status,
        statusText: response.statusText,
      },
      response: data,
    });
    return data;
  } catch (e) {
    appendWsfRawLog({
      recordedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      request,
      error: e.message,
    });
    throw e;
  }
}

async function cachedWsfJson(api, params, url) {
  const cacheKey = wsfRawCacheKey(api, params);
  const hit = getCached(cacheKey);
  if (hit) return hit.data;

  const inFlight = wsfFetchesInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const stale = getStale(cacheKey);
  const now = Date.now();
  const attempt = wsfFetchAttempts.get(cacheKey);
  if (attempt && now < attempt.nextAllowedAt) {
    if (stale) return stale.data;
    throw new Error(`WSF ${api} request is rate-limited until ${new Date(attempt.nextAllowedAt).toISOString()}`);
  }

  wsfFetchAttempts.set(cacheKey, { nextAllowedAt: now + WSF_API_MIN_INTERVAL_MS });
  const pending = fetchWsfJson(api, params, url)
    .then(data => {
      setCache(cacheKey, data, WSF_API_MIN_INTERVAL_MS);
      return data;
    })
    .catch(e => {
      if (stale) return stale.data;
      throw e;
    })
    .finally(() => {
      wsfFetchesInFlight.delete(cacheKey);
    });
  wsfFetchesInFlight.set(cacheKey, pending);
  return pending;
}

// ── Cache-aware handler factory ────────────────────────────────────────
function cachedEndpoint(cacheKey, ttlMs, fetcher) {
  return async (req, res) => {
    const hit = getCached(cacheKey);
    if (hit) {
      return res.json(hit.data);
    }
    try {
      const data = await fetcher(req);
      setCache(cacheKey, data, ttlMs);
      res.json(data);
    } catch (e) {
      const stale = getStale(cacheKey);
      if (stale) {
        console.warn(`[stale] serving stale ${cacheKey}: ${e.message}`);
        const ageMin = Math.round((Date.now() - stale.cachedAt) / 60000);
        return res.json({ ...stale.data, _stale: true, _staleAgeMinutes: ageMin, _sourceError: e.message });
      }
      res.status(500).json({ error: e.message });
    }
  };
}

const backgroundRefreshes = new Map();

function refreshCacheInBackground(cacheKey, ttlMs, fetcher, req) {
  if (backgroundRefreshes.has(cacheKey)) return backgroundRefreshes.get(cacheKey);
  const refresh = (async () => {
    try {
      const data = await withDeadline(fetcher(req), BACKGROUND_REFRESH_TIMEOUT_MS, `refresh of ${cacheKey}`);
      setCache(cacheKey, data, ttlMs);
    } catch (e) {
      console.warn(`[stale] background refresh failed for ${cacheKey}: ${e.message}`);
    } finally {
      backgroundRefreshes.delete(cacheKey);
    }
  })();
  backgroundRefreshes.set(cacheKey, refresh);
  return refresh;
}

function cachedEndpointStaleWhileRefresh(cacheKey, ttlMs, fetcher, isUsableCacheEntry = () => true, decorate = data => data) {
  return async (req, res) => {
    const hit = getCached(cacheKey);
    if (hit && isUsableCacheEntry(hit)) {
      return res.json(decorate(hit.data, hit));
    }

    const stale = getStale(cacheKey);
    if (stale && isUsableCacheEntry(stale)) {
      refreshCacheInBackground(cacheKey, ttlMs, fetcher, req);
      const ageMin = Math.round((Date.now() - stale.cachedAt) / 60000);
      return res.json(decorate({ ...stale.data, _stale: true, _staleAgeMinutes: ageMin, _refreshing: true }, stale));
    }

    try {
      const data = await fetcher(req);
      setCache(cacheKey, data, ttlMs);
      res.json(decorate(data, getStale(cacheKey)));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  };
}

function noCacheHtmlResponses(res) {
  res.set('Cache-Control', 'no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
}

function sendHtmlPage(res, fileName, options = {}) {
  let html = readFileSync(join(__dirname, 'public', fileName), 'utf8');
  if (options.route) {
    const routeScript = `<script>window.__FERRY_ROUTE__=${JSON.stringify(ferryRouteClientConfig(options.route))};</script>`;
    const moduleScriptTag = '<script type="module">';
    if (html.includes(moduleScriptTag)) {
      html = html.replace(moduleScriptTag, `${routeScript}\n${moduleScriptTag}`);
    } else {
      html = html.replace('<script>', `${routeScript}\n  <script>`);
    }
  }
  noCacheHtmlResponses(res);
  res.type('html').send(injectAnalyticsScript(html));
}

app.get(['/', '/index.html'], (req, res) => {
  sendHtmlPage(res, 'index.html');
});

app.get('/ferry-history.html', (req, res) => {
  sendHtmlPage(res, 'ferry-history.html');
});

app.get('/estimate.html', (req, res) => {
  sendHtmlPage(res, 'estimate.html');
});

app.get('/admin.html', (req, res) => {
  sendHtmlPage(res, 'admin.html');
});

app.use(express.static(join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) noCacheHtmlResponses(res);
  },
}));

function sendRoutePage(res, fileName, route) {
  sendHtmlPage(res, fileName, { route });
}

app.get('/admin', (req, res) => {
  sendHtmlPage(res, 'admin.html');
});

app.get('/admin/tracking', requireAdminPage, (req, res) => {
  sendHtmlPage(res, 'tracking.html');
});

app.get('/api/admin/session', (req, res) => {
  const admin = verifyAdminSessionCookie(req);
  if (!admin) return res.status(401).json({ signedIn: false });
  res.json({
    signedIn: true,
    admin: { email: admin.email },
    expiresAt: new Date(admin.expiresAt).toISOString(),
  });
});

app.post('/api/admin/session', async (req, res) => {
  try {
    const token = bearerToken(req);
    if (!token) return res.status(401).json({ error: 'Google sign-in is required.' });

    const admin = await verifyAdminToken(token);
    if (!assertAuthorizedAdmin(admin)) {
      return res.status(403).json({ error: 'Not authorized to manage crawl messages.' });
    }

    const session = setAdminSessionCookie(req, res, admin);
    res.status(201).json({
      signedIn: true,
      admin: { email: admin.email },
      expiresAt: new Date(session.expiresAt).toISOString(),
    });
  } catch (e) {
    const statusCode = e.statusCode || 401;
    res.status(statusCode).json({ error: e.message || 'Google sign-in failed.' });
  }
});

app.delete('/api/admin/session', (req, res) => {
  clearAdminSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/analytics/recent', requireAdmin, (req, res) => {
  res.json({
    currentConnections: currentAnalyticsConnections(),
    events: recentAnalyticsEvents(req.query.limit),
  });
});

app.get('/api/messages', (req, res) => {
  const respond = () => {
    let routeKey;
    try {
      routeKey = messageRouteKeyFromQuery(req.query.route);
    } catch (e) {
      return res.status(e.statusCode || 400).json({ error: e.message });
    }
    const messages = loadUserMessages()
      .filter(message => userMessageAppliesToRoute(message, routeKey));
    res.json({
      messages: req.query.includeInactive ? messages : messages.filter(message => isUserMessageActive(message)),
    });
  };
  if (req.query.includeInactive) return requireAdmin(req, res, respond);
  respond();
});

app.post('/api/messages', requireAdmin, (req, res) => {
  const text = stripHtml(req.body?.text || '').slice(0, 280);
  if (!text) return res.status(400).json({ error: 'Message text is required.' });
  let schedule;
  try {
    schedule = messageScheduleFromBody(req.body);
  } catch (e) {
    return res.status(e.statusCode || 400).json({ error: e.message });
  }

  const messages = loadUserMessages();
  const now = new Date().toISOString();
  const message = {
    id: randomUUID(),
    text,
    ...schedule,
    createdAt: now,
    updatedAt: now,
  };
  messages.push(message);
  writeUserMessages(messages);
  res.status(201).json({ message });
});

app.put('/api/messages/:id', requireAdmin, (req, res) => {
  const text = stripHtml(req.body?.text || '').slice(0, 280);
  if (!text) return res.status(400).json({ error: 'Message text is required.' });
  let schedule;
  try {
    schedule = messageScheduleFromBody(req.body);
  } catch (e) {
    return res.status(e.statusCode || 400).json({ error: e.message });
  }

  const messages = loadUserMessages();
  const index = messages.findIndex(m => m.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Message not found.' });

  const next = {
    ...messages[index],
    text,
    ...schedule,
    updatedAt: new Date().toISOString(),
  };
  messages[index] = next;
  writeUserMessages(messages);
  res.json({ message: next, messages });
});

app.delete('/api/messages/:id', requireAdmin, (req, res) => {
  const messages = loadUserMessages();
  const next = messages.filter(m => m.id !== req.params.id);
  if (next.length === messages.length) {
    return res.status(404).json({ error: 'Message not found.' });
  }
  writeUserMessages(next);
  res.json({ ok: true, messages: next });
});

app.get('/api/alert-contexts', (req, res) => {
  res.json({ contexts: loadAlertContexts() });
});

app.post('/api/alert-contexts', requireAdmin, (req, res) => {
  const now = new Date().toISOString();
  const context = normalizeAlertContext({
    id: randomUUID(),
    query: req.body?.query ?? req.body?.title,
    additionalInfo: req.body?.additionalInfo,
    color: req.body?.color,
    createdAt: now,
    updatedAt: now,
  });
  if (!context) return res.status(400).json({ error: 'Alert query and parenthetical text are required.' });

  const contexts = loadAlertContexts();
  if (contexts.some(entry => entry.query.toLowerCase() === context.query.toLowerCase())) {
    return res.status(409).json({ error: 'Alert context already exists for that query.' });
  }
  contexts.push(context);
  writeAlertContexts(contexts);
  res.status(201).json({ context, contexts });
});

app.put('/api/alert-contexts/:id', requireAdmin, (req, res) => {
  const contexts = loadAlertContexts();
  const index = contexts.findIndex(entry => entry.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Alert context not found.' });

  const now = new Date().toISOString();
  const next = normalizeAlertContext({
    ...contexts[index],
    query: req.body?.query ?? req.body?.title,
    additionalInfo: req.body?.additionalInfo,
    color: req.body?.color,
    updatedAt: now,
  });
  if (!next) return res.status(400).json({ error: 'Alert query and parenthetical text are required.' });
  if (contexts.some((entry, i) => i !== index && entry.query.toLowerCase() === next.query.toLowerCase())) {
    return res.status(409).json({ error: 'Alert context already exists for that query.' });
  }

  contexts[index] = next;
  writeAlertContexts(contexts);
  res.json({ context: next, contexts });
});

app.delete('/api/alert-contexts/:id', requireAdmin, (req, res) => {
  const contexts = loadAlertContexts();
  const next = contexts.filter(entry => entry.id !== req.params.id);
  if (next.length === contexts.length) {
    return res.status(404).json({ error: 'Alert context not found.' });
  }
  writeAlertContexts(next);
  res.json({ ok: true, contexts: next });
});

function routeHasBothTerminals(value = {}, route = DEFAULT_FERRY_ROUTE) {
  const terminals = new Set([value.DepartingTerminalID, value.ArrivingTerminalID]);
  return terminals.has(route.primary.id) && terminals.has(route.secondary.id);
}

function numericTerminalId(value) {
  if (value === null || value === undefined || value === '') return null;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function ferrySampleTerminalIds(sample = {}) {
  return [
    sample.DepartingTerminalID,
    sample.ArrivingTerminalID,
    sample.departingTerminalId,
    sample.arrivingTerminalId,
  ]
    .map(numericTerminalId)
    .filter(id => id !== null);
}

function ferrySampleAppliesToRoute(sample = {}, route = DEFAULT_FERRY_ROUTE) {
  const sampleTerminalIds = ferrySampleTerminalIds(sample);
  if (!sampleTerminalIds.length) return true;
  const routeTerminalIds = new Set([route.primary.id, route.secondary.id]);
  return sampleTerminalIds.every(id => routeTerminalIds.has(id));
}

function filterFerrySamplesForRoute(samples, route = DEFAULT_FERRY_ROUTE) {
  return Array.isArray(samples)
    ? samples.filter(sample => ferrySampleAppliesToRoute(sample, route))
    : [];
}

// ── Tides (hi/lo, 3 days) ─────────────────────────────────────────────
async function fetchNoaaTidePredictions(route = DEFAULT_FERRY_ROUTE) {
  const today = new Date();
  // Include yesterday so early-morning displays have a previous tide event for
  // current-height/thermometer interpolation before today's first high/low.
  const begin = formatDate(new Date(today.getTime() - 86400000));
  const end = formatDate(new Date(today.getTime() + 3 * 86400000));
  const url = `${CONFIG.noaaBaseUrl}/api/prod/datagetter` +
    `?begin_date=${begin}&end_date=${end}` +
    `&station=${route.tides.station}` +
    `&product=predictions&datum=MLLW&time_zone=lst_ldt` +
    `&interval=hilo&units=english&application=whidbey_dashboard&format=json`;
  const r = await fetchWithRetry(url);
  const data = await r.json();
  if (data.error) throw new Error(data.error.message || 'NOAA returned error');
  if (!data.predictions) throw new Error('NOAA returned no predictions');
  return data;
}

function normalizeTidePredictions(data) {
  // Stamp each prediction with explicit Pacific offset so clients parse unambiguously
  const offset = pacificOffset();
  const predictions = data.predictions.map(p => {
    const raw = String(p.t || '');
    const t = raw.includes('T') && /[+-]\d\d:\d\d$/.test(raw)
      ? raw
      : raw.replace(' ', 'T') + ':00' + offset;
    return { ...p, t };
  });
  return { ...data, predictions };
}

function tideEventFakeUtcMs(t) {
  const local = String(t || '').replace(' ', 'T').slice(0, 16);
  return new Date(`${local}:00Z`).getTime();
}

function buildHourlyTideData(data) {
  const normalized = normalizeTidePredictions(data);
  const events = normalized.predictions
    .map(p => ({ t: tideEventFakeUtcMs(p.t), v: parseFloat(p.v) }))
    .filter(p => Number.isFinite(p.t) && Number.isFinite(p.v))
    .sort((a, b) => a.t - b.t);
  if (!events.length) throw new Error('NOAA returned no usable tide predictions');

  const offset = pacificOffset();
  const predictions = [];
  const nowPac = new Date().toLocaleString('sv-SE', { timeZone: CONFIG.timezone });
  const startMs = new Date(nowPac.slice(0, 13) + ':00:00Z').getTime();
  const endMs = Math.min(startMs + 72 * 3600 * 1000, events[events.length - 1].t);

  for (let ms = startMs; ms <= endMs; ms += 3600 * 1000) {
    let before = null, after = null;
    for (let i = 0; i < events.length; i++) {
      if (events[i].t <= ms) before = events[i];
      if (events[i].t > ms && !after) after = events[i];
    }
    if (!before && !after) continue;
    let v;
    if (before && after) {
      const t = (ms - before.t) / (after.t - before.t);
      v = before.v + (after.v - before.v) * (1 - Math.cos(Math.PI * t)) / 2;
    } else {
      v = (before || after).v;
    }
    const dt = new Date(ms);
    const tStr = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth()+1).padStart(2,'0')}-${String(dt.getUTCDate()).padStart(2,'0')}` +
      `T${String(dt.getUTCHours()).padStart(2,'0')}:${String(dt.getUTCMinutes()).padStart(2,'0')}:00${offset}`;
    predictions.push({ t: tStr, v: v.toFixed(3) });
  }

  return { predictions, interpolated: true };
}

function tidesEndpoint(route = DEFAULT_FERRY_ROUTE) {
  return withTideSurgeResponse(route, cachedEndpoint(route.tides.cacheKey, TIDE_CACHE_MS, async () => {
  const data = await fetchNoaaTidePredictions(route);
  return normalizeTidePredictions(data);
  }));
}

// ── Tides (hourly interpolated, 72h) — for sparkline graph ──────────────
// Some stations are subordinate stations (hi/lo only).
// We generate smooth hourly points via cosine interpolation between hi/lo events.
function tidesHourlyEndpoint(route = DEFAULT_FERRY_ROUTE) {
  const cacheKey = `${route.tides.cacheKey}_hourly`;
  return withTideSurgeResponse(route, async (req, res) => {
    const hit = getCached(cacheKey);
    if (hit) return res.json(hit.data);

    try {
      const data = buildHourlyTideData(await fetchNoaaTidePredictions(route));
      setCache(cacheKey, data, TIDE_CACHE_MS);
      return res.json(data);
    } catch (e) {
      const staleHilo = getStale(route.tides.cacheKey);
      if (staleHilo?.data?.predictions) {
        console.warn(`[stale] deriving ${cacheKey} from stale ${route.tides.cacheKey}: ${e.message}`);
        const ageMin = Math.round((Date.now() - staleHilo.cachedAt) / 60000);
        const data = buildHourlyTideData(staleHilo.data);
        return res.json({ ...data, _stale: true, _staleAgeMinutes: ageMin, _derivedFromStaleHighLow: true, _sourceError: e.message });
      }

      const stale = getStale(cacheKey);
      if (stale) {
        console.warn(`[stale] serving stale ${cacheKey}: ${e.message}`);
        const ageMin = Math.round((Date.now() - stale.cachedAt) / 60000);
        return res.json({ ...stale.data, _stale: true, _staleAgeMinutes: ageMin, _sourceError: e.message });
      }
      res.status(500).json({ error: e.message });
    }
  });
}

// ── Tide surge: measured minus predicted water level at a real gauge ───
// Hansville (subordinate) has predictions but no gauge, so the chart borrows
// the difference between measured and predicted water level at Seattle.
function tideSurgeCacheKey(route) {
  return `${route.tides.cacheKey}_surge`;
}

function tideSurgeEndpoint(route = DEFAULT_FERRY_ROUTE) {
  return cachedEndpointStaleWhileRefresh(tideSurgeCacheKey(route), TIDE_SURGE_CACHE_MS, () => fetchTideSurge(route));
}

function refreshTideSurge(route) {
  return refreshCacheInBackground(tideSurgeCacheKey(route), TIDE_SURGE_CACHE_MS, () => fetchTideSurge(route));
}

// The server polls the gauge on its own every 6 minutes, so a page always
// gets a current offset. A failed poll keeps the last good reading, which
// stays in use until it is older than TIDE_SURGE_MAX_AGE_MS.
function keepTideSurgeFresh() {
  for (const route of Object.values(FERRY_ROUTES)) {
    if (!route.tides.surgeStation) continue;
    const entry = getStale(tideSurgeCacheKey(route));
    if (!entry || Date.now() > entry.expiresAt) refreshTideSurge(route);
  }
}

// The gauge offset to apply now, or null if there is no reading within
// TIDE_SURGE_MAX_AGE_MS.
function currentTideSurge(route, now = Date.now()) {
  const data = getStale(tideSurgeCacheKey(route))?.data;
  const latestMs = Date.parse(data?.latest?.t || '');
  if (!Number.isFinite(latestMs) || now - latestMs > TIDE_SURGE_MAX_AGE_MS) return null;
  const residuals = (data.residuals || [])
    .map(r => ({ ms: Date.parse(r.t), ft: Number(r.residualFt) }))
    .filter(r => Number.isFinite(r.ms) && Number.isFinite(r.ft))
    .sort((a, b) => a.ms - b.ms);
  return {
    station: data.station,
    offsetFt: Number(data.latest.residualFt),
    observedAt: data.latest.t,
    ageMinutes: Math.round((now - latestMs) / 60000),
    residuals,
    latestMs,
  };
}

// Up to the latest reading, the offset measured at that time; after it, the
// latest offset.
function tideSurgeOffsetAt(ms, surge) {
  if (ms >= surge.latestMs || !surge.residuals.length) return surge.offsetFt;
  let offset = surge.residuals[0].ft;
  for (const r of surge.residuals) {
    if (r.ms > ms) break;
    offset = r.ft;
  }
  return offset;
}

// Attach the current gauge offset to a tide response: `surge` says what is
// applied (null when there is no usable reading) and each prediction gains
// `estV`, the prediction plus the offset. Computed per response, so a cached
// prediction set always carries the latest offset.
// Current predicted height, cosine-interpolated between the hi/lo events on
// either side of now, and whether the tide is rising. Null outside the data.
function tideNowFromEvents(predictions, nowMs = Date.now()) {
  const events = predictions
    .map(p => ({ ms: Date.parse(p.t), v: Number(p.v), type: p.type }))
    .filter(e => Number.isFinite(e.ms) && Number.isFinite(e.v))
    .sort((a, b) => a.ms - b.ms);
  const nextIndex = events.findIndex(e => e.ms > nowMs);
  if (nextIndex <= 0) return null;
  const last = events[nextIndex - 1];
  const next = events[nextIndex];
  const t = Math.min(1, Math.max(0, (nowMs - last.ms) / (next.ms - last.ms)));
  return {
    predictedFt: last.v + (next.v - last.v) * (1 - Math.cos(Math.PI * t)) / 2,
    rising: next.type === 'H',
  };
}

// For a hi/lo response: "Now" as the page shows it — predicted height, the
// gauge offset and the adjusted height (both null without a usable reading).
function tideNowSummary(predictions, surge, nowMs = Date.now()) {
  const current = tideNowFromEvents(predictions, nowMs);
  if (!current) return null;
  const round = v => Math.round(v * 100) / 100;
  const offsetFt = surge ? surge.offsetFt : null;
  return {
    at: new Date(nowMs).toISOString(),
    predictedFt: round(current.predictedFt),
    offsetFt,
    adjustedFt: offsetFt === null ? null : round(current.predictedFt + offsetFt),
    rising: current.rising,
  };
}

function addTideSurge(data, route) {
  if (!data || !Array.isArray(data.predictions)) return data;
  const surge = currentTideSurge(route);
  const isHighLow = data.predictions.some(p => p.type === 'H' || p.type === 'L');
  if (isHighLow) data = { ...data, now: tideNowSummary(data.predictions, surge) };
  if (!surge) return { ...data, surge: null };
  return {
    ...data,
    surge: {
      station: surge.station,
      offsetFt: surge.offsetFt,
      observedAt: surge.observedAt,
      ageMinutes: surge.ageMinutes,
    },
    predictions: data.predictions.map(p => {
      const v = Number(p.v);
      const ms = Date.parse(p.t);
      if (!Number.isFinite(v) || !Number.isFinite(ms)) return p;
      return { ...p, estV: (v + tideSurgeOffsetAt(ms, surge)).toFixed(3) };
    }),
  };
}

function withTideSurgeResponse(route, handler) {
  return async (req, res) => {
    // Right after startup there may be no reading yet: wait briefly for the
    // first one so the page's first draw includes the offset.
    if (route.tides.surgeStation && !currentTideSurge(route)) {
      await withDeadline(refreshTideSurge(route), TIDE_SURGE_WAIT_MS, 'tide surge refresh').catch(() => {});
    }
    const json = res.json.bind(res);
    res.json = data => json(addTideSurge(data, route));
    return handler(req, res);
  };
}

function noaaLocalStamp(date) {
  // "YYYYMMDD HH:MM" in Pacific time, as NOAA's begin_date/end_date expect.
  const iso = formatInTimeZoneWithOffset(date, CONFIG.timezone);
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)} ${iso.slice(11, 16)}`;
}

async function fetchNoaaSeries(station, product, beginMs, endMs) {
  const url = `${CONFIG.noaaBaseUrl}/api/prod/datagetter` +
    `?begin_date=${encodeURIComponent(noaaLocalStamp(new Date(beginMs)))}` +
    `&end_date=${encodeURIComponent(noaaLocalStamp(new Date(endMs)))}` +
    `&station=${station}&product=${product}&datum=MLLW&time_zone=lst_ldt` +
    (product === 'predictions' ? '&interval=6' : '') +
    `&units=english&application=whidbey_dashboard&format=json`;
  const data = await fetchJsonWithRetry(url);
  if (data.error) throw new Error(data.error.message || `NOAA ${product} error`);
  return product === 'predictions' ? (data.predictions || []) : (data.data || []);
}

async function fetchTideSurge(route = DEFAULT_FERRY_ROUTE, now = Date.now()) {
  const station = route.tides.surgeStation;
  if (!station) throw new Error('No tide surge station configured');
  const beginMs = now - TIDE_SURGE_LOOKBACK_MS;
  const [measured, predicted] = await Promise.all([
    fetchNoaaSeries(station, 'water_level', beginMs, now),
    fetchNoaaSeries(station, 'predictions', beginMs, now),
  ]);
  return buildTideSurge(route, measured, predicted);
}

// Pair measured and predicted levels by identical timestamp.
function buildTideSurge(route, measured, predicted) {
  const predictedByTime = new Map(predicted.map(p => [p.t, Number(p.v)]));
  const offset = pacificOffset();
  const residuals = [];
  for (const reading of measured) {
    const measuredFt = Number(reading.v);
    const predictedFt = predictedByTime.get(reading.t);
    if (reading.v === '' || !Number.isFinite(measuredFt) || !Number.isFinite(predictedFt)) continue;
    residuals.push({
      t: String(reading.t).replace(' ', 'T') + ':00' + offset,
      measuredFt,
      predictedFt,
      residualFt: Math.round((measuredFt - predictedFt) * 100) / 100,
      quality: reading.q || null,
    });
  }
  if (!residuals.length) throw new Error(`NOAA returned no measured water level at ${route.tides.surgeLabel || route.tides.surgeStation}`);
  return {
    source: 'NOAA CO-OPS',
    station: { id: route.tides.surgeStation, label: route.tides.surgeLabel || route.tides.surgeStation },
    latest: residuals[residuals.length - 1],
    residuals,
  };
}

// ── Seawater temperature (observed NOAA CO-OPS station) ────────────────
function seawaterTemperatureEndpoint(route = DEFAULT_FERRY_ROUTE) {
  return cachedEndpoint(route.seawater.cacheKey, SEAWATER_TEMPERATURE_CACHE_MS, async () => {
    return fetchNoaaSeawaterTemperature(route);
  });
}

async function fetchNoaaSeawaterTemperature(route = DEFAULT_FERRY_ROUTE) {
  if (!route.seawater) throw new Error('Seawater temperature is not configured for this route');
  const url = `${CONFIG.noaaBaseUrl}/api/prod/datagetter` +
    `?date=latest&station=${route.seawater.station}` +
    `&product=water_temperature&units=english&time_zone=lst_ldt` +
    `&application=whidbey_dashboard&format=json`;
  const r = await fetchWithRetry(url);
  const data = await r.json();
  if (data.error) throw new Error(data.error.message || 'NOAA returned error');
  const reading = Array.isArray(data.data) ? data.data[0] : null;
  const temperatureF = Number(reading?.v);
  if (!reading?.t || !Number.isFinite(temperatureF)) {
    throw new Error('NOAA returned no seawater temperature reading');
  }
  return {
    source: 'NOAA CO-OPS',
    station: {
      id: String(data.metadata?.id || route.seawater.station),
      name: String(data.metadata?.name || route.seawater.label),
      label: route.seawater.label,
      lat: data.metadata?.lat ? Number(data.metadata.lat) : null,
      lon: data.metadata?.lon ? Number(data.metadata.lon) : null,
    },
    temperatureF,
    observedAt: reading.t.replace(' ', 'T') + ':00' + pacificOffset(),
    observedAtLocal: reading.t,
    units: 'F',
  };
}

// ── Weather (NWS primary, Open-Meteo then MET Norway fallbacks) ────────
const WEATHER_SOURCES = [
  { name: 'NWS', fetch: route => fetchNwsWeather(route) },
  { name: 'Open-Meteo', fetch: route => fetchOpenMeteoWeather(route) },
  { name: 'MET Norway', fetch: route => fetchMetNorwayWeather(route) },
];

function weatherEndpoint(route = DEFAULT_FERRY_ROUTE) {
  const handler = cachedEndpointStaleWhileRefresh(
    route.weather.cacheKey,
    WEATHER_TTL_MS,
    () => fetchWeatherFromSources(route),
    isUsableWeatherCache,
    decorateWeatherResponse,
  );
  return async (req, res) => {
    // If the cached forecast is too old to show (e.g. no refresh happened
    // while the server was idle), wait briefly for a fresh one rather than
    // painting a stale forecast first.
    const entry = getStale(route.weather.cacheKey);
    if (entry && isUsableWeatherCache(entry) && weatherEntryAgeMs(entry) > WEATHER_MAX_AGE_MS) {
      await withDeadline(refreshWeather(route), WEATHER_WAIT_FOR_FRESH_MS, 'weather refresh').catch(() => {});
    }
    return handler(req, res);
  };
}

function refreshWeather(route) {
  return refreshCacheInBackground(route.weather.cacheKey, WEATHER_TTL_MS, () => fetchWeatherFromSources(route));
}

function weatherEntryAgeMs(entry, now = Date.now()) {
  const issuedMs = weatherIssuedMs(entry?.data);
  return Math.max(now - (entry?.cachedAt || 0), issuedMs ? now - issuedMs : 0);
}

// The server refreshes weather on its own schedule, so a forecast is current
// when a browser wakes up after a quiet night instead of only refreshing on
// demand.
function keepWeatherFresh() {
  for (const route of Object.values(FERRY_ROUTES)) {
    const entry = getStale(route.weather.cacheKey);
    if (!entry || !isUsableWeatherCache(entry) || Date.now() > entry.expiresAt) {
      refreshWeather(route);
    }
  }
}

// Try each source in order and return the first whose forecast is current.
// If none is current, fall back to the freshest stale forecast we received.
async function fetchWeatherFromSources(route, now = Date.now()) {
  const problems = [];
  let bestStale = null;
  for (const source of WEATHER_SOURCES) {
    try {
      const data = await withDeadline(source.fetch(route), WEATHER_SOURCE_TIMEOUT_MS, `${source.name} weather`);
      const problem = weatherFreshnessProblem(data, now);
      if (!problem) {
        if (problems.length) {
          console.warn(`[weather] using ${source.name} for ${route.key}; skipped ${problems.join('; ')}`);
        }
        return markWeatherCacheSchema(data);
      }
      problems.push(`${source.name}: ${problem}`);
      if (!bestStale || weatherIssuedMs(data) > weatherIssuedMs(bestStale)) bestStale = data;
    } catch (e) {
      problems.push(`${source.name}: ${e.message}`);
    }
  }
  if (bestStale) {
    console.warn(`[weather] no current source for ${route.key}; serving stale ${bestStale.source} (${problems.join('; ')})`);
    return markWeatherCacheSchema(bestStale);
  }
  throw new Error(`all weather sources failed — ${problems.join('; ')}`);
}

function weatherIssuedMs(data) {
  const ms = Date.parse(data?.issuedAt || '');
  return Number.isFinite(ms) ? ms : 0;
}

function weatherFreshnessProblem(data, now = Date.now()) {
  const issuedMs = weatherIssuedMs(data);
  if (!issuedMs) return 'forecast has no issue time';
  if (now - issuedMs > WEATHER_MAX_AGE_MS) {
    return `forecast issued ${Math.round((now - issuedMs) / 3600000)}h ago`;
  }
  const today = localDateInTimeZone(new Date(now), CONFIG.timezone);
  if (!data?.daily?.time?.includes(today)) return `forecast does not cover today (${today})`;
  return null;
}

// Report weather age from when the forecast was issued, not just when we
// cached it, so an old forecast is flagged even if it was fetched recently.
function decorateWeatherResponse(data, entry) {
  const now = Date.now();
  const cacheAgeMin = entry?.cachedAt ? Math.round((now - entry.cachedAt) / 60000) : 0;
  const issuedMs = weatherIssuedMs(data);
  const issuedAgeMin = issuedMs ? Math.round((now - issuedMs) / 60000) : cacheAgeMin;
  const ageMin = Math.max(cacheAgeMin, issuedAgeMin);
  const out = { ...data, _dataAgeMinutes: ageMin };
  if (data._stale || ageMin * 60000 > WEATHER_MAX_AGE_MS) {
    out._stale = true;
    out._staleAgeMinutes = Math.max(data._staleAgeMinutes || 0, ageMin);
  }
  return out;
}

function markWeatherCacheSchema(data) {
  return { ...data, _weatherCacheSchema: WEATHER_CACHE_SCHEMA };
}

function isUsableWeatherCache(entry) {
  return entry?.data?._weatherCacheSchema === WEATHER_CACHE_SCHEMA;
}

async function fetchNwsJson(url) {
  return fetchJsonWithRetry(url, {
    headers: {
      Accept: 'application/geo+json',
      'User-Agent': CONFIG.nwsUserAgent,
    },
  });
}

async function fetchNwsWeather(route) {
  const pointUrl = `${CONFIG.nwsBaseUrl}/points/${route.weather.lat},${route.weather.lon}`;
  const point = await fetchNwsJson(pointUrl);
  const hourlyUrl = point.properties?.forecastHourly;
  const stationsUrl = point.properties?.observationStations;
  if (!hourlyUrl) throw new Error('NWS point response did not include forecastHourly');

  const [hourly, observation] = await Promise.all([
    fetchNwsJson(hourlyUrl),
    fetchNwsObservation(stationsUrl).catch(e => {
      console.warn(`[weather] NWS observation unavailable for ${route.key}: ${e.message}`);
      return null;
    }),
  ]);

  const allPeriods = hourly.properties?.periods || [];
  if (!allPeriods.length) throw new Error('NWS hourly forecast returned no periods');
  // Drop hours that have already ended; a cached NWS forecast can lag.
  const now = Date.now();
  const periods = allPeriods.filter(period => nwsPeriodEndMs(period) > now);
  if (!periods.length) throw new Error('NWS hourly forecast has no current periods');
  const issuedAt = hourly.properties?.updateTime || hourly.properties?.generatedAt || null;
  return { ...normalizeNwsWeather(route, periods, observation), issuedAt };
}

function nwsPeriodEndMs(period) {
  const end = Date.parse(period.endTime || '');
  if (Number.isFinite(end)) return end;
  const start = Date.parse(period.startTime || '');
  return Number.isFinite(start) ? start + 60 * 60 * 1000 : 0;
}

async function fetchNwsObservation(stationsUrl) {
  if (!stationsUrl) return null;
  const stations = await fetchNwsJson(stationsUrl);
  const station = (stations.features || [])[0];
  const obsUrl = station?.id ? `${station.id}/observations/latest` : null;
  if (!obsUrl) return null;
  const observation = await fetchNwsJson(obsUrl);
  const props = observation.properties || null;
  const observedMs = Date.parse(props?.timestamp || '');
  if (!Number.isFinite(observedMs) || Date.now() - observedMs > NWS_OBSERVATION_MAX_AGE_MS) {
    console.warn(`[weather] ignoring NWS observation from ${props?.timestamp || 'unknown time'} (too old)`);
    return null;
  }
  return props;
}

function normalizeNwsWeather(route, periods, observation) {
  const hourly = normalizeNwsHourly(periods);
  const currentPeriod = periods[0] || {};
  const current = normalizeNwsCurrent(currentPeriod, observation);
  const daily = normalizeNwsDaily(route, periods);
  return {
    latitude: route.weather.lat,
    longitude: route.weather.lon,
    timezone: CONFIG.timezone,
    source: 'NWS',
    current,
    hourly,
    daily,
  };
}

function normalizeNwsCurrent(period, observation = null) {
  const tempF = cToF(observation?.temperature?.value);
  const windMph = kmhToMph(observation?.windSpeed?.value);
  return {
    time: observation?.timestamp || new Date().toISOString(),
    interval: 3600,
    temperature_2m: Number.isFinite(tempF) ? tempF : Number(period.temperature),
    weather_code: weatherCodeFromText(observation?.textDescription || period.shortForecast),
    wind_speed_10m: Number.isFinite(windMph) ? windMph : parseWindMph(period.windSpeed),
    wind_direction_10m: Number.isFinite(observation?.windDirection?.value)
      ? observation.windDirection.value
      : windDirectionDegrees(period.windDirection),
    relative_humidity_2m: Number.isFinite(observation?.relativeHumidity?.value)
      ? Math.round(observation.relativeHumidity.value)
      : (Number.isFinite(period.relativeHumidity?.value) ? period.relativeHumidity.value : null),
  };
}

function normalizeNwsHourly(periods) {
  return {
    time: periods.map(period => stripSeconds(period.startTime)),
    temperature_2m: periods.map(period => Number(period.temperature)),
    weather_code: periods.map(period => weatherCodeFromText(period.shortForecast)),
    wind_speed_10m: periods.map(period => parseWindMph(period.windSpeed)),
  };
}

function normalizeNwsDaily(route, periods) {
  const byDate = new Map();
  for (const period of periods) {
    const date = localDateKey(period.startTime);
    if (!date) continue;
    const day = byDate.get(date) || {
      time: date,
      temps: [],
      precip: [],
      winds: [],
      windDirections: [],
      codes: [],
    };
    day.temps.push(Number(period.temperature));
    day.precip.push(Number(period.probabilityOfPrecipitation?.value ?? 0));
    day.winds.push(parseWindMph(period.windSpeed));
    day.windDirections.push(windDirectionDegrees(period.windDirection));
    day.codes.push(weatherCodeFromText(period.shortForecast));
    byDate.set(date, day);
  }

  const days = [...byDate.values()].slice(0, 3);
  return {
    time: days.map(day => day.time),
    weather_code: days.map(day => dominantWeatherCode(day.codes)),
    temperature_2m_max: days.map(day => Math.max(...day.temps.filter(Number.isFinite))),
    temperature_2m_min: days.map(day => Math.min(...day.temps.filter(Number.isFinite))),
    precipitation_probability_max: days.map(day => Math.max(...day.precip.filter(Number.isFinite), 0)),
    wind_speed_10m_max: days.map(day => Math.max(...day.winds.filter(Number.isFinite), 0)),
    wind_direction_10m_dominant: days.map(day => dominantWindDirection(day.windDirections)),
    sunrise: days.map(day => solarTimeIso(day.time, route.weather.lat, route.weather.lon, true)),
    sunset: days.map(day => solarTimeIso(day.time, route.weather.lat, route.weather.lon, false)),
  };
}

async function fetchOpenMeteoWeather(route) {
  const url = `${CONFIG.openMeteoBaseUrl}/v1/forecast` +
    `?latitude=${route.weather.lat}&longitude=${route.weather.lon}` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max,wind_direction_10m_dominant,sunrise,sunset` +
    `&hourly=temperature_2m,weather_code,wind_speed_10m` +
    `&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m,relative_humidity_2m` +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch` +
    `&timezone=${encodeURIComponent(CONFIG.timezone)}&forecast_days=3`;
  const data = await fetchJsonWithRetry(url);
  if (data.error) throw new Error(`Open-Meteo error: ${data.reason || 'unknown'}`);
  const offset = pacificOffset();
  if (data.daily?.sunrise) {
    data.daily.sunrise = data.daily.sunrise.map(s => s + ':00' + offset);
    data.daily.sunset  = data.daily.sunset.map(s  => s + ':00' + offset);
  }
  // Open-Meteo models update hourly and the response carries no issue time;
  // a successful response is current as of now.
  return { ...data, source: 'Open-Meteo', issuedAt: new Date().toISOString() };
}

// MET Norway (api.met.no) — free, keyless global forecast. Requires an
// identifying User-Agent. Compact responses carry no precipitation
// probability, so those values are null.
async function fetchMetNorwayWeather(route) {
  const url = `${CONFIG.metNorwayBaseUrl}/weatherapi/locationforecast/2.0/compact` +
    `?lat=${route.weather.lat.toFixed(4)}&lon=${route.weather.lon.toFixed(4)}`;
  const data = await fetchJsonWithRetry(url, { headers: { 'User-Agent': CONFIG.nwsUserAgent } });
  const now = Date.now();
  const series = (data.properties?.timeseries || [])
    .filter(entry => Date.parse(entry.time) + 60 * 60 * 1000 > now);
  if (!series.length) throw new Error('MET Norway forecast has no current entries');
  return {
    ...normalizeMetNorwayWeather(route, series),
    issuedAt: data.properties?.meta?.updated_at || null,
  };
}

function metNorwaySymbol(entry) {
  const data = entry.data || {};
  return data.next_1_hours?.summary?.symbol_code
    || data.next_6_hours?.summary?.symbol_code
    || data.next_12_hours?.summary?.symbol_code
    || '';
}

function weatherCodeFromMetSymbol(symbol) {
  const value = String(symbol || '').replace(/_(day|night|polartwilight)$/, '');
  if (value.includes('thunder')) return 95;
  if (value.includes('snow') || value.includes('sleet')) return 71;
  if (value.includes('rainshowers')) return 80;
  if (value.includes('heavyrain')) return 65;
  if (value.includes('rain')) return 61;
  if (value === 'fog') return 45;
  if (value === 'cloudy') return 3;
  if (value === 'partlycloudy') return 2;
  if (value === 'fair') return 1;
  if (value === 'clearsky') return 0;
  return 3;
}

function normalizeMetNorwayWeather(route, series) {
  const msToMph = ms => (Number.isFinite(ms) ? ms * 2.236936 : null);
  const hourlyEntries = series.filter(entry => entry.data?.next_1_hours);
  const first = series[0];
  const firstDetails = first.data?.instant?.details || {};
  const current = {
    time: first.time,
    interval: 3600,
    temperature_2m: cToF(firstDetails.air_temperature),
    weather_code: weatherCodeFromMetSymbol(metNorwaySymbol(first)),
    wind_speed_10m: msToMph(firstDetails.wind_speed) ?? 0,
    wind_direction_10m: Number.isFinite(firstDetails.wind_from_direction) ? firstDetails.wind_from_direction : 0,
    relative_humidity_2m: Number.isFinite(firstDetails.relative_humidity) ? Math.round(firstDetails.relative_humidity) : null,
  };
  const hourly = {
    time: hourlyEntries.map(entry => stripSeconds(formatInTimeZoneWithOffset(new Date(entry.time), CONFIG.timezone))),
    temperature_2m: hourlyEntries.map(entry => cToF(entry.data.instant?.details?.air_temperature)),
    weather_code: hourlyEntries.map(entry => weatherCodeFromMetSymbol(metNorwaySymbol(entry))),
    wind_speed_10m: hourlyEntries.map(entry => msToMph(entry.data.instant?.details?.wind_speed) ?? 0),
  };

  const byDate = new Map();
  for (const entry of series) {
    const date = localDateInTimeZone(new Date(entry.time), CONFIG.timezone);
    if (!date) continue;
    const details = entry.data?.instant?.details || {};
    const day = byDate.get(date) || { time: date, temps: [], winds: [], windDirections: [], codes: [] };
    day.temps.push(cToF(details.air_temperature));
    day.winds.push(msToMph(details.wind_speed));
    day.windDirections.push(details.wind_from_direction);
    const symbol = metNorwaySymbol(entry);
    if (symbol) day.codes.push(weatherCodeFromMetSymbol(symbol));
    byDate.set(date, day);
  }
  const days = [...byDate.values()].slice(0, 3);
  return {
    latitude: route.weather.lat,
    longitude: route.weather.lon,
    timezone: CONFIG.timezone,
    source: 'MET Norway',
    current,
    hourly,
    daily: {
      time: days.map(day => day.time),
      weather_code: days.map(day => dominantWeatherCode(day.codes)),
      temperature_2m_max: days.map(day => Math.max(...day.temps.filter(Number.isFinite))),
      temperature_2m_min: days.map(day => Math.min(...day.temps.filter(Number.isFinite))),
      precipitation_probability_max: days.map(() => null),
      wind_speed_10m_max: days.map(day => Math.max(...day.winds.filter(Number.isFinite), 0)),
      wind_direction_10m_dominant: days.map(day => dominantWindDirection(day.windDirections)),
      sunrise: days.map(day => solarTimeIso(day.time, route.weather.lat, route.weather.lon, true)),
      sunset: days.map(day => solarTimeIso(day.time, route.weather.lat, route.weather.lon, false)),
    },
  };
}

function cToF(celsius) {
  return Number.isFinite(celsius) ? (celsius * 9 / 5) + 32 : null;
}

function kmhToMph(kmh) {
  return Number.isFinite(kmh) ? kmh * 0.621371 : null;
}

function parseWindMph(text) {
  const values = String(text || '').match(/\d+(?:\.\d+)?/g)?.map(Number) || [];
  return values.length ? Math.max(...values) : 0;
}

function windDirectionDegrees(text) {
  const directions = {
    N: 0, NNE: 22.5, NE: 45, ENE: 67.5,
    E: 90, ESE: 112.5, SE: 135, SSE: 157.5,
    S: 180, SSW: 202.5, SW: 225, WSW: 247.5,
    W: 270, WNW: 292.5, NW: 315, NNW: 337.5,
  };
  return directions[String(text || '').trim().toUpperCase()] ?? 0;
}

function weatherCodeFromText(text) {
  const value = String(text || '').toLowerCase();
  if (value.includes('thunder')) return 95;
  if (value.includes('snow') || value.includes('sleet') || value.includes('ice')) return 71;
  if (value.includes('rain') || value.includes('shower')) return 61;
  if (value.includes('drizzle')) return 51;
  if (value.includes('fog') || value.includes('mist') || value.includes('haze')) return 45;
  if (value.includes('cloudy') || value.includes('overcast')) return 3;
  if (value.includes('partly')) return 2;
  if (value.includes('mostly sunny') || value.includes('mostly clear')) return 1;
  if (value.includes('sunny') || value.includes('clear')) return 0;
  return 3;
}

function dominantWeatherCode(codes) {
  const valid = codes.filter(Number.isFinite);
  if (!valid.length) return 3;
  return valid.sort((a, b) => b - a)[0];
}

function dominantWindDirection(directions) {
  const valid = directions.filter(Number.isFinite);
  if (!valid.length) return 0;
  const x = valid.reduce((sum, deg) => sum + Math.cos(deg * Math.PI / 180), 0);
  const y = valid.reduce((sum, deg) => sum + Math.sin(deg * Math.PI / 180), 0);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function stripSeconds(iso) {
  return String(iso || '').replace(/:00([+-]\d\d:\d\d|Z)$/, '$1');
}

function localDateKey(iso) {
  return String(iso || '').slice(0, 10);
}

function solarTimeIso(date, lat, lon, sunrise) {
  const [year, month, day] = date.split('-').map(Number);
  let utcMs = solarEventUtcMs(year, month, day, lat, lon, sunrise);
  if (!Number.isFinite(utcMs)) return `${date}T12:00:00${pacificOffset()}`;
  while (localDateInTimeZone(new Date(utcMs), CONFIG.timezone) < date) utcMs += 86400000;
  while (localDateInTimeZone(new Date(utcMs), CONFIG.timezone) > date) utcMs -= 86400000;
  return formatInTimeZoneWithOffset(new Date(utcMs), CONFIG.timezone);
}

function solarEventUtcMs(year, month, day, lat, lon, sunrise) {
  const dateMs = Date.UTC(year, month - 1, day);
  const startMs = Date.UTC(year, 0, 0);
  const n = Math.floor((dateMs - startMs) / 86400000);
  const lngHour = lon / 15;
  const t = n + ((sunrise ? 6 : 18) - lngHour) / 24;
  const m = (0.9856 * t) - 3.289;
  let l = m + (1.916 * sinDeg(m)) + (0.020 * sinDeg(2 * m)) + 282.634;
  l = normalizeDegrees(l);
  let ra = atanDeg(0.91764 * tanDeg(l));
  ra = normalizeDegrees(ra);
  ra += Math.floor(l / 90) * 90 - Math.floor(ra / 90) * 90;
  ra /= 15;
  const sinDec = 0.39782 * sinDeg(l);
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosH = (cosDeg(90.833) - (sinDec * sinDeg(lat))) / (cosDec * cosDeg(lat));
  if (cosH > 1 || cosH < -1) return NaN;
  let h = sunrise ? 360 - acosDeg(cosH) : acosDeg(cosH);
  h /= 15;
  const localMeanTime = h + ra - (0.06571 * t) - 6.622;
  const utcHour = localMeanTime - lngHour;
  return dateMs + Math.round(utcHour * 3600000);
}

function formatInTimeZoneWithOffset(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date).map(part => [part.type, part.value]));
  const offset = timeZoneOffset(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

function localDateInTimeZone(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function timeZoneOffset(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'shortOffset',
  }).formatToParts(date).map(part => [part.type, part.value]));
  const match = String(parts.timeZoneName || '').match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!match) return pacificOffset();
  const sign = match[1];
  const hours = match[2].padStart(2, '0');
  const minutes = (match[3] || '00').padStart(2, '0');
  return `${sign}${hours}:${minutes}`;
}

function normalizeDegrees(degrees) {
  return ((degrees % 360) + 360) % 360;
}

function sinDeg(degrees) { return Math.sin(degrees * Math.PI / 180); }
function cosDeg(degrees) { return Math.cos(degrees * Math.PI / 180); }
function tanDeg(degrees) { return Math.tan(degrees * Math.PI / 180); }
function acosDeg(value) { return Math.acos(value) * 180 / Math.PI; }
function atanDeg(value) { return Math.atan(value) * 180 / Math.PI; }

app.get('/api/weather', weatherEndpoint(FERRY_ROUTES.whidbey));
app.get('/api/seawater-temperature', seawaterTemperatureEndpoint(FERRY_ROUTES.whidbey));
app.get('/api/tides', tidesEndpoint(FERRY_ROUTES.whidbey));
app.get('/api/tides/hourly', tidesHourlyEndpoint(FERRY_ROUTES.whidbey));
app.get('/api/tides/surge', tideSurgeEndpoint(FERRY_ROUTES.whidbey));
app.get('/api/bainbridge/ferry/weather', weatherEndpoint(FERRY_ROUTES.bainbridge));
app.get('/api/bainbridge/ferry/tides', tidesEndpoint(FERRY_ROUTES.bainbridge));
app.get('/api/bainbridge/ferry/tides/hourly', tidesHourlyEndpoint(FERRY_ROUTES.bainbridge));
app.get('/api/bainbridge/ferry/tides/surge', tideSurgeEndpoint(FERRY_ROUTES.bainbridge));

// ── Ferry schedule helper (reusable for either direction) ────────────

async function fetchWsfFerryScheduleData(fromTerminal, toTerminal) {
  if (!CONFIG.wsfApiKey) return { error: 'WSF API key not configured', sailings: [] };
  const url = `https://www.wsdot.wa.gov/ferries/api/schedule/rest/scheduletoday` +
    `/${fromTerminal}/${toTerminal}/false?apiaccesscode=${CONFIG.wsfApiKey}`;
  return cachedWsfJson('scheduleToday', {
    fromTerminal,
    toTerminal,
    includeAnnotations: false,
  }, url);
}

async function fetchWsfFerrySpaceData(fromTerminal, toTerminal) {
  if (!CONFIG.wsfApiKey) return { error: 'WSF API key not configured' };
  const url = `https://www.wsdot.wa.gov/ferries/api/terminals/rest/terminalsailingspace` +
    `/${fromTerminal}?apiaccesscode=${CONFIG.wsfApiKey}`;
  const data = await cachedWsfJson('terminalSailingSpace', { fromTerminal }, url);
  const byDeparture = {};
  for (const dep of (data.DepartingSpaces || [])) {
    const ms = dep.Departure?.match(/\/Date\((\d+)/)?.[1];
    if (!ms) continue;
    const space = dep.SpaceForArrivalTerminals?.find(t => t.TerminalID === toTerminal);
    byDeparture[ms] = {
      vesselName: dep.VesselName,
      driveUpSpaces: space?.DriveUpSpaceCount ?? null,
      maxSpaces: dep.MaxSpaceCount,
      hexColor: space?.DriveUpSpaceHexColor ?? null,
    };
  }
  return byDeparture;
}

async function fetchWsfFerryAlertsData() {
  if (!CONFIG.wsfApiKey) return [];
  const url = `https://www.wsdot.wa.gov/ferries/api/schedule/rest/alerts?apiaccesscode=${CONFIG.wsfApiKey}`;
  return cachedWsfJson('alerts', {}, url);
}

async function fetchWsfVesselLocationsData() {
  if (!CONFIG.wsfApiKey) return [];
  const url = `https://www.wsdot.wa.gov/ferries/api/vessels/rest/vessellocations?apiaccesscode=${CONFIG.wsfApiKey}`;
  return cachedWsfJson('vesselLocations', {}, url);
}

async function fetchFerryVesselsData(route = DEFAULT_FERRY_ROUTE) {
  if (!CONFIG.wsfApiKey) return { error: 'WSF API key not configured', vessels: [] };
  const data = await fetchWsfVesselLocationsData();
  const vessels = (Array.isArray(data) ? data : [])
    .filter(v => routeHasBothTerminals(v, route))
    .map(v => ({
      vesselId: v.VesselID,
      vesselName: v.VesselName,
      atDock: v.AtDock,
      inService: v.InService,
      departingTerminalId: v.DepartingTerminalID,
      arrivingTerminalId: v.ArrivingTerminalID,
      scheduledDepartureMs: parseWsfMs(v.ScheduledDeparture),
      leftDockMs: parseWsfMs(v.LeftDock),
      etaMs: parseWsfMs(v.Eta),
      etaBasis: v.EtaBasis,
      speed: v.Speed,
      latitude: typeof v.Latitude === 'number' ? v.Latitude : null,
      longitude: typeof v.Longitude === 'number' ? v.Longitude : null,
    }));
  return { vessels };
}

function stripHtml(value = '') {
  return String(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripFerryAlertRoutePrefix(value = '') {
  return String(value)
    .replace(/^(?:all routes|(?:[a-z]+\/[a-z]+)(?:\s+[a-z]+\/[a-z]+)*)\s*[-–—:]+\s*/i, '')
    .trim();
}

function ferryAlertsEndpoint(route = DEFAULT_FERRY_ROUTE) {
  return cachedEndpoint(`${route.key}_ferry_alerts`, WSF_API_MIN_INTERVAL_MS, async () => {
  if (!CONFIG.wsfApiKey) return { error: 'WSF API key not configured', alerts: [] };
  const data = await fetchWsfFerryAlertsData();
  const alerts = (Array.isArray(data) ? data : [])
    .filter(alert => alertAppliesToRoute(alert, route))
    .sort((a, b) => (a.SortSeq ?? 9999) - (b.SortSeq ?? 9999))
    .map(a => {
      const title = stripFerryAlertRoutePrefix(stripHtml(a.AlertFullTitle || a.RouteAlertText || a.AlertDescription || ''));
      const text = stripFerryAlertRoutePrefix(stripHtml(a.RouteAlertText || a.DisruptionDescription || a.BulletinText || a.AlertFullText || ''));
      const context = ferryAlertContext(title, text);
      return {
        id: a.BulletinID,
        title,
        text,
        additionalInfo: context.additionalInfo || '',
        color: context.color || '',
        publishedAt: a.PublishDate || null,
        affectedRouteIds: Array.isArray(a.AffectedRouteIDs) ? a.AffectedRouteIDs : [],
        allRoutes: Boolean(a.AllRoutesFlag),
      };
    });
  return { alerts };
  });
}

function alertAppliesToRoute(alert = {}, route = DEFAULT_FERRY_ROUTE) {
  if (alert.AllRoutesFlag) return true;
  const routeIds = Array.isArray(alert.AffectedRouteIDs) ? alert.AffectedRouteIDs : [];
  return routeIds.includes(route.routeId);
}
//
// Midnight carry-over fix (issue #18):
// After midnight, scheduletoday flips to the new day and drops late-night
// sailings (e.g. the 12:35 AM boat) that are still in the future.
// We retain those sailings from the previous response until they depart.
//
// Per-direction store: cacheKey → array of sailing Time objects from last fetch
const previousSailingsStore = new Map();
const MIDNIGHT_CARRY_OVER_WINDOW_MS = 90 * 60 * 1000;

// Extract the departure epoch ms from a WSF Times entry
function parseDepartureMs(timeEntry) {
  const m = timeEntry?.DepartingTime?.match(/\/Date\((\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function timeZoneOffsetMs(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const byType = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const localAsUtc = Date.UTC(
    Number(byType.year),
    Number(byType.month) - 1,
    Number(byType.day),
    Number(byType.hour),
    Number(byType.minute),
    Number(byType.second)
  );
  return localAsUtc - ms;
}

function startOfLocalDayMs(ms, timeZone = CONFIG.timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const byType = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const localDayAsUtc = Date.UTC(Number(byType.year), Number(byType.month) - 1, Number(byType.day));
  return localDayAsUtc - timeZoneOffsetMs(localDayAsUtc, timeZone);
}

function shouldCarryOverSailing(departureMs, nowMs = Date.now()) {
  if (departureMs == null || departureMs <= nowMs) return false;
  const todayStartMs = startOfLocalDayMs(nowMs, CONFIG.timezone);
  const tomorrowStartMs = todayStartMs + 24 * 60 * 60 * 1000;
  const nowIsNearMidnight = nowMs - todayStartMs <= MIDNIGHT_CARRY_OVER_WINDOW_MS;
  const departureIsNearMidnight = departureMs >= todayStartMs &&
    departureMs - todayStartMs <= MIDNIGHT_CARRY_OVER_WINDOW_MS;
  return nowIsNearMidnight && departureIsNearMidnight && departureMs < tomorrowStartMs;
}

function ferryScheduleEndpoint(cacheKey, fromTerminal, toTerminal) {
  return cachedEndpointStaleWhileRefresh(cacheKey, WSF_API_MIN_INTERVAL_MS, async () => {
    const data = await fetchWsfFerryScheduleData(fromTerminal, toTerminal);

    // Merge carry-over sailings into the new response
    const combo = data?.TerminalCombos?.[0];
    if (combo && Array.isArray(combo.Times)) {
      const now = Date.now();
      const newSailings = combo.Times;

      // Build a set of departure timestamps from the fresh response for dedup
      const newMs = new Set(
        newSailings.map(parseDepartureMs).filter(ms => ms !== null)
      );

      // Keep previous sailings that are still in the future but absent from the new response
      const previous = previousSailingsStore.get(cacheKey) || cachedSailingsFor(cacheKey);
      const carryOver = previous.filter(s => {
        const ms = parseDepartureMs(s);
        return shouldCarryOverSailing(ms, now) && !newMs.has(ms);
      });

      if (carryOver.length > 0) {
        console.log(`[ferry:${cacheKey}] carrying over ${carryOver.length} late-night sailing(s) past midnight`);
      }

      // Merge and sort by departure time
      const merged = [...carryOver, ...newSailings].sort(
        (a, b) => (parseDepartureMs(a) || 0) - (parseDepartureMs(b) || 0)
      );

      // Save merged set for the next fetch cycle
      previousSailingsStore.set(cacheKey, merged);

      // Return response with merged Times, preserving original shape
      return {
        ...data,
        TerminalCombos: [
          { ...combo, Times: merged },
          ...data.TerminalCombos.slice(1),
        ],
      };
    }

    return data;
  });
}

function cachedSailingsFor(cacheKey) {
  return cache[cacheKey]?.data?.TerminalCombos?.[0]?.Times || [];
}

// ── Ferry space helper (reusable for either terminal) ─────────────────
function ferrySpaceEndpoint(cacheKey, fromTerminal, toTerminal) {
  return cachedEndpoint(cacheKey, WSF_API_MIN_INTERVAL_MS, async () => {
    return fetchWsfFerrySpaceData(fromTerminal, toTerminal);
  });
}

function ferryCacheKey(route, suffix) {
  return route.key === DEFAULT_FERRY_ROUTE.key ? `ferry_${suffix}` : `ferry_${route.key}_${suffix}`;
}

function noStoreApiResponses(req, res, next) {
  res.set('Cache-Control', 'no-store, max-age=0, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
}

app.use('/api/ferry', noStoreApiResponses);
app.use('/api/bainbridge/ferry', noStoreApiResponses);

function registerFerryApi(route) {
  const outboundKey = ferryCacheKey(route, route.primary.slug);
  const inboundKey = ferryCacheKey(route, route.secondary.slug);
  app.get(`${route.apiPrefix}/${route.primary.slug}`, ferryScheduleEndpoint(outboundKey, route.primary.id, route.secondary.id));
  app.get(`${route.apiPrefix}/${route.primary.slug}/space`, ferrySpaceEndpoint(`${outboundKey}_space`, route.primary.id, route.secondary.id));
  app.get(`${route.apiPrefix}/${route.secondary.slug}`, ferryScheduleEndpoint(inboundKey, route.secondary.id, route.primary.id));
  app.get(`${route.apiPrefix}/${route.secondary.slug}/space`, ferrySpaceEndpoint(`${inboundKey}_space`, route.secondary.id, route.primary.id));
  app.get(`${route.apiPrefix}/alerts`, ferryAlertsEndpoint(route));
  app.get(`${route.apiPrefix}/vessels`, cachedEndpoint(`${route.key}_ferry_vessels`, WSF_API_MIN_INTERVAL_MS, () => fetchFerryVesselsData(route)));
}

registerFerryApi(FERRY_ROUTES.whidbey);
registerFerryApi(FERRY_ROUTES.bainbridge);

// Legacy alias (keep working during transition)
app.get('/api/ferry', ferryScheduleEndpoint('ferry_clinton', DEFAULT_FERRY_ROUTE.primary.id, DEFAULT_FERRY_ROUTE.secondary.id));
app.get('/api/ferry/space', ferrySpaceEndpoint('ferry_clinton_space', DEFAULT_FERRY_ROUTE.primary.id, DEFAULT_FERRY_ROUTE.secondary.id));

// ── Vessel locations (Clinton–Mukilteo route) ─────────────────────────
// Used by the client to detect late departures and update the displayed time.
function parseWsfMs(d) {
  if (!d) return null;
  if (typeof d === 'string') {
    const m = d.match(/\/Date\((\d+)/);
    if (m) return parseInt(m[1], 10);
    const t = new Date(d).getTime();
    return isNaN(t) ? null : t;
  }
  return null;
}

// ── Ferry history persistence ─────────────────────────────────────────
const FERRY_HISTORY_SAMPLE_INTERVAL_MS = CONFIG.ferryHistorySampleMs;
const FERRY_TURNAROUND_ESTIMATE_MS = 15 * 60 * 1000;
const FERRY_OPERATIONAL_TURNAROUND_MS = 10 * 60 * 1000;
const FERRY_MIN_TURNAROUND_OBSERVATION_MS = 3 * 60 * 1000;
const FERRY_MAX_TURNAROUND_OBSERVATION_MS = 45 * 60 * 1000;
const FERRY_DOCKED_ACTIVE_LOADING_BUFFER_MS = 60 * 1000;
const FERRY_OPERATIONAL_INTERVAL_MS = 30 * 60 * 1000;
const FERRY_HISTORY_DEPARTURE_MATCH_MS = 20 * 60 * 1000;
const FERRY_VESSEL_CORRECTION_LOOKAHEAD_MS = 4 * 60 * 60 * 1000;
const FERRY_VESSEL_CORRECTION_RECENCY_MS = 2 * 60 * 60 * 1000;
const FERRY_MIN_SAME_VESSEL_GAP_MS = 55 * 60 * 1000;
const FERRY_GPS_TERMINAL_ZONE_PCT = 0.12;
const FERRY_GPS_DOCK_ZONE_PCT = 0.04;
const FERRY_GPS_STARTUP_IGNORE_MS = 10 * 60 * 1000;
const FERRY_GPS_FIRST_DEPARTURE_GRACE_MS = 15 * 60 * 1000;
const FERRY_GPS_TRAILING_MISSED_GRACE_MS = 10 * 60 * 1000;
const FERRY_OPERATIONAL_HORIZON_MS = 4 * 60 * 60 * 1000;
const FERRY_GPS_STATE_SAMPLE_COUNT = 3;
const FERRY_GPS_STATE_RECENCY_MS = 30 * 60 * 1000;
// One-boat mode looks back this many operational cycles for departures. A boat
// in normal two-boat service departs once per cycle, so a one-cycle window
// drops any boat that is merely running a few minutes late.
const FERRY_ONE_BOAT_LOOKBACK_CYCLES = 2;
const FERRY_GPS_MIN_PROGRESS_PER_MINUTE = 0.0025;
// Window over which the underway ETA velocity is smoothed (least-squares slope).
// Longer than the short classification window so the projected departure stays
// steady sample-to-sample instead of swinging with GPS jitter or the natural
// slow-down on final approach to the dock.
const FERRY_GPS_VELOCITY_WINDOW_MS = 12 * 60 * 1000;
// Route-level delay inferred from recent observed departures: how far back to
// look, how many samples are required for confidence, and the median-delay floor
// below which the route is treated as on time.
const FERRY_ROUTE_DELAY_RECENCY_MS = 90 * 60 * 1000;
const FERRY_ROUTE_DELAY_MIN_SAMPLES = 2;
const FERRY_ROUTE_DELAY_THRESHOLD_MS = 4 * 60 * 1000;
const FERRY_DEPARTURE_METRICS_LOOKBACK_MS = 90 * 60 * 1000;
function ferryRouteForKey(key) {
  return FERRY_ROUTES[key] || DEFAULT_FERRY_ROUTE;
}

function ferryOperationalCycleMs(route = DEFAULT_FERRY_ROUTE) {
  return route.crossingEstimateMs + FERRY_OPERATIONAL_TURNAROUND_MS;
}

function ferryRouteForDay(day = {}) {
  return ferryRouteForKey(day?.route?.key || day?.routeKey);
}

function ferryRouteClientConfig(route = DEFAULT_FERRY_ROUTE) {
  return {
    key: route.key,
    title: route.title,
    historyTitle: route.historyTitle,
    apiPrefix: route.apiPrefix,
    dashboardPath: route.dashboardPath,
    historyPath: route.historyPath,
    routeId: route.routeId,
    crossingEstimateMs: route.crossingEstimateMs,
    weatherPath: route.key === DEFAULT_FERRY_ROUTE.key ? '/api/weather' : `${route.apiPrefix}/weather`,
    seawaterPath: route.seawater
      ? (route.key === DEFAULT_FERRY_ROUTE.key ? '/api/seawater-temperature' : `${route.apiPrefix}/seawater-temperature`)
      : null,
    tidesPath: route.key === DEFAULT_FERRY_ROUTE.key ? '/api/tides' : `${route.apiPrefix}/tides`,
    tidesHourlyPath: route.key === DEFAULT_FERRY_ROUTE.key ? '/api/tides/hourly' : `${route.apiPrefix}/tides/hourly`,
    tidesSurgePath: route.key === DEFAULT_FERRY_ROUTE.key ? '/api/tides/surge' : `${route.apiPrefix}/tides/surge`,
    tideSurgeLabel: route.tides.surgeLabel || null,
    weatherLabel: route.weather.label,
    tideLabel: route.tides.label,
    historyDisplay: route.historyDisplay || null,
    terminals: {
      primary: route.primary,
      secondary: route.secondary,
    },
  };
}

function pacificDateForMs(ms = Date.now()) {
  return new Date(ms).toLocaleString('sv-SE', { timeZone: CONFIG.timezone }).slice(0, 10);
}

function ferryHistoryDateForMs(ms = Date.now()) {
  return pacificDateForMs(ms - CONFIG.ferryHistoryDayStartHour * 60 * 60 * 1000);
}

function isIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

function localDateStartMs(date, timeZone = CONFIG.timezone) {
  if (!isIsoDate(date)) return null;
  const [year, month, day] = date.split('-').map(Number);
  const localDayAsUtc = Date.UTC(year, month - 1, day);
  return localDayAsUtc - timeZoneOffsetMs(localDayAsUtc, timeZone);
}

function ferryHistoryDayStartMs(date) {
  const startMs = localDateStartMs(date, CONFIG.timezone);
  return startMs === null ? null : startMs + CONFIG.ferryHistoryDayStartHour * 60 * 60 * 1000;
}

function ferryHistoryOperationalDay(date) {
  const startMs = ferryHistoryDayStartMs(date);
  if (startMs === null) return null;
  const endMs = startMs + 24 * 60 * 60 * 1000;
  return {
    timezone: CONFIG.timezone,
    startHour: CONFIG.ferryHistoryDayStartHour,
    startMs,
    endMs,
    startAt: new Date(startMs).toISOString(),
    endAt: new Date(endMs).toISOString(),
  };
}

function ferryHistoryFile(date, route = DEFAULT_FERRY_ROUTE) {
  if (!isIsoDate(date)) return join(route.historyDir, `${date}.json`);
  const [year, month] = date.split('-');
  return join(route.historyDir, year, month, `${date}.json`);
}

function legacyFerryHistoryFile(date, route = DEFAULT_FERRY_ROUTE) {
  return join(route.historyDir, `${date}.json`);
}

function existingFerryHistoryFile(date, route = DEFAULT_FERRY_ROUTE) {
  const nested = ferryHistoryFile(date, route);
  if (existsSync(nested)) return nested;
  const legacy = legacyFerryHistoryFile(date, route);
  return existsSync(legacy) ? legacy : nested;
}

function emptyFerryHistoryDay(date, route = DEFAULT_FERRY_ROUTE) {
  return {
    date,
    routeKey: route.key,
    route: ferryRouteClientConfig(route),
    operationalDay: ferryHistoryOperationalDay(date),
    generatedAt: null,
    retentionDays: null,
    retentionPolicy: 'permanent',
    trips: [],
    currentVessels: [],
    vesselSamples: [],
    predictionSnapshots: [],
  };
}

function readFerryHistoryDay(date, route = DEFAULT_FERRY_ROUTE) {
  try {
    const file = existingFerryHistoryFile(date, route);
    if (!existsSync(file)) return emptyFerryHistoryDay(date, route);
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return normalizeFerryHistoryDay({
      ...emptyFerryHistoryDay(date, route),
      ...(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}),
      date,
      trips: Array.isArray(parsed?.trips) ? parsed.trips : [],
      currentVessels: Array.isArray(parsed?.currentVessels) ? parsed.currentVessels : [],
      vesselSamples: Array.isArray(parsed?.vesselSamples) ? parsed.vesselSamples : [],
      predictionSnapshots: Array.isArray(parsed?.predictionSnapshots) ? parsed.predictionSnapshots : [],
    });
  } catch (e) {
    console.warn(`[ferry-history] ignoring ${date}: ${e.message}`);
    return emptyFerryHistoryDay(date, route);
  }
}

function normalizeFerryHistoryDay(day) {
  const route = ferryRouteForDay(day);
  const reportMs = day.sampledAtMs || Date.parse(day.generatedAt || '') || Date.now();
  const operationalDay = day.operationalDay && Number.isFinite(day.operationalDay.startMs) && Number.isFinite(day.operationalDay.endMs)
    ? day.operationalDay
    : ferryHistoryOperationalDay(day.date);
  return {
    ...day,
    routeKey: route.key,
    route: ferryRouteClientConfig(route),
    operationalDay,
    retentionDays: null,
    retentionPolicy: 'permanent',
    vesselSamples: filterFerrySamplesForRoute(day.vesselSamples, route),
    predictionSnapshots: normalizeFerryPredictionSnapshots(day.predictionSnapshots, route),
    trips: (day.trips || []).map(trip => {
      const cleanTrip = {
        ...trip,
        departureSpace: hasTripSpace(trip.departureSpace) ? trip.departureSpace : null,
      };
      if (!cleanTrip.actualDepartureMs ||
          cleanTrip.actualDepartureMs >= cleanTrip.scheduledDepartureMs - FERRY_HISTORY_DEPARTURE_MATCH_MS) {
        const observedVessel = observedVesselForTrip(cleanTrip, cleanTrip.actualDepartureMs);
        const normalized = observedVessel ? {
          ...cleanTrip,
          vesselName: observedVessel.vesselName,
          vesselId: observedVessel.vesselId,
        } : cleanTrip;
        return {
          ...normalized,
          status: ferryHistoryTripStatus(normalized, null, reportMs),
        };
      }
      const normalized = {
        ...cleanTrip,
        actualDepartureMs: null,
        arrivalMs: cleanTrip.scheduledDepartureMs + route.crossingEstimateMs,
        arrivalBasis: 'scheduled-estimate',
      };
      return {
        ...normalized,
        status: ferryHistoryTripStatus(normalized, null, reportMs),
      };
    }),
  };
}

function ferryDepartureKey(fromTerminalId, scheduledDepartureMs) {
  return `${fromTerminalId}:${scheduledDepartureMs}`;
}

function ferryDepartureSummary(day) {
  const departures = {};
  for (const trip of day?.trips || []) {
    if (!trip?.actualDepartureMs) continue;
    departures[ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs)] = {
      departed: true,
      direction: trip.direction,
      fromTerminalId: trip.fromTerminalId,
      toTerminalId: trip.toTerminalId,
      scheduledDepartureMs: trip.scheduledDepartureMs,
      actualDepartureMs: trip.actualDepartureMs,
      delayMs: Math.max(0, trip.actualDepartureMs - trip.scheduledDepartureMs),
      vesselName: trip.vesselName || '',
      vesselId: trip.vesselId || null,
      status: trip.status || null,
    };
  }
  for (const trip of ferryCompiledHistoryTrips(day)) {
    if (!Number.isFinite(trip?.fromTerminalId) ||
        !Number.isFinite(trip?.scheduledDepartureMs) ||
        !Number.isFinite(trip?.actualDepartureMs)) {
      continue;
    }
    const key = ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs);
    if (departures[key]) continue;
    departures[key] = {
      departed: true,
      source: trip.departureSource || 'compiled-history',
      direction: trip.direction,
      fromTerminalId: trip.fromTerminalId,
      toTerminalId: trip.toTerminalId,
      scheduledDepartureMs: trip.scheduledDepartureMs,
      actualDepartureMs: trip.actualDepartureMs,
      delayMs: Math.max(0, trip.actualDepartureMs - trip.scheduledDepartureMs),
      vesselName: trip.vesselName || '',
      vesselId: trip.vesselId || null,
      status: 'gps-observed',
    };
  }
  return departures;
}

function ferryMissedDepartureSummary(day) {
  const missedDepartures = {};
  for (const trip of ferryGpsScheduleObservations(day).missed) {
    missedDepartures[ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs)] = {
      missed: true,
      source: 'gps-sequence',
      direction: trip.direction,
      fromTerminalId: trip.fromTerminalId,
      toTerminalId: trip.toTerminalId,
      scheduledDepartureMs: trip.scheduledDepartureMs,
      status: 'missed',
    };
  }
  return missedDepartures;
}

function medianMs(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

// Infer a per-direction route delay from the recent observed departures so that
// upcoming chips can warn "running ~N min late" before any boat has been matched
// to them directly. Robust to a single late outlier and to recovery: a tight
// recency window plus a median over >= MIN_SAMPLES departures means a couple of
// on-time runs pull the figure back down. Directions with too few recent
// departures (startup, schedule gaps, end of day, GPS offline) emit nothing.
function ferryRouteDelaySummary(day, nowMs = Date.now()) {
  const routeDelays = {};
  if (!Number.isFinite(nowMs)) return routeDelays;
  const byTerminal = new Map();
  for (const departure of Object.values(ferryDepartureSummary(day))) {
    if (!departure?.departed || !Number.isFinite(departure.actualDepartureMs)) continue;
    if (departure.actualDepartureMs > nowMs) continue;
    if (departure.actualDepartureMs < nowMs - FERRY_ROUTE_DELAY_RECENCY_MS) continue;
    const list = byTerminal.get(departure.fromTerminalId) || [];
    list.push(departure);
    byTerminal.set(departure.fromTerminalId, list);
  }
  for (const [fromTerminalId, departures] of byTerminal) {
    if (departures.length < FERRY_ROUTE_DELAY_MIN_SAMPLES) continue;
    departures.sort((a, b) => a.actualDepartureMs - b.actualDepartureMs);
    const delayMs = medianMs(departures.map(d => Math.max(0, d.delayMs || 0)));
    if (delayMs < FERRY_ROUTE_DELAY_THRESHOLD_MS) continue;
    const latest = departures[departures.length - 1];
    routeDelays[fromTerminalId] = {
      fromTerminalId,
      direction: latest.direction,
      delayMs,
      sampleCount: departures.length,
      latestActualDepartureMs: latest.actualDepartureMs,
      latestDelayMs: Math.max(0, latest.delayMs || 0),
      basis: 'recent-observed-departures',
    };
  }
  return routeDelays;
}

function ferryRecentTerminalTurnarounds(day, nowMs = Date.now()) {
  const estimates = {};
  if (!Number.isFinite(nowMs)) return estimates;
  const trips = [...(day?.trips || [])]
    .filter(trip =>
      Number.isFinite(trip?.actualDepartureMs) &&
      Number.isFinite(trip?.arrivalMs)
    )
    .sort((a, b) => a.actualDepartureMs - b.actualDepartureMs);

  for (const departure of trips) {
    if (departure.actualDepartureMs > nowMs) continue;
    const arrival = trips
      .filter(candidate =>
        candidate !== departure &&
        candidate.toTerminalId === departure.fromTerminalId &&
        Number.isFinite(candidate.arrivalMs) &&
        candidate.arrivalMs < departure.actualDepartureMs &&
        candidate.arrivalBasis !== 'scheduled-estimate' &&
        sameFerryVessel(candidate, departure)
      )
      .sort((a, b) => b.arrivalMs - a.arrivalMs)[0];
    if (!arrival) continue;
    const turnaroundMs = departure.actualDepartureMs - arrival.arrivalMs;
    if (turnaroundMs < FERRY_MIN_TURNAROUND_OBSERVATION_MS ||
        turnaroundMs > FERRY_MAX_TURNAROUND_OBSERVATION_MS) {
      continue;
    }
    estimates[departure.fromTerminalId] = {
      terminalId: departure.fromTerminalId,
      terminalName: terminalNameForId(departure.fromTerminalId),
      turnaroundMs,
      arrivalMs: arrival.arrivalMs,
      arrivalBasis: arrival.arrivalBasis || null,
      departureMs: departure.actualDepartureMs,
      vesselName: departure.vesselName || arrival.vesselName || '',
      vesselId: departure.vesselId || arrival.vesselId || null,
      basis: 'recent-terminal-turnaround',
    };
  }
  return estimates;
}

function sameFerryVessel(a, b) {
  if (!a || !b) return false;
  if (a.vesselId && b.vesselId) return a.vesselId === b.vesselId;
  if (a.vesselName && b.vesselName) return a.vesselName === b.vesselName;
  return false;
}

function ferryTerminalTurnaroundEstimate(turnarounds, terminalId) {
  return turnarounds?.[terminalId] || {
    terminalId,
    terminalName: terminalNameForId(terminalId),
    turnaroundMs: FERRY_OPERATIONAL_TURNAROUND_MS,
    basis: 'default-turnaround',
  };
}

function ferryGpsScheduleObservations(day) {
  const scheduledTrips = (day?.trips || [])
    .filter(trip => Number.isFinite(trip?.scheduledDepartureMs) && trip.direction)
    .sort((a, b) => a.scheduledDepartureMs - b.scheduledDepartureMs);
  if (!scheduledTrips.length) return { matched: [], missed: [] };
  const firstScheduledMs = scheduledTrips[0].scheduledDepartureMs;
  const serviceDepartures = ferryGpsObservedDepartures(day)
    .filter(departure => departure.ms >= firstScheduledMs - FERRY_GPS_STARTUP_IGNORE_MS);
  const nowMs = day?.sampledAtMs || Date.parse(day?.generatedAt || '') || null;
  return allocateFerryGpsDeparturesToSchedule(serviceDepartures, scheduledTrips, nowMs);
}

function ferryCompiledHistoryTrips(day) {
  return [...(ferryGpsScheduleObservations(day).observedTrips || [])]
    .filter(trip => Number.isFinite(trip?.actualDepartureMs))
    .sort((a, b) => a.actualDepartureMs - b.actualDepartureMs);
}

function ferryGpsObservedDepartures(day) {
  return ferryGpsTracks(day)
    .flatMap(track => ferryGpsObservedDeparturesForTrack(track))
    .sort((a, b) => a.ms - b.ms);
}

function ferryGpsTracks(day) {
  const route = ferryRouteForDay(day);
  const byVessel = new Map();
  for (const sample of compatibleFerryGpsSamples(day)) {
    addFerryGpsSample(byVessel, sample, sample.vesselName || 'Unknown', sample.vesselId || sample.vesselName || 'Unknown', route);
  }
  return [...byVessel.values()]
    .map(track => ({
      ...track,
      points: track.points.sort((a, b) => a.ms - b.ms),
    }))
    .filter(track => track.points.length > 1);
}

function compatibleFerryGpsSamples(day) {
  const route = ferryRouteForDay(day);
  const rawSamples = filterFerrySamplesForRoute(day?.vesselSamples, route);
  if (!rawSamples.length) return legacyFerryGpsSamples(day);
  const firstRawMs = Math.min(...rawSamples
    .map(sample => Date.parse(sample?.observedAt || ''))
    .filter(Number.isFinite));
  if (!Number.isFinite(firstRawMs)) return rawSamples;
  const legacyBackfill = legacyFerryGpsSamples(day)
    .filter(sample => {
      const ms = Date.parse(sample?.observedAt || '');
      return Number.isFinite(ms) && ms < firstRawMs;
    });
  return [...legacyBackfill, ...rawSamples];
}

function legacyFerryGpsSamples(day) {
  return (day?.trips || []).flatMap(trip =>
    (trip.observations || [])
      .filter(observation =>
        typeof observation?.latitude === 'number' &&
        typeof observation?.longitude === 'number'
      )
      .map(observation => ({
        ...observation,
        vesselName: observation.vesselName || trip.vesselName || 'Unknown',
        vesselId: observation.vesselId || trip.vesselId || observation.vesselName || trip.vesselName || 'Unknown',
      }))
  );
}

function addFerryGpsSample(byVessel, sample, vesselName, vesselId, route = DEFAULT_FERRY_ROUTE) {
  const ms = Date.parse(sample?.observedAt || '');
  if (!Number.isFinite(ms) ||
      typeof sample?.latitude !== 'number' ||
      typeof sample?.longitude !== 'number') {
    return;
  }
  const name = vesselName || 'Unknown';
  const id = vesselId || name;
  const key = `${id}:${name}`;
  const track = byVessel.get(key) || { key, name, id, routeKey: route.key, points: [], seen: new Set() };
  const sampleKey = [
    ms,
    sample.latitude.toFixed(5),
    sample.longitude.toFixed(5),
  ].join(':');
  if (!track.seen.has(sampleKey)) {
    track.seen.add(sampleKey);
    track.points.push({
      ms,
      pct: ferryTerminalProgress(sample.latitude, sample.longitude, route),
      routeKey: route.key,
      latitude: sample.latitude,
      longitude: sample.longitude,
      atDock: sample.atDock ?? null,
      speed: sample.speed ?? null,
      etaMs: sample.etaMs || null,
      leftDockMs: sample.leftDockMs || null,
      departingTerminalId: sample.departingTerminalId ?? null,
      arrivingTerminalId: sample.arrivingTerminalId ?? null,
    });
  }
  byVessel.set(key, track);
}

function ferryGpsObservedDeparturesForTrack(track) {
  const route = ferryRouteForKey(track.routeKey);
  let terminal = '';
  let pendingDeparture = null;
  const departures = [];
  for (const point of track.points) {
    const currentTerminal = ferryGpsTerminalZone(point.pct, route);
    const arrivalTerminal = ferryGpsDockTerminalZone(point.pct, route);
    if (pendingDeparture) {
      if (arrivalTerminal === pendingDeparture.toTerminal && point.atDock !== false) {
        pendingDeparture.arrivalMs = point.ms;
        departures.push(pendingDeparture);
        pendingDeparture = null;
        terminal = arrivalTerminal;
      }
      if (pendingDeparture &&
          currentTerminal &&
          currentTerminal !== pendingDeparture.toTerminal &&
          point.atDock !== false) {
        pendingDeparture = null;
        terminal = currentTerminal;
      }
      continue;
    }
    const currentTerminalId = currentTerminal === route.primary.name ? route.primary.id : route.secondary.id;
    const dockDeparture = terminal &&
      currentTerminal === terminal &&
      point.atDock === false &&
      (!point.arrivingTerminalId || point.departingTerminalId === currentTerminalId);
    if (terminal && (!currentTerminal || dockDeparture) && !pendingDeparture) {
      pendingDeparture = {
        direction: terminal === route.primary.name ? `${route.primary.slug}-to-${route.secondary.slug}` : `${route.secondary.slug}-to-${route.primary.slug}`,
        ms: point.ms,
        fromTerminal: terminal,
        toTerminal: terminal === route.primary.name ? route.secondary.name : route.primary.name,
        fromTerminalId: terminal === route.primary.name ? route.primary.id : route.secondary.id,
        toTerminalId: terminal === route.primary.name ? route.secondary.id : route.primary.id,
        vesselName: track.name,
        vesselId: track.id,
      };
    }
    if (!currentTerminal) continue;
    terminal = currentTerminal;
  }
  if (pendingDeparture) departures.push(pendingDeparture);
  return departures;
}

function ferryCompiledTripFromGpsDeparture(departure, scheduledTrip = null) {
  const route = ferryRouteForKey(scheduledTrip?.routeKey || departure?.routeKey);
  const scheduledActualMs = Number.isFinite(scheduledTrip?.actualDepartureMs)
    ? scheduledTrip.actualDepartureMs
    : null;
  const departureMs = scheduledActualMs ? Math.min(scheduledActualMs, departure.ms) : departure.ms;
  return {
    direction: departure.direction,
    fromTerminalName: departure.fromTerminal,
    toTerminalName: departure.toTerminal,
    fromTerminalId: departure.fromTerminalId ||
      (departure.fromTerminal === route.primary.name ? route.primary.id : route.secondary.id),
    toTerminalId: departure.toTerminalId ||
      (departure.toTerminal === route.primary.name ? route.primary.id : route.secondary.id),
    scheduledDepartureMs: scheduledTrip?.scheduledDepartureMs || null,
    actualDepartureMs: departureMs,
    arrivalMs: departure.arrivalMs || null,
    arrivalBasis: departure.arrivalMs ? 'gps-observed-terminal' : '',
    departureSpace: hasTripSpace(scheduledTrip?.departureSpace) ? scheduledTrip.departureSpace : null,
    space: hasTripSpace(scheduledTrip?.departureSpace)
      ? scheduledTrip.departureSpace
      : (hasTripSpace(scheduledTrip?.space) ? scheduledTrip.space : null),
    vesselName: departure.vesselName || scheduledTrip?.vesselName || 'Unknown',
    vesselId: departure.vesselId || scheduledTrip?.vesselId || null,
    departureSource: 'gps-sequence',
    gpsOnly: true,
  };
}

function allocateFerryGpsDeparturesToSchedule(departures, scheduledTrips, nowMs = null) {
  const tripsByDirection = scheduledTrips.reduce((byDirection, trip) => {
    const trips = byDirection.get(trip.direction) || [];
    trips.push(trip);
    byDirection.set(trip.direction, trips);
    return byDirection;
  }, new Map());
  const nextTripIndexByDirection = new Map();
  const matchedDirections = new Set();
  const matched = [];
  const missed = [];
  const observedTrips = [];
  for (const departure of departures) {
    const directionTrips = tripsByDirection.get(departure.direction) || [];
    let tripIndex = nextTripIndexByDirection.get(departure.direction) || 0;
    let trip = directionTrips[tripIndex];
    if (!trip) {
      observedTrips.push(ferryCompiledTripFromGpsDeparture(departure));
      continue;
    }
    if (tripIndex === 0 && departure.ms < trip.scheduledDepartureMs - FERRY_GPS_FIRST_DEPARTURE_GRACE_MS) {
      observedTrips.push(ferryCompiledTripFromGpsDeparture(departure));
      continue;
    }
    while (tripIndex + 1 < directionTrips.length &&
           departure.ms >= directionTrips[tripIndex + 1].scheduledDepartureMs) {
      missed.push(directionTrips[tripIndex]);
      tripIndex += 1;
      trip = directionTrips[tripIndex];
    }
    nextTripIndexByDirection.set(departure.direction, tripIndex + 1);
    matchedDirections.add(departure.direction);
    matched.push({ trip, departure });
    observedTrips.push(ferryCompiledTripFromGpsDeparture(departure, trip));
  }

  // Trailing missed slots: the sample clock acts as a virtual departure. Once a
  // slot's *successor* is also overdue (its scheduled time has elapsed past the
  // sample time by a grace) and no boat ever served it, the run was missed —
  // the overtaking rule above only fires when a later boat is observed, so a
  // route that simply stops or skips its tail end would otherwise never surface.
  // Restricted to directions that already produced a real departure (proof GPS
  // tracking was live, not just offline), and the latest still-due slot is left
  // unflagged so a boat merely running late is never prematurely called missed.
  if (Number.isFinite(nowMs)) {
    for (const [direction, directionTrips] of tripsByDirection) {
      if (!matchedDirections.has(direction)) continue;
      let tripIndex = nextTripIndexByDirection.get(direction) || 0;
      while (tripIndex + 1 < directionTrips.length &&
             directionTrips[tripIndex + 1].scheduledDepartureMs <= nowMs - FERRY_GPS_TRAILING_MISSED_GRACE_MS) {
        missed.push(directionTrips[tripIndex]);
        tripIndex += 1;
      }
      nextTripIndexByDirection.set(direction, tripIndex);
    }
  }

  return { matched, missed, observedTrips };
}

function ferryGpsTerminalZone(pct, route = DEFAULT_FERRY_ROUTE) {
  if (pct <= FERRY_GPS_TERMINAL_ZONE_PCT) return route.primary.name;
  if (pct >= 1 - FERRY_GPS_TERMINAL_ZONE_PCT) return route.secondary.name;
  return '';
}

function ferryGpsDockTerminalZone(pct, route = DEFAULT_FERRY_ROUTE) {
  if (pct <= FERRY_GPS_DOCK_ZONE_PCT) return route.primary.name;
  if (pct >= 1 - FERRY_GPS_DOCK_ZONE_PCT) return route.secondary.name;
  return '';
}

function ferryDockTerminalNameForPoint(point) {
  const route = ferryRouteForKey(point?.routeKey);
  if (!point) return '';
  if (point.atDock === false) return '';
  if (point.atDock === true) return ferryGpsTerminalZone(point.pct, route);
  return ferryGpsDockTerminalZone(point.pct, route);
}

function ferryTerminalCoordinatesForId(terminalId, route = DEFAULT_FERRY_ROUTE) {
  if (terminalId === route.primary.id) return route.primary;
  if (terminalId === route.secondary.id) return route.secondary;
  return null;
}

function ferryDistanceMeters(a, b) {
  if (!a || !b ||
      !Number.isFinite(a.latitude) ||
      !Number.isFinite(a.longitude) ||
      !Number.isFinite(b.lat) ||
      !Number.isFinite(b.lon)) {
    return null;
  }
  const radiusMeters = 6371000;
  const toRadians = degrees => degrees * Math.PI / 180;
  const dLat = toRadians(b.lat - a.latitude);
  const dLon = toRadians(b.lon - a.longitude);
  const lat1 = toRadians(a.latitude);
  const lat2 = toRadians(b.lat);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * radiusMeters * Math.asin(Math.sqrt(h)));
}

function ferryDistanceToTerminalMeters(point, terminalId, route = DEFAULT_FERRY_ROUTE) {
  return ferryDistanceMeters(point, ferryTerminalCoordinatesForId(terminalId, route));
}

function ferryTrackDockArrivalMs(track, terminalId, nowMs) {
  let arrivalMs = null;
  for (let i = track.points.length - 1; i >= 0; i -= 1) {
    const point = track.points[i];
    if (point.ms > nowMs) continue;
    const pointTerminalId = terminalIdForName(ferryDockTerminalNameForPoint(point));
    if (pointTerminalId !== terminalId) break;
    arrivalMs = point.ms;
  }
  return arrivalMs;
}

function ferryVesselPositionState(latest, route = DEFAULT_FERRY_ROUTE, terminalId = null, destinationTerminalId = null) {
  return {
    latitude: latest.latitude,
    longitude: latest.longitude,
    progressPct: latest.pct,
    distanceFromPrimaryMeters: ferryDistanceToTerminalMeters(latest, route.primary.id, route),
    distanceFromSecondaryMeters: ferryDistanceToTerminalMeters(latest, route.secondary.id, route),
    distanceFromDockMeters: terminalId ? ferryDistanceToTerminalMeters(latest, terminalId, route) : null,
    distanceToDestinationMeters: destinationTerminalId ? ferryDistanceToTerminalMeters(latest, destinationTerminalId, route) : null,
  };
}

function ferryTerminalProgress(lat, lon, route = DEFAULT_FERRY_ROUTE) {
  const ax = route.primary.lon;
  const ay = route.primary.lat;
  const bx = route.secondary.lon;
  const by = route.secondary.lat;
  const dx = bx - ax;
  const dy = by - ay;
  return clampNumber(((lon - ax) * dx + (lat - ay) * dy) / (dx * dx + dy * dy), 0, 1);
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function ferryVesselCorrectionSummary(day, nowMs = Date.now()) {
  const corrections = {};
  const trips = [...(day?.trips || [])]
    .filter(trip => trip?.scheduledDepartureMs)
    .sort((a, b) => a.scheduledDepartureMs - b.scheduledDepartureMs || a.direction.localeCompare(b.direction));
  const latestObservedTrip = trips
    .filter(trip => trip.actualDepartureMs && trip.vesselName && (nowMs - trip.actualDepartureMs) <= FERRY_VESSEL_CORRECTION_RECENCY_MS)
    .sort((a, b) => b.actualDepartureMs - a.actualDepartureMs)[0];
  if (!latestObservedTrip) return corrections;

  let expectedFromTerminalId = latestObservedTrip.toTerminalId;
  let lastCorrectedScheduledMs = latestObservedTrip.scheduledDepartureMs;
  const horizonMs = nowMs + FERRY_VESSEL_CORRECTION_LOOKAHEAD_MS;
  for (const trip of trips) {
    if (trip.scheduledDepartureMs <= lastCorrectedScheduledMs ||
        trip.scheduledDepartureMs < nowMs - FERRY_HISTORY_DEPARTURE_MATCH_MS ||
        trip.scheduledDepartureMs > horizonMs ||
        trip.actualDepartureMs ||
        trip.fromTerminalId !== expectedFromTerminalId) {
      continue;
    }
    corrections[ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs)] = {
      direction: trip.direction,
      fromTerminalId: trip.fromTerminalId,
      toTerminalId: trip.toTerminalId,
      scheduledDepartureMs: trip.scheduledDepartureMs,
      vesselName: latestObservedTrip.vesselName,
      vesselId: latestObservedTrip.vesselId || null,
      sourceScheduledDepartureMs: latestObservedTrip.scheduledDepartureMs,
      sourceActualDepartureMs: latestObservedTrip.actualDepartureMs,
      basis: 'recent-gps-chain',
    };
    expectedFromTerminalId = trip.toTerminalId;
    lastCorrectedScheduledMs = trip.scheduledDepartureMs;
  }
  return corrections;
}

function terminalNameForId(terminalId, route = null) {
  if (route) {
    if (terminalId === route.primary.id) return route.primary.name;
    if (terminalId === route.secondary.id) return route.secondary.name;
  }
  return TERMINAL_NAMES.get(terminalId) || String(terminalId || '');
}

function terminalIdForName(name, route = null) {
  if (route) {
    if (name === route.primary.name) return route.primary.id;
    if (name === route.secondary.name) return route.secondary.id;
  }
  return TERMINAL_IDS_BY_NAME.get(name) || null;
}

function ferryDirectionForTerminals(fromTerminalId, toTerminalId, route = null) {
  if (route) {
    if (fromTerminalId === route.primary.id && toTerminalId === route.secondary.id) {
      return `${route.primary.slug}-to-${route.secondary.slug}`;
    }
    if (fromTerminalId === route.secondary.id && toTerminalId === route.primary.id) {
      return `${route.secondary.slug}-to-${route.primary.slug}`;
    }
  }
  return `${terminalNameForId(fromTerminalId).toLowerCase()}-to-${terminalNameForId(toTerminalId).toLowerCase()}`;
}

function ferryOperationalScheduleBounds(day) {
  const route = ferryRouteForDay(day);
  const byTerminal = new Map();
  for (const trip of day?.trips || []) {
    if (!Number.isFinite(trip?.scheduledDepartureMs)) continue;
    const bounds = byTerminal.get(trip.fromTerminalId) || {
      fromTerminalId: trip.fromTerminalId,
      toTerminalId: trip.toTerminalId,
      direction: trip.direction || ferryDirectionForTerminals(trip.fromTerminalId, trip.toTerminalId, route),
      firstScheduledMs: trip.scheduledDepartureMs,
      finalScheduledMs: trip.scheduledDepartureMs,
    };
    bounds.firstScheduledMs = Math.min(bounds.firstScheduledMs, trip.scheduledDepartureMs);
    bounds.finalScheduledMs = Math.max(bounds.finalScheduledMs, trip.scheduledDepartureMs);
    byTerminal.set(trip.fromTerminalId, bounds);
  }
  return byTerminal;
}

function ferryRecentPassageVesselIds(day, nowMs) {
  const lookbackMs = FERRY_ONE_BOAT_LOOKBACK_CYCLES * ferryOperationalCycleMs(ferryRouteForDay(day));
  const ids = new Set();
  for (const departure of ferryGpsObservedDepartures(day)) {
    if (!Number.isFinite(departure?.ms)) continue;
    if (departure.ms > nowMs || nowMs - departure.ms > lookbackMs) continue;
    ids.add(departure.vesselId || departure.vesselName || 'Unknown');
  }
  return ids;
}

function ferryOneBoatOperationalMode(day, nowMs) {
  const route = ferryRouteForDay(day);
  if (!Number.isFinite(nowMs)) return { active: false, vesselIds: new Set() };
  const bounds = ferryOperationalScheduleBounds(day);
  const primary = bounds.get(route.primary.id);
  const secondary = bounds.get(route.secondary.id);
  if (!primary || !secondary) return { active: false, vesselIds: new Set() };
  if (nowMs < primary.firstScheduledMs + FERRY_OPERATIONAL_INTERVAL_MS ||
      nowMs < secondary.firstScheduledMs + FERRY_OPERATIONAL_INTERVAL_MS) {
    return { active: false, vesselIds: new Set() };
  }
  const vesselIds = ferryRecentPassageVesselIds(day, nowMs);
  return { active: vesselIds.size === 1, vesselIds };
}

// Least-squares slope of terminal-progress (pct) over minutes. Robust to
// per-sample GPS jitter — a single noisy fix can't swing the projected ETA the
// way a two-point endpoint slope can.
function ferryRobustProgressPerMinute(points) {
  if (!Array.isArray(points) || points.length < 2) return 0;
  const t0 = points[0].ms;
  let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const point of points) {
    const x = (point.ms - t0) / 60000;
    const y = point.pct;
    n += 1; sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const denominator = n * sxx - sx * sx;
  return denominator !== 0 ? (n * sxy - sx * sy) / denominator : 0;
}

function ferryVesselStatusSummary(day, nowMs = Date.now(), terminalTurnarounds = ferryRecentTerminalTurnarounds(day, nowMs)) {
  const route = ferryRouteForDay(day);
  const statuses = {};
  if (!Number.isFinite(nowMs)) return statuses;
  const oneBoatMode = ferryOneBoatOperationalMode(day, nowMs);
  for (const track of ferryGpsTracks(day)) {
    const recent = track.points
      .filter(point => point.ms <= nowMs && nowMs - point.ms <= FERRY_GPS_STATE_RECENCY_MS)
      .slice(-FERRY_GPS_STATE_SAMPLE_COUNT);
    if (!recent.length) continue;
    const latest = recent[recent.length - 1];
    const vesselId = track.id || track.name || 'Unknown';
    if (oneBoatMode.active && !oneBoatMode.vesselIds.has(vesselId)) continue;

    // Classification velocity over the short recent window — drives the
    // reversal / idle decisions, kept short so a real turn-around is caught fast.
    const first = recent[0];
    const elapsedMinutes = (latest.ms - first.ms) / 60000;
    const progressPerMinute = elapsedMinutes > 0 ? (latest.pct - first.pct) / elapsedMinutes : 0;
    const segmentDirections = [];
    for (let i = 1; i < recent.length; i += 1) {
      const delta = recent[i].pct - recent[i - 1].pct;
      if (Math.abs(delta) >= FERRY_GPS_MIN_PROGRESS_PER_MINUTE) segmentDirections.push(Math.sign(delta));
    }
    const reversed = segmentDirections.length > 1 && new Set(segmentDirections).size > 1;
    const expectedTerminalId = latest.arrivingTerminalId === route.primary.id ||
      latest.arrivingTerminalId === route.secondary.id
      ? latest.arrivingTerminalId
      : null;
    const expectedSign = expectedTerminalId === route.primary.id ? -1 :
      (expectedTerminalId === route.secondary.id ? 1 : 0);
    const motionSign = Math.abs(progressPerMinute) >= FERRY_GPS_MIN_PROGRESS_PER_MINUTE ? Math.sign(progressPerMinute) : 0;
    // WSF's LeftDock stamp proves a crossing is in progress even when progress is
    // flat: pulling away, or on final approach where it saturates before the dock.
    const wsfUnderway = latest.atDock === false && Number.isFinite(latest.leftDockMs) && expectedSign !== 0;
    const travelSign = motionSign || (wsfUnderway ? expectedSign : 0);

    // Which dock (if any) is this boat at? WSF's atDock flag (wide zone) or the
    // tight dock zone when the flag is absent.
    const dockTerminalId = terminalIdForName(ferryDockTerminalNameForPoint(latest), route);

    if (dockTerminalId) {
      const turnaround = ferryTerminalTurnaroundEstimate(terminalTurnarounds, dockTerminalId);
      const dockArrivalMs = ferryTrackDockArrivalMs(track, dockTerminalId, nowMs);
      const dwellCompleteMs = Number.isFinite(dockArrivalMs)
        ? dockArrivalMs + turnaround.turnaroundMs
        : nowMs;
      const stillDockedDepartureFloorMs = latest.atDock === true
        ? nowMs + FERRY_DOCKED_ACTIVE_LOADING_BUFFER_MS
        : nowMs;
      const availableMs = Math.max(dwellCompleteMs, stillDockedDepartureFloorMs);
      statuses[track.key] = {
        vesselName: track.name,
        vesselId: track.id,
        status: dockTerminalId === route.primary.id ? `at-${route.primary.slug}-dock` : `at-${route.secondary.slug}-dock`,
        terminalId: dockTerminalId,
        terminalName: terminalNameForId(dockTerminalId),
        dockedTerminalId: dockTerminalId,
        dockedTerminalName: terminalNameForId(dockTerminalId),
        dockArrivalMs,
        estimatedTurnaroundMs: turnaround.turnaroundMs,
        estimatedTurnaroundBasis: turnaround.basis,
        estimatedDwellCompleteMs: dwellCompleteMs,
        estimatedDockDepartureMs: availableMs,
        estimatedRemainingDockMs: Math.max(0, availableMs - nowMs),
        availableTerminalId: dockTerminalId,
        availableMs,
        observedAtMs: latest.ms,
        progressPct: latest.pct,
        position: ferryVesselPositionState(latest, route, dockTerminalId),
        basis: 'gps-vessel-state',
      };
      continue;
    }

    if (recent.length < 2) continue;

    if (reversed ||
        (expectedSign && motionSign !== 0 && motionSign !== expectedSign)) {
      statuses[track.key] = ferryReturningStatus(track, latest, reversed ? 'gps-motion-reversal' : 'not-making-way-to-expected-dock');
      continue;
    }
    if (travelSign === 0) continue;

    // Underway ETA. Prefer WSDOT's own published vessel ETA — it is already
    // smoothed and is far steadier than extrapolating an instantaneous GPS slope,
    // which swings wildly sample-to-sample when the boat is far out or slowing on
    // approach. Fall back to a least-squares velocity (robust to single-sample
    // jitter) over a longer window when WSF gives no ETA.
    const destinationTerminalId = travelSign > 0 ? route.secondary.id : route.primary.id;
    const remainingProgress = travelSign > 0 ? 1 - latest.pct : latest.pct;
    const smoothedPpm = ferryRobustProgressPerMinute(
      track.points.filter(point =>
        point.ms <= nowMs &&
        nowMs - point.ms <= FERRY_GPS_VELOCITY_WINDOW_MS &&
        point.atDock !== true));
    const etaPpm = Math.abs(smoothedPpm) >= FERRY_GPS_MIN_PROGRESS_PER_MINUTE ? smoothedPpm : progressPerMinute;
    // WSF publishes no ETA for the first minutes of a crossing, when the boat is
    // still accelerating and its speed says little about arrival. Use LeftDock
    // plus a normal crossing when known; otherwise extrapolate speed, but never
    // past 1.5 normal crossings.
    const derivedEtaMs = wsfUnderway
      ? Math.round(Math.max(
        latest.leftDockMs + route.crossingEstimateMs,
        latest.ms + remainingProgress * route.crossingEstimateMs
      ))
      : latest.ms + Math.round(Math.min(
        (remainingProgress / Math.abs(etaPpm)) * 60000,
        route.crossingEstimateMs * 1.5
      ));
    const wsfEtaMs = latest.etaMs;
    const etaMs = Number.isFinite(wsfEtaMs) &&
      wsfEtaMs > latest.ms &&
      wsfEtaMs - nowMs <= FERRY_OPERATIONAL_HORIZON_MS
      ? wsfEtaMs
      : derivedEtaMs;
    const turnaround = ferryTerminalTurnaroundEstimate(terminalTurnarounds, destinationTerminalId);
    const availableMs = etaMs + turnaround.turnaroundMs;
    statuses[track.key] = {
      vesselName: track.name,
      vesselId: track.id,
      status: destinationTerminalId === route.primary.id ? `underway-to-${route.primary.slug}` : `underway-to-${route.secondary.slug}`,
      terminalId: null,
      terminalName: null,
      destinationTerminalId,
      destinationTerminalName: terminalNameForId(destinationTerminalId),
      availableTerminalId: destinationTerminalId,
      etaMs,
      estimatedDockArrivalMs: etaMs,
      estimatedTurnaroundMs: turnaround.turnaroundMs,
      estimatedTurnaroundBasis: turnaround.basis,
      estimatedDockDepartureMs: availableMs,
      availableMs,
      turnaroundMs: turnaround.turnaroundMs,
      turnaroundBasis: turnaround.basis,
      turnaroundSourceDepartureMs: turnaround.departureMs || null,
      observedAtMs: latest.ms,
      progressPct: latest.pct,
      progressPerMinute,
      position: ferryVesselPositionState(latest, route, null, destinationTerminalId),
      basis: 'gps-vessel-state',
    };
  }
  return statuses;
}

function ferryReturningStatus(track, latest, reason) {
  const route = ferryRouteForKey(track.routeKey);
  const expectedTerminalId = latest.arrivingTerminalId === route.primary.id ||
    latest.arrivingTerminalId === route.secondary.id
    ? latest.arrivingTerminalId
    : null;
  const expectedFromTerminalId = expectedTerminalId === route.primary.id
    ? route.secondary.id
    : (expectedTerminalId === route.secondary.id ? route.primary.id : null);
  return {
    vesselName: track.name,
    vesselId: track.id,
    status: 'returning',
    terminalId: null,
    terminalName: null,
    expectedTerminalId,
    expectedTerminalName: expectedTerminalId ? terminalNameForId(expectedTerminalId) : null,
    expectedFromTerminalId,
    expectedFromTerminalName: expectedFromTerminalId ? terminalNameForId(expectedFromTerminalId) : null,
    availableTerminalId: null,
    availableMs: null,
    observedAtMs: latest.ms,
    progressPct: latest.pct,
    position: ferryVesselPositionState(latest, route, null, expectedTerminalId),
    basis: 'gps-vessel-state',
    reason,
  };
}

function activeVesselStatusForTrip(trip, vesselStatuses = {}) {
  if (!Number.isFinite(trip?.fromTerminalId)) return null;
  const statuses = Object.values(vesselStatuses)
    .filter(status =>
      status?.availableTerminalId === trip.fromTerminalId &&
      Number.isFinite(status.availableMs)
    )
    .sort((a, b) => a.availableMs - b.availableMs);
  return statuses.find(status => status.vesselName === trip.vesselName) || statuses[0] || null;
}

function currentScheduleTripForTerminal(trip, trips = [], referenceMs = Date.now()) {
  if (!Number.isFinite(trip?.fromTerminalId) || !Number.isFinite(referenceMs)) return null;
  const terminalTrips = trips
    .filter(other =>
      other?.fromTerminalId === trip.fromTerminalId &&
      Number.isFinite(other.scheduledDepartureMs)
    )
    .sort((a, b) => a.scheduledDepartureMs - b.scheduledDepartureMs);
  let match = null;
  for (const terminalTrip of terminalTrips) {
    if (terminalTrip.scheduledDepartureMs <= referenceMs) match = terminalTrip;
    else break;
  }
  return match || terminalTrips[0] || null;
}

function isCurrentScheduleTripForLiveTerminal(trip, trips = [], status = null, nowMs = Date.now()) {
  if (!Number.isFinite(trip?.scheduledDepartureMs) || !status) return false;
  const referenceMs = Math.max(nowMs, status.availableMs);
  return currentScheduleTripForTerminal(trip, trips, referenceMs) === trip;
}

function gpsDominantProjectionForTrip(trip, vesselStatuses = {}, nowMs = Date.now(), trips = []) {
  const status = activeVesselStatusForTrip(trip, vesselStatuses);
  if (!status) return null;
  if (!isCurrentScheduleTripForLiveTerminal(trip, trips, status, nowMs)) return null;
  const projectedDepartureMs = Math.max(trip.scheduledDepartureMs, status.availableMs, nowMs);
  return {
    direction: trip.direction,
    fromTerminalId: trip.fromTerminalId,
    toTerminalId: trip.toTerminalId,
    scheduledDepartureMs: trip.scheduledDepartureMs,
    scheduledReferenceMs: trip.scheduledDepartureMs,
    displayScheduledMs: trip.scheduledDepartureMs,
    projectedDepartureMs,
    delayMs: Math.max(0, projectedDepartureMs - trip.scheduledDepartureMs),
    vesselName: status.vesselName,
    vesselId: status.vesselId,
    sourceStatus: status.status,
    sourceObservedAtMs: status.observedAtMs,
    basis: status.basis || 'gps-vessel-state',
  };
}

function ferryOperationalPredictions(day, nowMs = Date.now(), vesselStatuses = ferryVesselStatusSummary(day, nowMs), terminalTurnarounds = ferryRecentTerminalTurnarounds(day, nowMs)) {
  const route = ferryRouteForKey(day?.routeKey);
  const departures = Object.values(ferryDepartureSummary(day));
  return buildOperationalDeparturePredictions({
    routeKey: route.key,
    nowMs,
    trips: day?.trips || [],
    vesselStates: Object.values(vesselStatuses).map(status => ({
      vesselName: status.vesselName,
      vesselId: status.vesselId,
      availableTerminalId: status.availableTerminalId,
      availableMs: status.availableMs,
      sourceStatus: status.status,
      observedAtMs: status.observedAtMs,
      basis: status.basis,
    })),
    observedDepartureKeys: departures.map(departure =>
      ferryDepartureKey(departure.fromTerminalId, departure.scheduledDepartureMs)),
    operationalCycleMs: ferryOperationalCycleMs(route),
    departureMatchMs: FERRY_HISTORY_DEPARTURE_MATCH_MS,
    horizonMs: FERRY_OPERATIONAL_HORIZON_MS,
  });
}

function ferryPredictedDepartureSummary(day, nowMs = Date.now()) {
  const terminalTurnarounds = ferryRecentTerminalTurnarounds(day, nowMs);
  const vesselStatuses = ferryVesselStatusSummary(day, nowMs, terminalTurnarounds);
  return ferryOperationalPredictions(day, nowMs, vesselStatuses, terminalTurnarounds);
}

function returningVesselForTrip(trip, vesselStatuses = {}, nowMs = Date.now()) {
  const candidates = Object.values(vesselStatuses)
    .filter(status =>
      status?.status === 'returning' &&
      status.expectedFromTerminalId === trip.fromTerminalId &&
      status.expectedTerminalId === trip.toTerminalId &&
      Number.isFinite(status.observedAtMs) &&
      Math.abs(nowMs - trip.scheduledDepartureMs) <= FERRY_HISTORY_DEPARTURE_MATCH_MS
    )
    .sort((a, b) => Math.abs(a.observedAtMs - trip.scheduledDepartureMs) - Math.abs(b.observedAtMs - trip.scheduledDepartureMs));
  return candidates[0] || null;
}

function ferryResolvedVesselSummary(day, nowMs = Date.now(), summaries = {}) {
  const resolved = {};
  const departures = summaries.departures || ferryDepartureSummary(day);
  const predictions = summaries.predictedDepartures || ferryPredictedDepartureSummary(day, nowMs);
  const corrections = summaries.vesselCorrections || ferryVesselCorrectionSummary(day, nowMs);
  const vesselStatuses = summaries.vesselStatuses || ferryVesselStatusSummary(day, nowMs);
  const trips = [...(day?.trips || [])]
    .filter(trip => Number.isFinite(trip?.scheduledDepartureMs))
    .sort((a, b) => a.scheduledDepartureMs - b.scheduledDepartureMs || a.direction.localeCompare(b.direction));

  for (const trip of trips) {
    const key = ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs);
    const departure = departures[key];
    const prediction = predictions[key];
    const correction = corrections[key];
    const returning = returningVesselForTrip(trip, vesselStatuses, nowMs);
    const vesselName = departure?.vesselName ||
      prediction?.vesselName ||
      correction?.vesselName ||
      returning?.vesselName ||
      trip.vesselName ||
      '';
    let source = '';
    if (departure?.vesselName) source = 'observed-departure';
    else if (prediction?.vesselName) source = 'predicted-departure';
    else if (correction?.vesselName) source = 'recent-gps-chain';
    else if (returning?.vesselName) source = 'returning-vessel';
    else if (trip.vesselName) source = 'schedule-row';
    else source = 'none';

    resolved[key] = {
      direction: trip.direction,
      fromTerminalId: trip.fromTerminalId,
      toTerminalId: trip.toTerminalId,
      scheduledDepartureMs: trip.scheduledDepartureMs,
      vesselName,
      vesselId: departure?.vesselId || prediction?.vesselId || correction?.vesselId || returning?.vesselId || trip.vesselId || null,
      source,
    };
  }

  for (const [key, entry] of Object.entries(resolved)) {
    if (entry.source !== 'schedule-row' || !entry.vesselName) continue;
    const conflict = Object.entries(resolved).some(([otherKey, other]) => {
      if (otherKey === key ||
          other.source !== 'schedule-row' ||
          other.vesselName !== entry.vesselName ||
          other.fromTerminalId !== entry.fromTerminalId) {
        return false;
      }
      return Math.abs(other.scheduledDepartureMs - entry.scheduledDepartureMs) < FERRY_MIN_SAME_VESSEL_GAP_MS;
    });
    if (conflict) {
      resolved[key] = {
        ...entry,
        vesselName: '',
        vesselId: null,
        source: 'suppressed-schedule-row',
        suppressedReason: 'same-vessel-same-direction-too-close',
      };
    }
  }

  return resolved;
}

function ferryResolvedSailingSummary(day, nowMs = Date.now(), summaries = {}) {
  const departures = summaries.departures || ferryDepartureSummary(day);
  const missedDepartures = summaries.missedDepartures || ferryMissedDepartureSummary(day);
  const predictedDepartures = summaries.predictedDepartures || ferryPredictedDepartureSummary(day, nowMs);
  const vesselStatuses = summaries.vesselStatuses || ferryVesselStatusSummary(day, nowMs);
  const resolvedVessels = summaries.resolvedVessels ||
    ferryResolvedVesselSummary(day, nowMs, { departures, predictedDepartures, vesselCorrections: summaries.vesselCorrections, vesselStatuses });
  const resolved = {};
  const trips = [...(day?.trips || [])]
    .filter(trip => Number.isFinite(trip?.scheduledDepartureMs))
    .sort((a, b) => a.scheduledDepartureMs - b.scheduledDepartureMs || a.direction.localeCompare(b.direction));

  for (const trip of trips) {
    const key = ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs);
    const departure = departures[key];
    const missed = missedDepartures[key];
    const prediction = predictedDepartures[key];
    const gpsDominantProjection = !departure
      ? gpsDominantProjectionForTrip(trip, vesselStatuses, nowMs, trips)
      : null;
    const returning = returningVesselForTrip(trip, vesselStatuses, nowMs);
    const projectedDepartureMs = gpsDominantProjection?.projectedDepartureMs ||
      prediction?.projectedDepartureMs ||
      null;
    const effectiveDepartureMs = departure?.actualDepartureMs ||
      projectedDepartureMs ||
      trip.scheduledDepartureMs;
    const delayMs = departure?.delayMs ??
      gpsDominantProjection?.delayMs ??
      prediction?.delayMs ??
      0;
    let status = 'scheduled';
    let timingSource = 'schedule-row';
    if (departure) {
      status = 'departed';
      timingSource = departure.source || 'observed-departure';
    } else if (gpsDominantProjection) {
      status = 'projected';
      timingSource = gpsDominantProjection.basis || 'gps-vessel-state';
    } else if (missed) {
      status = 'missed';
      timingSource = missed.source || 'missed-departure';
    } else if (returning) {
      status = 'returning';
      timingSource = returning.reason || 'gps-returning';
    } else if (prediction) {
      status = 'projected';
      timingSource = prediction.basis || 'gps-vessel-forecast';
    }
    if (status === 'scheduled' && effectiveDepartureMs < nowMs) {
      status = 'unknown';
      timingSource = 'server-unconfirmed';
    }

    const vessel = resolvedVessels[key] || {};
    const vesselSource = vessel.source || 'none';
    const displayVesselName = vesselSource === 'schedule-row' ? '' : (vessel.vesselName || '');
    resolved[key] = {
      direction: trip.direction,
      fromTerminalId: trip.fromTerminalId,
      toTerminalId: trip.toTerminalId,
      scheduledDepartureMs: trip.scheduledDepartureMs,
      scheduledReferenceMs: gpsDominantProjection?.scheduledReferenceMs || prediction?.scheduledReferenceMs || trip.scheduledDepartureMs,
      displayScheduledMs: gpsDominantProjection?.displayScheduledMs || prediction?.displayScheduledMs || trip.scheduledDepartureMs,
      effectiveDepartureMs,
      displayDepartureMs: effectiveDepartureMs,
      delayMs: Math.max(0, delayMs || 0),
      status,
      timingSource,
      isProjected: status === 'projected',
      isDeparted: status === 'departed',
      isMissed: status === 'missed',
      isUnknown: status === 'unknown',
      isReturning: status === 'returning',
      vesselName: displayVesselName,
      vesselId: displayVesselName ? (vessel.vesselId || null) : null,
      vesselSource,
    };
  }

  return resolved;
}

function observedVesselForTrip(trip, actualDepartureMs) {
  if (!actualDepartureMs || !Array.isArray(trip?.observations)) return null;
  const observations = trip.observations
    .filter(observation => observation?.vesselName && observation?.vesselId)
    .map(observation => ({
      vesselName: observation.vesselName,
      vesselId: observation.vesselId,
      leftDockMs: observation.leftDockMs || null,
      observedMs: Date.parse(observation.observedAt || ''),
    }));
  if (!observations.length) return null;
  const departureMatch = observations.find(observation =>
    observation.leftDockMs &&
    Math.abs(observation.leftDockMs - actualDepartureMs) <= FERRY_HISTORY_DEPARTURE_MATCH_MS
  );
  if (departureMatch) return {
    vesselName: departureMatch.vesselName,
    vesselId: departureMatch.vesselId,
  };
  const counts = new Map();
  for (const observation of observations) {
    const key = `${observation.vesselId}:${observation.vesselName}`;
    const count = counts.get(key) || {
      vesselName: observation.vesselName,
      vesselId: observation.vesselId,
      count: 0,
      latestMs: 0,
    };
    count.count += 1;
    count.latestMs = Math.max(count.latestMs, Number.isFinite(observation.observedMs) ? observation.observedMs : 0);
    counts.set(key, count);
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || b.latestMs - a.latestMs)[0] || null;
}

function writeFerryHistoryDay(day) {
  const route = ferryRouteForDay(day);
  const file = ferryHistoryFile(day.date, route);
  mkdirSync(dirname(file), { recursive: true });
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, JSON.stringify(day, null, 2));
  renameSync(tmpFile, file);
}

async function ferryScheduleDataForHistory(cacheKey, fromTerminal, toTerminal) {
  return cachedDataForHistory(cacheKey, WSF_API_MIN_INTERVAL_MS, () =>
    fetchWsfFerryScheduleData(fromTerminal, toTerminal));
}

async function ferrySpaceDataForHistory(cacheKey, fromTerminal, toTerminal) {
  return cachedDataForHistory(cacheKey, WSF_API_MIN_INTERVAL_MS, () =>
    fetchWsfFerrySpaceData(fromTerminal, toTerminal));
}

async function cachedDataForHistory(cacheKey, ttlMs, fetcher) {
  const hit = getCached(cacheKey);
  if (hit) return hit.data;

  const stale = getStale(cacheKey);
  if (stale) {
    refreshCacheInBackground(cacheKey, ttlMs, fetcher, null);
    return stale.data;
  }

  const data = await fetcher();
  setCache(cacheKey, data, ttlMs);
  return data;
}

function tripId(date, direction, scheduledDepartureMs) {
  return `${date}:${direction}:${scheduledDepartureMs}`;
}

function tripBelongsToFerryHistoryDate(scheduledDepartureMs, date) {
  const operationalDay = ferryHistoryOperationalDay(date);
  if (!operationalDay) return false;
  return scheduledDepartureMs >= operationalDay.startMs && scheduledDepartureMs < operationalDay.endMs;
}

function vesselDirectionMatchesTrip(vessel, trip) {
  if (!vessel || !trip) return false;
  if (vessel.departingTerminalId !== trip.fromTerminalId) return false;
  if (vessel.arrivingTerminalId === trip.toTerminalId) return true;
  return !vessel.atDock &&
    vessel.leftDockMs &&
    !vessel.arrivingTerminalId;
}

function vesselMatchesTrip(vessel, trip, nowMs) {
  if (!vessel || !trip) return false;
  if (!vesselDirectionMatchesTrip(vessel, trip)) return false;
  if (vessel.scheduledDepartureMs && Math.abs(vessel.scheduledDepartureMs - trip.scheduledDepartureMs) <= FERRY_HISTORY_DEPARTURE_MATCH_MS) return true;
  if (vessel.leftDockMs && Math.abs(vessel.leftDockMs - trip.scheduledDepartureMs) <= FERRY_HISTORY_DEPARTURE_MATCH_MS) return true;
  if (vessel.vesselName && trip.vesselName && vessel.vesselName === trip.vesselName) {
    return !vessel.scheduledDepartureMs &&
      !vessel.leftDockMs &&
      Math.abs(nowMs - trip.scheduledDepartureMs) <= FERRY_HISTORY_DEPARTURE_MATCH_MS;
  }
  return false;
}

function vesselMatchKey(vessel) {
  return vessel?.vesselId || `${vessel?.vesselName || 'Unknown'}:${vessel?.departingTerminalId || ''}:${vessel?.arrivingTerminalId || ''}`;
}

function ferryVesselSampleKey(sample) {
  return [
    sample?.observedAt || '',
    sample?.vesselId || sample?.vesselName || 'Unknown',
    sample?.latitude ?? '',
    sample?.longitude ?? '',
  ].join(':');
}

function mergeFerryVesselSamples(existingSamples = [], vessels = [], nowMs = Date.now()) {
  const nextSamples = vessels
    .filter(vessel => typeof vessel.latitude === 'number' && typeof vessel.longitude === 'number')
    .map(vessel => ({
      observedAt: new Date(nowMs).toISOString(),
      vesselId: vessel.vesselId || null,
      vesselName: vessel.vesselName || 'Unknown',
      atDock: vessel.atDock ?? null,
      speed: vessel.speed ?? null,
      etaMs: vessel.etaMs || null,
      leftDockMs: vessel.leftDockMs || null,
      departingTerminalId: vessel.departingTerminalId ?? null,
      arrivingTerminalId: vessel.arrivingTerminalId ?? null,
      scheduledDepartureMs: vessel.scheduledDepartureMs || null,
      latitude: vessel.latitude,
      longitude: vessel.longitude,
    }));
  const byKey = new Map();
  for (const sample of [...existingSamples, ...nextSamples]) {
    if (!sample || typeof sample.latitude !== 'number' || typeof sample.longitude !== 'number') continue;
    byKey.set(ferryVesselSampleKey(sample), sample);
  }
  return [...byKey.values()]
    .sort((a, b) => Date.parse(a.observedAt || '') - Date.parse(b.observedAt || ''));
}

function vesselMatchScore(vessel, trip, nowMs) {
  if (!vesselMatchesTrip(vessel, trip, nowMs)) return null;
  if (vessel.scheduledDepartureMs) return Math.abs(vessel.scheduledDepartureMs - trip.scheduledDepartureMs);
  if (vessel.leftDockMs) return Math.abs(vessel.leftDockMs - trip.scheduledDepartureMs);
  return Math.abs(nowMs - trip.scheduledDepartureMs);
}

function vesselMatchPriority(vessel) {
  if (!vessel) return 9;
  if (vessel.leftDockMs && !vessel.atDock) return 0;
  if (vessel.leftDockMs) return 1;
  if (vessel.scheduledDepartureMs && !vessel.atDock) return 2;
  if (vessel.etaMs && !vessel.atDock) return 3;
  if (vessel.scheduledDepartureMs) return 4;
  if (vessel.atDock) return 5;
  return 8;
}

function assignVesselsToTrips(vessels, trips, nowMs) {
  const candidates = [];
  for (const vessel of vessels) {
    const key = vesselMatchKey(vessel);
    for (const trip of trips) {
      const score = vesselMatchScore(vessel, trip, nowMs);
      if (score !== null) candidates.push({ key, vessel, tripId: trip.id, score, priority: vesselMatchPriority(vessel) });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.score - b.score);
  const usedVessels = new Set();
  const usedTrips = new Set();
  const assigned = new Map();
  for (const candidate of candidates) {
    if (usedVessels.has(candidate.key) || usedTrips.has(candidate.tripId)) continue;
    usedVessels.add(candidate.key);
    usedTrips.add(candidate.tripId);
    assigned.set(candidate.tripId, candidate.vessel);
  }
  return assigned;
}

function ferryHistoryTripStatus(trip, vessel, nowMs) {
  const route = ferryRouteForKey(trip?.routeKey);
  if (!trip.actualDepartureMs) {
    return trip.scheduledDepartureMs < nowMs ? 'scheduled-past' : 'scheduled';
  }
  const arrivalMs = trip.arrivalMs || trip.actualDepartureMs + route.crossingEstimateMs;
  if (arrivalMs <= nowMs ||
      (vessel?.atDock && vessel?.arrivingTerminalId === trip.toTerminalId && nowMs > trip.actualDepartureMs)) {
    return 'completed';
  }
  return 'in-progress';
}

function mergeTripObservation(existing, next, vessel, nowMs) {
  const route = ferryRouteForKey(next?.routeKey || existing?.routeKey);
  const actualDepartureMs = existing.actualDepartureMs || vessel?.leftDockMs || null;
  const vesselProvidedDeparture = vessel?.leftDockMs && vessel.leftDockMs === actualDepartureMs;
  const observedVesselName = vesselProvidedDeparture && vessel?.vesselName ? vessel.vesselName : null;
  const observedVesselId = vesselProvidedDeparture && vessel?.vesselId ? vessel.vesselId : null;
  const persistedObservedVessel = observedVesselForTrip(existing, actualDepartureMs);
  const persistedObservedVesselName = persistedObservedVessel?.vesselName || (actualDepartureMs ? existing.vesselName : '');
  const persistedObservedVesselId = persistedObservedVessel?.vesselId || (actualDepartureMs ? existing.vesselId : null);
  const observedArrivalMs = actualDepartureMs &&
    vessel?.atDock &&
    vessel?.arrivingTerminalId === next.toTerminalId &&
    nowMs > actualDepartureMs
    ? nowMs
    : null;
  const arrivalMs = observedArrivalMs ||
    (existing.arrivalBasis === 'observed-at-dock' ? existing.arrivalMs : null) ||
    vessel?.etaMs ||
    existing.arrivalMs ||
    next.scheduledDepartureMs + route.crossingEstimateMs;
  const arrivalBasis = observedArrivalMs
    ? 'observed-at-dock'
    : (existing.arrivalBasis === 'observed-at-dock' ? existing.arrivalBasis : (vessel?.etaMs ? 'wsf-eta' : (existing.arrivalBasis || 'scheduled-estimate')));
  const status = ferryHistoryTripStatus({ ...existing, ...next, actualDepartureMs, arrivalMs }, vessel, nowMs);
  const observation = vessel ? {
    observedAt: new Date(nowMs).toISOString(),
    vesselId: vessel.vesselId || null,
    vesselName: vessel.vesselName || next.vesselName || existing.vesselName || '',
    atDock: vessel.atDock ?? null,
    speed: vessel.speed ?? null,
    etaMs: vessel.etaMs || null,
    leftDockMs: vessel.leftDockMs || null,
    latitude: vessel.latitude ?? null,
    longitude: vessel.longitude ?? null,
  } : null;
  return {
    ...existing,
    ...next,
    space: mergeTripSpace(existing.space, next.space),
    departureSpace: mergeTripDepartureSpace(existing.departureSpace, existing.space, next.space, actualDepartureMs),
    vesselName: observedVesselName || persistedObservedVesselName || next.vesselName || vessel?.vesselName || '',
    vesselId: observedVesselId || persistedObservedVesselId || vessel?.vesselId || null,
    actualDepartureMs,
    arrivalMs,
    arrivalBasis,
    status,
    observations: [
      ...(Array.isArray(existing.observations) ? existing.observations : []),
      ...(observation ? [observation] : []),
    ].slice(-24),
  };
}

function mergeTripSpace(existing = {}, next = {}) {
  const hasNextSpace = next &&
    (Number.isFinite(next.driveUpSpaces) ||
     Number.isFinite(next.maxSpaces) ||
     next.hexColor);
  return hasNextSpace ? next : (existing || next || {});
}

function mergeTripDepartureSpace(existing = null, existingSpace = {}, nextSpace = {}, actualDepartureMs = null) {
  if (hasTripSpace(existing)) return existing;
  if (!actualDepartureMs) return null;
  const candidate = hasTripSpace(existingSpace) ? existingSpace : nextSpace;
  return hasTripSpace(candidate) ? { ...candidate } : null;
}

function applyGpsDepartureSpaceSnapshots(day) {
  const observations = ferryGpsScheduleObservations(day);
  for (const { trip, departure } of observations.matched || []) {
    if (hasTripSpace(trip.departureSpace) || !hasTripSpace(trip.space)) continue;
    trip.departureSpace = {
      ...trip.space,
      observedDepartureMs: departure.ms,
      observedDepartureAt: new Date(departure.ms).toISOString(),
    };
  }
}

function normalizeFerryPredictionSnapshots(snapshots = [], route = DEFAULT_FERRY_ROUTE) {
  if (!Array.isArray(snapshots)) return [];
  const byMs = new Map();
  for (const snapshot of snapshots) {
    const observedAtMs = Number(snapshot?.observedAtMs);
    if (!Number.isFinite(observedAtMs)) continue;
    const entries = Array.isArray(snapshot.entries) ? snapshot.entries : [];
    byMs.set(observedAtMs, {
      observedAt: snapshot.observedAt || new Date(observedAtMs).toISOString(),
      observedAtMs,
      modelVersion: snapshot.modelVersion || null,
      modelId: snapshot.modelId || null,
      routeKey: snapshot.routeKey || route.key,
      entries: entries
        .filter(entry =>
          Number.isFinite(entry?.fromTerminalId) &&
          Number.isFinite(entry?.scheduledDepartureMs)
        )
        .map(entry => ({
          key: ferryDepartureKey(entry.fromTerminalId, entry.scheduledDepartureMs),
          direction: entry.direction || '',
          fromTerminalId: entry.fromTerminalId,
          toTerminalId: entry.toTerminalId ?? null,
          scheduledDepartureMs: entry.scheduledDepartureMs,
          modelProjectedDepartureMs: Number.isFinite(entry.modelProjectedDepartureMs) ? entry.modelProjectedDepartureMs : null,
          modelStatus: entry.modelStatus || '',
          modelTimingSource: entry.modelTimingSource || '',
          modelDelayMs: Number.isFinite(entry.modelDelayMs) ? entry.modelDelayMs : null,
          modelVesselName: entry.modelVesselName || '',
          modelVesselId: entry.modelVesselId || null,
          modelSourceStatus: entry.modelSourceStatus || null,
          modelSourceObservedAtMs: Number.isFinite(entry.modelSourceObservedAtMs) ? entry.modelSourceObservedAtMs : null,
          modelEtaMs: Number.isFinite(entry.modelEtaMs) ? entry.modelEtaMs : null,
          modelAvailableMs: Number.isFinite(entry.modelAvailableMs) ? entry.modelAvailableMs : null,
          modelTurnaroundMs: Number.isFinite(entry.modelTurnaroundMs) ? entry.modelTurnaroundMs : null,
          modelTurnaroundBasis: entry.modelTurnaroundBasis || null,
          modelProgressPct: Number.isFinite(entry.modelProgressPct) ? entry.modelProgressPct : null,
          wsfScheduledDepartureMs: Number.isFinite(entry.wsfScheduledDepartureMs) ? entry.wsfScheduledDepartureMs : null,
          wsfEtaMs: Number.isFinite(entry.wsfEtaMs) ? entry.wsfEtaMs : null,
          wsfLeftDockMs: Number.isFinite(entry.wsfLeftDockMs) ? entry.wsfLeftDockMs : null,
          wsfVesselName: entry.wsfVesselName || '',
          wsfVesselId: entry.wsfVesselId || null,
        })),
    });
  }
  return [...byMs.values()].sort((a, b) => a.observedAtMs - b.observedAtMs);
}

function ferryTripAsOf(trip, nowMs) {
  const observations = (Array.isArray(trip?.observations) ? trip.observations : [])
    .filter(observation => {
      const observedMs = Date.parse(observation?.observedAt || '');
      return Number.isFinite(observedMs) && observedMs <= nowMs;
    });
  const actualDepartureMs = Number.isFinite(trip?.actualDepartureMs) && trip.actualDepartureMs <= nowMs
    ? trip.actualDepartureMs
    : null;
  const arrivalMs = Number.isFinite(trip?.arrivalMs) && trip.arrivalMs <= nowMs
    ? trip.arrivalMs
    : (actualDepartureMs ? trip.arrivalMs : trip.scheduledDepartureMs + ferryRouteForKey(trip?.routeKey).crossingEstimateMs);
  const arrivalBasis = Number.isFinite(trip?.arrivalMs) && trip.arrivalMs <= nowMs
    ? trip.arrivalBasis
    : (actualDepartureMs ? trip.arrivalBasis : 'scheduled-estimate');
  return {
    ...trip,
    actualDepartureMs,
    arrivalMs,
    arrivalBasis,
    observations,
  };
}

function ferryHistoryDayAsOf(day, nowMs) {
  const route = ferryRouteForDay(day);
  return normalizeFerryHistoryDay({
    ...day,
    sampledAtMs: nowMs,
    generatedAt: new Date(nowMs).toISOString(),
    trips: (day?.trips || []).map(trip => ferryTripAsOf(trip, nowMs)),
    currentVessels: [],
    vesselSamples: (day?.vesselSamples || []).filter(sample => {
      const observedMs = Date.parse(sample?.observedAt || '');
      return Number.isFinite(observedMs) && observedMs <= nowMs;
    }),
    predictionSnapshots: [],
    routeKey: route.key,
    route: ferryRouteClientConfig(route),
  });
}

function latestWsfSampleBySailing(day, nowMs) {
  const samples = {};
  for (const sample of compatibleFerryGpsSamples(day)) {
    const observedMs = Date.parse(sample?.observedAt || '');
    if (!Number.isFinite(observedMs) ||
        observedMs > nowMs ||
        !Number.isFinite(sample?.departingTerminalId) ||
        !Number.isFinite(sample?.scheduledDepartureMs)) {
      continue;
    }
    const key = ferryDepartureKey(sample.departingTerminalId, sample.scheduledDepartureMs);
    if (!samples[key] || observedMs >= samples[key].observedMs) {
      samples[key] = {
        observedMs,
        vesselName: sample.vesselName || '',
        vesselId: sample.vesselId || null,
        scheduledDepartureMs: sample.scheduledDepartureMs,
        etaMs: Number.isFinite(sample.etaMs) ? sample.etaMs : null,
        leftDockMs: Number.isFinite(sample.leftDockMs) ? sample.leftDockMs : null,
      };
    }
  }
  return samples;
}

function ferryPredictionSnapshot(day, nowMs = Date.now()) {
  const route = ferryRouteForDay(day);
  const asOfDay = ferryHistoryDayAsOf(day, nowMs);
  const terminalTurnarounds = ferryRecentTerminalTurnarounds(asOfDay, nowMs);
  const vesselStatuses = ferryVesselStatusSummary(asOfDay, nowMs, terminalTurnarounds);
  const predictedDepartures = ferryPredictedDepartureSummary(asOfDay, nowMs);
  const departures = ferryDepartureSummary(asOfDay);
  const missedDepartures = ferryMissedDepartureSummary(asOfDay);
  const vesselCorrections = ferryVesselCorrectionSummary(asOfDay, nowMs);
  const routeDelays = ferryRouteDelaySummary(asOfDay, nowMs);
  const resolvedVessels = ferryResolvedVesselSummary(asOfDay, nowMs, {
    departures,
    predictedDepartures,
    vesselCorrections,
    vesselStatuses,
  });
  const resolvedSailings = ferryResolvedSailingSummary(asOfDay, nowMs, {
    departures,
    missedDepartures,
    predictedDepartures,
    vesselCorrections,
    vesselStatuses,
    resolvedVessels,
    routeDelays,
  });
  const wsfBySailing = latestWsfSampleBySailing(asOfDay, nowMs);
  const entries = (asOfDay.trips || [])
    .filter(trip =>
      Number.isFinite(trip?.scheduledDepartureMs) &&
      trip.scheduledDepartureMs >= nowMs - FERRY_DEPARTURE_METRICS_LOOKBACK_MS &&
      trip.scheduledDepartureMs <= nowMs + FERRY_OPERATIONAL_HORIZON_MS
    )
    .map(trip => {
      const key = ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs);
      const resolved = resolvedSailings[key] || {};
      const prediction = predictedDepartures[key] || {};
      const projectionStatus = activeVesselStatusForTrip(trip, vesselStatuses) || null;
      const wsf = wsfBySailing[key] || {};
      return {
        key,
        direction: trip.direction,
        fromTerminalId: trip.fromTerminalId,
        toTerminalId: trip.toTerminalId,
        scheduledDepartureMs: trip.scheduledDepartureMs,
        modelProjectedDepartureMs: Number.isFinite(resolved.effectiveDepartureMs) ? resolved.effectiveDepartureMs : null,
        modelStatus: resolved.status || '',
        modelTimingSource: resolved.timingSource || '',
        modelDelayMs: Number.isFinite(resolved.delayMs) ? resolved.delayMs : null,
        modelVesselName: resolved.vesselName || prediction.vesselName || '',
        modelVesselId: resolved.vesselId || prediction.vesselId || null,
        modelSourceStatus: projectionStatus?.status || prediction.sourceStatus || null,
        modelSourceObservedAtMs: projectionStatus?.observedAtMs || prediction.sourceObservedAtMs || null,
        modelEtaMs: projectionStatus?.etaMs || projectionStatus?.estimatedDockArrivalMs || null,
        modelAvailableMs: projectionStatus?.availableMs || prediction.projectedDepartureMs || null,
        modelTurnaroundMs: projectionStatus?.estimatedTurnaroundMs || projectionStatus?.turnaroundMs || null,
        modelTurnaroundBasis: projectionStatus?.estimatedTurnaroundBasis || projectionStatus?.turnaroundBasis || null,
        modelProgressPct: Number.isFinite(projectionStatus?.progressPct) ? projectionStatus.progressPct : null,
        wsfScheduledDepartureMs: Number.isFinite(wsf.scheduledDepartureMs) ? wsf.scheduledDepartureMs : trip.scheduledDepartureMs,
        wsfEtaMs: Number.isFinite(wsf.etaMs) ? wsf.etaMs : null,
        wsfLeftDockMs: Number.isFinite(wsf.leftDockMs) ? wsf.leftDockMs : null,
        wsfVesselName: wsf.vesselName || trip.vesselName || '',
        wsfVesselId: wsf.vesselId || trip.vesselId || null,
      };
    });
  return {
    observedAt: new Date(nowMs).toISOString(),
    observedAtMs: nowMs,
    modelVersion: pkg.version,
    modelId: FERRY_PREDICTION_MODEL_ID,
    routeKey: route.key,
    entries,
  };
}

function mergeFerryPredictionSnapshots(existingSnapshots = [], snapshot) {
  const normalized = normalizeFerryPredictionSnapshots(existingSnapshots);
  if (!snapshot || !Number.isFinite(snapshot.observedAtMs)) return normalized;
  const byMs = new Map(normalized.map(entry => [entry.observedAtMs, entry]));
  byMs.set(snapshot.observedAtMs, snapshot);
  return normalizeFerryPredictionSnapshots([...byMs.values()])
    .slice(-36 * 60);
}

function roundHundredths(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : value;
}

function ferryDepartureMetricsPayload(day) {
  const route = ferryRouteForDay(day);
  const snapshots = normalizeFerryPredictionSnapshots(day.predictionSnapshots, route);
  const trips = (ferryCompiledHistoryTrips(day).length ? ferryCompiledHistoryTrips(day) : (day.trips || []))
    .filter(trip =>
      Number.isFinite(trip?.actualDepartureMs) &&
      Number.isFinite(trip?.scheduledDepartureMs) &&
      Number.isFinite(trip?.fromTerminalId)
    )
    .sort((a, b) => a.actualDepartureMs - b.actualDepartureMs);
  const tripsByKey = new Map(trips.map(trip => [ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs), trip]));
  const seriesByKey = new Map();
  for (const snapshot of snapshots) {
    for (const entry of snapshot.entries || []) {
      const trip = tripsByKey.get(ferryDepartureKey(entry.fromTerminalId, entry.scheduledDepartureMs));
      if (!trip) continue;
      const minutesBeforeDeparture = (trip.actualDepartureMs - snapshot.observedAtMs) / 60000;
      if (minutesBeforeDeparture < 0 || minutesBeforeDeparture > 90) continue;
      const modelErrorMinutes = Number.isFinite(entry.modelProjectedDepartureMs)
        ? (entry.modelProjectedDepartureMs - trip.actualDepartureMs) / 60000
        : null;
      const wsfScheduleErrorMinutes = Number.isFinite(entry.wsfScheduledDepartureMs)
        ? (entry.wsfScheduledDepartureMs - trip.actualDepartureMs) / 60000
        : null;
      // Only the fields the history page's estimate chart and its hover
      // tooltip consume; the full snapshot detail stays in the day file.
      // Thousands of points ship per response, so extra fields and float
      // noise directly cost TV-browser parse time.
      const point = {
        observedAtMs: snapshot.observedAtMs,
        minutesBeforeDeparture: roundHundredths(minutesBeforeDeparture),
        modelProjectedDepartureMs: entry.modelProjectedDepartureMs,
        modelErrorMinutes: roundHundredths(modelErrorMinutes),
        modelTimingSource: entry.modelTimingSource,
        modelEtaMs: entry.modelEtaMs,
        modelTurnaroundMs: entry.modelTurnaroundMs,
        wsfScheduledDepartureMs: entry.wsfScheduledDepartureMs,
        wsfScheduleErrorMinutes: roundHundredths(wsfScheduleErrorMinutes),
      };
      const key = ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs);
      const rows = seriesByKey.get(key) || [];
      rows.push(point);
      seriesByKey.set(key, rows);
    }
  }
  const series = [];
  for (const trip of trips) {
    const key = ferryDepartureKey(trip.fromTerminalId, trip.scheduledDepartureMs);
    const points = (seriesByKey.get(key) || [])
      .sort((a, b) => b.minutesBeforeDeparture - a.minutesBeforeDeparture);
    if (!points.length) continue;
    series.push({
      key,
      direction: trip.direction,
      fromTerminalId: trip.fromTerminalId,
      toTerminalId: trip.toTerminalId,
      fromTerminalName: trip.fromTerminalName || terminalNameForId(trip.fromTerminalId, route),
      toTerminalName: trip.toTerminalName || terminalNameForId(trip.toTerminalId, route),
      scheduledDepartureMs: trip.scheduledDepartureMs,
      actualDepartureMs: trip.actualDepartureMs,
      vesselName: trip.vesselName || '',
      vesselId: trip.vesselId || null,
      points,
    });
  }
  const sixtyMinuteAccuracy = summarizeSixtyMinuteAccuracy(series);
  return {
    date: day.date,
    generatedAt: day.generatedAt,
    sampledAtMs: day.sampledAtMs || null,
    routeKey: route.key,
    route: ferryRouteClientConfig(route),
    snapshotCount: snapshots.length,
    modelId: FERRY_PREDICTION_MODEL_ID,
    sixtyMinuteAccuracy: {
      ...sixtyMinuteAccuracy,
      status: day.date < ferryHistoryDateForMs() ? 'final' : 'provisional',
    },
    series,
  };
}

function hasTripSpace(space = {}) {
  return Boolean(space) &&
    (Number.isFinite(space.driveUpSpaces) ||
     Number.isFinite(space.maxSpaces) ||
     space.hexColor);
}

function tripsFromSchedule(date, route, direction, fromTerminal, toTerminal, schedule, spaceByDeparture = {}) {
  const times = schedule?.TerminalCombos?.[0]?.Times || [];
  return times
    .map(time => {
      const scheduledDepartureMs = parseDepartureMs(time);
      if (!scheduledDepartureMs || !tripBelongsToFerryHistoryDate(scheduledDepartureMs, date)) return null;
      const space = spaceByDeparture[String(scheduledDepartureMs)] || {};
      const vesselName = space.vesselName || time.VesselName || time.VesselNameOverride || '';
      return {
        id: tripId(date, direction, scheduledDepartureMs),
        date,
        routeKey: route.key,
        direction,
        fromTerminalId: fromTerminal,
        toTerminalId: toTerminal,
        fromTerminalName: terminalNameForId(fromTerminal, route),
        toTerminalName: terminalNameForId(toTerminal, route),
        scheduledDepartureMs,
        actualDepartureMs: null,
        arrivalMs: scheduledDepartureMs + route.crossingEstimateMs,
        arrivalBasis: 'scheduled-estimate',
        vesselName,
        vesselId: null,
        status: 'scheduled',
        space: {
          driveUpSpaces: space.driveUpSpaces ?? null,
          maxSpaces: space.maxSpaces ?? null,
          hexColor: space.hexColor ?? null,
        },
        observations: [],
      };
    })
    .filter(Boolean);
}

async function recordFerryHistoryDay(date = ferryHistoryDateForMs(), nowMs = Date.now(), route = DEFAULT_FERRY_ROUTE) {
  if (!isIsoDate(date)) throw new Error('date must be YYYY-MM-DD');
  const existing = readFerryHistoryDay(date, route);
  if (existing.sampledAtMs && nowMs - existing.sampledAtMs < FERRY_HISTORY_SAMPLE_INTERVAL_MS) {
    return existing;
  }

  const outboundKey = ferryCacheKey(route, route.primary.slug);
  const inboundKey = ferryCacheKey(route, route.secondary.slug);
  const [outboundSchedule, outboundSpace, inboundSchedule, inboundSpace, vesselData] = await Promise.all([
    ferryScheduleDataForHistory(outboundKey, route.primary.id, route.secondary.id),
    ferrySpaceDataForHistory(`${outboundKey}_space`, route.primary.id, route.secondary.id),
    ferryScheduleDataForHistory(inboundKey, route.secondary.id, route.primary.id),
    ferrySpaceDataForHistory(`${inboundKey}_space`, route.secondary.id, route.primary.id),
    fetchFerryVesselsData(route),
  ]);

  const scheduledTrips = [
    ...tripsFromSchedule(date, route, `${route.primary.slug}-to-${route.secondary.slug}`, route.primary.id, route.secondary.id, outboundSchedule, outboundSpace),
    ...tripsFromSchedule(date, route, `${route.secondary.slug}-to-${route.primary.slug}`, route.secondary.id, route.primary.id, inboundSchedule, inboundSpace),
  ];

  const vessels = Array.isArray(vesselData?.vessels) ? vesselData.vessels : [];
  const byId = new Map((existing.trips || []).map(trip => [trip.id, trip]));
  const assignmentTrips = scheduledTrips.map(scheduled => ({ ...byId.get(scheduled.id), ...scheduled }));
  const assignedVessels = assignVesselsToTrips(vessels, assignmentTrips, nowMs);
  for (const scheduled of scheduledTrips) {
    const existingTrip = byId.get(scheduled.id) || {};
    const vessel = assignedVessels.get(scheduled.id);
    byId.set(scheduled.id, mergeTripObservation(existingTrip, scheduled, vessel, nowMs));
  }

  const vesselSamples = mergeFerryVesselSamples(existing.vesselSamples, vessels, nowMs);
  const trips = [...byId.values()]
    .filter(trip => trip.date === date)
    .sort((a, b) => a.scheduledDepartureMs - b.scheduledDepartureMs || a.direction.localeCompare(b.direction));

  const day = {
    date,
    routeKey: route.key,
    route: ferryRouteClientConfig(route),
    operationalDay: ferryHistoryOperationalDay(date),
    generatedAt: new Date(nowMs).toISOString(),
    sampledAtMs: nowMs,
    retentionDays: null,
    retentionPolicy: 'permanent',
    trips,
    currentVessels: vessels,
    vesselSamples,
    predictionSnapshots: mergeFerryPredictionSnapshots(existing.predictionSnapshots, ferryPredictionSnapshot({
      ...existing,
      date,
      routeKey: route.key,
      route: ferryRouteClientConfig(route),
      operationalDay: ferryHistoryOperationalDay(date),
      trips,
      currentVessels: vessels,
      vesselSamples,
    }, nowMs)),
    errors: [outboundSchedule, outboundSpace, inboundSchedule, inboundSpace, vesselData]
      .map(value => value?.error)
      .filter(Boolean),
  };
  applyGpsDepartureSpaceSnapshots(day);
  writeFerryHistoryDay(day);
  return day;
}

// predictionSnapshots stays in the on-disk day file for the
// departure-metrics endpoint, but it dwarfs the rest of the day (per-minute
// snapshots of every sailing — ~94% of the payload by evening) and the
// history page never reads it, so keep it out of the response.
function ferryHistoryResponseDay(day) {
  const { predictionSnapshots, ...rest } = day;
  return rest;
}

function ferryHistoryEndpoint(route = DEFAULT_FERRY_ROUTE) {
  return async (req, res) => {
    const date = String(req.query.date || ferryHistoryDateForMs()).trim();
    if (!isIsoDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    try {
      const today = ferryHistoryDateForMs();
      const day = date === today ? await recordFerryHistoryDay(date, Date.now(), route) : readFerryHistoryDay(date, route);
      res.json(ferryHistoryResponseDay(day));
    } catch (e) {
      const existing = readFerryHistoryDay(date, route);
      res.status(existing.generatedAt ? 200 : 500).json({
        ...ferryHistoryResponseDay(existing),
        error: e.message,
      });
    }
  };
}

// Assemble the full /departures payload for a recorded day. `resolvedSailings`
// is the chip's only input and the history page's departure-truth fallback; the
// other maps are the GPS model's intermediate stages, emitted for the history
// page and tests. nowMs is anchored to the day's last sample so a cached day
// reads back identically.
function ferryDeparturesPayload(day) {
  const nowMs = day.sampledAtMs || Date.now();
  const departures = ferryDepartureSummary(day);
  const missedDepartures = ferryMissedDepartureSummary(day);
  const compiledHistoryTrips = ferryCompiledHistoryTrips(day);
  const terminalTurnarounds = ferryRecentTerminalTurnarounds(day, nowMs);
  const vesselCorrections = ferryVesselCorrectionSummary(day, nowMs);
  const vesselStatuses = ferryVesselStatusSummary(day, nowMs, terminalTurnarounds);
  const predictedDepartures = ferryPredictedDepartureSummary(day, nowMs);
  const routeDelays = ferryRouteDelaySummary(day, nowMs);
  const resolvedVessels = ferryResolvedVesselSummary(day, nowMs, { departures, predictedDepartures, vesselCorrections, vesselStatuses });
  return {
    date: day.date,
    generatedAt: day.generatedAt,
    sampledAtMs: day.sampledAtMs || null,
    departures,
    missedDepartures,
    compiledHistoryTrips,
    vesselCorrections,
    vesselStatuses,
    vesselStates: vesselStatuses,
    terminalTurnarounds,
    predictedDepartures,
    resolvedVessels,
    resolvedSailings: ferryResolvedSailingSummary(day, nowMs, { departures, missedDepartures, predictedDepartures, vesselCorrections, vesselStatuses, resolvedVessels, routeDelays }),
    routeDelays,
  };
}

function ferryDeparturesEndpoint(route = DEFAULT_FERRY_ROUTE) {
  return async (req, res) => {
    const date = String(req.query.date || ferryHistoryDateForMs()).trim();
    if (!isIsoDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    try {
      const today = ferryHistoryDateForMs();
      const day = date === today ? await recordFerryHistoryDay(date, Date.now(), route) : readFerryHistoryDay(date, route);
      res.json(ferryDeparturesPayload(day));
    } catch (e) {
      const existing = readFerryHistoryDay(date, route);
      res.status(existing.generatedAt ? 200 : 500).json({ ...ferryDeparturesPayload(existing), error: e.message });
    }
  };
}

function ferryDepartureMetricsEndpoint(route = DEFAULT_FERRY_ROUTE) {
  return async (req, res) => {
    const date = String(req.query.date || ferryHistoryDateForMs()).trim();
    if (!isIsoDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    try {
      const today = ferryHistoryDateForMs();
      const day = date === today ? await recordFerryHistoryDay(date, Date.now(), route) : readFerryHistoryDay(date, route);
      res.json(ferryDepartureMetricsPayload(day));
    } catch (e) {
      const existing = readFerryHistoryDay(date, route);
      res.status(existing.generatedAt ? 200 : 500).json({ ...ferryDepartureMetricsPayload(existing), error: e.message });
    }
  };
}

app.get('/api/ferry/history', ferryHistoryEndpoint(FERRY_ROUTES.whidbey));
app.get('/api/ferry/departures', ferryDeparturesEndpoint(FERRY_ROUTES.whidbey));
app.get('/api/ferry/departure-metrics', ferryDepartureMetricsEndpoint(FERRY_ROUTES.whidbey));
app.get('/api/bainbridge/ferry/history', ferryHistoryEndpoint(FERRY_ROUTES.bainbridge));
app.get('/api/bainbridge/ferry/departures', ferryDeparturesEndpoint(FERRY_ROUTES.bainbridge));
app.get('/api/bainbridge/ferry/departure-metrics', ferryDepartureMetricsEndpoint(FERRY_ROUTES.bainbridge));

app.get('/ferry-history', (req, res) => {
  sendHtmlPage(res, 'ferry-history.html');
});

// Departure estimate error charts live on their own page: they exist to
// debug the prediction model and their metrics payload is far too heavy to
// ship with every history-page refresh.
app.get('/estimate', (req, res) => {
  sendHtmlPage(res, 'estimate.html');
});

app.get('/bainbridge/estimate', (req, res) => {
  sendRoutePage(res, 'estimate.html', FERRY_ROUTES.bainbridge);
});

app.get('/bainbridge', (req, res) => {
  sendRoutePage(res, 'index.html', FERRY_ROUTES.bainbridge);
});

app.get('/bainbridge/ferry-history', (req, res) => {
  sendRoutePage(res, 'ferry-history.html', FERRY_ROUTES.bainbridge);
});

// ── Client config (feature flags) ──────────────────────
app.get('/api/config', (req, res) => {
  res.json({
    ferryHistorySampleMs: FERRY_HISTORY_SAMPLE_INTERVAL_MS,
    googleClientId: googleClientId() || null,
    version: pkg.version,
  });
});

// ── Cache status (debug) ───────────────────────────────────────────────
app.get('/api/cache-status', (req, res) => {
  const status = {};
  for (const [key, entry] of Object.entries(cache)) {
    status[key] = {
      cachedAt: new Date(entry.cachedAt).toISOString(),
      expiresAt: new Date(entry.expiresAt).toISOString(),
      expired: Date.now() > entry.expiresAt,
    };
  }
  res.json(status);
});

// Returns the current Pacific UTC offset string: "-07:00" (PDT) or "-08:00" (PST)
function pacificOffset() {
  const now = new Date();
  const pacStr = now.toLocaleString('sv-SE', { timeZone: CONFIG.timezone });
  const pacEpoch = new Date(pacStr.replace(' ', 'T') + 'Z').getTime();
  const diffH = Math.round((pacEpoch - now.getTime()) / 3600000);
  return diffH >= 0 ? `+${String(diffH).padStart(2,'0')}:00` : `-${String(-diffH).padStart(2,'0')}:00`;
}

function formatDate(d) {
  // Always use the Pacific calendar date regardless of server timezone
  return formatCalendarDate(d).replace(/-/g, ''); // "YYYYMMDD"
}

// Hosting providers such as Railway inject the socket port at runtime.
// App settings still live in config.json; PORT is deployment plumbing.
const listenPort = Number(process.env.PORT || CONFIG.port);
app.listen(listenPort, () => {
  console.log(`Whidbey Dashboard running at http://localhost:${listenPort}`);
  const sample = () => {
    for (const route of Object.values(FERRY_ROUTES)) {
      recordFerryHistoryDay(ferryHistoryDateForMs(), Date.now(), route)
        .catch(e => console.warn(`[ferry-history:${route.key}] sample failed: ${e.message}`));
    }
  };
  setTimeout(sample, 15 * 1000).unref?.();
  setInterval(sample, FERRY_HISTORY_SAMPLE_INTERVAL_MS).unref?.();
  setTimeout(keepWeatherFresh, 5 * 1000).unref?.();
  setTimeout(keepTideSurgeFresh, 5 * 1000).unref?.();
  setInterval(keepTideSurgeFresh, 60 * 1000).unref?.();
  setInterval(keepWeatherFresh, WEATHER_KEEP_FRESH_INTERVAL_MS).unref?.();
});
