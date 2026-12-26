/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { WorkerDetailModal } from '../modals/WorkerDetailModal';
import { useWorkbookStore } from '../../../store/workbookStore';
import { useAuthStore } from '../../../store/authStore';
import { formatMoney } from '../../../engine/formulaEngine';

describe('WorkerDetailModal open-period patta rate display', () => {
  const originalWorkbook = useWorkbookStore.getState();
  const originalAuth = useAuthStore.getState();

  beforeEach(() => {
    window.sessionStorage.clear();
    useAuthStore.setState({ companyId: 'company-one', permissions: ['edit:patta'] as any, role: 'accountant' as any });
    useWorkbookStore.setState({
      modalState: { type: 'worker_detail', workerId: 1 },
      licenseStatus: { companyId: 'company-one' } as any,
      currentPeriod: { id: 'period-open', name: 'Sentyabr', startDate: '2026-09-01', isClosed: false } as any,
      selectedArchiveFilename: null,
      selectedArchiveData: null,
      workers: [{ id: 1, name: 'Ali', staj: 0, avans: 0, jarima: 0 }] as any,
      models: [{
        id: 'model-1', name: 'DZ_Cayshab', hisobSheetName: 'DZ_Cayshab-hisob', title: 'DZ_Cayshab',
        party: '', color: '', size: '', pattaOpsOrder: ['Etiketka'],
        operations: [{ id: 'op-1', name: 'Etiketka', rate: 1500 }], hisobQuantities: { 1: { Etiketka: 40 } }
      }] as any,
      submittedTickets: [{
        id: 'ticket-1', modelId: 'model-1', periodId: 'period-open', partyNumber: '12', partyRecordId: 'party-12',
        pattaNumber: 5, qty: 100, status: 'CONFIRMED', submittedAt: '2026-09-10 10:00',
        entries: [{ entryId: 'entry-1', opName: 'Etiketka', workerId: 1, qty: 40 }]
      }] as any,
      payrollValuation: {
        companyId: 'company-one',
        period: { periodId: 'period-open', periodName: 'Sentyabr', isClosed: false },
        workers: [{
          workerId: 1, workerName: 'Ali', pieceworkGross: 60000, oklad: 0, gross: 60000,
          foiz: 600, magazin: 0, staj: 0, avans: 0, jarima: 0, net: 59400,
          models_breakdown: { 'model-1': { name: 'DZ_Cayshab', earnings: 60000, operations: [{ name: 'Etiketka', qty: 40, amount: 60000 }] } }
        }],
        accountingStatus: 'COMPLETE',
        accountingReasons: [],
        syncStatus: 'CURRENT',
        tariffs: [{ id: 'model-1', operations: [{ name: 'Etiketka', rate: 1500 }] }]
      } as any,
      closeModal: vi.fn(),
      openModal: vi.fn()
    } as any);
  });

  afterEach(() => {
    cleanup();
    useWorkbookStore.setState(originalWorkbook, true);
    useAuthStore.setState(originalAuth, true);
  });

  it('uses open-period tariffs and split entry qty on AUDIT patta rows when rateSnapshot is absent', () => {
    render(<WorkerDetailModal />);
    const dialog = screen.getByRole('dialog');
    const auditRow = Array.from(dialog.querySelectorAll('tbody tr')).find((tr) => !tr.classList.contains('is-payroll'))!;
    expect(auditRow).toBeTruthy();
    expect(auditRow.querySelector('.e3-col-rate')!.textContent).toBe(formatMoney(1500));
    expect(auditRow.querySelector('.e3-col-qty')!.textContent).toBe('40');
    expect(auditRow.querySelector('.e3-col-sum')!.textContent).toContain(formatMoney(60000));
  });

  it('shows closed-period context data read-only instead of the current open month', () => {
    useWorkbookStore.setState({
      modalState: {
        type: 'worker_detail',
        workerId: 1,
        data: {
          periodContext: {
            companyId: 'company-one',
            period: { id: 'period-closed', name: 'Avgust', startDate: '2026-08-01', endDate: '2026-08-31', isClosed: true },
            workers: [{ id: 1, name: 'Ali (Avgust)', staj: 0, avans: 10000, jarima: 0 }],
            models: [{
              id: 'model-aug', name: 'AvgustModel', hisobSheetName: 'AvgustModel-hisob', title: 'AvgustModel',
              party: '', color: '', size: '', pattaOpsOrder: ['Tikish'],
              operations: [{ id: 'op-aug', name: 'Tikish', rate: 2000 }], hisobQuantities: { 1: { Tikish: 15 } }
            }],
            submittedTickets: [{
              id: 'ticket-aug', modelId: 'model-aug', periodId: 'period-closed', partyNumber: '9',
              pattaNumber: 33, qty: 15, status: 'CONFIRMED', submittedAt: '2026-08-18 14:20',
              entries: [{ entryId: 'entry-aug', opName: 'Tikish', workerId: 1, qty: 15, rateSnapshot: 2000 }]
            }],
            payrollValuation: {
              companyId: 'company-one',
              period: { periodId: 'period-closed', periodName: 'Avgust', isClosed: true },
              workers: [{
                workerId: 1, workerName: 'Ali (Avgust)', pieceworkGross: 30000, oklad: 0, gross: 30000,
                foiz: 300, magazin: 0, staj: 0, avans: 10000, jarima: 0, net: 19700,
                models_breakdown: { 'model-aug': { name: 'AvgustModel', earnings: 30000, operations: [{ name: 'Tikish', qty: 15, amount: 30000 }] } }
              }],
              accountingStatus: 'COMPLETE',
              accountingReasons: [],
              syncStatus: 'CURRENT',
              tariffs: [{ id: 'model-aug', operations: [{ name: 'Tikish', rate: 2000 }] }]
            },
            isClosed: true
          }
        }
      } as any
    });

    render(<WorkerDetailModal />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Davr: Avgust');
    expect(dialog.textContent).toContain('Faqat ko‘rish');
    expect(dialog.textContent).toContain('Ali (Avgust)');
    expect(dialog.textContent).toContain('AvgustModel');
    expect(dialog.textContent).not.toContain('DZ_Cayshab');
    expect(dialog.textContent).not.toContain('Davr: Sentyabr');
    expect(dialog.querySelector('.e3-detail-kpi-sof')!.textContent).toContain(formatMoney(19700));
    expect(dialog.querySelectorAll('[data-ticket-edit-link]')).toHaveLength(0);
    const auditRow = Array.from(dialog.querySelectorAll('tbody tr')).find((tr) => !tr.classList.contains('is-payroll'))!;
    expect(auditRow).toBeTruthy();
    expect(auditRow.querySelector('.e3-col-party')!.textContent).toContain('9 / #33');
    expect(auditRow.querySelector('.e3-col-qty')!.textContent).toBe('15');
    expect(auditRow.querySelector('.e3-col-sum')!.textContent).toContain(formatMoney(30000));
  });

  it('does not leak open-period tickets when a closed-period context has empty submittedTickets', () => {
    useWorkbookStore.setState({
      modalState: {
        type: 'worker_detail',
        workerId: 1,
        data: {
          periodContext: {
            companyId: 'company-one',
            period: { id: 'period-closed', name: 'Avgust', startDate: '2026-08-01', endDate: '2026-08-31', isClosed: true },
            workers: [{ id: 1, name: 'Ali', staj: 0, avans: 0, jarima: 0 }],
            models: [],
            submittedTickets: [],
            payrollValuation: {
              companyId: 'company-one',
              period: { periodId: 'period-closed', periodName: 'Avgust', isClosed: true },
              workers: [{
                workerId: 1, workerName: 'Ali', pieceworkGross: 30000, oklad: 0, gross: 30000,
                foiz: 300, magazin: 0, staj: 0, avans: 0, jarima: 0, net: 29700,
                models_breakdown: { 'model-aug': { name: 'AvgustModel', earnings: 30000, operations: [{ name: 'Tikish', qty: 15, amount: 30000 }] } }
              }],
              accountingStatus: 'COMPLETE',
              accountingReasons: [],
              syncStatus: 'CURRENT',
              tariffs: [{ id: 'model-aug', operations: [{ name: 'Tikish', rate: 2000 }] }]
            },
            isClosed: true
          }
        }
      } as any
    });

    render(<WorkerDetailModal />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('AvgustModel');
    expect(dialog.textContent).not.toContain('DZ_Cayshab');
    const auditRows = Array.from(dialog.querySelectorAll('tbody tr')).filter((tr) => !tr.classList.contains('is-payroll'));
    expect(auditRows).toHaveLength(0);
  });

  it('does not leak another company or current month when periodContext.companyId mismatches', () => {
    useWorkbookStore.setState({
      modalState: {
        type: 'worker_detail',
        workerId: 1,
        data: {
          periodContext: {
            companyId: 'other-company',
            period: { id: 'period-closed', name: 'Avgust', startDate: '2026-08-01', endDate: '2026-08-31', isClosed: true },
            workers: [{ id: 1, name: 'Secret Worker', staj: 0, avans: 0, jarima: 0 }],
            models: [],
            submittedTickets: [],
            payrollValuation: {
              companyId: 'other-company',
              period: { periodId: 'period-closed', periodName: 'Avgust', isClosed: true },
              workers: [{ workerId: 1, workerName: 'Secret Worker', gross: 99999, net: 99999, models_breakdown: {} }],
              accountingStatus: 'COMPLETE', accountingReasons: [], syncStatus: 'CURRENT'
            },
            isClosed: true
          }
        }
      } as any
    });

    render(<WorkerDetailModal />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).not.toContain('Secret Worker');
    expect(dialog.textContent).not.toContain('DZ_Cayshab');
    expect(dialog.textContent).not.toContain('Davr: Sentyabr');
    expect(dialog.querySelector('.e3-detail-kpi-sof')!.textContent).toContain('Noma’lum');
  });
});
