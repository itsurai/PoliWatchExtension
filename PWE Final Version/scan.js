// [========== FUNCTIONAL REQUIREMENT 21 ==========]
// This is the list of blocked sites. If more sites need to be blocked, you can add them here.
const DEFAULT_BLOCKLIST = [
  /(^|\.)chase\.com/i, /(^|\.)wellsfargo\.com/i, /(^|\.)bankofamerica\.com/i,
  /paypal\.com/i, /stripe\.com/i, /(^|\.)irs\.gov/i,
  /webmd\.com/i, /healthline\.com/i, /medlineplus\.gov/i, /mychart\./i,
  /^file:\/\//i
];
const DEFAULT_PREFS = {
  themeMode: 'auto',
  autoScanEnabled: true,
  customBlocklist: [],
};
let prefs = { ...DEFAULT_PREFS };
let blocklistMatchers = [...DEFAULT_BLOCKLIST];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function entryToRegex(entry) {
  if (!entry) return null;
  if (entry instanceof RegExp) return entry;
  const val = String(entry).trim();
  if (!val) return null;
  if (val === 'file://' || val.startsWith('file://')) return /^file:\/\//i;
  try {
    const url = new URL(val.includes('://') ? val : `https://${val}`);
    const host = escapeRegex(url.hostname.replace(/^\*\./, ''));
    return new RegExp(`(^|\.)${host}$`, 'i');
  } catch {
    const host = escapeRegex(val.replace(/^\*\./, ''));
    return new RegExp(`(^|\.)${host}$`, 'i');
  }
}

function rebuildBlocklistMatchers() {
  const extras = (prefs.customBlocklist || []).map(entryToRegex).filter(Boolean);
  blocklistMatchers = [...DEFAULT_BLOCKLIST, ...extras];
}

async function loadPrefs() {
  if (!chrome?.storage?.sync) {
    prefs = { ...DEFAULT_PREFS };
    rebuildBlocklistMatchers();
    return prefs;
  }
  return new Promise((resolve) => {
    chrome.storage.sync.get({ poliwatchPrefs: DEFAULT_PREFS }, (data) => {
      prefs = { ...DEFAULT_PREFS, ...(data?.poliwatchPrefs || data || {}) };
      rebuildBlocklistMatchers();
      resolve(prefs);
    });
  });
}


// [========== FUNCTIONAL REQUIREMENT 21 ==========] 
// This function prevents scanning of blocked websites that are listed at the top of this file.
function isSensitiveUrl(url) {
  try {
    const u = new URL(url);
    return blocklistMatchers.some(re => re.test(u.hostname) || re.test(u.href));
  } catch {
    return true;
  }
}

// [========== CONFIG ==========]

const CONFIG = {
  highlightMode: 'wrap',             
  maxOverlays: 200,
  rescanDebounceMs: 400,
  remeasureThrottleMs: 120,
  scanHugeNodeCutoff: 4000
};

// [========== MEMBER LIST ==========]
// If you need to add members manually for some reason, input their name into congressmembers.txt
let MEMBER_LIST = [];
let MEMBER_REGEX = null;

async function loadMembers() {
  try {
    const url = chrome.runtime.getURL('congressmembers.txt');
    const raw = await fetch(url).then(r => (r.ok ? r.text() : ''));
    MEMBER_LIST = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const escaped = MEMBER_LIST.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    MEMBER_REGEX = escaped.length ? new RegExp(`\\b(?:${escaped.join('|')})\\b`, 'gi') : null;
  } catch (e) {
    console.warn('[Poliwatch] Failed to load congressmembers.txt:', e);
    MEMBER_REGEX = null;
  }
}

// [========== Scan snippet ==========]
let lastResults = null;
let lastScanUrl = null;

function scanPage() {
  const title = document.title || '';
  const bodyText = document.body ? (document.body.innerText || '') : '';
  const normalized = bodyText.replace(/\s+/g, ' ').trim();
  const snippet = normalized.slice(0, 400);
  const results = { url: location.href, title, snippet };
  lastResults = results;
  lastScanUrl = location.href;
  console.log('[Poliwatch] Auto-scan result preview:', results);
  chrome.runtime.sendMessage({ type: 'SCAN_RESULT', results });
  return results;
}

