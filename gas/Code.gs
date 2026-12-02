/**
 * 雲端共同記帳 (Shared Ledger) — Google Apps Script 後端 API
 *
 * 使用步驟：
 * 1. 建立一份空白 Google 試算表，點選上方選單「擴充功能 > Apps Script」。
 * 2. 將本檔案內容完整貼入 Code.gs 並儲存。
 * 3. 上方函式下拉選單選擇 `setupLedger`，點擊「執行」並完成 Google 權限授權。
 * 4. 查看下方「執行記錄」取得自動產生的「帳本通行碼」（也可執行 `setInitialPasscode` 自訂）。
 * 5. 點選右上角「部署 > 新增部署作業」，類型選「網頁應用程式」：
 *    - 執行身分：我 (Me)
 *    - 誰可以存取：所有人 (Anyone)
 * 6. 複製部署後的「網頁應用程式網址 (`https://script.google.com/macros/s/.../exec`)」，貼入 iPhone 記帳網頁即可連線！
 */

const SHEET_NAMES = {
  TRANSACTIONS: 'Transactions',
  MEMBERS: 'Members',
  CATEGORIES: 'Categories',
  SETTINGS: 'Settings',
  BILL_ITEMS: 'BillItems',
};

const DEFAULT_GMAIL_QUERY =
  '(帳單 OR 電子帳單 OR 對帳單 OR 消費明細 OR 應繳總金額 OR 電費 OR 水費 OR 電信費 OR 瓦斯費) newer_than:65d';

const TX_HEADERS = [
  'tx_id',
  'status',
  'date',
  'type',
  'amount',
  'category',
  'paid_by',
  'split_mode',
  'splits_json',
  'note',
  'receipt_file_id',
  'receipt_url',
  'created_by',
  'created_at',
  'updated_at',
];

const MEMBER_HEADERS = [
  'member_id',
  'name',
  'color',
  'default_weight',
  'active',
];

const CATEGORY_HEADERS = [
  'cat_id',
  'type',
  'name',
  'icon',
  'monthly_budget',
  'sort_order',
];

const SETTING_HEADERS = ['key', 'value'];

const BILL_HEADERS = [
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
  'owner_member_id',
  'source_account',
];

/**
 * 一鍵初始化試算表結構、預設成員與分類、雲端硬碟收據資料夾及初始通行碼
 */
function setupLedger() {
  const ss = getBoundSpreadsheet_();

  const txSheet = ensureSheet_(ss, SHEET_NAMES.TRANSACTIONS, TX_HEADERS);
  const memberSheet = ensureSheet_(ss, SHEET_NAMES.MEMBERS, MEMBER_HEADERS);
  const catSheet = ensureSheet_(ss, SHEET_NAMES.CATEGORIES, CATEGORY_HEADERS);
  const settingSheet = ensureSheet_(ss, SHEET_NAMES.SETTINGS, SETTING_HEADERS);
  const billSheet = ensureSheet_(ss, SHEET_NAMES.BILL_ITEMS, BILL_HEADERS);

  // 初始化預設成員（若尚無資料）
  if (memberSheet.getLastRow() <= 1) {
    memberSheet.getRange(2, 1, 2, MEMBER_HEADERS.length).setValues([
      ['m1', '成員 A', '#0F766E', 1, true],
      ['m2', '成員 B', '#D97706', 1, true],
    ]);
  }

  // 初始化預設分類（若尚無資料）
  if (catSheet.getLastRow() <= 1) {
    const defaultCats = [
      ['food', 'expense', '餐飲美食', '🍜', 12000, 1],
      ['groceries', 'expense', '日用採買', '🛒', 5000, 2],
      ['transport', 'expense', '交通通勤', '🚇', 3000, 3],
      ['home', 'expense', '居家水電', '🏠', 10000, 4],
      ['entertainment', 'expense', '休閒娛樂', '🎬', 4000, 5],
      ['travel', 'expense', '旅遊住宿', '✈️', 0, 6],
      ['shopping', 'expense', '服飾購物', '🛍️', 4000, 7],
      ['medical', 'expense', '醫療保健', '💊', 2000, 8],
      ['other', 'expense', '其他支出', '📦', 2000, 9],
      ['salary', 'income', '薪資獎金', '💰', 0, 10],
      ['shared_fund', 'income', '公費注入', '🏦', 0, 11],
      ['other_inc', 'income', '其他收入', '✨', 0, 12],
    ];
    catSheet.getRange(2, 1, defaultCats.length, CATEGORY_HEADERS.length).setValues(defaultCats);
  }

  // 確保文字欄格式不跑掉
  txSheet.getRange('A:C').setNumberFormat('@');
  txSheet.getRange('I:O').setNumberFormat('@');
  billSheet.getRange('A:E').setNumberFormat('@');
  billSheet.getRange('G:K').setNumberFormat('@');
  billSheet.getRange('M:Q').setNumberFormat('@');

  const settings = readSettingsMap_(settingSheet);

  if (!settings.ledger_name) {
    writeSetting_(settingSheet, 'ledger_name', '我們的共同帳本');
  }
  if (!settings.currency) {
    writeSetting_(settingSheet, 'currency', 'TWD');
  }
  if (!settings.sync_version) {
    writeSetting_(settingSheet, 'sync_version', '1');
  }
  if (!settings.gmail_query) {
    writeSetting_(settingSheet, 'gmail_query', DEFAULT_GMAIL_QUERY);
  }
  if (!settings.gmail_default_payer) {
    writeSetting_(settingSheet, 'gmail_default_payer', 'm1');
  }
  if (!settings.gmail_max_threads) {
    writeSetting_(settingSheet, 'gmail_max_threads', '30');
  }

  // 預先觸發 Gmail 唯讀權限授權聲明（Apps Script 授權對話框會一次納入）
  try {
    GmailApp.getInboxUnreadCount();
  } catch (err) {
    // 測試環境或尚未授權時不中斷初始化
  }

  // 建立或驗證 Google Drive 收據專屬資料夾
  let folderId = settings.receipt_folder_id || '';
  let folderValid = false;
  if (folderId) {
    try {
      const existingFolder = DriveApp.getFolderById(folderId);
      folderValid = !existingFolder.isTrashed();
    } catch (err) {
      folderValid = false;
    }
  }
  if (!folderValid) {
    const folder = DriveApp.createFolder('雲端共同記帳_收據附件');
    folderId = folder.getId();
    writeSetting_(settingSheet, 'receipt_folder_id', folderId);
  }

  // 建立初始通行碼（若尚未設定）
  let generatedCode = '';
  if (!settings.passcode_hash && !settings.passcode) {
    generatedCode = generateRandomCode_(10);
    writeSetting_(settingSheet, 'passcode_hash', sha256Hex_(generatedCode));
  }

  // 移除預設空白「工作表1 / Sheet1」（若存在且為空）
  cleanupDefaultBlankSheet_(ss);

  const msgLines = [
    '✅ 雲端共同記帳初始化完成！',
    '📁 收據雲端資料夾 ID: ' + folderId,
  ];
  if (generatedCode) {
    msgLines.push('🔑 初始帳本通行碼（請妥善保存，設定網頁連線時輸入）: ' + generatedCode);
  } else {
    msgLines.push('🔑 帳本通行碼已存在（如需重設請在上方修改並執行 resetPasscodeManually 函式）。');
  }
  console.log(msgLines.join('\n'));
  Logger.log(msgLines.join('\n'));
}

/**
 * 如忘記通行碼，可將下方 '請輸入新通行碼' 改成想要的密碼後手動點選「執行」
 */
function resetPasscodeManually() {
  const NEW_PASSCODE = '請輸入新通行碼';
  if (!NEW_PASSCODE || NEW_PASSCODE === '請輸入新通行碼' || NEW_PASSCODE.length < 4) {
    throw new Error('請先將程式碼中的 NEW_PASSCODE 修改為至少 4 碼的新通行碼再執行！');
  }
  const ss = getBoundSpreadsheet_();
  const settingSheet = ensureSheet_(ss, SHEET_NAMES.SETTINGS, SETTING_HEADERS);
  writeSetting_(settingSheet, 'passcode_hash', sha256Hex_(NEW_PASSCODE));
  deleteSettingKey_(settingSheet, 'passcode');
  console.log('✅ 通行碼已更新完成！');
}

/**
 * 瀏覽器直接開啟網址時的健康檢查回應
 */
function doGet() {
  return jsonResponse_({
    ok: true,
    service: 'shared-ledger-gas',
    version: '1.0.0',
    message: 'API 運作正常！請回到記帳 PWA 網頁貼上此網址完成連線。',
  });
}

