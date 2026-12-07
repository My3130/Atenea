// ============================================================================
// ATLAS.JS - Atlas Cultural Coroplético 2D en SVG Nativo (100% Offline)
//          + Proyección Natural Earth pura sobre src/assets/world.geojson
//          + Zoom centrado en cursor + Pan con Pointer Events (0% GPU en reposo)
// ============================================================================

import {
  state,
  library,
  COUNTRY_FLAGS,
  canonicalizeCountry
} from './state.js';

import { openDayInspectorModal } from './modals.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const VIEWBOX_W = 1000;
const VIEWBOX_H = 500;
const VIEWBOX_PAD = 14;
const MIN_SCALE = 1;
const MAX_SCALE = 10;
const DRAG_THRESHOLD_PX = 4;

// Respaldo para territorios conocidos donde Natural Earth trae ISO_A2 === "-99"
const ADM0_A3_TO_ISO2 = {
  FRA: 'FR',
  NOR: 'NO',
  KOS: 'XK',
  TWN: 'TW',
  PSE: 'PS',
  SDS: 'SS'
};

const SPECIAL_TERRITORY_NAMES = {
  CYN: 'Chipre del Norte',
  SOL: 'Somalilandia'
};

let regionNamesEs = null;
try {
  if (typeof Intl !== 'undefined' && Intl.DisplayNames) {
    regionNamesEs = new Intl.DisplayNames(['es'], { type: 'region' });
  }
} catch (e) {}

// Caché ligera en memoria: solo guarda { iso2, countryKey, displayName, flag, d }
let countryPathCache = null;
let geoLoadPromise = null;
let isSvgBuilt = false;
let atlasEventsInitialized = false;
let isObserverAttached = false;
let canvasCleaners = null;

// Estado local de viewport y arrastre (independiente de state.isDragging de Biblioteca)
let viewTransform = { scale: 1, tx: 0, ty: 0 };
let panState = {
  active: false,
  pointerId: null,
  startX: 0,
  startY: 0,
  originTx: 0,
  originTy: 0,
  moved: false,
  downPath: null
};
let currentCountryGroups = {};
let hoveredCountryKey = null;
let lastHoveredPath = null;
let lastHoveredKey = null;
let cachedTooltipSize = { w: 160, h: 44 };
let hoverRafId = null;
let pendingHover = null;
let panRafId = null;
let pendingPanCoords = null;

function cancelHoverRaf() {
  if (hoverRafId !== null) {
    cancelAnimationFrame(hoverRafId);
    hoverRafId = null;
  }
  pendingHover = null;
}

function cancelPanRaf() {
  if (panRafId !== null) {
    cancelAnimationFrame(panRafId);
    panRafId = null;
  }
  pendingPanCoords = null;
}

/**
 * Proyección Natural Earth (Šavrič et al., 2011) en ecuaciones polinómicas puras.
 * @param {number} lonDeg
 * @param {number} latDeg
 * @returns {[number, number]}
 */
function projectNaturalEarth(lonDeg, latDeg) {
  const lam = (lonDeg * Math.PI) / 180;
  const phi = (latDeg * Math.PI) / 180;
  const phi2 = phi * phi;
  const phi4 = phi2 * phi2;
  const phi6 = phi4 * phi2;
  const phi8 = phi4 * phi4;
  const phi10 = phi8 * phi2;
  const phi12 = phi10 * phi2;

  const lx = 0.8707 - 0.131979 * phi2 - 0.013791 * phi4 + 0.003971 * phi10 - 0.001529 * phi12;
  const ly = 1.007226 + 0.015085 * phi2 - 0.044475 * phi6 + 0.028874 * phi8 - 0.005916 * phi10;

  return [lam * lx, -phi * ly];
}

