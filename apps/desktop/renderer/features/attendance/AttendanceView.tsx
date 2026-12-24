import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarCheck,
  Check,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  Search,
  Send
} from 'lucide-react';
import { useWorkbookStore } from '../../store/workbookStore';
import { useCan } from '../../hooks/useCan';
import { formatMoney } from '../../utils/formatters';
import {
  AttendanceError,
  AttendanceRecord,
  AttendanceSummaryResponse,
  confirmAttendanceDay,
  currentMonthIso,
  formatLongDateUz,
  formatShortDateUz,
  getAttendanceDay,
  getAttendanceRangeSummary,
  getAttendanceRates,
  getAttendanceSummary,
  markAttendance,
  markBulkAttendance,
  parseDailyRateInput,
  setAttendanceRate,
  shiftIsoDate,
  todayIso
} from './attendanceApi';
import '../warehouse/warehouse.css';
import './attendance.css';

type TabKey = 'daily' | 'summary';
type FilterMode = 'all' | 'present' | 'absent';

export const AttendanceView: React.FC = () => {
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId || '');
  const workers = useWorkbookStore((s) => s.workers) || [];
  const currentPeriod = useWorkbookStore((s) => s.currentPeriod);
  const payrollValuation = useWorkbookStore((s) => s.payrollValuation);
  const updateWorker = useWorkbookStore((s) => s.updateWorker);
  const confirmAction = useWorkbookStore((s) => s.confirmAction);
  const addNotification = useWorkbookStore((s) => s.addNotification);

  const canEdit = useCan('edit:workers');
  const canEditAvans = useCan('edit:avans');

  const [tab, setTab] = useState<TabKey>('daily');
  const [selectedDate, setSelectedDate] = useState<string>(() => todayIso());
  const [dayConfirmed, setDayConfirmed] = useState(false);
  const [recordsByWorker, setRecordsByWorker] = useState<Map<number, AttendanceRecord>>(new Map());
  const [ratesByWorker, setRatesByWorker] = useState<Map<number, number>>(new Map());
  const [rateDrafts, setRateDrafts] = useState<Record<number, string>>({});
  const [periodSummary, setPeriodSummary] = useState<AttendanceSummaryResponse | null>(null);

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [pendingIds, setPendingIds] = useState<Set<number>>(new Set());
  const [rateSavingIds, setRateSavingIds] = useState<Set<number>>(new Set());
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [syncOkladBusy, setSyncOkladBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [noteDrafts, setNoteDrafts] = useState<Record<number, string>>({});

  // Monthly summary state
  const [selectedMonth, setSelectedMonth] = useState<string>(() => currentMonthIso());
  const [summary, setSummary] = useState<AttendanceSummaryResponse | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState('');

  const dayReqIdRef = useRef(0);
  const periodReqIdRef = useRef(0);
  const summaryReqIdRef = useRef(0);
  const today = todayIso();

  // Period range used to count worked days for Oklad synchronization
  const periodStart = currentPeriod?.startDate || `${selectedDate.slice(0, 7)}-01`;
  const rawPeriodEnd = currentPeriod?.isClosed && currentPeriod?.endDate
    ? currentPeriod.endDate
    : (selectedDate > today ? selectedDate : today);
  const periodEnd = rawPeriodEnd >= periodStart ? rawPeriodEnd : periodStart;

  const isValuationReady = Boolean(
    companyId
    && currentPeriod?.id
    && payrollValuation?.companyId === companyId
    && payrollValuation?.period?.periodId === currentPeriod.id
    && payrollValuation?.accountingStatus !== 'UNAVAILABLE'
    && Array.isArray(payrollValuation?.workers)
  );

  const currentOkladByWorker = useMemo(() => {
    const map = new Map<number, number>();
    if (!isValuationReady) return map;
    for (const row of payrollValuation.workers || []) {
      map.set(Number(row.workerId), Number(row.oklad || 0));
    }
    return map;
  }, [isValuationReady, payrollValuation]);

  const canSyncOklad = canEdit
    && canEditAvans
    && Boolean(currentPeriod && !currentPeriod.isClosed)
    && isValuationReady
    && !loadError;

  const loadRates = useCallback(async () => {
    if (!companyId) return;
    try {
      const rates = await getAttendanceRates(companyId);
      const map = new Map<number, number>();
      const drafts: Record<number, string> = {};
      for (const r of rates) {
        map.set(r.workerId, r.dailyRate);
        if (r.dailyRate > 0) drafts[r.workerId] = String(r.dailyRate);
      }
      setRatesByWorker(map);
      setRateDrafts(drafts);
    } catch (err) {
      setActionError(err instanceof AttendanceError ? err.message : 'Kunlik summalar yuklanmadi.');
    }
  }, [companyId]);

  const loadPeriodSummary = useCallback(async () => {
    if (!companyId) return;
    const reqId = ++periodReqIdRef.current;
    try {
      const res = await getAttendanceRangeSummary(companyId, periodStart, periodEnd);
      if (reqId !== periodReqIdRef.current) return;
      setPeriodSummary(res);
    } catch {
      // Keep previous summary quietly; loadDay surfaces connection errors.
    }
  }, [companyId, periodStart, periodEnd]);

  const loadDay = useCallback(async (date: string) => {
    if (!companyId) return;
    const reqId = ++dayReqIdRef.current;
    setLoading(true);
    setLoadError('');
    setActionError('');
    try {
      const res = await getAttendanceDay(companyId, date);
      if (reqId !== dayReqIdRef.current) return;
      const map = new Map<number, AttendanceRecord>();
      const drafts: Record<number, string> = {};
      for (const rec of res.records) {
        map.set(rec.workerId, rec);
        if (rec.note) drafts[rec.workerId] = rec.note;
      }
      setDayConfirmed(res.confirmed);
      setRecordsByWorker(map);
      setNoteDrafts(drafts);
    } catch (err) {
      if (reqId !== dayReqIdRef.current) return;
      setLoadError(err instanceof AttendanceError ? err.message : 'Davomat ma’lumotlari yuklanmadi.');
    } finally {
      if (reqId === dayReqIdRef.current) setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    void loadRates();
  }, [loadRates]);

  useEffect(() => {
    void loadDay(selectedDate);
  }, [loadDay, selectedDate]);

  useEffect(() => {
    void loadPeriodSummary();
  }, [loadPeriodSummary]);

  const loadSummary = useCallback(async (month: string) => {
    if (!companyId) return;
    const reqId = ++summaryReqIdRef.current;
    setSummaryLoading(true);
    setSummaryError('');
    try {
      const res = await getAttendanceSummary(companyId, month);
      if (reqId !== summaryReqIdRef.current) return;
      setSummary(res);
    } catch (err) {
      if (reqId !== summaryReqIdRef.current) return;
      setSummaryError(err instanceof AttendanceError ? err.message : 'Oylik xulosa yuklanmadi.');
    } finally {
      if (reqId === summaryReqIdRef.current) setSummaryLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    if (tab === 'summary') {
      void loadSummary(selectedMonth);
    }
  }, [tab, selectedMonth, loadSummary]);

  // Show all active workers, plus any inactive worker that has an explicit record on the selected date.
  const displayWorkers = useMemo(() => {
    return [...workers]
      .filter((w) => w.status !== 'INACTIVE' || recordsByWorker.has(w.id))
      .sort((a, b) => a.name.localeCompare(b.name, 'uz'));
  }, [workers, recordsByWorker]);

  const isWorkerPresent = useCallback((workerId: number): boolean => {
    const rec = recordsByWorker.get(workerId);
    return rec ? rec.present : true;
  }, [recordsByWorker]);

  const periodTotalDays = periodSummary?.totalMarkedDays ?? periodSummary?.markedDays.length ?? 0;

  const periodAbsentMap = useMemo(() => {
    const map = new Map<number, number>();
    for (const row of periodSummary?.workers || []) {
      map.set(row.workerId, row.absentCount);
    }
    return map;
  }, [periodSummary]);

  const getWorkedDays = useCallback((workerId: number): number => {
    return Math.max(0, periodTotalDays - (periodAbsentMap.get(workerId) || 0));
  }, [periodTotalDays, periodAbsentMap]);

  const getDailyRate = useCallback((workerId: number): number => {
    return ratesByWorker.get(workerId) || 0;
  }, [ratesByWorker]);

  const okladChanges = useMemo(() => {
    const changes: Array<{
      workerId: number;
      name: string;
      dailyRate: number;
      workedDays: number;
      calculatedOklad: number;
      currentOklad: number;
    }> = [];
    for (const w of displayWorkers) {
      const dailyRate = getDailyRate(w.id);
      if (dailyRate <= 0) continue;
      const workedDays = getWorkedDays(w.id);
      const calculatedOklad = workedDays * dailyRate;
      const currentOklad = currentOkladByWorker.get(w.id) ?? 0;
      if (calculatedOklad !== currentOklad) {
        changes.push({
          workerId: w.id,
          name: w.name,
          dailyRate,
          workedDays,
          calculatedOklad,
          currentOklad
        });
      }
    }
    return changes;
  }, [displayWorkers, getDailyRate, getWorkedDays, currentOkladByWorker]);

  const totalCalculatedOklad = useMemo(() => {
    let sum = 0;
    for (const w of displayWorkers) {
      const rate = getDailyRate(w.id);
      if (rate > 0) sum += getWorkedDays(w.id) * rate;
    }
    return sum;
  }, [displayWorkers, getDailyRate, getWorkedDays]);

  const counts = useMemo(() => {
    let absent = 0;
    for (const w of displayWorkers) {
      if (!isWorkerPresent(w.id)) absent += 1;
    }
    return {
      total: displayWorkers.length,
      present: displayWorkers.length - absent,
      absent
    };
  }, [displayWorkers, isWorkerPresent]);

  const filteredWorkers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return displayWorkers.filter((w) => {
      const present = isWorkerPresent(w.id);
      if (filterMode === 'present' && !present) return false;
      if (filterMode === 'absent' && present) return false;
      if (q) {
        return w.name.toLowerCase().includes(q) || String(w.id).includes(q);
      }
      return true;
    });
  }, [displayWorkers, filterMode, searchQuery, isWorkerPresent]);

  const handleConfirmDay = useCallback(async () => {
    if (!companyId || !canEdit || loadError || confirmBusy) return;
    setActionError('');
    setConfirmBusy(true);
    try {
      await confirmAttendanceDay(companyId, selectedDate);
      setDayConfirmed(true);
      await loadPeriodSummary();
    } catch (err) {
      setActionError(err instanceof AttendanceError ? err.message : 'Kunni tasdiqlab bo‘lmadi.');
    } finally {
      setConfirmBusy(false);
    }
  }, [companyId, canEdit, loadError, confirmBusy, selectedDate, loadPeriodSummary]);

  const handleToggle = useCallback(async (workerId: number, nextPresent: boolean) => {
    if (!companyId || !canEdit || loadError || pendingIds.has(workerId)) return;

    const prevRecord = recordsByWorker.get(workerId);
    const prevConfirmed = dayConfirmed;
    const currentNote = noteDrafts[workerId]?.trim() || null;
    const optimisticNote = nextPresent ? null : currentNote;

    setActionError('');
    setPendingIds((prev) => new Set(prev).add(workerId));
    setDayConfirmed(true);
    setRecordsByWorker((prev) => {
      const next = new Map(prev);
      next.set(workerId, {
        workerId,
        present: nextPresent,
        note: optimisticNote,
        markedAt: new Date().toISOString()
      });
      return next;
    });
    if (nextPresent) {
      setNoteDrafts((prev) => {
        const next = { ...prev };
        delete next[workerId];
        return next;
      });
    }

    try {
      const res = await markAttendance(companyId, {
        date: selectedDate,
        workerId,
        present: nextPresent,
        note: optimisticNote
      });
      setDayConfirmed(res.confirmed);
      setRecordsByWorker((prev) => {
        const next = new Map(prev);
        next.set(workerId, res.record);
        return next;
      });
      void loadPeriodSummary();
    } catch (err) {
      setDayConfirmed(prevConfirmed);
      setRecordsByWorker((prev) => {
        const next = new Map(prev);
        if (prevRecord) next.set(workerId, prevRecord);
        else next.delete(workerId);
        return next;
      });
      if (prevRecord?.note) {
        setNoteDrafts((prev) => ({ ...prev, [workerId]: prevRecord.note! }));
      }
      setActionError(err instanceof AttendanceError ? err.message : 'Davomatni saqlab bo‘lmadi.');
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(workerId);
        return next;
      });
    }
  }, [companyId, canEdit, loadError, pendingIds, recordsByWorker, dayConfirmed, noteDrafts, selectedDate, loadPeriodSummary]);

  const handleSaveNote = useCallback(async (workerId: number) => {
    if (!companyId || !canEdit || loadError || pendingIds.has(workerId)) return;
    const rec = recordsByWorker.get(workerId);
    const present = rec ? rec.present : true;
    const trimmed = (noteDrafts[workerId] || '').trim() || null;
    const existing = rec?.note || null;
    if (trimmed === existing) return;

    setActionError('');
    setPendingIds((prev) => new Set(prev).add(workerId));
    try {
      const res = await markAttendance(companyId, {
        date: selectedDate,
        workerId,
        present,
        note: trimmed
      });
      setDayConfirmed(res.confirmed);
      setRecordsByWorker((prev) => {
        const next = new Map(prev);
        next.set(workerId, res.record);
        return next;
      });
    } catch (err) {
      setActionError(err instanceof AttendanceError ? err.message : 'Izohni saqlab bo‘lmadi.');
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev);
        next.delete(workerId);
        return next;
      });
    }
  }, [companyId, canEdit, loadError, pendingIds, recordsByWorker, noteDrafts, selectedDate]);

  const handleSaveRate = useCallback(async (workerId: number) => {
    if (!companyId || !canEdit || loadError || rateSavingIds.has(workerId)) return;
    const raw = rateDrafts[workerId] ?? '';
    const parsed = parseDailyRateInput(raw);
    if (parsed === null) {
      setActionError('Kunlik summa 0 yoki musbat butun son bo‘lishi kerak.');
      const prev = ratesByWorker.get(workerId) || 0;
      setRateDrafts((drafts) => ({ ...drafts, [workerId]: prev > 0 ? String(prev) : '' }));
      return;
    }
    const existing = ratesByWorker.get(workerId) || 0;
    if (parsed === existing) return;

    setActionError('');
    setRateSavingIds((prev) => new Set(prev).add(workerId));
    try {
      const saved = await setAttendanceRate(companyId, workerId, parsed);
      setRatesByWorker((prev) => {
        const next = new Map(prev);
        next.set(saved.workerId, saved.dailyRate);
        return next;
      });
      setRateDrafts((prev) => ({
        ...prev,
        [saved.workerId]: saved.dailyRate > 0 ? String(saved.dailyRate) : ''
      }));
    } catch (err) {
      setActionError(err instanceof AttendanceError ? err.message : 'Kunlik summani saqlab bo‘lmadi.');
      setRateDrafts((prev) => ({ ...prev, [workerId]: existing > 0 ? String(existing) : '' }));
    } finally {
      setRateSavingIds((prev) => {
        const next = new Set(prev);
        next.delete(workerId);
        return next;
      });
    }
  }, [companyId, canEdit, loadError, rateSavingIds, rateDrafts, ratesByWorker]);

  const handleCheckAll = useCallback(async () => {
    if (!companyId || !canEdit || loadError || bulkBusy) return;
    const absentIds = displayWorkers
      .filter((w) => !isWorkerPresent(w.id))
      .map((w) => w.id);
    if (absentIds.length === 0) return;

    setActionError('');
    setBulkBusy(true);
    try {
      const res = await markBulkAttendance(companyId, {
        date: selectedDate,
        workerIds: absentIds,
        present: true,
        note: null
      });
      setDayConfirmed(res.confirmed);
      setRecordsByWorker((prev) => {
        const next = new Map(prev);
        for (const rec of res.records) next.set(rec.workerId, rec);
        return next;
      });
      setNoteDrafts((prev) => {
        const next = { ...prev };
        for (const id of absentIds) delete next[id];
        return next;
      });
      void loadPeriodSummary();
    } catch (err) {
      setActionError(err instanceof AttendanceError ? err.message : 'Barchasini belgilab bo‘lmadi.');
    } finally {
      setBulkBusy(false);
    }
  }, [companyId, canEdit, loadError, bulkBusy, displayWorkers, isWorkerPresent, selectedDate, loadPeriodSummary]);

  const handleSyncToOklad = useCallback(async () => {
    if (!canSyncOklad || syncOkladBusy || okladChanges.length === 0) return;

    const preview = okladChanges
      .slice(0, 6)
      .map((item) => `• ${item.name}: ${formatMoney(item.currentOklad)} → ${formatMoney(item.calculatedOklad)} so‘m (${item.workedDays} kun × ${formatMoney(item.dailyRate)})`)
      .join('\n');
    const more = okladChanges.length > 6 ? `\n...va yana ${okladChanges.length - 6} ta ishchi` : '';

    const confirmed = await confirmAction({
      title: 'Okladga yuborish',
      message: `“${currentPeriod?.name || 'Joriy davr'}” davri bo‘yicha ${okladChanges.length} ta ishchining Umumiy hisobotdagi Oklad qiymati yangilanadi:\n\n${preview}${more}`,
      confirmText: 'Okladga yuborish',
      cancelText: 'Bekor qilish'
    });
    if (!confirmed) return;

    setSyncOkladBusy(true);
    setActionError('');
    let updatedCount = 0;
    try {
      for (const item of okladChanges) {
        const ok = await updateWorker(item.workerId, { oklad: item.calculatedOklad }, { immediate: true });
        if (!ok) {
          setActionError(`${item.name} uchun Okladni yangilab bo‘lmadi.`);
          break;
        }
        updatedCount += 1;
      }
      if (updatedCount === okladChanges.length) {
        addNotification(
          'success',
          'Oklad yangilandi',
          `${updatedCount} ta ishchining Oklad summasi Umumiy hisobotga yuborildi.`
        );
      } else if (updatedCount > 0) {
        addNotification(
          'warning',
          'Qisman yangilandi',
          `${updatedCount}/${okladChanges.length} ta ishchi yangilandi.`
        );
      }
    } finally {
      setSyncOkladBusy(false);
    }
  }, [canSyncOklad, syncOkladBusy, okladChanges, confirmAction, currentPeriod?.name, updateWorker, addNotification]);

  const summaryRows = useMemo(() => {
    const byId = new Map((summary?.workers || []).map((row) => [row.workerId, row]));
    const totalDays = summary?.totalMarkedDays ?? summary?.markedDays.length ?? 0;
    return workers
      .filter((w) => w.status !== 'INACTIVE' || byId.has(w.id))
      .map((w) => {
        const row = byId.get(w.id);
        const absentCount = row?.absentCount || 0;
        const workedDays = Math.max(0, totalDays - absentCount);
        const dailyRate = getDailyRate(w.id);
        return {
          worker: w,
          absentCount,
          workedDays,
          dailyRate,
          monthOklad: workedDays * dailyRate,
          absentDates: row?.absentDates || []
        };
      })
      .sort((a, b) => {
        if (b.absentCount !== a.absentCount) return b.absentCount - a.absentCount;
        return a.worker.name.localeCompare(b.worker.name, 'uz');
      });
  }, [workers, summary, getDailyRate]);

  const totalAbsentPersonDays = useMemo(
    () => summaryRows.reduce((sum, r) => sum + r.absentCount, 0),
    [summaryRows]
  );

  const totalMonthOklad = useMemo(
    () => summaryRows.reduce((sum, r) => sum + r.monthOklad, 0),
    [summaryRows]
  );

  const jumpToDate = useCallback((isoDate: string) => {
    setSelectedDate(isoDate);
    setFilterMode('all');
    setTab('daily');
  }, []);

  return (
    <div className="wh-view">
      <header className="wh-header">
        <CalendarCheck size={22} aria-hidden="true" />
        <div>
          <h1>Davomat</h1>
          <div className="wh-subtitle">
            Standart holatda hamma belgilangan — kelmaganlarni olib tashlang; kunlik summa × ishlagan kun → Umumiy hisobot Oklad
          </div>
        </div>
      </header>

      <nav className="wh-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'daily'}
          className={`wh-tab ${tab === 'daily' ? 'active' : ''}`}
          onClick={() => setTab('daily')}
        >
          Kunlik davomat
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'summary'}
          className={`wh-tab ${tab === 'summary' ? 'active' : ''}`}
          onClick={() => setTab('summary')}
        >
          Oylik xulosa
        </button>
      </nav>

      <div className="wh-body">
        {tab === 'daily' ? (
          <>
            <section className="wh-card">
              <div className="att-topbar">
                <div className="att-date-controls">
                  <button
                    type="button"
                    className="wh-btn att-date-btn"
                    onClick={() => setSelectedDate((d) => shiftIsoDate(d, -1))}
                    title="Oldingi kun"
                    aria-label="Oldingi kun"
                  >
                    <ChevronLeft size={18} />
                  </button>
                  <input
                    type="date"
                    className="att-date-input"
                    aria-label="Davomat sanasi"
                    value={selectedDate}
                    onChange={(e) => {
                      if (e.target.value) setSelectedDate(e.target.value);
                    }}
                  />
                  <button
                    type="button"
                    className="wh-btn att-date-btn"
                    onClick={() => setSelectedDate((d) => shiftIsoDate(d, 1))}
                    title="Keyingi kun"
                    aria-label="Keyingi kun"
                  >
                    <ChevronRight size={18} />
                  </button>
                  <button
                    type="button"
                    className="wh-btn"
                    disabled={selectedDate === today}
                    onClick={() => setSelectedDate(today)}
                  >
                    Bugun
                  </button>
                  <span className="att-date-label">{formatLongDateUz(selectedDate)}</span>
                </div>

                <div className="att-stats">
                  <span className="att-stat-pill">Jami: {counts.total}</span>
                  <span className="att-stat-pill present">Keldi: {counts.present}</span>
                  <span className="att-stat-pill absent">Kelmadi: {counts.absent}</span>
                  <span className="att-stat-pill info">
                    Davr kunlari: {periodTotalDays}
                  </span>
                  {(loading || bulkBusy || confirmBusy || syncOkladBusy || pendingIds.size > 0 || rateSavingIds.size > 0) && (
                    <span className="att-sync-hint">
                      {loading ? 'Yuklanmoqda...' : 'Saqlanmoqda...'}
                    </span>
                  )}
                </div>
              </div>

              <div className="att-day-bar">
                <div>
                  Davr: <strong>{currentPeriod?.name || 'Joriy davr'}</strong> ({formatShortDateUz(periodStart)} — {formatShortDateUz(periodEnd)})
                  {totalCalculatedOklad > 0 && (
                    <>
                      {' '}• Jami hisoblangan Oklad: <strong>{formatMoney(totalCalculatedOklad)} so‘m</strong>
                    </>
                  )}
                </div>
                <div className="att-toolbar-actions">
                  {dayConfirmed ? (
                    <span className="att-badge present">
                      <Check size={13} />
                      Bu kun tasdiqlangan
                    </span>
                  ) : (
                    canEdit && (
                      <button
                        type="button"
                        className="wh-btn"
                        disabled={confirmBusy || loading || Boolean(loadError)}
                        onClick={() => void handleConfirmDay()}
                        title="Hamma kelgan bo‘lsa, shu kunni ishlangan kun sifatida saqlash"
                      >
                        <Check size={15} style={{ verticalAlign: '-2px', marginRight: 5 }} />
                        Kunni tasdiqlash
                      </button>
                    )
                  )}
                </div>
              </div>
            </section>

            <section className="wh-card">
              {loadError && (
                <div className="wh-alert wh-alert-error" role="alert">
                  {loadError}{' '}
                  <button
                    type="button"
                    className="wh-btn-link"
                    onClick={() => {
                      void loadDay(selectedDate);
                      void loadRates();
                      void loadPeriodSummary();
                    }}
                  >
                    Qayta urinish
                  </button>
                </div>
              )}
              {actionError && (
                <div className="wh-alert wh-alert-error" role="alert">{actionError}</div>
              )}

              <div className="att-toolbar">
                <div className="att-toolbar-left">
                  <div className="att-search-wrap">
                    <Search size={16} className="att-search-icon" aria-hidden="true" />
                    <input
                      type="text"
                      className="wh-input att-search-input"
                      placeholder="Ishchi qidirish (ism yoki ID)..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                  </div>
                  <div className="att-filter-group">
                    <button
                      type="button"
                      className={`att-filter-pill ${filterMode === 'all' ? 'active' : ''}`}
                      onClick={() => setFilterMode('all')}
                    >
                      Hammasi ({counts.total})
                    </button>
                    <button
                      type="button"
                      className={`att-filter-pill ${filterMode === 'present' ? 'active' : ''}`}
                      onClick={() => setFilterMode('present')}
                    >
                      Keldi ({counts.present})
                    </button>
                    <button
                      type="button"
                      className={`att-filter-pill absent ${filterMode === 'absent' ? 'active' : ''}`}
                      onClick={() => setFilterMode('absent')}
                    >
                      Kelmadi ({counts.absent})
                    </button>
                  </div>
                </div>

                <div className="att-toolbar-actions">
                  {canEdit && (
                    <button
                      type="button"
                      className="wh-btn"
                      disabled={bulkBusy || loading || Boolean(loadError) || counts.absent === 0}
                      onClick={() => void handleCheckAll()}
                      title="Ushbu sanadagi barcha kelmagan ishchilarni qayta belgilash"
                    >
                      <CheckCheck size={15} style={{ verticalAlign: '-2px', marginRight: 6 }} />
                      Hammasini belgilash
                    </button>
                  )}

                  {canEdit && canEditAvans && (
                    <button
                      type="button"
                      className="wh-btn wh-btn-primary"
                      disabled={!canSyncOklad || syncOkladBusy || okladChanges.length === 0}
                      onClick={() => void handleSyncToOklad()}
                      title={
                        !isValuationReady
                          ? 'Hisob-kitob yuklanishini kuting'
                          : currentPeriod?.isClosed
                            ? 'Yopilgan davrda Okladni o‘zgartirib bo‘lmaydi'
                            : okladChanges.length === 0
                              ? 'Barcha kunlik summasi kiritilgan ishchilar Umumiy hisobot bilan mos'
                              : `${okladChanges.length} ta ishchining Oklad summasini Umumiy hisobotga yuborish`
                      }
                    >
                      <Send size={14} style={{ verticalAlign: '-2px', marginRight: 6 }} />
                      Okladga yuborish{okladChanges.length > 0 ? ` (${okladChanges.length})` : ''}
                    </button>
                  )}
                </div>
              </div>

              {displayWorkers.length === 0 ? (
                <div className="wh-empty">Faol ishchilar topilmadi.</div>
              ) : filteredWorkers.length === 0 ? (
                <div className="wh-empty">Filtr bo‘yicha ishchi topilmadi.</div>
              ) : (
                <div className="att-table-wrap">
                  <table className="wh-table att-table">
                    <thead>
                      <tr>
                        <th className="att-col-check">Keldi</th>
                        <th className="att-col-id">ID</th>
                        <th>Ishchi</th>
                        <th className="att-col-status">Holat</th>
                        <th className="att-col-rate">Kunlik summa</th>
                        <th className="att-col-days">Ishlagan kun</th>
                        <th className="att-col-oklad">Oklad (davr)</th>
                        <th className="att-col-note">Sabab / izoh</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredWorkers.map((worker) => {
                        const present = isWorkerPresent(worker.id);
                        const isPending = pendingIds.has(worker.id);
                        const isRateSaving = rateSavingIds.has(worker.id);
                        const disabled = !canEdit || isPending || bulkBusy || syncOkladBusy || Boolean(loadError);

                        const dailyRate = getDailyRate(worker.id);
                        const workedDays = getWorkedDays(worker.id);
                        const calculatedOklad = workedDays * dailyRate;
                        const currentOklad = currentOkladByWorker.get(worker.id) ?? 0;
                        const isSynced = dailyRate > 0 && isValuationReady && calculatedOklad === currentOklad;

                        return (
                          <tr
                            key={worker.id}
                            className={`att-row ${present ? '' : 'absent'} ${isPending ? 'att-row-saving' : ''}`}
                            onClick={() => {
                              if (!disabled) void handleToggle(worker.id, !present);
                            }}
                          >
                            <td
                              className="att-col-check"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                className="att-checkbox"
                                checked={present}
                                disabled={disabled}
                                aria-label={`${worker.name} davomati`}
                                onChange={(e) => void handleToggle(worker.id, e.target.checked)}
                              />
                            </td>
                            <td className="att-col-id">#{worker.id}</td>
                            <td>
                              <span className="att-worker-name">{worker.name}</span>
                              {worker.status === 'INACTIVE' && (
                                <span className="att-worker-meta">(Nofaol)</span>
                              )}
                            </td>
                            <td className="att-col-status">
                              <span className={`att-badge ${present ? 'present' : 'absent'}`}>
                                {present ? 'Keldi' : 'Kelmadi'}
                              </span>
                            </td>
                            <td
                              className="att-col-rate"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="text"
                                inputMode="numeric"
                                className="wh-input att-rate-input"
                                aria-label={`${worker.name} kunlik summasi`}
                                placeholder="0 so‘m"
                                disabled={!canEdit || isRateSaving || syncOkladBusy || Boolean(loadError)}
                                value={rateDrafts[worker.id] ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setRateDrafts((prev) => ({ ...prev, [worker.id]: val }));
                                }}
                                onBlur={() => void handleSaveRate(worker.id)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.currentTarget.blur();
                                  }
                                }}
                              />
                            </td>
                            <td className="att-col-days">
                              {workedDays} kun
                            </td>
                            <td
                              className="att-col-oklad"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {dailyRate > 0 ? (
                                <div className="att-oklad-cell">
                                  <span className="att-oklad-val">{formatMoney(calculatedOklad)}</span>
                                  {isValuationReady && (
                                    <span className={`att-oklad-sync ${isSynced ? 'synced' : 'pending'}`}>
                                      {isSynced ? '✓ Umumiy’da' : `Umumiy: ${formatMoney(currentOklad)}`}
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <span className="wh-muted">—</span>
                              )}
                            </td>
                            <td
                              className="att-col-note"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {!present ? (
                                <input
                                  type="text"
                                  className="wh-input att-note-input"
                                  placeholder="Sabab (ixtiyoriy)..."
                                  maxLength={300}
                                  disabled={disabled}
                                  value={noteDrafts[worker.id] ?? ''}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setNoteDrafts((prev) => ({ ...prev, [worker.id]: val }));
                                  }}
                                  onBlur={() => void handleSaveNote(worker.id)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.currentTarget.blur();
                                    }
                                  }}
                                />
                              ) : (
                                <span className="wh-muted">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        ) : (
          <section className="wh-card">
            <div className="att-topbar" style={{ marginBottom: 14 }}>
              <div className="att-date-controls">
                <label className="wh-field">
                  <span>Oy</span>
                  <input
                    type="month"
                    className="att-date-input"
                    aria-label="Xulosa oyi"
                    value={selectedMonth}
                    onChange={(e) => {
                      if (e.target.value) setSelectedMonth(e.target.value);
                    }}
                  />
                </label>
              </div>
              <div className="att-stats">
                <span className="att-stat-pill">Jami ishchi: {summaryRows.length}</span>
                <span className="att-stat-pill info">
                  Tasdiqlangan kunlar: {summary?.totalMarkedDays ?? summary?.markedDays.length ?? 0}
                </span>
                <span className="att-stat-pill absent">
                  Jami kelmagan: {totalAbsentPersonDays} kun
                </span>
                {totalMonthOklad > 0 && (
                  <span className="att-stat-pill present">
                    Jami Oklad: {formatMoney(totalMonthOklad)} so‘m
                  </span>
                )}
                {summaryLoading && <span className="att-sync-hint">Yuklanmoqda...</span>}
              </div>
            </div>

            {summaryError && (
              <div className="wh-alert wh-alert-error" role="alert">
                {summaryError}{' '}
                <button
                  type="button"
                  className="wh-btn-link"
                  onClick={() => void loadSummary(selectedMonth)}
                >
                  Qayta urinish
                </button>
              </div>
            )}

            {summaryRows.length === 0 ? (
              <div className="wh-empty">Ishchilar topilmadi.</div>
            ) : (
              <div className="att-table-wrap">
                <table className="wh-table">
                  <thead>
                    <tr>
                      <th style={{ width: 64 }}>ID</th>
                      <th>Ishchi</th>
                      <th className="wh-num" style={{ width: 120 }}>Ishlagan kun</th>
                      <th className="wh-num" style={{ width: 120 }}>Kelmadi (kun)</th>
                      <th className="wh-num" style={{ width: 130 }}>Kunlik summa</th>
                      <th className="wh-num" style={{ width: 150 }}>Oklad (oy)</th>
                      <th>Kelmagan sanalar</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summaryRows.map(({ worker, workedDays, absentCount, dailyRate, monthOklad, absentDates }) => (
                      <tr key={worker.id}>
                        <td className="wh-muted">#{worker.id}</td>
                        <td>
                          <span className="att-worker-name">{worker.name}</span>
                          {worker.status === 'INACTIVE' && (
                            <span className="att-worker-meta">(Nofaol)</span>
                          )}
                        </td>
                        <td className="wh-num">{workedDays} kun</td>
                        <td className="wh-num">
                          {absentCount > 0 ? (
                            <span className="att-badge absent">{absentCount} kun</span>
                          ) : (
                            <span className="wh-muted">0</span>
                          )}
                        </td>
                        <td className="wh-num">
                          {dailyRate > 0 ? formatMoney(dailyRate) : <span className="wh-muted">—</span>}
                        </td>
                        <td className="wh-num">
                          {dailyRate > 0 ? <strong>{formatMoney(monthOklad)}</strong> : <span className="wh-muted">—</span>}
                        </td>
                        <td>
                          {absentDates.length > 0 ? (
                            absentDates.map((d) => (
                              <button
                                key={d}
                                type="button"
                                className="att-date-chip"
                                title={`${d} sanasini ochish`}
                                onClick={() => jumpToDate(d)}
                              >
                                {formatShortDateUz(d)}
                              </button>
                            ))
                          ) : (
                            <span className="wh-muted">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
};
