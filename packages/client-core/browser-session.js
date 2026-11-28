/**
 * Shared same-origin browser pairing lock & cross-tab coordination (§11.1).
 * Used by both web/ and app/ web target; talks to `/api/v1/health` and `/api/v1/unpair`.
 */
export const LOCK_KEY = 'baton.pairing.lock';
const EPOCH_KEY = 'baton.pairing.epoch';
const BEFORE_PAIR = 'baton.pairing.before';
const PUSH_CACHE = 'baton-push-access-v1';
const PUSH_KEY = '/.baton/push-access';
const ACTIVE_SCOPE = 'baton.drafts.active';
const CHANGE = 'baton-pairing-change';

let memoryLock = null;
let inFlight = null;
let pushWrite = Promise.resolve();
let granted = null;

function storedEpoch() {
  try { return localStorage.getItem(EPOCH_KEY) ?? 'initial'; }
  catch { return 'initial'; }
}

let pageEpoch = storedEpoch();

export function getBrowserLock() {
  if (storedEpoch() !== pageEpoch) return 'locked';
  try {
    const value = localStorage.getItem(LOCK_KEY);
    return value === 'pending' || value === 'locked' || value === 'pairing' ? value : memoryLock;
  } catch { return memoryLock; }
}

export function onBrowserLock(change) {
  const win = globalThis.window;
  const doc = globalThis.document;
  const validate = () => {
    if (storedEpoch() === pageEpoch) {
      if (getBrowserLock() === 'pairing') void recoverBrowserPair();
      return;
    }
    if (doc?.documentElement) doc.documentElement.style.visibility = 'hidden';
    if (win?.location?.pathname === '/pair') win.location.replace('/');
    else win?.location?.reload();
  };
  const storage = (e) => {
    if (e.key === EPOCH_KEY || e.key === null) validate();
    if (e.key !== LOCK_KEY && e.key !== null) return;
    memoryLock = e.newValue === 'pending' || e.newValue === 'locked' || e.newValue === 'pairing' ? e.newValue : null;
    change();
  };
  win?.addEventListener(CHANGE, change);
  win?.addEventListener('storage', storage);
  win?.addEventListener('pageshow', validate);
  win?.addEventListener('focus', validate);
  win?.addEventListener('online', validate);
  doc?.addEventListener('visibilitychange', validate);
  if (getBrowserLock() === 'pairing') void recoverBrowserPair();
  return () => {
    win?.removeEventListener(CHANGE, change);
    win?.removeEventListener('storage', storage);
    win?.removeEventListener('pageshow', validate);
    win?.removeEventListener('focus', validate);
    win?.removeEventListener('online', validate);
    doc?.removeEventListener('visibilitychange', validate);
  };
}

function writePushAccess(allow) {
  const epoch = pageEpoch;
  if (allow && granted === epoch) return pushWrite;
  granted = allow ? epoch : null;
  if (!allow) {
    const worker = globalThis.navigator?.serviceWorker;
    const message = { type: 'baton-push-lock', epoch };
    if (worker?.controller) worker.controller.postMessage(message);
    else if (worker?.getRegistration) void worker.getRegistration().then((reg) => reg?.active?.postMessage(message)).catch(() => {});
  }
  const update = async () => {
    if (!globalThis.caches) return;
    const cache = await globalThis.caches.open(PUSH_CACHE);
    if (allow) {
      if (granted !== epoch || getBrowserLock()) return;
      await cache.put(PUSH_KEY, new Response(epoch));
    } else if ((await (await cache.match(PUSH_KEY))?.text()) === epoch) {
      await cache.delete(PUSH_KEY);
    }
  };
  pushWrite = pushWrite.then(() => globalThis.navigator?.locks?.request('baton.push-access', update) ?? update())
    .catch(() => { granted = null; });
  return pushWrite;
}

