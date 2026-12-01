/**
 * image-utils.js
 * iPhone 收據拍照／選圖前端自動縮圖與 JPEG 壓縮（長邊預設 1600px，品質 0.75，單張約 150~300 KB）
 */

export async function compressReceiptImage(file, { maxSide = 1600, quality = 0.75 } = {}) {
  if (!file) throw new Error('未選擇圖片檔案');

  const dataUrlSource = await readFileAsDataUrl(file);
  const img = await loadImageElement(dataUrlSource);

  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  if (!srcW || !srcH) {
    throw new Error('無法讀取圖片尺寸，請改選 JPG 或 PNG 格式照片');
  }

  let targetW = srcW;
  let targetH = srcH;
  if (Math.max(srcW, srcH) > maxSide) {
    if (srcW >= srcH) {
      targetW = maxSide;
      targetH = Math.round((srcH * maxSide) / srcW);
    } else {
      targetH = maxSide;
      targetW = Math.round((srcW * maxSide) / srcH);
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;

  const ctx = canvas.getContext('2d');
  // 先鋪白底，避免透明背景轉 JPEG 變成全黑
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, 0, 0, targetW, targetH);

  const mimeType = 'image/jpeg';
  const compressedDataUrl = canvas.toDataURL(mimeType, quality);
  const base64 = compressedDataUrl.replace(/^data:[^;]+;base64,/, '');
  const sizeBytes = Math.round((base64.length * 3) / 4);

  return {
    dataUrl: compressedDataUrl,
    base64,
    mimeType,
    width: targetW,
    height: targetH,
    sizeBytes,
  };
}

export function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
  return `${Math.round(n / (1024 * 102.4)) / 10} MB`;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('讀取照片失敗'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () =>
      reject(new Error('瀏覽器無法解碼此照片格式（在 iPhone 上建議相機格式設為最相容或直接拍照）'));
    img.src = src;
  });
}
