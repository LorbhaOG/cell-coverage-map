/* Cell Tower Planner — Leaflet + OpenStreetMap single-page app. */

const DEFAULTS = { frequency: 1800, power: 43, height: 25, environment: 'urban' };

/* COST-231 Hata link budget (hm = 1.5 m mobile antenna). */
const MOBILE_HEIGHT_M = 1.5;
const ANTENNA_GAIN_DBI = 15;
const RX_FEED_LOSS_DB = 10 * Math.log10(1200); // dBm -> dBW reference, ~30.79 dB

const RSRP_LEVELS = [
  { rsrp: -85, color: '#16a34a' },
  { rsrp: -100, color: '#eab308' },
  { rsrp: -110, color: '#dc2626' },
];

/* Heatmap sampling grid over the current map view. */
const HEATMAP_GRID = 80;
const HEATMAP_MIN_KM = 0.02;
const HEATMAP_MAX_KM = 20;
const HEATMAP_DEBOUNCE_MS = 160;
const HEATMAP_COLORS = {
  strong: '#16a34a', // -85 dBm or better
  fair: '#eab308', // -85 to -100 dBm
  weak: '#f97316', // -100 to -110 dBm
};

const TOWER_SVG = `
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
       stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 8v14" />
    <path d="M8 22l4-5 4 5" />
    <circle cx="12" cy="5.5" r="2.5" />
  </svg>`;

/* ---------- Map ---------- */
const map = L.map('map', {
  zoomControl: false,
  minZoom: 2,
  worldCopyJump: true,
}).setView([51.505, -0.09], 12);

L.control.zoom({ position: 'bottomleft' }).addTo(map);

L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

/* ---------- State ---------- */
const towers = new Map(); // id -> tower record
let selectedId = null;
let nextId = 1;

const el = {
  panel: document.getElementById('panel'),
  emptyState: document.getElementById('emptyState'),
  towerList: document.getElementById('towerList'),
  editor: document.getElementById('editor'),
  towerName: document.getElementById('towerName'),
  coords: document.getElementById('towerCoords'),
  frequency: document.getElementById('frequency'),
  power: document.getElementById('power'),
  height: document.getElementById('height'),
  environment: document.getElementById('environment'),
  band: document.getElementById('bandValue'),
  wavelength: document.getElementById('wavelengthValue'),
  position: document.getElementById('positionValue'),
  closeBtn: document.getElementById('closeBtn'),
  deleteBtn: document.getElementById('deleteBtn'),
  toast: document.getElementById('toast'),
  heatmapToggle: document.getElementById('heatmapToggle'),
  heatmapStats: document.getElementById('heatmapStats'),
  heatmapPercent: document.getElementById('heatmapPercent'),
  weakPercent: document.getElementById('weakPercent'),
  exportBtn: document.getElementById('exportBtn'),
  importBtn: document.getElementById('importBtn'),
  importFile: document.getElementById('importFile'),
};

/* ---------- Helpers ---------- */
const num = (value) => (value === '' || value === null || Number.isNaN(Number(value)) ? null : Number(value));

function bandLabel(freq) {
  if (freq === null || freq <= 0) return '—';
  if (freq < 1000) return 'Low-band';
  if (freq < 2400) return 'Mid-band';
  if (freq < 6000) return '2.4–6 GHz';
  if (freq < 24000) return 'Upper mid-band';
  return 'mmWave';
}

function wavelengthLabel(freq) {
  if (freq === null || freq <= 0) return '—';
  const metres = 300 / freq;
  return metres >= 1 ? `${metres.toFixed(2)} m` : `${Math.round(metres * 100)} cm`;
}

function formatCoord(latlng) {
  return `${latlng.lat.toFixed(4)}, ${latlng.lng.toFixed(4)}`;
}

/* ---------- COST-231 Hata coverage ---------- */