function setLock(value) {
  memoryLock = value;
  try {
    if (value) localStorage.setItem(LOCK_KEY, value);
    else localStorage.removeItem(LOCK_KEY);
  } catch { /* The lock still applies to this page. */ }
  if (typeof globalThis.window !== 'undefined') globalThis.window.dispatchEvent(new Event(CHANGE));
}

export function draftScope(origin, principal, generation) {
  return 'baton.drafts.v2.' + encodeURIComponent(JSON.stringify([new URL(origin).origin, principal, generation ?? null]));
}

export function rememberBrowserScope(scope) {
  if (getBrowserLock()) return;
  void writePushAccess(true);
  try {
    localStorage.removeItem('baton.drafts');
    localStorage.setItem(ACTIVE_SCOPE, scope);
  } catch { /* Private mode can disable site storage. */ }
}

export function lockBrowser() {
  if (storedEpoch() !== pageEpoch) return Promise.resolve();
  try {
    const scope = localStorage.getItem(ACTIVE_SCOPE);
    if (scope?.startsWith('baton.drafts.v2.')) {
      localStorage.removeItem(scope);
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const key = localStorage.key(i);
        if (key?.startsWith(`${scope}.send.`)) localStorage.removeItem(key);
      }
    }
    localStorage.removeItem(ACTIVE_SCOPE);
    localStorage.removeItem('baton.drafts');
    localStorage.removeItem('baton.token');
  } catch { /* Still lock the page. */ }
  setLock('pending');
  return writePushAccess(false);
}

export function unlockPairedBrowser() {
  pageEpoch = storedEpoch();
  setLock(null);
}

function openPairingLock() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error('pairing_coordination')); return; }
    const name = 'baton-pairing';
    let waiting = true;
    const fail = (reason) => {
      waiting = false;
      clearTimeout(timer);
      reject(new Error(reason));
    };
    const timer = setTimeout(() => fail('pairing_busy'), 2000);
    const idb = globalThis.indexedDB;
    const idle = idb.deleteDatabase(name);
    idle.onblocked = () => fail('pairing_busy');
    idle.onerror = () => fail('pairing_coordination');
    idle.onsuccess = () => {
      if (!waiting) return;
      const open = idb.open(name, 1);
      open.onupgradeneeded = () => open.result.createObjectStore('operations');
      open.onerror = () => fail('pairing_coordination');
      open.onsuccess = () => {
        const db = open.result;
        if (!waiting) { db.close(); return; }
        clearTimeout(timer);
        const tx = db.transaction('operations', 'readwrite');
        tx.objectStore('operations').add(true, 'pairing');
        tx.oncomplete = () => resolve(db);
        tx.onabort = () => { db.close(); fail(tx.error?.name === 'ConstraintError' ? 'pairing_busy' : 'pairing_coordination'); };
      };
    };
  });
}

async function pairingOperation(operation) {
  const locks = globalThis.navigator?.locks;
  if (locks) return locks.request('baton.pairing', operation);
  const db = await openPairingLock().catch((error) => {
    throw new Error(error?.message === 'pairing_busy' ? 'pairing_busy' : 'pairing_coordination');
  });
  try { return await operation(); }
  finally {
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('operations', 'readwrite');
        tx.objectStore('operations').delete('pairing');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(new Error('pairing_coordination'));
      });
    } finally { db.close(); }
  }
}

