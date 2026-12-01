/**
 * api.js
 * Google Apps Script Web App 通訊層與邀請連結編解碼
 * 關鍵設計：使用 Content-Type: text/plain;charset=utf-8 發送 JSON，避開瀏覽器對 GAS 的 CORS OPTIONS preflight 阻擋
 */

const CONFIG_STORAGE_KEY = 'shared_ledger_connection_v1';

export function loadConnectionConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return { apiUrl: '', passcode: '', currentMemberId: 'm1' };
    const parsed = JSON.parse(raw);
    return {
      apiUrl: String(parsed.apiUrl || '').trim(),
      passcode: String(parsed.passcode || ''),
      currentMemberId: String(parsed.currentMemberId || 'm1'),
    };
  } catch {
    return { apiUrl: '', passcode: '', currentMemberId: 'm1' };
  }
}

export function saveConnectionConfig(cfg) {
  const clean = {
    apiUrl: String(cfg.apiUrl || '').trim(),
    passcode: String(cfg.passcode || ''),
    currentMemberId: String(cfg.currentMemberId || 'm1'),
  };
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(clean));
  return clean;
}

/**
 * 檢查使用者貼入的 GAS 網址格式，給出明確繁中防呆提示
 */
export function validateGasUrl(url) {
  const trimmed = String(url || '').trim();
  if (!trimmed) {
    return { valid: false, message: '請輸入 Google Apps Script 部署後的網頁應用程式網址' };
  }
  if (trimmed.includes('docs.google.com/spreadsheets')) {
    return {
      valid: false,
      message: '你貼到的是「試算表網址」，請貼入 Apps Script 部署後的 `https://script.google.com/macros/s/.../exec` 網址！',
    };
  }
  if (trimmed.endsWith('/dev')) {
    return {
      valid: false,
      message: '你貼到的是測試版 `/dev` 網址（親友手機無法開啟），請複製正式部署結尾為 `/exec` 的網址！',
    };
  }
  if (!trimmed.startsWith('https://script.google.com/macros/s/')) {
    return {
      valid: false,
      message: '網址格式應以 `https://script.google.com/macros/s/` 開頭並以 `/exec` 結尾',
    };
  }
  return { valid: true, url: trimmed };
}

/**
 * 呼叫 GAS 後端 API
 */
export async function callGasApi({ apiUrl, passcode, action, payload = {} }) {
  const check = validateGasUrl(apiUrl);
  if (!check.valid) {
    throw new Error(check.message);
  }
  if (!passcode) {
    throw new Error('請先設定帳本通行碼');
  }

  const bodyObj = {
    ...payload,
    action,
    passcode,
  };

  let res;
  try {
    res = await fetch(check.url, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify(bodyObj),
    });
  } catch {
    throw new Error('網路連線失敗（若處於離線狀態，紀錄已安全保存在手機本機佇列，連網後會自動補傳）');
  }

  if (!res.ok) {
    throw new Error(`雲端回應異常 (HTTP ${res.status})，請確認 GAS 部署權限設為「所有人 (Anyone)」`);
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error('無法解析雲端回應（請確認 GAS 部署之「誰可以存取」已選為「所有人」，否則會被導向 Google 登入頁）');
  }

  if (!data || data.ok !== true) {
    throw new Error((data && data.error) || '雲端處理失敗');
  }

  return data;
}

/**
 * 將 apiUrl 與 passcode 編碼為 URL-safe 字串（用於 `#connect=...` 邀請連結或複製連線碼）
 * 使用 `#` Hash Fragment 不會傳送至 GitHub Pages 伺服器日誌，保護金鑰隱私
 */
export function encodeInviteToken({ apiUrl, passcode }) {
  const json = JSON.stringify({ u: String(apiUrl || '').trim(), p: String(passcode || '') });
  const utf8Bytes = new TextEncoder().encode(json);
  let binary = '';
  for (let i = 0; i < utf8Bytes.length; i++) {
    binary += String.fromCharCode(utf8Bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeInviteToken(token) {
  const clean = String(token || '').trim().replace(/^#?connect=/, '');
  if (!clean) return null;
  try {
    let b64 = clean.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (parsed && parsed.u && parsed.p) {
      return { apiUrl: String(parsed.u).trim(), passcode: String(parsed.p) };
    }
    return null;
  } catch {
    return null;
  }
}

export function buildInviteLink({ apiUrl, passcode }) {
  const token = encodeInviteToken({ apiUrl, passcode });
  const baseUrl = window.location.href.split('#')[0];
  return `${baseUrl}#connect=${token}`;
}
