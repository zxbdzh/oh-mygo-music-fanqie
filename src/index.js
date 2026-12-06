/**
 * 番茄小说听书 · mygo-music 插件
 *
 * 书 = Show，章 = episode。播放走「playinfo → bin/fanqie-audio 落盘 → file://」。
 * 签名与设备注册基于 openfanqie（MIT），见 src/vendor/openfanqie/LICENSE。
 *
 * 这里的代码由 build.mjs 打包成根目录 index.js，宿主只加载那一个文件。
 */
import { FanqieClient, SEARCH_TABS } from './vendor/openfanqie/index.js';

const PROFILE_KEY = 'fanqie.device';
const PLAYINFO_PATH = '/reading/reader/audio/playinfo/';
const SPEECH_HOST = 'https://api-sinfonlinea.fanqiesdk.com';
const SPEECH_PATH = '/api/novel/audio/speech/text/v1/';
const PAGE_SIZE = 100;

// ── 错误 ────────────────────────────────────────────────────────────────

// mygo 按 code 决定要不要提示登录 / 打开设置页，其余显示 message。
function failure(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// ── 设备与请求 ──────────────────────────────────────────────────────────

let current = null;

function newClient() {
  return new FanqieClient({
    profileStore: {
      get: () => host.storage.get(PROFILE_KEY) || '',
      set: (value) => host.storage.set(PROFILE_KEY, value),
    },
    timeoutMs: 15000,
  });
}

function client() {
  if (!current) current = newClient();
  return current;
}

// 番茄对匿名设备的限流表现为 HTTP 200 + 空 body（解析失败 code=-1）。
// 遇到时丢掉档案换一台设备重试一次，这是线上最常见的故障。
function isThrottled(err) {
  return err && (err.code === -1 || err.code === 403 || err.code === 429) &&
    /JSON|HTTP 403|HTTP 429|空/.test(String(err.message));
}

async function withClient(fn) {
  try {
    return await fn(client());
  } catch (err) {
    if (!isThrottled(err)) throw err;
    host.storage.remove(PROFILE_KEY);
    current = newClient();
    return fn(current);
  }
}

// ── 映射 ────────────────────────────────────────────────────────────────

function toShow(book) {
  return {
    id: book.bookId,
    name: book.title,
    imageUrl: book.coverUrl || book.coverUrlHd,
    description: book.abstract,
    publisher: book.author,
    episodeCount: book.contentChapterNumber || book.serialCount || 0,
  };
}

// 章的 id 需要同时带上书 id：stream/lyrics 只收到一个 id。
function episodeId(bookId, itemId) {
  return `${bookId}-${itemId}`;
}

function parseEpisodeId(id) {
  const text = String(id || '');
  const at = text.indexOf('-');
  if (at <= 0) throw failure('unavailable', '无法识别的章节 id：' + text);
  return { bookId: text.slice(0, at), itemId: text.slice(at + 1) };
}

function toEpisode(bookId, chapter, show) {
  return {
    id: episodeId(bookId, chapter.itemId),
    name: chapter.title || `第 ${chapter.index + 1} 章`,
    showId: String(bookId),
    description: '',
    duration: 0, // 播放时才由 playinfo 补齐，列表先用 0
    artists: show.publisher ? [{ name: show.publisher }] : [],
    album: { name: show.name },
  };
}

// ── 发现 ────────────────────────────────────────────────────────────────

export async function search({ query, kind, offset }) {
  if (!query || (kind && kind !== 'shows')) return { shows: [], more: false };
  const result = await withClient((c) =>
    c.search(query, { tab: SEARCH_TABS.audio, offset: offset || 0, count: 20 }),
  );
  const shows = result.books.map(toShow);
  return { shows, more: result.books.length >= 20 };
}

export async function suggest() {
  // 番茄的联想接口参数未核实，先不猜；返回空数组不会影响搜索。
  return [];
}

export async function home() {
  return browse({ page: 'home' });
}

export async function browse({ page }) {
  if (page === 'shelf') {
    return { title: '我的书架', sections: [{ empty: '书架需要先在设置里登录番茄账号（v0.1 暂未接入）' }] };
  }
  const result = await withClient((c) => c.bookmall({ tabType: 0 }));
  return {
    title: '番茄小说',
    description: '搜索书名后进入详情，选一章即可播放',
    sections: [{ title: '推荐', shows: result.books.map(toShow) }],
  };
}

export async function shows() {
  return [];
}

export async function show({ id, offset }) {
  const bookId = String(id);
  const start = Math.max(0, Number(offset) || 0);
  const result = await withClient((c) => c.catalog(bookId));
  const book = result.book || { bookId, title: '' };
  const meta = {
    id: bookId,
    name: book.title,
    imageUrl: book.coverUrl || book.coverUrlHd,
    description: book.abstract,
    publisher: book.author,
    episodeCount: result.chapters.length,
  };
  const slice = result.chapters.slice(start, start + PAGE_SIZE);
  return {
    show: meta,
    episodes: slice.map((ch) => toEpisode(bookId, ch, meta)),
    more: start + PAGE_SIZE < result.chapters.length,
  };
}

// ── 播放 ────────────────────────────────────────────────────────────────

function toneSetting() {
  const value = String(host.setting('tone') || '').trim();
  return value && value !== 'auto' ? value : '0';
}

function cachePath(bookId, itemId, tone) {
  // 用正斜杠拼，宿主在 Windows 上也认。
  return `${host.dataDir}/audio/${bookId}/${itemId}.${tone}.m4a`.replace(/\\/g, '/');
}

function fileURL(path) {
  return 'file:///' + path.replace(/^\/+/, '');
}

// playinfo 的 video_model 是 JSON 字符串；video_list 在实测里是
// { video_1: {...} }，也兼容数组形态。
function pickVariant(data) {
  const rows = Array.isArray(data) ? data : data && data.video_model_datas;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw failure('unavailable', '这本书这一章没有官方朗读');
  }
  const row = rows[0];
  const raw = row.video_model;
  if (!raw) throw failure('unavailable', '番茄没有返回音频信息');
  const model = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const list = model.video_list;
  const variant = Array.isArray(list) ? list[0] : list && (list.video_1 || Object.values(list)[0]);
  if (!variant) throw failure('unavailable', '番茄没有返回可播放的音频档位');
  return {
    url: String(variant.main_url || ''),
    backup_url: String(variant.backup_url_1 || ''),
    spade_a: String(variant.spade_a || ''),
    key_seed: String(model.key_seed || variant.key_seed || ''),
    kid: String(variant.kid || ''),
    duration: Number(model.video_duration) || 0,
    size: Number(variant.size) || 0,
  };
}

