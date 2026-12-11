/**
 * AI Vision analyzer supporting OpenAI Vision, Google Gemini Vision,
 * and on-device Smart Assist fallback when no API key is configured.
 */

import { ALCOHOL_CATALOG, CATEGORIES, SAMPLE_SCAN_PHOTOS } from '../data/catalog.js';
import { detectBarcodeFromImageUrl, lookupBarcodeOnline } from './barcodeLookup.js';

const SYSTEM_PROMPT = `You are a restaurant inventory AI assistant. Analyze the photo and identify the restaurant inventory item.
Return ONLY valid JSON with these keys:
{
  "name": "specific product name",
  "brand": "brand or manufacturer if visible, else empty string",
  "barcode": "UPC or EAN barcode digits if visible on label, else empty string",
  "category": "one of: alcohol, produce, cleaning, stationery",
  "unit": "appropriate unit such as oz, mL, bottle, case, pack, roll, each",
  "quantity": 1,
  "parLevel": 4,
  "bottleSizeMl": 750,
  "abv": 40,
  "estimatedFullnessPct": 100,
  "confidence": 0.92,
  "notes": "short helpful inventory note"
}
For non-alcohol items set bottleSizeMl and abv to 0. Estimate quantity visible in the photo.`;

function extractJsonObject(text) {
  const match = String(text || '').match(/\{[\s\S]*\}/);
  if (!match) throw new Error('AI response did not contain JSON');
  return JSON.parse(match[0]);
}

function normalizeAiResult(raw, modeLabel) {
  const cat = ['alcohol', 'produce', 'cleaning', 'stationery'].includes(String(raw.category).toLowerCase())
    ? String(raw.category).toLowerCase()
    : 'alcohol';
  const catMeta = CATEGORIES[cat];
  const bottleSizeMl = cat === 'alcohol' ? Number(raw.bottleSizeMl) || 750 : 0;
  const abv = cat === 'alcohol' ? Number(raw.abv) || 40 : 0;

  // Estimate default weights for alcohol bottles if not specified
  let tareWeightG = Number(raw.tareWeightG) || 0;
  let fullWeightG = Number(raw.fullWeightG) || 0;
  let startingWeightG = Number(raw.startingWeightG) || 0;

  if (cat === 'alcohol') {
    const matchCatalog = ALCOHOL_CATALOG.find((item) =>
      item.keywords.some((kw) => `${raw.name || ''} ${raw.brand || ''}`.toLowerCase().includes(kw))
    );
    if (matchCatalog) {
      tareWeightG = tareWeightG || matchCatalog.tareWeightG;
      fullWeightG = fullWeightG || matchCatalog.fullWeightG;
    } else {
      tareWeightG = tareWeightG || (bottleSizeMl >= 1000 ? 520 : 500);
      fullWeightG = fullWeightG || Math.round(tareWeightG + bottleSizeMl * 0.95);
    }
    const pct = Math.max(0, Math.min(100, Number(raw.estimatedFullnessPct ?? 85)));
    if (!startingWeightG) {
      startingWeightG = Math.round(tareWeightG + ((fullWeightG - tareWeightG) * pct) / 100);
    }
  }

  return {
    name: String(raw.name || 'Scanned Item').trim(),
    brand: String(raw.brand || '').trim(),
    sku: String(raw.sku || raw.barcode || '').trim(),
    category: cat,
    unit: String(raw.unit || catMeta.defaultUnit).trim(),
    quantity: Math.max(1, Number(raw.quantity) || 1),
    parLevel: Math.max(1, Number(raw.parLevel) || 4),
    bottleSizeMl,
    abv,
    tareWeightG,
    fullWeightG,
    startingWeightG,
    confidence: Math.max(0.4, Math.min(0.99, Number(raw.confidence) || 0.85)),
    location: String(raw.location || '').trim(),
    notes: String(raw.notes || '').trim(),
    mode: modeLabel,
  };
}

