import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fastify = require('fastify');
const { registerWaybillDeviceRoutes } = require('../waybillRoutes.cjs');

function createMockPool() {
  const state = {
    seq: 0,
    waybills: new Map<string, any>(),
    items: [] as any[],
    events: [] as any[],
    adjs: [] as any[]
  };
  const client = {
    query: async (sql: string, params: any[] = []) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
      if (s.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (s.includes('FROM waybills WHERE company_id = $1 AND op_id = $2')) {
        const found = [...state.waybills.values()].find((w) => w.op_id === params[1]);
        return { rows: found ? [{ waybill_id: found.waybill_id }] : [] };
      }
      if (s.includes('FROM model_id_aliases')) return { rows: [] };
      if (s.includes('FROM models WHERE company_id = $1 AND id = ANY')) {
        return { rows: [{ id: 'm1', name: 'Model-1' }] };
      }
      if (s.includes('FROM parties p') && s.includes('ticket_by_party')) {
        return {
          rows: [{
            party_record_id: 'p_melanj_11',
            party_number: '11',
            color: 'Меланж',
            sizes_json: { M: 1, L: 1, XL: 1 },
            size_order_json: ['XL', 'L', 'M'],
            cut_qty: '100',
            produced_qty: '91',
            dispatched_qty: '10',
            printed_at: '2026-12-20T10:00:00Z'
          }]
        };
      }
      if (s.includes('GROUP BY t.party_record_id, COALESCE')) {
        return {
          rows: [
            { party_record_id: 'p_melanj_11', size: 'M', produced_qty: '30' },
            { party_record_id: 'p_melanj_11', size: 'L', produced_qty: '40' },
            { party_record_id: 'p_melanj_11', size: 'XL', produced_qty: '21' }
          ]
        };
      }
      if (s.includes('GROUP BY wi.party_record_id, COALESCE')) {
        return {
          rows: [
            { party_record_id: 'p_melanj_11', size: 'M', dispatched_qty: '10' }
          ]
        };
      }
      if (s.includes('GROUP BY COALESCE(NULLIF(btrim(t.size)')) {
        return {
          rows: [
            { size: 'L', qty: '40' },
            { size: 'M', qty: '30' },
            { size: 'XL', qty: '21' }
          ]
        };
      }
      if (s.includes('GROUP BY COALESCE(NULLIF(btrim(wi.size_snapshot)')) {
        return {
          rows: [
            { size: 'M', dispatched_qty: '10' }
          ]
        };
      }
      if (s.includes('FROM tickets t') && s.includes('SUM(t.qty)')) {
        return { rows: [{ qty: '100' }] };
      }
      if (s.includes('FROM finished_goods_adjustments') && s.includes('SUM(qty_delta)')) {
        const sum = state.adjs.reduce((a, b) => a + b.qty_delta, 0);
        return { rows: [{ qty: String(sum) }] };
      }
      if (s.includes('FROM waybill_items wi') && s.includes('SUM(wi.qty)')) {
        const disp = state.items
          .filter((i) => state.waybills.get(i.waybill_id)?.status === 'ISSUED')
          .reduce((a, b) => a + b.qty, 0);
        return { rows: [{ qty: String(disp) }] };
      }
      if (s.includes('INSERT INTO company_waybill_sequences')) return { rows: [] };
      if (s.includes('UPDATE company_waybill_sequences')) {
        state.seq += 1;
        return { rows: [{ last_number: state.seq }] };
      }
      if (s.includes('INSERT INTO waybills')) {
        const row = {
          company_id: params[0],
          waybill_id: params[1],
          op_id: params[2],
          waybill_no: params[3],
          seq_year: params[4],
          seq_number: params[5],
          dispatch_date: params[6],
          status: 'ISSUED',
          sender_company: params[7],
          recipient_id: params[8],
          recipient_name: params[9],
          recipient_phone: params[10],
          sender_person: params[11],
          receiver_person: params[12],
          vehicle_number: params[13],
          driver_name: params[14],
          note: params[15],
          show_prices: params[16],
          currency: params[17],
          item_count: params[18],
          total_qty: params[19],
          total_packs: params[20],
          total_amount: params[21],
          payload_sha256: params[22],
          print_status: 'PENDING',
          print_count: 0,
          created_by_type: params[23],
          created_by_id: params[24],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        state.waybills.set(row.waybill_id, row);
        return { rows: [row] };
      }
      if (s.includes('INSERT INTO waybill_items')) {
        const it = {
          company_id: params[0],
          item_id: params[1],
          waybill_id: params[2],
          line_no: params[3],
          model_id: params[4],
          model_name_snapshot: params[5],
          party_record_id: params[6],
          party_number_snapshot: params[7],
          color_snapshot: params[8],
          size_snapshot: params[9],
          qty: params[10],
          pack_count: params[11],
          pack_label: params[12],
          unit_price: params[13],
          line_total: params[14],
          note: params[15],
          created_at: new Date().toISOString()
        };
        state.items.push(it);
        return { rows: [it] };
      }
      if (s.includes('INSERT INTO waybill_events')) {
        let ev;
        if (s.includes("'ISSUED'")) {
          ev = {
            company_id: params[0], event_id: params[1], waybill_id: params[2], op_id: null,
            event_type: 'ISSUED', copy_number: null, note: params[3],
            meta_json: JSON.parse(params[4] || '{}'), actor_type: params[5], actor_id: params[6],
            created_at: new Date().toISOString()
          };
        } else if (s.includes("'VOIDED'")) {
          ev = {
            company_id: params[0], event_id: params[1], waybill_id: params[2], op_id: params[3],
            event_type: 'VOIDED', copy_number: null, note: params[4],
            meta_json: JSON.parse(params[5] || '{}'), actor_type: params[6], actor_id: params[7],
            created_at: new Date().toISOString()
          };
        } else {
          ev = {
            company_id: params[0], event_id: params[1], waybill_id: params[2], op_id: params[3],
            event_type: params[4], copy_number: params[5], note: params[6],
            meta_json: JSON.parse(params[7] || '{}'), actor_type: params[8], actor_id: params[9],
            created_at: new Date().toISOString()
          };
        }
        state.events.push(ev);
        return { rows: [ev] };
      }
      if (s.includes('SELECT * FROM waybills WHERE company_id = $1 AND waybill_id = $2')) {
        const w = state.waybills.get(params[1]);
        return { rows: w ? [w] : [] };
      }
      if (s.includes('SELECT * FROM waybill_items WHERE company_id = $1 AND waybill_id = $2')) {
        return { rows: state.items.filter((i) => i.waybill_id === params[1]) };
      }
      if (s.includes('SELECT * FROM waybill_events WHERE company_id = $1 AND waybill_id = $2')) {
        return { rows: state.events.filter((e) => e.waybill_id === params[1]) };
      }
      if (s.includes('SELECT waybill_id, event_type FROM waybill_events')) {
        const ev = state.events.find((e) => e.op_id === params[1]);
        return { rows: ev ? [{ waybill_id: ev.waybill_id, event_type: ev.event_type }] : [] };
      }
      if (s.includes('UPDATE waybills SET print_status')) {
        const w = state.waybills.get(params[1]);
        w.print_status = 'PRINTED';
        w.print_count = params[2];
        return { rows: [w] };
      }
      if (s.includes('UPDATE waybills SET status =')) {
        const w = state.waybills.get(params[1]);
        w.status = 'VOIDED';
        w.void_reason = params[2];
        w.voided_at = new Date().toISOString();
        return { rows: [w] };
      }
      if (s.includes('SELECT * FROM finished_goods_adjustments WHERE company_id = $1 AND op_id = $2')) {
        const adj = state.adjs.find((a) => a.op_id === params[1]);
        return { rows: adj ? [adj] : [] };
      }
      if (s.includes('INSERT INTO finished_goods_adjustments')) {
        const adj = {
          company_id: params[0],
          adjustment_id: params[1],
          op_id: params[2],
          model_id: params[3],
          model_name_snapshot: params[4],
          kind: params[5],
          qty_delta: params[6],
          effective_date: params[7],
          party_number: params[8],
          color: params[9],
          size: params[10],
          reason: params[11],
          actor_type: params[12],
          actor_id: params[13],
          created_at: new Date().toISOString()
        };
        state.adjs.push(adj);
        return { rows: [adj] };
      }
      return { rows: [] };
    },
    release: () => {}
  };
  return { state, pool: { query: client.query, connect: async () => client } };
}

describe('waybill HTTP routes lifecycle', () => {
  it('enforces validation, stock limits, idempotency, print events, adjustments, and void restoration', async () => {
    const { pool } = createMockPool();
    const app = fastify();
    app.addHook('preHandler', async (req: any) => {
      req.auth = { companyId: 'comp_1', deviceId: 'dev_1' };
    });
    registerWaybillDeviceRoutes(app, { pool });
    await app.ready();

    try {
      // 1. Missing required header -> 400
      let r = await app.inject({
        method: 'POST',
        url: '/api/waybills/create',
        payload: {
          opId: '11111111-1111-4111-8111-111111111111',
          dispatchDate: '2026-12-28',
          items: [{ modelId: 'm1', qty: 10 }]
        }
      });
      expect(r.statusCode).toBe(400);
      expect(r.json().error.code).toBe('SENDER_COMPANY_REQUIRED');

      const baseBody = {
        senderCompany: 'Novda',
        recipientName: 'Ombor-1',
        senderPerson: 'Ali',
        receiverPerson: 'Vali',
        vehicleNumber: '80A123BB',
        dispatchDate: '2026-12-28'
      };

      // 2. Over-stock dispatch strictly blocked -> 409
      r = await app.inject({
        method: 'POST',
        url: '/api/waybills/create',
        payload: { ...baseBody, opId: '22222222-2222-4222-8222-222222222222', items: [{ modelId: 'm1', qty: 150 }] }
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('INSUFFICIENT_FINISHED_GOODS');

      // 3. Valid create -> 201 YX-2026-0001
      const op1 = '33333333-3333-4333-8333-333333333333';
      r = await app.inject({
        method: 'POST',
        url: '/api/waybills/create',
        payload: { ...baseBody, opId: op1, showPrices: true, items: [{ modelId: 'm1', qty: 60, unitPrice: 50000 }] }
      });
      expect(r.statusCode).toBe(201);
      const wb = r.json().waybill;
      expect(wb.waybillNo).toBe('YX-2026-0001');
      expect(wb.totalQty).toBe(60);
      expect(wb.totalAmount).toBe(3000000);
      expect(wb.printStatus).toBe('PENDING');

      // 4. Replay same opId -> 200 replay:true, same waybillNo
      r = await app.inject({
        method: 'POST',
        url: '/api/waybills/create',
        payload: { ...baseBody, opId: op1, showPrices: true, items: [{ modelId: 'm1', qty: 60, unitPrice: 50000 }] }
      });
      expect(r.statusCode).toBe(200);
      expect(r.json().replay).toBe(true);
      expect(r.json().waybill.waybillNo).toBe('YX-2026-0001');

      // 5. Remaining is 40; trying 41 -> 409
      r = await app.inject({
        method: 'POST',
        url: '/api/waybills/create',
        payload: { ...baseBody, opId: '44444444-4444-4444-8444-444444444444', items: [{ modelId: 'm1', qty: 41 }] }
      });
      expect(r.statusCode).toBe(409);

      // 6. Print completed -> printCount=1, printStatus=PRINTED
      const printOp = '55555555-5555-4555-8555-555555555555';
      r = await app.inject({
        method: 'POST',
        url: `/api/waybills/${wb.waybillId}/print-events`,
        payload: { opId: printOp, eventType: 'PRINT_COMPLETED', copies: 2 }
      });
      expect(r.statusCode).toBe(200);
      expect(r.json().waybill.printCount).toBe(1);
      expect(r.json().waybill.printStatus).toBe('PRINTED');

      // 7. Reusing printOp on void -> 409 OP_ID_CONFLICT
      r = await app.inject({
        method: 'POST',
        url: `/api/waybills/${wb.waybillId}/void`,
        payload: { opId: printOp, reason: 'Xato' }
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('OP_ID_CONFLICT');

      // 8. Proper void restores stock -> 41 now succeeds
      r = await app.inject({
        method: 'POST',
        url: `/api/waybills/${wb.waybillId}/void`,
        payload: { opId: '66666666-6666-4666-8666-666666666666', reason: 'Xato kiritilgan' }
      });
      expect(r.statusCode).toBe(200);
      expect(r.json().waybill.status).toBe('VOIDED');

      // 8b. Printing a voided waybill is strictly blocked -> 409
      r = await app.inject({
        method: 'POST',
        url: `/api/waybills/${wb.waybillId}/print-events`,
        payload: { opId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', eventType: 'REPRINTED', copies: 2 }
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('WAYBILL_VOIDED_CANNOT_PRINT');

      r = await app.inject({
        method: 'POST',
        url: '/api/waybills/create',
        payload: { ...baseBody, opId: '77777777-7777-4777-8777-777777777777', items: [{ modelId: 'm1', qty: 41 }] }
      });
      expect(r.statusCode).toBe(201);
      expect(r.json().waybill.waybillNo).toBe('YX-2026-0002');

      // 9. Defect write-off beyond remaining (59 left, try 60) -> 409
      r = await app.inject({
        method: 'POST',
        url: '/api/waybills/adjustments',
        payload: {
          opId: '88888888-8888-4888-8888-888888888888',
          modelId: 'm1',
          kind: 'DEFECT_WRITEOFF',
          qty: 60,
          effectiveDate: '2026-12-28',
          reason: 'Brak tekshiruvi'
        }
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('INSUFFICIENT_FINISHED_GOODS');

      // 10. Valid defect write-off of 10 -> 201, delta=-10
      r = await app.inject({
        method: 'POST',
        url: '/api/waybills/adjustments',
        payload: {
          opId: '99999999-9999-4999-8999-999999999999',
          modelId: 'm1',
          kind: 'DEFECT_WRITEOFF',
          qty: 10,
          effectiveDate: '2026-12-28',
          reason: 'Brak tekshiruvi'
        }
      });
      expect(r.statusCode).toBe(201);
      expect(r.json().adjustment.qtyDelta).toBe(-10);
      expect(r.json().stock.remainingQty).toBe(49);

      // 11. Mixed-bag waybill (2 lines in same Qop №1 + 1 line in Qop №2 -> totalPacks = 2, NOT 3)
      r = await app.inject({
        method: 'POST',
        url: '/api/waybills/create',
        payload: {
          ...baseBody,
          opId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          items: [
            { modelId: 'm1', partyRecordId: 'p_melanj_11', partyNumber: '11', color: 'Меланж', size: 'M', qty: 10, packLabel: '1', packCount: 1 },
            { modelId: 'm1', partyRecordId: 'p_melanj_11', partyNumber: '11', color: 'Меланж', size: 'L', qty: 15, packLabel: '1', packCount: 1 },
            { modelId: 'm1', partyRecordId: 'p_melanj_11', partyNumber: '11', color: 'Меланж', size: 'XL', qty: 5, packLabel: '2' }
          ]
        }
      });
      expect(r.statusCode).toBe(201);
      const mixedWb = r.json().waybill;
      expect(mixedWb.totalQty).toBe(30);
      expect(mixedWb.totalPacks).toBe(2);
      expect(mixedWb.items[0].packLabel).toBe('1');
      expect(mixedWb.items[0].packCount).toBeNull();
      expect(mixedWb.items[2].packLabel).toBe('2');

      // 12. Model details returns per-party ordered sizes with remaining quantities
      r = await app.inject({
        method: 'GET',
        url: '/api/waybills/models/m1/details'
      });
      expect(r.statusCode).toBe(200);
      const party11 = r.json().parties[0];
      expect(party11.partyNumber).toBe('11');
      expect(party11.color).toBe('Меланж');
      expect(party11.producedQty).toBe(91);
      expect(party11.remainingQty).toBe(81);
      expect(party11.sizes.map((s: { size: string }) => s.size)).toEqual(['XL', 'L', 'M']);
      expect(party11.sizes.find((s: { size: string }) => s.size === 'M')).toMatchObject({
        producedQty: 30,
        dispatchedQty: 10,
        remainingQty: 20
      });
    } finally {
      await app.close();
    }
  });
});
