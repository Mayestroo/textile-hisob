import { describe, expect, it } from 'vitest';
import jsQR from 'jsqr';
import { buildRollLabelHtml, qrMatrix, qrSvg, escapeHtml } from '../rollLabel';
import { parseKgInput } from '../warehouseApi';

// Render the module matrix the way a printer would and read it back with a real decoder.
function decode(matrix: boolean[][], scale = 4): string | null {
  const quiet = 4;
  const size = (matrix.length + quiet * 2) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  matrix.forEach((row, y) => row.forEach((dark, x) => {
    if (!dark) return;
    for (let dy = 0; dy < scale; dy += 1) for (let dx = 0; dx < scale; dx += 1) {
      const px = ((y + quiet) * scale + dy) * size + (x + quiet) * scale + dx;
      data[px * 4] = 0; data[px * 4 + 1] = 0; data[px * 4 + 2] = 0;
    }
  }));
  return jsQR(data, size, size)?.data ?? null;
}

const roll = {
  code: 'R-000123', modelName: 'Futbolka <Yoz>', color: 'Qora & oq', fabricTypeName: 'Kulirka',
  currentKg: 25.4, createdAt: '2026-12-06T08:00:00Z'
};

describe('roll sticker', () => {
  it.each(['R-000001', 'R-000123', 'R-999999', 'R-1234567', 'NVPAIR:ABCDEFGHIJKLMNOP'])('QR decodes back to %s', (text) => {
    expect(decode(qrMatrix(text))).toBe(text);
  });

  it('prints the code as the only QR content and escapes every text field', () => {
    const html = buildRollLabelHtml(roll);
    expect(html).toContain('@page { size: 58mm 40mm; margin: 0; }');
    expect(html).toContain('Futbolka &lt;Yoz&gt;');
    expect(html).toContain('Qora &amp; oq');
    expect(html).toContain('25.40 kg');
    expect(html).toContain('<div class="code">R-000123</div>');
    expect(html).not.toContain('<Yoz>');
    expect(html).not.toMatch(/<script/i);
  });

  it('sizes the page to the chosen sticker', () => {
    const html = buildRollLabelHtml(roll, { widthMm: 70, heightMm: 50 });
    expect(html).toContain('size: 70mm 50mm');
    expect(qrSvg('R-000001', 30)).toContain('width="30mm"');
  });

  it('escapes HTML characters', () => {
    expect(escapeHtml(`<a href="x">'&`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
  });

  it('parses weights with the server rule', () => {
    expect(parseKgInput('25,4')).toBe('25.4');
    expect(parseKgInput('0.001')).toBe('0.001');
    for (const bad of ['0', '', 'abc', '1.2345', '-3', '2000.5']) expect(parseKgInput(bad)).toBeNull();
  });
});
