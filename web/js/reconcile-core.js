/**
 * reconcile-core.js
 * 零相依純函式對帳核心：帳單來源標籤、智慧分類推測、自動對帳比對、貼上帳單文字解析
 */

export const BILL_SOURCE_LABELS = {
  credit_card: { label: '信用卡', icon: '💳' },
  utility: { label: '水電瓦斯', icon: '💡' },
  telecom: { label: '電信網路', icon: '📱' },
  fixed: { label: '固定帳單', icon: '🔁' },
  other: { label: '其他帳單', icon: '🧾' },
};

const CATEGORY_KEYWORD_RULES = [
  {
    catId: 'home',
    keywords: [
      '台電',
      '台灣電力',
      '電費',
      '台水',
      '自來水',
      '水費',
      '瓦斯',
      '天然氣',
      '中華電信',
      '遠傳',
      '台灣大',
      '台灣大哥大',
      '亞太電信',
      '凱擘',
      '寬頻',
      '房租',
      '租金',
      '管理費',
    ],
  },
  {
    catId: 'food',
    keywords: [
      'ubereats',
      'uber eats',
      'foodpanda',
      '餐飲',
      '星巴克',
      'starbucks',
      '路易莎',
      '咖啡',
      '餐廳',
      '麥當勞',
      '肯德基',
      '摩斯',
      '必勝客',
      '達美樂',
      '鼎泰豐',
      '早餐',
      '便當',
      '火鍋',
      '燒肉',
      '飲料',
      '手搖',
    ],
  },
  {
    catId: 'groceries',
    keywords: [
      '全聯',
      '家樂福',
      '好市多',
      'costco',
      '7-eleven',
      '7-11',
      '統一超商',
      '全家',
      '萊爾富',
      'ok超商',
      '屈臣氏',
      '康是美',
      '寶雅',
      '愛買',
      '大潤發',
      '超市',
      '量販',
    ],
  },
  {
    catId: 'transport',
    keywords: [
      '高鐵',
      '台灣高鐵',
      '台鐵',
      '捷運',
      'uber',
      '中油',
      '台塑石油',
      'etag',
      '加油',
      '停車',
      '計程車',
      '公車',
      '客運',
      '悠遊卡',
      '一卡通',
      'irent',
      'goshare',
      'wemo',
    ],
  },
  {
    catId: 'entertainment',
    keywords: [
      'netflix',
      'spotify',
      'disney+',
      'disney',
      'youtube',
      'steam',
      'kkbox',
      'playstation',
      'nintendo',
      '電影',
      '威秀',
      '國賓',
      '秀泰',
      'ktv',
      '錢櫃',
      '好樂迪',
    ],
  },
  {
    catId: 'medical',
    keywords: ['診所', '醫院', '藥局', '健保', '牙醫', '眼科', '掛號', '醫療'],
  },
  {
    catId: 'shopping',
    keywords: [
      '蝦皮',
      'shopee',
      'momo',
      'pchome',
      'uniqlo',
      'zara',
      'h&m',
      'net',
      'nike',
      'adidas',
      '服飾',
      '博客來',
      '誠品',
      '新光三越',
      'sogo',
      '遠東百貨',
      '百貨',
    ],
  },
  {
    catId: 'travel',
    keywords: [
      '航空',
      '華航',
      '長榮',
      '星宇',
      '虎航',
      '飯店',
      '旅館',
      '民宿',
      'agoda',
      'booking',
      'airbnb',
      'klook',
      'kkday',
      '旅行社',
    ],
  },
];

const STATEMENT_SUMMARY_PATTERN =
  /(小計|合計|總計|總金額|本期應繳|最低應繳|應繳金額|應繳總額|上期結餘|上期帳單|前期餘額|本期新增|結帳日|繳款截止|帳單期間|自動扣繳|循環利息|違約金|信用卡號|消費日|入帳日|交易日期)/;