function resolveFeatureIso2(props = {}) {
  const rawIso2 = String(props.ISO_A2 || '').trim().toUpperCase();
  if (rawIso2 && rawIso2 !== '-99' && /^[A-Z]{2}$/.test(rawIso2)) {
    return rawIso2;
  }

  const adm0 = String(props.ADM0_A3 || '').trim().toUpperCase();
  if (adm0 && ADM0_A3_TO_ISO2[adm0]) {
    return ADM0_A3_TO_ISO2[adm0];
  }

  const iso3 = String(props.ISO_A3 || '').trim().toUpperCase();
  if (iso3 && ADM0_A3_TO_ISO2[iso3]) {
    return ADM0_A3_TO_ISO2[iso3];
  }

  const wb2 = String(props.WB_A2 || '').trim().toUpperCase();
  if (wb2 && wb2 !== '-99' && /^[A-Z]{2}$/.test(wb2)) {
    return wb2;
  }

  return '';
}

function iso2ToEmojiFlag(iso2) {
  if (!iso2 || !/^[A-Z]{2}$/.test(iso2)) return '';
  const base = 0x1F1E6;
  return String.fromCodePoint(
    base + iso2.charCodeAt(0) - 65,
    base + iso2.charCodeAt(1) - 65
  );
}

function resolveCountryIdentity(props = {}) {
  const iso2 = resolveFeatureIso2(props);
  const adm0 = String(props.ADM0_A3 || '').trim().toUpperCase();

  let spanishName = '';
  if (iso2 && regionNamesEs) {
    try {
      const translated = regionNamesEs.of(iso2);
      if (translated && translated.toUpperCase() !== iso2) {
        spanishName = translated;
      }
    } catch (e) {}
  }

  if (!spanishName && SPECIAL_TERRITORY_NAMES[adm0]) {
    spanishName = SPECIAL_TERRITORY_NAMES[adm0];
  }

  const rawFallback = spanishName || props.ADMIN || props.NAME || 'Internacional';
  const countryKey = canonicalizeCountry(rawFallback);
  const flag = COUNTRY_FLAGS[countryKey] || iso2ToEmojiFlag(iso2) || '📍';

  return {
    iso2,
    countryKey,
    displayName: countryKey,
    flag
  };
}

function buildProjectedRingPath(ring, scale, offsetX, offsetY) {
  if (!Array.isArray(ring) || ring.length < 2) return '';
  let d = '';
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const [px, py] = projectNaturalEarth(pt[0], pt[1]);
    const sx = (px * scale + offsetX).toFixed(1);
    const sy = (py * scale + offsetY).toFixed(1);
    d += (i === 0 ? `M${sx} ${sy}` : `L${sx} ${sy}`);
  }
  return d ? `${d}Z` : '';
}

function buildGeometryPath(geometry, scale, offsetX, offsetY) {
  if (!geometry) return '';
  if (geometry.type === 'Polygon') {
    return (geometry.coordinates || [])
      .map(ring => buildProjectedRingPath(ring, scale, offsetX, offsetY))
      .filter(Boolean)
      .join('');
  }
  if (geometry.type === 'MultiPolygon') {
    const parts = [];
    const polys = geometry.coordinates || [];
    for (let i = 0; i < polys.length; i++) {
      const rings = polys[i] || [];
      for (let j = 0; j < rings.length; j++) {
        const seg = buildProjectedRingPath(rings[j], scale, offsetX, offsetY);
        if (seg) parts.push(seg);
      }
    }
    return parts.join('');
  }
  return '';
}

/**
 * Carga world.geojson de forma perezosa una única vez, excluye la Antártida,
 * precalcula los paths proyectados y libera el AST JSON crudo.
 */