/**
 * 處理前端 POST JSON 請求（Content-Type: text/plain;charset=utf-8 免除 CORS preflight）
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ ok: false, error: '空白的請求內容' });
    }

    const body = JSON.parse(e.postData.contents);
    const action = String(body.action || '').trim();
    const passcode = String(body.passcode || '');

    const ss = getBoundSpreadsheet_();
    const settingSheet = ensureSheet_(ss, SHEET_NAMES.SETTINGS, SETTING_HEADERS);

    if (!verifyPasscode_(settingSheet, passcode)) {
      return jsonResponse_({ ok: false, code: 'AUTH_FAILED', error: '帳本通行碼不正確' });
    }

    if (action === 'ping') {
      const settings = readSettingsMap_(settingSheet);
      return jsonResponse_({
        ok: true,
        ledgerName: settings.ledger_name || '我們的共同帳本',
        currency: settings.currency || 'TWD',
        syncVersion: Number(settings.sync_version || 1),
      });
    }

    if (action === 'sync') {
      return jsonResponse_(buildSnapshot_(ss));
    }

    if (action === 'batchSync') {
      const lock = LockService.getScriptLock();
      lock.waitLock(15000);
      try {
        const items = Array.isArray(body.items) ? body.items : [];
        const applied = applyBatchTransactions_(ss, settingSheet, items);
        const nextVer = bumpSyncVersion_(settingSheet);
        const snapshot = buildSnapshot_(ss);
        snapshot.syncVersion = nextVer;
        snapshot.applied = applied;
        return jsonResponse_(snapshot);
      } finally {
        lock.releaseLock();
      }
    }

    if (action === 'getReceiptImage') {
      const fileId = String(body.fileId || '').trim();
      if (!fileId) {
        return jsonResponse_({ ok: false, error: '缺少收據檔案 ID' });
      }
      if (!isKnownReceiptFileId_(ss, fileId)) {
        return jsonResponse_({ ok: false, code: 'FORBIDDEN_FILE', error: '找不到對應的帳務收據紀錄' });
      }
      const file = DriveApp.getFileById(fileId);
      const blob = file.getBlob();
      const mimeType = blob.getContentType() || 'image/jpeg';
      const base64 = Utilities.base64Encode(blob.getBytes());
      return jsonResponse_({
        ok: true,
        fileId: fileId,
        mimeType: mimeType,
        base64: base64,
      });
    }

    if (action === 'saveConfig') {
      const lock = LockService.getScriptLock();
      lock.waitLock(15000);
      try {
        applyConfigUpdate_(ss, settingSheet, body);
        bumpSyncVersion_(settingSheet);
        return jsonResponse_(buildSnapshot_(ss));
      } finally {
        lock.releaseLock();
      }
    }

    if (action === 'syncGmailBills') {
      const lock = LockService.getScriptLock();
      lock.waitLock(20000);
      try {
        return jsonResponse_(syncGmailBillsInternal_(ss, settingSheet, body.query));
      } finally {
        lock.releaseLock();
      }
    }

    if (action === 'pushExternalBills') {
      const lock = LockService.getScriptLock();
      lock.waitLock(20000);
      try {
        return jsonResponse_(pushExternalBillsInternal_(ss, settingSheet, body));
      } finally {
        lock.releaseLock();
      }
    }

    if (action === 'importManualBills') {
      const lock = LockService.getScriptLock();
      lock.waitLock(15000);
      try {
        const rawText = String(body.raw_text || '');
        if (!rawText.trim()) {
          return jsonResponse_({ ok: false, error: '請先貼上帳單消費明細文字' });
        }
        const parsed = parseManualBillLines_(
          rawText,
          String(body.issuer || '').trim(),
          String(body.source_type || 'credit_card').trim(),
          String(body.default_date || '').trim()
        );
        const stats = appendBillItems_(ss, parsed);
        if (stats.addedItems > 0) {
          bumpSyncVersion_(settingSheet);
        }
        const snapshot = buildSnapshot_(ss);
        snapshot.addedItems = stats.addedItems;
        snapshot.skippedDuplicates = stats.skippedDuplicates;
        return jsonResponse_(snapshot);
      } finally {
        lock.releaseLock();
      }
    }

    if (action === 'updateBillStatus') {
      const lock = LockService.getScriptLock();
      lock.waitLock(15000);
      try {
        return jsonResponse_(applyBillStatusUpdate_(ss, settingSheet, body));
      } finally {
        lock.releaseLock();
      }
    }

    if (action === 'changePasscode') {
      const newPasscode = String(body.newPasscode || '').trim();
      if (newPasscode.length < 4) {
        return jsonResponse_({ ok: false, error: '新通行碼長度至少需 4 個字元' });
      }
      const lock = LockService.getScriptLock();
      lock.waitLock(10000);
      try {
        writeSetting_(settingSheet, 'passcode_hash', sha256Hex_(newPasscode));
        deleteSettingKey_(settingSheet, 'passcode');
        return jsonResponse_({ ok: true });
      } finally {
        lock.releaseLock();
      }
    }

    return jsonResponse_({ ok: false, error: '不支援的操作類型: ' + action });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
}

/* ==================== 內部實作函式 ==================== */

function getBoundSpreadsheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('找不到綁定的試算表。請從 Google 試算表內點選「擴充功能 > Apps Script」建立專案！');
  }
  return ss;
}

function ensureSheet_(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#F1F5F9');
    sheet.setFrozenRows(1);
  } else {
    // 向下相容：若既有工作表第 1 列欄數不足或缺失尾端新表頭，自動補寫缺少的表頭而不清除既有資料列
    const existingRow = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
    for (let c = 0; c < headers.length; c++) {
      if (!String(existingRow[c] || '').trim()) {
        sheet
          .getRange(1, c + 1)
          .setValue(headers[c])
          .setFontWeight('bold')
          .setBackground('#F1F5F9');
      }
    }
  }
  return sheet;
}

function cleanupDefaultBlankSheet_(ss) {
  const sheets = ss.getSheets();
  if (sheets.length <= 1) return;
  for (let i = 0; i < sheets.length; i++) {
    const s = sheets[i];
    const n = s.getName();
    if ((n === '工作表1' || n === 'Sheet1') && s.getLastRow() === 0) {
      ss.deleteSheet(s);
    }
  }
}

function readSettingsMap_(settingSheet) {
  const lastRow = settingSheet.getLastRow();
  const map = {};
  if (lastRow <= 1) return map;
  const rows = settingSheet.getRange(2, 1, lastRow - 1, 2).getValues();
  for (let i = 0; i < rows.length; i++) {
    const k = String(rows[i][0] || '').trim();
    if (k) {
      map[k] = String(rows[i][1] === undefined || rows[i][1] === null ? '' : rows[i][1]);
    }
  }
  return map;
}

function writeSetting_(settingSheet, key, value) {
  const lastRow = settingSheet.getLastRow();
  if (lastRow > 1) {
    const rows = settingSheet.getRange(2, 1, lastRow - 1, 2).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][0]).trim() === key) {
        settingSheet.getRange(i + 2, 2).setNumberFormat('@').setValue(String(value));
        return;
      }
    }
  }
  const targetRow = lastRow + 1;
  settingSheet.getRange(targetRow, 1, 1, 2).setNumberFormat('@').setValues([[key, String(value)]]);
}

function deleteSettingKey_(settingSheet, key) {
  const lastRow = settingSheet.getLastRow();
  if (lastRow <= 1) return;
  const rows = settingSheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i][0]).trim() === key) {
      settingSheet.deleteRow(i + 2);
    }
  }
}

function bumpSyncVersion_(settingSheet) {
  const settings = readSettingsMap_(settingSheet);
  const next = (Number(settings.sync_version || 1) || 1) + 1;
  writeSetting_(settingSheet, 'sync_version', String(next));
  return next;
}

function verifyPasscode_(settingSheet, inputPasscode) {
  if (!inputPasscode) return false;
  const settings = readSettingsMap_(settingSheet);
  const inputHash = sha256Hex_(inputPasscode);

  if (settings.passcode_hash) {
    return constantTimeEqual_(settings.passcode_hash.toLowerCase(), inputHash.toLowerCase());
  }
  // 相容使用者直接在試算表 Settings 填入明文 passcode 欄位，驗證通過後自動升級為雜湊
  if (settings.passcode) {
    const matched = constantTimeEqual_(settings.passcode, inputPasscode);
    if (matched) {
      writeSetting_(settingSheet, 'passcode_hash', inputHash);
      deleteSettingKey_(settingSheet, 'passcode');
    }
    return matched;
  }
  return false;
}

function sha256Hex_(str) {
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    str,
    Utilities.Charset.UTF_8
  );
  return digest
    .map(function (b) {
      const v = b < 0 ? b + 256 : b;
      return ('0' + v.toString(16)).slice(-2);
    })
    .join('');
}

function constantTimeEqual_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let diff = a.length ^ b.length;
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function generateRandomCode_(len) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