function roundMoney(num) {
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function parseIsoDateToUtcMs(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function formatIsoDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function extractMatchTokens(text) {
  const normalized = String(text || '').toLowerCase().replace(/\s+/g, '');
  const tokens = new Set();

  // 英數詞彙（長度 >= 2）
  const asciiMatches = String(text || '')
    .toLowerCase()
    .match(/[a-z0-9]+(?:[+\-][a-z0-9]+)*/g);
  if (asciiMatches) {
    for (const w of asciiMatches) {
      if (w.length >= 2) tokens.add(w);
    }
  }

  // 中文字串連續區段取 2-gram，便於無空白中文商家比對
  const cjkRuns = normalized.match(/[\u4e00-\u9fff]{2,}/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i <= run.length - 2; i++) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }

  return tokens;
}

function computeTextMatchScore(bill, tx) {
  const billMerchant = String(bill?.merchant || '').toLowerCase().trim();
  const billIssuer = String(bill?.issuer || '').toLowerCase().trim();
  const txNote = String(tx?.note || '').toLowerCase().trim();
  if (!txNote || (!billMerchant && !billIssuer)) return 0;

  const billCombined = `${billMerchant} ${billIssuer}`.trim();
  const billCompact = billCombined.replace(/\s+/g, '');
  const txCompact = txNote.replace(/\s+/g, '');

  const directContain =
    txCompact.length >= 2 &&
    (billCompact.includes(txCompact) || (billMerchant.length >= 2 && txCompact.includes(billMerchant.replace(/\s+/g, ''))));

  const txTokens = extractMatchTokens(txNote);
  const billTokens = extractMatchTokens(billCombined);
  let matchedUnits = 0;
  for (const token of txTokens) {
    if (billTokens.has(token) || billCompact.includes(token)) {
      matchedUnits += 1;
    }
  }

  if (matchedUnits === 0 && !directContain) return 0;
  return Math.min(30, matchedUnits * 12 + (directContain ? 6 : 0));
}

function resolveCategoryFallback(guessedCatId, categories) {
  if (!Array.isArray(categories)) return guessedCatId;
  const expenseCats = categories.filter((c) => c && c.type === 'expense' && c.cat_id);
  if (expenseCats.some((c) => c.cat_id === guessedCatId)) {
    return guessedCatId;
  }
  if (expenseCats.some((c) => c.cat_id === 'other')) {
    return 'other';
  }
  if (expenseCats.length > 0) {
    return expenseCats[0].cat_id;
  }
  return 'other';
}

/**
 * 依帳單來源類型、發卡／發行單位與商家名稱推測最適合的支出分類 ID
 * @param {{source_type?: string, issuer?: string, merchant?: string}} bill
 * @param {Array<{cat_id: string, type: string}>} categories
 * @returns {string}
 */
export function suggestCategoryForBill(bill, categories) {
  const sourceType = String(bill?.source_type || '').trim();
  const combined = `${bill?.issuer || ''} ${bill?.merchant || ''}`.toLowerCase();

  let guessed = 'other';
  if (sourceType === 'utility' || sourceType === 'telecom') {
    guessed = 'home';
  } else {
    for (const rule of CATEGORY_KEYWORD_RULES) {
      if (rule.keywords.some((kw) => combined.includes(kw))) {
        guessed = rule.catId;
        break;
      }
    }
  }

  return resolveCategoryFallback(guessed, categories);
}

/**
 * 將帳單項目與帳本支出交易進行 1 對 1 最佳分數自動對帳比對
 * @param {Array<object>} billItems
 * @param {Array<object>} transactions
 * @param {{dateToleranceDays?: number, month?: string}} options
 */
export function reconcileBillsWithTransactions(billItems, transactions, options = {}) {
  const rawTolerance = Number(options?.dateToleranceDays);
  const dateToleranceDays = Number.isFinite(rawTolerance) ? Math.max(0, rawTolerance) : 3;
  const month = options?.month || 'all';

  const allBills = Array.isArray(billItems) ? billItems.filter(Boolean) : [];
  const allTxs = Array.isArray(transactions) ? transactions.filter(Boolean) : [];

  const txById = new Map();
  for (const tx of allTxs) {
    if (tx.tx_id) txById.set(tx.tx_id, tx);
  }

  // 跨全體帳單收集已被 matched 或 imported 連結的交易 ID
  const linkedTxIds = new Set();
  for (const bill of allBills) {
    if ((bill.status === 'matched' || bill.status === 'imported') && bill.matched_tx_id) {
      linkedTxIds.add(bill.matched_tx_id);
    }
  }

  const filteredBills =
    month === 'all'
      ? allBills
      : allBills.filter((bill) => {
          const billMonth = bill.billing_month || String(bill.bill_date || '').slice(0, 7);
          return billMonth === month;
        });

  const unmatchedBills = [];
  const reconciled = [];
  const ignored = [];

  for (const bill of filteredBills) {
    if (bill.status === 'matched' || bill.status === 'imported') {
      reconciled.push({
        bill,
        linkedTx: bill.matched_tx_id ? txById.get(bill.matched_tx_id) || null : null,
      });
    } else if (bill.status === 'ignored') {
      ignored.push(bill);
    } else {
      unmatchedBills.push(bill);
    }
  }

  // 候選支出交易池：非刪除、為 expense、且未被已對帳帳單連結
  const candidateTxs = allTxs.filter(
    (tx) => tx.status !== 'deleted' && tx.type === 'expense' && !linkedTxIds.has(tx.tx_id)
  );

  // 建立所有合法配對候選並計算綜合分數（金額吻合 + 日期接近度 + 商家／備註關鍵字）
  const candidatePairs = [];
  for (let bIdx = 0; bIdx < unmatchedBills.length; bIdx++) {
    const bill = unmatchedBills[bIdx];
    const billAmount = Number(bill.amount);
    const billDateMs = parseIsoDateToUtcMs(bill.bill_date);
    if (!Number.isFinite(billAmount) || billDateMs === null) continue;

    for (let tIdx = 0; tIdx < candidateTxs.length; tIdx++) {
      const tx = candidateTxs[tIdx];
      const txAmount = Number(tx.amount);
      if (!Number.isFinite(txAmount) || Math.abs(billAmount - txAmount) > 0.01) continue;

      const txDateMs = parseIsoDateToUtcMs(tx.date);
      if (txDateMs === null) continue;

      const dateDiffDays = Math.abs(billDateMs - txDateMs) / 86400000;
      if (dateDiffDays > dateToleranceDays) continue;

      const dateScore = 30 * (1 - dateDiffDays / (dateToleranceDays + 1));
      const textScore = computeTextMatchScore(bill, tx);
      const score = Math.round((40 + dateScore + textScore) * 10) / 10;

      candidatePairs.push({
        bIdx,
        tIdx,
        bill,
        candidateTx: tx,
        dateDiffDays,
        score,
      });
    }
  }

  // 依最高分數貪婪 1 對 1 指派，確保最佳組合優先配對且交易不重複分配
  candidatePairs.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.dateDiffDays !== b.dateDiffDays) return a.dateDiffDays - b.dateDiffDays;
    if (a.bIdx !== b.bIdx) return a.bIdx - b.bIdx;
    return a.tIdx - b.tIdx;
  });

  const usedBillIndices = new Set();
  const usedTxIds = new Set();
  const matchedByBillIndex = new Map();

  for (const pair of candidatePairs) {
    if (usedBillIndices.has(pair.bIdx) || usedTxIds.has(pair.candidateTx.tx_id)) continue;
    usedBillIndices.add(pair.bIdx);
    usedTxIds.add(pair.candidateTx.tx_id);
    matchedByBillIndex.set(pair.bIdx, {
      bill: pair.bill,
      candidateTx: pair.candidateTx,
      dateDiffDays: pair.dateDiffDays,
      score: pair.score,
    });
  }

  const suggestedMatches = [];
  const missingInLedger = [];
  for (let bIdx = 0; bIdx < unmatchedBills.length; bIdx++) {
    const match = matchedByBillIndex.get(bIdx);
    if (match) {
      suggestedMatches.push(match);
    } else {
      missingInLedger.push(unmatchedBills[bIdx]);
    }
  }

  const unmatchedLedgerTxs = allTxs.filter((tx) => {
    if (tx.status === 'deleted' || tx.type !== 'expense') return false;
    if (month !== 'all' && String(tx.date || '').slice(0, 7) !== month) return false;
    if (linkedTxIds.has(tx.tx_id) || usedTxIds.has(tx.tx_id)) return false;
    return true;
  });

  const totalBillAmount = roundMoney(
    filteredBills.reduce((acc, bill) => acc + (Number.isFinite(Number(bill.amount)) ? Number(bill.amount) : 0), 0)
  );

  return {
    suggestedMatches,
    missingInLedger,
    reconciled,
    ignored,
    unmatchedLedgerTxs,
    summary: {
      totalBills: filteredBills.length,
      totalBillAmount,
      suggestedCount: suggestedMatches.length,
      missingCount: missingInLedger.length,
      pendingCount: suggestedMatches.length + missingInLedger.length,
      reconciledCount: reconciled.length,
      ignoredCount: ignored.length,
    },
  };
}

