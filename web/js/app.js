/**
 * app.js
 * 雲端共同記帳 PWA 主控制器
 */

import {
  DEFAULT_MEMBERS,
  DEFAULT_CATEGORIES,
  getLocalTodayStr,
  getLocalYearMonth,
  generateTxId,
  parseSplits,
  roundMoney,
  computeSplitsForForm,
  computeBalancesAndSettlements,
  computeMonthlyStats,
} from './ledger-core.js';

import { compressReceiptImage, formatFileSize } from './image-utils.js';

import {
  BILL_SOURCE_LABELS,
  suggestCategoryForBill,
  reconcileBillsWithTransactions,
  parsePastedStatementText,
} from './reconcile-core.js';

import {
  loadLocalSnapshot,
  saveLocalSnapshot,
  enqueueOutboxItem,
  getOutboxItems,
  removeOutboxItems,
  cacheReceiptDataUrl,
  getCachedReceiptDataUrl,
} from './db.js';

import {
  loadConnectionConfig,
  saveConnectionConfig,
  validateGasUrl,
  callGasApi,
  decodeInviteToken,
  buildInviteLink,
} from './api.js';

const MEMBER_PALETTE = ['#0F766E', '#D97706', '#2563EB', '#DB2777', '#7C3AED', '#059669'];

function createDefaultGmailConfig() {
  return {
    query: '',
    defaultPayer: 'm1',
    maxThreads: 30,
    lastSyncAt: '',
    dailyTriggerEnabled: false,
  };
}

const state = {
  connection: loadConnectionConfig(),
  snapshot: {
    ledgerName: '我們的共同帳本',
    currency: 'TWD',
    syncVersion: 1,
    members: structuredCloneSafe(DEFAULT_MEMBERS),
    categories: structuredCloneSafe(DEFAULT_CATEGORIES),
    transactions: [],
    billItems: [],
    gmailConfig: createDefaultGmailConfig(),
  },
  outboxCount: 0,
  isSyncing: false,
  isSyncingGmail: false,
  activeTab: 'tab-entry',

  // 記帳表單狀態
  form: {
    editingTxId: null,
    type: 'expense',
    category: 'food',
    paidBy: 'm1',
    settleTo: 'm2',
    splitMode: 'default_ratio',
    selectedMemberIds: ['m1', 'm2'],
    exactMap: {},
    singleTargetId: 'm1',
    pendingReceipt: null, // { dataUrl, base64, mimeType, sizeBytes }
    existingReceiptFileId: '',
    existingReceiptUrl: '',
    removeExistingReceipt: false,
  },

  // 明細、對帳與統計篩選狀態
  historyMonth: getLocalYearMonth(),
  reconcileMonth: getLocalYearMonth(),
  reconcileFilter: 'pending',
  importingBillId: null,
  statsMonth: getLocalYearMonth(),
  statsPerspective: 'all',
};

