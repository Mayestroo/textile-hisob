/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const html = readFileSync(join(__dirname, '../index.html'), 'utf8');
const script = readFileSync(join(__dirname, '../scripts/cutting.js'), 'utf8');
const $ = (id: string) => document.getElementById(id) as HTMLInputElement;

const ROLL = {
  code: 'R-000007', modelId: 'm-shim', modelName: 'Shim', color: 'Qora', fabricTypeName: 'Kulirka',
  currentKg: 25.4, takenKg: null, status: 'IN_STOCK', takenBy: null
};

type Handler = (url: string, init: any) => { status?: number; body: any };

function boot(routes: Record<string, Handler>) {
  const fetch = vi.fn(async (url: string, init: any) => {
    const key = `${init.method} ${url}`;
    const handler = routes[key];
    if (!handler) throw new Error(`unexpected request ${key}`);
    const { status = 200, body } = handler(url, init);
    return { ok: status < 400, status, json: async () => body };
  });
  (globalThis as any).fetch = fetch;
  (0, eval)(script);
  return fetch;
}

const enter = (id: string, value: string) => {
  $(id).value = value;
  $(id).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
};
const visible = (id: string) => !$(id).hidden;

describe('cutting scanner page', () => {
  beforeEach(() => {
    document.documentElement.innerHTML = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
    localStorage.clear();
  });

  it('pairs with the scanned desktop QR code and then asks who is working', async () => {
    const fetch = boot({
      'POST /api/cutting/pair': (_url, init) => {
        expect(JSON.parse(init.body)).toEqual({ code: 'NVPAIR:ABCDEFGHIJKLMNOP', label: 'TSD' });
        return { status: 201, body: { success: true, scannerToken: 'a'.repeat(64) } };
      },
      'GET /api/cutting/cutters': (_url, init) => {
        expect(init.headers['x-scanner-token']).toBe('a'.repeat(64));
        return { body: { success: true, cutters: [{ cutterId: 'c1', name: 'Ali <b>' }] } };
      }
    });
    expect(visible('pairScreen')).toBe(true);
    enter('pairInput', 'NVPAIR:ABCDEFGHIJKLMNOP');
    await vi.waitFor(() => expect(visible('loginScreen')).toBe(true));
    await vi.waitFor(() => expect($('cutterList').textContent).toBe('Ali <b>'));
    expect($('cutterList').innerHTML).not.toContain('<b>');
    expect(localStorage.getItem('novda.cutting.scannerToken')).toBe('a'.repeat(64));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('blocks taking a roll of another model before and after asking the server', async () => {
    localStorage.setItem('novda.cutting.scannerToken', 'a'.repeat(64));
    localStorage.setItem('novda.cutting.cutterToken', 'b'.repeat(64));
    localStorage.setItem('novda.cutting.modelId', 'm-futbolka');
    boot({
      'GET /api/cutting/me': () => ({ body: { success: true, cutter: { cutterId: 'c1', name: 'Ali' }, rolls: [] } }),
      'GET /api/cutting/models': () => ({ body: { success: true, models: [
        { modelId: 'm-futbolka', name: 'Futbolka', rollsInStock: 3, kgInStock: 60 },
        { modelId: 'm-shim', name: 'Shim', rollsInStock: 1, kgInStock: 25.4 }
      ] } }),
      'GET /api/cutting/rolls/R-000007': () => ({ body: { success: true, roll: ROLL } })
    });
    await vi.waitFor(() => expect(visible('mainScreen')).toBe(true));
    expect($('modelBarName').textContent).toBe('Futbolka');
    enter('scanInput', 'R-000007');
    await vi.waitFor(() => expect(visible('rollScreen')).toBe(true));
    expect(visible('rollMismatch')).toBe(true);
    expect($('rollMismatch').textContent).toContain('BOSHQA MODELNIKI');
    expect(($('takeButton') as unknown as HTMLButtonElement).disabled).toBe(true);
  });

  it('takes a roll, then saves the leftover with one op id even when retried', async () => {
    localStorage.setItem('novda.cutting.scannerToken', 'a'.repeat(64));
    localStorage.setItem('novda.cutting.cutterToken', 'b'.repeat(64));
    localStorage.setItem('novda.cutting.modelId', 'm-shim');
    let roll: any = { ...ROLL };
    const returnOps: string[] = [];
    let failNextReturn = true;
    boot({
      'GET /api/cutting/me': () => ({ body: { success: true, cutter: { cutterId: 'c1', name: 'Ali' },
        rolls: roll.status === 'IN_CUTTING' ? [roll] : [] } }),
      'GET /api/cutting/models': () => ({ body: { success: true, models: [{ modelId: 'm-shim', name: 'Shim', rollsInStock: 1, kgInStock: 25.4 }] } }),
      'GET /api/cutting/rolls/R-000007': () => ({ body: { success: true, roll } }),
      'POST /api/cutting/rolls/R-000007/take': (_url, init) => {
        expect(JSON.parse(init.body).modelId).toBe('m-shim');
        roll = { ...roll, status: 'IN_CUTTING', takenKg: 25.4, takenBy: { name: 'Ali' } };
        return { body: { success: true, roll } };
      },
      'POST /api/cutting/rolls/R-000007/return': (_url, init) => {
        const body = JSON.parse(init.body);
        returnOps.push(body.opId);
        if (failNextReturn) { failNextReturn = false; return { status: 503, body: { success: false, error: { code: 'WAREHOUSE_UNAVAILABLE' } } }; }
        expect(body.leftoverKg).toBe('3.2');
        roll = { ...roll, status: 'IN_STOCK', currentKg: 3.2, takenKg: null };
        return { body: { success: true, roll, consumedKg: 22.2 } };
      }
    });
    await vi.waitFor(() => expect(visible('mainScreen')).toBe(true));
    enter('scanInput', 'r 7');
    await vi.waitFor(() => expect(visible('rollScreen')).toBe(true));
    $('takeButton').click();
    await vi.waitFor(() => expect($('myRolls').textContent).toContain('R-000007'));

    enter('scanInput', 'R-000007');
    await vi.waitFor(() => expect(visible('returnBox')).toBe(true));
    $('leftoverInput').value = '3,2';
    $('returnButton').click();
    await vi.waitFor(() => expect(visible('flashRetry')).toBe(true));
    expect($('flashTitle').textContent).toBe('SAQLANMADI');
    $('flashRetry').click();
    await vi.waitFor(() => expect($('flashText').textContent).toContain('Sarflandi: 22.2 kg'));
    expect(returnOps).toHaveLength(2);
    expect(returnOps[0]).toBe(returnOps[1]);
  });

  it('refuses a leftover heavier than what was taken without calling the server', async () => {
    localStorage.setItem('novda.cutting.scannerToken', 'a'.repeat(64));
    localStorage.setItem('novda.cutting.cutterToken', 'b'.repeat(64));
    localStorage.setItem('novda.cutting.modelId', 'm-shim');
    const fetch = boot({
      'GET /api/cutting/me': () => ({ body: { success: true, cutter: { cutterId: 'c1', name: 'Ali' }, rolls: [] } }),
      'GET /api/cutting/models': () => ({ body: { success: true, models: [{ modelId: 'm-shim', name: 'Shim', rollsInStock: 0, kgInStock: 0 }] } }),
      'GET /api/cutting/rolls/R-000007': () => ({ body: { success: true,
        roll: { ...ROLL, status: 'IN_CUTTING', takenKg: 10, takenBy: { name: 'Ali' } } } })
    });
    await vi.waitFor(() => expect(visible('mainScreen')).toBe(true));
    enter('scanInput', 'R-000007');
    await vi.waitFor(() => expect(visible('returnBox')).toBe(true));
    enter('leftoverInput', '10.5');
    await vi.waitFor(() => expect($('flashText').textContent).toContain('ko\'p bo\'lishi mumkin emas'));
    expect(fetch.mock.calls.some(([url]: any) => String(url).endsWith('/return'))).toBe(false);
  });

  it('sends the cutter back to login when the session has ended', async () => {
    localStorage.setItem('novda.cutting.scannerToken', 'a'.repeat(64));
    localStorage.setItem('novda.cutting.cutterToken', 'b'.repeat(64));
    boot({
      'GET /api/cutting/me': () => ({ status: 401, body: { success: false, error: { code: 'CUTTER_AUTH_REQUIRED' } } }),
      'GET /api/cutting/models': () => ({ body: { success: true, models: [] } }),
      'GET /api/cutting/cutters': () => ({ body: { success: true, cutters: [] } })
    });
    await vi.waitFor(() => expect(visible('loginScreen')).toBe(true));
    expect(localStorage.getItem('novda.cutting.cutterToken')).toBeNull();
  });
});