function buildSnapshot_(ss) {
  const txSheet = ensureSheet_(ss, SHEET_NAMES.TRANSACTIONS, TX_HEADERS);
  const memberSheet = ensureSheet_(ss, SHEET_NAMES.MEMBERS, MEMBER_HEADERS);
  const catSheet = ensureSheet_(ss, SHEET_NAMES.CATEGORIES, CATEGORY_HEADERS);
  const settingSheet = ensureSheet_(ss, SHEET_NAMES.SETTINGS, SETTING_HEADERS);
  const billSheet = ensureSheet_(ss, SHEET_NAMES.BILL_ITEMS, BILL_HEADERS);

  const settings = readSettingsMap_(settingSheet);
  const tz = ss.getSpreadsheetTimeZone() || 'Asia/Taipei';

  // 讀取成員
  const members = [];
  if (memberSheet.getLastRow() > 1) {
    const mRows = memberSheet.getRange(2, 1, memberSheet.getLastRow() - 1, MEMBER_HEADERS.length).getValues();
    for (let i = 0; i < mRows.length; i++) {
      const r = mRows[i];
      if (!r[0]) continue;
      members.push({
        member_id: String(r[0]),
        name: String(r[1] || r[0]),
        color: String(r[2] || '#0F766E'),
        default_weight: Number(r[3]) >= 0 ? Number(r[3]) : 1,
        active: r[4] !== false && String(r[4]).toLowerCase() !== 'false',
      });
    }
  }

  // 讀取分類
  const categories = [];
  if (catSheet.getLastRow() > 1) {
    const cRows = catSheet.getRange(2, 1, catSheet.getLastRow() - 1, CATEGORY_HEADERS.length).getValues();
    for (let i = 0; i < cRows.length; i++) {
      const r = cRows[i];
      if (!r[0]) continue;
      categories.push({
        cat_id: String(r[0]),
        type: String(r[1] || 'expense'),
        name: String(r[2] || r[0]),
        icon: String(r[3] || '📦'),
        monthly_budget: Number(r[4] || 0),
        sort_order: Number(r[5] || i + 1),
      });
    }
  }

  // 讀取帳務紀錄（包含已軟刪除項目，讓多支手機都能同步刪除狀態）
  const transactions = [];
  if (txSheet.getLastRow() > 1) {
    const tRows = txSheet.getRange(2, 1, txSheet.getLastRow() - 1, TX_HEADERS.length).getValues();
    for (let i = 0; i < tRows.length; i++) {
      const r = tRows[i];
      const txId = String(r[0] || '').trim();
      if (!txId) continue;
      transactions.push({
        tx_id: txId,
        status: String(r[1] || 'active'),
        date: formatDateCell_(r[2], tz),
        type: String(r[3] || 'expense'),
        amount: Number(r[4] || 0),
        category: String(r[5] || 'other'),
        paid_by: String(r[6] || ''),
        split_mode: String(r[7] || 'default_ratio'),
        splits_json: String(r[8] || '{}'),
        note: String(r[9] || ''),
        receipt_file_id: String(r[10] || ''),
        receipt_url: String(r[11] || ''),
        created_by: String(r[12] || ''),
        created_at: formatIsoCell_(r[13]),
        updated_at: formatIsoCell_(r[14]),
      });
    }
  }

  // 讀取帳單與對帳項目
  const billItems = [];
  if (billSheet.getLastRow() > 1) {
    const bRows = billSheet.getRange(2, 1, billSheet.getLastRow() - 1, BILL_HEADERS.length).getValues();
    for (let i = 0; i < bRows.length; i++) {
      const r = bRows[i];
      const billId = String(r[0] || '').trim();
      if (!billId) continue;
      const billDate = formatDateCell_(r[3], tz);
      const rawMonth = r[4];
      const billingMonth =
        Object.prototype.toString.call(rawMonth) === '[object Date]' && !isNaN(rawMonth.getTime())
          ? formatDateCell_(rawMonth, tz).slice(0, 7)
          : String(rawMonth || '').trim().slice(0, 7) || billDate.slice(0, 7);
      billItems.push({
        bill_id: billId,
        source_type: String(r[1] || 'credit_card'),
        issuer: String(r[2] || ''),
        bill_date: billDate,
        billing_month: billingMonth,
        amount: Number(r[5] || 0),
        merchant: String(r[6] || ''),
        status: String(r[7] || 'unmatched'),
        matched_tx_id: String(r[8] || ''),
        gmail_msg_id: String(r[9] || ''),
        gmail_subject: String(r[10] || ''),
        has_pdf_attachment: r[11] === true || String(r[11]).toLowerCase() === 'true',
        raw_snippet: String(r[12] || ''),
        created_at: formatIsoCell_(r[13]),
        updated_at: formatIsoCell_(r[14]),
        owner_member_id: String(r[15] || ''),
        source_account: String(r[16] || ''),
      });
    }
  }

  return {
    ok: true,
    ledgerName: settings.ledger_name || '我們的共同帳本',
    currency: settings.currency || 'TWD',
    syncVersion: Number(settings.sync_version || 1),
    members: members,
    categories: categories,
    transactions: transactions,
    billItems: billItems,
    gmailConfig: {
      query: settings.gmail_query || DEFAULT_GMAIL_QUERY,
      defaultPayer: settings.gmail_default_payer || 'm1',
      maxThreads: Number(settings.gmail_max_threads || 30) || 30,
      lastSyncAt: settings.gmail_last_sync_at || '',
      dailyTriggerEnabled: String(settings.gmail_daily_trigger || '').toLowerCase() === 'true',
    },
  };
}

function applyBatchTransactions_(ss, settingSheet, items) {
  const txSheet = ensureSheet_(ss, SHEET_NAMES.TRANSACTIONS, TX_HEADERS);
  const settings = readSettingsMap_(settingSheet);
  const lastRow = txSheet.getLastRow();

  // 建立 tx_id -> { rowIndex (1-based), rowValues } 索引
  const existingMap = {};
  if (lastRow > 1) {
    const allRows = txSheet.getRange(2, 1, lastRow - 1, TX_HEADERS.length).getValues();
    for (let i = 0; i < allRows.length; i++) {
      const id = String(allRows[i][0] || '').trim();
      if (id) {
        existingMap[id] = {
          rowNumber: i + 2,
          values: allRows[i],
        };
      }
    }
  }

  const nowIso = new Date().toISOString();
  const results = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const txId = String(item.tx_id || '').trim();
    if (!txId) continue;

    const existing = existingMap[txId];
    const incomingUpdated = String(item.updated_at || nowIso);

    if (existing) {
      const existingUpdated = formatIsoCell_(existing.values[14]);
      if (existingUpdated && incomingUpdated < existingUpdated) {
        results.push({ tx_id: txId, action: 'skipped_older' });
        continue;
      }
    }

    let receiptFileId = existing ? String(existing.values[10] || '') : String(item.receipt_file_id || '');
    let receiptUrl = existing ? String(existing.values[11] || '') : String(item.receipt_url || '');

    if (item.remove_receipt) {
      receiptFileId = '';
      receiptUrl = '';
    }

    if (item.receipt_base64 && String(item.status || 'active') !== 'deleted') {
      const uploaded = saveReceiptToDrive_(settings, settingSheet, item);
      receiptFileId = uploaded.fileId;
      receiptUrl = uploaded.url;
    }

    const splitsStr =
      typeof item.splits_json === 'string'
        ? item.splits_json
        : JSON.stringify(item.splits || {});

    const rowValues = [
      txId,
      String(item.status || 'active'),
      String(item.date || nowIso.slice(0, 10)),
      String(item.type || 'expense'),
      Number(item.amount || 0),
      String(item.category || 'other'),
      String(item.paid_by || ''),
      String(item.split_mode || 'default_ratio'),
      splitsStr,
      String(item.note || ''),
      receiptFileId,
      receiptUrl,
      existing && existing.values[12] ? String(existing.values[12]) : String(item.created_by || ''),
      existing && existing.values[13] ? formatIsoCell_(existing.values[13]) : String(item.created_at || nowIso),
      incomingUpdated,
    ];

    if (existing) {
      const range = txSheet.getRange(existing.rowNumber, 1, 1, TX_HEADERS.length);
      txSheet.getRange(existing.rowNumber, 1, 1, 3).setNumberFormat('@');
      txSheet.getRange(existing.rowNumber, 9, 1, 7).setNumberFormat('@');
      range.setValues([rowValues]);
      existing.values = rowValues;
      results.push({ tx_id: txId, action: 'updated', receipt_file_id: receiptFileId });
    } else {
      const newRowNum = txSheet.getLastRow() + 1;
      txSheet.getRange(newRowNum, 1, 1, 3).setNumberFormat('@');
      txSheet.getRange(newRowNum, 9, 1, 7).setNumberFormat('@');
      txSheet.getRange(newRowNum, 1, 1, TX_HEADERS.length).setValues([rowValues]);
      existingMap[txId] = { rowNumber: newRowNum, values: rowValues };
      results.push({ tx_id: txId, action: 'inserted', receipt_file_id: receiptFileId });
    }
  }

  return results;
}

