import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function loadBrowserEsm(relPath) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  const url = 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');
  return import(url);
}

const {
  BILL_SOURCE_LABELS,
  suggestCategoryForBill,
  reconcileBillsWithTransactions,
  parsePastedStatementText,
} = await loadBrowserEsm('web/js/reconcile-core.js');
const { DEFAULT_CATEGORIES } = await loadBrowserEsm('web/js/ledger-core.js');

// 1. BILL_SOURCE_LABELS 定義完整
assert.ok(BILL_SOURCE_LABELS.credit_card);
assert.ok(BILL_SOURCE_LABELS.utility);
assert.ok(BILL_SOURCE_LABELS.telecom);
assert.ok(BILL_SOURCE_LABELS.fixed);

// 2. 智慧分類推測
assert.equal(
  suggestCategoryForBill({ source_type: 'utility', issuer: '台灣電力公司', merchant: '電費帳單' }, DEFAULT_CATEGORIES),
  'home'
);
assert.equal(
  suggestCategoryForBill({ source_type: 'telecom', issuer: '中華電信', merchant: '行動帳單' }, DEFAULT_CATEGORIES),
  'home'
);
assert.equal(
  suggestCategoryForBill({ source_type: 'credit_card', issuer: '玉山銀行', merchant: '星巴克台北站前' }, DEFAULT_CATEGORIES),
  'food'
);
assert.equal(
  suggestCategoryForBill({ source_type: 'credit_card', issuer: '玉山銀行', merchant: '全聯福利中心' }, DEFAULT_CATEGORIES),
  'groceries'
);
assert.equal(
  suggestCategoryForBill({ source_type: 'credit_card', issuer: '玉山銀行', merchant: '台灣高鐵' }, DEFAULT_CATEGORIES),
  'transport'
);
assert.equal(
  suggestCategoryForBill({ source_type: 'fixed', issuer: 'Netflix', merchant: 'Netflix 月費' }, DEFAULT_CATEGORIES),
  'entertainment'
);
assert.equal(
  suggestCategoryForBill({ source_type: 'credit_card', issuer: '某銀行', merchant: '未知雜項商店' }, DEFAULT_CATEGORIES),
  'other'
);
// 若自訂分類沒有對應 ID，應安全退回存在的支出分類
assert.equal(
  suggestCategoryForBill(
    { source_type: 'utility', issuer: '台電', merchant: '電費' },
    [{ cat_id: 'custom_misc', type: 'expense', name: '雜項' }]
  ),
  'custom_misc'
);

