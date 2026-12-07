'use strict';

// Cutting scanner page for an Android TSD. The built-in scanner types the QR text
// into the focused field and presses Enter, so no camera or app install is needed.
(function () {
  var STORAGE = {
    scanner: 'novda.cutting.scannerToken',
    session: 'novda.cutting.cutterToken',
    model: 'novda.cutting.modelId'
  };

  var ERROR_TEXT = {
    NETWORK: 'Internet yo\'q yoki server javob bermadi.\nSAQLANMADI — qayta urinib ko\'ring.',
    PAIRING_CODE_INVALID: 'Ulash kodi eskirgan yoki ishlatilgan.\nKompyuterda yangi kod oling.',
    INVALID_PAIRING_CODE: 'Bu ulash kodi emas.',
    SCANNER_AUTH_REQUIRED: 'Skaner ulanmagan yoki o\'chirilgan.\nQayta ulang.',
    CUTTER_AUTH_REQUIRED: 'Qayta kiring.',
    CUTTER_LOGIN_REJECTED: 'PIN noto\'g\'ri.',
    CUTTER_LOGIN_THROTTLED: 'Ko\'p marta xato PIN kiritildi.\n15 daqiqadan keyin urinib ko\'ring.',
    INVALID_ROLL_CODE: 'Bu rulon kodi emas.',
    ROLL_NOT_FOUND: 'Bunday rulon topilmadi.',
    ROLL_MODEL_MISMATCH: 'BU MATO BOSHQA MODELNIKI!',
    ROLL_ALREADY_IN_CUTTING: 'Bu rulon allaqachon bichuvda.',
    ROLL_USED_UP: 'Bu rulon to\'liq ishlatilgan.',
    ROLL_VOIDED: 'Bu rulon bekor qilingan. Omborga murojaat qiling.',
    ROLL_NOT_IN_CUTTING: 'Bu rulon bichuvda emas.',
    LEFTOVER_EXCEEDS_TAKEN: 'Qoldiq olingan og\'irlikdan ko\'p bo\'lishi mumkin emas.',
    INVALID_LEFTOVER_KG: 'Og\'irlikni to\'g\'ri yozing (masalan 3.20).',
    MODEL_NOT_FOUND: 'Model topilmadi.',
    BUSINESS_MUTATIONS_DISABLED: 'Server vaqtincha yozishni to\'xtatgan.',
    OP_ID_CONFLICT: 'So\'rov takrorlandi. Rulonni qayta skanerlang.'
  };

  var STATUS_TEXT = { IN_STOCK: 'Omborda', IN_CUTTING: 'Bichuvda', USED_UP: 'Ishlatilgan', VOIDED: 'Bekor qilingan' };

  var state = {
    scannerToken: localStorage.getItem(STORAGE.scanner) || '',
    cutterToken: localStorage.getItem(STORAGE.session) || '',
    modelId: localStorage.getItem(STORAGE.model) || '',
    cutter: null,
    models: [],
    roll: null,
    loginCutter: null,
    pending: null, // { key, opId } — a retried action reuses its op id so it is applied once
    busy: false
  };

  var $ = function (id) { return document.getElementById(id); };
  var screens = ['pairScreen', 'loginScreen', 'modelScreen', 'mainScreen', 'rollScreen'];
  var current = '';

  function show(name) {
    current = name;
    screens.forEach(function (id) { $(id).hidden = id !== name; });
    focusDefault();
  }

  function focusDefault() {
    var target = { pairScreen: 'pairInput', loginScreen: state.loginCutter ? 'pinInput' : null,
      modelScreen: null, mainScreen: 'scanInput', rollScreen: state.roll && state.roll.status === 'IN_CUTTING' ? 'leftoverInput' : null }[current];
    if (target && $('flash').hidden) setTimeout(function () { $(target).focus(); }, 0);
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    var bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  function opIdFor(key) {
    if (!state.pending || state.pending.key !== key) state.pending = { key: key, opId: uuid() };
    return state.pending.opId;
  }

  function vibrate(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* not supported */ }
  }

  function flash(kind, title, text, retry) {
    $('flash').className = 'flash ' + kind;
    $('flashTitle').textContent = title;
    $('flashText').textContent = text || '';
    $('flashRetry').hidden = !retry;
    $('flashRetry').onclick = retry ? function () { closeFlash(); retry(); } : null;
    $('flash').hidden = false;
    vibrate(kind === 'ok' ? 80 : [250, 120, 250]);
    if (kind === 'ok') setTimeout(function () { if ($('flash').className.indexOf('ok') >= 0) closeFlash(); }, 1400);
  }

  function closeFlash() {
    $('flash').hidden = true;
    focusDefault();
  }

  function errorText(error) {
    return ERROR_TEXT[error.code] || ('Xatolik: ' + (error.code || 'nomaʼlum'));
  }

  function api(method, url, body) {
    var headers = { 'content-type': 'application/json' };
    if (state.scannerToken) headers['x-scanner-token'] = state.scannerToken;
    if (state.cutterToken) headers['x-cutter-token'] = state.cutterToken;
    return fetch(url, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' })
      .catch(function () { throw { code: 'NETWORK', retryable: true }; })
      .then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          if (!response.ok || !data.success) {
            var error = (data && data.error) || {};
            // A server-side failure did not save anything: it is retried like a lost connection.
            var code = response.status >= 500 && error.code !== 'BUSINESS_MUTATIONS_DISABLED'
              ? 'NETWORK' : (error.code || 'HTTP_' + response.status);
            throw { code: code, details: error.details, status: response.status, retryable: response.status >= 500 };
          }
          return data;
        });
      });
  }

  // Auth failures send the cutter back to the right screen; other errors are shown.
  function handleError(error, retry) {
    if (error.code === 'SCANNER_AUTH_REQUIRED') { forgetScanner(); flash('error', 'Skaner', errorText(error)); return; }
    if (error.code === 'CUTTER_AUTH_REQUIRED') { forgetSession(); startLogin(); flash('error', 'Kirish', errorText(error)); return; }
    flash('error', error.retryable ? 'SAQLANMADI' : 'Diqqat', errorText(error), error.retryable ? retry : null);
  }

  function guarded(task) {
    return function () {
      if (state.busy) return;
      state.busy = true;
      var done = function () { state.busy = false; };
      Promise.resolve().then(task).then(done, function (error) { done(); handleError(error, guarded(task)); });
    };
  }

  // ---------- Pairing ----------
  function forgetScanner() {
    state.scannerToken = '';
    localStorage.removeItem(STORAGE.scanner);
    forgetSession();
    show('pairScreen');
  }

  var pair = guarded(function () {
    var code = $('pairInput').value.trim();
    if (!code) return;
    return api('POST', '/api/cutting/pair', { code: code, label: $('pairLabel').value.trim() || 'TSD' }).then(function (data) {
      state.scannerToken = data.scannerToken;
      localStorage.setItem(STORAGE.scanner, data.scannerToken);
      $('pairInput').value = '';
      flash('ok', 'Ulandi', 'Skaner ishga tayyor.');
      startLogin();
    }, function (error) { $('pairInput').value = ''; throw error; });
  });

  // ---------- Login ----------
  function forgetSession() {
    state.cutterToken = '';
    state.cutter = null;
    localStorage.removeItem(STORAGE.session);
  }

  function startLogin() {
    state.loginCutter = null;
    $('pinBox').hidden = true;
    $('cutterList').hidden = false;
    show('loginScreen');
    api('GET', '/api/cutting/cutters').then(function (data) {
      var list = $('cutterList');
      list.textContent = '';
      if (!data.cutters.length) {
        var empty = document.createElement('p');
        empty.className = 'hint';
        empty.textContent = 'Bichuvchilar hali qo\'shilmagan. Kompyuterda Ombor → Bichuvchilar bo\'limida qo\'shing.';
        list.appendChild(empty);
      }
      data.cutters.forEach(function (cutter) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'choice';
        button.textContent = cutter.name;
        button.onclick = function () { choosePinCutter(cutter); };
        list.appendChild(button);
      });
    }, function (error) { handleError(error, startLogin); });
  }

  function choosePinCutter(cutter) {
    state.loginCutter = cutter;
    $('pinName').textContent = cutter.name;
    $('pinInput').value = '';
    $('cutterList').hidden = true;
    $('pinBox').hidden = false;
    focusDefault();
  }

  var login = guarded(function () {
    var pin = $('pinInput').value.trim();
    if (!state.loginCutter || !pin) return;
    state.cutterToken = '';
    return api('POST', '/api/cutting/login', { cutterId: state.loginCutter.cutterId, pin: pin }).then(function (data) {
      state.cutterToken = data.session.token;
      localStorage.setItem(STORAGE.session, data.session.token);
      state.cutter = data.session.cutter;
      $('pinInput').value = '';
      return enterMain();
    }, function (error) { $('pinInput').value = ''; throw error; });
  });

  var logout = guarded(function () {
    return api('POST', '/api/cutting/logout').catch(function () { /* session ends locally anyway */ }).then(function () {
      forgetSession();
      startLogin();
    });
  });

  // ---------- Models ----------
  function selectedModel() {
    for (var i = 0; i < state.models.length; i += 1) if (state.models[i].modelId === state.modelId) return state.models[i];
    return null;
  }

  function loadModels() {
    return api('GET', '/api/cutting/models').then(function (data) { state.models = data.models; });
  }

  function renderModelBar() {
    var model = selectedModel();
    $('modelBarName').textContent = model ? model.name : 'Tanlanmagan';
  }

  function openModels() {
    $('modelFilter').value = '';
    renderModels();
    show('modelScreen');
  }

  function renderModels() {
    var filter = $('modelFilter').value.trim().toLowerCase();
    var list = $('modelList');
    list.textContent = '';
    state.models.filter(function (model) { return !filter || model.name.toLowerCase().indexOf(filter) >= 0; }).forEach(function (model) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'choice';
      var name = document.createElement('span');
      name.textContent = model.name;
      var meta = document.createElement('span');
      meta.className = 'choice-meta';
      meta.textContent = model.rollsInStock ? model.rollsInStock + ' rulon · ' + model.kgInStock + ' kg' : 'omborda yo\'q';
      button.appendChild(name);
      button.appendChild(meta);
      button.onclick = function () {
        state.modelId = model.modelId;
        localStorage.setItem(STORAGE.model, model.modelId);
        renderModelBar();
        show('mainScreen');
      };
      list.appendChild(button);
    });
  }

  // ---------- Main ----------
  function enterMain() {
    return Promise.all([api('GET', '/api/cutting/me'), loadModels()]).then(function (results) {
      state.cutter = results[0].cutter;
      $('cutterName').textContent = state.cutter.name;
      renderMyRolls(results[0].rolls);
      renderModelBar();
      if (!selectedModel()) openModels(); else show('mainScreen');
    });
  }

  function refreshMain() {
    return api('GET', '/api/cutting/me').then(function (data) { renderMyRolls(data.rolls); show('mainScreen'); });
  }

  function renderMyRolls(rolls) {
    var list = $('myRolls');
    list.textContent = '';
    $('myRollsEmpty').hidden = rolls.length > 0;
    rolls.forEach(function (roll) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'roll-item';
      var code = document.createElement('b');
      code.textContent = roll.code;
      var info = document.createElement('span');
      info.textContent = roll.modelName + ' · ' + roll.color + ' · ' + roll.takenKg + ' kg';
      button.appendChild(code);
      button.appendChild(info);
      button.onclick = function () { openRoll(roll.code); };
      list.appendChild(button);
    });
  }

  function isPairingText(text) { return /^NVPAIR:/i.test(text); }

  function onScan(text) {
    var code = String(text || '').trim();
    if (!code) return;
    if (isPairingText(code)) { flash('error', 'Diqqat', 'Bu skaner allaqachon ulangan. Rulon QR kodini skanerlang.'); return; }
    var rollCode = normalizeRollCode(code);
    if (!rollCode) { flash('error', 'Diqqat', ERROR_TEXT.INVALID_ROLL_CODE); return; }
    openRoll(rollCode);
  }

  // Same rule as the server: "r 7", "R7" and "R-000007" are one roll.
  function normalizeRollCode(text) {
    var match = String(text).toUpperCase().replace(/\s+/g, '').match(/^R-?(\d{1,12})$/);
    if (!match || Number(match[1]) <= 0) return '';
    var digits = String(Number(match[1]));
    while (digits.length < 6) digits = '0' + digits;
    return 'R-' + digits;
  }

  var openRoll = function (code) {
    guarded(function () {
      return api('GET', '/api/cutting/rolls/' + encodeURIComponent(code)).then(function (data) { showRoll(data.roll); });
    })();
  };

  // ---------- Roll card ----------
  function showRoll(roll) {
    state.roll = roll;
    state.pending = null;
    var model = selectedModel();
    $('rollCode').textContent = roll.code;
    $('rollModel').textContent = roll.modelName;
    $('rollColor').textContent = roll.color;
    $('rollFabric').textContent = roll.fabricTypeName;
    $('rollKg').textContent = (roll.status === 'IN_CUTTING' ? roll.takenKg : roll.currentKg) + ' kg';
    var status = STATUS_TEXT[roll.status] || roll.status;
    if (roll.status === 'IN_CUTTING' && roll.takenBy) status += ' (' + roll.takenBy.name + ')';
    $('rollStatus').textContent = status;

    var mismatch = roll.status === 'IN_STOCK' && model && model.modelId !== roll.modelId;
    $('rollMismatch').hidden = !mismatch;
    if (mismatch) {
      $('rollMismatch').textContent = 'BU MATO BOSHQA MODELNIKI! Rulon: ' + roll.modelName + '. Siz bichayotgan model: ' + model.name + '.';
      vibrate([250, 120, 250]);
    }
    $('takeBox').hidden = roll.status !== 'IN_STOCK';
    $('takeButton').disabled = Boolean(mismatch) || !model;
    $('returnBox').hidden = roll.status !== 'IN_CUTTING';
    $('leftoverInput').value = '';
    show('rollScreen');
  }

  function modelMismatchText(details) {
    if (!details || !details.rollModel) return ERROR_TEXT.ROLL_MODEL_MISMATCH;
    return 'Rulon: ' + details.rollModel.name + '\nSiz bichayotgan model: ' + details.selectedModel.name;
  }

  var take = guarded(function () {
    var roll = state.roll;
    var model = selectedModel();
    if (!roll || !model) return;
    return api('POST', '/api/cutting/rolls/' + encodeURIComponent(roll.code) + '/take',
      { opId: opIdFor('take:' + roll.code), modelId: model.modelId }).then(function (data) {
      state.pending = null;
      flash('ok', 'Olindi', data.roll.code + ' · ' + data.roll.takenKg + ' kg');
      return refreshMain();
    }, function (error) {
      if (error.code === 'ROLL_MODEL_MISMATCH') { state.pending = null; flash('error', ERROR_TEXT.ROLL_MODEL_MISMATCH, modelMismatchText(error.details)); return; }
      if (error.code === 'ROLL_ALREADY_IN_CUTTING' && error.details && error.details.takenBy) {
        state.pending = null; flash('error', 'Diqqat', 'Bu rulon allaqachon bichuvda: ' + error.details.takenBy); return;
      }
      throw error;
    });
  });

  function parseLeftover() {
    var text = $('leftoverInput').value.trim().replace(',', '.');
    if (!/^\d{1,4}(\.\d{1,3})?$/.test(text) || Number(text) <= 0) return null;
    return text;
  }

  var giveBack = guarded(function () {
    var roll = state.roll;
    if (!roll) return;
    var leftover = parseLeftover();
    if (!leftover) { flash('error', 'Diqqat', ERROR_TEXT.INVALID_LEFTOVER_KG); return; }
    if (Number(leftover) > Number(roll.takenKg)) {
      flash('error', 'Diqqat', ERROR_TEXT.LEFTOVER_EXCEEDS_TAKEN + '\nOlingan: ' + roll.takenKg + ' kg'); return;
    }
    return api('POST', '/api/cutting/rolls/' + encodeURIComponent(roll.code) + '/return',
      { opId: opIdFor('return:' + roll.code + ':' + leftover), leftoverKg: leftover }).then(function (data) {
      state.pending = null;
      flash('ok', 'Saqlandi', 'Qoldiq: ' + data.roll.currentKg + ' kg\nSarflandi: ' + data.consumedKg + ' kg');
      return refreshMain();
    });
  });

  var finish = guarded(function () {
    var roll = state.roll;
    if (!roll) return;
    if (!window.confirm(roll.code + ' to\'liq ishlatildimi? Qoldiq yo\'qmi?')) return;
    return api('POST', '/api/cutting/rolls/' + encodeURIComponent(roll.code) + '/finish',
      { opId: opIdFor('finish:' + roll.code) }).then(function (data) {
      state.pending = null;
      flash('ok', 'Saqlandi', 'Rulon tugadi. Sarflandi: ' + data.consumedKg + ' kg');
      return refreshMain();
    });
  });

  // ---------- Wiring ----------
  function onEnter(input, action) {
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); action(); }
    });
  }

  onEnter($('pairInput'), pair);
  $('pairButton').onclick = pair;
  onEnter($('pinInput'), login);
  $('loginButton').onclick = login;
  $('pinBack').onclick = function () { state.loginCutter = null; $('pinBox').hidden = true; $('cutterList').hidden = false; };
  $('logoutButton').onclick = logout;
  $('modelBar').onclick = openModels;
  $('modelFilter').addEventListener('input', renderModels);
  $('modelBack').onclick = function () { if (selectedModel()) show('mainScreen'); };
  onEnter($('scanInput'), function () { var text = $('scanInput').value; $('scanInput').value = ''; onScan(text); });
  $('takeButton').onclick = take;
  $('returnButton').onclick = giveBack;
  $('finishButton').onclick = finish;
  $('rollBack').onclick = function () { state.roll = null; guarded(refreshMain)(); };
  $('flashClose').onclick = closeFlash;

  // On the roll card a new scan lands in the kg field: a roll code there opens that roll instead.
  onEnter($('leftoverInput'), function () {
    var text = $('leftoverInput').value.trim();
    if (/^r[-\s]?\d+$/i.test(text)) { $('leftoverInput').value = ''; onScan(text); return; }
    giveBack();
  });

  // Keep the scan field focused on the main screen so the scanner always has a target.
  document.addEventListener('click', function () {
    if (current === 'mainScreen' && $('flash').hidden && document.activeElement === document.body) $('scanInput').focus();
  });

  // ---------- Start ----------
  if (!state.scannerToken) show('pairScreen');
  else if (!state.cutterToken) startLogin();
  else guarded(enterMain)();

  window.__novdaCutting = { state: state, onScan: onScan };
})();
