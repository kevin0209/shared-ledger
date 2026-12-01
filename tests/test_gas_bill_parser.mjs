import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CODE_GS_PATH = path.join(ROOT, 'gas', 'Code.gs');
const CODE_TXT_PATH = path.join(ROOT, 'web', 'Code.gs.txt');

class MockRange {
  constructor(sheet, row, col, numRows, numCols) {
    this.sheet = sheet;
    this.row = row;
    this.col = col;
    this.numRows = numRows;
    this.numCols = numCols;
  }
  getValues() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const rowArr = [];
      const src = this.sheet.data[this.row - 1 + r] || [];
      for (let c = 0; c < this.numCols; c++) {
        rowArr.push(src[this.col - 1 + c] !== undefined ? src[this.col - 1 + c] : '');
      }
      out.push(rowArr);
    }
    return out;
  }
  setValues(values) {
    for (let r = 0; r < values.length; r++) {
      const idx = this.row - 1 + r;
      if (!this.sheet.data[idx]) this.sheet.data[idx] = [];
      for (let c = 0; c < values[r].length; c++) {
        this.sheet.data[idx][this.col - 1 + c] = values[r][c];
      }
    }
    return this;
  }
  setValue(val) {
    return this.setValues([[val]]);
  }
  setNumberFormat() { return this; }
  setFontWeight() { return this; }
  setBackground() { return this; }
  clearContent() {
    for (let r = 0; r < this.numRows; r++) {
      const idx = this.row - 1 + r;
      if (!this.sheet.data[idx]) continue;
      for (let c = 0; c < this.numCols; c++) {
        this.sheet.data[idx][this.col - 1 + c] = '';
      }
    }
    return this;
  }
}

class MockSheet {
  constructor(name) {
    this.name = name;
    this.data = [];
  }
  getName() { return this.name; }
  getLastRow() {
    for (let i = this.data.length - 1; i >= 0; i--) {
      if (this.data[i] && this.data[i].some((v) => v !== '' && v !== undefined && v !== null)) {
        return i + 1;
      }
    }
    return 0;
  }
  getRange(row, col, numRows = 1, numCols = 1) {
    if (typeof row === 'string') {
      return new MockRange(this, 1, 1, 1, 1);
    }
    return new MockRange(this, row, col, numRows, numCols);
  }
  setFrozenRows() {}
  deleteRow(rowNum) {
    this.data.splice(rowNum - 1, 1);
  }
}

class MockSpreadsheet {
  constructor() {
    this.sheets = new Map();
  }
  getSpreadsheetTimeZone() { return 'Asia/Taipei'; }
  getSheetByName(name) { return this.sheets.get(name) || null; }
  insertSheet(name) {
    const s = new MockSheet(name);
    this.sheets.set(name, s);
    return s;
  }
  getSheets() { return Array.from(this.sheets.values()); }
  deleteSheet(sheet) { this.sheets.delete(sheet.getName()); }
}