async function ensureCountryPathCache() {
  if (countryPathCache) return countryPathCache;
  if (geoLoadPromise) return geoLoadPromise;

  geoLoadPromise = (async () => {
    const response = await fetch('./assets/world.geojson');
    if (!response.ok) {
      throw new Error(`No se pudo cargar world.geojson (${response.status})`);
    }
    let geojson = await response.json();
    const rawFeatures = Array.isArray(geojson?.features) ? geojson.features : [];

    // Excluir Antártida para maximizar el área útil de los continentes habitados
    const filtered = rawFeatures.filter(f => {
      const p = f?.properties || {};
      return p.ISO_A2 !== 'AQ' && p.ADMIN !== 'Antarctica';
    });

    // Calcular caja proyectada exacta para encajar con márgenes limpios en VIEWBOX
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < filtered.length; i++) {
      const geom = filtered[i]?.geometry;
      if (!geom) continue;
      const polys = geom.type === 'Polygon' ? [geom.coordinates] : (geom.type === 'MultiPolygon' ? geom.coordinates : []);
      for (let pIdx = 0; pIdx < polys.length; pIdx++) {
        const rings = polys[pIdx] || [];
        for (let rIdx = 0; rIdx < rings.length; rIdx++) {
          const ring = rings[rIdx] || [];
          for (let k = 0; k < ring.length; k++) {
            const pt = ring[k];
            if (!Array.isArray(pt) || pt.length < 2) continue;
            const [px, py] = projectNaturalEarth(pt[0], pt[1]);
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
          }
        }
      }
    }

    const projW = Math.max(0.001, maxX - minX);
    const projH = Math.max(0.001, maxY - minY);
    const innerW = VIEWBOX_W - VIEWBOX_PAD * 2;
    const innerH = VIEWBOX_H - VIEWBOX_PAD * 2;
    const scale = Math.min(innerW / projW, innerH / projH);
    const offsetX = (VIEWBOX_W - projW * scale) / 2 - minX * scale;
    const offsetY = (VIEWBOX_H - projH * scale) / 2 - minY * scale;

    const cached = [];
    for (let i = 0; i < filtered.length; i++) {
      const feature = filtered[i];
      const d = buildGeometryPath(feature.geometry, scale, offsetX, offsetY);
      if (!d) continue;
      const identity = resolveCountryIdentity(feature.properties);
      cached.push({
        iso2: identity.iso2,
        countryKey: identity.countryKey,
        displayName: identity.displayName,
        flag: identity.flag,
        d
      });
    }

    // Liberar referencia al JSON crudo para no retener el AST GeoJSON en RAM
    geojson = null;
    countryPathCache = cached;
    return countryPathCache;
  })().finally(() => {
    geoLoadPromise = null;
  });

  return geoLoadPromise;
}

// ----------------------------------------------------------------------------
// 1. MOTOR DE AGREGACIÓN GEOGRÁFICA Y TEMPORAL
// ----------------------------------------------------------------------------
function getEpochHumanLabel(epochKey) {
  switch (epochKey) {
    case 'antiquity-1899': return '< S. XX (Hasta 1899)';
    case '1900-1949': return '1900–1949';
    case '1950-1979': return '1950–1979';
    case '1980-1999': return '1980–1999';
    case '2000-present': return 'S. XXI (2000–Hoy)';
    default: return 'Todos los tiempos';
  }
}

export function getCountryAggregatedData() {
  const filteredItems = library.filter(it => {
    if (state.mapTypeFilter !== 'all' && it.type !== state.mapTypeFilter) return false;

    if (state.mapEpochFilter && state.mapEpochFilter !== 'all') {
      const year = it.releaseYear;
      if (!year || isNaN(year)) return false;

      if (state.mapEpochFilter === 'antiquity-1899' && year >= 1900) return false;
      if (state.mapEpochFilter === '1900-1949' && (year < 1900 || year > 1949)) return false;
      if (state.mapEpochFilter === '1950-1979' && (year < 1950 || year > 1979)) return false;
      if (state.mapEpochFilter === '1980-1999' && (year < 1980 || year > 1999)) return false;
      if (state.mapEpochFilter === '2000-present' && year < 2000) return false;
    }

    return true;
  });

  const countryGroups = {};
  filteredItems.forEach(item => {
    const country = canonicalizeCountry(item.country);
    if (!countryGroups[country]) countryGroups[country] = [];
    countryGroups[country].push(item);
  });

  return countryGroups;
}

function getDensityTier(count) {
  if (!count || count <= 0) return '0';
  if (count === 1) return '1';
  if (count <= 3) return '2';
  if (count <= 7) return '3';
  return '4';
}

