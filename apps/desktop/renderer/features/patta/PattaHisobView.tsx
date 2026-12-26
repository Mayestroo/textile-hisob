import React, { useState, useEffect, useMemo, useRef, useDeferredValue } from 'react';
import {
  Layers,
  Tag,
  FileText,
  ChevronDown,
  ChevronRight,
  Trash2,
  Check,
  Search,
  Archive,
  Globe,
  Pencil,
  Eye
} from 'lucide-react';
import { useWorkbookStore, DEFAULT_BATCH_SIZES } from '../../store/workbookStore';
import { PrintedPartyRecord, SubmittedTicketRecord } from '../../types/workbook';
import { buildPartyTicketsList } from '../../domain/partyAnalytics';
import { selectLifecycleItems, groupLifecycleCohorts, summarizeActualWorkUncertainty, PattaLifecycle } from '../../domain/pattaLifecycle';
import { selectPartyHistoryForView } from '../../domain/partyHistoryVisibility';
import { confirmAndArchivePartyHistoryRecord } from './pattaHistoryActions';
import { formatTicketDateTime, formatUzbekDate } from '../../utils/formatters';
import { getElectronApi, resolveElectronRuntimeMode } from '../../store/runtimeMode';
import { useAuthStore } from '../../store/authStore';
import { useSyncStore } from '../../store/syncStore';
import { useAllocationReviewCount } from '../review/useAllocationReviewCount';
import { SYSTEM_SHEETS } from '../../constants/sheetConstants';
import { replaceEqualDeep } from '../../store/projectionDelta';
import {
  buildPartyCohortStats, buildPartyCohortStatsMap, filterLifecycleItems, groupBy, indexTicketsById,
  indexTicketsByModelParty, type JournalPartyRow
} from './pattaJournalModel';

const EMPTY_PARTIES: PrintedPartyRecord[] = [];
const EMPTY_TICKETS: SubmittedTicketRecord[] = [];