function extractLeadingDate(text, fallbackYear) {
  const trimmed = text.trim();

  // 民國年或西元年：115/11/10、115年11月10日、2026/11/10、2026-11-10
  const fullMatch = /^(\d{2,4})\s*[\/\-年]\s*(\d{1,2})\s*[\/\-月]\s*(\d{1,2})\s*日?(?=[\s\t]|$)/.exec(trimmed);
  if (fullMatch) {
    const rawYear = Number(fullMatch[1]);
    const year = rawYear < 1900 ? rawYear + 1911 : rawYear;
    const iso = formatIsoDate(year, Number(fullMatch[2]), Number(fullMatch[3]));
    if (iso) {
      return { date: iso, rest: trimmed.slice(fullMatch[0].length).trim() };
    }
  }

  // 短日期：11/10、11-10、11月10日
  const shortMatch = /^(\d{1,2})\s*[\/\-月]\s*(\d{1,2})\s*日?(?=[\s\t]|$)/.exec(trimmed);
  if (shortMatch) {
    const iso = formatIsoDate(fallbackYear, Number(shortMatch[1]), Number(shortMatch[2]));
    if (iso) {
      return { date: iso, rest: trimmed.slice(shortMatch[0].length).trim() };
    }
  }

  return null;
}

/**
 * 解析使用者從銀行／帳單複製貼上的純文字明細
 * @param {string} rawText
 * @param {{issuer?: string, sourceType?: string, defaultDate?: string}} options
 * @returns {Array<{bill_date: string, merchant: string, amount: number, issuer: string, source_type: string}>}
 */
