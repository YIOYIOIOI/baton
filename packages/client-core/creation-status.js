/**
 * Creation receipt watcher for `/api/v1/creations/:id` (§5.4, §9.2).
 * Accepts both v1 `landed` and compat `identified` statuses.
 */
export function watchCreation(receipt, read, onIdentified, onFailure) {
  const request = new AbortController();
  const { turnId, statusUrl } = receipt;
  const expectedUrl = `/api/v1/creations/${encodeURIComponent(turnId)}`;
  let timer;

  async function check() {
    if (!statusUrl || statusUrl !== expectedUrl) {
      onFailure('');
      return;
    }
    try {
      const result = await read(statusUrl, request.signal);
      if (request.signal.aborted) return;
      const matched = result.turnId === turnId || result.creationId === turnId;
      if (matched && (result.status === 'landed' || result.status === 'identified') && result.key) {
        onIdentified(result.key);
        return;
      }
      if (matched && result.status === 'failed') {
        onFailure(result.error ?? '');
        return;
      }
    } catch (err) {
      if (request.signal.aborted) return;
      const status = err && typeof err === 'object' && 'status' in err ? Number(err.status) : 0;
      if ([401, 403, 404].includes(status)) {
        onFailure('');
        return;
      }
    }
    timer = setTimeout(check, 2000);
  }

  void check();
  return () => {
    request.abort();
    clearTimeout(timer);
  };
}
