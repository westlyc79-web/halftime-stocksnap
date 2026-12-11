import {
  CATEGORIES,
  CATEGORY_LIST,
  SAMPLE_SCAN_PHOTOS,
  STATE_ABC_PORTALS,
  createStarterInventory,
} from './data/catalog.js';
import {
  autoRolloverPreviousDay,
  calcBottleStats,
  csvToItems,
  formatWeight,
  gramsToLiquidMl,
  gramsToOz,
  isBottleEmpty,
  itemsToCsv,
  loadCsvFromDevice,
  loadCsvTextFromLocalStorage,
  loadSettings,
  ozToGrams,
  rolloverShiftInventory,
  saveCsvToDevice,
  saveSettings,
  weightLogsToCsv,
} from './utils/csvStore.js';
import { analyzeItemImage } from './utils/aiVision.js';
import { researchAlcoholItem } from './utils/abcResearch.js';
import { generateInventoryPdfBlob } from './utils/pdfExport.js';
import {
  createDeviceBarcodeDetector,
  isBarcodeDetectorSupported,
  lookupBarcodeOnline,
} from './utils/barcodeLookup.js';

const state = {
  items: [],
  settings: loadSettings(),
  activeTab: 'inventory',
  categoryFilter: 'all',
  lowStockOnly: false,
  searchQuery: '',
  scanCategoryHint: '',
  lastCsvString: '',
  lastSavedAt: null,
  cameraStream: null,
  barcodeScanTimer: null,
  pendingScanResult: null,
};

const TAB_TITLES = {
  inventory: 'Inventory',
  scan: 'AI Camera Scan',
  alcohol: 'Bar Weights & ABC',
  export: 'CSV & Exports',
};

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.classList.add('hidden');
  }, 2800);
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function persistItems(toastMsg) {
  state.lastCsvString = itemsToCsv(state.items);
  state.lastSavedAt = new Date();
  updateCsvStatusUI();
  renderAllTabs();
  if (toastMsg) showToast(toastMsg);
  await saveCsvToDevice(state.items);
}

function updateCsvStatusUI() {
  const pill = document.getElementById('csv-status-pill');
  const timeStr = state.lastSavedAt
    ? state.lastSavedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : 'Ready';
  pill.innerHTML = `<span class="csv-dot"></span>CSV · ${state.items.length} rows`;
  pill.title = `Last saved to local .csv at ${timeStr}`;
}

function getFilteredItems() {
  const q = state.searchQuery.trim().toLowerCase();
  const hideEmpty = Boolean(state.settings.hideEmptyBottles);
  return state.items.filter((item) => {
    if (hideEmpty && isBottleEmpty(item)) return false;
    if (state.categoryFilter !== 'all' && item.category !== state.categoryFilter) return false;
    if (state.lowStockOnly && !(item.parLevel > 0 && item.quantity < item.parLevel)) return false;
    if (!q) return true;
    const hay = `${item.name} ${item.brand} ${item.sku} ${item.abcCode} ${item.location} ${item.vendor}`.toLowerCase();
    return hay.includes(q);
  });
}

function renderAllTabs() {
  document.getElementById('header-restaurant').textContent = state.settings.restaurantName || 'Restaurant Inventory';
  renderInventoryTab();
  renderAlcoholTab();
  renderExportTab();
  renderScanControls();
}

