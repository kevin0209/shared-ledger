/**
 * ledger-core.js
 * 純函式帳務與分帳核心：分攤尾差分配、淨額結算最少轉帳演算法、月度分類與預算統計
 */

export const DEFAULT_MEMBERS = [
  { member_id: 'm1', name: '成員 A', color: '#0F766E', default_weight: 1, active: true },
  { member_id: 'm2', name: '成員 B', color: '#D97706', default_weight: 1, active: true },
];

export const DEFAULT_CATEGORIES = [
  { cat_id: 'food', type: 'expense', name: '餐飲美食', icon: '🍜', monthly_budget: 12000, sort_order: 1 },
  { cat_id: 'groceries', type: 'expense', name: '日用採買', icon: '🛒', monthly_budget: 5000, sort_order: 2 },
  { cat_id: 'transport', type: 'expense', name: '交通通勤', icon: '🚇', monthly_budget: 3000, sort_order: 3 },
  { cat_id: 'home', type: 'expense', name: '居家水電', icon: '🏠', monthly_budget: 10000, sort_order: 4 },
  { cat_id: 'entertainment', type: 'expense', name: '休閒娛樂', icon: '🎬', monthly_budget: 4000, sort_order: 5 },
  { cat_id: 'travel', type: 'expense', name: '旅遊住宿', icon: '✈️', monthly_budget: 0, sort_order: 6 },
  { cat_id: 'shopping', type: 'expense', name: '服飾購物', icon: '🛍️', monthly_budget: 4000, sort_order: 7 },
  { cat_id: 'medical', type: 'expense', name: '醫療保健', icon: '💊', monthly_budget: 2000, sort_order: 8 },
  { cat_id: 'other', type: 'expense', name: '其他支出', icon: '📦', monthly_budget: 2000, sort_order: 9 },
  { cat_id: 'salary', type: 'income', name: '薪資獎金', icon: '💰', monthly_budget: 0, sort_order: 10 },
  { cat_id: 'shared_fund', type: 'income', name: '公費注入', icon: '🏦', monthly_budget: 0, sort_order: 11 },
  { cat_id: 'other_inc', type: 'income', name: '其他收入', icon: '✨', monthly_budget: 0, sort_order: 12 },
];

/**
 * 取得手機本地時區今天日期字串 YYYY-MM-DD（避免台灣凌晨 00:00~08:00 被 UTC 退回前一天）
 */
export function getLocalTodayStr(dateObj = new Date()) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getLocalYearMonth(dateObj = new Date()) {
  return getLocalTodayStr(dateObj).slice(0, 7);
}

/**
 * 產生唯一交易 UUID
 */
export function generateTxId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const rnd = () => Math.floor((1 + Math.random()) * 0x10000).toString(16).slice(1);
  return `tx-${Date.now().toString(36)}-${rnd()}${rnd()}-${rnd()}`;
}

/**
 * 安全解析 splits_json
 */
export function parseSplits(splitsInput) {
  if (!splitsInput) return {};
  if (typeof splitsInput === 'object' && !Array.isArray(splitsInput)) {
    const out = {};
    for (const [k, v] of Object.entries(splitsInput)) {
      const n = roundMoney(Number(v || 0));
      if (n > 0) out[k] = n;
    }
    return out;
  }
  try {
    const parsed = JSON.parse(String(splitsInput));
    return parseSplits(parsed);
  } catch {
    return {};
  }
}

/**
 * 四捨五入至整數元（台幣預設）或小數點後兩位（若有小數輸入）
 */
