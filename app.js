// General city coordinates. Never put a home address here: the repo may be public.
const CENTER = [36.10, -80.24];
const TIME_ZONE = 'America/New_York';
const MILE = 1609.344; // meters

const VIEW_RADIUS_MILES = 25;
const MAX_FRAMES = 12;           // about an hour
const FRAME_MS = 350;
const LAST_FRAME_MS = 1500;      // linger on the newest frame
const IMAGE_TIMEOUT_MS = 15000;  // give up on an image that hangs
const PARALLEL_FRAMES = 3;
const STALE_MINUTES = 20;
const MINUTE = 60000;
const FRAME_STEP = 5 * MINUTE;
// NOAA appears to block browsers that ask for too much, so back off when refused.
const RETRY_MS = 15000;
const MAX_RETRY_MS = 5 * MINUTE;

// Each radar frame is one picture of a whole area, so moving around inside it
// costs no extra requests. The wide area loads only once the view leaves home.
// NOAA's data is about 1 km per pixel.
const HOME_AREA = { miles: 200, size: 1024 };
const WIDE_AREA = { miles: 800, size: 1024, wide: true };

// NOAA/NWS national radar mosaics, each updated about every 2 minutes. The page
// merges them: one says how hard it is falling, the other says rain or snow.
const INTENSITY = 'conus_bref_qcd';
const TYPE = 'conus_pcpn_typ'; // has no category for ice
const radarUrl = (layer) => `https://opengeo.ncep.noaa.gov/geoserver/conus/${layer}/ows`;