async function analyzeWithOpenAI(imageDataUrl, settings, categoryHint) {
  const hintLine = categoryHint ? `User selected category hint: ${categoryHint}.` : '';
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.aiApiKey.trim()}`,
    },
    body: JSON.stringify({
      model: settings.aiModel || 'gpt-4o-mini',
      temperature: 0.2,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: `Identify this restaurant inventory item. ${hintLine}` },
            { type: 'image_url', image_url: { url: imageDataUrl } },
          ],
        },
      ],
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`OpenAI Vision error (${resp.status}): ${errText.slice(0, 140)}`);
  }
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content || '';
  return normalizeAiResult(extractJsonObject(content), 'Live AI Vision (OpenAI)');
}

async function analyzeWithGemini(imageDataUrl, settings, categoryHint) {
  const match = imageDataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    throw new Error('Gemini Vision requires a raster photo (JPEG/PNG/WebP).');
  }
  const [, mimeType, base64Data] = match;
  const model = settings.aiModel && settings.aiModel.includes('gemini') ? settings.aiModel : 'gemini-2.0-flash';
  const hintLine = categoryHint ? `User selected category hint: ${categoryHint}.` : '';

  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.aiApiKey.trim())}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: `${SYSTEM_PROMPT}\n${hintLine}` },
              { inline_data: { mime_type: mimeType, data: base64Data } },
            ],
          },
        ],
      }),
    }
  );

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Gemini Vision error (${resp.status}): ${errText.slice(0, 140)}`);
  }
  const data = await resp.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return normalizeAiResult(extractJsonObject(text), 'Live AI Vision (Gemini)');
}

async function inspectImageColors(imageDataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, 24, 24);
        const { data } = ctx.getImageData(0, 0, 24, 24);
        let r = 0;
        let g = 0;
        let b = 0;
        const count = data.length / 4;
        for (let i = 0; i < data.length; i += 4) {
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
        }
        resolve({ r: r / count, g: g / count, b: b / count, width: img.width, height: img.height });
      } catch {
        resolve({ r: 128, g: 128, b: 128, width: 0, height: 0 });
      }
    };
    img.onerror = () => resolve({ r: 128, g: 128, b: 128, width: 0, height: 0 });
    img.src = imageDataUrl;
  });
}

