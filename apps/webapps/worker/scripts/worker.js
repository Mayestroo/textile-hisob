
    // Initialize Telegram WebApp strictly in Light Mode
    const tg = window.Telegram?.WebApp;
    if (tg) {
      tg.ready();
      tg.expand();
      try {
        tg.setHeaderColor('#ffffff');
        tg.setBackgroundColor('#f8fafc');
        if (tg.headerColor) tg.headerColor = '#ffffff';
        if (tg.backgroundColor) tg.backgroundColor = '#f8fafc';
      } catch (e) {}
    }

    function triggerHaptic(type = 'light') {
      try {
        if (tg?.HapticFeedback) {
          if (type === 'light') tg.HapticFeedback.impactOccurred('light');
          else if (type === 'medium') tg.HapticFeedback.impactOccurred('medium');
          else if (type === 'success') tg.HapticFeedback.notificationOccurred('success');
        }
      } catch (e) {}
    }

    // Signed worker context is validated by the VPS API; no client-side database credentials exist.
    const WORKER_SESSION_KEY = 'novda_worker_session_v1';
    function loadSavedSession() {
      try {
        const raw = localStorage.getItem(WORKER_SESSION_KEY);
        if (raw) return JSON.parse(raw);
      } catch (e) {}
      return null;
    }
    function saveSession(session) {
      try {
        localStorage.setItem(WORKER_SESSION_KEY, JSON.stringify(session));
      } catch (e) {}
    }

    const urlParams = new URLSearchParams(window.location.search);
    const isWorkerOnboarding = urlParams.get('onboarding') === '1';
    let targetWorkerId = urlParams.get('workerId');
    let companyId = urlParams.get('companyId');
    let paramTelegramId = urlParams.get('telegramId');
    let expiresAt = urlParams.get('expiresAt');
    let workerAuthToken = urlParams.get('authToken');

    if (targetWorkerId && workerAuthToken) {
      saveSession({
        workerId: targetWorkerId,
        companyId: companyId,
        telegramId: paramTelegramId,
        expiresAt: expiresAt,
        authToken: workerAuthToken
      });
    } else if (!isWorkerOnboarding) {
      const saved = loadSavedSession();
      if (saved && saved.workerId && saved.authToken) {
        targetWorkerId = saved.workerId;
        companyId = saved.companyId || companyId;
        paramTelegramId = saved.telegramId || paramTelegramId;
        expiresAt = saved.expiresAt || expiresAt;
        workerAuthToken = saved.authToken;
      }
    }

    function workerTicketSearchKey() {
      return `hisob.worker.ticket-search.v1:${JSON.stringify([companyId || '', targetWorkerId || '', paramTelegramId || ''])}`;
    }
    function readWorkerTicketSearch() {
      try { return window.sessionStorage.getItem(workerTicketSearchKey()) || ''; } catch { return ''; }
    }
    function saveWorkerTicketSearch(value) {
      try { window.sessionStorage.setItem(workerTicketSearchKey(), value); } catch { /* Search remains usable without storage. */ }
    }

    function workerApiUrl(path) {
      const url = new URL(path, window.location.origin);
      url.searchParams.set('companyId', companyId || '');
      url.searchParams.set('workerId', targetWorkerId || '');
      url.searchParams.set('telegramId', paramTelegramId || '');
      url.searchParams.set('expiresAt', expiresAt || '');
      return url.toString();
    }

    function fetchWorkerApi(path) {
      return fetch(workerApiUrl(path), {
        headers: {
          'x-worker-auth-token': workerAuthToken || '',
          'x-telegram-init-data': tg?.initData || ''
        },
        cache: 'no-store',
        referrerPolicy: 'no-referrer'
      });
    }

    const state = {
      workerId: targetWorkerId ? Number(targetWorkerId) : null,
      companyId: companyId,
      worker: null,
      models: [],
      periods: [],
      selectedPeriodId: null,
      currentPeriod: null,
      opDetailsCache: {},
      activeOpDetailKey: null,
      selectedOpDetail: null,
      submittedTickets: [],
      pattalar: [],
      pattalarTotal: 0,
      pattalarHasMore: false,
      pattalarOffset: 0,
      pattalarSummary: { ticketCount: 0, totalMyQty: 0, knownAmount: 0, unknownRateCount: 0 },
      pattalarLoading: false,
      pattalarPeriodKey: '',
      pattalarRequestSeq: 0,
      pendingReload: false,
      pattaScope: 'period',
      pattaModelFilter: '',
      opsFilter: 'all',
      opsModelFilter: '',
      statsData: null,
      statsLoading: false,
      statsMode: 'month',
      statsMetric: 'amount',
      dailySummary: null,
      dailyMetric: 'amount',
      payout: { paid: false, amount: null, paidAt: null },
      attendanceEnabled: false,
      attendanceMonth: '',
      attendanceData: null,
      attendanceLoading: false,
      activeTab: 'home',
      ticketQuery: readWorkerTicketSearch(),
      calculations: {
        gross: null,
        avans: null,
        jarima: null,
        staj: null,
        net: null,
        pieces: null,
        modelsBreakdown: {}
      },
      isLoading: false
    };

    const MODEL_CHART_COLORS = [
      '#047857', '#0284c7', '#7c3aed', '#d97706', '#e11d48', '#0d9488', '#4f46e5', '#65a30d'
    ];

    function compactNumber(num) {
      const n = Number(num);
      if (!Number.isFinite(n)) return '—';
      const abs = Math.abs(n);
      if (abs >= 1000000) return `${(n / 1000000).toFixed(abs >= 10000000 ? 0 : 1).replace(/\.0$/, '')} mln`;
      if (abs >= 1000) return `${(n / 1000).toFixed(abs >= 100000 ? 0 : 1).replace(/\.0$/, '')}k`;
      return String(Math.round(n));
    }

    function shortPeriodLabel(name) {
      if (!name) return '—';
      const clean = String(name)
        .replace(/\s*·\s*qayta hisoblangan.*$/i, '')
        .replace(/^\d{4}\s*[—–-]\s*/, '')
        .trim();
      return clean || String(name).trim();
    }

    function formatTicketDate(value) {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return String(value);
      return d.toLocaleString('uz-UZ', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    }

    function formatPeriodRange(period) {
      if (!period) return '';
      const start = period.startDate || '';
      const end = period.endDate || '';
      if (start && end) return `${start} — ${end}`;
      if (start) return `${start} dan`;
      return '';
    }

    function syncPeriodPills() {
      const p = state.currentPeriod;
      const shortName = p?.name ? shortPeriodLabel(p.name) : 'Davr tanlanmagan';
      const periodEl = document.getElementById('periodNameText');
      if (periodEl) periodEl.textContent = shortName;
      for (const id of ['opsPeriodPillText', 'ticketsPeriodPillText', 'statsPeriodPillText']) {
        const el = document.getElementById(id);
        if (el) el.textContent = shortName;
      }
      const banner = document.getElementById('closedPeriodBanner');
      const bannerName = document.getElementById('closedPeriodBannerName');
      if (banner) {
        const isClosed = Boolean(p?.isClosed);
        banner.hidden = !isClosed;
        if (bannerName) bannerName.textContent = p?.name ? String(p.name).replace(/\s*·\s*qayta hisoblangan.*$/i, '') : '—';
      }
    }

    function formatMoney(num) {
      return num == null || !Number.isFinite(Number(num)) ? 'Noma’lum' : Number(num).toLocaleString('uz-UZ') + " so'm";
    }

    function formatNumber(num) {
      return num == null || !Number.isFinite(Number(num)) ? '—' : Number(num).toLocaleString('uz-UZ');
    }

    function escapeHtml(str) {
      if (str == null) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    // Switch Tabs
    window.switchTab = function(tabName) {
      try {
        if (tg?.HapticFeedback) tg.HapticFeedback.impactOccurred('light');
      } catch(e) {}

      state.activeTab = tabName;
      document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
      const sections = {
        home: document.getElementById('tabContentHome'),
        ops: document.getElementById('tabContentOps'),
        tickets: document.getElementById('tabContentTickets'),
        stats: document.getElementById('tabContentStats'),
        attendance: document.getElementById('tabContentAttendance'),
        about: document.getElementById('tabContentAbout')
      };
      const navs = {
        home: document.getElementById('botNavHome'),
        ops: document.getElementById('botNavOps'),
        tickets: document.getElementById('botNavTickets'),
        stats: document.getElementById('botNavStats'),
        attendance: document.getElementById('botNavAttendance'),
        about: document.getElementById('botNavAbout')
      };

      const target = (tabName === 'attendance' && !state.attendanceEnabled)
        ? 'home'
        : (sections[tabName] ? tabName : 'home');
      if (navs[target]) navs[target].classList.add('active');
      for (const [key, el] of Object.entries(sections)) {
        if (el) el.style.display = key === target ? 'block' : 'none';
      }
      if (target === 'stats' && !state.statsData && !state.statsLoading && state.workerId) {
        fetchWorkerStatistics();
      }
      if (target === 'tickets' && !state.pattalarLoading && state.workerId && !state.submittedTickets.length) {
        fetchWorkerTickets();
      }
      if (target === 'attendance' && state.attendanceEnabled && state.workerId && !state.attendanceLoading) {
        fetchWorkerAttendance();
      }
      try {
        if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0, behavior: 'auto' });
      } catch {}
    };

    // Load the bound worker projection and activity from the PostgreSQL-backed API.
    async function loadWorkerData(options = {}) {
      const isSilent = options && options.silent === true;
      if (state.isLoading) return;
      state.isLoading = true;
      const refreshBtn = document.getElementById('refreshBtn');
      if (!isSilent && refreshBtn) refreshBtn.classList.add('spinning');
      try {
        const tgUser = tg?.initDataUnsafe?.user;
        const currentTgId = tgUser?.id ? String(tgUser.id) : paramTelegramId;

        // If not bound or first time entering without credentials, show Ulanish screen
        if (isWorkerOnboarding || urlParams.get('mode') === 'bind' || urlParams.get('onboard') === 'true' || !targetWorkerId || !workerAuthToken) {
          showWorkerBindScreen(urlParams.get('workerId') || '', '', companyId || '');
          return;
        }

        hideWorkerBindScreen();

        const hasTokenOrInitData = /^[a-f0-9]{64}$/.test(workerAuthToken || '') || Boolean(tg?.initData);
        if (!currentTgId || !companyId || !/^\d+$/.test(targetWorkerId || '') || !/^\d{1,24}$/.test(currentTgId)
          || (!hasTokenOrInitData) || (workerAuthToken && !/^\d+$/.test(expiresAt || ''))) {
          renderError("Xavfsizlik cheklovi: Ushbu sahifaga faqat rasmiy Telegram botdagi tugma orqali kirish mumkin.");
          return;
        }

        if (tgUser?.id && String(tgUser.id) !== String(paramTelegramId)) {
          renderError("Xavfsizlik cheklovi: Ushbu havola boshqa Telegram akkauntiga tegishli! Birovning hisobiga kirish taqiqlangan.");
          return;
        }

        const profilePath = state.selectedPeriodId
          ? `/api/worker/profile?periodId=${encodeURIComponent(state.selectedPeriodId)}`
          : '/api/worker/profile';
        const profileResponse = await fetchWorkerApi(profilePath);
        const profileResult = await profileResponse.json();
        if (!profileResponse.ok || !profileResult?.success || !profileResult.profile) {
          if (profileResponse.status === 401 || profileResponse.status === 403) {
            state.authExpired = true;
            stopWorkerAutoRefresh();
          }
          renderError("Shaxsiy ma'lumotlarni yuklab bo'lmadi. Bot orqali qayta kiring.");
          return;
        }
        const profile = profileResult.profile;
        if (String(profile.worker_id) !== String(targetWorkerId) || profile.company_id !== companyId) {
          renderError("Xavfsizlik cheklovi: server qaytargan ishchi yoki korxona mos kelmadi.");
          return;
        }
        const payrollFields = ['gross', 'pieceworkGross', 'oklad', 'magazin', 'avans', 'jarima', 'staj', 'net', 'pieces'];
        if (!['COMPLETE', 'INCOMPLETE', 'UNAVAILABLE'].includes(profile.accountingStatus)
          || payrollFields.some((field) => profile[field] == null || profile[field] === '' || !Number.isFinite(Number(profile[field])))) {
          renderError('Server hisob-kitob ma’lumotlarini to‘liq qaytarmadi. Keyinroq qayta urinib ko‘ring.');
          return;
        }

        state.authExpired = false;
        if (!workerAutoRefreshTimer) startWorkerAutoRefresh();
        state.workerId = Number(profile.worker_id);
        state.companyId = profile.company_id;
        state.worker = { id: profile.worker_id, name: profile.worker_name };
        state.models = Object.values(profile.models_breakdown || {});
        state.currentPeriod = profile.period ? {
          id: profile.period.periodId || profile.periodId || null,
          name: profile.period_name,
          isClosed: Boolean(profile.period.isClosed)
        } : { name: profile.period_name, isClosed: false };
        state.payout = profile.payout && typeof profile.payout === 'object'
          ? {
            paid: Boolean(profile.payout.paid),
            amount: profile.payout.amount == null ? null : Number(profile.payout.amount),
            paidAt: profile.payout.paidAt || null
          }
          : { paid: false, amount: null, paidAt: null };
        state.calculations = {
          gross: Number(profile.gross),
          pieceworkGross: Number(profile.pieceworkGross),
          oklad: Number(profile.oklad),
          magazin: Number(profile.magazin),
          avans: Number(profile.avans),
          jarima: Number(profile.jarima),
          staj: Number(profile.staj),
          foiz: Number(profile.foiz) || 0,
          net: Number(profile.net),
          accountingStatus: profile.accountingStatus,
          unknownEntryCount: Number(profile.unknownEntryCount) || 0,
          unresolvedAdjustmentCount: Number(profile.unresolvedAdjustmentCount) || 0,
          pieces: Number(profile.pieces) || 0,
          modelsBreakdown: profile.models_breakdown || {}
        };

        // Render UI
        renderHeader();
        renderHero();
        state.opDetailsCache = {};
        renderOperations();
        const status = document.getElementById('workerDataStatus');
        if (status) status.textContent = `Serverdan yangilandi: ${new Date().toLocaleTimeString('uz-UZ')}`;

        // Fetch periods, pattalar, statistics, daily summary, and attendance in parallel
        await Promise.all([
          fetchWorkerPeriods(),
          fetchWorkerTickets({ silent: isSilent }),
          fetchWorkerStatistics({ silent: isSilent }),
          fetchWorkerDailySummary(),
          fetchWorkerAttendance({ silent: isSilent })
        ]);

      } catch (err) {
        console.warn('Worker data request failed.');
        renderError("Ma'lumotlarni yuklashda xatolik yuz berdi. Internet aloqasini tekshiring.");
      } finally {
        state.isLoading = false;
        if (refreshBtn) refreshBtn.classList.remove('spinning');
        if (state.pendingReload && !state.authExpired) {
          state.pendingReload = false;
          loadWorkerData();
        }
      }
    }

    function renderHeader() {
      const w = state.worker;
      const avatarEl = document.getElementById('avatarBadge');
      if (avatarEl) avatarEl.textContent = '';

      const nameEl = document.getElementById('workerNameHeader');
      if (nameEl) {
        nameEl.textContent = w.name || 'Ishchi';
      }

      const periodEl = document.getElementById('periodNameText');
      const p = state.currentPeriod;
      if (periodEl) periodEl.textContent = p?.name || 'Davr tanlanmagan';
      syncPeriodPills();

      if (p?.isClosed) {
        const badge = document.getElementById('periodStatusBadge');
        if (badge) {
          badge.textContent = "Yopilgan";
          badge.style.color = "var(--danger)";
          badge.style.borderColor = "var(--danger-border)";
          badge.style.background = "var(--danger-light)";
        }
      }

      const brandEl = document.getElementById('brandCompanyName');
      if (brandEl) brandEl.textContent = state.companyId || '';

      const aboutId = document.getElementById('aboutWorkerId');
      if (aboutId) aboutId.textContent = w.id ? `#${w.id}` : '—';
      const aboutName = document.getElementById('aboutWorkerName');
      if (aboutName) aboutName.textContent = w.name || 'Ishchi';
      const aboutCompany = document.getElementById('aboutCompanyId');
      if (aboutCompany) aboutCompany.textContent = state.companyId || '—';
    }

    function renderHero() {
      const c = state.calculations;
      const unavailable = c.accountingStatus === 'UNAVAILABLE';
      const incomplete = c.accountingStatus !== 'COMPLETE';
      const netEl = document.getElementById('netPayAmount');

      const netFormatted = formatNumber(c.net);
      netEl.textContent = `${netFormatted} so'm`;
      netEl.innerHTML = `${escapeHtml(netFormatted)} <span class="hero-curr">so'm</span>`;

      const subtitleEl = document.getElementById('netPaySubtitle');
      if (subtitleEl) {
        subtitleEl.textContent = unavailable
          ? '⚠️ Davr mavjud emas; oylik hisoblanmagan.' : incomplete
          ? `⚠️ Hisob to‘liq emas: ${c.unknownEntryCount} ta ish narxi noma’lum, ${c.unresolvedAdjustmentCount} ta tuzatish aniqlanmagan. Faqat aniqlangan ishlar hisoblangan; bu yakuniy oylik emas.`
          : "1%, avans, jarima va staj ushlanmalari ayirilgandan so'ng qo'lga tegadigan pul";
      }
      if (c.net < 0) {
        netEl.classList.add('negative');
      } else {
        netEl.classList.remove('negative');
      }

      const grossEl = document.getElementById('grossPayAmount');
      if (grossEl) grossEl.textContent = formatNumber(c.pieceworkGross);
      const avansEl = document.getElementById('avansAmount');
      if (avansEl) avansEl.textContent = c.avans ? formatNumber(c.avans) : '—';
      const jarimaEl = document.getElementById('jarimaAmount');
      if (jarimaEl) jarimaEl.textContent = c.jarima ? formatNumber(c.jarima) : '—';

      const foizEl = document.getElementById('foizAmount');
      if (foizEl) foizEl.textContent = c.foiz ? formatNumber(c.foiz) : '—';
      const okladEl = document.getElementById('okladAmount');
      if (okladEl) okladEl.textContent = c.oklad ? formatNumber(c.oklad) : '—';
      const grossTotalEl = document.getElementById('grossTotalAmount');
      if (grossTotalEl) grossTotalEl.textContent = formatMoney(c.gross);
      const magazinEl = document.getElementById('magazinAmount');
      if (magazinEl) magazinEl.textContent = c.magazin ? formatNumber(c.magazin) : '—';
      const stajEl = document.getElementById('stajAmount');
      if (stajEl) stajEl.textContent = c.staj ? formatNumber(c.staj) : '—';
      const totalPiecesEl = document.getElementById('totalPiecesCount');
      if (totalPiecesEl) totalPiecesEl.textContent = formatNumber(c.pieces);
      if (unavailable) {
        for (const id of ['netPayAmount', 'grossPayAmount', 'grossTotalAmount', 'okladAmount', 'magazinAmount', 'avansAmount', 'jarimaAmount', 'stajAmount', 'foizAmount']) {
          const element = document.getElementById(id);
          if (element) element.textContent = '—';
        }
      }
      const payoutBadge = document.getElementById('heroPayoutBadge');
      if (payoutBadge) {
        if (unavailable || !state.currentPeriod?.id) {
          payoutBadge.hidden = true;
        } else if (state.payout?.paid) {
          const dStr = state.payout.paidAt ? formatShortDate(state.payout.paidAt) : '';
          payoutBadge.textContent = dStr ? `To‘langan · ${dStr}` : 'To‘langan';
          payoutBadge.className = 'hero-payout-badge hero-payout-badge--paid';
          payoutBadge.hidden = false;
        } else {
          payoutBadge.textContent = 'Kutilmoqda';
          payoutBadge.className = 'hero-payout-badge hero-payout-badge--pending';
          payoutBadge.hidden = false;
        }
      }
    }

    function renderOperations() {
      const listEl = document.getElementById('modelsBreakdownList');
      const opsFullListEl = document.getElementById('opsFullList');
      const mb = state.calculations.modelsBreakdown || {};
      const keys = Object.keys(mb);
      const badge = document.getElementById('modelsCountBadge');
      if (badge) badge.textContent = keys.length;

      let opCount = 0;
      for (const mId of keys) {
        if (Array.isArray(mb[mId]?.operations)) opCount += mb[mId].operations.length;
      }
      const opsCountEl = document.getElementById('operationsCount');
      if (opsCountEl) opsCountEl.textContent = opCount;
      const opsCountBadge = document.getElementById('opsCountBadge');
      if (opsCountBadge) opsCountBadge.textContent = `${opCount} ta operatsiya`;
      const opsPiecesTotal = document.getElementById('opsPiecesTotal');
      if (opsPiecesTotal) opsPiecesTotal.textContent = `${formatNumber(state.calculations.pieces)} dona`;
      const opsNetPayTotal = document.getElementById('opsNetPayTotal');
      if (opsNetPayTotal) opsNetPayTotal.textContent = state.currentPeriod && state.calculations.accountingStatus !== 'UNAVAILABLE' ? `${formatNumber(state.calculations.net)} so'm` : '—';
      const pName = state.currentPeriod?.name?.replace(/^\d{4}\s*—\s*/, '') || '';
      const opsPeriodLabel = document.getElementById('opsPeriodLabel');
      if (opsPeriodLabel) opsPeriodLabel.textContent = pName ? `${pName} · jami` : 'Davr tanlanmagan';

      if (!keys.length) {
        if (listEl) listEl.innerHTML = '<div class="op-item-row">Hozircha ishlar mavjud emas.</div>';
        if (opsFullListEl) opsFullListEl.innerHTML = '<div class="ops-card-block">Hozircha ishlar mavjud emas.</div>';
        return;
      }

      let html = '';
      for (const mId of keys) {
        const m = mb[mId];
        for (const op of m.operations) {
          const isUnknownRate = op.rate == null;
          const amountStr = op.amount == null ? 'Summa noma’lum' : `${formatNumber(op.amount)} so'm`;
          const subStr = `${escapeHtml(m.name)}${isUnknownRate ? ' · Narx noma’lum' : (op.rate != null ? ` · ${formatNumber(op.rate)} so'm / dona` : '')}`;
          html += `
            <div class="op-item-row op-item-btn" role="button" tabindex="0" data-model-id="${escapeHtml(mId)}" data-op-name="${escapeHtml(op.name)}">
              <div class="op-item-info">
                <div class="op-item-title">${escapeHtml(op.name)}</div>
                <div class="op-item-sub">${subStr}</div>
              </div>
              <div class="op-item-right">
              <div class="op-item-meta">
                <div class="op-item-amount">${amountStr}</div>
                <div class="op-item-qty">${formatNumber(op.qty)} dona</div>
              </div>
              <span class="op-item-chevron" aria-hidden="true">›</span>
              </div>
            </div>
          `;
        }
      }
      if (listEl) listEl.innerHTML = html;
      if (opsFullListEl) {
        opsFullListEl.innerHTML = `
          <div class="ops-date-header">JARAYONLAR</div>
          <div class="ops-card-block">${html}</div>
        `;
      }
      if (typeof applyOpsFilters === 'function') applyOpsFilters();
    }

      // Fetch and render tickets that belong to this worker
      async function fetchWorkerPeriods() {
        try {
          const res = await fetchWorkerApi('/api/worker/periods');
          if (!res.ok) return;
          const data = await res.json();
          if (!data?.success || !Array.isArray(data.periods)) return;
          if (data.workerId != null && Number(data.workerId) !== state.workerId) return;
          state.periods = data.periods;
          renderPeriodPickerList();
        } catch (e) {
          console.warn('Periods fetch skipped.');
        }
      }

      function renderPeriodPickerList() {
        const listEl = document.getElementById('periodPickerList');
        if (!listEl) return;
        const periods = Array.isArray(state.periods) ? state.periods : [];
        if (!periods.length) {
          listEl.innerHTML = '<div class="empty-state" style="padding: 20px 12px;">Boshqa davrlar topilmadi.</div>';
          return;
        }
        const activeId = state.selectedPeriodId || state.currentPeriod?.id || '';
        listEl.innerHTML = periods.map((p) => {
          const isActive = p.periodId === activeId;
          const range = formatPeriodRange(p);
          const badge = p.isClosed
            ? '<span class="period-item-badge period-item-badge--closed">Yopilgan</span>'
            : '<span class="period-item-badge period-item-badge--open">Joriy</span>';
          const payoutBadge = p.payout?.paid
            ? '<span class="period-item-badge period-item-badge--paid">To‘langan</span>'
            : '';
          return `
            <button type="button" class="period-item-btn${isActive ? ' active' : ''}" data-period-id="${escapeHtml(p.periodId)}">
              <div class="period-item-main">
                <div class="period-item-title">${escapeHtml(p.name || p.periodId)}</div>
                ${range ? `<div class="period-item-sub">${escapeHtml(range)}</div>` : ''}
              </div>
              <div class="period-item-right">
                ${payoutBadge}
                ${badge}
                ${isActive ? '<span class="period-item-check" aria-hidden="true">✓</span>' : ''}
              </div>
            </button>
          `;
        }).join('');
      }

      function openPeriodPicker() {
        triggerHaptic('light');
        const modal = document.getElementById('periodPickerModal');
        if (!modal) return;
        renderPeriodPickerList();
        modal.hidden = false;
        modal.setAttribute('aria-hidden', 'false');
        if (!state.periods.length && state.workerId) fetchWorkerPeriods();
      }

      function closePeriodPicker() {
        const modal = document.getElementById('periodPickerModal');
        if (!modal) return;
        modal.hidden = true;
        modal.setAttribute('aria-hidden', 'true');
      }

      async function selectPeriod(periodId) {
        const nextId = periodId || null;
        closePeriodPicker();
        if (nextId === state.selectedPeriodId || (nextId === state.currentPeriod?.id && state.selectedPeriodId === null)) {
          return;
        }
        triggerHaptic('medium');
        state.selectedPeriodId = nextId;
        state.pattaModelFilter = '';
        state.opsModelFilter = '';
        if (state.isLoading) {
          state.pendingReload = true;
          return;
        }
        await loadWorkerData();
      }

      function normalizeLegacyTicket(t) {
        const opsText = String(t.my_operations || '').trim();
        const opNames = opsText ? opsText.split(',').map((s) => s.trim()).filter(Boolean) : [];
        return {
          ticketId: t.ticket_id || `${t.model_id || 'm'}-${t.patta_number || ''}`,
          modelId: t.model_id || '',
          modelName: t.model_name || t.model_id || '—',
          periodId: t.period_id || state.currentPeriod?.id || null,
          periodName: t.period_name || state.currentPeriod?.name || null,
          periodClosed: Boolean(state.currentPeriod?.isClosed),
          partyNumber: t.party_number || '-',
          pattaNumber: t.patta_number,
          size: t.size || '-',
          color: t.color || '-',
          konveyer: t.konveyer || '',
          ticketQty: t.qty != null ? Number(t.qty) : null,
          status: t.status || 'CONFIRMED',
          isClosed: Boolean(t.is_closed),
          submittedAt: t.submitted_at || '',
          myQty: t.my_qty != null ? Number(t.my_qty) : null,
          knownAmount: null,
          unknownRateCount: 0,
          myAmount: null,
          operations: opNames.map((name) => ({ opName: name, qty: null, rate: null, amount: null, brak: null })),
          legacyOperationsText: opsText
        };
      }

      function getActivePattaPeriodParam() {
        if (state.pattaScope === 'all') return 'all';
        return state.selectedPeriodId || state.currentPeriod?.id || '';
      }

      async function fetchWorkerTickets(options = {}) {
        const append = options.append === true;
        const silent = options.silent === true;
        const ticketsListEl = document.getElementById('ticketsList');
        const loadMoreWrap = document.getElementById('pattalarLoadMoreWrap');
        const periodParam = getActivePattaPeriodParam();
        const isSamePeriodKey = periodParam === state.pattalarPeriodKey;
        const hasExistingData = isSamePeriodKey && state.pattalar.length > 0;
        if (append && state.pattalarLoading) return;
        const requestSeq = ++state.pattalarRequestSeq;
        state.pattalarLoading = true;
        let lastStatus = 0;
        try {
          const offset = append ? state.pattalarOffset : 0;
          const refreshLimit = (!append && hasExistingData)
            ? Math.min(500, Math.max(200, state.pattalar.length))
            : 200;
          const qs = new URLSearchParams({ limit: String(refreshLimit), offset: String(offset) });
          if (periodParam) qs.set('periodId', periodParam);
          const res = await fetchWorkerApi(`/api/worker/pattalar?${qs.toString()}`);
          lastStatus = res.status;
          const response = await res.json();
          if (requestSeq !== state.pattalarRequestSeq) return;
          if (!res.ok || !response?.success) {
            const err = new Error('WORKER_PATTALAR_UNAVAILABLE');
            err.status = res.status;
            throw err;
          }
          if (response.workerId != null && Number(response.workerId) !== state.workerId) {
            throw new Error('WORKER_PATTALAR_INVALID');
          }
          if (Array.isArray(response.pattalar)) {
            const incoming = response.pattalar;
            state.pattalarPeriodKey = periodParam;
            state.pattalar = append ? state.pattalar.concat(incoming) : incoming;
            state.submittedTickets = state.pattalar;
            state.pattalarTotal = Number(response.total) || state.pattalar.length;
            state.pattalarHasMore = Boolean(response.hasMore);
            state.pattalarOffset = offset + incoming.length;
            state.pattalarSummary = response.summary || {
              ticketCount: state.pattalarTotal,
              totalMyQty: state.pattalar.reduce((s, p) => s + (Number(p.myQty) || 0), 0),
              knownAmount: state.pattalar.reduce((s, p) => s + (Number(p.knownAmount) || 0), 0),
              unknownRateCount: state.pattalar.reduce((s, p) => s + (Number(p.unknownRateCount) || 0), 0)
            };
            if (loadMoreWrap) loadMoreWrap.hidden = !state.pattalarHasMore;
            renderWorkerTickets();
            return;
          }
          // Fallback shape for legacy endpoints/tests returning { tickets: [...] }
          if (Array.isArray(response.tickets)) {
            state.pattalarPeriodKey = periodParam;
            state.pattalar = response.tickets.map(normalizeLegacyTicket);
            state.submittedTickets = state.pattalar;
            state.pattalarTotal = state.pattalar.length;
            state.pattalarHasMore = false;
            state.pattalarOffset = state.pattalar.length;
            state.pattalarSummary = {
              ticketCount: state.pattalar.length,
              totalMyQty: state.pattalar.reduce((s, p) => s + (Number(p.myQty) || 0), 0),
              knownAmount: null,
              unknownRateCount: 0
            };
            if (loadMoreWrap) loadMoreWrap.hidden = true;
            renderWorkerTickets();
            return;
          }
          throw new Error('WORKER_PATTALAR_INVALID');
        } catch (e) {
          if (requestSeq !== state.pattalarRequestSeq) return;
          const errorStatus = e?.status || lastStatus || 0;
          const isAuthFailure = errorStatus === 401 || errorStatus === 403;
          // Only fall back to legacy /api/worker/tickets when /pattalar is missing (404)
          // and we are viewing the current open period (never overwrite all/closed periods).
          if (!append && errorStatus === 404 && state.pattaScope !== 'all' && !state.currentPeriod?.isClosed) {
            try {
              const resLegacy = await fetchWorkerApi('/api/worker/tickets?limit=50');
              const legacy = await resLegacy.json();
              if (requestSeq !== state.pattalarRequestSeq) return;
              if (resLegacy.ok && legacy?.success && Array.isArray(legacy.tickets)
                && (legacy.workerId == null || Number(legacy.workerId) === state.workerId)) {
                state.pattalarPeriodKey = periodParam;
                state.pattalar = legacy.tickets.map(normalizeLegacyTicket);
                state.submittedTickets = state.pattalar;
                state.pattalarTotal = state.pattalar.length;
                state.pattalarHasMore = false;
                state.pattalarSummary = {
                  ticketCount: state.pattalar.length,
                  totalMyQty: state.pattalar.reduce((s, p) => s + (Number(p.myQty) || 0), 0),
                  knownAmount: null,
                  unknownRateCount: 0
                };
                if (loadMoreWrap) loadMoreWrap.hidden = true;
                renderWorkerTickets();
                return;
              }
            } catch {}
          }
          // Preserve already-loaded pattalar on transient refresh failures (network/5xx)
          if (hasExistingData && !isAuthFailure) {
            console.warn('Tickets refresh skipped; keeping loaded pattalar.');
            return;
          }
          if (silent && hasExistingData) {
            return;
          }
          console.warn('Tickets error:', e);
          state.pattalar = [];
          state.submittedTickets = [];
          state.pattalarTotal = 0;
          state.pattalarHasMore = false;
          state.pattalarPeriodKey = '';
          if (loadMoreWrap) loadMoreWrap.hidden = true;
          const badge = document.getElementById('ticketsCountBadge');
          if (badge) badge.textContent = '—';
          const countEl = document.getElementById('ticketFilterCount');
          if (countEl) countEl.textContent = 'Pattalar yuklanmagan';
          const sumCount = document.getElementById('pattaSumCount');
          if (sumCount) sumCount.textContent = '—';
          const sumQty = document.getElementById('pattaSumQty');
          if (sumQty) sumQty.textContent = '—';
          const sumAmt = document.getElementById('pattaSumAmount');
          if (sumAmt) sumAmt.textContent = '—';
          if (ticketsListEl) ticketsListEl.innerHTML = '<div class="empty-state">Pattalarni yuklashda xatolik yuz berdi.</div>';
        } finally {
          if (requestSeq === state.pattalarRequestSeq) {
            state.pattalarLoading = false;
          }
        }
      }

      function renderPattaModelPicker() {
        const picker = document.getElementById('pattaModelPicker');
        const btn = document.getElementById('pattaModelFilterBtn');
        const modelsMap = new Map();
        for (const p of state.submittedTickets) {
          if (p.modelId) modelsMap.set(p.modelId, p.modelName || p.modelId);
        }
        if (btn) {
          if (state.pattaModelFilter && modelsMap.has(state.pattaModelFilter)) {
            btn.textContent = `${shortPeriodLabel(modelsMap.get(state.pattaModelFilter)).slice(0, 14)} ▾`;
            btn.classList.add('active');
          } else {
            btn.textContent = 'Model ▾';
            btn.classList.remove('active');
          }
        }
        if (!picker) return;
        if (!modelsMap.size) {
          picker.innerHTML = '<span class="inline-model-empty">Modellar yo‘q</span>';
          return;
        }
        let html = `<button type="button" class="inline-model-chip${!state.pattaModelFilter ? ' active' : ''}" data-patta-model="">Barchasi</button>`;
        for (const [mId, mName] of modelsMap.entries()) {
          html += `<button type="button" class="inline-model-chip${state.pattaModelFilter === mId ? ' active' : ''}" data-patta-model="${escapeHtml(mId)}">${escapeHtml(mName)}</button>`;
        }
        picker.innerHTML = html;
      }

      function renderWorkerTickets() {
        const ticketsListEl = document.getElementById('ticketsList');
        const query = state.ticketQuery.trim().toLocaleLowerCase();
        renderPattaModelPicker();
        const matches = state.submittedTickets.filter((ticket) => {
          if (state.pattaModelFilter && ticket.modelId !== state.pattaModelFilter) return false;
          if (!query) return true;
          const opNames = Array.isArray(ticket.operations) ? ticket.operations.map((o) => o.opName).join(' ') : '';
          return [ticket.modelName, ticket.modelId, ticket.pattaNumber, ticket.partyNumber,
            ticket.size, ticket.color, ticket.konveyer, ticket.periodName, opNames, ticket.legacyOperationsText,
            formatTicketDate(ticket.submittedAt)]
            .some((value) => String(value ?? '').toLocaleLowerCase().includes(query));
        });

        const badge = document.getElementById('ticketsCountBadge');
        if (badge) badge.textContent = String(query || state.pattaModelFilter ? matches.length : (state.pattalarTotal || matches.length));
        const countEl = document.getElementById('ticketFilterCount');
        if (countEl) {
          countEl.textContent = `${matches.length} / ${state.pattalarTotal || state.submittedTickets.length} ta patta`;
        }

        const isFiltered = Boolean(query || state.pattaModelFilter);
        const sumCount = isFiltered ? matches.length : (state.pattalarSummary.ticketCount ?? matches.length);
        const sumQty = isFiltered
          ? matches.reduce((s, t) => s + (Number(t.myQty) || 0), 0)
          : (state.pattalarSummary.totalMyQty ?? matches.reduce((s, t) => s + (Number(t.myQty) || 0), 0));
        const hasAmountInfo = matches.some((t) => t.knownAmount != null) || state.pattalarSummary.knownAmount != null;
        const sumKnownAmt = isFiltered
          ? matches.reduce((s, t) => s + (Number(t.knownAmount) || 0), 0)
          : Number(state.pattalarSummary.knownAmount || 0);
        const sumUnknown = isFiltered
          ? matches.reduce((s, t) => s + (Number(t.unknownRateCount) || 0), 0)
          : Number(state.pattalarSummary.unknownRateCount || 0);

        const sumCountEl = document.getElementById('pattaSumCount');
        if (sumCountEl) sumCountEl.textContent = `${formatNumber(sumCount)} ta`;
        const sumQtyEl = document.getElementById('pattaSumQty');
        if (sumQtyEl) sumQtyEl.textContent = `${formatNumber(sumQty)} dona`;
        const sumAmtEl = document.getElementById('pattaSumAmount');
        const sumAmtLabel = document.getElementById('pattaSumAmountLabel');
        if (sumAmtLabel) sumAmtLabel.textContent = sumUnknown > 0 ? 'Hisoblangan summa (to‘liq emas)' : 'Jami summa';
        if (sumAmtEl) {
          sumAmtEl.textContent = hasAmountInfo ? formatMoney(sumKnownAmt) : '—';
        }

        if (!ticketsListEl) return;
        if (!matches.length) {
          ticketsListEl.innerHTML = `<div class="empty-state">${state.submittedTickets.length ? 'Qidiruv bo‘yicha patta topilmadi.' : 'Ushbu davrda sizga tegishli pattalar topilmadi.'}</div>`;
          return;
        }
        let html = '';
        for (const t of matches) {
          const ops = Array.isArray(t.operations) ? t.operations : [];
          const hasRichAmount = t.myAmount != null || (t.knownAmount != null && t.knownAmount > 0);
          const amountBadge = t.unknownRateCount > 0
            ? `<span class="patta-amount-badge patta-amount-badge--warn">${t.knownAmount > 0 ? `${formatNumber(t.knownAmount)} so'm+` : 'Narx noma’lum'}</span>`
            : hasRichAmount
              ? `<span class="patta-amount-badge">${formatNumber(t.myAmount ?? t.knownAmount)} so'm</span>`
              : '';
          const statusLabel = t.periodClosed || t.isClosed
            ? '<span class="patta-status-pill patta-status-pill--closed">Yopilgan</span>'
            : '<span class="patta-status-pill patta-status-pill--open">Tasdiqlangan</span>';
          const dateStr = formatTicketDate(t.submittedAt);
          const opsHtml = ops.length
            ? `<div class="patta-ops-list">${ops.map((op) => {
                const qtyStr = op.qty != null ? `${formatNumber(op.qty)} dona` : '—';
                const rateStr = op.rate != null ? `${formatNumber(op.rate)} so'm` : (op.qty != null ? 'Narx noma’lum' : '');
                const amtStr = op.amount != null ? `${formatNumber(op.amount)} so'm` : (op.qty != null ? 'Noma’lum' : '');
                return `
                  <div class="patta-op-row">
                    <div class="patta-op-name">
                      <span>${escapeHtml(op.opName)}</span>
                      ${op.brak ? `<span class="patta-brak-tag">Brak: ${escapeHtml(op.brak)}</span>` : ''}
                    </div>
                    <div class="patta-op-nums">
                      ${rateStr ? `<span class="patta-op-meta">${escapeHtml(qtyStr)} × ${escapeHtml(rateStr)}</span>` : `<span class="patta-op-meta">${escapeHtml(qtyStr)}</span>`}
                      ${amtStr ? `<strong class="patta-op-amt${op.amount == null ? ' is-unknown' : ''}">${escapeHtml(amtStr)}</strong>` : ''}
                    </div>
                  </div>
                `;
              }).join('')}</div>`
            : `<div class="ticket-my-op"><span>Bajarilgan chok:</span><span style="font-weight:700;color:var(--accent);">${escapeHtml(t.legacyOperationsText || '—')}</span></div>`;

          html += `
            <article class="ticket-item patta-card">
              <div class="ticket-top">
                <div class="patta-title-wrap">
                  <span class="ticket-badge-id">${escapeHtml(t.modelName || t.modelId || '—')} &bull; Patta #${escapeHtml(t.pattaNumber ?? '—')}</span>
                  <div class="patta-sub-row">
                    ${t.periodName && state.pattaScope === 'all' ? `<span class="patta-period-chip">${escapeHtml(shortPeriodLabel(t.periodName))}</span>` : ''}
                    ${statusLabel}
                  </div>
                </div>
                <div class="patta-top-right">
                  ${amountBadge}
                  ${dateStr ? `<span class="ticket-time">${escapeHtml(dateStr)}</span>` : ''}
                </div>
              </div>
              <div class="ticket-tags">
                <span class="ticket-tag">Partiya: <strong>${escapeHtml(t.partyNumber || '-')}</strong></span>
                <span class="ticket-tag">Razmer: <strong>${escapeHtml(t.size || '-')}</strong></span>
                <span class="ticket-tag">Rang: <strong>${escapeHtml(t.color || '-')}</strong></span>
                ${t.konveyer ? `<span class="ticket-tag">Konveyer: <strong>${escapeHtml(t.konveyer)}</strong></span>` : ''}
                <span class="ticket-tag">Patta hajmi: <strong>${formatNumber(t.ticketQty)} dona</strong></span>
                <span class="ticket-tag patta-tag-mine">Bajargan ishim: ${formatNumber(t.myQty)} dona</span>
              </div>
              ${opsHtml}
            </article>
          `;
        }
        ticketsListEl.innerHTML = html;
      }

      async function fetchWorkerStatistics(options = {}) {
        const silent = options.silent === true;
        if (state.statsLoading) return;
        state.statsLoading = true;
        const container = document.getElementById('statsContent');
        if (!silent && !state.statsData && container) {
          container.innerHTML = '<div class="loading-wrap"><div class="spinner"></div><div style="font-size:12px;color:var(--text-secondary);">Statistika hisoblanmoqda...</div></div>';
        }
        try {
          const qs = new URLSearchParams();
          if (state.selectedPeriodId) qs.set('periodId', state.selectedPeriodId);
          const path = qs.toString() ? `/api/worker/statistics?${qs.toString()}` : '/api/worker/statistics';
          const res = await fetchWorkerApi(path);
          if (!res.ok) throw new Error('WORKER_STATS_UNAVAILABLE');
          const data = await res.json();
          if (!data?.success || !Array.isArray(data.months)) throw new Error('WORKER_STATS_INVALID');
          if (data.workerId != null && Number(data.workerId) !== state.workerId) throw new Error('WORKER_STATS_INVALID');
          state.statsData = data;
          renderWorkerStatistics();
        } catch (e) {
          console.warn('Statistics fetch skipped.');
          if (container && !state.statsData) {
            container.innerHTML = '<div class="empty-state">Statistikani yuklab bo‘lmadi. Keyinroq qayta urinib ko‘ring.</div>';
          }
        } finally {
          state.statsLoading = false;
        }
      }

      function renderStatsModelCards(models, periodId, metric) {
        if (!models || !models.length) {
          return '<div class="stats-empty-inline">Ushbu oyda bajarilgan operatsiyalar topilmadi.</div>';
        }
        const totalMetric = models.reduce((sum, m) => sum + (metric === 'qty' ? (Number(m.pieces) || 0) : (Number(m.earnings) || 0)), 0) || 1;
        return models.map((m, idx) => {
          const color = MODEL_CHART_COLORS[idx % MODEL_CHART_COLORS.length];
          const modelVal = metric === 'qty' ? (Number(m.pieces) || 0) : (Number(m.earnings) || 0);
          const sharePct = Math.round((modelVal / totalMetric) * 100);
          const ops = Array.isArray(m.operations) ? m.operations : [];
          const maxOpVal = Math.max(1, ...ops.map((o) => metric === 'qty' ? (Number(o.qty) || 0) : (Number(o.amount) || 0)));

          const opsRows = ops.map((op) => {
            const val = metric === 'qty' ? (Number(op.qty) || 0) : (Number(op.amount) || 0);
            const barPct = Math.max(4, Math.min(100, Math.round((val / maxOpVal) * 100)));
            const isUnknown = op.rate == null;
            return `
              <button type="button" class="stats-op-row" data-model-id="${escapeHtml(m.modelId)}" data-op-name="${escapeHtml(op.name)}" data-period-id="${escapeHtml(periodId || '')}">
                <div class="stats-op-top">
                  <div class="stats-op-name">${escapeHtml(op.name)}</div>
                  <div class="stats-op-amount${isUnknown ? ' is-unknown' : ''}">${isUnknown ? 'Summa noma’lum' : `${formatNumber(op.amount)} so'm`}</div>
                </div>
                <div class="stats-op-bar-track">
                  <div class="stats-op-bar-fill" style="width: ${barPct}%; background: ${color};"></div>
                </div>
                <div class="stats-op-meta">
                  <span><strong>${formatNumber(op.qty)}</strong> dona${op.ticketCount ? ` · ${formatNumber(op.ticketCount)} ta patta` : ''}</span>
                  <span>${isUnknown ? 'Narx noma’lum' : `${formatNumber(op.rate)} so'm / dona`}</span>
                </div>
              </button>
            `;
          }).join('');

          return `
            <article class="stats-model-card">
              <div class="stats-model-header">
                <div class="stats-model-title-wrap">
                  <span class="stats-color-dot" style="background: ${color};"></span>
                  <div class="stats-model-name-block">
                    <div class="stats-model-name">${escapeHtml(m.name)}</div>
                    <div class="stats-model-sub">${formatNumber(m.pieces)} dona · ${ops.length} ta operatsiya${m.unknownCount > 0 ? ` · ${m.unknownCount} narx noma’lum` : ''}</div>
                  </div>
                </div>
                <div class="stats-model-right">
                  <div class="stats-model-earnings">${formatNumber(m.earnings)} so'm</div>
                  <span class="stats-share-pill" style="color: ${color}; background: ${color}18;">${sharePct}%</span>
                </div>
              </div>
              <div class="stats-ops-list">${opsRows}</div>
            </article>
          `;
        }).join('');
      }

      function renderStatsShareBar(models, metric) {
        if (!models || !models.length) return '';
        const total = models.reduce((sum, m) => sum + (metric === 'qty' ? (Number(m.pieces) || 0) : (Number(m.earnings) || 0)), 0);
        if (total <= 0) return '';
        const segments = models.map((m, idx) => {
          const val = metric === 'qty' ? (Number(m.pieces) || 0) : (Number(m.earnings) || 0);
          const pct = (val / total) * 100;
          if (pct <= 0) return '';
          const color = MODEL_CHART_COLORS[idx % MODEL_CHART_COLORS.length];
          return `<span class="stats-stacked-seg" style="width:${pct.toFixed(2)}%;background:${color};" title="${escapeHtml(m.name)}: ${Math.round(pct)}%"></span>`;
        }).join('');
        const legend = models.map((m, idx) => {
          const val = metric === 'qty' ? (Number(m.pieces) || 0) : (Number(m.earnings) || 0);
          const pct = Math.round((val / total) * 100);
          const color = MODEL_CHART_COLORS[idx % MODEL_CHART_COLORS.length];
          return `
            <div class="stats-legend-item">
              <span class="stats-color-dot stats-color-dot--sm" style="background:${color};"></span>
              <span class="stats-legend-name">${escapeHtml(m.name)}</span>
              <span class="stats-legend-val">${pct}%</span>
            </div>
          `;
        }).join('');
        return `
          <div class="stats-card">
            <div class="stats-card-header">
              <div class="stats-card-title">Modellar ulushi</div>
              <span class="stats-card-hint">${metric === 'qty' ? 'Dona bo‘yicha' : 'Summa bo‘yicha'}</span>
            </div>
            <div class="stats-stacked-bar">${segments}</div>
            <div class="stats-legend-grid">${legend}</div>
          </div>
        `;
      }

      function renderMonthlyTrendChart(months, activePeriodId, metric) {
        if (!months || !months.length) return '';
        const chronological = months.slice(0, 12).reverse();
        const maxVal = Math.max(1, ...chronological.map((m) => metric === 'qty' ? (Number(m.pieces) || 0) : (Number(m.pieceworkGross) || 0)));
        const barsHtml = chronological.map((m) => {
          const val = metric === 'qty' ? (Number(m.pieces) || 0) : (Number(m.pieceworkGross) || 0);
          const heightPct = val > 0 ? Math.max(10, Math.round((val / maxVal) * 100)) : 4;
          const isActive = m.periodId === activePeriodId;
          const label = shortPeriodLabel(m.name).slice(0, 6);
          return `
            <button type="button" class="stats-bar-col${isActive ? ' active' : ''}" data-stats-period="${escapeHtml(m.periodId)}" aria-label="${escapeHtml(m.name)}: ${escapeHtml(metric === 'qty' ? `${val} dona` : formatMoney(val))}">
              <span class="stats-bar-val">${compactNumber(val)}</span>
              <div class="stats-bar-track">
                <div class="stats-bar-fill${m.isClosed ? ' is-closed' : ''}" style="height: ${heightPct}%;"></div>
              </div>
              <span class="stats-bar-label">${escapeHtml(label)}</span>
              ${m.isClosed ? '<span class="stats-bar-dot" title="Yopilgan oy"></span>' : '<span class="stats-bar-dot stats-bar-dot--open" title="Joriy oy"></span>'}
            </button>
          `;
        }).join('');
        return `
          <div class="stats-card">
            <div class="stats-card-header">
              <div class="stats-card-title">Oylar dinamikasi</div>
              <div class="stats-metric-toggle">
                <button type="button" class="stats-metric-btn${metric === 'amount' ? ' active' : ''}" data-stats-metric="amount">Summa</button>
                <button type="button" class="stats-metric-btn${metric === 'qty' ? ' active' : ''}" data-stats-metric="qty">Dona</button>
              </div>
            </div>
            <div class="stats-chart-scroll">
              <div class="stats-bars-grid">${barsHtml}</div>
            </div>
            <div class="stats-chart-note">Oyni tanlash uchun ustunga bosing</div>
          </div>
        `;
      }

      function renderWorkerStatistics() {
        const container = document.getElementById('statsContent');
        if (!container) return;
        const data = state.statsData;
        if (!data || !Array.isArray(data.months) || !data.months.length) {
          container.innerHTML = '<div class="empty-state">Statistika uchun davrlar topilmadi.</div>';
          return;
        }
        const activePeriodId = state.selectedPeriodId || state.currentPeriod?.id || data.selectedPeriodId || data.months[0].periodId;
        const activeMonth = data.months.find((m) => m.periodId === activePeriodId) || data.months[0];
        const metric = state.statsMetric === 'qty' ? 'qty' : 'amount';

        const subtitle = document.getElementById('statsTabSubtitle');
        if (subtitle) {
          subtitle.textContent = state.statsMode === 'all'
            ? `${data.months.length} ta oy bo‘yicha to‘liq statistika`
            : `${shortPeriodLabel(activeMonth.name)} · model va operatsiya kesimi`;
        }

        let html = '';
        if (state.statsMode === 'month') {
          const incompleteNote = activeMonth.accountingStatus !== 'COMPLETE'
            ? `<div class="stats-warning-banner">⚠️ Ushbu oyda ${activeMonth.unknownEntryCount || 0} ta ish narxi noma’lum. Ko‘rsatilgan summa faqat narxi aniqlangan ishlar bo‘yicha.</div>`
            : '';
          html += `
            <div class="stats-kpi-grid">
              <div class="stats-kpi-card stats-kpi-card--emerald">
                <span class="stats-kpi-label">Ishbay summa</span>
                <strong class="stats-kpi-val">${formatNumber(activeMonth.pieceworkGross)} <small>so'm</small></strong>
              </div>
              <div class="stats-kpi-card">
                <span class="stats-kpi-label">Bajarilgan ish</span>
                <strong class="stats-kpi-val">${formatNumber(activeMonth.pieces)} <small>dona</small></strong>
              </div>
              <div class="stats-kpi-card">
                <span class="stats-kpi-label">Modellar / Choklar</span>
                <strong class="stats-kpi-val">${formatNumber(activeMonth.modelCount)} <small>model</small> · ${formatNumber(activeMonth.operationCount)} <small>op.</small></strong>
              </div>
              <div class="stats-kpi-card">
                <span class="stats-kpi-label">Topshirilgan pattalar</span>
                <strong class="stats-kpi-val">${formatNumber(activeMonth.ticketCount)} <small>ta</small></strong>
              </div>
            </div>
            ${incompleteNote}
            ${renderDailyTrendChart(state.dailySummary, state.dailyMetric)}
            ${renderMonthlyTrendChart(data.months, activeMonth.periodId, metric)}
            ${renderStatsShareBar(activeMonth.models, metric)}
            <div class="ops-date-header" style="margin-top: 4px;">MODEL VA OPERATSIYALAR (${escapeHtml(shortPeriodLabel(activeMonth.name).toUpperCase())})</div>
            ${renderStatsModelCards(activeMonth.models, activeMonth.periodId, metric)}
          `;
        } else {
          const totals = data.totals || {};
          html += `
            <div class="stats-kpi-grid">
              <div class="stats-kpi-card stats-kpi-card--emerald">
                <span class="stats-kpi-label">Jami ishbay summa</span>
                <strong class="stats-kpi-val">${formatNumber(totals.totalPiecework || 0)} <small>so'm</small></strong>
              </div>
              <div class="stats-kpi-card">
                <span class="stats-kpi-label">Jami tikilgan</span>
                <strong class="stats-kpi-val">${formatNumber(totals.totalPieces || 0)} <small>dona</small></strong>
              </div>
              <div class="stats-kpi-card">
                <span class="stats-kpi-label">Oylar / Modellar</span>
                <strong class="stats-kpi-val">${formatNumber(totals.monthCount || 0)} <small>oy</small> · ${formatNumber(totals.uniqueModels || 0)} <small>model</small></strong>
              </div>
              <div class="stats-kpi-card">
                <span class="stats-kpi-label">Jami pattalar</span>
                <strong class="stats-kpi-val">${formatNumber(totals.totalTickets || 0)} <small>ta</small></strong>
              </div>
            </div>
            ${renderMonthlyTrendChart(data.months, activeMonth.periodId, metric)}
            <div class="ops-date-header" style="margin-top: 4px;">OYLAR BO‘YICHA BATAFSIL</div>
          `;
          for (const month of data.months) {
            const badge = month.isClosed
              ? '<span class="period-item-badge period-item-badge--closed">Yopilgan</span>'
              : '<span class="period-item-badge period-item-badge--open">Joriy</span>';
            const payoutTag = month.payout?.paid
              ? `<span class="period-item-badge period-item-badge--paid">To‘langan${month.payout.paidAt ? ` · ${escapeHtml(formatShortDate(month.payout.paidAt))}` : ''}</span>`
              : '<span class="period-item-badge period-item-badge--pending">Kutilmoqda</span>';
            html += `
              <section class="stats-month-block">
                <div class="stats-month-head">
                  <div>
                    <div class="stats-month-title">${escapeHtml(month.name)} ${badge} ${payoutTag}</div>
                    <div class="stats-month-sub">${formatNumber(month.pieces)} dona · ${formatNumber(month.modelCount)} model · ${formatNumber(month.operationCount)} operatsiya · ${formatNumber(month.ticketCount)} patta</div>
                  </div>
                  <div class="stats-month-sum">${formatNumber(month.pieceworkGross)} so'm</div>
                </div>
                <div class="stats-month-body">
                  ${renderStatsModelCards(month.models, month.periodId, metric)}
                </div>
              </section>
            `;
          }
        }
        container.innerHTML = html;
      }

      function formatShortDate(value) {
        if (!value) return '';
        const d = new Date(value);
        if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
        return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
      }

      function currentTashkentMonth() {
        try {
          return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
        } catch {
          const d = new Date();
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        }
      }

      function shiftMonth(monthStr, delta) {
        const base = /^\d{4}-(0[1-9]|1[0-2])$/.test(monthStr || '') ? monthStr : currentTashkentMonth();
        const [y, m] = base.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
      }

      function formatMonthTitleUz(monthStr) {
        const months = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentabr', 'Oktabr', 'Noyabr', 'Dekabr'];
        const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthStr || '');
        if (!m) return monthStr || '—';
        return `${months[Number(m[2]) - 1]} ${m[1]}`;
      }

      async function fetchWorkerDailySummary() {
        try {
          const res = await fetchWorkerApi('/api/worker/daily-summary?days=14');
          if (!res.ok) return;
          const data = await res.json();
          if (!data?.success || !data.today || !data.yesterday || !data.thisWeek) return;
          if (data.workerId != null && Number(data.workerId) !== state.workerId) return;
          state.dailySummary = data;
          renderDailySummaryCard();
          if (state.statsData) renderWorkerStatistics();
        } catch {
          console.warn('Daily summary fetch skipped.');
        }
      }

      function renderDailySummaryCard() {
        const card = document.getElementById('dailySummaryCard');
        const grid = document.getElementById('dailySummaryGrid');
        if (!card || !grid) return;
        const d = state.dailySummary;
        if (!d) {
          card.hidden = true;
          return;
        }
        const cells = [
          { label: 'Bugun', item: d.today, accent: true },
          { label: 'Kecha', item: d.yesterday, accent: false },
          { label: 'Bu hafta', item: d.thisWeek, accent: false }
        ];
        grid.innerHTML = cells.map(({ label, item, accent }) => {
          const qty = Number(item?.pieces) || 0;
          const amt = Number(item?.knownAmount) || 0;
          const unknown = Number(item?.unknownCount) || 0;
          const tCount = Number(item?.ticketCount) || 0;
          const amtText = unknown > 0
            ? (amt > 0 ? `${compactNumber(amt)} so'm+` : 'Narx noma’lum')
            : (amt > 0 ? `${compactNumber(amt)} so'm` : "0 so'm");
          return `
            <div class="daily-summary-cell${accent ? ' is-today' : ''}">
              <span class="daily-cell-label">${escapeHtml(label)}</span>
              <strong class="daily-cell-qty">${formatNumber(qty)} <small>dona</small></strong>
              <span class="daily-cell-amt${unknown > 0 ? ' is-warn' : ''}">${escapeHtml(amtText)}</span>
              <span class="daily-cell-sub">${formatNumber(tCount)} ta patta</span>
            </div>
          `;
        }).join('');
        card.hidden = false;
      }

      function renderDailyTrendChart(dailyData, metric) {
        if (!dailyData || !Array.isArray(dailyData.days) || !dailyData.days.length) return '';
        const items = dailyData.days;
        const maxVal = Math.max(1, ...items.map((d) => metric === 'qty' ? (Number(d.pieces) || 0) : (Number(d.knownAmount) || 0)));
        const bars = items.map((d, idx) => {
          const val = metric === 'qty' ? (Number(d.pieces) || 0) : (Number(d.knownAmount) || 0);
          const heightPct = val > 0 ? Math.max(10, Math.round((val / maxVal) * 100)) : 4;
          const isToday = idx === items.length - 1;
          return `
            <div class="stats-bar-col daily-bar-col${isToday ? ' active' : ''}" title="${escapeHtml(d.date)}: ${formatNumber(d.pieces)} dona · ${formatMoney(d.knownAmount)}">
              <span class="stats-bar-val">${val > 0 ? compactNumber(val) : '·'}</span>
              <div class="stats-bar-track">
                <div class="stats-bar-fill" style="height: ${heightPct}%;"></div>
              </div>
              <span class="stats-bar-label">${escapeHtml(d.label || '')}</span>
            </div>
          `;
        }).join('');
        return `
          <div class="stats-card">
            <div class="stats-card-header">
              <div class="stats-card-title">Kunlik natija (14 kun)</div>
              <div class="stats-metric-toggle">
                <button type="button" class="stats-metric-btn${metric === 'amount' ? ' active' : ''}" data-daily-metric="amount">Summa</button>
                <button type="button" class="stats-metric-btn${metric === 'qty' ? ' active' : ''}" data-daily-metric="qty">Dona</button>
              </div>
            </div>
            <div class="stats-chart-scroll">
              <div class="stats-bars-grid daily-bars-grid">${bars}</div>
            </div>
          </div>
        `;
      }

      function syncAttendanceVisibility(enabled) {
        state.attendanceEnabled = Boolean(enabled);
        const navBtn = document.getElementById('botNavAttendance');
        const shortcut = document.getElementById('davomatShortcutCard');
        const bottomNav = document.querySelector('.bottom-nav');
        if (navBtn) navBtn.hidden = !state.attendanceEnabled;
        if (shortcut) shortcut.hidden = !state.attendanceEnabled;
        if (bottomNav) bottomNav.classList.toggle('has-6-tabs', state.attendanceEnabled);
        if (!state.attendanceEnabled && state.activeTab === 'attendance') {
          window.switchTab('home');
        }
      }

      async function fetchWorkerAttendance(options = {}) {
        const silent = options.silent === true;
        if (state.attendanceLoading) return;
        state.attendanceLoading = true;
        const container = document.getElementById('attendanceContent');
        if (!silent && state.attendanceEnabled && !state.attendanceData && container) {
          container.innerHTML = '<div class="loading-wrap"><div class="spinner"></div><div style="font-size:12px;color:var(--text-secondary);">Davomat yuklanmoqda...</div></div>';
        }
        try {
          const month = state.attendanceMonth || currentTashkentMonth();
          state.attendanceMonth = month;
          const res = await fetchWorkerApi(`/api/worker/attendance?month=${encodeURIComponent(month)}`);
          if (!res.ok) return;
          const data = await res.json();
          if (!data?.success) return;
          if (data.workerId != null && Number(data.workerId) !== state.workerId) return;
          syncAttendanceVisibility(Boolean(data.enabled));
          if (!data.enabled) {
            state.attendanceData = null;
            return;
          }
          state.attendanceData = data;
          renderWorkerAttendance();
        } catch {
          console.warn('Attendance fetch skipped.');
        } finally {
          state.attendanceLoading = false;
        }
      }

      function renderWorkerAttendance() {
        const container = document.getElementById('attendanceContent');
        const label = document.getElementById('attMonthLabel');
        const shortcutSub = document.getElementById('davomatShortcutSub');
        const data = state.attendanceData;
        const month = data?.month || state.attendanceMonth || currentTashkentMonth();
        if (label) label.textContent = formatMonthTitleUz(month);
        if (!container || !data || !data.enabled) return;

        const s = data.summary || {};
        if (shortcutSub) {
          shortcutSub.textContent = `Kelgan: ${s.presentDays || 0} kun · Sababsiz: ${s.unexcusedAbsentDays || 0}`;
        }

        const [y, m] = month.split('-').map(Number);
        const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
        const offset = (firstDow + 6) % 7; // Mon=0..Sun=6
        const byDate = new Map((data.days || []).map((d) => [d.date, d]));
        const weekdays = ['Du', 'Se', 'Ch', 'Pa', 'Ju', 'Sh', 'Ya'];
        let calHtml = weekdays.map((wd) => `<div class="att-cal-wd">${wd}</div>`).join('');
        for (let i = 0; i < offset; i++) calHtml += '<div class="att-cal-empty"></div>';
        for (let day = 1; day <= daysInMonth; day++) {
          const iso = `${month}-${String(day).padStart(2, '0')}`;
          const rec = byDate.get(iso);
          let cls = 'att-cal-day';
          let sub = '';
          if (rec) {
            if (rec.status === 'PRESENT') { cls += ' is-present'; sub = rec.nightShift ? '🌙' : '✓'; }
            else if (rec.status === 'PARTIAL') { cls += ' is-partial'; sub = `${rec.hoursWorked}s`; }
            else if (rec.status === 'EXCUSED') { cls += ' is-excused'; sub = 'S'; }
            else { cls += ' is-unexcused'; sub = '×'; }
          }
          calHtml += `<div class="${cls}"><span>${day}</span>${sub ? `<small>${escapeHtml(sub)}</small>` : ''}</div>`;
        }

        const dayRows = (data.days || []).slice().reverse().map((rec) => {
          const badgeMap = {
            PRESENT: ['Kelgan', 'att-pill--present'],
            PARTIAL: [`Qisman (${rec.hoursWorked} soat)`, 'att-pill--partial'],
            EXCUSED: ['Sababli', 'att-pill--excused'],
            UNEXCUSED: ['Sababsiz', 'att-pill--unexcused']
          };
          const [txt, bCls] = badgeMap[rec.status] || ['—', ''];
          return `
            <div class="att-day-row">
              <div class="att-day-main">
                <strong>${escapeHtml(formatShortDate(rec.date))}</strong>
                <span class="att-day-note">${escapeHtml(rec.note || (rec.nightShift ? 'Kechki smena' : (rec.present ? `${rec.hoursWorked} soat` : 'Kelmadi')))}</span>
              </div>
              <div class="att-day-badges">
                ${rec.nightShift ? '<span class="att-pill att-pill--night">Kechki</span>' : ''}
                <span class="att-pill ${bCls}">${escapeHtml(txt)}</span>
              </div>
            </div>
          `;
        }).join('');

        container.innerHTML = `
          <div class="stats-kpi-grid">
            <div class="stats-kpi-card stats-kpi-card--emerald">
              <span class="stats-kpi-label">Kelgan kunlar</span>
              <strong class="stats-kpi-val">${formatNumber(s.presentDays || 0)} <small>kun</small></strong>
            </div>
            <div class="stats-kpi-card">
              <span class="stats-kpi-label">Jami soat</span>
              <strong class="stats-kpi-val">${formatNumber(s.totalHoursWorked || 0)} <small>soat</small></strong>
            </div>
            <div class="stats-kpi-card">
              <span class="stats-kpi-label">Sababli / Sababsiz</span>
              <strong class="stats-kpi-val">${formatNumber(s.excusedAbsentDays || 0)} <small>/</small> ${formatNumber(s.unexcusedAbsentDays || 0)}</strong>
            </div>
            <div class="stats-kpi-card">
              <span class="stats-kpi-label">Kechki smena</span>
              <strong class="stats-kpi-val">${formatNumber(s.nightShiftDays || 0)} <small>marta</small></strong>
            </div>
          </div>
          ${(s.expectedPenalty > 0 || s.expectedNightBonus > 0) ? `
            <div class="att-finance-notes">
              ${s.expectedNightBonus > 0 ? `<span class="att-pill att-pill--night">Kechki ustama: +${formatMoney(s.expectedNightBonus)}</span>` : ''}
              ${s.expectedPenalty > 0 ? `<span class="att-pill att-pill--unexcused">Kutilayotgan jarima: -${formatMoney(s.expectedPenalty)}</span>` : ''}
            </div>
          ` : ''}
          <div class="stats-card">
            <div class="stats-card-header">
              <div class="stats-card-title">Oylik kalendar</div>
              <span class="stats-card-hint">${escapeHtml(formatMonthTitleUz(month))}</span>
            </div>
            <div class="att-cal-grid">${calHtml}</div>
            <div class="att-legend">
              <span><i class="att-dot is-present"></i>Kelgan</span>
              <span><i class="att-dot is-partial"></i>Qisman</span>
              <span><i class="att-dot is-excused"></i>Sababli</span>
              <span><i class="att-dot is-unexcused"></i>Sababsiz</span>
            </div>
          </div>
          <div class="ops-date-header">KUNLAR RO‘YXATI</div>
          <div class="ops-card-block att-day-list">
            ${dayRows || '<div class="empty-state" style="padding:18px;">Ushbu oyda tasdiqlangan davomat ma’lumoti yo‘q.</div>'}
          </div>
        `;
      }

      function renderError(msg) {
        state.worker = null;
        state.currentPeriod = null;
        state.opDetailsCache = {};
        state.activeOpDetailKey = null;
        state.selectedOpDetail = null;
        closeOperationDetails();
        closePeriodPicker();
        state.submittedTickets = [];
        state.pattalar = [];
        state.pattalarTotal = 0;
        state.pattalarHasMore = false;
        state.pattalarPeriodKey = '';
        state.statsData = null;
        state.dailySummary = null;
        state.attendanceData = null;
        state.payout = { paid: false, amount: null, paidAt: null };
        const dCard = document.getElementById('dailySummaryCard');
        if (dCard) dCard.hidden = true;
        const pBadge = document.getElementById('heroPayoutBadge');
        if (pBadge) pBadge.hidden = true;
        state.calculations = { modelsBreakdown: {} };
        syncPeriodPills();
        for (const id of ['workerNameHeader', 'periodNameText', 'aboutWorkerId', 'aboutWorkerName', 'aboutCompanyId',
          'netPayAmount', 'grossPayAmount', 'avansAmount', 'jarimaAmount', 'foizAmount', 'okladAmount', 'grossTotalAmount',
          'magazinAmount', 'stajAmount', 'totalPiecesCount', 'operationsCount', 'modelsCountBadge', 'opsCountBadge',
          'opsPiecesTotal', 'opsNetPayTotal', 'ticketsCountBadge', 'ticketFilterCount',
          'pattaSumCount', 'pattaSumQty', 'pattaSumAmount']) {
          const element = document.getElementById(id);
          if (element) element.textContent = '—';
        }
        const statsEl = document.getElementById('statsContent');
        if (statsEl) statsEl.textContent = msg;
        document.getElementById('workerDataStatus').textContent = msg;
        document.getElementById('netPaySubtitle').textContent = msg;
        document.getElementById('opsFullList').textContent = msg;
        document.getElementById('ticketsList').textContent = msg;
        document.getElementById('modelsBreakdownList').innerHTML = `
          <div class="empty-state">
            <div class="empty-state-icon">⚠️</div>
            <div style="font-weight: 700; color: var(--danger); margin-bottom: 6px;">Xatolik</div>
            <div>${escapeHtml(msg)}</div>
          </div>
        `;
      }

    // Event Listeners
    function formatOpDetailDate(value) {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return String(value);
      return d.toLocaleString('uz-UZ', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    }

    function closeOperationDetails() {
      state.activeOpDetailKey = null;
      const modal = document.getElementById('opDetailModal');
      if (modal) {
        modal.hidden = true;
        modal.setAttribute('aria-hidden', 'true');
      }
    }

    function renderOperationDetailItems() {
      const bodyEl = document.getElementById('opDetailBody');
      const filterInput = document.getElementById('opDetailFilterInput');
      const detail = state.selectedOpDetail;
      if (!bodyEl || !detail) return;
      const query = (filterInput?.value || '').trim().toLowerCase();
      const items = Array.isArray(detail.items) ? detail.items : [];
      const filtered = items.filter((item) => !query || [
        item.partyNumber, item.pattaNumber, item.size, item.color, item.konveyer, formatOpDetailDate(item.submittedAt)
      ].some((v) => String(v ?? '').toLowerCase().includes(query)));

      let html = '';
      const diffQty = detail.expectedQty != null && Number.isFinite(detail.expectedQty)
        ? detail.expectedQty - (Number(detail.totalQty) || 0)
        : 0;
      if (Math.abs(diffQty) > 0.0001) {
        html += `<div class="op-detail-note">Qo‘shimcha tuzatish hisobiga farq: ${diffQty > 0 ? '+' : ''}${formatNumber(diffQty)} dona</div>`;
      }
      if (!filtered.length) {
        html += `<div class="empty-state">${items.length ? 'Qidiruv bo‘yicha natija topilmadi.' : 'Ushbu operatsiya bo‘yicha patta topilmadi.'}</div>`;
        bodyEl.innerHTML = html;
        return;
      }
      for (const item of filtered) {
        const pattaLabel = item.pattaNumber != null && item.pattaNumber !== '' ? `#${escapeHtml(item.pattaNumber)}` : '—';
        const dateStr = formatOpDetailDate(item.submittedAt);
        html += `
          <div class="op-detail-item">
            <div class="op-detail-item-top">
              <div class="op-detail-party">Partiya: ${escapeHtml(item.partyNumber || '-')} &bull; Patta ${pattaLabel}</div>
              <div class="op-detail-qty">${formatNumber(item.qty)} dona</div>
            </div>
            <div class="op-detail-tags">
              <span class="op-detail-tag">Razmer: <strong>${escapeHtml(item.size || '-')}</strong></span>
              <span class="op-detail-tag">Rang: <strong>${escapeHtml(item.color || '-')}</strong></span>
              ${item.konveyer ? `<span class="op-detail-tag">Konveyer: <strong>${escapeHtml(item.konveyer)}</strong></span>` : ''}
            </div>
            ${dateStr ? `<div class="op-detail-date">Topshirilgan: ${escapeHtml(dateStr)}</div>` : ''}
          </div>
        `;
      }
      bodyEl.innerHTML = html;
    }

    function populateOperationDetailView(detail, opInfo, modelInfo) {
      const summaryEl = document.getElementById('opDetailSummary');
      const filterWrapEl = document.getElementById('opDetailFilterWrap');
      const qtyTotal = opInfo?.qty ?? detail.totalQty ?? 0;
      const itemsCount = Array.isArray(detail.items) ? detail.items.length : 0;
      if (summaryEl) {
        const stats = [
          `<span class="op-detail-stat op-detail-stat--accent">Jami: ${formatNumber(qtyTotal)} dona</span>`,
          `<span class="op-detail-stat">Pattalar: ${formatNumber(itemsCount)} ta</span>`
        ];
        if (opInfo?.rate != null) stats.push(`<span class="op-detail-stat">Narx: ${formatNumber(opInfo.rate)} so'm</span>`);
        if (opInfo?.amount != null) stats.push(`<span class="op-detail-stat">Summa: ${formatNumber(opInfo.amount)} so'm</span>`);
        summaryEl.innerHTML = stats.join('');
      }
      if (filterWrapEl) filterWrapEl.hidden = itemsCount < 2;
      state.selectedOpDetail = { ...detail, expectedQty: opInfo?.qty ?? null, modelName: modelInfo?.name || detail.modelName };
      renderOperationDetailItems();
    }

    async function openOperationDetails(modelId, opName, overridePeriodId = null) {
      if (!modelId || !opName || !state.workerId) return;
      triggerHaptic('light');
      const modal = document.getElementById('opDetailModal');
      const titleEl = document.getElementById('opDetailTitle');
      const subtitleEl = document.getElementById('opDetailSubtitle');
      const summaryEl = document.getElementById('opDetailSummary');
      const filterWrapEl = document.getElementById('opDetailFilterWrap');
      const filterInput = document.getElementById('opDetailFilterInput');
      const bodyEl = document.getElementById('opDetailBody');

      const periodId = overridePeriodId || state.currentPeriod?.id || null;
      let modelInfo = state.calculations.modelsBreakdown?.[modelId];
      let opInfo = modelInfo?.operations?.find((o) => o.name === opName) || null;
      if (overridePeriodId && state.statsData?.months) {
        const statsMonth = state.statsData.months.find((m) => m.periodId === overridePeriodId);
        const statsModel = statsMonth?.models?.find((m) => m.modelId === modelId);
        if (statsModel) {
          modelInfo = { name: statsModel.name };
          opInfo = statsModel.operations?.find((o) => o.name === opName) || opInfo;
        }
      }
      const cacheKey = `${periodId || 'active'}::${modelId}::${opName}`;
      state.activeOpDetailKey = cacheKey;

      if (titleEl) titleEl.textContent = opName;
      if (subtitleEl) subtitleEl.textContent = modelInfo?.name || modelId;
      if (filterInput) filterInput.value = '';
      if (modal) {
        modal.hidden = false;
        modal.setAttribute('aria-hidden', 'false');
      }

      if (state.opDetailsCache[cacheKey]) {
        populateOperationDetailView(state.opDetailsCache[cacheKey], opInfo, modelInfo);
        return;
      }

      if (summaryEl) {
        summaryEl.innerHTML = opInfo
          ? `<span class="op-detail-stat op-detail-stat--accent">Jami: ${formatNumber(opInfo.qty)} dona</span>`
          : '';
      }
      if (filterWrapEl) filterWrapEl.hidden = true;
      if (bodyEl) {
        bodyEl.innerHTML = '<div class="loading-wrap" style="padding: 28px 16px;"><div class="spinner"></div><div style="font-size:13px;color:var(--text-secondary);">Partiya va pattalar yuklanmoqda...</div></div>';
      }

      try {
        const query = new URLSearchParams({ modelId, opName });
        if (periodId) query.set('periodId', periodId);
        const res = await fetchWorkerApi(`/api/worker/operation-details?${query.toString()}`);
        const data = await res.json();
        if (state.activeOpDetailKey !== cacheKey) return;
        if (!res.ok || !data?.success || !Array.isArray(data.items)
          || (data.workerId != null && Number(data.workerId) !== state.workerId)) {
          throw new Error('OPERATION_DETAILS_UNAVAILABLE');
        }
        state.opDetailsCache[cacheKey] = data;
        populateOperationDetailView(data, opInfo, modelInfo);
      } catch (err) {
        if (state.activeOpDetailKey !== cacheKey) return;
        if (bodyEl) {
          bodyEl.innerHTML = '<div class="empty-state">Operatsiya tafsilotlarini yuklashda xatolik yuz berdi.</div>';
        }
      }
    }

    function bindOperationRowClicks(container) {
      const triggerFromEvent = (event) => {
        const row = event.target?.closest?.('.op-item-row[data-model-id][data-op-name]');
        if (!row) return;
        openOperationDetails(row.getAttribute('data-model-id'), row.getAttribute('data-op-name'));
      };
      container?.addEventListener('click', triggerFromEvent);
      container?.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          const row = event.target?.closest?.('.op-item-row[data-model-id][data-op-name]');
          if (!row) return;
          event.preventDefault();
          openOperationDetails(row.getAttribute('data-model-id'), row.getAttribute('data-op-name'));
        }
      });
    }

    bindOperationRowClicks(document.getElementById('modelsBreakdownList'));
    bindOperationRowClicks(document.getElementById('opsFullList'));
    document.getElementById('opDetailCloseBtn')?.addEventListener('click', closeOperationDetails);
    document.getElementById('opDetailFilterInput')?.addEventListener('input', renderOperationDetailItems);
    document.getElementById('opDetailModal')?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) closeOperationDetails();
    });
    for (const pillId of ['periodPillBtn', 'opsPeriodPillBtn', 'ticketsPeriodPillBtn', 'statsPeriodPillBtn']) {
      document.getElementById(pillId)?.addEventListener('click', openPeriodPicker);
    }
    document.getElementById('periodPickerCloseBtn')?.addEventListener('click', closePeriodPicker);
    document.getElementById('periodPickerModal')?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) closePeriodPicker();
    });
    document.getElementById('periodPickerList')?.addEventListener('click', (event) => {
      const btn = event.target?.closest?.('[data-period-id]');
      if (!btn) return;
      selectPeriod(btn.getAttribute('data-period-id'));
    });
    document.getElementById('returnCurrentPeriodBtn')?.addEventListener('click', () => {
      const currentOpen = state.periods.find((p) => p.isCurrent) || state.periods.find((p) => !p.isClosed);
      selectPeriod(currentOpen ? currentOpen.periodId : null);
    });
    document.getElementById('pattaScopeCurrent')?.addEventListener('click', () => {
      if (state.pattaScope === 'period') return;
      state.pattaScope = 'period';
      state.pattaModelFilter = '';
      document.getElementById('pattaScopeCurrent')?.classList.add('active');
      document.getElementById('pattaScopeAll')?.classList.remove('active');
      fetchWorkerTickets();
    });
    document.getElementById('pattaScopeAll')?.addEventListener('click', () => {
      if (state.pattaScope === 'all') return;
      state.pattaScope = 'all';
      state.pattaModelFilter = '';
      document.getElementById('pattaScopeAll')?.classList.add('active');
      document.getElementById('pattaScopeCurrent')?.classList.remove('active');
      fetchWorkerTickets();
    });
    document.getElementById('pattaModelFilterBtn')?.addEventListener('click', () => {
      const picker = document.getElementById('pattaModelPicker');
      if (picker) picker.hidden = !picker.hidden;
    });
    document.getElementById('pattaModelPicker')?.addEventListener('click', (event) => {
      const chip = event.target?.closest?.('[data-patta-model]');
      if (!chip) return;
      state.pattaModelFilter = chip.getAttribute('data-patta-model') || '';
      const picker = document.getElementById('pattaModelPicker');
      if (picker) picker.hidden = true;
      renderWorkerTickets();
    });
    document.getElementById('pattalarLoadMoreBtn')?.addEventListener('click', () => {
      fetchWorkerTickets({ append: true });
    });
    document.getElementById('statsModeMonth')?.addEventListener('click', () => {
      state.statsMode = 'month';
      document.getElementById('statsModeMonth')?.classList.add('active');
      document.getElementById('statsModeMonth')?.setAttribute('aria-selected', 'true');
      document.getElementById('statsModeAll')?.classList.remove('active');
      document.getElementById('statsModeAll')?.setAttribute('aria-selected', 'false');
      renderWorkerStatistics();
    });
    document.getElementById('statsModeAll')?.addEventListener('click', () => {
      state.statsMode = 'all';
      document.getElementById('statsModeAll')?.classList.add('active');
      document.getElementById('statsModeAll')?.setAttribute('aria-selected', 'true');
      document.getElementById('statsModeMonth')?.classList.remove('active');
      document.getElementById('statsModeMonth')?.setAttribute('aria-selected', 'false');
      renderWorkerStatistics();
    });
    document.getElementById('statsContent')?.addEventListener('click', (event) => {
      const metricBtn = event.target?.closest?.('[data-stats-metric]');
      if (metricBtn) {
        state.statsMetric = metricBtn.getAttribute('data-stats-metric') === 'qty' ? 'qty' : 'amount';
        renderWorkerStatistics();
        return;
      }
      const dailyMetricBtn = event.target?.closest?.('[data-daily-metric]');
      if (dailyMetricBtn) {
        state.dailyMetric = dailyMetricBtn.getAttribute('data-daily-metric') === 'qty' ? 'qty' : 'amount';
        renderWorkerStatistics();
        return;
      }
      const periodBtn = event.target?.closest?.('[data-stats-period]');
      if (periodBtn) {
        const pid = periodBtn.getAttribute('data-stats-period');
        if (pid) selectPeriod(pid);
        return;
      }
      const opBtn = event.target?.closest?.('.stats-op-row[data-model-id][data-op-name]');
      if (opBtn) {
        openOperationDetails(
          opBtn.getAttribute('data-model-id'),
          opBtn.getAttribute('data-op-name'),
          opBtn.getAttribute('data-period-id') || null
        );
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        closeOperationDetails();
        closePeriodPicker();
      }
    });
    document.getElementById('dailyToStatsBtn')?.addEventListener('click', () => {
      window.switchTab('stats');
    });
    document.getElementById('davomatShortcutCard')?.addEventListener('click', () => {
      window.switchTab('attendance');
    });
    document.getElementById('attPrevMonthBtn')?.addEventListener('click', () => {
      state.attendanceMonth = shiftMonth(state.attendanceMonth, -1);
      state.attendanceData = null;
      fetchWorkerAttendance();
    });
    document.getElementById('attNextMonthBtn')?.addEventListener('click', () => {
      state.attendanceMonth = shiftMonth(state.attendanceMonth, 1);
      state.attendanceData = null;
      fetchWorkerAttendance();
    });
    document.getElementById('refreshBtn')?.addEventListener('click', () => {
      triggerHaptic('medium');
      loadWorkerData();
    });
    document.getElementById('ticketHistorySearch').value = state.ticketQuery;
    document.getElementById('ticketHistorySearch').addEventListener('input', (event) => {
      state.ticketQuery = event.target.value;
      saveWorkerTicketSearch(state.ticketQuery);
      renderWorkerTickets();
    });


    function showWorkerBindScreen(initialId = '', initialName = '', company = '') {
      const bindContainer = document.getElementById('workerBindContainer');
      const dashboardContainer = document.getElementById('dashboardContainer');
      const bottomNav = document.querySelector('.bottom-nav');
      if (bindContainer) bindContainer.style.display = 'flex';
      if (dashboardContainer) dashboardContainer.style.display = 'none';
      if (bottomNav) bottomNav.style.display = 'none';

      document.body.classList.add('worker-bind-view');

      const idInput = document.getElementById('workerIdInput');
      const foundName = document.getElementById('workerFoundName');
      const foundCard = document.getElementById('workerFoundCard');
      const brandName = document.getElementById('workerBrandName');
      const subtitle = document.getElementById('workerBindSubtitle');
      const cameraCard = document.getElementById('workerCameraCard');

      const co = company || companyId || '';
      if (brandName) brandName.textContent = co;
      if (subtitle) subtitle.textContent = co ? `${co} ishchi ilovasi` : 'Ishchi ilovasi';

      if (idInput && initialId) idInput.value = initialId;
      if (foundName && initialName) foundName.textContent = initialName;
      if (foundCard) foundCard.style.display = initialName ? 'flex' : 'none';
      // Suratga olish vaqtincha o'chirilgan
      // if (cameraCard) cameraCard.style.display = isWorkerOnboarding ? 'flex' : 'none';
      if (cameraCard) cameraCard.style.display = 'none';
    }

    function hideWorkerBindScreen() {
      const bindContainer = document.getElementById('workerBindContainer');
      const dashboardContainer = document.getElementById('dashboardContainer');
      const bottomNav = document.querySelector('.bottom-nav');
      if (bindContainer) bindContainer.style.display = 'none';
      if (dashboardContainer) dashboardContainer.style.display = 'block';
      if (bottomNav) bottomNav.style.display = 'flex';

      document.body.classList.remove('worker-bind-view');
    }



    function renderOpsModelPicker() {
      const picker = document.getElementById('opsModelPicker');
      const chip = document.getElementById('chipModel');
      const mb = state.calculations.modelsBreakdown || {};
      const keys = Object.keys(mb);
      if (chip) {
        if (state.opsModelFilter && mb[state.opsModelFilter]) {
          chip.textContent = `${shortPeriodLabel(mb[state.opsModelFilter].name).slice(0, 14)} ▾`;
          chip.classList.add('active');
        } else {
          chip.textContent = 'Model ▾';
          chip.classList.remove('active');
        }
      }
      if (!picker) return;
      if (!keys.length) {
        picker.innerHTML = '<span class="inline-model-empty">Modellar yo‘q</span>';
        return;
      }
      let html = `<button type="button" class="inline-model-chip${!state.opsModelFilter ? ' active' : ''}" data-ops-model="">Barchasi</button>`;
      for (const mId of keys) {
        html += `<button type="button" class="inline-model-chip${state.opsModelFilter === mId ? ' active' : ''}" data-ops-model="${escapeHtml(mId)}">${escapeHtml(mb[mId]?.name || mId)}</button>`;
      }
      picker.innerHTML = html;
    }

    function applyOpsFilters() {
      const opsSearchEl = document.getElementById('opsSearchInput');
      const query = (opsSearchEl?.value || '').trim().toLowerCase();
      renderOpsModelPicker();
      document.querySelectorAll('#opsFullList .op-item-row').forEach(row => {
        const text = row.textContent.toLowerCase();
        const mId = row.getAttribute('data-model-id') || '';
        const matchesQuery = !query || text.includes(query);
        const matchesModel = !state.opsModelFilter || mId === state.opsModelFilter;
        const matchesType = state.opsFilter !== 'unknown' || text.includes('noma’lum');
        row.style.display = (matchesQuery && matchesModel && matchesType) ? 'flex' : 'none';
      });
      document.querySelectorAll('#opsFullList .ops-card-block').forEach(block => {
        const hasVisible = Array.from(block.querySelectorAll('.op-item-row')).some(r => r.style.display !== 'none');
        block.style.display = hasVisible ? 'block' : 'none';
        const header = block.previousElementSibling;
        if (header && header.classList.contains('ops-date-header')) {
          header.style.display = hasVisible ? 'block' : 'none';
        }
      });
    }

    window.setOpsFilter = function(type) {
      state.opsFilter = type === 'unknown' ? 'unknown' : 'all';
      document.getElementById('chipHammasi')?.classList.toggle('active', state.opsFilter === 'all');
      document.getElementById('chipUnknown')?.classList.toggle('active', state.opsFilter === 'unknown');
      applyOpsFilters();
    };

    window.toggleOpsModelDropdown = function() {
      const picker = document.getElementById('opsModelPicker');
      if (picker) picker.hidden = !picker.hidden;
    };

    document.getElementById('opsModelPicker')?.addEventListener('click', (event) => {
      const chip = event.target?.closest?.('[data-ops-model]');
      if (!chip) return;
      state.opsModelFilter = chip.getAttribute('data-ops-model') || '';
      const picker = document.getElementById('opsModelPicker');
      if (picker) picker.hidden = true;
      applyOpsFilters();
    });

    const opsSearchInput = document.getElementById('opsSearchInput');
    if (opsSearchInput) {
      opsSearchInput.addEventListener('input', applyOpsFilters);
    }

    window.showWorkerBindScreen = showWorkerBindScreen;
    window.hideWorkerBindScreen = hideWorkerBindScreen;

    const workerIdInput = document.getElementById('workerIdInput');
    let onboardingPhoto = '';
    let cameraStream = null;
    const cameraVideo = document.getElementById('workerCameraPreview');
    const photoPreview = document.getElementById('workerPhotoPreview');
    const cameraStatus = document.getElementById('workerCameraStatus');
    const cameraStartButton = document.getElementById('workerCameraStartBtn');
    const cameraCaptureButton = document.getElementById('workerCameraCaptureBtn');
    const cameraFileInput = document.getElementById('workerCameraFileInput');
    let useNativeCameraCapture = false;
    function setOnboardingPhoto(source) {
      const renderPhoto = (image) => {
        const canvas = document.getElementById('workerCameraCanvas');
        if (!canvas) return;
        const sourceWidth = image.videoWidth || image.naturalWidth || image.width;
        const sourceHeight = image.videoHeight || image.naturalHeight || image.height;
        if (!sourceWidth || !sourceHeight) {
          if (cameraStatus) cameraStatus.textContent = 'Surat hali tayyor emas. Qayta urinib ko‘ring.';
          return;
        }
        const scale = Math.min(1, 900 / sourceWidth, 900 / sourceHeight);
        canvas.width = Math.max(1, Math.round(sourceWidth * scale));
        canvas.height = Math.max(1, Math.round(sourceHeight * scale));
        canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
        onboardingPhoto = canvas.toDataURL('image/jpeg', 0.58);
        if (photoPreview) {
          photoPreview.src = onboardingPhoto;
          photoPreview.style.display = 'block';
        }
        cameraVideo.style.display = 'none';
        cameraCaptureButton.style.display = 'none';
        cameraStartButton.style.display = 'block';
        cameraStartButton.textContent = 'Suratni qayta olish';
        if (cameraStatus) cameraStatus.textContent = 'Surat olindi. Ishchi ID raqamingizni kiriting.';
        updateOnboardingSubmit();
      };
      if (typeof source !== 'string') {
        renderPhoto(source);
        return;
      }
      const image = new Image();
      image.onload = () => renderPhoto(image);
      image.onerror = () => { if (cameraStatus) cameraStatus.textContent = 'Suratni o‘qib bo‘lmadi. Qaytadan suratga oling.'; };
      image.src = source;
    }
    cameraFileInput?.addEventListener('change', () => {
      const file = cameraFileInput.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => setOnboardingPhoto(String(reader.result || ''));
      reader.onerror = () => { if (cameraStatus) cameraStatus.textContent = 'Suratni ochib bo‘lmadi. Qayta urinib ko‘ring.'; };
      reader.readAsDataURL(file);
    });
    cameraStartButton?.addEventListener('click', async () => {
      if (useNativeCameraCapture || !navigator.mediaDevices?.getUserMedia) {
        cameraFileInput?.click();
        if (cameraStatus) cameraStatus.textContent = 'Old kamera ochilmoqda…';
        return;
      }
      try {
        cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'user' }, width: { ideal: 720 }, height: { ideal: 960 } }, audio: false });
        cameraVideo.srcObject = cameraStream;
        cameraVideo.style.display = 'block';
        photoPreview.style.display = 'none';
        await cameraVideo.play();
        cameraStartButton.style.display = 'none';
        if (cameraVideo.videoWidth) cameraCaptureButton.style.display = 'block';
        else cameraVideo.addEventListener('loadedmetadata', () => { cameraCaptureButton.style.display = 'block'; }, { once: true });
        if (cameraStatus) cameraStatus.textContent = 'Kameraga ruxsat berildi. Yuzingizni kadrga joylashtiring.';
      } catch {
        useNativeCameraCapture = true;
        cameraStartButton.textContent = 'Old kamerani ochish';
        if (cameraStatus) cameraStatus.textContent = 'WebView kamerasi ochilmadi. “Old kamerani ochish” tugmasini bosing.';
      }
    });
    cameraCaptureButton?.addEventListener('click', () => {
      if (!cameraVideo?.videoWidth) {
        if (cameraStatus) cameraStatus.textContent = 'Kamera hali tayyor emas. Bir oz kutib qayta bosing.';
        return;
      }
      setOnboardingPhoto(cameraVideo);
      cameraStream?.getTracks().forEach(track => track.stop());
      cameraVideo.srcObject = null;
    });

    function updateOnboardingSubmit() {
      const submitBtn = document.getElementById('workerSubmitRequestBtn');
      if (submitBtn && isWorkerOnboarding) {
        // Suratga olish vaqtincha o'chirilgan
        // submitBtn.disabled = !onboardingPhoto || !/^\d{1,9}$/.test(workerIdInput?.value.trim() || '');
        submitBtn.disabled = !/^\d{1,9}$/.test(workerIdInput?.value.trim() || '');
      }
    }
    if (workerIdInput) {
      workerIdInput.addEventListener('input', async () => {
        const val = workerIdInput.value.trim();
        const foundCard = document.getElementById('workerFoundCard');
        const foundName = document.getElementById('workerFoundName');
        const submitBtn = document.getElementById('workerSubmitRequestBtn');
        if (!val) {
          if (foundCard) foundCard.style.display = 'none';
          if (submitBtn) submitBtn.disabled = true;
          return;
        }
        try {
          if (!companyId) throw new Error('COMPANY_ID_REQUIRED');
          const resp = await fetch(`/api/worker/enrollment-check?companyId=${encodeURIComponent(companyId)}&workerId=${encodeURIComponent(val)}`);
          if (resp.ok) {
            const data = await resp.json();
            if (data.success && data.worker && data.worker.worker_name) {
              if (foundName) foundName.textContent = data.worker.worker_name;
              if (foundCard) foundCard.style.display = 'flex';
              // if (submitBtn) submitBtn.disabled = isWorkerOnboarding ? (!onboardingPhoto || !/^\d{1,9}$/.test(val)) : false;
              if (submitBtn) submitBtn.disabled = !/^\d{1,9}$/.test(val);
              return;
            }
          }
        } catch (e) {}
        if (foundCard) foundCard.style.display = 'none';
        if (submitBtn) submitBtn.disabled = true;
      });
    }

    document.getElementById('workerSubmitRequestBtn')?.addEventListener('click', async () => {
      triggerHaptic('success');
      const val = document.getElementById('workerIdInput')?.value.trim();
      if (isWorkerOnboarding) {
        const submit = document.getElementById('workerSubmitRequestBtn');
        const status = document.getElementById('workerCameraStatus');
        const currentTgId = tg?.initDataUnsafe?.user?.id ? String(tg.initDataUnsafe.user.id) : paramTelegramId;
        // if (!onboardingPhoto || !currentTgId || !/^\d{1,9}$/.test(val || '')) return;
        if (!currentTgId || !/^\d{1,9}$/.test(val || '')) return;
        submit.disabled = true;
        if (status) status.textContent = 'Profil saqlanmoqda…';
        try {
          const response = await fetch('/api/worker/onboarding-bind', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-worker-auth-token': workerAuthToken || '' },
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            body: JSON.stringify({ companyId, telegramId: currentTgId, expiresAt, workerId: Number(val),
              username: tg?.initDataUnsafe?.user?.username || '', photo: onboardingPhoto || null })
          });
          const result = await response.json();
          if (!response.ok || !result.success) throw new Error(result.error?.code || 'SAQLASH_XATOSI');
          if (status) status.textContent = 'Profil muvaffaqiyatli ulandi. Botga qayting va hisobingizni oching.';
          try { tg?.HapticFeedback?.notificationOccurred('success'); } catch {}
          try { tg?.sendData?.(JSON.stringify({ action: 'onboarding_complete' })); } catch {}
          setTimeout(() => { try { tg?.close?.(); } catch {} }, 1000);
        } catch (error) {
          if (status) status.textContent = `Ulab bo‘lmadi: ${error.message}. Ma’lumotlarni tekshirib qayta urinib ko‘ring.`;
          updateOnboardingSubmit();
        }
        return;
      }
      if (tg && typeof tg.sendData === 'function') {
        try {
          if (!companyId) {
            const status = document.getElementById('workerCameraStatus');
            if (status) status.textContent = 'Kompaniya ma’lumoti topilmadi. Administratorga murojaat qiling.';
            return;
          }
          tg.sendData(JSON.stringify({ action: 'bind_request', workerId: val, companyId }));
          return;
        } catch (e) {}
      }
      alert('So‘rov yuborilmadi. Rasmiy Telegram bot orqali qayta kiring.');
    });

    // Auto-refresh: Automatically update worked amounts in real-time
    let workerAutoRefreshTimer = null;
    function stopWorkerAutoRefresh() {
      if (workerAutoRefreshTimer) {
        clearInterval(workerAutoRefreshTimer);
        workerAutoRefreshTimer = null;
      }
    }
    function startWorkerAutoRefresh() {
      if (workerAutoRefreshTimer) clearInterval(workerAutoRefreshTimer);
      workerAutoRefreshTimer = setInterval(() => {
        if (document.visibilityState !== 'hidden' && !state.isLoading && state.workerId && !state.authExpired) {
          loadWorkerData({ silent: true });
        }
      }, 10000);
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !state.isLoading && state.workerId && !state.authExpired) {
        loadWorkerData({ silent: true });
      }
    });

    window.addEventListener('focus', () => {
      if (!state.isLoading && state.workerId && !state.authExpired) {
        loadWorkerData({ silent: true });
      }
    });

    // Auto-boot
    loadWorkerData();
    startWorkerAutoRefresh();