async function currentIdentity() {
  try {
    const res = await fetch('/api/v1/health', {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (res.headers.get('x-baton') !== '1') return undefined;
    if (res.status === 401) return { id: null };
    if (!res.ok) return undefined;
    const h = await res.json();
    if (typeof h.principal?.id === 'string') {
      return { id: h.principal.id, generation: h.principal.generation, deviceId: h.deviceId };
    }
  } catch { /* Only a verified same-origin response can release the lock. */ }
  return undefined;
}

function advanceEpoch() {
  const epoch = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  localStorage.setItem(EPOCH_KEY, epoch);
  pageEpoch = epoch;
  return epoch;
}

async function finishPair(epoch) {
  if (storedEpoch() !== epoch || getBrowserLock() !== 'pairing') throw new Error('pairing_unconfirmed');
  localStorage.removeItem(BEFORE_PAIR);
  advanceEpoch();
  unlockPairedBrowser();
  await writePushAccess(true);
}

async function confirmBrowserPair(epoch) {
  const record = JSON.parse(localStorage.getItem(BEFORE_PAIR) ?? 'null');
  if (!record || record.epoch !== epoch) return false;
  const after = await currentIdentity();
  if (!after?.id) return false;
  if ('issuedDevice' in record) {
    if (!record.issuedDevice || after.deviceId !== record.issuedDevice) return false;
  } else {
    const before = record.before;
    if (!before?.id) return false;
    const newDevice = before.deviceId !== undefined && typeof after.deviceId === 'string' && after.deviceId !== before.deviceId;
    if (before.id === after.id && before.generation === after.generation && !newDevice) return false;
  }
  await finishPair(epoch);
  return true;
}

let recovering = null;
let redeeming = false;

function recoverBrowserPair() {
  const doc = globalThis.document;
  if (!recovering && !redeeming && doc && doc.visibilityState === 'visible') {
    recovering = pairingOperation(async () => {
      if (getBrowserLock() === 'pairing') await confirmBrowserPair(pageEpoch);
    }).catch(() => {}).finally(() => { recovering = null; });
  }
  return recovering;
}

export function pairBrowser(pair) {
  if (redeeming) return Promise.reject(new Error('pairing_busy'));
  redeeming = true;
  return Promise.resolve(recovering).then(() => pairingOperation(async () => {
    if (getBrowserLock() === 'pending') throw new Error('unpair_pending');
    setLock('pairing');
    const removeOldGrant = writePushAccess(false);
    let epoch;
    try {
      if (localStorage.getItem(LOCK_KEY) !== 'pairing') throw new Error();
      epoch = advanceEpoch();
      localStorage.removeItem(BEFORE_PAIR);
    } catch { throw new Error('pairing_unconfirmed'); }
    await removeOldGrant;
    const evidence = { epoch, before: await currentIdentity() };
    localStorage.setItem(BEFORE_PAIR, JSON.stringify(evidence));
    try {
      const result = await pair();
      if (result?.ok === true && 'deviceId' in result) {
        evidence.issuedDevice = typeof result.deviceId === 'string' ? result.deviceId : null;
        localStorage.setItem(BEFORE_PAIR, JSON.stringify(evidence));
      }
    } catch (error) {
      const status = error instanceof Error && 'status' in error ? Number(error.status) : 0;
      if (status >= 400 && status < 500) {
        localStorage.removeItem(BEFORE_PAIR);
        setLock('locked');
        throw error;
      }
    }
    if (await confirmBrowserPair(epoch)) return;
    throw new Error('pairing_unconfirmed');
  })).catch(async (error) => {
    if (error instanceof Error && error.message === 'pairing_coordination' && !getBrowserLock()) {
      setLock('pairing');
      await writePushAccess(false);
    }
    throw error;
  }).finally(() => { redeeming = false; });
}

export function retryBrowserUnpair() {
  if (getBrowserLock() !== 'pending') return Promise.resolve(true);
  if (!inFlight) {
    inFlight = pairingOperation(async () => {
      await pushWrite;
      if (getBrowserLock() !== 'pending') return true;
      try {
        const response = await fetch('/api/v1/unpair', {
          method: 'POST', credentials: 'same-origin', redirect: 'error',
        });
        if (!response.ok || response.headers.get('x-baton') !== '1' || (await response.json())?.ok !== true) return false;
        if (getBrowserLock() === 'pending') setLock('locked');
        return true;
      } catch { return false; }
    }).catch(() => false).finally(() => { inFlight = null; });
  }
  return inFlight;
}