/* L = 46.3 + 33.9log10(f) - 13.82log10(hb) - a(hm)
 *     + (44.9 - 6.55log10(hb))log10(d) + C
 * a(hm) = (1.1log10(f) - 0.7)hm - (1.56log10(f) - 0.8) */
function pathLossOffset(freq) {
  const logf = Math.log10(freq);
  const ahm = (1.1 * logf - 0.7) * MOBILE_HEIGHT_M - (1.56 * logf - 0.8);
  return { logf, ahm };
}

function environmentalOffset(env, logf) {
  if (env === 'urban') return 3;
  if (env === 'suburban') return 0;
  // Rural: use the suburban value and subtract the rural correction from L.
  return -(4.78 * logf ** 2 - 18.33 * logf + 40.94);
}

/* Fixed terms of L = K + slope * log10(d) plus the received power at 0 dB loss,
 * so a single model serves both the range rings and the heatmap. */
function linkBudget(tower) {
  const { frequency: freq, height: hb, power: txPower, environment: env } = tower;
  if (freq === null || freq <= 0 || hb === null || hb <= 0 || txPower === null) return null;

  const { logf, ahm } = pathLossOffset(freq);
  const slope = 44.9 - 6.55 * Math.log10(hb);
  if (slope <= 0) return null;

  const K = 46.3 + 33.9 * logf - 13.82 * Math.log10(hb) - ahm + environmentalOffset(env, logf);
  return { K, slope, rxPower: txPower - RX_FEED_LOSS_DB + ANTENNA_GAIN_DBI };
}

/* RSRP (dBm) at a given distance (km) from the tower. */
function rsrpAt(budget, km) {
  return budget.rxPower - (budget.K + budget.slope * Math.log10(km));
}

/* Solve L = K + slope * log10(d) for d (km) at each target RSRP. */
function coverageCircles(tower) {
  const budget = linkBudget(tower);
  if (!budget) return [];

  const { K, slope, rxPower } = budget;

  return RSRP_LEVELS.map(({ rsrp, color }) => {
    const allowedLoss = rxPower - rsrp; // L at the cell edge
    const logD = (allowedLoss - K) / slope;
    if (!Number.isFinite(logD) || logD > 4) return null; // beyond ~10,000 km
    const km = 10 ** logD;
    return km > 0 ? { rsrp, color, km } : null;
  }).filter(Boolean);
}

function updateCoverage(tower) {
  tower.circles.clearLayers();
  scheduleHeatmap();

  // Largest circle first so the stronger-signal circles layer on top.
  coverageCircles(tower)
    .sort((a, b) => b.km - a.km)
    .forEach(({ rsrp, color, km }) => {
      L.circle(tower.latlng, {
        radius: km * 1000,
        color,
        weight: 1.5,
        opacity: 0.85,
        fillColor: color,
        fillOpacity: 0.1,
        interactive: false,
      }).addTo(tower.circles);
    });
}

function tooltipHtml(tower) {
  const rows = [];
  if (tower.frequency !== null) rows.push(`${tower.frequency} MHz`);
  if (tower.power !== null) rows.push(`${tower.power} dBm`);
  if (tower.height !== null) rows.push(`${tower.height} m`);
  return `<strong>${tower.name}</strong>${rows.length ? `<br><span>${rows.join(' · ')}</span>` : ''}`;
}

let toastTimer;
function showToast(message) {
  el.toast.textContent = message;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2200);
}