function maybeScan() {
  if (!prefs.autoScanEnabled) {
    lastResults = null;
    return;
  }
  if (isSensitiveUrl(location.href)) {
    lastResults = null; lastScanUrl = location.href;
    chrome.runtime.sendMessage({ type: 'SCAN_BLOCKED', url: location.href });
    return;
  }
  scanPage();
}

// [========== text search helpers ==========]
const SKIP_TAGS = new Set([
  'SCRIPT','STYLE','NOSCRIPT','IFRAME','OBJECT','EMBED','CANVAS','SVG','IMG','VIDEO',
  'AUDIO','PICTURE','SOURCE','TRACK','META','LINK','TITLE','HEAD','HTML','INPUT',
  'TEXTAREA','SELECT','BUTTON'
]);

function normalizeForMatch(s) {
  return s
    .replace(/\u00AD/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ');
}

// [========== visibility helpers ==========]
function elIsHiddenByAttrs(el) {
  return !!el.closest('[aria-hidden="true"], [hidden], [inert]');
}
function elIsActuallyVisible(el) {
  if (!el || elIsHiddenByAttrs(el)) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
  if (parseFloat(cs.opacity) <= 0.05) return false;
  const rects = el.getClientRects?.();
  if (!rects || rects.length === 0) return false;
  let area = 0;
  for (const r of rects) area += Math.max(0, r.width) * Math.max(0, r.height);
  return area > 0;
}
function rectLooksVisible(r) {
  return r && r.width > 0.5 && r.height > 0.5;
}

// [========== Overlay mode ==========]
let overlayLayer = null;
let overlayItems = [];
let remeasureScheduled = false;
let hoverHideTimer = null;
let hoverLock = false;
let scanPipelineStarted = false;

function ensureOverlayLayer() {
  overlayLayer = document.getElementById('pw-overlay-layer') || document.createElement('div');
  overlayLayer.id = 'pw-overlay-layer';
  overlayLayer.className = 'pw-overlay-layer';
  if (!overlayLayer.parentNode) document.documentElement.appendChild(overlayLayer);
  return overlayLayer;
}
function clearOverlays() {
  if (overlayLayer) overlayLayer.replaceChildren(); // hard reset
  overlayItems = [];
}

// [========== FUNCTIONAL REQUIREMENT 18 ==========]
// This extracts politician names from text nodes using MEMBER_REGEX.
function collectMatchesInNode(textNode) {
  if (!MEMBER_REGEX) return [];
  const original = textNode.nodeValue || '';
  if (!original) return [];
  if (original.length > CONFIG.scanHugeNodeCutoff) return [];

  const haystack = normalizeForMatch(original);
  const matches = [];
  MEMBER_REGEX.lastIndex = 0;
  let m, safety = 0;
  while ((m = MEMBER_REGEX.exec(haystack))) {
    if (++safety > 1000) break;
    const matched = m[0];
    const approxStart = m.index;
    const rawStart = original.toLowerCase().indexOf(matched.toLowerCase(), Math.max(0, approxStart - 5));
    if (rawStart >= 0) {
      matches.push({ start: rawStart, end: rawStart + matched.length, name: matched });
    }
  }
  return matches;
}

function measureRectsForMatch(node, start, end) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const rects = Array.from(range.getClientRects()).filter(rectLooksVisible); // added filter
  range.detach?.();
  return rects;
}