function saveReceiptToDrive_(settings, settingSheet, item) {
  let rootFolder = null;
  if (settings.receipt_folder_id) {
    try {
      const f = DriveApp.getFolderById(settings.receipt_folder_id);
      if (!f.isTrashed()) rootFolder = f;
    } catch (e) {
      rootFolder = null;
    }
  }
  if (!rootFolder) {
    rootFolder = DriveApp.createFolder('雲端共同記帳_收據附件');
    settings.receipt_folder_id = rootFolder.getId();
    writeSetting_(settingSheet, 'receipt_folder_id', settings.receipt_folder_id);
  }

  const dateStr = String(item.date || new Date().toISOString().slice(0, 10));
  const yearMonth = /^\d{4}-\d{2}/.test(dateStr) ? dateStr.slice(0, 7) : '未分類月份';

  let monthFolder = null;
  const subIter = rootFolder.getFoldersByName(yearMonth);
  if (subIter.hasNext()) {
    monthFolder = subIter.next();
  } else {
    monthFolder = rootFolder.createFolder(yearMonth);
  }

  const mimeType = String(item.receipt_mime || 'image/jpeg');
  const ext = mimeType.indexOf('png') >= 0 ? 'png' : 'jpg';
  const cleanDate = dateStr.replace(/[^0-9]/g, '').slice(0, 8) || 'receipt';
  const safeCat = String(item.category || 'tx').replace(/[\\\/:*?"<>|]/g, '_');
  const shortId = String(item.tx_id || '').slice(0, 8);
  const fileName = cleanDate + '_' + safeCat + '_' + Number(item.amount || 0) + '_' + shortId + '.' + ext;

  const rawBase64 = String(item.receipt_base64).replace(/^data:[^;]+;base64,/, '');
  const bytes = Utilities.base64Decode(rawBase64);
  const blob = Utilities.newBlob(bytes, mimeType, fileName);
  const file = monthFolder.createFile(blob);

  return {
    fileId: file.getId(),
    url: 'https://drive.google.com/file/d/' + file.getId() + '/view',
  };
}

function isKnownReceiptFileId_(ss, fileId) {
  const txSheet = ss.getSheetByName(SHEET_NAMES.TRANSACTIONS);
  if (!txSheet || txSheet.getLastRow() <= 1) return false;
  const ids = txSheet.getRange(2, 11, txSheet.getLastRow() - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === fileId) {
      return true;
    }
  }
  return false;
}

function applyConfigUpdate_(ss, settingSheet, body) {
  if (body.ledgerName !== undefined) {
    const cleanName = String(body.ledgerName || '').trim();
    if (cleanName) writeSetting_(settingSheet, 'ledger_name', cleanName);
  }
  if (body.currency !== undefined) {
    const cleanCurr = String(body.currency || '').trim().toUpperCase();
    if (cleanCurr) writeSetting_(settingSheet, 'currency', cleanCurr);
  }
  if (body.gmailQuery !== undefined) {
    const cleanQuery = String(body.gmailQuery || '').trim();
    writeSetting_(settingSheet, 'gmail_query', cleanQuery || DEFAULT_GMAIL_QUERY);
  }
  if (body.gmailDefaultPayer !== undefined) {
    const cleanPayer = String(body.gmailDefaultPayer || '').trim();
    if (cleanPayer) writeSetting_(settingSheet, 'gmail_default_payer', cleanPayer);
  }
  if (body.gmailMaxThreads !== undefined) {
    const maxThreads = Math.max(1, Math.min(100, Number(body.gmailMaxThreads) || 30));
    writeSetting_(settingSheet, 'gmail_max_threads', String(maxThreads));
  }

  if (Array.isArray(body.members) && body.members.length > 0) {
    const memberSheet = ensureSheet_(ss, SHEET_NAMES.MEMBERS, MEMBER_HEADERS);
    if (memberSheet.getLastRow() > 1) {
      memberSheet.getRange(2, 1, memberSheet.getLastRow() - 1, MEMBER_HEADERS.length).clearContent();
    }
    const mRows = body.members.map(function (m, idx) {
      return [
        String(m.member_id || 'm' + (idx + 1)),
        String(m.name || '成員 ' + (idx + 1)),
        String(m.color || '#0F766E'),
        Number(m.default_weight) >= 0 ? Number(m.default_weight) : 1,
        m.active !== false,
      ];
    });
    memberSheet.getRange(2, 1, mRows.length, MEMBER_HEADERS.length).setValues(mRows);
  }

  if (Array.isArray(body.categories) && body.categories.length > 0) {
    const catSheet = ensureSheet_(ss, SHEET_NAMES.CATEGORIES, CATEGORY_HEADERS);
    if (catSheet.getLastRow() > 1) {
      catSheet.getRange(2, 1, catSheet.getLastRow() - 1, CATEGORY_HEADERS.length).clearContent();
    }
    const cRows = body.categories.map(function (c, idx) {
      return [
        String(c.cat_id || 'cat_' + (idx + 1)),
        String(c.type || 'expense'),
        String(c.name || '未命名分類'),
        String(c.icon || '📦'),
        Number(c.monthly_budget || 0),
        Number(c.sort_order || idx + 1),
      ];
    });
    catSheet.getRange(2, 1, cRows.length, CATEGORY_HEADERS.length).setValues(cRows);
  }
}

function formatDateCell_(val, tz) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, tz || 'Asia/Taipei', 'yyyy-MM-dd');
  }
  return String(val).slice(0, 10);
}

function formatIsoCell_(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return val.toISOString();
  }
  return String(val);
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}


/* ==================== Gmail 帳單讀取與對帳 ==================== */

/**
 * 每日排程入口：自動從 Gmail 擷取電子帳單並寫入 BillItems
 */
function scheduledSyncGmailBills() {
  const ss = getBoundSpreadsheet_();
  const settingSheet = ensureSheet_(ss, SHEET_NAMES.SETTINGS, SETTING_HEADERS);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const res = syncGmailBillsInternal_(ss, settingSheet, '');
    Logger.log(
      'scheduledSyncGmailBills: ' +
        JSON.stringify({
          ok: res.ok,
          fetchedEmails: res.fetchedEmails || 0,
          addedItems: res.addedItems || 0,
          skippedDuplicates: res.skippedDuplicates || 0,
        })
    );
    return res;
  } finally {
    lock.releaseLock();
  }
}

/**
 * 設定每日上午 8 點自動執行 scheduledSyncGmailBills
 */
function setupGmailDailyTrigger() {
  clearTriggersByHandler_('scheduledSyncGmailBills');
  ScriptApp.newTrigger('scheduledSyncGmailBills')
    .timeBased()
    .everyDays(1)
    .atHour(8)
    .create();
  const ss = getBoundSpreadsheet_();
  const settingSheet = ensureSheet_(ss, SHEET_NAMES.SETTINGS, SETTING_HEADERS);
  writeSetting_(settingSheet, 'gmail_daily_trigger', 'true');
  Logger.log('✅ 已設定每日上午 8 點自動讀取 Gmail 帳單排程');
}

/**
 * 移除每日自動讀取 Gmail 帳單排程
 */
function removeGmailDailyTrigger() {
  clearTriggersByHandler_('scheduledSyncGmailBills');
  const ss = getBoundSpreadsheet_();
  const settingSheet = ensureSheet_(ss, SHEET_NAMES.SETTINGS, SETTING_HEADERS);
  writeSetting_(settingSheet, 'gmail_daily_trigger', 'false');
  Logger.log('🛑 已取消每日 Gmail 帳單自動讀取排程');
}

