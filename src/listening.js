import { signedIn } from './web.js';

const legacyKey = 'fanqie.progress';
const isolated = 'fanqie.listening.isolated';
const number = /^\d{1,24}$/;

export function listener() {
  if (!signedIn()) return 'guest';
  const id = host.storage.get('fanqie.user');
  return number.test(id) && String(id) !== '0' ? String(id) : '';
}

function key() {
  return 'fanqie.listening.' + listener();
}

function state() {
  return host.storage.get(key()) || {};
}

export function linked() {
  return Boolean(listener() && state().enabled);
}

// 首次选择旧记录归属后，游客、各用户和未确认身份永不共用历史。
export function progressKey() {
  if (!host.storage.get(isolated)) return legacyKey;
  return listener() ? key() + '.history' : '';
}

export function progressData() {
  const name = progressKey();
  return (name && host.storage.get(name)) || { books: {}, order: [] };
}

function union(marks) {
  const clock = {};
  for (const m of marks) {
    for (const id of Object.keys(m.clock)) clock[id] = Math.max(clock[id] || 0, m.clock[id]);
  }
  return clock;
}

function revise(device, mark, parents) {
  const clock = union(parents);
  clock[device] = (clock[device] || 0) + 1;
  return { ...mark, device, clock };
}

function same(a, b) {
  return a.chapter === b.chapter && a.positionMs === b.positionMs;
}

// 和 myMusic 一致，修订号判断继承关系。主动倒回去听也必须能胜过上一章的停点。
function merge(marks) {
  const covers = (a, b) => Object.keys(b.clock).every((id) => a.clock[id] >= b.clock[id]);
  const heads = marks.filter((m, i) => !marks.some((other, j) =>
    i !== j && covers(other, m) && (j < i || !covers(m, other))));
  const out = [];
  for (const m of heads) {
    const at = out.findIndex((item) => same(item, m));
    if (at < 0) out.push(m);
    else {
      const old = out[at];
      out[at] = { ...(old.updated >= m.updated ? old : m), clock: union([old, m]) };
    }
  }
  return out;
}

function record(s, book, entry) {
  const parents = s.marks[book] || [];
  const next = {
    chapter: String(entry.itemId), positionMs: Number(entry.position) || 0,
    durationMs: Number(entry.measured) || 0, tone: String(entry.tone || '0'), updated: entry.at || Date.now(),
  };
  if (!number.test(book) || !number.test(next.chapter) || !number.test(next.tone)) return;
  const old = parents[0];
  if (old && same(old, next) && old.tone === next.tone) return;
  s.marks[book] = merge([revise(s.device, next, parents.slice(0, 1)), ...parents.slice(1)]);
}

function receive(data, book, m) {
  const old = data.books[book] || {};
  const current = old.itemId === m.chapter;
  data.books[book] = {
    ...old, itemId: m.chapter, title: current ? old.title : '', index: current ? old.index : -1,
    position: m.positionMs, measured: m.durationMs, duration: m.durationMs, tone: m.tone, at: m.updated,
  };
}

// 宿主仅交付通过格式校验的定位数据。网络请求在两次调用之间完成，合并时重读本机。
export function updateListening(req) {
  const user = listener();
  const legacy = host.storage.get(legacyKey);
  const count = host.storage.get(isolated) ? 0 : Object.keys(legacy?.books || {}).length;
  let s = state();
  if (req.op === 'status') {
    return { user, legacy: count, binding: s.enabled ? s.binding : '', last: s.last || 0,
      conflicts: conflicts(s), device: s.device || '' };
  }
  if (!user || req.user !== user) throw new Error('听书账号已变更，请重试');
  if (req.op === 'disable') {
    host.storage.set(key(), { ...s, enabled: false });
    return updateListening({ op: 'status' });
  }
  if (req.op === 'enable') {
    if (!req.binding || (count && !['keep', 'import'].includes(req.legacy))) throw new Error('请先选择旧记录归属');
    host.storage.set(isolated, true);
    if (count && req.legacy === 'import') host.storage.set(progressKey(), legacy);
    if (req.binding !== s.binding) {
      s = { device: host.crypto.randomHex().slice(0, 32), binding: req.binding, marks: {} };
    }
    s.enabled = true;
    const data = progressData();
    for (const book of Object.keys(data.books)) record(s, book, data.books[book]);
  } else {
    if (!s.enabled || req.binding !== s.binding) throw new Error('同步设置已变更');
    const data = progressData();
    if (req.op === 'save') {
      const { book, entry } = req;
      record(s, book, entry);
      data.books[book] = entry;
    } else if (req.op === 'choose') {
      const options = s.marks[req.book] || [];
      const m = options.find((item) => item.device === req.device && item.updated === req.updated);
      if (!m || options.length < 2) throw new Error('进度已变化，请重新选择');
      const selected = revise(s.device, { ...m, updated: Date.now() }, options);
      s.marks[req.book] = [selected];
      receive(data, req.book, selected);
    } else if (req.op === 'merge') {
      const incoming = {};
      for (const file of req.files || []) {
        for (const book of Object.keys(file.books)) (incoming[book] ||= []).push(file.books[book]);
      }
      for (const book of Object.keys(incoming)) {
        const old = s.marks[book] || [];
        const heads = merge([...old, ...incoming[book]]);
        if (req.playing === book && heads[0] !== old[0]) continue;
        s.marks[book] = heads;
        if (heads[0] !== old[0]) receive(data, book, heads[0]);
      }
    } else if (req.op === 'done') {
      s.last = Date.now();
    } else throw new Error('未知进度操作');
    if (req.op !== 'done') {
      data.order = Object.keys(data.books).sort((a, b) => data.books[b].at - data.books[a].at).slice(0, 20);
      host.storage.set(progressKey(), data);
    }
  }
  host.storage.set(key(), s);
  const result = updateListening({ op: 'status' });
  if (req.op === 'merge') {
    const books = {};
    for (const book of Object.keys(s.marks)) {
      const own = s.marks[book].find((m) => m.device === s.device);
      if (own) books[book] = own;
    }
    result.file = { device: s.device, books };
  }
  return result;
}

function conflicts(s) {
  const out = {};
  if (s.enabled) {
    for (const book of Object.keys(s.marks)) if (s.marks[book].length > 1) out[book] = s.marks[book];
  }
  return out;
}