/* ---------------- TAB 1: INVENTORY ---------------- */
function renderInventoryTab() {
  const total = state.items.length;
  const lowCount = state.items.filter((i) => i.parLevel > 0 && i.quantity < i.parLevel).length;
  const alcoholCount = state.items.filter((i) => i.category === 'alcohol').length;

  document.getElementById('inventory-stats').innerHTML = `
    <div class="stat-card">
      <div class="stat-value">${total}</div>
      <div class="stat-label">Total Items</div>
    </div>
    <div class="stat-card">
      <div class="stat-value ${lowCount > 0 ? 'warn' : ''}">${lowCount}</div>
      <div class="stat-label">Below Par</div>
    </div>
    <div class="stat-card">
      <div class="stat-value">${alcoholCount}</div>
      <div class="stat-label">Alcohol SKUs</div>
    </div>
  `;

  const lowBtn = document.getElementById('low-stock-filter-btn');
  lowBtn.classList.toggle('active', state.lowStockOnly);
  const hideInvBtn = document.getElementById('hide-empty-inv-btn');
  if (hideInvBtn) hideInvBtn.classList.toggle('active', Boolean(state.settings.hideEmptyBottles));

  const pillsContainer = document.getElementById('category-pills');
  const countByCat = (id) => (id === 'all' ? total : state.items.filter((i) => i.category === id).length);
  const pillDefs = [{ id: 'all', shortLabel: 'All' }, ...CATEGORY_LIST];
  pillsContainer.innerHTML = pillDefs
    .map(
      (cat) => `
      <button type="button" class="pill-btn ${state.categoryFilter === cat.id ? 'active' : ''}" data-cat="${cat.id}">
        ${escapeHtml(cat.shortLabel)} (${countByCat(cat.id)})
      </button>
    `
    )
    .join('');

  const listEl = document.getElementById('inventory-list');
  const filtered = getFilteredItems();
  const hiddenEmptyCount = state.settings.hideEmptyBottles
    ? state.items.filter((i) => isBottleEmpty(i)).length
    : 0;
  const hiddenBanner =
    hiddenEmptyCount > 0
      ? `<div class="empty-hidden-banner">
           <span>${hiddenEmptyCount} empty bottle${hiddenEmptyCount === 1 ? '' : 's'} hidden</span>
           <button type="button" class="mini-action-link" data-unhide-empty="true">Show All</button>
         </div>`
      : '';

  if (filtered.length === 0) {
    listEl.innerHTML = `${hiddenBanner}<div class="empty-state">No inventory items match this filter. Tap <strong>+</strong> or <strong>Scan AI</strong> to add items.</div>`;
    return;
  }

  const wUnit = state.settings.weightUnit === 'mL' ? 'mL' : 'oz';
  listEl.innerHTML = hiddenBanner + filtered
    .map((item) => {
      const cat = CATEGORIES[item.category] || CATEGORIES.alcohol;
      const isLow = item.parLevel > 0 && item.quantity < item.parLevel;
      let alcoholBar = '';

      if (item.category === 'alcohol' && (item.startingWeightG > 0 || item.currentWeightG > 0)) {
        const stats = calcBottleStats(item);
        const pct = stats.remainingPct ?? 100;
        const barColor = pct <= 25 ? '#dc2626' : pct <= 55 ? '#d97706' : '#16a34a';
        const wtLabel = wUnit === 'mL' && stats.liquidRemainingMl !== null
          ? `Liquid: ~${stats.liquidRemainingMl} mL`
          : `Bottle Wt: ${formatWeight(stats.currentG, 'oz', item.abv)}`;
        alcoholBar = `
          <div class="bottle-bar-wrap">
            <div class="bottle-bar-labels">
              <span>${wtLabel}</span>
              <span>${pct}% left · Used ${formatWeight(stats.pouredG, 'oz', item.abv)} (${stats.pouredMl} mL)</span>
            </div>
            <div class="bottle-bar-track">
              <div class="bottle-bar-fill" style="width:${pct}%; background:${barColor};"></div>
            </div>
          </div>
        `;
      }

      return `
        <article class="item-card" data-item-id="${escapeHtml(item.id)}">
          <div class="item-card-top">
            <span class="cat-badge" style="background:${cat.bg}; color:${cat.color};">${escapeHtml(cat.label)}</span>
            ${isLow ? '<span class="low-badge">Reorder · Below Par</span>' : ''}
          </div>
          <h3 class="item-title">${escapeHtml(item.name)}</h3>
          <div class="item-meta">
            ${[item.brand, item.location, item.abcCode ? `ABC #${item.abcCode}` : ''].filter(Boolean).map(escapeHtml).join(' · ') || 'No location set'}
          </div>
          ${alcoholBar}
          <div class="item-footer" data-no-open="true">
            <div class="qty-controls">
              <button type="button" class="qty-step-btn" data-qty-delta="-1" data-id="${escapeHtml(item.id)}" aria-label="Decrease quantity">-</button>
              <span class="qty-readout">${item.quantity} ${escapeHtml(item.unit)}${item.parLevel ? ` / ${item.parLevel}` : ''}</span>
              <button type="button" class="qty-step-btn" data-qty-delta="1" data-id="${escapeHtml(item.id)}" aria-label="Increase quantity">+</button>
            </div>
            ${
              item.category === 'alcohol'
                ? `<button type="button" class="mini-action-link" data-weigh-id="${escapeHtml(item.id)}">+ Weigh In</button>`
                : `<button type="button" class="mini-action-link" data-edit-id="${escapeHtml(item.id)}">Edit</button>`
            }
          </div>
        </article>
      `;
    })
    .join('');
}

/* ---------------- TAB 2: AI CAMERA SCAN ---------------- */
function renderScanControls() {
  const badge = document.getElementById('ai-mode-badge');
  const provider = state.settings.aiProvider;
  const hasKey = Boolean(state.settings.aiApiKey && state.settings.aiApiKey.trim().length > 8);
  if (provider === 'openai' && hasKey) {
    badge.textContent = 'Live OpenAI Vision';
  } else if (provider === 'gemini' && hasKey) {
    badge.textContent = 'Live Gemini Vision';
  } else {
    badge.textContent = 'Smart Assist';
  }

  const hintEl = document.getElementById('scan-category-hints');
  const hintOptions = [{ id: '', shortLabel: 'Auto-Detect' }, ...CATEGORY_LIST];
  hintEl.innerHTML = hintOptions
    .map(
      (opt) => `
      <button type="button" class="pill-btn ${state.scanCategoryHint === opt.id ? 'active' : ''}" data-scan-hint="${opt.id}">
        ${escapeHtml(opt.shortLabel)}
      </button>
    `
    )
    .join('');

  const sampleWrap = document.getElementById('sample-photo-buttons');
  sampleWrap.innerHTML = SAMPLE_SCAN_PHOTOS.map(
    (s) => `<button type="button" class="sample-btn" data-sample-id="${escapeHtml(s.id)}">${escapeHtml(s.label)}</button>`
  ).join('');
}

async function stopLiveCamera() {
  if (state.barcodeScanTimer) {
    clearInterval(state.barcodeScanTimer);
    state.barcodeScanTimer = null;
  }
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  document.getElementById('camera-video').classList.add('hidden');
  document.getElementById('snap-live-btn').classList.add('hidden');
  document.getElementById('toggle-live-camera-btn').textContent = 'Live Camera';
}

async function startLiveCamera(barcodeMode = false) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Live camera API unavailable here — use Photo Picker, Barcode Input, or Samples.');
    return;
  }
  await stopLiveCamera();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    state.cameraStream = stream;
    const video = document.getElementById('camera-video');
    video.srcObject = stream;
    video.classList.remove('hidden');
    document.getElementById('captured-preview').classList.add('hidden');
    document.getElementById('viewfinder-placeholder').classList.add('hidden');
    document.getElementById('snap-live-btn').classList.remove('hidden');
    document.getElementById('toggle-live-camera-btn').textContent = 'Stop Camera';

    if (barcodeMode) {
      const detector = await createDeviceBarcodeDetector();
      if (!detector) {
        showToast('Point camera & tap Snap Frame, or enter barcode below.');
        return;
      }
      showToast('Scanning for barcode with onboard AI...');
      state.barcodeScanTimer = setInterval(async () => {
        if (!state.cameraStream || video.readyState < 2) return;
        try {
          const codes = await detector.detect(video);
          const hit = Array.isArray(codes) && codes.find((c) => c.rawValue);
          if (hit) {
            const rawCode = hit.rawValue.trim();
            await stopLiveCamera();
            await runBarcodeLookup(rawCode);
          }
        } catch {
          // Continue scanning next frame
        }
      }, 280);
    }
  } catch (err) {
    showToast('Camera permission denied or unavailable. Use Barcode Input or Samples.');
  }
}

async function runBarcodeLookup(rawBarcode) {
  const code = String(rawBarcode || '').trim();
  if (!code) {
    showToast('Enter or scan a barcode first.');
    return;
  }
  const analyzing = document.getElementById('scan-analyzing');
  analyzing.classList.remove('hidden');
  try {
    const res = await lookupBarcodeOnline(code, state.scanCategoryHint || 'alcohol');
    state.pendingScanResult = { ...res, photoDataUrl: '' };
    renderScanResultForm(state.pendingScanResult);
    showToast(
      res.foundOnline
        ? `Found online: ${res.name}`
        : `Barcode ${code} populated`
    );
  } catch (err) {
    showToast(err.message || 'Barcode lookup failed.');
  } finally {
    analyzing.classList.add('hidden');
  }
}

async function runImageScan(imageDataUrl, context = {}) {
  const preview = document.getElementById('captured-preview');
  const placeholder = document.getElementById('viewfinder-placeholder');
  const analyzing = document.getElementById('scan-analyzing');

  preview.src = imageDataUrl;
  preview.classList.remove('hidden');
  placeholder.classList.add('hidden');
  analyzing.classList.remove('hidden');

  try {
    const result = await analyzeItemImage(imageDataUrl, state.settings, {
      ...context,
      categoryHint: state.scanCategoryHint,
    });
    state.pendingScanResult = { ...result, photoDataUrl: imageDataUrl };
    renderScanResultForm(state.pendingScanResult);
    showToast(`Identified: ${result.name}`);
  } catch (err) {
    showToast(err.message || 'AI image analysis failed.');
  } finally {
    analyzing.classList.add('hidden');
  }
}

function renderScanResultForm(res) {
  const container = document.getElementById('scan-result-container');
  container.classList.remove('hidden');
  const isAlcohol = res.category === 'alcohol';
  const startDispOz = gramsToOz(res.startingWeightG).toFixed(1);
  const tareDispOz = gramsToOz(res.tareWeightG || 520).toFixed(1);
  const fullDispOz = gramsToOz(res.fullWeightG || 1240).toFixed(1);

  container.innerHTML = `
    <div class="panel-card">
      <div class="card-header-row">
        <div>
          <h3 class="section-heading">AI Identification Result</h3>
          <p class="section-sub">${escapeHtml(res.mode)} · ${Math.round((res.confidence || 0.85) * 100)}% confidence</p>
        </div>
        <button type="button" id="scan-dismiss-btn" class="mini-action-link">Clear</button>
      </div>

      <form id="scan-save-form" class="mt-10">
        <div class="form-group">
          <label class="small-label">Category</label>
          <select name="category" id="scan-res-category" class="input-field">
            ${CATEGORY_LIST.map(
              (c) => `<option value="${c.id}" ${res.category === c.id ? 'selected' : ''}>${escapeHtml(c.label)}</option>`
            ).join('')}
          </select>
        </div>

        <div class="form-group">
          <label class="small-label">Item Name</label>
          <input name="name" class="input-field" required value="${escapeHtml(res.name)}" />
        </div>

        <div class="form-grid-2">
          <div class="form-group">
            <label class="small-label">Brand</label>
            <input name="brand" class="input-field" value="${escapeHtml(res.brand)}" />
          </div>
          <div class="form-group">
            <label class="small-label">Location</label>
            <input name="location" class="input-field" value="${escapeHtml(res.location)}" placeholder="e.g. Main Bar" />
          </div>
        </div>

        <div class="form-grid-2">
          <div class="form-group">
            <label class="small-label">Quantity</label>
            <input name="quantity" type="number" step="0.1" class="input-field" value="${res.quantity}" />
          </div>
          <div class="form-group">
            <label class="small-label">Unit &amp; Par</label>
            <div class="form-grid-2">
              <input name="unit" class="input-field" value="${escapeHtml(res.unit)}" />
              <input name="parLevel" type="number" step="0.1" class="input-field" value="${res.parLevel}" title="Par Level" />
            </div>
          </div>
        </div>

        <div id="scan-alcohol-fields" class="${isAlcohol ? '' : 'hidden'}">
          <div class="form-grid-2">
            <div class="form-group">
              <label class="small-label">Starting Weight (oz)</label>
              <input name="startingWeightOz" type="number" step="0.1" class="input-field" value="${startDispOz}" />
            </div>
            <div class="form-group">
              <label class="small-label">Bottle Size (mL) / ABV%</label>
              <div class="form-grid-2">
                <input name="bottleSizeMl" type="number" class="input-field" value="${res.bottleSizeMl || 750}" />
                <input name="abv" type="number" step="0.1" class="input-field" value="${res.abv || 40}" />
              </div>
            </div>
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label class="small-label">Tare Empty (oz)</label>
              <input name="tareWeightOz" type="number" step="0.1" class="input-field" value="${tareDispOz}" />
            </div>
            <div class="form-group">
              <label class="small-label">Full Bottle (oz)</label>
              <input name="fullWeightOz" type="number" step="0.1" class="input-field" value="${fullDispOz}" />
            </div>
          </div>
        </div>

        <div class="form-group">
          <label class="small-label">Notes</label>
          <textarea name="notes" class="input-field">${escapeHtml(res.notes)}</textarea>
        </div>

        <div class="btn-grid-2 mt-10">
          <button type="submit" class="btn btn-primary">Save to CSV Inventory</button>
          ${
            isAlcohol
              ? '<button type="button" id="scan-save-and-research-btn" class="btn btn-secondary">Save &amp; Research ABC</button>'
              : '<button type="button" id="scan-reset-btn" class="btn btn-outline">Scan Another</button>'
          }
        </div>
      </form>
    </div>
  `;

  document.getElementById('scan-res-category').addEventListener('change', (e) => {
    document.getElementById('scan-alcohol-fields').classList.toggle('hidden', e.target.value !== 'alcohol');
  });

  document.getElementById('scan-dismiss-btn').addEventListener('click', () => {
    state.pendingScanResult = null;
    container.classList.add('hidden');
    container.innerHTML = '';
  });

  const resetBtn = document.getElementById('scan-reset-btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      state.pendingScanResult = null;
      container.classList.add('hidden');
      container.innerHTML = '';
    });
  }

  const saveScannedItem = async (openAbcAfter = false) => {
    const form = document.getElementById('scan-save-form');
    const fd = new FormData(form);
    const category = fd.get('category');
    const nowIso = new Date().toISOString();
    const wInputOz = parseFloat(fd.get('startingWeightOz')) || 0;
    const startG = category === 'alcohol' ? Math.round(ozToGrams(wInputOz)) : 0;
    const tareG = category === 'alcohol' ? Math.round(ozToGrams(parseFloat(fd.get('tareWeightOz')) || 18.3)) : 0;
    const fullG = category === 'alcohol' ? Math.round(ozToGrams(parseFloat(fd.get('fullWeightOz')) || 43.7)) : 0;

    const newItem = {
      id: `itm-${Date.now()}`,
      category,
      name: String(fd.get('name') || '').trim(),
      brand: String(fd.get('brand') || '').trim(),
      sku: res.sku || '',
      abcCode: res.abcCode || '',
      abcState: category === 'alcohol' ? (state.settings.abcState || 'NC') : '',
      abcUrl: res.sourceUrl || '',
      vendor: res.vendor || '',
      wholesaleRange: res.wholesaleRange || '',
      spiritClass: res.spiritClass || '',
      origin: res.origin || '',
      unit: String(fd.get('unit') || 'each').trim(),
      quantity: parseFloat(fd.get('quantity')) || 1,
      parLevel: parseFloat(fd.get('parLevel')) || 0,
      location: String(fd.get('location') || '').trim(),
      bottleSizeMl: category === 'alcohol' ? parseFloat(fd.get('bottleSizeMl')) || 750 : 0,
      abv: category === 'alcohol' ? parseFloat(fd.get('abv')) || 40 : 0,
      tareWeightG: tareG,
      fullWeightG: fullG,
      startingWeightG: startG,
      currentWeightG: startG,
      weightLogs:
        category === 'alcohol' && startG > 0
          ? [{ id: `wl-${Date.now()}`, timestamp: nowIso, weightG: startG, label: 'Initial Scan Weight' }]
          : [],
      notes: String(fd.get('notes') || '').trim(),
      photoDataUrl: res.photoDataUrl || '',
      researchVerified: false,
      updatedAt: nowIso,
    };

    state.items.unshift(newItem);
    state.pendingScanResult = null;
    container.classList.add('hidden');
    container.innerHTML = '';
    await persistItems(`Added "${newItem.name}" to .csv`);

    if (openAbcAfter && category === 'alcohol') {
      switchTab('alcohol');
      openAbcResearchModal(newItem.id);
    } else {
      switchTab('inventory');
    }
  };

  document.getElementById('scan-save-form').addEventListener('submit', (e) => {
    e.preventDefault();
    saveScannedItem(false);
  });

  const researchBtn = document.getElementById('scan-save-and-research-btn');
  if (researchBtn) {
    researchBtn.addEventListener('click', () => saveScannedItem(true));
  }
}

/* ---------------- TAB 3: BAR WEIGHTS & ABC RESEARCH ---------------- */
function renderAlcoholTab() {
  const wUnit = state.settings.weightUnit === 'mL' ? 'mL' : 'oz';
  const activeAbc = state.settings.abcState || 'NC';
  const subEl = document.getElementById('alcohol-abc-subtitle');
  if (subEl) {
    subEl.textContent = `Starting weight (oz), liquid (mL) & ${activeAbc} ABC lookup`;
  }
  document.querySelectorAll('#weight-unit-toggle button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.unit === wUnit);
  });

  const hideAlcoholBtn = document.getElementById('hide-empty-alcohol-btn');
  if (hideAlcoholBtn) hideAlcoholBtn.classList.toggle('active', Boolean(state.settings.hideEmptyBottles));

  const allAlcohol = state.items.filter((i) => i.category === 'alcohol');
  const alcoholItems = state.settings.hideEmptyBottles
    ? allAlcohol.filter((i) => !isBottleEmpty(i))
    : allAlcohol;
  const hiddenCount = allAlcohol.length - alcoholItems.length;
  const totalPouredG = allAlcohol.reduce((sum, it) => sum + calcBottleStats(it).pouredG, 0);
  const totalPouredMl = allAlcohol.reduce((sum, it) => sum + calcBottleStats(it).pouredMl, 0);
  const totalWeighIns = allAlcohol.reduce((sum, it) => sum + (it.weightLogs?.length || 0), 0);

  document.getElementById('alcohol-summary-strip').innerHTML = `
    <div class="stat-card">
      <div class="stat-value">${wUnit === 'mL' ? `${totalPouredMl} mL` : formatWeight(totalPouredG, 'oz')}</div>
      <div class="stat-label">Used Today (${alcoholItems.length}/${allAlcohol.length} SKUs)</div>
    </div>
    <div class="stat-card">
      <div class="stat-value">${totalWeighIns}</div>
      <div class="stat-label">Intraday Weight Entries</div>
    </div>
  `;

  const hiddenBanner =
    hiddenCount > 0
      ? `<div class="empty-hidden-banner">
           <span>${hiddenCount} empty bottle${hiddenCount === 1 ? '' : 's'} hidden</span>
           <button type="button" class="mini-action-link" data-unhide-empty="true">Show All</button>
         </div>`
      : '';

  const listEl = document.getElementById('alcohol-list');
  if (alcoholItems.length === 0) {
    listEl.innerHTML = `${hiddenBanner}<div class="empty-state">No alcohol bottles to show. Add or scan a bottle to track weights (oz / mL).</div>`;
    return;
  }

  listEl.innerHTML = hiddenBanner + alcoholItems
    .map((item) => {
      const stats = calcBottleStats(item);
      const pct = stats.remainingPct ?? 100;
      const barColor = pct <= 25 ? '#dc2626' : pct <= 55 ? '#d97706' : '#16a34a';
      const logsCount = item.weightLogs?.length || 0;
      const startDisp = stats.startG
        ? wUnit === 'mL'
          ? `${Math.round(gramsToLiquidMl(Math.max(0, stats.startG - (item.tareWeightG || 0)), item.abv || 40))} mL`
          : formatWeight(stats.startG, 'oz', item.abv)
        : 'Not set';
      const latestDisp = stats.currentG
        ? wUnit === 'mL'
          ? `${stats.liquidRemainingMl ?? 0} mL`
          : formatWeight(stats.currentG, 'oz', item.abv)
        : 'Not set';
      const usedDisp = wUnit === 'mL' ? `${stats.pouredMl} mL` : formatWeight(stats.pouredG, 'oz', item.abv);

      let prevHtml = '';
      if (item.prevDayWeightG > 0) {
        const prevNetG = item.tareWeightG ? Math.max(0, item.prevDayWeightG - item.tareWeightG) : item.prevDayWeightG;
        const prevMl = Math.round(gramsToLiquidMl(prevNetG, item.abv || 40));
        const prevDate = item.prevDayTimestamp ? item.prevDayTimestamp.slice(5, 10) : '';
        const prevLabel = `${item.prevDayLabel || 'Prev Shift'}${prevDate ? ` · ${prevDate}` : ''}`;
        const canApplyPrev = Math.round(item.startingWeightG || 0) !== Math.round(item.prevDayWeightG);
        prevHtml = `
          <div class="prev-shift-pill">
            <span><strong>Prev (${escapeHtml(prevLabel)}):</strong> ${formatWeight(item.prevDayWeightG, 'oz')} (~${prevMl} mL)</span>
            ${canApplyPrev ? `<button type="button" class="mini-action-link" data-use-prev-id="${escapeHtml(item.id)}">Use as Start</button>` : ''}
          </div>
        `;
      }

      return `
        <article class="alc-card">
          <div class="item-card-top">
            <div>
              <h3 class="item-title" style="margin-top:0;">${escapeHtml(item.name)}</h3>
              <div class="item-meta">
                ${escapeHtml(item.brand || 'Spirit')} · ${item.bottleSizeMl || 750} mL · ${item.abv || 40}% ABV
              </div>
            </div>
            <button type="button" class="mini-action-link" data-open-id="${escapeHtml(item.id)}">History (${logsCount})</button>
          </div>

          <div class="abc-chip-row">
            ${item.abcCode ? `<span class="info-chip">${escapeHtml(item.abcState || activeAbc)} ABC #${escapeHtml(item.abcCode)}</span>` : ''}
            ${item.vendor ? `<span class="info-chip">${escapeHtml(item.vendor)}</span>` : ''}
            ${item.wholesaleRange ? `<span class="info-chip">${escapeHtml(item.wholesaleRange)}</span>` : ''}
          </div>

          ${prevHtml}

          <div class="bottle-bar-wrap">
            <div class="bottle-bar-labels">
              <span>Left: <strong>${pct}%</strong>${stats.liquidRemainingMl !== null ? ` (~${stats.liquidRemainingMl} mL / ${stats.poursRemaining} pours)` : ''}</span>
              <span>Tare ${formatWeight(item.tareWeightG || 0, 'oz')} / Full ${formatWeight(item.fullWeightG || 0, 'oz')}</span>
            </div>
            <div class="bottle-bar-track">
              <div class="bottle-bar-fill" style="width:${pct}%; background:${barColor};"></div>
            </div>
          </div>

          <div class="alc-metrics-row">
            <div>
              <div class="alc-metric-label">Starting (${wUnit})</div>
              <div class="alc-metric-val">${startDisp}</div>
            </div>
            <div>
              <div class="alc-metric-label">Latest (${wUnit})</div>
              <div class="alc-metric-val">${latestDisp}</div>
            </div>
            <div>
              <div class="alc-metric-label">Used Today</div>
              <div class="alc-metric-val">${usedDisp}</div>
            </div>
          </div>

          <div class="alc-actions">
            <button type="button" class="btn btn-primary" data-weigh-id="${escapeHtml(item.id)}">+ Add Weight (oz)</button>
            <button type="button" class="btn btn-secondary" data-research-id="${escapeHtml(item.id)}">Research ${escapeHtml(activeAbc)} ABC</button>
          </div>
        </article>
      `;
    })
    .join('');
}

/* ---------------- TAB 4: CSV STORAGE & EXPORTS ---------------- */
function renderExportTab() {
  const csvStr = state.lastCsvString || itemsToCsv(state.items);
  const bytes = new Blob([csvStr]).size;
  const kb = (bytes / 1024).toFixed(1);
  const weightCount = state.items.reduce((acc, it) => acc + (it.weightLogs?.length || 0), 0);

  document.getElementById('csv-metrics').innerHTML = `
    <div class="csv-metric-box">
      <div class="alc-metric-label">File</div>
      <div class="alc-metric-val">inventory.csv</div>
    </div>
    <div class="csv-metric-box">
      <div class="alc-metric-label">Items / Logs</div>
      <div class="alc-metric-val">${state.items.length} / ${weightCount}</div>
    </div>
    <div class="csv-metric-box">
      <div class="alc-metric-label">Size</div>
      <div class="alc-metric-val">${kb} KB</div>
    </div>
  `;

  document.getElementById('setting-restaurant-name').value = state.settings.restaurantName || '';
  const stateSelect = document.getElementById('setting-abc-state');
  stateSelect.innerHTML = STATE_ABC_PORTALS.map(
    (s) => `<option value="${s.code}" ${state.settings.abcState === s.code ? 'selected' : ''}>${escapeHtml(s.name)}</option>`
  ).join('');

  const providerSel = document.getElementById('setting-ai-provider');
  providerSel.value = state.settings.aiProvider || 'demo';
  document.getElementById('setting-ai-key').value = state.settings.aiApiKey || '';
  document.getElementById('api-key-group').classList.toggle('hidden', providerSel.value === 'demo');

  // Email CSV automation UI
  const emailInput = document.getElementById('setting-export-email');
  if (emailInput) emailInput.value = state.settings.exportEmail || '';
  const autoSendChk = document.getElementById('setting-auto-send-email');
  if (autoSendChk) autoSendChk.checked = Boolean(state.settings.autoSendCsvEmail);
  const webhookInput = document.getElementById('setting-email-webhook');
  if (webhookInput) webhookInput.value = state.settings.emailWebhookUrl || '';

  const armedBadge = document.getElementById('email-armed-badge');
  const sendBtn = document.getElementById('send-csv-email-btn');
  const hasEmail = Boolean(state.settings.exportEmail && state.settings.exportEmail.includes('@'));
  if (armedBadge) {
    armedBadge.classList.toggle('hidden', !(hasEmail && state.settings.autoSendCsvEmail));
  }
  if (sendBtn) {
    sendBtn.textContent = hasEmail
      ? `Send CSV to ${state.settings.exportEmail}`
      : 'Send CSV to Email';
  }
}

async function reloadSavedDataFromDevice() {
  const loaded = await loadCsvFromDevice();
  if (loaded.items && loaded.items.length > 0) {
    state.items = loaded.items;
    state.lastCsvString = loaded.csv;
    state.lastSavedAt = new Date();
    updateCsvStatusUI();
    renderAllTabs();
    showToast(`Reloaded ${loaded.items.length} saved items from device .csv`);
  } else {
    showToast('No saved .csv data found on device yet.');
  }
}

async function sendCsvToConfiguredEmail(options = {}) {
  const email = (state.settings.exportEmail || '').trim();
  if (!email || !email.includes('@')) {
    showToast('Enter and save a recipient email address first.');
    const input = document.getElementById('setting-export-email');
    if (input) input.focus();
    return;
  }

  const { list, label } = getScopedExportItems();
  const csvStr = itemsToCsv(list);
  const dateStr = new Date().toISOString().slice(0, 10);
  const filename = `restaurant-inventory-${dateStr}.csv`;
  const webhook = (state.settings.emailWebhookUrl || '').trim();

  if (webhook) {
    try {
      const resp = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: email,
          filename,
          restaurant: state.settings.restaurantName,
          scope: label,
          itemCount: list.length,
          csv: csvStr,
          triggeredBy: options.triggeredBy || 'manual-button',
          sentAt: new Date().toISOString(),
        }),
      });
      if (!resp.ok) throw new Error(`Webhook HTTP ${resp.status}`);
      showToast(`CSV sent automatically to ${email}`);
      return;
    } catch (err) {
      showToast(`Webhook error (${err.message}); falling back to device Mail.`);
    }
  }

  const csvFile = new File([csvStr], filename, { type: 'text/csv' });
  if (navigator.canShare && navigator.canShare({ files: [csvFile] })) {
    try {
      await navigator.share({
        title: `${state.settings.restaurantName} Inventory CSV (${dateStr})`,
        text: `Inventory CSV (${list.length} items) for ${email}`,
        files: [csvFile],
      });
      showToast(`Shared ${filename} for ${email}`);
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }

  // Fallback for desktop / browsers without file-share sheet: download CSV + open pre-addressed mailto
  triggerBlobDownload(new Blob([csvStr], { type: 'text/csv;charset=utf-8' }), filename);
  const subject = encodeURIComponent(`${state.settings.restaurantName} Inventory CSV (${dateStr})`);
  const previewRows = csvStr.split('\r\n').slice(0, 12).join('\n');
  const body = encodeURIComponent(
    `Attached / downloaded file: ${filename} (${list.length} items, scope: ${label}).\n\nCSV Preview:\n${previewRows}`
  );
  window.location.href = `mailto:${encodeURIComponent(email)}?subject=${subject}&body=${body}`;
  showToast(`Prepared CSV & email draft for ${email}`);
}

function getScopedExportItems() {
  const scope = document.getElementById('export-category-select').value;
  const list = scope === 'all' ? state.items : state.items.filter((i) => i.category === scope);
  const label = scope === 'all' ? 'All Categories' : CATEGORIES[scope]?.label || scope;
  return { list, scope, label };
}

/* ---------------- MODALS ---------------- */
function openModal(title, bodyHtml) {
  document.getElementById('modal-title').textContent = title;
  const body = document.getElementById('modal-body');
  body.innerHTML = bodyHtml;
  document.getElementById('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
  document.getElementById('modal-body').innerHTML = '';
}

function openItemDetailModal(itemId) {
  const item = state.items.find((i) => i.id === itemId);
  if (!item) return;
  const cat = CATEGORIES[item.category] || CATEGORIES.alcohol;
  const logs = Array.isArray(item.weightLogs) ? item.weightLogs : [];

  const weightSection =
    item.category === 'alcohol'
      ? `
      ${
        item.prevDayWeightG > 0
          ? `<div class="prev-shift-pill">
               <span><strong>Prev (${escapeHtml(item.prevDayLabel || 'Prev Shift')}):</strong> ${formatWeight(item.prevDayWeightG, 'oz')} (~${Math.round(gramsToLiquidMl(item.tareWeightG ? Math.max(0, item.prevDayWeightG - item.tareWeightG) : item.prevDayWeightG, item.abv || 40))} mL)</span>
             </div>`
          : ''
      }
      <div class="mt-12" style="padding-top:10px; border-top:1px solid var(--border);">
        <div class="card-header-row">
          <span class="small-label" style="margin:0;">Intraday Weight Entries (${logs.length})</span>
          <button type="button" id="detail-add-weight-btn" class="mini-action-link">+ Log Weight (oz)</button>
        </div>
        <div class="weight-log-list">
          ${
            logs.length === 0
              ? '<div class="item-meta">No weight entries recorded yet.</div>'
              : logs
                  .slice()
                  .reverse()
                  .map(
                    (log) => {
                      const netG = item.tareWeightG ? Math.max(0, log.weightG - item.tareWeightG) : log.weightG;
                      const netMl = Math.round(gramsToLiquidMl(netG, item.abv || 40));
                      return `
                  <div class="weight-log-row">
                    <div>
                      <strong>${escapeHtml(log.label || 'Check')}</strong>
                      <div class="item-meta">${escapeHtml((log.timestamp || '').replace('T', ' ').slice(0, 16))}</div>
                    </div>
                    <div style="display:flex; align-items:center; gap:8px;">
                      <strong>${formatWeight(log.weightG, 'oz')} · ${netMl} mL</strong>
                      <button type="button" class="mini-action-link" data-del-log="${escapeHtml(log.id)}" style="background:#fee2e2; color:#b91c1c;">×</button>
                    </div>
                  </div>
                `;
                    }
                  )
                  .join('')
          }
        </div>
      </div>
    `
      : '';

  openModal(
    item.name,
    `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
        <span class="cat-badge" style="background:${cat.bg}; color:${cat.color};">${escapeHtml(cat.label)}</span>
        <span class="item-meta">${escapeHtml(item.location || 'No location')}</span>
      </div>

      ${
        item.photoDataUrl
          ? `<img src="${item.photoDataUrl}" alt="${escapeHtml(item.name)}" style="width:100%; max-height:170px; object-fit:cover; border-radius:12px; margin-top:10px;" />`
          : ''
      }

      <div class="alc-metrics-row" style="margin-top:12px;">
        <div>
          <div class="alc-metric-label">On Hand</div>
          <div class="alc-metric-val">${item.quantity} ${escapeHtml(item.unit)}</div>
        </div>
        <div>
          <div class="alc-metric-label">Par Level</div>
          <div class="alc-metric-val">${item.parLevel || '-'}</div>
        </div>
        <div>
          <div class="alc-metric-label">SKU / ABC</div>
          <div class="alc-metric-val">${escapeHtml(item.abcCode || item.sku || '-')}</div>
        </div>
      </div>

      ${
        item.vendor || item.wholesaleRange || item.origin
          ? `<div class="item-meta" style="margin-top:6px;">
               ${item.spiritClass ? `<div><strong>Type:</strong> ${escapeHtml(item.spiritClass)}</div>` : ''}
               ${item.vendor ? `<div><strong>Vendor:</strong> ${escapeHtml(item.vendor)}</div>` : ''}
               ${item.wholesaleRange ? `<div><strong>Wholesale:</strong> ${escapeHtml(item.wholesaleRange)}</div>` : ''}
               ${item.origin ? `<div><strong>Origin:</strong> ${escapeHtml(item.origin)}</div>` : ''}
             </div>`
          : ''
      }

      ${item.notes ? `<p class="item-meta" style="margin-top:8px; background:#f8fafc; padding:8px 10px; border-radius:10px;">${escapeHtml(item.notes)}</p>` : ''}

      ${weightSection}

      <div class="btn-grid-2 mt-12">
        <button type="button" id="detail-edit-btn" class="btn btn-primary">Edit Item</button>
        ${
          item.category === 'alcohol'
            ? '<button type="button" id="detail-abc-btn" class="btn btn-secondary">Research ABC</button>'
            : '<button type="button" id="detail-delete-btn" class="btn btn-outline-danger">Delete Item</button>'
        }
      </div>
      ${
        item.category === 'alcohol'
          ? '<button type="button" id="detail-delete-btn" class="btn btn-outline-danger btn-block mt-8">Delete Item</button>'
          : ''
      }
    `
  );

  document.getElementById('detail-edit-btn').addEventListener('click', () => openItemFormModal(item.id));
  document.getElementById('detail-delete-btn').addEventListener('click', async () => {
    state.items = state.items.filter((i) => i.id !== item.id);
    closeModal();
    await persistItems(`Removed "${item.name}"`);
  });

  const addWeightBtn = document.getElementById('detail-add-weight-btn');
  if (addWeightBtn) {
    addWeightBtn.addEventListener('click', () => openLogWeightModal(item.id));
  }

  const abcBtn = document.getElementById('detail-abc-btn');
  if (abcBtn) {
    abcBtn.addEventListener('click', () => openAbcResearchModal(item.id));
  }

  document.querySelectorAll('[data-del-log]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const logId = btn.dataset.delLog;
      item.weightLogs = (item.weightLogs || []).filter((l) => l.id !== logId);
      if (item.weightLogs.length > 0) {
        item.startingWeightG = item.weightLogs[0].weightG;
        item.currentWeightG = item.weightLogs[item.weightLogs.length - 1].weightG;
      } else {
        item.currentWeightG = item.startingWeightG;
      }
      await persistItems('Weight entry removed');
      openItemDetailModal(item.id);
    });
  });
}

function openItemFormModal(editItemId = null) {
  const existing = editItemId ? state.items.find((i) => i.id === editItemId) : null;
  const item = existing || {
    category: state.categoryFilter !== 'all' ? state.categoryFilter : 'alcohol',
    name: '',
    brand: '',
    sku: '',
    abcCode: '',
    vendor: '',
    unit: 'bottle',
    quantity: 1,
    parLevel: 4,
    location: '',
    bottleSizeMl: 750,
    abv: 40,
    tareWeightG: 520,
    fullWeightG: 1240,
    startingWeightG: 1240,
    notes: '',
  };

  const startDispOz = item.startingWeightG ? gramsToOz(item.startingWeightG).toFixed(1) : '';
  const tareDispOz = gramsToOz(item.tareWeightG || 520).toFixed(1);
  const fullDispOz = gramsToOz(item.fullWeightG || 1240).toFixed(1);

  openModal(
    existing ? 'Edit Inventory Item' : 'Add Inventory Item',
    `
      <form id="item-editor-form">
        <div class="form-group">
          <label class="small-label">Product Category</label>
          <select name="category" id="editor-category" class="input-field">
            ${CATEGORY_LIST.map(
              (c) => `<option value="${c.id}" ${item.category === c.id ? 'selected' : ''}>${escapeHtml(c.label)}</option>`
            ).join('')}
          </select>
        </div>

        <div class="form-group">
          <label class="small-label">Item Name</label>
          <input name="name" class="input-field" required value="${escapeHtml(item.name)}" placeholder="e.g. Tito's Handmade Vodka" />
        </div>

        <div class="form-grid-2">
          <div class="form-group">
            <label class="small-label">Brand</label>
            <input name="brand" class="input-field" value="${escapeHtml(item.brand)}" />
          </div>
          <div class="form-group">
            <label class="small-label">Location</label>
            <input name="location" class="input-field" value="${escapeHtml(item.location)}" placeholder="Bar / Cooler" />
          </div>
        </div>

        <div class="form-grid-2">
          <div class="form-group">
            <label class="small-label">Quantity</label>
            <input name="quantity" type="number" step="0.1" class="input-field" value="${item.quantity}" />
          </div>
          <div class="form-group">
            <label class="small-label">Unit &amp; Par Level</label>
            <div class="form-grid-2">
              <input name="unit" id="editor-unit" class="input-field" value="${escapeHtml(item.unit)}" />
              <input name="parLevel" type="number" step="0.1" class="input-field" value="${item.parLevel}" />
            </div>
          </div>
        </div>

        <div class="form-grid-2">
          <div class="form-group">
            <label class="small-label">Vendor / Supplier</label>
            <input name="vendor" class="input-field" value="${escapeHtml(item.vendor)}" />
          </div>
          <div class="form-group">
            <label class="small-label">SKU / UPC</label>
            <input name="sku" class="input-field" value="${escapeHtml(item.sku)}" />
          </div>
        </div>

        <div id="editor-alcohol-section" class="${item.category === 'alcohol' ? '' : 'hidden'}">
          <div class="form-grid-2">
            <div class="form-group">
              <label class="small-label">Starting Weight (oz)</label>
              <input name="startingWeightOz" type="number" step="0.1" class="input-field" value="${startDispOz}" placeholder="e.g. 43.7" />
            </div>
            <div class="form-group">
              <label class="small-label">ABC Product Code</label>
              <input name="abcCode" class="input-field" value="${escapeHtml(item.abcCode)}" placeholder="e.g. 037996" />
            </div>
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label class="small-label">Bottle Size (mL) / ABV%</label>
              <div class="form-grid-2">
                <input name="bottleSizeMl" type="number" class="input-field" value="${item.bottleSizeMl || 750}" />
                <input name="abv" type="number" step="0.1" class="input-field" value="${item.abv || 40}" />
              </div>
            </div>
            <div class="form-group">
              <label class="small-label">Tare / Full (oz)</label>
              <div class="form-grid-2">
                <input name="tareWeightOz" type="number" step="0.1" class="input-field" value="${tareDispOz}" />
                <input name="fullWeightOz" type="number" step="0.1" class="input-field" value="${fullDispOz}" />
              </div>
            </div>
          </div>
        </div>

        <div class="form-group">
          <label class="small-label">Notes</label>
          <textarea name="notes" class="input-field">${escapeHtml(item.notes)}</textarea>
        </div>

        <button type="submit" class="btn btn-primary btn-block mt-10">
          ${existing ? 'Save Changes to .csv' : 'Add Item to .csv'}
        </button>
      </form>
    `
  );

  const catSelect = document.getElementById('editor-category');
  catSelect.addEventListener('change', (e) => {
    const cat = e.target.value;
    document.getElementById('editor-alcohol-section').classList.toggle('hidden', cat !== 'alcohol');
    if (!existing) {
      document.getElementById('editor-unit').value = CATEGORIES[cat]?.defaultUnit || 'each';
    }
  });

  document.getElementById('item-editor-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const category = fd.get('category');
    const nowIso = new Date().toISOString();
    const rawStartOz = parseFloat(fd.get('startingWeightOz'));
    const startG =
      category === 'alcohol' && Number.isFinite(rawStartOz) && rawStartOz > 0
        ? Math.round(ozToGrams(rawStartOz))
        : 0;
    const tareG = category === 'alcohol' ? Math.round(ozToGrams(parseFloat(fd.get('tareWeightOz')) || 18.3)) : 0;
    const fullG = category === 'alcohol' ? Math.round(ozToGrams(parseFloat(fd.get('fullWeightOz')) || 43.7)) : 0;

    if (existing) {
      Object.assign(existing, {
        category,
        name: String(fd.get('name') || '').trim(),
        brand: String(fd.get('brand') || '').trim(),
        location: String(fd.get('location') || '').trim(),
        quantity: parseFloat(fd.get('quantity')) || 0,
        unit: String(fd.get('unit') || 'each').trim(),
        parLevel: parseFloat(fd.get('parLevel')) || 0,
        vendor: String(fd.get('vendor') || '').trim(),
        sku: String(fd.get('sku') || '').trim(),
        abcCode: category === 'alcohol' ? String(fd.get('abcCode') || '').trim() : '',
        bottleSizeMl: category === 'alcohol' ? parseFloat(fd.get('bottleSizeMl')) || 750 : 0,
        abv: category === 'alcohol' ? parseFloat(fd.get('abv')) || 40 : 0,
        tareWeightG: tareG,
        fullWeightG: fullG,
        startingWeightG: startG,
        currentWeightG: existing.currentWeightG || startG,
        notes: String(fd.get('notes') || '').trim(),
        updatedAt: nowIso,
      });
      if (category === 'alcohol' && startG > 0 && (!existing.weightLogs || existing.weightLogs.length === 0)) {
        existing.weightLogs = [{ id: `wl-${Date.now()}`, timestamp: nowIso, weightG: startG, label: 'Starting Weight' }];
      }
      closeModal();
      await persistItems(`Saved "${existing.name}"`);
    } else {
      const created = {
        id: `itm-${Date.now()}`,
        category,
        name: String(fd.get('name') || '').trim(),
        brand: String(fd.get('brand') || '').trim(),
        sku: String(fd.get('sku') || '').trim(),
        abcCode: category === 'alcohol' ? String(fd.get('abcCode') || '').trim() : '',
        abcState: category === 'alcohol' ? (state.settings.abcState || 'NC') : '',
        abcUrl: '',
        vendor: String(fd.get('vendor') || '').trim(),
        wholesaleRange: '',
        spiritClass: '',
        origin: '',
        unit: String(fd.get('unit') || 'each').trim(),
        quantity: parseFloat(fd.get('quantity')) || 0,
        parLevel: parseFloat(fd.get('parLevel')) || 0,
        location: String(fd.get('location') || '').trim(),
        bottleSizeMl: category === 'alcohol' ? parseFloat(fd.get('bottleSizeMl')) || 750 : 0,
        abv: category === 'alcohol' ? parseFloat(fd.get('abv')) || 40 : 0,
        tareWeightG: tareG,
        fullWeightG: fullG,
        startingWeightG: startG,
        currentWeightG: startG,
        weightLogs:
          category === 'alcohol' && startG > 0
            ? [{ id: `wl-${Date.now()}`, timestamp: nowIso, weightG: startG, label: 'Starting Weight' }]
            : [],
        notes: String(fd.get('notes') || '').trim(),
        photoDataUrl: '',
        researchVerified: false,
        updatedAt: nowIso,
      };
      state.items.unshift(created);
      closeModal();
      await persistItems(`Added "${created.name}"`);
    }
  });
}

function openLogWeightModal(itemId) {
  const item = state.items.find((i) => i.id === itemId);
  if (!item) return;
  const latestG = item.currentWeightG || item.startingWeightG || item.fullWeightG || 1000;
  const defaultOz = gramsToOz(latestG).toFixed(1);
  const netG = item.tareWeightG ? Math.max(0, latestG - item.tareWeightG) : latestG;
  const estMl = Math.round(gramsToLiquidMl(netG, item.abv || 40));

  openModal(
    `Weigh In: ${item.name}`,
    `
      <div class="item-meta">
        Current: <strong>${formatWeight(latestG, 'oz')} (~${estMl} mL)</strong> · Starting: <strong>${item.startingWeightG ? formatWeight(item.startingWeightG, 'oz') : 'Not set'}</strong>
      </div>
      <form id="log-weight-form" class="mt-10">
        <div class="form-group">
          <label class="small-label">Scale Reading (oz)</label>
          <input id="weight-input-val" name="weightOz" type="number" step="0.1" required class="input-field" value="${defaultOz}" />
          <div class="item-meta" style="margin-top:4px;">${item.bottleSizeMl || 750} mL bottle · 1.5 oz = 44 mL standard pour</div>
        </div>
        <div class="form-group">
          <label class="small-label">Check / Shift Label</label>
          <input id="weight-label-input" name="label" class="input-field" value="Mid-Shift Check" />
        </div>
        <div class="hint-pills" style="margin-top:6px;">
          <button type="button" class="pill-btn" data-preset-label="Opening Shift">Opening</button>
          <button type="button" class="pill-btn" data-preset-label="Mid-Shift Check">Mid-Shift</button>
          <button type="button" class="pill-btn" data-preset-label="Happy Hour">Happy Hour</button>
          <button type="button" class="pill-btn" data-preset-label="Closing Count">Closing</button>
        </div>
        <label style="display:flex; align-items:center; gap:8px; font-size:12.5px; margin:10px 0;">
          <input type="checkbox" name="asStarting" ${!item.startingWeightG ? 'checked' : ''} />
          Set as today's Starting Weight
        </label>
        <button type="submit" class="btn btn-primary btn-block">Save Weight Entry to .csv</button>
      </form>
    `
  );

  document.querySelectorAll('[data-preset-label]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('weight-label-input').value = btn.dataset.presetLabel;
    });
  });

  document.getElementById('log-weight-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const valOz = parseFloat(fd.get('weightOz'));
    if (!Number.isFinite(valOz) || valOz <= 0) {
      showToast('Enter a valid positive weight in oz.');
      return;
    }
    const weightG = Math.round(ozToGrams(valOz));
    const nowIso = new Date().toISOString();
    const label = String(fd.get('label') || 'Check').trim();
    const asStart = fd.get('asStarting') === 'on';

    if (!Array.isArray(item.weightLogs)) item.weightLogs = [];
    if (asStart || !item.startingWeightG) {
      item.startingWeightG = weightG;
    }
    item.currentWeightG = weightG;
    item.weightLogs.push({
      id: `wl-${Date.now()}`,
      timestamp: nowIso,
      weightG,
      label,
    });
    item.updatedAt = nowIso;

    closeModal();
    await persistItems(`Logged ${formatWeight(weightG, 'oz')} for ${item.name}`);
  });
}

async function openAbcResearchModal(itemId) {
  const item = state.items.find((i) => i.id === itemId);
  if (!item) return;
  const activeState = state.settings.abcState || 'NC';

  openModal(
    `ABC & Bottle Weight Research`,
    `<div style="padding:20px; text-align:center;"><div class="spinner" style="margin:0 auto 10px;"></div><div class="item-meta">Searching ${escapeHtml(activeState)} ABC, bottle tare weight catalog &amp; live beverage records...</div></div>`
  );

  const report = await researchAlcoholItem(item, activeState);
  const sf = report.suggestedFields;
  const ws = report.weightSpecs;

  openModal(
    `ABC & Bottle Weight Research`,
    `
      <div class="item-meta">
        <strong>${escapeHtml(item.name)}</strong> · Jurisdiction: <strong>${escapeHtml(report.stateName)}</strong>
      </div>
      <div class="abc-chip-row" style="margin-top:8px;">
        ${report.sources.map((s) => `<span class="info-chip">${escapeHtml(s)}</span>`).join('')}
      </div>

      <div class="alc-metrics-row" style="margin-top:10px;">
        <div>
          <div class="alc-metric-label">ABC Code</div>
          <div class="alc-metric-val">${escapeHtml(sf.abcCode || 'Lookup')}</div>
        </div>
        <div>
          <div class="alc-metric-label">ABV / Volume</div>
          <div class="alc-metric-val">${sf.abv || 40}% / ${sf.bottleSizeMl || 750} mL</div>
        </div>
        <div>
          <div class="alc-metric-label">Tare / Full (oz)</div>
          <div class="alc-metric-val">${ws.tareOz} / ${ws.fullOz} oz</div>
        </div>
      </div>

      <div class="item-meta" style="background:#f8fafc; padding:10px; border-radius:10px;">
        <div><strong>Weight Accuracy:</strong> ${escapeHtml(ws.weightSource)} (Net liquid: ${ws.netLiquidOz} oz / ${ws.bottleSizeMl} mL)</div>
        <div><strong>Spirit Class:</strong> ${escapeHtml(sf.spiritClass || 'Verify online')}</div>
        <div><strong>Vendor / Dist.:</strong> ${escapeHtml(sf.vendor || '-')}</div>
        <div><strong>Est. Wholesale:</strong> ${escapeHtml(sf.wholesaleRange || '-')}</div>
        <div><strong>Origin:</strong> ${escapeHtml(sf.origin || '-')}</div>
        ${sf.notes ? `<div style="margin-top:4px;"><strong>Details:</strong> ${escapeHtml(sf.notes)}</div>` : ''}
      </div>

      <button type="button" id="apply-abc-research-btn" class="btn btn-primary btn-block mt-10">
        Apply Researched Details to Item
      </button>

      <div class="small-label mt-12">State ABC &amp; Reliable Bottle Weight Sources</div>
      <div class="research-link-list">
        ${report.externalUrls
          .map(
            (lnk) => `
          <a class="research-link-item" href="${escapeHtml(lnk.url)}" target="_blank" rel="noopener noreferrer">
            <span>${escapeHtml(lnk.label)}</span>
            <span>Open ↗</span>
          </a>
        `
          )
          .join('')}
      </div>
    `
  );

  document.getElementById('apply-abc-research-btn').addEventListener('click', async () => {
    Object.assign(item, {
      brand: sf.brand || item.brand,
      sku: sf.sku || item.sku,
      abcCode: sf.abcCode || item.abcCode,
      abcState: sf.abcState,
      abcUrl: sf.abcUrl,
      vendor: sf.vendor || item.vendor,
      wholesaleRange: sf.wholesaleRange || item.wholesaleRange,
      spiritClass: sf.spiritClass || item.spiritClass,
      origin: sf.origin || item.origin,
      bottleSizeMl: sf.bottleSizeMl || item.bottleSizeMl,
      abv: sf.abv || item.abv,
      tareWeightG: sf.tareWeightG || item.tareWeightG,
      fullWeightG: sf.fullWeightG || item.fullWeightG,
      notes: sf.notes || item.notes,
      researchVerified: true,
      updatedAt: new Date().toISOString(),
    });
    closeModal();
    await persistItems(`Updated ${report.stateCode} ABC & weight details for ${item.name}`);
  });
}

function openResetInventoryModal() {
  openModal(
    'Reset Inventory',
    `
      <p class="item-meta" style="margin-top:0;">
        Choose how you want to reset your restaurant inventory. Your on-device <code>.csv</code> file updates immediately.
      </p>
      <div style="display:flex; flex-direction:column; gap:10px; margin-top:12px;">
        <button type="button" id="reset-clear-all-btn" class="btn btn-outline-danger btn-block">
          Clear All Inventory (0 items)
        </button>
        <button type="button" id="reset-shift-weights-btn" class="btn btn-secondary btn-block">
          Reset Shift Weights Only (Keep Items)
        </button>
        <button type="button" id="reset-restore-samples-btn" class="btn btn-outline btn-block">
          Restore Starter Sample Inventory
        </button>
      </div>
    `
  );

  document.getElementById('reset-clear-all-btn').addEventListener('click', async () => {
    state.items = [];
    state.categoryFilter = 'all';
    state.lowStockOnly = false;
    state.searchQuery = '';
    closeModal();
    await persistItems('Inventory cleared (0 items)');
  });

  document.getElementById('reset-shift-weights-btn').addEventListener('click', async () => {
    state.items = rolloverShiftInventory(state.items, 'Opening Shift');
    closeModal();
    await persistItems('Saved previous shift weights & started new shift');
  });

  document.getElementById('reset-restore-samples-btn').addEventListener('click', async () => {
    state.items = createStarterInventory();
    state.categoryFilter = 'all';
    state.lowStockOnly = false;
    closeModal();
    await persistItems('Restored starter sample inventory');
  });
}

function openRawCsvModal() {
  const csvStr = state.lastCsvString || itemsToCsv(state.items);
  openModal(
    'On-Device .csv File Contents',
    `
      <p class="item-meta" style="margin-top:0;">This exact RFC-4180 <code>.csv</code> file is stored locally on your device and updates automatically on every edit.</p>
      <pre class="raw-csv-pre">${escapeHtml(csvStr)}</pre>
      <button type="button" id="modal-download-csv-btn" class="btn btn-primary btn-block mt-10">Download .csv Copy</button>
    `
  );
  document.getElementById('modal-download-csv-btn').addEventListener('click', () => {
    const blob = new Blob([csvStr], { type: 'text/csv;charset=utf-8' });
    triggerBlobDownload(blob, `restaurant-inventory-${new Date().toISOString().slice(0, 10)}.csv`);
    showToast('Downloaded .csv file');
  });
}

/* ---------------- NAVIGATION & EVENTS ---------------- */
function switchTab(tabId) {
  state.activeTab = tabId;
  document.getElementById('header-title').textContent = TAB_TITLES[tabId] || 'Inventory';
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.tab === tabId);
  });
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabId);
  });
  if (tabId !== 'scan') {
    stopLiveCamera();
  }
}

function bindEvents() {
  // Desktop frame toggle
  const shell = document.getElementById('desktop-shell');
  const frameBtn = document.getElementById('toggle-frame-btn');
  frameBtn.addEventListener('click', () => {
    const isIphone = shell.classList.contains('iphone-mode');
    shell.classList.toggle('iphone-mode', !isIphone);
    shell.classList.toggle('full-mode', isIphone);
    frameBtn.textContent = isIphone ? 'iPhone Frame' : 'Expand Full Width';
  });

  // Bottom tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Header add button
  document.getElementById('header-add-btn').addEventListener('click', () => openItemFormModal());

  // Modal close
  document.getElementById('modal-close-btn').addEventListener('click', closeModal);
  document.getElementById('modal-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });

  // Inventory filters
  document.getElementById('inventory-search').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderInventoryTab();
  });

  document.getElementById('low-stock-filter-btn').addEventListener('click', () => {
    state.lowStockOnly = !state.lowStockOnly;
    renderInventoryTab();
  });

  document.getElementById('hide-empty-inv-btn').addEventListener('click', () => {
    state.settings.hideEmptyBottles = !state.settings.hideEmptyBottles;
    saveSettings(state.settings);
    renderAllTabs();
  });

  document.getElementById('inventory-reset-btn').addEventListener('click', openResetInventoryModal);

  document.getElementById('category-pills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cat]');
    if (!btn) return;
    state.categoryFilter = btn.dataset.cat;
    renderInventoryTab();
  });

  // Inventory list delegation
  document.getElementById('inventory-list').addEventListener('click', async (e) => {
    const unhideBtn = e.target.closest('[data-unhide-empty]');
    if (unhideBtn) {
      state.settings.hideEmptyBottles = false;
      saveSettings(state.settings);
      renderAllTabs();
      return;
    }
    const stepBtn = e.target.closest('[data-qty-delta]');
    if (stepBtn) {
      const item = state.items.find((i) => i.id === stepBtn.dataset.id);
      if (!item) return;
      const delta = Number(stepBtn.dataset.qtyDelta);
      item.quantity = Math.max(0, Number((item.quantity + delta).toFixed(2)));
      item.updatedAt = new Date().toISOString();
      await persistItems();
      return;
    }

    const weighBtn = e.target.closest('[data-weigh-id]');
    if (weighBtn) {
      openLogWeightModal(weighBtn.dataset.weighId);
      return;
    }

    const editBtn = e.target.closest('[data-edit-id]');
    if (editBtn) {
      openItemFormModal(editBtn.dataset.editId);
      return;
    }

    const card = e.target.closest('.item-card');
    if (card && !e.target.closest('[data-no-open]')) {
      openItemDetailModal(card.dataset.itemId);
    }
  });

  // Scan AI tab
  document.getElementById('scan-category-hints').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-scan-hint]');
    if (!btn) return;
    state.scanCategoryHint = btn.dataset.scanHint;
    renderScanControls();
  });

  document.getElementById('iphone-camera-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    stopLiveCamera();
    const reader = new FileReader();
    reader.onload = () => {
      runImageScan(String(reader.result), { fileName: file.name });
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  document.getElementById('toggle-live-camera-btn').addEventListener('click', () => {
    if (state.cameraStream) stopLiveCamera();
    else startLiveCamera(false);
  });

  document.getElementById('scan-barcode-cam-btn').addEventListener('click', () => {
    if (state.cameraStream) stopLiveCamera();
    else startLiveCamera(true);
  });

  document.getElementById('barcode-lookup-btn').addEventListener('click', () => {
    const val = document.getElementById('barcode-manual-input').value;
    runBarcodeLookup(val);
  });

  document.getElementById('barcode-manual-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runBarcodeLookup(e.target.value);
    }
  });

  document.querySelectorAll('[data-test-barcode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.dataset.testBarcode;
      document.getElementById('barcode-manual-input').value = code;
      runBarcodeLookup(code);
    });
  });

  document.getElementById('snap-live-btn').addEventListener('click', () => {
    const video = document.getElementById('camera-video');
    if (!video.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    stopLiveCamera();
    runImageScan(dataUrl, { fileName: 'camera-capture.jpg' });
  });

  document.getElementById('sample-photo-buttons').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sample-id]');
    if (!btn) return;
    const sample = SAMPLE_SCAN_PHOTOS.find((s) => s.id === btn.dataset.sampleId);
    if (!sample) return;
    stopLiveCamera();
    runImageScan(sample.imageUrl, { sampleId: sample.id, fileName: sample.label });
  });

  // Bar Weights tab
  document.getElementById('weight-unit-toggle').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-unit]');
    if (!btn) return;
    state.settings.weightUnit = btn.dataset.unit;
    saveSettings(state.settings);
    renderAllTabs();
  });

  document.getElementById('hide-empty-alcohol-btn').addEventListener('click', () => {
    state.settings.hideEmptyBottles = !state.settings.hideEmptyBottles;
    saveSettings(state.settings);
    renderAllTabs();
  });

  document.getElementById('rollover-shift-btn').addEventListener('click', async () => {
    state.items = rolloverShiftInventory(state.items, 'Opening Shift');
    await persistItems('Saved shift leftovers & started next shift');
    if (state.settings.autoSendCsvEmail && state.settings.exportEmail) {
      await sendCsvToConfiguredEmail({ triggeredBy: 'shift-close' });
    }
  });

  document.getElementById('alcohol-list').addEventListener('click', async (e) => {
    const unhideBtn = e.target.closest('[data-unhide-empty]');
    if (unhideBtn) {
      state.settings.hideEmptyBottles = false;
      saveSettings(state.settings);
      renderAllTabs();
      return;
    }
    const usePrevBtn = e.target.closest('[data-use-prev-id]');
    if (usePrevBtn) {
      const item = state.items.find((i) => i.id === usePrevBtn.dataset.usePrevId);
      if (item && item.prevDayWeightG > 0) {
        const nowIso = new Date().toISOString();
        item.startingWeightG = item.prevDayWeightG;
        item.currentWeightG = item.prevDayWeightG;
        item.weightLogs = [
          {
            id: `wl-prev-${Date.now()}`,
            timestamp: nowIso,
            weightG: item.prevDayWeightG,
            label: 'Carried Over from Prev Shift',
          },
        ];
        item.updatedAt = nowIso;
        await persistItems(`Set starting weight from previous shift for ${item.name}`);
      }
      return;
    }
    const weighBtn = e.target.closest('[data-weigh-id]');
    if (weighBtn) {
      openLogWeightModal(weighBtn.dataset.weighId);
      return;
    }
    const researchBtn = e.target.closest('[data-research-id]');
    if (researchBtn) {
      openAbcResearchModal(researchBtn.dataset.researchId);
      return;
    }
    const openBtn = e.target.closest('[data-open-id]');
    if (openBtn) {
      openItemDetailModal(openBtn.dataset.openId);
    }
  });

  // CSV Storage & Export tab
  document.getElementById('preview-csv-btn').addEventListener('click', openRawCsvModal);

  document.getElementById('save-csv-device-btn').addEventListener('click', async () => {
    const csvStr = itemsToCsv(state.items);
    const filename = `restaurant-inventory-${new Date().toISOString().slice(0, 10)}.csv`;
    if (window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: 'CSV File', accept: { 'text/csv': ['.csv'] } }],
        });
        const writable = await handle.createWritable();
        await writable.write(csvStr);
        await writable.close();
        showToast('Saved .csv file to device');
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }
    triggerBlobDownload(new Blob([csvStr], { type: 'text/csv;charset=utf-8' }), filename);
    showToast('Saved .csv to device Downloads / Files');
  });

  document.getElementById('import-csv-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const parsed = csvToItems(String(reader.result || ''));
      if (parsed.length === 0) {
        showToast('No valid rows found in .csv file.');
        return;
      }
      state.items = parsed;
      await persistItems(`Imported ${parsed.length} items from ${file.name}`);
    };
    reader.readAsText(file);
    e.target.value = '';
  });

  document.getElementById('reload-device-data-btn').addEventListener('click', reloadSavedDataFromDevice);

  document.getElementById('reset-demo-btn').addEventListener('click', openResetInventoryModal);

  document.getElementById('save-email-btn').addEventListener('click', () => {
    const email = document.getElementById('setting-export-email').value.trim();
    if (!email || !email.includes('@')) {
      showToast('Enter a valid email address.');
      return;
    }
    state.settings.exportEmail = email;
    state.settings.autoSendCsvEmail = document.getElementById('setting-auto-send-email').checked;
    state.settings.emailWebhookUrl = document.getElementById('setting-email-webhook').value.trim();
    saveSettings(state.settings);
    renderExportTab();
    showToast(`Saved CSV email: ${email}`);
  });

  document.getElementById('setting-auto-send-email').addEventListener('change', (e) => {
    state.settings.exportEmail = document.getElementById('setting-export-email').value.trim();
    state.settings.autoSendCsvEmail = e.target.checked;
    state.settings.emailWebhookUrl = document.getElementById('setting-email-webhook').value.trim();
    saveSettings(state.settings);
    renderExportTab();
    showToast(e.target.checked ? 'Auto-send CSV armed on shift close' : 'Auto-send CSV disabled');
  });

  document.getElementById('send-csv-email-btn').addEventListener('click', async () => {
    const typedEmail = document.getElementById('setting-export-email').value.trim();
    if (typedEmail) {
      state.settings.exportEmail = typedEmail;
      state.settings.emailWebhookUrl = document.getElementById('setting-email-webhook').value.trim();
      saveSettings(state.settings);
      renderExportTab();
    }
    await sendCsvToConfiguredEmail({ triggeredBy: 'manual-button' });
  });

  document.getElementById('export-csv-btn').addEventListener('click', () => {
    const { list, scope } = getScopedExportItems();
    const csv = itemsToCsv(list);
    triggerBlobDownload(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `inventory-${scope}-${new Date().toISOString().slice(0, 10)}.csv`
    );
    showToast(`Exported ${list.length} items as .csv`);
  });

  document.getElementById('export-json-btn').addEventListener('click', () => {
    const { list, scope, label } = getScopedExportItems();
    const payload = {
      exportedAt: new Date().toISOString(),
      restaurant: state.settings.restaurantName,
      abcState: state.settings.abcState,
      scope: label,
      totalItems: list.length,
      items: list.map(({ photoDataUrl, ...rest }) => rest),
    };
    triggerBlobDownload(
      new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
      `inventory-${scope}-${new Date().toISOString().slice(0, 10)}.json`
    );
    showToast(`Exported ${list.length} items as .json`);
  });

  document.getElementById('export-pdf-btn').addEventListener('click', () => {
    const { list, scope, label } = getScopedExportItems();
    const pdfBlob = generateInventoryPdfBlob(list, {
      restaurantName: state.settings.restaurantName,
      weightUnit: state.settings.weightUnit,
      filterLabel: label,
    });
    triggerBlobDownload(pdfBlob, `inventory-${scope}-${new Date().toISOString().slice(0, 10)}.pdf`);
    showToast(`Exported ${list.length} items as .pdf`);
  });

  document.getElementById('export-weights-csv-btn').addEventListener('click', () => {
    const csv = weightLogsToCsv(state.items);
    triggerBlobDownload(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `alcohol-weight-logs-${new Date().toISOString().slice(0, 10)}.csv`
    );
    showToast('Exported alcohol weight timeline (.csv)');
  });

  // Settings
  document.getElementById('setting-ai-provider').addEventListener('change', (e) => {
    document.getElementById('api-key-group').classList.toggle('hidden', e.target.value === 'demo');
  });

  document.getElementById('save-settings-btn').addEventListener('click', () => {
    state.settings.restaurantName = document.getElementById('setting-restaurant-name').value.trim() || 'Restaurant Inventory';
    state.settings.abcState = document.getElementById('setting-abc-state').value;
    state.settings.aiProvider = document.getElementById('setting-ai-provider').value;
    state.settings.aiApiKey = document.getElementById('setting-ai-key').value.trim();
    saveSettings(state.settings);
    renderAllTabs();
    showToast('Settings saved locally');
  });
}

async function init() {
  bindEvents();
  const localCsv = loadCsvTextFromLocalStorage();
  if (localCsv) {
    const parsed = csvToItems(localCsv);
    state.items = parsed;
    state.lastCsvString = localCsv;
  } else {
    state.items = createStarterInventory();
    state.lastCsvString = itemsToCsv(state.items);
  }
  const rolled = autoRolloverPreviousDay(state.items);
  if (rolled.changed) {
    state.items = rolled.items;
    state.lastCsvString = itemsToCsv(state.items);
  }
  state.lastSavedAt = new Date();
  updateCsvStatusUI();
  renderAllTabs();

  // Mirror / hydrate from IndexedDB in background without blocking initial paint
  const loaded = await loadCsvFromDevice();
  if (!localCsv && loaded.items && loaded.items.length > 0) {
    const idbRolled = autoRolloverPreviousDay(loaded.items);
    state.items = idbRolled.items;
    state.lastCsvString = idbRolled.changed ? itemsToCsv(state.items) : loaded.csv;
    updateCsvStatusUI();
    renderAllTabs();
  } else if (!localCsv || rolled.changed) {
    await saveCsvToDevice(state.items);
  }
}

init();
