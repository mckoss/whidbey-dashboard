/**
 * Whidbey Dashboard — API test suite
 * Run with: node --test test/api.test.js
 *
 * Requires a running server on localhost:3000.
 * Start it first: npm start &
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import {
  FERRY_PREDICTION_MODEL_ID,
  buildOperationalDeparturePredictions,
  summarizeSixtyMinuteAccuracy,
} from '../ferry-prediction-model.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE = 'http://localhost:3001'; // use 3001 to avoid conflicting with running server
let serverProcess;
let dataDir;
let weatherServer;
let weatherBaseUrl;
let noaaServer;
let noaaBaseUrl;

test('ferry prediction model — rejects stale vessel evidence and applies route-specific chaining', () => {
  const minute = 60 * 1000;
  const nowMs = Date.UTC(2026, 7, 25, 16, 0);
  const trips = [
    { direction: 'a-to-b', fromTerminalId: 1, toTerminalId: 2, scheduledDepartureMs: nowMs - 180 * minute, actualDepartureMs: nowMs - 180 * minute },
    { direction: 'b-to-a', fromTerminalId: 2, toTerminalId: 1, scheduledDepartureMs: nowMs - 90 * minute, actualDepartureMs: nowMs - 90 * minute },
    { direction: 'a-to-b', fromTerminalId: 1, toTerminalId: 2, scheduledDepartureMs: nowMs },
    { direction: 'b-to-a', fromTerminalId: 2, toTerminalId: 1, scheduledDepartureMs: nowMs + 30 * minute },
  ];
  const input = {
    nowMs,
    trips,
    vesselStates: [{
      vesselName: 'Test Ferry',
      vesselId: 1,
      availableTerminalId: 1,
      availableMs: nowMs,
      observedAtMs: nowMs - minute,
      sourceStatus: 'at-a-dock',
      basis: 'gps-vessel-state',
    }],
    observedDepartureKeys: [],
    operationalCycleMs: 45 * minute,
    departureMatchMs: 20 * minute,
    horizonMs: 4 * 60 * minute,
  };
  const whidbey = buildOperationalDeparturePredictions({ ...input, routeKey: 'whidbey' });
  const bainbridge = buildOperationalDeparturePredictions({ ...input, routeKey: 'bainbridge' });
  assert.equal(whidbey[`1:${nowMs}`].modelId, FERRY_PREDICTION_MODEL_ID, 'labels the isolated production model');
  assert.ok(
    whidbey[`2:${nowMs + 30 * minute}`].projectedDepartureMs > bainbridge[`2:${nowMs + 30 * minute}`].projectedDepartureMs,
    'Whidbey responds more strongly to a long recent operating cadence than Bainbridge'
  );

  const stale = buildOperationalDeparturePredictions({
    ...input,
    routeKey: 'whidbey',
    vesselStates: [{ ...input.vesselStates[0], observedAtMs: nowMs - 121 * minute }],
  });
  assert.deepEqual(stale, {}, 'a vessel state over two hours old cannot anchor a prediction');
});

test('ferry prediction model — drops a skipped slot once its same-terminal successor is overdue', () => {
  const minute = 60 * 1000;
  const nowMs = Date.UTC(2026, 7, 25, 16, 30);
  const skippedMukilteo1535 = Date.UTC(2026, 7, 25, 15, 35);
  const skippedMukilteo1605 = Date.UTC(2026, 7, 25, 16, 5);
  const mukilteo1635 = Date.UTC(2026, 7, 25, 16, 35);
  const clinton1630 = Date.UTC(2026, 7, 25, 16, 30);
  const predictions = buildOperationalDeparturePredictions({
    routeKey: 'whidbey',
    nowMs,
    trips: [
      {
        direction: 'mukilteo-to-clinton',
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: skippedMukilteo1535,
      },
      {
        direction: 'mukilteo-to-clinton',
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: skippedMukilteo1605,
      },
      {
        direction: 'clinton-to-mukilteo',
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: clinton1630,
        actualDepartureMs: clinton1630,
      },
      {
        direction: 'mukilteo-to-clinton',
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: mukilteo1635,
      },
    ],
    vesselStates: [{
      vesselName: 'Suquamish',
      vesselId: 75,
      availableTerminalId: 14,
      availableMs: nowMs,
      observedAtMs: nowMs - minute,
      sourceStatus: 'at-mukilteo-dock',
      basis: 'gps-vessel-state',
    }],
    observedDepartureKeys: [`5:${clinton1630}`],
    operationalCycleMs: 30 * minute,
    departureMatchMs: 20 * minute,
    horizonMs: 4 * 60 * minute,
  });

  assert.equal(predictions[`14:${skippedMukilteo1535}`], undefined,
    'does not keep 3:35 PM alive after the 4:05 PM same-terminal slot is also overdue');
  assert.equal(predictions[`14:${skippedMukilteo1605}`].projectedDepartureMs, nowMs,
    'keeps the most recent plausibly late same-terminal slot alive');
  assert.equal(predictions[`14:${mukilteo1635}`], undefined,
    'does not assign the same vessel to another Mukilteo slot before it can return');
});

test('ferry prediction model — later observed same-terminal departures supersede old unserved slots', () => {
  const minute = 60 * 1000;
  const nowMs = Date.UTC(2026, 7, 25, 20, 0);
  const skippedMukilteo1535 = Date.UTC(2026, 7, 25, 15, 35);
  const observedMukilteo1935 = Date.UTC(2026, 7, 25, 19, 35);
  const mukilteo2035 = Date.UTC(2026, 7, 25, 20, 35);
  const predictions = buildOperationalDeparturePredictions({
    routeKey: 'whidbey',
    nowMs,
    trips: [
      {
        direction: 'mukilteo-to-clinton',
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: skippedMukilteo1535,
      },
      {
        direction: 'mukilteo-to-clinton',
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: observedMukilteo1935,
        actualDepartureMs: observedMukilteo1935 + 5 * minute,
      },
      {
        direction: 'mukilteo-to-clinton',
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: mukilteo2035,
      },
    ],
    vesselStates: [{
      vesselName: 'Issaquah',
      vesselId: 15,
      availableTerminalId: 14,
      availableMs: nowMs,
      observedAtMs: nowMs - minute,
      sourceStatus: 'at-mukilteo-dock',
      basis: 'gps-vessel-state',
    }],
    observedDepartureKeys: [`14:${observedMukilteo1935}`],
    operationalCycleMs: 30 * minute,
    departureMatchMs: 20 * minute,
    horizonMs: 4 * 60 * minute,
  });

  assert.equal(predictions[`14:${skippedMukilteo1535}`], undefined,
    'a later same-terminal departure proves older skipped slots are no longer live context');
  assert.equal(predictions[`14:${mukilteo2035}`].projectedDepartureMs, mukilteo2035,
    'the forecast advances to the next unobserved Mukilteo sailing');
});

test('ferry prediction model — daily accuracy chooses one closest 60-minute sample and bins absolute errors', () => {
  const errorValues = [5, 8, 10, 15, 20, 30, 45, 60];
  const series = errorValues.map((errorMinutes, index) => ({
    key: `trip-${index}`,
    fromTerminalId: index % 2 ? 1 : 2,
    fromTerminalName: index % 2 ? 'A' : 'B',
    actualDepartureMs: 1_000_000 + index,
    points: index === 1
      ? [
          { observedAtMs: 1, minutesBeforeDeparture: 57.6, modelErrorMinutes: 3 },
          { observedAtMs: 2, minutesBeforeDeparture: 60.1, modelErrorMinutes: errorMinutes },
        ]
      : [{ observedAtMs: index, minutesBeforeDeparture: 60, modelErrorMinutes: errorMinutes }],
  }));
  const report = summarizeSixtyMinuteAccuracy(series);
  assert.equal(report.sampleCount, errorValues.length, 'uses one point per verified departure');
  assert.equal(report.samples[1].errorMinutes, 8, 'selects the snapshot closest to exactly 60 minutes');
  assert.deepEqual(report.buckets.map(bucket => bucket.count), [1, 2, 1, 1, 1, 1, 1], 'puts exact boundaries in the lower absolute-error bucket');
  assert.equal(report.withinFiveMinutesProportion, 1 / 8, 'reports the requested within-five-minute rate');
  assert.equal(report.maxAbsoluteErrorMinutes, 60, 'keeps gross errors visible');
});

const FALLBACK_TEST_LAT = '47.6262'; // Bainbridge: NWS stale + Open-Meteo down → MET Norway

function hourStartMs(offsetHours = 0) {
  const now = Date.now();
  return now - (now % 3600000) + offsetHours * 3600000;
}

function pacificIsoWithOffset(ms) {
  const d = new Date(ms);
  const local = d.toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' }).replace(' ', 'T');
  const offsetMin = Math.round((new Date(local + 'Z').getTime() - ms) / 60000);
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

function testWeatherPayload() {
  const days = [0, 1, 2].map(n => pacificDate(new Date(Date.now() + n * 86400000)));
  return {
    latitude: 47.9748,
    longitude: -122.3534,
    timezone: 'America/Los_Angeles',
    current: {
      time: `${days[0]}T12:00`,
      interval: 900,
      temperature_2m: 68.4,
      weather_code: 1,
      wind_speed_10m: 7.2,
      wind_direction_10m: 250,
      relative_humidity_2m: 58,
    },
    daily: {
      time: days,
      weather_code: [1, 2, 3],
      temperature_2m_max: [72, 69, 70],
      temperature_2m_min: [55, 54, 53],
      precipitation_probability_max: [5, 15, 25],
      wind_speed_10m_max: [9, 11, 8],
      wind_direction_10m_dominant: [250, 230, 210],
      sunrise: days.map(day => `${day}T05:16`),
      sunset: days.map(day => `${day}T21:12`),
    },
    hourly: {
      time: [`${days[0]}T12:00`],
      temperature_2m: [68.4],
      weather_code: [1],
      wind_speed_10m: [7.2],
    },
  };
}

function testNwsHourlyPayload({ updatedHoursAgo = 0.5 } = {}) {
  const forecasts = ['Mostly Sunny', 'Partly Sunny', 'Mostly Cloudy', 'Light Rain', 'Sunny'];
  const periods = [];
  // Includes two already-finished hours that the server must drop.
  for (let h = -2; h < 72; h++) {
    const start = hourStartMs(h);
    periods.push({
      startTime: pacificIsoWithOffset(start),
      endTime: pacificIsoWithOffset(start + 3600000),
      temperature: 60 + (h % 12),
      windSpeed: `${5 + (h % 6)} mph`,
      windDirection: 'WSW',
      shortForecast: forecasts[(h + 10) % forecasts.length],
      probabilityOfPrecipitation: { value: (h * 3 + 30) % 60 },
      relativeHumidity: { value: 58 },
    });
  }
  const updateTime = new Date(Date.now() - updatedHoursAgo * 3600000).toISOString();
  return { properties: { updateTime, generatedAt: new Date().toISOString(), periods } };
}

function testNwsObservationPayload() {
  return {
    properties: {
      timestamp: new Date(Date.now() - 20 * 60000).toISOString(),
      textDescription: 'Partly Sunny',
      temperature: { value: 20 },
      windSpeed: { value: 11.265 },
      windDirection: { value: 250 },
      relativeHumidity: { value: 58 },
    },
  };
}

function testMetNorwayPayload() {
  const symbols = ['clearsky_day', 'partlycloudy_night', 'cloudy', 'lightrain', 'rainshowers_day', 'fog'];
  const timeseries = [];
  for (let h = -1; h < 60; h++) {
    timeseries.push({
      time: new Date(hourStartMs(h)).toISOString().replace('.000Z', 'Z'),
      data: {
        instant: { details: { air_temperature: 8 + (h % 5), wind_speed: 3.1, wind_from_direction: 200, relative_humidity: 81.4 } },
        next_1_hours: { summary: { symbol_code: symbols[(h + 6) % symbols.length] }, details: { precipitation_amount: 0.2 } },
      },
    });
  }
  return {
    type: 'Feature',
    properties: { meta: { updated_at: new Date(Date.now() - 40 * 60000).toISOString() }, timeseries },
  };
}

async function startWeatherFixture() {
  weatherServer = createServer((req, res) => {
    if (req.url?.startsWith(`/points/${FALLBACK_TEST_LAT}`)) {
      res.writeHead(200, { 'Content-Type': 'application/geo+json' });
      res.end(JSON.stringify({
        properties: { forecastHourly: `${weatherBaseUrl}/gridpoints/SEW/stale/forecast/hourly` },
      }));
      return;
    }
    if (req.url === '/gridpoints/SEW/stale/forecast/hourly') {
      res.writeHead(200, { 'Content-Type': 'application/geo+json' });
      res.end(JSON.stringify(testNwsHourlyPayload({ updatedHoursAgo: 6 })));
      return;
    }
    if (req.url?.startsWith('/v1/forecast') && req.url.includes(`latitude=${FALLBACK_TEST_LAT}`)) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: true, reason: 'test outage' }));
      return;
    }
    if (req.url?.startsWith('/weatherapi/locationforecast/2.0/compact')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(testMetNorwayPayload()));
      return;
    }
    if (req.url?.startsWith('/points/')) {
      res.writeHead(200, { 'Content-Type': 'application/geo+json' });
      res.end(JSON.stringify({
        properties: {
          forecastHourly: `${weatherBaseUrl}/gridpoints/SEW/127,85/forecast/hourly`,
          observationStations: `${weatherBaseUrl}/gridpoints/SEW/127,85/stations`,
        },
      }));
      return;
    }
    if (req.url === '/gridpoints/SEW/127,85/forecast/hourly') {
      res.writeHead(200, { 'Content-Type': 'application/geo+json' });
      res.end(JSON.stringify(testNwsHourlyPayload()));
      return;
    }
    if (req.url === '/gridpoints/SEW/127,85/stations') {
      res.writeHead(200, { 'Content-Type': 'application/geo+json' });
      res.end(JSON.stringify({
        features: [{ id: `${weatherBaseUrl}/stations/KTEST`, properties: { stationIdentifier: 'KTEST' } }],
      }));
      return;
    }
    if (req.url === '/stations/KTEST/observations/latest') {
      res.writeHead(200, { 'Content-Type': 'application/geo+json' });
      res.end(JSON.stringify(testNwsObservationPayload()));
      return;
    }
    if (!req.url?.startsWith('/v1/forecast')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(testWeatherPayload()));
  });
  await new Promise(resolve => weatherServer.listen(0, '127.0.0.1', resolve));
  const { port } = weatherServer.address();
  weatherBaseUrl = `http://127.0.0.1:${port}`;
}

function testTidePredictions() {
  const base = new Date(`${pacificDate()}T00:00:00-07:00`).getTime();
  return [
    [-24, '5.100', 'L'],
    [-18, '9.300', 'H'],
    [-12, '-1.200', 'L'],
    [-6, '10.900', 'H'],
    [0, '4.700', 'L'],
    [6, '8.600', 'H'],
    [12, '0.200', 'L'],
    [18, '11.100', 'H'],
    [24, '3.900', 'L'],
    [30, '7.900', 'H'],
    [36, '1.500', 'L'],
    [42, '10.700', 'H'],
    [48, '3.100', 'L'],
    [54, '7.300', 'H'],
    [60, '2.200', 'L'],
    [66, '10.100', 'H'],
    [72, '2.600', 'L'],
  ].map(([hour, v, type]) => {
    const d = new Date(base + hour * 3600 * 1000);
    return {
      t: d.toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' }).slice(0, 16),
      v,
      type,
    };
  });
}

let lastSurgeQuery = null;

// Seattle gauge, last 3 hours at 6-minute steps. Measured runs 1.50 ft above
// predicted; the latest reading is Dec 28's 8:42 AM pair, 14.65 vs 12.92
// (+1.73 ft). One reading is missing, as NOAA sometimes returns.
function testSurgeSeries() {
  const step = 6 * 60000;
  const latestMs = Math.floor((Date.now() - 4 * 60000) / step) * step;
  const out = [];
  for (let ms = latestMs - 30 * step; ms <= latestMs; ms += step) {
    const t = new Date(ms).toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' }).slice(0, 16);
    const isLatest = ms === latestMs;
    const predicted = isLatest ? 12.92 : 10 + ((ms / step) % 10) / 10;
    const measured = isLatest ? 14.65 : predicted + 1.5;
    out.push({ t, predicted: predicted.toFixed(3), measured: ms === latestMs - 10 * step ? '' : measured.toFixed(3) });
  }
  return out;
}

async function startNoaaFixture() {
  noaaServer = createServer((req, res) => {
    const url = new URL(req.url || '/', noaaBaseUrl || 'http://127.0.0.1');
    if (url.pathname !== '/api/prod/datagetter') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (url.searchParams.get('product') === 'water_temperature') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        metadata: { id: '9444900', name: 'Port Townsend', lat: '48.1112', lon: '-122.7597' },
        data: [{ t: `${pacificDate()} 12:00`, v: '54.5' }],
      }));
      return;
    }
    if (url.searchParams.get('product') === 'water_level') {
      lastSurgeQuery = Object.fromEntries(url.searchParams);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        metadata: { id: '9447130', name: 'Seattle' },
        data: testSurgeSeries().map(p => ({ t: p.t, v: p.measured, s: '0.020', f: '0,0,0,0', q: 'p' })),
      }));
      return;
    }
    if (url.searchParams.get('product') === 'predictions' && url.searchParams.get('interval') === '6') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ predictions: testSurgeSeries().map(p => ({ t: p.t, v: p.predicted })) }));
      return;
    }
    if (url.searchParams.get('product') === 'predictions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ predictions: testTidePredictions() }));
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'unsupported product' } }));
  });
  await new Promise(resolve => noaaServer.listen(0, '127.0.0.1', resolve));
  const { port } = noaaServer.address();
  noaaBaseUrl = `http://127.0.0.1:${port}`;
}

// ── Server lifecycle ───────────────────────────────────────────────────
before(async () => {
  await startWeatherFixture();
  await startNoaaFixture();

  dataDir = await mkdtemp(join(tmpdir(), 'whidbey-dashboard-test-'));
  const configFile = join(dataDir, 'config.json');
  await writeFile(configFile, JSON.stringify({
    port: 3001,
    dataDir,
    noaaBaseUrl,
    nwsBaseUrl: weatherBaseUrl,
    openMeteoBaseUrl: weatherBaseUrl,
    metNorwayBaseUrl: weatherBaseUrl,
    googleClientId: 'test-google-client-id',
    adminUsers: ['mike@example.com'],
    adminTestTokens: {
      'valid-admin-token': 'mike@example.com',
      'unauthorized-admin-token': 'someone@example.com',
    },
    analyticsGeoUrl: '',
    sessionSecret: 'test-session-secret-for-admin-cookies',
  }, null, 2));

  // Seed a 13-hour-old Whidbey forecast, as left over after a quiet night,
  // to check the server replaces it before showing it.
  const staleMs = Date.now() - 13 * 3600000;
  const yesterday = pacificDate(new Date(Date.now() - 86400000));
  await writeFile(join(dataDir, 'cache.json'), JSON.stringify({
    weather: {
      data: {
        source: 'Seeded stale', issuedAt: new Date(staleMs).toISOString(), _weatherCacheSchema: 'multi-source-v3',
        current: { temperature_2m: 36, weather_code: 0, wind_speed_10m: 0, wind_direction_10m: 0, relative_humidity_2m: 93 },
        daily: { time: [yesterday], weather_code: [0], temperature_2m_max: [38], temperature_2m_min: [38],
          precipitation_probability_max: [0], wind_speed_10m_max: [1], wind_direction_10m_dominant: [0],
          sunrise: [`${yesterday}T07:00:00-08:00`], sunset: [`${yesterday}T16:30:00-08:00`] },
        hourly: { time: [], temperature_2m: [], weather_code: [], wind_speed_10m: [] },
      },
      cachedAt: staleMs, expiresAt: staleMs + 3600000, stale: false,
    },
  }));

  serverProcess = spawn('node', [join(__dirname, '../server.js')], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      CONFIG_FILE: configFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  serverProcess.stdout.on('data', d => process.stdout.write(`[server] ${d}`));
  serverProcess.stderr.on('data', d => process.stderr.write(`[server] ${d}`));

  // Wait for server to be ready
  for (let i = 0; i < 30; i++) {
    try {
      await fetch(`${BASE}/api/config`);
      break;
    } catch {
      await sleep(300);
    }
  }
  console.log('Test server ready on port 3001');
});

after(async () => {
  if (serverProcess) {
    serverProcess.kill('SIGTERM');
    await sleep(500);
  }
  if (weatherServer) await new Promise(resolve => weatherServer.close(resolve));
  if (noaaServer) await new Promise(resolve => noaaServer.close(resolve));
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

// ── Helpers ────────────────────────────────────────────────────────────
async function getJson(path) {
  const res = await fetch(`${BASE}${path}`);
  assert.ok(res.ok, `HTTP ${res.status} for ${path}`);
  return res.json();
}

async function getJsonAllowError(path) {
  const res = await fetch(`${BASE}${path}`);
  return res.json();
}

async function writeFerryHistoryFixture(historyDir, historyDate, payload) {
  const [year, month] = historyDate.split('-');
  const dir = join(historyDir, year, month);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${historyDate}.json`), JSON.stringify(payload, null, 2));
}

async function getJsonWithToken(path, token = '') {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { headers });
  const data = await res.json();
  return { res, data };
}

async function sendJson(path, method, body, token = '', cookie = '') {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { res, data };
}

function pacificDate(date = new Date()) {
  return date.toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' }).slice(0, 10);
}

function pacificOperationalDate(date = new Date()) {
  return pacificDate(new Date(date.getTime() - 2 * 60 * 60 * 1000));
}

// ── Tests ──────────────────────────────────────────────────────────────

test('weather endpoint — returns current temperature and 3-day forecast', async () => {
  const d = await getJson('/api/weather');

  assert.equal(d.source, 'NWS', 'uses NWS as the primary weather source (a 13h-old cached forecast is replaced, not shown)');

  // current conditions
  assert.ok(d.current, 'has current object');
  assert.ok(typeof d.current.temperature_2m === 'number', 'current.temperature_2m is a number');
  assert.ok(d.current.temperature_2m > -50 && d.current.temperature_2m < 150,
    `temperature ${d.current.temperature_2m}°F is in plausible range`);
  assert.ok(typeof d.current.weather_code === 'number', 'current.weather_code is a number');

  // daily forecast
  assert.ok(d.daily, 'has daily object');
  assert.ok(Array.isArray(d.daily.time), 'daily.time is array');
  assert.ok(d.daily.time.length >= 3, `at least 3 forecast days (got ${d.daily.time.length})`);
  assert.ok(Array.isArray(d.daily.temperature_2m_max), 'daily.temperature_2m_max is array');
  assert.ok(Array.isArray(d.daily.temperature_2m_min), 'daily.temperature_2m_min is array');
  assert.ok(d.daily.temperature_2m_max[0] >= d.daily.temperature_2m_min[0],
    'daily max >= daily min');
  assert.match(d.daily.sunrise[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-\d{2}:\d{2}$/,
    'daily sunrise is a timestamp with explicit Pacific offset');
  assert.match(d.daily.sunset[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-\d{2}:\d{2}$/,
    'daily sunset is a timestamp with explicit Pacific offset');
  assert.ok(d.daily.sunrise[0].startsWith(`${d.daily.time[0]}T`),
    'daily sunrise stays on the forecast local date');
  assert.ok(d.daily.sunset[0].startsWith(`${d.daily.time[0]}T`),
    'daily sunset stays on the forecast local date');
  assert.equal(d.daily.time[0], pacificDate(), 'first forecast day is today, not a day already past');
  assert.ok(Date.parse(d.hourly.time[0]) > Date.now() - 3600000, 'finished NWS hours are dropped');
  assert.ok(d.issuedAt, 'reports when the forecast was issued');
  assert.ok(d._dataAgeMinutes < 240, 'fresh forecast reports its age');
  assert.ok(!d._stale, 'fresh forecast is not flagged stale');
});

test('weather endpoint — skips a forecast over 4h old and a failed backup for the next source', async () => {
  const d = await getJson('/api/bainbridge/ferry/weather');

  assert.equal(d.source, 'MET Norway', 'falls through stale NWS and failed Open-Meteo to MET Norway');
  assert.ok(!d._stale, 'backup forecast is current');
  assert.equal(d.daily.time[0], pacificDate(), 'backup forecast starts today');
  assert.ok(d.daily.time.length >= 3, 'backup forecast has 3 days');
  assert.ok(Number.isFinite(d.current.temperature_2m), 'backup has current temperature');
  assert.ok(d.current.temperature_2m > 40 && d.current.temperature_2m < 60, 'Celsius converted to Fahrenheit');
  assert.ok(d.daily.precipitation_probability_max.every(v => v === null),
    'MET Norway compact has no precipitation probability');
  assert.ok(d.daily.weather_code.every(Number.isFinite), 'symbol codes mapped to weather codes');
});

test('static HTML — weather days are labeled by date, not position', async () => {
  const html = await readFile(join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /document\.addEventListener\?\.\('visibilitychange'/, 'reloads data when the page becomes visible');
  assert.match(html, /if \(now - loader\.lastRunAt > loader\.nextDueMs \+ WATCHDOG_SLACK_MS\)/,
    'watchdog runs any loader that has not checked within its interval');
  assert.match(html, /fetch\(FERRY_ROUTE\.weatherPath \|\| '\/api\/weather', \{ cache: 'no-store' \}\)/,
    'weather requests bypass the browser cache');
  assert.match(html, /const WEATHER_POLL_MS = 5 \* 60 \* 1000;\s*scheduleLoader\(loadWeather, WEATHER_POLL_MS\);/,
    'client polls weather often enough to pick up server refreshes within minutes');
  assert.match(html, /markFresh\('weather', d\)/, 'weather freshness uses the server payload');
  assert.match(html, /data\?\._dataAgeMinutes/, 'freshness badge uses server-reported data age');
  assert.match(html, /daily\.time\[i\] >= todayKey/, 'forecast days already past are skipped');
  assert.match(html, /t === todayKey \? 'Today' : t === tomorrowKey \? 'Tomorrow'/,
    'Today/Tomorrow labels come from the date');
});

test('tide surge endpoint — Seattle measured minus predicted, paired by timestamp', async () => {
  const d = await getJson('/api/tides/surge');

  assert.equal(d.station.id, '9447130', 'uses the Seattle gauge');
  assert.equal(d.station.label, 'Seattle', 'labels the gauge');
  assert.equal(d.latest.measuredFt, 14.65, 'latest measured level');
  assert.equal(d.latest.predictedFt, 12.92, 'prediction at the same timestamp');
  assert.equal(d.latest.residualFt, 1.73, '14.65 − 12.92 = +1.73 ft');
  assert.equal(d.residuals.length, testSurgeSeries().length - 1, 'a missing reading is skipped, not treated as zero');
  assert.ok(d.residuals.slice(0, -1).every(r => r.residualFt === 1.5), 'earlier residuals keep their own value');
  assert.match(d.latest.t, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00[+-]\d{2}:00$/, 'timestamps carry an explicit Pacific offset');
  assert.equal(lastSurgeQuery.station, '9447130');
  assert.equal(lastSurgeQuery.datum, 'MLLW');
  assert.equal(lastSurgeQuery.time_zone, 'lst_ldt');
  assert.match(lastSurgeQuery.begin_date, /^\d{8} \d{2}:\d{2}$/, 'begin_date uses NOAA\'s "yyyyMMdd HH:mm" form');

  const html = await readFile(join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /stroke="#facc15" stroke-width="1\.5" stroke-dasharray="5,3"/, 'adjusted tide is a dashed yellow line');
  assert.match(html, /est\. \$\{sign\}/, 'line is labeled as an estimate');
  assert.match(html, /const nowFt = offsetFt === null \? predictedFt : Number\(now\.adjustedFt\);/,
    '"Now" shows prediction plus gauge offset, or the plain prediction without a usable reading');
  assert.match(html, /id="tide-now-predicted">pred \$\{predictedFt\.toFixed\(1\)\} ft/, '"Now" keeps the prediction readable');
  assert.match(html, /id="tide-now-offset">/, '"Now" shows the current offset');
  assert.match(html, /buildThermometer\(nowFt,/, 'thermometer follows the adjusted height');
  assert.match(html, /_lastTideSurge = hilo\.surge \|\| null;/, 'page takes the offset from the tide response');
  assert.match(html, /const estFt = parseFloat\(p\.estV\);/, 'high/low rows display the server estimate');
  assert.doesNotMatch(html, /tideSurgeOffsetAt|usableTideSurge|loadTideSurge/, 'no gauge arithmetic or gauge polling in the page');
  assert.match(html, /scheduleLoader\(loadTides,  60 \* 1000\);/, 'tides poll every minute so "Now" stays current');
  assert.match(html, /tideNowAndThermoHtml\(hilo\.now, predictions\)/, '"Now" displays the server summary');
  assert.doesNotMatch(html, /getTideDirection|refreshTideVisual/, 'no tide interpolation in the page');
});

test('tide endpoints — server applies the gauge offset to predictions', async () => {
  const hilo = await getJson('/api/tides');
  assert.ok(hilo.surge, 'hi/lo response carries the applied offset');
  assert.equal(hilo.surge.offsetFt, 1.73, 'offset is the latest Seattle residual');
  assert.equal(hilo.surge.station.label, 'Seattle');
  assert.ok(hilo.surge.ageMinutes <= 45, 'offset comes from a current reading');
  const future = hilo.predictions.filter(p => Date.parse(p.t) > Date.now());
  assert.ok(future.length >= 4, 'has upcoming highs and lows');
  for (const p of future) {
    assert.equal(Number(p.estV).toFixed(2), (Number(p.v) + 1.73).toFixed(2), `estV is prediction + 1.73 at ${p.t}`);
  }

  assert.ok(hilo.now, 'hi/lo response carries the server "Now" summary');
  assert.ok(Number.isFinite(hilo.now.predictedFt), 'now.predictedFt is numeric');
  assert.equal(hilo.now.offsetFt, 1.73, 'now.offsetFt is the applied offset');
  assert.equal(hilo.now.adjustedFt, Math.round((hilo.now.predictedFt + 1.73) * 100) / 100, 'now.adjustedFt = predicted + offset');
  assert.equal(typeof hilo.now.rising, 'boolean', 'now.rising says the direction');
  const events = hilo.predictions.map(p => ({ ms: Date.parse(p.t), v: Number(p.v) })).sort((a, b) => a.ms - b.ms);
  const next = events.find(e => e.ms > Date.now());
  const last = [...events].reverse().find(e => e.ms <= Date.now());
  assert.ok(hilo.now.predictedFt >= Math.min(last.v, next.v) - 0.01 && hilo.now.predictedFt <= Math.max(last.v, next.v) + 0.01,
    'now.predictedFt lies between the surrounding high and low');

  const hourly = await getJson('/api/tides/hourly');
  assert.equal(hourly.surge?.offsetFt, 1.73, 'hourly response carries the same offset');
  assert.equal(hourly.now, undefined, 'hourly response has no "Now" summary');
  assert.ok(hourly.predictions.every(p => Number.isFinite(Number(p.estV))), 'every hourly point has an estimate');

  const source = await readFile(join(__dirname, '../server.js'), 'utf8');
  assert.match(source, /now - latestMs > TIDE_SURGE_MAX_AGE_MS\) return null;/, 'server drops readings older than the limit');
  assert.match(source, /setInterval\(keepTideSurgeFresh, 60 \* 1000\)/, 'server polls the gauge on its own');
});

test('seawater-temperature endpoint — returns Port Townsend observed seawater temperature', async () => {
  const d = await getJson('/api/seawater-temperature');

  assert.equal(d.source, 'NOAA CO-OPS', 'uses NOAA CO-OPS observed data');
  assert.equal(d.station.id, '9444900', 'uses Port Townsend station');
  assert.equal(d.station.label, 'Port Townsend', 'labels the station for display');
  assert.ok(Number.isFinite(d.temperatureF), 'temperatureF is numeric');
  assert.ok(d.temperatureF > 30 && d.temperatureF < 80,
    `seawater temperature ${d.temperatureF}°F is in plausible Puget Sound range`);
  assert.match(d.observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-\d{2}:\d{2}$/,
    'observedAt is a timestamp with explicit Pacific offset');

  const source = await readFile(join(__dirname, '../public/index.html'), 'utf8');
  assert.match(source, /seawaterPath: '\/api\/seawater-temperature'/,
    'client default route knows the seawater temperature endpoint');
  assert.match(source, /class="seawater-temp"/,
    'weather heading renders a compact seawater temperature badge');
});

test('tides endpoint — returns predictions array with H/L types', async () => {
  const d = await getJson('/api/tides');

  assert.ok(d.predictions, 'has predictions array');
  assert.ok(Array.isArray(d.predictions), 'predictions is array');
  assert.ok(d.predictions.length >= 4, `at least 4 predictions (got ${d.predictions.length})`);

  for (const p of d.predictions.slice(0, 4)) {
    // type must be H or L
    assert.ok(p.type === 'H' || p.type === 'L', `type is H or L (got ${p.type})`);
    // value is numeric
    const v = parseFloat(p.v);
    assert.ok(!isNaN(v), `tide value is numeric (got ${p.v})`);
    assert.ok(v > -5 && v < 30, `tide height ${v} ft is in plausible range`);
    // time string is present
    assert.ok(p.t && typeof p.t === 'string', `tide has time string (got ${p.t})`);
  }
});

test('tides/hourly endpoint — returns hourly predictions', async () => {
  const d = await getJson('/api/tides/hourly');

  assert.ok(d.predictions, 'has predictions array');
  assert.ok(Array.isArray(d.predictions), 'predictions is array');
  assert.ok(d.predictions.length >= 24, `at least 24 hourly points (got ${d.predictions.length})`);

  // hourly predictions have numeric values
  const v = parseFloat(d.predictions[0].v);
  assert.ok(!isNaN(v), 'first prediction has numeric value');
});

// ── Ferry schedule helper ──────────────────────────────────────────────
function assertFerrySchedule(d, label) {
  if (d.error === 'WSF API key not configured') {
    console.log(`  (skipping ${label} assertions — WSF API key not set)`);
    return false;
  }
  assert.ok(!d.error, `no error in ${label} response (got: ${d.error})`);
  assert.ok(d.TerminalCombos, `${label} has TerminalCombos`);
  assert.ok(Array.isArray(d.TerminalCombos), `${label} TerminalCombos is array`);
  assert.ok(d.TerminalCombos.length > 0, `${label} has at least one terminal combo`);
  const combo = d.TerminalCombos[0];
  assert.ok(combo.Times && Array.isArray(combo.Times) && combo.Times.length > 0,
    `${label} has Times array with entries`);
  const firstTime = combo.Times[0].DepartingTime || combo.Times[0].DepartureTime || '';
  assert.ok(firstTime, `${label} first sailing has time field`);
  assert.match(firstTime, /\/Date\(\d+/, `${label} time is in .NET JSON date format`);
  return true;
}

test('ferry/clinton endpoint — Clinton→Mukilteo schedule', async () => {
  const d = await getJson('/api/ferry/clinton');
  assertFerrySchedule(d, 'clinton ferry');
});

test('ferry/mukilteo endpoint — Mukilteo→Clinton schedule', async () => {
  const d = await getJson('/api/ferry/mukilteo');
  assertFerrySchedule(d, 'mukilteo ferry');
});

test('ferry/clinton/space endpoint — vessel name and capacity per sailing', async () => {
  const d = await getJsonAllowError('/api/ferry/clinton/space');
  if (d.error === 'WSF API key not configured') {
    console.log('  (skipping clinton space assertions — WSF API key not set)');
    return;
  }
  if (d.error) {
    console.log(`  (skipping clinton space assertions — upstream WSDOT error: ${d.error})`);
    return;
  }
  assert.ok(typeof d === 'object', 'returns an object');
  const keys = Object.keys(d);
  assert.ok(keys.length > 0, 'has at least one departure entry');
  // Keys should be ms timestamps (all digits)
  assert.ok(keys.every(k => /^\d+$/.test(k)), 'keys are numeric ms timestamps');
  const first = d[keys[0]];
  assert.ok(typeof first.vesselName === 'string' && first.vesselName.length > 0,
    `vesselName is a non-empty string (got: ${first.vesselName})`);
  assert.ok(typeof first.maxSpaces === 'number' && first.maxSpaces > 0,
    `maxSpaces is a positive number (got: ${first.maxSpaces})`);
  assert.ok(first.driveUpSpaces === null || typeof first.driveUpSpaces === 'number',
    `driveUpSpaces is null or number (got: ${first.driveUpSpaces})`);
  if (first.driveUpSpaces !== null) {
    assert.ok(first.driveUpSpaces >= 0 && first.driveUpSpaces <= first.maxSpaces,
      `driveUpSpaces (${first.driveUpSpaces}) is between 0 and maxSpaces (${first.maxSpaces})`);
  }
});

test('ferry/mukilteo/space endpoint — vessel name and capacity per sailing', async () => {
  const d = await getJsonAllowError('/api/ferry/mukilteo/space');
  if (d.error === 'WSF API key not configured') {
    console.log('  (skipping mukilteo space assertions — WSF API key not set)');
    return;
  }
  if (d.error) {
    console.log(`  (skipping mukilteo space assertions — upstream WSDOT error: ${d.error})`);
    return;
  }
  assert.ok(typeof d === 'object', 'returns an object');
  const keys = Object.keys(d);
  assert.ok(keys.length > 0, 'has at least one departure entry');
  assert.ok(keys.every(k => /^\d+$/.test(k)), 'keys are numeric ms timestamps');
});

test('ferry legacy alias — /api/ferry still works', async () => {
  const d = await getJson('/api/ferry');
  // Should return same shape as /api/ferry/clinton
  if (d.error === 'WSF API key not configured') {
    console.log('  (skipping legacy ferry alias — WSF API key not set)');
    return;
  }
  assert.ok(!d.error, 'no error in legacy ferry response');
  assert.ok(d.TerminalCombos, 'legacy alias returns TerminalCombos');
});

test('ferry API endpoints — disable browser and edge caching', async () => {
  const res = await fetch(`${BASE}/api/bainbridge/ferry/departures?date=2026-06-30`);
  assert.ok(res.ok, `HTTP ${res.status}`);
  assert.match(res.headers.get('cache-control') || '', /no-store/, 'ferry API JSON is not browser-cached');
});

test('ferry/alerts endpoint — returns normalized route alerts', async () => {
  const d = await getJson('/api/ferry/alerts');
  if (d.error === 'WSF API key not configured') {
    console.log('  (skipping ferry alerts assertions — WSF API key not set)');
    return;
  }
  assert.ok(Array.isArray(d.alerts), 'alerts is an array');
  for (const alert of d.alerts) {
    assert.ok(alert.id, 'alert has id');
    assert.ok(typeof alert.title === 'string', 'alert has normalized title');
    assert.ok(!alert.title.includes('<'), 'alert title is plain text');
    assert.ok(!alert.text.includes('<'), 'alert text is plain text');
    assert.ok(typeof alert.additionalInfo === 'string', 'alert has deterministic additionalInfo string');
    assert.ok(!alert.additionalInfo.includes('<'), 'alert additionalInfo is plain text');
    assert.doesNotMatch(alert.title, /^(?:all routes|(?:[a-z]+\/[a-z]+)(?:\s+[a-z]+\/[a-z]+)*)\s*[-–—:]+/i, 'alert title does not expose WSF route prefix');
    assert.doesNotMatch(alert.text, /^(?:all routes|(?:[a-z]+\/[a-z]+)(?:\s+[a-z]+\/[a-z]+)*)\s*[-–—:]+/i, 'alert text does not expose WSF route prefix');
    assert.ok(
      alert.allRoutes || alert.affectedRouteIds?.includes(7),
      `alert applies to Mukilteo/Clinton route 7 or all routes: ${alert.title}`
    );
  }
});

test('ferry/vessels endpoint — normalized vessel location data', async () => {
  const d = await getJson('/api/ferry/vessels');
  if (d.error === 'WSF API key not configured') {
    console.log('  (skipping vessel assertions — WSF API key not set)');
    return;
  }
  assert.ok(Array.isArray(d.vessels), 'vessels is an array');
  for (const v of d.vessels) {
    assert.ok(typeof v.vesselName === 'string' && v.vesselName.length > 0, 'vessel has name');
    assert.ok(typeof v.atDock === 'boolean', 'vessel has atDock boolean');
    assert.ok(typeof v.inService === 'boolean', 'vessel has inService boolean');
    assert.ok(v.departingTerminalId === 5 || v.departingTerminalId === 14 || v.arrivingTerminalId === 5 || v.arrivingTerminalId === 14,
      'vessel is associated with Clinton/Mukilteo route');
  }
});

test('ferry/history endpoint — returns a dated trip log shell and validates date parameter', async () => {
  const today = pacificOperationalDate();
  const d = await getJson(`/api/ferry/history?date=${today}`);
  assert.equal(d.date, today, 'returns requested Pacific date');
  assert.ok(Array.isArray(d.trips), 'history has trips array');
  assert.ok(Array.isArray(d.currentVessels), 'history has current vessel array');
  assert.ok(Array.isArray(d.vesselSamples), 'history has raw vessel GPS samples array');
  assert.equal(d.operationalDay?.startHour, 2, 'history file carries its own operational-day start hour');
  assert.equal(d.operationalDay?.timezone, 'America/Los_Angeles', 'history file carries its own operational-day timezone');
  assert.ok(Number.isFinite(d.operationalDay?.startMs), 'history file carries its own start timestamp');
  assert.ok(Number.isFinite(d.operationalDay?.endMs), 'history file carries its own end timestamp');
  assert.equal(d.operationalDay.endMs - d.operationalDay.startMs, 24 * 60 * 60 * 1000, 'history file defines a 24-hour span');
  assert.equal(d.retentionDays, null, 'does not report a day-count retention limit');
  assert.equal(d.retentionPolicy, 'permanent', 'documents permanent ferry history retention');
  assert.ok(!('predictionSnapshots' in d), 'history response omits prediction snapshots (94% of the payload; only the departure-metrics endpoint reads them, from disk)');

  // The dashboard page is always over compression's 1 KB threshold, unlike a
  // freshly-created test-server history day.
  const compressed = await fetch(`${BASE}/`, {
    headers: { 'Accept-Encoding': 'gzip' },
  });
  assert.equal(compressed.headers.get('content-encoding'), 'gzip', 'responses are gzip-compressed at the origin so Railway-billed egress shrinks');
  const [year, month] = today.split('-');
  await readFile(join(dataDir, 'ferry-history', year, month, `${today}.json`), 'utf8');
  const oldFlatFile = join(dataDir, 'ferry-history', '1999-01-01.json');
  await writeFile(oldFlatFile, JSON.stringify({ date: '1999-01-01', trips: [] }));
  await getJson(`/api/ferry/history?date=${today}`);
  await readFile(oldFlatFile, 'utf8');

  const bad = await fetch(`${BASE}/api/ferry/history?date=today`);
  assert.equal(bad.status, 400, 'rejects non-ISO dates');
  const badBody = await bad.json();
  assert.match(badBody.error, /YYYY-MM-DD/, 'explains date format');

  const source = await readFile(join(__dirname, '../server.js'), 'utf8');
  assert.match(source, /ferryHistoryDayStartHour: Number\(configValue\('ferryHistoryDayStartHour', 2\)\)/, 'defines ferry history day boundary once in server config');
  assert.match(source, /function ferryHistoryDateForMs/, 'uses an operational history date instead of raw calendar date');
  assert.match(source, /function ferryHistoryOperationalDay/, 'stores the operational-day span in each history response');
  assert.match(source, /function existingFerryHistoryFile/, 'reads legacy flat history files while writing nested files');
  assert.doesNotMatch(source, /function pruneFerryHistory/, 'does not automatically prune ferry history files');
  assert.doesNotMatch(source, /unlinkSync/, 'does not delete ferry history files automatically');
  assert.match(source, /operationalDay: ferryHistoryOperationalDay\(date\)/, 'history files are self-describing about their day span');
  assert.match(source, /tripBelongsToFerryHistoryDate\(scheduledDepartureMs, date\)/, 'assigns trips by 2 AM history-day window');
  assert.match(source, /req\.query\.date \|\| ferryHistoryDateForMs\(\)/, 'history API default date follows the 2 AM boundary');
  assert.match(source, /function mergeTripSpace/, 'preserves captured WSF vehicle-space counts in history rows');
  assert.match(source, /space: mergeTripSpace\(existing\.space, next\.space\)/, 'does not wipe old non-null space counts when the WSF space feed drops past sailings');
  assert.match(source, /function mergeTripDepartureSpace/, 'freezes vehicle-space data once a departure is observed');
  assert.match(source, /departureSpace: mergeTripDepartureSpace\(existing\.departureSpace, existing\.space, next\.space, actualDepartureMs\)/, 'persists a departure-time space snapshot separately from the latest schedule space');
  assert.match(source, /departureSpace: hasTripSpace\(trip\.departureSpace\) \? trip\.departureSpace : null/, 'normalizes empty departure-space snapshots away');
  assert.match(source, /function applyGpsDepartureSpaceSnapshots/, 'freezes vehicle-space data from GPS-observed table departures');
  assert.match(source, /const observations = ferryGpsScheduleObservations\(day\)/, 'uses the same GPS schedule allocation path for departure-space snapshots');
  assert.match(source, /observedDepartureMs: departure\.ms/, 'stores the GPS-observed departure time with the frozen vehicle-space snapshot');
  assert.match(source, /applyGpsDepartureSpaceSnapshots\(day\)/, 'applies departure-space snapshots before writing history files');
  assert.match(source, /writeFerryHistoryDay\(day\)/, 'writes the enriched history day to disk');
  assert.match(source, /const tmpFile = `\$\{file\}\.\$\{process\.pid\}\.\$\{Date\.now\(\)\}\.tmp`/, 'writes history files through a temp file first');
  assert.match(source, /renameSync\(tmpFile, file\)/, 'atomically replaces the durable history file after the write completes');
  assert.match(source, /const WSF_API_MIN_INTERVAL_MS = Math\.max\(60 \* 1000/, 'enforces a one-minute minimum WSF fetch interval');
  assert.match(source, /function cachedWsfJson/, 'funnels raw WSF JSON through a shared limiter');
  assert.match(source, /function wsfRawLogFileForMs/, 'computes WSF raw log files from the operational-day cutoff');
  assert.match(source, /\$\{date\}-wsfdata\.jsonl/, 'names WSF raw logs as operational-day jsonl files');
  assert.match(source, /appendFileSync\(logFile/, 'appends raw WSF responses to JSONL');
  assert.match(source, /cachedWsfJson\('vesselLocations', \{\}, url\)/, 'shares the raw all-vessel WSF feed before route filtering');
  assert.match(source, /cachedWsfJson\('alerts', \{\}, url\)/, 'shares the raw all-alert WSF feed before route filtering');
  assert.match(source, /cachedEndpoint\(`\$\{route\.key\}_ferry_vessels`, WSF_API_MIN_INTERVAL_MS/, 'keeps public vessel fetches on the WSF one-minute cadence');
  assert.match(source, /app\.use\(compression\(\)\)/, 'compresses responses at the origin, where Railway meters egress');
  assert.match(source, /function ferryHistoryResponseDay/, 'strips prediction snapshots from history API responses');
});

test('bainbridge ferry endpoints — use separate route metadata and history storage', async () => {
  const historyDate = '2026-06-30';
  const d = await getJson(`/api/bainbridge/ferry/history?date=${historyDate}`);

  assert.equal(d.date, historyDate, 'Bainbridge history date matches request');
  assert.equal(d.routeKey, 'bainbridge', 'Bainbridge history is tagged with the experimental route');
  assert.equal(d.route.apiPrefix, '/api/bainbridge/ferry', 'Bainbridge history points clients at the Bainbridge API');
  assert.equal(d.route.terminals.primary.name, 'Seattle', 'Bainbridge primary terminal is Seattle');
  assert.equal(d.route.terminals.primary.id, 7, 'Bainbridge primary terminal uses the WSF Seattle terminal ID');
  assert.equal(d.route.terminals.primary.lat, 47.602501, 'Bainbridge primary terminal uses the Seattle terminal latitude, not Bremerton');
  assert.equal(d.route.terminals.secondary.name, 'Bainbridge Island', 'Bainbridge secondary terminal is Bainbridge Island');
  assert.equal(d.route.weatherLabel, 'Bainbridge Island, WA', 'Bainbridge dashboard labels local weather correctly');
  assert.equal(d.route.tideLabel, 'Seattle', 'Bainbridge dashboard labels the closest NOAA tide station');
  assert.equal(d.route.weatherPath, '/api/bainbridge/ferry/weather', 'Bainbridge dashboard has a separate weather endpoint');
  assert.equal(d.route.tidesPath, '/api/bainbridge/ferry/tides', 'Bainbridge dashboard has a separate tide endpoint');
  assert.equal(d.route.historyDisplay.leftTerminalSlug, 'bainbridge', 'Bainbridge history renders west terminal on the left');
  assert.equal(d.route.historyDisplay.rightTerminalSlug, 'seattle', 'Bainbridge history renders east terminal on the right');
  assert.deepEqual(d.route.historyDisplay.terminalLabelLines.bainbridge, ['Bainbridge', 'Island'], 'Bainbridge Island history label wraps to two lines');

  const departures = await getJson(`/api/bainbridge/ferry/departures?date=${historyDate}`);
  assert.equal(departures.date, historyDate, 'Bainbridge departures date matches request');
  assert.deepEqual(departures.departures, {}, 'empty Bainbridge history has no observed departures');

  const source = await readFile(join(__dirname, '../server.js'), 'utf8');
  assert.match(source, /function routeHasBothTerminals/, 'filters ferry vessels by both route terminals');
  assert.match(source, /\.filter\(v => routeHasBothTerminals\(v, route\)\)/, 'Bainbridge vessel state cannot admit Seattle-Bremerton boats that only share Seattle');
  assert.match(source, /if \(alert\.AllRoutesFlag\) return true;/,
    'all-routes WSF alerts still appear on both ferry dashboards');
  assert.match(source, /return routeIds\.includes\(route\.routeId\);/,
    'route-specific WSF alerts only appear on dashboards for that WSF route');

  const historyHtml = await readFile(join(__dirname, '../public/ferry-history.html'), 'utf8');
  assert.match(historyHtml, /const LEFT_TERMINAL = TERMINALS_BY_SLUG\.get\(HISTORY_DISPLAY\.leftTerminalSlug\) \|\| PRIMARY_TERMINAL;/,
    'history SVG supports a route-specific left terminal');
  assert.match(historyHtml, /displayProgressPct\(point\.pct\)/,
    'history SVG reverses GPS track coordinates when display order differs from data order');
});

test('bainbridge ferry history — excludes saved Bremerton vessel samples', async () => {
  const historyDate = '2026-07-01';
  const sampledAtMs = Date.UTC(2026, 6, 1, 16, 0);
  const historyDir = join(dataDir, 'ferry-history-bainbridge');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    routeKey: 'bainbridge',
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [],
    currentVessels: [],
    vesselSamples: [
      ferryTestSample(Date.UTC(2026, 6, 1, 15, 50), 'Tacoma', 37, 0.35, {
        departingTerminalId: 3,
        arrivingTerminalId: 7,
      }),
      ferryTestSample(Date.UTC(2026, 6, 1, 15, 55), 'Tacoma', 37, 0.45, {
        departingTerminalId: 3,
        arrivingTerminalId: 7,
      }),
      ferryTestSample(Date.UTC(2026, 6, 1, 15, 50), 'Puyallup', 30, 0.35, {
        departingTerminalId: 4,
        arrivingTerminalId: 7,
      }),
      ferryTestSample(Date.UTC(2026, 6, 1, 15, 55), 'Chimacum', 32, 0.45, {
        departingTerminalId: 7,
        arrivingTerminalId: 4,
      }),
    ],
  });

  const d = await getJson(`/api/bainbridge/ferry/history?date=${historyDate}`);
  const vesselNames = new Set(d.vesselSamples.map(sample => sample.vesselName));
  assert.ok(vesselNames.has('Tacoma'), 'keeps saved Seattle-Bainbridge vessel samples');
  assert.ok(!vesselNames.has('Puyallup'), 'drops saved Seattle-Bremerton vessel samples from Bainbridge history');
  assert.ok(!vesselNames.has('Chimacum'), 'drops saved Seattle-Bremerton vessel samples from Bainbridge legend data');

  const source = await readFile(join(__dirname, '../server.js'), 'utf8');
  assert.match(source, /function filterFerrySamplesForRoute/, 'normalizes historical vessel samples through route filtering');
  assert.match(source, /vesselSamples: filterFerrySamplesForRoute\(day\.vesselSamples, route\)/,
    'history responses do not expose saved off-route vessel samples to the legend');
});

test('ferry/history endpoint — ignores impossible early actual departures from stale vessel matches', async () => {
  const historyDate = '2026-06-08';
  const scheduledDepartureMs = Date.UTC(2026, 5, 8, 20, 0);
  const staleActualDepartureMs = scheduledDepartureMs - 55 * 60 * 1000;
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: '2026-06-08T20:30:00.000Z',
    trips: [{
      id: `${historyDate}:clinton-to-mukilteo:${scheduledDepartureMs}`,
      date: historyDate,
      direction: 'clinton-to-mukilteo',
      fromTerminalId: 5,
      toTerminalId: 14,
      fromTerminalName: 'Clinton',
      toTerminalName: 'Mukilteo',
      scheduledDepartureMs,
      actualDepartureMs: staleActualDepartureMs,
      arrivalMs: scheduledDepartureMs + 5 * 60 * 1000,
      arrivalBasis: 'observed-at-dock',
      vesselName: 'Tokitae',
      status: 'arrived',
      observations: [],
    }, {
      id: `${historyDate}:mukilteo-to-clinton:${scheduledDepartureMs}`,
      date: historyDate,
      direction: 'mukilteo-to-clinton',
      fromTerminalId: 14,
      toTerminalId: 5,
      fromTerminalName: 'Mukilteo',
      toTerminalName: 'Clinton',
      scheduledDepartureMs,
      actualDepartureMs: scheduledDepartureMs + 2 * 60 * 1000,
      arrivalMs: scheduledDepartureMs + 20 * 60 * 1000,
      arrivalBasis: 'observed-at-dock',
      vesselName: 'Suquamish',
      status: 'in-progress',
      observations: [],
    }],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/history?date=${historyDate}`);
  assert.equal(d.trips[0].actualDepartureMs, null, 'drops actual departure that predates schedule by too much');
  assert.equal(d.trips[0].arrivalBasis, 'scheduled-estimate', 'restores schedule-only arrival basis');
  assert.equal(d.trips[0].arrivalMs, scheduledDepartureMs + 20 * 60 * 1000, 'restores normal crossing estimate');
  assert.equal(d.trips[0].status, 'scheduled-past', 'stale match is no longer labeled underway or arrived');
  assert.equal(d.trips[1].status, 'completed', 'finished observed trip is not left labeled underway');
});

test('ferry/history recorder — matches swapped underway vessels with blank WSF arrival terminal', async () => {
  const source = await readFile(join(__dirname, '../server.js'), 'utf8');
  assert.match(source, /function vesselDirectionMatchesTrip/, 'centralizes trip direction matching');
  assert.match(source, /function vesselMatchPriority/, 'ranks competing vessel matches by signal quality');
  assert.match(source, /a\.priority - b\.priority \|\| a\.score - b\.score/,
    'moving left-dock GPS evidence outranks a scheduled vessel still sitting at the dock');
  assert.match(source, /function mergeFerryVesselSamples/, 'persists raw vessel GPS samples outside scheduled trips');
  assert.match(source, /const vesselSamples = mergeFerryVesselSamples\(existing\.vesselSamples, vessels, nowMs\)/,
    'records raw vessel GPS samples for the history graph independent of trip matching');
  assert.match(source, /!vessel\.atDock &&[\s\S]*?vessel\.leftDockMs &&[\s\S]*?!vessel\.arrivingTerminalId/,
    'allows underway vessels with blank arriving terminal to match by departure terminal and left-dock time');
  assert.match(source, /vesselProvidedDeparture && vessel\?\.vesselName/,
    'uses live left-dock telemetry to replace stale schedule-assigned vessel names');
  assert.match(source, /observedVesselForTrip\(existing, actualDepartureMs\)/,
    'keeps the observed vessel name on later samples so live dots can attach to trail lines');
  assert.doesNotMatch(source, /ferryReturningStatus\(track, latest, 'insufficient-gps-motion'\)/,
    'does not label a vessel returning just because recent GPS motion is missing');
  assert.match(source, /expectedSign && motionSign !== 0 && motionSign !== expectedSign/,
    'returning requires active motion away from the expected destination');
  assert.match(source, /if \(travelSign === 0\) continue;/,
    'idle or dock-adjacent vessels are not treated as returning');
});

test('ferry/history endpoint — normalizes stale scheduled vessel names from observations', async () => {
  const historyDate = '2026-06-07';
  const scheduledDepartureMs = Date.UTC(2026, 5, 8, 4, 0); // Jun 7 9:00 PM PDT
  const actualDepartureMs = scheduledDepartureMs + 23 * 1000;
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: '2026-06-08T04:20:00.000Z',
    trips: [{
      id: `${historyDate}:mukilteo-to-clinton:${scheduledDepartureMs}`,
      date: historyDate,
      direction: 'mukilteo-to-clinton',
      fromTerminalId: 14,
      toTerminalId: 5,
      fromTerminalName: 'Mukilteo',
      toTerminalName: 'Clinton',
      scheduledDepartureMs,
      actualDepartureMs,
      arrivalMs: scheduledDepartureMs + 16 * 60 * 1000,
      arrivalBasis: 'wsf-eta',
      vesselName: 'Tokitae',
      vesselId: 75,
      status: 'completed',
      observations: [{
        observedAt: '2026-06-08T04:15:00.000Z',
        vesselId: 75,
        vesselName: 'Suquamish',
        atDock: false,
        speed: 6.7,
        leftDockMs: actualDepartureMs,
        latitude: 47.96,
        longitude: -122.33,
      }],
    }],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/history?date=${historyDate}`);
  assert.equal(d.trips[0].vesselName, 'Suquamish', 'uses observed vessel name instead of stale schedule name');
  assert.equal(d.trips[0].vesselId, 75, 'keeps the observed vessel id');
});

test('ferry/departures endpoint — exposes server-confirmed actual departures by schedule key', async () => {
  const historyDate = '2026-06-06';
  const scheduledDepartureMs = Date.UTC(2026, 5, 6, 15, 0);
  const actualDepartureMs = scheduledDepartureMs + 4 * 60 * 1000;
  const futureDepartureMs = Date.UTC(2026, 5, 6, 15, 35);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: '2026-06-06T15:10:00.000Z',
    sampledAtMs: Date.UTC(2026, 5, 6, 15, 20),
    trips: [{
      id: `${historyDate}:clinton-to-mukilteo:${scheduledDepartureMs}`,
      date: historyDate,
      direction: 'clinton-to-mukilteo',
      fromTerminalId: 5,
      toTerminalId: 14,
      fromTerminalName: 'Clinton',
      toTerminalName: 'Mukilteo',
      scheduledDepartureMs,
      actualDepartureMs,
      arrivalMs: actualDepartureMs + 20 * 60 * 1000,
      arrivalBasis: 'scheduled-estimate',
      vesselName: 'Suquamish',
      vesselId: 123,
      observations: [],
    }, {
      id: `${historyDate}:mukilteo-to-clinton:${futureDepartureMs}`,
      date: historyDate,
      direction: 'mukilteo-to-clinton',
      fromTerminalId: 14,
      toTerminalId: 5,
      fromTerminalName: 'Mukilteo',
      toTerminalName: 'Clinton',
      scheduledDepartureMs: futureDepartureMs,
      actualDepartureMs: null,
      arrivalMs: futureDepartureMs + 20 * 60 * 1000,
      arrivalBasis: 'scheduled-estimate',
      vesselName: 'Scheduled Boat',
      vesselId: null,
      observations: [],
    }],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  const key = `5:${scheduledDepartureMs}`;
  assert.equal(d.departures[key].departed, true, 'marks the scheduled sailing departed');
  assert.equal(d.departures[key].actualDepartureMs, actualDepartureMs, 'exposes server-confirmed departure time');
  assert.equal(d.departures[key].delayMs, 4 * 60 * 1000, 'exposes schedule-relative delay');
  assert.equal(d.departures[key].vesselName, 'Suquamish', 'carries vessel identity from history');
  const correctionKey = `14:${futureDepartureMs}`;
  assert.equal(d.vesselCorrections[correctionKey].vesselName, 'Suquamish', 'feeds recent GPS-confirmed vessel identity forward to the next schedule row');
  assert.equal(d.vesselCorrections[correctionKey].basis, 'recent-gps-chain', 'labels vessel corrections separately from departed sailings');
});

test('ferry/departure-metrics endpoint — returns prediction error series from recorded snapshots', async () => {
  const historyDate = '2026-06-05';
  const scheduledDepartureMs = Date.UTC(2026, 5, 5, 16, 0);
  const actualDepartureMs = scheduledDepartureMs + 5 * 60 * 1000;
  const sampleMs = actualDepartureMs - 60 * 60 * 1000;
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(actualDepartureMs + 20 * 60 * 1000).toISOString(),
    sampledAtMs: actualDepartureMs + 20 * 60 * 1000,
    trips: [ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, scheduledDepartureMs, {
      actualDepartureMs,
      arrivalMs: actualDepartureMs + 20 * 60 * 1000,
      arrivalBasis: 'gps-observed-terminal',
      vesselName: 'Suquamish',
      vesselId: 123,
    })],
    predictionSnapshots: [{
      observedAt: new Date(sampleMs).toISOString(),
      observedAtMs: sampleMs,
      modelVersion: '1.23.0',
      routeKey: 'whidbey',
      entries: [{
        key: `5:${scheduledDepartureMs}`,
        direction: 'clinton-to-mukilteo',
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs,
        modelProjectedDepartureMs: scheduledDepartureMs + 8 * 60 * 1000,
        modelStatus: 'projected',
        modelTimingSource: 'gps-vessel-state',
        modelVesselName: 'Suquamish',
        modelEtaMs: scheduledDepartureMs - 2 * 60 * 1000,
        modelTurnaroundMs: 10 * 60 * 1000,
        wsfScheduledDepartureMs: scheduledDepartureMs,
        wsfEtaMs: scheduledDepartureMs - 3 * 60 * 1000,
        wsfVesselName: 'Suquamish',
      }],
    }],
    vesselSamples: [],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departure-metrics?date=${historyDate}`);
  assert.equal(d.date, historyDate, 'metrics date matches request');
  assert.equal(d.snapshotCount, 1, 'reports retained prediction snapshot count');
  assert.equal(d.series.length, 1, 'returns one trip series');
  assert.equal(d.series[0].fromTerminalName, 'Clinton', 'series carries terminal label');
  assert.equal(d.series[0].points.length, 1, 'returns one prediction sample');
  assert.equal(d.series[0].points[0].minutesBeforeDeparture, 60, 'x-axis is minutes before actual departure');
  assert.equal(d.series[0].points[0].modelErrorMinutes, 3, 'model error is projected minus actual departure');
  assert.equal(d.series[0].points[0].wsfScheduleErrorMinutes, -5, 'WSF schedule error is scheduled minus actual departure');
  assert.equal(d.series[0].points[0].modelTimingSource, 'gps-vessel-state', 'keeps model basis for tooltips and analysis');
  assert.equal(d.sixtyMinuteAccuracy.sampleCount, 1, 'daily report selects one near-60-minute estimate per sailing');
  assert.equal(d.sixtyMinuteAccuracy.rmseMinutes, 3, 'daily report exposes 60-minute RMSE');
  assert.equal(d.sixtyMinuteAccuracy.withinFiveMinutesProportion, 1, 'daily report exposes within-five-minute accuracy');
  assert.deepEqual(d.sixtyMinuteAccuracy.buckets.map(bucket => bucket.count), [1, 0, 0, 0, 0, 0, 0], 'daily report includes absolute-error histogram buckets');
  for (const pruned of ['observedAt', 'modelStatus', 'modelVesselName', 'modelSourceStatus', 'modelVersion', 'wsfVesselName', 'wsfEtaMs', 'wsfLeftDockMs']) {
    assert.ok(!(pruned in d.series[0].points[0]), `metrics points omit ${pruned} — thousands of points ship per response and TVs parse them every refresh`);
  }

  const source = await readFile(join(__dirname, '../server.js'), 'utf8');
  const modelSource = await readFile(join(__dirname, '../ferry-prediction-model.js'), 'utf8');
  assert.match(source, /predictionSnapshots: mergeFerryPredictionSnapshots/, 'records prediction snapshots in the durable history day');
  assert.match(source, /function ferryDepartureMetricsPayload/, 'has a dedicated metrics payload builder');
  assert.match(source, /from '\.\/ferry-prediction-model\.js'/, 'server imports the isolated prediction policy');
  assert.match(modelSource, /IMPORTANT MAINTENANCE NOTE/, 'prediction source carries its required maintained design record');
  assert.match(modelSource, /Evidence and decision order/, 'prediction source documents evidence precedence and reasoning');
  assert.match(modelSource, /Daily 60-minute evaluation/, 'prediction source documents daily evaluation methodology');
  assert.match(source, /app\.get\('\/api\/ferry\/departure-metrics'/, 'registers the Whidbey metrics endpoint');
  assert.match(source, /app\.get\('\/api\/bainbridge\/ferry\/departure-metrics'/, 'registers the Bainbridge metrics endpoint');

  const estimatePage = await fetch(`${BASE}/estimate`);
  assert.equal(estimatePage.status, 200, 'serves the dedicated estimate page');
  const estimateHtml = await estimatePage.text();
  assert.match(estimateHtml, /Departure Estimate Error/, 'estimate page includes the estimate-error section');
  assert.match(estimateHtml, /60-Minute Departure Accuracy/, 'estimate page includes the daily 60-minute accuracy report');
  assert.match(estimateHtml, /accuracy-histogram/, 'estimate page renders proportional absolute-error histogram bars');
  assert.match(estimateHtml, /departure-metrics/, 'estimate page fetches the metrics API');
  assert.match(estimateHtml, /modelErrorMinutes/, 'estimate chart draws model error series');
  assert.match(estimateHtml, /wsfScheduleErrorMinutes/, 'estimate chart draws WSF schedule error series');
  assert.match(estimateHtml, /<path class="estimate-dot"/, 'sample dots render as one path per series, not a node per sample (TV render speed)');
  assert.doesNotMatch(estimateHtml, /<circle class="estimate-dot"/, 'per-sample circle nodes stay removed');
  assert.match(estimateHtml, /estimate-tooltip/, 'sample detail comes from a shared pointer tooltip');

  const bainbridgeEstimate = await fetch(`${BASE}/bainbridge/estimate`);
  assert.equal(bainbridgeEstimate.status, 200, 'serves the Bainbridge estimate page');
  assert.match(await bainbridgeEstimate.text(), /__FERRY_ROUTE__=/, 'Bainbridge estimate page carries injected route config');

  const historyHtml = await readFile(join(__dirname, '../public/ferry-history.html'), 'utf8');
  assert.doesNotMatch(historyHtml, /departure-metrics/, 'history page no longer downloads prediction metrics');
  assert.doesNotMatch(historyHtml, /Departure Estimate Error/, 'history page keeps only history charts, loads, and timetables');
  assert.match(historyHtml, /id="estimate-link"/, 'history page links to the estimate page');
});

test('ferry/departures endpoint — GPS-chain corrections never assign one vessel to simultaneous terminal departures', async () => {
  const historyDate = '2026-06-24';
  const sampledAtMs = Date.UTC(2026, 5, 24, 22, 15);
  const m1505 = Date.UTC(2026, 5, 24, 22, 5);
  const c1535 = Date.UTC(2026, 5, 24, 22, 35);
  const m1535 = Date.UTC(2026, 5, 24, 22, 35);
  const m1605 = Date.UTC(2026, 5, 24, 23, 5);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1505, {
        actualDepartureMs: m1505 + 4 * 60 * 1000,
        vesselName: 'Suquamish',
        vesselId: 75,
      }),
      ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, c1535),
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1535),
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1605),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.vesselCorrections[`5:${c1535}`].vesselName, 'Suquamish',
    'the observed vessel can be corrected onto its next departure terminal');
  assert.equal(d.vesselCorrections[`14:${m1535}`], undefined,
    'the same vessel is not also corrected onto the opposite terminal at the same scheduled time');
  assert.equal(d.vesselCorrections[`14:${m1605}`].vesselName, 'Suquamish',
    'the correction chain may continue only at the next later scheduled time');
});

test('ferry/departures endpoint — exposes GPS-observed departures and missed schedule slots', async () => {
  const historyDate = '2026-06-07';
  const firstMs = Date.UTC(2026, 5, 7, 14, 30);
  const secondMs = Date.UTC(2026, 5, 7, 15, 0);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: '2026-06-07T15:40:00.000Z',
    sampledAtMs: Date.UTC(2026, 5, 7, 15, 40),
    trips: [firstMs, secondMs].map(scheduledDepartureMs => ({
      id: `${historyDate}:clinton-to-mukilteo:${scheduledDepartureMs}`,
      date: historyDate,
      direction: 'clinton-to-mukilteo',
      fromTerminalId: 5,
      toTerminalId: 14,
      fromTerminalName: 'Clinton',
      toTerminalName: 'Mukilteo',
      scheduledDepartureMs,
      actualDepartureMs: null,
      arrivalMs: scheduledDepartureMs + 20 * 60 * 1000,
      arrivalBasis: 'scheduled-estimate',
      vesselName: '',
      vesselId: null,
      observations: [],
    })),
    vesselSamples: [{
      observedAt: new Date(Date.UTC(2026, 5, 7, 14, 55)).toISOString(),
      vesselName: 'Tokitae',
      vesselId: 68,
      latitude: 47.9755,
      longitude: -122.3493,
    }, {
      observedAt: new Date(Date.UTC(2026, 5, 7, 15, 0)).toISOString(),
      vesselName: 'Tokitae',
      vesselId: 68,
      latitude: 47.968,
      longitude: -122.336,
    }, {
      observedAt: new Date(Date.UTC(2026, 5, 7, 15, 24)).toISOString(),
      vesselName: 'Tokitae',
      vesselId: 68,
      latitude: 47.9485,
      longitude: -122.3046,
    }],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  const missedKey = `5:${firstMs}`;
  const observedKey = `5:${secondMs}`;
  assert.equal(d.missedDepartures[missedKey].missed, true, 'marks the skipped earlier schedule slot missed');
  assert.equal(d.missedDepartures[missedKey].source, 'gps-sequence', 'labels missed slots from GPS sequence allocation');
  assert.equal(d.departures[observedKey].departed, true, 'maps the GPS departure to the later schedule slot');
  assert.equal(d.departures[observedKey].source, 'gps-sequence', 'labels GPS-observed departures separately from WSF LeftDock');
  assert.equal(d.departures[observedKey].vesselName, 'Tokitae', 'carries vessel identity from GPS track');
});

test('ferry/departures endpoint — accumulating lateness skips the overtaken schedule slot', async () => {
  const historyDate = '2026-06-12';
  const scheduleMs = [
    Date.UTC(2026, 5, 12, 14, 0),
    Date.UTC(2026, 5, 12, 14, 30),
    Date.UTC(2026, 5, 12, 15, 0),
    Date.UTC(2026, 5, 12, 15, 30),
  ];
  const departureMs = [
    scheduleMs[0] + 10 * 60 * 1000,
    scheduleMs[1] + 20 * 60 * 1000,
    scheduleMs[2] + 30 * 60 * 1000,
  ];
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: '2026-06-12T15:50:00.000Z',
    sampledAtMs: Date.UTC(2026, 5, 12, 15, 50),
    trips: scheduleMs.map(scheduledDepartureMs => ({
      id: `${historyDate}:clinton-to-mukilteo:${scheduledDepartureMs}`,
      date: historyDate,
      direction: 'clinton-to-mukilteo',
      fromTerminalId: 5,
      toTerminalId: 14,
      fromTerminalName: 'Clinton',
      toTerminalName: 'Mukilteo',
      scheduledDepartureMs,
      actualDepartureMs: null,
      arrivalMs: scheduledDepartureMs + 20 * 60 * 1000,
      arrivalBasis: 'scheduled-estimate',
      observations: [],
    })),
    vesselSamples: departureMs.flatMap((departMs, index) => {
      const vesselId = 200 + index;
      const vesselName = `Late Boat ${index + 1}`;
      return [{
        observedAt: new Date(departMs - 2 * 60 * 1000).toISOString(),
        vesselName,
        vesselId,
        latitude: 47.9755,
        longitude: -122.3493,
      }, {
        observedAt: new Date(departMs).toISOString(),
        vesselName,
        vesselId,
        latitude: 47.968,
        longitude: -122.336,
      }, {
        observedAt: new Date(departMs + 20 * 60 * 1000).toISOString(),
        vesselName,
        vesselId,
        latitude: 47.9485,
        longitude: -122.3046,
      }];
    }),
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.departures[`5:${scheduleMs[0]}`].actualDepartureMs, departureMs[0], 'first late departure maps to the first slot');
  assert.equal(d.departures[`5:${scheduleMs[1]}`].actualDepartureMs, departureMs[1], 'second later departure maps to the second slot');
  assert.equal(d.missedDepartures[`5:${scheduleMs[2]}`].missed, true, 'third slot is missed once service slips to the fourth slot');
  assert.equal(d.departures[`5:${scheduleMs[3]}`].actualDepartureMs, departureMs[2], 'overtaking departure maps to the fourth slot');
  assert.equal(Object.keys(d.missedDepartures).length, 1, 'only the overtaken slot is counted missed');
});

test('ferry/departures endpoint — trailing schedule slots are missed when service stops with no overtaking boat', async () => {
  const historyDate = '2026-06-11';
  // Clinton→Mukilteo: one boat serves the 14:00 slot, then service stops.
  const c2mSlots = [
    Date.UTC(2026, 5, 11, 14, 0),
    Date.UTC(2026, 5, 11, 14, 30),
    Date.UTC(2026, 5, 11, 15, 0),
    Date.UTC(2026, 5, 11, 15, 30),
  ];
  // Mukilteo→Clinton: schedule exists but GPS never tracked a departure (offline).
  const m2cSlots = [
    Date.UTC(2026, 5, 11, 14, 15),
    Date.UTC(2026, 5, 11, 14, 45),
    Date.UTC(2026, 5, 11, 15, 15),
  ];
  const mkTrip = (direction, fromTerminalId, toTerminalId, scheduledDepartureMs) => ({
    id: `${historyDate}:${direction}:${scheduledDepartureMs}`,
    date: historyDate,
    direction,
    fromTerminalId,
    toTerminalId,
    fromTerminalName: fromTerminalId === 5 ? 'Clinton' : 'Mukilteo',
    toTerminalName: toTerminalId === 5 ? 'Clinton' : 'Mukilteo',
    scheduledDepartureMs,
    actualDepartureMs: null,
    arrivalMs: scheduledDepartureMs + 20 * 60 * 1000,
    arrivalBasis: 'scheduled-estimate',
    vesselName: '',
    vesselId: null,
    observations: [],
  });
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: '2026-06-11T15:45:00.000Z',
    sampledAtMs: Date.UTC(2026, 5, 11, 15, 45),
    trips: [
      ...c2mSlots.map(ms => mkTrip('clinton-to-mukilteo', 5, 14, ms)),
      ...m2cSlots.map(ms => mkTrip('mukilteo-to-clinton', 14, 5, ms)),
    ],
    // One Clinton departure (terminal -> channel -> terminal) for the 14:00 slot.
    vesselSamples: [{
      observedAt: new Date(Date.UTC(2026, 5, 11, 14, 8)).toISOString(),
      vesselName: 'Tokitae', vesselId: 68, latitude: 47.9755, longitude: -122.3493,
    }, {
      observedAt: new Date(Date.UTC(2026, 5, 11, 14, 12)).toISOString(),
      vesselName: 'Tokitae', vesselId: 68, latitude: 47.968, longitude: -122.336,
    }, {
      observedAt: new Date(Date.UTC(2026, 5, 11, 14, 30)).toISOString(),
      vesselName: 'Tokitae', vesselId: 68, latitude: 47.9485, longitude: -122.3046,
    }],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.departures[`5:${c2mSlots[0]}`].departed, true, 'the one observed boat serves the 14:00 slot');
  assert.equal(d.missedDepartures[`5:${c2mSlots[1]}`].missed, true, 'overdue 14:30 trailing slot is missed');
  assert.equal(d.missedDepartures[`5:${c2mSlots[2]}`].missed, true, 'overdue 15:00 trailing slot is missed');
  assert.equal(d.missedDepartures[`5:${c2mSlots[2]}`].source, 'gps-sequence', 'trailing missed slots are labeled from sequence allocation');
  assert.equal(d.missedDepartures[`5:${c2mSlots[3]}`], undefined, 'latest still-due slot (15:30) is not prematurely called missed');
  assert.equal(d.departures[`5:${c2mSlots[1]}`], undefined, 'missed trailing slots are not reported as departed');
  // Mukilteo→Clinton had no observed departure at all: do not invent missed runs
  // (GPS may simply have been offline for that direction).
  const m2cMissed = Object.keys(d.missedDepartures).filter(k => k.startsWith('14:'));
  assert.equal(m2cMissed.length, 0, 'a direction with no observed departures is never flagged missed');
});

test('ferry/departures endpoint — infers a per-direction route delay from recent late departures', async () => {
  const historyDate = '2026-06-10';
  const sampledAtMs = Date.UTC(2026, 5, 10, 15, 30);
  // Clinton→Mukilteo: two recent departures running ~20 min late, plus one stale
  // on-time departure outside the recency window that must not drag the median.
  const c2m = [
    { sched: Date.UTC(2026, 5, 10, 14, 30), delay: 18 },   // recent, late
    { sched: Date.UTC(2026, 5, 10, 15, 0), delay: 22 },    // recent, late
    { sched: Date.UTC(2026, 5, 10, 13, 0), delay: 2 },     // 2.5h ago — excluded
  ];
  // Mukilteo→Clinton: running on time — must not be flagged as delayed.
  const m2c = [
    { sched: Date.UTC(2026, 5, 10, 14, 45), delay: 3 },
    { sched: Date.UTC(2026, 5, 10, 15, 10), delay: 4 },
  ];
  const mkTrip = (direction, fromTerminalId, toTerminalId, { sched, delay }) => ({
    id: `${historyDate}:${direction}:${sched}`,
    date: historyDate,
    direction,
    fromTerminalId,
    toTerminalId,
    fromTerminalName: fromTerminalId === 5 ? 'Clinton' : 'Mukilteo',
    toTerminalName: toTerminalId === 5 ? 'Clinton' : 'Mukilteo',
    scheduledDepartureMs: sched,
    actualDepartureMs: sched + delay * 60 * 1000,
    arrivalMs: sched + delay * 60 * 1000 + 20 * 60 * 1000,
    arrivalBasis: 'scheduled-estimate',
    vesselName: 'Tokitae',
    vesselId: 68,
    observations: [],
  });
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ...c2m.map(t => mkTrip('clinton-to-mukilteo', 5, 14, t)),
      ...m2c.map(t => mkTrip('mukilteo-to-clinton', 14, 5, t)),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.ok(d.routeDelays, 'response includes a routeDelays map');
  assert.equal(d.routeDelays['5'].delayMs, 20 * 60 * 1000, 'reports the median of the two recent late departures');
  assert.equal(d.routeDelays['5'].sampleCount, 2, 'the stale on-time departure is excluded from the recency window');
  assert.equal(d.routeDelays['5'].basis, 'recent-observed-departures', 'labels the route delay as inferred from observed departures');
  assert.equal(d.routeDelays['14'], undefined, 'an on-time direction is never flagged with a route delay');
});

test('ferry/departures endpoint — a single late departure is not enough to claim a route delay', async () => {
  const historyDate = '2026-06-09';
  const sampledAtMs = Date.UTC(2026, 5, 9, 15, 30);
  const sched = Date.UTC(2026, 5, 9, 15, 0);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [{
      id: `${historyDate}:clinton-to-mukilteo:${sched}`,
      date: historyDate,
      direction: 'clinton-to-mukilteo',
      fromTerminalId: 5,
      toTerminalId: 14,
      fromTerminalName: 'Clinton',
      toTerminalName: 'Mukilteo',
      scheduledDepartureMs: sched,
      actualDepartureMs: sched + 20 * 60 * 1000,
      arrivalMs: sched + 40 * 60 * 1000,
      arrivalBasis: 'scheduled-estimate',
      vesselName: 'Tokitae',
      vesselId: 68,
      observations: [],
    }],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.routeDelays['5'], undefined, 'one late departure alone does not establish a route delay');
});

test('ferry/departures endpoint — modest repeated lateness is diagnostic without an inbound vessel forecast', async () => {
  const historyDate = '2026-06-18';
  const sampledAtMs = Date.UTC(2026, 5, 18, 18, 0);
  const recent = [
    Date.UTC(2026, 5, 18, 17, 0),
    Date.UTC(2026, 5, 18, 17, 30),
  ];
  const nextMs = Date.UTC(2026, 5, 18, 18, 0);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ...recent.map(sched => ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, sched, {
        actualDepartureMs: sched + 5 * 60 * 1000,
        arrivalMs: sched + 25 * 60 * 1000,
      })),
      ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, nextMs),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.routeDelays['5'].delayMs, 5 * 60 * 1000, 'two five-minute late departures establish a modest route delay');
  assert.equal(d.predictedDepartures[`5:${nextMs}`], undefined, 'recent lateness alone does not forecast a chip without vessel availability');
  assert.equal(d.resolvedSailings[`5:${nextMs}`].status, 'scheduled', 'next chip stays scheduled until an inbound vessel forecast exists');
  assert.equal(d.resolvedSailings[`5:${nextMs}`].effectiveDepartureMs, nextMs, 'next chip does not project by route delay alone');
});

test('ferry/departures endpoint — prior departures do not create schedule-derived arrival forecasts', async () => {
  const historyDate = '2026-06-27';
  const sampledAtMs = Date.UTC(2026, 5, 27, 16, 0);
  const c1535 = Date.UTC(2026, 5, 27, 15, 35);
  const m1605 = Date.UTC(2026, 5, 27, 16, 5);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, c1535, {
        actualDepartureMs: c1535 + 5 * 60 * 1000,
        arrivalMs: c1535 + 25 * 60 * 1000,
        arrivalBasis: 'scheduled-estimate',
        vesselName: 'Tokitae',
        vesselId: 68,
      }),
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1605),
    ],
    vesselSamples: [],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.deepEqual(d.vesselStatuses, {}, 'without current GPS state there is no server vessel availability');
  assert.equal(d.predictedDepartures[`14:${m1605}`], undefined,
    'does not infer the next departure from actual departure plus a standard crossing estimate');
  assert.equal(d.resolvedSailings[`14:${m1605}`].status, 'scheduled',
    'the chip remains scheduled instead of pretending the prior boat arrival is known');
});

function ferryTestTrip(historyDate, direction, fromTerminalId, toTerminalId, scheduledDepartureMs, overrides = {}) {
  return {
    id: `${historyDate}:${direction}:${scheduledDepartureMs}`,
    date: historyDate,
    direction,
    fromTerminalId,
    toTerminalId,
    fromTerminalName: fromTerminalId === 5 ? 'Clinton' : 'Mukilteo',
    toTerminalName: toTerminalId === 5 ? 'Clinton' : 'Mukilteo',
    scheduledDepartureMs,
    actualDepartureMs: null,
    arrivalMs: scheduledDepartureMs + 20 * 60 * 1000,
    arrivalBasis: 'scheduled-estimate',
    vesselName: '',
    vesselId: null,
    observations: [],
    ...overrides,
  };
}

function ferryTestPoint(pct) {
  const clinton = { lat: 47.9755, lon: -122.3493 };
  const mukilteo = { lat: 47.9485, lon: -122.3046 };
  return {
    latitude: clinton.lat + (mukilteo.lat - clinton.lat) * pct,
    longitude: clinton.lon + (mukilteo.lon - clinton.lon) * pct,
  };
}

function bainbridgeTestPoint(pct) {
  const seattle = { lat: 47.602501, lon: -122.340472 };
  const bainbridge = { lat: 47.622339, lon: -122.509617 };
  return {
    latitude: seattle.lat + (bainbridge.lat - seattle.lat) * pct,
    longitude: seattle.lon + (bainbridge.lon - seattle.lon) * pct,
  };
}

function ferryTestSample(ms, vesselName, vesselId, pct, extra = {}) {
  return {
    observedAt: new Date(ms).toISOString(),
    vesselName,
    vesselId,
    ...ferryTestPoint(pct),
    ...extra,
  };
}

function bainbridgeTestSample(ms, vesselName, vesselId, pct, extra = {}) {
  return {
    observedAt: new Date(ms).toISOString(),
    vesselName,
    vesselId,
    ...bainbridgeTestPoint(pct),
    ...extra,
  };
}

test('ferry/departures endpoint — GPS vessel state forecasts destination departure with schedule context', async () => {
  const historyDate = '2026-06-15';
  const sampledAtMs = Date.UTC(2026, 5, 15, 16, 0);
  const m1535 = Date.UTC(2026, 5, 15, 15, 35);
  const m1605 = Date.UTC(2026, 5, 15, 16, 5);
  const m1635 = Date.UTC(2026, 5, 15, 16, 35);
  const expectedDepartureMs = Date.UTC(2026, 5, 15, 16, 32, 30);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [m1535, m1605, m1635].map(ms =>
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, ms)),
    vesselSamples: [
      ferryTestSample(Date.UTC(2026, 5, 15, 15, 50), 'Tokitae', 68, 0.35, { arrivingTerminalId: 14 }),
      ferryTestSample(Date.UTC(2026, 5, 15, 15, 55), 'Tokitae', 68, 0.45, { arrivingTerminalId: 14 }),
      ferryTestSample(sampledAtMs, 'Tokitae', 68, 0.55, { arrivingTerminalId: 14 }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  const status = Object.values(d.vesselStatuses).find(v => v.vesselName === 'Tokitae');
  assert.equal(status.status, 'underway-to-mukilteo', 'classifies the vessel as inbound to Mukilteo from GPS motion');
  assert.equal(status.availableTerminalId, 14, 'the next availability is the Mukilteo terminal');
  assert.equal(status.availableMs, expectedDepartureMs, 'availability is GPS ETA plus ten minutes');
  assert.equal(status.destinationTerminalId, 14, 'server exposes the destination terminal in vessel state');
  assert.equal(status.estimatedDockArrivalMs, status.etaMs, 'server exposes the estimated dock arrival');
  assert.equal(status.estimatedDockDepartureMs, expectedDepartureMs, 'server exposes the estimated departure after turnaround');
  assert.equal(typeof status.position.distanceToDestinationMeters, 'number',
    'server exposes terminal distance for the client instead of making the client infer it');
  assert.deepEqual(d.vesselStates, d.vesselStatuses, 'server also exposes vesselStates as the explicit state payload');
  const prediction = d.predictedDepartures[`14:${m1605}`];
  assert.equal(prediction.projectedDepartureMs, expectedDepartureMs, 'forecasts the Mukilteo departure from vessel-state availability');
  assert.equal(prediction.scheduledReferenceMs, m1605, 'maps the projection to the closest prior scheduled slot');
  assert.equal(d.resolvedSailings[`14:${m1605}`].displayScheduledMs, m1605, 'resolved sailings expose the scheduled display context');
  assert.equal(d.resolvedSailings[`14:${m1605}`].timingSource, 'gps-vessel-state', 'resolved sailings identify the new forecast basis');
});

test('bainbridge departures — overdue assigned vessel inbound to terminal stays projected, not unknown', async () => {
  const historyDate = '2026-07-03';
  const sampledAtMs = Date.UTC(2026, 6, 4, 1, 5); // 6:05 PM PDT
  const b0445 = Date.UTC(2026, 6, 3, 11, 45); // 4:45 AM PDT
  const b1735 = Date.UTC(2026, 6, 4, 0, 35); // 5:35 PM PDT, more than 20 minutes old
  const b1840 = Date.UTC(2026, 6, 4, 1, 40);
  const historyDir = join(dataDir, 'ferry-history-bainbridge');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    routeKey: 'bainbridge',
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ferryTestTrip(historyDate, 'bainbridge-to-seattle', 3, 7, b0445, {
        routeKey: 'bainbridge',
        fromTerminalName: 'Bainbridge Island',
        toTerminalName: 'Seattle',
        vesselName: 'Tacoma',
        vesselId: 13,
      }),
      ferryTestTrip(historyDate, 'bainbridge-to-seattle', 3, 7, b1735, {
        routeKey: 'bainbridge',
        fromTerminalName: 'Bainbridge Island',
        toTerminalName: 'Seattle',
        vesselName: 'Tacoma',
        vesselId: 13,
      }),
      ferryTestTrip(historyDate, 'bainbridge-to-seattle', 3, 7, b1840, {
        routeKey: 'bainbridge',
        fromTerminalName: 'Bainbridge Island',
        toTerminalName: 'Seattle',
        vesselName: 'Wenatchee',
        vesselId: 64,
      }),
    ],
    vesselSamples: [
      bainbridgeTestSample(Date.UTC(2026, 6, 4, 0, 55), 'Tacoma', 13, 0.84, { arrivingTerminalId: 3, atDock: false }),
      bainbridgeTestSample(Date.UTC(2026, 6, 4, 1, 0), 'Tacoma', 13, 0.89, { arrivingTerminalId: 3, atDock: false }),
      bainbridgeTestSample(sampledAtMs, 'Tacoma', 13, 0.94, { arrivingTerminalId: 3, atDock: false }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/bainbridge/ferry/departures?date=${historyDate}`);
  const status = Object.values(d.vesselStatuses).find(v => v.vesselName === 'Tacoma');
  assert.equal(status.status, 'underway-to-bainbridge', 'Tacoma is still inbound to Bainbridge');
  assert.equal(status.availableTerminalId, 3, 'Tacoma is next available from Bainbridge');
  const resolved = d.resolvedSailings[`3:${b1735}`];
  assert.equal(resolved.status, 'projected', 'overdue Bainbridge departure remains projected from GPS');
  assert.equal(resolved.vesselName, 'Tacoma', 'keeps the assigned inbound vessel');
  assert.ok(resolved.effectiveDepartureMs > sampledAtMs, 'projects after the current GPS sample time');
  const oldResolved = d.resolvedSailings[`3:${b0445}`];
  assert.notEqual(oldResolved.status, 'projected', 'old same-vessel Bainbridge row is not resurrected by current GPS');
  assert.notEqual(oldResolved.timingSource, 'gps-vessel-state', 'old row does not use current GPS timing');
  assert.ok(oldResolved.effectiveDepartureMs < sampledAtMs, 'old row remains in the past');
});

test('bainbridge departures — live GPS anchors to latest terminal schedule, not old same-vessel row', async () => {
  const historyDate = '2026-07-04';
  const sampledAtMs = Date.UTC(2026, 6, 5, 1, 5); // 6:05 PM PDT
  const b0445 = Date.UTC(2026, 6, 4, 11, 45); // 4:45 AM PDT
  const b1735 = Date.UTC(2026, 6, 5, 0, 35); // 5:35 PM PDT
  const b1840 = Date.UTC(2026, 6, 5, 1, 40);
  const historyDir = join(dataDir, 'ferry-history-bainbridge');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    routeKey: 'bainbridge',
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ferryTestTrip(historyDate, 'bainbridge-to-seattle', 3, 7, b0445, {
        routeKey: 'bainbridge',
        fromTerminalName: 'Bainbridge Island',
        toTerminalName: 'Seattle',
        vesselName: 'Tacoma',
        vesselId: 13,
      }),
      ferryTestTrip(historyDate, 'bainbridge-to-seattle', 3, 7, b1735, {
        routeKey: 'bainbridge',
        fromTerminalName: 'Bainbridge Island',
        toTerminalName: 'Seattle',
        vesselName: 'Wenatchee',
        vesselId: 64,
      }),
      ferryTestTrip(historyDate, 'bainbridge-to-seattle', 3, 7, b1840, {
        routeKey: 'bainbridge',
        fromTerminalName: 'Bainbridge Island',
        toTerminalName: 'Seattle',
        vesselName: 'Wenatchee',
        vesselId: 64,
      }),
    ],
    vesselSamples: [
      bainbridgeTestSample(Date.UTC(2026, 6, 5, 0, 55), 'Tacoma', 13, 0.84, { arrivingTerminalId: 3, atDock: false }),
      bainbridgeTestSample(Date.UTC(2026, 6, 5, 1, 0), 'Tacoma', 13, 0.89, { arrivingTerminalId: 3, atDock: false }),
      bainbridgeTestSample(sampledAtMs, 'Tacoma', 13, 0.94, { arrivingTerminalId: 3, atDock: false }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/bainbridge/ferry/departures?date=${historyDate}`);
  const oldResolved = d.resolvedSailings[`3:${b0445}`];
  const currentTerminalSlot = d.resolvedSailings[`3:${b1735}`];
  assert.notEqual(oldResolved.status, 'projected', 'old Tacoma row is not resurrected by same-vessel GPS');
  assert.equal(currentTerminalSlot.status, 'projected', 'latest terminal schedule slot receives the live projection');
  assert.equal(currentTerminalSlot.vesselName, 'Tacoma', 'live GPS vessel can differ from the schedule assignment');
  assert.equal(currentTerminalSlot.displayScheduledMs, b1735, 'schedule label stays on the latest terminal departure slot');
});

test('bainbridge departures — operational chain uses Bainbridge crossing time, not Whidbey interval', async () => {
  const historyDate = '2026-07-08';
  const sampledAtMs = Date.UTC(2026, 6, 9, 1, 10); // 6:10 PM PDT
  const b1840 = Date.UTC(2026, 6, 9, 1, 40);
  const s1910 = Date.UTC(2026, 6, 9, 2, 10);
  const historyDir = join(dataDir, 'ferry-history-bainbridge');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    routeKey: 'bainbridge',
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ferryTestTrip(historyDate, 'bainbridge-to-seattle', 3, 7, b1840, {
        routeKey: 'bainbridge',
        fromTerminalName: 'Bainbridge Island',
        toTerminalName: 'Seattle',
        vesselName: 'Wenatchee',
        vesselId: 37,
      }),
      ferryTestTrip(historyDate, 'seattle-to-bainbridge', 7, 3, s1910, {
        routeKey: 'bainbridge',
        fromTerminalName: 'Seattle',
        toTerminalName: 'Bainbridge Island',
        vesselName: 'Wenatchee',
        vesselId: 37,
      }),
    ],
    vesselSamples: [
      bainbridgeTestSample(Date.UTC(2026, 6, 9, 1, 0), 'Wenatchee', 37, 0.86, { arrivingTerminalId: 3, atDock: false }),
      bainbridgeTestSample(Date.UTC(2026, 6, 9, 1, 5), 'Wenatchee', 37, 0.91, { arrivingTerminalId: 3, atDock: false }),
      bainbridgeTestSample(sampledAtMs, 'Wenatchee', 37, 0.96, { arrivingTerminalId: 3, atDock: false }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/bainbridge/ferry/departures?date=${historyDate}`);
  const bainbridgeDeparture = d.resolvedSailings[`3:${b1840}`];
  const seattleDeparture = d.resolvedSailings[`7:${s1910}`];
  assert.equal(bainbridgeDeparture.status, 'projected', 'first Bainbridge departure is projected from live GPS');
  assert.equal(seattleDeparture.status, 'projected', 'opposite-direction chain projection is still available');
  assert.ok(
    seattleDeparture.effectiveDepartureMs >= bainbridgeDeparture.effectiveDepartureMs + 45 * 60 * 1000,
    'Seattle departure waits for Bainbridge crossing plus operational turnaround'
  );
});

test('ferry/departures endpoint — approach-zone vessel is not available until docked or ETA plus turnaround', async () => {
  const historyDate = '2026-06-25';
  const sampledAtMs = Date.UTC(2026, 5, 25, 16, 0);
  const m1605 = Date.UTC(2026, 5, 25, 16, 5);
  const expectedEtaMs = Date.UTC(2026, 5, 25, 16, 2, 49, 231);
  const expectedDepartureMs = expectedEtaMs + 10 * 60 * 1000;
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1605),
    ],
    vesselSamples: [
      ferryTestSample(Date.UTC(2026, 5, 25, 15, 50), 'Tokitae', 68, 0.90, { arrivingTerminalId: 14, atDock: false }),
      ferryTestSample(Date.UTC(2026, 5, 25, 15, 55), 'Tokitae', 68, 0.95, { arrivingTerminalId: 14, atDock: false }),
      ferryTestSample(sampledAtMs, 'Tokitae', 68, 0.978, { arrivingTerminalId: 14, atDock: false }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  const status = Object.values(d.vesselStatuses).find(v => v.vesselName === 'Tokitae');
  assert.equal(status.status, 'underway-to-mukilteo',
    'a vessel inside the broad approach zone but not docked is still underway');
  assert.equal(status.etaMs, expectedEtaMs, 'uses GPS motion to estimate remaining approach time');
  assert.equal(status.availableMs, expectedDepartureMs,
    'availability waits for ETA plus the terminal turnaround instead of using now');
  assert.equal(status.estimatedDockArrivalMs, expectedEtaMs,
    'approach-zone vessel state exposes estimated dock arrival');
  assert.equal(status.estimatedDockDepartureMs, expectedDepartureMs,
    'approach-zone vessel state exposes ETA plus expected docked time');
  assert.equal(d.predictedDepartures[`14:${m1605}`].projectedDepartureMs, expectedDepartureMs,
    'does not project the Mukilteo departure at the raw scheduled time before docking');
});

test('ferry/departures endpoint — newly docked vessel waits for terminal turnaround before availability', async () => {
  const historyDate = '2026-07-05';
  const sampledAtMs = Date.UTC(2026, 6, 5, 16, 0);
  const dockArrivalMs = Date.UTC(2026, 6, 5, 15, 58);
  const m1605 = Date.UTC(2026, 6, 5, 16, 5);
  const expectedDepartureMs = dockArrivalMs + 10 * 60 * 1000;
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1605),
    ],
    vesselSamples: [
      ferryTestSample(Date.UTC(2026, 6, 5, 15, 54), 'Tokitae', 68, 0.94, { arrivingTerminalId: 14, atDock: false }),
      ferryTestSample(dockArrivalMs, 'Tokitae', 68, 1, { arrivingTerminalId: 14, atDock: true }),
      ferryTestSample(sampledAtMs, 'Tokitae', 68, 1, { arrivingTerminalId: 14, atDock: true }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  const status = Object.values(d.vesselStatuses).find(v => v.vesselName === 'Tokitae');
  assert.equal(status.status, 'at-mukilteo-dock', 'classifies the vessel as docked only once docked');
  assert.equal(status.dockedTerminalId, 14, 'server exposes the docked terminal');
  assert.equal(status.dockArrivalMs, dockArrivalMs, 'server exposes when the current docked period began');
  assert.equal(status.estimatedDockDepartureMs, expectedDepartureMs,
    'server estimates the end of the docked load/unload cycle');
  assert.equal(status.availableMs, expectedDepartureMs,
    'a newly docked vessel is not immediately available for a departure forecast');
  assert.equal(d.predictedDepartures[`14:${m1605}`].projectedDepartureMs, expectedDepartureMs,
    'forecast waits for the docked turnaround instead of using the scheduled time');
});

test('ferry/departures endpoint — still-docked vessel keeps a future departure floor after dwell estimate expires', async () => {
  const historyDate = '2026-07-04';
  const sampledAtMs = Date.UTC(2026, 6, 4, 16, 0);
  const dockArrivalMs = Date.UTC(2026, 6, 4, 15, 40);
  const m1545 = Date.UTC(2026, 6, 4, 15, 45);
  const expectedDepartureMs = sampledAtMs + 60 * 1000;
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    vesselSamples: [
      ferryTestSample(dockArrivalMs, 'Tokitae', 68, 1, { arrivingTerminalId: 14, atDock: true }),
      ferryTestSample(Date.UTC(2026, 6, 4, 15, 50), 'Tokitae', 68, 1, { arrivingTerminalId: 14, atDock: true }),
      ferryTestSample(sampledAtMs, 'Tokitae', 68, 1, { arrivingTerminalId: 14, atDock: true }),
    ],
    currentVessels: [],
    trips: [
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1545),
    ],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  const status = Object.values(d.vesselStatuses).find(v => v.vesselName === 'Tokitae');
  assert.equal(status.estimatedDwellCompleteMs, dockArrivalMs + 10 * 60 * 1000,
    'keeps the learned dwell target for diagnostics');
  assert.equal(status.availableMs, expectedDepartureMs,
    'a vessel still reported at dock is projected slightly into the future after dwell expires');
  assert.equal(d.predictedDepartures[`14:${m1545}`].projectedDepartureMs, expectedDepartureMs,
    'the chip does not show an at-dock vessel as departed before GPS confirms departure');
});

test('ferry/departures endpoint — inbound vessel forecast uses recent same-terminal docked time', async () => {
  const historyDate = '2026-06-21';
  const sampledAtMs = Date.UTC(2026, 5, 21, 18, 0);
  const m1630 = Date.UTC(2026, 5, 21, 16, 30);
  const c1700 = Date.UTC(2026, 5, 21, 17, 0);
  const m1725 = Date.UTC(2026, 5, 21, 17, 25);
  const c1800 = Date.UTC(2026, 5, 21, 18, 0);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1630, {
        actualDepartureMs: Date.UTC(2026, 5, 21, 16, 40),
        arrivalMs: Date.UTC(2026, 5, 21, 16, 58),
        arrivalBasis: 'observed-at-dock',
        vesselName: 'Suquamish',
        vesselId: 75,
      }),
      ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, c1700, {
        actualDepartureMs: c1700 + 10 * 60 * 1000,
        arrivalMs: Date.UTC(2026, 5, 21, 17, 30),
        arrivalBasis: 'observed-at-dock',
        vesselName: 'Suquamish',
        vesselId: 75,
      }),
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1725, {
        actualDepartureMs: Date.UTC(2026, 5, 21, 17, 42),
        arrivalMs: Date.UTC(2026, 5, 21, 18, 0),
        arrivalBasis: 'scheduled-estimate',
        vesselName: 'Suquamish',
        vesselId: 75,
      }),
      ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, c1800),
    ],
    vesselSamples: [
      ferryTestSample(Date.UTC(2026, 5, 21, 17, 50), 'Tokitae', 68, 0.35, { arrivingTerminalId: 5 }),
      ferryTestSample(Date.UTC(2026, 5, 21, 17, 55), 'Tokitae', 68, 0.25, { arrivingTerminalId: 5 }),
      ferryTestSample(sampledAtMs, 'Tokitae', 68, 0.15, { arrivingTerminalId: 5 }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.terminalTurnarounds['5'].turnaroundMs, 12 * 60 * 1000,
    'learns Clinton turnaround from the last vessel that arrived then departed there');
  const status = Object.values(d.vesselStatuses).find(v => v.vesselName === 'Tokitae');
  assert.equal(status.status, 'underway-to-clinton', 'detects the next scheduled vessel inbound to Clinton');
  assert.equal(status.turnaroundMs, 12 * 60 * 1000, 'underway availability uses the learned Clinton docked time');
  assert.equal(d.predictedDepartures[`5:${c1800}`].projectedDepartureMs, Date.UTC(2026, 5, 21, 18, 19, 30),
    'projects the next Clinton departure as GPS arrival ETA plus learned docked time');
  assert.equal(d.resolvedSailings[`5:${c1800}`].timingSource, 'gps-vessel-state',
    'the chip labels the forecast as vessel-state based');
});

test('ferry/departures endpoint — operational forecast chains every 30 minutes and stops after close', async () => {
  const historyDate = '2026-06-16';
  const sampledAtMs = Date.UTC(2026, 5, 16, 16, 0);
  const m1605 = Date.UTC(2026, 5, 16, 16, 5);
  const m1635 = Date.UTC(2026, 5, 16, 16, 35);
  const m1705 = Date.UTC(2026, 5, 16, 17, 5);
  const c1635 = Date.UTC(2026, 5, 16, 16, 35);
  const c1705 = Date.UTC(2026, 5, 16, 17, 5);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ...[m1605, m1635, m1705].map(ms => ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, ms)),
      ...[c1635, c1705].map(ms => ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, ms)),
    ],
    vesselSamples: [
      ferryTestSample(Date.UTC(2026, 5, 16, 15, 50), 'Suquamish', 75, 1, { atDock: true }),
      ferryTestSample(Date.UTC(2026, 5, 16, 15, 55), 'Suquamish', 75, 1, { atDock: true }),
      ferryTestSample(sampledAtMs, 'Suquamish', 75, 1, { atDock: true }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.predictedDepartures[`14:${m1605}`].projectedDepartureMs, m1605, 'at-dock vessel waits for the first due Mukilteo slot');
  assert.equal(d.predictedDepartures[`5:${c1635}`].projectedDepartureMs, c1635, 'the same operational chain continues 30 minutes later at Clinton');
  assert.equal(d.predictedDepartures[`14:${m1705}`].projectedDepartureMs, m1705, 'the vessel returns to Mukilteo another 30 minutes later');
  assert.equal(d.predictedDepartures[`5:${c1705}`].projectedDepartureMs, c1705 + 30 * 60 * 1000,
    'a final Clinton row may be projected no more than 30 minutes after the scheduled close');
  const tooLate = Object.values(d.predictedDepartures)
    .filter(p => p.fromTerminalId === 14 && p.projectedDepartureMs > m1705 + 30 * 60 * 1000);
  assert.equal(tooLate.length, 0, 'does not project Mukilteo departures beyond the final scheduled slot plus 30 minutes');
});

test('ferry/departures endpoint — two vessels at one terminal consume separate forecast slots', async () => {
  const historyDate = '2026-06-19';
  const sampledAtMs = Date.UTC(2026, 5, 19, 16, 0);
  const m1605 = Date.UTC(2026, 5, 19, 16, 5);
  const m1635 = Date.UTC(2026, 5, 19, 16, 35);
  const c1635 = Date.UTC(2026, 5, 19, 16, 35);
  const c1705 = Date.UTC(2026, 5, 19, 17, 5);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ...[m1605, m1635].map(ms => ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, ms)),
      ...[c1635, c1705].map(ms => ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, ms)),
    ],
    vesselSamples: [
      ferryTestSample(Date.UTC(2026, 5, 19, 15, 50), 'First Boat', 301, 1, { atDock: true }),
      ferryTestSample(sampledAtMs, 'First Boat', 301, 1, { atDock: true }),
      ferryTestSample(Date.UTC(2026, 5, 19, 15, 50), 'Second Boat', 302, 1, { atDock: true }),
      ferryTestSample(sampledAtMs, 'Second Boat', 302, 1, { atDock: true }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.predictedDepartures[`14:${m1605}`].projectedDepartureMs, m1605, 'first vessel takes the first Mukilteo slot');
  assert.equal(d.predictedDepartures[`14:${m1635}`].projectedDepartureMs, m1635, 'second vessel takes the next Mukilteo slot');
  assert.notEqual(d.predictedDepartures[`14:${m1605}`].vesselName, d.predictedDepartures[`14:${m1635}`].vesselName,
    'the two same-terminal chips are assigned to different vessels');
});

test('ferry/departures endpoint — one-boat operation does not invent the missing vessel schedule', async () => {
  const historyDate = '2026-06-17';
  const sampledAtMs = Date.UTC(2026, 5, 17, 16, 0);
  const c1400 = Date.UTC(2026, 5, 17, 14, 0);
  const m1415 = Date.UTC(2026, 5, 17, 14, 15);
  const c1605 = Date.UTC(2026, 5, 17, 16, 5);
  const c1635 = Date.UTC(2026, 5, 17, 16, 35);
  const m1605 = Date.UTC(2026, 5, 17, 16, 5);
  const m1635 = Date.UTC(2026, 5, 17, 16, 35);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ...[c1400, c1605, c1635].map(ms => ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, ms)),
      ...[m1415, m1605, m1635].map(ms => ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, ms)),
    ],
    vesselSamples: [
      ferryTestSample(Date.UTC(2026, 5, 17, 15, 35), 'Active Boat', 101, 0),
      ferryTestSample(Date.UTC(2026, 5, 17, 15, 42), 'Active Boat', 101, 0.45),
      ferryTestSample(Date.UTC(2026, 5, 17, 15, 55), 'Active Boat', 101, 1, { atDock: true }),
      ferryTestSample(Date.UTC(2026, 5, 17, 15, 50), 'Missing Boat', 202, 0, { atDock: true }),
      ferryTestSample(Date.UTC(2026, 5, 17, 15, 55), 'Missing Boat', 202, 0, { atDock: true }),
      ferryTestSample(sampledAtMs, 'Missing Boat', 202, 0, { atDock: true }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.predictedDepartures[`14:${m1605}`].vesselName, 'Active Boat', 'the recent passage vessel continues from Mukilteo');
  assert.equal(d.predictedDepartures[`5:${c1605}`], undefined, 'does not invent the missing Clinton-side alternating boat');
  assert.equal(d.predictedDepartures[`5:${c1635}`].vesselName, 'Active Boat', 'the active boat can forecast Clinton only after crossing back');
  assert.equal(Object.values(d.vesselStatuses).some(v => v.vesselName === 'Missing Boat'), false,
    'one-boat operational mode suppresses the other vessel from forecasting');
});

test('ferry/departures endpoint — a late docked boat stays in two-boat service', async () => {
  // Real case, 2026-12-23 13:09 PST: Tokitae left Mukilteo 12:35 and was still
  // loading at Clinton for its 13:00 sailing. More than 30 minutes since its
  // last departure must not make the server assume one-boat operation.
  const historyDate = '2026-06-18';
  const at = (h, m) => Date.UTC(2026, 5, 18, h, m);
  const sampledAtMs = at(16, 9);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ...[at(14, 0), at(15, 30), at(16, 0), at(16, 30), at(17, 0)]
        .map(ms => ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, ms)),
      ...[at(14, 0), at(15, 30), at(16, 0), at(16, 30), at(17, 5)]
        .map(ms => ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, ms)),
    ],
    vesselSamples: [
      ferryTestSample(at(15, 30), 'Tokitae', 68, 1, { atDock: true }),
      ferryTestSample(at(15, 36), 'Tokitae', 68, 0.8, { atDock: false, arrivingTerminalId: 5 }),
      ferryTestSample(at(15, 46), 'Tokitae', 68, 0.4, { atDock: false, arrivingTerminalId: 5 }),
      ferryTestSample(at(15, 57), 'Tokitae', 68, 0, { atDock: true }),
      ferryTestSample(sampledAtMs, 'Tokitae', 68, 0, { atDock: true }),
      ferryTestSample(at(15, 40), 'Suquamish', 75, 0, { atDock: true }),
      ferryTestSample(at(15, 49), 'Suquamish', 75, 0.2, { atDock: false, arrivingTerminalId: 14 }),
      ferryTestSample(at(15, 57), 'Suquamish', 75, 0.6, { atDock: false, arrivingTerminalId: 14 }),
      ferryTestSample(at(16, 6), 'Suquamish', 75, 1, { atDock: true }),
      ferryTestSample(sampledAtMs, 'Suquamish', 75, 1, { atDock: true }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  assert.equal(d.resolvedSailings[`5:${at(16, 0)}`].vesselName, 'Tokitae', 'the late boat still owns its overdue sailing');
  assert.equal(d.resolvedSailings[`5:${at(16, 0)}`].status, 'projected');
  assert.equal(d.resolvedSailings[`14:${at(16, 0)}`].vesselName, 'Suquamish');
  assert.equal(d.resolvedSailings[`14:${at(16, 30)}`].vesselName, 'Tokitae', 'the following sailing is not left blank');
  assert.equal(d.resolvedSailings[`5:${at(16, 30)}`].vesselName, 'Suquamish');
});

test('ferry/departures endpoint — dock time does not inflate a just-departed boat ETA', async () => {
  // Real case, 2026-12-23 13:15 PST: two minutes out of Clinton with no WSF ETA
  // yet, Tokitae was projected to reach Mukilteo three hours later.
  const historyDate = '2026-06-19';
  const at = (h, m) => Date.UTC(2026, 5, 19, h, m);
  const sampledAtMs = at(16, 15);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ...[at(16, 0), at(17, 0)].map(ms => ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, ms)),
      ...[at(16, 30), at(17, 30)].map(ms => ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, ms)),
    ],
    vesselSamples: [
      ...[3, 5, 7, 9, 11, 13].map(m => ferryTestSample(at(16, m), 'Tokitae', 68, 0, { atDock: true })),
      ferryTestSample(at(16, 14), 'Tokitae', 68, 0.03, { atDock: false, arrivingTerminalId: 14 }),
      ferryTestSample(sampledAtMs, 'Tokitae', 68, 0.06, { atDock: false, arrivingTerminalId: 14 }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  const tokitae = Object.values(d.vesselStatuses).find(v => v.vesselName === 'Tokitae');
  assert.equal(tokitae.status, 'underway-to-mukilteo');
  assert.ok(tokitae.etaMs > sampledAtMs && tokitae.etaMs <= sampledAtMs + 30 * 60 * 1000,
    'ETA is within 1.5 normal crossings');
  assert.equal(d.resolvedSailings[`14:${at(16, 30)}`].vesselName, 'Tokitae');
});

test('ferry/departures endpoint — a boat on final approach is not dropped when progress saturates', async () => {
  // Real case, 2026-12-23 13:29 PST: progress reads 100% a few hundred meters
  // short of the Mukilteo dock while WSF still reports the crossing underway.
  const historyDate = '2026-06-20';
  const at = (h, m) => Date.UTC(2026, 5, 20, h, m);
  const sampledAtMs = at(16, 30);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  const approach = { atDock: false, arrivingTerminalId: 14, departingTerminalId: 5, leftDockMs: at(16, 12), etaMs: at(16, 31) };
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ...[at(16, 0), at(17, 0)].map(ms => ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, ms)),
      ...[at(16, 30), at(17, 30)].map(ms => ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, ms)),
    ],
    vesselSamples: [
      ferryTestSample(at(16, 10), 'Tokitae', 68, 0, { atDock: true }),
      ferryTestSample(at(16, 20), 'Tokitae', 68, 0.5, approach),
      ...[28, 29, 30].map(m => ferryTestSample(at(16, m), 'Tokitae', 68, 1, approach)),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  const tokitae = Object.values(d.vesselStatuses).find(v => v.vesselName === 'Tokitae');
  assert.equal(tokitae?.status, 'underway-to-mukilteo');
  assert.equal(tokitae.etaMs, at(16, 31), 'keeps the WSF ETA');
  assert.equal(d.resolvedSailings[`14:${at(16, 30)}`].vesselName, 'Tokitae');
});

test('ferry/departures endpoint — GPS reversal is surfaced as returning without a departure', async () => {
  const historyDate = '2026-06-29';
  const sampledAtMs = Date.UTC(2026, 5, 29, 16, 0);
  const c1550 = Date.UTC(2026, 5, 29, 15, 50);
  const m1605 = Date.UTC(2026, 5, 29, 16, 5);
  const historyDir = join(dataDir, 'ferry-history');
  await mkdir(historyDir, { recursive: true });
  await writeFerryHistoryFixture(historyDir, historyDate, {
    date: historyDate,
    generatedAt: new Date(sampledAtMs).toISOString(),
    sampledAtMs,
    trips: [
      ferryTestTrip(historyDate, 'clinton-to-mukilteo', 5, 14, c1550),
      ferryTestTrip(historyDate, 'mukilteo-to-clinton', 14, 5, m1605),
    ],
    vesselSamples: [
      ferryTestSample(Date.UTC(2026, 5, 29, 15, 50), 'Tokitae', 68, 0.2, { arrivingTerminalId: 14 }),
      ferryTestSample(Date.UTC(2026, 5, 29, 15, 55), 'Tokitae', 68, 0.35, { arrivingTerminalId: 14 }),
      ferryTestSample(sampledAtMs, 'Tokitae', 68, 0.28, { arrivingTerminalId: 14 }),
    ],
    currentVessels: [],
  });

  const d = await getJson(`/api/ferry/departures?date=${historyDate}`);
  const status = Object.values(d.vesselStatuses).find(v => v.vesselName === 'Tokitae');
  assert.equal(status.status, 'returning', 'reversed GPS motion is surfaced as returning');
  assert.equal(status.reason, 'gps-motion-reversal', 'the returning status explains the reversal');
  assert.equal(d.departures[`5:${c1550}`], undefined, 'a mid-course reversal is not marked as a completed departure');
  assert.equal(d.resolvedSailings[`5:${c1550}`].status, 'returning', 'the affected schedule chip is marked returning');
  assert.equal(d.resolvedSailings[`5:${c1550}`].vesselName, 'Tokitae', 'the returning chip keeps the vessel label');
  assert.equal(Object.keys(d.predictedDepartures).length, 0, 'returning vessels are not used for departure forecasts');
});

test('messages endpoint — Google-authorized admins can add and delete crawl messages', async () => {
  const unauthenticated = await sendJson('/api/messages', 'POST', {
    text: 'Private party at 7',
  });
  assert.equal(unauthenticated.res.status, 401, 'rejects requests without Google credential');

  const unauthorized = await sendJson('/api/messages', 'POST', {
    text: 'Private party at 7',
  }, 'unauthorized-admin-token');
  assert.equal(unauthorized.res.status, 403, 'rejects signed-in users outside admin allowlist');

  const created = await sendJson('/api/messages', 'POST', {
    text: '<b>Bring firewood</b>',
    startDate: '2000-01-01',
    endDate: '2999-12-31',
    color: 'oklch(80% 0.14 85)',
  }, 'valid-admin-token');
  assert.equal(created.res.status, 201, 'creates message for authorized admin');
  assert.equal(created.data.message.text, 'Bring firewood', 'stores plain text only');
  assert.equal(created.data.message.startDate, '2000-01-01', 'stores start date');
  assert.equal(created.data.message.endDate, '2999-12-31', 'stores end date');
  assert.equal(created.data.message.color, 'oklch(80% 0.14 85)', 'stores safe CSS color text');
  assert.deepEqual(created.data.message.routeKeys, ['whidbey', 'bainbridge'], 'defaults crawl messages to both ferry feeds');
  assert.ok(created.data.message.id, 'created message has id');

  const future = await sendJson('/api/messages', 'POST', {
    text: 'Future crawl message',
    startDate: '2999-01-01',
  }, 'valid-admin-token');
  assert.equal(future.res.status, 201, 'creates future-dated message');

  const expired = await sendJson('/api/messages', 'POST', {
    text: 'Expired crawl message',
    endDate: '2000-01-01',
  }, 'valid-admin-token');
  assert.equal(expired.res.status, 201, 'creates expired message');

  const today = pacificDate();
  const todayOnly = await sendJson('/api/messages', 'POST', {
    text: 'Today-only crawl message',
    startDate: today,
    endDate: today,
  }, 'valid-admin-token');
  assert.equal(todayOnly.res.status, 201, 'creates today-only message');

  const list = await getJson('/api/messages');
  assert.deepEqual(
    list.messages.map(m => m.text),
    ['Bring firewood', 'Today-only crawl message'],
    'includes messages through their full Pacific end date'
  );

  const bainbridgeOnly = await sendJson('/api/messages', 'POST', {
    text: 'Bainbridge-only crawl message',
    startDate: '2000-01-01',
    endDate: '2999-12-31',
    routeKeys: ['bainbridge'],
  }, 'valid-admin-token');
  assert.equal(bainbridgeOnly.res.status, 201, 'creates route-targeted crawl message');
  assert.deepEqual(bainbridgeOnly.data.message.routeKeys, ['bainbridge'], 'stores selected crawl feeds');

  const whidbeyMessages = await getJson('/api/messages?route=whidbey');
  assert.ok(!whidbeyMessages.messages.some(m => m.text === 'Bainbridge-only crawl message'),
    'Whidbey crawl excludes Bainbridge-only messages');
  const bainbridgeMessages = await getJson('/api/messages?route=bainbridge');
  assert.ok(bainbridgeMessages.messages.some(m => m.text === 'Bainbridge-only crawl message'),
    'Bainbridge crawl includes Bainbridge-only messages');
  const invalidRouteQuery = await fetch(`${BASE}/api/messages?route=bremerton`);
  assert.equal(invalidRouteQuery.status, 400, 'rejects unknown crawl message feed query');
  const invalidRouteBody = await sendJson('/api/messages', 'POST', {
    text: 'Bad target',
    routeKeys: ['bremerton'],
  }, 'valid-admin-token');
  assert.equal(invalidRouteBody.res.status, 400, 'rejects unknown crawl message feed on write');
  await sendJson(`/api/messages/${bainbridgeOnly.data.message.id}`, 'DELETE', {}, 'valid-admin-token');

  const includeInactive = await getJsonWithToken('/api/messages?includeInactive=1', 'valid-admin-token');
  assert.equal(includeInactive.res.status, 200, 'admin can include inactive messages');
  assert.deepEqual(
    includeInactive.data.messages.map(m => m.text),
    ['Bring firewood', 'Future crawl message', 'Expired crawl message', 'Today-only crawl message'],
    'admin includeInactive sees active, future, and expired crawl messages'
  );

  const publicIncludeInactive = await getJsonWithToken('/api/messages?includeInactive=1');
  assert.equal(publicIncludeInactive.res.status, 401, 'includeInactive requires admin auth');

  const invalidRange = await sendJson('/api/messages', 'POST', {
    text: 'Invalid range',
    startDate: '2026-07-01',
    endDate: '2026-06-01',
  }, 'valid-admin-token');
  assert.equal(invalidRange.res.status, 400, 'rejects start date after end date');

  const updated = await sendJson(`/api/messages/${created.data.message.id}`, 'PUT', {
    text: '<i>Bring firewood and kindling</i>',
    endDate: '2999-11-30',
    color: 'var(--danger); background:red',
    routeKeys: ['whidbey'],
  }, 'valid-admin-token');
  assert.equal(updated.res.status, 200, 'updates message for authorized admin');
  assert.equal(updated.data.message.text, 'Bring firewood and kindling', 'stores updated plain text only');
  assert.equal(updated.data.message.startDate, null, 'blank omitted start date clears start date');
  assert.equal(updated.data.message.endDate, '2999-11-30', 'updates end date');
  assert.equal(updated.data.message.color, '', 'drops unsafe CSS color text');
  assert.deepEqual(updated.data.message.routeKeys, ['whidbey'], 'updates selected crawl feeds');

  const deleted = await sendJson(`/api/messages/${created.data.message.id}`, 'DELETE', {}, 'valid-admin-token');
  assert.equal(deleted.res.status, 200, 'deletes message for authorized admin');
  assert.deepEqual(deleted.data.messages.map(m => m.text), ['Future crawl message', 'Expired crawl message', 'Today-only crawl message'], 'returns remaining messages');
  await sendJson(`/api/messages/${future.data.message.id}`, 'DELETE', {}, 'valid-admin-token');
  await sendJson(`/api/messages/${expired.data.message.id}`, 'DELETE', {}, 'valid-admin-token');
  await sendJson(`/api/messages/${todayOnly.data.message.id}`, 'DELETE', {}, 'valid-admin-token');
});

test('admin session endpoint — persists Google admin auth in a 30-day HttpOnly cookie', async () => {
  const unauthenticated = await sendJson('/api/admin/session', 'POST', {});
  assert.equal(unauthenticated.res.status, 401, 'rejects session creation without Google credential');

  const unauthorized = await sendJson('/api/admin/session', 'POST', {}, 'unauthorized-admin-token');
  assert.equal(unauthorized.res.status, 403, 'rejects non-admin Google credential');

  const created = await sendJson('/api/admin/session', 'POST', {}, 'valid-admin-token');
  assert.equal(created.res.status, 201, 'creates session for authorized admin');
  assert.equal(created.data.signedIn, true, 'session response is signed in');
  assert.equal(created.data.admin.email, 'mike@example.com', 'returns signed-in admin email');

  const setCookie = created.res.headers.get('set-cookie') || '';
  assert.match(setCookie, /whidbey_admin_session=/, 'sets admin session cookie');
  assert.match(setCookie, /HttpOnly/i, 'session cookie is HttpOnly');
  assert.match(setCookie, /SameSite=Lax/i, 'session cookie is SameSite=Lax');
  assert.match(setCookie, /Max-Age=2592000/i, 'session cookie lasts 30 days');

  const cookie = setCookie.split(';')[0];
  const restored = await fetch(`${BASE}/api/admin/session`, { headers: { Cookie: cookie } });
  assert.equal(restored.status, 200, 'restores session from cookie');
  const restoredData = await restored.json();
  assert.equal(restoredData.signedIn, true, 'restored session is signed in');
  assert.equal(restoredData.admin.email, 'mike@example.com', 'restored session includes admin email');

  const createdMessage = await sendJson('/api/messages', 'POST', {
    text: 'Cookie-backed message',
  }, '', cookie);
  assert.equal(createdMessage.res.status, 201, 'admin write works with session cookie and no bearer token');

  const deletedMessage = await sendJson(`/api/messages/${createdMessage.data.message.id}`, 'DELETE', {}, '', cookie);
  assert.equal(deletedMessage.res.status, 200, 'admin delete works with session cookie and no bearer token');

  const signedOut = await sendJson('/api/admin/session', 'DELETE', {}, '', cookie);
  assert.equal(signedOut.res.status, 200, 'sign out endpoint succeeds');
  assert.match(signedOut.res.headers.get('set-cookie') || '', /whidbey_admin_session=;/, 'sign out clears session cookie in the browser');
});

test('analytics endpoint — logs first-seen IPs and splits public/admin view files', async () => {
  const publicIp = '203.0.113.44';
  const publicRes = await fetch(`${BASE}/api/analytics/view`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': publicIp,
    },
    body: JSON.stringify({
      event: 'view_start',
      page: '/',
      sessionId: 'session-public',
      viewId: 'view-public',
      elapsedMs: 0,
      userAgent: 'node-test-public',
    }),
  });
  assert.equal(publicRes.status, 204, 'public analytics event is accepted');

  const created = await sendJson('/api/admin/session', 'POST', {}, 'valid-admin-token');
  const cookie = (created.res.headers.get('set-cookie') || '').split(';')[0];
  const adminRes = await fetch(`${BASE}/api/analytics/view`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': cookie,
      'X-Forwarded-For': '198.51.100.88',
    },
    body: JSON.stringify({
      event: 'view_heartbeat',
      page: '/admin',
      sessionId: 'session-admin',
      viewId: 'view-admin',
      elapsedMs: 60 * 60 * 1000,
      userAgent: 'node-test-admin',
    }),
  });
  assert.equal(adminRes.status, 204, 'admin analytics event is accepted');

  const [year, month, day] = pacificDate().split('-');
  const publicLog = await readFile(join(dataDir, 'analytics', 'public-views', year, month, `${year}-${month}-${day}.jsonl`), 'utf8');
  const adminLog = await readFile(join(dataDir, 'analytics', 'admin-views', year, month, `${year}-${month}-${day}.jsonl`), 'utf8');
  const ipLog = await readFile(join(dataDir, 'analytics', 'ips', year, month, `${year}-${month}-${day}.jsonl`), 'utf8');
  assert.match(publicLog, /"event":"view_start"/, 'writes public view start events');
  assert.match(publicLog, /"actor":"public"/, 'public view file marks public actor');
  assert.match(adminLog, /"event":"view_heartbeat"/, 'writes admin heartbeat events');
  assert.match(adminLog, /"adminEmail":"mike@example.com"/, 'admin view file includes admin email');
  assert.match(ipLog, /"event":"ip_seen"/, 'writes first-seen IP events');
  assert.match(ipLog, new RegExp(publicIp), 'IP log records forwarded client IP');
});

test('analytics recent endpoint — requires admin auth and returns newest events first', async () => {
  const blocked = await fetch(`${BASE}/api/analytics/recent`);
  assert.equal(blocked.status, 401, 'rejects anonymous analytics history reads');

  const activeViewId = 'view-active-current';
  await fetch(`${BASE}/api/analytics/view`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.45',
    },
    body: JSON.stringify({
      event: 'view_start',
      page: '/tracking-test',
      sessionId: 'session-recent',
      viewId: activeViewId,
      elapsedMs: 0,
      userAgent: 'node-test-recent',
    }),
  });
  await fetch(`${BASE}/api/analytics/view`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.46',
    },
    body: JSON.stringify({
      event: 'view_start',
      page: '/tracking-ended',
      sessionId: 'session-ended',
      viewId: 'view-ended-current',
      elapsedMs: 0,
      userAgent: 'node-test-ended',
    }),
  });
  await fetch(`${BASE}/api/analytics/view`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.46',
    },
    body: JSON.stringify({
      event: 'view_end',
      page: '/tracking-ended',
      sessionId: 'session-ended',
      viewId: 'view-ended-current',
      elapsedMs: 2000,
      userAgent: 'node-test-ended',
    }),
  });

  const allowed = await fetch(`${BASE}/api/analytics/recent?limit=20`, {
    headers: { Authorization: 'Bearer valid-admin-token' },
  });
  assert.equal(allowed.status, 200, 'allows admin analytics history reads');
  const data = await allowed.json();
  assert.ok(Array.isArray(data.events), 'returns analytics events array');
  assert.ok(data.events.length > 0, 'returns recent analytics events');
  assert.ok(data.events.some(event => event.page === '/tracking-test'), 'includes newly logged view');
  const times = data.events.map(event => Date.parse(event.recordedAt));
  assert.deepEqual(times, [...times].sort((a, b) => b - a), 'events are sorted newest first');
  assert.ok(data.currentConnections.count >= 1, 'returns active connection count');
  assert.equal(data.currentConnections.listed, true, 'enumerates small active connection sets');
  assert.ok(data.currentConnections.connections.some(connection => connection.viewId === activeViewId && connection.ip === '203.0.113.45'),
    'lists active connection IPs');
  assert.ok(!data.currentConnections.connections.some(connection => connection.viewId === 'view-ended-current'),
    'does not list ended connections as current');
});

test('html responses — inject dashboard analytics heartbeat script', async () => {
  for (const path of ['/', '/admin', '/ferry-history', '/bainbridge', '/bainbridge/ferry-history']) {
    const res = await fetch(`${BASE}${path}`);
    assert.equal(res.status, 200, `${path} returns HTML`);
    const html = await res.text();
    assert.match(html, /\/api\/analytics\/view/, `${path} includes analytics endpoint`);
    assert.match(html, /view_heartbeat/, `${path} includes hourly heartbeat event`);
  }
});

test('HTML pages load the shared Umami analytics tag once and no Google Analytics', async () => {
  for (const path of ['/', '/index.html', '/ferry-history', '/ferry-history.html',
    '/estimate', '/estimate.html', '/bainbridge', '/bainbridge/ferry-history', '/bainbridge/estimate',
    '/admin', '/admin.html']) {
    const res = await fetch(`${BASE}${path}`);
    assert.equal(res.status, 200, path);
    const html = await res.text();
    const tags = html.match(/<script defer src="https:\/\/mckoss\.com\/js\/mk\.js"><\/script>/g) || [];
    assert.equal(tags.length, 1, `${path} loads mk.js once`);
    assert.doesNotMatch(html, /googletagmanager\.com|gtag\(/, `${path} has no Google Analytics`);
  }
});

test('alert-contexts endpoint — Google-authorized admins can manage ferry alert parentheticals', async () => {
  const defaults = await getJson('/api/alert-contexts');
  assert.ok(Array.isArray(defaults.contexts), 'lists alert contexts');
  assert.ok(defaults.contexts.some(context => context.query === 'Low Tide loading restrictions'), 'includes default low tide context');
  assert.ok(defaults.contexts.some(context => context.additionalInfo === 'soil testing; operations continue'), 'includes default construction context');

  const unauthenticated = await sendJson('/api/alert-contexts', 'POST', {
    query: 'Test ferry alert',
    additionalInfo: 'test parenthetical',
  });
  assert.equal(unauthenticated.res.status, 401, 'rejects context writes without Google credential');

  const unauthorized = await sendJson('/api/alert-contexts', 'POST', {
    query: 'Test ferry alert',
    additionalInfo: 'test parenthetical',
  }, 'unauthorized-admin-token');
  assert.equal(unauthorized.res.status, 403, 'rejects context writes from non-admin users');

  const created = await sendJson('/api/alert-contexts', 'POST', {
    query: '<b>Test ferry alert</b>',
    additionalInfo: '<i>test parenthetical</i>',
    color: 'oklch(80% 0.14 85)',
  }, 'valid-admin-token');
  assert.equal(created.res.status, 201, 'creates alert context for authorized admin');
  assert.equal(created.data.context.query, 'Test ferry alert', 'stores plain query only');
  assert.equal(created.data.context.additionalInfo, 'test parenthetical', 'stores plain parenthetical only');
  assert.equal(created.data.context.color, 'oklch(80% 0.14 85)', 'stores safe CSS color text');

  const updated = await sendJson(`/api/alert-contexts/${created.data.context.id}`, 'PUT', {
    query: 'Updated ferry alert',
    additionalInfo: 'updated parenthetical',
    color: 'var(--danger); background:red',
  }, 'valid-admin-token');
  assert.equal(updated.res.status, 200, 'updates alert context for authorized admin');
  assert.equal(updated.data.context.query, 'Updated ferry alert', 'updates query');
  assert.equal(updated.data.context.additionalInfo, 'updated parenthetical', 'updates parenthetical');
  assert.equal(updated.data.context.color, '', 'drops unsafe CSS color text');

  const duplicate = await sendJson(`/api/alert-contexts/${created.data.context.id}`, 'PUT', {
    query: 'low tide loading restrictions',
    additionalInfo: 'duplicate query',
    color: 'orange',
  }, 'valid-admin-token');
  assert.equal(duplicate.res.status, 409, 'rejects duplicate alert queries case-insensitively');

  const deleted = await sendJson(`/api/alert-contexts/${created.data.context.id}`, 'DELETE', {}, 'valid-admin-token');
  assert.equal(deleted.res.status, 200, 'deletes alert context for authorized admin');
  assert.ok(!deleted.data.contexts.some(context => context.id === created.data.context.id), 'deleted context is removed');
});

test('cache-status endpoint — returns cache metadata', async () => {
  const d = await getJson('/api/cache-status');
  // After above tests ran, we should have weather and tides cached
  assert.ok(typeof d === 'object', 'returns an object');
  // At minimum weather should be cached
  assert.ok('weather' in d, 'weather key in cache status');
  assert.ok(d.weather.cachedAt, 'weather has cachedAt');
  assert.ok(d.weather.expiresAt, 'weather has expiresAt');
  assert.ok(d.weather.expired === false, 'weather is not expired');
});

test('static HTML — index.html contains required elements', async () => {
  const res = await fetch(`${BASE}/`);
  assert.ok(res.ok, 'index.html responds OK');
  const html = await res.text();

  assert.ok(html.includes('id="clock"'), 'has #clock element');
  assert.ok(html.includes('id="weather"'), 'has #weather element');
  assert.ok(html.includes('id="tides"'), 'has #tides element');
  assert.ok(html.includes('id="ferry"'), 'has #ferry container');
  // Two-panel layout
  assert.ok(html.includes('id="ferry-clinton"'), 'has #ferry-clinton panel');
  assert.ok(html.includes('id="ferry-mukilteo"'), 'has #ferry-mukilteo panel');
  assert.ok(html.includes('(space API N/A)'), 'has ferry space warning text');
  assert.ok(html.includes('ferry-alert'), 'has ferry route alert styling');
  assert.match(html, /<a class="text-link" id="history-link" href="\/ferry-history">History<\/a>/, 'links to ferry history from the dashboard header');
  assert.match(html, /#ferry-alert-ticker\s*\{[\s\S]*?min-width:\s*0;/, 'ticker grid item cannot widen the dashboard');
  assert.match(html, /\/api\/messages\?route=\$\{encodeURIComponent\(FERRY_ROUTE\.key\)\}/,
    'dashboard fetches crawl messages for the active ferry route');
  assert.match(html, /noaaErrorCrawlMessage/,
    'dashboard can add NOAA source errors to the crawl');
  assert.match(html, /NOAA error: \$\{text\}/,
    'NOAA source errors render with a plain crawl prefix');
  assert.match(html, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s*minmax\(0,\s*1fr\)/, 'main grid columns can shrink to viewport');
  assert.match(html, /return d\._stale \? \{ retrySoon: true, retryMs: 30 \* 1000 \} : null;/,
    'stale weather responses ask the scheduler to retry soon');
  assert.match(html, /result\?\.retrySoon \? \(result\.retryMs \|\| RETRY_MS\) : normalMs/,
    'scheduler supports successful loads that still need a quick retry');
  assert.ok(html.includes('Whidbey'), 'mentions Whidbey');
});

test('static HTML — data warnings stay quiet until problems are actionable', async () => {
  const html = await readFile(join(__dirname, '../public/index.html'), 'utf8');

  assert.match(html, /const PERSISTENT_STALE_MINUTES = \{[\s\S]*?'weather': 180,[\s\S]*?'ferry-clinton': 10,[\s\S]*?'ferry-mukilteo': 10,/,
    'weather and ferry badges use persistent-warning thresholds');
  assert.match(html, /const TIDE_SPARKLINE_HOURS = 72;/,
    'tide sparkline keeps the historical 72-hour graph window');
  assert.match(html, /const TIDE_GRAPH_WARNING_LEAD_HOURS = 1;/,
    'tides use a stronger warning when near-term tide data is about to run out');
  assert.match(html, /if \(coverageH < TIDE_GRAPH_WARNING_LEAD_HOURS\) \{/,
    'tides warn when tide data ends within an hour');
  assert.match(html, /const graphEndMs = new Date\(firstPt\.t\)\.getTime\(\) \+ TIDE_SPARKLINE_HOURS \* 3600000;/,
    'tides compare coverage against the fixed graph window end');
  assert.match(html, /if \(lastMs < graphEndMs - 30 \* 60 \* 1000\) \{/,
    'tides show an amber warning when the fixed graph window is incomplete');
  assert.match(html, /Tide data ends in \$\{endText\}/,
    'tide end warning uses relative time instead of an ambiguous clock time');
  assert.doesNotMatch(html, /visibleTideHourlyPredictions/,
    'sparkline is not truncated to only the currently remaining forecast');
  assert.match(html, /right edge stays blank[\s\S]*instead of stretching the remaining tide curve across the full graph/,
    'sparkline documents invariant x-axis behavior');
  assert.doesNotMatch(html, /missingRegion/,
    'sparkline leaves missing right-edge tide data blank');
  assert.doesNotMatch(html, /fill="#2f2818"/,
    'sparkline does not paint a colored missing-data block');
  for (const noisyText of ['NOAA CACHE', 'CACHE ${Math.floor(coverageH)}H', '✓ live']) {
    assert.ok(!html.includes(noisyText), `dashboard does not show noisy badge text: ${noisyText}`);
  }

  const server = await readFile(join(__dirname, '../server.js'), 'utf8');
  assert.match(server, /_sourceError:\s*e\.message/,
    'stale tide responses carry upstream NOAA error text for the crawl');
});

test('bainbridge pages — serve the shared dashboard with Bainbridge route config', async () => {
  const dashboardRes = await fetch(`${BASE}/bainbridge`);
  assert.ok(dashboardRes.ok, 'Bainbridge dashboard responds OK');
  assert.match(dashboardRes.headers.get('cache-control') || '', /no-cache/, 'Bainbridge dashboard HTML is revalidated');
  const dashboardHtml = await dashboardRes.text();
  assert.match(dashboardHtml, /window\.__FERRY_ROUTE__=/, 'Bainbridge dashboard injects route config');
  assert.match(dashboardHtml, /"key":"bainbridge"/, 'Bainbridge dashboard route key is injected');
  assert.match(dashboardHtml, /"apiPrefix":"\/api\/bainbridge\/ferry"/, 'Bainbridge dashboard uses Bainbridge ferry API');
  assert.match(dashboardHtml, /"historyPath":"\/bainbridge\/ferry-history"/, 'Bainbridge dashboard links to Bainbridge history');
  assert.match(dashboardHtml, /"weatherPath":"\/api\/bainbridge\/ferry\/weather"/, 'Bainbridge dashboard uses Bainbridge weather API');
  assert.match(dashboardHtml, /"tidesPath":"\/api\/bainbridge\/ferry\/tides"/, 'Bainbridge dashboard uses Bainbridge tide API');
  assert.match(dashboardHtml, /"weatherLabel":"Bainbridge Island, WA"/, 'Bainbridge dashboard labels local weather');
  assert.match(dashboardHtml, /"tideLabel":"Seattle"/, 'Bainbridge dashboard labels the Seattle tide station');
  assert.match(dashboardHtml, /"name":"Seattle"/, 'Bainbridge dashboard includes Seattle terminal');
  assert.match(dashboardHtml, /"name":"Bainbridge Island"/, 'Bainbridge dashboard includes Bainbridge terminal');
  assert.doesNotMatch(dashboardHtml, /47\.561847/, 'Bainbridge dashboard no longer carries Bremerton coordinates for Seattle');

  const historyRes = await fetch(`${BASE}/bainbridge/ferry-history`);
  assert.ok(historyRes.ok, 'Bainbridge history page responds OK');
  const historyHtml = await historyRes.text();
  assert.match(historyHtml, /window\.__FERRY_ROUTE__=/, 'Bainbridge history injects route config');
  assert.match(historyHtml, /"historyTitle":"Bainbridge Ferry History"/, 'Bainbridge history title is injected');
  assert.match(historyHtml, /"dashboardPath":"\/bainbridge"/, 'Bainbridge history links back to Bainbridge dashboard');
});

test('admin page — serves Google-authenticated admin surface', async () => {
  const res = await fetch(`${BASE}/admin`);
  assert.ok(res.ok, 'admin page responds OK');
  const html = await res.text();

  assert.match(html, /Whidbey Dashboard Admin/, 'page is named admin');
  assert.match(html, /accounts\.google\.com\/gsi\/client/, 'loads Google Identity Services');
  assert.doesNotMatch(html, /id="from"/, 'does not expose old email/password-style field');
  assert.match(html, /id="app-version"/, 'shows app version in the admin header');
  assert.match(html, /id="tracking-link"[^>]+href="\/admin\/tracking"/, 'links to the tracking page from the admin header');
  assert.match(html, /trackingLink\.classList\.remove\('hidden'\)/, 'shows tracking link only after sign-in');
  assert.match(html, /<h2><button id="sign-in"[^>]*>Sign In<\/button><\/h2>/, 'uses the sign-in title as the compact sign-in control');
  assert.doesNotMatch(html, /renderButton/, 'does not render Google branded sign-in button');
  assert.match(html, /<textarea[^>]+id="text"/, 'has message text field');
  assert.match(html, /id="message-start-date"[^>]+type="date"/, 'has message start date field');
  assert.match(html, /id="message-end-date"[^>]+type="date"/, 'has message end date field');
  assert.match(html, /Start date \(Pacific\)/, 'labels message start date as Pacific');
  assert.match(html, /End date \(Pacific\)/, 'labels message end date as Pacific');
  assert.match(html, /id="message-color"/, 'has message color field');
  assert.match(html, /name="routeKeys"[^>]+value="whidbey"/, 'has Whidbey crawl feed targeting');
  assert.match(html, /name="routeKeys"[^>]+value="bainbridge"/, 'has Bainbridge crawl feed targeting');
  assert.match(html, /selectedMessageRouteKeys/, 'submits selected crawl message feeds');
  assert.match(html, /messageRoutesText/, 'shows selected crawl message feeds in the admin list');
  assert.match(html, /includeInactive=1/, 'admin message list can include inactive scheduled messages');
  assert.match(html, /Ferry Alert Parentheticals/, 'has ferry alert parenthetical editor');
  assert.match(html, /id="alert-query"/, 'has alert query field');
  assert.match(html, /id="alert-info"/, 'has alert parenthetical field');
  assert.match(html, /id="alert-color"/, 'has alert color field');
  assert.match(html, /message-edit edit-form hidden/, 'message rows have hidden edit forms');
  assert.match(html, /context-edit edit-form hidden/, 'alert context rows have hidden edit forms');
  assert.match(html, /Delete/, 'has delete controls');
  assert.match(html, /Edit/, 'has edit controls');
  assert.match(html, /\/api\/messages/, 'uses user message API');
  assert.match(html, /routeKeys/, 'persists crawl message feed targeting through the admin API');
  assert.match(html, /\/api\/alert-contexts/, 'uses alert context API');
  assert.match(html, /\/api\/admin\/session/, 'uses cookie-backed admin session API');
  assert.match(html, /credentials:\s*'same-origin'/, 'sends same-origin session cookies with admin requests');
  assert.match(html, /h1,\s*h2\s*\{[\s\S]*?color:\s*var\(--accent\);/, 'admin headings use dashboard heading blue');

  const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'found admin script block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'admin inline JS should parse without syntax errors');

  const old = await fetch(`${BASE}/message`);
  assert.equal(old.status, 404, 'old /message link is intentionally gone');
});

test('tracking page — requires admin session and renders recent analytics UI', async () => {
  const anonymous = await fetch(`${BASE}/admin/tracking`, { redirect: 'manual' });
  assert.equal(anonymous.status, 302, 'redirects anonymous users back to admin sign-in');
  assert.equal(anonymous.headers.get('location'), '/admin', 'anonymous redirect target is admin page');

  const created = await sendJson('/api/admin/session', 'POST', {}, 'valid-admin-token');
  const cookie = (created.res.headers.get('set-cookie') || '').split(';')[0];
  const res = await fetch(`${BASE}/admin/tracking`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200, 'serves tracking page to signed-in admin');
  const html = await res.text();
  assert.match(html, /Whidbey Dashboard Tracking/, 'page is named tracking');
  assert.match(html, /\/api\/analytics\/recent\?limit=/, 'loads recent analytics events');
  assert.match(html, /Current connections:/, 'renders current connection summary');
  assert.match(html, /connection-chip/, 'can enumerate current connection IPs when fewer than 10');
  assert.match(html, /view_heartbeat/, 'has event rendering for hourly heartbeats');
  assert.match(html, /credentials:\s*'same-origin'/, 'sends admin session cookie with tracking requests');
  assert.equal((html.match(/mckoss\.com\/js\/mk\.js/g) || []).length, 1, 'loads the Umami tag once');

  const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'found tracking script block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'tracking inline JS should parse without syntax errors');
});

test('ferry history page — serves dated table and time-distance diagram UI', async () => {
  const res = await fetch(`${BASE}/ferry-history?date=2026-06-08`);
  assert.ok(res.ok, 'ferry history page responds OK');
  const html = await res.text();

  assert.match(html, /Ferry History/, 'page is named ferry history');
  assert.match(html, /class="page-logo"/, 'shows a compact ferry logo in the history page title');
  assert.match(html, /aria-label="Washington state ferry in profile"/, 'ferry logo has an accessible description');
  assert.match(html, /id="version"/, 'shows app version in the header');
  assert.match(html, /id="clock"/, 'shows the shared dashboard clock in the header');
  assert.match(html, /id="date-display"/, 'shows the shared dashboard date in the header');
  assert.match(html, /\/api\/config/, 'loads app version from config API');
  assert.match(html, /setInterval\(refreshHistory,\s*historyRefreshMs\)/, 'refreshes history data without reloading the page');
  assert.match(html, /cache:\s*'no-store'/, 'history refresh bypasses browser cache');
  assert.match(html, /id="prev-date"/, 'has previous date control');
  assert.match(html, /id="next-date"/, 'has next date control');
  assert.match(html, /id="date-input"[^>]+type="date"/, 'has date picker');
  assert.match(html, /<div class="title-row">[\s\S]*?<a class="text-link" id="main-link" href="\/">Dashboard<\/a>[\s\S]*?<\/div>/, 'dashboard navigation is tucked under the history title');
  assert.match(html, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s*auto\s*minmax\(0,\s*1fr\)/, 'header centers date controls between title and clock');
  assert.match(html, /\.nav\s*\{[\s\S]*?justify-content:\s*center;/, 'date controls are centered in the header');
  assert.match(html, /<p class="summary" id="summary"><\/p>/, 'summary renders as a compact paragraph');
  assert.doesNotMatch(html, /function metric/, 'summary no longer renders large metric chips');
  assert.doesNotMatch(html, /metric\('Date'/, 'summary does not duplicate the selected date');
  assert.doesNotMatch(html, /id="gps-track-toggle"/, 'GPS track is the only chart mode now');
  assert.match(html, /\$\{FERRY_ROUTE\.apiPrefix\}\/history\?date=/, 'loads history API by URL date from the active route');
  assert.match(html, /<h2>Vehicle Loads<\/h2>/, 'adds vehicle-load charts below the GPS tracks');
  assert.match(html, /id="load-charts"/, 'renders vehicle-load charts into their own container');
  assert.match(html, /\.load-charts\s*\{[\s\S]*?grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/, 'shows the two terminal load charts side by side on wider screens');
  assert.match(html, /@media \(max-width:\s*760px\)[\s\S]*?\.load-charts\s*\{[\s\S]*?grid-template-columns:\s*1fr/, 'stacks load charts on mobile');
  assert.match(html, /function renderVehicleLoadCharts/, 'renders vehicle load charts from observed table trips');
  assert.match(html, /vehicleLoadChart\(terminal,\s*chartTrips,\s*vessels,\s*bounds,\s*day\.date\)/, 'renders one vehicle chart per departure terminal');
  assert.match(html, /const chartTrips = trips\.filter\(trip => actualDepartureMs\(trip\) && carLoad\(trip\)\)/, 'only charts recorded departures with vehicle-load data');
  assert.match(html, /const bounds = timeBounds\(day\)/, 'uses the whole history operational day as the chart extent');
  assert.match(html, /vehicleLoadSvg\(terminal, rows, vessels, bounds, maxCapacity, dayDate\)/, 'labels load chart day boundaries using the history date');
  assert.match(html, /function loadChartTimeTicks/, 'draws explicit time ticks on vehicle-load charts');
  assert.match(html, /label: '6 AM'[\s\S]*label: 'Noon'[\s\S]*label: '6 PM'[\s\S]*label: 'Midnight'/, 'labels load chart x-axis at 6 AM, noon, 6 PM, and midnight');
  assert.match(html, /class="load-time-tick"/, 'renders load chart time tick marks');
  assert.match(html, /zonedDateTimeMs\(addDays\(dateText, 1\), 0, 0\)/, 'places midnight tick at the end-of-day boundary');
  assert.match(html, /colorFor\(trip\.vesselName, vessels\)/, 'uses the same vessel colors as the GPS track legend');
  assert.match(html, /id="trip-tables"/, 'renders trip tables into a grouped container');
  assert.match(html, /function terminalTable/, 'renders separate history tables by departure terminal');
  assert.match(html, /const TERMINAL_ORDER = \[SECONDARY_TERMINAL\.name, PRIMARY_TERMINAL\.name\]/, 'renders secondary departures then primary departures');
  assert.match(html, /<span>\$\{escapeHtml\(terminal\)\}<\/span>/, 'labels each terminal table with just the terminal name');
  assert.match(html, /fromTerminalName === terminal/, 'groups rows by departure terminal');
  assert.doesNotMatch(html, /vesselTable|vessel-heading/, 'does not group the lower history table by vessel');
  assert.doesNotMatch(html, /<th aria-label="Direction"><\/th>/, 'terminal tables do not need a direction arrow column');
  assert.doesNotMatch(html, /function directionGlyph/, 'does not keep direction glyph code for single-direction terminal tables');
  assert.doesNotMatch(html, /class="direction"/, 'does not render direction cells inside terminal tables');
  assert.match(html, /<th>Vessel<\/th>/, 'keeps vessel as a row column inside each terminal table');
  assert.match(html, /<th>Sched<\/th>/, 'has scheduled departure column');
  assert.match(html, /<th>Actual<\/th>/, 'has actual departure column');
  assert.match(html, /<th>Travel<\/th>/, 'has travel duration column');
  assert.match(html, /<th>Docked<\/th>/, 'has dock duration column');
  assert.match(html, /<th>Cars<\/th>/, 'has vehicle load column');
  assert.match(html, /function formatCarLoad/, 'formats filled vehicle spaces from WSF space data');
  assert.match(html, /max - open/, 'computes cars carried from max spaces minus open drive-up spaces');
  assert.match(html, /const departureSpace = usableVehicleSpace\(scheduledTrip\?\.departureSpace\)/, 'ignores empty frozen departure-space objects');
  assert.match(html, /space: departureSpace \|\| scheduleSpace \|\| null/, 'uses frozen departure-space before falling back to matched schedule space');
  assert.match(html, /usableVehicleSpace\(trip\?\.departureSpace\) \|\| usableVehicleSpace\(trip\?\.space\)/, 'formats vehicle load from usable frozen departure-space when present');
  assert.match(html, /actual-sailing/, 'uses row background color for actual sailings');
  assert.doesNotMatch(html, /scheduled-sailing/, 'does not render schedule-only rows in the lower tables');
  assert.doesNotMatch(html, /missed-sailing/, 'does not render missed schedule slots as lower-table rows');
  assert.doesNotMatch(html, /<span class="missed">Missed<\/span>/, 'does not put missed schedule labels in the GPS-observed table');
  assert.match(html, /function actualDepartureMs/, 'isolates confirmed actual departure timestamps');
  assert.match(html, /function actualArrivalMs/, 'isolates observed actual arrival timestamps');
  assert.match(html, /gps-observed-terminal/, 'uses GPS-observed arrivals to fill actual travel and dock durations');
  assert.match(html, /function tableTripFromGpsDeparture/, 'builds lower table rows from GPS-observed crossings');
  assert.match(html, /if \(pendingDeparture\) departures\.push\(pendingDeparture\)/, 'shows in-progress GPS-observed departures before the crossing completes');
  assert.match(html, /observedTrips/, 'uses GPS-observed trips as the lower-table row source');
  assert.match(html, /tableTripRows\(gpsScheduleStats, departureData\?\.resolvedSailings, departureData\?\.compiledHistoryTrips\)/, 'passes server-compiled history rows into the GPS-observed lower-table row builder');
  assert.match(html, /function applyResolvedDepartureTruth/, 'shares resolved sailing departure timestamps with the history table');
  assert.match(html, /terminalTable\(terminal, tableTrips, tableTrips\)/, 'computes dock time from the GPS-observed table rows');
  assert.doesNotMatch(html, /matchedTrips/, 'does not build lower-table rows by overlaying GPS onto scheduled rows');
  assert.doesNotMatch(html, /unscheduledTrips/, 'does not distinguish GPS-only rows from the normal observed-row source');
  assert.match(html, /no confirmed departure/, 'explains blank travel durations for unconfirmed trips');
  assert.doesNotMatch(html, /tableTripRows\(trips/, 'does not build lower-table rows from scheduled API trips');
  assert.doesNotMatch(html, /actualDepartureMs:\s*trip\.scheduledDepartureMs/, 'does not fill actual departures from the schedule');
  assert.doesNotMatch(html, /departed \+ 20 \* 60 \* 1000/, 'does not fabricate table arrivals from default travel time');
  assert.doesNotMatch(html, /<th>Status<\/th>/, 'does not render a status column');
  assert.doesNotMatch(html, /function statusText/, 'does not render status chip text');
  assert.match(html, /function formatMinutes/, 'formats durations as fractional minutes');
  assert.match(html, /GPS Tracks/, 'labels the diagram as GPS tracks');
  assert.doesNotMatch(html, /Time Distance/, 'does not use the old time-distance label');
  assert.match(html, /style="aspect-ratio:\$\{width\} \/ \$\{height\}"/, 'uses the SVG viewBox ratio instead of fixed vertical whitespace');
  assert.match(html, /top:\s*48/, 'keeps graph top padding tight');
  assert.match(html, /bottom:\s*18/, 'keeps graph bottom padding tight');
  assert.doesNotMatch(html, /const DAY_START_HOUR = 2/, 'history page does not hardcode the operational-day boundary');
  assert.doesNotMatch(html, /ferryHistoryDayStartHour/, 'history page does not read the operational-day boundary from global config');
  assert.match(html, /day\?\.operationalDay\?\.startMs/, 'history page reads graph start from the history file');
  assert.match(html, /day\?\.operationalDay\?\.endMs/, 'history page reads graph end from the history file');
  assert.match(html, /const LEGACY_OPERATIONAL_DAY_START_HOUR = 2/, 'keeps a 2 AM fallback for older logs without operationalDay metadata');
  assert.match(html, /function legacyOperationalDayBounds/, 'has a named legacy fallback for missing day-span metadata');
  assert.match(html, /zonedDateTimeMs\(dateText, LEGACY_OPERATIONAL_DAY_START_HOUR, 0\)/, 'legacy fallback uses a 2 AM Pacific day boundary');
  assert.match(html, /formatGraphTimeMs/, 'formats graph times with operational-day labels');
  assert.match(html, /\$\{timeText\}\+1/, 'appends +1 to graph labels after midnight');
  assert.match(html, /terminalProgress/, 'can plot current vessel position from coordinates');
  assert.match(html, /scheduled-estimate/, 'renders missing GPS coverage as subdued schedule context lines');
  assert.match(html, /\.trip-line\.scheduled-estimate\s*\{[\s\S]*?stroke-width:\s*1\.8;/, 'schedule context trips are thinner than GPS tracks');
  assert.match(html, /\.trip-line\.scheduled-estimate\s*\{[\s\S]*?opacity:\s*0\.44;/, 'schedule context remains visible dashed context');
  assert.match(html, /rgba\(148, 163, 184, 0\.75\)/, 'renders schedule-only trips in neutral gray instead of vessel colors');
  assert.match(html, /scheduled trips/, 'labels trip count as scheduled trips');
  assert.match(html, /\$\{sampleCount\} GPS samples/, 'summarizes GPS data as a sample count');
  assert.doesNotMatch(html, /schedule gaps/, 'does not expose schedule fallback gaps in summary text');
  assert.match(html, /const TIMELINE_COLUMN_COUNT = 4/, 'splits the time-distance chart into four timeline columns');
  assert.match(html, /const TIMELINE_COLUMN_HOURS = 6/, 'uses 6-hour timeline columns');
  assert.match(html, /left:\s*54/, 'keeps the left time-label gutter compact');
  assert.match(html, /const GRID_TICK_EXTENT = 8/, 'limits grid lines to short ticks outside terminal axes');
  assert.match(html, /segment\.leftX - GRID_TICK_EXTENT/, 'starts grid lines near the left terminal axis');
  assert.match(html, /segment\.rightX \+ GRID_TICK_EXTENT/, 'ends grid lines near the right terminal axis');
  assert.match(html, /ceilToHalfHour\(segment\.startMs\)/, 'starts grid lines on the next half-hour boundary');
  assert.match(html, /ms \+= HALF_HOUR_MS/, 'draws grid lines every half hour, including hourly lines');
  assert.match(html, /hour-grid/, 'styles hourly grid lines more strongly than half-hour lines');
  assert.match(html, /ms \+= HOUR_MS\)[\s\S]*?formatGraphTimeMs\(ms, day\.date\)/, 'labels every hour with 24-hour operational-day labels');
  assert.match(html, /const HALF_HOUR_MS = 30 \* 60 \* 1000/, 'defines half-hour grid interval');
  assert.match(html, /schedule-departure-tick/, 'draws yellow scheduled departure ticks outside the terminal axes');
  assert.match(html, /scheduledDepartureTick\(trip, segment, height, pad\)/, 'renders scheduled departure ticks per split timeline segment');
  assert.match(html, /trip\.fromTerminalName === LEFT_TERMINAL\.name/, 'places displayed route terminals on opposite outside edges');
  assert.match(html, /Array\.from\(\{ length: TIMELINE_COLUMN_COUNT \}/, 'builds timeline columns from the configured count');
  assert.match(html, /index \* TIMELINE_COLUMN_HOURS \* HOUR_MS/, 'splits graph columns into fixed 6-hour periods');
  assert.match(html, /return \{ startMs, endMs \}/, 'uses the history file span as graph bounds');
  assert.match(html, /gpsObservedScheduleStats\(gpsTracks, trips\)/, 'summarizes GPS crossings that match scheduled trips');
  assert.match(html, /GPS-observed scheduled crossings/, 'labels track-derived crossings as schedule-matched');
  assert.match(html, /missed scheduled trips/, 'surfaces skipped scheduled departures separately from observed crossings');
  assert.doesNotMatch(html, /GPS_STARTUP_IGNORE_MS/, 'does not drop real early GPS crossings before the first published schedule row');
  assert.match(html, /const GPS_FIRST_DEPARTURE_GRACE_MS = 15 \* 60 \* 1000/, 'uses a first-departure grace before service alignment starts');
  assert.match(html, /function gpsObservedDepartures/, 'counts confirmed GPS departures instead of arrival-side crossings');
  assert.match(html, /allocateGpsDeparturesToSchedule/, 'allocates GPS departures forward through scheduled service');
  assert.match(html, /tripsByDirection/, 'keeps independent schedule sequences for each route direction');
  assert.match(html, /nextTripIndexByDirection/, 'matches each GPS departure to the next remaining schedule in its direction');
  assert.match(html, /departure\.ms >= directionTrips\[tripIndex \+ 1\]\.scheduledDepartureMs/, 'counts a skipped slot when service slips into the next scheduled departure time');
  assert.doesNotMatch(html, /missedTrips\.push/, 'does not pass overtaken scheduled departures into the lower table renderer');
  assert.doesNotMatch(html, /GPS_SCHEDULED_CROSSING_MATCH_MS/, 'does not use a brittle per-row timing window for delayed service');
  assert.match(html, /WSF LeftDock matches/, 'labels WSDOT matched dock timestamps precisely');
  assert.doesNotMatch(html, /actual departures/, 'does not describe LeftDock matches as actual departures');
  assert.match(html, /const GPS_TERMINAL_ZONE_PCT = 0\.12/, 'uses a stable terminal zone threshold for GPS crossing counts');
  assert.match(html, /const GPS_ARRIVAL_TERMINAL_ZONE_PCT = 0\.04/, 'uses a tighter GPS threshold before filling actual arrival and travel time');
  assert.match(html, /atDock: sample\.atDock \?\? null/, 'carries WSF dock state into client-side GPS track points');
  assert.match(html, /point\.atDock === false/, 'uses WSF dock departure state instead of waiting to leave the broad GPS terminal zone');
  assert.match(html, /arrivalTerminal === pendingDeparture\.toTerminal && point\.atDock !== false/, 'requires dock-side GPS confirmation before closing an in-progress crossing');
  assert.match(html, /function gpsTerminalZone/, 'classifies terminal zones for GPS crossing counts');
  assert.match(html, /clipStart = Math\.max\(departMs, segment\.startMs\)/, 'clips schedule fallback lines at the start of each half-day segment');
  assert.match(html, /clipEnd = Math\.min\(arriveMs, segment\.endMs\)/, 'clips schedule fallback lines at the end of each half-day segment');
  assert.match(html, /day\?\.vesselSamples/, 'uses raw persisted vessel GPS samples for observed route paths');
  assert.match(html, /compatibleGpsSamples\(day, rawSamples\)/, 'combines raw vessel samples with pre-migration legacy GPS backfill');
  assert.match(html, /ms < firstRawMs/, 'uses legacy observations only before the first raw sample on mixed-format days');
  assert.match(html, /addGpsSample\(byVessel, sample/, 'collects GPS vessel tracks independent of scheduled trips');
  assert.match(html, /function legacyGpsSamples/, 'can render older history files that predate vesselSamples');
  assert.match(html, /function renderGpsTrackLines/, 'renders GPS polylines from raw vessel samples');
  assert.match(html, /gps-track-line/, 'marks GPS tracks separately from schedule context lines');
  assert.match(html, /GPS_TRACK_GAP_MS/, 'breaks GPS tracks across large sampling gaps');
  assert.match(html, /function tripHasUsableGpsCoverage/, 'detects trips already covered by GPS tracks');
  assert.match(html, /GPS_ROUTE_COVERAGE_MIN/, 'requires meaningful terminal-to-terminal GPS progress before suppressing schedule fallback');
  assert.match(html, /!tripHasUsableGpsCoverage\(trip\)/, 'draws dashed schedule context only for trips without usable GPS coverage');
  assert.match(html, /function scheduleContextLine/, 'draws dashed schedule fallback for future or missed trips');
  assert.doesNotMatch(html, /function terminalXForId/, 'does not render live current-vessel dots in GPS track chart');
  assert.doesNotMatch(html, /departingTerminalId === 5 \|\| vessel\.arrivingTerminalId === 5/, 'does not place docked vessels by either endpoint');
  assert.doesNotMatch(html, /function currentVesselPoint/, 'does not impute current vessel positions into GPS track chart');

  const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'found ferry history script block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'ferry history inline JS should parse without syntax errors');
});

test('ferry history page — atDock false starts an observed departure before leaving terminal zone', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'ferry-history.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const element = {
    style: {},
    hidden: false,
    textContent: '',
    innerHTML: '',
    value: '',
    addEventListener: () => {},
  };
  const context = {
    console,
    Date,
    URL,
    URLSearchParams,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    document: {
      hidden: false,
      addEventListener: () => {},
      getElementById: () => element,
    },
    window: {
      location: {
        search: '',
        href: 'https://example.test/ferry-history',
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__historyTest = { gpsObservedDeparturesForTrack };`, context);

  const departMs = Date.UTC(2026, 5, 14, 22, 54, 26);
  const departures = context.__historyTest.gpsObservedDeparturesForTrack({
    key: '68:Tokitae',
    name: 'Tokitae',
    points: [
      { ms: Date.UTC(2026, 5, 14, 22, 53, 26), pct: 0.99, atDock: true },
      { ms: departMs, pct: 0.99, atDock: false },
      { ms: Date.UTC(2026, 5, 14, 22, 56, 27), pct: 0.95, atDock: false },
      { ms: Date.UTC(2026, 5, 14, 23, 10, 0), pct: 0.03, atDock: true },
    ],
  });

  assert.equal(departures.length, 1, 'detects the Mukilteo departure');
  assert.equal(departures[0].ms, departMs, 'uses the first atDock false sample as actual departure time');
  assert.equal(departures[0].direction, 'mukilteo-to-clinton');
  assert.equal(departures[0].fromTerminal, 'Mukilteo');
  assert.equal(departures[0].toTerminal, 'Clinton');
});

test('ferry history page — matched WSF actual departure can beat GPS departure sample', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'ferry-history.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const element = {
    style: {},
    hidden: false,
    textContent: '',
    innerHTML: '',
    value: '',
    addEventListener: () => {},
  };
  const context = {
    console,
    Date,
    URL,
    URLSearchParams,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    document: {
      hidden: false,
      addEventListener: () => {},
      getElementById: () => element,
    },
    window: {
      location: {
        search: '',
        href: 'https://example.test/ferry-history',
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__historyTest = { gpsObservedScheduleStats, tableTripRows };`, context);

  const scheduledMs = Date.UTC(2026, 5, 14, 22, 35);
  const wsfActualMs = Date.UTC(2026, 5, 14, 22, 53, 52);
  const gpsActualMs = Date.UTC(2026, 5, 14, 22, 54, 26);
  const stats = context.__historyTest.gpsObservedScheduleStats([{
    key: '68:Tokitae',
    name: 'Tokitae',
    points: [
      { ms: Date.UTC(2026, 5, 14, 22, 53, 26), pct: 0.99, atDock: true },
      { ms: gpsActualMs, pct: 0.99, atDock: false },
      { ms: Date.UTC(2026, 5, 14, 23, 10, 0), pct: 0.03, atDock: true },
    ],
  }], [{
    direction: 'mukilteo-to-clinton',
    fromTerminalName: 'Mukilteo',
    toTerminalName: 'Clinton',
    scheduledDepartureMs: scheduledMs,
    actualDepartureMs: wsfActualMs,
    vesselName: 'Tokitae',
  }]);
  const rows = context.__historyTest.tableTripRows(stats);

  assert.equal(rows.length, 1, 'builds one table row for the observed trip');
  assert.equal(rows[0].actualDepartureMs, wsfActualMs,
    'uses the earlier server-confirmed WSF actual departure over the later GPS sample');
});

test('ferry history page — lower table uses same resolved departure time as departure chips', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'ferry-history.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const element = { innerHTML: '', textContent: '', hidden: false, value: '', addEventListener: () => {} };
  const context = {
    console,
    Date,
    URL,
    URLSearchParams,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    document: {
      hidden: false,
      addEventListener: () => {},
      getElementById: () => element,
    },
    window: {
      location: {
        search: '',
        href: 'https://example.test/ferry-history',
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__historyTest = { gpsObservedScheduleStats, tableTripRows };`, context);

  const scheduledMs = Date.UTC(2026, 5, 14, 22, 35);
  const chipActualMs = Date.UTC(2026, 5, 14, 22, 53, 52);
  const gpsArtifactMs = Date.UTC(2026, 5, 14, 22, 57);
  const stats = context.__historyTest.gpsObservedScheduleStats([{
    key: '68:Tokitae',
    name: 'Tokitae',
    points: [
      { ms: Date.UTC(2026, 5, 14, 22, 53, 26), pct: 0.99, atDock: true },
      { ms: gpsArtifactMs, pct: 0.87, atDock: false },
      { ms: Date.UTC(2026, 5, 14, 23, 10, 0), pct: 0.03, atDock: true },
    ],
  }], [{
    direction: 'mukilteo-to-clinton',
    fromTerminalName: 'Mukilteo',
    toTerminalName: 'Clinton',
    scheduledDepartureMs: scheduledMs,
    actualDepartureMs: null,
    vesselName: 'Tokitae',
  }]);
  const rows = context.__historyTest.tableTripRows(stats, {
    [`14:${scheduledMs}`]: {
      isDeparted: true,
      effectiveDepartureMs: chipActualMs,
      timingSource: 'observed-departure',
      vesselName: 'Tokitae',
      vesselId: 68,
    },
  });

  assert.equal(rows.length, 1, 'builds one table row for the observed trip');
  assert.equal(rows[0].actualDepartureMs, chipActualMs,
    'uses the same resolved departure timestamp as the main departure chip');
});

test('config example — documents runtime and Google admin auth configuration', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const config = JSON.parse(readFileSync(jn(dir, '..', 'config.example.json'), 'utf8'));

  assert.equal(config.port, 3000, 'example has port');
  assert.ok(config.dataDir, 'example has dataDir');
  assert.ok(config.noaaStation, 'example has noaaStation');
  assert.equal(typeof config.lat, 'number', 'example has latitude');
  assert.equal(typeof config.lon, 'number', 'example has longitude');
  assert.ok(config.timezone, 'example has timezone');
  assert.ok(config.wsfApiKey, 'example has wsfApiKey placeholder');
  assert.equal(typeof config.wsfDepartingTerminal, 'number', 'example has departing terminal ID');
  assert.equal(typeof config.wsfArrivingTerminal, 'number', 'example has arriving terminal ID');
  assert.equal(typeof config.wsfRouteId, 'number', 'example has route ID');
  assert.equal(config.wsfApiMinIntervalMs, 60000, 'example documents WSF API minimum interval');
  assert.ok(config.wsfRawLogDir, 'example documents WSF raw JSONL log directory');
  assert.equal(config.ferryHistoryRetentionDays, undefined, 'example does not expose a ferry history cleanup setting');
  assert.equal(config.ferryHistorySampleMs, 60000, 'example documents ferry history sampling interval');
  assert.equal(config.ferryHistoryDayStartHour, 2, 'example documents ferry history operational-day boundary');
  assert.ok(config.googleClientId, 'example has googleClientId placeholder');
  assert.ok(config.sessionSecret, 'example has sessionSecret placeholder');
  assert.ok(Array.isArray(config.adminUsers), 'example has adminUsers array');
  assert.ok(config.adminUsers.length > 0, 'example includes at least one admin email placeholder');
});

test('server config — accepts canonical CONFIG_JSON for Railway-style deploys', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'whidbey-dashboard-config-json-test-'));
  const port = 3012;
  const proc = spawn('node', [join(__dirname, '../server.js')], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      CONFIG_JSON: JSON.stringify({
        port,
        dataDir: tempDir,
        googleClientId: 'config-json-client-id',
        adminUsers: ['mike@example.com'],
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    for (let i = 0; i < 30; i++) {
      try {
        const res = await fetch(`http://localhost:${port}/api/config`);
        if (res.ok) {
          const json = await res.json();
          assert.equal(json.googleClientId, 'config-json-client-id');
          assert.equal(json.gaMeasurementId, undefined);
          assert.equal(json.ferryHistorySampleMs, 60000);
          assert.equal(json.ferryHistoryDayStartHour, undefined);
          return;
        }
      } catch {}
      await sleep(300);
    }
    assert.fail('server did not start from CONFIG_JSON');
  } finally {
    proc.kill('SIGTERM');
    await sleep(500);
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('static HTML — inline JavaScript parses without errors', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'found a <script> block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'inline JS should parse without syntax errors');
});

test('static HTML — ferry alerts render as a single scrolling ticker with title and detail', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__alertTest = { renderFerryAlerts, noaaErrorCrawlMessage };`, context);

  const noaaCrawlMessage = context.__alertTest.noaaErrorCrawlMessage({
    _sourceError: 'No Predictions data was found. Please make sure the Datum input is valid.',
  });
  assert.equal(noaaCrawlMessage.id, 'noaa-tide-error', 'NOAA source error crawl has a stable id');
  assert.equal(noaaCrawlMessage.title, '', 'NOAA source error crawl has no separate title');
  assert.equal(noaaCrawlMessage.text, 'NOAA error: No Predictions data was found. Please make sure the Datum input is valid.',
    'NOAA source errors become a plain warning crawl message');
  assert.equal(noaaCrawlMessage.color, 'var(--warn)', 'NOAA source error crawl uses warning color');
  assert.equal(noaaCrawlMessage.userMessage, true, 'NOAA source error crawl renders like other plain crawl messages');

  const alerts = [
    {
      title: 'One vessel canceled',
      text: 'The 8:30 PM sailing is canceled due to mechanical issues.',
    },
    { title: 'Pets', text: 'New pet rules effective May 20.' },
    { title: 'Low tide warning', text: 'Loading may be restricted.' },
    {
      title: 'Construction activity at Clinton terminal June 8 - July 3',
      text: 'Construction activity at Clinton terminal June 8 - July 3.',
      additionalInfo: 'soil testing; operations continue',
      color: 'var(--danger)',
    },
    { title: 'Title-only advisory', text: '' },
    { title: 'Terminal status', text: '2 Hour Wait for Drivers' },
    {
      title: 'Vessels running 20-25 minutes behind schedule',
      text: 'Vessels running 20-25 minutes behind schedule. View the Real-Time Map.',
    },
    { title: 'General notice', text: 'Good morning. How are you doing?' },
    { title: '', text: 'Dinner at 6:30.', color: 'orange', userMessage: true },
    noaaCrawlMessage,
  ];
  const ticker = context.__alertTest.renderFerryAlerts(alerts);
  const visibleAlertText = (a) => {
    const title = String(a.title || '').trim();
    const detail = String(a.text || '').trim();
    const additionalInfo = String(a.additionalInfo || '').trim();
    const normalize = (value) => String(value).replace(/\s+/g, ' ').replace(/[.。]+$/g, '').trim();
    const comparable = (value) => String(value).toLowerCase().replace(/&amp;/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
    const detailStartsWithTitle = comparable(title) && comparable(detail).startsWith(`${comparable(title)} `);
    if (a.userMessage) return detail;
    const text = detail && normalize(detail) !== normalize(title)
      ? (detailStartsWithTitle ? detail : `${title || detail}: ${detail}`)
      : (title || detail);
    return additionalInfo ? `${text} (${additionalInfo})` : text;
  };
  const visibleText = alerts
    .map(visibleAlertText)
    .join('   ');
  const expectedTickerDuration = Math.max(4, Math.round(visibleText.length / 15));
  assert.match(ticker, /ferry-alert-ticker/, 'renders one shared ticker container');
  assert.equal((ticker.match(/<div class="ferry-alert-ticker"/g) || []).length, 1, 'renders one ticker row for WSF and user messages together');
  assert.match(ticker, /ferry-alert-title/, 'renders title span');
  assert.match(ticker, /ferry-alert-detail/, 'renders detail span');
  assert.match(ticker, /<span class="ferry-alert-detail">Low tide warning: Loading may be restricted\.<\/span>/, 'meaningfully different detail uses title-colon-detail text');
  assert.doesNotMatch(ticker, /<span class="ferry-alert-title">Low tide warning<\/span>/, 'meaningfully different title is not rendered bold separately');
  assert.match(ticker, /Good morning\. How are you doing\?/, 'renders general WSF notice text');
  assert.match(ticker, /Vessels running 20-25 minutes behind schedule\. View the Real-Time Map\./,
    'title-prefix details render with the repeated title only once');
  assert.doesNotMatch(ticker, /Vessels running 20-25 minutes behind schedule: Vessels running 20-25 minutes behind schedule/,
    'title-prefix details are not rendered as title-colon-repeated-detail');
  assert.match(ticker, /Dinner at 6:30\./, 'renders user-added crawl messages');
  assert.match(ticker, /NOAA error: No Predictions data was found\. Please make sure the Datum input is valid\./,
    'renders NOAA source errors in the crawl');
  assert.doesNotMatch(ticker, /Dinner at 6:30\.: Dinner at 6:30\./, 'user-added crawl messages are not formatted as duplicated title/detail text');
  assert.match(ticker, /Good morning\. How are you doing\?[\s\S]*Dinner at 6:30\./, 'user-added crawl messages are appended after WSF alerts in the crawl');
  assert.match(ticker, new RegExp(`--ticker-duration: ${expectedTickerDuration}s`), 'sets ticker speed from visible text at 15 cps');
  assert.equal((ticker.match(/class="ferry-alert-copy"/g) || []).length, 2, 'renders measured and duplicate crawl copies');
  assert.equal((ticker.match(/aria-hidden="true"/g) || []).length, 1, 'marks the duplicate crawl copy hidden from assistive tech');
  assert.doesNotMatch(ticker, /ferry-alert-ticker danger/, 'mixed ticker does not make every alert red');
  assert.match(ticker, /ferry-alert-item danger[\s\S]*One vessel canceled/, 'disruptive alert item is red');
  assert.match(ticker, /ferry-alert-item(?! danger)[^>]*><span class="ferry-alert-detail">Pets: New pet rules effective May 20\./, 'informational all-routes item stays yellow');
  assert.match(ticker, /Construction activity at Clinton terminal June 8 - July 3 \(soil testing; operations continue\)/, 'deterministic additional info renders as parenthetical');
  assert.match(ticker, /ferry-alert-item" style="color: var\(--danger\)"/, 'editable alert context color renders as item color');
  assert.match(ticker, /ferry-alert-item user-message" style="color: orange"><span class="ferry-alert-detail">Dinner at 6:30\./, 'user message color renders as item color');
  assert.equal(
    (ticker.match(/Construction activity at Clinton terminal June 8 - July 3/g) || []).length,
    2,
    'trailing punctuation differences do not duplicate alert title/detail within either ticker copy'
  );
  assert.match(html, /\.ferry-alert-item\s*\{[\s\S]*?color:\s*inherit;/, 'alert item text inherits ticker severity color');
  assert.match(html, /\.ferry-alert-item\.danger\s*\{[\s\S]*?color:\s*var\(--danger\);/, 'only disruptive alert items use danger red');
  assert.match(html, /\.ferry-alert-item\.user-message\s*\{[\s\S]*?color:\s*var\(--accent\);/, 'user-added crawl messages use dashboard heading blue');
  assert.match(html, /\.ferry-alert-title\s*\{[\s\S]*?color:\s*inherit;/, 'alert titles use the ticker severity color');
  assert.match(html, /\.ferry-alert-detail\s*\{[\s\S]*?color:\s*inherit;/, 'alert details use the same severity color as titles');
  assert.match(html, /@media \(min-width:\s*1000px\) and \(min-height:\s*600px\)[\s\S]*?\.ferry-alert-item\s*\{[\s\S]*?font-size:\s*1\.56rem;/, 'large displays double the ferry crawl font size');
});

test('static HTML — ferry ticker wraps continuously by measured copy width', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');

  assert.match(html, /ticker-static/, 'has a static ticker mode for crawl text that fits onscreen');
  assert.match(html, /\.ferry-alert-ticker:not\(\.ticker-ready\):not\(\.ticker-static\) \.ferry-alert-track[\s\S]*?translateX\(0\)/,
    'unmeasured ticker starts visible instead of leaving a blank lead-in');
  assert.match(html, /\.ferry-alert-ticker\.ticker-static \.ferry-alert-copy\[aria-hidden="true"\][\s\S]*?display:\s*none;/,
    'static ticker hides the duplicate wrap copy');
  assert.match(html, /copyPixelWidth <= tickerPixelWidth/, 'chooses static mode when the measured crawl fits');
  assert.match(html, /--ticker-exit/, 'sets the measured left-edge ending position');
  assert.match(html, /ticker\.classList\.add\('ticker-ready'\)/, 'starts animation only after measuring the row');
  assert.match(html, /const travelPixelWidth = copyPixelWidth;/, 'duration is based on one seamless copy loop');
  assert.match(html, /classList\.contains\('ticker-static'\)[\s\S]*?applyFerryAlerts\(alerts, signature\)/,
    'static ticker updates immediately because there is no animation boundary');
  assert.doesNotMatch(html, /to\s*\{\s*transform:\s*translateX\(-50%\)/, 'does not animate by percentage width');
});

test('static HTML — ferry alert refresh swaps at the marquee loop boundary', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');

  assert.match(html, /currentFerryAlertSignature/, 'tracks current visible alert text');
  assert.match(html, /pendingFerryAlerts/, 'queues changed alert text instead of snapping mid-scroll');
  assert.match(html, /animationiteration/, 'applies queued alert text at the loop boundary');
  assert.match(html, /signature === currentFerryAlertSignature/, 'unchanged polls do not rebuild the ticker');
});

test('late ferry logic — a full (no drive-up space) upcoming sailing is flagged red', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 12, 15, 0);
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, sailingCard };`, context);

  const fullMs = fixedNow + 20 * 60 * 1000;  // upcoming, no drive-up space
  const openMs = fixedNow + 50 * 60 * 1000;  // upcoming, space available
  const sailings = [fullMs, openMs].map(ms => ({ sailTime: new Date(ms), DepartingTime: `/Date(${ms})/` }));
  const spaceMap = {
    [String(fullMs)]: { maxSpaces: 100, driveUpSpaces: 0 },
    [String(openMs)]: { maxSpaces: 100, driveUpSpaces: 40 },
  };
  const vesselMap = context.__lateTest.buildVesselMap({ vessels: [] });

  const fullCard = context.__lateTest.sailingCard(sailings[0], sailings, spaceMap, vesselMap, 5);
  const openCard = context.__lateTest.sailingCard(sailings[1], sailings, spaceMap, vesselMap, 5);

  assert.match(fullCard, /sail-fill-label" style="color:var\(--danger\)">Full</, 'full sailing labels drive-up space as Full in danger red');
  assert.match(fullCard, /background:#ef4444/, 'full sailing fill bar is red at capacity');
  assert.match(openCard, /sail-fill-label[^>]*>40 open</, 'a sailing with space shows the open count');
  assert.doesNotMatch(openCard, /color:var\(--danger\)/, 'a sailing with space is not flagged red');
});

test('late ferry logic — current vessel position does not resurrect old morning sailings', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 8, 0, 27); // 5:27 PM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, buildDisplayList };`, context);

  const morningMs = Date.UTC(2026, 5, 7, 13, 0); // 6:00 AM PDT
  const priorMs = Date.UTC(2026, 5, 8, 0, 10);   // 5:10 PM PDT
  const nextMs = Date.UTC(2026, 5, 8, 0, 40);    // 5:40 PM PDT
  const laterMs = Date.UTC(2026, 5, 8, 1, 10);   // 6:10 PM PDT
  const sailings = [morningMs, priorMs, nextMs, laterMs].map(ms => ({
    sailTime: new Date(ms),
    DepartingTime: `/Date(${ms})/`,
  }));
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`14:${morningMs}`]: {
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: morningMs,
        effectiveDepartureMs: morningMs,
        displayScheduledMs: morningMs,
        status: 'missed',
        isMissed: true,
      },
      [`14:${priorMs}`]: {
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: priorMs,
        effectiveDepartureMs: priorMs,
        displayScheduledMs: priorMs,
        status: 'departed',
        isDeparted: true,
        vesselName: 'Test Boat',
      },
      [`14:${nextMs}`]: {
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: nextMs,
        effectiveDepartureMs: nextMs,
        displayScheduledMs: nextMs,
        status: 'scheduled',
      },
      [`14:${laterMs}`]: {
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: laterMs,
        effectiveDepartureMs: laterMs,
        displayScheduledMs: laterMs,
        status: 'scheduled',
      },
    },
  });

  const list = context.__lateTest.buildDisplayList(sailings, vesselMap, 14);
  assert.equal(list[0].sailTime.getTime(), priorMs, 'last departed is the prior evening sailing');
  assert.ok(!list.some(s => s.sailTime.getTime() === morningMs), 'old missed morning sailing is not shown as previous context');
});

// Regression for the production bug: a boat that ran a morning sailing keeps the
// same vessel name all evening, so a stale 'missed' morning slot used to get
// re-projected client-side onto that live vessel (rendered "~10:01 PM (sched
// 3:05 PM)"). The client must now ignore vessel state entirely and never
// re-project a server-classified slot.
test('late ferry logic — a server-missed slot is never re-projected onto a live same-name vessel', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 19, 4, 55); // 9:55 PM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, computeSailingTimings, buildDisplayList, sailingCard };`, context);

  const morningMs = Date.UTC(2026, 5, 18, 22, 5); // 3:05 PM PDT (ran this morning, then missed for the rest of the day)
  const nextMs = Date.UTC(2026, 5, 19, 5, 0);     // 10:00 PM PDT (the genuine next sailing)
  const sailings = [morningMs, nextMs].map(ms => ({
    sailTime: new Date(ms),
    DepartingTime: `/Date(${ms})/`,
  }));
  const projectedMs = nextMs + 20 * 60 * 1000; // 10:20 PM PDT — running ~20 min late
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`5:${morningMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: morningMs,
        effectiveDepartureMs: morningMs,
        displayScheduledMs: morningMs,
        status: 'missed',
        isMissed: true,
        vesselName: 'Tokitae',
      },
      [`5:${nextMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: nextMs,
        effectiveDepartureMs: projectedMs,
        displayScheduledMs: nextMs,
        delayMs: projectedMs - nextMs,
        status: 'projected',
        isProjected: true,
        vesselName: 'Suquamish',
      },
    },
    // The trap: a live Tokitae available at this terminal right now. The client
    // must NOT use it to resurrect the 3:05 PM slot.
    vesselStatuses: {
      'tokitae': { vesselName: 'Tokitae', availableTerminalId: 5, availableMs: projectedMs, status: 'underway-to-clinton' },
    },
  });

  const timings = context.__lateTest.computeSailingTimings(sailings, vesselMap, 5);
  const morning = timings.find(t => t.scheduledMs === morningMs);
  assert.equal(morning.effectiveMs, morningMs, 'missed morning slot keeps its scheduled time, not the live vessel availability');
  assert.equal(morning.routeDelayInfo, null, 'missed morning slot is not turned into a projected chip');
  assert.equal(morning.lateInfo, null, 'missed morning slot carries no late estimate');

  const list = context.__lateTest.buildDisplayList(sailings, vesselMap, 5);
  assert.ok(!list.some(s => s.sailTime.getTime() === morningMs), 'the stale morning slot never enters the display list');

  const card = context.__lateTest.sailingCard(sailings[1], sailings, {}, vesselMap, 5);
  assert.match(card, /sail-time-est-route">~10:20 PM/, 'the next chip shows the server projected departure');
  assert.match(card, /\(sched 10:00 PM\)/, 'the next chip shows the current evening scheduled tick');
  assert.doesNotMatch(card, /3:05 PM/, 'the next chip never shows a stale morning scheduled time');
  assert.match(card, /sail-vessel">Suquamish<\/div>/, 'the next chip shows the projected vessel from the server');
});

test('late ferry logic — old missed morning rows are not displayed as previous sailing context', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 19, 4, 0); // 9:00 PM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, buildDisplayList };`, context);

  const morningMs = Date.UTC(2026, 5, 18, 11, 45); // 4:45 AM PDT
  const nextMs = Date.UTC(2026, 5, 19, 4, 20);     // 9:20 PM PDT
  const laterMs = Date.UTC(2026, 5, 19, 5, 5);     // 10:05 PM PDT
  const sailings = [morningMs, nextMs, laterMs].map(ms => ({
    sailTime: new Date(ms),
    DepartingTime: `/Date(${ms})/`,
  }));
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`7:${morningMs}`]: {
        scheduledDepartureMs: morningMs,
        effectiveDepartureMs: morningMs,
        status: 'missed',
        isMissed: true,
      },
      [`7:${nextMs}`]: {
        scheduledDepartureMs: nextMs,
        effectiveDepartureMs: nextMs,
        status: 'projected',
        isProjected: true,
      },
      [`7:${laterMs}`]: {
        scheduledDepartureMs: laterMs,
        effectiveDepartureMs: laterMs,
        status: 'scheduled',
      },
    },
  });

  const list = context.__lateTest.buildDisplayList(sailings, vesselMap, 7);
  assert.ok(!list.some(s => s.sailTime.getTime() === morningMs), 'old missed AM row is not used as previous context');
  assert.equal(list[0].sailTime.getTime(), nextMs, 'display starts with the next current sailing');
});

test('late ferry logic — vessel scheduled departure does not delay nearby earlier sailing', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 8, 12, 50); // 5:50 AM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, computeSailingTimings };`, context);

  const earlierMs = Date.UTC(2026, 5, 8, 12, 30); // 5:30 AM PDT
  const nextMs = Date.UTC(2026, 5, 8, 13, 0);     // 6:00 AM PDT
  const sailings = [earlierMs, nextMs].map(ms => ({
    sailTime: new Date(ms),
    DepartingTime: `/Date(${ms})/`,
  }));
  const vesselMap = context.__lateTest.buildVesselMap({ vessels: [{
    vesselName: 'Tokitae',
    inService: true,
    atDock: true,
    departingTerminalId: 5,
    arrivingTerminalId: 14,
    scheduledDepartureMs: nextMs,
  }] });

  const timings = context.__lateTest.computeSailingTimings(sailings, vesselMap, 5);
  assert.equal(timings[0].effectiveMs, earlierMs, 'nearby earlier sailing keeps its scheduled time');
  assert.equal(timings[0].lateInfo, null, 'nearby earlier sailing is not marked delayed');
  assert.equal(timings[1].effectiveMs, nextMs, 'exact scheduled sailing still matches normally');
});

test('late ferry logic — small departure jitter does not propagate to later sailings', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 9, 14, 41); // 7:41 AM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, computeSailingTimings, buildDisplayList, sailingCard };`, context);

  const firstMs = Date.UTC(2026, 5, 9, 14, 30);  // 7:30 AM PDT
  const secondMs = Date.UTC(2026, 5, 9, 15, 0);  // 8:00 AM PDT
  const thirdMs = Date.UTC(2026, 5, 9, 15, 30);  // 8:30 AM PDT
  const jitter = 3 * 60 * 1000; // below the 5-min late threshold
  const sailings = [firstMs, secondMs, thirdMs].map(ms => ({
    sailTime: new Date(ms),
    DepartingTime: `/Date(${ms})/`,
  }));
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`5:${firstMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: firstMs,
        effectiveDepartureMs: firstMs + jitter,
        displayScheduledMs: firstMs,
        delayMs: jitter,
        status: 'departed',
        isDeparted: true,
        vesselName: 'Suquamish',
      },
      [`5:${secondMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: secondMs,
        effectiveDepartureMs: secondMs,
        displayScheduledMs: secondMs,
        status: 'scheduled',
      },
      [`5:${thirdMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: thirdMs,
        effectiveDepartureMs: thirdMs,
        displayScheduledMs: thirdMs,
        status: 'scheduled',
      },
    },
  });

  const timings = context.__lateTest.computeSailingTimings(sailings, vesselMap, 5);
  assert.equal(timings[0].effectiveMs, firstMs + jitter, 'minor actual departure jitter can confirm the just-departed sailing');
  assert.equal(timings[0].lateInfo, null, 'minor actual departure jitter is below the 5-min late threshold');
  assert.equal(timings[1].effectiveMs, secondMs, 'minor actual departure jitter does not move the next sailing');
  assert.equal(timings[1].lateInfo, null, 'next sailing remains normal');

  const list = context.__lateTest.buildDisplayList(sailings, vesselMap, 5);
  assert.equal(list[0].sailTime.getTime(), firstMs, 'last departed card remains the 7:30 sailing');
  assert.equal(list[1].sailTime.getTime(), secondMs, 'next card remains the scheduled 8:00 sailing');

  const card = context.__lateTest.sailingCard(sailings[1], sailings, {}, vesselMap, 5);
  assert.match(card, /<div class="sail-time">8:00 AM<\/div>/, 'renders the next sailing at scheduled time');
  assert.doesNotMatch(card, /was 8:00 AM/, 'does not render a false delay parenthetical');
});

test('late ferry logic — live resolved departure table uses server effective departure time', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 14, 23, 0); // 4:00 PM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, computeSailingTimings, sailingCard };`, context);

  const scheduledMs = Date.UTC(2026, 5, 14, 22, 35); // 3:35 PM PDT
  const actualMs = Date.UTC(2026, 5, 14, 22, 53, 52);
  const laterGpsMs = Date.UTC(2026, 5, 14, 22, 57);
  const sailings = [{
    sailTime: new Date(scheduledMs),
    DepartingTime: `/Date(${scheduledMs})/`,
  }];
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`14:${scheduledMs}`]: {
        direction: 'mukilteo-to-clinton',
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: scheduledMs,
        effectiveDepartureMs: actualMs,
        delayMs: actualMs - scheduledMs,
        status: 'departed',
        timingSource: 'observed-departure',
        isDeparted: true,
        vesselName: 'Tokitae',
        vesselId: 68,
      },
    },
    departures: {
      [`14:${scheduledMs}`]: {
        departed: true,
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: scheduledMs,
        actualDepartureMs: laterGpsMs,
        vesselName: 'Tokitae',
        vesselId: 68,
      },
    },
  });

  const [timing] = context.__lateTest.computeSailingTimings(sailings, vesselMap, 14);
  assert.equal(timing.effectiveMs, actualMs, 'uses the live resolvedSailings time, not a later legacy GPS timestamp');

  const card = context.__lateTest.sailingCard(sailings[0], sailings, {}, vesselMap, 14);
  assert.match(card, /3:53 PM/, 'renders the earlier server-resolved actual departure in the main table chip');
  assert.doesNotMatch(card, /3:57 PM/, 'does not render the later GPS-zone or refresh artifact');
});

test('late ferry logic — live inbound vessel suppresses schedule-derived missed/departed labels', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 19, 0, 50); // 5:50 PM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, sailingCard };`, context);

  const overdueMs = Date.UTC(2026, 5, 19, 0, 35); // 5:35 PM PDT — scheduled, now overdue
  const nextMs = Date.UTC(2026, 5, 19, 1, 45);
  const projectedMs = Date.UTC(2026, 5, 19, 1, 5); // 6:05 PM PDT — GPS-projected departure
  const sailings = [overdueMs, nextMs].map(ms => ({
    sailTime: new Date(ms),
    DepartingTime: `/Date(${ms})/`,
    VesselName: ms === overdueMs ? 'Tacoma' : 'Wenatchee',
  }));
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`3:${overdueMs}`]: {
        status: 'projected',
        fromTerminalId: 3,
        toTerminalId: 7,
        scheduledDepartureMs: overdueMs,
        effectiveDepartureMs: projectedMs,
        displayScheduledMs: overdueMs,
        delayMs: projectedMs - overdueMs,
        vesselName: 'Tacoma',
        vesselId: 13,
        isProjected: true,
        timingSource: 'gps-vessel-state',
      },
    },
  });

  const card = context.__lateTest.sailingCard(sailings[0], sailings, {}, vesselMap, 3);
  assert.doesNotMatch(card, /Departed\?/, 'does not mark the inbound vessel as ambiguously departed');
  assert.doesNotMatch(card, /<div class="sail-status">Missed<\/div>/, 'does not let schedule-derived missed status outrank live GPS');
  assert.match(card, /sail-time-est-route">~6:05 PM<\/span>/, 'shows the GPS-projected departure time');
  assert.match(card, /sail-time-sched">\(sched 5:35 PM\)/, 'keeps the scheduled time visible for reference');
  assert.match(card, /sail-vessel">Tacoma<\/div>/, 'keeps the live GPS vessel name on the projected chip');
  assert.match(card, /<div class="sail-status">▶ Next<\/div>/, 'keeps the overdue inbound vessel as the next effective departure');
});

test('late ferry logic — overtaken missed slot does not propagate lateness to next chip', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 12, 15, 45); // 8:45 AM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, computeSailingTimings, sailingCard };`, context);

  const missedMs = Date.UTC(2026, 5, 12, 15, 0);   // 8:00 AM PDT
  const observedMs = Date.UTC(2026, 5, 12, 15, 30); // 8:30 AM PDT
  const nextMs = Date.UTC(2026, 5, 12, 16, 0);      // 9:00 AM PDT
  const sailings = [missedMs, observedMs, nextMs].map(ms => ({
    sailTime: new Date(ms),
    DepartingTime: `/Date(${ms})/`,
  }));
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`5:${missedMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: missedMs,
        effectiveDepartureMs: missedMs,
        displayScheduledMs: missedMs,
        status: 'missed',
        isMissed: true,
      },
      [`5:${observedMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: observedMs,
        effectiveDepartureMs: observedMs,
        displayScheduledMs: observedMs,
        status: 'departed',
        isDeparted: true,
        vesselName: 'Late Boat 3',
        vesselId: 203,
      },
      [`5:${nextMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: nextMs,
        effectiveDepartureMs: nextMs,
        displayScheduledMs: nextMs,
        status: 'scheduled',
      },
    },
  });

  const observedCard = context.__lateTest.sailingCard(sailings[1], sailings, {}, vesselMap, 5);
  const nextCard = context.__lateTest.sailingCard(sailings[2], sailings, {}, vesselMap, 5);

  const nextTiming = context.__lateTest.computeSailingTimings(sailings, vesselMap, 5)
    .find(t => t.scheduledMs === nextMs);
  assert.equal(nextTiming.effectiveMs, nextMs, 'the overtaken miss does not push lateness onto the next slot');
  assert.equal(nextTiming.lateInfo, null, 'next chip carries no confirmed late info');
  assert.equal(nextTiming.routeDelayInfo, null, 'next chip carries no projected delay');

  assert.match(observedCard, /departed-confirmed/, 'overtaking GPS departure renders as a confirmed departure');
  assert.match(observedCard, /sail-vessel">Late Boat 3<\/div>/, 'overtaking departure keeps its observed vessel label');
  assert.match(nextCard, /class="sailing next"/, 'following future chip remains the next sailing');
  assert.match(nextCard, /<div class="sail-time">9:00 AM<\/div>/, 'following chip keeps its scheduled time');
  assert.doesNotMatch(nextCard, /\(sched |\(was /, 'following chip does not inherit the prior lateness');
});

test('late ferry logic — vessel forecast projects onto upcoming chips with no direct signal', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 10, 15, 30); // 8:30 AM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, computeSailingTimings, sailingCard };`, context);

  const departedMs = Date.UTC(2026, 5, 10, 15, 0);  // 8:00 AM PDT — already departed (direct signal)
  const nextMs = Date.UTC(2026, 5, 10, 15, 35);     // 8:35 AM PDT — upcoming, no direct signal
  const laterMs = Date.UTC(2026, 5, 10, 16, 5);     // 9:05 AM PDT — upcoming, no direct signal
  const delay = 20 * 60 * 1000;
  const sailings = [departedMs, nextMs, laterMs].map(ms => ({
    sailTime: new Date(ms),
    DepartingTime: `/Date(${ms})/`,
  }));
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`5:${departedMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: departedMs,
        effectiveDepartureMs: departedMs + delay,
        displayScheduledMs: departedMs,
        delayMs: delay,
        status: 'departed',
        isDeparted: true,
        vesselName: 'Tokitae',
        vesselId: 68,
      },
      [`5:${nextMs}`]: {
        fromTerminalId: 5,
        toTerminalId: 14,
        scheduledDepartureMs: nextMs,
        effectiveDepartureMs: nextMs + delay,
        displayScheduledMs: nextMs,
        delayMs: delay,
        status: 'projected',
        isProjected: true,
        vesselName: '',
        timingSource: 'gps-vessel-state',
      },
    },
  });

  const timings = context.__lateTest.computeSailingTimings(sailings, vesselMap, 5);
  const byMs = ms => timings.find(t => t.scheduledMs === ms);

  // Late-propagation requirement: an upcoming sailing with no direct departure
  // signal still shows the server's projected "~" estimate.
  assert.equal(byMs(nextMs).effectiveMs, nextMs + delay, 'projected departure pushes the effective (countdown) time out');
  assert.ok(byMs(nextMs).routeDelayInfo, 'upcoming projected chip carries route-delay info');
  assert.equal(byMs(nextMs).routeDelayInfo.delayMs, delay, 'exposes the vessel forecast delay for display');
  assert.equal(byMs(nextMs).lateInfo, null, 'a not-yet-departed projection is not a confirmed late departure');
  assert.equal(byMs(departedMs).effectiveMs, departedMs + delay, 'departed chip keeps its actual departure time');
  assert.ok(byMs(departedMs).lateInfo, 'the confirmed departed chip is marked late, not projected');
  assert.equal(byMs(departedMs).routeDelayInfo, null, 'a confirmed departure is not reframed as a projection');

  const nextCard = context.__lateTest.sailingCard(sailings[1], sailings, {}, vesselMap, 5);
  assert.match(nextCard, /class="sail-time-est-route"/, 'forecast time uses the amber projected style, not the red confirmed-late style');
  assert.match(nextCard, /~8:55 AM/, 'shows the projected (tilde) departure time');
  assert.match(nextCard, /\(sched 8:35 AM\)/, 'keeps the scheduled time visible for reference');
  assert.doesNotMatch(nextCard, /Scheduled Boat/, 'does not render a stale schedule-only vessel label on a delayed chip');
  assert.doesNotMatch(nextCard, /class="sail-time-est"/, 'does not use the red confirmed-late styling for an inferred delay');
});

test('late ferry logic — small projected departure drift renders as normal schedule time', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 10, 15, 30); // 8:30 AM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, computeSailingTimings, sailingCard };`, context);

  const sailingMs = Date.UTC(2026, 5, 10, 15, 35); // 8:35 AM PDT
  const projectedMs = sailingMs + 4 * 60 * 1000;
  const sailing = {
    sailTime: new Date(sailingMs),
    DepartingTime: `/Date(${sailingMs})/`,
  };
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`5:${sailingMs}`]: {
        scheduledDepartureMs: sailingMs,
        effectiveDepartureMs: projectedMs,
        delayMs: projectedMs - sailingMs,
        status: 'projected',
        timingSource: 'gps-vessel-state',
        isProjected: true,
        isDeparted: false,
        isMissed: false,
        isUnknown: false,
        vesselName: 'Suquamish',
        vesselId: 75,
        vesselSource: 'predicted-departure',
      },
    },
  });

  const [timing] = context.__lateTest.computeSailingTimings([sailing], vesselMap, 5);
  assert.equal(timing.routeDelayInfo, null, 'sub-5-minute projected drift is not exposed for display');

  const card = context.__lateTest.sailingCard(sailing, [sailing], {}, vesselMap, 5);
  assert.match(card, /<div class="sail-time">8:35 AM<\/div>/, 'renders the scheduled time normally');
  assert.match(card, /sail-vessel">Suquamish<\/div>/, 'keeps the vessel name visible');
  assert.doesNotMatch(card, /sail-time-est-route|~8:39 AM|\(sched 8:35 AM\)/,
    'does not spend chip space on a small projected estimate');
});

test('late ferry logic — regenerated vessel forecast overrides stale GPS-chain correction', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 13, 2, 55); // 7:55 PM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, sailingCard };`, context);

  const sailingMs = Date.UTC(2026, 5, 13, 3, 5); // 8:05 PM PDT
  const projectedMs = Date.UTC(2026, 5, 13, 3, 11); // 8:11 PM PDT
  const sailing = {
    sailTime: new Date(sailingMs),
    DepartingTime: `/Date(${sailingMs})/`,
    VesselName: 'Tokitae',
  };
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    vesselCorrections: {
      [`14:${sailingMs}`]: {
        vesselName: 'Tokitae',
        vesselId: 68,
        basis: 'recent-gps-chain',
      },
    },
    predictedDepartures: {
      [`14:${sailingMs}`]: {
        vesselName: 'Suquamish',
        vesselId: 106,
        scheduledDepartureMs: sailingMs,
        projectedDepartureMs: projectedMs,
        delayMs: projectedMs - sailingMs,
        basis: 'gps-vessel-forecast',
      },
    },
    resolvedVessels: {
      [`14:${sailingMs}`]: {
        vesselName: 'Suquamish',
        vesselId: 106,
        scheduledDepartureMs: sailingMs,
        source: 'predicted-departure',
      },
    },
    resolvedSailings: {
      [`14:${sailingMs}`]: {
        scheduledDepartureMs: sailingMs,
        effectiveDepartureMs: projectedMs,
        delayMs: projectedMs - sailingMs,
        status: 'projected',
        timingSource: 'gps-vessel-forecast',
        isProjected: true,
        isDeparted: false,
        isMissed: false,
        isUnknown: false,
        vesselName: 'Suquamish',
        vesselId: 106,
        vesselSource: 'predicted-departure',
      },
    },
  });

  const card = context.__lateTest.sailingCard(sailing, [sailing], {}, vesselMap, 14);
  assert.match(card, /sail-vessel">Suquamish<\/div>/, 'renders regenerated vessel forecast for the future row');
  assert.doesNotMatch(card, /sail-vessel">Tokitae<\/div>/, 'does not let stale GPS-chain correction override the forecast');
});

test('late ferry logic — projected chips keep the forecast time after it slips just into the past', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const sailingMs = Date.UTC(2026, 5, 13, 3, 5); // 8:05 PM PDT
  const projectedMs = Date.UTC(2026, 5, 13, 3, 11); // 8:11 PM PDT
  const fixedNow = projectedMs + 90 * 1000;
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, sailingCard };`, context);

  const sailing = {
    sailTime: new Date(sailingMs),
    DepartingTime: `/Date(${sailingMs})/`,
  };
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`14:${sailingMs}`]: {
        scheduledDepartureMs: sailingMs,
        effectiveDepartureMs: projectedMs,
        delayMs: projectedMs - sailingMs,
        status: 'projected',
        timingSource: 'gps-vessel-state',
        isProjected: true,
        isDeparted: false,
        isMissed: false,
        isUnknown: false,
        vesselName: 'Suquamish',
        vesselId: 75,
        vesselSource: 'predicted-departure',
      },
    },
  });

  const card = context.__lateTest.sailingCard(sailing, [sailing], {}, vesselMap, 14);
  assert.match(card, /class="sail-time-est-route"/, 'keeps the projected style while the server still marks the row projected');
  assert.match(card, /~8:11 PM/, 'continues to show the projected time instead of snapping back to the scheduled time');
  assert.match(card, /\(sched 8:05 PM\)/, 'keeps the scheduled baseline visible');
  assert.doesNotMatch(card, /<div class="sail-time">8:05 PM<\/div>/, 'does not render the bare scheduled time for a stale projected row');
});

test('late ferry logic — direct delay does not propagate to later sailings', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 8, 0, 15); // 5:15 PM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, computeSailingTimings, buildDisplayList, sailingCard };`, context);

  const firstMs = Date.UTC(2026, 5, 8, 0, 5);   // 5:05 PM PDT
  const secondMs = Date.UTC(2026, 5, 8, 0, 35); // 5:35 PM PDT
  const thirdMs = Date.UTC(2026, 5, 8, 1, 5);   // 6:05 PM PDT
  const actualMs = Date.UTC(2026, 5, 8, 0, 40); // 5:40 PM PDT — 35 min late
  const sailings = [firstMs, secondMs, thirdMs].map(ms => ({
    sailTime: new Date(ms),
    DepartingTime: `/Date(${ms})/`,
  }));
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`14:${firstMs}`]: {
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: firstMs,
        effectiveDepartureMs: actualMs,
        displayScheduledMs: firstMs,
        delayMs: actualMs - firstMs,
        status: 'departed',
        isDeparted: true,
        vesselName: 'Tokitae',
        vesselId: 68,
      },
      [`14:${secondMs}`]: {
        scheduledDepartureMs: secondMs,
        effectiveDepartureMs: secondMs,
        status: 'scheduled',
      },
      [`14:${thirdMs}`]: {
        scheduledDepartureMs: thirdMs,
        effectiveDepartureMs: thirdMs,
        status: 'scheduled',
      },
    },
  });

  const timings = context.__lateTest.computeSailingTimings(sailings, vesselMap, 14);
  assert.equal(timings[0].effectiveMs, actualMs, 'first late sailing uses the server effective departure');
  assert.equal(timings[1].effectiveMs, secondMs, 'later sailing keeps its scheduled time');
  assert.equal(timings[2].effectiveMs, thirdMs, 'subsequent sailing also keeps its scheduled time');
  assert.equal(timings[1].lateInfo, null, 'later sailing is not marked delayed by the earlier departure');
  assert.equal(timings[1].routeDelayInfo, null, 'later sailing carries no projected delay');
  assert.equal(timings[2].lateInfo, null, 'subsequent sailing is not marked delayed by the earlier departure');
  assert.equal(timings[2].routeDelayInfo, null, 'subsequent sailing carries no projected delay');

  const list = context.__lateTest.buildDisplayList(sailings, vesselMap, 14);
  assert.equal(list[0].sailTime.getTime(), firstMs, 'late first sailing remains shown as the prior departed card');

  const card = context.__lateTest.sailingCard(sailings[1], sailings, {}, vesselMap, 14);
  assert.match(card, /<div class="sail-time">5:35 PM<\/div>/, 'renders the later sailing at scheduled time');
  assert.doesNotMatch(card, /\(was |\(sched /, 'does not render propagated delay text on the later sailing');
});

test('late ferry logic — departed delayed sailing shows actual and scheduled times muted', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 5, 8, 0, 50); // 5:50 PM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, sailingCard };`, context);

  const scheduledMs = Date.UTC(2026, 5, 8, 0, 5); // 5:05 PM PDT
  const actualMs = Date.UTC(2026, 5, 8, 0, 40);   // 5:40 PM PDT — 35 min late
  const nextMs = Date.UTC(2026, 5, 8, 1, 5);      // 6:05 PM PDT
  const sailing = { sailTime: new Date(scheduledMs), DepartingTime: `/Date(${scheduledMs})/` };
  const next = { sailTime: new Date(nextMs), DepartingTime: `/Date(${nextMs})/` };
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`14:${scheduledMs}`]: {
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: scheduledMs,
        effectiveDepartureMs: actualMs,
        displayScheduledMs: scheduledMs,
        delayMs: actualMs - scheduledMs,
        status: 'departed',
        isDeparted: true,
        vesselName: 'Tokitae',
        vesselId: 68,
      },
    },
  });
  const spaceMap = {
    [String(scheduledMs)]: { maxSpaces: 100, driveUpSpaces: 0 },
  };

  const card = context.__lateTest.sailingCard(sailing, [sailing, next], spaceMap, vesselMap, 14);
  assert.match(card, /departed-confirmed/, 'confirmed past departure');
  assert.match(card, /sail-vessel">Tokitae<\/div>/, 'uses the server-resolved vessel name');
  assert.match(card, /sail-time-actual">5:40 PM/, 'shows the actual/best-known departure time');
  assert.match(card, /sail-time-sched">\(was 5:05 PM\)/, 'keeps the scheduled time for history');
  assert.doesNotMatch(card, /sail-time-est"/, 'confirmed historical delay is not styled as red estimate');
});

test('late ferry logic — schedule-only vessel names are not rendered on live chips', async () => {
  const { readFileSync } = await import('fs');
  const { dirname: dn, join: jn } = await import('path');
  const { fileURLToPath: fu } = await import('url');
  const dir = dn(fu(import.meta.url));
  const html = readFileSync(jn(dir, '..', 'public', 'index.html'), 'utf8');
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

  const fixedNow = Date.UTC(2026, 6, 7, 23, 30); // 4:30 PM PDT
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  Object.assign(FakeDate, Date);

  const nullEl = { style: {}, className: '', textContent: '', innerHTML: '', querySelector: () => null };
  const context = {
    console,
    Date: FakeDate,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    clearInterval: () => {},
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    document: {
      getElementById: () => nullEl,
      querySelector: () => nullEl,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    window: {},
  };
  vm.createContext(context);
  vm.runInContext(script + `\nthis.__lateTest = { buildVesselMap, sailingCard };`, context);

  const sailingMs = Date.UTC(2026, 6, 8, 3, 0); // 8:00 PM PDT
  const sailing = {
    sailTime: new Date(sailingMs),
    DepartingTime: `/Date(${sailingMs})/`,
  };
  const vesselMap = context.__lateTest.buildVesselMap(null, {
    resolvedSailings: {
      [`14:${sailingMs}`]: {
        fromTerminalId: 14,
        toTerminalId: 5,
        scheduledDepartureMs: sailingMs,
        effectiveDepartureMs: sailingMs,
        status: 'scheduled',
        timingSource: 'schedule-row',
        vesselName: 'Suquamish',
        vesselSource: 'schedule-row',
      },
    },
  });

  const card = context.__lateTest.sailingCard(sailing, [sailing], {}, vesselMap, 14);
  assert.match(card, /<div class="sail-time">8:00 PM<\/div>/, 'renders the scheduled sailing time');
  assert.doesNotMatch(card, /sail-vessel">Suquamish<\/div>/, 'does not present a nominal schedule-row vessel as live assignment');
});

test('weather endpoint — second request is served from cache', async () => {
  // First request populates cache, second should be faster
  const t0 = Date.now();
  await getJson('/api/weather');
  const t1 = Date.now();
  await getJson('/api/weather');
  const t2 = Date.now();

  const firstMs = t1 - t0;
  const cachedMs = t2 - t1;
  console.log(`  First: ${firstMs}ms, Cached: ${cachedMs}ms`);
  // Cached response should be much faster (< 100ms vs potentially 500ms+)
  assert.ok(cachedMs < firstMs || cachedMs < 100,
    `cached response (${cachedMs}ms) should be fast`);
});