// [======== FUNCTIONAL REQUIREMENT 18: Highlight politicians' names on webpages ========]
// This scans through text nodes, detects matches and places a transparent overlay over the name of interest.
function buildOverlays(root) {
  if (!MEMBER_REGEX) return;
  ensureOverlayLayer();
  clearOverlays();

  const MAX_PER_NAME = 1;
  const seenCount = new Map();

  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || !elIsActuallyVisible(p)) return NodeFilter.FILTER_REJECT;
        if (cardEl && (p === cardEl || p.closest('#poliwatch-card'))) return NodeFilter.FILTER_REJECT;
        if (overlayLayer && (p === overlayLayer || p.closest('#pw-overlay-layer'))) return NodeFilter.FILTER_REJECT;
        if (SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (!/[A-Za-z]/.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        const style = p.ownerDocument.defaultView.getComputedStyle(p);
        if (style.visibility === 'hidden' || style.display === 'none') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    },
    false
  );

  let overlays = 0; let node;
  const frag = document.createDocumentFragment();

  while ((node = walker.nextNode())) {
    if (!node.isConnected) continue;
    const matches = collectMatchesInNode(node);
    for (const { start, end, name } of matches) {
      const prev = seenCount.get(name) || 0;  
      if (prev >= MAX_PER_NAME) continue;      

      const rects = measureRectsForMatch(node, start, end);
      for (const r of rects) {
        if (!rectLooksVisible(r)) continue;
        const inViewport =
          r.bottom + window.scrollY > window.scrollY - 50 &&
          r.top + window.scrollY < window.scrollY + window.innerHeight + 200;
        if (!inViewport) continue;
        overlayItems.push({ rect: r, name, node, start, end });
        const el = document.createElement('div');
        el.className = 'pw-hit';
        el.style.left   = `${r.left + window.scrollX}px`;
        el.style.top    = `${r.top  + window.scrollY}px`;
        el.style.width  = `${Math.max(1, r.width)}px`;
        el.style.height = `${Math.max(1, r.height)}px`;
        el.dataset.name = name;
        el.title = name;
        el.addEventListener('mouseenter', () => handleAnchorEnter(r, name));
        el.addEventListener('mouseleave', () => handleAnchorLeave());
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          cardPinned = !cardPinned;
          if (cardPinned) showCardAtRect(r, name);
          else hideCard(true);
        });

        frag.appendChild(el);
        seenCount.set(name, prev + 1);
        if (++overlays >= CONFIG.maxOverlays) break;
      }
      if (overlays >= CONFIG.maxOverlays) break;
    }
    if (overlays >= CONFIG.maxOverlays) break;
  }
  overlayLayer.appendChild(frag);
}

function remeasureOverlayPositions() {
  if (remeasureScheduled) return;
  remeasureScheduled = true;
  setTimeout(() => {
    remeasureScheduled = false;
    if (!overlayItems.length || !overlayLayer) return;
    const children = overlayLayer.children;
    overlayItems.forEach((item, i) => {
      const rects = measureRectsForMatch(item.node, item.start, item.end);
      const r = rects[0] || item.rect;
      item.rect = r;
      const el = children[i];
      if (el) {
        el.style.left   = `${r.left + window.scrollX}px`;
        el.style.top    = `${r.top  + window.scrollY}px`;
        el.style.width  = `${Math.max(1, r.width)}px`;
        el.style.height = `${Math.max(1, r.height)}px`;
      }
    });
    // keep pinned card in place
    if (cardPinned && lastAnchorRect) positionCardAtRect(lastAnchorRect);
  }, CONFIG.remeasureThrottleMs);
}

function bindHitEvents(el) {
  if (!el || el.dataset.pwBound) return;
  const name = el.dataset.name || (el.textContent ? el.textContent.trim() : '');
  if (!name) return;
  el.dataset.pwBound = '1';

  el.addEventListener('mouseenter', () => handleAnchorEnter(el.getBoundingClientRect(), name));
  el.addEventListener('mouseleave', () => handleAnchorLeave());
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    cardPinned = !cardPinned;
    if (cardPinned) showCardNearElement(el, name);
    else hideCard(true);
  });
}

function upgradeExistingHits(root = document) {
  const hits = root.querySelectorAll?.('.poliwatch-hit');
  hits?.forEach(el => bindHitEvents(el));
}

// [========== Legacy wrap mode (fallback) ==========]
function walkAndWrap(root) {
  if (!MEMBER_REGEX) return;
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || !elIsActuallyVisible(p)) return NodeFilter.FILTER_REJECT; 
        if (SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (cardEl && (p === cardEl || p.closest('#poliwatch-card'))) return NodeFilter.FILTER_REJECT;
        if (overlayLayer && (p === overlayLayer || p.closest('#pw-overlay-layer'))) return NodeFilter.FILTER_REJECT;
        if (p.closest('.poliwatch-hit')) return NodeFilter.FILTER_REJECT;
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (!/[A-Za-z]/.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    },
    false
  );

  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeValue.length > CONFIG.scanHugeNodeCutoff) continue;
    MEMBER_REGEX.lastIndex = 0;
    if (!MEMBER_REGEX.test(node.nodeValue)) continue;

    const text = node.nodeValue;
    MEMBER_REGEX.lastIndex = 0;
    const parent = node.parentNode;
    const frag = document.createDocumentFragment();
    let last = 0, m;
    while ((m = MEMBER_REGEX.exec(text))) {
      if (!m || !m[0]) break;
      const before = text.slice(last, m.index);
      if (before) frag.appendChild(document.createTextNode(before));
      const span = document.createElement('span');
      span.className = 'poliwatch-hit';
      span.dataset.name = m[0];
      span.textContent = m[0];
      bindHitEvents(span);
      frag.appendChild(span);
      last = MEMBER_REGEX.lastIndex;
    }
    const after = text.slice(last);
    if (after) frag.appendChild(document.createTextNode(after));
    parent.replaceChild(frag, node);
  }
}

