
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
      currentPeriod: null,
      opDetailsCache: {},
      activeOpDetailKey: null,
      selectedOpDetail: null,
      submittedTickets: [],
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

      document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
      const homeSection = document.getElementById('tabContentHome');
      const opsSection = document.getElementById('tabContentOps');
      const ticketsSection = document.getElementById('tabContentTickets');
      const aboutSection = document.getElementById('tabContentAbout');

      if (tabName === 'home') {
        const n = document.getElementById('botNavHome'); if (n) n.classList.add('active');
        if (homeSection) homeSection.style.display = 'block';
        if (opsSection) opsSection.style.display = 'none';
        if (ticketsSection) ticketsSection.style.display = 'none';
        if (aboutSection) aboutSection.style.display = 'none';
      } else if (tabName === 'ops') {
        const n = document.getElementById('botNavOps'); if (n) n.classList.add('active');
        if (homeSection) homeSection.style.display = 'none';
        if (opsSection) opsSection.style.display = 'block';
        if (ticketsSection) ticketsSection.style.display = 'none';
        if (aboutSection) aboutSection.style.display = 'none';
      } else if (tabName === 'tickets') {
        const n = document.getElementById('botNavTickets'); if (n) n.classList.add('active');
        if (homeSection) homeSection.style.display = 'block';
        if (opsSection) opsSection.style.display = 'none';
        if (ticketsSection) ticketsSection.style.display = 'block';
        if (aboutSection) aboutSection.style.display = 'none';
      } else if (tabName === 'about') {
        const n = document.getElementById('botNavAbout'); if (n) n.classList.add('active');
        if (homeSection) homeSection.style.display = 'none';
        if (opsSection) opsSection.style.display = 'none';
        if (ticketsSection) ticketsSection.style.display = 'none';
        if (aboutSection) aboutSection.style.display = 'block';
      }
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

        const profileResponse = await fetchWorkerApi('/api/worker/profile');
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

        // Fetch tickets in background
        await fetchWorkerTickets();

      } catch (err) {
        console.warn('Worker data request failed.');
        renderError("Ma'lumotlarni yuklashda xatolik yuz berdi. Internet aloqasini tekshiring.");
      } finally {
        state.isLoading = false;
        if (refreshBtn) refreshBtn.classList.remove('spinning');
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
    }

      // Fetch and render tickets that belong to this worker
      async function fetchWorkerTickets() {
        const ticketsListEl = document.getElementById('ticketsList');
        try {
          const res = await fetchWorkerApi('/api/worker/tickets?limit=50');
          const response = await res.json();
          if (!res.ok || !response?.success) throw new Error('WORKER_TICKETS_UNAVAILABLE');
          const myTickets = Array.isArray(response.tickets) ? response.tickets : [];
          if (!Array.isArray(response.tickets) || (response.workerId != null && Number(response.workerId) !== state.workerId)) {
            throw new Error('WORKER_TICKETS_INVALID');
          }
          state.submittedTickets = myTickets;
          renderWorkerTickets();

        } catch (e) {
          console.warn('Tickets error:', e);
          state.submittedTickets = [];
          document.getElementById('ticketsCountBadge').textContent = '—';
          document.getElementById('ticketFilterCount').textContent = 'Pattalar yuklanmagan';
          ticketsListEl.innerHTML = '<div class="empty-state">Pattalarni yuklashda xatolik yuz berdi.</div>';
        }
      }

      function renderWorkerTickets() {
        const ticketsListEl = document.getElementById('ticketsList');
        const query = state.ticketQuery.trim().toLocaleLowerCase();
        const matches = state.submittedTickets.filter((ticket) => !query || [ticket.model_name, ticket.model_id, ticket.patta_number,
          ticket.party_number, ticket.size, ticket.color, ticket.my_operations, ticket.submitted_at]
          .some((value) => String(value ?? '').toLocaleLowerCase().includes(query)));
        document.getElementById('ticketsCountBadge').textContent = matches.length;
        document.getElementById('ticketFilterCount').textContent = `${matches.length} / ${state.submittedTickets.length} ta patta`;
        if (!matches.length) {
          ticketsListEl.innerHTML = '<div class="empty-state">Qidiruv bo‘yicha patta topilmadi.</div>';
          return;
        }
        let html = '';
        for (const t of matches.slice(0, 50)) { // show latest 50 matching records
            html += `
              <div class="ticket-item">
                <div class="ticket-top">
                  <span class="ticket-badge-id">${escapeHtml(t.model_name || t.model_id || '—')} &bull; Patta #${escapeHtml(t.patta_number ?? '—')}</span>
                  <span class="ticket-time">⏱️ ${escapeHtml(t.submitted_at || '')}</span>
                </div>
                <div class="ticket-tags">
                  <span class="ticket-tag">Partiya: ${escapeHtml(t.party_number || '-')}</span>
                  <span class="ticket-tag">Razmer: ${escapeHtml(t.size || '-')}</span>
                  <span class="ticket-tag">Rang: ${escapeHtml(t.color || '-')}</span>
                  <span class="ticket-tag">Patta hajmi: ${formatNumber(t.qty)} dona</span>
                  <span class="ticket-tag" style="color: var(--success); font-weight: 700;">Bajargan ishim: ${formatNumber(t.my_qty)} dona</span>
                </div>
                <div class="ticket-my-op">
                  <span>Bajarilgan chok:</span>
                  <span style="font-weight: 700; color: var(--accent);">${escapeHtml(t.my_operations || '—')}</span>
                </div>
              </div>
            `;
          }
        ticketsListEl.innerHTML = html;
      }

      function renderError(msg) {
        state.worker = null;
        state.currentPeriod = null;
        state.opDetailsCache = {};
        state.activeOpDetailKey = null;
        state.selectedOpDetail = null;
        closeOperationDetails();
        state.submittedTickets = [];
        state.calculations = { modelsBreakdown: {} };
        for (const id of ['workerNameHeader', 'periodNameText', 'aboutWorkerId', 'aboutWorkerName', 'aboutCompanyId',
          'netPayAmount', 'grossPayAmount', 'avansAmount', 'jarimaAmount', 'foizAmount', 'okladAmount', 'grossTotalAmount',
          'magazinAmount', 'stajAmount', 'totalPiecesCount', 'operationsCount', 'modelsCountBadge', 'opsCountBadge',
          'opsPiecesTotal', 'opsNetPayTotal', 'ticketsCountBadge', 'ticketFilterCount']) {
          const element = document.getElementById(id);
          if (element) element.textContent = '—';
        }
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

    async function openOperationDetails(modelId, opName) {
      if (!modelId || !opName || !state.workerId) return;
      triggerHaptic('light');
      const modal = document.getElementById('opDetailModal');
      const titleEl = document.getElementById('opDetailTitle');
      const subtitleEl = document.getElementById('opDetailSubtitle');
      const summaryEl = document.getElementById('opDetailSummary');
      const filterWrapEl = document.getElementById('opDetailFilterWrap');
      const filterInput = document.getElementById('opDetailFilterInput');
      const bodyEl = document.getElementById('opDetailBody');

      const modelInfo = state.calculations.modelsBreakdown?.[modelId];
      const opInfo = modelInfo?.operations?.find((o) => o.name === opName) || null;
      const periodId = state.currentPeriod?.id || null;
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
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeOperationDetails();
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



    window.setOpsFilter = function(type) {
      document.querySelectorAll('.ops-filter-chip').forEach(c => c.classList.remove('active'));
      if (type === 'all') document.getElementById('chipHammasi')?.classList.add('active');
      else if (type === 'week') document.getElementById('chipHafta')?.classList.add('active');
    };

    window.toggleOpsModelDropdown = function() {
      // Model filter dropdown
    };

    const opsSearchInput = document.getElementById('opsSearchInput');
    if (opsSearchInput) {
      opsSearchInput.addEventListener('input', () => {
        const query = opsSearchInput.value.trim().toLowerCase();
        document.querySelectorAll('#opsFullList .op-item-row').forEach(row => {
          const text = row.textContent.toLowerCase();
          row.style.display = (!query || text.includes(query)) ? 'flex' : 'none';
        });
        document.querySelectorAll('#opsFullList .ops-card-block').forEach(block => {
          const hasVisible = Array.from(block.querySelectorAll('.op-item-row')).some(r => r.style.display !== 'none');
          block.style.display = hasVisible ? 'block' : 'none';
          const header = block.previousElementSibling;
          if (header && header.classList.contains('ops-date-header')) {
            header.style.display = hasVisible ? 'block' : 'none';
          }
        });
      });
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