function clearTriggersByHandler_(handlerName) {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === handlerName) {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

function syncGmailBillsInternal_(ss, settingSheet, overrideQuery) {
  const settings = readSettingsMap_(settingSheet);
  const tz = ss.getSpreadsheetTimeZone() || 'Asia/Taipei';
  const query = String(overrideQuery || settings.gmail_query || DEFAULT_GMAIL_QUERY).trim() || DEFAULT_GMAIL_QUERY;
  const maxThreads = Math.max(1, Math.min(100, Number(settings.gmail_max_threads || 30) || 30));

  let threads;
  try {
    if (typeof GmailApp === 'undefined' || typeof GmailApp.search !== 'function') {
      throw new Error('GmailApp permission required');
    }
    threads = GmailApp.search(query, 0, maxThreads);
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    const authRegex = /permission|sufficient|auth|scope|oauth|access|授權|權限/i;
    if (authRegex.test(errMsg)) {
      return {
        ok: false,
        code: 'GMAIL_AUTH_REQUIRED',
        error:
          '尚未授權讀取 Gmail 信件。請開啟 Google 試算表「擴充功能 > Apps Script」，執行一次 setupLedger 並完成 Gmail 權限授權後再試。',
      };
    }
    return { ok: false, error: '讀取 Gmail 失敗：' + errMsg };
  }

  let fetchedEmails = 0;
  const parsedItems = [];

  for (let t = 0; t < threads.length; t++) {
    const messages = threads[t].getMessages() || [];
    for (let m = 0; m < messages.length; m++) {
      const msg = messages[m];
      fetchedEmails++;
      const rawAtts = typeof msg.getAttachments === 'function' ? msg.getAttachments() || [] : [];
      const attachments = rawAtts.map(function (att) {
        return {
          name: typeof att.getName === 'function' ? att.getName() : String(att.name || ''),
          contentType: typeof att.getContentType === 'function' ? att.getContentType() : String(att.contentType || ''),
        };
      });

      const items = parseBillEmail_(
        {
          msgId: String(msg.getId() || ''),
          subject: String(msg.getSubject() || ''),
          from: String(msg.getFrom() || ''),
          dateStr: formatDateCell_(msg.getDate(), tz),
          plainBody: String(msg.getPlainBody() || ''),
          htmlBody: String(msg.getBody() || ''),
          attachments: attachments,
        },
        {
          owner_member_id: settings.gmail_default_payer || 'm1',
          source_account: 'main',
        }
      );

      for (let k = 0; k < items.length; k++) {
        parsedItems.push(items[k]);
      }
    }
  }

  const stats = appendBillItems_(ss, parsedItems);
  const nowIso = new Date().toISOString();
  writeSetting_(settingSheet, 'gmail_last_sync_at', nowIso);
  bumpSyncVersion_(settingSheet);

  const snapshot = buildSnapshot_(ss);
  snapshot.fetchedEmails = fetchedEmails;
  snapshot.addedItems = stats.addedItems;
  snapshot.skippedDuplicates = stats.skippedDuplicates;
  return snapshot;
}

/**
 * 接收來自副信箱獨立轉送腳本 (GmailRelay.gs) 或外部來源推送的帳單資料並去重寫入
 */
function pushExternalBillsInternal_(ss, settingSheet, body) {
  const payload = body || {};
  const ownerMemberId = String(payload.owner_member_id || '').trim();
  const sourceAccount = String(payload.source_account || '').trim();
  const emails = Array.isArray(payload.emails) ? payload.emails : [];
  const preParsedItems = Array.isArray(payload.items) ? payload.items : [];

  const parsedItems = [];
  for (let i = 0; i < emails.length; i++) {
    const email = emails[i];
    if (!email || typeof email !== 'object') continue;
    const items = parseBillEmail_(email, {
      owner_member_id: ownerMemberId,
      source_account: sourceAccount,
    });
    for (let k = 0; k < items.length; k++) {
      parsedItems.push(items[k]);
    }
  }

  for (let i = 0; i < preParsedItems.length; i++) {
    const rawItem = preParsedItems[i];
    if (!rawItem || typeof rawItem !== 'object') continue;
    const itemSourceAcct = String(
      rawItem.source_account !== undefined ? rawItem.source_account : sourceAccount
    ).trim();
    const itemOwnerId = String(
      rawItem.owner_member_id !== undefined ? rawItem.owner_member_id : ownerMemberId
    ).trim();
    let billId = String(rawItem.bill_id || '').trim();
    const rawMsgId = String(rawItem.gmail_msg_id || '').trim();
    if (!billId && rawMsgId) {
      billId = buildGmailBillId_(rawMsgId, i, itemSourceAcct);
    }
    if (!billId) continue;

    const normalized = makeBillItem_({
      bill_id: billId,
      source_type: rawItem.source_type,
      issuer: rawItem.issuer,
      bill_date: rawItem.bill_date,
      billing_month: rawItem.billing_month,
      amount: rawItem.amount,
      merchant: rawItem.merchant,
      status: rawItem.status,
      matched_tx_id: rawItem.matched_tx_id,
      gmail_msg_id: rawMsgId,
      gmail_subject: rawItem.gmail_subject,
      has_pdf_attachment: rawItem.has_pdf_attachment,
      raw_snippet: rawItem.raw_snippet,
      owner_member_id: itemOwnerId,
      source_account: itemSourceAcct,
    });
    if (rawItem.created_at) normalized.created_at = String(rawItem.created_at);
    if (rawItem.updated_at) normalized.updated_at = String(rawItem.updated_at);
    parsedItems.push(normalized);
  }

  const stats = appendBillItems_(ss, parsedItems);
  if (stats.addedItems > 0) {
    writeSetting_(settingSheet, 'gmail_last_sync_at', new Date().toISOString());
    bumpSyncVersion_(settingSheet);
  }

  return {
    ok: true,
    fetchedEmails: emails.length,
    addedItems: stats.addedItems,
    skippedDuplicates: stats.skippedDuplicates,
    sourceAccount: sourceAccount,
  };
}

function appendBillItems_(ss, items) {
  const billSheet = ensureSheet_(ss, SHEET_NAMES.BILL_ITEMS, BILL_HEADERS);
  const lastRow = billSheet.getLastRow();
  const seen = {};

  if (lastRow > 1) {
    const idRows = billSheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < idRows.length; i++) {
      const id = String(idRows[i][0] || '').trim();
      if (id) seen[id] = true;
    }
  }

  const nowIso = new Date().toISOString();
  const rowsToInsert = [];
  let skippedDuplicates = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const billId = String(item.bill_id || '').trim();
    if (!billId) continue;

    if (seen[billId]) {
      skippedDuplicates++;
      continue;
    }
    seen[billId] = true;

    const billDate = String(item.bill_date || nowIso.slice(0, 10));
    const billingMonth = String(item.billing_month || billDate.slice(0, 7));

    rowsToInsert.push([
      billId,
      String(item.source_type || 'credit_card'),
      String(item.issuer || ''),
      billDate,
      billingMonth,
      Number(item.amount || 0),
      String(item.merchant || ''),
      String(item.status || 'unmatched'),
      String(item.matched_tx_id || ''),
      String(item.gmail_msg_id || ''),
      String(item.gmail_subject || ''),
      Boolean(item.has_pdf_attachment),
      String(item.raw_snippet || '').slice(0, 300),
      String(item.created_at || nowIso),
      String(item.updated_at || nowIso),
      String(item.owner_member_id || ''),
      String(item.source_account || ''),
    ]);
  }

  if (rowsToInsert.length > 0) {
    const startRow = billSheet.getLastRow() + 1;
    billSheet.getRange(startRow, 1, rowsToInsert.length, 5).setNumberFormat('@');
    billSheet.getRange(startRow, 7, rowsToInsert.length, 5).setNumberFormat('@');
    billSheet.getRange(startRow, 13, rowsToInsert.length, 5).setNumberFormat('@');
    billSheet.getRange(startRow, 1, rowsToInsert.length, BILL_HEADERS.length).setValues(rowsToInsert);
  }

  return {
    addedItems: rowsToInsert.length,
    skippedDuplicates: skippedDuplicates,
  };
}

function applyBillStatusUpdate_(ss, settingSheet, body) {
  const billId = String(body.bill_id || '').trim();
  const mode = String(body.mode || '').trim();
  if (!billId) {
    return { ok: false, error: '缺少帳單項目 ID (bill_id)' };
  }

  const billSheet = ensureSheet_(ss, SHEET_NAMES.BILL_ITEMS, BILL_HEADERS);
  const lastRow = billSheet.getLastRow();
  let targetRow = -1;

  if (lastRow > 1) {
    const idRows = billSheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < idRows.length; i++) {
      if (String(idRows[i][0] || '').trim() === billId) {
        targetRow = i + 2;
        break;
      }
    }
  }

  if (targetRow < 0) {
    return { ok: false, error: '找不到指定的帳單項目：' + billId };
  }

  const nowIso = new Date().toISOString();
  let nextStatus = '';
  let nextMatchedTxId = null;

  if (mode === 'match') {
    const txId = String(body.matched_tx_id || '').trim();
    if (!txId) {
      return { ok: false, error: '缺少對應的交易 ID (matched_tx_id)' };
    }
    nextStatus = 'matched';
    nextMatchedTxId = txId;
  } else if (mode === 'import') {
    const tx = body.transaction;
    if (!tx || !String(tx.tx_id || '').trim()) {
      return { ok: false, error: '缺少欲匯入建立的交易資料 (transaction)' };
    }
    applyBatchTransactions_(ss, settingSheet, [tx]);
    nextStatus = 'imported';
    nextMatchedTxId = String(tx.tx_id).trim();
  } else if (mode === 'ignore') {
    nextStatus = 'ignored';
  } else if (mode === 'reopen') {
    nextStatus = 'unmatched';
    nextMatchedTxId = '';
  } else {
    return { ok: false, error: '不支援的對帳操作模式：' + mode };
  }

  billSheet.getRange(targetRow, 8).setNumberFormat('@').setValue(nextStatus);
  if (nextMatchedTxId !== null) {
    billSheet.getRange(targetRow, 9).setNumberFormat('@').setValue(nextMatchedTxId);
  }
  billSheet.getRange(targetRow, 15).setNumberFormat('@').setValue(nowIso);

  bumpSyncVersion_(settingSheet);
  return buildSnapshot_(ss);
}

