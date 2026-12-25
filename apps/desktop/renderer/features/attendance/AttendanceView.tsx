import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarCheck,
  CalendarDays,
  Check,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  ListChecks,
  Search,
  Send,
  Users,
  UserX,
  Wallet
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
  formatMonthLongUz,
  formatShortDateUz,
  getAttendanceDay,
  getAttendanceRangeSummary,
  getAttendanceRates,
  getAttendanceSummary,
  getMonthDays,
  markAttendance,
  markBulkAttendance,
  parseDailyRateInput,
  setAttendanceRate,
  shiftIsoDate,
  shiftIsoMonth,
  todayIso
} from './attendanceApi';
import './attendance.css';

type TabKey = 'calendar' | 'daily';
type FilterMode = 'all' | 'present' | 'absent';

function getInitials(name: string): string {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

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

  const today = todayIso();
  const [tab, setTab] = useState<TabKey>('calendar');
  const [selectedMonth, setSelectedMonth] = useState<string>(() => currentMonthIso());
  const [selectedDate, setSelectedDate] = useState<string>(() => todayIso());

  // Monthly calendar summary state
  const [monthSummary, setMonthSummary] = useState<AttendanceSummaryResponse | null>(null);
  const [monthLoading, setMonthLoading] = useState(false);
  const [monthError, setMonthError] = useState('');
  const [pendingCellKeys, setPendingCellKeys] = useState<Set<string>>(new Set());

  // Single-day view state
  const [dayConfirmed, setDayConfirmed] = useState(false);
  const [recordsByWorker, setRecordsByWorker] = useState<Map<number, AttendanceRecord>>(new Map());
  const [dayLoading, setDayLoading] = useState(false);
  const [dayError, setDayError] = useState('');
  const [pendingIds, setPendingIds] = useState<Set<number>>(new Set());
  const [noteDrafts, setNoteDrafts] = useState<Record<number, string>>({});

  // Shared daily rates & period Oklad state
  const [ratesByWorker, setRatesByWorker] = useState<Map<number, number>>(new Map());
  const [rateDrafts, setRateDrafts] = useState<Record<number, string>>({});
  const [rateSavingIds, setRateSavingIds] = useState<Set<number>>(new Set());
  const [periodSummary, setPeriodSummary] = useState<AttendanceSummaryResponse | null>(null);

  const [actionError, setActionError] = useState('');
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [syncOkladBusy, setSyncOkladBusy] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');

  const dayReqIdRef = useRef(0);
  const monthReqIdRef = useRef(0);
  const periodReqIdRef = useRef(0);

  // Period range used to count worked days for Oklad synchronization
  const periodStart = currentPeriod?.startDate || `${selectedMonth}-01`;
  const rawPeriodEnd = currentPeriod?.isClosed && currentPeriod?.endDate
    ? currentPeriod.endDate
    : (selectedDate > today ? selectedDate : today);
  const periodEnd = rawPeriodEnd >= periodStart ? rawPeriodEnd : periodStart;
  const periodMonth = periodStart.slice(0, 7);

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

  const activeError = tab === 'calendar' ? monthError : dayError;
  const canSyncOklad = canEdit
    && canEditAvans
    && Boolean(currentPeriod && !currentPeriod.isClosed)
    && isValuationReady
    && !activeError;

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
      // Keep previous summary quietly; main loader surfaces errors.
    }
  }, [companyId, periodStart, periodEnd]);

  const loadMonth = useCallback(async (month: string) => {
    if (!companyId) return;
    const reqId = ++monthReqIdRef.current;
    setMonthLoading(true);
    setMonthError('');
    setActionError('');
    try {
      const res = await getAttendanceSummary(companyId, month);
      if (reqId !== monthReqIdRef.current) return;
      setMonthSummary(res);
    } catch (err) {
      if (reqId !== monthReqIdRef.current) return;
      setMonthError(err instanceof AttendanceError ? err.message : 'Kalendar ma’lumotlari yuklanmadi.');
    } finally {
      if (reqId === monthReqIdRef.current) setMonthLoading(false);
    }
  }, [companyId]);

  const loadDay = useCallback(async (date: string) => {
    if (!companyId) return;
    const reqId = ++dayReqIdRef.current;
    setDayLoading(true);
    setDayError('');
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
      setDayError(err instanceof AttendanceError ? err.message : 'Davomat ma’lumotlari yuklanmadi.');
    } finally {
      if (reqId === dayReqIdRef.current) setDayLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    void loadRates();
  }, [loadRates]);

  useEffect(() => {
    void loadMonth(selectedMonth);
  }, [loadMonth, selectedMonth]);

  useEffect(() => {
    void loadPeriodSummary();
  }, [loadPeriodSummary]);

  useEffect(() => {
    if (tab === 'daily') {
      void loadDay(selectedDate);
    }
  }, [tab, selectedDate, loadDay]);

  const monthDays = useMemo(() => getMonthDays(selectedMonth), [selectedMonth]);

  const markedDaysSet = useMemo(
    () => new Set(monthSummary?.markedDays || []),
    [monthSummary]
  );

  const monthAbsentSetsByWorker = useMemo(() => {
    const map = new Map<number, Set<string>>();
    for (const row of monthSummary?.workers || []) {
      map.set(row.workerId, new Set(row.absentDates || []));
    }
    return map;
  }, [monthSummary]);

  // Workers always sorted by worker number (ID) ascending
  const monthWorkers = useMemo(() => {
    const activeIdsInMonth = new Set((monthSummary?.workers || []).map((r) => r.workerId));
    return [...workers]
      .filter((w) => w.status !== 'INACTIVE' || activeIdsInMonth.has(w.id))
      .sort((a, b) => Number(a.id) - Number(b.id));
  }, [workers, monthSummary]);

  const filteredMonthWorkers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return monthWorkers;
    return monthWorkers.filter((w) =>
      w.name.toLowerCase().includes(q) || String(w.id).includes(q)
    );
  }, [monthWorkers, searchQuery]);

  const dailyWorkers = useMemo(() => {
    return [...workers]
      .filter((w) => w.status !== 'INACTIVE' || recordsByWorker.has(w.id))
      .sort((a, b) => Number(a.id) - Number(b.id));
  }, [workers, recordsByWorker]);

  const isWorkerPresentOnSelectedDay = useCallback((workerId: number): boolean => {
    const rec = recordsByWorker.get(workerId);
    return rec ? rec.present : true;
  }, [recordsByWorker]);

  const dailyCounts = useMemo(() => {
    let absent = 0;
    for (const w of dailyWorkers) {
      if (!isWorkerPresentOnSelectedDay(w.id)) absent += 1;
    }
    return {
      total: dailyWorkers.length,
      present: dailyWorkers.length - absent,
      absent
    };
  }, [dailyWorkers, isWorkerPresentOnSelectedDay]);

  const filteredDailyWorkers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return dailyWorkers.filter((w) => {
      const present = isWorkerPresentOnSelectedDay(w.id);
      if (filterMode === 'present' && !present) return false;
      if (filterMode === 'absent' && present) return false;
      if (q) {
        return w.name.toLowerCase().includes(q) || String(w.id).includes(q);
      }
      return true;
    });
  }, [dailyWorkers, filterMode, searchQuery, isWorkerPresentOnSelectedDay]);

  // Period worked days & Oklad calculation
  const periodTotalDays = periodSummary?.totalMarkedDays ?? periodSummary?.markedDays.length ?? 0;

  const periodAbsentMap = useMemo(() => {
    const map = new Map<number, number>();
    for (const row of periodSummary?.workers || []) {
      map.set(row.workerId, row.absentCount);
    }
    return map;
  }, [periodSummary]);

  const getPeriodWorkedDays = useCallback((workerId: number): number => {
    return Math.max(0, periodTotalDays - (periodAbsentMap.get(workerId) || 0));
  }, [periodTotalDays, periodAbsentMap]);

  const getDailyRate = useCallback((workerId: number): number => {
    return ratesByWorker.get(workerId) || 0;
  }, [ratesByWorker]);

  const monthTotalDays = monthSummary?.totalMarkedDays ?? monthSummary?.markedDays.length ?? 0;
  const totalMonthAbsents = useMemo(
    () => monthWorkers.reduce((sum, w) => sum + (monthAbsentSetsByWorker.get(w.id)?.size || 0), 0),
    [monthWorkers, monthAbsentSetsByWorker]
  );

  const totalMonthOklad = useMemo(() => {
    let sum = 0;
    for (const w of monthWorkers) {
      const rate = getDailyRate(w.id);
      if (rate <= 0) continue;
      const absentCount = monthAbsentSetsByWorker.get(w.id)?.size || 0;
      sum += Math.max(0, monthTotalDays - absentCount) * rate;
    }
    return sum;
  }, [monthWorkers, getDailyRate, monthAbsentSetsByWorker, monthTotalDays]);

  const okladChanges = useMemo(() => {
    const changes: Array<{
      workerId: number;
      name: string;
      dailyRate: number;
      workedDays: number;
      calculatedOklad: number;
      currentOklad: number;
    }> = [];
    const seen = new Set<number>();
    const pool = [...monthWorkers, ...dailyWorkers]
      .filter((w) => {
        if (seen.has(w.id)) return false;
        seen.add(w.id);
        return true;
      })
      .sort((a, b) => Number(a.id) - Number(b.id));

    for (const w of pool) {
      const dailyRate = getDailyRate(w.id);
      if (dailyRate <= 0) continue;
      const workedDays = getPeriodWorkedDays(w.id);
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
  }, [monthWorkers, dailyWorkers, getDailyRate, getPeriodWorkedDays, currentOkladByWorker]);

  // Toggle a single (worker, date) cell directly from the calendar matrix
  const handleCalendarToggle = useCallback(async (workerId: number, isoDate: string, nextPresent: boolean) => {
    if (!companyId || !canEdit || monthError) return;
    const cellKey = `${workerId}:${isoDate}`;
    if (pendingCellKeys.has(cellKey)) return;

    const prevSummary = monthSummary;
    setActionError('');
    setPendingCellKeys((prev) => new Set(prev).add(cellKey));

    // Optimistic update on monthSummary
    setMonthSummary((prev) => {
      if (!prev) return prev;
      const markedSet = new Set(prev.markedDays);
      markedSet.add(isoDate);
      const markedDays = [...markedSet].sort();
      const totalMarkedDays = markedDays.length;

      const workersCopy = prev.workers.map((r) => ({ ...r, absentDates: [...r.absentDates] }));
      let entry = workersCopy.find((r) => r.workerId === workerId);
      if (!entry) {
        entry = { workerId, absentCount: 0, presentMarkedCount: 0, workedDays: totalMarkedDays, absentDates: [] };
        workersCopy.push(entry);
      }
      const absentSet = new Set(entry.absentDates);
      if (nextPresent) {
        absentSet.delete(isoDate);
      } else {
        absentSet.add(isoDate);
      }
      entry.absentDates = [...absentSet].sort();
      entry.absentCount = entry.absentDates.length;

      const recomputed = workersCopy.map((r) => ({
        ...r,
        workedDays: Math.max(0, totalMarkedDays - r.absentCount)
      }));

      return { ...prev, markedDays, totalMarkedDays, workers: recomputed };
    });

    try {
      await markAttendance(companyId, {
        date: isoDate,
        workerId,
        present: nextPresent,
        note: null
      });
      void loadPeriodSummary();
    } catch (err) {
      setMonthSummary(prevSummary);
      setActionError(err instanceof AttendanceError ? err.message : 'Davomatni saqlab bo‘lmadi.');
    } finally {
      setPendingCellKeys((prev) => {
        const next = new Set(prev);
        next.delete(cellKey);
        return next;
      });
    }
  }, [companyId, canEdit, monthError, pendingCellKeys, monthSummary, loadPeriodSummary]);

  const handleConfirmDay = useCallback(async (dateToConfirm: string) => {
    if (!companyId || !canEdit || activeError || confirmBusy) return;
    setActionError('');
    setConfirmBusy(true);
    try {
      await confirmAttendanceDay(companyId, dateToConfirm);
      if (dateToConfirm === selectedDate) setDayConfirmed(true);
      await Promise.all([loadMonth(selectedMonth), loadPeriodSummary()]);
    } catch (err) {
      setActionError(err instanceof AttendanceError ? err.message : 'Kunni tasdiqlab bo‘lmadi.');
    } finally {
      setConfirmBusy(false);
    }
  }, [companyId, canEdit, activeError, confirmBusy, selectedDate, loadMonth, selectedMonth, loadPeriodSummary]);

  const handleDayToggle = useCallback(async (workerId: number, nextPresent: boolean) => {
    if (!companyId || !canEdit || dayError || pendingIds.has(workerId)) return;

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
      void loadMonth(selectedMonth);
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
  }, [companyId, canEdit, dayError, pendingIds, recordsByWorker, dayConfirmed, noteDrafts, selectedDate, loadPeriodSummary, loadMonth, selectedMonth]);

  const handleSaveNote = useCallback(async (workerId: number) => {
    if (!companyId || !canEdit || dayError || pendingIds.has(workerId)) return;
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
  }, [companyId, canEdit, dayError, pendingIds, recordsByWorker, noteDrafts, selectedDate]);

  const handleSaveRate = useCallback(async (workerId: number) => {
    if (!companyId || !canEdit || activeError || rateSavingIds.has(workerId)) return;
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
  }, [companyId, canEdit, activeError, rateSavingIds, rateDrafts, ratesByWorker]);

  const handleCheckAll = useCallback(async () => {
    if (!companyId || !canEdit || dayError || bulkBusy) return;
    const absentIds = dailyWorkers
      .filter((w) => !isWorkerPresentOnSelectedDay(w.id))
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
      void loadMonth(selectedMonth);
    } catch (err) {
      setActionError(err instanceof AttendanceError ? err.message : 'Barchasini belgilab bo‘lmadi.');
    } finally {
      setBulkBusy(false);
    }
  }, [companyId, canEdit, dayError, bulkBusy, dailyWorkers, isWorkerPresentOnSelectedDay, selectedDate, loadPeriodSummary, loadMonth, selectedMonth]);

  const handleSyncToOklad = useCallback(async () => {
    if (!canSyncOklad || syncOkladBusy || okladChanges.length === 0) return;

    const preview = okladChanges
      .slice(0, 6)
      .map((item) => `• #${item.workerId} ${item.name}: ${formatMoney(item.currentOklad)} → ${formatMoney(item.calculatedOklad)} so‘m (${item.workedDays} kun × ${formatMoney(item.dailyRate)})`)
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

  const openDayInList = useCallback((isoDate: string) => {
    setSelectedDate(isoDate);
    setSelectedMonth(isoDate.slice(0, 7));
    setFilterMode('all');
    setTab('daily');
  }, []);

  const isBusy = monthLoading || dayLoading || bulkBusy || confirmBusy || syncOkladBusy
    || pendingIds.size > 0 || pendingCellKeys.size > 0 || rateSavingIds.size > 0;

  return (
    <div className="att-view">
      {/* Header Banner */}
      <header className="att-header">
        <div className="att-header-left">
          <div className="att-brand-badge" aria-hidden="true">
            <CalendarCheck size={23} strokeWidth={2.2} />
          </div>
          <div>
            <h1>Davomat</h1>
            <div className="att-subtitle">
              Oylik kalendar (tabel) • ishchilar raqami bo‘yicha tartiblangan
            </div>
          </div>
        </div>

        <nav className="att-segmented" role="tablist" aria-label="Davomat ko‘rinishi">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'calendar'}
            className={`att-seg-btn ${tab === 'calendar' ? 'active' : ''}`}
            onClick={() => setTab('calendar')}
          >
            <CalendarDays size={15} />
            Kalendar (tabel)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'daily'}
            className={`att-seg-btn ${tab === 'daily' ? 'active' : ''}`}
            onClick={() => setTab('daily')}
          >
            <ListChecks size={15} />
            Kunlik ro‘yxat
          </button>
        </nav>
      </header>

      <div className="att-body">
        {tab === 'calendar' ? (
          <>
            {/* KPI Summary Cards */}
            <div className="att-kpi-grid">
              <div className="att-kpi-card">
                <div className="att-kpi-icon slate" aria-hidden="true">
                  <Users size={19} />
                </div>
                <div className="att-kpi-content">
                  <div className="att-kpi-label">Ishchilar</div>
                  <div className="att-kpi-value">{monthWorkers.length}</div>
                  <div className="att-kpi-sub">faol ro‘yxat</div>
                </div>
              </div>

              <div className="att-kpi-card">
                <div className="att-kpi-icon blue" aria-hidden="true">
                  <CalendarDays size={19} />
                </div>
                <div className="att-kpi-content">
                  <div className="att-kpi-label">Tasdiqlangan</div>
                  <div className="att-kpi-value">
                    {monthTotalDays} / {monthDays.length}
                  </div>
                  <div className="att-kpi-sub">Tasdiqlangan kun: {monthTotalDays}</div>
                </div>
              </div>

              <div className="att-kpi-card">
                <div className="att-kpi-icon red" aria-hidden="true">
                  <UserX size={19} />
                </div>
                <div className="att-kpi-content">
                  <div className="att-kpi-label">Kelmadi (oy)</div>
                  <div className={`att-kpi-value ${totalMonthAbsents > 0 ? 'red' : ''}`}>
                    {totalMonthAbsents}
                  </div>
                  <div className="att-kpi-sub">kishi-kun</div>
                </div>
              </div>

              <div className="att-kpi-card">
                <div className="att-kpi-icon emerald" aria-hidden="true">
                  <Wallet size={19} />
                </div>
                <div className="att-kpi-content">
                  <div className="att-kpi-label">Oklad (oy)</div>
                  <div className="att-kpi-value emerald">
                    {formatMoney(totalMonthOklad)}
                  </div>
                  <div className="att-kpi-sub">so‘m • hisoblangan</div>
                </div>
              </div>
            </div>

            {/* Calendar Panel */}
            <section className="att-panel">
              <div className="att-panel-toolbar">
                <div className="att-date-controls">
                  <div className="att-stepper">
                    <button
                      type="button"
                      className="att-stepper-btn"
                      onClick={() => setSelectedMonth((m) => shiftIsoMonth(m, -1))}
                      title="Oldingi oy"
                      aria-label="Oldingi oy"
                    >
                      <ChevronLeft size={16} />
                    </button>
                    <input
                      type="month"
                      className="att-stepper-input"
                      aria-label="Davomat oyi"
                      value={selectedMonth}
                      onChange={(e) => {
                        if (e.target.value) setSelectedMonth(e.target.value);
                      }}
                    />
                    <button
                      type="button"
                      className="att-stepper-btn"
                      onClick={() => setSelectedMonth((m) => shiftIsoMonth(m, 1))}
                      title="Keyingi oy"
                      aria-label="Keyingi oy"
                    >
                      <ChevronRight size={16} />
                    </button>
                  </div>

                  <button
                    type="button"
                    className="att-btn"
                    disabled={selectedMonth === currentMonthIso()}
                    onClick={() => setSelectedMonth(currentMonthIso())}
                  >
                    Shu oy
                  </button>

                  <span className="att-month-label">{formatMonthLongUz(selectedMonth)}</span>
                  {isBusy && (
                    <span className="att-sync-pill">
                      {monthLoading ? 'Yuklanmoqda...' : 'Saqlanmoqda...'}
                    </span>
                  )}
                </div>

                <div className="att-toolbar-actions">
                  <div className="att-search-wrap">
                    <Search size={15} className="att-search-icon" aria-hidden="true" />
                    <input
                      type="text"
                      className="att-search-input"
                      placeholder="Ism yoki raqam..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                  </div>

                  {today.startsWith(selectedMonth) && (
                    markedDaysSet.has(today) ? (
                      <span className="att-badge present">
                        <Check size={13} />
                        Bugun tasdiqlangan
                      </span>
                    ) : (
                      canEdit && (
                        <button
                          type="button"
                          className="att-btn att-btn-soft"
                          disabled={confirmBusy || monthLoading || Boolean(monthError)}
                          onClick={() => void handleConfirmDay(today)}
                          title="Bugun hamma kelgan bo‘lsa, kunni tasdiqlash"
                        >
                          <Check size={15} />
                          Bugunni tasdiqlash
                        </button>
                      )
                    )
                  )}

                  {canEdit && canEditAvans && (
                    <button
                      type="button"
                      className="att-btn att-btn-primary"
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
                      <Send size={14} />
                      Okladga yuborish{okladChanges.length > 0 ? ` (${okladChanges.length})` : ''}
                    </button>
                  )}
                </div>
              </div>

              <div className="att-panel-subbar">
                <div className="att-cal-legend">
                  <span className="att-cal-legend-item">
                    <span className="att-cal-swatch present">✓</span> Keldi (tasdiqlangan)
                  </span>
                  <span className="att-cal-legend-item">
                    <span className="att-cal-swatch unconfirmed" /> Standart (tasdiqlanmagan)
                  </span>
                  <span className="att-cal-legend-item">
                    <span className="att-cal-swatch absent">×</span> Kelmadi
                  </span>
                </div>
                {selectedMonth !== periodMonth && currentPeriod ? (
                  <span style={{ color: '#b45309', fontWeight: 600 }}>
                    Oklad hisobi: “{currentPeriod.name}” davri ({formatShortDateUz(periodStart)} — {formatShortDateUz(periodEnd)})
                  </span>
                ) : (
                  <span className="att-muted">
                    Kun raqamini bossangiz: tasdiqlash / kunlik ro‘yxatda ochish
                  </span>
                )}
              </div>

              {monthError && (
                <div className="att-alert" role="alert">
                  {monthError}{' '}
                  <button
                    type="button"
                    className="att-btn-link"
                    onClick={() => {
                      void loadMonth(selectedMonth);
                      void loadRates();
                      void loadPeriodSummary();
                    }}
                  >
                    Qayta urinish
                  </button>
                </div>
              )}
              {actionError && (
                <div className="att-alert" role="alert">{actionError}</div>
              )}

              {monthWorkers.length === 0 ? (
                <div className="att-empty">Faol ishchilar topilmadi.</div>
              ) : filteredMonthWorkers.length === 0 ? (
                <div className="att-empty">Qidiruv bo‘yicha ishchi topilmadi.</div>
              ) : (
                <div className="att-cal-scroll">
                  <table className="att-cal-table">
                    <thead>
                      <tr>
                        <th className="att-cal-sticky-id">№</th>
                        <th className="att-cal-sticky-name">Ishchi</th>
                        {monthDays.map((day) => {
                          const isConfirmed = markedDaysSet.has(day.isoDate);
                          const isToday = day.isoDate === today;
                          return (
                            <th
                              key={day.isoDate}
                              className={`att-cal-day-th ${day.isSunday ? 'weekend' : ''} ${isToday ? 'today' : ''} ${isConfirmed ? 'confirmed' : ''}`}
                            >
                              <button
                                type="button"
                                className="att-cal-day-btn"
                                disabled={!canEdit && !isConfirmed}
                                title={
                                  isConfirmed
                                    ? `${formatLongDateUz(day.isoDate)} — tasdiqlangan (kunlik ro‘yxatda ochish)`
                                    : `${formatLongDateUz(day.isoDate)} — barchani tasdiqlash uchun bosing`
                                }
                                onClick={() => {
                                  if (isConfirmed) {
                                    openDayInList(day.isoDate);
                                  } else {
                                    void handleConfirmDay(day.isoDate);
                                  }
                                }}
                              >
                                <span className="att-cal-day-num">{day.day}</span>
                                <span className="att-cal-day-wd">{day.weekdayShort}</span>
                                {isConfirmed && <span className="att-cal-day-dot" aria-hidden="true" />}
                              </button>
                            </th>
                          );
                        })}
                        <th className="att-cal-rate-col">Kunlik summa</th>
                        <th className="att-cal-sum-col">Ishlagan</th>
                        <th className="att-cal-sum-col">Kelmadi</th>
                        <th className="att-cal-sum-col">Oklad (davr)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredMonthWorkers.map((worker) => {
                        const absentSet = monthAbsentSetsByWorker.get(worker.id);
                        const absentInMonth = absentSet?.size || 0;
                        const workedInMonth = Math.max(0, monthTotalDays - absentInMonth);

                        const dailyRate = getDailyRate(worker.id);
                        const periodWorked = getPeriodWorkedDays(worker.id);
                        const calculatedOklad = periodWorked * dailyRate;
                        const currentOklad = currentOkladByWorker.get(worker.id) ?? 0;
                        const isSynced = dailyRate > 0 && isValuationReady && calculatedOklad === currentOklad;
                        const isRateSaving = rateSavingIds.has(worker.id);

                        return (
                          <tr key={worker.id} className="att-cal-row">
                            <td className="att-cal-sticky-id">
                              <span className="att-id-pill">{worker.id}</span>
                            </td>
                            <td className="att-cal-sticky-name" title={worker.name}>
                              <div className="att-worker-cell">
                                <span className="att-avatar" aria-hidden="true">
                                  {getInitials(worker.name)}
                                </span>
                                <span className="att-worker-name">{worker.name}</span>
                                {worker.status === 'INACTIVE' && (
                                  <span className="att-worker-meta">(Nofaol)</span>
                                )}
                              </div>
                            </td>
                            {monthDays.map((day) => {
                              const isConfirmed = markedDaysSet.has(day.isoDate);
                              const isAbsent = absentSet?.has(day.isoDate) ?? false;
                              const isPresent = !isAbsent;
                              const isToday = day.isoDate === today;
                              const cellKey = `${worker.id}:${day.isoDate}`;
                              const isSaving = pendingCellKeys.has(cellKey);
                              const disabled = !canEdit || isSaving || syncOkladBusy || Boolean(monthError);

                              return (
                                <td
                                  key={day.isoDate}
                                  className={`att-cal-cell ${day.isSunday ? 'weekend' : ''} ${isToday ? 'today' : ''} ${isAbsent ? 'absent' : ''} ${isSaving ? 'saving' : ''}`}
                                  title={`${worker.id}. ${worker.name} — ${formatShortDateUz(day.isoDate)}: ${isAbsent ? 'Kelmadi' : isConfirmed ? 'Keldi' : 'Standart (tasdiqlanmagan)'}`}
                                  onClick={() => {
                                    if (!disabled) void handleCalendarToggle(worker.id, day.isoDate, !isPresent);
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    className={`att-cal-check ${isAbsent ? 'absent' : isConfirmed ? '' : 'unconfirmed'}`}
                                    checked={isPresent}
                                    disabled={disabled}
                                    aria-label={`${worker.name} ${day.isoDate}`}
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={(e) => void handleCalendarToggle(worker.id, day.isoDate, e.target.checked)}
                                  />
                                </td>
                              );
                            })}
                            <td className="att-cal-rate-col">
                              <input
                                type="text"
                                inputMode="numeric"
                                className="att-rate-input"
                                aria-label={`${worker.name} kunlik summasi`}
                                placeholder="0 so‘m"
                                disabled={!canEdit || isRateSaving || syncOkladBusy || Boolean(monthError)}
                                value={rateDrafts[worker.id] ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setRateDrafts((prev) => ({ ...prev, [worker.id]: val }));
                                }}
                                onBlur={() => void handleSaveRate(worker.id)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') e.currentTarget.blur();
                                }}
                              />
                            </td>
                            <td className="att-cal-sum-col">
                              <span className="att-days-pill">{workedInMonth}</span>
                            </td>
                            <td className="att-cal-sum-col">
                              {absentInMonth > 0 ? (
                                <span className="att-badge absent">{absentInMonth}</span>
                              ) : (
                                <span className="att-muted">0</span>
                              )}
                            </td>
                            <td className="att-cal-sum-col">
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
                                <span className="att-muted">—</span>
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
          <section className="att-panel">
            <div className="att-panel-toolbar">
              <div className="att-date-controls">
                <div className="att-stepper">
                  <button
                    type="button"
                    className="att-stepper-btn"
                    onClick={() => setSelectedDate((d) => shiftIsoDate(d, -1))}
                    title="Oldingi kun"
                    aria-label="Oldingi kun"
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <input
                    type="date"
                    className="att-stepper-input"
                    aria-label="Davomat sanasi"
                    value={selectedDate}
                    onChange={(e) => {
                      if (e.target.value) setSelectedDate(e.target.value);
                    }}
                  />
                  <button
                    type="button"
                    className="att-stepper-btn"
                    onClick={() => setSelectedDate((d) => shiftIsoDate(d, 1))}
                    title="Keyingi kun"
                    aria-label="Keyingi kun"
                  >
                    <ChevronRight size={16} />
                  </button>
                </div>

                <button
                  type="button"
                  className="att-btn"
                  disabled={selectedDate === today}
                  onClick={() => setSelectedDate(today)}
                >
                  Bugun
                </button>
                <span className="att-month-label">{formatLongDateUz(selectedDate)}</span>
                {isBusy && (
                  <span className="att-sync-pill">
                    {dayLoading ? 'Yuklanmoqda...' : 'Saqlanmoqda...'}
                  </span>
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
                      className="att-btn att-btn-soft"
                      disabled={confirmBusy || dayLoading || Boolean(dayError)}
                      onClick={() => void handleConfirmDay(selectedDate)}
                      title="Hamma kelgan bo‘lsa, shu kunni ishlangan kun sifatida saqlash"
                    >
                      <Check size={15} />
                      Kunni tasdiqlash
                    </button>
                  )
                )}
              </div>
            </div>

            <div className="att-panel-subbar">
              <div className="att-toolbar-actions" style={{ flex: 1 }}>
                <div className="att-search-wrap">
                  <Search size={15} className="att-search-icon" aria-hidden="true" />
                  <input
                    type="text"
                    className="att-search-input"
                    placeholder="Ism yoki raqam..."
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
                    Hammasi ({dailyCounts.total})
                  </button>
                  <button
                    type="button"
                    className={`att-filter-pill ${filterMode === 'present' ? 'active' : ''}`}
                    onClick={() => setFilterMode('present')}
                  >
                    Keldi ({dailyCounts.present})
                  </button>
                  <button
                    type="button"
                    className={`att-filter-pill absent ${filterMode === 'absent' ? 'active' : ''}`}
                    onClick={() => setFilterMode('absent')}
                  >
                    Kelmadi ({dailyCounts.absent})
                  </button>
                </div>
              </div>

              <div className="att-toolbar-actions">
                {canEdit && (
                  <button
                    type="button"
                    className="att-btn"
                    disabled={bulkBusy || dayLoading || Boolean(dayError) || dailyCounts.absent === 0}
                    onClick={() => void handleCheckAll()}
                    title="Ushbu sanadagi barcha kelmagan ishchilarni qayta belgilash"
                  >
                    <CheckCheck size={15} />
                    Hammasini belgilash
                  </button>
                )}

                {canEdit && canEditAvans && (
                  <button
                    type="button"
                    className="att-btn att-btn-primary"
                    disabled={!canSyncOklad || syncOkladBusy || okladChanges.length === 0}
                    onClick={() => void handleSyncToOklad()}
                  >
                    <Send size={14} />
                    Okladga yuborish{okladChanges.length > 0 ? ` (${okladChanges.length})` : ''}
                  </button>
                )}
              </div>
            </div>

            {dayError && (
              <div className="att-alert" role="alert">
                {dayError}{' '}
                <button
                  type="button"
                  className="att-btn-link"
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
              <div className="att-alert" role="alert">{actionError}</div>
            )}

            {dailyWorkers.length === 0 ? (
              <div className="att-empty">Faol ishchilar topilmadi.</div>
            ) : filteredDailyWorkers.length === 0 ? (
              <div className="att-empty">Filtr bo‘yicha ishchi topilmadi.</div>
            ) : (
              <div className="att-table-wrap">
                <table className="att-table">
                  <thead>
                    <tr>
                      <th className="att-col-check">Keldi</th>
                      <th className="att-col-id">№</th>
                      <th>Ishchi</th>
                      <th className="att-col-status">Holat</th>
                      <th className="att-col-rate">Kunlik summa</th>
                      <th className="att-col-days">Ishlagan kun</th>
                      <th className="att-col-oklad">Oklad (davr)</th>
                      <th className="att-col-note">Sabab / izoh</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredDailyWorkers.map((worker) => {
                      const present = isWorkerPresentOnSelectedDay(worker.id);
                      const isPending = pendingIds.has(worker.id);
                      const isRateSaving = rateSavingIds.has(worker.id);
                      const disabled = !canEdit || isPending || bulkBusy || syncOkladBusy || Boolean(dayError);

                      const dailyRate = getDailyRate(worker.id);
                      const workedDays = getPeriodWorkedDays(worker.id);
                      const calculatedOklad = workedDays * dailyRate;
                      const currentOklad = currentOkladByWorker.get(worker.id) ?? 0;
                      const isSynced = dailyRate > 0 && isValuationReady && calculatedOklad === currentOklad;

                      return (
                        <tr
                          key={worker.id}
                          className={`att-row ${present ? '' : 'absent'} ${isPending ? 'att-row-saving' : ''}`}
                          onClick={() => {
                            if (!disabled) void handleDayToggle(worker.id, !present);
                          }}
                        >
                          <td className="att-col-check" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              className="att-checkbox"
                              checked={present}
                              disabled={disabled}
                              aria-label={`${worker.name} davomati`}
                              onChange={(e) => void handleDayToggle(worker.id, e.target.checked)}
                            />
                          </td>
                          <td className="att-col-id">
                            <span className="att-id-pill">{worker.id}</span>
                          </td>
                          <td>
                            <div className="att-worker-cell">
                              <span className="att-avatar" aria-hidden="true">
                                {getInitials(worker.name)}
                              </span>
                              <span className="att-worker-name">{worker.name}</span>
                              {worker.status === 'INACTIVE' && (
                                <span className="att-worker-meta">(Nofaol)</span>
                              )}
                            </div>
                          </td>
                          <td className="att-col-status">
                            <span className={`att-badge ${present ? 'present' : 'absent'}`}>
                              {present ? 'Keldi' : 'Kelmadi'}
                            </span>
                          </td>
                          <td className="att-col-rate" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="text"
                              inputMode="numeric"
                              className="att-rate-input"
                              aria-label={`${worker.name} kunlik summasi`}
                              placeholder="0 so‘m"
                              disabled={!canEdit || isRateSaving || syncOkladBusy || Boolean(dayError)}
                              value={rateDrafts[worker.id] ?? ''}
                              onChange={(e) => {
                                const val = e.target.value;
                                setRateDrafts((prev) => ({ ...prev, [worker.id]: val }));
                              }}
                              onBlur={() => void handleSaveRate(worker.id)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') e.currentTarget.blur();
                              }}
                            />
                          </td>
                          <td className="att-col-days">
                            <span className="att-days-pill">{workedDays} kun</span>
                          </td>
                          <td className="att-col-oklad" onClick={(e) => e.stopPropagation()}>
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
                              <span className="att-muted">—</span>
                            )}
                          </td>
                          <td className="att-col-note" onClick={(e) => e.stopPropagation()}>
                            {!present ? (
                              <input
                                type="text"
                                className="att-note-input"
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
                                  if (e.key === 'Enter') e.currentTarget.blur();
                                }}
                              />
                            ) : (
                              <span className="att-muted">—</span>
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
        )}
      </div>
    </div>
  );
};