let cardEl = null;
let cardPinned = false;
let lastAnchorRect = null;
let lastAnchorName = '';
let cardLoadState = { name: '', loading: false, complete: false };
let themeWatcher = null;
let themeWatcherHandler = null;

function resolveTheme() {
  if (prefs.themeMode === 'dark') return 'dark';
  if (prefs.themeMode === 'light') return 'light';
  const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  return mq?.matches ? 'dark' : 'light';
}

// [========== FUNCTIONAL REQUIREMENT 19 ==========]
// Applies dark/light theme based on setting chosen.
function applyThemeToCard() {
  if (!cardEl) return;
  const theme = resolveTheme();
  cardEl.classList.toggle('pw-theme-dark', theme === 'dark');
  cardEl.classList.toggle('pw-theme-light', theme === 'light');
}

function watchThemeChanges() {
  if (!window.matchMedia) return;
  if (themeWatcher && themeWatcherHandler) themeWatcher.removeEventListener('change', themeWatcherHandler);
  themeWatcher = window.matchMedia('(prefers-color-scheme: dark)');
  themeWatcherHandler = () => { if (prefs.themeMode === 'auto') applyThemeToCard(); };
  themeWatcher.addEventListener('change', themeWatcherHandler);
}

// [========== FUNCTIONAL REQUIREMENT 19 ==========]
// This creates the initial statcard which will be filled out later.
function ensureCard() {
  if (cardEl && document.body.contains(cardEl)) return cardEl;
  cardEl = document.createElement('div');
  cardEl.id = 'poliwatch-card';
  cardEl.innerHTML = `
    <div class="pw-title"></div>
    <div class="pw-header-line"></div>
    <div class="tab-header">
      <button class="tab-btn active" data-tab="bio">Bio</button>
      <button class="tab-btn" data-tab="votes">Votes</button>
      <button class="tab-btn" data-tab="links">Links</button>
    </div>
    <div class="tab-content active" data-tab="bio">
      <div class="pw-bio" style="margin-top:6px;">Bio information will appear here.</div>
    </div>
    <div class="tab-content" data-tab="votes">
      <div class="pw-votes"> Recent votes will appear here.</div>
    </div>
    <div class="tab-content" data-tab="links">
      <div class="pw-links"> Disclosures / links will appear here.</div>
    </div>
  `;
  document.body.appendChild(cardEl);
  cardEl.addEventListener('mouseenter', () => { hoverLock = true; clearHoverHideTimer(); });
  cardEl.addEventListener('mouseleave', () => { hoverLock = false; scheduleHideCard(); });
  wireCardTabs(cardEl);
  applyThemeToCard();
  return cardEl;
}

function wireCardTabs(root) {
  const btns = root.querySelectorAll('.tab-btn');
  const views = root.querySelectorAll('.tab-content');
  btns.forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.getAttribute('data-tab');
      btns.forEach(b => b.classList.toggle('active', b === btn));
      views.forEach(v => v.classList.toggle('active', v.getAttribute('data-tab') === tab));
    });
  });
}


// =============================================================================================================================================

// [========= FUNCTIONAL REQUIREMENT 4 AND 15 =========]
// This function is responsible for filling out the statcards
// It retrieves the data from the backend by making  API calls.
// Also it handles the data formatting.

