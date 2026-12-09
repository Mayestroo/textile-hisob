/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ArchiveViewerModal } from '../modals/ArchiveViewerModal';
import { formatMoney } from '../../../utils/formatters';

const archive = {
  period: { id: 'nov', name: '2026-Noyabr', startDate: '2026-11-01', endDate: '2026-11-30', isClosed: true, closedAt: '2026-11-30T15:00:00.000Z' },
  archivedAt: '2026-11-30T15:00:00.000Z',
  models: [{
    id: 'm1', name: 'Futbolka', hisobSheetName: 'm1-hisob', title: '', party: '', color: '', size: '', pattaOpsOrder: [],
    operations: [{ id: 'o1', name: 'Tikish', rate: 1000 }, { id: 'o2', name: 'Dazmol', rate: 500 }],
    hisobQuantities: { 1: { Tikish: 10, Dazmol: 4 }, 2: { Dazmol: 6 } }
  }],
  workers: [{ id: 1, name: 'Ali', avans: 2000 }, { id: 2, name: 'Vali' }],
  printedPartyHistory: [{ id: 'p1', partyNumber: '7', modelId: 'm1', modelName: 'Futbolka', color: 'Qora', pattaCount: 2,
    cumulativePattaCount: 2, ishSoni: 100, cumulativeIshSoni: 100, printedAt: '2026-11-03T08:00:00.000Z' }],
  submittedTickets: [{ id: 't1', modelId: 'm1', partyNumber: '7', partyRecordId: 'p1', pattaNumber: 41, size: 'L', color: 'Qora', qty: 10,
    entries: [{ opName: 'Tikish', workerId: 1, qty: 10 }], submittedAt: '2026-11-05T09:30:00.000Z' }]
} as any;

const valuation = {
  companyId: 'c1',
  period: { periodId: 'nov', name: '2026-Noyabr', startDate: '2026-11-01', endDate: '2026-11-30', isClosed: true, restated: false },
  accountingStatus: 'COMPLETE', accountingReasons: [], syncStatus: 'CURRENT',
  workers: [
    { workerId: 1, name: 'Ali', gross: 12000, pieceworkGross: 12000, avans: 2000, net: 9880,
      models_breakdown: { m1: { name: 'Futbolka', earnings: 12000, operations: [{ name: 'Tikish', qty: 10, amount: 10000 }, { name: 'Dazmol', qty: 4, amount: 2000 }] } } },
    { workerId: 3, name: 'Gulnora', gross: 3000, pieceworkGross: 3000, net: 2970,
      models_breakdown: { m1: { name: 'Futbolka', earnings: 3000, operations: [{ name: 'Dazmol', qty: 6, amount: 3000 }] } } }
  ]
} as any;

const unavailable = { companyId: 'c1', period: null, workers: [], accountingStatus: 'UNAVAILABLE',
  accountingReasons: ['PAYROLL_VALUATION_UNAVAILABLE'], syncStatus: 'UNKNOWN' } as any;

/** Table cells showing this amount, whatever space the number formatter groups digits with. */
const cellsWith = (root: HTMLElement, text: string) => Array.from(root.querySelectorAll('td'))
  .filter((cell) => cell.textContent!.replace(/\s/g, '') === text.replace(/\s/g, ''));

