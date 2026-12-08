/**
 * Pure-JavaScript valid PDF 1.4 generator for restaurant inventory reports.
 * Generates multi-page US Letter PDFs offline with zero external dependencies.
 */

import { CATEGORIES } from '../data/catalog.js';
import { calcBottleStats, formatWeight } from './csvStore.js';

function sanitizePdfText(input) {
  return String(input || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u00B7/g, '|')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function truncateText(str, maxLen) {
  const clean = String(str || '').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 3))}...`;
}

function createPdfPageBuilder() {
  const pages = [];
  let commands = [];
  let y = 742;

  const startPage = () => {
    commands = [];
    y = 742;
  };

  const pushPage = () => {
    pages.push(commands.join('\n'));
  };

  const drawText = (x, yPos, text, size = 10, bold = false, colorRgb = '0.09 0.11 0.15') => {
    const font = bold ? '/F2' : '/F1';
    commands.push(`BT ${colorRgb} rg ${font} ${size} Tf 1 0 0 1 ${x} ${yPos} Tm (${sanitizePdfText(text)}) Tj ET`);
  };

  const drawRect = (x, yPos, w, h, fillRgb) => {
    commands.push(`q ${fillRgb} rg ${x} ${yPos} ${w} ${h} re f Q`);
  };

  const drawLine = (x1, y1, x2, y2, strokeRgb = '0.84 0.86 0.90') => {
    commands.push(`q ${strokeRgb} RG 0.6 w ${x1} ${y1} m ${x2} ${y2} l S Q`);
  };

  const ensureSpace = (needed, headerRenderer) => {
    if (y - needed < 54) {
      pushPage();
      startPage();
      if (headerRenderer) headerRenderer();
    }
  };

  return {
    startPage,
    pushPage,
    drawText,
    drawRect,
    drawLine,
    ensureSpace,
    getY: () => y,
    setY: (nextY) => {
      y = nextY;
    },
    getPages: () => pages,
  };
}

export function generateInventoryPdfBlob(items, options = {}) {
  const {
    restaurantName = 'Restaurant Inventory',
    weightUnit = 'oz',
    filterLabel = 'All Categories',
  } = options;

  const builder = createPdfPageBuilder();
  const dateLabel = new Date().toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const renderContinuationHeader = () => {
    builder.drawText(40, 754, `${truncateText(restaurantName, 45)} - Inventory Report (cont.)`, 11, true);
    builder.drawText(420, 754, dateLabel, 8.5, false, '0.42 0.45 0.50');
    builder.drawLine(40, 744, 572, 744);
    builder.setY(726);
  };

  builder.startPage();

  // Top banner
  builder.drawRect(40, 710, 532, 48, '0.07 0.14 0.24');
  builder.drawText(54, 738, truncateText(restaurantName, 50), 15, true, '1 1 1');
  builder.drawText(54, 720, `Inventory & Alcohol Weight Report | Scope: ${filterLabel}`, 9.5, false, '0.80 0.86 0.94');
  builder.drawText(435, 720, dateLabel, 8.5, false, '0.80 0.86 0.94');

  // Summary strip
  const totalCount = items.length;
  const lowStockCount = items.filter((i) => i.parLevel > 0 && i.quantity < i.parLevel).length;
  const alcoholCount = items.filter((i) => i.category === 'alcohol').length;

  builder.drawRect(40, 668, 532, 30, '0.95 0.96 0.98');
  builder.drawText(54, 680, `Total Items: ${totalCount}`, 10, true);
  builder.drawText(180, 680, `Alcohol Tracked: ${alcoholCount}`, 10, true);
  builder.drawText(330, 680, `Below Par Alerts: ${lowStockCount}`, 10, true, lowStockCount > 0 ? '0.72 0.11 0.11' : '0.08 0.50 0.24');

  builder.setY(646);

  // Table header
  const drawTableHeader = () => {
    const y = builder.getY();
    builder.drawRect(40, y - 4, 532, 18, '0.91 0.93 0.96');
    builder.drawText(46, y + 2, 'CATEGORY', 8, true, '0.28 0.33 0.41');
    builder.drawText(116, y + 2, 'ITEM / BRAND', 8, true, '0.28 0.33 0.41');
    builder.drawText(312, y + 2, 'QTY / PAR', 8, true, '0.28 0.33 0.41');
    builder.drawText(392, y + 2, 'ALCOHOL WT / STATUS', 8, true, '0.28 0.33 0.41');
    builder.drawText(506, y + 2, 'LOCATION', 8, true, '0.28 0.33 0.41');
    builder.setY(y - 20);
  };

  drawTableHeader();

  items.forEach((item) => {
    builder.ensureSpace(28, () => {
      renderContinuationHeader();
      drawTableHeader();
    });

    const y = builder.getY();
    const catLabel = CATEGORIES[item.category]?.shortLabel || item.category;
    const isLow = item.parLevel > 0 && item.quantity < item.parLevel;
    const qtyStr = `${item.quantity} ${item.unit || ''}${item.parLevel ? ` / ${item.parLevel}` : ''}`;

    let statusStr = isLow ? 'LOW STOCK' : 'OK';
    if (item.category === 'alcohol' && (item.currentWeightG > 0 || item.startingWeightG > 0)) {
      const stats = calcBottleStats(item);
      const wt = formatWeight(stats.currentG, weightUnit, item.abv || 40);
      statusStr = stats.remainingPct !== null ? `${wt} (${stats.remainingPct}%)` : wt;
    }

    builder.drawText(46, y, truncateText(catLabel, 11), 8.5, true, '0.25 0.30 0.38');
    builder.drawText(116, y, truncateText(item.name, 34), 9, true);
    builder.drawText(312, y, truncateText(qtyStr, 15), 8.5, false, isLow ? '0.72 0.11 0.11' : '0.15 0.18 0.22');
    builder.drawText(392, y, truncateText(statusStr, 20), 8.5, false);
    builder.drawText(506, y, truncateText(item.location || '-', 13), 8, false, '0.40 0.45 0.52');

    if (item.brand || item.vendor || item.abcCode) {
      const subParts = [];
      if (item.brand) subParts.push(item.brand);
      if (item.abcCode) subParts.push(`ABC #${item.abcCode}`);
      if (item.vendor) subParts.push(item.vendor);
      builder.drawText(116, y - 10, truncateText(subParts.join(' | '), 60), 7.5, false, '0.42 0.46 0.52');
      builder.drawLine(40, y - 15, 572, y - 15);
      builder.setY(y - 26);
    } else {
      builder.drawLine(40, y - 6, 572, y - 6);
      builder.setY(y - 18);
    }
  });

  // Alcohol Weight Log Breakdown Section
  const alcoholWithLogs = items.filter((i) => i.category === 'alcohol' && Array.isArray(i.weightLogs) && i.weightLogs.length > 0);
  if (alcoholWithLogs.length > 0) {
    builder.ensureSpace(64, renderContinuationHeader);
    let y = builder.getY() - 10;
    builder.drawText(40, y, 'Alcohol Intraday Weight & ABC Research Log', 12, true, '0.07 0.14 0.24');
    builder.drawLine(40, y - 5, 572, y - 5, '0.07 0.14 0.24');
    builder.setY(y - 22);

    alcoholWithLogs.forEach((alc) => {
      builder.ensureSpace(46, renderContinuationHeader);
      const stats = calcBottleStats(alc);
      const curY = builder.getY();
      const summary = `${alc.name} (${alc.bottleSizeMl || 750} mL) | Start: ${formatWeight(stats.startG, 'oz', alc.abv)} | Latest: ${formatWeight(stats.currentG, 'oz', alc.abv)} | Used: ${formatWeight(stats.pouredG, 'oz', alc.abv)} (${stats.pouredMl} mL)`;
      builder.drawText(40, curY, truncateText(summary, 94), 9, true);
      builder.setY(curY - 12);

      alc.weightLogs.forEach((log) => {
        builder.ensureSpace(16, renderContinuationHeader);
        const ly = builder.getY();
        const tsShort = (log.timestamp || '').replace('T', ' ').slice(0, 16);
        builder.drawText(54, ly, `- ${tsShort} | ${log.label || 'Check'}: ${formatWeight(log.weightG, weightUnit, alc.abv)}`, 8, false, '0.30 0.35 0.42');
        builder.setY(ly - 12);
      });

      builder.setY(builder.getY() - 6);
    });
  }

  builder.pushPage();

  // Assemble PDF binary
  const pageStreams = builder.getPages();
  const objects = [];
  const addObject = (body) => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObject('');
  const pagesId = addObject('');
  const fontRegularId = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const fontBoldId = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');

  const pageIds = [];
  pageStreams.forEach((streamStr, idx) => {
    const footer = `\nBT 0.45 0.49 0.55 rg /F1 8 Tf 1 0 0 1 40 28 Tm (Generated by StockSnap AI | Page ${idx + 1} of ${pageStreams.length}) Tj ET`;
    const fullStream = streamStr + footer;
    const contentId = addObject(`<< /Length ${fullStream.length} >>\nstream\n${fullStream}\nendstream`);
    const pageId = addObject(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  });

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((objBody, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${objBody}\nendobj\n`;
  });

  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

  return new Blob([pdf], { type: 'application/pdf' });
}
