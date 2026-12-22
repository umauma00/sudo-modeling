// タブを離れても、入力したときの版・値・保存処理を一緒に持っておく。
export function pendingInputs(post, onChange) {
  const timers = new Map();
  const saves = new Map();
  const failures = new Map();

  function debounce(key, commit) {
    clearTimeout(timers.get(key)?.timer);
    const flush = () => {
      clearTimeout(timers.get(key).timer);
      timers.delete(key);
      commit();
    };
    timers.set(key, { timer: setTimeout(flush, 700), flush });
    onChange();
  }

  function save(key, path, body, label) {
    // 同じ項目の保存を直列化し、古い応答で新しい入力を消さない。
    const previous = saves.get(key)?.promise;
    const entry = { key, path, body, label };
    saves.set(key, entry);
    entry.promise = (async () => {
      if (previous) await previous;
      const result = await post(path, body);
      if (saves.get(key) !== entry) return;
      saves.delete(key);
      if (result.ok) failures.delete(key);
      else failures.set(key, { ...entry, message: result.message || "保存できませんでした。" });
      onChange();
    })();
    onChange();
  }

  async function flushPendingInputs() {
    // 保存待ちの間に別の欄へ入力されることもある。
    while (timers.size || saves.size) {
      for (const { flush } of timers.values()) flush();
      await Promise.all([...saves.values()].map((entry) => entry.promise));
    }
    return !failures.size;
  }

  return {
    debounce, save, flushPendingInputs,
    flush: (key) => timers.get(key)?.flush(),
    pending: () => timers.size + saves.size + failures.size > 0,
    value: (key) => (saves.get(key) || failures.get(key))?.body,
    failure: () => failures.values().next().value,
    busy: (key) => saves.has(key) || timers.has(key),
    discard: (key) => failures.delete(key),
  };
}