describe('closed month archive viewer', () => {
  afterEach(cleanup);

  it('shows the closed month payroll, models, pattas and parties read-only', () => {
    const onClose = vi.fn();
    render(<ArchiveViewerModal archive={archive} valuation={valuation} companyId="c1" periodName="2026-Noyabr"
      onClose={onClose} onDownloadExcel={vi.fn()} />);

    const dialog = screen.getByRole('dialog');
    fireEvent.click(screen.getByRole('tab', { name: /Umumiy hisobot/ }));
    // Payroll: valued workers, including one paid by the valuation but missing from the archive roster.
    expect(within(dialog).getByText('Ali')).toBeTruthy();
    expect(within(dialog).getByText('Gulnora')).toBeTruthy();
    expect(cellsWith(dialog, formatMoney(9880)).length).toBeGreaterThan(0);
    expect(cellsWith(dialog, formatMoney(12850)).length).toBeGreaterThan(0);
    expect(within(dialog).queryByText('Vali')).toBeNull();
    expect(dialog.querySelector('input[type="checkbox"], [contenteditable="true"]')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /Modellar/ }));
    expect(screen.getByText('Futbolka')).toBeTruthy();
    expect(screen.getByText('Tikish')).toBeTruthy();
    fireEvent.click(screen.getByText('Futbolka'));
    expect(screen.getAllByText('Gulnora').length).toBe(1);

    fireEvent.click(screen.getByRole('tab', { name: /Pattalar/ }));
    expect(screen.getByText('41')).toBeTruthy();
    fireEvent.click(screen.getByText('41'));
    expect(screen.getByText('Ali')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /Partiyalar/ }));
    expect(screen.getByText('Qora')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Yopish'));
    expect(onClose).toHaveBeenCalled();
  });

  it('falls back to the archived quantities and rates when the period valuation is missing', () => {
    render(<ArchiveViewerModal archive={archive} valuation={unavailable} companyId="c1" periodName="2026-Noyabr"
      onClose={vi.fn()} onDownloadExcel={vi.fn()} />);
    expect(screen.getByText(/Server hisobi topilmadi/)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Umumiy hisobot/ }));
    // Ali: 10×1000 + 4×500 = 12000, Vali: 6×500 = 3000.
    expect(cellsWith(document.body, `≈ ${formatMoney(12000)}`).length).toBeGreaterThan(0);
    expect(cellsWith(document.body, `≈ ${formatMoney(3000)}`).length).toBeGreaterThan(0);
    expect(screen.getByText('Vali')).toBeTruthy();
  });

  it('opens a summary first and a worker panel with the full pay breakdown', () => {
    const onClose = vi.fn();
    render(<ArchiveViewerModal archive={archive} valuation={valuation} companyId="c1" periodName="2026-Noyabr"
      onClose={onClose} onDownloadExcel={vi.fn()} />);

    // Summary: pay structure and top workers.
    expect(screen.getByText('Hisob tarkibi')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Ali/ }));
    const panel = screen.getByRole('complementary', { name: /Ali tafsilotlari/ });
    expect(within(panel).getByText('Hisob-kitob')).toBeTruthy();
    expect(within(panel).getAllByText('Tikish').length).toBe(2);
    expect(within(panel).getAllByText('41').length).toBe(1);
    expect(within(panel).getAllByText((_, el) => el?.tagName === 'DD' && el.textContent!.replace(/\s/g, '') === formatMoney(2000).replace(/\s/g, '')).length)
      .toBeGreaterThan(0);

    // Escape closes the panel first, then the viewer.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('jumps from a day in the summary to that day\'s pattas and sorts the payroll', () => {
    render(<ArchiveViewerModal archive={archive} valuation={valuation} companyId="c1" periodName="2026-Noyabr"
      onClose={vi.fn()} onDownloadExcel={vi.fn()} />);
    fireEvent.click(screen.getByRole('listitem', { name: /05\.11\.2026: 1 ta patta/ }));
    expect(screen.getByRole('tab', { name: /Pattalar/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText(/Sana: 05\.11\.2026/)).toBeTruthy();
    expect(screen.getByText('41')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /Umumiy hisobot/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Ishchi' }));
    const names = () => Array.from(document.querySelectorAll('tbody td.left.strong')).map((cell) => cell.textContent);
    expect(names()).toEqual(['Ali', 'Gulnora']);
    fireEvent.click(screen.getByRole('button', { name: 'Ishchi' }));
    expect(names()).toEqual(['Gulnora', 'Ali']);
  });
});