async function fillCard(name) {
  const title = cardEl.querySelector('.pw-title');
  if (title) title.textContent = name;

  const bioEl = cardEl.querySelector('.pw-bio');
  const votesEl = cardEl.querySelector('.pw-votes');
  const linksEl = cardEl.querySelector('.pw-links');

  const [firstName, lastName] = name.split(" ");

  function partyLetter(party) {
    switch ((party || "").toLowerCase()) {
      case "democratic": return "D";
      case "republican": return "R";
      case "independent": return "I";
      case "libertarian": return "L";
      default: return "?";
    }
  }

  function buildBioHeader(info) {
    const p = partyLetter(info.party);
    const st = info.state || "";
    const chamber = info.chamber || "";

    let districtText = "";

    if (chamber.toLowerCase() === "house") {

      const atLargeStates = ["AK","DE","ND","SD","VT","WY","DC"];

      if (info.district && info.district > 0) {
        districtText = ` (District ${info.district})`;

      } else if (atLargeStates.includes(st)) {
        districtText = ` (At-Large)`;

      } else {
        districtText = "";
      }
    }

    return `${p}-${st}, ${chamber}${districtText}`;
  }


  // [========== Get data from backend via background proxy ==========]
  try {
    const apiUrl =
      `https://apibackend-production-e816.up.railway.app/members/?` +
      `first_name=${encodeURIComponent(firstName)}` +
      `&last_name=${encodeURIComponent(lastName)}` +
      `&limit=50&offset=0`;

    const resp = await chrome.runtime.sendMessage({
      type: "FETCH_MEMBER",
      url: apiUrl
    });

    if (resp.ok && Array.isArray(resp.data) && resp.data.length > 0) {
      const info = resp.data[0];
      const headerLine = cardEl.querySelector(".pw-header-line");
      if (headerLine) headerLine.textContent = buildBioHeader(info);

      // [========== Basic metadata from /members ==========]
      if (title) {
        title.textContent = `${info.first_name} ${info.last_name}`;
      }

      if (votesEl)
        votesEl.textContent = "(Votes API integration coming soon…)";

      if (linksEl)
        linksEl.textContent = "(Links data coming soon…)";
      //
      // [========== Fetch biography using bioguide_id ==========]
      if (info.bioguide_id) {
        const bioUrl =
          `https://apibackend-production-e816.up.railway.app/bio/${info.bioguide_id}`;

        const bioResp = await chrome.runtime.sendMessage({
          type: "FETCH_MEMBER",
          url: bioUrl
        });

        const header = buildBioHeader(info);

        if (bioResp.ok && bioResp.data && bioResp.data.summary) {
          if (bioEl)
            bioEl.textContent = `${bioResp.data.summary}`;
        } else {
          if (bioEl)
            bioEl.textContent = `${header}\n\n(No biography available.)`;
        }

      } else {

        const header = buildBioHeader(info);

        if (bioEl)
          bioEl.textContent =
            `${header}\n\n${info.first_name} ${info.last_name}`;
      }

      // [========== Get 3 most recent vote records using member id ==========]
      if (info.id) {

        const votesUrl =
          `https://apibackend-production-e816.up.railway.app/vote_records/by-member/${info.id}`;

        const votesResp = await chrome.runtime.sendMessage({
          type: "FETCH_MEMBER",
          url: votesUrl
        });

        if (votesResp.ok && Array.isArray(votesResp.data)) {

          const votesArr = votesResp.data;

          if (votesArr.length > 0) {

            const sorted = votesArr.sort((a, b) => b.vote_id - a.vote_id);
            const recentVotes = sorted.slice(0, 3);
            const displayBlocks = [];

            for (const record of recentVotes) {

              const detailUrl =
                `https://apibackend-production-e816.up.railway.app/vote/${record.vote_id}`;

              const detailResp = await chrome.runtime.sendMessage({
                type: "FETCH_MEMBER",
                url: detailUrl
              });

              if (detailResp.ok && detailResp.data) {

                const d = detailResp.data;

                const billName = d.description || "(No title available)";
                const result = d.result || "Unknown result";
                const yea = d.yea_count ?? "?";
                const nay = d.nay_count ?? "?";

                // Date Format YYYY-MM-DD
                let voteDate = "Unknown date";
                if (d.date) {
                  const dt = new Date(d.date);
                  voteDate =
                    `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`;
                }

                const memberChoice = record.position || "Unknown";

                // DO NOT TOUCH THIS BLOCK OR THE BILL LAYOUT WILL BREAK
                const block =
  `<div class="pw-vote-item"><strong>${billName}</strong><br>${result} - YEA ${yea} - NAY ${nay}<br>Member voted: ${memberChoice}<br>${voteDate}</div>`;




                displayBlocks.push(block);

              } else {
                displayBlocks.push(`
                  <div class="pw-vote-item">(Failed to load vote details for ID ${record.vote_id})</div>
                `);
              }
            }

            if (votesEl) votesEl.innerHTML = displayBlocks.join(`<div class="vote-sep"></div>`);

          } else {
            if (votesEl) votesEl.innerHTML = "No vote records found.";
          }

        } else {
          if (votesEl) votesEl.innerHTML = "Unable to retrieve vote records.";
        }
      }

      //
      // [========== Fetch socials / external links using member_id ==========]
      try {
        const socialsUrl =
          `https://apibackend-production-e816.up.railway.app/socials/by-member/${info.id}`;

        const socialsResp = await chrome.runtime.sendMessage({
          type: "FETCH_MEMBER",
          url: socialsUrl,
        });

        if (socialsResp.ok && socialsResp.data) {
          const s = socialsResp.data;
          let linksHTML = "";

          // [========== OFFICIAL SECTION ==========]
          let officialHTML = "";

          if (s.official_website)
            officialHTML += `<div><a href="${s.official_website}" target="_blank">Official Website</a></div>`;

          if (s.contact_form)
            officialHTML += `<div><a href="${s.contact_form}" target="_blank">Contact Form</a></div>`;

          if (s.address)
            officialHTML += `<div>Address: ${s.address}</div>`;

          if (s.phone)
            officialHTML += `<div>Phone: ${s.phone}</div>`;

          if (officialHTML) {
            linksHTML += `<div class="pw-section-header">Official</div>${officialHTML}`;
          }

          // [========== SOCIAL MEDIA SECTION ==========]
          let socialHTML = "";

          if (s.twitter_handle)
            socialHTML += `<div><a href="https://twitter.com/${s.twitter_handle}" target="_blank">Twitter</a></div>`;

          if (s.facebook)
            socialHTML += `<div><a href="https://facebook.com/${s.facebook}" target="_blank">Facebook</a></div>`;

          if (s.instagram)
            socialHTML += `<div><a href="https://instagram.com/${s.instagram}" target="_blank">Instagram</a></div>`;

          if (s.youtube)
            socialHTML += `<div><a href="https://youtube.com/${s.youtube}" target="_blank">YouTube</a></div>`;

          if (socialHTML) {
            linksHTML += `<div class="pw-section-header">Social Media</div>${socialHTML}`;
          }

          // [========== FINANCIAL SECTION =========]
          let financialHTML = "";

          if (s.opensecrets_id) {
            const osLink = `https://www.opensecrets.org/members-of-congress/summary?cid=${s.opensecrets_id}`;
            financialHTML += `<div><a href="${osLink}" target="_blank">OpenSecrets Profile</a></div>`;
          }

          if (financialHTML) {
            linksHTML += `<div class="pw-section-header">Financial</div>${financialHTML}`;
          }

          if (linksEl) {
            if (linksHTML.trim().length > 0) {
              linksEl.innerHTML = linksHTML;
            } else {
              linksEl.textContent = "No external links available.";
            }
          }
        } else {
          if (linksEl) linksEl.textContent = "No external links available.";
        }
      } catch (e) {
        console.warn("[Poliwatch] Socials fetch failed:", e);
        if (linksEl) linksEl.textContent = "No external links available.";
      }
      return;
    }

  } catch (e) {
    console.warn(`[Poliwatch] Backend proxy fetch failed for ${name}:`, e);
  }

  // [========== Fall back to local JSON file  ==========]
  try {
    const safeName = name.toLowerCase().replace(/\s+/g, '_');
    const url = chrome.runtime.getURL(`profiles/${safeName}.json`);
    const resp = await fetch(url);
    if (resp.ok) {
      const data = await resp.json();
      if (bioEl) bioEl.textContent = data.bio || "(No bio available)";
      if (votesEl) votesEl.textContent = (data.votes || []).join('\n') || "(No recent votes)";
      if (linksEl) linksEl.textContent = (data.links || []).join('\n') || "(No recent disclosures)";
      return;
    }
  } catch (e) {
    console.warn(`[Poliwatch] Local profile not found for ${name}:`, e);
  }
  //

  // [========== Final fallback ==========]
  if (bioEl) bioEl.textContent = `No data found for ${name}.`;
  if (votesEl) votesEl.textContent = `(No vote data)`;
  if (linksEl) linksEl.textContent = `(No trade data)`;
}