// ----------------------------------------------------------------------------
// 2. RENDERIZADO SVG Y ACTUALIZACIÓN DIFERENCIAL DE DENSIDADES
// ----------------------------------------------------------------------------
function buildSvgOnce(countries) {
  const svg = document.getElementById('cultural-atlas-svg');
  const viewport = document.getElementById('atlas-viewport-group');
  if (!svg || !viewport) return;

  svg.setAttribute('viewBox', `0 0 ${VIEWBOX_W} ${VIEWBOX_H}`);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');

  if (!isSvgBuilt || viewport.childElementCount === 0) {
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < countries.length; i++) {
      const c = countries[i];
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', c.d);
      path.setAttribute('class', 'atlas-country-path');
      path.setAttribute('vector-effect', 'non-scaling-stroke');
      path.setAttribute('data-country', c.countryKey);
      path.setAttribute('data-flag', c.flag);
      path.setAttribute('data-tier', '0');
      path.setAttribute('data-count', '0');
      fragment.appendChild(path);
    }
    viewport.replaceChildren(fragment);
    isSvgBuilt = true;
  }
}

function updateChoroplethDensities() {
  hideTooltip();
  currentCountryGroups = getCountryAggregatedData();

  const viewport = document.getElementById('atlas-viewport-group');
  const matchedCountries = new Set();

  if (viewport) {
    const paths = viewport.children;
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      const countryKey = path.getAttribute('data-country') || '';
      const items = currentCountryGroups[countryKey] || [];
      const count = items.length;
      const tier = getDensityTier(count);

      path.setAttribute('data-tier', tier);
      path.setAttribute('data-count', String(count));
      if (count > 0) matchedCountries.add(countryKey);
    }
  }

  const mapStatsText = document.getElementById('map-stats-text');
  if (mapStatsText) {
    const epochLabel = getEpochHumanLabel(state.mapEpochFilter);
    const totalNamedCountries = Object.keys(currentCountryGroups).filter(
      k => k && k !== 'Internacional' && currentCountryGroups[k].length > 0
    ).length;
    const countToShow = matchedCountries.size || totalNamedCountries;
    mapStatsText.textContent = `${countToShow} país(es) en ${epochLabel}`;
  }
}

// ----------------------------------------------------------------------------
// 3. TRANSFORMACIÓN DE VIEWPORT (ZOOM CENTRADO EN CURSOR + PAN ACOTADO)
// ----------------------------------------------------------------------------
function clampTransform(scale, tx, ty) {
  const clampedScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
  if (clampedScale <= 1.0001) {
    return { scale: 1, tx: 0, ty: 0 };
  }
  const minTx = VIEWBOX_W * (1 - clampedScale);
  const minTy = VIEWBOX_H * (1 - clampedScale);
  const marginX = VIEWBOX_W * 0.12;
  const marginY = VIEWBOX_H * 0.12;

  return {
    scale: clampedScale,
    tx: Math.min(marginX, Math.max(minTx - marginX, tx)),
    ty: Math.min(marginY, Math.max(minTy - marginY, ty))
  };
}

function applyViewportTransform() {
  const viewport = document.getElementById('atlas-viewport-group');
  if (!viewport) return;
  viewport.setAttribute(
    'transform',
    `translate(${viewTransform.tx.toFixed(2)} ${viewTransform.ty.toFixed(2)}) scale(${viewTransform.scale.toFixed(4)})`
  );
}

function clientToViewBox(svg, clientX, clientY) {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) {
    return { x: VIEWBOX_W / 2, y: VIEWBOX_H / 2 };
  }

  // preserveAspectRatio="xMidYMid meet"
  const fitScale = Math.min(rect.width / VIEWBOX_W, rect.height / VIEWBOX_H);
  const renderedW = VIEWBOX_W * fitScale;
  const renderedH = VIEWBOX_H * fitScale;
  const padX = (rect.width - renderedW) / 2;
  const padY = (rect.height - renderedH) / 2;

  return {
    x: (clientX - rect.left - padX) / fitScale,
    y: (clientY - rect.top - padY) / fitScale
  };
}