// Temperatures come from NOAA's National Blend, which was closer to the local
// airport's readings than Open-Meteo's default, mostly for lows a few days out.
// Conditions stay on the default: the blend calls days of slight chances "drizzle".
const MAIN_MODEL = 'best_match';
const TEMPERATURE_MODEL = 'ncep_nbm_conus';
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
  latitude: CENTER[0],
  longitude: CENTER[1],
  models: `${MAIN_MODEL},${TEMPERATURE_MODEL}`,
  current: 'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,is_day',
  hourly: 'temperature_2m,apparent_temperature,precipitation_probability,cloud_cover,weather_code,is_day',
  daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,sunrise,sunset',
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
async function getScanTimes(layer) {
  const res = await get(`${radarUrl(layer)}?service=WMS&version=1.3.0&request=GetCapabilities`);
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

// --- Radar colors ----------------------------------------------------------

// NOAA only serves pictures, so intensity is read back from the picture's color.
// This is NOAA's scale from -26 to 71 dBZ, one color per dBZ.
const NOAA_MIN_DBZ = -26;
const NOAA_SCALE = (
  '908672 918969 938c60 958f57 999458 9e9a61 a4a16b a9a874 afaf7e b5b587 bbbc91 c2c39b c8caa5 ced0af '
  + 'ced1b4 c7cbb4 c1c5b4 babfb4 b3b9b4 adb3b4 a7aeb4 a2a8b4 9ca3b5 969db4 8f97b4 858fb1 7b88ae 7181ac '
  + '687aa9 5f73a7 596fa5 536aa3 4c65a2 46609f 4566a4 4b75ad 5085b7 5595c0 5ba5ca 5cb1ca 5ab9c1 58c1b8 '
  + '55c9af 53d2a6 4bd694 3dd677 30d65b 22d63e 15d622 0dce13 0dbe12 0caf11 0c9f10 0b8f0f 0b840e 0a7b0d '
  + '0a730c 096a0a 096209 216b08 538506 84a004 b5ba03 e6d401 fddd04 f8d30d f4ca17 f0c120 ecb829 ecb229 '
  + 'f0b220 f4b217 f9b10e fcb104 f50101 e30405 d00808 bd0b0b ab0e0f a30e0f a60b0c a90808 ac0505 af0101 '
  + 'fcf1ff f6d5fe f1b9fd eb9dfc e682fc e574fc eb74fd f174fd f675fe fc74fe a300f8 9300ef 8200e7 7100de'
).split(' ').map(hexToRgb);
const NOAA_TYPES = ['0450a4', 'c8c8c8', 'ff3232', '960096', '6effff', '00f900', '009700'].map(hexToRgb);
const SNOW = 1; // position of snow in NOAA_TYPES; everything else is drawn as rain

// Our colors, as [dBZ, color]. Echoes under MIN_DBZ rarely reach the ground.
const MIN_DBZ = 5;
const RAIN_COLORS = [[5, '93d993'], [20, '3dbb4c'], [30, '137a2b'], [36, 'e8d022'], [44, 'f08c1a'], [50, 'd9261c'], [60, '96106e']];
const SNOW_COLORS = [[5, '9ad4f0'], [15, '5aaeea'], [25, '2a78d4'], [35, '1b479f'], [45, '1a1f66']];

function hexToRgb(hex) {
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

function nearestColor(palette, r, g, b) {
  let best = 0;
  let bestDistance = Infinity;
  palette.forEach(([pr, pg, pb], i) => {
    const distance = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
    if (distance < bestDistance) { best = i; bestDistance = distance; }
  });
  return best;
}

// One color per whole dBZ, blended between the stops.
function buildRamp(stops) {
  return Array.from({ length: 80 }, (_, dbz) => {
    const next = stops.findIndex(([at]) => at >= dbz);
    if (next === 0) return hexToRgb(stops[0][1]);
    if (next === -1) return hexToRgb(stops.at(-1)[1]);
    const [from, a] = stops[next - 1];
    const [to, b] = stops[next];
    const mix = (dbz - from) / (to - from);
    const end = hexToRgb(b);
    return hexToRgb(a).map((v, i) => Math.round(v + (end[i] - v) * mix));
  });
}
const RAIN_RAMP = buildRamp(RAIN_COLORS);
const SNOW_RAMP = buildRamp(SNOW_COLORS);
const cssScale = (stops) => `background:linear-gradient(90deg,${stops.map(([, c]) => `#${c}`).join()})`;

// Tiles use few distinct colors, so remember each answer.
const dbzCache = new Map();
const snowCache = new Map();
function remember(cache, r, g, b, compute) {
  const key = (r << 16) | (g << 8) | b;
  if (!cache.has(key)) cache.set(key, compute());
  return cache.get(key);
}
const readDbz = (r, g, b) => remember(dbzCache, r, g, b, () => nearestColor(NOAA_SCALE, r, g, b) + NOAA_MIN_DBZ);
const readSnow = (r, g, b) => remember(snowCache, r, g, b, () => nearestColor(NOAA_TYPES, r, g, b) === SNOW);

const BLOCK = 8; // pixels per cell when looking for the nearest known type

const blockAt = (i, size) => Math.floor(Math.floor(i / size) / BLOCK) * (size / BLOCK)
  + Math.floor((i % size) / BLOCK);

// For each block of the type picture: 1 snow, 0 rain, -1 nothing anywhere.
// Blocks with no type take it from the nearest block that has one.
function nearestTypes(types, size) {
  const n = size / BLOCK;
  const votes = new Int32Array(n * n);
  const grid = new Int8Array(n * n).fill(-1);
  const seen = new Uint8Array(n * n);
  for (let i = 0; i < size * size; i += 1) {
    if (!types[i * 4 + 3]) continue;
    const cell = blockAt(i, size);
    votes[cell] += readSnow(types[i * 4], types[i * 4 + 1], types[i * 4 + 2]) ? 1 : -1;
    seen[cell] = 1;
  }
  const queue = [];
  seen.forEach((yes, cell) => { if (yes) { grid[cell] = votes[cell] > 0 ? 1 : 0; queue.push(cell); } });
  for (let q = 0; q < queue.length; q += 1) {
    const cell = queue[q];
    const x = cell % n;
    for (const next of [x > 0 && cell - 1, x < n - 1 && cell + 1, cell >= n && cell - n, cell < n * n - n && cell + n]) {
      if (next !== false && grid[next] === -1) { grid[next] = grid[cell]; queue.push(next); }
    }
  }
  return grid;
}

// Hide echoes too faint to matter. Returns whether anything is left.
function hideFaint(pixels) {
  let any = false;
  for (let at = 0; at < pixels.length; at += 4) {
    if (!pixels[at + 3]) continue;
    if (readDbz(pixels[at], pixels[at + 1], pixels[at + 2]) < MIN_DBZ) pixels[at + 3] = 0;
    else any = true;
  }
  return any;
}

// Recolor an intensity picture in place, using the matching type picture.
function mergeRadar(pixels, types, size) {
  let grid = null; // only worked out if needed
  for (let i = 0; i < size * size; i += 1) {
    const at = i * 4;
    if (!pixels[at + 3]) continue;
    let snow;
    if (types[at + 3]) {
      snow = readSnow(types[at], types[at + 1], types[at + 2]);
    } else {
      grid ??= nearestTypes(types, size);
      snow = grid[blockAt(i, size)] === 1;
    }
    const dbz = readDbz(pixels[at], pixels[at + 1], pixels[at + 2]);
    [pixels[at], pixels[at + 1], pixels[at + 2]] = (snow ? SNOW_RAMP : RAIN_RAMP)[dbz];
  }
}

// OpenStreetMap shades forests and parks green, which looks like weather or
// terrain here. Repaint anything green as plain land, keeping lines and labels
// drawn over it.
const LAND = [242, 239, 233];
const FOREST_GREEN = 209; // green level of OSM's darkest common fill

function flattenGreens(data) {
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    if (g <= r || g <= b) continue;
    const shade = Math.min(1, g / FOREST_GREEN);
    for (let c = 0; c < 3; c++) data[i + c] = LAND[c] * shade;
  }
}

const PlainMap = L.GridLayer.extend({
  createTile({ x, y, z }, done) {
    const tile = document.createElement('canvas');
    tile.width = tile.height = 256;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const context = tile.getContext('2d', { willReadFrequently: true });
      context.drawImage(img, 0, 0);
      const image = context.getImageData(0, 0, 256, 256);
      flattenGreens(image.data);
      context.putImageData(image, 0, 0);
      done(null, tile);
    };
    img.onerror = () => done(new Error('Map tile failed'), tile);
    img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
    return tile;
  },
});

