import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { buildFastifyServer } from '../../../app.cjs';
import { getServerPool, resetServerDatabase, closeServerPool } from '../../../infrastructure/db.cjs';
const { verifyFreshPostgres16TestEnvironment } = require('../../../../../scripts/verify/database/verify-pg16-test-env.cjs');

const COMPANY = 'comp_warehouse';
const OTHER_COMPANY = 'comp_other';
const DEVICE_HEADERS = { authorization: `Bearer novda-test-token:${COMPANY}:warehouse-pc`, 'x-client-version': '9.0.0' };
const OTHER_HEADERS = { authorization: `Bearer novda-test-token:${OTHER_COMPANY}:other-pc`, 'x-client-version': '9.0.0' };

const describePostgresIntegration = process.env.NOVDA_DISPOSABLE_PG === '1'
  && Boolean(process.env.NOVDA_PG_URL)
  && !process.env.DATABASE_URL
  ? describe
  : describe.skip;

describePostgresIntegration('Fabric warehouse and cutting (PostgreSQL)', () => {
  let app: any;
  let pool: any;
  let receiptId: string;
  let fabricTypeId: string;
  let scannerToken: string;
  let aliToken: string;
  let valiToken: string;
  let aliId: string;

  const device = (method: string, url: string, payload?: unknown, headers = DEVICE_HEADERS) =>
    app.inject({ method, url, headers, payload });
  const scanner = (method: string, url: string, payload?: unknown, cutterToken = aliToken) =>
    app.inject({ method, url, payload, headers: { 'x-scanner-token': scannerToken, ...(cutterToken ? { 'x-cutter-token': cutterToken } : {}) } });

  async function registerRoll(modelId: string, kg: string | number, color = 'Qora') {
    const response = await device('POST', '/api/warehouse/rolls', { opId: randomUUID(), receiptId, fabricTypeId, modelId, color, kg });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().roll;
  }

  beforeAll(async () => {
    await verifyFreshPostgres16TestEnvironment(process.env.NOVDA_PG_URL);
    pool = getServerPool();
    await resetServerDatabase();
    for (const [company, id, name] of [
      [COMPANY, 'm-futbolka', 'Futbolka'], [COMPANY, 'm-shim', 'Shim'], [COMPANY, 'm-old', 'Eski futbolka'],
      [OTHER_COMPANY, 'm-futbolka', 'Begona futbolka']
    ]) {
      await pool.query(`INSERT INTO models (id, company_id, name, operations_json) VALUES ($1, $2, $3, '[]')`, [id, company, name]);
    }
    await pool.query(`INSERT INTO model_id_aliases (company_id, legacy_model_id, canonical_model_id) VALUES ($1, 'm-old', 'm-futbolka')`, [COMPANY]);
    app = buildFastifyServer({ pool, allowTestTokens: true, businessMutationsEnabled: true });
    await app.ready();

    const type = await device('POST', '/api/warehouse/fabric-types', { name: 'Kulirka' });
    expect(type.statusCode, type.body).toBe(200);
    fabricTypeId = type.json().fabricType.fabricTypeId;
    receiptId = randomUUID();
    const receipt = await device('POST', '/api/warehouse/receipts', { receiptId, receiptDate: '2026-12-06', supplier: 'To\'qimachi' });
    expect(receipt.statusCode, receipt.body).toBe(200);
  }, 120_000);

  afterAll(async () => {
    if (app) await app.close();
    await closeServerPool();
  });

  it('serves the scanner page under a strict content policy', async () => {
    const page = await app.inject({ method: 'GET', url: '/cutting/' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('name="novda-cutting-webapp"');
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect((await app.inject({ method: 'GET', url: '/cutting/cutting.js' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/cutting/..%2Fpackage.json' })).statusCode).toBe(404);
  });

  it('pairs a scanner once with the code shown on the desktop', async () => {
    const pairing = await device('POST', '/api/warehouse/scanner-pairings');
    expect(pairing.statusCode, pairing.body).toBe(201);
    const { qrText, code } = pairing.json().pairing;
    expect(qrText).toBe(`NVPAIR:${code}`);

    const paired = await app.inject({ method: 'POST', url: '/api/cutting/pair', payload: { code: qrText, label: 'TSD-1' } });
    expect(paired.statusCode, paired.body).toBe(201);
    scannerToken = paired.json().scannerToken;

    const reused = await app.inject({ method: 'POST', url: '/api/cutting/pair', payload: { code: qrText, label: 'TSD-2' } });
    expect(reused.statusCode).toBe(401);
    expect(reused.json().error.code).toBe('PAIRING_CODE_INVALID');
  });

  it('logs each cutter in with a personal PIN and throttles guessing', async () => {
    const ali = await device('POST', '/api/warehouse/cutters', { name: 'Ali', pin: '1111' });
    expect(ali.statusCode, ali.body).toBe(201);
    aliId = ali.json().cutter.cutterId;
    const vali = await device('POST', '/api/warehouse/cutters', { name: 'Vali', pin: '2222' });
    const duplicate = await device('POST', '/api/warehouse/cutters', { name: ' ali ', pin: '3333' });
    expect(duplicate.statusCode).toBe(409);

    const list = await scanner('GET', '/api/cutting/cutters', undefined, '');
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().cutters.map((c: any) => c.name)).toEqual(['Ali', 'Vali']);

    const wrong = await scanner('POST', '/api/cutting/login', { cutterId: aliId, pin: '2222' }, '');
    expect(wrong.statusCode).toBe(401);
    const login = await scanner('POST', '/api/cutting/login', { cutterId: aliId, pin: '1111' }, '');
    expect(login.statusCode, login.body).toBe(200);
    aliToken = login.json().session.token;
    valiToken = (await scanner('POST', '/api/cutting/login', { cutterId: vali.json().cutter.cutterId, pin: '2222' }, '')).json().session.token;

    const me = await scanner('GET', '/api/cutting/me');
    expect(me.json().cutter.name).toBe('Ali');

    // Six wrong PINs in a row lock the cutter on this scanner, even if the seventh is right.
    const valiId = vali.json().cutter.cutterId;
    for (let index = 0; index < 5; index += 1) {
      expect((await scanner('POST', '/api/cutting/login', { cutterId: valiId, pin: '9999' }, '')).statusCode).toBe(401);
    }
    const locked = await scanner('POST', '/api/cutting/login', { cutterId: valiId, pin: '2222' }, '');
    expect(locked.statusCode).toBe(429);

    expect((await app.inject({ method: 'GET', url: '/api/cutting/me', headers: { 'x-scanner-token': scannerToken } })).statusCode).toBe(401);
  });

  it('registers weighed rolls with sequential codes and resolves model aliases', async () => {
    const first = await registerRoll('m-futbolka', '25.400');
    const second = await registerRoll('m-old', 18.25);
    expect(first.code).toMatch(/^R-\d{6}$/);
    expect(Number(second.code.slice(2))).toBe(Number(first.code.slice(2)) + 1);
    expect(second).toMatchObject({ modelId: 'm-futbolka', modelName: 'Futbolka', initialKg: 18.25, currentKg: 18.25, status: 'IN_STOCK' });

    // The same op id is applied once.
    const opId = randomUUID();
    const body = { opId, receiptId, fabricTypeId, modelId: 'm-shim', color: 'Ko\'k', kg: '10' };
    const created = await device('POST', '/api/warehouse/rolls', body);
    const replay = await device('POST', '/api/warehouse/rolls', body);
    expect(created.statusCode).toBe(201);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ replay: true, roll: { code: created.json().roll.code } });

    const unknownModel = await device('POST', '/api/warehouse/rolls', { ...body, opId: randomUUID(), modelId: 'missing' });
    expect(unknownModel.statusCode).toBe(404);
    const otherCompanyModel = await device('POST', '/api/warehouse/rolls', { ...body, opId: randomUUID() }, OTHER_HEADERS);
    expect(otherCompanyModel.statusCode).toBe(404); // receipt and type belong to another company
  });

  it('takes a roll for its own model only, so fabrics of models never mix', async () => {
    const roll = await registerRoll('m-futbolka', '20');
    const wrongModel = await scanner('POST', `/api/cutting/rolls/${roll.code}/take`, { opId: randomUUID(), modelId: 'm-shim' });
    expect(wrongModel.statusCode).toBe(409);
    expect(wrongModel.json().error).toMatchObject({
      code: 'ROLL_MODEL_MISMATCH',
      details: { rollModel: { modelId: 'm-futbolka', name: 'Futbolka' }, selectedModel: { modelId: 'm-shim', name: 'Shim' } }
    });
    const stillInStock = await scanner('GET', `/api/cutting/rolls/${roll.code.toLowerCase()}`);
    expect(stillInStock.json().roll.status).toBe('IN_STOCK');

    const taken = await scanner('POST', `/api/cutting/rolls/${roll.code}/take`, { opId: randomUUID(), modelId: 'm-futbolka' });
    expect(taken.statusCode, taken.body).toBe(200);
    expect(taken.json().roll).toMatchObject({ status: 'IN_CUTTING', takenKg: 20, takenBy: { name: 'Ali' } });

    const again = await scanner('POST', `/api/cutting/rolls/${roll.code}/take`, { opId: randomUUID(), modelId: 'm-futbolka' }, valiToken);
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatchObject({ code: 'ROLL_ALREADY_IN_CUTTING', details: { takenBy: 'Ali' } });
  });

  it('returns leftover weight to stock and records what was consumed', async () => {
    const roll = await registerRoll('m-shim', '25.4', 'Kulrang');
    await scanner('POST', `/api/cutting/rolls/${roll.code}/take`, { opId: randomUUID(), modelId: 'm-shim' });

    const tooMuch = await scanner('POST', `/api/cutting/rolls/${roll.code}/return`, { opId: randomUUID(), leftoverKg: '25.401' });
    expect(tooMuch.statusCode).toBe(409);
    expect(tooMuch.json().error).toMatchObject({ code: 'LEFTOVER_EXCEEDS_TAKEN', details: { takenKg: 25.4 } });

    // Another cutter on the same shift can bring the leftover back.
    const opId = randomUUID();
    const returned = await scanner('POST', `/api/cutting/rolls/${roll.code}/return`, { opId, leftoverKg: '3.2' }, valiToken);
    expect(returned.statusCode, returned.body).toBe(200);
    expect(returned.json()).toMatchObject({ consumedKg: 22.2, roll: { status: 'IN_STOCK', currentKg: 3.2, takenKg: null } });
    const replay = await scanner('POST', `/api/cutting/rolls/${roll.code}/return`, { opId, leftoverKg: '3.2' }, valiToken);
    expect(replay.json()).toMatchObject({ replay: true, roll: { currentKg: 3.2 } });

    // The leftover roll is taken again with the same sticker and finished.
    await scanner('POST', `/api/cutting/rolls/${roll.code}/take`, { opId: randomUUID(), modelId: 'm-shim' });
    const finished = await scanner('POST', `/api/cutting/rolls/${roll.code}/finish`, { opId: randomUUID() });
    expect(finished.json()).toMatchObject({ consumedKg: 3.2, roll: { status: 'USED_UP', currentKg: 0 } });
    const afterFinish = await scanner('POST', `/api/cutting/rolls/${roll.code}/take`, { opId: randomUUID(), modelId: 'm-shim' });
    expect(afterFinish.json().error.code).toBe('ROLL_USED_UP');

    const details = await device('GET', `/api/warehouse/rolls/${roll.code}`);
    expect(details.json().movements.map((m: any) => [m.kind, m.kgDelta, m.consumedKg])).toEqual([
      ['RECEIVED', 25.4, null], ['TAKEN', -25.4, null], ['RETURNED', 3.2, 22.2], ['TAKEN', -3.2, null], ['USED_UP', 0, 3.2]
    ]);

    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
    const consumption = await device('GET', `/api/warehouse/consumption?from=${today}&to=${today}`);
    expect(consumption.statusCode, consumption.body).toBe(200);
    expect(consumption.json().byModel.find((row: any) => row.modelId === 'm-shim' && row.color === 'Kulrang'))
      .toMatchObject({ cuttings: 2, consumedKg: 25.4 });
  });

  it('lets exactly one of two simultaneous scans take a roll', async () => {
    const roll = await registerRoll('m-futbolka', '12');
    const results = await Promise.all([
      scanner('POST', `/api/cutting/rolls/${roll.code}/take`, { opId: randomUUID(), modelId: 'm-futbolka' }),
      scanner('POST', `/api/cutting/rolls/${roll.code}/take`, { opId: randomUUID(), modelId: 'm-futbolka' }, valiToken)
    ]);
    expect(results.map((r: any) => r.statusCode).sort()).toEqual([200, 409]);
  });

  it('refuses one op id reused for a different roll', async () => {
    const a = await registerRoll('m-futbolka', '5');
    const b = await registerRoll('m-futbolka', '6');
    const opId = randomUUID();
    expect((await scanner('POST', `/api/cutting/rolls/${a.code}/take`, { opId, modelId: 'm-futbolka' })).statusCode).toBe(200);
    const reused = await scanner('POST', `/api/cutting/rolls/${b.code}/take`, { opId, modelId: 'm-futbolka' });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe('OP_ID_CONFLICT');
  });

  it('lets the warehouse correct, re-assign and void rolls that were never cut', async () => {
    const roll = await registerRoll('m-futbolka', '30');
    const adjusted = await device('POST', `/api/warehouse/rolls/${roll.code}/adjust`, { opId: randomUUID(), kg: '29.5', note: 'Qayta tortildi' });
    expect(adjusted.json().roll.currentKg).toBe(29.5);
    const over = await device('POST', `/api/warehouse/rolls/${roll.code}/adjust`, { opId: randomUUID(), kg: '31', note: 'x' });
    expect(over.json().error.code).toBe('KG_EXCEEDS_INITIAL');

    const moved = await device('POST', `/api/warehouse/rolls/${roll.code}/change-model`, { opId: randomUUID(), modelId: 'm-shim', note: 'Xato model' });
    expect(moved.json().roll).toMatchObject({ modelId: 'm-shim', color: 'Qora' });
    const voided = await device('POST', `/api/warehouse/rolls/${roll.code}/void`, { opId: randomUUID(), note: 'Xato kiritilgan' });
    expect(voided.json().roll.status).toBe('VOIDED');
    expect((await scanner('POST', `/api/cutting/rolls/${roll.code}/take`, { opId: randomUUID(), modelId: 'm-shim' })).json().error.code).toBe('ROLL_VOIDED');

    const cut = await registerRoll('m-futbolka', '8');
    await scanner('POST', `/api/cutting/rolls/${cut.code}/take`, { opId: randomUUID(), modelId: 'm-futbolka' });
    await scanner('POST', `/api/cutting/rolls/${cut.code}/return`, { opId: randomUUID(), leftoverKg: '2' });
    const refused = await device('POST', `/api/warehouse/rolls/${cut.code}/void`, { opId: randomUUID(), note: 'x' });
    expect(refused.json().error.code).toBe('ROLL_HAS_CUTTING_HISTORY');
  });

  it('reports stock per model, color and fabric type and keeps companies apart', async () => {
    const stock = await device('GET', '/api/warehouse/stock');
    expect(stock.statusCode, stock.body).toBe(200);
    const futbolka = stock.json().rows.find((row: any) => row.modelId === 'm-futbolka' && row.color === 'Qora');
    expect(futbolka.rollsInStock).toBeGreaterThan(0);
    expect(futbolka.rollsInCutting).toBeGreaterThan(0);

    const other = await device('GET', '/api/warehouse/stock', undefined, OTHER_HEADERS);
    expect(other.json().rows).toEqual([]);
    const otherRoll = await device('GET', '/api/warehouse/rolls/R-000001', undefined, OTHER_HEADERS);
    expect(otherRoll.statusCode).toBe(404);
  });

  it('ends sessions when a cutter is deactivated or a scanner is revoked', async () => {
    const deactivated = await device('POST', `/api/warehouse/cutters/${aliId}/deactivate`);
    expect(deactivated.statusCode).toBe(200);
    expect((await scanner('GET', '/api/cutting/me')).statusCode).toBe(401);
    expect((await scanner('GET', '/api/cutting/me', undefined, valiToken)).statusCode).toBe(200);

    const scanners = (await device('GET', '/api/warehouse/scanners')).json().scanners;
    const revoked = await device('POST', `/api/warehouse/scanners/${scanners[0].scannerId}/revoke`);
    expect(revoked.statusCode).toBe(200);
    expect((await scanner('GET', '/api/cutting/me', undefined, valiToken)).statusCode).toBe(401);
  });
});
