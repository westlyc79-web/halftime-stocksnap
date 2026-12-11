/**
 * Canonical on-device .csv storage engine and alcohol weight math helpers.
 * All restaurant inventory data is serialized to and restored from RFC-4180 CSV.
 */

const CSV_STORAGE_KEY = 'stocksnap_inventory_csv_v1';
const SETTINGS_STORAGE_KEY = 'stocksnap_settings_v1';
const IDB_NAME = 'stocksnap_device_db';
const IDB_STORE = 'csv_files';
const IDB_FILE_KEY = 'restaurant_inventory.csv';

export const CSV_HEADERS = [
  'id',
  'category',
  'name',
  'brand',
  'sku',
  'abc_code',
  'abc_state',
  'abc_url',
  'vendor',
  'wholesale_range',
  'spirit_class',
  'origin',
  'unit',
  'quantity',
  'par_level',
  'location',
  'bottle_size_ml',
  'abv',
  'tare_weight_oz',
  'full_weight_oz',
  'starting_weight_oz',
  'current_weight_oz',
  'prev_day_weight_oz',
  'prev_day_label',
  'prev_day_timestamp',
  'weight_logs',
  'notes',
  'research_verified',
  'updated_at',
];

export function escapeCsvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeWeightLogs(logs) {
  if (!Array.isArray(logs) || logs.length === 0) return '';
  return logs
    .map((entry) => {
      const ts = (entry.timestamp || '').replace(/[|;]/g, '');
      const wOz = gramsToOz(Number(entry.weightG || 0)).toFixed(2);
      const lbl = (entry.label || 'Check').replace(/[|;]/g, ' ');
      const id = (entry.id || '').replace(/[|;]/g, '');
      return `${ts}|${wOz}oz|${lbl}|${id}`;
    })
    .join('; ');
}

export function parseWeightLogs(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part, idx) => {
      const [timestamp = '', weightStr = '0', label = 'Check', id = ''] = part.split('|');
      const cleaned = weightStr.trim().toLowerCase();
      let weightG = 0;
      if (cleaned.endsWith('oz')) {
        weightG = ozToGrams(parseFloat(cleaned.replace('oz', '')) || 0);
      } else {
        weightG = Number(cleaned) || 0;
      }
      return {
        id: id || `wl-parsed-${idx}-${Date.now()}`,
        timestamp,
        weightG,
        label: label || 'Check',
      };
    })
    .filter((entry) => entry.weightG > 0);
}

export function itemsToCsv(items) {
  const headerLine = CSV_HEADERS.map(escapeCsvCell).join(',');
  const toOzCell = (g) => {
    const num = Number(g) || 0;
    return num > 0 ? Number(gramsToOz(num).toFixed(2)) : 0;
  };
  const rows = items.map((item) => {
    const values = [
      item.id || '',
      item.category || 'alcohol',
      item.name || '',
      item.brand || '',
      item.sku || '',
      item.abcCode || '',
      item.abcState || '',
      item.abcUrl || '',
      item.vendor || '',
      item.wholesaleRange || '',
      item.spiritClass || '',
      item.origin || '',
      item.unit || 'each',
      item.quantity ?? 0,
      item.parLevel ?? 0,
      item.location || '',
      item.bottleSizeMl ?? 0,
      item.abv ?? 0,
      toOzCell(item.tareWeightG),
      toOzCell(item.fullWeightG),
      toOzCell(item.startingWeightG),
      toOzCell(item.currentWeightG),
      toOzCell(item.prevDayWeightG),
      item.prevDayLabel || '',
      item.prevDayTimestamp || '',
      serializeWeightLogs(item.weightLogs),
      item.notes || '',
      item.researchVerified ? 'true' : 'false',
      item.updatedAt || new Date().toISOString(),
    ];
    return values.map(escapeCsvCell).join(',');
  });
  return [headerLine, ...rows].join('\r\n');
}

export function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const text = csvText.replace(/^\uFEFF/, '');

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

