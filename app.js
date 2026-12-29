// General city coordinates. Never put a home address here: the repo may be public.
const CENTER = [36.10, -80.24];
const TIME_ZONE = 'America/New_York';
const MILE = 1609.344; // meters

const VIEW_RADIUS_MILES = 25;
const MAX_FRAMES = 12;           // about an hour
const FRAME_MS = 350;
const LAST_FRAME_MS = 1500;      // linger on the newest frame
const FRAME_TIMEOUT_MS = 15000;  // give up on a frame that hangs
const PARALLEL_FRAMES = 3;
const STALE_MINUTES = 20;
const MINUTE = 60000;
const FRAME_STEP = 5 * MINUTE;
const RETRY_MS = 10000;

// NOAA/NWS quality-controlled national radar mosaic, a new scan about every 2 minutes.
const RADAR_URL = 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows';
const RADAR_LAYER = 'conus_bref_qcd';

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
  latitude: CENTER[0],
  longitude: CENTER[1],
  current: 'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,is_day',
  hourly: 'temperature_2m,precipitation_probability,cloud_cover,weather_code,is_day',
  daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunrise,sunset',
  forecast_days: 10,
  temperature_unit: 'fahrenheit',
  wind_speed_unit: 'mph',
  precipitation_unit: 'inch',
  timezone: TIME_ZONE,
});

// --- Helpers ---------------------------------------------------------------

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000), cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

// The real times of the scans NOAA has right now, oldest first.
async function getScanTimes() {
  const res = await get(`${RADAR_URL}?service=WMS&version=1.3.0&request=GetCapabilities`);
  const xml = new DOMParser().parseFromString(await res.text(), 'text/xml');
  const list = xml.querySelector('Dimension[name="time"]')?.textContent ?? '';
  const times = list.split(',').map((t) => Date.parse(t.trim())).filter(Number.isFinite);
  if (!times.length) throw new Error('No radar times listed');
  return times.sort((a, b) => a - b);
}

// Scans are unevenly spaced, so keep the last one in each 5-minute slot.
// Fixed slots mean a refresh can reuse the frames already loaded.
function pickFrames(times) {
  const slots = new Map();
  for (const ts of times) slots.set(Math.floor(ts / FRAME_STEP), ts);
  return [...slots.values()].slice(-MAX_FRAMES);
}

const clock = (ms) => new Date(ms).toLocaleTimeString('en-US', {
  hour: 'numeric', minute: '2-digit', timeZone: TIME_ZONE,
});

// Run now, on a timer while visible, and when the tab is returned to.
function keepFresh(refresh, everyMs, minGapMs) {
  let last = 0;
  const run = (gap) => {
    if (document.hidden || Date.now() - last < gap) return;
    last = Date.now();
    refresh();
  };
  run(0);
  setInterval(() => run(0), everyMs);
  document.addEventListener('visibilitychange', () => run(minGapMs));
  window.addEventListener('pageshow', () => run(minGapMs));
  window.addEventListener('online', () => run(0));
}

// --- Radar -----------------------------------------------------------------