/* ==================== 純帳單解析函式 ==================== */

function pad2_(n) {
  return (n < 10 ? '0' : '') + String(n);
}

function normalizeIsoDate_(fallbackIso) {
  if (Object.prototype.toString.call(fallbackIso) === '[object Date]' && !isNaN(fallbackIso.getTime())) {
    return fallbackIso.toISOString().slice(0, 10);
  }
  const str = String(fallbackIso || '').trim();
  const m = str.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (m) {
    const valid = buildValidDate_(Number(m[1]), Number(m[2]), Number(m[3]));
    if (valid) return valid;
  }
  return new Date().toISOString().slice(0, 10);
}

function buildValidDate_(year, month, day) {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return '';
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) {
    return '';
  }
  return String(year) + '-' + pad2_(month) + '-' + pad2_(day);
}

/**
 * 解析台灣常見帳單日期格式（西元年、民國年、MM/DD 跨年）
 */
function parseBillDate_(raw, fallbackIso) {
  const str = String(raw || '').trim();
  if (!str) return '';

  const baseIso = normalizeIsoDate_(fallbackIso);
  const baseParts = baseIso.split('-');
  const fbYear = Number(baseParts[0]);
  const fbMonth = Number(baseParts[1]);

  // 西元年：YYYY/MM/DD, YYYY-MM-DD, YYYY年M月D日
  const western = str.match(/(\d{4})[\/\-\.年](\d{1,2})[\/\-\.月](\d{1,2})日?/);
  if (western) {
    return buildValidDate_(Number(western[1]), Number(western[2]), Number(western[3]));
  }

  // 民國年：115/11/25, 115年11月5日
  const roc = str.match(/(?:民國\s*)?(\d{2,3})[\/\-\.年](\d{1,2})[\/\-\.月](\d{1,2})日?/);
  if (roc) {
    const rocYear = Number(roc[1]);
    if (rocYear >= 70 && rocYear <= 250) {
      return buildValidDate_(rocYear + 1911, Number(roc[2]), Number(roc[3]));
    }
  }

  // 短日期：MM/DD, MM-DD, M月D日（依 fallbackIso 推算年份並處理跨年）
  const shortDate = str.match(/(?:^|\s)(\d{1,2})[\/\-月](\d{1,2})日?(?:$|\s)/);
  if (shortDate) {
    const month = Number(shortDate[1]);
    const day = Number(shortDate[2]);
    let year = fbYear;
    if (month - fbMonth >= 6) {
      year = fbYear - 1;
    } else if (fbMonth - month >= 6) {
      year = fbYear + 1;
    }
    return buildValidDate_(year, month, day);
  }

  return '';
}

function extractSenderName_(from) {
  const s = String(from || '').trim();
  if (!s) return '';
  const angleIdx = s.indexOf('<');
  let name = angleIdx >= 0 ? s.slice(0, angleIdx).trim() : s;
  if (name.indexOf('@') >= 0 && angleIdx < 0) return '';
  name = name.replace(/^["']+|["']+$/g, '').trim();
  return name;
}

/**
 * 辨識台灣水電瓦斯、電信、固定帳單與主要銀行信用卡發行機構
 */
function detectBillIssuer_(from, subject, text) {
  const rules = [
    // 水電瓦斯 (utility)
    { source_type: 'utility', issuer: '台灣電力公司', pattern: /台灣電力|台電|taipower/i },
    { source_type: 'utility', issuer: '台北自來水', pattern: /台北自來水|臺北自來水|water\.taipei/i },
    { source_type: 'utility', issuer: '台灣自來水', pattern: /台灣自來水|臺灣自來水|自來水|water\.gov\.tw/i },
    {
      source_type: 'utility',
      issuer: '天然氣瓦斯',
      pattern: /大台北區?瓦斯|欣欣天然氣|欣欣瓦斯|欣湖|欣中|欣桃|欣彰|欣南|欣雄|陽明山瓦斯|新海瓦斯|瓦斯費|天然氣/i,
    },
    // 電信 (telecom)
    { source_type: 'telecom', issuer: '中華電信', pattern: /中華電信|cht\.com\.tw|emome/i },
    { source_type: 'telecom', issuer: '台灣大哥大', pattern: /台灣大哥大|台哥大|taiwanmobile/i },
    { source_type: 'telecom', issuer: '遠傳電信', pattern: /遠傳電信|遠傳|fetnet/i },
    { source_type: 'telecom', issuer: '台灣之星', pattern: /台灣之星|tstartel/i },
    { source_type: 'telecom', issuer: '亞太電信', pattern: /亞太電信|aptg/i },
    { source_type: 'telecom', issuer: '寬頻電信', pattern: /凱擘|中嘉|台灣大寬頻|電信費/i },
    // 台灣主要銀行信用卡 (credit_card)
    { source_type: 'credit_card', issuer: '玉山銀行', pattern: /玉山銀行|玉山|esunbank/i },
    { source_type: 'credit_card', issuer: '國泰世華', pattern: /國泰世華|國泰|cathaybk/i },
    { source_type: 'credit_card', issuer: '中國信託', pattern: /中國信託|中信|ctbcbank/i },
    { source_type: 'credit_card', issuer: '台新銀行', pattern: /台新銀行|台新|Richart|taishinbank/i },
    { source_type: 'credit_card', issuer: '台北富邦', pattern: /台北富邦|富邦|fubon/i },
    { source_type: 'credit_card', issuer: '永豐銀行', pattern: /永豐銀行|永豐|sinopac/i },
    { source_type: 'credit_card', issuer: '聯邦銀行', pattern: /聯邦銀行|聯邦|ubot/i },
    { source_type: 'credit_card', issuer: '第一銀行', pattern: /第一銀行|一銀|firstbank/i },
    { source_type: 'credit_card', issuer: '華南銀行', pattern: /華南銀行|華南|hncb/i },
    { source_type: 'credit_card', issuer: '兆豐銀行', pattern: /兆豐銀行|兆豐|megabank/i },
    { source_type: 'credit_card', issuer: '星展銀行', pattern: /星展銀行|星展|dbs\.com/i },
    { source_type: 'credit_card', issuer: '滙豐銀行', pattern: /滙豐|匯豐|hsbc/i },
    { source_type: 'credit_card', issuer: '遠東商銀', pattern: /遠東商銀|遠東銀行|feib/i },
    { source_type: 'credit_card', issuer: '花旗銀行', pattern: /花旗|citibank/i },
    { source_type: 'credit_card', issuer: '渣打銀行', pattern: /渣打|sc\.com/i },
    { source_type: 'credit_card', issuer: '新光銀行', pattern: /新光銀行|skbank/i },
    { source_type: 'credit_card', issuer: '凱基銀行', pattern: /凱基銀行|kgibank/i },
    { source_type: 'credit_card', issuer: '元大銀行', pattern: /元大銀行|yuantabank/i },
    { source_type: 'credit_card', issuer: '彰化銀行', pattern: /彰化銀行|彰銀|bankchb/i },
    { source_type: 'credit_card', issuer: '合作金庫', pattern: /合作金庫|合庫|tcb-bank/i },
    { source_type: 'credit_card', issuer: '土地銀行', pattern: /土地銀行|landbank/i },
    { source_type: 'credit_card', issuer: '台灣銀行', pattern: /台灣銀行|臺灣銀行|bot\.com\.tw/i },
    { source_type: 'credit_card', issuer: '上海商銀', pattern: /上海商銀|scsb/i },
    { source_type: 'credit_card', issuer: '王道銀行', pattern: /王道銀行|o-bank/i },
    { source_type: 'credit_card', issuer: '樂天信用卡', pattern: /樂天信用卡|rakuten/i },
    { source_type: 'credit_card', issuer: '美國運通', pattern: /美國運通|american\s*express|amex/i },
    { source_type: 'credit_card', issuer: 'LINE Bank', pattern: /LINE\s*Bank|連線銀行/i },
    { source_type: 'credit_card', issuer: '將來銀行', pattern: /將來銀行|nextbank/i },
    // 固定帳單與訂閱 (fixed)
    { source_type: 'fixed', issuer: 'Netflix', pattern: /Netflix/i },
    { source_type: 'fixed', issuer: 'Spotify', pattern: /Spotify/i },
    { source_type: 'fixed', issuer: 'Disney+', pattern: /Disney\+/i },
    { source_type: 'fixed', issuer: 'Apple', pattern: /Apple|iCloud|App Store/i },
    { source_type: 'fixed', issuer: 'Google', pattern: /Google One|YouTube|Google Play/i },
    { source_type: 'fixed', issuer: '遠通電收 eTag', pattern: /遠通電收|eTag/i },
    { source_type: 'fixed', issuer: '固定帳單', pattern: /管理費|房租|租金|保費|保險費|健保費|勞保費|停車費/i },
  ];

  // 先比對寄件人與主旨，避免信用卡明細中的水電/電信商家反客為主
  const headerStr = [from || '', subject || ''].join('\n');
  const combined = [headerStr, text || ''].join('\n');

  for (let i = 0; i < rules.length; i++) {
    if (rules[i].pattern.test(headerStr)) {
      return { issuer: rules[i].issuer, source_type: rules[i].source_type };
    }
  }
  for (let i = 0; i < rules.length; i++) {
    if (rules[i].pattern.test(combined)) {
      return { issuer: rules[i].issuer, source_type: rules[i].source_type };
    }
  }

  const senderName = extractSenderName_(from);
  if (/信用卡|卡友|消費明細|對帳單/i.test(combined)) {
    return { issuer: senderName || '信用卡', source_type: 'credit_card' };
  }
  return { issuer: senderName || '帳單通知', source_type: 'fixed' };
}

function decodeHtmlEntities_(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, function (_m, dec) {
      return String.fromCharCode(Number(dec));
    })
    .replace(/&#x([0-9a-fA-F]+);/g, function (_m, hex) {
      return String.fromCharCode(parseInt(hex, 16));
    });
}