export function csvToItems(csvText) {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const indexOf = (name) => headers.indexOf(name);
  const get = (r, name, fallback = '') => {
    const idx = indexOf(name);
    return idx >= 0 && r[idx] !== undefined ? r[idx] : fallback;
  };
  const num = (r, name, fallback = 0) => {
    const v = parseFloat(get(r, name, ''));
    return Number.isFinite(v) ? v : fallback;
  };

  return rows.slice(1).map((r, idx) => {
    const categoryRaw = (get(r, 'category', 'alcohol') || 'alcohol').toLowerCase();
    const category = ['alcohol', 'produce', 'cleaning', 'stationery'].includes(categoryRaw)
      ? categoryRaw
      : 'alcohol';

    const numWeight = (r, ozName, gName, fallback = 0) => {
      if (indexOf(ozName) >= 0) {
        const ozVal = parseFloat(get(r, ozName, ''));
        return Number.isFinite(ozVal) ? ozToGrams(ozVal) : fallback;
      }
      if (indexOf(gName) >= 0) {
        const gVal = parseFloat(get(r, gName, ''));
        return Number.isFinite(gVal) ? gVal : fallback;
      }
      return fallback;
    };

    const startingWeightG = numWeight(r, 'starting_weight_oz', 'starting_weight_g', 0);
    const currentWeightG = numWeight(r, 'current_weight_oz', 'current_weight_g', startingWeightG);
    const prevDayWeightG = numWeight(r, 'prev_day_weight_oz', 'prev_day_weight_g', 0);
    const tareWeightG = numWeight(r, 'tare_weight_oz', 'tare_weight_g', 0);
    const fullWeightG = numWeight(r, 'full_weight_oz', 'full_weight_g', 0);
    let weightLogs = parseWeightLogs(get(r, 'weight_logs', ''));
    if (category === 'alcohol' && startingWeightG > 0 && weightLogs.length === 0) {
      weightLogs = [
        {
          id: `wl-init-${idx}`,
          timestamp: get(r, 'updated_at', new Date().toISOString()),
          weightG: startingWeightG,
          label: 'Starting Weight',
        },
      ];
    }

    return {
      id: get(r, 'id', '') || `itm-csv-${idx}-${Date.now()}`,
      category,
      name: get(r, 'name', 'Untitled Item') || 'Untitled Item',
      brand: get(r, 'brand', ''),
      sku: get(r, 'sku', ''),
      abcCode: get(r, 'abc_code', ''),
      abcState: get(r, 'abc_state', ''),
      abcUrl: get(r, 'abc_url', ''),
      vendor: get(r, 'vendor', ''),
      wholesaleRange: get(r, 'wholesale_range', ''),
      spiritClass: get(r, 'spirit_class', ''),
      origin: get(r, 'origin', ''),
      unit: get(r, 'unit', 'each') || 'each',
      quantity: num(r, 'quantity', 0),
      parLevel: num(r, 'par_level', 0),
      location: get(r, 'location', ''),
      bottleSizeMl: num(r, 'bottle_size_ml', 0),
      abv: num(r, 'abv', 0),
      tareWeightG,
      fullWeightG,
      startingWeightG,
      currentWeightG,
      prevDayWeightG,
      prevDayLabel: get(r, 'prev_day_label', ''),
      prevDayTimestamp: get(r, 'prev_day_timestamp', ''),
      weightLogs,
      notes: get(r, 'notes', ''),
      researchVerified: get(r, 'research_verified', '') === 'true',
      updatedAt: get(r, 'updated_at', new Date().toISOString()),
      photoDataUrl: '',
    };
  });
}

