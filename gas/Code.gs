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
};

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

/**
 * 一鍵初始化試算表結構、預設成員與分類、雲端硬碟收據資料夾及初始通行碼
 */
function setupLedger() {
  const ss = getBoundSpreadsheet_();

  const txSheet = ensureSheet_(ss, SHEET_NAMES.TRANSACTIONS, TX_HEADERS);
  const memberSheet = ensureSheet_(ss, SHEET_NAMES.MEMBERS, MEMBER_HEADERS);
  const catSheet = ensureSheet_(ss, SHEET_NAMES.CATEGORIES, CATEGORY_HEADERS);
  const settingSheet = ensureSheet_(ss, SHEET_NAMES.SETTINGS, SETTING_HEADERS);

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

  return {
    ok: true,
    ledgerName: settings.ledger_name || '我們的共同帳本',
    currency: settings.currency || 'TWD',
    syncVersion: Number(settings.sync_version || 1),
    members: members,
    categories: categories,
    transactions: transactions,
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