function radar() {
  // Leaflet objects stay out of Alpine's reactive state; proxies break them.
  let map, dot, timer, retry;
  let refreshing = false;
  const layers = new Map(); // timestamp -> L.TileLayer
  const gaps = new Set();   // layers waiting to retry failed tiles

  return {
    frames: [],   // [{ ts, ready }], oldest first
    shown: null,  // timestamp of the frame on screen
    playing: true,
    incomplete: false, // tiles still missing, e.g. just after zooming
    error: '',
    now: Date.now(),

    get ready() { return this.frames.filter((f) => f.ready); },
    get newest() { return this.ready.at(-1)?.ts ?? null; },
    get ageMinutes() { return Math.max(0, Math.floor((this.now - this.newest) / MINUTE)); },
    get stale() { return this.newest !== null && this.ageMinutes > STALE_MINUTES; },
    get ageText() {
      if (this.newest === null) return this.error ? 'No radar' : 'Loading radar…';
      return `Newest: ${this.ageMinutes} min ago`;
    },
    get frameText() {
      if (this.shown === null) return '';
      if (this.incomplete) return 'Loading radar for this area…';
      const behind = Math.round((this.newest - this.shown) / MINUTE);
      return `${clock(this.shown)} · ` + (behind ? `${behind} min earlier` : 'newest');
    },

    init() {
      if (!window.L) { this.error = 'The map could not load. Check your connection and reload.'; return; }
      this.createMap();
      this.locate();
      setInterval(() => { this.now = Date.now(); }, 10000);
      keepFresh(() => this.refresh(), 2 * MINUTE, 30000);
      this.tick();
    },

    createMap() {
      const touch = matchMedia('(pointer: coarse)').matches;
      map = L.map('map', {
        // On touch, one finger scrolls the page and two fingers move the map.
        dragging: !touch,
        scrollWheelZoom: false,
        fadeAnimation: false,
        zoomControl: !touch,
        minZoom: 6,
        maxZoom: 12,
      });
      map.attributionControl.setPrefix(false);
      map.fitBounds(L.latLng(CENTER).toBounds(VIEW_RADIUS_MILES * 2 * MILE));
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        className: 'base',
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Radar: <a href="https://www.weather.gov/">NOAA/NWS</a>',
      }).addTo(map);

      dot = L.circleMarker(CENTER, {
        radius: 7, color: '#fff', weight: 3, fillColor: '#1769e0', fillOpacity: 1, interactive: false,
      }).addTo(map);
      new ResizeObserver(() => map.invalidateSize()).observe(map.getContainer());
    },

    // The position is only used to draw the dot. It is never sent anywhere.
    locate() {
      navigator.geolocation?.getCurrentPosition(({ coords }) => {
        const here = [coords.latitude, coords.longitude];
        // Far from home, keep the default dot: this page is about Winston-Salem.
        if (map.distance(here, CENTER) > VIEW_RADIUS_MILES * MILE) return;
        dot.setLatLng(here);
      }, () => {}, { maximumAge: 5 * MINUTE, timeout: 15000 });
    },

    async refresh() {
      if (refreshing) return;
      refreshing = true;
      this.now = Date.now();
      try {
        const wanted = pickFrames(await getScanTimes());

        const missing = wanted.filter((ts) => !layers.has(ts)).reverse(); // newest first
        const old = this.frames.filter((f) => f.ready);
        this.frames = [...new Set([...old.map((f) => f.ts), ...wanted])]
          .sort((a, b) => a - b)
          .map((ts) => ({ ts, ready: layers.has(ts) }));

        const worker = async () => {
          while (missing.length) await this.loadFrame(missing.shift());
        };
        await Promise.all(Array.from({ length: PARALLEL_FRAMES }, worker));

        // Drop expired frames only once there is something newer to show.
        if (wanted.some((ts) => layers.has(ts))) {
          for (const [ts, layer] of layers) {
            if (!wanted.includes(ts)) { layer.remove(); layers.delete(ts); gaps.delete(layer); }
          }
          this.frames = this.frames.filter((f) => layers.has(f.ts));
          if (!layers.has(this.shown)) this.show(this.newest);
        }
        const failed = wanted.filter((ts) => !layers.has(ts)).length;
        this.error = !failed ? ''
          : failed === wanted.length ? 'Radar images are not loading right now. Trying again shortly.'
          : `${failed} of ${wanted.length} radar frames did not load. Trying again shortly.`;
      } catch (err) {
        console.warn('Radar refresh failed:', err);
        this.error = this.newest
          ? 'Radar could not be updated. Showing the last frames received.'
          : 'Radar is unavailable right now. Trying again shortly.';
      } finally {
        refreshing = false;
        clearTimeout(retry);
        if (this.error) retry = setTimeout(() => this.refresh(), RETRY_MS);
      }
    },

    // Preload one frame invisibly. A frame with any missing tile is discarded,
    // because a gap would look the same as "no rain here".
    loadFrame(ts) {
      return new Promise((resolve) => {
        const layer = L.tileLayer.wms(RADAR_URL, {
          layers: RADAR_LAYER,
          time: new Date(ts).toISOString(),
          format: 'image/png',
          transparent: true,
          version: '1.1.1',
          tileSize: 512, // fewer requests per frame
          opacity: 0,
          zIndex: 10,
          className: 'rain-tiles',
        });
        let failed = false;
        const finish = (ok) => {
          clearTimeout(timeout);
          layer.off('load', onLoad).off('tileerror', onError);
          if (ok) {
            layers.set(ts, layer);
            layer.on('tileerror', () => this.retryTiles(layer));
            const frame = this.frames.find((f) => f.ts === ts);
            if (frame) frame.ready = true;
            if (this.shown === null || !this.playing) this.show(this.newest);
          } else {
            layer.remove();
          }
          resolve();
        };
        const onError = () => { failed = true; };
        const onLoad = () => finish(!failed);
        const timeout = setTimeout(() => finish(false), FRAME_TIMEOUT_MS);
        layer.on('load', onLoad).on('tileerror', onError).addTo(map);
      });
    },

    // Tiles can also fail later, after a zoom or pan. Reload that frame.
    retryTiles(layer) {
      if (gaps.has(layer)) return;
      gaps.add(layer);
      setTimeout(() => {
        gaps.delete(layer);
        if (map.hasLayer(layer)) layer.redraw();
      }, RETRY_MS);
    },

    show(ts) {
      if (ts === null) return;
      layers.get(ts)?.setOpacity(0.7);
      if (this.shown !== ts) layers.get(this.shown)?.setOpacity(0);
      this.shown = ts;
    },

    tick() {
      clearTimeout(timer);
      this.incomplete = [...layers.values()].some((l) => l.isLoading() || gaps.has(l));
      const ready = this.ready;
      if (this.playing && ready.length > 1) {
        const next = ready.find((f) => f.ts > this.shown) ?? ready[0];
        this.show(next.ts);
      }
      timer = setTimeout(() => this.tick(), this.shown === this.newest ? LAST_FRAME_MS : FRAME_MS);
    },

    // Pausing is not remembered: the page should always open with the loop moving.
    toggle() {
      this.playing = !this.playing;
      if (this.playing) this.tick();
    },
  };
}

