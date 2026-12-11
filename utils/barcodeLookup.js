/**
 * On-device BarcodeDetector integration + live internet barcode lookup
 * (Open Food Facts, UPCitemdb, and catalog fallback) to auto-populate alcohol bottles.
 */

import { ALCOHOL_CATALOG } from '../data/catalog.js';
import { liquidDensityFromAbv } from './csvStore.js';

const BARCODE_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf'];

function timeoutFetch(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

export function isBarcodeDetectorSupported() {
  return typeof window !== 'undefined' && 'BarcodeDetector' in window;
}

export async function createDeviceBarcodeDetector() {
  if (!isBarcodeDetectorSupported()) return null;
  try {
    const supported = typeof window.BarcodeDetector.getSupportedFormats === 'function'
      ? await window.BarcodeDetector.getSupportedFormats()
      : BARCODE_FORMATS;
    const formats = BARCODE_FORMATS.filter((f) => supported.includes(f));
    return new window.BarcodeDetector({ formats: formats.length > 0 ? formats : supported });
  } catch {
    return null;
  }
}

export async function detectBarcodeFromImageUrl(imageDataUrl) {
  const detector = await createDeviceBarcodeDetector();
  if (!detector) return null;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = async () => {
      try {
        const results = await detector.detect(img);
        const hit = Array.isArray(results) && results.find((r) => r.rawValue);
        resolve(hit ? { rawValue: hit.rawValue.trim(), format: hit.format || 'barcode' } : null);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = imageDataUrl;
  });
}

function parseBottleSizeMl(quantityText, fallback = 750) {
  const str = String(quantityText || '').toLowerCase();
  const mlMatch = str.match(/(\d+(?:\.\d+)?)\s*ml\b/);
  if (mlMatch) return Math.round(parseFloat(mlMatch[1]));
  const clMatch = str.match(/(\d+(?:\.\d+)?)\s*cl\b/);
  if (clMatch) return Math.round(parseFloat(clMatch[1]) * 10);
  const lMatch = str.match(/(\d+(?:\.\d+)?)\s*l(?:iter|itre)?s?\b/);
  if (lMatch) return Math.round(parseFloat(lMatch[1]) * 1000);
  const ozMatch = str.match(/(\d+(?:\.\d+)?)\s*(?:fl\s*)?oz\b/);
  if (ozMatch) return Math.round(parseFloat(ozMatch[1]) * 29.5735);
  return fallback;
}

function estimateTareG(bottleSizeMl) {
  if (bottleSizeMl >= 1700) return 860;
  if (bottleSizeMl >= 950) return 540;
  if (bottleSizeMl >= 700) return 525;
  return Math.round(bottleSizeMl * 0.72);
}

async function fetchOpenFoodFactsByCode(code) {
  const candidates = code.length === 12 ? [code, `0${code}`] : [code];
  for (const candidate of candidates) {
    try {
      const resp = await timeoutFetch(
        `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(candidate)}.json`,
        4500
      );
      if (!resp.ok) continue;
      const data = await resp.json();
      if (data?.status === 1 && data?.product?.product_name) {
        const p = data.product;
        return {
          source: 'Open Food Facts (Live Internet)',
          name: p.product_name_en || p.product_name || '',
          brand: p.brands || '',
          quantityText: p.quantity || '',
          abv: Number(p.nutriments?.alcohol_100g || p.nutriments?.alcohol) || 0,
          origin: p.origins || p.countries || '',
          url: p.url || `https://world.openfoodfacts.org/product/${candidate}`,
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function fetchUpcItemDb(code) {
  try {
    const resp = await timeoutFetch(
      `https://api.upcitemdb.com/prod/trial/lookup?upc=${encodeURIComponent(code)}`,
      4500
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    const item = Array.isArray(data?.items) ? data.items[0] : null;
    if (!item?.title) return null;
    return {
      source: 'UPCitemdb (Live Internet)',
      name: item.title || '',
      brand: item.brand || '',
      quantityText: item.size || item.description || item.title || '',
      abv: 0,
      origin: '',
      url: `https://www.upcitemdb.com/upc/${encodeURIComponent(code)}`,
    };
  } catch {
    return null;
  }
}

export async function lookupBarcodeOnline(rawBarcode, categoryHint = 'alcohol') {
  const code = String(rawBarcode || '').replace(/\s+/g, '').trim();
  if (!code) {
    throw new Error('Enter or scan a valid barcode.');
  }

  // Run live internet lookups in parallel
  const [offHit, upcHit] = await Promise.all([
    fetchOpenFoodFactsByCode(code),
    fetchUpcItemDb(code),
  ]);

  const internetHit = offHit || upcHit;
  const normalizedVariants = new Set([code, code.replace(/^0+/, ''), `0${code}`]);
  const catalogHit = ALCOHOL_CATALOG.find((entry) => {
    const skuNorm = String(entry.sku || '').trim();
    return normalizedVariants.has(skuNorm) || normalizedVariants.has(skuNorm.replace(/^0+/, ''));
  });

  // Also check if internet result name matches a catalog bottle for accurate tare weights
  const combinedName = internetHit?.name || catalogHit?.name || '';
  const nameCatalogMatch =
    catalogHit ||
    ALCOHOL_CATALOG.find((entry) =>
      entry.keywords.some((kw) => combinedName.toLowerCase().includes(kw))
    );

  const finalName = internetHit?.name || nameCatalogMatch?.name || `Unlisted Bottle (UPC ${code})`;
  const finalBrand = internetHit?.brand || nameCatalogMatch?.brand || '';
  const bottleSizeMl =
    parseBottleSizeMl(internetHit?.quantityText, 0) ||
    nameCatalogMatch?.bottleSizeMl ||
    750;
  const abv = internetHit?.abv || nameCatalogMatch?.abv || 40;
  const tareWeightG = nameCatalogMatch?.tareWeightG || estimateTareG(bottleSizeMl);
  const fullWeightG =
    nameCatalogMatch?.fullWeightG ||
    Math.round(tareWeightG + bottleSizeMl * liquidDensityFromAbv(abv));

  const sourceLabel = internetHit
    ? internetHit.source
    : nameCatalogMatch
      ? 'Onboard Barcode Catalog (Offline Fallback)'
      : 'Barcode Scanned (Not Found Online)';

  const detectedCategory = categoryHint || 'alcohol';

  return {
    barcode: code,
    foundOnline: Boolean(internetHit),
    sourceUrl: internetHit?.url || `https://world.openfoodfacts.org/product/${encodeURIComponent(code)}`,
    name: finalName,
    brand: finalBrand,
    sku: code,
    abcCode: nameCatalogMatch?.abcCode || '',
    vendor: nameCatalogMatch?.vendor || '',
    wholesaleRange: nameCatalogMatch?.wholesaleRange || '',
    spiritClass: nameCatalogMatch?.spiritClass || '',
    origin: internetHit?.origin || nameCatalogMatch?.origin || '',
    category: detectedCategory,
    unit: detectedCategory === 'alcohol' ? 'bottle' : 'each',
    quantity: 1,
    parLevel: 3,
    bottleSizeMl: detectedCategory === 'alcohol' ? bottleSizeMl : 0,
    abv: detectedCategory === 'alcohol' ? abv : 0,
    tareWeightG: detectedCategory === 'alcohol' ? tareWeightG : 0,
    fullWeightG: detectedCategory === 'alcohol' ? fullWeightG : 0,
    startingWeightG: detectedCategory === 'alcohol' ? fullWeightG : 0,
    confidence: internetHit ? 0.97 : nameCatalogMatch ? 0.93 : 0.65,
    location: detectedCategory === 'alcohol' ? 'Main Bar' : '',
    notes: internetHit
      ? `Auto-populated from internet barcode lookup (${code}) via ${internetHit.source}.`
      : nameCatalogMatch
        ? `Matched barcode ${code} in onboard bar catalog.`
        : `Barcode ${code} scanned; no online match returned — verify bottle name.`,
    mode: sourceLabel,
  };
}
