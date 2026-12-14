// ブラウザ内（localStorage）への保存。プライベートブラウズなどで使えないときは
// 保存しないだけにして、アプリは動かし続ける。

const PREFIX = 'lyricker.';

// 保存に失敗している項目の名前。容量不足などで失敗すると入り、次に保存できたら抜ける。
const failing = new Set();
let onChange = null;

/** 保存に失敗している項目が変わったときに fn(項目名の配列) を呼ぶ */
export function onSaveStatus(fn) {
  onChange = fn;
}

function report(name, ok) {
  const had = failing.has(name);
  if (ok) failing.delete(name); else failing.add(name);
  if (had !== !ok) onChange?.([...failing]);
}

export function load(name, fallback) {
  try {
    const s = localStorage.getItem(PREFIX + name);
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
}

export function save(name, value) {
  try {
    localStorage.setItem(PREFIX + name, JSON.stringify(value));
    report(name, true);
    return true;
  } catch {
    report(name, false);
    return false;
  }
}
