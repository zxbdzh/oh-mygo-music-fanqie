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
  const value = host.storage.get(key()) || {};
  if (!value.marks) return value;
  const marks = {};
  for (const [book, candidates] of Object.entries(value.marks)) {
    // 每本书只留最新一条：旧存档是单条对象，统一成数组给 union/revise 用。
    marks[book] = Array.isArray(candidates) ? [winner(candidates)] : [candidates];
  }
  return { ...value, marks };
}

export function linked() {
  return Boolean(listener() && state().enabled);
}

// 旧档只在确认归属时读取；选择前也要把新收听写在当前身份下。
export function progressKey() {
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

// 所有设备以同一排序选最近进度，设备号只在更新时间相同时打破平局。
function winner(marks) {
  return marks.slice().sort((a, b) => b.updated - a.updated ||
    (a.device < b.device ? -1 : a.device > b.device ? 1 : 0))[0];
}

function sameMark(a, b) {
  return a && b && a.chapter === b.chapter && a.positionMs === b.positionMs && a.updated === b.updated &&
    a.durationMs === b.durationMs && a.tone === b.tone && a.device === b.device;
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
  s.marks[book] = [revise(s.device, next, parents)];
}

function receive(data, book, m) {
  const old = data.books[book] || {};
  const current = old.itemId === m.chapter;
  data.books[book] = {
    ...old, itemId: m.chapter, title: current ? old.title : '', index: current ? old.index : -1,
    position: m.positionMs, measured: m.durationMs, duration: m.durationMs, tone: m.tone, at: m.updated,
    finished: m.durationMs > 0 && m.positionMs >= m.durationMs,
  };
}

// 官方阅读历史和书架不进入此表。同步过来的记录可能只有编号，没有标题。
function latest() {
  const { books } = progressData();
  const book = Object.keys(books).filter((id) => number.test(id) && number.test(books[id]?.itemId))
    .sort((a, b) => (books[b].at || 0) - (books[a].at || 0))[0];
  if (!book) return null;
  const m = books[book];
  return { id: book + '-' + m.itemId, showId: book, name: m.title || '', album: { name: m.bookName || '' },
    startAt: m.position || 0, tone: m.tone || '', finished: Boolean(m.finished) };
}
// 宿主仅交付通过格式校验的定位数据。网络请求在两次调用之间完成，合并时重读本机。
export function updateListening(req) {
  const user = listener();
  const legacy = host.storage.get(legacyKey);
  const count = host.storage.get(isolated) ? 0 : Object.keys(legacy?.books || {}).length;
  let s = state();
  if (req.op === 'status') {
    return { user, legacy: count, binding: s.enabled ? s.binding : '', last: s.last || 0,
      latest: latest(), marks: marks(s), device: s.device || '' };
  }
  if (!user || req.user !== user) throw new Error('听书账号已变更，请重试');
  if (req.op === 'disable') {
    host.storage.set(key(), { ...s, enabled: false });
    return updateListening({ op: 'status' });
  }
  if (req.op === 'claim' || req.op === 'enable') {
    if ((req.op === 'enable' && !req.binding) || (count && !['keep', 'import'].includes(req.legacy)))
      throw new Error('请先选择旧记录归属');
    if (count && req.legacy === 'import') {
      // 询问前可能已手动听过书，不让旧记录覆盖较新的续听点。
      const data = progressData();
      for (const [book, entry] of Object.entries(legacy.books)) {
        if (number.test(book) && number.test(entry?.itemId) &&
            (!data.books[book] || entry.at > data.books[book].at)) data.books[book] = entry;
      }
      data.order = Object.keys(data.books).sort((a, b) => data.books[b].at - data.books[a].at).slice(0, 20);
      host.storage.set(progressKey(), data);
    }
    host.storage.set(isolated, true);
    if (req.op === 'claim') return updateListening({ op: 'status' });
    if (req.binding !== s.binding) {
      s = { device: host.crypto.randomHex().slice(0, 32), binding: req.binding, marks: {} };
    }
    s.enabled = true;
    const data = progressData();
    for (const book of Object.keys(data.books)) record(s, book, data.books[book]);
  } else {
    if (s.enabled ? req.binding !== s.binding : req.op !== 'save' || req.binding) throw new Error('同步设置已变更');
    const data = progressData();
    if (req.op === 'save') {
      const { book, entry } = req;
      if (s.enabled) record(s, book, entry);
      data.books[book] = entry;
    } else if (req.op === 'merge') {
      let follow = null;
      const incoming = {};
      for (const file of req.files || []) {
        for (const book of Object.keys(file.books)) (incoming[book] ||= []).push(file.books[book]);
      }
      for (const book of Object.keys(incoming)) {
        const old = s.marks[book] || [];
        const selected = winner([...old, ...incoming[book]]);
        if (!selected) continue;
        if (req.playing === book && selected.device !== s.device && !sameMark(old[0], selected)) follow = { book, mark: selected };
        s.marks[book] = [selected];
        receive(data, book, selected);
      }
      s.follow = follow;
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
    result.follow = s.follow || null;
    delete s.follow;
    host.storage.set(key(), s);
    const books = {};
    for (const book of Object.keys(s.marks)) {
      const own = s.marks[book].find((m) => m.device === s.device);
      if (own) books[book] = own;
    }
    result.file = { device: s.device, books };
  }
  return result;
}

function marks(s) {
  const out = {};
  if (s.enabled) {
    for (const book of Object.keys(s.marks || {})) {
      const mark = s.marks[book][0];
      if (mark) out[book] = mark;
    }
  }
  return out;
}
