import qrcode from 'qrcode-generator';
import type { Roll } from './warehouseApi';

// Roll sticker for a thermal label printer. The QR carries only the roll code
// (e.g. "R-000123"); everything else is printed as text for people to read.

export interface LabelSize { widthMm: number; heightMm: number }
export const DEFAULT_LABEL_SIZE: LabelSize = { widthMm: 58, heightMm: 40 };

/** Dark/light module matrix of a QR code (error correction M: survives smudges on fabric). */
export function qrMatrix(text: string): boolean[][] {
  const code = qrcode(0, 'M');
  code.addData(text, 'Byte');
  code.make();
  const count = code.getModuleCount();
  return Array.from({ length: count }, (_, row) => Array.from({ length: count }, (_, col) => code.isDark(row, col)));
}

/** Square SVG with a 4-module quiet zone, one path, crisp edges for thermal printers. */
export function qrSvg(text: string, sizeMm: number): string {
  const matrix = qrMatrix(text);
  const quiet = 4;
  const total = matrix.length + quiet * 2;
  let path = '';
  matrix.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += `M${x + quiet} ${y + quiet}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${sizeMm}mm" height="${sizeMm}mm" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">`
    + `<rect width="${total}" height="${total}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));
}

function kgText(kg: number): string {
  return `${Number(kg).toFixed(2)} kg`;
}

export function buildRollLabelHtml(roll: Pick<Roll, 'code' | 'modelName' | 'color' | 'fabricTypeName' | 'currentKg' | 'createdAt'>,
  size: LabelSize = DEFAULT_LABEL_SIZE): string {
  const { widthMm, heightMm } = size;
  const qrMm = Math.max(18, Math.min(heightMm - 4, widthMm * 0.55));
  const date = new Date(roll.createdAt);
  const dateText = Number.isFinite(date.getTime())
    ? date.toLocaleDateString('ru-RU', { timeZone: 'Asia/Tashkent' })
    : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(roll.code)}</title><style>
@page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { width: ${widthMm}mm; height: ${heightMm}mm; overflow: hidden; background: #fff; color: #000;
  font-family: Arial, Helvetica, sans-serif; }
.label { display: flex; gap: 1.5mm; width: 100%; height: 100%; padding: 1.5mm; align-items: center; }
.qr { flex: 0 0 auto; }
.qr svg { display: block; }
.info { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 0.6mm; }
.model { font-size: 4.2mm; font-weight: 900; line-height: 1.05; word-break: break-word; max-height: 9mm; overflow: hidden; }
.line { font-size: 2.9mm; line-height: 1.15; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kg { font-size: 4.6mm; font-weight: 900; }
.code { font-family: "Courier New", monospace; font-size: 3.4mm; font-weight: 700; letter-spacing: 0.2mm; }
</style></head><body><div class="label">
<div class="qr">${qrSvg(roll.code, qrMm)}</div>
<div class="info">
<div class="model">${escapeHtml(roll.modelName)}</div>
<div class="line">${escapeHtml(roll.color)}</div>
<div class="line">${escapeHtml(roll.fabricTypeName)}</div>
<div class="kg">${escapeHtml(kgText(roll.currentKg))}</div>
<div class="code">${escapeHtml(roll.code)}</div>
<div class="line">${escapeHtml(dateText)}</div>
</div></div></body></html>`;
}

/** QR for pairing a scanner or opening a URL on screen (not printed). */
export function qrSvgForScreen(text: string, pixels: number): string {
  return qrSvg(text, 10).replace(/width="10mm" height="10mm"/, `width="${pixels}" height="${pixels}"`);
}
