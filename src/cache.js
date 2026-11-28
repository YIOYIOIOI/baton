// 两个派生缓存，失效规则不同，不可共用一套 key。
//
// 这不是索引库：以文件事实为键，不匹配即丢弃重读，结构上不可能与文件不一致。
// 原则 P1 反对的是「自建第二个身份真源」，这里是备忘不是真源，不得以该原则为由删除。
// 原则 P12：一切常驻状态有界——按条数（默认 2000）与字节数（默认 64 MB）双限 LRU 淘汰。

export const DEFAULT_MAX_CACHE_ENTRIES = 2000;
export const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * Rough heap byte estimate for plain JS objects/Maps/strings stored in bounded caches.
 * @param {unknown} value
 * @param {number} [depth]
 */
export function estimateBytes(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return 8;
  const t = typeof value;
  if (t === 'string') return 32 + /** @type {string} */ (value).length * 2;
  if (t === 'number' || t === 'boolean') return 8;
  if (Buffer.isBuffer(value)) return 32 + value.length;
  if (Array.isArray(value)) {
    let total = 32;
    for (let i = 0; i < value.length; i += 1) total += estimateBytes(value[i], depth + 1);
    return total;
  }
  if (value instanceof Map) {
    let total = 64;
    for (const [k, v] of value) total += estimateBytes(k, depth + 1) + estimateBytes(v, depth + 1);
    return total;
  }
  if (t === 'object') {
    let total = 48;
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
      total += k.length * 2 + estimateBytes(v, depth + 1);
    }
    return total;
  }
  return 16;
}

/**
 * Bounded LRU cache enforcing both entry count and estimated byte ceilings (P12 / §6.6).
 * @template K, V
 * @param {{ maxEntries?: number, maxBytes?: number, sizeOf?: (value: V) => number }} [opts]
 */
export function createLruCache({
  maxEntries = DEFAULT_MAX_CACHE_ENTRIES,
  maxBytes = DEFAULT_MAX_CACHE_BYTES,
  sizeOf = estimateBytes,
} = {}) {
  /** @type {Map<K, { value: V, bytes: number }>} */
  const map = new Map();
  let totalBytes = 0;
  let evictions = 0;

  function evict() {
    while (map.size > maxEntries || (totalBytes > maxBytes && map.size > 0)) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      const old = map.get(oldestKey);
      map.delete(oldestKey);
      if (old) totalBytes -= old.bytes;
      evictions += 1;
    }
  }

  return {
    /** @param {K} key @returns {V | undefined} */
    get(key) {
      const hit = map.get(key);
      if (!hit) return undefined;
      // Refresh recency
      map.delete(key);
      map.set(key, hit);
      return hit.value;
    },
    /** @param {K} key @param {V} value */
    set(key, value) {
      const prev = map.get(key);
      if (prev) {
        totalBytes -= prev.bytes;
        map.delete(key);
      }
      const bytes = Math.max(16, sizeOf(value));
      if (bytes > maxBytes && maxEntries > 0) {
        // Single entry exceeds entire byte budget: do not evict everything for one outlier
        return;
      }
      map.set(key, { value, bytes });
      totalBytes += bytes;
      evict();
    },
    /** @param {K} key */
    delete(key) {
      const prev = map.get(key);
      if (!prev) return false;
      totalBytes -= prev.bytes;
      return map.delete(key);
    },
    clear() {
      map.clear();
      totalBytes = 0;
    },
    get size() {
      return map.size;
    },
    get bytes() {
      return totalBytes;
    },
    get evictions() {
      return evictions;
    },
  };
}

function cacheKey(file, fileId = null) {
  return fileId ? `${fileId}|${file}` : file;
}

// 头部缓存：transcript 是 append-only，文件头永不改变。
// 未读全的头部在追加后重读；已读全的只有在文件变小时才失效。
// 若改用 (size, mtime) 做 key，会在每次追加时无谓失效，
// 正好抵消「文件头不变」这个优化前提。
export function createHeadCache(opts = {}) {
  const lru = createLruCache(opts);
  return {
    get(file, size, fileId = null) {
      const key = cacheKey(file, fileId);
      const hit = lru.get(key);
      if (!hit) return undefined;
      if (size < hit.size || (!hit.complete && size !== hit.size)) {
        lru.delete(key);
        return undefined;
      }
      return hit.value;
    },
    set(file, size, value, complete = true, fileId = null) {
      lru.set(cacheKey(file, fileId), { size, value, complete });
    },
    clear() {
      lru.clear();
    },
    get size() {
      return lru.size;
    },
    get bytes() {
      return lru.bytes;
    },
    get evictions() {
      return lru.evictions;
    },
  };
}

// 尾部缓存：尾部随每次追加改变，(size, mtime) 任一变化即失效。
export function createTailCache(opts = {}) {
  const lru = createLruCache(opts);
  return {
    get(file, size, mtimeMs, fileId = null) {
      const key = cacheKey(file, fileId);
      const hit = lru.get(key);
      if (!hit || hit.size !== size || hit.mtimeMs !== mtimeMs) return undefined;
      return hit.value;
    },
    set(file, size, mtimeMs, value, fileId = null) {
      lru.set(cacheKey(file, fileId), { size, mtimeMs, value });
    },
    clear() {
      lru.clear();
    },
    get size() {
      return lru.size;
    },
    get bytes() {
      return lru.bytes;
    },
    get evictions() {
      return lru.evictions;
    },
  };
}