// A square around the center, as map meters for NOAA and as Leaflet bounds.
function createArea({ miles, size, wide = false }) {
  const { x, y } = L.CRS.EPSG3857.project(L.latLng(CENTER));
  const half = (miles * MILE) / Math.cos((CENTER[0] * Math.PI) / 180);
  const corner = (dx, dy) => L.CRS.EPSG3857.unproject(L.point(x + dx, y + dy));
  return {
    size,
    wide,
    bbox: [x - half, y - half, x + half, y + half].map(Math.round).join(),
    bounds: L.latLngBounds(corner(-half, -half), corner(half, half)),
    layers: new Map(), // timestamp -> L.ImageOverlay
    refreshing: false,
  };
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timeout = setTimeout(() => { img.src = ''; reject(new Error('Radar image timed out')); }, IMAGE_TIMEOUT_MS);
    img.crossOrigin = 'anonymous'; // needed to read the pixels
    img.onload = () => { clearTimeout(timeout); resolve(img); };
    img.onerror = () => { clearTimeout(timeout); reject(new Error('Radar image failed')); };
    img.src = url;
  });
}

async function fetchRadarPixels(layer, ts, { bbox, size }) {
  const img = await loadImage(`${radarUrl(layer)}?` + new URLSearchParams({
    service: 'WMS', version: '1.1.1', request: 'GetMap', layers: layer, styles: '',
    format: 'image/png', transparent: true, srs: 'EPSG:3857', width: size, height: size,
    time: new Date(ts).toISOString(), bbox,
  }));
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(img, 0, 0);
  return { canvas, context, image: context.getImageData(0, 0, size, size) };
}

const EMPTY_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