function clearHoverHideTimer() {
  if (hoverHideTimer) clearTimeout(hoverHideTimer);
  hoverHideTimer = null;
}

function scheduleHideCard() {
  if (cardPinned || hoverLock) return;
  clearHoverHideTimer();
  hoverHideTimer = setTimeout(() => {
    if (!cardPinned && !hoverLock) hideCard();
  }, 180);
}

function handleAnchorEnter(r, name) {
  hoverLock = true;
  clearHoverHideTimer();
  showCardAtRect(r, name);
}

function handleAnchorLeave() {
  hoverLock = false;
  scheduleHideCard();
}

// [========== FUNCTIONAL REQUIREMENT 19 ==========]
// This displays the statcard next to the highlighted name and loads the politician data.
async function showCardAtRect(r, name) {
  const card = ensureCard();
  card.style.display = 'block';
  lastAnchorRect = r;
  lastAnchorName = name;
  positionCardAtRect(r);
  const needsLoad = cardLoadState.name !== name || !cardLoadState.complete;
  if (needsLoad && !(cardLoadState.loading && cardLoadState.name === name)) {
    cardLoadState = { name, loading: true, complete: false };
    try {
      await fillCard(name);
      cardLoadState = { name, loading: false, complete: true };
      positionCardAtRect(lastAnchorRect);
    } catch (e) {
      cardLoadState = { name, loading: false, complete: false };
      console.warn('[Poliwatch] Failed to fill card', e);
    }
  }
  hoverLock = true;
}
function showCardNearElement(el, name) {
  const r = el.getBoundingClientRect();
  showCardAtRect(r, name);
}

