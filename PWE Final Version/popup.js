const DEFAULT_PREFS = {
  themeMode: 'auto',
  autoScanEnabled: true,
  customBlocklist: [],
};

const BUILTIN_SITES = [
  'chase.com', 'wellsfargo.com', 'bankofamerica.com',
  'paypal.com', 'stripe.com', 'irs.gov',
  'webmd.com', 'healthline.com', 'medlineplus.gov', 'mychart.*',
  'file:// (all local files)'
];

function getEl(id) { return document.getElementById(id); }

function showStatus(msg) {
  const el = getEl('status');
  if (el) el.textContent = msg;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'SCAN_RESULT') {
    const { url, title, snippet } = msg.results || {};
    showStatus(`Scanned: ${title || url}\n${snippet || '(no text found)'}`);
  } else if (msg.type === 'SCAN_BLOCKED') {
    showStatus('Scan blocked (sensitive site)');
  }
});

function setHint(text) {
  const el = getEl('scanHint');
  if (el) el.textContent = text;
}

async function loadPrefs() {
  if (!chrome?.storage?.sync) return { ...DEFAULT_PREFS };
  return new Promise((resolve) => {
    chrome.storage.sync.get({ poliwatchPrefs: DEFAULT_PREFS }, (data) => {
      const prefs = { ...DEFAULT_PREFS, ...(data?.poliwatchPrefs || data || {}) };
      resolve(prefs);
    });
  });
}

function savePrefs(prefs) {
  if (!chrome?.storage?.sync) return Promise.resolve();
  return new Promise((resolve) => {
    chrome.storage.sync.set({ poliwatchPrefs: prefs }, () => resolve());
  });
}

async function getActiveTab() {
  if (!chrome?.tabs?.query) return null;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function renderThemeButtons(prefs) {
  const group = getEl('themeGroup');
  if (!group) return;
  group.querySelectorAll('button').forEach((btn) => {
    const mode = btn.dataset.mode;
    btn.classList.toggle('active', mode === prefs.themeMode);
  });
}

function applyTheme(prefs) {
  const mode = prefs.themeMode || 'auto';
  const root = document.documentElement;
  root.classList.remove('theme-light', 'theme-dark', 'theme-auto');
  root.classList.add(`theme-${mode}`);
}

function renderAutoToggle(prefs) {
  const toggle = getEl('autoToggle');
  if (!toggle) return;
  toggle.classList.toggle('on', !!prefs.autoScanEnabled);
  toggle.setAttribute('aria-checked', prefs.autoScanEnabled ? 'true' : 'false');
  if (prefs.autoScanEnabled) {
    setHint('Poliwatch will scan pages automatically.');
  } else {
    setHint('Automatic scanning is off. Click "Scan now" to run a manual scan.');
  }
}

function normalizeSiteInput(raw) {
  const val = (raw || '').trim();
  if (!val) return '';
  if (val === 'file://' || val === 'file:///' || val.startsWith('file://')) return 'file://';
  try {
    const withProto = val.includes('://') ? val : `https://${val}`;
    const url = new URL(withProto);
    return url.hostname || '';
  } catch (e) {
    return val.replace(/^[*\.]+/, '').toLowerCase();
  }
}

function renderCustomList(prefs) {
  const list = getEl('customList');
  if (!list) return;
  list.innerHTML = '';
  (prefs.customBlocklist || []).forEach((item, idx) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = item;
    li.appendChild(span);
    const btn = document.createElement('button');
    btn.textContent = 'Remove';
    btn.addEventListener('click', async () => {
      const next = [...prefs.customBlocklist];
      next.splice(idx, 1);
      prefs.customBlocklist = next;
      await savePrefs(prefs);
      renderCustomList(prefs);
    });
    li.appendChild(btn);
    list.appendChild(li);
  });
}

function renderBuiltins() {
  const list = getEl('builtinList');
  if (!list) return;
  list.innerHTML = '';
  BUILTIN_SITES.forEach((site) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = site;
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = 'Built-in';
    li.appendChild(span);
    li.appendChild(badge);
    list.appendChild(li);
  });
}