function htmlToBillText_(html) {
  const raw = String(html || '');
  if (!raw) return '';
  let s = raw
    .replace(/<style[\s\S]*?<\/style>/gi, '\n')
    .replace(/<script[\s\S]*?<\/script>/gi, '\n')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(tr|p|div|li|h[1-6])>/gi, '\n')
    .replace(/<\/(td|th)>/gi, '\t')
    .replace(/<[^>]+>/g, '');
  s = decodeHtmlEntities_(s);

  const lines = s.split(/\r?\n/);
  const cleaned = [];
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split('\t').map(function (cell) {
      return cell.replace(/\s+/g, ' ').trim();
    });
    const joined = parts.join('\t').replace(/^\t+|\t+$/g, '').trim();
    if (joined) cleaned.push(joined);
  }
  return cleaned.join('\n');
}

function isSummaryOrHeaderBillLine_(text) {
  const s = String(text || '').toLowerCase();
  const keywords = [
    '小計',
    '合計',
    '總計',
    '總額',
    '本期應繳',
    '最低應繳',
    '應繳總金額',
    '應繳金額',
    '本期新增',
    '前期餘額',
    '上期餘額',
    '上期應繳',
    '本期帳款',
    '自動扣繳',
    '已繳款',
    '感謝您的繳款',
    '繳款入帳',
    '回饋金',
    '現金回饋',
    '紅利點數',
    '循環利息',
    '違約金',
    '信用額度',
    '可用餘額',
    '預借現金',
    '繳款截止',
    '繳費期限',
    '結帳日',
    '消費日',
    '入帳日',
    '消費說明',
    '消費明細',
    '臺幣金額',
    '台幣金額',
    '折合台幣',
    '外幣金額',
    'subtotal',
    'minimum payment',
  ];
  for (let i = 0; i < keywords.length; i++) {
    if (s.indexOf(keywords[i]) >= 0) return true;
  }
  return false;
}