function createGasContext(mockThreads = []) {
  const ss = new MockSpreadsheet();
  const triggers = [];
  const code = fs.readFileSync(CODE_GS_PATH, 'utf8');

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Error,
    isNaN,
    parseInt,
    parseFloat,
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
    },
    DriveApp: {
      createFolder: () => ({
        getId: () => 'folder_mock_1',
        isTrashed: () => false,
        getFoldersByName: () => ({ hasNext: () => false }),
        createFolder: () => ({ createFile: () => ({ getId: () => 'file_mock_1' }) }),
      }),
      getFolderById: () => ({
        getId: () => 'folder_mock_1',
        isTrashed: () => false,
        getFoldersByName: () => ({ hasNext: () => false }),
        createFolder: () => ({ createFile: () => ({ getId: () => 'file_mock_1' }) }),
      }),
    },
    GmailApp: {
      searchCalls: [],
      search(query, start, max) {
        this.searchCalls.push({ query, start, max });
        return mockThreads;
      },
    },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => {
        const i = triggers.indexOf(t);
        if (i >= 0) triggers.splice(i, 1);
      },
      newTrigger: (fnName) => ({
        timeBased: () => ({
          everyDays: () => ({
            atHour: () => ({
              create: () => {
                const t = { getHandlerFunction: () => fnName };
                triggers.push(t);
                return t;
              },
            }),
          }),
        }),
      }),
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => {},
        releaseLock: () => {},
      }),
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (_alg, str) => Array.from(crypto.createHash('sha256').update(String(str), 'utf8').digest()),
      formatDate: (d, _tz, fmt) => {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        if (fmt === 'yyyy-MM-dd') return `${y}-${m}-${day}`;
        return d.toISOString();
      },
      base64Decode: (s) => Buffer.from(s, 'base64'),
      base64Encode: (b) => Buffer.from(b).toString('base64'),
      newBlob: (bytes, mime, name) => ({ bytes, mime, name }),
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (text) => ({
        _text: text,
        setMimeType() { return this; },
        getContent() { return this._text; },
      }),
    },
    Logger: { log: () => {} },
  };

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'Code.gs' });
  const exports = vm.runInContext(
    '({ SHEET_NAMES: typeof SHEET_NAMES !== "undefined" ? SHEET_NAMES : undefined, BILL_HEADERS: typeof BILL_HEADERS !== "undefined" ? BILL_HEADERS : undefined })',
    sandbox
  );
  sandbox.SHEET_NAMES = exports.SHEET_NAMES;
  sandbox.BILL_HEADERS = exports.BILL_HEADERS;
  return { sandbox, ss, triggers };
}

function callPost(sandbox, payload) {
  const res = sandbox.doPost({ postData: { contents: JSON.stringify(payload) } });
  return JSON.parse(res.getContent());
}

// 1. 檢查 SHEET_NAMES / BILL_HEADERS / top-level functions 與 Code.gs.txt 同步
{
  const { sandbox } = createGasContext();
  assert.equal(sandbox.SHEET_NAMES.BILL_ITEMS, 'BillItems', 'SHEET_NAMES.BILL_ITEMS 應為 BillItems');
  const expectedCols = [
    'bill_id',
    'source_type',
    'issuer',
    'bill_date',
    'billing_month',
    'amount',
    'merchant',
    'status',
    'matched_tx_id',
    'gmail_msg_id',
    'gmail_subject',
    'has_pdf_attachment',
    'raw_snippet',
    'created_at',
    'updated_at',
  ];
  for (const col of expectedCols) {
    assert.ok(sandbox.BILL_HEADERS.includes(col), `BILL_HEADERS 缺少欄位 ${col}`);
  }
  assert.equal(typeof sandbox.scheduledSyncGmailBills, 'function', '應定義 scheduledSyncGmailBills');
  assert.equal(typeof sandbox.setupGmailDailyTrigger, 'function', '應定義 setupGmailDailyTrigger');
  assert.equal(typeof sandbox.removeGmailDailyTrigger, 'function', '應定義 removeGmailDailyTrigger');
  assert.equal(typeof sandbox.parseBillEmail_, 'function', '應定義 parseBillEmail_');
  assert.equal(typeof sandbox.parseBillDate_, 'function', '應定義 parseBillDate_');
  assert.equal(typeof sandbox.parseManualBillLines_, 'function', '應定義 parseManualBillLines_');

  const gsRaw = fs.readFileSync(CODE_GS_PATH, 'utf8');
  const txtRaw = fs.readFileSync(CODE_TXT_PATH, 'utf8');
  assert.equal(txtRaw, gsRaw, 'web/Code.gs.txt 必須與 gas/Code.gs 完全同步');
}

// 2. 日期解析（西元年、民國年、短日期跨年）
{
  const { sandbox } = createGasContext();
  assert.equal(sandbox.parseBillDate_('2026/11/25', '2026-12-01'), '2026-11-25');
  assert.equal(sandbox.parseBillDate_('2026-11-05', '2026-12-01'), '2026-11-05');
  assert.equal(sandbox.parseBillDate_('115/11/25', '2026-12-01'), '2026-11-25');
  assert.equal(sandbox.parseBillDate_('115年11月5日', '2026-12-01'), '2026-11-05');
  assert.equal(sandbox.parseBillDate_('11/25', '2026-12-03'), '2026-11-25');
  assert.equal(sandbox.parseBillDate_('12/28', '2027-01-05'), '2026-12-28');
}