// --- Forecast --------------------------------------------------------------

const WEATHER = [ // [codes, label, day icon, night icon]
  [[0], 'Clear', '☀️', '🌙'],
  [[1], 'Mostly clear', '🌤️', '🌙'],
  [[2], 'Partly cloudy', '⛅', '☁️'],
  [[3], 'Cloudy', '☁️'],
  [[45, 48], 'Fog', '🌫️'],
  [[51, 53, 55], 'Drizzle', '🌦️', '🌧️'],
  [[56, 57], 'Freezing drizzle', '🌨️'],
  [[61], 'Light rain', '🌧️'],
  [[63], 'Rain', '🌧️'],
  [[65], 'Heavy rain', '🌧️'],
  [[66, 67], 'Freezing rain', '🌨️'],
  [[71], 'Light snow', '🌨️'],
  [[73, 77], 'Snow', '🌨️'],
  [[75], 'Heavy snow', '❄️'],
  [[80, 81], 'Showers', '🌦️', '🌧️'],
  [[82], 'Heavy showers', '🌧️'],
  [[85, 86], 'Snow showers', '🌨️'],
  [[95, 96, 99], 'Thunderstorms', '⛈️'],
];

function describe(code, isDay = 1) {
  const [, label, day, night] = WEATHER.find(([codes]) => codes.includes(code)) ?? [[], 'Unknown', '❔'];
  return { label, icon: isDay ? day : night ?? day };
}

// Open-Meteo times are already local, like "2026-12-29T14:00", with no offset.
// Reading and printing them as UTC keeps them unchanged on any device.
const localTime = (iso, options) =>
  new Date(iso + (iso.includes('T') ? 'Z' : 'T00:00Z')).toLocaleString('en-US', { timeZone: 'UTC', ...options });

// SVG paths for the 10-day charts, in a 240 (hours) by 100 box.
function shapeChart(current, hourly) {
  const temps = hourly.temperature_2m;
  const known = temps.filter((t) => t !== null);
  const bottom = Math.floor(Math.min(...known) / 10) * 10;
  const top = Math.max(bottom + 10, Math.ceil(Math.max(...known) / 10) * 10);
  const y = (t) => 100 - ((t - bottom) / (top - bottom)) * 100;
  const gap = top - bottom > 40 ? 20 : 10;
  const ticks = [];
  for (let value = bottom; value <= top; value += gap) ticks.push({ value, y: y(value) });

  // Missing hours break the line instead of being drawn as zero.
  const line = (values, toY) => values.reduce((path, v, i) => (v === null ? path
    : `${path}${i && values[i - 1] !== null ? 'L' : 'M'}${i} ${toY(v).toFixed(1)}`), '');
  const area = (values) =>
    `M0 100${values.map((v, i) => `L${i} ${100 - (v ?? 0)}`).join('')}L${values.length - 1} 100Z`;
  const rows = (ys) => ys.map((at) => `M0 ${at}H240`).join('');
  const days = Array.from({ length: 11 }, (_, i) => `M${i * 24} 0V100`).join('');
  const percent = (v) => 100 - v;
  const [hour, minute] = current.time.slice(11).split(':').map(Number);

  return {
    ticks,
    tempGrid: rows(ticks.map((t) => t.y)) + days,
    percentGrid: rows([0, 50, 100]) + days,
    freezing: bottom < 32 && top > 32 ? `M0 ${y(32)}H240` : '',
    temp: line(temps, y),
    rain: line(hourly.precipitation_probability, percent),
    rainArea: area(hourly.precipitation_probability),
    cloud: line(hourly.cloud_cover, percent),
    cloudArea: area(hourly.cloud_cover),
    now: ((hour + minute / 60) / 240) * 100,
    hours: hourly.time.map((time, i) => ({
      name: localTime(time, { weekday: 'short', hour: 'numeric' }),
      temp: temps[i] === null ? '–' : `${Math.round(temps[i])}°`,
      rain: `Rain ${hourly.precipitation_probability[i] ?? '–'}%`,
      cloud: `Clouds ${hourly.cloud_cover[i] ?? '–'}%`,
    })),
  };
}