// The address of a finished, recolored picture for one frame.
async function buildRadarImage(ts, typeTs, area) {
  const getType = () => fetchRadarPixels(TYPE, typeTs, area);
  // It is nearly always raining somewhere in the wide area, so get both at once.
  // At home it is often dry, and then the type is not needed.
  const [{ canvas, context, image }, early] = await Promise.all([
    fetchRadarPixels(INTENSITY, ts, area),
    area.wide ? getType() : null,
  ]);
  if (!hideFaint(image.data)) return EMPTY_IMAGE;
  mergeRadar(image.data, (early ?? await getType()).image.data, area.size);
  context.putImageData(image, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve));
  return URL.createObjectURL(blob);
}

// --- Radar -----------------------------------------------------------------

function radar() {
  // Leaflet objects stay out of Alpine's reactive state; proxies break them.
  let map, dot, home, wide, timer, retry;
  let area; // the one on screen: home or wide
  let retryMs = RETRY_MS;

  return {
    frames: [],   // [{ ts, ready }], oldest first
    shown: null,  // timestamp of the frame on screen
    playing: true,
    rainScale: cssScale(RAIN_COLORS),
    snowScale: cssScale(SNOW_COLORS),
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
        // Let a pinch stop close to where the fingers do, not at the next whole zoom.
        zoomSnap: touch ? 0.25 : 1,
        bounceAtZoomLimits: false,
        scrollWheelZoom: false,
        fadeAnimation: false,
        zoomControl: false,
        maxBoundsViscosity: 1,
        maxZoom: 12,
      });
      map.attributionControl.setPrefix(false);
      L.control.zoom({ position: 'bottomright' }).addTo(map);
      const start = L.latLng(CENTER).toBounds(VIEW_RADIUS_MILES * 2 * MILE);
      map.setView(CENTER, Math.floor(map.getBoundsZoom(start))); // whole zooms are sharpest
      new PlainMap({
        className: 'base',
        maxZoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Radar: <a href="https://www.weather.gov/">NOAA/NWS</a>',
      }).addTo(map);

      dot = L.circleMarker(CENTER, {
        radius: 7, color: '#fff', weight: 3, fillColor: '#1769e0', fillOpacity: 1, interactive: false,
      }).addTo(map);

      home = createArea(HOME_AREA);
      wide = createArea(WIDE_AREA);
      area = home;
      map.setMaxBounds(wide.bounds);
      const fit = () => {
        map.invalidateSize();
        // Stop zooming out before the view is bigger than the radar.
        map.setMinZoom(Math.max(6, map.getBoundsZoom(wide.bounds, true)));
      };
      fit();
      new ResizeObserver(fit).observe(map.getContainer());
      map.on('moveend', () => this.pickArea());

      // Leaflet ignores a pinch when the second finger lands outside the map,
      // which is easy to do on a phone. Pass those along. (Leaflet is pinned to
      // 1.9.4, so using its internal handler is safe.)
      const box = map.getContainer();
      document.addEventListener('touchstart', (e) => {
        const [first, second] = e.touches;
        if (second && box.contains(first.target) && !box.contains(second.target)) {
          map.touchZoom._onTouchStart(e);
        }
      }, { passive: false });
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

    pickArea() {
      const next = home.bounds.contains(map.getBounds()) ? home : wide;
      if (next === area) return;
      area.layers.get(this.shown)?.setOpacity(0);
      area = next;
      this.shown = null;
      this.error = '';
      this.frames = [...area.layers.keys()].sort((a, b) => a - b).map((ts) => ({ ts, ready: true }));
      this.show(this.newest);
      this.refresh();
    },

    async refresh() {
      // The view can switch areas while this waits, so hold on to this one.
      const target = area;
      const { layers } = target;
      const onScreen = () => target === area;
      if (target.refreshing) return;
      target.refreshing = true;
      this.now = Date.now();
      try {
        const [times, typeTimes] = await Promise.all([getScanTimes(INTENSITY), getScanTimes(TYPE)]);
        const wanted = pickFrames(times);
        // The two layers are scanned separately, so pair each frame with the closest type.
        const typeFor = (ts) => typeTimes.reduce((a, b) => (Math.abs(b - ts) < Math.abs(a - ts) ? b : a));

        const missing = wanted.filter((ts) => !layers.has(ts)).reverse(); // newest first
        const listFrames = () => {
          if (!onScreen()) return;
          this.frames = [...new Set([...layers.keys(), ...wanted])]
            .sort((a, b) => a - b)
            .map((ts) => ({ ts, ready: layers.has(ts) }));
        };
        listFrames();

        const worker = async () => {
          while (missing.length && onScreen()) {
            const ts = missing.shift();
            await this.loadFrame(ts, typeFor(ts), target);
            listFrames();
          }
        };
        await Promise.all(Array.from({ length: PARALLEL_FRAMES }, worker));
        if (!onScreen()) return;

        // Drop expired frames only once there is something newer to show.
        if (wanted.some((ts) => layers.has(ts))) {
          for (const [ts, layer] of layers) {
            if (!wanted.includes(ts)) this.dropFrame(ts, layers);
          }
          this.frames = this.frames.filter((f) => layers.has(f.ts));
          if (!layers.has(this.shown)) this.show(this.newest);
        }
        const failed = wanted.filter((ts) => !layers.has(ts)).length;
        this.error = !failed ? ''
          : failed === wanted.length ? 'Radar images are not loading right now. Trying again shortly.'
          : `${failed} of ${wanted.length} radar frames did not load. Trying again shortly.`;
      } catch (err) {
        if (!onScreen()) return;
        console.warn('Radar refresh failed:', err);
        this.error = this.newest
          ? 'Radar could not be updated. Showing the last frames received.'
          : 'Radar is unavailable right now. Trying again shortly.';
      } finally {
        target.refreshing = false;
        if (onScreen()) clearTimeout(retry);
        if (onScreen() && this.error) {
          retry = setTimeout(() => this.refresh(), retryMs);
          retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
        } else if (onScreen()) {
          retryMs = RETRY_MS;
        }
      }
    },

    // Preload one frame invisibly. A frame missing either picture is left out,
    // because it could look like "no rain here" or show snow as rain.
    async loadFrame(ts, typeTs, target) {
      try {
        const url = await buildRadarImage(ts, typeTs, target);
        const layer = L.imageOverlay(url, target.bounds, { opacity: 0, className: 'rain', interactive: false });
        await new Promise((resolve, reject) => {
          layer.on('load', resolve).on('error', reject).addTo(map);
        });
        target.layers.set(ts, layer);
        if (target !== area) return;
        const frame = this.frames.find((f) => f.ts === ts);
        if (frame) frame.ready = true;
        if (this.shown === null || !this.playing) this.show(this.newest);
      } catch (err) {
        console.warn('Radar frame failed:', err);
      }
    },

    dropFrame(ts, layers) {
      const layer = layers.get(ts);
      layer.remove();
      layers.delete(ts);
      URL.revokeObjectURL(layer._url);
    },

    show(ts) {
      if (ts === null) return;
      area.layers.get(ts)?.setOpacity(0.75);
      if (this.shown !== ts) area.layers.get(this.shown)?.setOpacity(0);
      this.shown = ts;
    },

    tick() {
      clearTimeout(timer);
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
      rain: `Precip ${hourly.precipitation_probability[i] ?? '–'}%`,
      cloud: `Clouds ${hourly.cloud_cover[i] ?? '–'}%`,
    })),
  };
}

