/**
 * db.js
 * IndexedDB 封裝（含無痕模式記憶體/localStorage 降級）：
 * - meta: 儲存完整雲端快照 (snapshot)
 * - outbox: 儲存離線待上傳的交易異動與壓縮後的收據 Base64
 * - receipts: 快取已檢視過的雲端收據縮圖，避免重複下載
 */

const DB_NAME = 'SharedLedgerPWA_DB';
const DB_VERSION = 1;
const FALLBACK_KEY_PREFIX = 'sl_fallback_';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('outbox')) {
          db.createObjectStore('outbox', { keyPath: 'tx_id' });
        }
        if (!db.objectStoreNames.contains('receipts')) {
          db.createObjectStore('receipts', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function loadLocalSnapshot() {
  const db = await openDb();
  if (!db) {
    try {
      const raw = localStorage.getItem(FALLBACK_KEY_PREFIX + 'snapshot');
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  return new Promise((resolve) => {
    const tx = db.transaction('meta', 'readonly');
    const req = tx.objectStore('meta').get('snapshot');
    req.onsuccess = () => resolve(req.result ? req.result.value : null);
    req.onerror = () => resolve(null);
  });
}

export async function saveLocalSnapshot(snapshot) {
  const db = await openDb();
  if (!db) {
    try {
      localStorage.setItem(FALLBACK_KEY_PREFIX + 'snapshot', JSON.stringify(snapshot));
    } catch {
      // ignore quota error
    }
    return;
  }

  return new Promise((resolve) => {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: 'snapshot', value: snapshot });
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function enqueueOutboxItem(item) {
  const db = await openDb();
  if (!db) {
    const list = await getOutboxItems();
    const idx = list.findIndex((x) => x.tx_id === item.tx_id);
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    try {
      localStorage.setItem(FALLBACK_KEY_PREFIX + 'outbox', JSON.stringify(list));
    } catch {
      // ignore
    }
    return;
  }

  return new Promise((resolve) => {
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function getOutboxItems() {
  const db = await openDb();
  if (!db) {
    try {
      const raw = localStorage.getItem(FALLBACK_KEY_PREFIX + 'outbox');
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  return new Promise((resolve) => {
    const tx = db.transaction('outbox', 'readonly');
    const req = tx.objectStore('outbox').getAll();
    req.onsuccess = () => {
      const arr = Array.isArray(req.result) ? req.result : [];
      arr.sort((a, b) => String(a.updated_at || '').localeCompare(String(b.updated_at || '')));
      resolve(arr);
    };
    req.onerror = () => resolve([]);
  });
}

export async function removeOutboxItems(txIds) {
  if (!txIds || txIds.length === 0) return;
  const db = await openDb();
  if (!db) {
    const list = await getOutboxItems();
    const next = list.filter((x) => !txIds.includes(x.tx_id));
    try {
      localStorage.setItem(FALLBACK_KEY_PREFIX + 'outbox', JSON.stringify(next));
    } catch {
      // ignore
    }
    return;
  }

  return new Promise((resolve) => {
    const tx = db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    for (const id of txIds) {
      store.delete(id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function cacheReceiptDataUrl(id, dataUrl) {
  if (!id || !dataUrl) return;
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    const tx = db.transaction('receipts', 'readwrite');
    tx.objectStore('receipts').put({ id, dataUrl, cachedAt: Date.now() });
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function getCachedReceiptDataUrl(id) {
  if (!id) return null;
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const tx = db.transaction('receipts', 'readonly');
    const req = tx.objectStore('receipts').get(id);
    req.onsuccess = () => resolve(req.result ? req.result.dataUrl : null);
    req.onerror = () => resolve(null);
  });
}