async function analyzeOnDeviceSmartAssist(imageDataUrl, { sampleId, fileName, categoryHint }) {
  if (sampleId) {
    const sample = SAMPLE_SCAN_PHOTOS.find((s) => s.id === sampleId);
    if (sample) {
      return normalizeAiResult(
        {
          ...sample.detected,
          category: categoryHint || sample.detected.category,
        },
        'Smart Assist (Sample Recognition)'
      );
    }
  }

  const lowerName = String(fileName || '').toLowerCase();
  const matchedSpirit = ALCOHOL_CATALOG.find((item) =>
    item.keywords.some((kw) => lowerName.includes(kw))
  );

  if (matchedSpirit) {
    return normalizeAiResult(
      {
        name: matchedSpirit.name,
        brand: matchedSpirit.brand,
        category: 'alcohol',
        unit: 'bottle',
        quantity: 1,
        parLevel: 3,
        bottleSizeMl: matchedSpirit.bottleSizeMl,
        abv: matchedSpirit.abv,
        tareWeightG: matchedSpirit.tareWeightG,
        fullWeightG: matchedSpirit.fullWeightG,
        estimatedFullnessPct: 82,
        confidence: 0.91,
        notes: `${matchedSpirit.spiritClass}. Add an AI API key in Settings for live label vision.`,
      },
      'Smart Assist (On-Device)'
    );
  }

  const colorStats = await inspectImageColors(imageDataUrl);
  let guessedCategory = categoryHint || '';

  if (!guessedCategory) {
    if (/(vodka|whiskey|bourbon|tequila|gin|rum|wine|beer|bar|bottle|liquor)/.test(lowerName)) {
      guessedCategory = 'alcohol';
    } else if (/(tomato|lime|lemon|onion|lettuce|herb|produce|fruit|veg|avocado)/.test(lowerName)) {
      guessedCategory = 'produce';
    } else if (/(clean|sanitiz|soap|bleach|degreas|spray|towel|detergent)/.test(lowerName)) {
      guessedCategory = 'cleaning';
    } else if (/(paper|receipt|pen|ink|menu|napkin|stationery|register|tape)/.test(lowerName)) {
      guessedCategory = 'stationery';
    } else if (colorStats.g > colorStats.r + 14 && colorStats.g > colorStats.b + 12) {
      guessedCategory = 'produce';
    } else if (colorStats.b > colorStats.r + 15) {
      guessedCategory = 'cleaning';
    } else if (colorStats.r > 205 && colorStats.g > 205 && colorStats.b > 205) {
      guessedCategory = 'stationery';
    } else {
      guessedCategory = 'alcohol';
    }
  }

  const fallbackByCategory = {
    alcohol: {
      name: 'House Spirit Bottle (750 mL)',
      brand: 'Verify Brand Label',
      unit: 'bottle',
      quantity: 1,
      parLevel: 3,
      bottleSizeMl: 750,
      abv: 40,
      estimatedFullnessPct: 80,
      location: 'Main Bar',
      notes: 'On-device Smart Assist estimate — verify spirit name and starting weight, or enable Live AI Vision in Settings.',
    },
    produce: {
      name: 'Fresh Produce Crate / Batch',
      brand: 'Local Produce',
      unit: 'oz',
      quantity: 240,
      parLevel: 320,
      location: 'Walk-in Cooler',
      notes: 'On-device Smart Assist estimate — confirm produce item name and weight (oz).',
    },
    cleaning: {
      name: 'Commercial Cleaning Supply',
      brand: 'Kitchen Sanitation',
      unit: 'mL',
      quantity: 3785,
      parLevel: 3785,
      location: 'Chemical Closet',
      notes: 'On-device Smart Assist estimate — confirm chemical product name and volume (mL).',
    },
    stationery: {
      name: 'POS / Front-of-House Paper Supply',
      brand: 'Office & POS',
      unit: 'pack',
      quantity: 10,
      parLevel: 12,
      location: 'Host Stand Supply',
      notes: 'On-device Smart Assist estimate — confirm stationery item and pack count.',
    },
  };

  return normalizeAiResult(
    {
      ...fallbackByCategory[guessedCategory],
      category: guessedCategory,
      confidence: 0.78,
    },
    'Smart Assist (On-Device)'
  );
}

export async function analyzeItemImage(imageDataUrl, settings, context = {}) {
  // First try onboard device BarcodeDetector on real photos
  if (!context.sampleId) {
    const detectedBarcode = await detectBarcodeFromImageUrl(imageDataUrl);
    if (detectedBarcode?.rawValue) {
      const internetLookup = await lookupBarcodeOnline(
        detectedBarcode.rawValue,
        context.categoryHint || 'alcohol'
      );
      if (internetLookup) {
        return {
          ...internetLookup,
          mode: `Onboard Barcode AI (${detectedBarcode.rawValue}) + ${internetLookup.mode}`,
        };
      }
    }
  }

  const provider = settings?.aiProvider || 'demo';
  const hasKey = Boolean(settings?.aiApiKey && settings.aiApiKey.trim().length > 8);

  if (provider === 'openai' && hasKey && !context.sampleId) {
    const aiRes = await analyzeWithOpenAI(imageDataUrl, settings, context.categoryHint);
    if (aiRes.sku) {
      const online = await lookupBarcodeOnline(aiRes.sku, aiRes.category);
      if (online.foundOnline) {
        return { ...aiRes, name: online.name, brand: online.brand || aiRes.brand, mode: `OpenAI Vision + ${online.mode}` };
      }
    }
    return aiRes;
  }
  if (provider === 'gemini' && hasKey && !context.sampleId) {
    const aiRes = await analyzeWithGemini(imageDataUrl, settings, context.categoryHint);
    if (aiRes.sku) {
      const online = await lookupBarcodeOnline(aiRes.sku, aiRes.category);
      if (online.foundOnline) {
        return { ...aiRes, name: online.name, brand: online.brand || aiRes.brand, mode: `Gemini Vision + ${online.mode}` };
      }
    }
    return aiRes;
  }

  return analyzeOnDeviceSmartAssist(imageDataUrl, context);
}
