/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TitleBar } from '../TitleBar';
import { useWorkbookStore } from '../../../store/workbookStore';
import { useAuthStore } from '../../../store/authStore';

vi.mock('../../../store/runtimeMode', () => ({
  getElectronApi: () => null,
  resolveElectronRuntimeMode: vi.fn().mockResolvedValue({ success: true, mode: 'sync' })
}));
vi.mock('../ConnectionStatus', () => ({ ConnectionStatus: () => null }));

const oct = { id: 'p-oct', name: 'Oktabr', startDate: '2026-10-01', endDate: '2026-10-31', isClosed: true, archiveFilename: 'arch-oct' };
const nov = { id: 'p-nov', name: 'Noyabr', startDate: '2026-11-01', endDate: '2026-11-30', isClosed: true };
const dec = { id: 'p-dec', name: 'Dekabr', startDate: '2026-12-01', isClosed: false };

describe('TitleBar period navigation arrows', () => {
  const originalWorkbook = useWorkbookStore.getState();
  const originalAuth = useAuthStore.getState();
  const loadArchivedPeriod = vi.fn().mockResolvedValue(undefined);
  const openModal = vi.fn();

  beforeEach(() => {
    loadArchivedPeriod.mockClear();
    openModal.mockClear();
    useAuthStore.setState({ role: 'admin' as any, permissions: ['view:workers'] as any });
    useWorkbookStore.setState({
      workers: [],
      currentPeriod: dec as any,
      periods: [dec, oct, nov] as any,
      selectedArchiveFilename: null,
      selectedArchiveData: null,
      loadArchivedPeriod,
      openModal,
      licenseStatus: { isActivated: true, companyName: 'Test' } as any
    });
  });

  afterEach(() => {
    cleanup();
    useWorkbookStore.setState(originalWorkbook, true);
    useAuthStore.setState(originalAuth, true);
  });

  it('steps back to the previous closed period and disables forward on current period', async () => {
    render(<TitleBar />);
    expect(screen.getByText('2026 — Dekabr')).toBeTruthy();

    const prevBtn = screen.getByRole('button', { name: 'Oldingi oy' }) as HTMLButtonElement;
    const nextBtn = screen.getByRole('button', { name: 'Keyingi oy' }) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(true);

    fireEvent.click(prevBtn);
    await waitFor(() => expect(loadArchivedPeriod).toHaveBeenCalledWith('p-nov'));
  });

  it('navigates both ways from a middle closed period and disables back on the oldest period', async () => {
    useWorkbookStore.setState({
      selectedArchiveFilename: 'p-nov',
      selectedArchiveData: { period: nov } as any
    });
    const { rerender } = render(<TitleBar />);

    const label = screen.getByText('2026 — Noyabr');
    expect(label.classList.contains('is-archived')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Oldingi oy' }));
    await waitFor(() => expect(loadArchivedPeriod).toHaveBeenCalledWith('arch-oct'));

    fireEvent.click(screen.getByRole('button', { name: 'Keyingi oy' }));
    await waitFor(() => expect(loadArchivedPeriod).toHaveBeenCalledWith(null));

    fireEvent.click(label);
    expect(openModal).toHaveBeenCalledWith({ type: 'period_manager' });

    useWorkbookStore.setState({
      selectedArchiveFilename: 'arch-oct',
      selectedArchiveData: { period: oct } as any
    });
    rerender(<TitleBar />);
    expect((screen.getByRole('button', { name: 'Oldingi oy' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Keyingi oy' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
