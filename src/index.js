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
import {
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

// 每本书记一条：最后听的章、章序、章内位置和更新时间。番茄只收章级进度，
// 秒级位置只能本地记；首页「继续收听」和书架文案都读这一份。
const PROGRESS_KEY = 'fanqie.progress';
const PAGE_BOOK_KEY = 'fanqie.pageBooks'; // 音频版书号 -> 详情页书号，音色按 ShowID 记账
const PROGRESS_LIMIT = 20;
const showMetas = new Map(); // bookId -> { name, imageUrl }，续播卡片要显示书名和封面

function pageBookOf(audioId) {
  const map = host.storage.get(PAGE_BOOK_KEY);
  return map && typeof map === 'object' ? String(map[String(audioId)] || '') : '';
}

function rememberPageBook(audioId, pageId) {
  if (!audioId || !pageId || String(audioId) === String(pageId)) return;
  const map = host.storage.get(PAGE_BOOK_KEY);
  const books = map && typeof map === 'object' ? map : {};
  if (books[String(audioId)] === String(pageId)) return;
  books[String(audioId)] = String(pageId);
  host.storage.set(PAGE_BOOK_KEY, books);
}

function readProgress() {
  const data = host.storage.get(PROGRESS_KEY);
  const books = data && typeof data.books === 'object' ? data.books : {};
  const order = Array.isArray(data && data.order)
    ? data.order.map(String).filter((id) => books[id])
    : [];
  return { books, order };
}

function writeProgress(books, order) {
  host.storage.set(PROGRESS_KEY, { books, order: order.slice(0, PROGRESS_LIMIT) });
}

// saveProgress 把一本书听到哪里写进本地；目录在手时顺便补章名，
// 自然播完则把续播点挪到下一章开头。
async function saveProgress({ bookId, itemId, position, duration, finished }) {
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
  writeProgress(progress.books, [bookId, ...progress.order.filter((id) => id !== bookId)]);
  return entry;
}

// 目录里的 id 列表可能是 JSON（related_audio_bookids），也可能带空格或引号。
// 不能用 JSON.parse：书号超过 JS 安全整数，解析数字会丢末几位，变成不存在的书。
function idListOf(value) {
  return String(value || '').match(/\d{4,}/g) || [];
}

// 网页阅读进度记在文字版上（book_type 0 / is_ebook），直接播只有 TTS 朗读、没有字幕。
// 换成音频版：优先 original_book_name 同名的，其次章节数相近（10% 以内）的，避免套错版本。
async function audioEditionOf(book, chapters) {
  const raw = (book && book.raw) || {};
  if (!(raw.has_match_audio_books === 'true' || raw.book_type === '0' || raw.is_ebook === '1')) {
    return null;
  }
  const ids = [];
  for (const id of [raw.related_audio_book_id, ...idListOf(raw.related_audio_bookids)]) {
    const text = String(id || '');
    if (text && text !== '0' && text !== String(book.bookId) && !ids.includes(text)) ids.push(text);
  }
  if (ids.length === 0) return null;
  const wanted = String(raw.original_book_name || '').trim();
  // 同名音频版可能有多本（改版重发过），章节数与文字版最接近的才是同一部。
  let sameName = null;
  let nearby = null;
  for (const id of ids) {
    let audio = null;
    try {
      audio = await catalogueOf(id);
    } catch {
      continue;
    }
    if (!audio.book) continue;
    const diff = Math.abs(audio.chapters.length - chapters.length);
    if (wanted && audio.book.title === wanted) {
      if (!sameName || diff < sameName.diff) sameName = { audio, diff };
      continue;
    }
    if (chapters.length > 0 && diff <= chapters.length * 0.1) {
      if (!nearby || diff < nearby.diff) nearby = { audio, diff };
    }
  }
  return (sameName || nearby || {}).audio || null;
}

// 去掉「第12章/003集」这类编号，只留标题本身，用于跨版本对章。
function chapterTitle(title) {
  return String(title || '')
    .replace(/^第[0-9零一二三四五六七八九十百千两]+[章话回节]\s*/, '')
    .replace(/^\d+\s*集\s*/, '')
    .replace(/^\d+\s+/, '')
    .trim();
}

// 章内位置换算成 0–1 的比例，用来跨版本对章。
function shareOf(chapter, position) {
  const total = estimateDuration(chapter);
  if (!(total > 0)) return 0;
  return Math.min(0.999, Math.max(0, Number(position) / total));
}

// 音频版常把文字版一章拆成多集（两集同名），按序号直接套会整体错章。
// 按标题找到同名集；同名多集时用章内万分比落到对应那一集，并返回集内比例。
function audioChapterFor(chapters, textChapter, readProgress) {
  const wanted = chapterTitle(textChapter.title);
  if (!wanted) return null;
  const same = chapters.filter((chapter) => chapterTitle(chapter.title) === wanted);
  if (same.length === 0) return null;
  const share = Math.min(0.999, Math.max(0, Number(readProgress) / 10000 || 0));
  const slot = Math.min(same.length - 1, Math.floor(share * same.length));
  return { chapter: same[slot], share: same.length > 1 ? share * same.length - slot : share };
}

// 官方全量进度映射成可播放条目：数据源不止书架，书名、章节标题和时长从目录补。
// 我的听书/历史记录页需要把失败显示出来，所以这里不吞错误，首页的 remoteContinue 再兜底。
async function progressTracks() {
  const rows = await recentProgress();
  return Promise.all(
    rows.map(async (progress) => {
      const bookId = String(progress.book_id);
      let book = null;
      let chapter = null;
      let showId = bookId;
      let itemId = String(progress.item_id);
      let mappedShare = null;
      // 进入音频版（映射成功或本身就是音频书）才算「听书」，文字版留在历史记录里。
      let listen = false;
      try {
        const catalogue = await catalogueOf(bookId);
        book = catalogue.book;
        chapter = catalogue.chapters.find((item) => String(item.itemId) === itemId) || null;
        // 文字版换成音频版，按标题找到同一章；换不了就沿用文字版。
        const audio = chapter ? await audioEditionOf(book, catalogue.chapters) : null;
        if (audio && audio.book) {
          const mapped = audioChapterFor(audio.chapters, chapter, progress.read_progress);
          if (mapped) {
            book = audio.book;
            chapter = mapped.chapter;
            showId = String(audio.book.bookId);
            itemId = String(mapped.chapter.itemId);
            mappedShare = mapped.share;
            listen = true;
          }
        }
      } catch {
        /* 目录取不到就留空，不影响续播 */
      }
      if (!listen) listen = Boolean(book && !book.isEbook && book.bookType !== '0');
      // 官方进度不带音频总长，用目录字数补一个估算值，列表不再显示 0:00。
      const duration = chapter ? estimateDuration(chapter) : 0;
      // 映射到音频版时用集内比例；留在文字版才按万分比直接换算。
      const startAt = mappedShare === null
        ? readProgressToPosition(progress.read_progress, duration)
        : Math.round(mappedShare * duration);
      return {
        id: episodeId(showId, itemId),
        name: (chapter && chapter.title) || (book && book.title) || '继续收听',
        showId,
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
        // 文字版映射到音频版时记下原书号，合并本地旧记录时用它去重。
        editionOf: showId === bookId ? '' : bookId,
        listen,
      };
    }),
  );
}

// 本地和官方各记一份进度，同一本书取更新的那条；首页、我的听书和历史记录共用。
function mergeTracks(local, remote) {
  // 远端把文字版映射成音频版后，本地还留着同一本文字版的旧记录，让位给音频版。
  const superseded = new Set(remote.map((track) => String(track.editionOf || '')).filter(Boolean));
  const byBook = new Map();
  for (const track of local.concat(remote)) {
    if (!track.editionOf && superseded.has(String(track.showId))) continue;
    const old = byBook.get(String(track.showId));
    if (!old || Number(track.at) > Number(old.at)) byBook.set(String(track.showId), track);
  }
  return [...byBook.values()].sort((a, b) => Number(b.at) - Number(a.at));
}

// 本地进度映射成条目：历史记录先用它，再与官方进度合并。
function continueTracks() {
  const { books, order } = readProgress();
  return order
    .map((bookId) => {
      const entry = books[bookId];
      if (!entry || !entry.itemId) return null;
      // 早期直接开播留下的空记录只有 id，没有章名和书名，显示出来只是一排「继续收听」。
      if (!entry.title && !entry.bookName) return null;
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
  // 历史记录：官方全量进度为主，本地更新的秒级记录补位，不区分文字版和听书。
  // 我的听书：同一份数据只留音频版条目（文字版已映射到音频版的也算）。
  if (page === 'history' || page === 'listen') {
    const listenOnly = page === 'listen';
    const title = listenOnly ? '我的听书' : '历史记录';
    if (listenOnly && !signedIn()) {
      return { title, sections: [{ empty: '登录番茄后，这里显示听过的听书' }] };
    }
    let tracks = continueTracks();
    if (signedIn()) {
      try {
        const remote = await progressTracks();
        if (listenOnly) {
          // 本地记录不带版本信息，用远端同书的听书标记补上，避免本地较新时这条被过滤掉。
          const listenIds = new Set(remote.filter((track) => track.listen).map((track) => String(track.showId)));
          tracks = tracks.map((track) => ({ ...track, listen: listenIds.has(String(track.showId)) }));
        }
        tracks = mergeTracks(tracks, remote).filter((track) => !listenOnly || track.listen === true);
      } catch (err) {
        // 远端失败时历史记录还能看本地记录；我的听书只靠远端，直接显示原因。
        if (listenOnly || tracks.length === 0) {
          return { title, sections: [{ empty: err.message || `读取${title}失败` }] };
        }
      }
    }
    return {
      title,
      sections: tracks.length
        ? [{ tracks }]
        : [{ empty: signedIn() ? (listenOnly ? '还没有听书记录' : '还没有收听记录') : '登录番茄后，这里显示全部收听进度' }],
    };
  }
  const sections = [];
  const tabs = (await Promise.all(
    DISCOVER_TABS.map((tab) => discoverSection(tab, { oneRow: true }).catch(() => null)),
  )).filter((section) => section && section.shows.length > 0);
  if (tabs.length === 0) throw failure('unavailable', '书城暂时没有返回内容');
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

// 详情页的续播点：官方进度（跨设备）和本地秒级记录取更新的那条。
function lastHeardOf(bookId, chapters, rows) {
  const local = readProgress().books[String(bookId)] || null;
  const row = (rows || []).find((item) => String(item.book_id) === String(bookId)) || null;
  const localAt = Number(local && local.at) || 0;
  const serverAt = Number(row && row.read_timestamp) * 1000 || 0;
  if (local && local.itemId && localAt >= serverAt) {
    return { itemId: String(local.itemId), position: Math.max(0, Number(local.position) || 0), at: localAt };
  }
  if (!row) return null;
  const chapter = chapters.find((item) => String(item.itemId) === String(row.item_id));
  if (!chapter) return null;
  // 官方只有章内万分比，按估算的章长换回秒。
  return {
    itemId: String(row.item_id),
    position: readProgressToPosition(row.read_progress, estimateDuration(chapter)),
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
    signedIn() ? recentProgress().catch(() => []) : [],
  ]);
  // 播放结束要按章序号回传进度，目录先留在内存里，避免再请求一次。
  catalogues.set(bookId, Promise.resolve(result));
  const book = result.book || { bookId, title: '' };
  // 文字版只有 TTS 朗读、没有字幕：详情页直接换成同名的音频版目录。
  const audio = await audioEditionOf(book, result.chapters).catch(() => null);
  const playable = audio && audio.chapters.length > 0 ? audio : result;
  const playableBook = playable.book || book;
  const playableId = String(playableBook.bookId || bookId);
  if (playable !== result) {
    catalogues.set(playableId, Promise.resolve(playable));
    // 宿主把音色记在 track.ShowID（详情页书号）上，stream 拿到的是音频版书号。
    rememberPageBook(playableId, bookId);
  }

  // 进度可能记在文字版，也可能记在映射后的音频版：两边都查，取更新的。
  const heardText = lastHeardOf(bookId, result.chapters, progressRows);
  const heardAudio = playable === result ? null : lastHeardOf(playableId, playable.chapters, progressRows);
  const textChapter = heardText
    ? result.chapters.find((item) => String(item.itemId) === heardText.itemId)
    : null;
  const audioChapter = heardAudio
    ? playable.chapters.find((item) => String(item.itemId) === heardAudio.itemId)
    : null;
  let heardChapter = textChapter;
  let resumeChapter = null;
  let resumeAt = 0;
  if (playable === result) {
    resumeChapter = textChapter;
    resumeAt = heardText ? heardText.position : 0;
  } else if (heardAudio && (!heardText || heardAudio.at >= heardText.at)) {
    // 音频版自己的进度更新，直接用。
    resumeChapter = audioChapter;
    resumeAt = heardAudio.position;
    heardChapter = audioChapter || textChapter;
  } else if (textChapter) {
    // 文字版进度按标题对到音频版；多集时按章内比例落到对应那一集。
    const mapped = audioChapterFor(playable.chapters, textChapter, shareOf(textChapter, heardText.position) * 10000);
    if (mapped) {
      resumeChapter = mapped.chapter;
      resumeAt = Math.round(mapped.share * estimateDuration(mapped.chapter));
    }
  }
  // 上次听到的位置放在简介第一行，进详情页就能看到；章节行里还会标一次。
  const heardLine = heardChapter
    ? [`上次听到 ${heardChapter.title || '这一章'}`, resumeAt > 0 ? clockText(resumeAt) : '']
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
    episodeCount: playable.chapters.length,
    subscribed: onShelf.has(bookId),
  };
  const metaInfo = { name: meta.name, imageUrl: meta.imageUrl };
  showMetas.set(bookId, metaInfo);
  if (playableId !== bookId) showMetas.set(playableId, metaInfo);
  const slice = playable.chapters.slice(start, start + PAGE_SIZE);
  // 标在真实的章节条目上：带 StartAt，宿主点它就从上次的秒数接着放。
  // 音源播放的是音频版时，章节 id 也换成音频版的，字幕才对得上。
  const episodes = slice.map((ch) => {
    const episode = toEpisode(playableId, ch, meta, intro);
    // 页面仍是文字版时 episode.showId 指回这一页，宿主刷新和「关于本书」才不会丢。
    if (playableId !== bookId) episode.showId = bookId;
    return episode;
  });
  if (resumeChapter) {
    for (const episode of episodes) {
      if (episode.id !== episodeId(playableId, resumeChapter.itemId)) continue;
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
    more: start + PAGE_SIZE < playable.chapters.length,
  };
}

// ── 书评 ────────────────────────────────────────────────────────────────

// 详情页的「评论」按钮走这里；只接书评（kind=show），章评不单独做。
export async function commentsOf({ kind, id, offset }) {
  if (kind !== 'show') return { comments: [], more: false };
  const start = Math.max(0, Number(offset) || 0);
  const data = await withClient((c) => c.get('/reading/ugc/novel_comment/book/v1/', [
    ['book_id', String(id)],
    ['offset', String(start)],
    ['count', '20'],
  ]));
  const list = Array.isArray(data && data.comment) ? data.comment : [];
  const comments = list.map((cm) => ({
    id: String(cm.comment_id || ''),
    author: (cm.user_info && cm.user_info.user_name) || '读者',
    avatarUrl: (cm.user_info && cm.user_info.user_avatar) || '',
    // 书评正文在 text；content 在部分响应里为空，不能直接用。
    text: String(cm.text || '').trim(),
    time: (Number(cm.create_timestamp) || 0) * 1000,
    likes: Number(cm.digg_count) || 0,
  })).filter((cm) => cm.id && cm.text);
  return {
    comments,
    total: Number(data.comment_cnt) || comments.length,
    more: Boolean(data.has_more),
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
  let tone = toneSetting(pageBookOf(bookId) || bookId);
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
  }
  // 音色进缓存键，切换音色才会落成新文件。
  const out = cachePath(bookId, itemId, `${tone}.${q}`);
  const result = await decryptOnce(info, out);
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
    const wantedTone = toneSetting(pageBookOf(bookId) || bookId);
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

// 「喜欢」就是书级加书架：不导出 like/likeEpisode，播放页不显示心形；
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

function catalogueOf(bookId) {
  if (!catalogues.has(bookId)) {
    const pending = withClient((c) => c.catalog(bookId)).catch((err) => {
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
async function reportBookProgress(bookId, itemId, position, duration) {
  if (!signedIn() || !(position > 0) || !(Number(duration) > 0)) return;
  try {
    const chapters = await chaptersOf(bookId);
    // 只校验这一章属于本书，避免把别书的 item 写进这本书。
    if (!chapters.some((chapter) => String(chapter.itemId) === String(itemId))) return;
    await reportProgress(bookId, itemId, 0, positionToReadProgress(position, duration));
  } catch {
    /* 回传失败不影响本地播放 */
  }
}

// played 在每次开播时由宿主调用：换章就从头记，续播同一章保留上次秒数，
// 并把当前位置同步给官方，官方 App 这时切过来能看到同一章。
export async function played({ id }) {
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
  const { bookId, itemId } = parseEpisodeId(id);
  const old = readProgress().books[bookId];
  if (!old || String(old.itemId) !== String(itemId)) return;
  const at = Math.max(0, Number(position) || 0);
  if (at <= 0) return;
  const duration = Number(old.duration) || 0;
  await saveProgress({ bookId, itemId, position: at, duration, finished: false });
  await reportBookProgress(bookId, itemId, at, duration);
}