const skyCode = (clouds) => (clouds < 15 ? 0 : clouds < 40 ? 1 : clouds < 75 ? 2 : 3);

// Open-Meteo labels a day by its worst hour, so one overcast hour makes it "Cloudy".
// For dry days, use the average cloud cover from 8 AM to 6 PM instead.
function dayCode(code, clouds) {
  const daytime = clouds.slice(8, 18).filter((c) => c != null);
  if (code > 3 || !daytime.length) return code;
  return skyCode(daytime.reduce((sum, c) => sum + c, 0) / daytime.length);
}

// --- Chance of precipitation -----------------------------------------------

// For about the next day and a half each hour has its own chance, and showing
// only the highest one understates the odds of rain at some point. Combining the
// peak of each 6-hour block matched a year of Greensboro rain days much better.
// Further out, each number already covers 6 hours, so the highest one is right.
const HOURLY_CHANCES = 30; // hours ahead that are safely in the hourly part

function chanceOver(hourly, from, to, now) {
  let dry = 1;
  let later = 0;
  for (let start = from - (from % 6); start < to; start += 6) {
    const block = hourly.precipitation_probability.slice(Math.max(start, from), Math.min(start + 6, to));
    const peak = Math.max(0, ...block.map((chance) => chance ?? 0));
    if (start - now < HOURLY_CHANCES) dry *= 1 - peak / 100;
    else later = Math.max(later, peak);
  }
  return Math.max(Math.round((1 - dry) * 100), later);
}

