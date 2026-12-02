/**
 * 雲端共同記帳 (Shared Ledger) — 副信箱 Gmail 帳單獨立轉送腳本
 *
 * 使用步驟（免試算表，任何 Google 帳號皆可獨立部署）：
 * 1. 使用「副信箱」Google 帳號開啟 https://script.new 建立空白 Apps Script 專案。
 * 2. 將本檔案內容完整貼入編輯器中（可命名為 GmailRelay.gs）並儲存。
 * 3. 修改下方 RELAY_CONFIG 設定：
 *    - MAIN_API_URL：貼上主帳本部署後的網頁應用程式網址 (https://script.google.com/macros/s/.../exec)
 *    - PASSCODE：貼上主帳本的「帳本通行碼」
 *    - OWNER_MEMBER_ID：此信箱帳單對應的成員 ID（預設 m2，需與主帳本 Members 一致）
 *    - SOURCE_ACCOUNT：來源帳號辨識標籤（例如「伴侶Gmail」或「副信箱」，不可與其他信箱重複）
 * 4. 上方函式下拉選單選擇 `syncRelayGmailBills`，點擊「執行」並完成 Gmail 與對外連線授權。
 * 5. 若測試成功，可再選擇 `setupRelayDailyTrigger` 點擊「執行」，即可每日上午 8 點自動轉送新帳單！
 */

const RELAY_CONFIG = {
  // 主帳本 Apps Script 網頁應用程式網址（/exec 結尾）
  MAIN_API_URL: '請貼上主帳本 /exec 網址',
  // 主帳本通行碼（與網頁端連線設定相同）
  PASSCODE: '請貼上帳本通行碼',
  // 此信箱帳單預設歸屬的成員 ID（例如 m1、m2）
  OWNER_MEMBER_ID: 'm2',
  // 來源帳號顯示名稱（用於主帳本區分不同 Gmail 帳號與避免 msgId 碰撞）
  SOURCE_ACCOUNT: '副信箱',
  // Gmail 搜尋條件（僅撈取帳單相關信件）
  GMAIL_QUERY:
    '(帳單 OR 電子帳單 OR 對帳單 OR 消費明細 OR 應繳總金額 OR 電費 OR 水費 OR 電信費 OR 瓦斯費) newer_than:65d',
  // 每次最多掃描的 Gmail 討論串數量（1~100）
  MAX_THREADS: 30,
  // 單次 POST 分批傳送的信件數量（避免單一請求過大）
  BATCH_SIZE: 8,
  // 每封信純文字／HTML 本文截斷上限字元數（防止大型帳單 HTML 超出請求限制）
  MAX_BODY_CHARS: 120000,
};

const RELAY_SENT_PROP_KEY = 'RELAY_SENT_MSG_IDS';
const RELAY_MAX_HISTORY_IDS = 500;
const RELAY_MAX_PROP_BYTES = 8800;

/**
 * 掃描副信箱符合條件的帳單郵件，跳過已成功推送的信件後分批送往主帳本
 */