export function parsePastedStatementText(rawText, options = {}) {
  const issuer = String(options?.issuer || '');
  const sourceType = String(options?.sourceType || 'credit_card');
  const defaultDateRaw = String(options?.defaultDate || '').trim();
  const validDefaultDate = parseIsoDateToUtcMs(defaultDateRaw) !== null ? defaultDateRaw.slice(0, 10) : '';
  const fallbackYear = validDefaultDate ? Number(validDefaultDate.slice(0, 4)) : new Date().getFullYear();

  const lines = String(rawText || '').split(/\r?\n/);
  const results = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (STATEMENT_SUMMARY_PATTERN.test(line)) continue;

    let billDate = '';
    let working = line;

    const firstDate = extractLeadingDate(working, fallbackYear);
    if (firstDate) {
      billDate = firstDate.date;
      working = firstDate.rest;

      // 若行內緊接第二個日期（如「消費日 + 入帳日」格式），一併剝除以免混入商家名稱
      const secondDate = extractLeadingDate(working, fallbackYear);
      if (secondDate) {
        working = secondDate.rest;
      }
    } else if (validDefaultDate) {
      billDate = validDefaultDate;
    } else {
      continue;
    }

    const amountMatch =
      /(?:(?:NT\$|NTD|TWD|\$)\s*)?(-?\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|-?\d+(?:\.\d{1,2})?)\s*(?:元|NTD|TWD)?\s*$/i.exec(
        working
      );
    if (!amountMatch) continue;

    const amount = roundMoney(Number(amountMatch[1].replace(/,/g, '')));
    if (!Number.isFinite(amount) || amount <= 0) continue;

    const merchant = working
      .slice(0, amountMatch.index)
      .replace(/(?:NT\$|NTD|TWD|\$)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!merchant) continue;

    results.push({
      bill_date: billDate,
      merchant,
      amount,
      issuer,
      source_type: sourceType,
    });
  }

  return results;
}