export function weightLogsToCsv(items) {
  const headers = ['item_id', 'item_name', 'brand', 'bottle_size_ml', 'timestamp', 'shift_label', 'weight_oz', 'liquid_remaining_ml', 'delta_from_start_oz'];
  const lines = [headers.join(',')];
  items
    .filter((it) => it.category === 'alcohol')
    .forEach((it) => {
      const logs = Array.isArray(it.weightLogs) ? it.weightLogs : [];
      const tareG = Number(it.tareWeightG) || 0;
      logs.forEach((log) => {
        const deltaOz = it.startingWeightG ? gramsToOz(log.weightG - it.startingWeightG).toFixed(2) : '0';
        const netLiquidG = tareG > 0 ? Math.max(0, log.weightG - tareG) : log.weightG;
        const netMl = Math.round(gramsToLiquidMl(netLiquidG, it.abv || 40));
        lines.push(
          [
            it.id,
            it.name,
            it.brand,
            it.bottleSizeMl || '',
            log.timestamp,
            log.label,
            gramsToOz(log.weightG).toFixed(2),
            netMl,
            deltaOz,
          ]
            .map(escapeCsvCell)
            .join(',')
        );
      });
    });
  return lines.join('\r\n');
}

export function gramsToOz(grams) {
  return (Number(grams) || 0) * 0.0352739619;
}

export function ozToGrams(oz) {
  return (Number(oz) || 0) / 0.0352739619;
}

export function liquidDensityFromAbv(abv = 40) {
  const pct = Math.max(0, Math.min(100, Number(abv) || 0));
  // Ethanol density ~0.789 g/mL, water ~1.0 g/mL
  return 1.0 - (pct / 100) * 0.211;
}

export function gramsToLiquidMl(grams, abv = 40) {
  const g = Math.max(0, Number(grams) || 0);
  const density = liquidDensityFromAbv(abv);
  return g / density;
}

export function formatWeight(grams, unit = 'oz', abv = 40) {
  const g = Number(grams) || 0;
  if (unit === 'mL') {
    return `${Math.round(gramsToLiquidMl(g, abv))} mL`;
  }
  return `${gramsToOz(g).toFixed(1)} oz`;
}

export function calcBottleStats(item) {
  const tare = Number(item.tareWeightG) || 0;
  const full = Number(item.fullWeightG) || 0;
  const start = Number(item.startingWeightG) || 0;
  const current = Number(item.currentWeightG) || start;
  const abv = Number(item.abv) || 40;

  const pouredG = start > 0 && current > 0 ? Math.max(0, start - current) : 0;
  const pouredMl = Math.round(gramsToLiquidMl(pouredG, abv));
  let remainingPct = null;
  let liquidRemainingG = null;

  if (full > tare && tare > 0 && current > 0) {
    const netCapacity = full - tare;
    liquidRemainingG = Math.max(0, current - tare);
    remainingPct = Math.max(0, Math.min(100, Math.round((liquidRemainingG / netCapacity) * 100)));
  } else if (start > 0 && current > 0) {
    remainingPct = Math.max(0, Math.min(100, Math.round((current / start) * 100)));
    liquidRemainingG = current;
  }

  const liquidRemainingMl = liquidRemainingG !== null ? Math.round(gramsToLiquidMl(liquidRemainingG, abv)) : null;
  // Standard 1.5 fl oz pour ≈ 44.36 mL
  const poursRemaining = liquidRemainingMl !== null ? Math.max(0, Math.floor(liquidRemainingMl / 44.36)) : null;

  return {
    startG: start,
    currentG: current,
    startOz: gramsToOz(start),
    currentOz: gramsToOz(current),
    pouredG,
    pouredOz: gramsToOz(pouredG),
    pouredMl,
    remainingPct,
    liquidRemainingG,
    liquidRemainingMl,
    poursRemaining,
  };
}

export function isBottleEmpty(item) {
  if (!item || item.category !== 'alcohol') return false;
  if (Number(item.quantity) <= 0 && (!item.currentWeightG || item.currentWeightG <= (item.tareWeightG || 0) + 5)) {
    return true;
  }
  const stats = calcBottleStats(item);
  if (stats.remainingPct !== null && stats.remainingPct <= 0) return true;
  if (item.tareWeightG > 0 && item.currentWeightG > 0 && item.currentWeightG <= item.tareWeightG + 5) return true;
  return false;
}