function syncRelayGmailBills() {
  const apiUrl = String(RELAY_CONFIG.MAIN_API_URL || '').trim();
  const passcode = String(RELAY_CONFIG.PASSCODE || '').trim();
  if (!apiUrl || apiUrl === '請貼上主帳本 /exec 網址' || apiUrl.indexOf('http') !== 0) {
    throw new Error('請先在 RELAY_CONFIG.MAIN_API_URL 填入主帳本的 /exec 網頁應用程式網址！');
  }
  if (!passcode || passcode === '請貼上帳本通行碼') {
    throw new Error('請先在 RELAY_CONFIG.PASSCODE 填入主帳本通行碼！');
  }

  const ownerMemberId = String(RELAY_CONFIG.OWNER_MEMBER_ID || '').trim();
  const sourceAccount = String(RELAY_CONFIG.SOURCE_ACCOUNT || '副信箱').trim() || '副信箱';
  const query = String(RELAY_CONFIG.GMAIL_QUERY || '').trim();
  if (!query) {
    throw new Error('RELAY_CONFIG.GMAIL_QUERY 不可為空！');
  }

  const maxThreads = Math.max(1, Math.min(100, Number(RELAY_CONFIG.MAX_THREADS) || 30));
  const batchSize = Math.max(1, Math.min(50, Number(RELAY_CONFIG.BATCH_SIZE) || 8));
  const maxBodyChars = Math.max(1000, Number(RELAY_CONFIG.MAX_BODY_CHARS) || 120000);
  const tz =
    typeof Session !== 'undefined' && typeof Session.getScriptTimeZone === 'function'
      ? Session.getScriptTimeZone() || 'Asia/Taipei'
      : 'Asia/Taipei';

  const props = PropertiesService.getScriptProperties();
  let sentIds = loadSentRelayIds_(props);
  const sentSet = {};
  for (let i = 0; i < sentIds.length; i++) {
    sentSet[sentIds[i]] = true;
  }

  const threads = GmailApp.search(query, 0, maxThreads) || [];
  const emailsToSend = [];
  const queuedSet = {};

  for (let t = 0; t < threads.length; t++) {
    const messages = (typeof threads[t].getMessages === 'function' ? threads[t].getMessages() : []) || [];
    for (let m = 0; m < messages.length; m++) {
      const msg = messages[m];
      if (!msg) continue;
      const msgId = String(typeof msg.getId === 'function' ? msg.getId() : msg.id || '').trim();
      if (!msgId || sentSet[msgId] || queuedSet[msgId]) continue;
      queuedSet[msgId] = true;

      const rawAtts =
        typeof msg.getAttachments === 'function'
          ? msg.getAttachments() || []
          : Array.isArray(msg.attachments)
          ? msg.attachments
          : [];
      const attachments = [];
      for (let a = 0; a < rawAtts.length; a++) {
        const att = rawAtts[a] || {};
        attachments.push({
          name: String(typeof att.getName === 'function' ? att.getName() : att.name || ''),
          contentType: String(
            typeof att.getContentType === 'function' ? att.getContentType() : att.contentType || ''
          ),
        });
      }

      const rawDate = typeof msg.getDate === 'function' ? msg.getDate() : msg.date;
      const rawPlain = typeof msg.getPlainBody === 'function' ? msg.getPlainBody() : msg.getPlainBody;
      const rawHtml = typeof msg.getBody === 'function' ? msg.getBody() : msg.getBody;

      emailsToSend.push({
        msgId: msgId,
        subject: String(typeof msg.getSubject === 'function' ? msg.getSubject() : msg.subject || ''),
        from: String(typeof msg.getFrom === 'function' ? msg.getFrom() : msg.from || ''),
        dateStr: formatRelayDate_(rawDate, tz),
        plainBody: String(rawPlain || '').slice(0, maxBodyChars),
        htmlBody: String(rawHtml || '').slice(0, maxBodyChars),
        attachments: attachments,
      });
    }
  }

  let totalAdded = 0;
  let totalSkipped = 0;
  let batchesSent = 0;

  for (let start = 0; start < emailsToSend.length; start += batchSize) {
    const batch = emailsToSend.slice(start, start + batchSize);
    const payload = {
      action: 'pushExternalBills',
      passcode: passcode,
      owner_member_id: ownerMemberId,
      source_account: sourceAccount,
      emails: batch,
    };

    const res = UrlFetchApp.fetch(apiUrl, {
      method: 'post',
      contentType: 'text/plain;charset=utf-8',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });

    const statusCode = res.getResponseCode();
    const resText = res.getContentText();
    if (statusCode !== 200) {
      throw new Error(
        '推送帳單至主帳本失敗 (HTTP ' + statusCode + ')：' + String(resText || '').slice(0, 200)
      );
    }

    let data;
    try {
      data = JSON.parse(resText);
    } catch (err) {
      throw new Error('主帳本回傳非預期格式：' + String(resText || '').slice(0, 200));
    }

    if (!data || data.ok !== true) {
      throw new Error('主帳本拒絕寫入：' + (data && data.error ? data.error : resText));
    }

    totalAdded += Number(data.addedItems || 0);
    totalSkipped += Number(data.skippedDuplicates || 0);
    batchesSent++;

    for (let k = 0; k < batch.length; k++) {
      const sentId = batch[k].msgId;
      if (!sentSet[sentId]) {
        sentSet[sentId] = true;
        sentIds.push(sentId);
      }
    }
    sentIds = saveSentRelayIds_(props, sentIds);
  }

  const summary = {
    ok: true,
    fetchedEmails: emailsToSend.length,
    addedItems: totalAdded,
    skippedDuplicates: totalSkipped,
    batchesSent: batchesSent,
  };
  Logger.log('syncRelayGmailBills: ' + JSON.stringify(summary));
  return summary;
}

/**
 * 設定每日上午 8 點自動執行 syncRelayGmailBills
 */
function setupRelayDailyTrigger() {
  clearRelayTriggersByHandler_('syncRelayGmailBills');
  ScriptApp.newTrigger('syncRelayGmailBills')
    .timeBased()
    .everyDays(1)
    .atHour(8)
    .create();
  Logger.log('✅ 已設定每日上午 8 點自動轉送副信箱 Gmail 帳單排程');
}

/**
 * 移除每日自動轉送副信箱 Gmail 帳單排程
 */
function removeRelayDailyTrigger() {
  clearRelayTriggersByHandler_('syncRelayGmailBills');
  Logger.log('🛑 已移除副信箱 Gmail 帳單自動轉送排程');
}

/**
 * 清除已推送信件 ID 紀錄，以便下次執行時重新掃描歷史帳單郵件
 */
function resetRelayHistory() {
  PropertiesService.getScriptProperties().deleteProperty(RELAY_SENT_PROP_KEY);
  Logger.log('🧹 已清除副信箱已推送紀錄 (' + RELAY_SENT_PROP_KEY + ')');
}

/* ==================== 內部輔助函式 ==================== */

function clearRelayTriggersByHandler_(handlerName) {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === handlerName) {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

function loadSentRelayIds_(props) {
  const raw = props.getProperty(RELAY_SENT_PROP_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (let i = 0; i < parsed.length; i++) {
      const id = String(parsed[i] || '').trim();
      if (id) out.push(id);
    }
    return out;
  } catch (err) {
    return [];
  }
}

function saveSentRelayIds_(props, ids) {
  let trimmed = ids.slice(-RELAY_MAX_HISTORY_IDS);
  while (trimmed.length > 0 && JSON.stringify(trimmed).length > RELAY_MAX_PROP_BYTES) {
    trimmed = trimmed.slice(1);
  }
  props.setProperty(RELAY_SENT_PROP_KEY, JSON.stringify(trimmed));
  return trimmed;
}

function formatRelayDate_(val, tz) {
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, tz || 'Asia/Taipei', 'yyyy-MM-dd');
  }
  if (val) {
    return String(val).slice(0, 10);
  }
  return Utilities.formatDate(new Date(), tz || 'Asia/Taipei', 'yyyy-MM-dd');
}
