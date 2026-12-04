import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('payroll valuation on the existing workbook read bridge', () => {
  it('reads the explicit company and projection period inside db-read and attaches the optional result', () => {
    // Normalized so the check holds on a CRLF checkout (e.g. Windows with core.autocrlf).
    const source = readFileSync(new URL('../../main.cjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const start = source.indexOf("ipcMain.handle('db-read'");
    const end = source.indexOf("ipcMain.handle('adjustment-sources'", start);
    const handler = source.slice(start, end);

    // db-read reads through the change-stamped cache, whose reader is the payroll-attaching projection.
    expect(handler).toContain('workbookProjectionCache.read(ready.db, ready.companyId)');
    expect(handler).toContain('data\n');
    const cacheSource = readFileSync(new URL('../../database/readers/workbookProjectionCache.cjs', import.meta.url), 'utf8');
    expect(cacheSource).toContain("require('./workbookPayrollRead.cjs')");
    expect(cacheSource).toContain('read = readWorkbookPayrollProjection');
  });
});