export const PattaHisobView: React.FC = () => {
  const availableSizes = useWorkbookStore((s) => s.availableSizes);
  const livePrintedPartyHistory = useWorkbookStore((s) => s.printedPartyHistory);
  const liveSubmittedTickets = useWorkbookStore((s) => s.submittedTickets);
  const currentPeriod = useWorkbookStore((s) => s.currentPeriod);
  const periods = useWorkbookStore((s) => s.periods);
  const selectedArchiveFilename = useWorkbookStore((s) => s.selectedArchiveFilename);
  const selectedArchiveData = useWorkbookStore((s) => s.selectedArchiveData);
  const loadArchivedPeriod = useWorkbookStore((s) => s.loadArchivedPeriod);
  const licenseStatus = useWorkbookStore((s) => s.licenseStatus);
  const companyId = licenseStatus?.companyId || 'company_main';
  const authUserId = useAuthStore((s) => s.user?.uid || '');
  const authRole = useAuthStore((s) => s.role || '');
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt);
  const reviewCount = useAllocationReviewCount();
  const setActiveSheet = useWorkbookStore((s) => s.setActiveSheet);

  const deletePrintedPartyRecord = useWorkbookStore((s) => s.deletePrintedPartyRecord);
  const deleteSubmittedTicket = useWorkbookStore((s) => s.deleteSubmittedTicket);
  const confirmPartyActualQuantities = useWorkbookStore((s) => s.confirmPartyActualQuantities);
  const confirmAction = useWorkbookStore((s) => s.confirmAction);
  const addNotification = useWorkbookStore((s) => s.addNotification);

  // All-time & archive mode state (declared before filterScope so each mode defaults its own tab)
  const [isAllTimeMode, setIsAllTimeMode] = useState(false);
  const [allTimeData, setAllTimeData] = useState<{
    printedPartyHistory: PrintedPartyRecord[];
    submittedTickets: SubmittedTicketRecord[];
  } | null>(null);
  void allTimeData;
  const [isLoadingAllTime, setIsLoadingAllTime] = useState(false);
  const isArchiveMode = !!selectedArchiveData && !isAllTimeMode;
  const journalMode = isAllTimeMode ? 'all-time' : isArchiveMode ? 'archive' : 'current';
  const defaultSeries: 'all' | PattaLifecycle = (isAllTimeMode || isArchiveMode) ? 'all' : 'active';

  const actorScope = JSON.stringify([licenseStatus?.activationId || '', licenseStatus?.machineId || '', licenseStatus?.role || '', authUserId, authRole]);
  const filterScope = JSON.stringify([companyId, journalMode, selectedArchiveFilename || currentPeriod?.id || '', actorScope]);
  const filterStorageKey = `patta-journal:filters:${filterScope}`;
  const readJournalFilters = (key: string, fallbackSeries: 'all' | PattaLifecycle = defaultSeries) => {
    try {
      const raw = window.sessionStorage.getItem(key);
      if (!raw) return { search: '', status: 'all' as const, series: fallbackSeries };
      const value = JSON.parse(raw);
      return {
        search: typeof value.search === 'string' ? value.search : '',
        status: ['all', 'mismatch', 'complete', 'in_progress'].includes(value.status) ? value.status : 'all',
        series: ['all', 'active', 'closed', 'ended', 'legacy'].includes(value.series) ? value.series : fallbackSeries
      } as { search: string; status: 'all' | 'mismatch' | 'complete' | 'in_progress'; series: 'all' | PattaLifecycle };
    } catch { return { search: '', status: 'all' as const, series: fallbackSeries }; }
  };
  const [savedJournalFilters, setSavedJournalFilters] = useState(() => ({ scope: filterScope, ...readJournalFilters(filterStorageKey, defaultSeries) }));
  const journalFilters = savedJournalFilters.scope === filterScope ? savedJournalFilters : { scope: filterScope, ...readJournalFilters(filterStorageKey, defaultSeries) };
  const searchQuery = journalFilters.search;
  const statusFilter = journalFilters.status;
  const seriesTab = journalFilters.series;
  const updateJournalFilters = (patch: Partial<typeof journalFilters>) => setSavedJournalFilters(() => ({
    ...journalFilters, ...patch, scope: filterScope
  }));
  useEffect(() => {
    if (savedJournalFilters.scope !== filterScope) setSavedJournalFilters({ scope: filterScope, ...readJournalFilters(filterStorageKey, defaultSeries) });
  }, [filterScope, filterStorageKey, savedJournalFilters.scope, defaultSeries]);
  useEffect(() => {
    if (savedJournalFilters.scope !== filterScope) return;
    try {
      const { search, status, series } = savedJournalFilters;
      const value = { search, status, series };
      if (search || status !== 'all' || series !== defaultSeries) window.sessionStorage.setItem(filterStorageKey, JSON.stringify(value));
      else window.sessionStorage.removeItem(filterStorageKey);
    } catch { /* Session storage fallback */ }
  }, [filterScope, filterStorageKey, savedJournalFilters, defaultSeries]);

  // Pagination for large party history

  const [expandedPartyIds, setExpandedPartyIds] = useState<Set<string>>(() => new Set(['p-las-9']));
  const [expandedModelIds, setExpandedModelIds] = useState<Set<string>>(() => new Set(['m-lasina']));
  const [archiveFiles, setArchiveFiles] = useState<Array<{ filename: string; name: string; startDate: string; endDate?: string }>>([]);
  const [isPeriodDropdownOpen, setIsPeriodDropdownOpen] = useState(false);
  const periodDropdownRef = useRef<HTMLDivElement>(null);

  // Close dropdown on outside click or ESC
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (periodDropdownRef.current && !periodDropdownRef.current.contains(e.target as Node)) {
        setIsPeriodDropdownOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsPeriodDropdownOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // Fetch file-based archives from Electron
  useEffect(() => {
    const fetchArchiveList = async () => {
      const eAPI = getElectronApi();
      const runtime = await resolveElectronRuntimeMode(eAPI);
      if (runtime.mode === 'sync') {
        setArchiveFiles(periods.filter((period) => period.isClosed).map((period) => ({
          filename: period.archiveFilename || period.id,
          name: period.name,
          startDate: period.startDate,
          endDate: period.endDate
        })));
        return;
      }
      if (eAPI && (eAPI.archivesListMeta || eAPI.archivesList)) {
        try {
          const res = eAPI.archivesListMeta ? await eAPI.archivesListMeta(companyId) : await eAPI.archivesList(companyId);
          if (res.success && res.archives) {
            const list = res.archives.map((a: any) => ({
              filename: a.filename,
              name: a.period?.name || a.filename,
              startDate: a.period?.startDate || '',
              endDate: a.period?.endDate || ''
            }));
            setArchiveFiles(list);
          } else {
            setArchiveFiles([]);
          }
        } catch (e) {
          console.warn('Failed to fetch archives in PattaHisobView', e);
          setArchiveFiles([]);
        }
      }
    };
    fetchArchiveList();
  }, [selectedArchiveFilename, companyId, periods]);

  const [journalRead, setJournalRead] = useState<{ scope: string; facts: any; error: string | null; loading: boolean }>({ scope: '', facts: null, error: null, loading: true });
  const journalRequest = useRef(0);
  const journalArchivePeriodId = selectedArchiveData?.period?.id || selectedArchiveFilename || null;
  const journalScope = JSON.stringify([companyId, authUserId, authRole, currentPeriod?.id || null, journalMode, journalArchivePeriodId]);

  // Journal is an independent, authorized read model. Workbook notifications are
  // its invalidation signal; search/filter edits do not participate in this effect.
  useEffect(() => {
    const api = getElectronApi();
    if (!api?.PattaJournalRead) {
      setJournalRead({ scope: journalScope, facts: null, error: 'Patta journal IPC is unavailable', loading: false });
      return;
    }
    const requestId = ++journalRequest.current;
    let disposed = false;
    // A refresh of the same scope keeps the rows on screen: clearing them made
    // the whole journal unmount and redraw on every ticket change.
    setJournalRead((previous) => previous.scope === journalScope
      ? (previous.loading && !previous.error ? previous : { ...previous, loading: true, error: null })
      : { scope: journalScope, facts: null, loading: true, error: null });
    api.PattaJournalRead({ companyId, actorId: authUserId, periodId: isArchiveMode ? journalArchivePeriodId : currentPeriod?.id || null,
      archivePeriodId: journalArchivePeriodId, scope: journalMode, mode: journalMode }).then((result: any) => {
      if (disposed || journalRequest.current !== requestId) return;
      if (!result?.success || !result.facts) throw new Error(result?.code || result?.error || 'PATTA_JOURNAL_READ_FAILED');
      // Unchanged parties and tickets keep their references, so the derived
      // journal below is recomputed only for what actually changed.
      setJournalRead((previous) => ({ scope: journalScope, error: null, loading: false,
        facts: previous.scope === journalScope ? replaceEqualDeep(previous.facts, result.facts) : result.facts }));
    }).catch((error: any) => {
      if (!disposed && journalRequest.current === requestId) setJournalRead({ scope: journalScope, facts: null, error: error?.message || 'PATTA_JOURNAL_READ_FAILED', loading: false });
    });
    return () => { disposed = true; };
  }, [journalScope, livePrintedPartyHistory, liveSubmittedTickets, periods, lastSyncedAt]);

  const handleSelectAllTime = async () => {
    const runtime = await resolveElectronRuntimeMode(getElectronApi());
    if (runtime.mode === 'sync' && !runtime.success) {
      addNotification('error', runtime.code || '_RUNTIME_NOT_READY', runtime.error || 'Runtime readiness failed.');
      return;
    }
    const allTimeScope = JSON.stringify([companyId, 'all-time', currentPeriod?.id || '', actorScope]);
    try { window.sessionStorage.removeItem(`patta-journal:filters:${allTimeScope}`); } catch { /* noop */ }
    setSavedJournalFilters((prev) => ({ ...prev, scope: allTimeScope, series: 'all' }));
    setIsAllTimeMode(true);
    loadArchivedPeriod(null);
    setIsLoadingAllTime(true);
    setAllTimeData(null);
    setIsLoadingAllTime(false);
    addNotification('info', 'Butun davr yuklandi', 'Barcha oylar va joriy oy ma\'lumotlari jamlandi.');
    return;

    try {
      const partyMap = new Map<string, PrintedPartyRecord>();
      const ticketMap = new Map<string, SubmittedTicketRecord>();
      const eAPI = getElectronApi();
      let filesToRead = runtime.mode === 'sync'
        ? periods.filter((period) => period.isClosed).map((period) => ({
          filename: period.archiveFilename || period.id,
          name: period.name,
          startDate: period.startDate,
          endDate: period.endDate
        }))
        : archiveFiles;

      if (runtime.mode !== 'sync' && eAPI && eAPI.archivesList && filesToRead.length === 0) {
        try {
          const aRes = await eAPI.archivesList(companyId);
          if (aRes.success && aRes.archives) {
            filesToRead = aRes.archives.map((a: any) => ({
              filename: a.filename,
              name: a.period?.name || a.filename,
              startDate: a.period?.startDate || '',
              endDate: a.period?.endDate || ''
            }));
            setArchiveFiles(filesToRead);
          }
        } catch (err) {
          console.warn('Failed to fetch archives list in handleSelectAllTime', err);
        }
      }

      // Read all archive files
      if (runtime.mode === 'sync' && eAPI?.PeriodArchiveRead && filesToRead.length > 0) {
        for (const file of filesToRead) {
          try {
            const result = await eAPI.PeriodArchiveRead({ companyId, filename: file.filename });
            if (result?.success && result.data) {
              for (const party of (result.data.printedPartyHistory || [])) {
                if (!partyMap.has(party.id)) partyMap.set(party.id, { ...party, archivedPattaNumbers: [] });
              }
              for (const ticket of (result.data.submittedTickets || [])) {
                if (ticket.id) ticketMap.set(ticket.id, ticket);
              }
            } else if (result?.code !== 'PERIOD_ARCHIVE_NOT_FOUND') {
              addNotification('warning', 'Arxiv o‘qilmadi', result?.error || `${file.name} arxivi yuklanmadi.`);
            }
          } catch (error) {
            addNotification('warning', 'Arxiv o‘qilmadi', String((error as Error)?.message || `${file.name} arxivi yuklanmadi.`));
          }
        }
      } else if (runtime.mode !== 'sync' && eAPI && eAPI.archiveRead && filesToRead.length > 0) {
        for (const file of filesToRead) {
          try {
            const res = await eAPI.archiveRead(file.filename, companyId);
            if (res.success && res.data) {
              for (const p of (res.data.printedPartyHistory || [])) {
                if (!partyMap.has(p.id)) {
                  partyMap.set(p.id, { ...p, archivedPattaNumbers: [] });
                }
              }
              for (const t of (res.data.submittedTickets || [])) {
                if (t.id) ticketMap.set(t.id, t);
              }
            }
          } catch (e) {
            console.warn('Error reading archive in handleSelectAllTime', file.filename, e);
          }
        }
      }

      // Merge live data
      for (const p of (livePrintedPartyHistory || [])) {
        if (!partyMap.has(p.id)) partyMap.set(p.id, { ...p, archivedPattaNumbers: [] });
      }
      for (const t of (liveSubmittedTickets || [])) {
        if (t.id) ticketMap.set(t.id, t);
      }

      setAllTimeData({
        printedPartyHistory: Array.from(partyMap.values()),
        submittedTickets: Array.from(ticketMap.values())
      });
      addNotification('info', 'Butun davr yuklandi', 'Barcha oylar va joriy oy ma\'lumotlari jamlandi.');
    } catch (err) {
      console.error('Failed to load all time data', err);
      addNotification('error', 'Xatolik', 'Butun davr ma\'lumotlarini yuklashda xatolik yuz berdi.');
    } finally {
      setIsLoadingAllTime(false);
    }
  };

  // Determine active data source (live vs archived vs all-time)
  // Stable references matter: every derived value below is memoized on them.
  const sourcePrintedPartyHistory: PrintedPartyRecord[] = journalRead.facts?.parties || EMPTY_PARTIES;
  const partyHistoryViewMode = isAllTimeMode ? 'all-time' : isArchiveMode ? 'archive' : 'live';
  const printedPartyHistory = useMemo(
    () => selectPartyHistoryForView(sourcePrintedPartyHistory, partyHistoryViewMode),
    [sourcePrintedPartyHistory, partyHistoryViewMode]
  );

  const submittedTickets: SubmittedTicketRecord[] = journalRead.facts?.tickets || EMPTY_TICKETS;
  const ticketById = useMemo(() => indexTicketsById(submittedTickets), [submittedTickets]);
  const effectivePeriods = journalRead.facts?.periods || periods;
  const periodById = useMemo(
    () => new Map<string, { id: string; isClosed?: boolean }>((effectivePeriods || []).map((p: any) => [String(p.id), p])),
    [effectivePeriods]
  );

  const activePeriodName = isAllTimeMode
    ? "Butun davr bo'yicha (Barcha oylar)"
    : isArchiveMode
    ? selectedArchiveData?.period?.name
    : currentPeriod?.name;

  const activeSizes = useMemo(
    () => availableSizes && availableSizes.length > 0 ? availableSizes : DEFAULT_BATCH_SIZES,
    [availableSizes]
  );

  // Compute item-level lifecycle facts
  const { lifecycleItems, lifecycleDiagnostics, excludedAttempts } = useMemo(() => {
    const mode = isAllTimeMode ? 'all-time' : isArchiveMode ? 'archive' : 'current';
    const periodId = selectedArchiveData?.period?.id || selectedArchiveFilename;
    const res = selectLifecycleItems({
      parties: sourcePrintedPartyHistory,
      tickets: submittedTickets,
      periods: journalRead.facts?.periods || periods,
      mode,
      archivePeriodId: periodId || undefined
    });
    return { lifecycleItems: res.items, lifecycleDiagnostics: res.incomplete, excludedAttempts: res.excludedAttempts };
  }, [sourcePrintedPartyHistory, submittedTickets, periods, isAllTimeMode, isArchiveMode, selectedArchiveData, selectedArchiveFilename, journalRead.facts]);
  const lifecycleItemsByParty = useMemo(
    () => groupBy(lifecycleItems.filter((item) => item.partyId), (item) => item.partyId as string),
    [lifecycleItems]
  );
  const lifecycleItemByTicketId = useMemo(() => {
    const map = new Map<string, (typeof lifecycleItems)[number]>();
    for (const item of lifecycleItems) {
      if (item.ticketId) map.set(item.ticketId, item);
    }
    return map;
  }, [lifecycleItems]);
  const lifecycleItemByPartyPatta = useMemo(() => {
    const map = new Map<string, (typeof lifecycleItems)[number]>();
    for (const item of lifecycleItems) {
      if (item.partyId) map.set(`${item.partyId}:${item.pattaNumber}`, item);
    }
    return map;
  }, [lifecycleItems]);
  // Expected slot metadata may come from the print template; submission identity,
  // accepted state and actual quantity always come from the journal selector.
  const journalPartyRows = useMemo(() => {
    const rows = new Map<string, JournalPartyRow[]>();
    // Never-accepted submissions held for allocation review, by party/patta.
    const reviewKeys = new Set((submittedTickets || []).filter((ticket) => ticket.allocationReview && ticket.partyRecordId)
      .map((ticket) => `${ticket.partyRecordId}:${ticket.pattaNumber}`));
    const itemsByParty = groupBy(lifecycleItems, (item) => item.partyId);
    for (const party of printedPartyHistory) {
      const template = buildPartyTicketsList(party, [], activeSizes, true, false);
      const byNumber = new Map(template.map((row) => [row.pattaNumber, row]));
      rows.set(party.id, (itemsByParty.get(party.id) || []).map((item) => {
        const expected = byNumber.get(item.pattaNumber);
        return { ...expected, pattaNumber: item.pattaNumber, id: item.ticketId || undefined,
          isSubmitted: item.accepted, enteredQty: item.accepted ? item.actualQuantity ?? 0 : 0,
          expectedQty: expected?.expectedQty ?? 0, size: expected?.size || '', deficit: item.accepted ? (expected?.expectedQty ?? 0) - (item.actualQuantity ?? 0) : (expected?.expectedQty ?? 0),
          inReview: !item.accepted && reviewKeys.has(`${party.id}:${item.pattaNumber}`) };
      }));
    }
    return rows;
  }, [printedPartyHistory, activeSizes, lifecycleItems, submittedTickets]);

  // Search and health filtering happen on canonical cohort items before tabs,
  // badges, aggregates, pagination, or expanded rows consume the result.
  // Typing in search must not recompute the journal synchronously on every key.
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const filteredLifecycleItems = useMemo(() => filterLifecycleItems({
    lifecycleItems, printedPartyHistory, ticketById, journalPartyRows, searchQuery: deferredSearchQuery, statusFilter
  }), [lifecycleItems, printedPartyHistory, deferredSearchQuery, statusFilter, ticketById, journalPartyRows]);
  const selectedCohortItems = useMemo(
    () => (seriesTab === 'all' ? filteredLifecycleItems : filteredLifecycleItems.filter((item) => item.lifecycle === seriesTab)),
    [filteredLifecycleItems, seriesTab]
  );
  const freeTicketItems = useMemo(() => selectedCohortItems.filter((item) => item.partyId === null && item.ticketId), [selectedCohortItems]);
  const freeTicketStats = useMemo(() => {
    let accepted = 0;
    let actualIsh = 0;
    for (const item of freeTicketItems) {
      if (!item.accepted) continue;
      accepted += 1;
      actualIsh += item.actualQuantity || 0;
    }
    return { accepted, actualIsh };
  }, [freeTicketItems]);
  const [freeTicketsExpanded, setFreeTicketsExpanded] = useState(false);
  const visiblePartyHistory = useMemo(() => {
    const ids = new Set(selectedCohortItems.map((item) => item.partyId).filter(Boolean));
    return printedPartyHistory.filter((party) => ids.has(party.id));
  }, [printedPartyHistory, selectedCohortItems]);
  // Per-party totals, health and uncertainty for the selected tab, computed once
  // and shared by the model groups, the KPIs and every party row.
  const partyCohortStats = useMemo(
    () => buildPartyCohortStatsMap(visiblePartyHistory, selectedCohortItems, journalPartyRows),
    [visiblePartyHistory, selectedCohortItems, journalPartyRows]
  );
  const statsFor = (party: PrintedPartyRecord) => partyCohortStats.get(party.id)
    || buildPartyCohortStats(party, [], journalPartyRows);

  // Tab badges: distinct cohorts and pattas for each lifecycle state
  const lifecycleTabBadges = useMemo(() => {
    const distinctParties = new Set(
      filteredLifecycleItems.filter((item) => item.partyId).map((item) => `${item.companyId}:${item.partyId}`)
    );
    const counts = {
      all: { groups: distinctParties.size, pattas: filteredLifecycleItems.length },
      active: { groups: 0, pattas: 0 },
      closed: { groups: 0, pattas: 0 },
      ended: { groups: 0, pattas: 0 },
      legacy: { groups: 0, pattas: 0 }
    };
    for (const tab of ['active', 'closed', 'ended', 'legacy'] as const) {
      const itemsInTab = filteredLifecycleItems.filter((item) => item.lifecycle === tab);
      const cohorts = groupLifecycleCohorts(itemsInTab);
      counts[tab] = {
        groups: cohorts.length,
        pattas: itemsInTab.length
      };
    }
    return counts;
  }, [filteredLifecycleItems]);

  const toggleAccordion = (partyId: string) => {
    setExpandedPartyIds((prev) => {
      const next = new Set(prev);
      if (next.has(partyId)) next.delete(partyId);
      else next.add(partyId);
      return next;
    });
  };

  const toggleModelAccordion = (modelId: string) => {
    setExpandedModelIds((prev) => {
      const next = new Set(prev);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      return next;
    });
  };

  // Detect any duplicate party numbers among active parties
  const duplicatePartyNumbers = useMemo(() => {
    const activeParties = (visiblePartyHistory || []).filter((h) => !h.isClosed);
    const counts = new Map<string, number>();
    for (const p of activeParties) {
      const num = String(p.partyNumber || '').trim();
      if (num) {
        counts.set(num, (counts.get(num) || 0) + 1);
      }
    }
    const dupes = new Set<string>();
    for (const [num, count] of counts.entries()) {
      if (count > 1) {
        dupes.add(num);
      }
    }
    return dupes;
  }, [visiblePartyHistory]);

  // Group party history by Model
  const modelHistoryGroups = useMemo(() => {
    if (!visiblePartyHistory || visiblePartyHistory.length === 0) return [];

    const grouped: Record<string, {
      modelId: string;
      modelName: string;
      parties: PrintedPartyRecord[];
      totalParties: number;
      totalPattas: number;
      submittedPattas: number;
      unsubmittedPattas: number;
      totalIshSoni: number;
      submittedIshSoni: number;
      unsubmittedIshSoni: number;
      unknownActualCount: number;
      hasMismatch: boolean;
      isComplete: boolean;
      statusLabel: string;
    }> = {};

    for (const record of visiblePartyHistory) {
      const mId = record.modelId;
      if (!grouped[mId]) {
        grouped[mId] = {
          modelId: mId,
          modelName: record.modelName,
          parties: [],
          totalParties: 0,
          totalPattas: 0,
          submittedPattas: 0,
          unsubmittedPattas: 0,
          totalIshSoni: 0,
          submittedIshSoni: 0,
          unsubmittedIshSoni: 0,
          unknownActualCount: 0,
          hasMismatch: false,
          isComplete: true,
          statusLabel: 'Jarayonda'
        };
      }

      const stats = statsFor(record);
      if (stats.slots.length === 0) continue;
      grouped[mId].unknownActualCount += stats.unknownActualCount;
      const tickets = stats.tickets;
      if (isArchiveMode && tickets.length === 0) {
        continue;
      }

      grouped[mId].parties.push(record);
      grouped[mId].totalParties += 1;

      const pCount = tickets.length;
      grouped[mId].totalPattas += pCount;
      grouped[mId].totalIshSoni += stats.expectedIsh;
      grouped[mId].submittedPattas += stats.submittedCount;
      grouped[mId].unsubmittedPattas += Math.max(0, pCount - stats.submittedCount);
      grouped[mId].submittedIshSoni += stats.actualIsh;
      grouped[mId].unsubmittedIshSoni += stats.unsubmittedIsh;

      const health = stats.health;
      if (health.hasMismatch || health.isError) {
        grouped[mId].hasMismatch = true;
      }
      if (health.status !== 'complete') {
        grouped[mId].isComplete = false;
      }
    }

    // Determine status labels
    Object.values(grouped).forEach((group) => {
      if (group.hasMismatch) {
        group.statusLabel = 'Tafovut / Kamomat';
      } else if (group.isComplete && group.totalPattas > 0) {
        group.statusLabel = 'To\'liq topshirilgan';
      } else {
        group.statusLabel = 'Jarayonda';
      }
    });

    let groups = Object.values(grouped).filter((g) => g.parties.length > 0);

    // Apply Search Filter
    if (deferredSearchQuery.trim()) {
      const q = deferredSearchQuery.toLowerCase().trim();
      const ticketsOf = indexTicketsByModelParty(submittedTickets);
      groups = groups.filter((g) =>
        g.modelName.toLowerCase().includes(q) ||
        g.parties.some((p) => String(p.partyNumber).toLowerCase().includes(q) || (p.color && p.color.toLowerCase().includes(q)) ||
          ticketsOf(p.modelId, p.partyNumber).some((ticket) =>
            (String(ticket.pattaNumber).includes(q) || ticket.konveyer?.toLowerCase().includes(q) || ticket.id.toLowerCase().includes(q))))
      );
    }

    // Apply Status Filter
    if (statusFilter === 'mismatch') {
      groups = groups.filter((g) => g.hasMismatch);
    } else if (statusFilter === 'complete') {
      groups = groups.filter((g) => g.isComplete && !g.hasMismatch);
    } else if (statusFilter === 'in_progress') {
      groups = groups.filter((g) => !g.isComplete && !g.hasMismatch);
    }

    return groups;
  }, [visiblePartyHistory, partyCohortStats, journalPartyRows, deferredSearchQuery, statusFilter, submittedTickets, isArchiveMode]);

  // Every model and party on one page. A model with no party in the tab is
  // left out, as it was when parties were paged.
  const visibleGroups = useMemo(() => modelHistoryGroups
    .filter((group) => group.parties.length > 0)
    .map((group) => ({ group, parties: group.parties.map((party) => ({ party, group })) })), [modelHistoryGroups]);

  // Overall KPIs
  const { totalActualSubmittedIshCount, totalPartyActualSubmittedIshCount, totalFreeActualSubmittedIshCount } = useMemo(() => {
    let total = 0;
    let party = 0;
    let free = 0;
    for (const item of selectedCohortItems) {
      if (!item.accepted) continue;
      const quantity = item.actualQuantity || 0;
      total += quantity;
      if (item.partyId) party += quantity;
      else free += quantity;
    }
    return { totalActualSubmittedIshCount: total, totalPartyActualSubmittedIshCount: party, totalFreeActualSubmittedIshCount: free };
  }, [selectedCohortItems]);
  const unknownExpectedWorkCount = freeTicketItems.length;
  const workActualUncertainty = useMemo(
    () => summarizeActualWorkUncertainty(selectedCohortItems, unknownExpectedWorkCount),
    [selectedCohortItems, unknownExpectedWorkCount]
  );
  const { unknownLegacyActualCount, pendingUnknownActualCount, unknownPartyActualCount } = workActualUncertainty;
  const unknownActualDescription = [
    unknownLegacyActualCount > 0 ? `${unknownLegacyActualCount} ta tarixiy patta haqiqiy soni noma'lum` : '',
    pendingUnknownActualCount > 0 ? `${pendingUnknownActualCount} ta patta bo'yicha PENDING_SYNC urinish kutilmoqda; haqiqiy son noma'lum` : ''
  ].filter(Boolean).join('; ');

  const { totalPartiesCount, totalPattasCount, totalExpectedIshCount, totalSubmittedPattasCount, totalUnsubmittedPattasCount, totalUnsubmittedIshCount } = useMemo(() => {
    let totalP = 0;
    let expectedIsh = 0;
    let sub = 0;
    let unsub = 0;
    let partyCount = 0;
    let unsubIsh = 0;

    for (const p of visiblePartyHistory || []) {
      const stats = statsFor(p);
      const count = stats.tickets.length;
      if (count === 0) continue;

      partyCount += 1;
      totalP += count;
      expectedIsh += stats.expectedIsh;
      sub += stats.submittedCount;
      unsub += Math.max(0, count - stats.submittedCount);
      unsubIsh += stats.unsubmittedIsh;
    }
    return {
      totalPartiesCount: partyCount,
      totalPattasCount: totalP + freeTicketItems.length,
      totalExpectedIshCount: expectedIsh,
      totalSubmittedPattasCount: sub + freeTicketItems.filter((item) => item.accepted).length,
      totalUnsubmittedPattasCount: unsub + freeTicketItems.filter((item) => !item.accepted).length,
      totalUnsubmittedIshCount: unsubIsh
    };
  }, [visiblePartyHistory, partyCohortStats, freeTicketItems, journalPartyRows]);

  const ticketProgress = totalPattasCount > 0 ? Math.min(100, (totalSubmittedPattasCount / totalPattasCount) * 100) : 0;
  const workProgress = workActualUncertainty.hasUnknownActual
    ? null
    : totalExpectedIshCount > 0 ? Math.min(100, (totalActualSubmittedIshCount / totalExpectedIshCount) * 100) : 0;

  // Closed periods list for selection
  const closedPeriodsList = useMemo(() => {
    const map = new Map<string, { filename: string; name: string; startDate: string; endDate?: string }>();
    for (const p of periods || []) {
      if (p.isClosed) {
        const fn = p.archiveFilename || `archive_${p.id}.json`;
        map.set(fn, { filename: fn, name: p.name, startDate: p.startDate, endDate: p.endDate });
      }
    }
    for (const a of archiveFiles) {
      if (!map.has(a.filename)) {
        map.set(a.filename, a);
      }
    }
    return Array.from(map.values());
  }, [periods, archiveFiles]);

  return (
    <div className="phase-b-view phase-b-patta-journal" style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="patta-hisob-scroll">
        {reviewCount > 0 && (
          <div role="status" style={{ margin: '12px 16px', padding: '10px 14px', border: '1px solid #f0c36d', borderRadius: 10, background: '#fffbeb', color: '#78350f', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span><b>{reviewCount} ta patta</b> server tomonidan qabul qilinmadi va ko‘rib chiqishni kutmoqda.</span>
            <button type="button" style={{ marginLeft: 'auto' }} onClick={() => setActiveSheet(SYSTEM_SHEETS.KORIB_CHIQISH)}>Ko‘rib chiqish sahifasini ochish</button>
          </div>
        )}
        {/* Top Header */}
        <div className="patta-hisob-header">
          <div className="patta-hisob-header-left">
            <div className="patta-hisob-title-row">
              <h1 className="patta-hisob-title">Patta-hisob</h1>
              {isAllTimeMode ? (
                <span className="patta-hisob-badge" style={{ background: '#ede9fe', color: '#7c3aed', border: '1px solid #ddd6fe' }}>
                  <Globe size={11} /> Butun davr
                </span>
              ) : isArchiveMode ? (
                <span className="patta-hisob-badge" style={{ background: '#ede9fe', color: '#7c3aed', border: '1px solid #ddd6fe' }}>
                  📁 Arxiv
                </span>
              ) : (
                <span className="patta-hisob-badge active">
                  <span className="patta-hisob-badge-dot" />
                  Faol oy
                </span>
              )}
            </div>
            <p className="patta-hisob-subtitle">
              {isAllTimeMode
                ? 'Barcha yopilgan oylar va joriy oydagi partiyalar va kiritilgan pattalarning to\'liq monitoringi'
                : isArchiveMode
                ? `Yopilgan oy arxivi: ${activePeriodName} (${formatUzbekDate(selectedArchiveData?.period?.startDate) || '—'} — ${formatUzbekDate(selectedArchiveData?.period?.endDate) || '—'})`
                : 'Chop etilgan partiyalar va kiritilmagan pattalar monitoringi'}
            </p>
          </div>

          {/* Right: Period Dropdown */}
          <div className="patta-hisob-header-right" ref={periodDropdownRef} style={{ position: 'relative' }}>
            <button
              type="button"
              onClick={() => setIsPeriodDropdownOpen((prev) => !prev)}
              className="patta-hisob-period-btn"
            >
              <span className="patta-hisob-period-label">Davr:</span>
              <span className="patta-hisob-period-val">
                {isLoadingAllTime ? 'Yuklanmoqda...' : isAllTimeMode ? 'Butun davr' : isArchiveMode ? activePeriodName : `Joriy oy (${currentPeriod?.name || '2026-Oktabr'})`}
              </span>
              <ChevronDown
                size={14}
                color="#64748b"
                style={{
                  transform: isPeriodDropdownOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: 'transform 0.2s ease',
                  marginLeft: '4px'
                }}
              />
            </button>

            {/* Dropdown Menu */}
            {isPeriodDropdownOpen && (
              <div
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 6px)',
                  right: 0,
                  width: '300px',
                  maxHeight: '360px',
                  overflowY: 'auto',
                  backgroundColor: '#ffffff',
                  border: '1px solid #e2e8f0',
                  borderRadius: '12px',
                  boxShadow: '0 12px 28px -6px rgba(0, 0, 0, 0.15)',
                  zIndex: 100,
                  padding: '6px'
                }}
              >
                {/* All time option */}
                <div
                  onClick={() => {
                    handleSelectAllTime();
                    setIsPeriodDropdownOpen(false);
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '8px 12px',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    backgroundColor: isAllTimeMode ? '#f5f3ff' : 'transparent',
                    marginBottom: '3px'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Globe size={14} color="#7c3aed" />
                    <div>
                      <div style={{ fontSize: '15px', fontWeight: 700, color: isAllTimeMode ? '#7c3aed' : '#0f172a' }}>
                        Butun davr bo'yicha
                      </div>
                      <div style={{ fontSize: '13.5px', color: '#64748b' }}>Barcha oylar jamlanmasi</div>
                    </div>
                  </div>
                  {isAllTimeMode && <Check size={13} color="#7c3aed" />}
                </div>

                {/* Current Active Period */}
                <div
                  onClick={() => {
                    setIsAllTimeMode(false);
                    loadArchivedPeriod(null);
                    setIsPeriodDropdownOpen(false);
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '8px 12px',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    backgroundColor: (!isArchiveMode && !isAllTimeMode) ? '#ecfdf5' : 'transparent',
                    marginBottom: '3px'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <div style={{ width: '8px', height: '8px', borderRadius: '50%', backgroundColor: '#10b981' }} />
                    <div>
                      <div style={{ fontSize: '15px', fontWeight: 700, color: (!isArchiveMode && !isAllTimeMode) ? '#059669' : '#0f172a' }}>
                        Joriy oy (Faol)
                      </div>
                      <div style={{ fontSize: '13.5px', color: '#64748b' }}>{currentPeriod?.name || 'Joriy davr'}</div>
                    </div>
                  </div>
                  {(!isArchiveMode && !isAllTimeMode) && <Check size={13} color="#059669" />}
                </div>

                {/* Archives List */}
                {closedPeriodsList.length > 0 && (
                  <div style={{ borderTop: '1px solid #f1f5f9', margin: '4px 0', padding: '4px 10px 2px', fontSize: '13px', fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase' }}>
                    Yopilgan oylar arxivi ({closedPeriodsList.length})
                  </div>
                )}
                {closedPeriodsList.map((cp) => {
                  const isSelected = selectedArchiveFilename === cp.filename;
                  return (
                    <div
                      key={cp.filename}
                      onClick={() => {
                        setIsAllTimeMode(false);
                        loadArchivedPeriod(cp.filename);
                        setIsPeriodDropdownOpen(false);
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '8px 12px',
                        borderRadius: '8px',
                        cursor: 'pointer',
                        backgroundColor: isSelected ? '#f5f3ff' : 'transparent',
                        marginBottom: '2px'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <Archive size={13} color={isSelected ? '#7c3aed' : '#94a3b8'} />
                        <div>
                          <div style={{ fontSize: '15px', fontWeight: 600, color: isSelected ? '#7c3aed' : '#334155' }}>
                            {cp.name}
                          </div>
                          <div style={{ fontSize: '13px', color: '#94a3b8' }}>
                            {formatUzbekDate(cp.startDate)} — {formatUzbekDate(cp.endDate) || '—'}
                          </div>
                        </div>
                      </div>
                      {isSelected && <Check size={13} color="#7c3aed" />}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Informative Banners for Special Modes */}
        {isAllTimeMode && (
          <div style={{ padding: '8px 14px', background: '#f5f3ff', border: '1px solid #ddd6fe', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px', fontSize: '15px' }}>
            <span>🌐 Siz <strong>Butun davr bo'yicha</strong> barcha oylar monitoringini ko'rmoqdasiz.</span>
            <button onClick={() => setIsAllTimeMode(false)} style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '6px', padding: '3px 10px', fontSize: '14px', cursor: 'pointer' }}>
              Joriy oyga qaytish
            </button>
          </div>
        )}
        {isArchiveMode && (
          <div style={{ padding: '8px 14px', background: '#f5f3ff', border: '1px solid #ddd6fe', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px', fontSize: '15px' }}>
            <span>📁 Siz <strong>{activePeriodName}</strong> yopilgan oyining arxivlangan partiyalar hisobotini ko'rmoqdasiz.</span>
            <button onClick={() => loadArchivedPeriod(null)} style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '6px', padding: '3px 10px', fontSize: '14px', cursor: 'pointer' }}>
              Chiqish
            </button>
          </div>
        )}
        {duplicatePartyNumbers.size > 0 && !isArchiveMode && (
          <div style={{ padding: '8px 14px', background: '#fef2f2', border: '1px solid #fee2e2', borderRadius: '10px', display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px', fontSize: '15px', color: '#b91c1c' }}>
            <span>⚠️ Diqqat: Partiya {Array.from(duplicatePartyNumbers).map(n => `«${n}»`).join(', ')} raqami takrorlangan (dublikat)!</span>
          </div>
        )}

        {/* Top 3 KPI Cards */}
        <div className="patta-hisob-kpis journal-kpis">
          {/* Card 1: Partiyalar */}
          <div className="patta-hisob-kpi-card journal-kpi">
            <div className="patta-hisob-kpi-icon emerald">
              <Layers size={22} strokeWidth={2.2} />
            </div>
            <div className="patta-hisob-kpi-content">
              <div className="patta-hisob-kpi-label journal-kpi-label">Partiyalar</div>
              <div className="patta-hisob-kpi-val emerald journal-kpi-value">
                {totalPartiesCount} <span className="patta-hisob-kpi-unit">ta</span>
              </div>
              <div className="patta-hisob-kpi-sub journal-kpi-sub">
                {modelHistoryGroups.length} ta modelda
              </div>
            </div>
          </div>

          {/* Card 2: Kiritilgan pattalar */}
          <div className="patta-hisob-kpi-card journal-kpi">
            <div className="patta-hisob-kpi-icon purple">
              <Tag size={22} strokeWidth={2.2} />
            </div>
            <div className="patta-hisob-kpi-content">
              <div className="patta-hisob-kpi-label journal-kpi-label">Kiritilgan pattalar</div>
              <div className="patta-hisob-kpi-val purple journal-kpi-value">
                {totalSubmittedPattasCount} <span className="patta-hisob-kpi-unit">/ {totalPattasCount} ta</span>
              </div>
              <div className="patta-hisob-kpi-progress journal-progress">
                <div className="patta-hisob-kpi-progress-bar purple" style={{ width: `${ticketProgress}%` }} />
              </div>
              <div className="patta-hisob-kpi-sub journal-kpi-sub">
                {Math.round(ticketProgress)}% kiritilgan · {totalUnsubmittedPattasCount} ta qoldi
              </div>
            </div>
          </div>

          {/* Card 3: Kiritilgan ish */}
          <div className="patta-hisob-kpi-card journal-kpi" data-kpi="work" data-actual-work={totalActualSubmittedIshCount} data-known-party-actual={totalPartyActualSubmittedIshCount} data-free-actual={totalFreeActualSubmittedIshCount} data-known-expected-work={totalExpectedIshCount} data-unknown-expected-count={unknownExpectedWorkCount} data-unknown-actual-count={unknownPartyActualCount} data-pending-unknown-actual-count={pendingUnknownActualCount} data-work-progress={workProgress === null ? 'unknown' : workProgress}>
            <div className="patta-hisob-kpi-icon amber">
              <FileText size={22} strokeWidth={2.2} />
            </div>
            <div className="patta-hisob-kpi-content">
              <div className="patta-hisob-kpi-label journal-kpi-label">Kiritilgan ish</div>
              <div className="patta-hisob-kpi-val amber journal-kpi-value">
                {totalActualSubmittedIshCount.toLocaleString('ru-RU')} <span className="patta-hisob-kpi-unit">{workProgress === null
                  ? unknownPartyActualCount > 0 ? 'dona qabul qilingan; haqiqiy son noma\'lum' : 'dona kiritilgan'
                  : `/ ${totalExpectedIshCount.toLocaleString('ru-RU')} dona`}</span>
              </div>
              {workProgress === null ? (
                <div className="patta-hisob-kpi-sub journal-kpi-sub journal-work-progress-unknown" data-progress-state="unknown">
                  Reja/foiz noma'lum — {unknownPartyActualCount > 0
                    ? `${unknownActualDescription}; qabul qilingan subtotal ${totalPartyActualSubmittedIshCount.toLocaleString('ru-RU')} dona`
                    : totalPartiesCount > 0
                    ? `partiya: ${totalPartyActualSubmittedIshCount.toLocaleString('ru-RU')}/${totalExpectedIshCount.toLocaleString('ru-RU')} dona`
                    : 'partiyali ish yo‘q'}; erkin: {totalFreeActualSubmittedIshCount.toLocaleString('ru-RU')} dona ({unknownExpectedWorkCount} ta patta rejasi noma'lum)
                </div>
              ) : (
                <>
                  <div className="patta-hisob-kpi-progress journal-progress">
                    <div className="patta-hisob-kpi-progress-bar amber" style={{ width: `${workProgress}%` }} />
                  </div>
                  <div className="patta-hisob-kpi-sub journal-kpi-sub">
                    {Math.round(workProgress)}% kiritilgan · {totalUnsubmittedIshCount.toLocaleString('ru-RU')} dona qoldi
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Tabs Row */}
        <div className="patta-hisob-tabs-row journal-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={seriesTab === 'all'}
            onClick={() => updateJournalFilters({ series: 'all' })}
            className={`patta-hisob-tab journal-tab ${seriesTab === 'all' ? 'active selected' : ''}`}
          >
            Barchasi · {lifecycleTabBadges.all.groups} guruh · {lifecycleTabBadges.all.pattas} patta
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={seriesTab === 'active'}
            onClick={() => updateJournalFilters({ series: 'active' })}
            className={`patta-hisob-tab journal-tab ${seriesTab === 'active' ? 'active selected' : ''}`}
          >
            Faol · {lifecycleTabBadges.active.groups} guruh · {lifecycleTabBadges.active.pattas} patta
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={seriesTab === 'closed'}
            onClick={() => updateJournalFilters({ series: 'closed' })}
            className={`patta-hisob-tab journal-tab ${seriesTab === 'closed' ? 'active selected' : ''}`}
          >
            Yopilgan · {lifecycleTabBadges.closed.groups} guruh · {lifecycleTabBadges.closed.pattas} patta
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={seriesTab === 'ended'}
            onClick={() => updateJournalFilters({ series: 'ended' })}
            className={`patta-hisob-tab journal-tab ${seriesTab === 'ended' ? 'active selected' : ''}`}
          >
            Yakunlangan · {lifecycleTabBadges.ended.groups} guruh · {lifecycleTabBadges.ended.pattas} patta
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={seriesTab === 'legacy'}
            onClick={() => updateJournalFilters({ series: 'legacy' })}
            className={`patta-hisob-tab journal-tab ${seriesTab === 'legacy' ? 'active selected' : ''}`}
          >
            Eski arxiv · {lifecycleTabBadges.legacy.groups} guruh · {lifecycleTabBadges.legacy.pattas} patta
          </button>
        </div>

        {/* Filters & Search Row */}
        <div className="patta-hisob-filter-bar journal-filters">
          <div className="patta-hisob-search-box">
            <Search size={16} className="patta-hisob-search-icon" />
            <input
              type="text"
              placeholder="Model yoki partiya raqami bo'yicha..."
              value={searchQuery}
              onChange={(e) => updateJournalFilters({ search: e.target.value })}
              className="patta-hisob-search-input soft-input"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => updateJournalFilters({ search: '' })}
                className="patta-hisob-search-clear"
                title="Tozalash"
              >
                ×
              </button>
            )}
          </div>

          {journalRead.loading && !journalRead.facts && !isAllTimeMode && !isArchiveMode && <div role="status">Patta jurnali yuklanmoqda…</div>}
          {journalRead.error && !isAllTimeMode && !isArchiveMode && <div role="alert">Patta jurnali o‘qilmadi: {journalRead.error}</div>}
          {journalRead.facts?.incomplete && !isAllTimeMode && !isArchiveMode && <div role="status">Tarix to‘liq emas — arxiv yaxlitligini tekshiring.</div>}
          {journalRead.facts?.pendingEffects && (journalRead.facts.pendingEffects.hasPendingClose || journalRead.facts.pendingEffects.hasPendingFinish) && !isAllTimeMode && !isArchiveMode && <div role="status">Mahalliy lifecycle o‘zgarishlari sinxronlash kutilmoqda.</div>}
          <div className="patta-hisob-filter-pills journal-filter-pills">
            <button
              type="button"
              onClick={() => updateJournalFilters({ status: 'all' })}
              className={`patta-hisob-filter-pill soft-btn ${statusFilter === 'all' ? 'active soft-btn-primary' : 'soft-btn-secondary'}`}
            >
              Barchasi · {selectedCohortItems.length}
            </button>
            <button
              type="button"
              onClick={() => updateJournalFilters({ status: 'mismatch' })}
              className={`patta-hisob-filter-pill soft-btn ${statusFilter === 'mismatch' ? 'active soft-btn-primary' : 'soft-btn-secondary'}`}
            >
              Tafovut / Kamomat
            </button>
            <button
              type="button"
              onClick={() => updateJournalFilters({ status: 'in_progress' })}
              className={`patta-hisob-filter-pill soft-btn ${statusFilter === 'in_progress' ? 'active soft-btn-primary' : 'soft-btn-secondary'}`}
            >
              Jarayonda
            </button>
            <button
              type="button"
              onClick={() => updateJournalFilters({ status: 'complete' })}
              className={`patta-hisob-filter-pill soft-btn ${statusFilter === 'complete' ? 'active soft-btn-primary' : 'soft-btn-secondary'}`}
            >
              To'liq
            </button>
          </div>
        </div>

        {/* Main Table Card (3-Level Hierarchical Accordion) */}
        {(lifecycleDiagnostics.length > 0 || excludedAttempts.length > 0) && (
          <div className="journal-incomplete-notice" role="status" style={{ padding: '10px 14px', marginBottom: 10, borderRadius: 8 }}>
            {lifecycleDiagnostics.length > 0 && <div>Jurnal ogohlantirishlari: {lifecycleDiagnostics.join(', ')}</div>}
            {excludedAttempts.length > 0 && <div>Qabul qilinmagan urinishlar: {excludedAttempts.length} (qabul qilingan jami hisobiga kiritilmagan)</div>}
            {pendingUnknownActualCount > 0 && <div>Sinxronlash kutilmoqda: {pendingUnknownActualCount} ta patta bo'yicha haqiqiy son noma'lum; urinish miqdori qabul qilingan jami hisobiga kiritilmagan.</div>}
          </div>
        )}
        {(!modelHistoryGroups || modelHistoryGroups.length === 0) && freeTicketItems.length === 0 ? (
          <div style={{ padding: '60px 20px', textAlign: 'center', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '16px', color: '#64748b', fontSize: '15px' }}>
            <Layers size={36} color="#94a3b8" style={{ margin: '0 auto 12px', display: 'block', opacity: 0.5 }} />
            <div style={{ fontWeight: 700, color: '#0f172a', marginBottom: '4px' }}>
              {isArchiveMode
                ? 'Ushbu arxivda chop etilgan partiyalar topilmadi'
                : seriesTab === 'all'
                ? 'Hozircha partiyalar mavjud emas'
                : seriesTab === 'closed'
                ? 'Yakunlangan partiyalar tarixi hozircha bo‘sh'
                : 'Hozircha faol partiyalar mavjud emas'}
            </div>
            <div>«Patta» varag'ida yangi partiyalarni chop etishingiz mumkin.</div>
          </div>
        ) : (
          <>
          <div className="patta-hisob-table-card journal-model-list">
            {/* Level 1: Model Header Columns */}
            <div className="patta-hisob-model-cols journal-model-columns" aria-hidden="true">
              <div className="col-model">MODEL</div>
              <div className="col-partiya">PARTIYA</div>
              <div className="col-patta">PATTA · KIRITILGAN / JAMI</div>
              <div className="col-ish">ISH · KIRITILGAN / JAMI, DONA</div>
              <div className="col-holat">HOLAT</div>
            </div>

            {/* Free pattas: an accordion like a model, collapsed by default */}
            {freeTicketItems.length > 0 && (() => {
              const pattaPct = (freeTicketStats.accepted / freeTicketItems.length) * 100;
              const remaining = freeTicketItems.length - freeTicketStats.accepted;
              return (
                <div className="patta-hisob-model-group journal-model-card journal-free-group">
                  <button
                    type="button"
                    className={`patta-hisob-model-row journal-model-row ${freeTicketsExpanded ? 'expanded' : ''}`}
                    aria-expanded={freeTicketsExpanded}
                    aria-controls="patta-hisob-free-tickets"
                    onClick={() => setFreeTicketsExpanded((expanded) => !expanded)}
                  >
                    <div className="col-model journal-model-name">
                      <span className="chevron-icon">
                        {freeTicketsExpanded ? <ChevronDown size={16} color="#059669" /> : <ChevronRight size={16} color="#64748b" />}
                      </span>
                      <span className="model-name journal-model-title">Erkin pattalar</span>
                    </div>

                    <div className="col-partiya journal-model-count">Partiyasiz</div>

                    <div className="col-patta journal-model-metric">
                      <div className="progress-num">
                        <span className="metric-submitted">{freeTicketStats.accepted}</span>
                        <span className="metric-total"> / {freeTicketItems.length}</span>
                      </div>
                      <div className="mini-progress-track journal-progress">
                        <div className="mini-progress-fill purple" style={{ width: `${pattaPct}%` }} />
                      </div>
                      <div className="metric-remaining">{remaining} ta qoldi</div>
                    </div>

                    <div className="col-ish journal-model-metric">
                      <div className="progress-num">
                        <span className="metric-submitted">{freeTicketStats.actualIsh.toLocaleString('ru-RU')}</span>
                        <span className="metric-total"> dona</span>
                      </div>
                      <div className="metric-remaining">Kutilgan ish soni noma'lum</div>
                    </div>

                    <div className="col-holat">
                      {remaining === 0 ? (
                        <span className="status-badge complete journal-status complete">To'liq</span>
                      ) : (
                        <span className="status-badge in-progress journal-status">Jarayonda</span>
                      )}
                    </div>
                  </button>

                  {freeTicketsExpanded && (
                    <div id="patta-hisob-free-tickets" aria-label="Partiyaga biriktirilmagan pattalar">
                      {freeTicketItems.map((item) => {
                        const ticket = item.ticketId ? ticketById.get(item.ticketId) : undefined;
                        return <div key={item.key} className="patta-hisob-model-row journal-model-row" data-ticket-id={item.ticketId}>
                          <span>Erkin patta № {item.pattaNumber}</span><span>{ticket?.modelId || item.modelId}</span>
                          <span>{item.accepted ? `${item.actualQuantity ?? '—'} dona kiritilgan` : 'Kutilmoqda'}</span>
                          <span>Partiya biriktirilmagan</span>
                        </div>;
                      })}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Level 1: Model Rows */}
            {visibleGroups.map(({ group, parties }) => {
              const isModelExpanded = expandedModelIds.has(group.modelId);
              const pattaPct = group.totalPattas > 0 ? (group.submittedPattas / group.totalPattas) * 100 : 0;
              const ishPct = group.totalIshSoni > 0 ? (group.submittedIshSoni / group.totalIshSoni) * 100 : 0;
              const remainingPattas = Math.max(0, group.totalPattas - group.submittedPattas);
              const remainingIshSoni = Math.max(0, group.totalIshSoni - group.submittedIshSoni);

              return (
                <div key={group.modelId} className="patta-hisob-model-group journal-model-card">
                  <button
                    type="button"
                    className={`patta-hisob-model-row journal-model-row ${isModelExpanded ? 'expanded' : ''}`}
                    aria-expanded={isModelExpanded}
                    onClick={() => toggleModelAccordion(group.modelId)}
                  >
                    <div className="col-model journal-model-name">
                      <span className="chevron-icon">
                        {isModelExpanded ? <ChevronDown size={16} color="#059669" /> : <ChevronRight size={16} color="#64748b" />}
                      </span>
                      <span className="model-name journal-model-title">
                        {group.modelName.replace(/^(Модел-\s*|Модель-\s*|Model-\s*)+/i, '').trim()}
                      </span>
                    </div>

                    <div className="col-partiya journal-model-count">
                      {group.totalParties} ta
                    </div>

                    <div className="col-patta journal-model-metric">
                      <div className="progress-num">
                        <span className="metric-submitted">{group.submittedPattas}</span>
                        <span className="metric-total"> / {group.totalPattas}</span>
                      </div>
                      <div className="mini-progress-track journal-progress">
                        <div className="mini-progress-fill purple" style={{ width: `${pattaPct}%` }} />
                      </div>
                      <div className="metric-remaining">
                        {remainingPattas} ta qoldi
                      </div>
                    </div>

                    <div className="col-ish journal-model-metric">
                      <div className="progress-num">
                        <span className="metric-submitted">{group.submittedIshSoni.toLocaleString('ru-RU')}</span>
                        <span className="metric-total"> / {group.totalIshSoni.toLocaleString('ru-RU')}</span>
                      </div>
                      <div className="mini-progress-track journal-progress">
                        <div className="mini-progress-fill amber" style={{ width: `${ishPct}%` }} />
                      </div>
                      <div className="metric-remaining">
                        {group.unknownActualCount > 0 ? `${group.unknownActualCount} ta patta haqiqiy soni noma'lum` : `${remainingIshSoni.toLocaleString('ru-RU')} ta qoldi`}
                      </div>
                    </div>

                    <div className="col-holat">
                      {group.hasMismatch ? (
                        <span className="status-badge mismatch journal-status mismatch">Tafovut / Kamomat</span>
                      ) : group.isComplete ? (
                        <span className="status-badge complete journal-status complete">To'liq</span>
                      ) : (
                        <span className="status-badge in-progress journal-status">Jarayonda</span>
                      )}
                    </div>
                  </button>

                  {/* Level 2: Expanded Model Body -> Partiyalar List */}
                  {isModelExpanded && (
                    <div className="patta-hisob-partiyalar-container journal-party-wrap">
                      <div className="patta-hisob-partiyalar-card">
                        <table className="excel-table journal-party-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead>
                          <tr className="patta-hisob-partiya-cols" style={{ display: 'grid' }}>
                            <th className="pcol-partiya" style={{ textAlign: 'left', border: 0 }}>PARTIYA</th>
                            <th className="pcol-rang" style={{ textAlign: 'left', border: 0 }}>RANG</th>
                            <th className="pcol-patta" style={{ textAlign: 'left', border: 0 }}>PATTA (KIRITILGAN / JAMI)</th>
                            <th className="pcol-reja" style={{ textAlign: 'left', border: 0 }}>REJADAGI ISH</th>
                            <th className="pcol-kiritilgan" style={{ textAlign: 'left', border: 0 }}>KIRITILGAN ISH</th>
                            <th className="pcol-holat" style={{ textAlign: 'center', border: 0 }}>HOLAT</th>
                            <th className="pcol-vaqt" style={{ textAlign: 'left', border: 0 }}>CHOP ETILGAN</th>
                            <th className="pcol-amal" style={{ textAlign: 'center', border: 0 }}>AMAL</th>
                          </tr>
                        </thead>
                        <tbody>
                          {parties.map((item) => {
                            const row = item.party;
                            const isPartyExpanded = expandedPartyIds.has(row.id);
                            const rowStats = statsFor(row);
                            const partyTickets = rowStats.tickets;
                            const partyHealth = rowStats.health;

                            const partyPattaCount = partyTickets.length;
                            const partySubmitted = rowStats.submittedCount;
                            const totalIsh = rowStats.expectedIsh;
                            const partyActualIsh = rowStats.actualIsh;
                            const remainingIsh = Math.max(0, totalIsh - partyActualIsh);
                            const hasUnknownActual = rowStats.hasUnknownActual;
                            const partyAllItems = lifecycleItemsByParty.get(row.id) || [];
                            const isPartyReadOnly = isArchiveMode
                              || isAllTimeMode
                              || seriesTab === 'closed'
                              || seriesTab === 'ended'
                              || seriesTab === 'legacy'
                              || Boolean(row.isClosed || row.isArchived || row.endedAt)
                              || partyAllItems.some((item) => item.lifecycle !== 'active');

                            return (
                              <React.Fragment key={row.id}>
                                <tr
                                  className={`patta-hisob-partiya-row ${isPartyExpanded ? 'expanded' : ''}`}
                                  data-party-id={row.id}
                                  style={{ display: 'grid' }}
                                  onClick={() => toggleAccordion(row.id)}
                                >
                                  <td className="pcol-partiya" style={{ border: 0 }}>
                                    <span className="party-chevron">
                                      {isPartyExpanded ? <ChevronDown size={15} color="#059669" /> : <ChevronRight size={15} color="#94a3b8" />}
                                    </span>
                                    <span className="party-title">Partiya {row.partyNumber}</span>
                                    {duplicatePartyNumbers.has(String(row.partyNumber).trim()) && !row.isClosed && (
                                      <span style={{ fontSize: '13px', background: '#fee2e2', color: '#ef4444', padding: '1px 5px', borderRadius: '4px', fontWeight: 700 }}>
                                        Dublikat
                                      </span>
                                    )}
                                  </td>

                                  <td className="pcol-rang" style={{ border: 0 }}>
                                    {row.color || '—'}
                                  </td>

                                  <td className="pcol-patta" style={{ border: 0 }}>
                                    {partySubmitted} / {partyPattaCount}
                                  </td>

                                  <td className="pcol-reja" style={{ border: 0 }}>
                                    {totalIsh > 0 ? `${totalIsh.toLocaleString('ru-RU')} dona` : '—'}
                                  </td>

                                  <td className="pcol-kiritilgan" style={{ border: 0 }}>
                                    {partyActualIsh > 0 ? `${partyActualIsh.toLocaleString('ru-RU')} dona` : '—'}
                                  </td>

                                  <td className="pcol-holat" style={{ border: 0 }}>
                                    {partyHealth.isError || partyHealth.hasMismatch ? (
                                      <span
                                        className="party-badge mismatch"
                                        title={partyHealth.message || partyHealth.label}
                                      >
                                        {partyHealth.label}
                                      </span>
                                    ) : partyHealth.status === 'complete' ? (
                                      <span className="party-badge complete">Topshirildi</span>
                                    ) : (
                                      <span className="party-badge pending">Kutilmoqda · {partySubmitted}/{partyPattaCount}</span>
                                    )}
                                  </td>

                                  <td className="pcol-vaqt" style={{ border: 0 }}>
                                    {formatTicketDateTime(row.printedAt)}
                                  </td>

                                  <td className="pcol-amal" style={{ border: 0 }} onClick={(e) => e.stopPropagation()}>
                                    {!isPartyReadOnly && (
                                      <button
                                        type="button"
                                        onClick={async () => {
                                          await confirmAndArchivePartyHistoryRecord(row, confirmAction, deletePrintedPartyRecord);
                                        }}
                                        className="party-del-btn"
                                        title="Partiyani o'chirish"
                                      >
                                        <Trash2 size={14} />
                                      </button>
                                    )}
                                  </td>
                                </tr>

                                {/* Level 3: Expanded Partiya Body -> Pattalar Nazorati */}
                                {isPartyExpanded && (
                                  <tr className="patta-hisob-tickets-row" style={{ display: 'block', width: '100%', height: 'auto' }}>
                                    <td colSpan={8} style={{ border: 0, padding: 0, display: 'block', width: '100%', height: 'auto', boxSizing: 'border-box' }}>
                                      <div className="patta-hisob-tickets-card">
                                        <div className="patta-hisob-tickets-header">
                                          <div className="tickets-header-left">
                                            Partiya {row.partyNumber} · Pattalar nazorati
                                          </div>
                                          <div className="tickets-header-right">
                                            <span className="stat-pill">Reja: {totalIsh.toLocaleString('ru-RU')} dona</span>
                                            <span className="stat-pill">{hasUnknownActual
                                              ? `Qabul qilingan subtotal: ${partyActualIsh.toLocaleString('ru-RU')} dona; haqiqiy son noma'lum`
                                              : `Kiritilgan: ${partyActualIsh.toLocaleString('ru-RU')} dona`}</span>
                                            <span className="stat-pill highlight">Qoldi: {remainingIsh.toLocaleString('ru-RU')} dona</span>

                                            {!isPartyReadOnly && partyHealth.hasMismatch && (
                                              <button
                                                type="button"
                                                onClick={async (e) => {
                                                  e.stopPropagation();
                                                  const ok = await confirmAction({
                                                    title: "Haqiqiy sonni tasdiqlash",
                                                    message: `Partiya ${row.partyNumber} sonini haqiqiy ${partyActualIsh.toLocaleString('ru-RU')} dona deb tasdiqlansinmi?`,
                                                    confirmText: "Tasdiqlash",
                                                    isDanger: false
                                                  });
                                                  if (ok) await confirmPartyActualQuantities(row.id);
                                                }}
                                                style={{
                                                  padding: '3px 10px',
                                                  fontSize: '14px',
                                                  borderRadius: '6px',
                                                  background: '#059669',
                                                  color: '#ffffff',
                                                  border: 0,
                                                  cursor: 'pointer',
                                                  fontWeight: 600,
                                                  display: 'inline-flex',
                                                  alignItems: 'center',
                                                  gap: '4px'
                                                }}
                                              >
                                                <Check size={12} />
                                                Haqiqiy sonni tasdiqlash
                                              </button>
                                            )}
                                          </div>
                                        </div>

                                        <table className="patta-hisob-tickets-table">
                                          <thead>
                                            <tr>
                                              <th style={{ textAlign: 'left', width: '12%' }}>PATTA №</th>
                                              <th style={{ textAlign: 'left', width: '10%' }}>RAZMER</th>
                                              <th style={{ textAlign: 'center', width: '14%' }}>KUTILGAN, DONA</th>
                                              <th style={{ textAlign: 'center', width: '14%' }}>KIRITILGAN, DONA</th>
                                              <th style={{ textAlign: 'center', width: '10%' }}>TAFOVUT</th>
                                              <th style={{ textAlign: 'center', width: '14%' }}>HOLAT</th>
                                              <th style={{ textAlign: 'center', width: '16%' }}>KIRITILGAN VAQTI</th>
                                              <th style={{ textAlign: 'center', width: '10%' }}>AMAL</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {partyTickets.map((t) => {
                                              const isDiff = t.isSubmitted && t.enteredQty !== t.expectedQty;
                                              const diff = t.isSubmitted ? t.enteredQty - t.expectedQty : 0;
                                              const rawTicket = t.id ? ticketById.get(t.id) : undefined;
                                              const itemForTicket = (t.id ? lifecycleItemByTicketId.get(t.id) : undefined)
                                                || lifecycleItemByPartyPatta.get(`${row.id}:${t.pattaNumber}`);
                                              const ticketPeriodId = rawTicket?.periodId || itemForTicket?.periodId;
                                              const ticketPeriod = ticketPeriodId ? periodById.get(String(ticketPeriodId)) : undefined;
                                              const isTicketReadOnly = isArchiveMode
                                                || isAllTimeMode
                                                || seriesTab === 'closed'
                                                || seriesTab === 'ended'
                                                || seriesTab === 'legacy'
                                                || Boolean(row.isClosed || row.isArchived || row.endedAt)
                                                || Boolean(rawTicket?.isClosed)
                                                || Boolean(ticketPeriod?.isClosed)
                                                || Boolean(itemForTicket && itemForTicket.lifecycle !== 'active');

                                              return (
                                                <tr key={t.pattaNumber} data-ticket-id={t.id || undefined} data-patta-number={t.pattaNumber}>
                                                  <td style={{ textAlign: 'left' }}>
                                                    <span className="ticket-num-badge">№ {t.actualPattaNumber || t.pattaNumber}</span>
                                                  </td>
                                                  <td style={{ textAlign: 'left', fontWeight: 600 }}>{t.size}</td>
                                                  <td style={{ textAlign: 'center' }}>{t.expectedQty}</td>
                                                  <td style={{ textAlign: 'center' }}>
                                                    {t.isSubmitted ? t.enteredQty : '—'}
                                                  </td>
                                                  <td style={{ textAlign: 'center' }}>
                                                    {t.isSubmitted ? (
                                                      diff === 0 ? '0' : diff > 0 ? `+${diff}` : `${diff}`
                                                    ) : '—'}
                                                  </td>
                                                  <td style={{ textAlign: 'center' }}>
                                                    {t.isSubmitted ? (
                                                      isDiff ? (
                                                        <span className="ticket-badge mismatch">Tafovut</span>
                                                      ) : (
                                                        <span className="ticket-badge complete">Topshirildi</span>
                                                      )
                                                    ) : (t as { inReview?: boolean }).inReview ? (
                                                      <span className="ticket-badge mismatch" title="Server qabul qilmadi; «Ko‘rib chiqish» sahifasiga qarang">Ko‘rib chiqishda</span>
                                                    ) : (
                                                      <span className="ticket-badge pending">Kutilmoqda</span>
                                                    )}
                                                  </td>
                                                  <td style={{ textAlign: 'center', color: '#64748b' }}>
                                                    {t.isSubmitted ? formatTicketDateTime(t) : '—'}
                                                  </td>
                                                  <td style={{ textAlign: 'center' }}>
                                                    <div className="ticket-action-btns">
                                                      {isTicketReadOnly ? (
                                                        t.isSubmitted && t.id ? (
                                                          <button
                                                            type="button"
                                                            onClick={() => {
                                                              useWorkbookStore.getState().openModal({
                                                                type: 'edit_ticket',
                                                                data: {
                                                                  ...(rawTicket || t),
                                                                  readOnly: true
                                                                }
                                                              } as any);
                                                            }}
                                                            className="ticket-act-btn view"
                                                            title="Ko'rish"
                                                            aria-label={`Patta ${t.actualPattaNumber || t.pattaNumber} ko'rish`}
                                                          >
                                                            <Eye size={12} />
                                                          </button>
                                                        ) : null
                                                      ) : (
                                                        <>
                                                          <button
                                                            type="button"
                                                            onClick={() => {
                                                              if (t.isSubmitted && t.id) {
                                                                useWorkbookStore.getState().openModal({
                                                                  type: 'edit_ticket',
                                                                  data: rawTicket || t
                                                                } as any);
                                                              }
                                                            }}
                                                            className="ticket-act-btn edit"
                                                            title="Tahrirlash"
                                                          >
                                                            <Pencil size={11} />
                                                          </button>
                                                          <button
                                                            type="button"
                                                            onClick={async () => {
                                                              if (t.isSubmitted && t.id) {
                                                                const ok = await confirmAction({
                                                                  title: "Pattani bekor qilish",
                                                                  message: `Ushbu Patta ${t.actualPattaNumber || t.pattaNumber} ga kiritilgan hisobotni bekor qilmoqchimisiz?`,
                                                                  confirmText: "Bekor qilish",
                                                                  isDanger: true
                                                                });
                                                                if (ok) {
                                                                  deleteSubmittedTicket(t.id!);
                                                                }
                                                              } else {
                                                                addNotification(
                                                                  'info',
                                                                  'Ma\'lumot',
                                                                  `Patta ${t.actualPattaNumber || t.pattaNumber} hali kiritilmagan`
                                                                );
                                                              }
                                                            }}
                                                            className="ticket-act-btn del"
                                                            title="O'chirish"
                                                          >
                                                            <Trash2 size={11} />
                                                          </button>
                                                        </>
                                                      )}
                                                    </div>
                                                  </td>
                                                </tr>
                                              );
                                            })}
                                          </tbody>
                                        </table>
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </React.Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          </>
        )}

      </div>
    </div>
  );
};
