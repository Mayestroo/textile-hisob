import React, { useState, useEffect, useLayoutEffect, useMemo, useCallback } from 'react';
import { useWorkbookStore } from '../../../store/workbookStore';
import {
  X,
  Calendar,
  Archive,
  FileSpreadsheet,
  Download,
  Check
} from 'lucide-react';
import { formatMoney } from '../../../engine/formulaEngine';
import { displayedMoney, payrollDisplay } from '../../../engine/payrollDisplay';
import { formatDateIso, formatUzbekDate, getUzbekMonthName } from '../../../utils/formatters';
import { CustomDatePicker } from '../../../components/ui/CustomDatePicker';
import { exportWorkbookToExcel } from '../../../engine/excelSync';
import { SYSTEM_SHEETS } from '../../../constants/sheetConstants';
import { getElectronApi, resolveElectronRuntimeMode } from '../../../store/runtimeMode';
import { ArchiveViewerModal } from './ArchiveViewerModal';

interface ArchiveItem {
  filename: string;
  excelFilename?: string;
  hasExcel?: boolean;
  period: {
    name: string;
    startDate: string;
    endDate?: string;
  };
  archivedAt: string;
  workersCount: number;
}

export const PeriodManagerModal: React.FC = () => {
  const modalType = useWorkbookStore((s) => s.modalState.type);
  const closeModal = useWorkbookStore((s) => s.closeModal);
  const currentPeriod = useWorkbookStore((s) => s.currentPeriod);
  const periods = useWorkbookStore((s) => s.periods);
  const updateCurrentPeriod = useWorkbookStore((s) => s.updateCurrentPeriod);
  const closeCurrentPeriod = useWorkbookStore((s) => s.closeCurrentPeriod);
  const confirmAction = useWorkbookStore((s) => s.confirmAction);
  const loadArchivedPeriod = useWorkbookStore((s) => s.loadArchivedPeriod);
  const setActiveSheet = useWorkbookStore((s) => s.setActiveSheet);
  const models = useWorkbookStore((s) => s.models);
  const workers = useWorkbookStore((s) => s.workers);
  const payrollValuation = useWorkbookStore((s) => s.payrollValuation);
  const licenseStatus = useWorkbookStore((s) => s.licenseStatus);
  const companyId = licenseStatus?.companyId || 'company_main';
  const addNotification = useWorkbookStore((s) => s.addNotification);

  const [activeTab, setActiveTab] = useState<'current' | 'history'>('current');
  const [closeDate, setCloseDate] = useState(formatDateIso());
  const [nextPeriodStartDate, setNextPeriodStartDate] = useState(formatDateIso());
  const [nextPeriodName, setNextPeriodName] = useState('');
  const [isAutoName, setIsAutoName] = useState(true);
  const [confirmed, setConfirmed] = useState(false);

  const getNextDate = (date: string) => {
    const next = new Date(`${date}T00:00:00.000Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    return next.toISOString().slice(0, 10);
  };

  // Edit current period state
  const [isEditingCurrent, setIsEditingCurrent] = useState(false);
  const [currentEditName, setCurrentEditName] = useState('');
  const [currentEditStartDate, setCurrentEditStartDate] = useState('');

  const [isProcessing, setIsProcessing] = useState(false);
  const [serverArchives, setServerArchives] = useState<ArchiveItem[]>([]);
  const [searchHistory, setSearchHistory] = useState('');
  const [periodSummary, setPeriodSummary] = useState<any>(null);
  const [archiveView, setArchiveView] = useState<{ item: ArchiveItem; archiveData: any; valuation: any } | null>(null);
  const [archiveSummaryError, setArchiveSummaryError] = useState('');
  const [isArchiveReading, setIsArchiveReading] = useState(false);

  const fetchArchives = useCallback(async () => {
    const eAPI = getElectronApi();
    const runtime = await resolveElectronRuntimeMode(eAPI);
    if (runtime.mode === 'sync') {
      const closedPeriods = useWorkbookStore.getState().periods.filter((period) => period.isClosed);
      setServerArchives(closedPeriods.map((period) => ({
        filename: period.archiveFilename || period.id,
        period: { name: period.name, startDate: period.startDate, endDate: period.endDate },
        archivedAt: period.closedAt || period.endDate || period.startDate,
        workersCount: 0
      })));
      return;
    }
    if (eAPI && eAPI.archivesList) {
      try {
        const res = await eAPI.archivesList(companyId);
        if (res.success && res.archives) {
          setServerArchives(res.archives);
          return;
        }
      } catch (err) {
        console.warn('IPC archives-list failed', err);
      }
    }

    try {
      const res = await fetch(`/api/archives?companyId=${encodeURIComponent(companyId)}`);
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.archives) {
          setServerArchives(json.archives);
        }
      }
    } catch (e) {
      console.warn('Could not fetch server archives', e);
    }
  }, [companyId]);

  // These are modal-local drafts. A remote projection may replace the current
  // period ID while the modal is open, but must not overwrite dates being edited.
  useEffect(() => {
    if (modalType !== 'period_manager') return;
    const today = formatDateIso();
    setCloseDate(today);
    const nextDay = getNextDate(today);
    setNextPeriodStartDate(nextDay);
    setNextPeriodName(getUzbekMonthName(nextDay));
    setIsAutoName(true);
    setConfirmed(false);
    setCurrentEditName(currentPeriod.name || getUzbekMonthName(currentPeriod.startDate));
    setCurrentEditStartDate(currentPeriod.startDate || today);
    setIsEditingCurrent(false);
  }, [modalType]);

  useEffect(() => {
    if (modalType === 'period_manager') void fetchArchives();
  }, [modalType, fetchArchives]);

  useEffect(() => {
    if (modalType !== 'period_manager' || isEditingCurrent) return;
    setCurrentEditName(currentPeriod.name || getUzbekMonthName(currentPeriod.startDate));
    setCurrentEditStartDate(currentPeriod.startDate || formatDateIso());
  }, [modalType, currentPeriod.id, currentPeriod.name, currentPeriod.startDate, isEditingCurrent]);

  // When close date changes, auto-suggest next start date & name if user hasn't typed custom name
  const handleCloseDateChange = (val: string) => {
    setCloseDate(val);
    const nextDay = getNextDate(val);
    setNextPeriodStartDate(nextDay);
    if (isAutoName) {
      setNextPeriodName(getUzbekMonthName(nextDay));
    }
  };

  useLayoutEffect(() => {
    if (modalType !== 'period_manager') return;
    let cancelled = false;
    const capturedCompanyId = companyId;
    const capturedPeriodId = currentPeriod.id;
    const api = getElectronApi();
    setPeriodSummary({ companyId: capturedCompanyId, periodId: capturedPeriodId, valuation: null });
    setArchiveView(null);
    setArchiveSummaryError('');
    void (async () => {
      const runtime = await resolveElectronRuntimeMode(api);
      if (cancelled) return;
      if (runtime.mode === 'sync' || (api && typeof api.dbRead === 'function')) {
        if (!runtime.success && runtime.mode === 'sync') {
          setPeriodSummary({ companyId: capturedCompanyId, periodId: capturedPeriodId, valuation: null });
          return;
        }
        try {
          const result = await api?.dbRead?.(capturedCompanyId);
          const latest = useWorkbookStore.getState();
          if (cancelled || latest.licenseStatus?.companyId !== capturedCompanyId || latest.currentPeriod.id !== capturedPeriodId) return;
          const data = result?.success ? result.data : null;
          const valid = data?.companyId === capturedCompanyId && data?.currentPeriod?.id === capturedPeriodId
            && data?.payrollValuation?.companyId === capturedCompanyId
            && data?.payrollValuation?.period?.periodId === capturedPeriodId;
          setPeriodSummary({ companyId: capturedCompanyId, periodId: capturedPeriodId,
            valuation: valid ? data.payrollValuation : null });
        } catch {
          if (!cancelled) setPeriodSummary({ companyId: capturedCompanyId, periodId: capturedPeriodId, valuation: null });
        }
        return;
      }
      const valid = payrollValuation?.companyId === capturedCompanyId && payrollValuation.period?.periodId === capturedPeriodId;
      setPeriodSummary({ companyId: capturedCompanyId, periodId: capturedPeriodId, valuation: valid ? payrollValuation : null });
    })();
    return () => { cancelled = true; };
  }, [modalType, companyId, currentPeriod.id]);

  const currentDisplay = useMemo(() => {
    if (modalType !== 'period_manager') return null;
    const valuation = periodSummary?.companyId === companyId && periodSummary?.periodId === currentPeriod.id
      ? periodSummary.valuation : null;
    return payrollDisplay(models, workers, valuation || {
      companyId, period: null, workers: [], accountingStatus: 'UNAVAILABLE',
      accountingReasons: ['PAYROLL_VALUATION_UNAVAILABLE'], syncStatus: 'UNKNOWN'
    }, companyId, currentPeriod.id);
  }, [modalType, models, workers, companyId, currentPeriod.id, periodSummary]);
  const payroll = currentDisplay?.masterReport || null;

  const totalAvans = useMemo(() => {
    return workers.reduce((sum, w) => sum + (Number(w.avans) || 0), 0);
  }, [workers]);

  if (modalType !== 'period_manager' || !payroll || !currentDisplay) return null;

  // Handle month closing
  const handleClosePeriod = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmed) return;
    const finalNextName = nextPeriodName.trim() || getUzbekMonthName(nextPeriodStartDate);

    const confirmMsg =
      `«${currentPeriod.name}» oyligini ${formatUzbekDate(closeDate)} sanasi bilan yopishni tasdiqlaysizmi?\n\n` +
      `• Shu oylikning yakuniy hisob-kitob Excel fayli avtomatik yuklanadi.\n` +
      `• Barcha ma'lumotlar arxivga xavfsiz saqlanadi.\n` +
      `• To'liq topshirilgan partiyalar arxivlanadi, chala qolgan partiyalar yangi oyga o'tadi.\n` +
      `• Yangi boshlanadigan oy: «${finalNextName}» (${formatUzbekDate(nextPeriodStartDate)} dan)`;

    const ok = await confirmAction({
      title: "Oylik davrni yopish",
      message: confirmMsg,
      confirmText: "Ha, yopilsin",
      isDanger: false
    });

    if (!ok) {
      return;
    }

    setIsProcessing(true);
    try {
      const runtime = await resolveElectronRuntimeMode(getElectronApi());
      if (runtime.mode === 'sync' && !runtime.success) {
        addNotification('error', runtime.code || '_RUNTIME_NOT_READY', runtime.error || 'Runtime readiness failed.');
        return;
      }
      // 1. Export final Excel for the closing month
      const safePeriodName = (currentPeriod.name || 'Oylik').replace(/[^a-zA-Z0-9_\u0400-\u04FF-]/g, '_');
      if (runtime.mode === 'sync' || (getElectronApi() && typeof getElectronApi()?.dbRead === 'function')) {
        const fresh = await getElectronApi()?.dbRead?.(companyId);
        const data = fresh?.success ? fresh.data : null;
        const stillSamePeriod = useWorkbookStore.getState().currentPeriod.id === currentPeriod.id
          && useWorkbookStore.getState().licenseStatus?.companyId === companyId;
        const trusted = stillSamePeriod && data?.companyId === companyId && data?.currentPeriod?.id === currentPeriod.id;
        if (!stillSamePeriod) return;
        const valuation = trusted && data.payrollValuation?.companyId === companyId
          && data.payrollValuation.period?.periodId === currentPeriod.id
          ? data.payrollValuation
          : { companyId, period: null, workers: [], accountingStatus: 'UNAVAILABLE' as const,
            accountingReasons: ['PAYROLL_VALUATION_UNAVAILABLE'], syncStatus: 'UNKNOWN' as const };
        exportWorkbookToExcel(trusted ? data.models || [] : models, trusted ? data.workers || [] : workers,
          `Buxoro_Hisob_${safePeriodName}_${closeDate}.xlsx`, valuation);
      } else {
        const boundValuation = payrollValuation?.companyId === companyId && payrollValuation.period?.periodId === currentPeriod.id
          ? payrollValuation : (companyId ? { companyId, period: null, workers: [], accountingStatus: 'UNAVAILABLE' as const,
            accountingReasons: ['PAYROLL_VALUATION_UNAVAILABLE'], syncStatus: 'UNKNOWN' as const } : undefined);
        exportWorkbookToExcel(models, workers, `Buxoro_Hisob_${safePeriodName}_${closeDate}.xlsx`, boundValuation);
      }

      // 2. Close current period and initialize next
      const closed = await closeCurrentPeriod(closeDate, finalNextName, nextPeriodStartDate);
      if (!closed) return;

      // 3. Refresh archives and switch to history view
      await fetchArchives();
      setActiveTab('history');
      addNotification(runtime.mode === 'sync' ? 'info' : 'success', runtime.mode === 'sync' ? 'Sinxronlash navbatda' : 'Oy muvaffaqiyatli yopildi', runtime.mode === 'sync'
        ? `«${currentPeriod.name}» yopilishi lokal outboxga yozildi; VPS sinxron holati yuqoridagi indikator orqali ko‘rinadi.`
        : `«${currentPeriod.name}» arxivlandi. Yangi davr: «${finalNextName}»`);
    } catch (err: any) {
      console.error('Failed to close period', err);
      addNotification('error', 'Xatolik', 'Oyni yopishda xatolik yuz berdi: ' + (err.message || ''));
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle current period rename / start date edit
  const handleSaveCurrentEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentEditName.trim()) return;
    setIsProcessing(true);
    try {
      const updated = await updateCurrentPeriod(currentEditName.trim(), currentEditStartDate);
      if (updated) setIsEditingCurrent(false);
    } finally {
      setIsProcessing(false);
    }
  };

  const readSelectedArchive = async (item: ArchiveItem) => {
    const eAPI = getElectronApi();
    const runtime = await resolveElectronRuntimeMode(eAPI);
    const capturedCompanyId = companyId;
    const capturedPeriodId = currentPeriod.id;
    let archiveData: any = null;
    let valuation: any = null;
    const expectedPeriod = periods.find((period) => period.id === item.filename || period.archiveFilename === item.filename);

    if (runtime.mode === 'sync') {
      if (!runtime.success || !companyId || typeof eAPI?.PeriodArchiveRead !== 'function') {
        addNotification('error', runtime.code || 'PERIOD_ARCHIVE_READ_FAILED', runtime.error || 'Server arxivini o‘qish xizmati mavjud emas.');
        return null;
      }
      try {
        const result = await eAPI.PeriodArchiveRead({ companyId, filename: item.filename });
        if (result?.success && result.data) {
          archiveData = result.data;
          if (result.companyId === capturedCompanyId && result.periodId
            && (!expectedPeriod || result.periodId === expectedPeriod.id)
            && result.payrollValuation?.companyId === capturedCompanyId
            && result.payrollValuation.period?.periodId === result.periodId) valuation = result.payrollValuation;
        }
        else {
          addNotification('error', result?.code || 'PERIOD_ARCHIVE_READ_FAILED', result?.error || 'Server arxivi topilmadi.');
          return null;
        }
      } catch (error) {
        addNotification('error', 'PERIOD_ARCHIVE_READ_FAILED', error instanceof Error ? error.message : 'Server arxivini o‘qib bo‘lmadi.');
        return null;
      }
    }

    if (runtime.mode !== 'sync' && eAPI && eAPI.archiveRead) {
      try {
        const res = await eAPI.archiveRead({ filename: item.filename, companyId });
        if (res.success && res.data) {
          archiveData = res.data;
          const archivedPeriodId = archiveData.period?.id;
          if (res.payrollValuation?.companyId === capturedCompanyId
            && res.payrollValuation.period?.periodId === archivedPeriodId) valuation = res.payrollValuation;
        }
      } catch (err) {
        console.warn('Failed to read archive in electron', err);
      }
    }

    if (!archiveData && runtime.mode !== 'sync') {
      try {
        const res = await fetch(`/api/archive/${item.filename}`);
        if (res.ok) archiveData = await res.json();
      } catch (e) {
        console.warn('Failed to fetch archive via api', e);
      }
    }

    const latest = useWorkbookStore.getState();
    if (latest.licenseStatus?.companyId !== capturedCompanyId || latest.currentPeriod.id !== capturedPeriodId) return null;
    if (archiveData && archiveData.models && archiveData.workers) {
      const archivePeriodId = archiveData.period?.id || (expectedPeriod?.id ?? null);
      // The archive file may carry no valuation; the period's own payroll read still values the closed month.
      if ((!valuation || valuation.accountingStatus === 'UNAVAILABLE') && runtime.mode === 'sync' && archivePeriodId
        && typeof eAPI?.PayrollRead === 'function') {
        try {
          const result = await eAPI.PayrollRead(capturedCompanyId, archivePeriodId);
          if (result?.success && result.payrollValuation?.companyId === capturedCompanyId
            && result.payrollValuation.period?.periodId === archivePeriodId) valuation = result.payrollValuation;
        } catch { /* stays unavailable */ }
        const after = useWorkbookStore.getState();
        if (after.licenseStatus?.companyId !== capturedCompanyId || after.currentPeriod.id !== capturedPeriodId) return null;
      }
      if (!valuation || valuation.companyId !== capturedCompanyId || valuation.period?.periodId !== archivePeriodId) {
        valuation = { companyId: capturedCompanyId, period: null, workers: [], accountingStatus: 'UNAVAILABLE',
          accountingReasons: ['PAYROLL_VALUATION_UNAVAILABLE'], syncStatus: 'UNKNOWN' };
      }
      return { archiveData, valuation };
    }
    addNotification('warning', 'Yuklab bo\'lmadi', 'Ushbu arxivning ichki modellari topilmadi.');
    return null;
  };

  // Download the selected archive without activating it or touching global workbook state.
  const handleDownloadArchiveExcel = async (item: ArchiveItem) => {
    const read = await readSelectedArchive(item);
    if (read) {
      const { archiveData, valuation } = read;
      const safeName = (item.period.name || 'Arxiv').replace(/[^a-zA-Z0-9_\u0400-\u04FF-]/g, '_');
      exportWorkbookToExcel(archiveData.models, archiveData.workers, `Arxiv_${safeName}.xlsx`, valuation);
      addNotification(valuation.accountingStatus === 'UNAVAILABLE' ? 'warning' : 'success', 'Excel yuklandi',
        valuation.accountingStatus === 'UNAVAILABLE'
          ? `«${item.period.name}» arxivi yuklandi; ish haqi ma’lumoti noma’lum deb belgilandi.`
          : `«${item.period.name}» arxivining Excel hisoboti yuklab olindi.`);
    }
  };

  const handleShowArchiveSummary = async (item: ArchiveItem) => {
    setIsArchiveReading(true);
    setArchiveSummaryError('');
    setArchiveView(null);
    try {
      const read = await readSelectedArchive(item);
      if (!read) {
        setArchiveSummaryError('Arxiv ma’lumotlarini o‘qib bo‘lmadi.');
        return;
      }
      setArchiveView({ item, archiveData: read.archiveData, valuation: read.valuation });
    } finally {
      setIsArchiveReading(false);
    }
  };

  const filteredArchives = serverArchives.filter((a) => {
    if (!searchHistory.trim()) return true;
    const q = searchHistory.toLowerCase();
    return (
      (a.period.name && a.period.name.toLowerCase().includes(q)) ||
      (a.period.startDate && a.period.startDate.includes(q)) ||
      (a.period.endDate && a.period.endDate.includes(q))
    );
  });

  const formatPeriodStartDate = (dateStr?: string) => {
    if (!dateStr) return '';
    const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      return `${match[3]}.${match[2]}.${match[1]}`;
    }
    return dateStr;
  };

  const closedCount = serverArchives.length > 0 ? serverArchives.length : periods.filter((p) => p.isClosed).length;

  return (
    <div className="period-modal-overlay" onClick={closeModal}>
      <div
        className="period-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="period-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="period-modal-header">
          <div className="period-modal-header-main">
            <div className="period-modal-icon">
              <Calendar size={22} strokeWidth={2.2} />
            </div>
            <div>
              <h2 id="period-modal-title" className="period-modal-title">
                Oyni yopish
              </h2>
              <p className="period-modal-subtitle">
                Joriy oyni arxivga o'tkazing va yangisini boshlang
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={closeModal}
            className="period-modal-close-btn"
            title="Oynani yopish"
            aria-label="Oynani yopish"
          >
            <X size={16} strokeWidth={2.2} />
          </button>
        </div>

        {/* Segmented Control Tabs */}
        <div className="period-modal-tabs-bar">
          <div className="period-segmented-track">
            <button
              type="button"
              className={`period-segmented-pill ${activeTab === 'current' ? 'active' : ''}`}
              onClick={() => setActiveTab('current')}
            >
              Joriy oy
            </button>
            <button
              type="button"
              className={`period-segmented-pill ${activeTab === 'history' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('history');
                void fetchArchives();
              }}
            >
              Arxiv ({closedCount})
            </button>
          </div>
        </div>

        {/* Body */}
        {activeTab === 'current' ? (
          <form className="period-modal-form" onSubmit={handleClosePeriod}>
            <div className="period-modal-body">
              {/* Active Month Overview Card */}
              <div className="period-summary-card">
                <div className="period-summary-top">
                  <div>
                    <div className="period-summary-title-row">
                      <span className="period-summary-name">
                        {currentPeriod.name || 'Joriy oylik'}
                      </span>
                      <span className="period-status-badge">
                        <span className="period-status-dot" />
                        Faol
                      </span>
                    </div>
                    <div className="period-summary-date">
                      {formatPeriodStartDate(currentPeriod.startDate)} dan boshlangan
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setIsEditingCurrent(!isEditingCurrent)}
                    className="period-link-btn"
                  >
                    {isEditingCurrent ? 'Yopish' : 'Tahrirlash'}
                  </button>
                </div>

                {/* Inline Editing Form if toggled */}
                {isEditingCurrent && (
                  <div className="period-inline-edit">
                    <div className="period-inline-edit-label">
                      Joriy oy nomi va boshlanish sanasini tuzatish:
                    </div>
                    <div className="period-inline-edit-row">
                      <input
                        type="text"
                        value={currentEditName}
                        onChange={(e) => setCurrentEditName(e.target.value)}
                        placeholder="Oylik nomi..."
                        className="period-modal-input"
                        style={{ flex: 2, height: '38px', minWidth: '180px' }}
                        required
                      />
                      <CustomDatePicker
                        value={currentEditStartDate}
                        onChange={setCurrentEditStartDate}
                        style={{ flex: 1, minWidth: '150px' }}
                        buttonStyle={{ height: '38px' }}
                        required
                        ariaLabel="Joriy oy boshlanish sanasi"
                      />
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={handleSaveCurrentEdit}
                        className="period-btn-primary"
                        style={{ padding: '0 14px', height: '38px', fontSize: '14px' }}
                      >
                        <Check size={14} />
                        <span>Saqlash</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsEditingCurrent(false)}
                        className="period-btn-secondary"
                        style={{ padding: '0 14px', height: '38px', fontSize: '14px' }}
                      >
                        Bekor qilish
                      </button>
                    </div>
                  </div>
                )}

                {/* 4 Stats Grid */}
                <div className="period-stats-grid">
                  <div className="period-stat-card">
                    <div className="period-stat-label">Ishchilar</div>
                    <div className="period-stat-value">{workers.length}</div>
                  </div>

                  <div className="period-stat-card">
                    <div className="period-stat-label">Jami hisoblangan</div>
                    <div className="period-stat-value">
                      {displayedMoney(payroll.totalUmumiy, currentDisplay.ready, currentDisplay.incomplete)}
                    </div>
                  </div>

                  <div className="period-stat-card">
                    <div className="period-stat-label">Avans</div>
                    <div className="period-stat-value">{formatMoney(totalAvans)}</div>
                  </div>

                  <div className="period-stat-card accent">
                    <div className="period-stat-label">To'lanadigan</div>
                    <div className="period-stat-value">
                      {displayedMoney(Math.max(0, payroll.totalSofFoyda), currentDisplay.ready, currentDisplay.incomplete)}
                    </div>
                  </div>
                </div>

                {currentDisplay.label && (
                  <div role="status" className="period-warning-banner">
                    {currentDisplay.label}
                  </div>
                )}
              </div>

              {/* Section: Yopilganda nima bo'ladi */}
              <div className="period-checklist-card">
                <h3 className="period-checklist-title">Yopilganda nima bo'ladi</h3>
                <div className="period-checklist-list">
                  <div className="period-checklist-item">
                    <span className="period-checklist-icon">
                      <Check size={12} strokeWidth={3} />
                    </span>
                    <span>
                      Hisobot <strong>Excel (.xlsx)</strong> fayli sifatida yuklab olinadi
                    </span>
                  </div>

                  <div className="period-checklist-item">
                    <span className="period-checklist-icon">
                      <Check size={12} strokeWidth={3} />
                    </span>
                    <span>
                      To'liq ma'lumotlar <strong>Arxivga</strong> saqlanadi, istalgan payt ko'rish mumkin
                    </span>
                  </div>

                  <div className="period-checklist-item">
                    <span className="period-checklist-icon">
                      <Check size={12} strokeWidth={3} />
                    </span>
                    <span>
                      Kiritilmagan partiyalar yangi oyga o'tadi. Ishchilar va stavkalar saqlanadi
                    </span>
                  </div>
                </div>
              </div>

              {/* Input Fields (2 columns) */}
              <div className="period-form-grid">
                <div>
                  <div className="period-field-label-row">
                    <label htmlFor="period-close-date" className="period-field-label">
                      Yopish sanasi
                    </label>
                  </div>
                  <CustomDatePicker
                    value={closeDate}
                    onChange={handleCloseDateChange}
                    required
                    ariaLabel="Yopish sanasi"
                    buttonStyle={{ height: '42px' }}
                  />
                  <span className="period-field-hint">
                    Yangi oy yopish sanasidan keyingi kuni boshlanadi
                  </span>
                </div>

                <div>
                  <div className="period-field-label-row">
                    <label htmlFor="period-next-name" className="period-field-label">
                      Yangi oy nomi
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        const auto = getUzbekMonthName(nextPeriodStartDate);
                        setNextPeriodName(auto);
                        setIsAutoName(true);
                      }}
                      className="period-link-btn"
                      style={{ padding: '1px 6px', fontSize: '13.5px' }}
                    >
                      Avtomatik
                    </button>
                  </div>
                  <input
                    id="period-next-name"
                    type="text"
                    value={nextPeriodName}
                    onChange={(e) => {
                      setNextPeriodName(e.target.value);
                      setIsAutoName(false);
                    }}
                    placeholder="Masalan: 2026-Oktabr oyligi"
                    required
                    className="period-modal-input"
                  />
                  <span className="period-field-hint">
                    Keyinroq o'zgartirish mumkin
                  </span>
                </div>
              </div>
            </div>

            {/* Checkbox & Bottom Actions */}
            <div className="period-modal-footer">
              <div
                role="checkbox"
                aria-checked={confirmed}
                tabIndex={0}
                onClick={() => setConfirmed(!confirmed)}
                onKeyDown={(e) => {
                  if (e.key === ' ' || e.key === 'Enter') {
                    e.preventDefault();
                    setConfirmed(!confirmed);
                  }
                }}
                className="period-checkbox"
              >
                <div className={`period-checkbox-box ${confirmed ? 'checked' : ''}`}>
                  {confirmed && <Check size={14} strokeWidth={3} />}
                </div>
                <span>Barcha partiya va avanslar kiritilganini tekshirdim</span>
              </div>

              <div className="period-modal-footer-row">
                <button
                  type="button"
                  onClick={closeModal}
                  className="period-btn-secondary"
                >
                  Bekor qilish
                </button>
                <button
                  type="submit"
                  disabled={!confirmed || isProcessing}
                  className="period-btn-primary"
                >
                  {isProcessing ? 'Yopilmoqda...' : 'Oyni yopish va yangisini boshlash'}
                </button>
              </div>
            </div>
          </form>
        ) : (
          /* History / Archives Tab */
          <div className="period-modal-form">
            <div className="period-modal-body">
              {serverArchives.length > 3 && (
                <div style={{ marginBottom: '14px' }}>
                  <input
                    type="text"
                    value={searchHistory}
                    onChange={(e) => setSearchHistory(e.target.value)}
                    placeholder="Arxivlangan oylardan qidirish..."
                    className="period-modal-input"
                    style={{ height: '38px' }}
                  />
                </div>
              )}

              {filteredArchives.length === 0 ? (
                <div className="period-archive-empty">
                  <div className="period-archive-empty-icon">
                    <Archive size={24} />
                  </div>
                  <div className="period-archive-empty-title">
                    Hozircha yopilgan oylar yo'q
                  </div>
                  <div className="period-archive-empty-text">
                    Oy yakunida «Joriy oy» bo'limida oyni yopganingizda, barcha arxiv Excel hisobotlari va ma'lumotlari shu yerda saqlanadi.
                  </div>
                </div>
              ) : (
                <div className="period-archive-list">
                  {filteredArchives.map((item, idx) => (
                    <div key={idx} className="period-archive-card">
                      <div className="period-archive-info">
                        <div className="period-archive-title-row">
                          <FileSpreadsheet size={16} />
                          <span>{item.period.name || 'Arxivlangan Oylik'}</span>
                          <span className="period-archive-badge">YOPILGAN</span>
                        </div>
                        <div className="period-archive-meta">
                          Davr: <strong>{formatUzbekDate(item.period.startDate)}</strong> — <strong>{formatUzbekDate(item.period.endDate) || '—'}</strong> ({item.workersCount || 0} nafar ishchi)
                        </div>
                      </div>

                      <div className="period-archive-actions">
                        <button
                          type="button"
                          onClick={() => handleShowArchiveSummary(item)}
                          disabled={isArchiveReading}
                          className="period-btn-secondary"
                          title="Yopilgan oyning barcha ma’lumotlarini (hisobot, modellar, pattalar, partiyalar) ko‘rish"
                        >
                          <span>{isArchiveReading ? 'O‘qilmoqda…' : 'Hisobni ko‘rish'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            loadArchivedPeriod(item.filename);
                            setActiveSheet(SYSTEM_SHEETS.PATTA_HISOB);
                            closeModal();
                          }}
                          className="period-btn-secondary"
                          title="Ushbu oyning barcha partiyalari va statistikalarini ko'rish"
                        >
                          <span>Patta-hisobda ko'rish</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDownloadArchiveExcel(item)}
                          className="period-btn-primary"
                          title="Shu oyning to'liq Excel (.xlsx) hisobotini yuklab olish"
                        >
                          <Download size={13} />
                          <span>Excel yuklash</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {archiveSummaryError && (
                <div role="status" style={{ marginTop: '12px', color: 'var(--status-error-text, #991b1b)', fontSize: '14px', fontWeight: 600 }}>
                  {archiveSummaryError}
                </div>
              )}
            </div>

            {/* Close button for archive tab */}
            <div className="period-modal-footer">
              <div className="period-modal-footer-row">
                <button
                  type="button"
                  onClick={closeModal}
                  className="period-btn-secondary"
                >
                  Yopish
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      {archiveView && (
        <ArchiveViewerModal
          archive={archiveView.archiveData}
          valuation={archiveView.valuation}
          companyId={licenseStatus?.companyId}
          periodName={archiveView.item.period.name || archiveView.archiveData.period?.name || 'Arxiv'}
          onClose={() => setArchiveView(null)}
          onDownloadExcel={() => handleDownloadArchiveExcel(archiveView.item)}
        />
      )}
    </div>
  );
};