export function rolloverShiftInventory(items, nextShiftLabel = 'Opening Shift') {
  const nowIso = new Date().toISOString();
  return items.map((item) => {
    if (item.category !== 'alcohol') return item;
    const logs = Array.isArray(item.weightLogs) ? item.weightLogs : [];
    const lastLog = logs.length > 0 ? logs[logs.length - 1] : null;
    const carryG = item.currentWeightG || lastLog?.weightG || item.startingWeightG || 0;
    return {
      ...item,
      prevDayWeightG: carryG,
      prevDayLabel: lastLog?.label || item.prevDayLabel || 'Previous Shift',
      prevDayTimestamp: lastLog?.timestamp || item.updatedAt || nowIso,
      startingWeightG: carryG,
      currentWeightG: carryG,
      weightLogs:
        carryG > 0
          ? [{ id: `wl-carry-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, timestamp: nowIso, weightG: carryG, label: nextShiftLabel }]
          : [],
      updatedAt: nowIso,
    };
  });
}

export function autoRolloverPreviousDay(items) {
  const todayStr = new Date().toISOString().slice(0, 10);
  let changed = false;
  const updated = items.map((item) => {
    if (item.category !== 'alcohol') return item;
    const logs = Array.isArray(item.weightLogs) ? item.weightLogs : [];
    const lastLog = logs.length > 0 ? logs[logs.length - 1] : null;
    const lastDate = (lastLog?.timestamp || item.updatedAt || '').slice(0, 10);
    if (lastDate && lastDate < todayStr && item.currentWeightG > 0) {
      changed = true;
      const carryG = item.currentWeightG;
      return {
        ...item,
        prevDayWeightG: carryG,
        prevDayLabel: lastLog?.label || 'Previous Day Shift',
        prevDayTimestamp: lastLog?.timestamp || item.updatedAt,
        startingWeightG: carryG,
        weightLogs: [
          {
            id: `wl-auto-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date().toISOString(),
            weightG: carryG,
            label: 'Carried Over (New Day)',
          },
        ],
      };
    }
    return item;
  });
  return { items: updated, changed };
}

function openCsvDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const timer = setTimeout(() => reject(new Error('IndexedDB timeout')), 600);
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        resolve(req.result);
      };
      req.onerror = () => {
        clearTimeout(timer);
        reject(req.error);
      };
      req.onblocked = () => {
        clearTimeout(timer);
        reject(new Error('IndexedDB blocked'));
      };
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

export async function saveCsvToDevice(items) {
  const csv = itemsToCsv(items);
  try {
    localStorage.setItem(CSV_STORAGE_KEY, csv);
  } catch (err) {
    console.warn('localStorage CSV save failed:', err);
  }

  try {
    const db = await openCsvDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put({ csv, updatedAt: new Date().toISOString() }, IDB_FILE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // IndexedDB optional mirror
  }

  return csv;
}

export function loadCsvTextFromLocalStorage() {
  try {
    return localStorage.getItem(CSV_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export async function loadCsvFromDevice() {
  const localCsv = loadCsvTextFromLocalStorage();
  if (localCsv) {
    return { csv: localCsv, items: csvToItems(localCsv), source: 'device-csv' };
  }

  try {
    const db = await openCsvDb();
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_FILE_KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (record && record.csv) {
      return { csv: record.csv, items: csvToItems(record.csv), source: 'indexeddb-csv' };
    }
  } catch {
    // Ignore IDB errors
  }
  return { csv: '', items: null, source: 'none' };
}

export function loadSettings() {
  const defaults = {
    settingsVersion: 3,
    restaurantName: 'Halftime Hangout Inventory',
    abcState: 'NC',
    weightUnit: 'oz',
    hideEmptyBottles: false,
    exportEmail: '',
    autoSendCsvEmail: false,
    emailWebhookUrl: '',
    aiProvider: 'demo',
    aiApiKey: '',
    aiModel: 'gpt-4o-mini',
  };
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed.settingsVersion || parsed.settingsVersion < 2) {
      return {
        ...defaults,
        ...parsed,
        settingsVersion: 3,
        abcState: 'NC',
        weightUnit: 'oz',
      };
    }
    return { ...defaults, ...parsed, settingsVersion: 3 };
  } catch {
    return defaults;
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}
