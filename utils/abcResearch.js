/**
 * Alcohol online research engine combining State ABC lookup portals,
 * vendor/distributor search links, curated bar reference data, and
 * live CORS-safe Open Food Facts / Wikipedia enrichment when online.
 */

import { ALCOHOL_CATALOG, STATE_ABC_PORTALS, VENDOR_PORTALS } from '../data/catalog.js';

function timeoutFetch(url, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function queryOpenFoodFacts(query) {
  try {
    const url = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(query)}&search_simple=1&action=process&json=1&page_size=3`;
    const resp = await timeoutFetch(url, 4000);
    if (!resp.ok) return null;
    const data = await resp.json();
    const product = Array.isArray(data?.products) ? data.products.find((p) => p.product_name) : null;
    if (!product) return null;
    return {
      source: 'Open Food Facts (Live Web)',
      productName: product.product_name || '',
      brands: product.brands || '',
      code: product.code || '',
      quantity: product.quantity || '',
      alcoholVal: product.nutriments?.alcohol_100g || product.nutriments?.alcohol || null,
      origins: product.origins || product.countries || '',
      url: product.url || `https://world.openfoodfacts.org/product/${product.code || ''}`,
    };
  } catch {
    return null;
  }
}

async function queryWikipediaSummary(query) {
  try {
    const clean = query.replace(/\b(750ml|1l|1000ml|bottle|liter)\b/gi, '').trim();
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(clean)}&format=json&origin=*&srlimit=1`;
    const resp = await timeoutFetch(searchUrl, 4000);
    if (!resp.ok) return null;
    const data = await resp.json();
    const hit = data?.query?.search?.[0];
    if (!hit?.title) return null;

    const summaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(hit.title)}`;
    const sResp = await timeoutFetch(summaryUrl, 4000);
    if (!sResp.ok) return null;
    const summary = await sResp.json();
    return {
      source: 'Wikipedia Beverage Reference (Live Web)',
      title: summary.title || hit.title,
      extract: summary.extract || '',
      url: summary.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title)}`,
    };
  } catch {
    return null;
  }
}

export function getStateAbcPortal(stateCode) {
  return STATE_ABC_PORTALS.find((s) => s.code === stateCode) || STATE_ABC_PORTALS[0];
}

export async function researchAlcoholItem(item, stateCode = 'VA') {
  const query = `${item.brand ? `${item.brand} ` : ''}${item.name || ''}`.trim();
  const qLower = query.toLowerCase();
  const statePortal = getStateAbcPortal(stateCode);

  const catalogHit = ALCOHOL_CATALOG.find((entry) =>
    entry.keywords.some((kw) => qLower.includes(kw))
  );

  // Run live web queries in parallel with safe timeouts
  const [offResult, wikiResult] = await Promise.all([
    queryOpenFoodFacts(query),
    queryWikipediaSummary(query),
  ]);

  const abcSearchUrl = statePortal.searchUrl(query);
  const vendorLinks = VENDOR_PORTALS.map((v) => ({
    name: v.name,
    url: v.url(query),
  }));

  const sources = [];
  if (catalogHit) sources.push('Bar Reference Catalog (ABC & Tare Weights)');
  if (offResult) sources.push(offResult.source);
  if (wikiResult) sources.push(wikiResult.source);
  sources.push(`${statePortal.name} Direct Search`);

  const extraNotes = [];
  if (catalogHit?.notes) extraNotes.push(catalogHit.notes);
  if (wikiResult?.extract) extraNotes.push(wikiResult.extract.slice(0, 220) + (wikiResult.extract.length > 220 ? '...' : ''));

  return {
    query,
    stateCode: statePortal.code,
    stateName: statePortal.name,
    stateLicenseNote: statePortal.licenseNote,
    abcSearchUrl,
    vendorLinks,
    sources,
    liveWebHit: Boolean(offResult || wikiResult),
    externalUrls: [
      { label: `${statePortal.name} Product Lookup`, url: abcSearchUrl },
      ...(offResult?.url ? [{ label: 'Open Food Facts Record', url: offResult.url }] : []),
      ...(wikiResult?.url ? [{ label: `Wikipedia: ${wikiResult.title}`, url: wikiResult.url }] : []),
      ...vendorLinks.map((v) => ({ label: v.name, url: v.url })),
    ],
    suggestedFields: {
      brand: item.brand || catalogHit?.brand || offResult?.brands || '',
      sku: item.sku || catalogHit?.sku || offResult?.code || '',
      abcCode: item.abcCode || catalogHit?.abcCode || '',
      abcState: statePortal.code,
      abcUrl: abcSearchUrl,
      vendor: item.vendor || catalogHit?.vendor || 'Verify Local Distributor',
      wholesaleRange: item.wholesaleRange || catalogHit?.wholesaleRange || 'Check State ABC / Vendor Portal',
      spiritClass: item.spiritClass || catalogHit?.spiritClass || '',
      origin: item.origin || catalogHit?.origin || offResult?.origins || '',
      bottleSizeMl: item.bottleSizeMl || catalogHit?.bottleSizeMl || 750,
      abv: item.abv || catalogHit?.abv || (offResult?.alcoholVal ? Number(offResult.alcoholVal) : 0),
      tareWeightG: item.tareWeightG || catalogHit?.tareWeightG || 520,
      fullWeightG: item.fullWeightG || catalogHit?.fullWeightG || 1240,
      notes: extraNotes.join(' ') || item.notes || '',
    },
  };
}