function parseBillAmountToken_(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  const m = s.match(/^(?:(?:NT\$|NTD|TWD|\$|新台幣|臺幣)\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*元?$/i);
  if (!m) return 0;
  const numStr = m[1].replace(/,/g, '') + (m[2] ? '.' + m[2] : '');
  const val = Number(numStr);
  return val > 0 && isFinite(val) ? val : 0;
}

function parseBillTransactionLine_(line, fallbackIso, allowMissingDate) {
  const cleanLine = String(line || '').trim();
  if (!cleanLine || isSummaryOrHeaderBillLine_(cleanLine)) return null;

  let billDate = '';
  let merchant = '';
  let amount = 0;

  if (cleanLine.indexOf('\t') >= 0) {
    const cells = cleanLine
      .split('\t')
      .map(function (c) {
        return c.trim();
      })
      .filter(function (c) {
        return c.length > 0;
      });
    if (cells.length < 3) return null;

    billDate = parseBillDate_(cells[0], fallbackIso);
    if (!billDate) return null;

    amount = parseBillAmountToken_(cells[cells.length - 1]);
    if (amount <= 0) return null;

    let startIdx = 1;
    if (cells.length >= 4 && parseBillDate_(cells[1], fallbackIso)) {
      startIdx = 2;
    }
    merchant = cells.slice(startIdx, cells.length - 1).join(' ').trim();
  } else {
    const datePattern =
      /^(?:(?:19|20)\d{2}[\/\-]\d{1,2}[\/\-]\d{1,2}|(?:民國\s*)?\d{2,3}[\/\-]\d{1,2}[\/\-]\d{1,2}|(?:(?:19|20)\d{2}|\d{2,3})年\d{1,2}月\d{1,2}日|\d{1,2}[\/\-]\d{1,2})/;
    let rest = cleanLine;
    const dm = rest.match(datePattern);

    if (dm) {
      billDate = parseBillDate_(dm[0], fallbackIso);
      if (!billDate) return null;
      rest = rest.slice(dm[0].length).trim();

      // 若有第二個入帳日欄位則一併略過
      const dm2 = rest.match(datePattern);
      if (dm2 && parseBillDate_(dm2[0], fallbackIso)) {
        rest = rest.slice(dm2[0].length).trim();
      }
    } else if (allowMissingDate) {
      billDate = normalizeIsoDate_(fallbackIso);
    } else {
      return null;
    }

    const amtMatch = rest.match(
      /\s+(?:(?:NT\$|NTD|TWD|\$|新台幣|臺幣)\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*元?$/i
    );
    if (!amtMatch) return null;

    const numStr = amtMatch[1].replace(/,/g, '') + (amtMatch[2] ? '.' + amtMatch[2] : '');
    amount = Number(numStr);
    if (!(amount > 0 && isFinite(amount))) return null;

    merchant = rest.slice(0, amtMatch.index).trim();
  }

  if (!merchant || isSummaryOrHeaderBillLine_(merchant)) return null;
  if (/^[\d\s,.\-\/$]+$/.test(merchant)) return null;

  return {
    bill_date: billDate,
    merchant: merchant,
    amount: amount,
    raw_snippet: cleanLine.replace(/\t+/g, ' ').slice(0, 200),
  };
}

function parseSummaryAmount_(text) {
  const keywords = [
    '本期應繳總金額',
    '本期應繳金額',
    '應繳總金額',
    '應繳金額',
    '本期帳單總金額',
    '本期帳單金額',
    '帳單總金額',
    '帳單金額',
    '繳費總金額',
    '繳費金額',
    '扣款金額',
    '消費總金額',
    '消費金額',
    '應繳款項',
  ];
  for (let i = 0; i < keywords.length; i++) {
    const re = new RegExp(
      keywords[i] + '[：:\\s]*(?:NT\\$|NTD|TWD|\\$|新台幣|臺幣)?\\s*([\\d,]+(?:\\.\\d{1,2})?)\\s*元?',
      'i'
    );
    const m = text.match(re);
    if (m) {
      const val = Number(m[1].replace(/,/g, ''));
      if (val > 0 && isFinite(val)) return val;
    }
  }
  return 0;
}

function parseSummaryDate_(text, fallbackIso) {
  const dateKeywords = [
    '繳費期限',
    '繳款截止日',
    '繳費截止日',
    '繳款期限',
    '扣款日',
    '自動扣款日',
    '帳單結帳日',
    '結帳日',
    '帳單日期',
    '出帳日',
  ];
  const dateToken =
    '((?:19|20)\\d{2}[\\/\\-]\\d{1,2}[\\/\\-]\\d{1,2}|(?:民國\\s*)?\\d{2,3}[\\/\\-]\\d{1,2}[\\/\\-]\\d{1,2}|(?:(?:19|20)\\d{2}|\\d{2,3})年\\d{1,2}月\\d{1,2}日|\\d{1,2}[\\/\\-]\\d{1,2})';
  for (let i = 0; i < dateKeywords.length; i++) {
    const re = new RegExp(dateKeywords[i] + '[：:\\s]*' + dateToken);
    const m = text.match(re);
    if (m) {
      const parsed = parseBillDate_(m[1], fallbackIso);
      if (parsed) return parsed;
    }
  }

  const anyFullDate = text.match(
    /(?:(?:19|20)\d{2}[\/\-]\d{1,2}[\/\-]\d{1,2}|(?:民國\s*)?\d{2,3}[\/\-]\d{1,2}[\/\-]\d{1,2}|(?:(?:19|20)\d{2}|\d{2,3})年\d{1,2}月\d{1,2}日)/
  );
  if (anyFullDate) {
    const parsed = parseBillDate_(anyFullDate[0], fallbackIso);
    if (parsed) return parsed;
  }

  return normalizeIsoDate_(fallbackIso);
}

function parseBillingMonth_(text, billDate) {
  const m = String(text || '').match(
    /(?:計費月份|帳單月份|帳期|消費月份)?[：:\s]*(?:(20\d{2})|(\d{2,3}))\s*[年\/\-]\s*(\d{1,2})\s*月/
  );
  if (m) {
    const year = m[1] ? Number(m[1]) : Number(m[2]) + 1911;
    const month = Number(m[3]);
    if (year >= 1900 && year <= 2100 && month >= 1 && month <= 12) {
      return String(year) + '-' + pad2_(month);
    }
  }
  return String(billDate || '').slice(0, 7);
}

function buildGmailBillId_(msgId, idx, sourceAccount) {
  const cleanAcct = String(sourceAccount || '').trim();
  if (cleanAcct && cleanAcct !== 'main') {
    const acctPrefix = sha256Hex_(cleanAcct).slice(0, 8);
    return 'gmail:' + acctPrefix + ':' + msgId + ':' + idx;
  }
  return 'gmail:' + msgId + ':' + idx;
}

function makeBillItem_(opts) {
  const billDate = String(opts.bill_date || '');
  return {
    bill_id: String(opts.bill_id),
    source_type: String(opts.source_type || 'credit_card'),
    issuer: String(opts.issuer || ''),
    bill_date: billDate,
    billing_month: String(opts.billing_month || billDate.slice(0, 7)),
    amount: Number(opts.amount || 0),
    merchant: String(opts.merchant || ''),
    status: String(opts.status || 'unmatched'),
    matched_tx_id: String(opts.matched_tx_id || ''),
    gmail_msg_id: String(opts.gmail_msg_id || ''),
    gmail_subject: String(opts.gmail_subject || ''),
    has_pdf_attachment: Boolean(opts.has_pdf_attachment),
    raw_snippet: String(opts.raw_snippet || '').slice(0, 300),
    owner_member_id: String(opts.owner_member_id || ''),
    source_account: String(opts.source_account || ''),
  };
}

/**
 * 解析 Gmail 帳單郵件（策略 A 信用卡逐筆明細 -> 策略 B 單筆帳單摘要／加密 PDF 回退）
 */
function parseBillEmail_(meta, options) {
  const m = meta || {};
  const opts = options || {};
  const ownerMemberId = String(
    opts.owner_member_id !== undefined && opts.owner_member_id !== ''
      ? opts.owner_member_id
      : m.owner_member_id || ''
  ).trim();
  const sourceAccount = String(
    opts.source_account !== undefined && opts.source_account !== ''
      ? opts.source_account
      : m.source_account || ''
  ).trim();
  const msgId = String(m.msgId || '').trim();
  const subject = String(m.subject || '').trim();
  const from = String(m.from || '').trim();
  const fallbackIso = normalizeIsoDate_(m.dateStr);
  const plainBody = String(m.plainBody || '').trim();
  const htmlText = htmlToBillText_(m.htmlBody || '');
  const fullText = [subject, htmlText, plainBody].filter(Boolean).join('\n');

  const attachments = Array.isArray(m.attachments) ? m.attachments : [];
  let hasPdf = false;
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i] || {};
    const attName = typeof att.getName === 'function' ? att.getName() : att.name;
    const attType = typeof att.getContentType === 'function' ? att.getContentType() : att.contentType;
    if (/\.pdf$/i.test(String(attName || '').trim()) || /pdf/i.test(String(attType || ''))) {
      hasPdf = true;
      break;
    }
  }

  const billSignalRegex =
    /帳單|對帳單|消費明細|應繳總金額|應繳金額|繳費金額|帳單金額|繳費通知|繳款通知|繳費期限|繳款截止|電費|水費|電信費|瓦斯費|信用卡/;
  if (!billSignalRegex.test(fullText)) {
    return [];
  }

  const detected = detectBillIssuer_(from, subject, fullText);
  const allowDetailScan =
    detected.source_type === 'credit_card' || /消費明細|消費日|入帳日|消費說明/.test(fullText);

  // 策略 A：信用卡逐筆消費明細
  if (allowDetailScan) {
    const candidateSources = [htmlText, plainBody].filter(Boolean);
    for (let sIdx = 0; sIdx < candidateSources.length; sIdx++) {
      const lines = candidateSources[sIdx].split(/\r?\n/);
      const detailItems = [];
      for (let i = 0; i < lines.length; i++) {
        const parsed = parseBillTransactionLine_(lines[i], fallbackIso, false);
        if (!parsed) continue;
        detailItems.push(
          makeBillItem_({
            bill_id: buildGmailBillId_(msgId, detailItems.length, sourceAccount),
            source_type: detected.source_type,
            issuer: detected.issuer,
            bill_date: parsed.bill_date,
            billing_month: parsed.bill_date.slice(0, 7),
            amount: parsed.amount,
            merchant: parsed.merchant,
            gmail_msg_id: msgId,
            gmail_subject: subject,
            has_pdf_attachment: hasPdf,
            raw_snippet: parsed.raw_snippet,
            owner_member_id: ownerMemberId,
            source_account: sourceAccount,
          })
        );
      }
      if (detailItems.length > 0) {
        return detailItems;
      }
    }
  }

  // 策略 B：單筆帳單摘要（水電／電信／固定帳單／加密 PDF 信用卡帳單回退）
  const summaryAmount = parseSummaryAmount_(fullText);
  if (!(summaryAmount > 0)) {
    return [];
  }

  const billDate = parseSummaryDate_(fullText, fallbackIso);
  const billingMonth = parseBillingMonth_(fullText, billDate);
  const merchantLabel =
    (detected.issuer ? detected.issuer + ' ' : '') + (hasPdf ? '電子帳單 (PDF)' : '本期帳單');

  return [
    makeBillItem_({
      bill_id: buildGmailBillId_(msgId, 0, sourceAccount),
      source_type: detected.source_type,
      issuer: detected.issuer,
      bill_date: billDate,
      billing_month: billingMonth,
      amount: summaryAmount,
      merchant: merchantLabel.trim(),
      gmail_msg_id: msgId,
      gmail_subject: subject,
      has_pdf_attachment: hasPdf,
      raw_snippet: (htmlText || plainBody || subject).replace(/\s+/g, ' ').trim().slice(0, 200),
      owner_member_id: ownerMemberId,
      source_account: sourceAccount,
    }),
  ];
}

/**
 * 解析使用者從加密 PDF 複製貼上的消費明細多行文字，並以內容雜湊產生穩定 ID 去重
 */
function parseManualBillLines_(rawText, issuer, sourceType, defaultDate) {
  const cleanIssuer = String(issuer || '').trim() || '手動匯入';
  const cleanSourceType = String(sourceType || '').trim() || 'credit_card';
  const fallbackIso = normalizeIsoDate_(defaultDate);
  const lines = String(rawText || '').split(/\r?\n/);

  const items = [];
  const occCounter = {};

  for (let i = 0; i < lines.length; i++) {
    const parsed = parseBillTransactionLine_(lines[i], fallbackIso, Boolean(defaultDate));
    if (!parsed) continue;

    const baseKey = [cleanIssuer, cleanSourceType, parsed.bill_date, parsed.merchant, parsed.amount].join('|');
    const occ = occCounter[baseKey] || 0;
    occCounter[baseKey] = occ + 1;
    const hash = sha256Hex_(baseKey + '#' + occ).slice(0, 16);

    items.push(
      makeBillItem_({
        bill_id: 'manual:' + hash,
        source_type: cleanSourceType,
        issuer: cleanIssuer,
        bill_date: parsed.bill_date,
        billing_month: parsed.bill_date.slice(0, 7),
        amount: parsed.amount,
        merchant: parsed.merchant,
        gmail_msg_id: '',
        gmail_subject: '手動貼上匯入',
        has_pdf_attachment: false,
        raw_snippet: parsed.raw_snippet,
      })
    );
  }

  return items;
}
