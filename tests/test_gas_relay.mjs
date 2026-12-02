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
const RELAY_GS_PATH = path.join(ROOT, 'gas', 'GmailRelay.gs');
const RELAY_TXT_PATH = path.join(ROOT, 'web', 'GmailRelay.gs.txt');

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
  setValue(val) { return this.setValues([[val]]); }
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
  getLastColumn() {
    let maxCol = 0;
    for (let i = 0; i < this.data.length; i++) {
      const row = this.data[i] || [];
      for (let c = row.length - 1; c >= 0; c--) {
        if (row[c] !== '' && row[c] !== undefined && row[c] !== null) {
          if (c + 1 > maxCol) maxCol = c + 1;
          break;
        }
      }
    }
    return maxCol;
  }
  getRange(row, col, numRows = 1, numCols = 1) {
    if (typeof row === 'string') return new MockRange(this, 1, 1, 1, 1);
    return new MockRange(this, row, col, numRows, numCols);
  }
  setFrozenRows() {}
  deleteRow(rowNum) { this.data.splice(rowNum - 1, 1); }
}

class MockSpreadsheet {
  constructor() { this.sheets = new Map(); }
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

function makeMockUtilities() {
  return {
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
  };
}

function createMainContext(mockThreads = []) {
  const ss = new MockSpreadsheet();
  const code = fs.readFileSync(CODE_GS_PATH, 'utf8');
  const sandbox = {
    console, Date, Math, JSON, Number, String, Array, Object, RegExp, Error, isNaN, parseInt, parseFloat, isFinite,
    SpreadsheetApp: { getActiveSpreadsheet: () => ss },
    DriveApp: {
      createFolder: () => ({ getId: () => 'folder_1', isTrashed: () => false }),
      getFolderById: () => ({ getId: () => 'folder_1', isTrashed: () => false }),
    },
    GmailApp: {
      search: () => mockThreads,
      getInboxUnreadCount: () => 0,
    },
    ScriptApp: {
      getProjectTriggers: () => [],
      deleteTrigger: () => {},
      newTrigger: () => ({ timeBased: () => ({ everyDays: () => ({ atHour: () => ({ create: () => ({}) }) }) }) }),
    },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    Utilities: makeMockUtilities(),
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (text) => ({ _text: text, setMimeType() { return this; }, getContent() { return this._text; } }),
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
  return { sandbox, ss };
}

function createRelayContext({ mockThreads = [], onFetch, configOverrides = {} }) {
  assert.ok(fs.existsSync(RELAY_GS_PATH), '缺少 gas/GmailRelay.gs');
  const code = fs.readFileSync(RELAY_GS_PATH, 'utf8');
  const propStore = new Map();
  const triggers = [];
  const fetchCalls = [];

  const sandbox = {
    console, Date, Math, JSON, Number, String, Array, Object, RegExp, Error, isNaN, parseInt, parseFloat, isFinite,
    GmailApp: {
      search: () => mockThreads,
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        fetchCalls.push({ url, opts });
        const bodyText = onFetch(url, opts);
        return {
          getResponseCode: () => 200,
          getContentText: () => bodyText,
        };
      },
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (propStore.has(k) ? propStore.get(k) : null),
        setProperty: (k, v) => propStore.set(k, String(v)),
        deleteProperty: (k) => propStore.delete(k),
      }),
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
    Session: { getScriptTimeZone: () => 'Asia/Taipei' },
    Utilities: makeMockUtilities(),
    Logger: { log: () => {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'GmailRelay.gs' });
  const cfg = vm.runInContext('RELAY_CONFIG', sandbox);
  Object.assign(cfg, configOverrides);
  return { sandbox, propStore, triggers, fetchCalls };
}

function callPost(sandbox, payload) {
  const res = sandbox.doPost({ postData: { contents: JSON.stringify(payload) } });
  return JSON.parse(res.getContent());
}

// 1. 檢查檔案同步與 BILL_HEADERS 新欄位
{
  assert.ok(fs.existsSync(RELAY_GS_PATH), 'gas/GmailRelay.gs 必須存在');
  assert.ok(fs.existsSync(RELAY_TXT_PATH), 'web/GmailRelay.gs.txt 必須存在');
  assert.equal(fs.readFileSync(RELAY_TXT_PATH, 'utf8'), fs.readFileSync(RELAY_GS_PATH, 'utf8'), 'web/GmailRelay.gs.txt 須與 gas/GmailRelay.gs 完全同步');
  assert.equal(fs.readFileSync(CODE_TXT_PATH, 'utf8'), fs.readFileSync(CODE_GS_PATH, 'utf8'), 'web/Code.gs.txt 須與 gas/Code.gs 完全同步');

  const { sandbox } = createMainContext();
  assert.ok(sandbox.BILL_HEADERS.includes('owner_member_id'), 'BILL_HEADERS 應含 owner_member_id');
  assert.ok(sandbox.BILL_HEADERS.includes('source_account'), 'BILL_HEADERS 應含 source_account');
}

// 2. 既有 15 欄 BillItems 試算表自動升級補齊表頭（向下相容）
{
  const { sandbox, ss } = createMainContext();
  sandbox.setupLedger();
  const sheet = ss.getSheetByName('BillItems');
  // 模擬舊版僅 15 欄的表頭與一筆舊資料
  sheet.data = [
    sandbox.BILL_HEADERS.slice(0, 15),
    ['gmail:old_1:0', 'utility', '台灣電力公司', '2026-11-20', '2026-11', 999, '電費', 'unmatched', '', 'old_1', '電費通知', false, '', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z'],
  ];
  const settingSheet = ss.getSheetByName('Settings');
  sandbox.writeSetting_(settingSheet, 'passcode_hash', sandbox.sha256Hex_('pass9999'));

  const snap = callPost(sandbox, { action: 'sync', passcode: 'pass9999' });
  assert.equal(snap.ok, true);
  assert.equal(sheet.data[0].length, sandbox.BILL_HEADERS.length, '應自動補齊 BillItems 缺少的新欄位表頭');
  assert.equal(snap.billItems.length, 1);
  assert.equal(snap.billItems[0].bill_id, 'gmail:old_1:0');
  assert.equal(snap.billItems[0].owner_member_id, '');
  assert.equal(snap.billItems[0].source_account, '');
}

// 3. 端到端測試：副 Gmail 轉送腳本 -> pushExternalBills -> 主帳本 BillItems（分批、去重、跨帳號防碰撞、成員歸屬）
{
  const mainThread = {
    getMessages: () => [{
      getId: () => 'shared_id_1',
      getSubject: () => '台灣電力公司 115年11月電子帳單',
      getFrom: () => '台灣電力公司 <ebill@taipower.com.tw>',
      getDate: () => new Date('2026-11-28T09:00:00+08:00'),
      getPlainBody: () => '台灣電力公司電費帳單\n繳費期限：115/12/05\n本期應繳總金額：NT$ 1,500元',
      getBody: () => '',
      getAttachments: () => [],
    }],
  };

  const { sandbox: main, ss } = createMainContext([mainThread]);
  main.setupLedger();
  main.writeSetting_(ss.getSheetByName('Settings'), 'passcode_hash', main.sha256Hex_('secret42'));

  // 通行碼驗證失敗
  const badAuth = callPost(main, { action: 'pushExternalBills', passcode: 'wrong', emails: [] });
  assert.equal(badAuth.ok, false);
  assert.equal(badAuth.code, 'AUTH_FAILED');

  // 主帳號先同步（msgId = 'shared_id_1'）
  const mainSync = callPost(main, { action: 'syncGmailBills', passcode: 'secret42' });
  assert.equal(mainSync.ok, true);
  assert.equal(mainSync.addedItems, 1);

  // 副 Gmail 帳號有 3 封信（其中第 1 封故意也叫 shared_id_1 測跨帳號不碰撞！）
  const relayThreads = [
    {
      getMessages: () => [{
        getId: () => 'shared_id_1',
        getSubject: () => '遠傳電信 2026年11月電子帳單',
        getFrom: () => '遠傳電信 <ebill@fetnet.net>',
        getDate: () => new Date('2026-11-29T10:00:00+08:00'),
        getPlainBody: () => '遠傳電信電子帳單\n本期應繳金額：NT$ 699 元\n繳款截止日：2026/12/12',
        getBody: () => '',
        getAttachments: () => [],
      }],
    },
    {
      getMessages: () => [{
        getId: () => 'relay_cc_2',
        getSubject: () => '玉山銀行 115年11月信用卡電子帳單',
        getFrom: () => '玉山銀行 <estatement@esunbank.com.tw>',
        getDate: () => new Date('2026-12-01T08:00:00+08:00'),
        getPlainBody: '',
        getBody: '<table><tr><td>115/11/20</td><td>星巴克</td><td>165</td></tr><tr><td>115/11/21</td><td>全聯福利中心</td><td>880</td></tr></table>',
        getAttachments: () => [],
      }],
    },
    {
      getMessages: () => [{
        getId: () => 'relay_pdf_3',
        getSubject: () => '國泰世華銀行 2026年11月信用卡電子帳單',
        getFrom: () => '國泰世華銀行 <service@cathaybk.com.tw>',
        getDate: () => new Date('2026-12-01T09:00:00+08:00'),
        getPlainBody: '國泰世華銀行電子帳單\n本期應繳總金額：NT$ 8,800\n繳款截止日：2026/12/10',
        getBody: '',
        getAttachments: () => [{ getName: () => 'bill.pdf', getContentType: () => 'application/pdf' }],
      }],
    },
  ];

  const { sandbox: relay, triggers, fetchCalls } = createRelayContext({
    mockThreads: relayThreads,
    configOverrides: {
      MAIN_API_URL: 'https://script.google.com/macros/s/mock/exec',
      PASSCODE: 'secret42',
      OWNER_MEMBER_ID: 'm2',
      SOURCE_ACCOUNT: '伴侶Gmail',
      BATCH_SIZE: 2,
    },
    onFetch: (_url, opts) => {
      const res = main.doPost({ postData: { contents: opts.payload } });
      return res.getContent();
    },
  });

  // 首次同步：3 封信分 2 批推送，主帳本應新增 4 筆（遠傳 1 + 玉山 2 + 國泰 PDF 1），加上主信箱原有 1 筆 = 共 5 筆
  const r1 = relay.syncRelayGmailBills();
  assert.equal(fetchCalls.length, 2, 'BATCH_SIZE=2 時 3 封信應分 2 批推送');
  assert.equal(r1.addedItems, 4, `應新增 4 筆，實際 ${r1.addedItems}`);

  const snapAfter = callPost(main, { action: 'sync', passcode: 'secret42' });
  assert.equal(snapAfter.billItems.length, 5, '主帳號與副帳號同 msgId 不應碰撞，總計應有 5 筆');
  const relayBills = snapAfter.billItems.filter((b) => b.source_account === '伴侶Gmail');
  assert.equal(relayBills.length, 4);
  for (const b of relayBills) {
    assert.equal(b.owner_member_id, 'm2');
  }

  // 第二次同步：PropertiesService 已快取已送 msgId，不應重複打網路
  const callsBefore = fetchCalls.length;
  const r2 = relay.syncRelayGmailBills();
  assert.equal(fetchCalls.length, callsBefore, '已成功推送的信件不應重複傳送');
  assert.equal(r2.addedItems, 0);

  // 清空快取重送：主帳本 bill_id 去重保底，不新增重複列
  relay.resetRelayHistory();
  const r3 = relay.syncRelayGmailBills();
  assert.equal(r3.addedItems, 0);
  assert.equal(r3.skippedDuplicates, 4);
  const snapFinal = callPost(main, { action: 'sync', passcode: 'secret42' });
  assert.equal(snapFinal.billItems.length, 5);

  // 排程設定與移除
  relay.setupRelayDailyTrigger();
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].getHandlerFunction(), 'syncRelayGmailBills');
  relay.removeRelayDailyTrigger();
  assert.equal(triggers.length, 0);
}

console.log('✅ test_gas_relay.mjs ALL PASSED');