// 3. 信用卡 HTML 明細解析（含過濾小計／總計列）
{
  const { sandbox } = createGasContext();
  const items = sandbox.parseBillEmail_({
    msgId: 'msg_cc_001',
    subject: '玉山銀行 115年11月信用卡電子帳單',
    from: '玉山銀行 <estatement@esunbank.com.tw>',
    dateStr: '2026-12-01',
    plainBody: '',
    htmlBody: `
      <html><body>
        <h2>玉山銀行信用卡電子帳單</h2>
        <table>
          <tr><th>消費日</th><th>入帳日</th><th>消費說明</th><th>臺幣金額</th></tr>
          <tr><td>115/11/18</td><td>115/11/20</td><td>星巴克台北站前</td><td>NT$ 165</td></tr>
          <tr><td>2026/11/22</td><td>2026/11/24</td><td>全聯福利中心松山店</td><td>1,280</td></tr>
          <tr><td>2026/11/30</td><td></td><td>本期應繳總金額</td><td>1,445</td></tr>
          <tr><td>2026/11/30</td><td></td><td>最低應繳金額</td><td>1,000</td></tr>
        </table>
      </body></html>
    `,
    attachments: [],
  });
  assert.equal(items.length, 2, `應解析出 2 筆消費明細，實際得到 ${items.length}`);
  assert.equal(items[0].source_type, 'credit_card');
  assert.ok(items[0].issuer.includes('玉山'), `issuer 應辨識玉山，實際為 ${items[0].issuer}`);
  assert.equal(items[0].bill_date, '2026-11-18');
  assert.equal(items[0].amount, 165);
  assert.ok(items[0].merchant.includes('星巴克'));
  assert.equal(items[0].bill_id, 'gmail:msg_cc_001:0');

  assert.equal(items[1].bill_date, '2026-11-22');
  assert.equal(items[1].amount, 1280);
  assert.ok(items[1].merchant.includes('全聯'));
  assert.equal(items[1].bill_id, 'gmail:msg_cc_001:1');
}

// 4. 水電帳單（台電）與電信帳單（中華電信）
{
  const { sandbox } = createGasContext();
  const powerItems = sandbox.parseBillEmail_({
    msgId: 'msg_power_001',
    subject: '台灣電力公司 115年11月電子帳單通知',
    from: '台灣電力公司 <ebill@taipower.com.tw>',
    dateStr: '2026-11-28',
    plainBody: '台灣電力公司電子帳單\n計費月份：115年11月\n繳費期限：115/12/05\n本期應繳總金額：NT$ 2,340元\n感謝您的使用',
    htmlBody: '',
    attachments: [],
  });
  assert.equal(powerItems.length, 1);
  assert.equal(powerItems[0].source_type, 'utility');
  assert.equal(powerItems[0].amount, 2340);
  assert.equal(powerItems[0].bill_date, '2026-12-05');
  assert.equal(powerItems[0].has_pdf_attachment, false);

  const telItems = sandbox.parseBillEmail_({
    msgId: 'msg_cht_001',
    subject: '中華電信 2026年11月行動電話電子帳單',
    from: '中華電信 <ebill@cht.com.tw>',
    dateStr: '2026-11-29',
    plainBody: '親愛的客戶您好\n中華電信行動電話帳單\n本期應繳金額：1,399 元\n繳款截止日：2026/12/10',
    htmlBody: '',
    attachments: [],
  });
  assert.equal(telItems.length, 1);
  assert.equal(telItems[0].source_type, 'telecom');
  assert.ok(telItems[0].issuer.includes('中華電信'));
  assert.equal(telItems[0].amount, 1399);
  assert.equal(telItems[0].bill_date, '2026-12-10');
}