function zoomAtClientPoint(nextScale, clientX, clientY) {
  const svg = document.getElementById('cultural-atlas-svg');
  if (!svg) return;

  const clampedNext = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale));
  if (Math.abs(clampedNext - viewTransform.scale) < 0.0001) return;

  const anchor = clientToViewBox(svg, clientX, clientY);
  const worldX = (anchor.x - viewTransform.tx) / viewTransform.scale;
  const worldY = (anchor.y - viewTransform.ty) / viewTransform.scale;

  const rawTx = anchor.x - worldX * clampedNext;
  const rawTy = anchor.y - worldY * clampedNext;
  viewTransform = clampTransform(clampedNext, rawTx, rawTy);
  applyViewportTransform();
}

function zoomAroundCenter(factor) {
  const svg = document.getElementById('cultural-atlas-svg');
  if (!svg) return;
  const rect = svg.getBoundingClientRect();
  zoomAtClientPoint(
    viewTransform.scale * factor,
    rect.left + rect.width / 2,
    rect.top + rect.height / 2
  );
}

function resetAtlasView() {
  viewTransform = { scale: 1, tx: 0, ty: 0 };
  applyViewportTransform();
}

// ----------------------------------------------------------------------------
// 4. TOOLTIP SEGURO (ZERO-XSS) E INTERACCIONES DEL LIENZO
// ----------------------------------------------------------------------------
function hideTooltip() {
  cancelHoverRaf();
  const tooltip = document.getElementById('atlas-tooltip');
  if (tooltip && (!tooltip.classList.contains('hidden') || tooltip.childElementCount > 0)) {
    tooltip.classList.add('hidden');
    tooltip.textContent = '';
  }
  hoveredCountryKey = null;
  lastHoveredPath = null;
  lastHoveredKey = null;
}

function showTooltipForPath(pathEl, clientX, clientY) {
  const canvas = document.getElementById('cultural-atlas-canvas');
  const tooltip = document.getElementById('atlas-tooltip');
  if (!canvas || !tooltip || !pathEl) return;

  const countryKey = pathEl.getAttribute('data-country') || '';
  const isSameTarget = (
    lastHoveredPath === pathEl &&
    lastHoveredKey === countryKey &&
    !tooltip.classList.contains('hidden')
  );

  if (!isSameTarget) {
    const flag = pathEl.getAttribute('data-flag') || '📍';
    const count = parseInt(pathEl.getAttribute('data-count') || '0', 10) || 0;

    hoveredCountryKey = countryKey;
    lastHoveredPath = pathEl;
    lastHoveredKey = countryKey;
    tooltip.textContent = '';

    const headerSpan = document.createElement('span');
    headerSpan.className = 'atlas-tooltip-country';
    headerSpan.textContent = `${flag} ${countryKey}`;

    const countSpan = document.createElement('span');
    countSpan.className = 'atlas-tooltip-count';
    if (count === 0) {
      countSpan.textContent = 'Sin obras aún';
    } else if (count === 1) {
      countSpan.textContent = '1 obra';
    } else {
      countSpan.textContent = `${count} obras`;
    }

    tooltip.appendChild(headerSpan);
    tooltip.appendChild(countSpan);
    tooltip.classList.remove('hidden');

    cachedTooltipSize = {
      w: tooltip.offsetWidth || 160,
      h: tooltip.offsetHeight || 44
    };
  }

  const rect = canvas.getBoundingClientRect();
  const relX = clientX - rect.left;
  const relY = clientY - rect.top;
  const tipW = cachedTooltipSize.w;
  const tipH = cachedTooltipSize.h;

  const left = Math.min(Math.max(8, relX + 14), Math.max(8, rect.width - tipW - 8));
  const top = Math.min(Math.max(8, relY - tipH - 10), Math.max(8, rect.height - tipH - 8));

  tooltip.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
}