// --- Today and tonight -----------------------------------------------------

const LIKELY = 50;   // percent chance to call it likely
const POSSIBLE = 20; // below this, treat it as dry
const isWet = (code) => code >= 51;
const isSnow = (code) => [71, 73, 75, 77, 85, 86].includes(code);
const isIcy = (code) => [56, 57, 66, 67].includes(code);

function precipitationName(hours) {
  const wet = hours.filter((h) => isWet(h.code));
  if (wet.some((h) => isIcy(h.code))) return 'Freezing rain';
  const snow = wet.filter((h) => isSnow(h.code)).length;
  if (snow && snow < wet.length) return 'Rain and snow';
  if (snow) return 'Snow';
  if (wet.some((h) => h.code >= 95)) return 'Storms';
  if (!wet.length && hours.every((h) => h.temp <= 32)) return 'Snow';
  return 'Rain';
}

// One line on when to expect precipitation, like "Rain likely 9 PM to 2 AM".
function describeTiming(hours, chance, isDay, underWay) {
  if (chance < POSSIBLE) {
    const span = !isDay ? 'all night' : underWay ? 'for the rest of the day' : 'all day';
    return `${chance < 10 ? 'Dry' : 'Probably dry'} ${span}`;
  }
  const likely = chance >= LIKELY;
  // The combined chance can be higher than any single hour. Then name the hours
  // closest to the peak.
  const level = likely ? LIKELY : POSSIBLE;
  const peak = Math.max(...hours.map((h) => h.chance));
  const matches = hours.filter((h) => h.chance >= (peak >= level ? level : peak * 0.6));
  const name = precipitationName(matches);
  const what = likely ? `${name} likely` : `Chance of ${name.toLowerCase()}`;

  // Join matching hours into stretches, ignoring breaks of an hour or two.
  const stretches = [];
  for (const h of matches) {
    const at = hours.indexOf(h);
    const last = stretches.at(-1);
    if (last && at - last.to <= 3) last.to = at;
    else stretches.push({ from: at, to: at });
  }
  const from = stretches[0].from;
  const to = stretches.at(-1).to;
  const end = hours.length - 1;
  const name12 = (i) => hours[i].name;
  if (peak < level) { // the odds add up, but no single hour stands out
    return `${what} ${from === 0 && to === end ? 'at some point'
      : from === to ? `around ${name12(from)}`
      : from === 0 ? `sometime before ${name12(to)}`
      : to === end ? `sometime after ${name12(from)}`
      : `sometime ${name12(from)} to ${name12(to)}`}`;
  }
  const when = from === 0 && to === end ? (isDay ? (underWay ? 'for the rest of the day' : 'all day') : 'all night')
    : from === to ? `around ${name12(from)}`
    : from === 0 ? `until ${name12(to)}`
    : to === end ? `after ${name12(from)}`
    : `${name12(from)} to ${name12(to)}`;
  return `${what} ${stretches.length > 1 ? 'on and off ' : ''}${when}`;
}