// 5. 加密 PDF 信用卡帳單摘要回退 + has_pdf_attachment 標記
{
  const { sandbox } = createGasContext();
  const pdfItems = sandbox.parseBillEmail_({
    msgId: 'msg_cathay_pdf',
    subject: '國泰世華銀行 2026年11月信用卡電子帳單',
    from: '國泰世華銀行 <service@cathaybk.com.tw>',
    dateStr: '2026-12-01',
    plainBody: '國泰世華銀行信用卡電子帳單\n本期應繳總金額：NT$ 15,680\n繳款截止日：2026/12/08\n詳細明細請見加密 PDF 附件',
    htmlBody: '',
    attachments: [{ name: 'cathay_202611.pdf', contentType: 'application/pdf' }],
  });
  assert.equal(pdfItems.length, 1);
  assert.equal(pdfItems[0].source_type, 'credit_card');
  assert.ok(pdfItems[0].issuer.includes('國泰'));
  assert.equal(pdfItems[0].amount, 15680);
  assert.equal(pdfItems[0].has_pdf_attachment, true);
}

// 6. 非帳單廣告信不產生假帳單
{
  const { sandbox } = createGasContext();
  const spamItems = sandbox.parseBillEmail_({
    msgId: 'msg_promo_001',
    subject: '週末限時優惠活動開跑！',
    from: 'promo@shop.example.com',
    dateStr: '2026-12-01',
    plainBody: '全館滿額免運，歡迎立即選購！',
    htmlBody: '',
    attachments: [],
  });
  assert.equal(spamItems.length, 0);
}

// 7. 手動貼上帳單文字解析（給解開加密 PDF 後複製貼上）
{
  const { sandbox } = createGasContext();
  const pasted = sandbox.parseManualBillLines_(
    '115/11/10 全聯福利中心 850\n115/11/15 台灣中油加油站 1,200\n本期合計 2,050',
    '國泰世華',
    'credit_card',
    '2026-11-30'
  );
  assert.equal(pasted.length, 2);
  assert.ok(pasted[0].bill_id.startsWith('manual:'));
  assert.equal(pasted[0].amount, 850);
  assert.equal(pasted[0].bill_date, '2026-11-10');
  assert.equal(pasted[1].amount, 1200);
  assert.equal(pasted[1].bill_date, '2026-11-15');
}