function attachCanvasInteractions() {
  if (canvasCleaners) return;
  const svg = document.getElementById('cultural-atlas-svg');
  const canvas = document.getElementById('cultural-atlas-canvas');
  if (!svg || !canvas) return;

  const applyPanAtClient = (clientX, clientY) => {
    const dxPx = clientX - panState.startX;
    const dyPx = clientY - panState.startY;
    const rect = svg.getBoundingClientRect();
    const fitScale = Math.min(rect.width / VIEWBOX_W, rect.height / VIEWBOX_H) || 1;
    const dxVb = dxPx / fitScale;
    const dyVb = dyPx / fitScale;

    viewTransform = clampTransform(
      viewTransform.scale,
      panState.originTx + dxVb,
      panState.originTy + dyVb
    );
    applyViewportTransform();
  };

  const onWheel = (e) => {
    e.preventDefault();
    hideTooltip();
    const factor = e.deltaY < 0 ? 1.22 : 1 / 1.22;
    zoomAtClientPoint(viewTransform.scale * factor, e.clientX, e.clientY);
  };

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.atlas-zoom-controls')) return;

    panState.active = true;
    panState.pointerId = e.pointerId;
    panState.startX = e.clientX;
    panState.startY = e.clientY;
    panState.originTx = viewTransform.tx;
    panState.originTy = viewTransform.ty;
    panState.moved = false;
    panState.downPath = e.target.closest?.('.atlas-country-path') || null;
  };

  const onPointerMove = (e) => {
    if (panState.active && e.pointerId === panState.pointerId) {
      const dxPx = e.clientX - panState.startX;
      const dyPx = e.clientY - panState.startY;

      if (!panState.moved && Math.hypot(dxPx, dyPx) > DRAG_THRESHOLD_PX) {
        panState.moved = true;
        canvas.classList.add('is-panning');
        hideTooltip();
        // Capturar el puntero solo tras confirmar arrastre real (> 4px) para no secuestrar el clic
        try {
          svg.setPointerCapture(e.pointerId);
        } catch (err) {}
      }

      if (panState.moved) {
        pendingPanCoords = { clientX: e.clientX, clientY: e.clientY };
        if (panRafId === null) {
          panRafId = requestAnimationFrame(() => {
            panRafId = null;
            if (!panState.active || !panState.moved || !pendingPanCoords) return;
            const coords = pendingPanCoords;
            pendingPanCoords = null;
            applyPanAtClient(coords.clientX, coords.clientY);
          });
        }
      }
      return;
    }

    const pathEl = e.target.closest?.('.atlas-country-path') || null;
    pendingHover = { pathEl, clientX: e.clientX, clientY: e.clientY };
    if (hoverRafId === null) {
      hoverRafId = requestAnimationFrame(() => {
        hoverRafId = null;
        if (panState.active && panState.moved) {
          hideTooltip();
          return;
        }
        const hoverTask = pendingHover;
        pendingHover = null;
        if (hoverTask && hoverTask.pathEl) {
          showTooltipForPath(hoverTask.pathEl, hoverTask.clientX, hoverTask.clientY);
        } else {
          hideTooltip();
        }
      });
    }
  };

  const openCountryIfAvailable = (pathEl) => {
    if (!pathEl) return;
    const countryKey = pathEl.getAttribute('data-country');
    if (!countryKey) return;

    const items = currentCountryGroups[countryKey] || [];
    if (items.length >= 1) {
      hideTooltip();
      openDayInspectorModal(countryKey, items);
    }
  };

  const finishPan = (e) => {
    if (!panState.active || (e && e.pointerId !== panState.pointerId)) return;
    const wasMoved = panState.moved;
    const finalCoords = pendingPanCoords;
    cancelPanRaf();

    if (wasMoved) {
      if (e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        applyPanAtClient(e.clientX, e.clientY);
      } else if (finalCoords) {
        applyPanAtClient(finalCoords.clientX, finalCoords.clientY);
      }
    }

    const clickedPath = !wasMoved && e?.type === 'pointerup'
      ? (e.target.closest?.('.atlas-country-path') || panState.downPath)
      : null;

    panState.active = false;
    panState.pointerId = null;
    panState.moved = false;
    panState.downPath = null;
    canvas.classList.remove('is-panning');

    try {
      if (e && svg.hasPointerCapture?.(e.pointerId)) {
        svg.releasePointerCapture(e.pointerId);
      }
    } catch (err) {}

    if (clickedPath) {
      openCountryIfAvailable(clickedPath);
    }
  };

  const onPointerLeave = () => {
    if (!panState.active) hideTooltip();
  };

  svg.addEventListener('wheel', onWheel, { passive: false });
  svg.addEventListener('pointerdown', onPointerDown);
  svg.addEventListener('pointermove', onPointerMove);
  svg.addEventListener('pointerup', finishPan);
  svg.addEventListener('pointercancel', finishPan);
  svg.addEventListener('pointerleave', onPointerLeave);

  canvasCleaners = () => {
    cancelHoverRaf();
    cancelPanRaf();
    svg.removeEventListener('wheel', onWheel);
    svg.removeEventListener('pointerdown', onPointerDown);
    svg.removeEventListener('pointermove', onPointerMove);
    svg.removeEventListener('pointerup', finishPan);
    svg.removeEventListener('pointercancel', finishPan);
    svg.removeEventListener('pointerleave', onPointerLeave);
    panState.active = false;
    panState.moved = false;
    panState.downPath = null;
    canvas.classList.remove('is-panning');
  };
}