function positionCardAtRect(r) {
  if (!cardEl || !r) return;
  const pad = 8;
  const cardWidth = Math.max(cardEl.offsetWidth || cardEl.clientWidth || 0, 280);
  const cardHeight = Math.max(cardEl.offsetHeight || cardEl.clientHeight || 0, 120);

  let x = r.left;
  let y = r.bottom + 8;

  if (x + cardWidth + pad > window.innerWidth) {
    x = window.innerWidth - cardWidth - pad;
  }
  if (x < pad) x = pad;

  if (y + cardHeight + pad > window.innerHeight) {
    y = r.top - cardHeight - pad;
  }
  if (y < pad) y = pad;

  cardEl.style.left = `${x}px`;
  cardEl.style.top  = `${y}px`;
}

function hideCard(force = false) {
  if (!cardEl) return;
  if (cardPinned && !force) return;
  clearHoverHideTimer();
  hoverLock = false;
  cardEl.style.display = 'none';
}

// Pin/unpin control
document.addEventListener('click', (e) => {
  if (!cardEl) return;
  if (e.target.closest('#poliwatch-card')) return;
  cardPinned = false; hideCard(true);
});
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') { cardPinned = false; hideCard(true); } });

// Keep pinned card positioned on scroll/resize
window.addEventListener('scroll', () => { if (cardPinned && lastAnchorRect) positionCardAtRect(lastAnchorRect); }, { passive: true });
window.addEventListener('resize', () => { if (cardPinned && lastAnchorRect) positionCardAtRect(lastAnchorRect); }, { passive: true });

// [========== Observers & lifecycle ==========]
let rescanTimer = null;
let rescanning = false;

function debouncedRescan() {
  if (rescanning) return;
  clearTimeout(rescanTimer);
  rescanTimer = setTimeout(() => {
    rescanning = true;
    if (CONFIG.highlightMode === 'overlay') {
      ensureOverlayLayer();
      clearOverlays();
      buildOverlays(document.body);
    } else {
      walkAndWrap(document.body);
      upgradeExistingHits(document.body);
    }
    rescanning = false;
  }, CONFIG.rescanDebounceMs);
}

