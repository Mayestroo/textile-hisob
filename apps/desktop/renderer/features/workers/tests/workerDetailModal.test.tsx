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
});