/* ---------- Towers ---------- */
function createTower(latlng, data = {}) {
  const id = nextId++;
  const tower = {
    id,
    name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : `Site ${id}`,
    latlng: L.latLng(latlng),
    frequency: data.frequency ?? DEFAULTS.frequency,
    power: data.power ?? DEFAULTS.power,
    height: data.height ?? DEFAULTS.height,
    environment: data.environment ?? DEFAULTS.environment,
    marker: null,
    circles: L.layerGroup().addTo(map),
  };

  const icon = L.divIcon({
    className: 'tower-icon',
    html: `<div class="tower-pin">${TOWER_SVG}</div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 30],
  });

  const marker = L.marker(latlng, {
    icon,
    riseOnHover: true,
    title: tower.name,
    alt: `${tower.name} cell tower`,
  }).addTo(map);

  marker.bindTooltip(tooltipHtml(tower), {
    direction: 'top',
    offset: [0, -30],
    opacity: 1,
    className: 'tower-tooltip',
  });

  marker.on('click', () => selectTower(id));
  tower.marker = marker;

  towers.set(id, tower);
  updateCoverage(tower);
  return tower;
}

function addTower(latlng) {
  const tower = createTower(latlng);
  selectTower(tower.id);
  showToast(`${tower.name} added — click the map to add another`);
}

function selectTower(id) {
  selectedId = id;
  const tower = towers.get(id);

  towers.forEach((t) => {
    const selected = t.id === id;
    const node = t.marker.getElement();
    if (node) node.classList.toggle('selected', selected);
    t.marker.setZIndexOffset(selected ? 1000 : 0);
  });

  if (!tower) {
    renderEmptyState();
    return;
  }

  el.emptyState.hidden = true;
  el.editor.hidden = false;

  el.towerName.textContent = tower.name;
  el.coords.textContent = formatCoord(tower.latlng);
  el.frequency.value = tower.frequency ?? '';
  el.power.value = tower.power ?? '';
  el.height.value = tower.height ?? '';
  el.environment.value = tower.environment;
  updateSummary(tower);

  if (map.getSize().x > 720) {
    map.panInside(tower.latlng, { paddingTopLeft: [20, 20], paddingBottomRight: [380, 20] });
  }
}

function updateTower(id, field, rawValue) {
  const tower = towers.get(id);
  if (!tower) return;
  tower[field] = num(rawValue);
  tower.marker.setTooltipContent(tooltipHtml(tower));
  updateSummary(tower);
  updateCoverage(tower);
  renderTowerList();
}

function updateSummary(tower) {
  el.band.textContent = bandLabel(tower.frequency);
  el.wavelength.textContent = wavelengthLabel(tower.frequency);
  el.position.textContent = formatCoord(tower.latlng);
}

function destroyTower(id) {
  const tower = towers.get(id);
  if (!tower) return null;
  map.removeLayer(tower.marker);
  tower.circles.clearLayers();
  map.removeLayer(tower.circles);
  towers.delete(id);
  if (selectedId === id) selectedId = null;
  return tower;
}

function removeTower(id) {
  const tower = destroyTower(id);
  if (!tower) return;
  scheduleHeatmap();
  renderEmptyState();
  showToast(`${tower.name} deleted`);
}

/* ---------- Export / import ---------- */
function exportTowers() {
  if (towers.size === 0) {
    showToast('Add a tower before exporting');
    return;
  }

  const payload = {
    app: 'cell-tower-planner',
    version: 1,
    exportedAt: new Date().toISOString(),
    towers: [...towers.values()].map((tower) => ({
      name: tower.name,
      lat: Number(tower.latlng.lat.toFixed(6)),
      lng: Number(tower.latlng.lng.toFixed(6)),
      frequency: tower.frequency,
      power: tower.power,
      height: tower.height,
      environment: tower.environment,
    })),
  };

  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `cell-towers-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  showToast(`${towers.size} tower${towers.size === 1 ? '' : 's'} exported`);
}

const ENVIRONMENTS = ['urban', 'suburban', 'rural'];

/* Accept the export shape (or a bare array) and coerce each entry. */
function normalizeImportedTower(entry) {
  if (!entry || typeof entry !== 'object') return null;

  const lat = num(entry.lat ?? entry.latitude);
  const lng = num(entry.lng ?? entry.lon ?? entry.longitude);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;

  const frequency = num(entry.frequency);
  const power = num(entry.power);
  const height = num(entry.height);

  return {
    lat,
    lng,
    name: typeof entry.name === 'string' ? entry.name : null,
    frequency: frequency !== null && frequency > 0 ? frequency : DEFAULTS.frequency,
    power: power !== null ? power : DEFAULTS.power,
    height: height !== null && height > 0 ? height : DEFAULTS.height,
    environment: ENVIRONMENTS.includes(entry.environment) ? entry.environment : DEFAULTS.environment,
  };
}

function loadTowers(records) {
  [...towers.keys()].forEach(destroyTower);
  selectedId = null;

  let first = null;
  records.forEach((record) => {
    const tower = createTower([record.lat, record.lng], record);
    first = first || tower;
  });

  if (first) {
    selectTower(first.id);
    renderTowerList();
  } else {
    renderEmptyState();
  }
  scheduleHeatmap();

  showToast(`${records.length} tower${records.length === 1 ? '' : 's'} imported`);
}

async function importTowers(file) {
  let records;
  try {
    const parsed = JSON.parse(await file.text());
    const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.towers) ? parsed.towers : null;
    if (!list) throw new Error('Unrecognised tower file');
    records = list.map(normalizeImportedTower).filter(Boolean);
  } catch {
    showToast('Import failed — that file is not a valid tower export');
    return;
  }

  if (records.length === 0) {
    showToast('No usable towers found in that file');
    return;
  }

  loadTowers(records);
}

function clearSelection() {
  selectedId = null;
  towers.forEach((t) => {
    const node = t.marker.getElement();
    if (node) node.classList.remove('selected');
    t.marker.setZIndexOffset(0);
  });
  renderEmptyState();
}

/* ---------- Panel rendering ---------- */
function renderEmptyState() {
  el.editor.hidden = true;
  el.emptyState.hidden = false;
  renderTowerList();
}

function renderTowerList() {
  el.towerList.innerHTML = '';
  towers.forEach((tower) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.innerHTML = `
      <span class="dot"></span>
      <span class="name"></span>
      <span class="meta"></span>`;
    btn.querySelector('.name').textContent = tower.name;
    btn.querySelector('.meta').textContent =
      tower.frequency !== null ? `${tower.frequency} MHz` : 'No frequency';
    btn.addEventListener('click', () => selectTower(tower.id));
    li.appendChild(btn);
    el.towerList.appendChild(li);
  });
}

