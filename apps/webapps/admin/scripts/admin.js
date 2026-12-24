(() => {
  'use strict';

  const API = '/api/admin/webapp';
  const telegram = window.Telegram && window.Telegram.WebApp;
  const state = {
    sessionToken: '',
    expiresAt: 0,
    user: null,
    sessionActorId: '',
    access: null,
    renewAt: Infinity,
    renewing: null,
    expiryTimer: 0
  };

  const byId = (id) => document.getElementById(id);

  function setText(id, value) {
    const node = byId(id);
    if (node) node.textContent = value == null ? '' : String(value);
  }

  function payrollIncomplete(worker) { return worker?.accountingStatus === 'INCOMPLETE' || worker?.accountingStatus === 'UNAVAILABLE' || !worker?.accountingStatus; }
  function payrollAmount(worker, value) { return `${value}${payrollIncomplete(worker) ? ' (tasdiqlanmagan)' : ''}`; }
  function payrollWarning(workers, payroll) {
    const count = workers.reduce((sum, worker) => sum + (payrollIncomplete(worker) ? Number(worker.unknownEntryCount || 0) : 0), 0);
    if (payroll && !payroll.period) return ' · ⚠️ Davr mavjud emas; oylik hisoblanmagan.';
    return workers.some(payrollIncomplete) || (payroll && payroll.accountingStatus !== 'COMPLETE')
      ? ` · ⚠️ Hisob to‘liq emas: ${count} ta ish narxi noma’lum, ${workers.reduce((sum, worker) => sum + Number(worker.unresolvedAdjustmentCount || 0), 0)} ta tuzatish aniqlanmagan. Faqat aniqlangan ishlar hisoblangan; yakuniy oylik emas.` : '';
  }

  function setOnlineStatus(isOnline) {
    const banner = byId('companyOffline');
    if (banner) banner.hidden = isOnline;
  }

  function node(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined && value !== null) element.textContent = String(value);
    return element;
  }

  function number(value) {
    const amount = Number(value || 0);
    return Number.isFinite(amount) ? Math.round(amount).toLocaleString('uz-UZ') : '0';
  }

  function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '—';
    return (parts[0][0] + (parts[1]?.[0] || '')).toUpperCase();
  }

  const ERROR_TEXT = {
    API_UNAVAILABLE: 'Server bilan aloqa yo‘q',
    PERIOD_CLOSED: 'Davr yopilgan',
    WORKER_NOT_FOUND: 'Ishchi topilmadi yoki nofaol',
    WORKER_INACTIVE: 'Ishchi nofaol',
    REVISION_CONFLICT: 'Ma’lumot boshqa joyda o‘zgargan, yangilab qayta urining',
    BASE_REVISION_CONFLICT: 'Ma’lumot boshqa joyda o‘zgargan, yangilab qayta urining',
    FINANCIAL_INTENT_IN_FLIGHT: 'Oldingi amal hali yakunlanmagan',
    FINANCIAL_INTENT_SCOPE_CHANGED: 'Kompaniya yoki sessiya o‘zgardi',
    FINANCIAL_INTENT_STORAGE_UNAVAILABLE: 'Brauzer xotirasi o‘chirilgan',
    ADMIN_COMPANY_SCOPE_REQUIRED: 'Bu kompaniyaga ruxsat yo‘q',
    SIGNER_KEY_MISSING: 'Imzolovchi maxfiy kalit topilmadi',
    ACTIVATION_REQUEST_NOT_PENDING: 'So‘rov kutilayotgan holatda emas',
    ACTIVATION_REQUEST_NOT_FOUND: 'Qurilma so‘rovi topilmadi',
    AMBIGUOUS_DEVICE_TARGET: 'Bir nechta qurilma topildi',
    REJECTION_REASON_REQUIRED: 'Rad etish sababini kiriting',
    ADMIN_BOT_INTERNAL_UNAVAILABLE: 'Admin bot xizmati bilan aloqa yo‘q',
    DEVICE_ALREADY_REGISTERED: 'Ushbu qurilma allaqachon faol'
  };
  function errorText(error) {
    const code = error?.code || error?.message || 'API_UNAVAILABLE';
    return ERROR_TEXT[code] || code;
  }

  function haptic(kind) {
    try {
      if (kind === 'success' || kind === 'error' || kind === 'warning') telegram?.HapticFeedback?.notificationOccurred(kind);
      else telegram?.HapticFeedback?.selectionChanged();
    } catch { /* Haptics are optional. */ }
  }

  function showAuthError(message, options = {}) {
    const { retry = true, detail = 'Kirish rad etildi. Himoyalangan ma’lumot ko‘rsatilmaydi.', closeInstead = false } = options;
    byId('authGate').hidden = false;
    byId('companyAdminApp').hidden = true;
    byId('companyPicker').hidden = true;
    byId('authSpinner').hidden = true;
    document.body.classList.remove('company-admin-session');
    byId('authMessage').textContent = message;
    byId('authError').hidden = !detail;
    byId('authError').textContent = detail || '';
    const retryButton = byId('retryAuth');
    retryButton.hidden = !retry;
    retryButton.textContent = closeInstead ? 'Panelni yopish' : 'Qayta urinish';
    retryButton.dataset.mode = closeInstead ? 'close' : 'retry';
  }

  function clearSession(message) {
    state.sessionToken = '';
    state.expiresAt = 0;
    state.user = null;
    state.sessionActorId = '';
    window.clearTimeout(state.expiryTimer);
    state.renewAt = Infinity;
    // Telegram initData is only valid for a few minutes, so the panel must be reopened from the bot.
    showAuthError(message || 'Sessiya muddati tugadi.', {
      detail: 'Panel uzoq vaqt yopiq turgani uchun sessiya tugadi. Panelni yopib, bot orqali qayta oching.',
      closeInstead: Boolean(telegram?.close)
    });
  }

  async function request(path, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('Accept', 'application/json');
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    // Timers are paused while Telegram is in the background, so renew a due session before using it.
    if (options.auth !== false && !options.skipRenew && state.sessionToken && Date.now() >= state.renewAt) {
      await renewSession();
    }
    if (state.sessionToken && options.auth !== false) headers.set('Authorization', `Bearer ${state.sessionToken}`);
    let response;
    try {
      response = await fetch(path, {
        method: options.method || 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error'
      });
    } catch {
      setOnlineStatus(false);
      const error = new Error('API_UNAVAILABLE');
      error.code = 'API_UNAVAILABLE';
      throw error;
    }
    setOnlineStatus(true);
    let result;
    try { result = await response.json(); } catch { result = null; }
    if (response.status === 401 || response.status === 403) {
      const code = result?.error?.code || 'ADMIN_SESSION_REJECTED';
      if (options.auth !== false && ['ADMIN_SESSION_REQUIRED', 'ADMIN_SESSION_INVALID', 'ADMIN_SESSION_EXPIRED', 'ADMIN_SESSION_NOT_AUTHORIZED', 'ADMIN_TELEGRAM_ID_NOT_AUTHORIZED'].includes(code)) {
        clearSession(code === 'ADMIN_SESSION_EXPIRED' ? 'Sessiya muddati tugadi.' : 'Admin sessiyasi tugagan yoki ruxsat bekor qilingan.');
      }
      const error = new Error(code);
      error.code = code;
      throw error;
    }
    if (!response.ok || result?.success !== true) {
      const error = new Error(result?.error?.code || 'ADMIN_API_REQUEST_FAILED');
      error.code = result?.error?.code || 'ADMIN_API_REQUEST_FAILED';
      error.status = response.status;
      throw error;
    }
    return result;
  }

  // Persistent within this browser; actor/company scoped, and Web Locks serialize tabs.
  let financialIntents = null;
  try { financialIntents = window.NovdaFinancialIntent.create(window.localStorage, navigator.locks); }
  catch { /* Keep nonfinancial views available if browser storage is disabled. */ }
  const financialInFlight = new Set();
  function financialScope(companyId, kind) {
    if (!financialIntents) throw new Error('FINANCIAL_INTENT_STORAGE_UNAVAILABLE');
    if (!state.sessionToken || !state.user?.id || state.sessionActorId !== String(state.user.id) || !companyId
      || !state.access?.companyIds?.includes(companyId)
      || companyPanel.companyId !== companyId) throw new Error('FINANCIAL_INTENT_SCOPE_CHANGED');
    return { actor: String(state.user.id), companyId, kind, token: state.sessionToken };
  }
  function sameFinancialScope(scope) {
    try {
      const current = financialScope(scope.companyId, scope.kind);
      return current.actor === scope.actor && current.token === scope.token;
    } catch { return false; }
  }
  async function sendFinancialIntent(scope, draft, build, workerId) {
    const key = JSON.stringify([scope.actor, scope.companyId, scope.kind]);
    if (financialInFlight.has(key)) throw new Error('FINANCIAL_INTENT_IN_FLIGHT');
    financialInFlight.add(key);
    try {
      return await financialIntents.run(scope, async () => {
        if (!sameFinancialScope(scope)) throw new Error('FINANCIAL_INTENT_SCOPE_CHANGED');
        const createIntent = () => financialIntents.prepare(scope, draft, async () => {
          const body = await build();
          if (!sameFinancialScope(scope)) throw new Error('FINANCIAL_INTENT_SCOPE_CHANGED');
          return body;
        });
        let intent;
        try { intent = await createIntent(); }
        catch (error) {
          if (error.message !== 'FINANCIAL_INTENT_ALREADY_COMPLETED' || !sameFinancialScope(scope)) throw error;
          const confirmed = await confirmAction('Takroriy amal',
            'Aynan shu ishchi, miqdor va izoh bilan amal allaqachon saqlangan. Yangi alohida amalni boshlaysizmi?', 'Ha, yana yozish');
          if (!confirmed) { const cancelled = new Error('CANCELLED'); cancelled.code = 'CANCELLED'; throw cancelled; }
          const body = await build();
          if (!sameFinancialScope(scope)) throw new Error('FINANCIAL_INTENT_SCOPE_CHANGED');
          intent = financialIntents.acknowledge(scope, draft, body);
        }
        if (!sameFinancialScope(scope)) throw new Error('FINANCIAL_INTENT_SCOPE_CHANGED');
        financialIntents.attempt(scope, intent.body.operationId); // Persist before touching the network.
        try {
          const result = await request(`${API}/companies/${encodeURIComponent(scope.companyId)}/workers/${encodeURIComponent(workerId)}`,
            { method: 'PUT', body: intent.body });
          financialIntents.complete(scope, intent.body.operationId);
          return result;
        } catch (error) {
          financialIntents.reject(scope, intent.body.operationId, error.status);
          if (financialIntents.pending(scope)?.body?.operationId === intent.body.operationId)
            financialIntents.uncertain(scope, intent.body.operationId);
          throw error;
        }
      });
    } finally { financialInFlight.delete(key); }
  }

  function withQuery(route, values) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(values || {})) {
      if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
    }
    const suffix = query.toString();
    return suffix ? `${route}?${suffix}` : route;
  }

  const companyPanel = {
    companyId: '', periodId: '', periods: [], workers: [], payroll: [], parties: [], models: [],
    tickets: [], selectedWorker: null, selectedModel: null, workerFilter: 'all', partyFilter: 'active',
    workerQuery: '', pickMode: null, adjustType: 'AVANS', adjustReturn: 'home', modelsReturn: 'settings',
    rateDraft: null, dailyDate: '', lastSync: null,
    accTab: 'stock', accCatalog: null, accMovements: [], accStats: null, accAccessUsers: [],
    accSearch: '', accOnlyLow: false, accHistoryKind: '', accStatsDays: 30,
    accMoveKind: 'IN', accMoveOpId: null, accEditItem: null,
    devicePending: [], deviceApproved: [], deviceCompanies: [], deviceRejectTarget: null, deviceBusyId: ''
  };

  function isAccessoriesOnly() { return state.access?.role === 'ACCESSORIES_ONLY'; }

  const SUBSCREENS = new Set(['models', 'worker-detail', 'tickets', 'advance', 'advance-success', 'activations']);
  const nativeBackButton = Boolean(telegram?.BackButton && telegram?.isVersionAtLeast?.('6.1'));

  function currentScreen() { return document.querySelector('.co-screen.is-active')?.dataset.coScreen || 'home'; }
  function coText(tag, className, text) { return node(tag, className, text); }
  function coMoney(value) { return number(Math.round(Number(value) || 0)); }
  function signedMoney(value) { const amount = Number(value) || 0; return `${amount < 0 ? '−' : ''}${coMoney(Math.abs(amount))}`; }
  function coToast(message, kind = 'info') {
    const toastNode = byId('companyToast');
    if (!toastNode) return;
    toastNode.textContent = message;
    toastNode.classList.toggle('is-error', kind === 'error');
    toastNode.hidden = false;
    if (kind === 'error') haptic('error');
    window.clearTimeout(companyPanel.toastTimer);
    companyPanel.toastTimer = window.setTimeout(() => { toastNode.hidden = true; }, kind === 'error' ? 4500 : 3000);
  }
  function coShowScreen(name, tab = null) {
    for (const screen of document.querySelectorAll('.co-screen')) screen.classList.toggle('is-active', screen.dataset.coScreen === name);
    for (const button of document.querySelectorAll('.co-bottom-nav [data-co-tab]')) button.classList.toggle('selected', button.dataset.coTab === (tab || name));
    const isSubscreen = SUBSCREENS.has(name);
    const bottomNav = document.querySelector('.co-bottom-nav');
    if (bottomNav) bottomNav.hidden = isSubscreen;
    document.querySelector('.company-app')?.classList.toggle('co-subscreen-view', isSubscreen);
    byId('companyClose')?.classList.toggle('is-hidden', !isSubscreen || nativeBackButton);
    if (name !== 'workers') companyPanel.pickMode = null;
    const hint = byId('companyPickHint');
    if (hint) hint.hidden = !companyPanel.pickMode;
    if (telegram?.BackButton) {
      try { if (isSubscreen) telegram.BackButton.show(); else telegram.BackButton.hide(); } catch { }
    }
    haptic('select');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function leaveModelsIfAllowed() {
    if (currentScreen() !== 'models' || !rateDraftDirty()) return true;
    const ok = await confirmAction('Saqlanmagan narxlar', 'Kiritilgan narxlar saqlanmagan. Chiqib ketsangiz, ular yo‘qoladi.', 'Saqlamasdan chiqish');
    if (ok) resetRateDraft();
    return ok;
  }

  async function handleNavigateBack() {
    if (!byId('companyConfirmSheet').hidden) return closeSheet('companyConfirmSheet');
    if (!byId('companyAccItemSheet').hidden) return closeSheet('companyAccItemSheet');
    if (!byId('companyPeriodSheet').hidden) return closeSheet('companyPeriodSheet');
    if (!byId('companyModelSheet').hidden) return closeSheet('companyModelSheet');
    if (!byId('companyPriceSheet').hidden) return closeSheet('companyPriceSheet');
    if (!byId('companyExpenseSheet').hidden) return closeSheet('companyExpenseSheet');
    if (!byId('companyDeviceRejectSheet').hidden) return closeSheet('companyDeviceRejectSheet');
    const screen = currentScreen();
    if (screen === 'advance-success') {
      if (companyPanel.selectedWorker) openCompanyWorker(companyPanel.selectedWorker);
      else coShowScreen('home');
    } else if (screen === 'advance') {
      if (companyPanel.adjustReturn === 'worker-detail' && companyPanel.selectedWorker) coShowScreen('worker-detail', 'workers');
      else coShowScreen(companyPanel.adjustReturn || 'home');
    } else if (screen === 'tickets') coShowScreen('worker-detail', 'workers');
    else if (screen === 'worker-detail') coShowScreen('workers');
    else if (screen === 'activations') coShowScreen('settings');
    else if (screen === 'models') {
      if (await leaveModelsIfAllowed()) coShowScreen(companyPanel.modelsReturn, companyPanel.modelsReturn);
    } else if (!isAccessoriesOnly() && screen !== 'home') coShowScreen('home');
    else { try { telegram?.close?.(); } catch { } }
  }

  function enforceLightModeTheme() {
    try {
      document.documentElement.style.setProperty('color-scheme', 'light');
      telegram?.setHeaderColor?.('#ffffff');
      telegram?.setBackgroundColor?.('#f3f6fb');
    } catch { }
  }

  /* ---------- Sheets & confirmation ---------- */
  function openSheet(id) { const sheet = byId(id); if (sheet) sheet.hidden = false; }
  function closeSheet(id) { const sheet = byId(id); if (sheet) sheet.hidden = true; }
  let confirmResolver = null;
  function confirmAction(title, text, okLabel = 'Tasdiqlash') {
    if (confirmResolver) confirmResolver(false);
    setText('companyConfirmTitle', title);
    setText('companyConfirmText', text);
    setText('companyConfirmOk', okLabel);
    openSheet('companyConfirmSheet');
    haptic('warning');
    return new Promise((resolve) => { confirmResolver = resolve; });
  }
  function settleConfirm(value) {
    closeSheet('companyConfirmSheet');
    const resolve = confirmResolver;
    confirmResolver = null;
    if (resolve) resolve(value);
  }

  function selectedPeriod() { return companyPanel.periods.find((period) => period.periodId === companyPanel.periodId) || null; }
  function openPeriod() { return companyPanel.periods.find((period) => !period.isClosed) || null; }
  function payrollQuery() { return { companyId: companyPanel.companyId, ...(companyPanel.periodId ? { periodId: companyPanel.periodId } : {}) }; }
  const WORKER_FILTERS = ['all', 'positive', 'negative', 'unbound', 'inactive'];
  function companyWorkerFilterKey() {
    return `hisob.company.worker-filter.v1:${JSON.stringify([state.sessionActorId || '', companyPanel.companyId || '', companyPanel.periodId || ''])}`;
  }
  function restoreCompanyWorkerFilter() {
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(companyWorkerFilterKey()) || 'null');
      if (saved && typeof saved.query === 'string' && WORKER_FILTERS.includes(saved.filter)) {
        companyPanel.workerQuery = saved.query;
        companyPanel.workerFilter = saved.filter;
      } else {
        companyPanel.workerQuery = '';
        companyPanel.workerFilter = 'all';
      }
    } catch {
      companyPanel.workerQuery = '';
      companyPanel.workerFilter = 'all';
    }
    const search = byId('companyWorkerSearch');
    if (search) search.value = companyPanel.workerQuery;
    byId('companyWorkerFilters')?.querySelectorAll('button').forEach((item) => item.classList.toggle('selected', item.dataset.filter === companyPanel.workerFilter));
  }
  function saveCompanyWorkerFilter() {
    try { window.sessionStorage.setItem(companyWorkerFilterKey(), JSON.stringify({ query: companyPanel.workerQuery, filter: companyPanel.workerFilter })); }
    catch { /* Filtering remains available when session storage is blocked. */ }
  }
  async function loadCompanyCollection(route, companyId, resultKey, filters = {}) {
    const limit = 1000;
    const rows = [];
    let offset = 0;
    while (offset < 10000) {
      const result = await request(withQuery(route, { ...filters, companyId, limit, offset }));
      const page = result[resultKey] || [];
      rows.push(...page);
      if (page.length < limit || (Number.isFinite(Number(result.total)) && rows.length >= Number(result.total))) break;
      offset += page.length;
    }
    return rows;
  }

  function periodLabel(period) {
    let label = period.name || 'Davr';
    if (period.startDate && !label.includes('20')) label = `${String(period.startDate).slice(0, 4)} — ${label}`;
    return `${label}${period.isClosed ? ' · yopilgan' : ''}`;
  }
  function renderPeriodSelect() {
    const select = byId('companyPeriodSelect');
    select.replaceChildren();
    for (const period of companyPanel.periods) {
      const option = node('option', '', periodLabel(period));
      option.value = period.periodId;
      select.appendChild(option);
    }
    if (!companyPanel.periods.length) {
      const option = node('option', '', 'Davr mavjud emas'); option.value = ''; select.appendChild(option);
    }
    select.value = companyPanel.periodId;
  }

  async function startCompanyAdminApp(companyId) {
    if (companyPanel.companyId !== companyId) {
      Object.assign(companyPanel, { periodId: '', periods: [], workers: [], payroll: [], parties: [],
        models: [], tickets: [], workSummary: null, selectedWorker: null, selectedModel: null, pickMode: null,
        workerFilter: 'all', partyFilter: 'active', workerQuery: '', rateDraft: null, dailyDate: tashkentToday(),
        profit: null, orderPrices: null, priceSheet: null, expenseDraftId: null,
        accTab: 'stock', accCatalog: null, accMovements: [], accStats: null, accAccessUsers: [],
        accSearch: '', accOnlyLow: false, accHistoryKind: '', accStatsDays: 30,
        accMoveKind: 'IN', accMoveOpId: null, accEditItem: null });
    }
    companyPanel.companyId = companyId;
    const adminName = [state.user?.firstName || state.user?.first_name, state.user?.lastName || state.user?.last_name].filter(Boolean).join(' ');
    if (isAccessoriesOnly()) {
      const companies = await request(`${API}/companies`);
      const company = (companies?.companies || []).find((item) => item.companyId === companyId);
      const companyDisplayName = company?.companyName || companyId || 'Kompaniya';
      setText('companyBrandName', companyDisplayName);
      setText('companyBrandRole', adminName ? `${adminName} · Aksesuarlar` : 'Aksesuarlar');
      await loadAccessoriesData({ loadAccess: false });
      return;
    }
    const [companies, periods] = await Promise.all([
      request(`${API}/companies`),
      request(`${API}/companies/${encodeURIComponent(companyId)}/periods`)
    ]);
    const company = (companies?.companies || []).find((item) => item.companyId === companyId);
    const companyDisplayName = company?.companyName || companyId || 'Kompaniya';
    setText('companyBrandName', companyDisplayName);
    setText('companyBrandRole', adminName ? `${adminName} · Admin` : 'Admin');
    setText('companySettingsName', companyDisplayName);
    setText('companySettingsAdmin', adminName ? `Administrator: ${adminName}` : 'Administrator');
    const licenseActive = Boolean(company?.activationConfigured && company?.activationActive);
    const licenseText = company?.activationConfigured ? (licenseActive ? 'Faol' : 'Nofaol') : 'Sozlanmagan';
    setText('companyLicenseStatus', company?.activationConfigured ? (licenseActive ? 'Dastur litsenziyasi amal qilmoqda' : 'Litsenziya muddati tugagan') : 'Litsenziya sozlanmagan');
    setText('companyLicenseBadge', licenseText);
    byId('companyLicenseBadge')?.classList.toggle('is-good', licenseActive);
    byId('companyLicenseBadge')?.classList.toggle('is-bad', Boolean(company?.activationConfigured && !licenseActive));
    void refreshWorkerBotStatus();
    companyPanel.periods = periods.periods || [];
    companyPanel.periodId = openPeriod()?.periodId || companyPanel.periods[0]?.periodId || '';
    restoreCompanyWorkerFilter();
    renderPeriodSelect();
    await loadCompanyAdminData({ throwOnError: true });
    void loadDailyReport();
  }

  async function loadCompanyAdminData({ throwOnError = false } = {}) {
    const { companyId, periodId } = companyPanel;
    const version = companyPanel.dataLoadVersion = (companyPanel.dataLoadVersion || 0) + 1;
    const token = state.sessionToken;
    const actor = state.sessionActorId;
    const isCurrent = () => companyPanel.companyId === companyId && companyPanel.periodId === periodId
      && companyPanel.dataLoadVersion === version && state.sessionToken === token && state.sessionActorId === actor;
    try {
      // Ticket entries are the largest collection; the home screen does not wait for them.
      const ticketsPromise = loadCompanyCollection(`${API}/tickets`, companyId, 'tickets', { periodId });
      ticketsPromise.catch(() => { /* Reported when awaited below. */ });
      const [payrollRes, workers, parties, models, summaryRes] = await Promise.all([
        request(withQuery(`${API}/payroll`, payrollQuery())),
        loadCompanyCollection(`${API}/workers`, companyId, 'workers'),
        loadCompanyCollection(`${API}/parties`, companyId, 'parties'),
        loadCompanyCollection(`${API}/models`, companyId, 'models'),
        // Server-side totals; if unavailable, figures fall back to the loaded entries.
        periodId ? request(withQuery(`${API}/work-summary`, { companyId, periodId })).catch(() => null) : null
      ]);
      if (!isCurrent()) return;
      const summary = summaryRes?.summary;
      companyPanel.workSummary = summary && summary.companyId === companyId && summary.periodId === periodId ? summary : null;
      companyPanel.payroll = payrollRes.payroll?.workers || [];
      const payrollMap = new Map(companyPanel.payroll.map((worker) => [String(worker.workerId), worker]));
      companyPanel.workers = workers.map((worker) => ({ ...worker, ...(payrollMap.get(String(worker.workerId)) || {}) }));
      companyPanel.parties = parties;
      companyPanel.models = models;
      const ticketsKey = `${companyId}:${periodId}`;
      if (companyPanel.ticketsKey !== ticketsKey) { companyPanel.tickets = []; companyPanel.ticketsLoading = true; }
      renderCompanyHome(payrollRes.payroll || {});
      renderCompanyWorkers();
      renderCompanyParties();
      renderCompanyModels();
      let tickets;
      try { tickets = await ticketsPromise; }
      catch (error) {
        // The rest of the panel is already usable; only operation-based figures stay unknown.
        if (!isCurrent()) return;
        companyPanel.ticketsLoading = false;
        renderCompanyParties();
        coToast(`Operatsiyalar olinmadi: ${errorText(error)}`, 'error');
        return;
      }
      if (!isCurrent()) return;
      companyPanel.tickets = tickets;
      companyPanel.ticketsKey = ticketsKey;
      companyPanel.ticketsLoading = false;
      renderCompanyParties();
      renderCompanyModels();
      if (typeof onCompanyDataLoaded === 'function') onCompanyDataLoaded();
    } catch (error) {
      if (!isCurrent()) return;
      if (throwOnError) throw error;
      coToast(`Ma’lumotlar olinmadi: ${errorText(error)}`, 'error');
    }
  }

  function renderCompanyHome(payroll) {
    const workers = companyPanel.payroll;
    const sum = (key) => workers.reduce((total, worker) => total + Number(worker[key] || 0), 0);
    setText('companyNet', coMoney(sum('net')));
    setText('companyGross', coMoney(sum('gross')));
    setText('companyAdvance', coMoney(sum('avans')));
    setText('companyFine', coMoney(sum('jarima')));
    setText('companyStaj', coMoney(sum('staj')));
    const activeWorkerCount = companyPanel.workers.filter((worker) => !worker?.status || worker.status === 'ACTIVE').length || workers.length;
    const periodPieces = companyPanel.workSummary?.period
      ? Number(companyPanel.workSummary.period.qty || 0)
      : (() => {
          const uniquePattas = new Map();
          for (const ticket of companyPanel.tickets || []) {
            if (!isTicketInSelectedPeriod(ticket)) continue;
            const pattaKey = ticket.ticketId || `${ticket.partyRecordId || ticket.partyNumber || ''}:${ticket.pattaNumber}`;
            if (!uniquePattas.has(pattaKey)) uniquePattas.set(pattaKey, Number(ticket.ticketQty ?? ticket.quantity ?? 0));
          }
          let qty = 0;
          for (const pattaQty of uniquePattas.values()) qty += pattaQty;
          return qty;
        })();
    setText('companyWorkerCount', `${number(activeWorkerCount)} ta ishchi · ${number(periodPieces)} dona ish`);
    const warning = payrollWarning(workers, payroll).replace(/^ · /, '');
    const notice = byId('companyAccountingNotice');
    if (notice) { notice.textContent = warning; notice.hidden = !warning; }
    const period = selectedPeriod();
    const select = byId('companyPeriodSelect');
    if (period && select) select.value = period.periodId;
    const missing = modelsMissingRates();
    const priceWarning = byId('companyPriceWarning');
    if (priceWarning) priceWarning.hidden = missing.length === 0;
    setText('companyWarningTitle', `${missing.length} ta modelda narx to‘liq emas`);
    setText('companyWarningSubtitle', 'Bu ishlar summasi hisoblanmagan');
    setText('companyMissingPrices', missing.length
      ? `${companyPanel.models.length} ta model · ${missing.length} tasida narx yo‘q`
      : `${companyPanel.models.length} ta model · narxlar to‘liq`);
    const open = (companyPanel.periods || []).find((item) => !item.isClosed);
    setText('companySettingsPeriod', open ? `Joriy ochiq davr: ${open.name}` : 'Ochiq davr yo‘q');
  }

  function modelsMissingRates() {
    return companyPanel.models.filter((model) => !model.operations?.length || model.operations.some((operation) => !(Number(operation.rate) > 0)));
  }

  function onCompanyDataLoaded() {
    companyPanel.lastSync = new Date();
    const time = new Intl.DateTimeFormat('uz-UZ', { timeZone: 'Asia/Tashkent', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(companyPanel.lastSync);
    setText('companyLastSync', `Oxirgi yangilanish: ${time}`);
    if (companyPanel.selectedWorker) {
      const fresh = companyPanel.workers.find((worker) => String(worker.workerId) === String(companyPanel.selectedWorker.workerId));
      if (fresh) {
        companyPanel.selectedWorker = fresh;
        if (currentScreen() === 'worker-detail') renderCompanyWorkerDetail(fresh);
      }
    }
  }

  function workerMatchesFilter(worker, filter) {
    if (filter === 'inactive') return worker.status !== 'ACTIVE';
    if (worker.status !== 'ACTIVE' && filter !== 'all') return false;
    if (filter === 'positive') return Number(worker.avans || 0) > 0;
    if (filter === 'negative') return Number(worker.net || 0) < 0;
    if (filter === 'unbound') return !worker.binding;
    return true;
  }

  function renderCompanyWorkers() {
    const host = byId('companyWorkers');
    host.replaceChildren();
    const q = companyPanel.workerQuery.trim().toLocaleLowerCase();
    const filter = companyPanel.pickMode ? 'all' : companyPanel.workerFilter;
    const workers = companyPanel.workers.filter((worker) => {
      if (companyPanel.pickMode && worker.status !== 'ACTIVE') return false;
      return workerMatchesFilter(worker, filter)
        && (!q || String(worker.workerId).includes(q) || String(worker.name || '').toLocaleLowerCase().includes(q));
    });
    const activeCount = companyPanel.workers.filter((worker) => worker.status === 'ACTIVE').length;
    const narrowed = Boolean(q) || filter !== 'all' || Boolean(companyPanel.pickMode);
    setText('companyWorkerCaption', narrowed ? `${workers.length} ta topildi` : `${activeCount} faol · ${companyPanel.workers.length} jami`);
    if (!workers.length) {
      host.appendChild(coText('p', 'co-empty', q ? `“${companyPanel.workerQuery.trim()}” bo‘yicha ishchi topilmadi.` : 'Bu filtrda ishchi yo‘q.'));
      return;
    }
    for (const worker of workers) {
      const name = worker.name || `Ishchi #${worker.workerId}`;
      const row = coText('button', `co-worker-row${worker.status !== 'ACTIVE' ? ' is-inactive' : ''}`);
      row.type = 'button';
      row.setAttribute('aria-label', `${name} hisoboti`);
      row.addEventListener('click', () => {
        if (companyPanel.pickMode) {
          const type = companyPanel.pickMode;
          companyPanel.pickMode = null;
          openCompanyAdvance(worker, type, 'home');
        } else {
          openCompanyWorker(worker);
        }
      });
      row.appendChild(coText('span', 'co-avatar', initials(name)));

      const left = coText('span', 'co-worker-left');
      left.appendChild(coText('strong', 'co-worker-name', name));
      const sub = coText('span', 'co-worker-sub');
      sub.appendChild(coText('span', '', `ID ${worker.workerId} · ${number(worker.pieces || 0)} dona`));
      const net = Number(worker.net || 0);
      if (worker.status !== 'ACTIVE') sub.appendChild(coText('span', 'co-badge', 'Nofaol'));
      else if (payrollIncomplete(worker)) sub.appendChild(coText('span', 'co-badge amber', 'Tasdiqlanmagan'));
      else if (net < 0) sub.appendChild(coText('span', 'co-badge red', 'Manfiy'));
      else if (Number(worker.avans || 0) > 0) sub.appendChild(coText('span', 'co-badge blue', 'Avansli'));
      if (!worker.binding && worker.status === 'ACTIVE') sub.appendChild(coText('span', 'co-badge', 'Telegram yo‘q'));
      left.appendChild(sub);
      row.appendChild(left);

      row.appendChild(coText('strong', `co-worker-amount${net < 0 ? ' negative' : net === 0 ? ' zero' : ''}`, signedMoney(net)));
      host.appendChild(row);
    }
  }

  function isPartyClosed(party) {
    if (!party) return false;
    const status = String(party.status || '').trim().toUpperCase();
    if (status === 'CLOSED') return true;
    if (party.closedAt || party.closed_at) return true;
    if (party.isClosed === true || party.is_closed === 1 || party.is_closed === true) return true;
    return false;
  }

  // Figures shown as "…" only while neither server totals nor entries are available.
  function workFiguresPending() {
    return !companyPanel.workSummary && Boolean(companyPanel.ticketsLoading);
  }

  function getPartiesTicketMetrics(partiesList) {
    const summary = companyPanel.workSummary;
    if (summary) {
      const byParty = new Map((summary.parties || []).map((row) => [String(row.partyRecordId), row]));
      let totalPatta = 0; let totalWork = 0; let enteredPatta = 0; let enteredWork = 0;
      for (const p of partiesList) {
        totalPatta += Number(p.pattaCount || 0);
        totalWork += Number(p.totalIshSoni ?? p.ishSoni ?? 0);
        const row = byParty.get(String(p.partyRecordId));
        if (row) { enteredPatta += Number(row.pattaCount || 0); enteredWork += Number(row.qty || 0); }
      }
      return { totalPatta, totalWork, enteredPatta, enteredWork };
    }
    const partyIdSet = new Set();
    const partyNumSet = new Set();
    let totalPatta = 0;
    let totalWork = 0;
    for (const p of partiesList) {
      if (p.partyRecordId) partyIdSet.add(String(p.partyRecordId));
      if (p.partyNumber != null) partyNumSet.add(String(p.partyNumber));
      totalPatta += Number(p.pattaCount || 0);
      totalWork += Number(p.totalIshSoni ?? p.ishSoni ?? 0);
    }
    const uniquePattas = new Map();
    for (const ticket of companyPanel.tickets) {
      const pId = ticket.partyRecordId ? String(ticket.partyRecordId) : '';
      const pNum = ticket.partyNumber != null ? String(ticket.partyNumber) : '';
      if ((pId && partyIdSet.has(pId)) || (pNum && partyNumSet.has(pNum))) {
        const pattaKey = `${pId || pNum}:${ticket.pattaNumber}`;
        if (!uniquePattas.has(pattaKey)) uniquePattas.set(pattaKey, Number(ticket.ticketQty ?? ticket.quantity ?? 0));
      }
    }
    let enteredPatta = uniquePattas.size;
    let enteredWork = 0;
    for (const qty of uniquePattas.values()) enteredWork += qty;
    return { totalPatta, totalWork, enteredPatta, enteredWork };
  }

  function groupPartiesList(partiesList) {
    const grouped = new Map();
    for (const party of partiesList) {
      const key = party.modelId || party.modelName || party.partyRecordId;
      const group = grouped.get(key) || { modelId: party.modelId, modelName: party.modelName, partyNumber: party.partyNumber, parties: [] };
      group.parties.push(party);
      grouped.set(key, group);
    }
    return [...grouped.values()];
  }

  function findModel(key, name) {
    const keyStr = String(key || '').trim().toLowerCase();
    const nameStr = String(name || '').trim().toLowerCase();
    return companyPanel.models.find((m) =>
      (m.modelId && String(m.modelId).toLowerCase() === keyStr)
      || (m.name && (m.name.trim().toLowerCase() === keyStr || (nameStr && m.name.trim().toLowerCase() === nameStr)))) || null;
  }

  function createPartyCard(group, metrics, isClosed) {
    const card = coText('article', 'co-party-row');
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-label', `${group.modelName || group.modelId} statistikasi`);
    const open = () => openCompanyModelSheet(group.modelId || group.modelName, group, metrics);
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });

    const head = coText('div', 'co-party-head');
    const titleWrap = coText('div', 'co-party-title-wrap');
    titleWrap.appendChild(coText('strong', 'co-party-name', group.modelName || group.modelId || `№ ${group.partyNumber}`));
    const model = findModel(group.modelId, group.modelName);
    const modelPrice = Array.isArray(model?.operations) ? model.operations.reduce((sum, op) => sum + (Number(op?.rate) || 0), 0) : 0;
    if (modelPrice > 0) titleWrap.appendChild(coText('span', 'co-party-rate', `${number(modelPrice)} so‘m`));
    head.appendChild(titleWrap);
    head.appendChild(coText('span', 'co-badge green co-party-count', `${number(group.parties.length)} partiya`));
    card.appendChild(head);

    const meta = coText('div', 'co-party-meta');
    const entered = (value) => (workFiguresPending() ? '…' : number(value));
    meta.appendChild(coText('span', '', `Patta ${entered(metrics.enteredPatta)} / ${number(metrics.totalPatta)}`));
    meta.appendChild(coText('span', '', `Ish ${entered(metrics.enteredWork)} / ${number(metrics.totalWork)} dona`));
    card.appendChild(meta);

    const progress = coText('div', 'co-progress'); const fill = coText('i');
    const pct = metrics.totalPatta > 0 ? Math.min(100, Math.round((metrics.enteredPatta / metrics.totalPatta) * 100)) : 0;
    fill.style.width = `${pct}%`;
    progress.appendChild(fill); card.appendChild(progress);
    return card;
  }

  function renderCompanyParties() {
    const host = byId('companyParties');
    const homeHost = byId('companyHomeParties');
    host?.replaceChildren();
    homeHost?.replaceChildren();
    const active = companyPanel.parties.filter((party) => !isPartyClosed(party));
    const closed = companyPanel.parties.filter((party) => isPartyClosed(party));
    const chips = byId('companyPartyFilters');
    if (chips) {
      const activeButton = chips.querySelector('[data-filter="active"]');
      const closedButton = chips.querySelector('[data-filter="closed"]');
      if (activeButton) activeButton.textContent = `Faol · ${active.length}`;
      if (closedButton) closedButton.textContent = `Yopilgan · ${closed.length}`;
    }
    const isClosedFilter = companyPanel.partyFilter === 'closed';
    const list = isClosedFilter ? closed : active;
    const topMetrics = getPartiesTicketMetrics(list, isClosedFilter);

    const entered = (value) => (workFiguresPending() ? '…' : number(value));
    byId('companyPattaDone')?.replaceChildren(
      coText('span', '', entered(topMetrics.enteredPatta)), document.createTextNode(' '),
      coText('small', '', `/ ${number(topMetrics.totalPatta)}`));
    byId('companyWorkDone')?.replaceChildren(
      coText('span', '', entered(topMetrics.enteredWork)), document.createTextNode(' '),
      coText('small', '', `/ ${number(topMetrics.totalWork)} dona`));

    if (host) {
      const groups = groupPartiesList(list).slice(0, 100);
      if (!groups.length) host.appendChild(coText('p', 'co-empty', isClosedFilter ? 'Yopilgan partiyalar yo‘q.' : 'Faol partiyalar yo‘q.'));
      for (const group of groups) host.appendChild(createPartyCard(group, getPartiesTicketMetrics(group.parties), isClosedFilter));
    }
    if (homeHost) {
      const groups = groupPartiesList(active);
      if (!groups.length) homeHost.appendChild(coText('p', 'co-empty', 'Faol partiyalar yo‘q.'));
      for (const group of groups.slice(0, 3)) homeHost.appendChild(createPartyCard(group, getPartiesTicketMetrics(group.parties), false));
    }
  }

  function setTavofut(id, value) {
    const target = byId(id);
    if (!target) return;
    target.textContent = `${value > 0 ? '+' : ''}${value < 0 ? '−' : ''}${number(Math.abs(value))} so‘m`;
    target.className = value > 0 ? 'tone-green' : value < 0 ? 'tone-red' : '';
  }

  function openCompanyModelSheet(modelKey, group = null, partyMetrics = null) {
    const model = findModel(modelKey, group?.modelName) || {
      modelId: group?.modelId || String(modelKey || ''),
      name: group?.modelName || String(modelKey || 'Model'),
      operations: []
    };
    const stats = getModelMonthStats(model);
    const period = selectedPeriod();
    setText('companySheetModelName', model.name || 'Model');
    setText('companySheetPeriodName', period?.name ? `${period.name} statistikasi` : 'Shu davr statistikasi');
    setText('companySheetModelPrice', `${number(stats.modelPrice)} so‘m`);
    setText('companySheetSewnQty', `${number(stats.piecesSewn)} dona`);
    setText('companySheetTotalAmount', `${number(stats.totalAmount)} so‘m`);
    setTavofut('companySheetTavofut', stats.tavofut);

    const metaHost = byId('companySheetPartyMeta');
    metaHost.replaceChildren();
    if (group?.parties) metaHost.appendChild(coText('span', 'co-badge green', `${number(group.parties.length)} partiya`));
    if (partyMetrics) {
      metaHost.appendChild(coText('span', 'co-badge', `Patta ${number(partyMetrics.enteredPatta)} / ${number(partyMetrics.totalPatta)}`));
      metaHost.appendChild(coText('span', 'co-badge', `Ish ${number(partyMetrics.enteredWork)} / ${number(partyMetrics.totalWork)} dona`));
    }
    const goBtn = byId('companySheetGoModel');
    goBtn.hidden = !model.modelId || !companyPanel.models.some((item) => item.modelId === model.modelId);
    goBtn.onclick = () => {
      closeSheet('companyModelSheet');
      openModels(model, currentScreen());
    };
    openSheet('companyModelSheet');
  }

  function isTicketInSelectedPeriod(ticket) {
    const period = selectedPeriod();
    if (!period) return true;
    if (ticket.periodId) return ticket.periodId === period.periodId;
    if (ticket.effectiveAt) {
      const ticketDate = String(ticket.effectiveAt).slice(0, 10);
      const start = period.startDate ? String(period.startDate).slice(0, 10) : '';
      const end = period.endDate ? String(period.endDate).slice(0, 10) : '';
      if (start && ticketDate < start) return false;
      if (end && ticketDate > end) return false;
      return true;
    }
    return true;
  }

  function getPayrollModelEarnings(modelId, modelName) {
    const workers = companyPanel.payroll || [];
    if (!workers.some((w) => w && typeof w.models_breakdown === 'object' && w.models_breakdown !== null)) {
      return null;
    }
    let total = 0;
    const normalizedName = modelName ? String(modelName).trim().toLowerCase() : '';
    for (const worker of workers) {
      const breakdown = worker?.models_breakdown;
      if (!breakdown) continue;
      if (modelId && breakdown[modelId]) {
        total += Number(breakdown[modelId].earnings || 0);
        continue;
      }
      if (normalizedName) {
        for (const item of Object.values(breakdown)) {
          if (item?.name && String(item.name).trim().toLowerCase() === normalizedName) {
            total += Number(item.earnings || 0);
          }
        }
      }
    }
    return total;
  }

  function getModelMonthStats(model) {
    if (!model) return { piecesSewn: 0, enteredPattasCount: 0, totalAmount: 0, modelPrice: 0, tavofut: 0 };
    const modelId = model.modelId;
    const modelName = model.name;
    const operations = Array.isArray(model.operations) ? model.operations : [];
    const modelPrice = operations.reduce((sum, op) => sum + (Number(op?.rate) || 0), 0);
    const payrollEarnings = getPayrollModelEarnings(modelId, modelName);
    const isClosedPeriod = Boolean(selectedPeriod()?.isClosed);
    const summaryRow = companyPanel.workSummary?.models?.find((row) => row.modelId === modelId);
    if (companyPanel.workSummary) {
      const piecesSewn = Number(summaryRow?.qty || 0);
      let totalAmount = payrollEarnings != null ? payrollEarnings : 0;
      if (payrollEarnings == null) {
        for (const op of summaryRow?.operations || []) {
          const currentOp = operations.find((o) => o.name === op.name);
          const currentRate = currentOp?.rate != null ? Number(currentOp.rate) : null;
          totalAmount += !isClosedPeriod && currentRate != null
            ? Number(op.qty || 0) * currentRate
            : Number(op.amount || 0) + Number(op.unpricedQty || 0) * Number(currentRate || 0);
        }
      }
      return { piecesSewn, enteredPattasCount: Number(summaryRow?.pattaCount || 0), totalAmount, modelPrice, tavofut: (modelPrice * piecesSewn) - totalAmount };
    }
    const ticketsForModel = companyPanel.tickets.filter((t) =>
      ((modelId && t.modelId === modelId) || (modelName && t.modelName === modelName)) && isTicketInSelectedPeriod(t));
    const uniquePattas = new Map();
    for (const ticket of ticketsForModel) {
      const pattaKey = ticket.ticketId || `${ticket.partyRecordId || ticket.partyNumber || ''}:${ticket.pattaNumber}`;
      if (!uniquePattas.has(pattaKey)) uniquePattas.set(pattaKey, Number(ticket.ticketQty ?? ticket.quantity ?? 0));
    }
    let piecesSewn = 0;
    for (const qty of uniquePattas.values()) piecesSewn += qty;
    let totalAmount = payrollEarnings != null ? payrollEarnings : 0;
    if (payrollEarnings == null) {
      for (const entry of ticketsForModel) {
        const opRate = operations.find((o) => o.name === entry.operation)?.rate;
        const rate = !isClosedPeriod && opRate != null
          ? Number(opRate)
          : (entry.rate != null ? Number(entry.rate) : Number(opRate || 0));
        totalAmount += Number(entry.quantity || 0) * rate;
      }
    }
    return { piecesSewn, enteredPattasCount: uniquePattas.size, totalAmount, modelPrice, tavofut: (modelPrice * piecesSewn) - totalAmount };
  }

  function getCompanyModelsSummary() {
    const list = [];
    let totalPieces = 0;
    let totalAmount = 0;
    for (const model of companyPanel.models) {
      const stats = getModelMonthStats(model);
      list.push({ model, modelId: model.modelId, name: model.name || model.modelId || 'Noma’lum model', ...stats });
      totalPieces += stats.piecesSewn;
      totalAmount += stats.totalAmount;
    }
    return { list, totalPieces, totalAmount };
  }

  /* ---------- Models & rates (edits stay in a draft until saved) ---------- */
  function resetRateDraft() {
    const model = companyPanel.selectedModel;
    companyPanel.rateDraft = model ? { modelId: model.modelId, rates: (model.operations || []).map((op) => (op.rate == null ? null : Number(op.rate))) } : null;
  }
  function draftRates() {
    const model = companyPanel.selectedModel;
    if (!model) return [];
    if (!companyPanel.rateDraft || companyPanel.rateDraft.modelId !== model.modelId) resetRateDraft();
    return companyPanel.rateDraft.rates;
  }
  function rateDraftDirty() {
    const model = companyPanel.selectedModel;
    if (!model || !companyPanel.rateDraft || companyPanel.rateDraft.modelId !== model.modelId) return false;
    return (model.operations || []).some((op, index) => (op.rate == null ? null : Number(op.rate)) !== companyPanel.rateDraft.rates[index]);
  }

  function openModels(model, returnTo) {
    companyPanel.modelsReturn = ['home', 'settings', 'parties'].includes(returnTo) ? returnTo : 'settings';
    if (model) companyPanel.selectedModel = companyPanel.models.find((item) => item.modelId === model.modelId) || companyPanel.selectedModel;
    else if (!companyPanel.selectedModel) companyPanel.selectedModel = modelsMissingRates()[0] || companyPanel.models[0] || null;
    resetRateDraft();
    renderCompanyModels();
    coShowScreen('models', companyPanel.modelsReturn);
  }

  function renderCompanyModels() {
    const choices = byId('companyModelChoices');
    choices.replaceChildren();
    const previousModelId = companyPanel.selectedModel?.modelId;
    companyPanel.selectedModel = companyPanel.models.find((model) => model.modelId === previousModelId) || companyPanel.models[0] || null;
    const missingIds = new Set(modelsMissingRates().map((model) => model.modelId));
    for (const model of companyPanel.models) {
      const label = `${missingIds.has(model.modelId) ? '• ' : ''}${model.name || model.modelId}`;
      const button = coText('button', model.modelId === companyPanel.selectedModel?.modelId ? 'selected' : '', label);
      button.type = 'button';
      button.addEventListener('click', () => selectCompanyModel(model));
      choices.appendChild(button);
    }
    renderModelsBreakdown();
    renderCompanyModelDetail();
  }

  function renderModelsBreakdown() {
    const { list, totalPieces, totalAmount } = getCompanyModelsSummary();
    setText('companyModelsBreakdownPeriod', (selectedPeriod()?.name || 'Shu davr').toUpperCase());
    setText('companyModelsTotalPieces', `${number(totalPieces)} dona`);
    setText('companyModelsTotalAmount', `${number(totalAmount)} so‘m`);
    const host = byId('companyModelsBreakdown');
    host.replaceChildren();
    if (!list.length) { host.appendChild(coText('p', 'co-empty', 'Modellar mavjud emas.')); return; }
    for (const item of [...list].sort((a, b) => b.piecesSewn - a.piecesSewn)) {
      const row = coText('button', `co-breakdown-row${item.modelId === companyPanel.selectedModel?.modelId ? ' is-selected' : ''}`);
      row.type = 'button';
      row.append(coText('span', '', item.name), coText('span', '', `${number(item.piecesSewn)} dona`), coText('span', '', `${number(item.totalAmount)} so‘m`));
      row.addEventListener('click', () => { selectCompanyModel(item.model); window.scrollTo({ top: 0, behavior: 'smooth' }); });
      host.appendChild(row);
    }
  }

  async function selectCompanyModel(model) {
    if (model?.modelId === companyPanel.selectedModel?.modelId) return;
    if (rateDraftDirty() && !await confirmAction('Saqlanmagan narxlar', 'Joriy modeldagi o‘zgarishlar saqlanmagan. Boshqa modelga o‘tsangiz, ular yo‘qoladi.', 'Saqlamasdan o‘tish')) return;
    companyPanel.selectedModel = model;
    resetRateDraft();
    renderCompanyModels();
  }

  function renderCompanyModelDetail() {
    const model = companyPanel.selectedModel;
    const host = byId('companyOperations');
    host.replaceChildren();
    if (!model) {
      setText('companyModelName', 'Model topilmadi');
      host.appendChild(coText('p', 'co-empty', 'Desktop dasturda model qo‘shilgach, shu yerda narx qo‘yishingiz mumkin.'));
      updateRateSummary();
      return;
    }
    setText('companyModelName', model.name || model.modelId);
    const operations = model.operations || [];
    const rates = draftRates();
    setText('companyOperationCount', operations.length);
    if (!operations.length) host.appendChild(coText('p', 'co-empty', 'Bu modelda operatsiyalar yo‘q.'));
    operations.forEach((operation, index) => {
      const row = coText('div', 'co-operation-row');
      row.appendChild(coText('strong', '', operation.name || `Operatsiya ${index + 1}`));
      const inputWrap = coText('div', 'co-rate-input-wrap');
      const input = document.createElement('input');
      input.type = 'number'; input.inputMode = 'numeric'; input.min = '0'; input.step = '1'; input.placeholder = 'Narx';
      input.value = rates[index] == null ? '' : String(rates[index]);
      input.setAttribute('aria-label', `${operation.name || 'Operatsiya'} narxi`);
      const syncRow = () => {
        const saved = operation.rate == null ? null : Number(operation.rate);
        inputWrap.classList.toggle('is-changed', saved !== rates[index]);
        row.classList.toggle('is-missing', !(Number(rates[index]) > 0));
      };
      input.addEventListener('focus', () => inputWrap.classList.add('is-focused'));
      input.addEventListener('blur', () => inputWrap.classList.remove('is-focused'));
      input.addEventListener('input', () => {
        rates[index] = input.value.trim() === '' ? null : Number(input.value);
        syncRow();
        updateRateSummary();
      });
      syncRow();
      inputWrap.append(input, coText('span', 'co-rate-suffix', 'so‘m'));
      row.appendChild(inputWrap);
      host.appendChild(row);
    });
    const stats = getModelMonthStats(model);
    setText('companyModelSewnQty', `${number(stats.piecesSewn)} dona`);
    setText('companyModelTotalAmount', `${number(stats.totalAmount)} so‘m`);
    setTavofut('companyModelTavofut', stats.tavofut);
    updateRateSummary();
  }

  function updateRateSummary() {
    const rates = draftRates();
    const priced = rates.filter((rate) => Number(rate) > 0).length;
    const total = rates.reduce((sum, rate) => sum + (Number(rate) || 0), 0);
    const hasAllRates = rates.length > 0 && priced === rates.length;
    setText('companyRateProgress', `${priced} / ${rates.length} narx kiritildi`);
    setText('companyRateTotal', `Model narxi: ${coMoney(total)} so‘m`);
    const statusNode = byId('companyModelStatus');
    statusNode.textContent = hasAllRates ? 'Narx to‘liq' : 'Narx yo‘q';
    statusNode.classList.toggle('has-rates', hasAllRates);
    byId('companyRateProgressFill').style.width = `${rates.length ? priced / rates.length * 100 : 0}%`;
    const dirty = rateDraftDirty();
    byId('companyRatesDirty').hidden = !dirty;
    byId('companySaveRates').disabled = !dirty;
  }

  /* ---------- Worker detail ---------- */
  function workerTickets(worker) {
    return companyPanel.tickets
      .filter((ticket) => String(ticket.workerId) === String(worker?.workerId) && isTicketInSelectedPeriod(ticket))
      .sort((a, b) => String(b.effectiveAt || '').localeCompare(String(a.effectiveAt || '')));
  }

  function openCompanyWorker(worker) {
    if (!worker) return;
    companyPanel.selectedWorker = worker;
    renderCompanyWorkerDetail(worker);
    coShowScreen('worker-detail', 'workers');
  }

  function renderCompanyWorkerDetail(worker) {
    const name = worker.name || `Ishchi #${worker.workerId}`;
    const active = worker.status === 'ACTIVE';
    setText('companyDetailName', name);
    setText('companyDetailAvatar', initials(name));
    byId('companyDetailBadges').replaceChildren(
      coText('span', 'co-badge', `ID ${worker.workerId}`),
      coText('span', `co-badge ${active ? 'green' : 'red'}`, active ? 'Faol' : 'Nofaol'),
      coText('span', `co-badge ${worker.binding ? 'blue' : ''}`, worker.binding ? `Telegram${worker.binding.username ? ` @${worker.binding.username}` : ' ulangan'}` : 'Telegram ulanmagan')
    );
    setText('companyDetailMonth', `Sof summa · ${selectedPeriod()?.name || 'Davr'}`);
    setText('companyDetailNet', payrollAmount(worker, signedMoney(worker.net || 0)));
    setText('companyDetailGross', coMoney(worker.gross || 0));
    setText('companyDetailPieces', `${number(worker.pieces || 0)} dona`);
    const deduction = (id, value) => {
      const amount = Number(value || 0);
      setText(id, amount > 0 ? `−${coMoney(amount)}` : '—');
      byId(id)?.classList.toggle('co-muted-dash', !(amount > 0));
    };
    deduction('companyDetailAdvanceAmount', worker.avans);
    deduction('companyDetailFine', worker.jarima);
    const notes = [];
    if (payrollIncomplete(worker)) notes.push(`Hisob to‘liq emas: ${number(worker.unknownEntryCount || 0)} ta ish narxi noma’lum. Summa yakuniy emas.`);
    if (Number(worker.foiz || 0) > 0) notes.push(`Ishbay summadan 1% ushlanma: ${coMoney(worker.foiz)} so‘m.`);
    if (Number(worker.staj || 0) > 0) notes.push(`Doimiy staj ushlanmasi: ${coMoney(worker.staj)} so‘m.`);
    const notice = byId('companyDetailNotice');
    notice.textContent = notes.join(' ');
    notice.hidden = !notes.length;

    byId('companyDetailAdvance').disabled = !active;
    byId('companyDetailFineBtn').disabled = !active;

    const tickets = workerTickets(worker);
    setText('companyDetailTicketCount', tickets.length);
    byId('companyAllTickets').hidden = tickets.length <= 3;
    const host = byId('companyWorkerTickets');
    host.replaceChildren();
    for (const ticket of tickets.slice(0, 3)) host.appendChild(companyTicketCard(ticket));
    if (!tickets.length) host.appendChild(coText('p', 'co-empty', 'Bu davrda operatsiya yo‘q.'));

    const unbind = byId('companyDetailUnbind');
    unbind.hidden = !worker.binding;
    setText('companyDetailBinding', worker.binding
      ? `${worker.binding.username ? `@${worker.binding.username} · ` : ''}ID ${worker.binding.telegramId}`
      : '');
    setText('companyDetailStatusTitle', active ? 'Nofaol qilish' : 'Faollashtirish');
    setText('companyDetailStatusSub', active ? 'Ishchi ro‘yxatda qoladi, unga yangi amal yozilmaydi' : 'Ishchini qayta faol holatga qaytarish');
    const statusIcon = byId('companyDetailStatus').querySelector('i');
    if (statusIcon) statusIcon.className = active ? 'red' : 'green';
  }

  function coTicketDate(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const parts = new Intl.DateTimeFormat('uz-UZ', {
      timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date);
    const fields = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${fields.day}.${fields.month} ${fields.hour}:${fields.minute}`;
  }
  function resolveTicketRate(ticket) {
    if (!selectedPeriod()?.isClosed) {
      const model = companyPanel.models.find((m) => (ticket.modelId && m.modelId === ticket.modelId)
        || (ticket.modelName && m.name === ticket.modelName));
      const op = Array.isArray(model?.operations) ? model.operations.find((o) => o.name === ticket.operation) : null;
      if (op && op.rate != null && Number.isFinite(Number(op.rate))) return Number(op.rate);
    }
    return ticket.rate == null ? null : Number(ticket.rate);
  }
  function companyTicketCard(ticket) {
    const row = coText('article', 'co-ticket-row');
    const left = coText('div', 'co-ticket-left');
    left.appendChild(coText('strong', 'co-ticket-title', ticket.operation || 'Tikuv'));
    const dateStr = ticket.effectiveAt ? coTicketDate(ticket.effectiveAt) : '';
    const patta = ticket.pattaNumber != null ? ` · patta ${ticket.pattaNumber}` : '';
    left.appendChild(coText('small', 'co-ticket-sub', `${ticket.modelName || ticket.modelId || 'Model'}${patta}${dateStr ? ` · ${dateStr}` : ''}`));
    row.appendChild(left);
    const right = coText('div', 'co-ticket-right');
    const rate = resolveTicketRate(ticket);
    const total = rate == null ? null : rate * Number(ticket.quantity || 0);
    right.appendChild(coText('strong', `co-ticket-sum${total == null ? ' unknown' : ''}`, total == null ? 'Narx noma’lum' : `${coMoney(total)} so‘m`));
    right.appendChild(coText('small', 'co-ticket-qty', `${coMoney(ticket.quantity || 0)} dona`));
    row.appendChild(right);
    return row;
  }

  function downloadCompanyCsv(onlySelected = false) {
    const payrollRows = onlySelected && companyPanel.selectedWorker ? [companyPanel.selectedWorker] : companyPanel.workers;
    if (!payrollRows.length) return coToast('Yuklash uchun ma’lumot yo‘q.');
    const rows = [['ID', 'Ishchi', 'Holat', 'Telegram', 'Ish soni', 'Hisoblangan', '1%', 'Avans', 'Jarima', 'Staj', 'Sof summa', 'Hisob holati', 'Narxi noma’lum ishlar'],
      ...payrollRows.map((worker) => [worker.workerId, worker.name, worker.status === 'ACTIVE' ? 'Faol' : 'Nofaol',
        worker.binding ? (worker.binding.username ? `@${worker.binding.username}` : worker.binding.telegramId) : '',
        worker.pieces || 0, worker.gross || 0, worker.foiz || 0, worker.avans || 0, worker.jarima || 0, worker.staj || 0, worker.net || 0,
        payrollIncomplete(worker) ? 'Hisob to‘liq emas; yakuniy oylik emas' : 'To‘liq', worker.unknownEntryCount || 0])];
    const csv = '﻿' + rows.map((row) => row.map((cellValue) => `"${String(cellValue ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const suffix = onlySelected && companyPanel.selectedWorker ? `-ishchi-${companyPanel.selectedWorker.workerId}` : '';
    link.download = `hisobot-${companyPanel.periodId || 'davr'}${suffix}.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    coToast('Hisobot fayli tayyorlandi.');
  }

  /* ---------- Advance / fine ---------- */
  const ADJUST = {
    AVANS: { title: 'Avans berish', label: 'Avans', done: 'Avans berildi', chips: [100000, 200000, 500000, 1000000] },
    JARIMA: { title: 'Jarima yozish', label: 'Jarima', done: 'Jarima yozildi', chips: [10000, 20000, 50000, 100000] }
  };

  async function submitCompanyAdvanceAction(target, amount, description, type = 'AVANS') {
    if (!target) { coShowScreen('workers'); return coToast('Avval ishchini tanlang.'); }
    const period = openPeriod();
    if (!period) return coToast('Ochiq davr topilmadi.', 'error');
    if (companyPanel.advanceSubmitting) return;
    let scope;
    // Advance and fine share one intent scope so they serialize; the draft carries the type.
    try { scope = financialScope(companyPanel.companyId, 'company-advance'); }
    catch (error) { return coToast(`Saqlanmadi: ${errorText(error)}`, 'error'); }
    companyPanel.advanceSubmitting = true;
    const submit = byId('companyAdvanceSubmit');
    submit.disabled = true;
    submit.textContent = 'Saqlanmoqda…';
    try {
      await sendFinancialIntent(scope,
        { workerId: Number(target.workerId), periodId: period.periodId, type, amountDelta: amount, description: description.trim() },
        async () => {
          const workers = await request(withQuery(`${API}/workers`, { companyId: scope.companyId, search: String(target.workerId), limit: 100 }));
          const current = (workers.workers || []).find((item) => item.companyId === scope.companyId
            && Number(item.workerId) === Number(target.workerId) && item.status === 'ACTIVE');
          if (!current) throw new Error('WORKER_NOT_FOUND');
          return { name: current.name, role: current.role || null, staj: Number(current.staj || 0),
            baseRevision: Number(current.serverRevision), operationId: crypto.randomUUID(), commandId: crypto.randomUUID(),
            adjustment: { adjustmentId: crypto.randomUUID(), type, periodId: period.periodId, amountDelta: amount, description: description.trim() } };
        },
        target.workerId);
      haptic('success');
      await loadCompanyAdminData();
      const updated = companyPanel.workers.find((w) => Number(w.workerId) === Number(target.workerId)) || target;
      openCompanyAdvanceSuccess(updated, amount, Number(updated.net || 0), type);
    } catch (error) {
      if (error.code !== 'CANCELLED') coToast(`Saqlanmadi: ${errorText(error)}`, 'error');
    } finally {
      companyPanel.advanceSubmitting = false;
      submit.disabled = false;
      submit.textContent = ADJUST[companyPanel.adjustType].title;
      updateAdjustCalc();
    }
  }

  function formatCoDate(date = new Date()) {
    return new Intl.DateTimeFormat('uz-UZ', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric' }).format(date).replace(/\//g, '.');
  }

  function openCompanyAdvanceSuccess(worker, amount, remainingNet, type = 'AVANS') {
    const target = worker || companyPanel.selectedWorker;
    if (!target) return coShowScreen('workers');
    companyPanel.selectedWorker = target;
    setText('companySuccessTitle', ADJUST[type].done);
    setText('companySuccessWorkerName', target.name || `Ishchi #${target.workerId}`);
    setText('companySuccessAmount', `${coMoney(amount)} so‘m`);
    setText('companySuccessDate', formatCoDate());
    setText('companySuccessRemaining', `${signedMoney(remainingNet)} so‘m`);
    coShowScreen('advance-success');
  }

  function adjustAmount() {
    return Number(String(byId('companyAdvanceAmountInput')?.value || '').replace(/\D/g, '')) || 0;
  }

  function updateAdjustCalc() {
    const target = companyPanel.selectedWorker;
    const amount = adjustAmount();
    const net = Number(target?.net || 0);
    setText('companyAdvanceCurrentNet', `${signedMoney(net)} so‘m`);
    setText('companyAdvanceDelta', amount > 0 ? `− ${coMoney(amount)} so‘m` : '0');
    setText('companyAdvanceAfterNet', `${signedMoney(net - amount)} so‘m`);
    byId('companyAdvanceAfterNet')?.classList.toggle('tone-red', net - amount < 0);
    for (const chip of document.querySelectorAll('#companyAdvanceChips button')) chip.classList.toggle('selected', Number(chip.dataset.amount) === amount);
    const submit = byId('companyAdvanceSubmit');
    if (!companyPanel.advanceSubmitting) submit.disabled = !(amount > 0) || !target || target.status !== 'ACTIVE';
  }

  function setAdjustType(type) {
    companyPanel.adjustType = ADJUST[type] ? type : 'AVANS';
    const config = ADJUST[companyPanel.adjustType];
    setText('companyAdjustTitle', config.title);
    setText('companyAdjustDeltaLabel', config.label);
    const submit = byId('companyAdvanceSubmit');
    submit.textContent = config.title;
    submit.classList.toggle('is-fine', companyPanel.adjustType === 'JARIMA');
    byId('companyAdjustType').querySelectorAll('button').forEach((button) => button.classList.toggle('selected', button.dataset.type === companyPanel.adjustType));
    const chips = byId('companyAdvanceChips');
    chips.replaceChildren();
    for (const value of config.chips) {
      const chip = coText('button', '', coMoney(value));
      chip.type = 'button';
      chip.dataset.amount = String(value);
      chips.appendChild(chip);
    }
    byId('companyAdvanceNoteInput').placeholder = companyPanel.adjustType === 'JARIMA' ? 'Sabab: masalan, brak' : 'Masalan: oylik oldidan';
    updateAdjustCalc();
  }

  function openCompanyAdvance(worker, type = 'AVANS', returnTo = null) {
    const target = worker || companyPanel.selectedWorker;
    if (!target) return startWorkerPick(type);
    if (target.status !== 'ACTIVE') return coToast('Nofaol ishchiga amal yozib bo‘lmaydi.', 'error');
    if (!openPeriod()) return coToast('Ochiq davr topilmadi. Avval yangi davr oching.', 'error');
    companyPanel.selectedWorker = target;
    companyPanel.adjustReturn = returnTo || (currentScreen() === 'worker-detail' ? 'worker-detail' : 'home');
    const name = target.name || `Ishchi #${target.workerId}`;
    setText('companyAdvanceAvatar', initials(name));
    setText('companyAdvanceWorkerName', name);
    setText('companyAdvanceWorkerMeta', `ID ${target.workerId} · sof summa ${signedMoney(target.net || 0)} so‘m`);
    setText('companyAdvancePeriod', `Davr: ${openPeriod().name}`);
    byId('companyAdvanceAmountInput').value = '';
    byId('companyAdvanceNoteInput').value = '';
    setAdjustType(type);
    coShowScreen('advance', 'workers');
  }

  function startWorkerPick(type) {
    if (!openPeriod()) return coToast('Ochiq davr topilmadi. Avval yangi davr oching.', 'error');
    coShowScreen('workers', 'workers');
    companyPanel.pickMode = type;
    setText('companyPickHint', `${ADJUST[type].title}: ishchini tanlang`);
    byId('companyPickHint').hidden = false;
    renderCompanyWorkers();
  }

  /* ---------- Worker management ---------- */
  async function freshWorker(workerId) {
    const result = await request(withQuery(`${API}/workers`, { companyId: companyPanel.companyId, search: String(workerId), limit: 100 }));
    const current = (result.workers || []).find((item) => item.companyId === companyPanel.companyId && Number(item.workerId) === Number(workerId));
    if (!current) throw Object.assign(new Error('WORKER_NOT_FOUND'), { code: 'WORKER_NOT_FOUND' });
    return current;
  }

  async function toggleWorkerStatus() {
    const worker = companyPanel.selectedWorker;
    if (!worker) return;
    const activate = worker.status !== 'ACTIVE';
    const name = worker.name || `#${worker.workerId}`;
    const ok = await confirmAction(activate ? 'Ishchini faollashtirish' : 'Ishchini nofaol qilish',
      activate ? `${name} qayta faol holatga o‘tkaziladi.` : `${name} nofaol qilinadi. Unga avans, jarima va yangi ishlar yozilmaydi. Keyin qayta faollashtirish mumkin.`,
      activate ? 'Faollashtirish' : 'Nofaol qilish');
    if (!ok) return;
    const button = byId('companyDetailStatus');
    button.disabled = true;
    try {
      const current = await freshWorker(worker.workerId);
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/workers/${encodeURIComponent(worker.workerId)}/status`, {
        method: 'PUT',
        body: { status: activate ? 'ACTIVE' : 'INACTIVE', baseRevision: Number(current.serverRevision || 0), operationId: crypto.randomUUID(), commandId: crypto.randomUUID() }
      });
      haptic('success');
      coToast(activate ? 'Ishchi faollashtirildi.' : 'Ishchi nofaol qilindi.');
      await loadCompanyAdminData();
    } catch (error) {
      coToast(`Holat o‘zgarmadi: ${errorText(error)}`, 'error');
    } finally { button.disabled = false; }
  }

  async function unbindWorkerTelegram() {
    const worker = companyPanel.selectedWorker;
    if (!worker?.binding) return;
    const ok = await confirmAction('Telegramdan uzish',
      `${worker.name || `#${worker.workerId}`} ning Telegram akkaunti (ID ${worker.binding.telegramId}) uziladi. Ishchi botdan foydalanish uchun qayta ro‘yxatdan o‘tishi kerak bo‘ladi.`,
      'Uzish');
    if (!ok) return;
    const button = byId('companyDetailUnbind');
    button.disabled = true;
    try {
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/workers/${encodeURIComponent(worker.workerId)}/unbind`, {
        method: 'POST', body: { telegramId: worker.binding.telegramId }
      });
      haptic('success');
      coToast('Telegram bog‘lanishi uzildi.');
      await loadCompanyAdminData();
    } catch (error) {
      coToast(`Uzilmadi: ${errorText(error)}`, 'error');
    } finally { button.disabled = false; }
  }

  async function refreshWorkerBotStatus() {
    const badge = byId('companyWorkerBotBadge');
    try {
      const result = await request(`${API}/worker-bot-status`);
      const labels = {
        online: ['Ishlayapti, ishchilar ish kirita oladi', 'Faol', 'is-good'],
        offline: ['Bot javob bermayapti', 'Oflayn', 'is-bad'],
        unconfigured: ['Monitoring sozlanmagan', '—', '']
      };
      const [detail, text, tone] = labels[result.status] || labels.unconfigured;
      setText('companyWorkerBotStatus', detail);
      if (badge) { badge.textContent = text; badge.className = `co-pill ${tone}`.trim(); }
    } catch {
      setText('companyWorkerBotStatus', 'Holatni tekshirib bo‘lmadi');
      if (badge) { badge.textContent = '—'; badge.className = 'co-pill'; }
    }
  }

  async function saveCompanyModelRates() {
    const model = companyPanel.selectedModel;
    if (!model) return coToast('Saqlash uchun model tanlang.');
    const rates = draftRates();
    if (rates.some((rate) => rate == null || !Number.isSafeInteger(Number(rate)) || Number(rate) < 0)) {
      return coToast('Har bir operatsiyaga aniq narx kiriting (bepul ish uchun 0).', 'error');
    }
    const button = byId('companySaveRates');
    button.disabled = true;
    button.textContent = 'Saqlanmoqda…';
    try {
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/models/${encodeURIComponent(model.modelId)}/rates`, {
        method: 'PUT', body: {
          baseRevision: Number(model.modelRevision || 0), operationId: crypto.randomUUID(), commandId: crypto.randomUUID(),
          operations: (model.operations || []).map((operation, index) => ({ name: operation.name, rate: Number(rates[index] || 0) }))
        }
      });
      haptic('success');
      coToast('Narxlar saqlandi.');
      companyPanel.rateDraft = null;
      await loadCompanyAdminData();
    } catch (error) {
      coToast(`Narxlar saqlanmadi: ${errorText(error)}`, 'error');
    } finally {
      button.textContent = 'Narxlarni saqlash';
      updateRateSummary();
    }
  }

  /* ---------- Net profit ("Sof foyda") ---------- */
  const PROFIT_REASON_TEXT = {
    ORDER_PRICE_MISSING: 'buyurtma narxi qo‘yilmagan modellar bor',
    OPERATION_RATE_MISSING: 'narxi yo‘q operatsiyalar bor',
    PAYROLL_INCOMPLETE: 'ish haqi hisobi to‘liq emas'
  };
  function profitMoney(value) { return value == null ? '—' : signedMoney(value); }
  function parseMoneyInput(value) {
    const text = String(value || '').replace(/[\s  ]/g, '').replace(',', '.');
    if (!text) return null;
    return /^\d+(\.\d{1,2})?$/.test(text) ? Number(text) : NaN;
  }

  async function loadProfit() {
    const { companyId, periodId } = companyPanel;
    const version = companyPanel.profitVersion = (companyPanel.profitVersion || 0) + 1;
    const isCurrent = () => companyPanel.companyId === companyId && companyPanel.periodId === periodId && companyPanel.profitVersion === version;
    if (!companyPanel.profit || companyPanel.profit.companyId !== companyId || companyPanel.profit.period?.periodId !== periodId) {
      companyPanel.profit = null;
      renderProfit();
    }
    try {
      const [profitRes, pricesRes] = await Promise.all([
        request(withQuery(`${API}/profit`, payrollQuery())),
        request(withQuery(`${API}/order-prices`, { companyId }))
      ]);
      if (!isCurrent()) return;
      companyPanel.profit = profitRes.profit || null;
      companyPanel.orderPrices = pricesRes.orderPrices || { models: [], parties: [] };
      renderProfit();
    } catch (error) {
      if (!isCurrent()) return;
      coToast(`Sof foyda olinmadi: ${errorText(error)}`, 'error');
    }
  }

  function renderProfit() {
    const profit = companyPanel.profit;
    const totals = profit?.totals || null;
    const period = profit?.period || selectedPeriod();
    setText('companyProfitPeriod', period ? `${period.name || 'Davr'}${period.isClosed ? ' · yopilgan' : ''}` : 'Davr tanlanmagan');
    const net = totals ? Number(totals.netProfit) : null;
    setText('companyProfitNet', totals ? signedMoney(net) : '…');
    byId('companyProfitHero')?.classList.toggle('is-loss', net != null && net < 0);
    setText('companyProfitMargin', !totals ? 'Hisoblanmoqda…'
      : totals.marginPercent == null ? 'Daromad yo‘q — rentabellik hisoblanmadi'
      : `Rentabellik: ${String(totals.marginPercent).replace('.', ',')}% · ${number(totals.qty)} dona`);
    setText('companyProfitRevenue', profitMoney(totals?.revenue));
    setText('companyProfitQty', totals ? `· ${number(totals.qty)} dona` : '');
    setText('companyProfitPiecework', totals ? `−${coMoney(totals.piecework)}` : '—');
    setText('companyProfitGross', profitMoney(totals?.grossProfit));
    setText('companyProfitOklad', totals ? `−${coMoney(totals.oklad)}` : '—');
    setText('companyProfitFine', totals ? `+${coMoney(totals.jarima)}` : '—');
    setText('companyProfitFoiz', totals ? `+${coMoney(totals.foiz || 0)}` : '—');
    setText('companyProfitExpenses', totals ? `−${coMoney(totals.expenses)}` : '—');
    setText('companyProfitNetRow', totals ? `${signedMoney(net)} so‘m` : '—');

    const notice = byId('companyProfitNotice');
    const warnings = (profit?.warnings || []).filter((warning) => PROFIT_REASON_TEXT[warning.code]);
    if (notice) {
      const missing = (profit?.warnings || []).find((warning) => warning.code === 'ORDER_PRICE_MISSING');
      const parts = warnings.map((warning) => PROFIT_REASON_TEXT[warning.code]);
      let text = parts.length ? `⚠️ Hisob to‘liq emas: ${parts.join(', ')}.` : '';
      if (missing) text += ` Narxsiz: ${missing.models.map((model) => `${model.name} (${number(model.qty)} dona)`).join(', ')}.`;
      if (profit && !profit.period) text = 'Davr mavjud emas; sof foyda hisoblanmadi.';
      notice.textContent = text;
      notice.hidden = !text;
    }

    const modelsHost = byId('companyProfitModels');
    modelsHost.replaceChildren();
    const models = profit?.models || [];
    if (!profit) modelsHost.appendChild(coText('p', 'co-empty', 'Yuklanmoqda…'));
    else if (!models.length) modelsHost.appendChild(coText('p', 'co-empty', 'Bu davrda tasdiqlangan patta yo‘q.'));
    for (const model of models) {
      const row = coText('button', 'co-profit-row');
      row.type = 'button';
      row.setAttribute('aria-label', `${model.name} buyurtma narxi`);
      const name = coText('span');
      name.appendChild(coText('b', '', model.name));
      const priceText = model.orderPrice == null
        ? 'Buyurtma narxi yo‘q'
        : `${coMoney(model.orderPrice)} − ${coMoney(model.modelRate)} = ${signedMoney(model.orderPrice - model.modelRate)} so‘m/dona`;
      name.appendChild(coText('small', model.unpricedQty > 0 ? 'is-missing' : '', priceText));
      row.append(name, coText('span', '', number(model.qty)),
        coText('span', model.grossProfit < 0 ? 'tone-red' : '', signedMoney(model.grossProfit)));
      row.addEventListener('click', () => openPriceSheet(model));
      modelsHost.appendChild(row);
    }

    const expenses = profit?.expenses || [];
    setText('companyExpenseCount', expenses.length);
    const expensesHost = byId('companyExpenses');
    expensesHost.replaceChildren();
    const closed = Boolean(period?.isClosed);
    byId('companyExpenseAdd').hidden = closed || !period;
    if (!expenses.length) expensesHost.appendChild(coText('p', 'co-empty', closed ? 'Bu davrda chiqim kiritilmagan.' : 'Chiqim kiritilmagan. “Chiqim qo‘shish” tugmasini bosing.'));
    for (const expense of expenses) {
      const row = coText('div', 'co-expense-row');
      const info = coText('span');
      info.appendChild(coText('b', '', expense.description));
      info.appendChild(coText('small', '', expense.expenseDate ? expense.expenseDate.split('-').reverse().join('.') : ''));
      row.append(info, coText('strong', 'tone-red', `−${coMoney(expense.amount)}`));
      if (!closed) {
        const remove = coText('button', 'co-icon-btn co-icon-btn-sm');
        remove.type = 'button';
        remove.setAttribute('aria-label', `${expense.description} chiqimini o‘chirish`);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'co-i');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', '#i-trash');
        svg.appendChild(use);
        remove.appendChild(svg);
        remove.addEventListener('click', () => { void removeExpense(expense); });
        row.appendChild(remove);
      }
      expensesHost.appendChild(row);
    }
  }

  function openPriceSheet(profitModel) {
    const model = companyPanel.models.find((item) => item.modelId === profitModel.modelId);
    companyPanel.priceSheet = { modelId: profitModel.modelId, initialModelPrice: profitModel.orderPrice, parties: [] };
    setText('companyPriceSheetModel', profitModel.name);
    const modelRate = Number(profitModel.modelRate || 0);
    setText('companyPriceSheetRate', `${coMoney(modelRate)} so‘m`);
    const input = byId('companyOrderPriceInput');
    input.value = profitModel.orderPrice == null ? '' : String(profitModel.orderPrice);
    const updateDiff = () => {
      const price = parseMoneyInput(input.value);
      const diff = byId('companyPriceSheetDiff');
      if (price == null || Number.isNaN(price)) { diff.textContent = '—'; diff.className = ''; return; }
      setTavofut('companyPriceSheetDiff', price - modelRate);
    };
    input.oninput = updateDiff;
    updateDiff();

    // Parties produced in this period plus the model's still-open parties.
    const partyPrices = new Map((companyPanel.orderPrices?.parties || []).map((row) => [String(row.partyRecordId), Number(row.price)]));
    const parties = new Map();
    for (const party of profitModel.parties || []) {
      if (party.partyRecordId) parties.set(party.partyRecordId, { partyRecordId: party.partyRecordId, partyNumber: party.partyNumber, qty: party.qty });
    }
    for (const party of companyPanel.parties) {
      if (party.modelId !== profitModel.modelId || isPartyClosed(party) || parties.has(party.partyRecordId)) continue;
      parties.set(party.partyRecordId, { partyRecordId: party.partyRecordId, partyNumber: party.partyNumber, qty: null });
    }
    const host = byId('companyPartyPrices');
    host.replaceChildren();
    for (const party of parties.values()) {
      const initial = partyPrices.has(party.partyRecordId) ? partyPrices.get(party.partyRecordId) : null;
      const row = coText('div', 'co-operation-row co-party-price-row');
      const label = coText('strong', '', `Partiya № ${party.partyNumber || '—'}`);
      label.appendChild(coText('small', '', party.qty == null ? 'Bu davrda patta yo‘q' : `${number(party.qty)} dona shu davrda`));
      const wrap = coText('div', 'co-rate-input-wrap');
      const partyInput = document.createElement('input');
      partyInput.type = 'text'; partyInput.inputMode = 'decimal'; partyInput.placeholder = profitModel.orderPrice == null ? '—' : coMoney(profitModel.orderPrice);
      partyInput.value = initial == null ? '' : String(initial);
      partyInput.setAttribute('aria-label', `Partiya ${party.partyNumber || ''} narxi`);
      wrap.append(partyInput, coText('span', 'co-rate-suffix', 'so‘m'));
      row.append(label, wrap);
      host.appendChild(row);
      companyPanel.priceSheet.parties.push({ partyRecordId: party.partyRecordId, initial, input: partyInput });
    }
    byId('companyPartyPricesBlock').hidden = parties.size === 0;
    byId('companyPriceSave').disabled = !model && profitModel.orderPrice == null && !parties.size;
    openSheet('companyPriceSheet');
  }

  async function savePrices() {
    const sheet = companyPanel.priceSheet;
    if (!sheet) return;
    const companyId = companyPanel.companyId;
    const modelPrice = parseMoneyInput(byId('companyOrderPriceInput').value);
    if (Number.isNaN(modelPrice)) return coToast('Buyurtma narxini to‘g‘ri kiriting (masalan 5500).', 'error');
    const changes = [];
    if (modelPrice !== sheet.initialModelPrice) {
      changes.push([`${API}/companies/${encodeURIComponent(companyId)}/models/${encodeURIComponent(sheet.modelId)}/order-price`, modelPrice]);
    }
    for (const party of sheet.parties) {
      const price = parseMoneyInput(party.input.value);
      if (Number.isNaN(price)) return coToast('Partiya narxini to‘g‘ri kiriting yoki bo‘sh qoldiring.', 'error');
      if (price !== party.initial) {
        changes.push([`${API}/companies/${encodeURIComponent(companyId)}/parties/${encodeURIComponent(party.partyRecordId)}/order-price`, price]);
      }
    }
    if (!changes.length) { closeSheet('companyPriceSheet'); return; }
    const button = byId('companyPriceSave');
    button.disabled = true;
    button.textContent = 'Saqlanmoqda…';
    try {
      for (const [path, price] of changes) await request(path, { method: 'PUT', body: { price } });
      haptic('success');
      coToast('Buyurtma narxi saqlandi.');
      closeSheet('companyPriceSheet');
      await loadProfit();
    } catch (error) {
      coToast(`Narx saqlanmadi: ${errorText(error)}`, 'error');
    } finally {
      button.disabled = false;
      button.textContent = 'Saqlash';
    }
  }

  function openExpenseSheet() {
    const period = companyPanel.profit?.period || selectedPeriod();
    if (!period) return coToast('Davr tanlanmagan.', 'error');
    if (period.isClosed) return coToast('Yopilgan davrga chiqim qo‘shib bo‘lmaydi.', 'error');
    // One id per draft: a retried save after a lost response cannot record the expense twice.
    if (!companyPanel.expenseDraftId) companyPanel.expenseDraftId = crypto.randomUUID();
    setText('companyExpenseSheetPeriod', period.name || 'Davr');
    const date = byId('companyExpenseDate');
    if (!date.value) date.value = tashkentToday();
    openSheet('companyExpenseSheet');
    byId('companyExpenseAmount').focus();
  }

  async function saveExpense() {
    const period = companyPanel.profit?.period || selectedPeriod();
    if (!period || period.isClosed) return coToast('Yopilgan davrga chiqim qo‘shib bo‘lmaydi.', 'error');
    const amount = Number(byId('companyExpenseAmount').value.replace(/\D/g, ''));
    const expenseDate = byId('companyExpenseDate').value;
    const description = byId('companyExpenseNote').value.trim();
    if (!Number.isSafeInteger(amount) || amount <= 0) return coToast('Summani musbat son ko‘rinishida kiriting.', 'error');
    if (!validIsoDate(expenseDate)) return coToast('Sanani tanlang.', 'error');
    if (!description) return coToast('Izoh yozing (masalan: ijara).', 'error');
    const button = byId('companyExpenseSave');
    button.disabled = true;
    button.textContent = 'Saqlanmoqda…';
    try {
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/expenses`, {
        method: 'POST',
        body: { expenseId: companyPanel.expenseDraftId || crypto.randomUUID(), periodId: period.periodId, expenseDate, amount, description }
      });
      companyPanel.expenseDraftId = null;
      byId('companyExpenseAmount').value = '';
      byId('companyExpenseNote').value = '';
      haptic('success');
      coToast('Chiqim saqlandi.');
      closeSheet('companyExpenseSheet');
      await loadProfit();
    } catch (error) {
      coToast(`Chiqim saqlanmadi: ${errorText(error)}`, 'error');
    } finally {
      button.disabled = false;
      button.textContent = 'Chiqimni saqlash';
    }
  }

  async function removeExpense(expense) {
    const ok = await confirmAction('Chiqimni o‘chirish', `“${expense.description}” — ${coMoney(expense.amount)} so‘m. Sof foyda shunga ko‘payadi.`, 'O‘chirish');
    if (!ok) return;
    try {
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/expenses/${encodeURIComponent(expense.expenseId)}`, { method: 'DELETE' });
      haptic('success');
      coToast('Chiqim o‘chirildi.');
      await loadProfit();
    } catch (error) {
      coToast(`Chiqim o‘chirilmadi: ${errorText(error)}`, 'error');
    }
  }

  /* ---------- Period close ---------- */
  function addDays(isoDate, days) {
    const date = new Date(`${isoDate}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }
  const UZ_MONTHS = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentyabr', 'Oktyabr', 'Noyabr', 'Dekabr'];
  function monthName(isoDate) {
    const [year, month] = isoDate.split('-');
    return `${UZ_MONTHS[Number(month) - 1]} ${year}`;
  }
  function validIsoDate(value) { return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)); }

  function openClosePeriodSheet() {
    const period = openPeriod();
    if (!period) return coToast('Yopish uchun ochiq davr yo‘q.', 'error');
    const today = tashkentToday();
    setText('companyPeriodSheetName', `${period.name}${period.startDate ? ` · ${String(period.startDate).slice(0, 10)} dan` : ''}`);
    const input = byId('companyPeriodEndDate');
    input.value = period.endDate ? String(period.endDate).slice(0, 10) : today;
    if (period.startDate) input.min = String(period.startDate).slice(0, 10);
    updatePeriodSheetPreview();
    openSheet('companyPeriodSheet');
  }
  function updatePeriodSheetPreview() {
    const endDate = byId('companyPeriodEndDate').value;
    const valid = validIsoDate(endDate);
    setText('companyPeriodNext', valid ? `Yangi davr: ${monthName(addDays(endDate, 1))}, ${addDays(endDate, 1)} dan boshlanadi.` : 'Yakun sanasini tanlang.');
    byId('companyPeriodConfirm').disabled = !valid;
  }

  async function closeCompanyPeriod() {
    const period = openPeriod();
    if (!period) return coToast('Yopish uchun ochiq davr yo‘q.', 'error');
    const endDate = byId('companyPeriodEndDate').value;
    if (!validIsoDate(endDate)) return coToast('Sanani to‘g‘ri tanlang.', 'error');
    const nextStartDate = addDays(endDate, 1);
    const button = byId('companyPeriodConfirm');
    button.disabled = true;
    button.textContent = 'Yopilmoqda…';
    try {
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/periods/${encodeURIComponent(period.periodId)}/close`, {
        method: 'POST', body: {
          baseRevision: Number(period.serverRevision || 0), operationId: crypto.randomUUID(), commandId: crypto.randomUUID(), endDate,
          archiveFilename: `hisobot-${period.periodId}.json`,
          nextPeriod: { id: `period_${nextStartDate.replace(/-/g, '')}`, name: monthName(nextStartDate), startDate: nextStartDate }
        }
      });
      const result = await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/periods`);
      companyPanel.periods = result.periods || [];
      companyPanel.periodId = companyPanel.periods.find((item) => item.startDate === nextStartDate)?.periodId || openPeriod()?.periodId || '';
      renderPeriodSelect();
      closeSheet('companyPeriodSheet');
      haptic('success');
      coToast('Davr yopildi, yangi davr ochildi.');
      await loadCompanyAdminData();
    } catch (error) {
      coToast(`Davr yopilmadi: ${errorText(error)}`, 'error');
    } finally {
      button.disabled = false;
      button.textContent = 'Davrni yopish';
    }
  }

  /* ---------- Daily production ---------- */
  function tashkentToday() {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const fields = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${fields.year}-${fields.month}-${fields.day}`;
  }
  function shortDate(isoDate) { const [, m, d] = isoDate.split('-'); return `${d}.${m}`; }

  async function loadDailyReport() {
    const date = companyPanel.dailyDate || (companyPanel.dailyDate = tashkentToday());
    const companyId = companyPanel.companyId;
    const today = tashkentToday();
    setText('companyDailyWindow', `${shortDate(addDays(date, -1))} 16:30 → ${shortDate(date)} 16:30${date === today ? ' · bugun' : ''}`);
    byId('companyDailyNext').disabled = date >= today;
    const models = byId('companyDailyModels');
    try {
      const result = await request(withQuery(`${API}/daily-report`, { companyId, date }));
      if (companyPanel.companyId !== companyId || companyPanel.dailyDate !== date) return;
      const report = (result.reports || []).find((item) => item.companyId === companyId) || result.report || (result.reports || [])[0] || {};
      const cut = report.cutProduction || {};
      const entered = report.enteredProduction || {};
      setText('companyDailyCut', `${number(cut.totalQty)} dona`);
      setText('companyDailyCutSub', cut.totalTickets ? `${number(cut.totalTickets)} ta patta` : 'Patta chiqarilmagan');
      setText('companyDailyEntered', `${number(entered.totalQty)} dona`);
      setText('companyDailyEnteredSub', 'Ochiq davrga kiritilgan');
      models.replaceChildren();
      const byModel = new Map();
      for (const item of cut.byModel || []) byModel.set(item.modelName || 'Noma’lum', { cut: Number(item.qty || 0), entered: 0 });
      for (const item of entered.byModel || []) {
        const key = item.modelName || 'Noma’lum';
        byModel.set(key, { cut: byModel.get(key)?.cut || 0, entered: Number(item.qty || 0) });
      }
      if (byModel.size) {
        const head = coText('div', 'co-daily-row co-daily-head');
        head.append(coText('span', '', 'MODEL'), coText('span', '', 'BICHILGAN'), coText('span', '', 'KIRITILGAN'));
        models.appendChild(head);
      }
      for (const [name, values] of byModel) {
        const row = coText('div', 'co-daily-row');
        row.append(coText('span', '', name), coText('span', '', number(values.cut)), coText('span', '', number(values.entered)));
        models.appendChild(row);
      }
    } catch {
      if (companyPanel.dailyDate !== date) return;
      setText('companyDailyCut', '—');
      setText('companyDailyEntered', '—');
      setText('companyDailyCutSub', 'Yuklab bo‘lmadi');
      setText('companyDailyEnteredSub', '');
      models.replaceChildren();
    }
  }

  async function refreshAll() {
    const button = byId('companyRefresh');
    if (button.classList.contains('is-spinning')) return;
    button.classList.add('is-spinning');
    try {
      if (isAccessoriesOnly()) {
        await loadAccessoriesData({ loadAccess: false });
      } else {
        await Promise.all([loadCompanyAdminData(), loadDailyReport(), refreshWorkerBotStatus(),
          currentScreen() === 'profit' ? loadProfit() : null,
          currentScreen() === 'accessories' ? loadAccessoriesData({ loadAccess: true }) : null]);
      }
    } finally { button.classList.remove('is-spinning'); }
  }

  /* ---------- Accessories ("Aksesuarlar") ---------- */
  const ACC_KIND_LABEL = { IN: 'Kirim', OUT: 'Ishlatildi', ADJUST: 'Tuzatish', VOID: 'Bekor qilindi' };
  const ACC_KIND_TONE = { IN: 'green', OUT: 'amber', ADJUST: 'blue', VOID: 'red' };

  function fmtAccQty(val, unit) {
    const num = Number(val || 0);
    const txt = Number.isInteger(num) ? number(num) : num.toLocaleString('uz-UZ', { maximumFractionDigits: 3 });
    return unit ? `${txt} ${unit}` : txt;
  }

  function showAccTab(tabName) {
    companyPanel.accTab = tabName;
    for (const btn of document.querySelectorAll('#accSubTabs [data-acc-tab]')) {
      btn.classList.toggle('selected', btn.dataset.accTab === tabName);
    }
    const panes = { stock: 'accPaneStock', move: 'accPaneMove', history: 'accPaneHistory', stats: 'accPaneStats', access: 'accPaneAccess' };
    for (const [key, id] of Object.entries(panes)) {
      const el = byId(id);
      if (el) el.hidden = key !== tabName;
    }
    if (tabName === 'stats' && !companyPanel.accStats) void loadAccessoriesStats();
    if (tabName === 'access' && !isAccessoriesOnly()) void loadAccessoriesAccess();
  }

  async function loadAccessoriesData({ loadAccess = !isAccessoriesOnly() } = {}) {
    const companyId = companyPanel.companyId;
    if (!companyId) return;
    try {
      const [catalog, movRes] = await Promise.all([
        request(withQuery(`${API}/accessories/catalog`, { companyId })),
        request(withQuery(`${API}/accessories/movements`, { companyId, kind: companyPanel.accHistoryKind, limit: 60 }))
      ]);
      if (companyPanel.companyId !== companyId) return;
      companyPanel.accCatalog = catalog;
      companyPanel.accMovements = movRes.movements || [];
      renderAccessoriesStock();
      populateAccMoveSelects();
      renderAccessoriesHistory();
      if (companyPanel.accTab === 'stats') await loadAccessoriesStats();
      if (loadAccess && companyPanel.accTab === 'access') await loadAccessoriesAccess();
    } catch (error) {
      coToast(`Aksesuarlar yuklanmadi: ${errorText(error)}`, 'error');
    }
  }

  async function loadAccessoriesStats() {
    const companyId = companyPanel.companyId;
    if (!companyId) return;
    const toDate = tashkentToday();
    const days = companyPanel.accStatsDays;
    const fromDate = days === 0 ? `${toDate.slice(0, 8)}01` : addDays(toDate, -(days - 1));
    try {
      const stats = await request(withQuery(`${API}/accessories/stats`, { companyId, fromDate, toDate }));
      if (companyPanel.companyId !== companyId) return;
      companyPanel.accStats = stats;
      renderAccessoriesStats();
    } catch (error) {
      coToast(`Statistika yuklanmadi: ${errorText(error)}`, 'error');
    }
  }

  async function loadAccessoriesAccess() {
    if (isAccessoriesOnly()) return;
    const companyId = companyPanel.companyId;
    try {
      const res = await request(`${API}/companies/${encodeURIComponent(companyId)}/accessories/access`);
      if (companyPanel.companyId !== companyId) return;
      companyPanel.accAccessUsers = res.users || [];
      renderAccessoriesAccess();
    } catch (error) {
      coToast(`Dostup ro‘yxati yuklanmadi: ${errorText(error)}`, 'error');
    }
  }

  function renderAccessoriesStock() {
    const catalog = companyPanel.accCatalog;
    const items = catalog?.items || [];
    const summary = catalog?.summary || { activeItems: 0, lowStockCount: 0 };
    setText('accActiveCount', `${number(summary.activeItems)} ta`);
    setText('accLowCount', `${number(summary.lowStockCount)} ta`);
    setText('accHeaderMeta', `${number(summary.activeItems)} ta tur · ${number(summary.lowStockCount)} kam`);

    const q = (companyPanel.accSearch || '').trim().toLowerCase();
    const filtered = items.filter((item) => {
      if (companyPanel.accOnlyLow && !item.isLowStock) return false;
      if (!q) return true;
      return `${item.name} ${item.category || ''} ${item.color || ''}`.toLowerCase().includes(q);
    });

    const host = byId('accItemsList');
    host.replaceChildren();
    if (!filtered.length) {
      host.appendChild(coText('p', 'co-empty', items.length ? 'Qidiruv bo‘yicha aksesuar topilmadi.' : 'Hali aksesuar qo‘shilmagan.'));
      return;
    }
    for (const item of filtered) {
      const card = coText('div', 'co-card acc-item-card');
      const top = coText('div', 'co-card-head');
      const left = coText('div');
      left.appendChild(coText('strong', '', `${item.name}${item.color ? ` (${item.color})` : ''}`));
      const meta = [item.category || 'Umumiy', item.minQty > 0 ? `min: ${fmtAccQty(item.minQty, item.unit)}` : null].filter(Boolean).join(' · ');
      left.appendChild(coText('small', 'co-muted', meta));
      const right = coText('div', 'acc-item-right');
      right.appendChild(coText('strong', item.isLowStock ? 'tone-red' : 'tone-green', fmtAccQty(item.currentQty, item.unit)));
      if (item.isLowStock) right.appendChild(coText('span', 'co-badge red', 'Kam qoldi'));
      top.append(left, right);

      const actions = coText('div', 'acc-item-actions');
      const btnIn = coText('button', 'acc-mini-btn is-in', '+ Kirim');
      btnIn.type = 'button';
      btnIn.addEventListener('click', () => openQuickAccMove(item.itemId, 'IN'));
      const btnOut = coText('button', 'acc-mini-btn is-out', '− Ishlatildi');
      btnOut.type = 'button';
      btnOut.addEventListener('click', () => openQuickAccMove(item.itemId, 'OUT'));
      const btnEdit = coText('button', 'acc-mini-btn', 'Tahrir');
      btnEdit.type = 'button';
      btnEdit.addEventListener('click', () => openAccItemSheet(item));
      actions.append(btnIn, btnOut, btnEdit);

      card.append(top, actions);
      host.appendChild(card);
    }
  }

  function populateAccMoveSelects() {
    const items = companyPanel.accCatalog?.items || [];
    const models = companyPanel.accCatalog?.models || [];
    const itemSelect = byId('accMoveItemSelect');
    const prevItem = itemSelect.value;
    itemSelect.replaceChildren();
    if (!items.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Avval aksesuar qo‘shing';
      itemSelect.appendChild(opt);
    } else {
      for (const item of items) {
        const opt = document.createElement('option');
        opt.value = item.itemId;
        opt.textContent = `${item.name}${item.color ? ` (${item.color})` : ''} — ${fmtAccQty(item.currentQty, item.unit)}`;
        itemSelect.appendChild(opt);
      }
      if (prevItem && items.some((i) => i.itemId === prevItem)) itemSelect.value = prevItem;
    }

    const modelSelect = byId('accMoveModelSelect');
    const prevModel = modelSelect.value;
    modelSelect.replaceChildren();
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = 'Umumiy (modelsiz)';
    modelSelect.appendChild(emptyOpt);
    for (const mdl of models) {
      const opt = document.createElement('option');
      opt.value = mdl.modelId;
      opt.textContent = mdl.name;
      modelSelect.appendChild(opt);
    }
    if (prevModel) modelSelect.value = prevModel;

    const dateInput = byId('accMoveDateInput');
    if (!dateInput.value) dateInput.value = tashkentToday();
    updateAccMoveHint();
  }

  function updateAccMoveHint() {
    const items = companyPanel.accCatalog?.items || [];
    const selected = items.find((i) => i.itemId === byId('accMoveItemSelect').value);
    setText('accMoveStockHint', selected ? `Joriy qoldiq: ${fmtAccQty(selected.currentQty, selected.unit)}` : 'Aksesuar tanlanmagan');
    setText('accMoveUnitSuffix', selected?.unit || 'dona');
    const isAdjust = companyPanel.accMoveKind === 'ADJUST';
    setText('accMoveQtyLabel', isAdjust ? 'Haqiqiy yangi qoldiq' : 'Miqdor');
    setText('accMoveNoteLabel', isAdjust ? 'Tuzatish sababi *' : 'Izoh (ixtiyoriy)');
  }

  function openQuickAccMove(itemId, kind) {
    companyPanel.accMoveKind = kind;
    companyPanel.accMoveOpId = null;
    for (const btn of document.querySelectorAll('#accMoveKindGroup [data-acc-kind]')) {
      btn.classList.toggle('selected', btn.dataset.accKind === kind);
    }
    populateAccMoveSelects();
    if (itemId) byId('accMoveItemSelect').value = itemId;
    updateAccMoveHint();
    showAccTab('move');
    byId('accMoveQtyInput').focus();
  }

  async function submitAccMovement() {
    const itemId = byId('accMoveItemSelect').value;
    if (!itemId) return coToast('Aksesuarni tanlang.', 'error');
    const rawQty = byId('accMoveQtyInput').value.trim().replace(',', '.');
    const qtyNum = Number(rawQty);
    const kind = companyPanel.accMoveKind;
    if (!/^\d{1,9}(\.\d{1,3})?$/.test(rawQty) || !Number.isFinite(qtyNum) || (kind !== 'ADJUST' && qtyNum <= 0)) {
      return coToast('Miqdorni to‘g‘ri kiriting.', 'error');
    }
    const note = byId('accMoveNoteInput').value.trim();
    if (kind === 'ADJUST' && !note) return coToast('Tuzatish sababini yozing.', 'error');

    const movementDate = byId('accMoveDateInput').value || tashkentToday();
    const modelId = byId('accMoveModelSelect').value || null;
    if (!companyPanel.accMoveOpId) companyPanel.accMoveOpId = crypto.randomUUID();

    const body = { opId: companyPanel.accMoveOpId, itemId, kind, movementDate, modelId, note: note || null };
    if (kind === 'ADJUST') body.targetQty = rawQty; else body.qty = rawQty;

    const btn = byId('accMoveSubmit');
    btn.disabled = true;
    btn.textContent = 'Saqlanmoqda…';
    try {
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/accessories/movements`, {
        method: 'POST',
        body
      });
      companyPanel.accMoveOpId = null;
      byId('accMoveQtyInput').value = '';
      byId('accMoveNoteInput').value = '';
      haptic('success');
      coToast(kind === 'IN' ? 'Kirim saqlandi.' : kind === 'OUT' ? 'Ishlatilgan chiqim saqlandi.' : 'Qoldiq tuzatildi.');
      await loadAccessoriesData();
    } catch (error) {
      coToast(`Saqlanmadi: ${errorText(error)}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Saqlash';
    }
  }

  function renderAccessoriesHistory() {
    const host = byId('accHistoryList');
    host.replaceChildren();
    const list = companyPanel.accMovements || [];
    if (!list.length) {
      host.appendChild(coText('p', 'co-empty', 'Harakatlar topilmadi.'));
      return;
    }
    for (const m of list) {
      const row = coText('div', 'co-expense-row');
      const left = coText('span');
      const title = `${m.itemName || 'Aksesuar'}${m.itemColor ? ` (${m.itemColor})` : ''} · ${ACC_KIND_LABEL[m.kind] || m.kind}`;
      left.appendChild(coText('b', '', title));
      const details = [m.movementDate, m.modelName, m.note, m.isVoided ? 'BEKOR QILINGAN' : null].filter(Boolean).join(' · ');
      left.appendChild(coText('small', '', details));

      const right = coText('div', 'acc-history-right');
      const sign = m.qtyDelta > 0 ? '+' : '−';
      right.appendChild(coText('strong', m.qtyDelta > 0 ? 'tone-green' : 'tone-amber', `${sign}${fmtAccQty(m.qty, m.unit)}`));
      if (m.kind !== 'VOID' && !m.isVoided) {
        const voidBtn = coText('button', 'acc-mini-btn is-danger', 'Bekor');
        voidBtn.type = 'button';
        voidBtn.addEventListener('click', () => { void voidAccMovement(m); });
        right.appendChild(voidBtn);
      }
      row.append(left, right);
      host.appendChild(row);
    }
  }

  async function voidAccMovement(m) {
    const ok = await confirmAction('Harakatni bekor qilish', `${m.itemName} (${ACC_KIND_LABEL[m.kind]} ${fmtAccQty(m.qty, m.unit)}) bekor qilinib, qoldiq qaytariladi.`, 'Bekor qilish');
    if (!ok) return;
    try {
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/accessories/movements/${encodeURIComponent(m.movementId)}/void`, {
        method: 'POST',
        body: { opId: crypto.randomUUID(), note: 'Admin WebApp orqali bekor qilindi' }
      });
      haptic('success');
      coToast('Harakat bekor qilindi.');
      await loadAccessoriesData();
    } catch (error) {
      coToast(`Bekor qilinmadi: ${errorText(error)}`, 'error');
    }
  }

  function renderAccessoriesStats() {
    const stats = companyPanel.accStats;
    const unitsHost = byId('accStatsUnits');
    const itemsHost = byId('accStatsItems');
    const modelsHost = byId('accStatsModels');
    unitsHost.replaceChildren();
    itemsHost.replaceChildren();
    modelsHost.replaceChildren();
    if (!stats) {
      itemsHost.appendChild(coText('p', 'co-empty', 'Yuklanmoqda…'));
      return;
    }
    for (const u of stats.byUnit || []) {
      const box = coText('article');
      box.appendChild(coText('span', '', `${u.unit.toUpperCase()} · QOLDIQ`));
      box.appendChild(coText('strong', 'tone-blue', fmtAccQty(u.currentQty, u.unit)));
      box.appendChild(coText('small', 'co-muted', `+${fmtAccQty(u.inQty)} / −${fmtAccQty(u.outQty)}`));
      unitsHost.appendChild(box);
    }
    if (!(stats.byItem || []).length) itemsHost.appendChild(coText('p', 'co-empty', 'Ma’lumot yo‘q.'));
    for (const row of stats.byItem || []) {
      const line = coText('div', 'co-expense-row');
      const left = coText('span');
      left.appendChild(coText('b', '', `${row.name}${row.color ? ` (${row.color})` : ''}`));
      left.appendChild(coText('small', '', `+${fmtAccQty(row.inQty, row.unit)} kirim · −${fmtAccQty(row.outQty, row.unit)} sarf`));
      line.append(left, coText('strong', row.isLowStock ? 'tone-red' : '', fmtAccQty(row.currentQty, row.unit)));
      itemsHost.appendChild(line);
    }
    if (!(stats.byModel || []).length) modelsHost.appendChild(coText('p', 'co-empty', 'Tanlangan davrda modelga biriktirilgan sarf yo‘q.'));
    for (const row of stats.byModel || []) {
      const line = coText('div', 'co-expense-row');
      const left = coText('span');
      left.appendChild(coText('b', '', row.modelName));
      left.appendChild(coText('small', '', row.itemName));
      line.append(left, coText('strong', 'tone-amber', fmtAccQty(row.outQty, row.unit)));
      modelsHost.appendChild(line);
    }
  }

  function renderAccessoriesAccess() {
    const host = byId('accAccessList');
    host.replaceChildren();
    const list = companyPanel.accAccessUsers || [];
    if (!list.length) {
      host.appendChild(coText('p', 'co-empty', 'Alohida Telegram ID biriktirilmagan.'));
      return;
    }
    for (const u of list) {
      const row = coText('div', 'co-expense-row');
      const left = coText('span');
      left.appendChild(coText('b', '', u.label || `Telegram ID: ${u.telegramId}`));
      left.appendChild(coText('small', '', `ID: ${u.telegramId}`));
      const btn = coText('button', 'acc-mini-btn is-danger', 'O‘chirish');
      btn.type = 'button';
      btn.addEventListener('click', () => { void revokeAccAccessUser(u); });
      row.append(left, btn);
      host.appendChild(row);
    }
  }

  async function addAccAccessUser() {
    const telegramId = byId('accAccessTelegramInput').value.trim();
    const label = byId('accAccessLabelInput').value.trim();
    if (!/^\d{1,24}$/.test(telegramId)) return coToast('Telegram ID faqat raqamlardan iborat bo‘lsin.', 'error');
    const btn = byId('accAccessAddBtn');
    btn.disabled = true;
    try {
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/accessories/access`, {
        method: 'POST',
        body: { telegramId, label: label || null }
      });
      byId('accAccessTelegramInput').value = '';
      byId('accAccessLabelInput').value = '';
      haptic('success');
      coToast('Telegram ID ga dostup berildi.');
      await loadAccessoriesAccess();
    } catch (error) {
      coToast(`Saqlanmadi: ${errorText(error)}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function revokeAccAccessUser(user) {
    const ok = await confirmAction('Dostupni bekor qilish', `Telegram ID ${user.telegramId} endi Aksesuarlar bo‘limini ko‘ra olmaydi.`, 'Bekor qilish');
    if (!ok) return;
    try {
      await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/accessories/access/${encodeURIComponent(user.telegramId)}/revoke`, {
        method: 'POST',
        body: {}
      });
      haptic('success');
      coToast('Dostup bekor qilindi.');
      await loadAccessoriesAccess();
    } catch (error) {
      coToast(`Bekor qilinmadi: ${errorText(error)}`, 'error');
    }
  }

  function openAccItemSheet(item = null) {
    companyPanel.accEditItem = item;
    setText('accItemSheetTitle', item ? 'Aksesuarni tahrirlash' : 'Yangi aksesuar');
    byId('accItemNameInput').value = item?.name || '';
    byId('accItemCategoryInput').value = item?.category || '';
    byId('accItemUnitInput').value = item?.unit || 'dona';
    byId('accItemColorInput').value = item?.color || '';
    byId('accItemMinInput').value = item ? String(item.minQty) : '0';
    byId('accItemInitialInput').value = '0';
    byId('accItemInitialWrap').hidden = Boolean(item);
    openSheet('companyAccItemSheet');
  }

  async function saveAccItem() {
    const name = byId('accItemNameInput').value.trim();
    if (!name) return coToast('Aksesuar nomini kiriting.', 'error');
    const category = byId('accItemCategoryInput').value.trim() || null;
    const unit = byId('accItemUnitInput').value || 'dona';
    const color = byId('accItemColorInput').value.trim() || null;
    const minRaw = (byId('accItemMinInput').value.trim() || '0').replace(',', '.');
    if (!/^\d{1,9}(\.\d{1,3})?$/.test(minRaw)) return coToast('Minimal qoldiqni to‘g‘ri kiriting.', 'error');

    const btn = byId('accItemSaveBtn');
    btn.disabled = true;
    btn.textContent = 'Saqlanmoqda…';
    try {
      if (companyPanel.accEditItem) {
        await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/accessories/items/${encodeURIComponent(companyPanel.accEditItem.itemId)}/update`, {
          method: 'POST',
          body: { name, category, unit, color, minQty: minRaw }
        });
        coToast('Aksesuar yangilandi.');
      } else {
        const initRaw = (byId('accItemInitialInput').value.trim() || '0').replace(',', '.');
        if (!/^\d{1,9}(\.\d{1,3})?$/.test(initRaw)) {
          btn.disabled = false; btn.textContent = 'Saqlash';
          return coToast('Boshlang‘ich qoldiqni to‘g‘ri kiriting.', 'error');
        }
        await request(`${API}/companies/${encodeURIComponent(companyPanel.companyId)}/accessories/items`, {
          method: 'POST',
          body: { opId: crypto.randomUUID(), name, category, unit, color, minQty: minRaw, initialQty: initRaw }
        });
        coToast('Yangi aksesuar qo‘shildi.');
      }
      haptic('success');
      closeSheet('companyAccItemSheet');
      await loadAccessoriesData();
    } catch (error) {
      coToast(`Saqlanmadi: ${errorText(error)}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Saqlash';
    }
  }

  function formatActivationDate(iso) {
    if (!iso) return '—';
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return '—';
    return new Intl.DateTimeFormat('uz-UZ', {
      timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(parsed);
  }

  function updateActivationSummaryUI() {
    const pendingCount = companyPanel.devicePending.length;
    const approvedCount = companyPanel.deviceApproved.length;
    const badge = byId('companyActivationsBadge');
    if (badge) {
      badge.textContent = String(pendingCount);
      badge.hidden = pendingCount === 0;
    }
    const warning = byId('companyDeviceWarning');
    if (warning) warning.hidden = !state.access?.activationAdmin || pendingCount === 0;
    setText('companyDeviceWarningTitle', `${pendingCount} ta qurilma aktivatsiya kutmoqda`);
    setText('companyActivationsSub', pendingCount
      ? `${pendingCount} ta kutilmoqda · ${approvedCount} ta faol`
      : `${approvedCount} ta faol qurilma`);
    setText('companyPendingDevicesCount', String(pendingCount));
    setText('companyApprovedDevicesCount', String(approvedCount));
  }

  function openDeviceRejectModal(item) {
    companyPanel.deviceRejectTarget = item;
    setText('companyDeviceRejectHwid', item.machineId || item.requestId);
    const input = byId('companyDeviceRejectReason');
    if (input) input.value = '';
    openSheet('companyDeviceRejectSheet');
  }

  async function runDeviceMutation(requestId, action, payload, successMessage) {
    if (companyPanel.deviceBusyId) return;
    companyPanel.deviceBusyId = requestId;
    renderDeviceActivations();
    try {
      await request(`${API}/device-activations/${encodeURIComponent(requestId)}/${action}`, {
        method: 'POST',
        body: payload
      });
      haptic('success');
      coToast(successMessage);
      await loadDeviceActivations();
    } catch (error) {
      coToast(`Amal bajarilmadi: ${errorText(error)}`, 'error');
    } finally {
      companyPanel.deviceBusyId = '';
      renderDeviceActivations();
    }
  }

  function renderDeviceActivations() {
    updateActivationSummaryUI();
    const pendingHost = byId('companyPendingDevices');
    const approvedHost = byId('companyApprovedDevices');
    if (!pendingHost || !approvedHost) return;
    const busy = Boolean(companyPanel.deviceBusyId);
    const companies = companyPanel.deviceCompanies.length
      ? companyPanel.deviceCompanies
      : [{ companyId: companyPanel.companyId || 'comp_novda', companyName: 'Novda', allowedRoles: ['admin', 'type', 'print'] }];

    pendingHost.replaceChildren();
    if (!companyPanel.devicePending.length) {
      pendingHost.appendChild(coText('p', 'co-empty', 'Tasdiq kutayotgan qurilmalar yo‘q.'));
    } else {
      for (const item of companyPanel.devicePending) {
        const card = node('article', 'co-card dev-card');
        const head = node('div', 'dev-card-head');
        const info = node('div');
        info.appendChild(node('div', 'dev-hwid', item.machineId || '—'));
        info.appendChild(node('div', 'dev-meta', `${formatActivationDate(item.requestedAt)} · ${item.requestId}`));
        head.appendChild(info);
        head.appendChild(node('em', 'co-pill', 'PENDING'));
        card.appendChild(head);

        const controls = node('div', 'dev-controls');
        const companySelect = node('select', 'co-text-input');
        for (const company of companies) {
          const opt = node('option', '', `${company.companyName || company.companyId} (${company.companyId})`);
          opt.value = company.companyId;
          companySelect.appendChild(opt);
        }
        const preferredCompany = companies.find((c) => c.companyId === (companyPanel.companyId || 'comp_novda')) || companies[0];
        if (preferredCompany) companySelect.value = preferredCompany.companyId;
        companySelect.disabled = busy;

        const roleSelect = node('select', 'co-text-input');
        const populateRoles = () => {
          const chosen = companies.find((c) => c.companyId === companySelect.value);
          const roles = Array.isArray(chosen?.allowedRoles) && chosen.allowedRoles.length ? chosen.allowedRoles : ['admin', 'type', 'print'];
          const prev = roleSelect.value;
          roleSelect.replaceChildren();
          for (const roleName of roles) {
            const opt = node('option', '', roleName);
            opt.value = roleName;
            roleSelect.appendChild(opt);
          }
          roleSelect.value = roles.includes(prev) ? prev : (roles.includes('type') ? 'type' : roles[0]);
        };
        populateRoles();
        companySelect.addEventListener('change', populateRoles);
        roleSelect.disabled = busy;

        controls.appendChild(companySelect);
        controls.appendChild(roleSelect);
        card.appendChild(controls);

        const actions = node('div', 'dev-actions');
        const approveBtn = node('button', 'acc-mini-btn is-in', companyPanel.deviceBusyId === item.requestId ? 'Bajarilmoqda…' : 'Tasdiqlash');
        approveBtn.type = 'button';
        approveBtn.disabled = busy;
        approveBtn.addEventListener('click', async () => {
          const companyId = companySelect.value;
          const role = roleSelect.value;
          const ok = await confirmAction('Qurilmani tasdiqlash',
            `${item.machineId} qurilmasini ${companyId} (${role}) uchun tasdiqlaysizmi?`, 'Tasdiqlash');
          if (!ok) return;
          void runDeviceMutation(item.requestId, 'approve', { companyId, role }, 'Qurilma tasdiqlandi');
        });
        const rejectBtn = node('button', 'acc-mini-btn is-danger', 'Rad etish');
        rejectBtn.type = 'button';
        rejectBtn.disabled = busy;
        rejectBtn.addEventListener('click', () => openDeviceRejectModal(item));
        actions.appendChild(approveBtn);
        actions.appendChild(rejectBtn);
        card.appendChild(actions);
        pendingHost.appendChild(card);
      }
    }

    approvedHost.replaceChildren();
    if (!companyPanel.deviceApproved.length) {
      approvedHost.appendChild(coText('p', 'co-empty', 'Tasdiqlangan qurilmalar yo‘q.'));
    } else {
      for (const item of companyPanel.deviceApproved) {
        const card = node('article', 'co-card dev-card');
        const head = node('div', 'dev-card-head');
        const info = node('div');
        info.appendChild(node('div', 'dev-hwid', item.machineId || '—'));
        info.appendChild(node('div', 'dev-meta', `${item.companyName || item.companyId || '—'} · ${item.role || '—'} · ${formatActivationDate(item.approvedAt)}`));
        head.appendChild(info);
        head.appendChild(node('em', 'co-pill', 'APPROVED'));
        card.appendChild(head);

        const actions = node('div', 'dev-actions');
        const revokeBtn = node('button', 'acc-mini-btn is-danger', companyPanel.deviceBusyId === item.requestId ? 'Bajarilmoqda…' : 'Bekor qilish');
        revokeBtn.type = 'button';
        revokeBtn.disabled = busy;
        revokeBtn.addEventListener('click', async () => {
          const ok = await confirmAction('Aktivatsiyani bekor qilish',
            `${item.machineId} (${item.companyId}) qurilmasining aktivatsiyasini bekor qilasizmi?`, 'Bekor qilish');
          if (!ok) return;
          void runDeviceMutation(item.requestId, 'revoke', { target: item.requestId }, 'Aktivatsiya bekor qilindi');
        });
        actions.appendChild(revokeBtn);
        card.appendChild(actions);
        approvedHost.appendChild(card);
      }
    }
  }

  async function loadDeviceActivations() {
    if (!state.access?.activationAdmin) return;
    const result = await request(`${API}/device-activations`);
    companyPanel.devicePending = Array.isArray(result.pending) ? result.pending : [];
    companyPanel.deviceApproved = Array.isArray(result.approved) ? result.approved : [];
    companyPanel.deviceCompanies = Array.isArray(result.companies) ? result.companies : [];
    renderDeviceActivations();
  }

  function bindCompanyAdminApp() {
    document.querySelectorAll('.co-bottom-nav [data-co-tab]').forEach((button) => button.addEventListener('click', () => {
      const screen = button.dataset.coTab;
      if (isAccessoriesOnly() && screen !== 'accessories') return;
      companyPanel.pickMode = null;
      coShowScreen(screen, screen);
      if (screen === 'workers') renderCompanyWorkers();
      if (screen === 'parties') renderCompanyParties();
      if (screen === 'profit') void loadProfit();
      if (screen === 'accessories') void loadAccessoriesData();
    }));
    document.querySelectorAll('[data-co-go]').forEach((button) => button.addEventListener('click', () => {
      const target = button.dataset.coGo;
      if (target === 'models') openModels(null, currentScreen());
      else { coShowScreen(target, target); if (target === 'parties') renderCompanyParties(); }
    }));
    byId('companyClose').addEventListener('click', () => { void handleNavigateBack(); });
    byId('companyRefresh').addEventListener('click', () => { void refreshAll(); });
    byId('companyPeriodSelect').addEventListener('change', async (event) => {
      companyPanel.periodId = event.target.value;
      restoreCompanyWorkerFilter();
      if (currentScreen() === 'profit') void loadProfit();
      await loadCompanyAdminData();
    });
    byId('companyWorkerSearch').addEventListener('input', (event) => { companyPanel.workerQuery = event.target.value; saveCompanyWorkerFilter(); renderCompanyWorkers(); });
    byId('companyWorkerFilters').addEventListener('click', (event) => {
      const button = event.target.closest('[data-filter]'); if (!button) return;
      companyPanel.workerFilter = button.dataset.filter;
      saveCompanyWorkerFilter();
      byId('companyWorkerFilters').querySelectorAll('button').forEach((item) => item.classList.toggle('selected', item === button));
      renderCompanyWorkers();
    });
    byId('companyPartyFilters').addEventListener('click', (event) => {
      const button = event.target.closest('[data-filter]'); if (!button) return;
      companyPanel.partyFilter = button.dataset.filter;
      byId('companyPartyFilters').querySelectorAll('button').forEach((item) => item.classList.toggle('selected', item === button));
      renderCompanyParties();
    });

    byId('companyAdvanceAction').addEventListener('click', () => startWorkerPick('AVANS'));
    byId('companyFineAction').addEventListener('click', () => startWorkerPick('JARIMA'));
    byId('companyDetailAdvance').addEventListener('click', () => openCompanyAdvance(companyPanel.selectedWorker, 'AVANS', 'worker-detail'));
    byId('companyDetailFineBtn').addEventListener('click', () => openCompanyAdvance(companyPanel.selectedWorker, 'JARIMA', 'worker-detail'));
    byId('companyDetailStatus').addEventListener('click', () => { void toggleWorkerStatus(); });
    byId('companyDetailUnbind').addEventListener('click', () => { void unbindWorkerTelegram(); });

    byId('companyAdjustType').addEventListener('click', (event) => {
      const button = event.target.closest('button[data-type]');
      if (button) { setAdjustType(button.dataset.type); haptic('select'); }
    });
    byId('companyAdvanceChips').addEventListener('click', (event) => {
      const chip = event.target.closest('button[data-amount]');
      if (!chip) return;
      byId('companyAdvanceAmountInput').value = coMoney(Number(chip.dataset.amount));
      haptic('select');
      updateAdjustCalc();
    });
    const amountInput = byId('companyAdvanceAmountInput');
    amountInput.addEventListener('input', () => {
      const digits = amountInput.value.replace(/\D/g, '').slice(0, 12);
      amountInput.value = digits ? coMoney(Number(digits)) : '';
      updateAdjustCalc();
    });
    byId('companyAdvanceSubmit').addEventListener('click', () => {
      const target = companyPanel.selectedWorker;
      if (!target) return coToast('Ishchi tanlanmagan.');
      const amount = adjustAmount();
      if (!Number.isSafeInteger(amount) || amount <= 0) return coToast('Summani musbat butun son ko‘rinishida kiriting.', 'error');
      const note = byId('companyAdvanceNoteInput').value.trim() || ADJUST[companyPanel.adjustType].label;
      void submitCompanyAdvanceAction(target, amount, note, companyPanel.adjustType);
    });
    byId('companyAdvanceWorkerCard').addEventListener('click', () => startWorkerPick(companyPanel.adjustType));
    byId('companySuccessReturnWorker').addEventListener('click', () => {
      if (companyPanel.selectedWorker) openCompanyWorker(companyPanel.selectedWorker);
      else coShowScreen('workers');
    });
    byId('companySuccessGoHome').addEventListener('click', () => coShowScreen('home'));

    byId('companyExport').addEventListener('click', () => downloadCompanyCsv(false));
    byId('companySettingsExport').addEventListener('click', () => downloadCompanyCsv(false));
    byId('companyDetailExport').addEventListener('click', () => downloadCompanyCsv(true));
    byId('companyClosePeriod').addEventListener('click', openClosePeriodSheet);
    byId('companySettingsClosePeriod').addEventListener('click', openClosePeriodSheet);
    byId('companyPeriodEndDate').addEventListener('input', updatePeriodSheetPreview);
    byId('companyPeriodConfirm').addEventListener('click', () => { void closeCompanyPeriod(); });
    byId('companyPeriodSheetClose').addEventListener('click', () => closeSheet('companyPeriodSheet'));

    byId('companyApplyBulk').addEventListener('click', () => {
      const amount = Number(byId('companyBulkRate').value);
      if (!Number.isSafeInteger(amount) || amount <= 0) return coToast('Narxni musbat butun son kiriting.', 'error');
      const rates = draftRates();
      let filled = 0;
      rates.forEach((rate, index) => { if (!(Number(rate) > 0)) { rates[index] = amount; filled += 1; } });
      byId('companyBulkRate').value = '';
      renderCompanyModelDetail();
      coToast(filled ? `${filled} ta bo‘sh narx to‘ldirildi. Saqlashni unutmang.` : 'Bo‘sh narx yo‘q.');
    });
    byId('companySaveRates').addEventListener('click', () => { void saveCompanyModelRates(); });
    byId('companyAllTickets').addEventListener('click', () => {
      const worker = companyPanel.selectedWorker;
      const host = byId('companyAllWorkerTickets');
      host.replaceChildren();
      const tickets = workerTickets(worker);
      setText('companyTicketsCaption', `${worker?.name || 'Ishchi'} · ${tickets.length} ta · ${selectedPeriod()?.name || ''}`);
      if (!tickets.length) host.appendChild(coText('p', 'co-empty', 'Operatsiyalar topilmadi.'));
      tickets.forEach((ticket) => host.appendChild(companyTicketCard(ticket)));
      coShowScreen('tickets', 'workers');
    });

    byId('companyDailyPrev').addEventListener('click', () => { companyPanel.dailyDate = addDays(companyPanel.dailyDate || tashkentToday(), -1); void loadDailyReport(); });
    byId('companyDailyNext').addEventListener('click', () => {
      const next = addDays(companyPanel.dailyDate || tashkentToday(), 1);
      if (next > tashkentToday()) return;
      companyPanel.dailyDate = next;
      void loadDailyReport();
    });

    byId('companyCloseSheet').addEventListener('click', () => closeSheet('companyModelSheet'));
    byId('companyPriceSheetClose').addEventListener('click', () => closeSheet('companyPriceSheet'));
    byId('companyPriceSave').addEventListener('click', () => { void savePrices(); });
    byId('companyExpenseAdd').addEventListener('click', openExpenseSheet);
    byId('companyExpenseSheetClose').addEventListener('click', () => closeSheet('companyExpenseSheet'));
    byId('companyExpenseSave').addEventListener('click', () => { void saveExpense(); });
    const expenseAmount = byId('companyExpenseAmount');
    expenseAmount.addEventListener('input', () => {
      const digits = expenseAmount.value.replace(/\D/g, '').slice(0, 12);
      expenseAmount.value = digits ? coMoney(Number(digits)) : '';
    });
    byId('companyConfirmOk').addEventListener('click', () => settleConfirm(true));
    byId('companyConfirmCancel').addEventListener('click', () => settleConfirm(false));
    for (const id of ['companyModelSheet', 'companyPeriodSheet', 'companyConfirmSheet', 'companyPriceSheet', 'companyExpenseSheet', 'companyAccItemSheet', 'companyDeviceRejectSheet']) {
      byId(id).addEventListener('click', (event) => {
        if (event.target !== byId(id)) return;
        if (id === 'companyConfirmSheet') settleConfirm(false); else closeSheet(id);
      });
    }
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (!byId('companyConfirmSheet').hidden) settleConfirm(false);
      else { closeSheet('companyModelSheet'); closeSheet('companyPeriodSheet'); closeSheet('companyPriceSheet'); closeSheet('companyExpenseSheet'); closeSheet('companyAccItemSheet'); closeSheet('companyDeviceRejectSheet'); }
    });

    byId('companyActivationsBtn').addEventListener('click', () => {
      if (!state.access?.activationAdmin) return;
      coShowScreen('activations', 'settings');
      void loadDeviceActivations().catch((error) => coToast(`Ma’lumotlar olinmadi: ${errorText(error)}`, 'error'));
    });
    byId('companyDeviceWarningBtn')?.addEventListener('click', () => {
      if (!state.access?.activationAdmin) return;
      coShowScreen('activations', 'settings');
      void loadDeviceActivations().catch((error) => coToast(`Ma’lumotlar olinmadi: ${errorText(error)}`, 'error'));
    });
    byId('companyActivationsRefresh').addEventListener('click', () => {
      void loadDeviceActivations()
        .then(() => coToast('Ro‘yxat yangilandi'))
        .catch((error) => coToast(`Yangilanmadi: ${errorText(error)}`, 'error'));
    });
    byId('companyDeviceRejectCancel').addEventListener('click', () => closeSheet('companyDeviceRejectSheet'));
    byId('companyDeviceRejectConfirm').addEventListener('click', () => {
      const target = companyPanel.deviceRejectTarget;
      const reason = String(byId('companyDeviceRejectReason')?.value || '').trim();
      if (!target) return closeSheet('companyDeviceRejectSheet');
      if (!reason) return coToast('Rad etish sababini kiriting.', 'error');
      closeSheet('companyDeviceRejectSheet');
      void runDeviceMutation(target.requestId, 'reject', { reason }, 'So‘rov rad etildi');
    });

    // Accessories bindings
    byId('accSubTabs').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-acc-tab]');
      if (!btn) return;
      showAccTab(btn.dataset.accTab);
      if (btn.dataset.accTab === 'history') void loadAccessoriesData();
    });
    byId('accSearchInput').addEventListener('input', (event) => { companyPanel.accSearch = event.target.value; renderAccessoriesStock(); });
    byId('accLowFilterBtn').addEventListener('click', (event) => {
      companyPanel.accOnlyLow = !companyPanel.accOnlyLow;
      event.currentTarget.classList.toggle('selected', companyPanel.accOnlyLow);
      renderAccessoriesStock();
    });
    byId('accNewItemBtn').addEventListener('click', () => openAccItemSheet(null));
    byId('accItemSheetClose').addEventListener('click', () => closeSheet('companyAccItemSheet'));
    byId('accItemSaveBtn').addEventListener('click', () => { void saveAccItem(); });
    byId('accMoveKindGroup').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-acc-kind]');
      if (!btn) return;
      companyPanel.accMoveKind = btn.dataset.accKind;
      companyPanel.accMoveOpId = null;
      byId('accMoveKindGroup').querySelectorAll('button').forEach((b) => b.classList.toggle('selected', b === btn));
      updateAccMoveHint();
    });
    byId('accMoveItemSelect').addEventListener('change', () => { companyPanel.accMoveOpId = null; updateAccMoveHint(); });
    byId('accMoveSubmit').addEventListener('click', () => { void submitAccMovement(); });
    byId('accHistoryFilters').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-acc-kind-filter]');
      if (!btn) return;
      companyPanel.accHistoryKind = btn.dataset.accKindFilter;
      byId('accHistoryFilters').querySelectorAll('button').forEach((b) => b.classList.toggle('selected', b === btn));
      void loadAccessoriesData();
    });
    byId('accStatsRangeGroup').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-acc-days]');
      if (!btn) return;
      companyPanel.accStatsDays = Number(btn.dataset.accDays);
      byId('accStatsRangeGroup').querySelectorAll('button').forEach((b) => b.classList.toggle('selected', b === btn));
      void loadAccessoriesStats();
    });
    byId('accAccessAddBtn').addEventListener('click', () => { void addAccAccessUser(); });
  }

  function configureRoleNavigation() {
    const onlyAcc = isAccessoriesOnly();
    const nav = byId('companyBottomNav');
    if (nav) {
      nav.classList.toggle('has-6-tabs', !onlyAcc);
      nav.classList.toggle('is-single-tab', onlyAcc);
      nav.querySelectorAll('[data-co-tab]').forEach((btn) => {
        btn.hidden = onlyAcc && btn.dataset.coTab !== 'accessories';
      });
    }
    const accessBtn = byId('accAccessTabBtn');
    if (accessBtn) accessBtn.hidden = onlyAcc;
    const actBtn = byId('companyActivationsBtn');
    const canActivate = Boolean(state.access?.activationAdmin);
    if (actBtn) actBtn.hidden = !canActivate;
    if (canActivate) void loadDeviceActivations().catch(() => {});
    if (onlyAcc && companyPanel.accTab === 'access') showAccTab('stock');
  }

  bindCompanyAdminApp();

  async function openAdminCompany(companyId) {
    if (!Array.isArray(state.access?.companyIds) || !state.access.companyIds.includes(companyId)) {
      throw new Error('ADMIN_COMPANY_SCOPE_REQUIRED');
    }
    configureRoleNavigation();
    await startCompanyAdminApp(companyId);
    byId('authGate').hidden = true;
    byId('companyPicker').hidden = true;
    byId('companyAdminApp').hidden = false;
    document.body.classList.add('company-admin-session');
    byId('changeCompany').hidden = state.access.companyIds.length < 2;
    if (isAccessoriesOnly()) coShowScreen('accessories', 'accessories');
    else coShowScreen('home', 'home');
  }

  async function showCompanyPicker() {
    const result = await request(`${API}/companies`);
    const allowed = new Set(state.access.companyIds);
    const choices = (result.companies || []).filter((company) => allowed.has(company.companyId));
    if (!choices.length) throw new Error('ADMIN_COMPANY_SCOPE_REQUIRED');
    const host = byId('companyPickerOptions');
    const error = byId('companyPickerError');
    host.replaceChildren();
    error.hidden = true;
    for (const company of choices) {
      const button = node('button', `button ${company.companyId === companyPanel.companyId ? 'button-primary' : 'button-secondary'}`, company.companyName || company.companyId);
      button.type = 'button';
      button.dataset.companyId = company.companyId;
      button.addEventListener('click', async () => {
        host.querySelectorAll('button').forEach((item) => { item.disabled = true; });
        error.hidden = true;
        try { await openAdminCompany(company.companyId); }
        catch {
          error.textContent = 'Kompaniya maʼlumotlarini yuklab bo‘lmadi. Qayta urinib ko‘ring.';
          error.hidden = false;
        } finally { host.querySelectorAll('button').forEach((item) => { item.disabled = false; }); }
      });
      host.appendChild(button);
    }
    byId('authGate').hidden = true;
    byId('companyAdminApp').hidden = true;
    document.body.classList.remove('company-admin-session');
    byId('companyPicker').hidden = false;
  }

  byId('changeCompany').addEventListener('click', () => {
    void showCompanyPicker().catch(() => showAuthError('Kompaniyalarni yuklab bo‘lmadi.'));
  });

  // A session token lives 15 minutes from issue. Renew it 10 minutes after issue (measured on this
  // device's clock, so server/phone clock skew does not matter) while the panel stays open.
  const SESSION_RENEW_AFTER_MS = 10 * 60 * 1000;
  const SESSION_RETRY_MS = 30 * 1000;

  function scheduleExpiryWarning(delayMs = SESSION_RENEW_AFTER_MS) {
    window.clearTimeout(state.expiryTimer);
    state.renewAt = Date.now() + delayMs;
    state.expiryTimer = window.setTimeout(() => { void renewSession().catch(() => {}); }, delayMs);
  }

  function renewSession() {
    if (state.renewing) return state.renewing;
    state.renewing = (async () => {
      try {
        const result = await request(`${API}/session/refresh`, { method: 'POST', body: {}, skipRenew: true });
        if (!result.session?.token) throw new Error('ADMIN_SESSION_INVALID');
        state.sessionToken = result.session.token;
        state.expiresAt = result.session.expiresAt;
        if (result.access) state.access = result.access;
        scheduleExpiryWarning();
      } catch (error) {
        // 401/403 already shows the "reopen" screen via request(); a network error retries shortly.
        if (state.sessionToken) scheduleExpiryWarning(SESSION_RETRY_MS);
        throw error;
      } finally {
        state.renewing = null;
      }
    })();
    return state.renewing;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.sessionToken && Date.now() >= state.renewAt) {
      void renewSession().catch(() => {});
    }
  });

  async function beginAuthentication() {
    enforceLightModeTheme();
    byId('authError').hidden = true;
    byId('retryAuth').hidden = true;
    byId('authSpinner').hidden = false;
    byId('authMessage').textContent = 'Telegram orqali kirish tekshirilmoqda…';
    if (!telegram || typeof telegram.initData !== 'string' || !telegram.initData) {
      showAuthError('Panelni Telegram’dagi admin bot tugmasi orqali oching.', { retry: false, detail: '' });
      return;
    }
    try {
      telegram.ready();
      telegram.expand();
      try {
        enforceLightModeTheme();
        if (telegram.BackButton) telegram.BackButton.onClick(() => { void handleNavigateBack(); });
        telegram.onEvent?.('themeChanged', enforceLightModeTheme);
      } catch { }
      const result = await request(`${API}/session`, {
        method: 'POST', auth: false, body: { initData: telegram.initData }
      });
      state.sessionToken = result.session.token;
      state.expiresAt = result.session.expiresAt;
      scheduleExpiryWarning();
      state.user = result.user;
      state.access = result.access;
      const session = await request(`${API}/session`);
      if (String(session.session.telegramId) !== String(state.user.id)) throw new Error('ADMIN_SESSION_INVALID');
      state.sessionActorId = String(state.user.id);
      state.access = session.access || state.access;
      if (!state.access) throw new Error('ADMIN_SESSION_INVALID');
      // Keep the loader up until a real screen replaces it, so no blank page shows while data loads.
      byId('authMessage').textContent = 'Maʼlumotlar yuklanmoqda…';
      if (!Array.isArray(state.access.companyIds) || !state.access.companyIds.length) {
        throw new Error('ADMIN_SESSION_INVALID');
      }
      if (state.access.companyIds.length === 1) await openAdminCompany(state.access.companyIds[0]);
      else await showCompanyPicker();
      if (telegram.BackButton) telegram.BackButton.hide();
    } catch (error) {
      window.clearTimeout(state.expiryTimer);
      state.renewAt = Infinity;
      state.sessionToken = '';
      state.expiresAt = 0;
      state.user = null;
      state.sessionActorId = '';
      state.access = null;
      if (error.code === 'ADMIN_TELEGRAM_ID_NOT_AUTHORIZED') {
        showAuthError('Ushbu Telegram akkaunti administrator sifatida biriktirilmagan.', { retry: false });
      } else if (error.code === 'WEBAPP_AUTH_EXPIRED') {
        showAuthError('Kirish havolasi eskirgan.', { detail: 'Panelni yopib, bot orqali qayta oching.', closeInstead: Boolean(telegram?.close) });
      } else {
        showAuthError('Kirish yakunlanmadi.', { detail: `Internet aloqasini tekshirib, qayta urinib ko‘ring. (${errorText(error)})` });
      }
    }
  }

  byId('retryAuth').addEventListener('click', () => {
    if (byId('retryAuth').dataset.mode === 'close') { try { telegram?.close?.(); } catch { } return; }
    void beginAuthentication();
  });
  window.addEventListener('online', () => setOnlineStatus(true));
  window.addEventListener('offline', () => setOnlineStatus(false));
  enforceLightModeTheme();
  void beginAuthentication();
})();