async function refreshPrefsUI(prefs) {
  applyTheme(prefs);
  renderThemeButtons(prefs);
  renderAutoToggle(prefs);
  renderCustomList(prefs);
  renderBuiltins();
}

async function sendScanRequest() {
  const tab = await getActiveTab();
  if (!tab?.id) {
    showStatus('No active tab.');
    return;
  }
  showStatus('Scanning…');
  chrome.tabs.sendMessage(tab.id, { type: 'RUN_SCAN' }, (resp) => {
    if (chrome.runtime.lastError) {
      showStatus('Scan failed: ' + chrome.runtime.lastError.message);
      return;
    }
    if (resp && resp.ok && resp.results) {
      const { url, title, snippet } = resp.results;
      showStatus(`Scanned: ${title || url}\n${snippet || '(no text found)'}`);
    } else if (resp && resp.reason === 'SENSITIVE_SITE') {
      showStatus('Scan blocked (sensitive site)');
    } else {
      showStatus('Scan failed: no results');
    }
  });
}

async function tryAutoStatus(prefs) {
  if (!prefs.autoScanEnabled) {
    showStatus('Automatic scanning is off.');
    return;
  }
  const tab = await getActiveTab();
  if (!tab?.id) { showStatus('No active tab.'); return; }

  chrome.tabs.sendMessage(tab.id, { type: 'GET_LAST_RESULT' }, (resp) => {
    if (chrome.runtime.lastError) {
      showStatus('Scan failed: ' + chrome.runtime.lastError.message);
      return;
    }
    if (resp && resp.ok && resp.results) {
      const { url, title, snippet } = resp.results;
      showStatus(`Scanned: ${title || url}\n${snippet || '(no text found)'}`);
      return;
    }
    if (resp && resp.reason === 'SENSITIVE_SITE') {
      showStatus('Scan blocked (sensitive site)');
      return;
    }
    // No cached result, request a fresh scan automatically
    sendScanRequest();
  });
}

async function bindUI() {
  let prefs = await loadPrefs();
  await refreshPrefsUI(prefs);
  await tryAutoStatus(prefs);

  const themeGroup = getEl('themeGroup');
  if (themeGroup) {
    themeGroup.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', async () => {
        prefs.themeMode = btn.dataset.mode;
        await savePrefs(prefs);
        applyTheme(prefs);
        renderThemeButtons(prefs);
      });
    });
  }

  const toggle = getEl('autoToggle');
  if (toggle) {
    toggle.addEventListener('click', async () => {
      prefs.autoScanEnabled = !prefs.autoScanEnabled;
      await savePrefs(prefs);
      renderAutoToggle(prefs);
      if (prefs.autoScanEnabled) {
        await tryAutoStatus(prefs);
      } else {
        showStatus('Automatic scanning is off.');
      }
    });
  }

  const scanBtn = getEl('scanBtn');
  if (scanBtn) {
    scanBtn.addEventListener('click', async () => {
      await sendScanRequest();
    });
  }

  const refreshPrefsBtn = getEl('refreshPrefs');
  if (refreshPrefsBtn) {
    refreshPrefsBtn.addEventListener('click', async () => {
      prefs = await loadPrefs();
      await refreshPrefsUI(prefs);
      showStatus('Preferences reloaded.');
    });
  }

  const addBtn = getEl('addBlacklist');
  const input = getEl('blacklistInput');
  if (addBtn && input) {
    addBtn.addEventListener('click', async () => {
      const normalized = normalizeSiteInput(input.value);
      if (!normalized) {
        showStatus('Enter a domain to add.');
        return;
      }
      if (prefs.customBlocklist.includes(normalized)) {
        showStatus('That site is already on your list.');
        return;
      }
      prefs.customBlocklist = [...prefs.customBlocklist, normalized];
      await savePrefs(prefs);
      renderCustomList(prefs);
      input.value = '';
      showStatus('Added to sensitive-site blacklist.');
    });
  }
}

bindUI();