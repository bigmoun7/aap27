(() => {
  'use strict';

  const cfg = window.AAP27_CONFIG;
  const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const LOGIN_ROLE_COPY = {
    penyelia: {
      label: 'Email ADM',
      hint: 'Gunakan email akun ADM yang diberikan.',
      placeholder: 'nama@contoh.com',
      type: 'text',
      inputmode: 'email',
      autocomplete: 'username'
    },
    pembimbing: {
      label: 'InstructorID',
      hint: 'Masukkan InstructorID pembimbing, contoh: 62I00707.',
      placeholder: 'cth. 62I00707',
      type: 'text',
      inputmode: 'text',
      autocomplete: 'username'
    }
  };

  const $ = (id) => document.getElementById(id);

  class ApiError extends Error {
    constructor(message, status, payload) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.payload = payload || null;
    }
  }

  const state = {
    loginRole: 'penyelia',
    session: null,
    profile: null,
    regionsById: new Map(),
    config: null,
    metrics: [],
    classes: [],
    selectedClassId: null,
    kpi: {},
    draft: {},
    activeMonth: 1,
    activeTab: 'calendar',
    saving: false,
    viewerTemplate: null,
    viewerTemplatePromise: null,
    viewerRenderSeq: 0,
    toastTimer: null,
    loadingClass: false
  };

  // -----------------------------------------------------------------------
  // Small DOM helpers
  // -----------------------------------------------------------------------

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value);
      }
    }
    if (children !== undefined && children !== null) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (child === null || child === undefined) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
      }
    }
    return node;
  }

  function showToast(message, { error = false, duration = 3200 } = {}) {
    const toast = $('toast');
    toast.textContent = message;
    toast.classList.toggle('is-error', error);
    toast.hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => { toast.hidden = true; }, duration);
  }

  function setLoginError(message) {
    const node = $('loginError');
    node.textContent = message || '';
    node.hidden = !message;
  }

  function numToInput(value) {
    if (value === null || value === undefined) return '';
    return String(value);
  }

  function parseInput(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return { ok: true, value: null };
    const normalized = trimmed.replace(',', '.');
    if (!/^-?\d+(\.\d+)?$/.test(normalized)) return { ok: false, value: null };
    const number = Number(normalized);
    if (!Number.isFinite(number)) return { ok: false, value: null };
    return { ok: true, value: number };
  }

  function parseStoredNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(String(value).replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }

  function kpiKey(month, indicator) {
    return `${month}|${indicator}`;
  }

  // -----------------------------------------------------------------------
  // Auth + REST (Supabase publishable key, sessionStorage only)
  // -----------------------------------------------------------------------

  function readStoredSession() {
    try {
      const raw = window.sessionStorage.getItem(cfg.SESSION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.access_token || !parsed.refresh_token || !parsed.user?.id) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function saveSession(payload) {
    const expiresAt = payload.expires_at
      ? Number(payload.expires_at) * 1000
      : Date.now() + (Number(payload.expires_in) || 3600) * 1000;
    const session = {
      access_token: payload.access_token,
      refresh_token: payload.refresh_token,
      expires_at: expiresAt,
      user: { id: payload.user?.id, email: payload.user?.email || '' }
    };
    state.session = session;
    window.sessionStorage.setItem(cfg.SESSION_STORAGE_KEY, JSON.stringify(session));
    return session;
  }

  function clearSession() {
    state.session = null;
    window.sessionStorage.removeItem(cfg.SESSION_STORAGE_KEY);
  }

  async function authTokenRequest(params) {
    const response = await fetch(`${cfg.SUPABASE_URL}/auth/v1/token?grant_type=${params.grantType}`, {
      method: 'POST',
      headers: {
        apikey: cfg.SUPABASE_PUBLISHABLE_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(params.body)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(payload.error_description || payload.msg || payload.error || 'Autentikasi gagal.', response.status, payload);
    }
    return payload;
  }

  async function signInWithPassword(email, password) {
    try {
      const payload = await authTokenRequest({ grantType: 'password', body: { email, password } });
      return saveSession(payload);
    } catch (error) {
      if (error instanceof ApiError) {
        const code = error.payload?.error_code || error.payload?.error || '';
        if (code === 'invalid_credentials' || code === 'invalid_grant' || error.status === 400) {
          throw new Error('Email/ID atau password salah.');
        }
        if (error.status === 429) throw new Error('Terlalu banyak percobaan login. Coba lagi sebentar lagi.');
        if (/email not confirmed/i.test(error.message)) throw new Error('Email belum dikonfirmasi.');
      }
      throw new Error('Login gagal. Coba lagi.');
    }
  }

  async function refreshSession() {
    if (!state.session?.refresh_token) throw new Error('Sesi tidak tersedia.');
    const payload = await authTokenRequest({
      grantType: 'refresh_token',
      body: { refresh_token: state.session.refresh_token }
    });
    return saveSession(payload);
  }

  async function ensureFreshSession() {
    if (!state.session) throw new Error('Belum login.');
    if (Date.now() > state.session.expires_at - 30000) {
      await refreshSession();
    }
    return state.session;
  }

  async function apiFetch(path, { method = 'GET', body, prefer, retry = true } = {}) {
    await ensureFreshSession();
    const headers = {
      apikey: cfg.SUPABASE_PUBLISHABLE_KEY,
      Authorization: `Bearer ${state.session.access_token}`,
      Accept: 'application/json'
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (prefer) headers.Prefer = prefer;

    const response = await fetch(`${cfg.SUPABASE_URL}/rest/v1${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    if (response.status === 401 && retry) {
      await refreshSession();
      return apiFetch(path, { method, body, prefer, retry: false });
    }

    const text = await response.text();
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = text; }
    }
    if (!response.ok) {
      const message = payload?.message || payload?.hint || payload?.details || `Permintaan gagal (${response.status}).`;
      throw new ApiError(message, response.status, payload);
    }
    return payload;
  }

  // -----------------------------------------------------------------------
  // Login view
  // -----------------------------------------------------------------------

  function setLoginRole(role) {
    state.loginRole = role === 'pembimbing' ? 'pembimbing' : 'penyelia';
    document.querySelectorAll('[data-login-role]').forEach((button) => {
      const active = button.dataset.loginRole === state.loginRole;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const copy = LOGIN_ROLE_COPY[state.loginRole];
    const identifier = $('loginIdentifier');
    $('identifierLabel').textContent = copy.label;
    $('identifierHint').textContent = copy.hint;
    identifier.placeholder = copy.placeholder;
    identifier.type = copy.type;
    identifier.inputMode = copy.inputmode;
    identifier.autocomplete = copy.autocomplete;
    identifier.value = '';
    $('loginPassword').value = '';
    setLoginError('');
    window.setTimeout(() => identifier.focus(), 0);
  }

  function showLoginView({ error = '' } = {}) {
    $('bootScreen').hidden = true;
    $('appView').hidden = true;
    $('loginView').hidden = false;
    setLoginError(error);
    window.setTimeout(() => $('loginIdentifier').focus(), 0);
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    const identifierInput = $('loginIdentifier');
    const passwordInput = $('loginPassword');
    const submit = $('loginSubmit');
    const identifier = identifierInput.value.trim();
    const password = passwordInput.value;

    if (!identifier) {
      setLoginError(state.loginRole === 'pembimbing' ? 'InstructorID wajib diisi.' : 'Email wajib diisi.');
      identifierInput.focus();
      return;
    }
    if (!password) {
      setLoginError('Password wajib diisi.');
      passwordInput.focus();
      return;
    }

    let email;
    if (state.loginRole === 'pembimbing') {
      email = identifier.includes('@')
        ? identifier.toLowerCase()
        : `${identifier.toLowerCase()}@${cfg.PEMBIMBING_EMAIL_DOMAIN}`;
    } else {
      email = identifier.toLowerCase();
    }

    setLoginError('');
    submit.disabled = true;
    submit.textContent = 'Memproses…';
    try {
      await signInWithPassword(email, password);
      passwordInput.value = '';
      await enterApp();
    } catch (error) {
      clearSession();
      resetAppState();
      showLoginView({ error: error?.message || 'Login gagal. Coba lagi.' });
    } finally {
      submit.disabled = false;
      submit.textContent = 'Masuk';
    }
  }

  async function handleLogout() {
    if (hasAnyDirtyChanges()) {
      const ok = window.confirm('Masih ada perubahan KPI yang belum disimpan. Keluar tetap?');
      if (!ok) return;
    }
    const token = state.session?.access_token;
    if (token) {
      fetch(`${cfg.SUPABASE_URL}/auth/v1/logout`, {
        method: 'POST',
        headers: { apikey: cfg.SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${token}` }
      }).catch(() => {});
    }
    clearSession();
    resetAppState();
    $('appView').hidden = true;
    $('loginView').hidden = false;
    $('loginPassword').value = '';
    setLoginError('');
    window.setTimeout(() => $('loginIdentifier').focus(), 0);
  }

  function resetAppState() {
    state.profile = null;
    state.regionsById = new Map();
    state.config = null;
    state.metrics = [];
    state.classes = [];
    state.selectedClassId = null;
    state.kpi = {};
    state.draft = {};
    state.activeMonth = 1;
    state.activeTab = 'calendar';
    state.saving = false;
    state.loadingClass = false;
    $('kpiTableBody').replaceChildren();
    $('monthPills').replaceChildren();
    $('classSelect').replaceChildren();
    const frame = $('viewerFrame');
    frame.removeAttribute('srcdoc');
    frame.src = 'about:blank';
  }

  // -----------------------------------------------------------------------
  // App bootstrap + data loading
  // -----------------------------------------------------------------------

  function showAuthError(message) {
    clearSession();
    resetAppState();
    showLoginView({ error: message });
  }

  async function enterApp() {
    $('loginView').hidden = true;
    $('appView').hidden = false;
    $('bootScreen').hidden = true;

    const userId = state.session.user.id;
    const profileRows = await apiFetch(`/profiles?id=eq.${encodeURIComponent(userId)}&select=id,role,name,email,instructor_id,region_id,active`);
    const profile = Array.isArray(profileRows) ? profileRows[0] : null;
    if (!profile || !profile.active) {
      throw new Error('Akun ini belum memiliki profil aktif. Hubungi admin.');
    }
    if (!['admin', 'penyelia', 'pembimbing'].includes(profile.role)) {
      throw new Error('Role akun tidak dikenali.');
    }
    state.profile = profile;

    const [regionRows, configRows, classRows] = await Promise.all([
      apiFetch('/regions?select=id,name&order=name.asc'),
      apiFetch('/app_config?id=eq.1&select=year,data_version,kpi_metrics,activities,holidays,national_events'),
      apiFetch('/classes?select=center_id,region_id,name,instructor_id,instructor_name,schedule&order=name.asc')
    ]);

    state.regionsById = new Map((regionRows || []).map((r) => [r.id, r.name]));
    state.config = Array.isArray(configRows) ? configRows[0] : null;
    if (!state.config) throw new Error('Konfigurasi kalender belum tersedia di server.');
    state.metrics = Array.isArray(state.config.kpi_metrics) ? state.config.kpi_metrics : [];
    if (!state.metrics.length) throw new Error('Daftar indikator KPI belum tersedia.');
    state.classes = Array.isArray(classRows) ? classRows : [];
    if (!state.classes.length) throw new Error('Belum ada kelas yang dapat diakses akun ini.');

    renderShell();
    populateClassSelect();
    await ensureViewerTemplate();
    await selectClass(state.classes[0].center_id, { initial: true });
  }

  function renderShell() {
    const { profile } = state;
    const regionName = state.regionsById.get(profile.region_id) || 'Semua wilayah';
    const canEdit = profile.role === 'admin' || profile.role === 'penyelia';
    const roleLabel = profile.role === 'admin' ? 'Admin' : profile.role === 'penyelia' ? 'ADM Wilayah' : 'Pembimbing';

    $('userName').textContent = profile.name;
    $('userRoleLine').textContent = profile.role === 'pembimbing' ? `${regionName} · ${profile.instructor_id || '—'}` : regionName;
    $('roleBadge').textContent = roleLabel;
    $('roleBadge').classList.toggle('is-pembimbing', profile.role === 'pembimbing');

    $('editorTabButton').hidden = !canEdit;
    $('readOnlyTag').hidden = canEdit;
    $('editorTabButton').textContent = 'KPI Kelas';
    $('calendarTabButton').textContent = 'Kalender';

    if (!canEdit) {
      state.activeTab = 'calendar';
    } else {
      state.activeTab = 'editor';
    }
    applyActiveTab();
  }

  function populateClassSelect() {
    const select = $('classSelect');
    select.replaceChildren();
    for (const cls of state.classes) {
      select.append(el('option', { value: cls.center_id, text: `${cls.name} — ${cls.center_id}` }));
    }
    select.value = state.selectedClassId || state.classes[0].center_id;
    $('classPickerWrap').hidden = false;
  }

  function currentClass() {
    return state.classes.find((c) => c.center_id === state.selectedClassId) || null;
  }

  function hasAnyDirtyChanges() {
    return getDirtyKeysForMonth(state.activeMonth, { allMonths: true }).length > 0;
  }

  function isRowDirty(month, indicator) {
    const key = kpiKey(month, indicator);
    const draft = state.draft[key];
    const stored = state.kpi[key];
    if (!draft || !stored) return false;
    return draft.target !== numToInput(stored.target) || draft.actual !== numToInput(stored.actual);
  }

  function getDirtyKeysForMonth(month, { allMonths = false } = {}) {
    const keys = [];
    for (const indicator of state.metrics) {
      if (!allMonths) {
        const key = kpiKey(month, indicator);
        if (isRowDirty(month, indicator)) keys.push(key);
        continue;
      }
      for (let m = 1; m <= 12; m++) {
        if (isRowDirty(m, indicator)) keys.push(kpiKey(m, indicator));
      }
    }
    return keys;
  }

  function buildEmptyKpiMap() {
    const map = {};
    for (let month = 1; month <= 12; month++) {
      for (const indicator of state.metrics) {
        map[kpiKey(month, indicator)] = { target: null, actual: null, updatedAt: null, updatedBy: null };
      }
    }
    return map;
  }

  async function selectClass(centerId, { initial = false } = {}) {
    if (state.loadingClass) return;
    const cls = state.classes.find((c) => c.center_id === centerId);
    if (!cls) {
      showToast('Kelas tidak ditemukan.', { error: true });
      return;
    }
    state.loadingClass = true;
    $('classSelect').disabled = true;
    try {
      const rows = await apiFetch(
        `/class_kpi?center_id=eq.${encodeURIComponent(centerId)}&select=month,indicator,target,actual,updated_at,updated_by&order=month.asc,indicator.asc`
      );
      state.selectedClassId = centerId;
      $('classSelect').value = centerId;
      state.kpi = buildEmptyKpiMap();
      for (const row of rows || []) {
        const key = kpiKey(Number(row.month), row.indicator);
        if (!(key in state.kpi)) continue;
        state.kpi[key] = {
          target: row.target === null || row.target === undefined ? null : Number(row.target),
          actual: row.actual === null || row.actual === undefined ? null : Number(row.actual),
          updatedAt: row.updated_at || null,
          updatedBy: row.updated_by || null
        };
      }
      state.draft = {};
      for (const [key, value] of Object.entries(state.kpi)) {
        state.draft[key] = { target: numToInput(value.target), actual: numToInput(value.actual) };
      }
      state.activeMonth = 1;
      renderClassSummary();
      renderMonthPills();
      renderEditorMonth();
      updateViewerForCurrentClass();
      applyActiveTab();
      if (!initial && state.activeTab === 'calendar') renderViewerFrame();
    } finally {
      state.loadingClass = false;
      $('classSelect').disabled = false;
    }
  }

  async function handleClassChange(event) {
    const nextId = event.target.value;
    if (nextId === state.selectedClassId) return;
    if (hasAnyDirtyChanges()) {
      const ok = window.confirm('Perubahan KPI yang belum disimpan akan hilang jika ganti kelas. Lanjut?');
      if (!ok) {
        event.target.value = state.selectedClassId;
        return;
      }
    }
    event.target.value = state.selectedClassId;
    try {
      await selectClass(nextId);
    } catch (error) {
      showToast(`Gagal memuat kelas: ${error.message}`, { error: true });
      event.target.value = state.selectedClassId;
    }
  }

  // -----------------------------------------------------------------------
  // KPI editor
  // -----------------------------------------------------------------------

  function renderClassSummary() {
    const cls = currentClass();
    if (!cls) return;
    const region = state.regionsById.get(cls.region_id) || '—';
    const instructor = cls.instructor_name || 'Belum ada pembimbing';
    $('editorClassLabel').textContent = cls.name;
    $('editorClassMeta').textContent = `${region} · ${cls.instructor_name ? `Pembimbing: ${instructor}` : instructor} · ID Kelas: ${cls.center_id}`;
  }

  function renderMonthPills() {
    const wrap = $('monthPills');
    wrap.replaceChildren();
    for (let month = 1; month <= 12; month++) {
      wrap.append(el('button', {
        type: 'button',
        class: `month-pill${month === state.activeMonth ? ' is-active' : ''}`,
        role: 'tab',
        'aria-selected': month === state.activeMonth ? 'true' : 'false',
        dataset: { month: String(month) },
        text: MONTHS_SHORT[month - 1],
        onclick: () => setActiveMonth(month)
      }));
    }
  }

  function setActiveMonth(month) {
    state.activeMonth = Math.min(12, Math.max(1, Number(month) || 1));
    renderMonthPills();
    renderEditorMonth();
    $('activeMonthLabel').textContent = MONTHS[state.activeMonth - 1];
  }

  function updateMonthNavLabels() {
    $('activeMonthLabel').textContent = MONTHS[state.activeMonth - 1];
    $('kpiMonthLabel').textContent = MONTHS[state.activeMonth - 1];
  }

  function computeStatus(targetRaw, actualRaw) {
    const target = parseInput(targetRaw);
    const actual = parseInput(actualRaw);
    if (!target.ok || !actual.ok) return { label: 'Tidak valid', cls: 'is-bad' };
    if (target.value === null || actual.value === null || target.value <= 0) {
      return { label: 'Belum diisi', cls: '' };
    }
    const pct = actual.value / target.value;
    if (pct >= 1) return { label: 'Tercapai', cls: 'is-good' };
    if (pct >= 0.7) return { label: 'Mendekati', cls: 'is-near' };
    return { label: 'Belum tercapai', cls: 'is-bad' };
  }

  function updateRowState(month, indicator) {
    const key = kpiKey(month, indicator);
    const draft = state.draft[key] || { target: '', actual: '' };
    const row = [...$('kpiTableBody').querySelectorAll('tr')].find((tr) => tr.dataset.key === key);
    if (!row) return;
    const targetInput = row.querySelector('[data-field="target"]');
    const actualInput = row.querySelector('[data-field="actual"]');
    const statusNode = row.querySelector('.kpi-status');
    const targetParsed = parseInput(draft.target);
    const actualParsed = parseInput(draft.actual);
    const dirty = isRowDirty(month, indicator);
    targetInput.classList.toggle('is-dirty', dirty && targetParsed.ok);
    actualInput.classList.toggle('is-dirty', dirty && actualParsed.ok);
    targetInput.classList.toggle('is-invalid', !targetParsed.ok);
    actualInput.classList.toggle('is-invalid', !actualParsed.ok);
    const status = computeStatus(draft.target, draft.actual);
    statusNode.textContent = status.label;
    statusNode.className = `kpi-status ${status.cls}`.trim();
  }

  function refreshEditorActions() {
    const dirtyKeys = getDirtyKeysForMonth(state.activeMonth);
    let invalid = 0;
    for (const key of dirtyKeys) {
      const draft = state.draft[key];
      if (!parseInput(draft?.target).ok || !parseInput(draft?.actual).ok) invalid++;
    }
    const saveButton = $('saveKpiButton');
    const resetButton = $('resetKpiButton');
    const stateText = $('kpiSaveState');
    saveButton.disabled = state.saving || dirtyKeys.length === 0 || invalid > 0;
    resetButton.disabled = state.saving || dirtyKeys.length === 0;
    saveButton.textContent = state.saving ? 'Menyimpan…' : 'Simpan KPI';
    if (state.saving) stateText.textContent = 'Menyimpan perubahan…';
    else if (invalid > 0) stateText.textContent = 'Ada nilai yang belum valid. Periksa input yang ditandai.';
    else if (dirtyKeys.length > 0) stateText.textContent = `${dirtyKeys.length} perubahan belum disimpan.`;
    else stateText.textContent = 'Belum ada perubahan.';
  }

  function renderEditorMonth() {
    const month = state.activeMonth;
    const tbody = $('kpiTableBody');
    tbody.replaceChildren();
    updateMonthNavLabels();

    for (const indicator of state.metrics) {
      const key = kpiKey(month, indicator);
      const draft = state.draft[key] || { target: '', actual: '' };
      const targetInput = el('input', {
        class: 'kpi-input',
        type: 'text',
        inputmode: 'decimal',
        autocomplete: 'off',
        spellcheck: 'false',
        placeholder: '—',
        value: draft.target,
        'aria-label': `Target ${indicator} ${MONTHS[month - 1]} 2027`,
        dataset: { field: 'target', indicator }
      });
      const actualInput = el('input', {
        class: 'kpi-input',
        type: 'text',
        inputmode: 'decimal',
        autocomplete: 'off',
        spellcheck: 'false',
        placeholder: '—',
        value: draft.actual,
        'aria-label': `Aktual ${indicator} ${MONTHS[month - 1]} 2027`,
        dataset: { field: 'actual', indicator }
      });
      const statusNode = el('span', { class: 'kpi-status', text: 'Belum diisi' });
      tbody.append(el('tr', { dataset: { key, indicator } }, [
        el('td', { class: 'kpi-indicator', text: indicator }),
        el('td', null, targetInput),
        el('td', null, actualInput),
        el('td', null, statusNode)
      ]));
    }

    tbody.oninput = (event) => {
      const input = event.target.closest('.kpi-input');
      if (!input) return;
      const key = input.dataset.indicator ? kpiKey(month, input.dataset.indicator) : null;
      if (!key) return;
      if (!state.draft[key]) state.draft[key] = { target: '', actual: '' };
      state.draft[key][input.dataset.field] = input.value;
      updateRowState(month, input.dataset.indicator);
      refreshEditorActions();
    };

    for (const indicator of state.metrics) updateRowState(month, indicator);
    refreshEditorActions();
  }

  function resetActiveMonthDraft() {
    const month = state.activeMonth;
    for (const indicator of state.metrics) {
      const key = kpiKey(month, indicator);
      const stored = state.kpi[key];
      state.draft[key] = { target: numToInput(stored?.target), actual: numToInput(stored?.actual) };
    }
    renderEditorMonth();
  }

  async function saveActiveMonth() {
    if (state.saving) return;
    const month = state.activeMonth;
    const dirty = getDirtyKeysForMonth(month);
    if (!dirty.length) return;

    const payloads = [];
    for (const indicator of state.metrics) {
      if (!isRowDirty(month, indicator)) continue;
      const key = kpiKey(month, indicator);
      const target = parseInput(state.draft[key]?.target);
      const actual = parseInput(state.draft[key]?.actual);
      if (!target.ok || !actual.ok) {
        showToast('Ada nilai yang belum valid. Perbaiki dulu sebelum menyimpan.', { error: true });
        return;
      }
      payloads.push({ indicator, target: target.value, actual: actual.value });
    }

    state.saving = true;
    refreshEditorActions();
    $('kpiTableBody').querySelectorAll('input').forEach((input) => { input.disabled = true; });
    try {
      const savedRows = [];
      for (const item of payloads) {
        const rows = await apiFetch(
          `/class_kpi?center_id=eq.${encodeURIComponent(state.selectedClassId)}&month=eq.${month}&indicator=eq.${encodeURIComponent(item.indicator)}`,
          {
            method: 'PATCH',
            body: { target: item.target, actual: item.actual },
            prefer: 'return=representation'
          }
        );
        if (!Array.isArray(rows) || rows.length !== 1) {
          throw new ApiError('KPI tidak ditemukan atau bukan wilayah akun ini.', 403, rows);
        }
        savedRows.push(rows[0]);
      }
      for (const row of savedRows) {
        const key = kpiKey(month, row.indicator);
        state.kpi[key] = {
          target: row.target === null || row.target === undefined ? null : Number(row.target),
          actual: row.actual === null || row.actual === undefined ? null : Number(row.actual),
          updatedAt: row.updated_at || null,
          updatedBy: row.updated_by || null
        };
        state.draft[key] = { target: numToInput(row.target), actual: numToInput(row.actual) };
      }
      renderEditorMonth();
      showToast(`KPI ${MONTHS[month - 1]} tersimpan.`);
    } catch (error) {
      const message = error instanceof ApiError && error.status === 403
        ? 'Akses ditolak: hanya target/aktual kelas di wilayah Anda yang dapat diubah.'
        : `Gagal menyimpan KPI: ${error.message}`;
      showToast(message, { error: true, duration: 5000 });
      renderEditorMonth();
    } finally {
      state.saving = false;
      $('kpiTableBody').querySelectorAll('input').forEach((input) => { input.disabled = false; });
      refreshEditorActions();
    }
  }

  // -----------------------------------------------------------------------
  // Tabs + calendar viewer
  // -----------------------------------------------------------------------

  function applyActiveTab() {
    const canEdit = state.profile && (state.profile.role === 'admin' || state.profile.role === 'penyelia');
    if (!canEdit) state.activeTab = 'calendar';
    const editorActive = state.activeTab === 'editor';
    $('editorPanel').hidden = !editorActive;
    $('calendarPanel').hidden = editorActive;
    $('editorTabButton').classList.toggle('is-active', editorActive);
    $('calendarTabButton').classList.toggle('is-active', !editorActive);
    $('editorTabButton').setAttribute('aria-selected', editorActive ? 'true' : 'false');
    $('calendarTabButton').setAttribute('aria-selected', editorActive ? 'false' : 'true');
    if (!editorActive) renderViewerFrame();
  }

  function switchTab(tab) {
    if (tab === 'editor' && !(state.profile && ['admin', 'penyelia'].includes(state.profile.role))) return;
    if (tab === state.activeTab) {
      if (tab === 'calendar') renderViewerFrame();
      return;
    }
    state.activeTab = tab;
    applyActiveTab();
  }

  function buildViewerData() {
    const cls = currentClass();
    if (!cls) return null;
    const kpi = {};
    let latest = null;
    let latestBy = null;
    for (let month = 1; month <= 12; month++) {
      const monthKey = String(month);
      kpi[monthKey] = {};
      for (const indicator of state.metrics) {
        const stored = state.kpi[kpiKey(month, indicator)] || { target: null, actual: null };
        kpi[monthKey][indicator] = {
          target: stored.target === null || stored.target === undefined ? '' : String(stored.target),
          actual: stored.actual === null || stored.actual === undefined ? '' : String(stored.actual)
        };
        if (stored.updatedBy && stored.updatedAt && (stored.target !== null || stored.actual !== null)) {
          const stamp = Date.parse(stored.updatedAt);
          if (Number.isFinite(stamp) && (!latest || stamp > latest)) {
            latest = stamp;
            latestBy = stored.updatedAt;
          }
        }
      }
    }
    return {
      dataVersion: state.config.data_version || '1.8.0',
      year: Number(state.config.year) || 2027,
      className: cls.name,
      updatedAt: latestBy || '',
      activities: state.config.activities || [],
      holidays: state.config.holidays || [],
      kpi,
      classId: cls.center_id,
      nationalEvents: state.config.national_events || [],
      viewerDefaultView: 'month',
      showNationalEvents: true,
      showKpi: true,
      showHolidays: true,
      showSettings: false,
      showNewBtn: false,
      manageLibEvents: false
    };
  }

  function updateViewerForCurrentClass() {
    state.viewerRenderSeq++;
    $('viewerFrame').removeAttribute('srcdoc');
  }

  async function ensureViewerTemplate() {
    if (state.viewerTemplate) return state.viewerTemplate;
    if (!state.viewerTemplatePromise) {
      state.viewerTemplatePromise = fetch('viewer.html', { cache: 'no-store' })
        .then((response) => {
          if (!response.ok) throw new Error('Template kalender tidak dapat dimuat.');
          return response.text();
        })
        .then((text) => {
          state.viewerTemplate = text;
          return text;
        })
        .catch((error) => {
          state.viewerTemplatePromise = null;
          throw error;
        });
    }
    return state.viewerTemplatePromise;
  }

  function injectViewerData(template, data) {
    const json = JSON.stringify(data)
      .replace(/</g, '\\u003c')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    const withData = template.replace(
      /(<script id="embedded-data" type="application\/json">)[\s\S]*?(<\/script>)/,
      (match, open, close) => `${open}${json}${close}`
    );
    const bootScript = `<style>.top-actions{display:none!important}</style><script>
(function () {
  window.logout = function () {
    try { parent.postMessage({ type: 'aap27:logout' }, '*'); } catch (e) {}
  };
  function bootAap27Viewer() {
    try { if (typeof enterViewer === 'function') enterViewer(); } catch (e) { console.error(e); }
  }
  if (document.readyState === 'complete') bootAap27Viewer();
  else window.addEventListener('load', bootAap27Viewer, { once: true });
})();
</script>`;
    return withData.includes('</body>')
      ? withData.replace('</body>', `${bootScript}</body>`)
      : withData + bootScript;
  }

  async function renderViewerFrame() {
    if (state.activeTab !== 'calendar') return;
    const data = buildViewerData();
    if (!data) return;
    const seq = ++state.viewerRenderSeq;
    const frame = $('viewerFrame');
    const loading = $('calendarLoading');
    loading.hidden = false;
    try {
      const template = await ensureViewerTemplate();
      if (seq !== state.viewerRenderSeq || state.activeTab !== 'calendar') return;
      const html = injectViewerData(template, data);
      const finish = () => {
        if (seq === state.viewerRenderSeq) loading.hidden = true;
      };
      frame.onload = () => finish();
      frame.onerror = () => finish();
      const timeout = window.setTimeout(finish, 8000);
      frame.addEventListener('load', () => window.clearTimeout(timeout), { once: true });
      frame.srcdoc = html;
    } catch (error) {
      if (seq === state.viewerRenderSeq) {
        loading.hidden = true;
        showToast(`Gagal memuat kalender: ${error.message}`, { error: true });
      }
    }
  }

  // -----------------------------------------------------------------------
  // Event wiring + init
  // -----------------------------------------------------------------------

  function bindEvents() {
    document.querySelectorAll('[data-login-role]').forEach((button) => {
      button.addEventListener('click', () => setLoginRole(button.dataset.loginRole));
    });
    $('loginForm').addEventListener('submit', handleLoginSubmit);
    $('togglePassword').addEventListener('click', () => {
      const input = $('loginPassword');
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      $('togglePassword').textContent = showing ? 'Lihat' : 'Tutup';
      $('togglePassword').setAttribute('aria-label', showing ? 'Tampilkan password' : 'Sembunyikan password');
    });

    $('classSelect').addEventListener('change', handleClassChange);
    $('editorTabButton').addEventListener('click', () => switchTab('editor'));
    $('calendarTabButton').addEventListener('click', () => switchTab('calendar'));
    $('logoutButton').addEventListener('click', handleLogout);

    $('prevMonth').addEventListener('click', () => setActiveMonth(state.activeMonth === 1 ? 12 : state.activeMonth - 1));
    $('nextMonth').addEventListener('click', () => setActiveMonth(state.activeMonth === 12 ? 1 : state.activeMonth + 1));
    $('resetKpiButton').addEventListener('click', resetActiveMonthDraft);
    $('saveKpiButton').addEventListener('click', saveActiveMonth);

    window.addEventListener('message', (event) => {
      if (event.data?.type !== 'aap27:logout') return;
      const frame = $('viewerFrame');
      if (frame.contentWindow && event.source === frame.contentWindow) handleLogout();
    });
  }

  async function init() {
    bindEvents();
    setLoginRole('penyelia');
    state.session = readStoredSession();
    if (!state.session) {
      showLoginView();
      return;
    }
    try {
      await ensureFreshSession();
      await enterApp();
    } catch (error) {
      if (error instanceof ApiError || /sesi|refresh|jwt|token/i.test(String(error?.message))) {
        showAuthError('Sesi berakhir. Silakan masuk kembali.');
      } else {
        showAuthError(error?.message || 'Gagal memuat aplikasi.');
      }
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
