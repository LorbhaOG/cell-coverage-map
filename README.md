# Cell Tower Planner

A single-page, no-build web app for sketching outdoor cell-tower coverage on an OpenStreetMap
basemap. Click the map to drop a tower, adjust its radio parameters in the side panel, and see
COST-231 Hata range rings plus an optional RSRP heatmap of the current view — all computed in the
browser.

Everything is static HTML/CSS/JavaScript: there is no bundler, package manager, backend, or data
store. Towers live in memory and can be saved to / loaded from a JSON file.

## Features

- **Click to place** a tower anywhere on the map; drag nothing, no coordinates to type.
- **Per-tower parameters** — frequency (MHz), Tx power (dBm), antenna height (m), and environment
  (urban, suburban, rural). Edits apply immediately.
- **Range rings** at the RSRP thresholds below, redrawn live as parameters change.
- **RSRP heatmap** of the current map view on an 80 × 80 sampling grid, blended over the tiles at
  50 % opacity, with a stats box showing the share of the view covered and the share that is only
  weak signal.
- **Export / Import** the full site list as JSON.
- Responsive layout: the panel becomes a bottom sheet on narrow screens.

## How to run

The app is a plain static site. Serve the folder with any static file server and open the page:

```bash
cd cell-tower-planner
python -m http.server 8000
# then open http://localhost:8000
```

Any equivalent works (`npx serve`, nginx, GitHub Pages, ...). You can also open `index.html`
directly from disk in most browsers, but a local server avoids file-URL quirks.

Requirements: a modern browser with canvas support and an internet connection — Leaflet 1.9.4 is
loaded from unpkg and map tiles come from OpenStreetMap. There is nothing to install or build.

### Usage

| Action | How |
| --- | --- |
| Add a tower | Click anywhere on the map |
| Select a tower | Click its marker or its entry in the site list |
| Edit parameters | Change frequency / power / height / environment in the panel |
| Delete a tower | Select it, then **Delete tower** |
| Deselect | `Esc`, the close button, or the empty panel |
| Show coverage heatmap | Tick **Heatmap** in the left-hand tools |
| Save sites | **Export** — downloads `cell-towers-<date>.json` |
| Load sites | **Import** — pick a previously exported JSON file (replaces the current sites) |

## The propagation model

Coverage is estimated with the **COST-231 Hata** path-loss model, an extension of Okumura–Hata for
the 1.5–2 GHz range. Path loss in dB is

```
L = 46.3 + 33.9·log10(f) − 13.82·log10(hb) − a(hm)
    + (44.9 − 6.55·log10(hb))·log10(d) + C
```

| Symbol | Meaning | Value in this app |
| --- | --- | --- |
| `f` | carrier frequency, MHz | per tower (default 1800) |
| `hb` | base-station antenna height, m | per tower (default 25) |
| `hm` | mobile antenna height, m | fixed at **1.5** |
| `d` | distance, km | computed |
| `C` | environment correction, dB | see below |

The mobile-antenna correction for small/medium cities is

```
a(hm) = (1.1·log10(f) − 0.7)·hm − (1.56·log10(f) − 0.8)
```

and the environment term `C` is

- **Urban** — `C = 3`
- **Suburban** — `C = 0`
- **Rural** — suburban, with the rural correction subtracted from the loss:

```
C_rural = −( 4.78·(log10 f)² − 18.33·log10 f + 40.94 )
```

### Received power

The link budget turns path loss into a reference signal level:

```
RSRP(dBm) = TxPower − 10·log10(1200) + 15 − L(d)
```

- `10·log10(1200) ≈ 30.79 dB` — fixed conversion/reference loss
- `15 dBi` — assumed antenna gain
- `TxPower` — the tower's configured transmit power, per tower

Solving the same equation for distance gives the range rings; evaluating it on a grid gives the
heatmap. Both use one implementation, so rings and heatmap always agree.

### Example

With the defaults (1800 MHz, 43 dBm, 25 m, urban) the rings fall at approximately:

| Threshold | Distance |
| --- | --- |
| −85 dBm | 164 m |
| −100 dBm | 431 m |
| −110 dBm | 820 m |

## RSRP thresholds

The same four bands are used for the rings, the heatmap, and the legend:

| RSRP | Meaning | Colour |
| --- | --- | --- |
| ≥ −85 dBm | strong | green `#16a34a` |
| −100 … −85 dBm | fair | yellow `#eab308` |
| −110 … −100 dBm | weak | orange `#f97316` |
| < −110 dBm | no coverage | not drawn |

The heatmap paints cells at 50 % opacity. Each cell takes the **best** (highest) RSRP from any
tower within 20 km, using that tower's own parameters and environment.

### Heatmap and stats details

- 80 × 80 samples spread over the visible map, recomputed only after the map stops moving
  (`moveend`), on resize, and when towers change — debounced by 160 ms.
- Distance is clamped to a minimum of 0.02 km so the logarithm stays finite near a tower.
- Cells farther than 20 km from every tower are left unpainted.
- **Coverage** stat: share of the sampled view with RSRP ≥ −110 dBm.
- **Weak-signal zones** stat: share of the sampled view between −110 and −100 dBm.

## JSON format

```json
{
  "app": "cell-tower-planner",
  "version": 1,
  "exportedAt": "2026-11-28T12:00:00.000Z",
  "towers": [
    {
      "name": "Site 1",
      "lat": 51.505,
      "lng": -0.09,
      "frequency": 1800,
      "power": 43,
      "height": 25,
      "environment": "urban"
    }
  ]
}
```

Import also accepts a bare array of tower objects and the aliases `latitude` / `lon` /
`longitude`. Entries without a valid coordinate are skipped; missing numeric fields fall back to
the defaults (1800 MHz, 43 dBm, 25 m, urban). Import **replaces** the current site list.

## Files

| File | Contents |
| --- | --- |
| `index.html` | Markup: map container, brand, editor panel, legend, heatmap controls, toast |
| `styles.css` | Layout, panel/form styling, markers, legend, heatmap overlay, responsive rules |
| `app.js` | Map setup, tower CRUD, COST-231 model, range rings, heatmap layer, export/import |

## Limitations

**This is a planning-level estimate, not an RF design tool.**

- **No terrain or building data.** The model is purely statistical and treats the ground as flat
  and the environment as uniform. Hills, valleys, towers on rooftops, and building penetration are
  not accounted for, so real coverage can differ substantially in either direction.
- **No clutter or land use.** Urban/suburban/rural only shift the loss by a constant; street
  canyons, vegetation, water, and indoor loss are not modelled.
- **Outside the model's validity range.** COST-231 Hata is intended for roughly 150–2000 MHz,
  base heights of 30–200 m, and distances of 1–20 km. The app allows any positive values and
  computes distances below 1 km, so results at the defaults (25 m height, sub-kilometre rings,
  frequencies above 2 GHz) should be read as rough relative indications.
- **Simplified radio assumptions.** Fixed 15 dBi antenna gain, fixed 1.5 m receiver height, no
  antenna pattern, tilt, azimuth, or feeder losses, and no shadowing margin or fading statistics.
- **No interference or capacity.** Neighbouring cells are combined by taking the best server only;
  SINR, handover overlap, load, bandwidth, and throughput are not evaluated.
- **Single band, single sector per site.** A tower is a point with one omni-like coverage
  footprint; sectorised sites must be added as separate points.
- **2D only.** No elevation, no vertical patterns, no indoor/outdoor distinction.
- **Display resolution.** The heatmap samples 80 × 80 points over the current view, so small
  features and cell edges are quantised; zooming changes the sampling density, not the model.
- **No persistence beyond export.** Reloading the page clears the site list; use Export to keep it.
- **Not for regulatory or commercial decisions.** Do not use these figures for licensing,
  interference coordination, safety, or contractual coverage commitments — use a calibrated
  planning tool and drive tests instead.