// The rest of this half of the day, then the next one. Days run 6 AM to 6 PM.
function shapePeriods(hourly, now) {
  const starts = now < 6 ? [-6, 6] : now < 18 ? [6, 18] : [18, 30];
  const names = now < 6 ? ['Overnight', 'Today'] : now < 18 ? ['Today', 'Tonight'] : ['Tonight', 'Tomorrow'];
  return starts.map((start, n) => {
    const isDay = start % 24 === 6;
    const hours = [];
    for (let i = Math.max(start, now); i < start + 12; i++) {
      hours.push({
        name: localTime(hourly.time[i], { hour: 'numeric' }),
        code: hourly.weather_code[i],
        clouds: hourly.cloud_cover[i],
        chance: hourly.precipitation_probability[i] ?? 0,
        temp: hourly.temperature_2m[i],
      });
    }
    // The coldest hour is often just after 6 AM, so let nights run a bit longer.
    const temps = hourly.temperature_2m.slice(Math.max(start, 0), start + (isDay ? 13 : 14)).filter((t) => t !== null);
    const chance = chanceOver(hourly, Math.max(start, now), start + 12, now);
    const wet = hours.map((h) => h.code).filter(isWet);
    const foggy = hours.filter((h) => h.code === 45 || h.code === 48).length > hours.length / 2;
    const clouds = hours.reduce((sum, h) => sum + (h.clouds ?? 0), 0) / hours.length;
    const code = chance >= POSSIBLE && wet.length ? Math.max(...wet)
      : chance >= LIKELY ? (precipitationName(hours) === 'Snow' ? 71 : 61)
      : foggy ? 45 : skyCode(clouds);
    return {
      name: names[n],
      ...describe(code, isDay ? 1 : 0),
      temp: `${isDay ? 'High' : 'Low'} ${Math.round(isDay ? Math.max(...temps) : Math.min(...temps))}°`,
      chance,
      timing: describeTiming(hours, chance, isDay, now > start),
    };
  });
}

// Merge the two models into one plain forecast. Where the temperature model has
// a gap, the main model fills it.
function blendModels({ current, hourly, daily }) {
  const merge = (group) => {
    const merged = { time: group.time };
    for (const key of Object.keys(group)) {
      if (!key.endsWith(`_${MAIN_MODEL}`)) continue;
      const name = key.slice(0, -MAIN_MODEL.length - 1);
      const better = name.includes('temperature') ? group[`${name}_${TEMPERATURE_MODEL}`] : null;
      merged[name] = group[key].map((v, i) => better?.[i] ?? v);
    }
    return merged;
  };
  const hours = merge(hourly);

  // "Current" only comes from the main model, so read the temperature for this
  // minute off the merged hours to match the rest of the page.
  const at = hours.time.indexOf(current.time.slice(0, 13) + ':00');
  const part = Number(current.time.slice(14, 16)) / 60;
  const now = { ...current };
  for (const name of ['temperature_2m', 'apparent_temperature']) {
    const from = hours[name][at];
    const to = hours[name][at + 1] ?? from;
    if (from != null) now[name] = from + (to - from) * part;
  }
  return { current: now, hourly: hours, daily: merge(daily) };
}

function shapeForecast({ current, hourly, daily }) {
  const minute = { hour: 'numeric', minute: '2-digit' };
  const start = Math.max(0, hourly.time.indexOf(current.time.slice(0, 13) + ':00'));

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
    periods: shapePeriods(hourly, start),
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
    days: daily.time.map((time, i) => ({
      time,
      ...describe(dayCode(daily.weather_code[i], hourly.cloud_cover.slice(i * 24, i * 24 + 24))),
      date: localTime(time, { weekday: 'short', month: 'numeric', day: 'numeric' }).replace(',', ''),
      amount: daily.precipitation_sum[i] >= 0.005 ? daily.precipitation_sum[i].toFixed(2) : '',
      min: Math.round(daily.temperature_2m_min[i]),
      max: Math.round(daily.temperature_2m_max[i]),
      chance: chanceOver(hourly, i * 24, i * 24 + 24, start),
    })),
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
        this.data = shapeForecast(blendModels(await (await get(FORECAST_URL)).json()));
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
