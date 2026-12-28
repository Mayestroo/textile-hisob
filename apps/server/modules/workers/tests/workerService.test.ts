import { describe, expect, it, vi } from 'vitest';

const { claimWorkerBinding, getWorkerAttendance, getWorkerDailySummary, getWorkerForEnrollment, getWorkerOperationDetails, getWorkerPattalar, getWorkerPeriods, getWorkerProfile, getWorkerStatistics, getWorkerTickets, unbindWorkerTelegramBinding } = require('../workerService.cjs');

describe('worker binding credential enforcement', () => {
  it('scopes ticket history to the bound worker and accounting period, not its original print date', async () => {
    const ticket = { ticket_id: 'carried', model_name: 'Current model', period_id: 'P', qty: '100', my_qty: '8' };
    const client = { query: vi.fn(async (sql: string, params: any[]) => {
      if (sql.includes('FROM worker_telegram_bindings b')) {
        expect(params).toEqual(['123', 'tenant-a', 27]);
        return { rows: [{ worker_id: 27, status: 'ACTIVE' }] };
      }
      if (sql.includes('FROM periods')) return { rows: [{ id: 'P' }] };
      expect(sql).toContain('t.period_id = $3');
      expect(sql).toContain('e.worker_id = $2');
      expect(sql).toContain('SUM(e.qty)::TEXT AS my_qty');
      expect(sql).not.toContain('t.submitted_at >=');
      expect(params).toEqual(['tenant-a', 27, 'P', 50]);
      return { rows: [ticket] };
    }), release: vi.fn() };
    expect(await getWorkerTickets({ connect: async () => client }, { companyId: 'tenant-a', workerId: 27, telegramId: '123' }, 100))
      .toEqual({ workerId: 27, tickets: [ticket] });
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('does not expose all historical tickets when no open accounting period exists', async () => {
    const client = { query: vi.fn(async (sql: string) => ({ rows: sql.includes('FROM worker_telegram_bindings b')
      ? [{ worker_id: 27, status: 'ACTIVE' }] : [] })), release: vi.fn() };
    expect(await getWorkerTickets({ connect: async () => client }, { companyId: 'tenant-a', workerId: 27, telegramId: '123' }))
      .toEqual({ workerId: 27, tickets: [] });
    expect(client.query).toHaveBeenCalledTimes(2);
  });

  it('returns reducer-owned piecework, Oklad, gross, Magazin and net to the bound worker profile', async () => {
    const client = { query: vi.fn(async (sql: string) => ({ rows: sql.includes('FROM worker_telegram_bindings b')
      ? [{ worker_id: 180, company_id: 'comp_novda', worker_name: 'Worker 180', status: 'ACTIVE', staj: 25000 }]
      : sql.includes('FROM periods') ? [{ id: 'P', name: 'October', start_date: '2026-10-01', is_closed: false }]
      : sql.includes('FROM ticket_entries e') ? [{ worker_id: 180, period_id: 'P', model_id: 'm', model_name: 'M', op_name: 'Sew', rate: '50000', qty: '10' }]
      : sql.includes('FROM worker_adjustments') ? [
        { worker_id: 180, type: 'OKLAD', total: '2000000' }, { worker_id: 180, type: 'MAGAZIN', total: '100000' },
        { worker_id: 180, type: 'AVANS', total: '200000' }, { worker_id: 180, type: 'JARIMA', total: '50000' }
      ] : sql.includes('FROM models') ? [{ id: 'm', operations: [{ name: 'Sew', rate: 50000 }] }] : [] })), release: vi.fn() };
    const profile = await getWorkerProfile({ connect: async () => client }, {
      companyId: 'comp_novda', workerId: 180, telegramId: '8363499557', periodId: 'P'
    });
    expect(profile).toMatchObject({ pieceworkGross: 500000, oklad: 2000000, gross: 2500000,
      magazin: 100000, avans: 200000, jarima: 50000, staj: 25000, foiz: 5000, net: 2120000,
      models_breakdown: { m: { earnings: 500000 } } });
  });

  it('keeps captured zero distinct from unknown and marks only scoped confirmed work incomplete', async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM worker_telegram_bindings b')) {
          return { rows: [{ worker_id: 180, company_id: 'comp_novda', worker_name: 'Worker 180', status: 'ACTIVE', staj: 0 }] };
        }
        if (sql.includes('FROM periods')) {
          return { rows: [{ id: 'october', start_date: '2026-10-05', end_date: null, is_closed: false }] };
        }
        if (sql.includes('FROM ticket_entries e')) {
          expect(sql).toContain('e.rate_snapshot::TEXT AS rate');
          expect(sql).toContain("t.status = 'CONFIRMED'");
          expect(sql).toContain('e.company_id = $1');
          expect(sql).toContain('t.period_id = $2');
          expect(sql).toContain('t.period_id IS NULL');
          expect(sql).not.toContain('rates.rate');
          return { rows: [
            { worker_id: 180, period_id: 'october', model_id: 'body-long', model_name: 'BODY-LONG', op_name: 'Known', rate: '5', qty: '2' },
            { worker_id: 180, period_id: 'october', model_id: 'body-long', model_name: 'BODY-LONG', op_name: 'Zero', rate: '0', qty: '3' },
            { worker_id: 180, period_id: 'october', model_id: 'body-long', model_name: 'BODY-LONG', op_name: 'Unknown', rate: null, qty: '4' }
          ] };
        }
        if (sql.includes('FROM worker_adjustments')) {
          expect(sql).toContain('period_id = $2');
          return { rows: [{ worker_id: 180, type: 'AVANS', total: '12' }] };
        }
        if (sql.includes('FROM models')) {
          return { rows: [{ id: 'body-long', operations: [
            { name: 'Known', rate: 5 }, { name: 'Zero', rate: 0 }
          ] }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const pool = { connect: vi.fn(async () => client) };

    await expect(getWorkerProfile(pool, {
      companyId: 'comp_novda', workerId: 180, telegramId: '8363499557'
    })).resolves.toMatchObject({
      gross: 10, net: -2, pieces: 9, unknownEntryCount: 1, unknownQuantity: 4,
      accountingStatus: 'INCOMPLETE', accountingReasons: ['UNKNOWN_HISTORICAL_RATE'],
      models_breakdown: {
        'body-long': { earnings: 10, operations: [{ rate: 5, amount: 10 }, { rate: 0, amount: 0 }, { rate: null, amount: null }] }
      }
    });
    expect(client.query.mock.calls.filter(([sql]) => sql.includes('FROM ticket_entries e') || sql.includes('FROM worker_adjustments')).map(([, params]) => params))
      .toEqual([['comp_novda', 'october', 180], ['comp_novda', 'october', '2026-10-05', 180, null]]);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it.each([{ rate: '0', amount: '0' }, { rate: '5', amount: '20' }])('treats known rate $rate as complete', async ({ rate, amount }) => {
    const client = { query: vi.fn(async (sql: string) => ({ rows: sql.includes('FROM worker_telegram_bindings b')
      ? [{ worker_id: 180, company_id: 'comp_novda', worker_name: 'Worker', status: 'ACTIVE' }]
      : sql.includes('FROM periods') ? [{ id: 'p', start_date: '2026-10-05', is_closed: false }]
      : sql.includes('FROM ticket_entries e') ? [{ worker_id: 180, period_id: 'p', model_id: 'm', model_name: 'M', op_name: 'Op', rate: '5', qty: '4' }]
      : sql.includes('FROM models') ? [{ id: 'm', operations: [{ name: 'Op', rate: Number(rate) }] }] : [] })), release: vi.fn() };
    const result = await getWorkerProfile({ connect: async () => client }, { companyId: 'comp_novda', workerId: 180, telegramId: '123' });
    expect(result).toMatchObject({ gross: Number(amount), accountingStatus: 'COMPLETE', accountingReasons: [], unknownEntryCount: 0, unknownQuantity: 0 });
  });

  it('reports the server-wide PIN-disabled enrollment policy', async () => {
    const pool = {
      query: vi.fn(async () => ({ rows: [{
        worker_id: 190,
        company_id: 'comp_novda',
        worker_name: 'Worker 190',
        status: 'ACTIVE',
        staj: 0,
        pin_configured: false
      }] }))
    };

    await expect(getWorkerForEnrollment(pool, 'comp_novda', 190, { pinRequired: false }))
      .resolves.toMatchObject({ worker_id: 190, pin_required: false, pin_configured: false });
  });

  it('refuses to bind a worker without a configured PIN credential', async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT telegram_id, company_id, worker_id, username FROM worker_telegram_bindings WHERE telegram_id')) {
          return { rows: [] };
        }
        if (sql.includes('SELECT w.id, w.company_id, w.name, w.status, credential.pin_salt')) {
          return {
            rows: [{ id: 27, company_id: 'company-a', name: 'Worker 27', status: 'ACTIVE', pin_salt: null, pin_hash: null }]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const pool = { connect: vi.fn(async () => client) };

    await expect(claimWorkerBinding(pool, {
      companyId: 'company-a', workerId: 27, telegramId: '123456789', username: 'claimant'
    })).rejects.toMatchObject({ code: 'WORKER_ENROLLMENT_NOT_CONFIGURED', statusCode: 409 });

    expect(client.query).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO worker_telegram_bindings'), expect.anything());
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('permits Telegram binding without a PIN only when the explicit server policy disables it', async () => {
    const statements: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        statements.push(sql);
        if (sql.includes('SELECT telegram_id, company_id, worker_id, username FROM worker_telegram_bindings WHERE telegram_id')) {
          return { rows: [] };
        }
        if (sql.includes('SELECT w.id, w.company_id, w.name, w.status, credential.pin_salt')) {
          return {
            rows: [{ id: 190, company_id: 'comp_novda', name: 'Worker 190', status: 'ACTIVE', pin_salt: null, pin_hash: null }]
          };
        }
        if (sql.includes('SELECT telegram_id FROM worker_telegram_bindings WHERE company_id')) return { rows: [] };
        if (sql.includes('INSERT INTO worker_telegram_bindings')) return { rows: [] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const pool = { connect: vi.fn(async () => client) };

    await expect(claimWorkerBinding(pool, {
      companyId: 'comp_novda', workerId: 190, telegramId: '123456789', username: 'claimant'
    }, { pinRequired: false })).resolves.toMatchObject({ worker_id: 190, company_id: 'comp_novda' });

    expect(statements.some((sql) => sql.includes('INSERT INTO worker_telegram_bindings'))).toBe(true);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('unbinds only the requested mapping for a company-scoped admin and writes an audit event', async () => {
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT binding.telegram_id')) {
          return { rows: [{ telegram_id: '8363499557', company_id: 'comp_novda', worker_id: 180, worker_name: 'Worker 180' }] };
        }
        if (sql.includes('DELETE FROM worker_telegram_bindings')) {
          expect(params).toEqual(['comp_novda', 180, '8363499557']);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const pool = {
      query: vi.fn(async () => ({ rows: [{ company_id: 'comp_novda' }] })),
      connect: vi.fn(async () => client)
    };

    await expect(unbindWorkerTelegramBinding(pool, {
      companyId: 'comp_novda', workerId: 180, telegramId: '8363499557', adminTelegramId: '274466315'
    })).resolves.toMatchObject({ companyId: 'comp_novda', workerId: 180, telegramId: '8363499557', unboundBy: '274466315' });
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("'UNBOUND'"), ['comp_novda', 180, '8363499557', '274466315']);
    expect(client.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('returns party, patta, size and color breakdown scoped to the bound worker and operation', async () => {
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM worker_telegram_bindings b')) {
          expect(params).toEqual(['123', 'tenant-a', 27]);
          return { rows: [{ worker_id: 27, company_id: 'tenant-a', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
        }
        if (sql.includes('FROM periods')) {
          expect(params).toEqual(['tenant-a', 'P']);
          return { rows: [{ id: 'P', name: 'Current', is_closed: false }] };
        }
        expect(sql).toContain('e.company_id = $1');
        expect(sql).toContain('e.worker_id = $2');
        expect(sql).toContain('t.model_id = $4');
        expect(sql).toContain('e.op_name = $5');
        expect(params).toEqual(['tenant-a', 27, 'P', 'kik-qaxva', 'Поис 22 да 1']);
        return {
          rows: [{
            ticket_id: 't1',
            model_id: 'kik-qaxva',
            model_name: 'КИК-ФИРМА-ЛАСИНА-QAXVA',
            party_number: '52',
            patta_number: 14,
            size: 'L',
            color: 'QAXVA',
            konveyer: '1',
            ticket_qty: '30',
            submitted_at: '2026-12-04T10:00:00Z',
            qty: '30'
          }]
        };
      }),
      release: vi.fn()
    };

    const result = await getWorkerOperationDetails({ connect: async () => client }, {
      companyId: 'tenant-a',
      workerId: 27,
      telegramId: '123',
      modelId: 'kik-qaxva',
      opName: 'Поис 22 да 1',
      periodId: 'P'
    });
    expect(result).toEqual({
      workerId: 27,
      periodId: 'P',
      modelId: 'kik-qaxva',
      modelName: 'КИК-ФИРМА-ЛАСИНА-QAXVA',
      opName: 'Поис 22 да 1',
      totalQty: 30,
      items: [{
        ticketId: 't1',
        partyNumber: '52',
        pattaNumber: 14,
        size: 'L',
        color: 'QAXVA',
        konveyer: '1',
        ticketQty: 30,
        qty: 30,
        submittedAt: '2026-12-04T10:00:00Z'
      }]
    });
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('validates modelId and opName on operation details lookup', async () => {
    const pool = { connect: vi.fn() };
    await expect(getWorkerOperationDetails(pool, {
      companyId: 'tenant-a', workerId: 27, telegramId: '123', modelId: '', opName: 'Sew'
    })).rejects.toMatchObject({ code: 'INVALID_MODEL_ID', statusCode: 400 });
    await expect(getWorkerOperationDetails(pool, {
      companyId: 'tenant-a', workerId: 27, telegramId: '123', modelId: 'm1', opName: ''
    })).rejects.toMatchObject({ code: 'INVALID_OP_NAME', statusCode: 400 });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('refuses to remove a different Telegram account bound to the worker', async () => {
    const client = {
      query: vi.fn(async (sql: string) => sql.includes('SELECT binding.telegram_id')
        ? { rows: [{ telegram_id: '9999999999', company_id: 'comp_novda', worker_id: 180, worker_name: 'Worker 180' }] }
        : { rows: [] }),
      release: vi.fn()
    };
    const pool = {
      query: vi.fn(async () => ({ rows: [{ company_id: 'comp_novda' }] })),
      connect: vi.fn(async () => client)
    };

    await expect(unbindWorkerTelegramBinding(pool, {
      companyId: 'comp_novda', workerId: 180, telegramId: '8363499557', adminTelegramId: '274466315'
    })).rejects.toMatchObject({ code: 'WORKER_BINDING_MISMATCH', statusCode: 409 });
    expect(client.query).not.toHaveBeenCalledWith(expect.stringContaining('DELETE FROM worker_telegram_bindings'), expect.anything());
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('lists open and closed periods ordered for the bound worker', async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM worker_telegram_bindings b')) {
          return { rows: [{ worker_id: 27, company_id: 'tenant-a', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
        }
        expect(sql).toContain('FROM periods');
        return {
          rows: [
            { id: 'dec', name: '2026 — Dekabr', start_date: '2026-12-01', end_date: null, is_closed: 0 },
            { id: 'nov', name: '2026 — Noyabr', start_date: '2026-11-01', end_date: '2026-11-30', is_closed: 1 }
          ]
        };
      }),
      release: vi.fn()
    };

    const result = await getWorkerPeriods({ connect: async () => client }, {
      companyId: 'tenant-a', workerId: 27, telegramId: '123'
    });
    expect(result).toEqual({
      workerId: 27,
      periods: [
        { periodId: 'dec', name: '2026 — Dekabr', startDate: '2026-12-01', endDate: null, isClosed: false, isCurrent: true, payout: { paid: false, amount: null, paidAt: null } },
        { periodId: 'nov', name: '2026 — Noyabr', startDate: '2026-11-01', endDate: '2026-11-30', isClosed: true, isCurrent: false, payout: { paid: false, amount: null, paidAt: null } }
      ]
    });
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('returns grouped pattalar with full operation breakdown, rates, amounts and summary', async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM worker_telegram_bindings b')) {
          return { rows: [{ worker_id: 27, company_id: 'tenant-a', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
        }
        if (sql.includes('FROM periods')) {
          return { rows: [{ id: 'dec', name: '2026 — Dekabr', start_date: '2026-12-01', end_date: null, is_closed: 0 }] };
        }
        if (sql.includes('FROM models WHERE company_id')) {
          return { rows: [{ id: 'm1', operations: [{ name: 'Rashma', rate: 1000 }, { name: 'Overlok', rate: 500 }] }] };
        }
        if (sql.includes('FROM ticket_entries e')) {
          expect(sql).toContain('e.worker_id = $2');
          return {
            rows: [
              {
                ticket_id: 't1', model_id: 'm1', model_name: 'Model 1', period_id: 'dec', period_name: '2026 — Dekabr',
                period_is_closed: 0, party_number: '52', patta_number: 14, size: 'XL', color: 'Qora', konveyer: '2',
                ticket_qty: '30', status: 'CONFIRMED', is_closed: 0, submitted_at: '2026-12-10T09:00:00Z',
                op_name: 'Rashma', entry_qty: '10', brak: ''
              },
              {
                ticket_id: 't1', model_id: 'm1', model_name: 'Model 1', period_id: 'dec', period_name: '2026 — Dekabr',
                period_is_closed: 0, party_number: '52', patta_number: 14, size: 'XL', color: 'Qora', konveyer: '2',
                ticket_qty: '30', status: 'CONFIRMED', is_closed: 0, submitted_at: '2026-12-10T09:00:00Z',
                op_name: 'Overlok', entry_qty: '10', brak: '1 dona'
              }
            ]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };

    const result = await getWorkerPattalar({ connect: async () => client }, {
      companyId: 'tenant-a', workerId: 27, telegramId: '123', periodId: 'dec'
    });
    expect(result).toMatchObject({
      workerId: 27,
      periodId: 'dec',
      total: 1,
      hasMore: false,
      summary: { ticketCount: 1, totalMyQty: 20, knownAmount: 15000, unknownRateCount: 0 }
    });
    expect(result.pattalar[0]).toMatchObject({
      ticketId: 't1',
      modelName: 'Model 1',
      partyNumber: '52',
      pattaNumber: 14,
      size: 'XL',
      color: 'Qora',
      konveyer: '2',
      ticketQty: 30,
      myQty: 20,
      myAmount: 15000,
      operations: [
        { opName: 'Rashma', qty: 10, rate: 1000, amount: 10000, brak: null },
        { opName: 'Overlok', qty: 10, rate: 500, amount: 5000, brak: '1 dona' }
      ]
    });
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('computes monthly statistics per model and operation with ticket counts', async () => {
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM worker_telegram_bindings b')) {
          return { rows: [{ worker_id: 27, company_id: 'tenant-a', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
        }
        if (sql.includes('ORDER BY start_date DESC NULLS LAST, id DESC\n       LIMIT 24')) {
          return { rows: [{ id: 'dec', name: '2026 — Dekabr', start_date: '2026-12-01', end_date: null, is_closed: 0 }] };
        }
        if (sql.includes('COUNT(DISTINCT t.id)::INTEGER AS ticket_count') && sql.includes('e.op_name')) {
          return { rows: [{ period_id: 'dec', model_id: 'm1', op_name: 'Rashma', ticket_count: 3 }] };
        }
        if (sql.includes('COUNT(DISTINCT t.id)::INTEGER AS ticket_count')) {
          return { rows: [{ period_id: 'dec', ticket_count: 3 }] };
        }
        if (sql.includes('FROM periods')) {
          return { rows: [{ id: params[1] || 'dec', name: '2026 — Dekabr', start_date: '2026-12-01', end_date: null, is_closed: 0 }] };
        }
        if (sql.includes('FROM ticket_entries e')) {
          return { rows: [{ worker_id: 27, period_id: 'dec', model_id: 'm1', model_name: 'Model 1', op_name: 'Rashma', rate: '2000', qty: '15' }] };
        }
        if (sql.includes('FROM models')) {
          return { rows: [{ id: 'm1', operations: [{ name: 'Rashma', rate: 2000 }] }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };

    const result = await getWorkerStatistics({ connect: async () => client }, {
      companyId: 'tenant-a', workerId: 27, telegramId: '123'
    });
    expect(result).toMatchObject({
      workerId: 27,
      selectedPeriodId: 'dec',
      totals: { monthCount: 1, totalPieces: 15, totalPiecework: 30000, totalTickets: 3, uniqueModels: 1 }
    });
    expect(result.months[0]).toMatchObject({
      periodId: 'dec',
      pieces: 15,
      pieceworkGross: 30000,
      modelCount: 1,
      operationCount: 1,
      ticketCount: 3,
      models: [{
        modelId: 'm1',
        name: 'Model 1',
        pieces: 15,
        earnings: 30000,
        operations: [{ name: 'Rashma', qty: 15, rate: 2000, amount: 30000, ticketCount: 3 }]
      }]
    });
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('keeps attendance disabled until davomat_enabled is true in settings', async () => {
    let enabled = false;
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM worker_telegram_bindings b')) {
          return { rows: [{ worker_id: 27, company_id: 'tenant-a', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
        }
        if (sql.includes('FROM worker_attendance_settings')) {
          return { rows: [{ standard_day_hours: 8, unexcused_penalty: 50000, night_shift_bonus: 25000, davomat_enabled: enabled }] };
        }
        if (sql.includes('FROM worker_attendance_days')) {
          return { rows: [{ attendance_date: '2026-12-01' }, { attendance_date: '2026-12-02' }] };
        }
        if (sql.includes('FROM worker_attendance')) {
          return { rows: [{ attendance_date: '2026-12-02', present: false, hours_worked: null, absence_reason: 'UNEXCUSED', night_shift: false, note: 'Kelmadi' }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };

    const off = await getWorkerAttendance({ connect: async () => client }, { companyId: 'tenant-a', workerId: 27, telegramId: '123', month: '2026-12' });
    expect(off).toMatchObject({ enabled: false, summary: null, days: [] });

    enabled = true;
    const on = await getWorkerAttendance({ connect: async () => client }, { companyId: 'tenant-a', workerId: 27, telegramId: '123', month: '2026-12' });
    expect(on).toMatchObject({
      enabled: true,
      month: '2026-12',
      summary: { confirmedDays: 2, presentDays: 1, unexcusedAbsentDays: 1, expectedPenalty: 50000 }
    });
    expect(on.days).toHaveLength(2);
    expect(client.release).toHaveBeenCalledTimes(2);
  });

  it('computes daily summary grouped in Asia/Tashkent time', async () => {
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM worker_telegram_bindings b')) {
          return { rows: [{ worker_id: 27, company_id: 'tenant-a', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
        }
        if (sql.includes('FROM periods')) {
          return { rows: [{ id: 'dec', is_closed: 0 }] };
        }
        if (sql.includes('FROM models')) {
          return { rows: [{ id: 'm1', operations: [{ name: 'Rashma', rate: 1000 }] }] };
        }
        if (sql.includes('FROM ticket_entries e')) {
          return { rows: [{ work_date: todayStr, period_id: 'dec', ticket_id: 't1', model_id: 'm1', op_name: 'Rashma', qty: '10' }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };

    const res = await getWorkerDailySummary({ connect: async () => client }, { companyId: 'tenant-a', workerId: 27, telegramId: '123', days: 7 });
    expect(res.timezone).toBe('Asia/Tashkent');
    expect(res.today).toMatchObject({ date: todayStr, pieces: 10, ticketCount: 1, knownAmount: 10000 });
    expect(res.days).toHaveLength(7);
    expect(client.release).toHaveBeenCalledOnce();
  });
});