function detachCanvasInteractions() {
  if (canvasCleaners) {
    canvasCleaners();
    canvasCleaners = null;
  }
}

// ----------------------------------------------------------------------------
// 5. CICLO DE VIDA Y EVENTOS EXPORTADOS
// ----------------------------------------------------------------------------
function ensureAtlasVisibilityObserver() {
  if (isObserverAttached) return;
  const mapView = document.getElementById('map-view');
  if (!mapView) return;

  const observer = new MutationObserver(() => {
    if (mapView.classList.contains('hidden')) {
      destroyAtlas();
    }
  });

  observer.observe(mapView, { attributes: true, attributeFilter: ['class'] });
  isObserverAttached = true;
}

export function destroyAtlas() {
  hideTooltip();
  detachCanvasInteractions();
}

export async function initOrUpdateAtlas() {
  ensureAtlasVisibilityObserver();

  try {
    const countries = await ensureCountryPathCache();
    // Si el usuario salió de la vista mientras cargaba el GeoJSON, abortar sin montar listeners
    if (state.currentActiveView !== 'map') return;

    buildSvgOnce(countries);
    updateChoroplethDensities();
    applyViewportTransform();
    attachCanvasInteractions();
  } catch (err) {
    console.warn('No se pudo inicializar Atlas Cultural:', err);
  }
}

export function invalidateAtlasSizes() {
  const mapView = document.getElementById('map-view');
  if (!mapView || mapView.classList.contains('hidden')) return;
  viewTransform = clampTransform(viewTransform.scale, viewTransform.tx, viewTransform.ty);
  applyViewportTransform();
}

export function initAtlasEvents() {
  if (atlasEventsInitialized) return;
  atlasEventsInitialized = true;

  document.querySelectorAll('.map-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.map-filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.mapTypeFilter = btn.dataset.maptype;
      updateChoroplethDensities();
    });
  });

  document.querySelectorAll('.map-epoch-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.map-epoch-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.mapEpochFilter = btn.dataset.epoch;
      updateChoroplethDensities();
    });
  });

  document.getElementById('btn-atlas-zoom-in')?.addEventListener('click', () => {
    zoomAroundCenter(1.4);
  });

  document.getElementById('btn-atlas-zoom-out')?.addEventListener('click', () => {
    zoomAroundCenter(1 / 1.4);
  });

  document.getElementById('btn-atlas-zoom-reset')?.addEventListener('click', () => {
    resetAtlasView();
  });
}