// Open-Meteo labels a day by its worst hour, so one overcast hour makes it "Cloudy".
// For dry days, use the average cloud cover from 8 AM to 6 PM instead.
function dayCode(code, clouds) {
  const daytime = clouds.slice(8, 18).filter((c) => c != null);
  if (code > 3 || !daytime.length) return code;
  const average = daytime.reduce((sum, c) => sum + c, 0) / daytime.length;
  return average < 15 ? 0 : average < 40 ? 1 : average < 75 ? 2 : 3;
}

function shapeForecast({ current, hourly, daily }) {
  const minute = { hour: 'numeric', minute: '2-digit' };
  const start = Math.max(0, hourly.time.indexOf(current.time.slice(0, 13) + ':00'));
  const low = Math.min(...daily.temperature_2m_min);
  const span = Math.max(...daily.temperature_2m_max) - low || 1;

  const conditions = {
    ...describe(current.weather_code, current.is_day),
    temp: Math.round(current.temperature_2m),
  };

  return {
    now: {
      ...conditions,
      feels: Math.round(current.apparent_temperature),
      wind: Math.round(current.wind_speed_10m),
    },
    chart: shapeChart(current, hourly),
    sunrise: localTime(daily.sunrise[0], minute),
    sunset: localTime(daily.sunset[0], minute),
    hours: hourly.time.slice(start, start + 24).map((time, n) => {
      const i = start + n;
      return {
        time,
        ...describe(hourly.weather_code[i], hourly.is_day[i]),
        name: n ? localTime(time, { hour: 'numeric' }) : 'Now',
        temp: Math.round(hourly.temperature_2m[i]),
        chance: hourly.precipitation_probability[i] ?? 0,
        ...(n ? {} : conditions), // "Now" should match the reading above
      };
    }),
    days: daily.time.map((time, i) => {
      const min = daily.temperature_2m_min[i];
      const max = daily.temperature_2m_max[i];
      return {
        time,
        ...describe(dayCode(daily.weather_code[i], hourly.cloud_cover.slice(i * 24, i * 24 + 24))),
        name: i ? localTime(time, { weekday: 'short' }) : 'Today',
        date: localTime(time, { weekday: 'short', month: 'numeric', day: 'numeric' }).replace(',', ''),
        amount: daily.precipitation_sum[i] >= 0.005 ? daily.precipitation_sum[i].toFixed(2) : '',
        min: Math.round(min),
        max: Math.round(max),
        chance: daily.precipitation_probability_max[i] ?? 0,
        left: ((min - low) / span) * 100,
        width: ((max - min) / span) * 100,
      };
    }),
  };
}

function forecast() {
  return {
    data: null,
    error: '',
    updated: 0,
    hover: null, // hour index under the pointer in the 10-day charts

    get hoverX() { return ((this.hover ?? 0) / 240) * 100; },
    get hovered() { return this.data?.chart.hours[this.hover ?? 0] ?? {}; },
    point(event) {
      const box = event.currentTarget.getBoundingClientRect();
      this.setHover(Math.round(((event.clientX - box.left) / box.width) * 240));
    },
    step(by) { this.setHover((this.hover ?? Math.round(this.data.chart.now * 2.4)) + by); },
    setHover(hour) { this.hover = Math.min(this.data.chart.hours.length - 1, Math.max(0, hour)); },

    init() { keepFresh(() => this.refresh(), 15 * MINUTE, 5 * MINUTE); },

    async refresh() {
      try {
        this.data = shapeForecast(await (await get(FORECAST_URL)).json());
        this.updated = Date.now();
        this.error = '';
      } catch (err) {
        console.warn('Forecast refresh failed:', err);
        this.error = this.data
          ? `Forecast could not be updated. Showing the one from ${clock(this.updated)}.`
          : 'The forecast is unavailable right now.';
        setTimeout(() => this.refresh(), MINUTE);
      }
    },
  };
}

document.addEventListener('alpine:init', () => {
  Alpine.data('radar', radar);
  Alpine.data('forecast', forecast);
});