// 3. 自動對帳比對（金額精準 + ±3 天容差 + 1 對 1 最佳分數 + 排除已連結與已刪除）
{
  const bills = [
    // B1: 應與 T2 配對（日期差 1 天且商家星巴克符合，優於同金額不同日/不同備註的 T1）
    {
      bill_id: 'b1',
      source_type: 'credit_card',
      issuer: '玉山銀行',
      bill_date: '2026-11-18',
      billing_month: '2026-11',
      amount: 165,
      merchant: '星巴克台北站前',
      status: 'unmatched',
      matched_tx_id: '',
    },
    // B2: 同樣 165 元、日期 2026-11-16，應與 T1 配對（不搶走 T2）
    {
      bill_id: 'b2',
      source_type: 'credit_card',
      issuer: '玉山銀行',
      bill_date: '2026-11-16',
      billing_month: '2026-11',
      amount: 165,
      merchant: '路易莎咖啡',
      status: 'unmatched',
      matched_tx_id: '',
    },
    // B3: 跨月請款（帳單 11/30、帳本 12/02，差 2 天仍在 ±3 天內）
    {
      bill_id: 'b3',
      source_type: 'credit_card',
      issuer: '玉山銀行',
      bill_date: '2026-11-30',
      billing_month: '2026-11',
      amount: 1280,
      merchant: '全聯福利中心',
      status: 'unmatched',
      matched_tx_id: '',
    },
    // B4: 金額相符但日期差 6 天（超出 ±3 天容差），應歸為漏記 missingInLedger
    {
      bill_id: 'b4',
      source_type: 'utility',
      issuer: '台灣電力公司',
      bill_date: '2026-11-25',
      billing_month: '2026-11',
      amount: 2340,
      merchant: '台電電費',
      status: 'unmatched',
      matched_tx_id: '',
    },
    // B5: 已對帳完成（連結 T_LINKED）
    {
      bill_id: 'b5',
      source_type: 'telecom',
      issuer: '中華電信',
      bill_date: '2026-11-10',
      billing_month: '2026-11',
      amount: 1399,
      merchant: '中華電信月租',
      status: 'matched',
      matched_tx_id: 't_linked',
    },
    // B6: 已略過
    {
      bill_id: 'b6',
      source_type: 'credit_card',
      issuer: '國泰世華',
      bill_date: '2026-11-12',
      billing_month: '2026-11',
      amount: 500,
      merchant: '公司代墊',
      status: 'ignored',
      matched_tx_id: '',
    },
  ];

  const transactions = [
    { tx_id: 't1', status: 'active', date: '2026-11-16', type: 'expense', amount: 165, note: '咖啡', paid_by: 'm1' },
    { tx_id: 't2', status: 'active', date: '2026-11-17', type: 'expense', amount: 165, note: '星巴克拿鐵', paid_by: 'm1' },
    { tx_id: 't3', status: 'active', date: '2026-12-02', type: 'expense', amount: 1280, note: '全聯買菜', paid_by: 'm1' },
    { tx_id: 't4_far', status: 'active', date: '2026-11-15', type: 'expense', amount: 2340, note: '其他支出', paid_by: 'm1' },
    { tx_id: 't_linked', status: 'active', date: '2026-11-10', type: 'expense', amount: 1399, note: '中華電信', paid_by: 'm1' },
    { tx_id: 't_deleted', status: 'deleted', date: '2026-11-25', type: 'expense', amount: 2340, note: '刪掉的電費', paid_by: 'm1' },
    { tx_id: 't_settle', status: 'active', date: '2026-11-25', type: 'settle', amount: 2340, note: '結算還款', paid_by: 'm1' },
    { tx_id: 't_unmatched', status: 'active', date: '2026-11-20', type: 'expense', amount: 320, note: '巷口麵攤現金', paid_by: 'm2' },
  ];

  const res = reconcileBillsWithTransactions(bills, transactions, {
    dateToleranceDays: 3,
    month: '2026-11',
  });

  assert.equal(res.suggestedMatches.length, 3, `應有 3 筆配對建議，實際 ${res.suggestedMatches.length}`);
  const matchMap = new Map(res.suggestedMatches.map((m) => [m.bill.bill_id, m.candidateTx.tx_id]));
  assert.equal(matchMap.get('b1'), 't2', 'b1 應優先配對商家與日期較吻合的 t2');
  assert.equal(matchMap.get('b2'), 't1', 'b2 應配對剩餘的 t1，不與 b1 搶單');
  assert.equal(matchMap.get('b3'), 't3', 'b3 應跨月配對差 2 天的 t3');

  assert.equal(res.missingInLedger.length, 1);
  assert.equal(res.missingInLedger[0].bill_id, 'b4');

  assert.equal(res.reconciled.length, 1);
  assert.equal(res.reconciled[0].bill.bill_id, 'b5');
  assert.equal(res.reconciled[0].linkedTx.tx_id, 't_linked');

  assert.equal(res.ignored.length, 1);
  assert.equal(res.ignored[0].bill_id, 'b6');

  const unmatchedTxIds = res.unmatchedLedgerTxs.map((t) => t.tx_id);
  assert.ok(unmatchedTxIds.includes('t_unmatched'), '現金支出 t_unmatched 應列在帳本未對到清單');
  assert.ok(!unmatchedTxIds.includes('t_linked'), '已對帳交易不應出現在未對到清單');
  assert.ok(!unmatchedTxIds.includes('t_deleted'), '已刪除交易不應出現');
  assert.ok(!unmatchedTxIds.includes('t_settle'), '結算還款不應出現');

  assert.equal(res.summary.suggestedCount, 3);
  assert.equal(res.summary.missingCount, 1);
  assert.equal(res.summary.pendingCount, 4);
  assert.equal(res.summary.reconciledCount, 1);
  assert.equal(res.summary.ignoredCount, 1);
}

// 4. 前端貼上帳單文字預覽解析
{
  const parsed = parsePastedStatementText(
    '115/11/10 全聯福利中心 NT$ 850\n2026/11/15 台灣中油加油站 1,200元\n本期應繳總金額 2,050',
    { issuer: '國泰世華', sourceType: 'credit_card', defaultDate: '2026-11-30' }
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].bill_date, '2026-11-10');
  assert.equal(parsed[0].amount, 850);
  assert.ok(parsed[0].merchant.includes('全聯'));
  assert.equal(parsed[1].bill_date, '2026-11-15');
  assert.equal(parsed[1].amount, 1200);
}

console.log('✅ test_reconcile_core.mjs ALL PASSED');