// 8. 整合測試：doPost 路由（syncGmailBills 去重、importManualBills、updateBillStatus、saveConfig、trigger）
{
  const mockMsg = {
    getId: () => 'msg_int_1',
    getSubject: () => '台灣電力公司 115年11月電子帳單',
    getFrom: () => '台灣電力公司 <ebill@taipower.com.tw>',
    getDate: () => new Date('2026-11-28T09:00:00+08:00'),
    getPlainBody: () => '台灣電力公司電費帳單\n繳費期限：115/12/05\n本期應繳總金額：NT$ 1,890元',
    getBody: () => '',
    getAttachments: () => [],
  };
  const mockThread = {
    getMessages: () => [mockMsg],
  };

  const { sandbox, ss, triggers } = createGasContext([mockThread]);
  sandbox.setupLedger();

  // 設定已知通行碼
  const settingSheet = ss.getSheetByName('Settings');
  sandbox.writeSetting_(settingSheet, 'passcode_hash', sandbox.sha256Hex_('test1234'));

  // 8a. sync 回傳 billItems 與 gmailConfig
  const snap0 = callPost(sandbox, { action: 'sync', passcode: 'test1234' });
  assert.equal(snap0.ok, true);
  assert.ok(Array.isArray(snap0.billItems), 'sync 回傳應含 billItems 陣列');
  assert.ok(snap0.gmailConfig && typeof snap0.gmailConfig.query === 'string', 'sync 回傳應含 gmailConfig');
  assert.equal(snap0.gmailConfig.defaultPayer, 'm1');

  // 8b. 首次 syncGmailBills 匯入 1 筆
  const sync1 = callPost(sandbox, { action: 'syncGmailBills', passcode: 'test1234' });
  assert.equal(sync1.ok, true);
  assert.equal(sync1.addedItems, 1);
  assert.equal(sync1.billItems.length, 1);
  assert.equal(sync1.billItems[0].amount, 1890);

  // 8c. 第二次 syncGmailBills 必須去重（addedItems = 0）
  const sync2 = callPost(sandbox, { action: 'syncGmailBills', passcode: 'test1234' });
  assert.equal(sync2.ok, true);
  assert.equal(sync2.addedItems, 0);
  assert.equal(sync2.skippedDuplicates, 1);
  assert.equal(sync2.billItems.length, 1);

  // 8d. updateBillStatus (mode: 'import') 原子建立交易並標記帳單為 imported
  const billId = sync2.billItems[0].bill_id;
  const imported = callPost(sandbox, {
    action: 'updateBillStatus',
    passcode: 'test1234',
    bill_id: billId,
    mode: 'import',
    transaction: {
      tx_id: 'tx_from_bill_1',
      date: '2026-12-05',
      type: 'expense',
      amount: 1890,
      category: 'home',
      paid_by: 'm1',
      split_mode: 'default_ratio',
      splits_json: JSON.stringify({ m1: 945, m2: 945 }),
      note: '台電電費帳單',
      created_by: 'm1',
    },
  });
  assert.equal(imported.ok, true);
  const updatedBill = imported.billItems.find((b) => b.bill_id === billId);
  assert.equal(updatedBill.status, 'imported');
  assert.equal(updatedBill.matched_tx_id, 'tx_from_bill_1');
  assert.ok(imported.transactions.some((t) => t.tx_id === 'tx_from_bill_1' && t.amount === 1890));

  // 8e. importManualBills 匯入貼上文字並去重
  const man1 = callPost(sandbox, {
    action: 'importManualBills',
    passcode: 'test1234',
    issuer: '國泰世華',
    source_type: 'credit_card',
    raw_text: '115/11/10 全聯福利中心 850\n115/11/15 台灣中油 1,200',
  });
  assert.equal(man1.ok, true);
  assert.equal(man1.addedItems, 2);

  const man2 = callPost(sandbox, {
    action: 'importManualBills',
    passcode: 'test1234',
    issuer: '國泰世華',
    source_type: 'credit_card',
    raw_text: '115/11/10 全聯福利中心 850\n115/11/15 台灣中油 1,200',
  });
  assert.equal(man2.ok, true);
  assert.equal(man2.addedItems, 0);

  // 8f. updateBillStatus (mode: 'ignore' -> 'reopen' -> 'match')
  const manualBillId = man1.billItems.find((b) => b.amount === 850).bill_id;
  const ign = callPost(sandbox, { action: 'updateBillStatus', passcode: 'test1234', bill_id: manualBillId, mode: 'ignore' });
  assert.equal(ign.billItems.find((b) => b.bill_id === manualBillId).status, 'ignored');

  const reop = callPost(sandbox, { action: 'updateBillStatus', passcode: 'test1234', bill_id: manualBillId, mode: 'reopen' });
  assert.equal(reop.billItems.find((b) => b.bill_id === manualBillId).status, 'unmatched');

  const mat = callPost(sandbox, {
    action: 'updateBillStatus',
    passcode: 'test1234',
    bill_id: manualBillId,
    mode: 'match',
    matched_tx_id: 'tx_from_bill_1',
  });
  const matBill = mat.billItems.find((b) => b.bill_id === manualBillId);
  assert.equal(matBill.status, 'matched');
  assert.equal(matBill.matched_tx_id, 'tx_from_bill_1');

  // 8g. saveConfig 儲存 Gmail 設定
  const cfgRes = callPost(sandbox, {
    action: 'saveConfig',
    passcode: 'test1234',
    gmailQuery: 'label:帳單 newer_than:90d',
    gmailDefaultPayer: 'm2',
    gmailMaxThreads: 40,
  });
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.gmailConfig.query, 'label:帳單 newer_than:90d');
  assert.equal(cfgRes.gmailConfig.defaultPayer, 'm2');
  assert.equal(cfgRes.gmailConfig.maxThreads, 40);

  // 8h. Daily trigger setup/remove
  sandbox.setupGmailDailyTrigger();
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].getHandlerFunction(), 'scheduledSyncGmailBills');
  sandbox.removeGmailDailyTrigger();
  assert.equal(triggers.length, 0);
}

console.log('✅ test_gas_bill_parser.mjs ALL PASSED');
