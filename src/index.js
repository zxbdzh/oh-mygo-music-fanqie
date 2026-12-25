/**
 * 番茄小说听书 · mygo-music 插件
 *
 * 书 = Show，章 = episode。播放走「playinfo → bin/fanqie-audio 落盘 → file://」。
 * 签名与设备注册基于 openfanqie（MIT），见 src/vendor/openfanqie/LICENSE。
 *
 * 这里的代码由 build.mjs 打包成根目录 index.js，宿主只加载那一个文件。
 */
import { FanqieClient, SEARCH_TABS } from './vendor/openfanqie/index.js';
import { estimatedLRC, lrcTime, timePointLRC } from './lrc.js';
import { listener, linked, progressData, progressKey, updateListening } from './listening.js';
import {
  COOKIE_KEY,
  signedIn,
  signIn,
  signOut,
  account,
  shelfBooks,
  shelfBookIds,
  addToShelf,
  removeFromShelf,
  reportProgress,
  recentProgress,
  bookCommentList,
  diggBookComment,
  addBookComment,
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
// multidetail 给的是听书版的标题和封面，书架要按 App 详情里的普通书信息展示，
// 所以书名、封面和文案以 shelfBookMeta 的结果优先。
function shelfShow(book, meta) {
  const id = String(book.book_id);
  const name = (meta && meta.name) || book.book_name || '未知书名';
  const imageUrl = (meta && meta.imageUrl) || book.thumb_url || book.thumb_url_hd || '';
  // 书架也可能先于详情页被打开，顺手记下书名和封面供续播卡片使用。
  showMetas.set(id, { name, imageUrl });
  return {
    id,
    name,
    imageUrl,
    description: shelfProgressText(book) || (meta && meta.abstract) || book.abstract || '',
    publisher: book.author || '',
    episodeCount: Number(book.serial_count) || 0,
  };
}

// 书架里的书在 App 详情里才有普通书的书名和封面（multidetail 返回的是听书元数据）。
// 详情不会经常变，按书缓存，书架重复打开不再逐本请求。
const bookDetails = new Map();

async function shelfBookMeta(bookId) {
  if (!bookDetails.has(bookId)) {
    const data = await withClient((c) => c.get('/reading/bookapi/detail/v', [['book_id', String(bookId)]]));
    const info = (data && (data.book_info || data.book || data)) || {};
    bookDetails.set(bookId, {
      name: String(info.book_name || info.original_book_name || ''),
      imageUrl: String(info.thumb_url || info.expand_thumb_url || info.audio_thumb_url_hd || ''),
      abstract: String(info.book_abstract_v2 || info.abstract || ''),
    });
  }
  return bookDetails.get(bookId);
}

// 章节列表和详情页共用；目录接口的 book_info 带了评分与更新状态。
function showDescription(book) {
  const stats = [];
  if (book.score > 0) stats.push(`评分 ${book.score}`);
  if (book.readCountText) stats.push(book.readCountText);
  if (book.wordCount > 0) stats.push(`${(book.wordCount / 10000).toFixed(1)} 万字`);
  stats.push(book.isFinished ? '已完结' : '连载中');
  if (book.serialCount > 0) stats.push(`共 ${book.serialCount} 章`);
  const lines = [stats.join(' · ')];
  if (book.lastChapterTitle) lines.push(`最新：${book.lastChapterTitle}`);
  if (book.abstract) lines.push(book.abstract);
  return lines.filter(Boolean).join('\n');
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
const CHARS_PER_SEC = 4.5;

function estimateDuration(chapter) {
  const words = Number(chapter.wordNumber) || 0;
  return words > 0 ? Math.round((words / CHARS_PER_SEC) * 1000) : 0;
}

// 官方 read_progress 是章内万分比（0–9999），不是字数：云端实测有 75、871、9999（读完）等值。
// 双向同步都在这里换算，必须知道章节总时长才能换成秒。
function positionToReadProgress(position, duration) {
  const total = Number(duration) || 0;
  if (!(total > 0)) return 0;
  const rate = Math.round((Math.max(0, Number(position) || 0) / total) * 10000);
  return Math.min(9999, Math.max(0, rate));
}

function readProgressToPosition(readProgress, duration) {
  const total = Number(duration) || 0;
  if (!(total > 0)) return 0;
  return Math.max(0, Math.round(((Number(readProgress) || 0) / 10000) * total));
}

// 续播卡副标题用「上次听到 3:52」这种读法，和官方历史卡的显示习惯一致。
function clockText(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

function heardText(position) {
  return Number(position) > 0 ? `上次听到 ${clockText(position)}` : '';
}

function toEpisode(bookId, chapter, show, description) {
  return {
    id: episodeId(bookId, chapter.itemId),
    name: chapter.title || `第 ${chapter.index + 1} 章`,
    showId: String(bookId),
    description: String(description || ''),
    duration: estimateDuration(chapter),
    artists: show.publisher ? [{ name: show.publisher }] : [],
    album: { name: show.name, imageUrl: show.imageUrl },
  };
}

// ── 本地进度 ────────────────────────────────────────────────────────────

// 旧版历史在首次开启同步时由用户明确归属。
const PROGRESS_LIMIT = 20;
const showMetas = new Map(); // bookId -> { name, imageUrl }，续播卡片要显示书名和封面

function readProgress() {
  const data = progressData();
  const books = data && typeof data.books === 'object' ? data.books : {};
  const order = Array.isArray(data && data.order)
    ? data.order.map(String).filter((id) => books[id])
    : [];
  return { books, order };
}

function writeProgress(books, order) {
  const key = progressKey();
  if (key) host.storage.set(key, { books, order: order.slice(0, PROGRESS_LIMIT) });
}

// saveProgress 把一本书听到哪里写进本地；目录在手时顺便补章名，
// 自然播完则把续播点挪到下一章开头。
async function saveProgress({ bookId, itemId, position, duration, finished }) {
  const owner = progressKey();
  const progress = readProgress();
  const old = progress.books[bookId] || {};
  let chapters = null;
  let book = null;
  // 从「继续收听」直接开播时没有详情页缓存，补一次目录才能记下章名、书名和简介；
  // 已有这些信息的记录不再额外请求。
  if (catalogues.has(bookId) || !old.title || !old.intro) {
    try {
      const catalogue = await catalogueOf(bookId);
      chapters = catalogue.chapters;
      book = catalogue.book;
    } catch {
      /* 目录取不到就沿用旧记录，不影响本地记位置 */
    }
  }
  const at = chapters ? chapters.findIndex((c) => String(c.itemId) === String(itemId)) : -1;
  const current = at >= 0 ? chapters[at] : null;
  const next = at >= 0 ? chapters[at + 1] : null;
  const advance = Boolean(finished && next);
  const meta = showMetas.get(bookId) || {};
  // 宿主有时拿不到音频总长；目录有字数就按朗读速度估一个，列表不再全是 0:00。
  const estimated = advance ? estimateDuration(next) : current ? estimateDuration(current) : 0;
  const durationMs = advance
    ? estimated || Math.round(Number(duration) || 0)
    : Math.max(estimated, Math.round(Number(duration) || 0), Math.round(Number(old.duration) || 0));
  const entry = {
    itemId: advance ? String(next.itemId) : String(itemId),
    index: advance ? at + 1 : at >= 0 ? at : Number(old.index),
    title: advance ? next.title : current ? current.title : old.title || '',
    bookName: old.bookName || meta.name || (book && book.title) || '',
    cover: old.cover || meta.imageUrl || (book && (book.coverUrl || book.coverUrlHd)) || '',
    // 简介随书缓存：历史页和续播卡片没有详情页，靠这条撑起播放页「简介」。
    intro: old.intro || (book ? showDescription(book) : ''),
    position: advance ? 0 : Math.max(0, Math.round(Number(position) || 0)),
    duration: durationMs,
    at: Date.now(),
  };
  progress.books[bookId] = entry;
  if (linked() || owner !== progressKey()) return entry;
  writeProgress(progress.books, [bookId, ...progress.order.filter((id) => id !== bookId)]);
  return entry;
}

// 目录里的 id 列表可能是 JSON（related_audio_bookids），也可能带空格或引号。
// 不能用 JSON.parse：书号超过 JS 安全整数，解析数字会丢末几位，变成不存在的书。
function idListOf(value) {
  return String(value || '').match(/\d{4,}/g) || [];
}

// ── 进度条目 ────────────────────────────────────────────────────────────

// 官方全量进度映射成可播放条目：数据源不止书架，书名、章节标题和时长从目录补。
// 我的听书/历史记录页需要把失败显示出来，所以这里不吞错误，首页的 remoteContinue 再兜底。
async function progressTracks() {
  const rows = await recentProgress();
  return Promise.all(
    rows.map(async (progress) => {
      const bookId = String(progress.book_id);
      let book = null;
      let chapter = null;
      const itemId = String(progress.item_id);
      try {
        const catalogue = await catalogueOf(bookId);
        book = catalogue.book;
        chapter = catalogue.chapters.find((item) => String(item.itemId) === itemId) || null;
      } catch {
        /* 目录取不到就留空，不影响续播 */
      }
      // 官方进度不带音频总长，用目录字数补一个估算值，列表不再显示 0:00。
      const duration = chapter ? estimateDuration(chapter) : 0;
      const startAt = readProgressToPosition(progress.read_progress, duration);
      return {
        id: episodeId(bookId, itemId),
        name: (chapter && chapter.title) || (book && book.title) || '继续收听',
        showId: bookId,
        // 播放页「简介」直接读条目描述：续播点之外也要带上书的简介。
        description: [heardText(startAt), book ? showDescription(book) : ''].filter(Boolean).join('\n'),
        duration,
        artists: book && book.author ? [{ name: book.author }] : [],
        album: {
          name: (book && book.title) || '',
          imageUrl: (book && book.coverUrl) || '',
        },
        // 官方位置是章内万分比，按估算的章长换回秒。
        startAt,
        at: Number(progress.read_timestamp) * 1000 || 0,
      };
    }),
  );
}

// 书架条目是普通书书号，听书版书号在普通书目录的 related_audio_bookids 里。
// 我的听书按听书版书号列一行，点开就是真人录音的 001 集；没有听书版的书跳过。
async function listenShow(book) {
  const plainId = String(book.book_id);
  const plain = await catalogueOf(plainId);
  const audioId = idListOf(plain.book && plain.book.raw && plain.book.raw.related_audio_bookids)[0];
  if (!audioId) return null;
  // 听书版目录拿标题、封面和集数；取不到标题时退回普通书的名字。
  const audio = await catalogueOf(audioId).catch(() => null);
  const audioBook = (audio && audio.book) || null;
  return {
    id: audioId,
    name: (audioBook && audioBook.title) || book.book_name || '未知书名',
    imageUrl: (audioBook && (audioBook.coverUrl || audioBook.coverUrlHd)) || book.audio_thumb_uri || book.thumb_url || '',
    // 进度按听书版书号记，读到哪显示哪；没有进度时退回简介。
    description: shelfProgressText({ ...book, book_id: audioId }) || book.abstract || '',
    publisher: book.author || (audioBook && audioBook.author) || '',
    episodeCount: audio ? audio.chapters.length : 0,
  };
}

// 本地和官方各记一份进度，同一本书只留一条；首页、我的听书和历史记录共用。
// 官方阅读进度只补同一章的位置，避免把阅读记录当成听书章节切换。
function mergeTracks(local, remote) {
  const byBook = new Map();
  for (const track of remote) byBook.set(String(track.showId), track);
  for (const track of local) {
    const book = String(track.showId);
    const old = byBook.get(book);
    // 同一章按时间取更新的那条；章节不同（别处读到的另一章）一律以本地收听为准。
    if (old && String(old.id) === String(track.id) && Number(old.at) > Number(track.at)) continue;
    byBook.set(book, track);
  }
  return [...byBook.values()].sort((a, b) => Number(b.at) - Number(a.at));
}

// WebDAV 只存编号。标题按需查，目录不可用时保留可播放的编号和时间。
async function syncedTracks() {
  const user = listener();
  updateListening({ op: 'status' });
  const tracks = continueTracks();
  // 目录按小批量补齐，避免新设备顺序等待整页请求。
  for (let i = 0; i < tracks.length; i += 4) {
    await Promise.all(tracks.slice(i, i + 4).map(async (track) => {
      const { bookId, itemId } = parseEpisodeId(track.id);
      track.resume = true;
      if (!track.album.name || track.name === '继续收听') {
        const cat = readyCatalogues.get(bookId) || await catalogueOf(bookId).catch(() => null);
        const chapter = cat?.chapters.find((ch) => String(ch.itemId) === itemId);
        track.album = { name: cat?.book?.title || bookId, imageUrl: cat?.book?.coverUrl || '' };
        track.name = chapter?.title || itemId;
      }
    }));
    if (user !== listener()) return [];
  }
  return tracks;
}

// 独立导出也是能力声明。使用整本目录，不把详情页的第 100 章当成书尾。
export async function audiobook({ user, id, finished }) {
  if (!user || user !== listener()) throw new Error('听书账号已变更');
  const { bookId, itemId } = parseEpisodeId(id);
  if (!/^\d{1,24}-\d{1,24}$/.test(id)) throw new Error('无效的续听点');
  const cat = await withClient((c) => c.catalog(bookId));
  if (user !== listener()) throw new Error('听书账号已变更');
  if (cat.book?.bookId && String(cat.book.bookId) !== bookId) throw new Error('目录版本不符');
  const { chapters, book = {} } = cat;
  const index = chapters.findIndex((ch) => String(ch.itemId) === itemId);
  if (index < 0) return { user, missing: true };
  catalogues.set(bookId, Promise.resolve(cat));
  readyCatalogues.set(bookId, cat);
  const show = { name: book.title || bookId, imageUrl: book.coverUrl || book.coverUrlHd, publisher: book.author };
  const queue = chapters.map((ch) => toEpisode(bookId, ch, show));
  // 简介传一次，长篇小说不在脚本与宿主之间重复数千次。
  queue[0].description = showDescription(book);
  const end = Boolean(finished && !chapters[index + 1]);
  return { user, queue, index: finished && !end ? index + 1 : index, end, complete: Boolean(book.isFinished) };
}
// 这里不等待网络，避免保存暂停位置或从系统媒体键恢复时被目录请求挡住。
export function listening(req) {
  if (req.op !== 'checkpoint' && req.op !== 'resume') return updateListening(req);
  const status = updateListening({ op: 'status' });
  if (!req.user || status.user !== req.user || status.binding !== req.binding)
    throw new Error('听书账号或目录已变更');
  const { bookId, itemId } = parseEpisodeId(req.id);
  const old = readProgress().books[bookId] || {};
  const cat = readyCatalogues.get(bookId);
  const chapters = cat?.chapters || [];
  const audio = playingAudio.get(req.id);
  if (req.op === 'resume') {
    if (!old.itemId) return status;
    const at = chapters.findIndex((ch) => String(ch.itemId) === old.itemId);
    if (cat && at < 0) return { ...status, missing: true };
    const show = { name: cat?.book?.title || old.bookName || bookId, imageUrl: cat?.book?.coverUrl || old.cover,
      publisher: cat?.book?.author || '' };
    const list = at < 0 ? [{ itemId: old.itemId, title: old.title || old.itemId }] : chapters.slice(at, at + PAGE_SIZE);
    status.queue = list.map((ch) => toEpisode(bookId, ch, show, old.intro));
    status.queue[0].startAt = old.position;
    status.queue[0].duration = old.measured || status.queue[0].duration;
    status.tone = old.tone || '0';
    return status;
  }
  const index = chapters.findIndex((ch) => String(ch.itemId) === itemId);
  const next = req.reason === 'finish' && index >= 0 && chapters[index + 1];
  const chapter = next || chapters[index];
  const duration = next ? 0 : req.duration || audio?.duration || (old.itemId === itemId && old.measured) || 0;
  const tone = audio?.tone || toneSetting(bookId);
  const finished = req.reason === 'finish' && !next;
  let position = next ? 0 : Math.max(0, finished && duration || req.position || 0);
  const fallback = req.reason === 'start' && !next && audio && tone !== toneSetting(bookId);
  if (fallback && old.itemId === itemId && old.measured && duration && position > 0)
    position = Math.round(position / old.measured * duration);
  const entry = {
    itemId: next ? String(next.itemId) : itemId, index: next ? index + 1 : index,
    title: chapter?.title || req.name || itemId, bookName: cat?.book?.title || req.album || old.bookName || bookId,
    cover: cat?.book?.coverUrl || old.cover || '', intro: cat?.book ? showDescription(cat.book) : old.intro || '',
    position, duration, measured: duration, finished, tone, at: Date.now(),
  };
  const answer = updateListening({ ...req, op: 'save', book: bookId, entry });
  if (req.report && !status.binding) void reportBookProgress(bookId, itemId, req.position, req.duration || audio?.duration, req.user);
  if (fallback) {
    answer.fallback = true;
    answer.position = position;
  }
  return answer;
}
function continueTracks() {
  const { books, order } = readProgress();
  return order
    .map((bookId) => {
      const entry = books[bookId];
      if (!entry || !entry.itemId) return null;
      // 早期直接开播留下的空记录只有 id，没有章名和书名，显示出来只是一排「继续收听」。
      if (!entry.title && !entry.bookName && !linked()) return null;
      return {
        id: episodeId(bookId, entry.itemId),
        name: entry.title || '继续收听',
        showId: String(bookId),
        duration: Number(entry.duration) || 0,
        artists: entry.bookName ? [{ name: entry.bookName }] : [],
        album: { name: entry.bookName || '', imageUrl: entry.cover || '' },
        startAt: Number(entry.position) || 0,
        // 本地记录里存了书的简介就带出来，播放页「简介」不再是空的。
        description: [heardText(entry.position), entry.intro || ''].filter(Boolean).join('\n'),
        at: Number(entry.at) || 0,
      };
    })
    .filter(Boolean)
    .slice(0, 20);
}

// 书架文案：本地进度更新时优先用它，能显示比番茄更细的秒数。
function shelfProgressText(book) {
  const local = readProgress().books[String(book.book_id)];
  if (linked()) return local ? '听到 ' + (local.title || local.itemId) + ' · ' + clockText(local.position) : '';
  const serverAt = Number(book.progress && book.progress.read_timestamp) * 1000 || 0;
  const chapter = book.item_show_title || book.title || '';
  if (local && Number(local.index) >= 0 && Number(local.at) >= serverAt) {
    const seconds = Math.floor((Number(local.position) || 0) / 1000);
    const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    const label = local.title || chapter || `第 ${Number(local.index) + 1} 章`;
    return `听到 ${label}${seconds > 0 ? ` · ${clock}` : ''}`;
  }
  // 远端只有章级信息，直接显示上次读到的章节标题；index 不是章序。
  if (chapter) return `听到 ${chapter}`;
  const index = book.progress ? Number(book.progress.index) : NaN;
  return Number.isFinite(index) && index > 0 ? `听到第 ${index + 1} 章` : '';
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

// 书城的听书相关 tab；短剧/漫画/视频不进这个插件。
const DISCOVER_TABS = [
  { type: 5, title: '听书' },
  { type: 11, title: '经典' },
  { type: 12, title: '知识' },
  { type: 2, title: '推荐' },
];

// 每个 tab 一个区块；首页只露一行，剩余的在对应类目页看全。
async function discoverSection(tab, { oneRow = false, filters = [] } = {}) {
  const result = await withClient((c) => c.bookmall({ tabType: tab.type }));
  return {
    title: tab.title,
    shows: result.books.map(toShow),
    oneRow,
    morePage: oneRow ? `discover:${tab.type}` : '',
    filters,
  };
}

// 榜单是网页公开接口，字段用 camelCase；登录与否都能取到默认总榜。
// 它只挂在 fanqienovel.com 上，不在客户端的 API 域名里，所以直接 fetch。
async function rankSection({ oneRow = false } = {}) {
  const res = await fetch('https://fanqienovel.com/api/rank/list', {
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://fanqienovel.com/rank' },
  });
  if (!res.ok) throw failure('unavailable', `榜单接口 HTTP ${res.status}`);
  const body = await res.json();
  const list = Array.isArray(body && body.data && body.data.list) ? body.data.list : [];
  return {
    title: '榜单',
    shows: list
      .map((book) => ({
        id: String(book.bookId || ''),
        name: book.bookName || '',
        imageUrl: book.thumbUri || '',
        description: book.abstract || '',
        publisher: book.author || '',
      }))
      .filter((show) => show.id && show.name),
    oneRow,
    morePage: oneRow ? 'rank' : '',
  };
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
      // 详情接口一次只能查一本，分块并发拉取；单本失败就回退 multidetail 的字段。
      const metas = [];
      for (let i = 0; i < books.length; i += 6) {
        metas.push(
          ...(await Promise.all(
            books.slice(i, i + 6).map((book) => shelfBookMeta(String(book.book_id)).catch(() => null)),
          )),
        );
      }
      return {
        title: '我的书架',
        sections: books.length
          ? [{ shows: books.map((book, index) => shelfShow(book, metas[index])) }]
          : [{ empty: '书架还是空的，先搜索一本书加进来' }],
      };
    } catch (err) {
      // 书架读失败时把原因留在页面上，不把导航整页打空。
      return { title: '我的书架', sections: [{ empty: err.message || '读取书架失败' }] };
    }
  }
  if (page === 'rank') {
    try {
      const section = await rankSection();
      return {
        title: '榜单',
        sections: section.shows.length ? [section] : [{ empty: '榜单暂时没有内容' }],
      };
    } catch (err) {
      return { title: '榜单', sections: [{ empty: err.message || '读取榜单失败' }] };
    }
  }
  // 只保留单类目页：它从首页各栏的「更多」进来，和首页的聚合列表不同。
  if (page.startsWith('discover:')) {
    const only = Number(page.split(':')[1]);
    const tab = DISCOVER_TABS.find((item) => item.type === only);
    if (tab) {
      const filters = DISCOVER_TABS.map((item) => ({
        title: item.title,
        page: `discover:${item.type}`,
        active: item.type === only,
      }));
      const section = await discoverSection(tab, { filters }).catch(() => null);
      return {
        title: tab.title,
        sections: section && section.shows.length ? [section] : [{ empty: '暂时没有拿到书单，稍后再试' }],
      };
    }
  }
  // 历史记录：官方全量进度为主，本地更新的秒级记录补位，不区分普通书和听书。
  if (page === 'history') {
    let tracks = continueTracks();
    if (linked()) tracks = await syncedTracks();
    else if (signedIn()) {
      try {
        tracks = mergeTracks(tracks, await progressTracks());
      } catch (err) {
        // 远端失败时历史记录还能看本地记录，全都拿不到才把原因留在页面上。
        if (tracks.length === 0) {
          return { title: '历史记录', sections: [{ empty: err.message || '读取历史记录失败' }] };
        }
      }
    }
    return {
      title: '历史记录',
      sections: tracks.length
        ? [{ tracks }]
        : [{ empty: signedIn() ? '还没有收听记录' : '登录番茄后，这里显示全部收听进度' }],
    };
  }
  // 我的听书：列书架里的听书版书目，一本一行，点开直接进录音版。
  // 书架条目本身是普通书书号，听书版书号在普通书目录的 related_audio_bookids 里。
  if (page === 'listen') {
    if (!signedIn()) {
      return { title: '我的听书', sections: [{ empty: '登录番茄后，这里显示书架里的听书版' }] };
    }
    try {
      const books = await shelfBooks();
      // 每本要多查一次目录，分块并发，单本失败就跳过，不影响整页。
      const shows = [];
      for (let i = 0; i < books.length; i += 6) {
        const batch = await Promise.all(books.slice(i, i + 6).map((book) => listenShow(book).catch(() => null)));
        shows.push(...batch.filter(Boolean));
      }
      return {
        title: '我的听书',
        sections: shows.length ? [{ shows }] : [{ empty: '书架里还没有听书版，先去书城添加' }],
      };
    } catch (err) {
      return { title: '我的听书', sections: [{ empty: err.message || '读取我的听书失败' }] };
    }
  }
  const sections = [];
  if (linked()) {
    const tracks = await syncedTracks();
    if (tracks.length) sections.push({ title: '继续收听', tracks, oneRow: true });
  }
  const tabs = (await Promise.all(
    DISCOVER_TABS.map((tab) => discoverSection(tab, { oneRow: true }).catch(() => null)),
  )).filter((section) => section && section.shows.length > 0);
  if (!tabs.length && !sections.length) throw failure('unavailable', '书城暂时没有返回内容');
  // 榜单失败不影响首页主体，静默跳过。
  const rank = await rankSection({ oneRow: true }).catch(() => null);
  if (rank && rank.shows.length > 0) tabs.push(rank);
  sections.push(...tabs);
  return {
    title: '番茄小说',
    description: '搜索书名后进入详情，选一章即可播放',
    sections,
  };
}

// 番茄没有「猜你喜欢」的公开接口。这里用同作者作品 + 书城推荐拼一条相关书单，
// 只做详情页的补充，失败就留空，绝不影响目录本身。
async function relatedShows(book, bookId) {
  const author = !book.author
    ? Promise.resolve(null)
    : withClient((c) => c.search(String(book.author), {
        tab: SEARCH_TABS.audio,
        offset: 0,
        count: 10,
      })).catch(() => null);
  const mall = withClient((c) => c.bookmall({ tabType: 2 })).catch(() => null);
  const [byAuthor, recommended] = await Promise.all([author, mall]);
  const seen = new Set([String(bookId)]);
  const out = [];
  const add = (list) => {
    for (const raw of list || []) {
      const show = toShow(raw);
      if (!show.id || seen.has(show.id)) continue;
      seen.add(show.id);
      out.push(show);
    }
  };
  // 同作者排在前面，再拿推荐补足。
  add(byAuthor && byAuthor.books);
  add(recommended && recommended.books);
  return out.slice(0, 12);
}

// 详情页的续播点：以本地秒级记录为准；官方进度只有在同一章、且更新时才采用。
// 官方进度常是手机上读书读到的另一章，直接采用会让「上次听到」跳到没在听的章节。
function lastHeardOf(bookId, chapters, rows) {
  const local = readProgress().books[String(bookId)] || null;
  const row = (rows || []).find((item) => String(item.book_id) === String(bookId)) || null;
  const localAt = Number(local && local.at) || 0;
  const serverAt = Number(row && row.read_timestamp) * 1000 || 0;
  const rowChapter = row ? chapters.find((item) => String(item.itemId) === String(row.item_id)) : null;
  // 同一章的官方进度更靠后时，用它把位置往前补。
  if (local && local.itemId && rowChapter && String(row.item_id) === String(local.itemId) && serverAt > localAt) {
    return {
      itemId: String(row.item_id),
      position: readProgressToPosition(row.read_progress, estimateDuration(rowChapter)),
      at: serverAt,
    };
  }
  if (local && local.itemId) {
    return { itemId: String(local.itemId), position: Math.max(0, Number(local.position) || 0), at: localAt };
  }
  if (!rowChapter) return null;
  // 官方只有章内万分比，按估算的章长换回秒。
  return {
    itemId: String(row.item_id),
    position: readProgressToPosition(row.read_progress, estimateDuration(rowChapter)),
    at: serverAt,
  };
}

export async function show({ id, offset }) {
  const bookId = String(id);
  const start = Math.max(0, Number(offset) || 0);
  // 目录和「是否已在书架」并行取；未登录时后者直接跳过。
  // 目录、书架状态和进度并行取；进度用来在节目列表里标出上次听到的章。
  const [result, onShelf, progressRows] = await Promise.all([
    withClient((c) => c.catalog(bookId)),
    signedIn() ? shelfBookIds().catch(() => new Set()) : new Set(),
    signedIn() && !linked() ? recentProgress().catch(() => []) : [],
  ]);
  // 播放结束要按章序号回传进度，目录先留在内存里，避免再请求一次。
  catalogues.set(bookId, Promise.resolve(result));
  readyCatalogues.set(bookId, result);
  const book = result.book || { bookId, title: '' };
  // 普通书（纯文本 + 官方 TTS）和听书版各有自己的章节和音源，详情页只列当前这本，
  // 不再换成同名听书版：普通书的 TTS 走 playinfo 的 req_type=0 直接能播。
  const heard = lastHeardOf(bookId, result.chapters, progressRows);
  const resumeChapter = heard
    ? result.chapters.find((item) => String(item.itemId) === heard.itemId) || null
    : null;
  const resumeAt = heard ? heard.position : 0;
  // 上次听到的位置放在简介第一行，进详情页就能看到；章节行里还会标一次。
  const heardLine = resumeChapter
    ? [`上次听到 ${resumeChapter.title || '这一章'}`, resumeAt > 0 ? clockText(resumeAt) : '']
        .filter(Boolean)
        .join(' · ')
    : '';
  // 播放页的「简介」读的是章节描述，这里带上书的简介，别让每章都显示为空。
  const intro = showDescription(book);
  const meta = {
    id: bookId,
    name: book.title,
    imageUrl: book.coverUrl || book.coverUrlHd,
    description: [heardLine, intro].filter(Boolean).join('\n'),
    publisher: book.author,
    episodeCount: result.chapters.length,
    subscribed: onShelf.has(bookId),
  };
  showMetas.set(bookId, { name: meta.name, imageUrl: meta.imageUrl });
  const slice = result.chapters.slice(start, start + PAGE_SIZE);
  // 标在真实的章节条目上：带 StartAt，宿主点它就从上次的秒数接着放。
  const episodes = slice.map((ch) => toEpisode(bookId, ch, meta, intro));
  if (resumeChapter) {
    for (const episode of episodes) {
      if (episode.id !== episodeId(bookId, resumeChapter.itemId)) continue;
      // 章节名保持原样：宿主书详情的大按钮直接拿它当续播文案。
      // 位置为 0 也要标出来，切到新章后按钮才继续显示这一章。
      episode.startAt = resumeAt;
      episode.resume = true;
    }
  }
  // 相关推荐只在首屏取一次，翻目录不再重复请求。
  const related = start === 0 ? await relatedShows(book, bookId) : [];
  return {
    show: meta,
    episodes,
    related,
    more: start + PAGE_SIZE < result.chapters.length,
  };
}

// ── 书评 ────────────────────────────────────────────────────────────────

// 评论映射：书详情的热评和播放页的评论抽屉共用。
function toComment(cm) {
  return {
    id: String(cm.comment_id || ''),
    author: (cm.user_info && cm.user_info.user_name) || '读者',
    avatarUrl: (cm.user_info && cm.user_info.user_avatar) || '',
    // 书评正文在 text；content 在部分响应里为空，不能直接用。
    text: String(cm.text || '').trim(),
    time: (Number(cm.create_timestamp) || 0) * 1000,
    likes: Number(cm.digg_count) || 0,
    // user_digg 是布尔；匿名读时恒为 false。
    liked: Boolean(cm.user_digg),
  };
}

async function bookCommentPage(bookId, offset) {
  const data = await bookCommentList(bookId, offset);
  const list = Array.isArray(data && data.comment) ? data.comment : [];
  const comments = list.map(toComment).filter((cm) => cm.id && cm.text);
  return {
    comments,
    total: Number(data && data.comment_cnt) || comments.length,
    more: Boolean(data && data.has_more),
  };
}

// 详情页的「评论」按钮走这里；只接书评（kind=show），章评不单独做。
export async function commentsOf({ kind, id, offset }) {
  if (kind !== 'show') return { comments: [], more: false };
  return bookCommentPage(String(id), offset);
}

// 播放页评论抽屉：番茄的评论按书聚合，章节 id 取前面的书号。
export async function comments({ trackId, offset }) {
  return bookCommentPage(likedBookId(trackId), offset);
}

export async function likeComment({ trackId, commentId, on }) {
  if (!signedIn()) throw failure('signIn', '登录番茄后才能给评论点赞');
  await diggBookComment(likedBookId(trackId), commentId, on);
}

// 发评后先把这条评论显示出来；接口只回 comment_id，作者按当前账号补。
export async function postComment({ trackId, text }) {
  if (!signedIn()) throw failure('signIn', '登录番茄后才能发表评论');
  const content = String(text || '').trim();
  if (!content) throw failure('invalid', '评论不能为空');
  const bookId = likedBookId(trackId);
  const data = await addBookComment(bookId, content);
  return {
    id: String((data && (data.comment_id || data.id)) || `local-${Date.now()}`),
    author: '我',
    avatarUrl: '',
    text: content,
    time: Date.now(),
    likes: 0,
    liked: false,
  };
}

// ── 播放 ────────────────────────────────────────────────────────────────

// 音色优先用这本书自己的选择（宿主播放页抽屉写入 tone:<bookId>），再退回
// 全局默认。书级值存 "auto" 表示明确跟随默认，避免被全局值盖掉。
function toneSetting(bookId) {
  const perBook = String(host.setting(bookId ? `tone:${bookId}` : '') || '').trim();
  if (perBook === 'auto') return '0';
  if (perBook) return perBook;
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
// playerapi 同类接口是数组，两种形态都接。番茄通常只给一档，多档时按宿主
// 的音质偏好选：standard 取最低，high/lossless 取最高。
function pickVariant(data, quality) {
  const rows = Array.isArray(data) ? data : data && data.video_model_datas;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw failure('unavailable', '这本书这一章没有官方朗读');
  }
  const row = rows[0];
  const raw = row.video_model;
  if (!raw) throw failure('unavailable', '番茄没有返回音频信息');
  const model = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const list = model.video_list;
  const variants = (Array.isArray(list) ? list : list ? Object.values(list) : [])
    .filter(Boolean)
    .sort((a, b) => (Number(b.real_bitrate || b.bitrate) || 0) - (Number(a.real_bitrate || a.bitrate) || 0));
  const variant = quality === 'standard' ? variants[variants.length - 1] : variants[0];
  if (!variant) throw failure('unavailable', '番茄没有返回可播放的音频档位');
  return {
    url: String(variant.main_url || ''),
    backup_url: String(variant.backup_url_1 || ''),
    spade_a: String(variant.spade_a || ''),
    key_seed: String(model.key_seed || variant.key_seed || ''),
    kid: String(variant.kid || ''),
    // 字幕时间点是按音色分开的，用 video_id 认出当前播放的这一档。
    vid: String(model.video_id || ''),
    duration: Number(model.video_duration) || 0,
    size: Number(variant.size) || 0,
  };
}

async function audioInfo(bookId, itemId, tone, quality) {
  const data = await withClient((c) =>
    c.get(PLAYINFO_PATH, [
      ['book_id', String(bookId)],
      ['item_ids', String(itemId)],
      ['tone_id', String(tone)],
      ['req_type', '0'],
      ['is_local_book', 'false'],
    ]),
  );
  return pickVariant(data, quality);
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

// 同一章可能被并发取流（预取和播放各来一次）。两个解压器写同一个缓存文件时，
// 后到的 --if-exists 会把写到一半的文件当成完成，宿主解码就会缺 moov 而失败。
const decrypting = new Map();

function decryptOnce(info, out) {
  let run = decrypting.get(out);
  if (!run) {
    run = runDecryptor(info, out).finally(() => decrypting.delete(out));
    decrypting.set(out, run);
  }
  return run;
}

export async function stream({ id, quality }) {
  const { bookId, itemId } = parseEpisodeId(id);
  let tone = toneSetting(bookId);
  // 音质进缓存键：宿主切换音质后不能复用上一档的落盘文件。
  const q = quality === 'standard' || quality === 'lossless' ? quality : 'high';
  let info;
  try {
    info = await audioInfo(bookId, itemId, tone, q);
  } catch (err) {
    // 某些书没有用户选的音色（101019），退回默认音色，不要整章报错。
    if (tone === '0' || !err || String(err.code) !== '101019') throw err;
    tone = '0';
    info = await audioInfo(bookId, itemId, tone, q);
    const saved = linked() && readProgress().books[bookId];
    if (saved && saved.itemId === itemId && saved.position > 0 && !(saved.measured && info.duration))
      throw failure('unavailable', '上次音色不可用，无法定位，已保留原进度');
  }
  // 音色进缓存键，切换音色才会落成新文件。
  const out = cachePath(bookId, itemId, `${tone}.${q}`);
  const result = await decryptOnce(info, out);
  playingAudio.set(id, { tone, duration: Math.round(info.duration * 1000) });
  return {
    url: fileURL(out),
    type: 'm4a',
    size: Number(result.bytes) || info.size,
  };
}

// ── 字幕 ────────────────────────────────────────────────────────────────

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
  const { bookId, itemId } = parseEpisodeId(id);
  const query = new URLSearchParams({
    item_id: String(itemId),
    genre: '4',
    tone_id: '99',
    aid: '6589',
    app_name: 'gold_browser',
  });
  const res = await fetch(`${SPEECH_HOST}${SPEECH_PATH}?${query}`);
  const body = res.ok ? await res.json() : null;
  const lrc = toLRC(body && body.data && body.data.speech_text);
  if (lrc) return { lrc };
  // 文字版官方不下发 speech_text，但 timepoint 接口有「音频毫秒 → 正文段落」的对齐，
  // 按它切出来的歌词和朗读是对得上的；再取不到才退回按字数估算。
  try {
    const chapter = await withClient((c) => c.chapter(bookId, itemId));
    let info = null;
    const wantedTone = toneSetting(bookId);
    try {
      info = await audioInfo(bookId, itemId, wantedTone, 'high');
    } catch {
      /* 没有 playinfo 时用目录里的音色列表逐个试 */
    }
    const points = await ttsTimePoints(bookId, itemId, info && info.vid, wantedTone);
    const timed = timePointLRC(points, chapter.paragraphs);
    if (timed) return { lrc: timed };
    // playinfo 的 video_duration 是秒（可能带小数），歌词时间轴要毫秒。
    return { lrc: estimatedLRC(chapter.paragraphs, Number(info && info.duration) * 1000) };
  } catch {
    return { lrc: '' };
  }
}

// timepoint 每个音色一份，用 playinfo 的 video_id 认出当前播放的是哪一档；
// 拿错音色时间轴，语音和文字还是会错位。结果按 vid 记下来，少试几次。
const TTS_TONE_KEY = '{{SECRET_rl5n3x8q}}';

async function ttsTimePoints(bookId, itemId, playVid, wantedTone) {
  const book = await catalogueOf(bookId).then((it) => it.book).catch(() => null);
  const stored = host.storage.get(TTS_TONE_KEY);
  const cache = stored && typeof stored === 'object' ? stored : {};
  // 同一本书同一档设置记住解析结果，下一章不用再把音色逐个试一遍。
  const bookKey = `${bookId}@${wantedTone || ''}`;
  const tones = [
    ...new Set([
      ...(cache[bookKey] ? [String(cache[bookKey])] : []),
      ...(playVid && cache[playVid] ? [String(cache[playVid])] : []),
      ...idListOf(book && book.raw && book.raw.tones),
      '1', '2', '4', '5', '6', '74', '91', '93',
    ]),
  ];
  let fallback = null;
  for (const tone of tones.slice(0, 6)) {
    let data;
    try {
      data = await withClient((c) =>
        c.get('/reading/reader/audio/timepoint/', [
          ['book_id', String(bookId)],
          ['item_id', String(itemId)],
          ['tone_id', String(tone)],
          ['req_type', '1'],
        ]),
      );
    } catch {
      continue; // 这档音色没有时间轴，或这本书是真人讲书
    }
    const points = Array.isArray(data && data.time_points) ? data.time_points : [];
    if (points.length === 0) continue;
    // 不知道播放用哪档时先拿第一个能用的，后面仍按 vid 精确匹配。
    if (!playVid) return points;
    if (String(data.vid || '') === String(playVid)) {
      const keys = Object.keys(cache);
      if (keys.length >= 50) delete cache[keys[0]];
      cache[bookKey] = String(tone);
      cache[playVid] = String(tone);
      host.storage.set(TTS_TONE_KEY, cache);
      return points;
    }
    fallback = fallback || points;
  }
  return fallback || [];
}

// ── 喜欢与订阅 ──────────────────────────────────────────────────────────

// 番茄的「喜欢」就是书级加书架，没有章级喜欢。书架里存的是普通书书号，
// 听书版是另一个书号，所以这里同时记住听书版书号，听书章节上的红心才会亮。
// 书架每次变化都丢掉索引，下次按最新书架重建。

let likedCache = null; // { cookie, index: Promise<{ids, plainOfAudio}> }

// 章节 id 是「书号-章号」；不是这种格式时整串就是书号。
function likedBookId(id) {
  const text = String(id || '');
  const at = text.indexOf('-');
  return at > 0 ? text.slice(0, at) : text;
}

// 书架索引：书号集合 + 听书版书号到普通书书号的映射。
// 普通书目录里才有 related_audio_bookids，所以每本书要读一次目录；目录本身有缓存。
function likedIndex() {
  const cookie = String(host.storage.get(COOKIE_KEY) || '');
  if (likedCache && likedCache.cookie === cookie) return likedCache.index;
  const index = (async () => {
    const books = await shelfBooks();
    const ids = new Set(books.map((book) => String(book.book_id)));
    const plainOfAudio = new Map();
    for (let i = 0; i < books.length; i += 6) {
      await Promise.all(
        books.slice(i, i + 6).map(async (book) => {
          const id = String(book.book_id);
          const result = await catalogueOf(id).catch(() => null);
          const raw = result && result.book && result.book.raw;
          for (const audioId of idListOf(raw && raw.related_audio_bookids)) {
            plainOfAudio.set(String(audioId), id);
          }
        }),
      );
    }
    return { ids, plainOfAudio };
  })();
  likedCache = { cookie, index };
  // 读取失败不要留下一个永远拒绝的缓存。
  index.catch(() => {
    if (likedCache && likedCache.index === index) likedCache = null;
  });
  return index;
}

function forgetLiked() {
  likedCache = null;
}

// 只有书架里的书（任意版本）算喜欢；未登录或书架读不到时都按未喜欢回答。
export async function isLiked({ ids }) {
  const list = Array.isArray(ids) ? ids.map(String) : [];
  const out = {};
  if (!signedIn() || list.length === 0) return out;
  let index;
  try {
    index = await likedIndex();
  } catch {
    return out;
  }
  for (const id of list) {
    const bookId = likedBookId(id);
    out[id] = index.ids.has(bookId) || index.plainOfAudio.has(bookId);
  }
  return out;
}

// 宿主对带 showId 的章节调 likeEpisode，对普通曲目调 like；番茄只有书级喜欢，
// 两个入口写同一份书架。听书版书号换回书架里的普通书再写/删。
async function setLike(id, on) {
  if (!signedIn()) throw failure('signIn', '登录番茄后才能喜欢');
  const bookId = likedBookId(id);
  let index = null;
  try {
    index = await likedIndex();
  } catch {
    /* 书架读不到时按传入的书号写，仍然尊重用户这次操作 */
  }
  const target = (index && index.plainOfAudio.get(bookId)) || bookId;
  try {
    if (on) await addToShelf(target);
    else await removeFromShelf(target);
  } finally {
    forgetLiked();
  }
}

export async function like({ id, on }) {
  await setLike(id, on);
}

export async function likeEpisode({ id, on }) {
  await setLike(id, on);
}

// 「我喜欢的音乐」：书架一本一行，优先取听书版，章节从上次听到的那集开始，
// 没有记录就取第一集；分页跟着书架顺序走。
async function likedTrack(book) {
  const entryId = String(book.book_id);
  const own = await catalogueOf(entryId).catch(() => null);
  if (!own || own.chapters.length === 0) return null;
  let showId = entryId;
  let catalogue = own;
  // 普通书换成对应的听书版；听书版条目本来就在书架里就直接用。
  if (own.book && own.book.bookType !== '1') {
    const audioId = idListOf(own.book.raw && own.book.raw.related_audio_bookids)[0];
    if (audioId) {
      const audio = await catalogueOf(String(audioId)).catch(() => null);
      if (audio && audio.chapters.length > 0) {
        showId = String(audioId);
        catalogue = audio;
      }
    }
  }
  const local = readProgress().books[showId] || null;
  const heard = local && catalogue.chapters.find((ch) => String(ch.itemId) === String(local.itemId));
  const chapter = heard || catalogue.chapters[0];
  if (!chapter) return null;
  const meta = {
    id: showId,
    name: (catalogue.book && catalogue.book.title) || book.book_name || '未知书名',
    imageUrl: (catalogue.book && (catalogue.book.coverUrl || catalogue.book.coverUrlHd)) || book.thumb_url || '',
    publisher: (catalogue.book && catalogue.book.author) || book.author || '',
  };
  const track = toEpisode(showId, chapter, meta, '');
  // 上次听到的就是这一集时带上秒数，点开接着听。
  if (heard && local) track.startAt = Math.max(0, Number(local.position) || 0);
  return track;
}

export async function liked({ offset }) {
  if (!signedIn()) return { tracks: [], more: false };
  const start = Math.max(0, Number(offset) || 0);
  const books = await shelfBooks();
  const slice = books.slice(start, start + PAGE_SIZE);
  const tracks = (await Promise.all(slice.map((book) => likedTrack(book).catch(() => null)))).filter(Boolean);
  return { tracks, more: start + PAGE_SIZE < books.length };
}

// ── 漫游电台 ────────────────────────────────────────────────────────────

// 书城分类当无限书单；宿主只传电台 id，翻页游标和去重记在插件内存里。
const stationCursors = new Map(); // id -> { page, seen: Set<bookId> }
// 书城列表的 offset 翻页实测 101116，只能靠 tab_index 换热榜；
// 实测同一 tab 每页 33 本，页与页互相有重叠，8 页足够轮很久。
const STATION_PAGES = 8;
// 同作者的搜索结果只有二十来本，翻两页基本见底。
const AUTHOR_PAGES = 2;

function parseStation(id) {
  const text = String(id || '');
  if (text.startsWith('tab:')) {
    const type = Number(text.slice(4));
    return DISCOVER_TABS.some((tab) => tab.type === type) ? { kind: 'tab', type } : null;
  }
  if (text.startsWith('author:')) return { kind: 'author', bookId: text.slice(7) };
  return null;
}

// 一本一行：书城列表自带首章 id，直接拼成可播的一集，省掉每本书一次目录请求。
// 时长留 0，播放时播放器按解出来的文件算。
function stationTrack(book) {
  const bookId = String(book.bookId || book.book_id || '');
  const itemId = String(book.firstChapterItemId || '');
  if (!bookId || !itemId) return null;
  return {
    id: episodeId(bookId, itemId),
    name: book.title || '第 1 章',
    showId: bookId,
    description: book.abstract || '',
    artists: book.author ? [{ name: book.author }] : [],
    album: { name: book.title || '', imageUrl: book.coverUrl || book.coverUrlHd || '' },
  };
}

export async function stations() {
  const out = DISCOVER_TABS.map((tab) => ({
    id: `tab:${tab.type}`,
    name: tab.title,
    description: `书城「${tab.title}」，听完一本接着推下一本`,
  }));
  // 同作者：用最近在听的那本找作者；没有记录或未登录就不出现。
  if (signedIn()) {
    const rows = await recentProgress().catch(() => []);
    const bookId = rows.length ? String(rows[0].book_id) : '';
    const cat = bookId ? await catalogueOf(bookId).catch(() => null) : null;
    const author = String((cat && cat.book && cat.book.author) || '');
    if (author) {
      out.push({
        id: `author:${bookId}`,
        name: `同作者 · ${author}`,
        description: `按《${(cat.book && cat.book.title) || '最近在听'}》的作者推荐`,
        imageUrl: (cat.book && (cat.book.coverUrl || cat.book.coverUrlHd)) || '',
      });
    }
  }
  return out;
}

function stationState(id) {
  if (!stationCursors.has(id)) stationCursors.set(id, { page: 0, seen: new Set() });
  return stationCursors.get(id);
}

// 取一页书；轮到底就把游标和去重都归零，下一轮从头再推。
async function stationPage(station, state) {
  if (station.kind === 'author') {
    const cat = await catalogueOf(station.bookId);
    const author = String((cat.book && cat.book.author) || '');
    if (!author) return [];
    const result = await withClient((c) =>
      c.search(author, { tab: SEARCH_TABS.audio, offset: state.page * 20, count: 20 }),
    );
    state.page = (state.page + 1) % AUTHOR_PAGES;
    if (state.page === 0) state.seen.clear();
    return result.books || [];
  }
  const result = await withClient((c) =>
    c.bookmall({ tabType: station.type, offset: 0, tabIndex: state.page }),
  );
  state.page = (state.page + 1) % STATION_PAGES;
  if (state.page === 0) state.seen.clear();
  return result.books;
}

export async function stationNext({ id }) {
  const station = parseStation(id);
  if (!station) return [];
  const state = stationState(String(id));
  const books = await stationPage(station, state);
  const targets = [];
  for (const book of books) {
    const bookId = String(book.bookId || book.book_id || '');
    if (!bookId || state.seen.has(bookId)) continue;
    state.seen.add(bookId);
    targets.push(book);
  }
  return targets.map(stationTrack).filter(Boolean);
}

// 书详情页的订阅按钮写入同一份书架。
export async function subscribeShow({ id, on }) {
  try {
    if (on) await addToShelf(id);
    else await removeFromShelf(id);
  } catch (err) {
    // 宿主对源错误只显示通用文案，把上游原因留在控制台方便排查。
    console.error('fanqie subscribe failed:', id, on, err && err.code, err && err.message);
    throw err;
  }
}

// ── 进度回传 ────────────────────────────────────────────────────────────

// 目录缓存：bookId -> Promise<{book, chapters}>，详情页、续播和回传共用。
const catalogues = new Map();
const readyCatalogues = new Map();
const playingAudio = new Map();

function catalogueOf(bookId) {
  if (!catalogues.has(bookId)) {
    const pending = withClient((c) => c.catalog(bookId)).then((result) => {
      readyCatalogues.set(bookId, result);
      return result;
    }).catch((err) => {
      // 失败的缓存要删掉，否则这本书之后永远报同一个错。
      catalogues.delete(bookId);
      throw err;
    });
    catalogues.set(bookId, pending);
  }
  return catalogues.get(bookId);
}

function chaptersOf(bookId) {
  return catalogueOf(bookId).then((result) => result.chapters);
}

// 把播放秒数换算成官方的章内万分比并回传。
// 官方 index 是章内段/页序号，MuMu 实测 App 恒写 0；传章节序号会让官方定位错乱。
async function reportBookProgress(bookId, itemId, position, duration, user = listener()) {
  if (!signedIn() || !(position > 0) || !(Number(duration) > 0)) return;
  try {
    const chapters = await chaptersOf(bookId);
    // 只校验这一章属于本书，避免把别书的 item 写进这本书。
    if (!chapters.some((chapter) => String(chapter.itemId) === String(itemId))) return;
    if (linked()) return;
    if (!user || user !== listener()) return;
    await reportProgress(bookId, itemId, 0, positionToReadProgress(position, duration));
  } catch {
    /* 回传失败不影响本地播放 */
  }
}

// played 在每次开播时由宿主调用：换章就从头记，续播同一章保留上次秒数，
// 并把当前位置同步给官方，官方 App 这时切过来能看到同一章。
export async function played({ id }) {
  if (linked()) return;
  const { bookId, itemId } = parseEpisodeId(id);
  const old = readProgress().books[bookId];
  const same = old && String(old.itemId) === String(itemId);
  const position = same ? Number(old.position) || 0 : 0;
  const duration = same ? Number(old.duration) || 0 : 0;
  await saveProgress({ bookId, itemId, position, duration, finished: false });
  await reportBookProgress(bookId, itemId, position, duration);
}

// stopped 在每次播放结束时由宿主调用：先记本地秒级位置，再同步官方。
export async function stopped({ id, heard, duration, position, finished }) {
  if (linked()) return;
  const { bookId, itemId } = parseEpisodeId(id);
  const old = readProgress().books[bookId];
  const heardMs = Math.max(0, Number(heard) || 0);
  const end = Number(position);
  // 老宿主没有 position 时，退回到「上次位置 + 本次实听」。
  const at = Number.isFinite(end) && end >= 0 ? end : (Number(old && old.position) || 0) + heardMs;
  // 宿主起播瞬间偶尔报 0（输出还在定位），同一章已有非零记录时不能把它冲掉；
  // 刚点开就切走时 heard 也是 0，这种报告同样没有信息量，一并忽略。
  const same = old && String(old.itemId) === String(itemId);
  const keep = same && at === 0 && (Number(old.position) || 0) > 0;
  const after = keep ? Number(old.position) : at;
  const total = Math.max(Number(duration) || 0, Number(old && old.duration) || 0);
  await saveProgress({ bookId, itemId, position: after, duration, finished: Boolean(finished) });
  await reportBookProgress(bookId, itemId, after, total);
}

// progress 由宿主在播放中定期调用：只更新位置，不结算也不推进章节，
// 让官方那边的进度跟着播放往前走。
export async function progress({ id, position }) {
  if (linked()) return;
  const { bookId, itemId } = parseEpisodeId(id);
  const old = readProgress().books[bookId];
  if (!old || String(old.itemId) !== String(itemId)) return;
  const at = Math.max(0, Number(position) || 0);
  if (at <= 0) return;
  const duration = Number(old.duration) || 0;
  await saveProgress({ bookId, itemId, position: at, duration, finished: false });
  await reportBookProgress(bookId, itemId, at, duration);
}

