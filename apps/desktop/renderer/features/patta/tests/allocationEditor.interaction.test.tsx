/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EditSubmittedTicketModal } from '../modals/EditSubmittedTicketModal';
import { useWorkbookStore } from '../../../store/workbookStore';
import { useAuthStore } from '../../../store/authStore';
import { PattaView } from '../PattaView';
import { formatDateIso } from '../../../utils/formatters';
import { formatMoney } from '../../../engine/formulaEngine';

const ticket: any = {
  id: 'ticket-one', modelId: 'model-one', partyNumber: '15', partyRecordId: 'party-15', periodId: 'period-open',
  pattaNumber: 8, qty: 100, status: 'CONFIRMED', submittedAt: '2026-11-11',
  entries: [{ entryId: 'entry-ali', opName: 'Yeng tikish', workerId: 1, workerNameSnapshot: 'Ali', qty: 40, rateSnapshot: 5 }]
};

describe('Patta worker assignment and allocation editor interactions', () => {
  const updateSubmittedTicket = vi.fn();
  beforeEach(() => {
    updateSubmittedTicket.mockReset().mockResolvedValue(true);
    useAuthStore.setState({ permissions: ['edit:patta'] as any, companyId: 'company-one', role: 'accountant' as any });
    useWorkbookStore.setState({
      modalState: { type: 'edit_ticket', data: ticket }, submittedTickets: [ticket],
      models: [{ id: 'model-one', name: 'Model', operations: [{ id: 'op-one', name: 'Yeng tikish', rate: 5 }], pattaOpsOrder: ['Yeng tikish'] } as any],
      workers: [{ id: 1, name: 'Ali' }, { id: 2, name: 'Vali' }] as any,
      updateSubmittedTicket,
      licenseStatus: { companyId: 'company-one', activationId: 'activation' } as any,
      currentPeriod: { id: 'period-open', isClosed: false } as any,
      selectedArchiveFilename: null,
      payrollValuation: { companyId: 'company-one' } as any,
      closeModal: vi.fn()
    } as any);
  });
  afterEach(() => cleanup());

  it.each([undefined, null])('opens and saves a scoped ticket while payroll valuation is %s', async (payrollValuation) => {
    const jumpContext = { companyId: 'company-one', periodId: 'period-open', activationId: 'activation',
      authUserId: useAuthStore.getState().user?.uid || '', authRole: 'accountant' };
    useWorkbookStore.setState({ payrollValuation: payrollValuation as any,
      modalState: { type: 'edit_ticket', data: { ...ticket, jumpContext } } });
    render(<EditSubmittedTicketModal />);
    expect(await screen.findByRole('heading', { name: 'Patta #8 ni tahrirlash' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Saqlash va hisoblarni yangilash/ }));
    await waitFor(() => expect(updateSubmittedTicket).toHaveBeenCalledWith('ticket-one', [
      expect.objectContaining({ entryId: 'entry-ali', workerId: 1, qty: 40 })
    ]));
  });

  it('still blocks a mismatched company when payroll valuation is unavailable', async () => {
    useWorkbookStore.setState({ payrollValuation: undefined as any,
      modalState: { type: 'edit_ticket', data: { ...ticket, jumpContext: {
        companyId: 'other-company', periodId: 'period-open', activationId: 'activation',
        authUserId: useAuthStore.getState().user?.uid || '', authRole: 'accountant'
      } } } });
    render(<EditSubmittedTicketModal />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(updateSubmittedTicket).not.toHaveBeenCalled();
  });

  it('keeps quantity, amount and remove action aligned under separate table headers', () => {
    render(<EditSubmittedTicketModal />);
    const dialog = screen.getByRole('dialog', { name: 'Patta #8 ni tahrirlash' });
    expect(dialog.classList.contains('ticket-edit-card')).toBe(true);
    const headers = dialog.querySelectorAll('thead th');
    expect(Array.from(headers, (header) => header.textContent)).toEqual([
      '№', 'Operatsiya nomi', 'Narxi', 'Ishchi ID', 'Ishchi F.I.O', 'Dona', 'Summa', 'Amallar'
    ]);
    const cells = dialog.querySelectorAll('tbody tr:first-child td');
    expect(cells).toHaveLength(8);
    expect(cells[5].contains(screen.getByLabelText('Yeng tikish allocation quantity'))).toBe(true);
    expect(cells[6].textContent).toBe('200');
    expect(cells[7].contains(screen.getByRole('button', { name: 'Taqsimotni olib tashlash' }))).toBe(true);
    expect(screen.getByRole('region', { name: 'Ishchi taqsimotlari' }).tabIndex).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Tahrirlash oynasini yopish' }));
    expect(useWorkbookStore.getState().closeModal).toHaveBeenCalled();
  });

  it('resumes 40/100, adds Vali to complete 100, and submits actual worker quantities', async () => {
    render(<EditSubmittedTicketModal />);
    await screen.findByDisplayValue('40');
    expect(screen.getByText(/40\/100 · qoldi 60/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Ishchi taqsimoti qo‘shish/ }));
    const selects = screen.getAllByRole('combobox');
    fireEvent.change(selects[1], { target: { value: 'Yeng tikish' } });
    const ids = screen.getAllByPlaceholderText('ID');
    fireEvent.change(ids[1], { target: { value: '2' } });
    const qtyInputs = screen.getAllByLabelText('Yeng tikish allocation quantity');
    fireEvent.change(qtyInputs[1], { target: { value: '60' } });
    expect(screen.getByText(/100\/100 · qoldi 0/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Saqlash va hisoblarni yangilash/ }));
    await waitFor(() => expect(updateSubmittedTicket).toHaveBeenCalledWith('ticket-one', [
      expect.objectContaining({ entryId: 'entry-ali', workerId: 1, qty: 40 }),
      expect.objectContaining({ workerId: 2, qty: 60 })
    ]));
  });

  it('rejects 40+61 and duplicate worker-operation assignments before save', async () => {
    render(<EditSubmittedTicketModal />);
    fireEvent.click(screen.getByRole('button', { name: /Ishchi taqsimoti qo‘shish/ }));
    fireEvent.change(screen.getAllByPlaceholderText('ID')[1], { target: { value: '2' } });
    fireEvent.change(screen.getAllByLabelText('Yeng tikish allocation quantity')[1], { target: { value: '61' } });
    fireEvent.click(screen.getByRole('button', { name: /Saqlash va hisoblarni yangilash/ }));
    expect(await screen.findByText(/oshmasligi kerak/)).toBeTruthy();
    expect(updateSubmittedTicket).not.toHaveBeenCalled();
  });

  it('blocks duplicate worker-operation rows and disables mutation for a closed period', async () => {
    const { rerender } = render(<EditSubmittedTicketModal />);
    fireEvent.click(screen.getByRole('button', { name: /Ishchi taqsimoti qo‘shish/ }));
    fireEvent.change(screen.getAllByPlaceholderText('ID')[1], { target: { value: '1' } });
    fireEvent.change(screen.getAllByLabelText('Yeng tikish allocation quantity')[1], { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: /Saqlash va hisoblarni yangilash/ }));
    expect(await screen.findByText(/bir ishchini ikki marta/)).toBeTruthy();
    expect(updateSubmittedTicket).not.toHaveBeenCalled();

    useWorkbookStore.setState({ currentPeriod: { id: 'period-open', isClosed: true } as any });
    useAuthStore.setState({ permissions: ['edit:patta'] as any });
    useWorkbookStore.setState({ modalState: { type: 'edit_ticket', data: { ...ticket, periodId: 'period-closed' } } });
    rerender(<EditSubmittedTicketModal />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it.each([true, false])('allows clearing and typing party 45 without restoring party 1 (strict=%s)', async (strictParty) => {
    const model: any = { id: 'model-one', name: 'Model', operations: [], pattaOpsOrder: [], hisobQuantities: {} };
    const party = (partyNumber: string) => ({ id: `party-${partyNumber}`, partyNumber, modelId: model.id,
      modelName: model.name, pattaCount: 1, pattaStartNumber: Number(partyNumber), pattaEndNumber: Number(partyNumber),
      cumulativePattaCount: Number(partyNumber), ishSoniPerPatta: 100, ishSoni: 100,
      cumulativeIshSoni: 100, printedAt: '2026-11-11' });
    useWorkbookStore.setState({ models: [model], printedPartyHistory: [party('1'), party('45')],
      submittedTickets: [], availableSizes: ['M'], ticketForms: { [model.id]: {
        date: '2026-11-11', party: '1', patta: '1', qty: '100', color: '', size: '', entries: {}, strictParty
      } } } as any);
    const user = userEvent.setup();
    const view = render(<PattaView model={model} />);
    const input = screen.getByRole('textbox', { name: 'Partiya raqami' }) as HTMLInputElement;
    await user.clear(input);
    expect(input.value).toBe('');
    await user.type(input, '4');
    expect(input.value).toBe('4');
    await user.type(input, '5');
    expect(input.value).toBe('45');
    expect(useWorkbookStore.getState().ticketForms[model.id].party).toBe('45');
    view.unmount();
    render(<PattaView model={model} />);
    expect((screen.getByRole('textbox', { name: 'Partiya raqami' }) as HTMLInputElement).value).toBe('45');
  });

  it.each([
    ['party', 'Partiya raqami', '45'],
    ['patta', 'Patta raqami', '27'],
    ['qty', 'Ish soni', '63']
  ])('allows deleting and replacing %s without auto-filling over the edit', async (field, label, replacement) => {
    const model: any = { id: 'model-edit', name: 'Model', operations: [], pattaOpsOrder: [], hisobQuantities: {} };
    useWorkbookStore.setState({ models: [model], printedPartyHistory: [{
      id: 'party-edit', partyNumber: '1', modelId: model.id, modelName: model.name,
      pattaStartNumber: 1, pattaEndNumber: 100, pattaCount: 100, cumulativePattaCount: 100,
      ishSoniPerPatta: 120, ishSoni: 12000, cumulativeIshSoni: 12000, printedAt: '2026-11-11'
    }], submittedTickets: [], availableSizes: ['M'], ticketForms: { [model.id]: {
      date: '2026-11-11', party: '1', patta: '12', qty: '120', color: '', size: '', entries: {}
    } } } as any);
    const user = userEvent.setup();
    const view = render(<PattaView model={model} />);
    const input = screen.getByLabelText(label) as HTMLInputElement;
    await user.click(input);
    await user.keyboard('{End}{Backspace}');
    const previous = field === 'qty' ? '12' : field === 'patta' ? '1' : '';
    expect(input.value).toBe(previous);
    await user.clear(input);
    expect(input.value).toBe('');
    // An unrelated update must not treat an intentionally empty field as missing.
    fireEvent.change(screen.getByLabelText('Patta raqami'), { target: { value: field === 'patta' ? '' : '13' } });
    view.rerender(<PattaView model={model} />);
    expect(input.value).toBe('');
    await user.type(input, replacement);
    expect(input.value).toBe(replacement);
    expect(useWorkbookStore.getState().ticketForms[model.id][field as 'party' | 'patta' | 'qty']).toBe(replacement);
  });

  it('keeps numeric worker entry and Enter/up/down navigation while retaining the draft on remount', () => {
    const model: any = { id: 'model-one', name: 'Model', party: '15', color: 'Blue', size: 'M',
      operations: [{ id: 'op-one', name: 'Yeng tikish', rate: 5 }, { id: 'op-two', name: 'Ikkinchi', rate: 7 }], pattaOpsOrder: ['Yeng tikish', 'Ikkinchi'], hisobQuantities: {} };
    useWorkbookStore.setState({
      modalState: { type: null }, models: [model], workers: [{ id: 1, name: 'Ali' }, { id: 2, name: 'Vali' }] as any,
      printedPartyHistory: [{ id: 'party-15', partyNumber: '15', modelId: 'model-one', modelName: 'Model', color: 'Blue', pattaCount: 1,
        cumulativePattaCount: 1, ishSoniPerPatta: 100, ishSoni: 100, cumulativeIshSoni: 100, printedAt: '2026-11-11' }] as any,
      submittedTickets: [], ticketForms: { 'model-one': { date: '2026-11-11', party: '15', patta: '8', color: 'Blue', size: 'M', qty: '100', strictParty: false, strictPatta: false, entries: {} } },
      currentPeriod: { id: 'period-open', isClosed: false } as any, availableSizes: ['M'], jonatish: vi.fn().mockResolvedValue(true)
    } as any);
    const first = render(<PattaView model={model} />);
    const workerOne = screen.getByRole('spinbutton', { name: 'Yeng tikish worker ID' });
    const workerTwo = screen.getByRole('spinbutton', { name: 'Ikkinchi worker ID' });
    fireEvent.change(workerOne, { target: { value: '1' } });
    expect(screen.getByText('Ali')).toBeTruthy();
    fireEvent.keyDown(workerOne, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(workerTwo);
    fireEvent.keyDown(workerTwo, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(workerOne);
    fireEvent.keyDown(workerOne, { key: 'Enter' });
    expect(document.activeElement).toBe(workerTwo);
    fireEvent.change(workerTwo, { target: { value: '2' } });
    expect(screen.getByText('Vali')).toBeTruthy();
    first.unmount();
    render(<PattaView model={model} />);
    expect((screen.getByRole('spinbutton', { name: 'Yeng tikish worker ID' }) as HTMLInputElement).value).toBe('1');
    expect((screen.getByRole('spinbutton', { name: 'Ikkinchi worker ID' }) as HTMLInputElement).value).toBe('2');
    expect((screen.getByLabelText('Kiritish sanasi') as HTMLInputElement).value).toBe(formatDateIso());
    expect((screen.getByLabelText('Kiritish sanasi') as HTMLInputElement).readOnly).toBe(true);
    expect(useWorkbookStore.getState().ticketForms['model-one']).toMatchObject({
      date: formatDateIso(),
      qty: '100', entries: { 'Yeng tikish': '1', Ikkinchi: '2' }
    });
  });

  it('displays authoritative open-period tariffs in EditSubmittedTicketModal when ticket entries lack rateSnapshot', () => {
    const unpricedTicket = {
      ...ticket,
      entries: [{ entryId: 'entry-ali', opName: 'Yeng tikish', workerId: 1, workerNameSnapshot: 'Ali', qty: 40 }]
    };
    useWorkbookStore.setState({
      submittedTickets: [unpricedTicket],
      modalState: { type: 'edit_ticket', data: unpricedTicket },
      payrollValuation: {
        companyId: 'company-one',
        period: { periodId: 'period-open', periodName: 'Open', isClosed: false },
        workers: [{ workerId: 1, workerName: 'Ali', models: { 'model-one': { operations: { 'Yeng tikish': { qty: 40, amount: 60000 } } } } }],
        accountingStatus: 'COMPLETE',
        accountingReasons: [],
        syncStatus: 'CURRENT',
        tariffs: [{ id: 'model-one', operations: [{ name: 'Yeng tikish', rate: 1500 }] }]
      } as any
    });
    render(<EditSubmittedTicketModal />);
    const row = screen.getByRole('dialog', { name: 'Patta #8 ni tahrirlash' }).querySelector('tbody tr:first-child')!;
    const cells = row.querySelectorAll('td');
    expect(cells[2].textContent).toContain("1,500 so'm");
    expect(cells[6].textContent).toBe(formatMoney(60000));
  });

  it('opens a closed/archived ticket in read-only view mode without edit or save controls', () => {
    const closedTicket = {
      ...ticket,
      id: 'ticket-closed-99',
      periodId: 'period-closed',
      pattaNumber: 2924,
      partyNumber: '289',
      qty: 135,
      entries: [{ entryId: 'e-1', opName: 'Yeng tikish', workerId: 99, workerNameSnapshot: 'Sobir', qty: 135, rateSnapshot: 1200 }]
    };
    useAuthStore.setState({ permissions: [] as any });
    useWorkbookStore.setState({
      submittedTickets: [],
      workers: [],
      currentPeriod: { id: 'period-open', isClosed: false } as any,
      modalState: { type: 'edit_ticket', data: { ...closedTicket, readOnly: true } }
    });

    render(<EditSubmittedTicketModal />);
    const dialog = screen.getByRole('dialog', { name: 'Patta #2924' });
    expect(dialog.textContent).toContain('Faqat ko‘rish');
    expect(dialog.textContent).toContain('Sobir');
    expect(dialog.textContent).toContain('1,200 so\'m');
    expect(dialog.textContent).toContain(formatMoney(162000));
    expect(dialog.querySelectorAll('input, select')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /Saqlash/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Ishchi taqsimoti qo‘shish/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Taqsimotni olib tashlash' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Yopish' }));
    expect(useWorkbookStore.getState().closeModal).toHaveBeenCalled();
  });
});