export function roundMoney(num) {
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * 依權重將總金額精確分配給各成員（最大餘數法，保證總和 100% 等於 totalAmount 不掉 1 元）
 * @param {number} totalAmount
 * @param {Array<{member_id: string, weight: number}>} weightedTargets
 * @param {boolean} integerMode 若總金額為整數，優先以 1 元為最小分配單位
 */
export function allocateByWeights(totalAmount, weightedTargets, integerMode = Number.isInteger(totalAmount)) {
  const cleanTotal = roundMoney(Number(totalAmount || 0));
  const validTargets = (weightedTargets || []).filter((t) => t && t.member_id && Number(t.weight) > 0);
  if (cleanTotal <= 0 || validTargets.length === 0) return {};

  const scale = integerMode ? 1 : 100;
  const totalUnits = Math.round(cleanTotal * scale);
  const weightSum = validTargets.reduce((acc, t) => acc + Number(t.weight), 0);

  const rawShares = validTargets.map((t, idx) => {
    const exactUnits = (totalUnits * Number(t.weight)) / weightSum;
    const floorUnits = Math.floor(exactUnits);
    return {
      member_id: t.member_id,
      floorUnits,
      remainder: exactUnits - floorUnits,
      idx,
    };
  });

  let remainderUnits = totalUnits - rawShares.reduce((acc, s) => acc + s.floorUnits, 0);
  rawShares.sort((a, b) => {
    if (Math.abs(b.remainder - a.remainder) > 1e-9) return b.remainder - a.remainder;
    return a.idx - b.idx;
  });

  for (let i = 0; i < rawShares.length && remainderUnits > 0; i++) {
    rawShares[i].floorUnits += 1;
    remainderUnits -= 1;
  }

  const result = {};
  for (const s of rawShares) {
    if (s.floorUnits > 0) {
      result[s.member_id] = s.floorUnits / scale;
    }
  }
  return result;
}

/**
 * 根據分攤模式計算 splits 物件
 */
export function computeSplitsForForm({
  type,
  amount,
  splitMode,
  members,
  selectedMemberIds,
  exactMap,
  singleTargetId,
  settleReceiverId,
}) {
  const cleanAmount = roundMoney(Number(amount || 0));
  if (cleanAmount <= 0) return {};

  if (type === 'settle') {
    return settleReceiverId ? { [settleReceiverId]: cleanAmount } : {};
  }

  if (type === 'income') {
    // 收入預設依成員預設比例記錄歸屬（不影響欠款結算）
    const active = (members || []).filter((m) => m.active !== false);
    return allocateByWeights(
      cleanAmount,
      active.map((m) => ({ member_id: m.member_id, weight: Number(m.default_weight) || 1 }))
    );
  }

  const activeMembers = (members || []).filter((m) => m.active !== false);

  if (splitMode === 'self') {
    const target = singleTargetId || (activeMembers[0] && activeMembers[0].member_id);
    return target ? { [target]: cleanAmount } : {};
  }

  if (splitMode === 'equal') {
    const chosen = activeMembers.filter((m) => (selectedMemberIds || []).includes(m.member_id));
    return allocateByWeights(
      cleanAmount,
      chosen.map((m) => ({ member_id: m.member_id, weight: 1 }))
    );
  }

  if (splitMode === 'exact') {
    const out = {};
    for (const [mId, val] of Object.entries(exactMap || {})) {
      const n = roundMoney(Number(val || 0));
      if (n > 0) out[mId] = n;
    }
    return out;
  }

  // default_ratio：依成員預設分攤權重
  const weighted = activeMembers.map((m) => ({
    member_id: m.member_id,
    weight: Number(m.default_weight) > 0 ? Number(m.default_weight) : 0,
  }));
  const hasPositive = weighted.some((w) => w.weight > 0);
  return allocateByWeights(
    cleanAmount,
    hasPositive ? weighted : activeMembers.map((m) => ({ member_id: m.member_id, weight: 1 }))
  );
}

/**
 * 計算所有成員的累計墊付、應分攤與淨餘額，並以貪婪最少轉帳演算法產出還款建議
 * 規則：
 * - status === 'active' 才計入
 * - type === 'expense'：paid_by 墊付 +amount，splits 內各成員應付 -share
 * - type === 'settle'：paid_by 還款 +amount，splits 內收款人沖銷 -share
 * - type === 'income'：不產生私人欠款
 */
export function computeBalancesAndSettlements(transactions, members) {
  const summaryMap = {};
  for (const m of members || []) {
    summaryMap[m.member_id] = {
      member_id: m.member_id,
      name: m.name,
      color: m.color || '#0F766E',
      totalPaid: 0,
      totalShare: 0,
      settlePaid: 0,
      settleReceived: 0,
      netBalance: 0,
    };
  }

  const ensureMemberEntry = (id) => {
    if (!id) return null;
    if (!summaryMap[id]) {
      summaryMap[id] = {
        member_id: id,
        name: id,
        color: '#64748B',
        totalPaid: 0,
        totalShare: 0,
        settlePaid: 0,
        settleReceived: 0,
        netBalance: 0,
      };
    }
    return summaryMap[id];
  };

  for (const tx of transactions || []) {
    if (!tx || tx.status === 'deleted') continue;
    const amount = roundMoney(Number(tx.amount || 0));
    if (amount <= 0) continue;

    const splits = parseSplits(tx.splits_json || tx.splits);
    const splitSum = roundMoney(Object.values(splits).reduce((a, b) => a + b, 0));
    if (splitSum <= 0) continue;

    if (tx.type === 'expense') {
      const payer = ensureMemberEntry(tx.paid_by);
      if (!payer) continue;
      // 以 splitSum 為準，確保單筆借貸平衡
      payer.totalPaid = roundMoney(payer.totalPaid + splitSum);
      payer.netBalance = roundMoney(payer.netBalance + splitSum);

      for (const [mId, share] of Object.entries(splits)) {
        const entry = ensureMemberEntry(mId);
        if (!entry) continue;
        entry.totalShare = roundMoney(entry.totalShare + share);
        entry.netBalance = roundMoney(entry.netBalance - share);
      }
    } else if (tx.type === 'settle') {
      const payer = ensureMemberEntry(tx.paid_by);
      if (!payer) continue;
      payer.settlePaid = roundMoney(payer.settlePaid + splitSum);
      payer.netBalance = roundMoney(payer.netBalance + splitSum);

      for (const [mId, recv] of Object.entries(splits)) {
        const entry = ensureMemberEntry(mId);
        if (!entry) continue;
        entry.settleReceived = roundMoney(entry.settleReceived + recv);
        entry.netBalance = roundMoney(entry.netBalance - recv);
      }
    }
  }

  const memberBalances = Object.values(summaryMap);

  // 最少轉帳次數演算法：最大欠款人 配對 最大債權人
  const debtors = [];
  const creditors = [];
  for (const b of memberBalances) {
    if (b.netBalance < -0.01) {
      debtors.push({ member_id: b.member_id, name: b.name, amount: roundMoney(-b.netBalance) });
    } else if (b.netBalance > 0.01) {
      creditors.push({ member_id: b.member_id, name: b.name, amount: roundMoney(b.netBalance) });
    }
  }

  debtors.sort((a, b) => b.amount - a.amount);
  creditors.sort((a, b) => b.amount - a.amount);

  const settlements = [];
  let di = 0;
  let ci = 0;
  while (di < debtors.length && ci < creditors.length) {
    const d = debtors[di];
    const c = creditors[ci];
    const transfer = roundMoney(Math.min(d.amount, c.amount));
    if (transfer > 0.01) {
      settlements.push({
        from_id: d.member_id,
        from_name: d.name,
        to_id: c.member_id,
        to_name: c.name,
        amount: transfer,
      });
    }
    d.amount = roundMoney(d.amount - transfer);
    c.amount = roundMoney(c.amount - transfer);
    if (d.amount <= 0.01) di++;
    if (c.amount <= 0.01) ci++;
  }

  return { memberBalances, settlements };
}

/**
 * 計算指定月份（或全部月份）的分類支出、收入與預算達成率
 * @param {string} yearMonth 例如 '2026-12' 或 'all'
 * @param {string} perspectiveMemberId 'all' 代表全體總支出；指定 member_id 代表該成員實際分攤額
 */
export function computeMonthlyStats({
  transactions,
  categories,
  yearMonth = 'all',
  perspectiveMemberId = 'all',
  members = [],
}) {
  const catMap = {};
  for (const c of categories || []) {
    catMap[c.cat_id] = c;
  }

  // 若為個人視角，預算可依該成員預設分攤佔比折算參考值
  let memberWeightRatio = 1;
  if (perspectiveMemberId !== 'all') {
    const active = (members || []).filter((m) => m.active !== false);
    const totalW = active.reduce((acc, m) => acc + (Number(m.default_weight) || 0), 0);
    const target = active.find((m) => m.member_id === perspectiveMemberId);
    if (target && totalW > 0) {
      memberWeightRatio = (Number(target.default_weight) || 0) / totalW;
    }
  }

  let totalExpense = 0;
  let totalIncome = 0;
  const expenseByCat = {};

  for (const tx of transactions || []) {
    if (!tx || tx.status === 'deleted') continue;
    if (yearMonth !== 'all' && String(tx.date || '').slice(0, 7) !== yearMonth) continue;
    if (tx.type === 'settle') continue; // 結算轉帳不計入收支統計

    const fullAmount = roundMoney(Number(tx.amount || 0));
    if (fullAmount <= 0) continue;

    let countedAmount = fullAmount;
    if (perspectiveMemberId !== 'all') {
      const splits = parseSplits(tx.splits_json || tx.splits);
      countedAmount = roundMoney(Number(splits[perspectiveMemberId] || 0));
    }
    if (countedAmount <= 0) continue;

    if (tx.type === 'expense') {
      totalExpense = roundMoney(totalExpense + countedAmount);
      const cid = tx.category || 'other';
      expenseByCat[cid] = roundMoney((expenseByCat[cid] || 0) + countedAmount);
    } else if (tx.type === 'income') {
      totalIncome = roundMoney(totalIncome + countedAmount);
    }
  }

  const expenseCategories = (categories || []).filter((c) => c.type === 'expense');
  let totalMonthlyBudget = 0;
  const categoryBreakdown = [];

  // 包含已知分類與未列在清單中的歷史分類
  const seenCatIds = new Set();
  for (const c of expenseCategories) {
    seenCatIds.add(c.cat_id);
    const spent = expenseByCat[c.cat_id] || 0;
    const rawBudget = Number(c.monthly_budget || 0);
    const effectiveBudget =
      yearMonth === 'all'
        ? 0
        : roundMoney(perspectiveMemberId === 'all' ? rawBudget : rawBudget * memberWeightRatio);

    if (effectiveBudget > 0) {
      totalMonthlyBudget = roundMoney(totalMonthlyBudget + effectiveBudget);
    }

    if (spent > 0 || effectiveBudget > 0) {
      categoryBreakdown.push({
        cat_id: c.cat_id,
        name: c.name,
        icon: c.icon || '📦',
        spent,
        budget: effectiveBudget,
        sharePct: totalExpense > 0 ? Math.round((spent / totalExpense) * 1000) / 10 : 0,
        budgetPct: effectiveBudget > 0 ? Math.round((spent / effectiveBudget) * 1000) / 10 : null,
      });
    }
  }

  for (const [cid, spent] of Object.entries(expenseByCat)) {
    if (seenCatIds.has(cid) || spent <= 0) continue;
    categoryBreakdown.push({
      cat_id: cid,
      name: cid,
      icon: '📦',
      spent,
      budget: 0,
      sharePct: totalExpense > 0 ? Math.round((spent / totalExpense) * 1000) / 10 : 0,
      budgetPct: null,
    });
  }

  categoryBreakdown.sort((a, b) => b.spent - a.spent || a.name.localeCompare(b.name));

  return {
    totalExpense,
    totalIncome,
    netCashflow: roundMoney(totalIncome - totalExpense),
    totalMonthlyBudget,
    budgetUsedPct:
      totalMonthlyBudget > 0 ? Math.round((totalExpense / totalMonthlyBudget) * 1000) / 10 : null,
    categoryBreakdown,
  };
}
