const REPO_CACHE_DB = 'ap_cloud_archive_cache_v1';
const REPO_CACHE_STORE = 'archives';
const REPO_META_STORE = 'archive_meta';
const UPLOAD_CACHE_DB = 'ap_cloud_upload_db';
const UPLOAD_CACHE_STORE = 'zips';

export interface BrowserCacheStats {
  repoArchiveCount: number;
  repoArchiveBytes: number;
  uploadBufferCount: number;
  uploadBufferBytes: number;
  localStorageTempCount: number;
  localStorageTempBytes: number;
  totalBytes: number;
  totalItems: number;
}

function measureIdbStore(dbName: string, storeName: string): Promise<{ count: number; bytes: number }> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve({ count: 0, bytes: 0 });
      return;
    }
    try {
      const req = indexedDB.open(dbName);
      req.onupgradeneeded = () => {
        // DB didn't exist yet — close and report 0 without creating empty stores unnecessarily
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          resolve({ count: 0, bytes: 0 });
          return;
        }
        try {
          const tx = db.transaction(storeName, 'readonly');
          const store = tx.objectStore(storeName);
          const getAllReq = store.getAll();
          getAllReq.onsuccess = () => {
            const values = Array.isArray(getAllReq.result) ? getAllReq.result : [];
            let bytes = 0;
            for (const val of values) {
              if (val instanceof Blob) {
                bytes += val.size;
              } else if (val instanceof Uint8Array || val instanceof ArrayBuffer) {
                bytes += val.byteLength;
              } else if (val && typeof val === 'object') {
                const record = val as { blob?: unknown; bytes?: unknown };
                if (record.blob instanceof Blob) {
                  bytes += record.blob.size;
                } else if (record.bytes instanceof Blob) {
                  bytes += record.bytes.size;
                } else if (record.bytes instanceof Uint8Array || record.bytes instanceof ArrayBuffer) {
                  bytes += record.bytes.byteLength;
                }
              }
            }
            db.close();
            resolve({ count: values.length, bytes });
          };
          getAllReq.onerror = () => {
            db.close();
            resolve({ count: 0, bytes: 0 });
          };
        } catch {
          db.close();
          resolve({ count: 0, bytes: 0 });
        }
      };
      req.onerror = () => resolve({ count: 0, bytes: 0 });
    } catch {
      resolve({ count: 0, bytes: 0 });
    }
  });
}

function clearIdbStore(dbName: string, storeName: string): Promise<void> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve();
      return;
    }
    try {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          resolve();
          return;
        }
        try {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).clear();
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          db.close();
          resolve();
        }
      };
      req.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function isTempLocalStorageKey(key: string): boolean {
  // Only target temporary view-throttle & upload task residue.
  // NEVER touch ap_cloud_theme, ap_cloud_device_token*, or Supabase auth sb-* keys.
  return key.startsWith('ap_cloud_view_') || key === 'ap_cloud_upload_task_v1';
}

export async function inspectBrowserCache(): Promise<BrowserCacheStats> {
  const [repoArchive, uploadBuffer] = await Promise.all([
    measureIdbStore(REPO_CACHE_DB, REPO_CACHE_STORE),
    measureIdbStore(UPLOAD_CACHE_DB, UPLOAD_CACHE_STORE),
  ]);

  let localStorageTempCount = 0;
  let localStorageTempBytes = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && isTempLocalStorageKey(k)) {
        localStorageTempCount += 1;
        const val = localStorage.getItem(k) ?? '';
        localStorageTempBytes += (k.length + val.length) * 2;
      }
    }
  } catch {
    // ignore localStorage errors
  }

  return {
    repoArchiveCount: repoArchive.count,
    repoArchiveBytes: repoArchive.bytes,
    uploadBufferCount: uploadBuffer.count,
    uploadBufferBytes: uploadBuffer.bytes,
    localStorageTempCount,
    localStorageTempBytes,
    totalBytes: repoArchive.bytes + uploadBuffer.bytes + localStorageTempBytes,
    totalItems: repoArchive.count + uploadBuffer.count + localStorageTempCount,
  };
}

export async function clearBrowserCache(): Promise<void> {
  await Promise.all([
    clearIdbStore(REPO_CACHE_DB, REPO_CACHE_STORE),
    clearIdbStore(REPO_CACHE_DB, REPO_META_STORE),
    clearIdbStore(UPLOAD_CACHE_DB, UPLOAD_CACHE_STORE),
  ]);

  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && isTempLocalStorageKey(k)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      localStorage.removeItem(k);
    }
  } catch {
    // ignore localStorage errors
  }
}