/* ---------- Heatmap ---------- */
const heatCanvas = L.DomUtil.create('canvas', 'heatmap-canvas');
heatCanvas.width = HEATMAP_GRID;
heatCanvas.height = HEATMAP_GRID;
heatCanvas.setAttribute('aria-hidden', 'true');

const HeatLayer = L.Layer.extend({
  onAdd(map) {
    this._map = map;
    map.getPanes().overlayPane.appendChild(heatCanvas);
    this.reposition();
  },

  onRemove(map) {
    if (heatCanvas.parentNode) heatCanvas.parentNode.removeChild(heatCanvas);
    const ctx = heatCanvas.getContext('2d');
    ctx.clearRect(0, 0, HEATMAP_GRID, HEATMAP_GRID);
    this._map = null;
    return this;
  },

  getEvents() {
    return { moveend: this.reposition, zoomend: this.reposition, resize: this.reposition };
  },

  /* Pin the grid canvas to the current viewport in layer coordinates. */
  reposition() {
    if (!this._map) return this;
    const size = this._map.getSize();
    L.DomUtil.setPosition(heatCanvas, this._map.containerPointToLayerPoint([0, 0]));
    heatCanvas.style.width = `${size.x}px`;
    heatCanvas.style.height = `${size.y}px`;
    return this;
  },
});

const heatLayer = new HeatLayer();
let heatTimer = null;

function heatColor(rsrp) {
  if (rsrp === null || rsrp < -110) return null;
  if (rsrp >= -85) return HEATMAP_COLORS.strong;
  if (rsrp >= -100) return HEATMAP_COLORS.fair;
  return HEATMAP_COLORS.weak;
}

