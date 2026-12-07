/**
 * 番茄小说听书 · mygo-music 插件
 *
 * 书 = Show，章 = episode。播放走「playinfo → bin/fanqie-audio 落盘 → file://」。
 * 签名与设备注册基于 openfanqie（MIT），见 src/vendor/openfanqie/LICENSE。
 *
 * 这里的代码由 build.mjs 打包成根目录 index.js，宿主只加载那一个文件。
 */
import { FanqieClient, SEARCH_TABS } from './vendor/openfanqie/index.js';
import {
  signedIn,
  signIn,
  signOut,
  account,
  shelfBooks,
  addToShelf,
  removeFromShelf,
  reportProgress,
} from './web.js';

export { signIn, signOut, account };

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
// 只认这一种：403/429 可能是别的拒绝，清掉设备档案反而会换掉可用设备。
function isThrottled(err) {
  return Boolean(err) && err.code === -1 && /响应不是 JSON|空响应/.test(String(err.message));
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

// 书架条目来自 multidetail，字段是 snake_case；进度是读进度接口的章序号。
function shelfShow(book) {
  const index = book.progress ? Number(book.progress.index) : NaN;
  return {
    id: String(book.book_id),
    name: book.book_name || '未知书名',
    imageUrl: book.thumb_url || book.thumb_url_hd || '',
    description:
      Number.isFinite(index) && index >= 0 ? `听到第 ${index + 1} 章` : book.abstract || '',
    publisher: book.author || '',
    episodeCount: Number(book.serial_count) || 0,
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

// 中文朗读约 4.5 字/秒；目录接口没有时长，先给列表一个估算值，
// 真正播放时以 playinfo 的 video_duration 为准。
function estimateDuration(chapter) {
  const words = Number(chapter.wordNumber) || 0;
  return words > 0 ? Math.round((words / 4.5) * 1000) : 0;
}

function toEpisode(bookId, chapter, show) {
  return {
    id: episodeId(bookId, chapter.itemId),
    name: chapter.title || `第 ${chapter.index + 1} 章`,
    showId: String(bookId),
    description: '',
    duration: estimateDuration(chapter),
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

export async function suggest({ query }) {
  if (!query) return [];
  const data = await withClient((c) =>
    c.get('/reading/bookapi/search/suggest/v1/', [['query', String(query)]]),
  );
  // 接口同时给 query_result（纯词）和 query_result_v2（带图），优先用简单的。
  const list = data && (data.query_result || (data.query_result_v2 || []).map((item) => item && item.name));
  return Array.isArray(list) ? list.filter(Boolean).slice(0, 10) : [];
}

export async function home() {
  return browse({ page: 'home' });
}

export async function browse({ page }) {
  if (page === 'shelf') {
    if (!signedIn()) {
      return {
        title: '我的书架',
        sections: [{ empty: '登录番茄账号后，这里显示番茄书架' }],
      };
    }
    try {
      const books = await shelfBooks();
      return {
        title: '我的书架',
        sections: books.length ? [{ shows: books.map(shelfShow) }] : [{ empty: '书架还是空的，先搜索一本书加进来' }],
      };
    } catch (err) {
      // 书架读失败时把原因留在页面上，不把导航整页打空。
      return { title: '我的书架', sections: [{ empty: err.message || '读取书架失败' }] };
    }
  }
  const result = await withClient((c) => c.bookmall({ tabType: 0 }));
  return {
    title: '番茄小说',
    description: '搜索书名后进入详情，选一章即可播放',
    sections: [{ title: '推荐', shows: result.books.map(toShow) }],
  };
}

export async function shows() {
  if (!signedIn()) return [];
  try {
    return (await shelfBooks()).map(shelfShow);
  } catch {
    return [];
  }
}

export async function show({ id, offset }) {
  const bookId = String(id);
  const start = Math.max(0, Number(offset) || 0);
  const result = await withClient((c) => c.catalog(bookId));
  // 播放结束要按章序号回传进度，目录先留在内存里，避免再请求一次。
  catalogues.set(bookId, Promise.resolve(result.chapters));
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
  // 用正斜杠拼，宿主在 Windows 上也认。`.lc` 区分转码版：
  // 早期落盘的 HE-AAC 文件宿主解不了，不能被 --if-exists 命中。
  return `${host.dataDir}/audio/${bookId}/${itemId}.${tone}.lc.m4a`.replace(/\\/g, '/');
}

function fileURL(path) {
  // Windows 是 C:/...，POSIX 是 /Users/...；统一拼成 file:/// 开头。
  return 'file:///' + path.replace(/^\/+/, '');
}

// playinfo 的 video_model 是 JSON 字符串。实测 video_list 是 {video_1:{...}}，
// playerapi 同类接口是数组，两种形态都接，取第一档。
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
  const proc = host.spawn(program, ['--out', out, '--if-exists', '--transcode']);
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

// 「喜欢」就是书级加书架：不导出 like/likeEpisode，播放页不显示心形；
// 书详情页的订阅按钮写入同一份书架。
export async function subscribeShow({ id, on }) {
  if (on) await addToShelf(id);
  else await removeFromShelf(id);
}

// ── 进度回传 ────────────────────────────────────────────────────────────

// 目录缓存：bookId -> Promise<章节数组>，show() 与播放结束共用。
const catalogues = new Map();

function chaptersOf(bookId) {
  if (!catalogues.has(bookId)) {
    const pending = withClient((c) => c.catalog(bookId))
      .then((result) => result.chapters)
      .catch((err) => {
        // 失败的缓存要删掉，否则这本书之后永远报同一个错。
        catalogues.delete(bookId);
        throw err;
      });
    catalogues.set(bookId, pending);
  }
  return catalogues.get(bookId);
}

// stopped 在每次播放结束时由宿主调用；番茄只收章级进度。
export async function stopped({ id, heard }) {
  if (!signedIn() || !(Number(heard) > 0)) return;
  const { bookId, itemId } = parseEpisodeId(id);
  try {
    const chapters = await chaptersOf(bookId);
    const index = chapters.findIndex((chapter) => String(chapter.itemId) === String(itemId));
    if (index < 0) return;
    await reportProgress(bookId, itemId, index);
  } catch {
    /* 回传失败不影响本地播放 */
  }
}

// ── 歌单：把番茄书架映射成一个由源维护的歌单 ───────────────────────────

const SHELF_PLAYLIST = { id: 'fanqie-shelf', name: '番茄书架', mine: true, fixed: true };

// 每本书一条曲目：有进度就接那一章，没有就从第一章开始。
// 封面放专辑上，时长用目录的字数估算（播放时仍以 playinfo 为准）。
async function shelfTrack(book) {
  const bookId = String(book.book_id);
  const chapters = await chaptersOf(bookId).catch(() => []);
  const progressItem = book.progress ? String(book.progress.item_id || '') : '';
  const index =
    progressItem && progressItem !== '0'
      ? chapters.findIndex((chapter) => String(chapter.itemId) === progressItem)
      : -1;
  const chapter = index >= 0 ? chapters[index] : chapters[0];
  if (!chapter) return null;
  return {
    id: `${bookId}-${chapter.itemId}`,
    name: book.book_name || '未知书名',
    showId: bookId,
    description: index >= 0 ? `听到第 ${index + 1} 章` : '从第一章开始',
    duration: estimateDuration(chapter),
    artists: [],
    album: { name: '番茄书架', imageUrl: book.thumb_url || '' },
  };
}

export async function playlists() {
  if (!signedIn()) return [];
  return [{ ...SHELF_PLAYLIST }];
}

export async function playlist({ id }) {
  if (id !== SHELF_PLAYLIST.id) throw failure('unavailable', '没有这个歌单');
  const books = await shelfBooks();
  const rows = [];
  // 每本书要取目录才知道章节序号和时长；限并发 4，别把书架一次打满。
  for (let i = 0; i < books.length; i += 4) {
    const batch = books.slice(i, i + 4);
    const tracks = await Promise.all(batch.map((book) => shelfTrack(book)));
    rows.push(...tracks.filter(Boolean));
  }
  return {
    ...SHELF_PLAYLIST,
    imageUrl: books.find((book) => book.thumb_url)?.thumb_url || '',
    tracks: rows,
  };
}