function watchMutations() {
  const obs = new MutationObserver((mutations) => {
    for (const m of mutations) {
      const target = m.target;
      const fromCard = cardEl && (target === cardEl || cardEl.contains(target));
      const fromOverlay = overlayLayer && (target === overlayLayer || overlayLayer.contains(target));
      if (fromCard || fromOverlay) continue;
      if (m.type === 'childList') {
        const added = Array.from(m.addedNodes || []);
        if (added.some(node => cardEl?.contains(node) || overlayLayer?.contains(node))) continue;
        if (m.addedNodes?.length || m.removedNodes?.length) { debouncedRescan(); return; }
      }
      if (m.type === 'characterData') { debouncedRescan(); return; }
    }
  });
  obs.observe(document, { subtree: true, childList: true, characterData: true });
}

function watchUrlChanges() {
  let last = location.href;
  setInterval(() => {
    if (location.href !== last) {
      last = location.href;
      cardPinned = false; hideCard(true);
      debouncedRescan();
    }
  }, 600);
}

function startScanPipeline() {
  if (scanPipelineStarted) return;
  scanPipelineStarted = true;

  if (CONFIG.highlightMode === 'overlay') {
    ensureOverlayLayer();
    buildOverlays(document.body);
  } else {
    walkAndWrap(document.body);
    upgradeExistingHits(document.body);
  }

  watchMutations();
  watchUrlChanges();

  window.addEventListener('scroll', remeasureOverlayPositions, { passive: true });
  window.addEventListener('resize', remeasureOverlayPositions, { passive: true });
}

// [========== FUNCTIONAL REQUIREMENT 9 ==========]
// This loads the core features even if you're logged out.

// [========== Boot ==========]
(async function boot() {
  await loadPrefs();
  watchThemeChanges();
  await loadMembers();
  if (isSensitiveUrl(location.href)) {
    chrome.runtime.sendMessage({ type: 'SCAN_BLOCKED', url: location.href });
    return;
  }

  if (prefs.autoScanEnabled) {
    startScanPipeline();
    maybeScan();
  }
})();

if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.poliwatchPrefs) {
      prefs = { ...DEFAULT_PREFS, ...(changes.poliwatchPrefs.newValue || {}) };
      rebuildBlocklistMatchers();
      applyThemeToCard();
      if (prefs.autoScanEnabled) {
        startScanPipeline();
        if (!lastResults) maybeScan();
      }
    }
  });
}

if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.poliwatchPrefs) {
      prefs = { ...DEFAULT_PREFS, ...(changes.poliwatchPrefs.newValue || {}) };
      rebuildBlocklistMatchers();
      applyThemeToCard();
      if (prefs.autoScanEnabled) {
        startScanPipeline();
        if (!lastResults) maybeScan();
      }
    }
  });
}

if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.poliwatchPrefs) {
      prefs = { ...DEFAULT_PREFS, ...(changes.poliwatchPrefs.newValue || {}) };
      rebuildBlocklistMatchers();
      applyThemeToCard();
      if (prefs.autoScanEnabled && !lastResults) {
        maybeScan();
      }
    }
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if (changes.poliwatchPrefs) {
    prefs = { ...DEFAULT_PREFS, ...(changes.poliwatchPrefs.newValue || {}) };
    rebuildBlocklistMatchers();
    applyThemeToCard();
    if (prefs.autoScanEnabled && !lastResults) {
      maybeScan();
    }
  }
});

// [========== Popup integration ==========]
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return;

  if (msg.type === 'GET_LAST_RESULT') {
    if (isSensitiveUrl(location.href)) { sendResponse({ ok: false, reason: 'SENSITIVE_SITE' }); return true; }
    if (lastResults) sendResponse({ ok: true, results: lastResults });
    else sendResponse({ ok: false, reason: 'NO_RESULTS_YET' });
    return true;
  }

  if (msg.type === 'RUN_SCAN') {
    if (isSensitiveUrl(location.href)) {
      sendResponse({ ok: false, reason: 'SENSITIVE_SITE' });
      chrome.runtime.sendMessage({ type: 'SCAN_BLOCKED', url: location.href });
      return true;
    }
    startScanPipeline();
    debouncedRescan();
    const results = scanPage();
    sendResponse({ ok: true, results });
    chrome.runtime.sendMessage({ type: 'SCAN_RESULT', results });
    return true;
  }
});