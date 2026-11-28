import { DatabaseSync } from 'node:sqlite';
import { subscribe } from '../../src/push.js';

const [principalId, deviceId, endpoint] = process.argv.slice(2);
let armed = false;
const origExec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (armed && sql === 'COMMIT') {
    armed = false;
    process.send('staged');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  }
  return origExec.call(this, sql);
};
process.once('message', () => {
  // Ensure schema & VAPID keys exist first, then arm for the subscription transaction itself
  armed = true;
  try {
    subscribe({ endpoint }, principalId, deviceId);
  } finally {
    process.disconnect();
  }
});