function structuredCloneSafe(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function escapeHtml(str) {
  return String(str === undefined || str === null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function currencyLabel() {
  const c = state.snapshot.currency || 'TWD';
  return c === 'TWD' ? 'NT$' : c;
}

function formatAmount(num) {
  const n = roundMoney(Number(num || 0));
  return n.toLocaleString('zh-TW', {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

let toastTimer = null;
function showToast(msg, durationMs = 2800) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), durationMs);
}

function shiftYearMonth(ym, deltaMonths) {
  const base = /^\d{4}-\d{2}$/.test(ym) ? ym : getLocalYearMonth();
  const [y, m] = base.split('-').map(Number);
  const d = new Date(y, m - 1 + deltaMonths, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function getActiveMembers() {
  const list = (state.snapshot.members || []).filter((m) => m.active !== false);
  return list.length > 0 ? list : DEFAULT_MEMBERS;
}

function getMemberById(id) {
  return (state.snapshot.members || []).find((m) => m.member_id === id) || null;
}

function getCategoryById(id) {
  return (state.snapshot.categories || []).find((c) => c.cat_id === id) || null;
}

/* ==================== 啟動與初始化 ==================== */

async function bootstrapApp() {
  registerServiceWorker();

  // 載入本機快取
  const cached = await loadLocalSnapshot();
  if (cached && Array.isArray(cached.members) && Array.isArray(cached.categories)) {
    state.snapshot = {
      ledgerName: cached.ledgerName || '我們的共同帳本',
      currency: cached.currency || 'TWD',
      syncVersion: cached.syncVersion || 1,
      members: cached.members,
      categories: cached.categories,
      transactions: Array.isArray(cached.transactions) ? cached.transactions : [],
      billItems: Array.isArray(cached.billItems) ? cached.billItems : [],
      gmailConfig:
        cached.gmailConfig && typeof cached.gmailConfig === 'object'
          ? { ...createDefaultGmailConfig(), ...cached.gmailConfig }
          : createDefaultGmailConfig(),
    };
  }

  const outbox = await getOutboxItems();
  state.outboxCount = outbox.length;

  // 檢查網址是否帶有 `#connect=...` 邀請連結
  let autoImportedInvite = false;
  if (window.location.hash && window.location.hash.startsWith('#connect=')) {
    const decoded = decodeInviteToken(window.location.hash.slice(1));
    if (decoded) {
      state.connection = saveConnectionConfig({
        ...state.connection,
        apiUrl: decoded.apiUrl,
        passcode: decoded.passcode,
      });
      autoImportedInvite = true;
    }
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  resetEntryForm();
  bindDomEvents();
  renderAll();

  window.addEventListener('online', () => {
    if (state.connection.apiUrl && state.connection.passcode) {
      flushAndSync({ silent: true });
    }
  });

  if (state.connection.apiUrl && state.connection.passcode) {
    await flushAndSync({ silent: !autoImportedInvite });
    if (autoImportedInvite) {
      openSettingsModal();
      showToast('🎉 已自動匯入雲端帳本連線！請確認上方「這支 iPhone 是誰在使用」', 4200);
    }
  }
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

/* ==================== 雲端同步與離線佇列 ==================== */

async function flushAndSync({ silent = false } = {}) {
  if (state.isSyncing) return;
  if (!state.connection.apiUrl || !state.connection.passcode) {
    if (!silent) {
      openSettingsModal();
      showToast('請先設定 Google Apps Script 網址與帳本通行碼');
    }
    return;
  }

  state.isSyncing = true;
  renderHeader();

  try {
    const outboxItems = await getOutboxItems();
    let remoteSnapshot;

    if (outboxItems.length > 0) {
      remoteSnapshot = await callGasApi({
        apiUrl: state.connection.apiUrl,
        passcode: state.connection.passcode,
        action: 'batchSync',
        payload: { items: outboxItems },
      });
      await removeOutboxItems(outboxItems.map((x) => x.tx_id));
    } else {
      remoteSnapshot = await callGasApi({
        apiUrl: state.connection.apiUrl,
        passcode: state.connection.passcode,
        action: 'sync',
      });
    }

    // 合併最新雲端資料與同步期間可能剛新增的本機佇列
    await applyRemoteSnapshot(remoteSnapshot);

    if (!silent) {
      showToast('☁️ 已與 Google 試算表完成同步！');
    }
  } catch (err) {
    if (!silent) {
      showToast(`⚠️ ${err.message || '同步失敗'}`);
    }
  } finally {
    state.isSyncing = false;
    renderAll();
  }
}

async function applyRemoteSnapshot(remoteSnapshot) {
  if (!remoteSnapshot || typeof remoteSnapshot !== 'object') return;
  const remainingOutbox = await getOutboxItems();
  state.outboxCount = remainingOutbox.length;

  const mergedTxMap = new Map();
  for (const tx of remoteSnapshot.transactions || []) {
    mergedTxMap.set(tx.tx_id, tx);
  }
  for (const pending of remainingOutbox) {
    mergedTxMap.set(pending.tx_id, pending);
  }

  state.snapshot = {
    ledgerName: remoteSnapshot.ledgerName || state.snapshot.ledgerName,
    currency: remoteSnapshot.currency || state.snapshot.currency,
    syncVersion: remoteSnapshot.syncVersion || state.snapshot.syncVersion || 1,
    members:
      Array.isArray(remoteSnapshot.members) && remoteSnapshot.members.length > 0
        ? remoteSnapshot.members
        : state.snapshot.members,
    categories:
      Array.isArray(remoteSnapshot.categories) && remoteSnapshot.categories.length > 0
        ? remoteSnapshot.categories
        : state.snapshot.categories,
    transactions: Array.from(mergedTxMap.values()),
    billItems: Array.isArray(remoteSnapshot.billItems)
      ? remoteSnapshot.billItems
      : state.snapshot.billItems || [],
    gmailConfig:
      remoteSnapshot.gmailConfig && typeof remoteSnapshot.gmailConfig === 'object'
        ? { ...createDefaultGmailConfig(), ...remoteSnapshot.gmailConfig }
        : state.snapshot.gmailConfig || createDefaultGmailConfig(),
  };

  ensureValidCurrentMember();
  await saveLocalSnapshot(state.snapshot);
}

function ensureValidCurrentMember() {
  const active = getActiveMembers();
  if (!active.some((m) => m.member_id === state.connection.currentMemberId)) {
    state.connection = saveConnectionConfig({
      ...state.connection,
      currentMemberId: active[0].member_id,
    });
  }
  if (!state.form.editingTxId) {
    state.form.paidBy = state.connection.currentMemberId;
    const other = active.find((m) => m.member_id !== state.form.paidBy);
    state.form.settleTo = other ? other.member_id : active[0].member_id;
  }
}

/* ==================== 畫面渲染 ==================== */

function renderAll() {
  renderHeader();
  renderEntryTab();
  renderFilterOptions();
  renderHistoryTab();
  renderReconcileTab();
  renderSplitTab();
  renderStatsTab();
}

function renderHeader() {
  document.getElementById('header-ledger-name').textContent = state.snapshot.ledgerName || '雲端共同記帳';
  const me = getMemberById(state.connection.currentMemberId) || getActiveMembers()[0];
  document.getElementById('header-member-label').textContent = `目前身分：${me ? me.name : '未設定'}`;

  const pill = document.getElementById('btn-sync');
  const icon = document.getElementById('sync-icon');
  const text = document.getElementById('sync-text');
  pill.classList.remove('pending', 'synced');

  if (state.isSyncing) {
    pill.classList.add('pending');
    icon.textContent = '🔄';
    text.textContent = '同步中...';
  } else if (!state.connection.apiUrl || !state.connection.passcode) {
    icon.textContent = '📱';
    text.textContent = '本機試用（點此連雲端）';
  } else if (state.outboxCount > 0) {
    pill.classList.add('pending');
    icon.textContent = '⏳';
    text.textContent = `待同步 (${state.outboxCount})`;
  } else {
    pill.classList.add('synced');
    icon.textContent = '☁️';
    text.textContent = '雲端已同步';
  }
}

function renderEntryTab() {
  const f = state.form;
  const activeMembers = getActiveMembers();

  document.getElementById('entry-currency').textContent = currencyLabel();
  document.getElementById('entry-edit-banner').style.display = f.editingTxId ? 'flex' : 'none';
  document.getElementById('btn-delete-tx').style.display = f.editingTxId ? 'inline-block' : 'none';
  document.getElementById('btn-submit-tx').textContent = f.editingTxId ? '更新這筆帳務' : '儲存這一筆';

  // 切換類型按鈕
  document.querySelectorAll('.seg-btn[data-tx-type]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.txType === f.type);
  });

  // 分類區塊
  const catSec = document.getElementById('section-category');
  if (f.type === 'settle') {
    catSec.style.display = 'none';
  } else {
    catSec.style.display = 'block';
    const cats = (state.snapshot.categories || [])
      .filter((c) => c.type === f.type)
      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

    if (cats.length > 0 && !cats.some((c) => c.cat_id === f.category)) {
      f.category = cats[0].cat_id;
    }

    const grid = document.getElementById('category-grid');
    grid.innerHTML = cats
      .map(
        (c) => `
      <button type="button" class="cat-tile ${c.cat_id === f.category ? 'selected' : ''}" data-cat-id="${escapeHtml(c.cat_id)}">
        <span class="cat-icon">${escapeHtml(c.icon || '📦')}</span>
        <span class="cat-name">${escapeHtml(c.name)}</span>
      </button>`
      )
      .join('');
  }

  // 付款人標籤與按鈕
  document.getElementById('label-paid-by').textContent =
    f.type === 'settle'
      ? '誰付款（還款人）'
      : f.type === 'income'
      ? '收款／入帳成員'
      : '誰先付錢（墊付／刷卡人）';

  if (!activeMembers.some((m) => m.member_id === f.paidBy)) {
    f.paidBy = activeMembers[0].member_id;
  }

  document.getElementById('payer-chips').innerHTML = activeMembers
    .map(
      (m) => `
    <button type="button" class="chip ${m.member_id === f.paidBy ? 'selected' : ''}" data-payer-id="${escapeHtml(m.member_id)}">
      <span class="member-dot" style="background:${escapeHtml(m.color || '#0F766E')}"></span>
      <span>${escapeHtml(m.name)}</span>
    </button>`
    )
    .join('');

  // 結算收款人區塊
  const settleSec = document.getElementById('section-settle-to');
  if (f.type === 'settle') {
    settleSec.style.display = 'block';
    if (f.settleTo === f.paidBy || !activeMembers.some((m) => m.member_id === f.settleTo)) {
      const candidate = activeMembers.find((m) => m.member_id !== f.paidBy) || activeMembers[0];
      f.settleTo = candidate.member_id;
    }
    document.getElementById('receiver-chips').innerHTML = activeMembers
      .filter((m) => m.member_id !== f.paidBy)
      .map(
        (m) => `
      <button type="button" class="chip ${m.member_id === f.settleTo ? 'selected' : ''}" data-receiver-id="${escapeHtml(m.member_id)}">
        <span class="member-dot" style="background:${escapeHtml(m.color || '#D97706')}"></span>
        <span>${escapeHtml(m.name)}</span>
      </button>`
      )
      .join('');
  } else {
    settleSec.style.display = 'none';
  }

  // 分攤區塊
  const splitSec = document.getElementById('section-split');
  if (f.type === 'expense') {
    splitSec.style.display = 'block';
    document.querySelectorAll('#split-mode-chips .chip').forEach((btn) => {
      btn.classList.toggle('selected', btn.dataset.splitMode === f.splitMode);
    });
    renderSplitDetailBox();
  } else {
    splitSec.style.display = 'none';
  }

  // 收據預覽狀態
  const previewWrap = document.getElementById('receipt-preview-wrap');
  const previewImg = document.getElementById('receipt-preview-img');
  const previewInfo = document.getElementById('receipt-preview-info');

  if (f.pendingReceipt) {
    previewWrap.style.display = 'flex';
    previewImg.src = f.pendingReceipt.dataUrl;
    previewInfo.textContent = `新收據已壓縮（${formatFileSize(f.pendingReceipt.sizeBytes)}）`;
  } else if (f.existingReceiptFileId && !f.removeExistingReceipt) {
    previewWrap.style.display = 'flex';
    previewImg.src = './icons/icon-192.png';
    previewInfo.textContent = '已綁定雲端收據照片（點擊可預覽）';
  } else {
    previewWrap.style.display = 'none';
    previewImg.removeAttribute('src');
  }
}

function renderSplitDetailBox() {
  const f = state.form;
  const activeMembers = getActiveMembers();
  const amountVal = roundMoney(Number(document.getElementById('input-amount').value || 0));
  const box = document.getElementById('split-detail-area');

  if (f.splitMode === 'default_ratio') {
    const splits = computeSplitsForForm({
      type: 'expense',
      amount: amountVal || 100,
      splitMode: 'default_ratio',
      members: activeMembers,
    });
    const parts = activeMembers.map((m) => {
      const share = amountVal > 0 ? splits[m.member_id] || 0 : null;
      return `${escapeHtml(m.name)}（權重 ${m.default_weight}）${
        share !== null ? `：<b>${currencyLabel()} ${formatAmount(share)}</b>` : ''
      }`;
    });
    box.innerHTML = `<div style="color:var(--text-muted); margin-bottom:4px;">依帳本預設比例自動分攤：</div><div>${parts.join(' ／ ')}</div>`;
    return;
  }

  if (f.splitMode === 'equal') {
    if (!f.selectedMemberIds || f.selectedMemberIds.length === 0) {
      f.selectedMemberIds = activeMembers.map((m) => m.member_id);
    }
    const splits = computeSplitsForForm({
      type: 'expense',
      amount: amountVal,
      splitMode: 'equal',
      members: activeMembers,
      selectedMemberIds: f.selectedMemberIds,
    });

    box.innerHTML = `
      <div style="margin-bottom:8px; color:var(--text-muted);">點選這筆消費要參與平分的成員：</div>
      <div class="chip-row" style="margin-bottom:8px;">
        ${activeMembers
          .map((m) => {
            const checked = f.selectedMemberIds.includes(m.member_id);
            const shareText = amountVal > 0 && checked ? ` (${formatAmount(splits[m.member_id] || 0)})` : '';
            return `<button type="button" class="chip ${checked ? 'selected' : ''}" data-equal-member="${escapeHtml(m.member_id)}">
              ${checked ? '✓ ' : ''}${escapeHtml(m.name)}${shareText}
            </button>`;
          })
          .join('')}
      </div>
    `;
    return;
  }

  if (f.splitMode === 'self') {
    if (!activeMembers.some((m) => m.member_id === f.singleTargetId)) {
      f.singleTargetId = f.paidBy;
    }
    box.innerHTML = `
      <div style="margin-bottom:8px; color:var(--text-muted);">這筆屬於哪一位成員的個人開銷？（若由他人代墊仍會計入代墊欠款）：</div>
      <div class="chip-row" style="margin-bottom:0;">
        ${activeMembers
          .map(
            (m) => `
          <button type="button" class="chip ${m.member_id === f.singleTargetId ? 'selected' : ''}" data-self-member="${escapeHtml(m.member_id)}">
            ${escapeHtml(m.name)} 100%
          </button>`
          )
          .join('')}
      </div>
    `;
    return;
  }

  if (f.splitMode === 'exact') {
    const sumExact = roundMoney(
      activeMembers.reduce((acc, m) => acc + Number(f.exactMap[m.member_id] || 0), 0)
    );
    const diff = roundMoney(amountVal - sumExact);
    const diffHint =
      amountVal <= 0
        ? '請先輸入上方總金額'
        : Math.abs(diff) <= 0.01
        ? '<span style="color:var(--success); font-weight:700;">✓ 分攤總和與金額相符</span>'
        : diff > 0
        ? `<span style="color:var(--warning); font-weight:700;">尚差 ${currencyLabel()} ${formatAmount(diff)} 未分配</span>`
        : `<span style="color:var(--danger); font-weight:700;">超出總金額 ${currencyLabel()} ${formatAmount(-diff)}</span>`;

    box.innerHTML = `
      <div style="margin-bottom:8px;">${diffHint}</div>
      ${activeMembers
        .map(
          (m) => `
        <div class="exact-split-row">
          <span>${escapeHtml(m.name)}</span>
          <input
            type="number"
            inputmode="decimal"
            step="any"
            min="0"
            placeholder="0"
            data-exact-member="${escapeHtml(m.member_id)}"
            value="${f.exactMap[m.member_id] !== undefined ? escapeHtml(f.exactMap[m.member_id]) : ''}"
          />
        </div>`
        )
        .join('')}
    `;
  }
}

function renderFilterOptions() {
  const members = state.snapshot.members || [];
  const cats = state.snapshot.categories || [];

  const memSel = document.getElementById('filter-member');
  const prevMem = memSel.value || 'all';
  memSel.innerHTML =
    `<option value="all">👥 全部成員</option>` +
    members.map((m) => `<option value="${escapeHtml(m.member_id)}">${escapeHtml(m.name)}</option>`).join('');
  if ([...memSel.options].some((o) => o.value === prevMem)) memSel.value = prevMem;

  const catSel = document.getElementById('filter-category');
  const prevCat = catSel.value || 'all';
  catSel.innerHTML =
    `<option value="all">📂 全部分類</option>` +
    cats.map((c) => `<option value="${escapeHtml(c.cat_id)}">${escapeHtml(c.icon)} ${escapeHtml(c.name)}</option>`).join('');
  if ([...catSel.options].some((o) => o.value === prevCat)) catSel.value = prevCat;

  const perspSel = document.getElementById('stats-perspective');
  const prevPersp = state.statsPerspective || 'all';
  perspSel.innerHTML =
    `<option value="all">📊 視角：全體共同總支出</option>` +
    members
      .map((m) => `<option value="${escapeHtml(m.member_id)}">🙋 視角：${escapeHtml(m.name)} 實際負擔</option>`)
      .join('');
  if ([...perspSel.options].some((o) => o.value === prevPersp)) perspSel.value = prevPersp;
}

function renderHistoryTab() {
  document.getElementById('hist-month-label').textContent =
    state.historyMonth === 'all' ? '全部月份' : state.historyMonth;

  const memberFilter = document.getElementById('filter-member').value || 'all';
  const catFilter = document.getElementById('filter-category').value || 'all';
  const q = (document.getElementById('filter-search').value || '').trim().toLowerCase();

  const listEl = document.getElementById('history-list');
  const activeTxs = (state.snapshot.transactions || []).filter((tx) => {
    if (!tx || tx.status === 'deleted') return false;
    if (state.historyMonth !== 'all' && String(tx.date || '').slice(0, 7) !== state.historyMonth) {
      return false;
    }
    if (catFilter !== 'all' && tx.category !== catFilter) return false;
    if (memberFilter !== 'all') {
      const splits = parseSplits(tx.splits_json || tx.splits);
      if (tx.paid_by !== memberFilter && !splits[memberFilter]) return false;
    }
    if (q) {
      const cat = getCategoryById(tx.category);
      const payer = getMemberById(tx.paid_by);
      const hay = [
        tx.note || '',
        cat ? cat.name : tx.category,
        payer ? payer.name : tx.paid_by,
        String(tx.amount || ''),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  activeTxs.sort((a, b) => {
    const dCmp = String(b.date || '').localeCompare(String(a.date || ''));
    if (dCmp !== 0) return dCmp;
    return String(b.created_at || '').localeCompare(String(a.created_at || ''));
  });

  if (activeTxs.length === 0) {
    listEl.innerHTML = `<div class="empty-hint">這個篩選範圍尚無帳務紀錄 ✨</div>`;
    return;
  }

  // 依日期分組
  const groups = new Map();
  for (const tx of activeTxs) {
    const d = tx.date || '未知日期';
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(tx);
  }

  let html = '';
  for (const [dateStr, items] of groups.entries()) {
    const dayExpense = items
      .filter((t) => t.type === 'expense')
      .reduce((acc, t) => acc + Number(t.amount || 0), 0);

    html += `
      <div class="day-group">
        <div class="day-header">
          <span>${escapeHtml(dateStr)}</span>
          <span>當日支出 ${currencyLabel()} ${formatAmount(dayExpense)}</span>
        </div>
        ${items.map((tx) => renderTxItemHtml(tx)).join('')}
      </div>
    `;
  }
  listEl.innerHTML = html;
}

function renderTxItemHtml(tx) {
  const payer = getMemberById(tx.paid_by);
  const payerName = payer ? payer.name : tx.paid_by || '未知';
  const splits = parseSplits(tx.splits_json || tx.splits);

  let icon = '📦';
  let title = '';
  let sub = '';

  if (tx.type === 'settle') {
    icon = '🤝';
    const recvId = Object.keys(splits)[0] || '';
    const recv = getMemberById(recvId);
    const recvName = recv ? recv.name : recvId;
    title = `${payerName} 還款給 ${recvName}`;
    sub = tx.note || '分帳結算沖銷';
  } else {
    const cat = getCategoryById(tx.category);
    icon = cat ? cat.icon : tx.type === 'income' ? '💰' : '📦';
    title = tx.note ? tx.note : cat ? cat.name : '未分類';
    const splitSummary = Object.entries(splits)
      .map(([mId, val]) => {
        const m = getMemberById(mId);
        return `${m ? m.name : mId} ${formatAmount(val)}`;
      })
      .join('、');
    sub = `${cat ? cat.name + ' · ' : ''}${payerName}先付${splitSummary ? `（分攤：${splitSummary}）` : ''}`;
  }

  const hasReceipt = Boolean(tx.receipt_file_id || tx._hasLocalReceipt);
  const signPrefix = tx.type === 'income' ? '+' : '';

  return `
    <div class="tx-item" data-edit-tx="${escapeHtml(tx.tx_id)}">
      <div class="tx-emoji">${escapeHtml(icon)}</div>
      <div class="tx-body">
        <div class="tx-title-row">
          <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(title)}</span>
          ${
            hasReceipt
              ? `<button type="button" class="badge-mini" data-view-receipt="${escapeHtml(tx.tx_id)}" title="預覽收據照片">🧾 收據</button>`
              : ''
          }
        </div>
        <div class="tx-sub">${escapeHtml(sub)}</div>
      </div>
      <div class="tx-amount-col">
        <div class="tx-amount ${escapeHtml(tx.type)}">${signPrefix}${currencyLabel()} ${formatAmount(tx.amount)}</div>
      </div>
    </div>
  `;
}

function formatLastSyncLabel(isoStr) {
  if (!isoStr) return '上次同步：尚未同步';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return `上次同步：${isoStr}`;
  return `上次同步：${d.toLocaleString('zh-TW', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })}`;
}

function renderBillSourceAccountBadge(bill) {
  const sourceAcc = bill && bill.source_account ? String(bill.source_account).trim() : '';
  if (!sourceAcc || sourceAcc === 'main') return '';
  return `<span class="badge-source">📬 ${escapeHtml(sourceAcc)}</span>`;
}

function renderBillHeaderHtml(bill, extraBadgeHtml = '') {
  const srcMeta = BILL_SOURCE_LABELS[bill.source_type] || BILL_SOURCE_LABELS.other;
  const sourceAccountBadge = renderBillSourceAccountBadge(bill);
  const pdfBadge = bill.has_pdf_attachment
    ? '<span class="badge-pdf">📎 含PDF</span>'
    : '';
  const issuerPart = bill.issuer ? `${escapeHtml(bill.issuer)} · ` : '';

  return `
    <div class="reconcile-bill-top">
      <div style="min-width:0; flex:1;">
        <div class="reconcile-badges">
          <span class="badge-source">${escapeHtml(srcMeta.icon)} ${escapeHtml(srcMeta.label)}</span>
          ${sourceAccountBadge}
          ${pdfBadge}
          ${extraBadgeHtml}
        </div>
        <div class="reconcile-merchant">${escapeHtml(bill.merchant || bill.gmail_subject || '未命名消費')}</div>
        <div class="reconcile-meta">${issuerPart}${escapeHtml(bill.bill_date || '')}</div>
      </div>
      <div class="reconcile-amount">${currencyLabel()} ${formatAmount(bill.amount)}</div>
    </div>
  `;
}

function renderReconcileTab() {
  const billItems = state.snapshot.billItems || [];
  const txs = state.snapshot.transactions || [];

  // 更新底部導覽待處理徽章（跨全月份計算）
  const allResult = reconcileBillsWithTransactions(billItems, txs, { month: 'all' });
  const badgeEl = document.getElementById('nav-reconcile-badge');
  const totalPending = allResult.summary.pendingCount;
  if (totalPending > 0) {
    badgeEl.textContent = totalPending > 99 ? '99+' : String(totalPending);
    badgeEl.style.display = 'inline-block';
  } else {
    badgeEl.style.display = 'none';
  }

  document.getElementById('reconcile-month-label').textContent =
    state.reconcileMonth === 'all' ? '全部月份' : state.reconcileMonth;

  const syncBtn = document.getElementById('btn-sync-gmail');
  syncBtn.disabled = state.isSyncingGmail;
  syncBtn.textContent = state.isSyncingGmail ? '🔄 同步 Gmail 帳單中...' : '📧 同步 Gmail 帳單';

  const gmailCfg = state.snapshot.gmailConfig || createDefaultGmailConfig();
  document.getElementById('reconcile-last-sync').textContent = formatLastSyncLabel(gmailCfg.lastSyncAt);

  const result = reconcileBillsWithTransactions(billItems, txs, { month: state.reconcileMonth });
  const { summary } = result;

  document.getElementById('reconcile-summary-bar').innerHTML = `
    <div class="reconcile-stat-cell">
      <div class="reconcile-stat-num ${summary.pendingCount > 0 ? 'warn' : ''}">${summary.pendingCount}</div>
      <div class="reconcile-stat-label">待處理</div>
    </div>
    <div class="reconcile-stat-cell">
      <div class="reconcile-stat-num">${summary.suggestedCount}</div>
      <div class="reconcile-stat-label">配對建議</div>
    </div>
    <div class="reconcile-stat-cell">
      <div class="reconcile-stat-num ${summary.missingCount > 0 ? 'warn' : ''}">${summary.missingCount}</div>
      <div class="reconcile-stat-label">漏記待補登</div>
    </div>
    <div class="reconcile-stat-cell">
      <div class="reconcile-stat-num ${summary.reconciledCount > 0 ? 'ok' : ''}">${summary.reconciledCount}</div>
      <div class="reconcile-stat-label">已完成</div>
    </div>
    <div class="reconcile-summary-total">
      <span>帳單共 ${summary.totalBills} 筆</span>
      <span>帳單總額 <b>${currencyLabel()} ${formatAmount(summary.totalBillAmount)}</b></span>
    </div>
  `;

  const filterCounts = {
    pending: summary.pendingCount,
    reconciled: summary.reconciledCount,
    ignored: summary.ignoredCount,
    ledger_only: result.unmatchedLedgerTxs.length,
  };
  const filterNames = {
    pending: '待處理',
    reconciled: '已完成',
    ignored: '已略過',
    ledger_only: '帳本未對到',
  };
  document.querySelectorAll('#reconcile-filter-pills .filter-pill').forEach((btn) => {
    const key = btn.dataset.reconcileFilter;
    btn.classList.toggle('active', key === state.reconcileFilter);
    if (filterNames[key] !== undefined) {
      btn.textContent = `${filterNames[key]} (${filterCounts[key] || 0})`;
    }
  });

  const listEl = document.getElementById('reconcile-list');

  if (state.reconcileFilter === 'pending') {
    if (result.suggestedMatches.length === 0 && result.missingInLedger.length === 0) {
      listEl.innerHTML = `<div class="empty-hint">這個範圍沒有待處理的帳單 ✨<br/>可點擊上方「同步 Gmail 帳單」或「貼上帳單文字」匯入</div>`;
      return;
    }

    const suggestedHtml = result.suggestedMatches
      .map(({ bill, candidateTx, dateDiffDays }) => {
        const cat = getCategoryById(candidateTx.category);
        const payer = getMemberById(candidateTx.paid_by);
        const diffLabel = dateDiffDays === 0 ? '同日' : `差 ${Math.round(dateDiffDays)} 天`;
        return `
          <div class="reconcile-card matched-suggestion">
            ${renderBillHeaderHtml(bill, '<span class="badge-mini">💡 配對建議</span>')}
            <div class="reconcile-candidate-box">
              <div class="reconcile-candidate-title">帳本候選交易（${escapeHtml(diffLabel)}）</div>
              <div style="font-weight:600;">
                ${escapeHtml(cat ? cat.icon : '📦')} ${escapeHtml(cat ? cat.name : candidateTx.category || '未分類')}
                ${candidateTx.note ? `· ${escapeHtml(candidateTx.note)}` : ''}
              </div>
              <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">
                ${escapeHtml(candidateTx.date || '')} · ${escapeHtml(payer ? payer.name : candidateTx.paid_by || '未知')}先付 · ${currencyLabel()} ${formatAmount(candidateTx.amount)}
              </div>
            </div>
            <div class="reconcile-actions-bar">
              <button type="button" class="reconcile-btn-sm primary" data-bill-action="match" data-bill-id="${escapeHtml(bill.bill_id)}" data-tx-id="${escapeHtml(candidateTx.tx_id)}">✅ 確認配對</button>
              <button type="button" class="reconcile-btn-sm soft-primary" data-bill-action="open-import" data-bill-id="${escapeHtml(bill.bill_id)}">➕ 當漏記補登</button>
              <button type="button" class="reconcile-btn-sm danger" data-bill-action="ignore" data-bill-id="${escapeHtml(bill.bill_id)}">🚫 略過</button>
            </div>
          </div>
        `;
      })
      .join('');

    const missingHtml = result.missingInLedger
      .map((bill) => `
        <div class="reconcile-card missing-ledger">
          ${renderBillHeaderHtml(bill, '<span class="badge-pdf">⚠️ 漏記待補登</span>')}
          <div class="reconcile-actions-bar">
            <button type="button" class="reconcile-btn-sm primary" data-bill-action="open-import" data-bill-id="${escapeHtml(bill.bill_id)}">➕ 一鍵補登進帳本</button>
            <button type="button" class="reconcile-btn-sm danger" data-bill-action="ignore" data-bill-id="${escapeHtml(bill.bill_id)}">🚫 略過</button>
          </div>
        </div>
      `)
      .join('');

    listEl.innerHTML = suggestedHtml + missingHtml;
    return;
  }

  if (state.reconcileFilter === 'reconciled') {
    if (result.reconciled.length === 0) {
      listEl.innerHTML = `<div class="empty-hint">這個範圍尚無已完成對帳的帳單</div>`;
      return;
    }

    listEl.innerHTML = result.reconciled
      .map(({ bill, linkedTx }) => {
        const statusLabel = bill.status === 'imported' ? '✅ 已補登' : '✅ 已配對';
        let linkedHtml = '';
        if (linkedTx) {
          const cat = getCategoryById(linkedTx.category);
          const payer = getMemberById(linkedTx.paid_by);
          linkedHtml = `
            <div class="reconcile-candidate-box" style="border-style:solid; border-color:var(--border);">
              <div class="reconcile-candidate-title" style="color:var(--success);">對應帳本紀錄</div>
              <div style="font-weight:600;">
                ${escapeHtml(cat ? cat.icon : '📦')} ${escapeHtml(cat ? cat.name : linkedTx.category || '未分類')}
                ${linkedTx.note ? `· ${escapeHtml(linkedTx.note)}` : ''}
              </div>
              <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">
                ${escapeHtml(linkedTx.date || '')} · ${escapeHtml(payer ? payer.name : linkedTx.paid_by || '未知')}先付 · ${currencyLabel()} ${formatAmount(linkedTx.amount)}
              </div>
            </div>
          `;
        } else if (bill.matched_tx_id) {
          linkedHtml = `<div class="reconcile-meta" style="margin-top:6px;">對應交易 ID：${escapeHtml(bill.matched_tx_id)}</div>`;
        }

        return `
          <div class="reconcile-card reconciled-done">
            ${renderBillHeaderHtml(bill, `<span class="badge-status-ok">${statusLabel}</span>`)}
            ${linkedHtml}
            <div class="reconcile-actions-bar">
              <button type="button" class="reconcile-btn-sm" data-bill-action="reopen" data-bill-id="${escapeHtml(bill.bill_id)}">↩️ 取消對帳</button>
            </div>
          </div>
        `;
      })
      .join('');
    return;
  }

  if (state.reconcileFilter === 'ignored') {
    if (result.ignored.length === 0) {
      listEl.innerHTML = `<div class="empty-hint">這個範圍沒有已略過的帳單</div>`;
      return;
    }

    listEl.innerHTML = result.ignored
      .map((bill) => `
        <div class="reconcile-card">
          ${renderBillHeaderHtml(bill, '<span class="badge-source">🚫 已略過</span>')}
          <div class="reconcile-actions-bar">
            <button type="button" class="reconcile-btn-sm soft-primary" data-bill-action="reopen" data-bill-id="${escapeHtml(bill.bill_id)}">↩️ 恢復待處理</button>
          </div>
        </div>
      `)
      .join('');
    return;
  }

  // ledger_only：帳本有記但未對到任何帳單的支出
  const unmatchedTxs = [...result.unmatchedLedgerTxs].sort((a, b) =>
    String(b.date || '').localeCompare(String(a.date || ''))
  );
  if (unmatchedTxs.length === 0) {
    listEl.innerHTML = `<div class="empty-hint">這個範圍的帳本支出皆已對到帳單 ✨</div>`;
    return;
  }

  listEl.innerHTML = `
    <div style="font-size:12px; color:var(--text-muted); padding:0 4px 8px;">
      以下為尚未配對帳單的帳本支出（例如現金消費），點擊任一筆可編輯：
    </div>
    ${unmatchedTxs.map((tx) => renderTxItemHtml(tx)).join('')}
  `;
}

function renderSplitTab() {
  const { memberBalances, settlements } = computeBalancesAndSettlements(
    state.snapshot.transactions,
    state.snapshot.members
  );

  const sugEl = document.getElementById('settlement-suggestions');
  if (settlements.length === 0) {
    sugEl.innerHTML = `<div class="empty-hint" style="padding:14px;">🎉 目前所有成員帳目已結清，互不相欠！</div>`;
  } else {
    sugEl.innerHTML = settlements
      .map(
        (s) => `
      <div class="settle-card-item">
        <div>
          <div style="font-weight:700; font-size:15px;">
            ${escapeHtml(s.from_name)} ➡️ ${escapeHtml(s.to_name)}
          </div>
          <div style="font-size:13px; color:var(--primary); font-weight:800; margin-top:2px;">
            應付 ${currencyLabel()} ${formatAmount(s.amount)}
          </div>
        </div>
        <button
          type="button"
          class="primary-btn"
          style="width:auto; padding:8px 14px; font-size:13px;"
          data-quick-settle-from="${escapeHtml(s.from_id)}"
          data-quick-settle-to="${escapeHtml(s.to_id)}"
          data-quick-settle-amt="${escapeHtml(s.amount)}"
        >一鍵結算</button>
      </div>`
      )
      .join('');
  }

  const balEl = document.getElementById('member-balances-list');
  balEl.innerHTML = memberBalances
    .map((b) => {
      const net = b.netBalance;
      const netLabel =
        Math.abs(net) <= 0.01
          ? `<span style="color:var(--text-muted); font-weight:700;">已結清 0</span>`
          : net > 0
          ? `<span class="net-pos">應收 +${currencyLabel()} ${formatAmount(net)}</span>`
          : `<span class="net-neg">應付 -${currencyLabel()} ${formatAmount(-net)}</span>`;

      return `
        <div class="balance-row">
          <div>
            <div style="font-weight:700; display:flex; align-items:center; gap:6px;">
              <span class="member-dot" style="background:${escapeHtml(b.color)}"></span>
              <span>${escapeHtml(b.name)}</span>
            </div>
            <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">
              累計墊付 ${formatAmount(b.totalPaid)} · 累計應分攤 ${formatAmount(b.totalShare)}
            </div>
          </div>
          <div>${netLabel}</div>
        </div>
      `;
    })
    .join('');
}

function renderStatsTab() {
  document.getElementById('stats-month-label').textContent = state.statsMonth;

  const stats = computeMonthlyStats({
    transactions: state.snapshot.transactions,
    categories: state.snapshot.categories,
    yearMonth: state.statsMonth,
    perspectiveMemberId: state.statsPerspective,
    members: state.snapshot.members,
  });

  const summaryCard = document.getElementById('stats-summary-card');
  const budgetPct = stats.budgetUsedPct !== null ? Math.min(stats.budgetUsedPct, 100) : 0;
  const barClass =
    stats.budgetUsedPct === null
      ? ''
      : stats.budgetUsedPct > 100
      ? 'over'
      : stats.budgetUsedPct >= 80
      ? 'warn'
      : '';

  summaryCard.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:baseline; margin-bottom:8px;">
      <div>
        <div style="font-size:12px; color:var(--text-muted);">本月總支出</div>
        <div style="font-size:28px; font-weight:800;">${currencyLabel()} ${formatAmount(stats.totalExpense)}</div>
      </div>
      <div style="text-align:right;">
        <div style="font-size:12px; color:var(--text-muted);">本月收入</div>
        <div style="font-size:16px; font-weight:700; color:var(--success);">+${currencyLabel()} ${formatAmount(stats.totalIncome)}</div>
      </div>
    </div>
    ${
      stats.totalMonthlyBudget > 0
        ? `
      <div style="font-size:12px; display:flex; justify-content:space-between; color:var(--text-muted);">
        <span>月預算 ${currencyLabel()} ${formatAmount(stats.totalMonthlyBudget)}</span>
        <span>已用 ${stats.budgetUsedPct}%（剩餘 ${currencyLabel()} ${formatAmount(stats.totalMonthlyBudget - stats.totalExpense)}）</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill ${barClass}" style="width:${budgetPct}%"></div>
      </div>`
        : `<div style="font-size:12px; color:var(--text-muted);">尚未設定分類月預算（可至右上角 ⚙️ 設定）</div>`
    }
  `;

  const catListEl = document.getElementById('stats-category-list');
  if (stats.categoryBreakdown.length === 0) {
    catListEl.innerHTML = `<div class="empty-hint" style="padding:14px;">本月尚無支出紀錄</div>`;
    return;
  }

  catListEl.innerHTML = stats.categoryBreakdown
    .map((c) => {
      const pctWidth = c.budget > 0 ? Math.min((c.spent / c.budget) * 100, 100) : c.sharePct;
      const cls =
        c.budget > 0
          ? c.spent > c.budget
            ? 'over'
            : c.spent >= c.budget * 0.8
            ? 'warn'
            : ''
          : '';
      const subRight =
        c.budget > 0
          ? `${formatAmount(c.spent)} / 預算 ${formatAmount(c.budget)} (${c.budgetPct}%)`
          : `${currencyLabel()} ${formatAmount(c.spent)} (佔 ${c.sharePct}%)`;

      return `
        <div style="margin-bottom:12px;">
          <div style="display:flex; justify-content:space-between; font-size:14px; font-weight:600;">
            <span>${escapeHtml(c.icon)} ${escapeHtml(c.name)}</span>
            <span>${subRight}</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill ${cls}" style="width:${pctWidth}%"></div>
          </div>
        </div>
      `;
    })
    .join('');
}

/* ==================== 表單操作與儲存 ==================== */

function resetEntryForm() {
  const active = getActiveMembers();
  const meId = active.some((m) => m.member_id === state.connection.currentMemberId)
    ? state.connection.currentMemberId
    : active[0].member_id;
  const other = active.find((m) => m.member_id !== meId) || active[0];

  state.form = {
    editingTxId: null,
    type: 'expense',
    category: 'food',
    paidBy: meId,
    settleTo: other.member_id,
    splitMode: 'default_ratio',
    selectedMemberIds: active.map((m) => m.member_id),
    exactMap: {},
    singleTargetId: meId,
    pendingReceipt: null,
    existingReceiptFileId: '',
    existingReceiptUrl: '',
    removeExistingReceipt: false,
  };

  const amtEl = document.getElementById('input-amount');
  const dateEl = document.getElementById('input-date');
  const noteEl = document.getElementById('input-note');
  const fileEl = document.getElementById('input-receipt-file');

  if (amtEl) amtEl.value = '';
  if (dateEl) dateEl.value = getLocalTodayStr();
  if (noteEl) noteEl.value = '';
  if (fileEl) fileEl.value = '';
}

function loadTxIntoForm(txId) {
  const tx = (state.snapshot.transactions || []).find((t) => t.tx_id === txId);
  if (!tx) return;

  const splits = parseSplits(tx.splits_json || tx.splits);
  const splitKeys = Object.keys(splits);

  state.form = {
    editingTxId: tx.tx_id,
    type: tx.type || 'expense',
    category: tx.category || 'food',
    paidBy: tx.paid_by || state.connection.currentMemberId,
    settleTo: tx.type === 'settle' && splitKeys[0] ? splitKeys[0] : 'm2',
    splitMode: tx.split_mode || 'default_ratio',
    selectedMemberIds: splitKeys.length > 0 ? splitKeys : getActiveMembers().map((m) => m.member_id),
    exactMap: { ...splits },
    singleTargetId: splitKeys[0] || tx.paid_by,
    pendingReceipt: null,
    existingReceiptFileId: tx.receipt_file_id || '',
    existingReceiptUrl: tx.receipt_url || '',
    removeExistingReceipt: false,
  };

  document.getElementById('input-amount').value = tx.amount || '';
  document.getElementById('input-date').value = tx.date || getLocalTodayStr();
  document.getElementById('input-note').value = tx.note || '';

  switchTab('tab-entry');
  renderEntryTab();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function handleSaveTransaction() {
  const f = state.form;
  const amount = roundMoney(Number(document.getElementById('input-amount').value || 0));
  if (amount <= 0) {
    showToast('請輸入大於 0 的金額');
    document.getElementById('input-amount').focus();
    return;
  }

  const activeMembers = getActiveMembers();
  if (f.type === 'settle' && f.paidBy === f.settleTo) {
    showToast('還款人與收款人不能相同');
    return;
  }

  if (f.type === 'expense' && f.splitMode === 'equal' && f.selectedMemberIds.length === 0) {
    showToast('請至少勾選一位參與均分的成員');
    return;
  }

  const splits = computeSplitsForForm({
    type: f.type,
    amount,
    splitMode: f.splitMode,
    members: activeMembers,
    selectedMemberIds: f.selectedMemberIds,
    exactMap: f.exactMap,
    singleTargetId: f.singleTargetId,
    settleReceiverId: f.settleTo,
  });

  const splitSum = roundMoney(Object.values(splits).reduce((a, b) => a + b, 0));
  if (Math.abs(splitSum - amount) > 0.02) {
    showToast(`分攤金額總和 (${formatAmount(splitSum)}) 必須等於總金額 (${formatAmount(amount)})`);
    return;
  }

  const nowIso = new Date().toISOString();
  const isEditing = Boolean(f.editingTxId);
  const existingTx = isEditing
    ? (state.snapshot.transactions || []).find((t) => t.tx_id === f.editingTxId)
    : null;

  const txId = isEditing ? f.editingTxId : generateTxId();
  const dateStr = document.getElementById('input-date').value || getLocalTodayStr();
  const noteStr = (document.getElementById('input-note').value || '').trim();

  const txRecord = {
    tx_id: txId,
    status: 'active',
    date: dateStr,
    type: f.type,
    amount,
    category: f.type === 'settle' ? 'settle' : f.category,
    paid_by: f.paidBy,
    split_mode: f.type === 'expense' ? f.splitMode : f.type,
    splits_json: JSON.stringify(splits),
    note: noteStr,
    receipt_file_id: f.removeExistingReceipt ? '' : f.existingReceiptFileId,
    receipt_url: f.removeExistingReceipt ? '' : f.existingReceiptUrl,
    created_by: existingTx ? existingTx.created_by : state.connection.currentMemberId,
    created_at: existingTx ? existingTx.created_at : nowIso,
    updated_at: nowIso,
    _hasLocalReceipt: Boolean(f.pendingReceipt),
  };

  if (f.pendingReceipt) {
    await cacheReceiptDataUrl(txId, f.pendingReceipt.dataUrl);
  }

  // 更新本機狀態
  const idx = state.snapshot.transactions.findIndex((t) => t.tx_id === txId);
  if (idx >= 0) state.snapshot.transactions[idx] = txRecord;
  else state.snapshot.transactions.push(txRecord);

  await saveLocalSnapshot(state.snapshot);

  // 寫入離線同步佇列
  const outboxPayload = {
    ...txRecord,
    remove_receipt: f.removeExistingReceipt,
  };
  if (f.pendingReceipt) {
    outboxPayload.receipt_base64 = f.pendingReceipt.base64;
    outboxPayload.receipt_mime = f.pendingReceipt.mimeType;
  }

  await enqueueOutboxItem(outboxPayload);
  state.outboxCount = (await getOutboxItems()).length;

  resetEntryForm();
  renderAll();
  showToast(isEditing ? '✅ 已更新帳務紀錄' : '✅ 已儲存這筆帳務');

  if (state.connection.apiUrl && state.connection.passcode && navigator.onLine !== false) {
    flushAndSync({ silent: true });
  }
}

async function handleDeleteEditingTx() {
  const txId = state.form.editingTxId;
  if (!txId) return;
  if (!window.confirm('確定要刪除這筆帳務紀錄嗎？')) return;

  const existing = state.snapshot.transactions.find((t) => t.tx_id === txId);
  if (!existing) return;

  const deletedRecord = {
    ...existing,
    status: 'deleted',
    updated_at: new Date().toISOString(),
  };

  const idx = state.snapshot.transactions.findIndex((t) => t.tx_id === txId);
  if (idx >= 0) state.snapshot.transactions[idx] = deletedRecord;

  await saveLocalSnapshot(state.snapshot);
  await enqueueOutboxItem(deletedRecord);
  state.outboxCount = (await getOutboxItems()).length;

  resetEntryForm();
  renderAll();
  showToast('🗑️ 已刪除該筆紀錄');

  if (state.connection.apiUrl && state.connection.passcode && navigator.onLine !== false) {
    flushAndSync({ silent: true });
  }
}

/* ==================== 收據燈箱檢視 ==================== */

async function openReceiptViewer(txId) {
  const tx = (state.snapshot.transactions || []).find((t) => t.tx_id === txId);
  if (!tx) return;

  const modal = document.getElementById('modal-receipt');
  const loadingEl = document.getElementById('receipt-modal-loading');
  const imgEl = document.getElementById('receipt-modal-img');
  const linkEl = document.getElementById('receipt-drive-link');

  modal.classList.add('open');
  imgEl.style.display = 'none';
  loadingEl.style.display = 'block';
  loadingEl.textContent = '正在載入收據影像...';

  if (tx.receipt_url) {
    linkEl.href = tx.receipt_url;
    linkEl.style.display = 'inline';
  } else {
    linkEl.style.display = 'none';
  }

  // 先找本機快取（以 file_id 或 tx_id 查詢）
  const localByFile = tx.receipt_file_id ? await getCachedReceiptDataUrl(tx.receipt_file_id) : null;
  const localByTx = await getCachedReceiptDataUrl(tx.tx_id);
  const cachedUrl = localByFile || localByTx;

  if (cachedUrl) {
    loadingEl.style.display = 'none';
    imgEl.src = cachedUrl;
    imgEl.style.display = 'block';
    return;
  }

  if (!tx.receipt_file_id || !state.connection.apiUrl || !state.connection.passcode) {
    loadingEl.textContent = '目前處於離線或尚未同步雲端收據';
    return;
  }

  try {
    const res = await callGasApi({
      apiUrl: state.connection.apiUrl,
      passcode: state.connection.passcode,
      action: 'getReceiptImage',
      payload: { fileId: tx.receipt_file_id },
    });
    const dataUrl = `data:${res.mimeType || 'image/jpeg'};base64,${res.base64}`;
    await cacheReceiptDataUrl(tx.receipt_file_id, dataUrl);
    loadingEl.style.display = 'none';
    imgEl.src = dataUrl;
    imgEl.style.display = 'block';
  } catch (err) {
    loadingEl.textContent = `載入雲端收據失敗：${err.message}`;
  }
}

/* ==================== 設定 Modal 管理 ==================== */

function openSettingsModal() {
  const modal = document.getElementById('modal-settings');
  document.getElementById('cfg-api-url').value = state.connection.apiUrl || '';
  document.getElementById('cfg-passcode').value = state.connection.passcode || '';
  document.getElementById('cfg-ledger-name').value = state.snapshot.ledgerName || '';
  const gmailCfg = state.snapshot.gmailConfig || createDefaultGmailConfig();
  document.getElementById('cfg-gmail-query').value = gmailCfg.query || '';

  renderSettingsEditors();
  modal.classList.add('open');
}

function getDefaultRelayLabel(memberId) {
  const m = getMemberById(memberId);
  return m && m.name ? `${m.name} Gmail` : '副信箱';
}

function toSafeJsStringLiteral(val) {
  return JSON.stringify(String(val === undefined || val === null ? '' : val))
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function replaceRelayConfigField(source, key, value) {
  const pattern = new RegExp(`(\\b${key}\\s*:\\s*)(['"])(?:\\\\[\\s\\S]|(?!\\2)[\\s\\S])*?\\2`);
  const literal = toSafeJsStringLiteral(value);
  return source.replace(pattern, (_match, prefix) => `${prefix}${literal}`);
}

function buildRelayScriptFromTemplate(
  templateText,
  { apiUrl, passcode, ownerMemberId, sourceAccount, gmailQuery }
) {
  let code = String(templateText || '');
  if (apiUrl) code = replaceRelayConfigField(code, 'MAIN_API_URL', apiUrl);
  if (passcode) code = replaceRelayConfigField(code, 'PASSCODE', passcode);
  if (ownerMemberId) code = replaceRelayConfigField(code, 'OWNER_MEMBER_ID', ownerMemberId);
  if (sourceAccount) code = replaceRelayConfigField(code, 'SOURCE_ACCOUNT', sourceAccount);
  if (gmailQuery) code = replaceRelayConfigField(code, 'GMAIL_QUERY', gmailQuery);
  return code;
}

function renderSettingsEditors() {
  const activeMembers = getActiveMembers();
  const meSel = document.getElementById('select-my-member');
  meSel.innerHTML = activeMembers
    .map(
      (m) =>
        `<option value="${escapeHtml(m.member_id)}" ${
          m.member_id === state.connection.currentMemberId ? 'selected' : ''
        }>${escapeHtml(m.name)}</option>`
    )
    .join('');

  const gmailCfg = state.snapshot.gmailConfig || createDefaultGmailConfig();
  const defaultPayerSel = document.getElementById('cfg-gmail-default-payer');
  const preferredPayer = activeMembers.some((m) => m.member_id === gmailCfg.defaultPayer)
    ? gmailCfg.defaultPayer
    : activeMembers[0].member_id;
  defaultPayerSel.innerHTML = activeMembers
    .map(
      (m) =>
        `<option value="${escapeHtml(m.member_id)}" ${
          m.member_id === preferredPayer ? 'selected' : ''
        }>${escapeHtml(m.name)}</option>`
    )
    .join('');

  const relayMemberSel = document.getElementById('cfg-relay-member');
  const prevRelayMember = relayMemberSel.value;
  const fallbackRelayMember =
    activeMembers.find((m) => m.member_id === 'm2') || activeMembers[1] || activeMembers[0];
  const preferredRelayMember =
    prevRelayMember && activeMembers.some((m) => m.member_id === prevRelayMember)
      ? prevRelayMember
      : fallbackRelayMember.member_id;
  relayMemberSel.innerHTML = activeMembers
    .map(
      (m) =>
        `<option value="${escapeHtml(m.member_id)}" ${
          m.member_id === preferredRelayMember ? 'selected' : ''
        }>${escapeHtml(m.name)}</option>`
    )
    .join('');

  const relayLabelInput = document.getElementById('cfg-relay-label');
  const currentRelayLabel = relayLabelInput.value.trim();
  if (!currentRelayLabel || currentRelayLabel === (relayLabelInput.dataset.lastAutoLabel || '')) {
    const autoLabel = getDefaultRelayLabel(preferredRelayMember);
    relayLabelInput.value = autoLabel;
    relayLabelInput.dataset.lastAutoLabel = autoLabel;
  }

  const triggerStatusEl = document.getElementById('cfg-gmail-trigger-status');
  const triggerBadge = gmailCfg.dailyTriggerEnabled
    ? '<span style="color:var(--success); font-weight:700;">✅ 每日自動排程：已啟用（每日上午 8 點）</span>'
    : '<span style="color:var(--text-muted); font-weight:700;">⏸️ 每日自動排程：未啟用</span>';
  triggerStatusEl.innerHTML = `${triggerBadge}<br/>如需開啟或取消自動讀取，請至試算表「擴充功能 &gt; Apps Script」執行 <code>setupGmailDailyTrigger</code> 或 <code>removeGmailDailyTrigger</code>。`;

  const memEditor = document.getElementById('cfg-members-editor');
  memEditor.innerHTML = (state.snapshot.members || [])
    .map(
      (m, idx) => `
    <div class="config-item-row" data-cfg-member-idx="${idx}">
      <input type="color" value="${escapeHtml(m.color || '#0F766E')}" class="cfg-mem-color" style="width:36px; height:36px; border:none; background:none; padding:0;" />
      <input type="text" class="text-input cfg-mem-name" value="${escapeHtml(m.name)}" placeholder="成員名稱" style="flex:1;" />
      <input type="number" class="text-input cfg-mem-weight" value="${escapeHtml(m.default_weight)}" min="0" step="0.5" title="預設分攤權重" style="width:76px; text-align:center;" />
    </div>`
    )
    .join('');

  const catEditor = document.getElementById('cfg-categories-editor');
  const expCats = (state.snapshot.categories || []).filter((c) => c.type === 'expense');
  catEditor.innerHTML = expCats
    .map(
      (c) => `
    <div class="config-item-row" data-cfg-cat-id="${escapeHtml(c.cat_id)}">
      <input type="text" class="text-input cfg-cat-icon" value="${escapeHtml(c.icon || '📦')}" style="width:48px; text-align:center; padding:8px 4px;" />
      <input type="text" class="text-input cfg-cat-name" value="${escapeHtml(c.name)}" style="flex:1;" />
      <input type="number" class="text-input cfg-cat-budget" value="${escapeHtml(c.monthly_budget || 0)}" min="0" step="500" placeholder="月預算" style="width:105px; text-align:right;" />
    </div>`
    )
    .join('');
}

async function saveLedgerStructureConfig() {
  const newName = (document.getElementById('cfg-ledger-name').value || '').trim() || '我們的共同帳本';

  const memRows = document.querySelectorAll('#cfg-members-editor .config-item-row');
  const nextMembers = [];
  memRows.forEach((row, idx) => {
    const existing = state.snapshot.members[idx] || {};
    const name = row.querySelector('.cfg-mem-name').value.trim();
    const color = row.querySelector('.cfg-mem-color').value || MEMBER_PALETTE[idx % MEMBER_PALETTE.length];
    const weight = Number(row.querySelector('.cfg-mem-weight').value);
    if (name) {
      nextMembers.push({
        member_id: existing.member_id || `m${idx + 1}`,
        name,
        color,
        default_weight: Number.isFinite(weight) && weight >= 0 ? weight : 1,
        active: true,
      });
    }
  });

  if (nextMembers.length === 0) {
    showToast('至少需保留一位成員');
    return;
  }

  const catRows = document.querySelectorAll('#cfg-categories-editor .config-item-row');
  const incomeCats = (state.snapshot.categories || []).filter((c) => c.type !== 'expense');
  const nextExpCats = [];
  catRows.forEach((row, idx) => {
    const cid = row.dataset.cfgCatId || `cat_${Date.now()}_${idx}`;
    const icon = row.querySelector('.cfg-cat-icon').value.trim() || '📦';
    const name = row.querySelector('.cfg-cat-name').value.trim();
    const budget = Number(row.querySelector('.cfg-cat-budget').value || 0);
    if (name) {
      nextExpCats.push({
        cat_id: cid,
        type: 'expense',
        name,
        icon,
        monthly_budget: budget >= 0 ? budget : 0,
        sort_order: idx + 1,
      });
    }
  });

  const gmailQuery = (document.getElementById('cfg-gmail-query').value || '').trim();
  const gmailDefaultPayer = document.getElementById('cfg-gmail-default-payer').value || 'm1';

  state.snapshot.ledgerName = newName;
  state.snapshot.members = nextMembers;
  state.snapshot.categories = [...nextExpCats, ...incomeCats];
  state.snapshot.gmailConfig = {
    ...(state.snapshot.gmailConfig || createDefaultGmailConfig()),
    query: gmailQuery,
    defaultPayer: gmailDefaultPayer,
  };
  ensureValidCurrentMember();
  await saveLocalSnapshot(state.snapshot);
  renderSettingsEditors();
  renderAll();

  if (state.connection.apiUrl && state.connection.passcode) {
    try {
      const remoteSnapshot = await callGasApi({
        apiUrl: state.connection.apiUrl,
        passcode: state.connection.passcode,
        action: 'saveConfig',
        payload: {
          ledgerName: state.snapshot.ledgerName,
          members: state.snapshot.members,
          categories: state.snapshot.categories,
          gmailQuery,
          gmailDefaultPayer,
        },
      });
      await applyRemoteSnapshot(remoteSnapshot);
      document.getElementById('cfg-gmail-query').value =
        (state.snapshot.gmailConfig && state.snapshot.gmailConfig.query) || '';
      renderSettingsEditors();
      renderAll();
      showToast('☁️ 帳本與 Gmail 對帳設定已同步至 Google 試算表！');
    } catch (err) {
      showToast(`已儲存於本機（雲端更新失敗：${err.message}）`);
    }
  } else {
    showToast('✅ 已更新本機帳本成員、預算與對帳設定');
  }
}

function exportTransactionsCsv() {
  const headers = ['日期', '類型', '分類', '金額', '付款人', '分攤明細', '備註', '收據連結'];
  const activeTxs = (state.snapshot.transactions || []).filter((t) => t && t.status !== 'deleted');
  const lines = [headers.join(',')];

  for (const tx of activeTxs) {
    const cat = getCategoryById(tx.category);
    const payer = getMemberById(tx.paid_by);
    const splits = parseSplits(tx.splits_json || tx.splits);
    const splitDesc = Object.entries(splits)
      .map(([id, v]) => `${(getMemberById(id) || {}).name || id}:${v}`)
      .join(' / ');

    const cols = [
      tx.date || '',
      tx.type || '',
      cat ? cat.name : tx.category || '',
      tx.amount || 0,
      payer ? payer.name : tx.paid_by || '',
      splitDesc,
      tx.note || '',
      tx.receipt_url || '',
    ].map((cell) => `"${String(cell).replace(/"/g, '""')}"`);

    lines.push(cols.join(','));
  }

  const bom = '\uFEFF';
  const blob = new Blob([bom + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${state.snapshot.ledgerName || 'ledger'}_${getLocalTodayStr()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

/* ==================== 對帳同步、補登與貼上帳單 ==================== */

function ensureCloudConnected() {
  if (!state.connection.apiUrl || !state.connection.passcode) {
    openSettingsModal();
    showToast('請先設定 Google Apps Script 網址與帳本通行碼');
    return false;
  }
  return true;
}

async function handleSyncGmailBills() {
  if (state.isSyncingGmail) return;
  if (!ensureCloudConnected()) return;

  state.isSyncingGmail = true;
  renderReconcileTab();

  try {
    const query = (state.snapshot.gmailConfig && state.snapshot.gmailConfig.query) || '';
    const res = await callGasApi({
      apiUrl: state.connection.apiUrl,
      passcode: state.connection.passcode,
      action: 'syncGmailBills',
      payload: { query },
    });
    await applyRemoteSnapshot(res);
    showToast(
      `📧 掃描 ${res.fetchedEmails || 0} 封信，新增 ${res.addedItems || 0} 筆帳單（略過重複 ${res.skippedDuplicates || 0} 筆）`,
      3800
    );
  } catch (err) {
    showToast(`⚠️ ${err.message || 'Gmail 帳單同步失敗'}`, 4200);
  } finally {
    state.isSyncingGmail = false;
    renderAll();
  }
}

async function handleBillStatusAction(mode, billId, matchedTxId = '') {
  if (!billId) return;
  if (!ensureCloudConnected()) return;

  try {
    const payload = { bill_id: billId, mode };
    if (mode === 'match') {
      payload.matched_tx_id = matchedTxId;
    }
    const res = await callGasApi({
      apiUrl: state.connection.apiUrl,
      passcode: state.connection.passcode,
      action: 'updateBillStatus',
      payload,
    });
    await applyRemoteSnapshot(res);
    renderAll();

    if (mode === 'match') showToast('✅ 已確認配對帳務');
    else if (mode === 'ignore') showToast('🚫 已略過此筆帳單');
    else if (mode === 'reopen') showToast('↩️ 已恢復為待處理狀態');
  } catch (err) {
    showToast(`⚠️ ${err.message || '更新對帳狀態失敗'}`);
  }
}

function openBillImportModal(billId) {
  const bill = (state.snapshot.billItems || []).find((b) => b.bill_id === billId);
  if (!bill) return;

  state.importingBillId = billId;
  const activeMembers = getActiveMembers();
  const expenseCats = (state.snapshot.categories || [])
    .filter((c) => c.type === 'expense')
    .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

  const srcMeta = BILL_SOURCE_LABELS[bill.source_type] || BILL_SOURCE_LABELS.other;
  const sourceAccountBadge = renderBillSourceAccountBadge(bill);
  document.getElementById('bill-import-summary').innerHTML = `
    <div class="reconcile-candidate-title" style="display:flex; align-items:center; flex-wrap:wrap; gap:6px;">
      <span>${escapeHtml(srcMeta.icon)} ${escapeHtml(srcMeta.label)}${bill.issuer ? ` · ${escapeHtml(bill.issuer)}` : ''}</span>
      ${sourceAccountBadge}
    </div>
    <div style="font-weight:700;">${escapeHtml(bill.merchant || bill.gmail_subject || '帳單消費')}</div>
    <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">
      帳單日期：${escapeHtml(bill.bill_date || '')} · 金額：${currencyLabel()} ${formatAmount(bill.amount)}
    </div>
  `;

  document.getElementById('bill-import-amount').value = bill.amount || '';
  document.getElementById('bill-import-date').value = bill.bill_date || getLocalTodayStr();
  document.getElementById('bill-import-note').value = bill.issuer
    ? `[${bill.issuer}] ${bill.merchant || ''}`.trim()
    : bill.merchant || '';

  const suggestedCatId = suggestCategoryForBill(bill, state.snapshot.categories);
  const catSel = document.getElementById('bill-import-category');
  catSel.innerHTML = expenseCats
    .map(
      (c) =>
        `<option value="${escapeHtml(c.cat_id)}" ${c.cat_id === suggestedCatId ? 'selected' : ''}>${escapeHtml(
          c.icon || '📦'
        )} ${escapeHtml(c.name)}</option>`
    )
    .join('');

  const billOwnerId = bill.owner_member_id ? String(bill.owner_member_id).trim() : '';
  const configuredPayer = (state.snapshot.gmailConfig && state.snapshot.gmailConfig.defaultPayer) || 'm1';
  let defaultPayerId = activeMembers[0].member_id;
  if (billOwnerId && activeMembers.some((m) => m.member_id === billOwnerId)) {
    defaultPayerId = billOwnerId;
  } else if (activeMembers.some((m) => m.member_id === configuredPayer)) {
    defaultPayerId = configuredPayer;
  }
  const payerSel = document.getElementById('bill-import-payer');
  payerSel.innerHTML = activeMembers
    .map(
      (m) =>
        `<option value="${escapeHtml(m.member_id)}" ${m.member_id === defaultPayerId ? 'selected' : ''}>${escapeHtml(
          m.name
        )}</option>`
    )
    .join('');

  document.getElementById('bill-import-split-mode').value = 'default_ratio';
  renderBillImportSplitPreview();
  document.getElementById('modal-bill-import').classList.add('open');
}

function renderBillImportSplitPreview() {
  const activeMembers = getActiveMembers();
  const amount = roundMoney(Number(document.getElementById('bill-import-amount').value || 0));
  const paidBy = document.getElementById('bill-import-payer').value || activeMembers[0].member_id;
  const splitMode = document.getElementById('bill-import-split-mode').value || 'default_ratio';
  const box = document.getElementById('bill-import-split-preview');

  if (amount <= 0) {
    box.textContent = '請輸入大於 0 的金額以預覽分攤結果';
    return;
  }

  const splits = computeSplitsForForm({
    type: 'expense',
    amount,
    splitMode,
    members: activeMembers,
    selectedMemberIds: activeMembers.map((m) => m.member_id),
    singleTargetId: paidBy,
  });

  const parts = Object.entries(splits).map(([mId, val]) => {
    const m = getMemberById(mId);
    return `${escapeHtml(m ? m.name : mId)}：<b>${currencyLabel()} ${formatAmount(val)}</b>`;
  });
  box.innerHTML = `<div style="color:var(--text-muted); margin-bottom:4px;">分攤預覽：</div><div>${parts.join(' ／ ')}</div>`;
}

async function handleConfirmBillImport() {
  const billId = state.importingBillId;
  if (!billId) return;
  if (!ensureCloudConnected()) return;

  const amount = roundMoney(Number(document.getElementById('bill-import-amount').value || 0));
  if (amount <= 0) {
    showToast('請輸入大於 0 的金額');
    document.getElementById('bill-import-amount').focus();
    return;
  }

  const activeMembers = getActiveMembers();
  const paidBy = document.getElementById('bill-import-payer').value || activeMembers[0].member_id;
  const splitMode = document.getElementById('bill-import-split-mode').value || 'default_ratio';
  const dateStr = document.getElementById('bill-import-date').value || getLocalTodayStr();
  const category = document.getElementById('bill-import-category').value || 'other';
  const note = (document.getElementById('bill-import-note').value || '').trim();

  const splits = computeSplitsForForm({
    type: 'expense',
    amount,
    splitMode,
    members: activeMembers,
    selectedMemberIds: activeMembers.map((m) => m.member_id),
    singleTargetId: paidBy,
  });

  const nowIso = new Date().toISOString();
  const transaction = {
    tx_id: generateTxId(),
    status: 'active',
    date: dateStr,
    type: 'expense',
    amount,
    category,
    paid_by: paidBy,
    split_mode: splitMode,
    splits_json: JSON.stringify(splits),
    note,
    receipt_file_id: '',
    receipt_url: '',
    created_by: state.connection.currentMemberId,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const btn = document.getElementById('btn-confirm-bill-import');
  btn.disabled = true;
  btn.textContent = '補登中...';

  try {
    const res = await callGasApi({
      apiUrl: state.connection.apiUrl,
      passcode: state.connection.passcode,
      action: 'updateBillStatus',
      payload: {
        bill_id: billId,
        mode: 'import',
        transaction,
      },
    });
    await applyRemoteSnapshot(res);
    state.importingBillId = null;
    document.getElementById('modal-bill-import').classList.remove('open');
    renderAll();
    showToast('✅ 已補登進帳本並完成對帳！');
  } catch (err) {
    showToast(`⚠️ ${err.message || '補登失敗'}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '確認補登並完成對帳';
  }
}

function openBillPasteModal() {
  document.getElementById('bill-paste-issuer').value = '';
  document.getElementById('bill-paste-source-type').value = 'credit_card';
  document.getElementById('bill-paste-default-date').value = '';
  document.getElementById('bill-paste-text').value = '';
  renderBillPastePreview();
  document.getElementById('modal-bill-paste').classList.add('open');
}

function getBillPasteFormInput() {
  return {
    issuer: (document.getElementById('bill-paste-issuer').value || '').trim(),
    sourceType: document.getElementById('bill-paste-source-type').value || 'credit_card',
    defaultDate: document.getElementById('bill-paste-default-date').value || '',
    rawText: document.getElementById('bill-paste-text').value || '',
  };
}

function renderBillPastePreview() {
  const { issuer, sourceType, defaultDate, rawText } = getBillPasteFormInput();
  const previewEl = document.getElementById('bill-paste-preview');
  if (!rawText.trim()) {
    previewEl.textContent = '尚未輸入明細文字';
    return;
  }

  const parsed = parsePastedStatementText(rawText, { issuer, sourceType, defaultDate });
  if (parsed.length === 0) {
    previewEl.innerHTML =
      '<span style="color:var(--warning); font-weight:700;">尚未辨識到有效明細（每行需包含日期與金額，或填寫上方預設日期）</span>';
    return;
  }

  const totalAmt = roundMoney(parsed.reduce((acc, x) => acc + x.amount, 0));
  const sampleHtml = parsed
    .slice(0, 5)
    .map(
      (item) =>
        `<div style="display:flex; justify-content:space-between; gap:8px; margin-top:4px; font-size:12px;">
          <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(item.bill_date)} · ${escapeHtml(item.merchant)}</span>
          <b>${currencyLabel()} ${formatAmount(item.amount)}</b>
        </div>`
    )
    .join('');
  const moreHtml =
    parsed.length > 5
      ? `<div style="font-size:12px; color:var(--text-muted); margin-top:4px;">...還有 ${parsed.length - 5} 筆</div>`
      : '';

  previewEl.innerHTML = `
    <div style="font-weight:700; color:var(--primary);">
      預覽解析結果：共 ${parsed.length} 筆（合計 ${currencyLabel()} ${formatAmount(totalAmt)}）
    </div>
    ${sampleHtml}
    ${moreHtml}
  `;
}

async function handleConfirmBillPaste() {
  if (!ensureCloudConnected()) return;
  const { issuer, sourceType, defaultDate, rawText } = getBillPasteFormInput();
  if (!rawText.trim()) {
    showToast('請先貼上帳單明細文字');
    return;
  }

  const parsed = parsePastedStatementText(rawText, { issuer, sourceType, defaultDate });
  if (parsed.length === 0) {
    showToast('無法解析任何明細，請確認格式包含日期與金額');
    return;
  }

  const btn = document.getElementById('btn-confirm-bill-paste');
  btn.disabled = true;
  btn.textContent = '匯入中...';

  try {
    const res = await callGasApi({
      apiUrl: state.connection.apiUrl,
      passcode: state.connection.passcode,
      action: 'importManualBills',
      payload: {
        raw_text: rawText,
        issuer,
        source_type: sourceType,
        default_date: defaultDate,
      },
    });
    await applyRemoteSnapshot(res);
    document.getElementById('modal-bill-paste').classList.remove('open');
    state.reconcileFilter = 'pending';
    renderAll();
    switchTab('tab-reconcile');
    showToast(
      `📋 已匯入 ${res.addedItems || 0} 筆帳單（略過重複 ${res.skippedDuplicates || 0} 筆）`,
      3600
    );
  } catch (err) {
    showToast(`⚠️ ${err.message || '匯入帳單明細失敗'}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '匯入帳單明細';
  }
}

/* ==================== 事件綁定 ==================== */

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === tabId);
  });
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabId);
  });
}

function bindDomEvents() {
  // 底部導覽切換
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // 頂部同步與設定
  document.getElementById('btn-sync').addEventListener('click', () => flushAndSync({ silent: false }));
  document.getElementById('btn-open-settings').addEventListener('click', openSettingsModal);
  document.getElementById('btn-close-settings').addEventListener('click', () => {
    document.getElementById('modal-settings').classList.remove('open');
  });

  // 交易類型切換
  document.querySelectorAll('.seg-btn[data-tx-type]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.form.type = btn.dataset.txType;
      renderEntryTab();
    });
  });

  // 金額變動即時更新分攤預覽
  document.getElementById('input-amount').addEventListener('input', () => {
    if (state.form.type === 'expense') renderSplitDetailBox();
  });

  // 分類點擊委派
  document.getElementById('category-grid').addEventListener('click', (e) => {
    const tile = e.target.closest('[data-cat-id]');
    if (!tile) return;
    state.form.category = tile.dataset.catId;
    renderEntryTab();
  });

  // 付款人點擊委派
  document.getElementById('payer-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-payer-id]');
    if (!chip) return;
    state.form.paidBy = chip.dataset.payerId;
    if (state.form.splitMode === 'self' && !state.form.editingTxId) {
      state.form.singleTargetId = state.form.paidBy;
    }
    renderEntryTab();
  });

  // 結算收款人點擊委派
  document.getElementById('receiver-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-receiver-id]');
    if (!chip) return;
    state.form.settleTo = chip.dataset.receiverId;
    renderEntryTab();
  });

  // 分攤模式切換
  document.getElementById('split-mode-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-split-mode]');
    if (!chip) return;
    state.form.splitMode = chip.dataset.splitMode;
    renderEntryTab();
  });

  // 分攤細節區互動委派
  const splitArea = document.getElementById('split-detail-area');
  splitArea.addEventListener('click', (e) => {
    const eqBtn = e.target.closest('[data-equal-member]');
    if (eqBtn) {
      const id = eqBtn.dataset.equalMember;
      const set = new Set(state.form.selectedMemberIds);
      if (set.has(id) && set.size > 1) set.delete(id);
      else set.add(id);
      state.form.selectedMemberIds = Array.from(set);
      renderSplitDetailBox();
      return;
    }

    const selfBtn = e.target.closest('[data-self-member]');
    if (selfBtn) {
      state.form.singleTargetId = selfBtn.dataset.selfMember;
      renderSplitDetailBox();
    }
  });

  splitArea.addEventListener('input', (e) => {
    const exactInput = e.target.closest('[data-exact-member]');
    if (!exactInput) return;
    const id = exactInput.dataset.exactMember;
    state.form.exactMap[id] = exactInput.value;
    // 更新上方差額提示但不重繪 input 以免游標跳開
    const activeMembers = getActiveMembers();
    const amountVal = roundMoney(Number(document.getElementById('input-amount').value || 0));
    const sumExact = roundMoney(
      activeMembers.reduce((acc, m) => acc + Number(state.form.exactMap[m.member_id] || 0), 0)
    );
    const diff = roundMoney(amountVal - sumExact);
    const firstDiv = splitArea.querySelector('div');
    if (firstDiv) {
      firstDiv.innerHTML =
        amountVal <= 0
          ? '請先輸入上方總金額'
          : Math.abs(diff) <= 0.01
          ? '<span style="color:var(--success); font-weight:700;">✓ 分攤總和與金額相符</span>'
          : diff > 0
          ? `<span style="color:var(--warning); font-weight:700;">尚差 ${currencyLabel()} ${formatAmount(diff)} 未分配</span>`
          : `<span style="color:var(--danger); font-weight:700;">超出總金額 ${currencyLabel()} ${formatAmount(-diff)}</span>`;
    }
  });

  // 收據拍照壓縮
  document.getElementById('input-receipt-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      showToast('正在壓縮收據照片...');
      const compressed = await compressReceiptImage(file);
      state.form.pendingReceipt = compressed;
      state.form.removeExistingReceipt = false;
      renderEntryTab();
      showToast(`📷 已附加收據（壓縮後 ${formatFileSize(compressed.sizeBytes)}）`);
    } catch (err) {
      showToast(`⚠️ ${err.message || '圖片處理失敗'}`);
    }
  });

  document.getElementById('btn-remove-receipt').addEventListener('click', () => {
    state.form.pendingReceipt = null;
    if (state.form.existingReceiptFileId) {
      state.form.removeExistingReceipt = true;
    }
    document.getElementById('input-receipt-file').value = '';
    renderEntryTab();
  });

  document.getElementById('receipt-preview-img').addEventListener('click', () => {
    if (state.form.pendingReceipt) {
      const modal = document.getElementById('modal-receipt');
      document.getElementById('receipt-modal-loading').style.display = 'none';
      const img = document.getElementById('receipt-modal-img');
      img.src = state.form.pendingReceipt.dataUrl;
      img.style.display = 'block';
      document.getElementById('receipt-drive-link').style.display = 'none';
      modal.classList.add('open');
    } else if (state.form.editingTxId) {
      openReceiptViewer(state.form.editingTxId);
    }
  });

  document.getElementById('btn-close-receipt').addEventListener('click', () => {
    document.getElementById('modal-receipt').classList.remove('open');
  });

  // 儲存、取消編輯、刪除
  document.getElementById('btn-submit-tx').addEventListener('click', handleSaveTransaction);
  document.getElementById('btn-cancel-edit').addEventListener('click', () => {
    resetEntryForm();
    renderEntryTab();
  });
  document.getElementById('btn-delete-tx').addEventListener('click', handleDeleteEditingTx);

  // 明細分頁篩選與點擊
  document.getElementById('btn-hist-prev').addEventListener('click', () => {
    state.historyMonth = shiftYearMonth(state.historyMonth, -1);
    renderHistoryTab();
  });
  document.getElementById('btn-hist-next').addEventListener('click', () => {
    state.historyMonth = shiftYearMonth(state.historyMonth, 1);
    renderHistoryTab();
  });
  document.getElementById('btn-hist-all').addEventListener('click', () => {
    state.historyMonth = state.historyMonth === 'all' ? getLocalYearMonth() : 'all';
    renderHistoryTab();
  });
  document.getElementById('filter-member').addEventListener('change', renderHistoryTab);
  document.getElementById('filter-category').addEventListener('change', renderHistoryTab);
  document.getElementById('filter-search').addEventListener('input', renderHistoryTab);

  document.getElementById('history-list').addEventListener('click', (e) => {
    const receiptBtn = e.target.closest('[data-view-receipt]');
    if (receiptBtn) {
      e.stopPropagation();
      openReceiptViewer(receiptBtn.dataset.viewReceipt);
      return;
    }
    const row = e.target.closest('[data-edit-tx]');
    if (row) {
      loadTxIntoForm(row.dataset.editTx);
    }
  });

  // 對帳分頁操作與彈窗
  document.getElementById('btn-reconcile-prev').addEventListener('click', () => {
    state.reconcileMonth = shiftYearMonth(state.reconcileMonth, -1);
    renderReconcileTab();
  });
  document.getElementById('btn-reconcile-next').addEventListener('click', () => {
    state.reconcileMonth = shiftYearMonth(state.reconcileMonth, 1);
    renderReconcileTab();
  });
  document.getElementById('btn-reconcile-all').addEventListener('click', () => {
    state.reconcileMonth = state.reconcileMonth === 'all' ? getLocalYearMonth() : 'all';
    renderReconcileTab();
  });
  document.getElementById('btn-sync-gmail').addEventListener('click', handleSyncGmailBills);
  document.getElementById('btn-open-bill-paste').addEventListener('click', openBillPasteModal);

  document.getElementById('reconcile-filter-pills').addEventListener('click', (e) => {
    const pill = e.target.closest('[data-reconcile-filter]');
    if (!pill) return;
    state.reconcileFilter = pill.dataset.reconcileFilter;
    renderReconcileTab();
  });

  document.getElementById('reconcile-list').addEventListener('click', (e) => {
    const actionBtn = e.target.closest('[data-bill-action]');
    if (actionBtn) {
      const action = actionBtn.dataset.billAction;
      const billId = actionBtn.dataset.billId;
      const txId = actionBtn.dataset.txId || '';
      if (action === 'open-import') {
        openBillImportModal(billId);
      } else {
        handleBillStatusAction(action, billId, txId);
      }
      return;
    }

    const receiptBtn = e.target.closest('[data-view-receipt]');
    if (receiptBtn) {
      e.stopPropagation();
      openReceiptViewer(receiptBtn.dataset.viewReceipt);
      return;
    }
    const row = e.target.closest('[data-edit-tx]');
    if (row) {
      loadTxIntoForm(row.dataset.editTx);
    }
  });

  // 一鍵補登彈窗事件
  document.getElementById('btn-close-bill-import').addEventListener('click', () => {
    state.importingBillId = null;
    document.getElementById('modal-bill-import').classList.remove('open');
  });
  document.getElementById('bill-import-amount').addEventListener('input', renderBillImportSplitPreview);
  document.getElementById('bill-import-payer').addEventListener('change', renderBillImportSplitPreview);
  document.getElementById('bill-import-split-mode').addEventListener('change', renderBillImportSplitPreview);
  document.getElementById('btn-confirm-bill-import').addEventListener('click', handleConfirmBillImport);

  // 貼上帳單文字彈窗事件
  document.getElementById('btn-close-bill-paste').addEventListener('click', () => {
    document.getElementById('modal-bill-paste').classList.remove('open');
  });
  document.getElementById('bill-paste-issuer').addEventListener('input', renderBillPastePreview);
  document.getElementById('bill-paste-source-type').addEventListener('change', renderBillPastePreview);
  document.getElementById('bill-paste-default-date').addEventListener('change', renderBillPastePreview);
  document.getElementById('bill-paste-text').addEventListener('input', renderBillPastePreview);
  document.getElementById('btn-confirm-bill-paste').addEventListener('click', handleConfirmBillPaste);

  // 分帳頁一鍵結算
  document.getElementById('settlement-suggestions').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-quick-settle-from]');
    if (!btn) return;
    const fromId = btn.dataset.quickSettleFrom;
    const toId = btn.dataset.quickSettleTo;
    const amt = roundMoney(Number(btn.dataset.quickSettleAmt || 0));
    const fromName = (getMemberById(fromId) || {}).name || fromId;
    const toName = (getMemberById(toId) || {}).name || toId;

    if (!window.confirm(`確定記錄「${fromName} 已還款給 ${toName} ${currencyLabel()} ${formatAmount(amt)}」嗎？`)) {
      return;
    }

    const nowIso = new Date().toISOString();
    const txId = generateTxId();
    const settleTx = {
      tx_id: txId,
      status: 'active',
      date: getLocalTodayStr(),
      type: 'settle',
      amount: amt,
      category: 'settle',
      paid_by: fromId,
      split_mode: 'settle',
      splits_json: JSON.stringify({ [toId]: amt }),
      note: '分帳一鍵結算',
      receipt_file_id: '',
      receipt_url: '',
      created_by: state.connection.currentMemberId,
      created_at: nowIso,
      updated_at: nowIso,
    };

    state.snapshot.transactions.push(settleTx);
    await saveLocalSnapshot(state.snapshot);
    await enqueueOutboxItem(settleTx);
    state.outboxCount = (await getOutboxItems()).length;
    renderAll();
    showToast('🤝 已記錄結算還款！');

    if (state.connection.apiUrl && state.connection.passcode && navigator.onLine !== false) {
      flushAndSync({ silent: true });
    }
  });

  // 統計分頁控制
  document.getElementById('btn-stats-prev').addEventListener('click', () => {
    state.statsMonth = shiftYearMonth(state.statsMonth, -1);
    renderStatsTab();
  });
  document.getElementById('btn-stats-next').addEventListener('click', () => {
    state.statsMonth = shiftYearMonth(state.statsMonth, 1);
    renderStatsTab();
  });
  document.getElementById('stats-perspective').addEventListener('change', (e) => {
    state.statsPerspective = e.target.value;
    renderStatsTab();
  });

  // 設定 Modal 互動
  document.getElementById('select-my-member').addEventListener('change', (e) => {
    state.connection = saveConnectionConfig({
      ...state.connection,
      currentMemberId: e.target.value,
    });
    if (!state.form.editingTxId) {
      state.form.paidBy = state.connection.currentMemberId;
    }
    renderAll();
    showToast('🙋 已切換本機預設成員身分');
  });

  document.getElementById('btn-copy-gas-code').addEventListener('click', async () => {
    try {
      const res = await fetch('./Code.gs.txt');
      if (!res.ok) throw new Error('讀取程式碼檔案失敗');
      const codeText = await res.text();
      await navigator.clipboard.writeText(codeText);
      showToast('📋 已複製完整後端程式碼！請至 Google 試算表 Apps Script 貼上', 3800);
    } catch (err) {
      showToast(`⚠️ 複製失敗：${err.message || '請改由 GitHub gas/Code.gs 複製'}`);
    }
  });

  document.getElementById('cfg-relay-member').addEventListener('change', (e) => {
    const labelInput = document.getElementById('cfg-relay-label');
    const curVal = labelInput.value.trim();
    if (!curVal || curVal === (labelInput.dataset.lastAutoLabel || '')) {
      const autoLabel = getDefaultRelayLabel(e.target.value);
      labelInput.value = autoLabel;
      labelInput.dataset.lastAutoLabel = autoLabel;
    }
  });

  document.getElementById('btn-copy-relay-code').addEventListener('click', async () => {
    try {
      const res = await fetch('./GmailRelay.gs.txt');
      if (!res.ok) throw new Error('讀取副信箱轉送腳本失敗');
      const templateText = await res.text();

      const apiUrl = (document.getElementById('cfg-api-url').value || '').trim() || state.connection.apiUrl || '';
      const passcode = document.getElementById('cfg-passcode').value || state.connection.passcode || '';
      const ownerMemberId = document.getElementById('cfg-relay-member').value || 'm2';
      const sourceAccount =
        (document.getElementById('cfg-relay-label').value || '').trim() ||
        getDefaultRelayLabel(ownerMemberId) ||
        '副信箱';
      const gmailQuery =
        (document.getElementById('cfg-gmail-query').value || '').trim() ||
        (state.snapshot.gmailConfig && state.snapshot.gmailConfig.query) ||
        '';

      const relayCode = buildRelayScriptFromTemplate(templateText, {
        apiUrl,
        passcode,
        ownerMemberId,
        sourceAccount,
        gmailQuery,
      });

      await navigator.clipboard.writeText(relayCode);
      if (apiUrl && passcode) {
        showToast(
          `📋 已複製「${sourceAccount}」轉送腳本（已自動填入連線與成員設定）！請至 script.new 貼上`,
          4200
        );
      } else {
        showToast(
          '📋 已複製副信箱轉送腳本範本！尚未連線雲端，貼上後請手動填入 MAIN_API_URL 與 PASSCODE',
          4600
        );
      }
    } catch (err) {
      showToast(`⚠️ 複製失敗：${err.message || '請改由 GitHub gas/GmailRelay.gs 複製'}`, 4000);
    }
  });

  document.getElementById('btn-save-connect').addEventListener('click', async () => {
    const apiUrl = document.getElementById('cfg-api-url').value.trim();
    const passcode = document.getElementById('cfg-passcode').value;
    const urlCheck = validateGasUrl(apiUrl);
    if (!urlCheck.valid) {
      showToast(`⚠️ ${urlCheck.message}`, 3800);
      return;
    }
    if (!passcode) {
      showToast('⚠️ 請輸入帳本通行碼');
      return;
    }
    state.connection = saveConnectionConfig({
      ...state.connection,
      apiUrl: urlCheck.url,
      passcode,
    });
    await flushAndSync({ silent: false });
    renderSettingsEditors();
  });

  document.getElementById('btn-copy-invite').addEventListener('click', async () => {
    if (!state.connection.apiUrl || !state.connection.passcode) {
      showToast('請先完成上方雲端網址與通行碼設定');
      return;
    }
    const link = buildInviteLink(state.connection);
    try {
      await navigator.clipboard.writeText(link);
      showToast('🔗 已複製專屬邀請連結！傳給伴侶或旅伴點開即可連線');
    } catch {
      window.prompt('請長按複製以下專屬邀請連結：', link);
    }
  });

  document.getElementById('btn-paste-token').addEventListener('click', async () => {
    const raw = window.prompt('請貼上專屬邀請連結或連線碼：');
    if (!raw) return;
    const idx = raw.indexOf('#connect=');
    const tokenPart = idx >= 0 ? raw.slice(idx + 1) : raw;
    const decoded = decodeInviteToken(tokenPart);
    if (!decoded) {
      showToast('⚠️ 邀請連結格式無法辨識');
      return;
    }
    state.connection = saveConnectionConfig({
      ...state.connection,
      apiUrl: decoded.apiUrl,
      passcode: decoded.passcode,
    });
    document.getElementById('cfg-api-url').value = decoded.apiUrl;
    document.getElementById('cfg-passcode').value = decoded.passcode;
    await flushAndSync({ silent: false });
    renderSettingsEditors();
  });

  document.getElementById('btn-add-member').addEventListener('click', () => {
    const idx = state.snapshot.members.length + 1;
    state.snapshot.members.push({
      member_id: `m_${Date.now().toString(36)}`,
      name: `成員 ${idx}`,
      color: MEMBER_PALETTE[(idx - 1) % MEMBER_PALETTE.length],
      default_weight: 1,
      active: true,
    });
    renderSettingsEditors();
  });

  document.getElementById('btn-add-category').addEventListener('click', () => {
    state.snapshot.categories.push({
      cat_id: `cat_${Date.now().toString(36)}`,
      type: 'expense',
      name: '新分類',
      icon: '🏷️',
      monthly_budget: 0,
      sort_order: state.snapshot.categories.length + 1,
    });
    renderSettingsEditors();
  });

  document.getElementById('btn-save-ledger-cfg').addEventListener('click', saveLedgerStructureConfig);
  document.getElementById('btn-save-gmail-cfg').addEventListener('click', saveLedgerStructureConfig);
  document.getElementById('btn-export-csv').addEventListener('click', exportTransactionsCsv);
}

bootstrapApp();