async function audioInfo(bookId, itemId, tone) {
  const data = await withClient((c) =>
    c.get(PLAYINFO_PATH, [
      ['book_id', String(bookId)],
      ['item_ids', String(itemId)],
      ['tone_id', String(tone)],
      ['req_type', '0'],
      ['is_local_book', 'false'],
    ]),
  );
  return pickVariant(data);
}

async function runDecryptor(info, out) {
  const program = host.platform === 'win32' ? 'bin/fanqie-audio.exe' : 'bin/fanqie-audio';
  const proc = host.spawn(program, ['--out', out, '--if-exists']);
  const stop = () => {
    // 进程正常退出后再 kill 在 Windows 上会报 Access denied；失败路径才需要。
    try {
      proc.kill();
    } catch {
      /* 已经结束了 */
    }
  };
  try {
    proc.write(JSON.stringify(info));
    proc.closeStdin();
    const line = await proc.readLine();
    if (!line) {
      throw failure('unavailable', proc.errorOutput() || '解密器没有输出');
    }
    let result;
    try {
      result = JSON.parse(line);
    } catch {
      throw failure('unavailable', '解密器输出无法解析：' + line.slice(0, 200));
    }
    if (!result.ok) throw failure(result.code || 'unavailable', result.message || '解密器失败');
    return result;
  } catch (err) {
    stop();
    throw err;
  }
}

export async function stream({ id }) {
  const { bookId, itemId } = parseEpisodeId(id);
  const tone = toneSetting();
  const out = cachePath(bookId, itemId, tone);
  const info = await audioInfo(bookId, itemId, tone);
  const result = await runDecryptor(info, out);
  return {
    url: fileURL(out),
    type: 'm4a',
    size: Number(result.bytes) || info.size,
  };
}

// ── 字幕 ────────────────────────────────────────────────────────────────

function lrcTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const hundredths = Math.floor((total % 1000) / 10);
  const two = (n) => String(n).padStart(2, '0');
  return `[${two(minutes)}:${two(seconds)}.${two(hundredths)}]`;
}

// speech_text 每行：`[起始,0]<起始,时长,0>文本`
function toLRC(speechText) {
  const lines = [];
  for (const row of String(speechText || '').split('\n')) {
    const m = /^\[(\d+),\d+\](?:<\d+,\d+,\d+>)?(.*)$/.exec(row.trim());
    if (!m) continue;
    const text = m[2].trim();
    if (text) lines.push({ start: Number(m[1]), text });
  }
  return lines.map((line) => lrcTime(line.start) + line.text).join('\n');
}

export async function lyrics({ id }) {
  const { itemId } = parseEpisodeId(id);
  const query = new URLSearchParams({
    item_id: String(itemId),
    genre: '4',
    tone_id: '99',
    aid: '6589',
    app_name: 'gold_browser',
  });
  const res = await fetch(`${SPEECH_HOST}${SPEECH_PATH}?${query}`);
  if (!res.ok) return { lrc: '' };
  const body = await res.json();
  return { lrc: toLRC(body && body.data && body.data.speech_text) };
}

// ── 喜欢与订阅 ──────────────────────────────────────────────────────────

export async function liked() {
  return { tracks: [], more: false };
}

export async function like() {
  throw failure('unsupported', '喜欢需要登录番茄账号，v0.1 暂未接入');
}

export async function subscribeShow() {
  throw failure('unsupported', '订阅需要登录番茄账号，v0.1 暂未接入');
}