function setHeatStats(percent, weakPercent) {
  el.heatmapPercent.textContent = `${percent.toFixed(1)}%`;
  el.weakPercent.textContent = `${weakPercent.toFixed(1)}%`;
}

function drawHeatmap() {
  const ctx = heatCanvas.getContext('2d');
  ctx.clearRect(0, 0, HEATMAP_GRID, HEATMAP_GRID);

  const sites = [];
  towers.forEach((tower) => {
    const budget = linkBudget(tower);
    if (budget) sites.push({ latlng: tower.latlng, ...budget });
  });

  const size = map.getSize();
  const cellW = size.x / HEATMAP_GRID;
  const cellH = size.y / HEATMAP_GRID;
  let coveredCells = 0;
  let weakCells = 0;

  for (let row = 0; row < HEATMAP_GRID; row++) {
    for (let col = 0; col < HEATMAP_GRID; col++) {
      const latlng = map.containerPointToLatLng([
        (col + 0.5) * cellW,
        (row + 0.5) * cellH,
      ]);

      let best = null;
      for (const site of sites) {
        const metres = site.latlng.distanceTo(latlng);
        if (metres > HEATMAP_MAX_KM * 1000) continue; // no coverage this far out
        const km = Math.max(metres / 1000, HEATMAP_MIN_KM); // avoid log10(0)
        const rsrp = rsrpAt(site, km);
        if (best === null || rsrp > best) best = rsrp;
      }

      const color = best === null ? null : heatColor(best);
      if (!color) continue;
      coveredCells += 1;
      if (best < -100) weakCells += 1; // -110 dBm up to -100 dBm
      ctx.fillStyle = color;
      ctx.fillRect(col, row, 1, 1);
    }
  }

  const cells = HEATMAP_GRID * HEATMAP_GRID;
  setHeatStats((coveredCells / cells) * 100, (weakCells / cells) * 100);
}

function scheduleHeatmap() {
  if (!el.heatmapToggle.checked) return;
  clearTimeout(heatTimer);
  heatTimer = setTimeout(() => {
    if (el.heatmapToggle.checked) drawHeatmap();
  }, HEATMAP_DEBOUNCE_MS);
}

/* ---------- Events ---------- */
map.on('click', (e) => {
  addTower(e.latlng);
});

el.editor.addEventListener('submit', (e) => e.preventDefault());

el.closeBtn.addEventListener('click', clearSelection);

el.deleteBtn.addEventListener('click', () => {
  if (selectedId !== null) removeTower(selectedId);
});

[
  ['frequency', el.frequency],
  ['power', el.power],
  ['height', el.height],
].forEach(([field, input]) => {
  input.addEventListener('input', () => {
    if (selectedId !== null) updateTower(selectedId, field, input.value);
  });
});

el.environment.addEventListener('change', () => {
  const tower = towers.get(selectedId);
  if (!tower) return;
  tower.environment = el.environment.value;
  updateCoverage(tower);
  renderTowerList();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selectedId !== null) clearSelection();
});

el.exportBtn.addEventListener('click', exportTowers);

el.importBtn.addEventListener('click', () => el.importFile.click());

el.importFile.addEventListener('change', () => {
  const file = el.importFile.files && el.importFile.files[0];
  if (file) importTowers(file);
  el.importFile.value = ''; // allow re-importing the same file
});

el.heatmapToggle.addEventListener('change', () => {
  const enabled = el.heatmapToggle.checked;
  el.heatmapStats.hidden = !enabled;
  clearTimeout(heatTimer);

  if (enabled) {
    heatLayer.addTo(map);
    heatLayer.reposition();
    drawHeatmap();
  } else {
    heatLayer.remove();
  }
});

map.on('moveend', scheduleHeatmap);
map.on('resize', scheduleHeatmap);

renderEmptyState();
