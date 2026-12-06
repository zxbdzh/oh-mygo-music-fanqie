/**
 * 番茄小说听书 · mygo-music 插件
 *
 * 单文件插件（mygo 只加载一个 JS），内部按「设备 / 接口 / 映射 / 导出」分段。
 * v0.1 目标：搜索 → 详情 → 目录 → 播放（解密器落盘）→ 字幕 → 本地进度。
 *
 * 运行环境是 goja（无 Node、无 node:crypto）：
 * 随机数用 host.crypto.randomHex，摘要用 host.crypto.md5，AES 用 host.crypto.aes*。
 */

// ── 常量 ────────────────────────────────────────────────────────────────

const API_HOST = 'https://api5-normal-sinfonlinea.fqnovel.com';
const LOG_HOST = 'https://log5-applog-lq.fqnovel.com';
const WEB_HOST = 'https://fanqienovel.com';
const SDK_HOST = 'https://api-sinfonlinea.fanqiesdk.com';

// App 端网关统一要求的一组签名头；缺一个就会被 200 空 body 拒掉。
const SIGN_HEADERS = [
  'x-argus', 'x-ladon', 'x-gorgon', 'x-helios', 'x-medusa', 'x-khronos', 'x-ss-stub',
];

// 一次播放要走的接口（相对 API_HOST）。
const PATH = {
  search: '/reading/bookapi/search/tab/v',
  suggest: '/reading/bookapi/search/suggest/v1/',
  detail: '/reading/bookapi/detail/v',
  directory: '/reading/bookapi/directory/all_items/v',
  playinfo: '/reading/reader/audio/playinfo/',
  toneinfo: '/reading/bookapi/audio/toneinfo/',
  audioDetail: '/reading/bookapi/audio/detail/',
  // 登录态（Web 端，cookie + csrf 即可，不需要 App 签名）
  shelf: '/reading/bookapi/bookshelf/info/v:version/',
  shelfAdd: '/reading/bookapi/bookshelf/add/v:version/',
  shelfDelete: '/reading/bookapi/bookshelf/delete/v:version/',
  progress: '/api/reader/book/progress',
  progressUpdate: '/api/reader/book/update_progress',
};

const DEFAULT_TONE = '0'; // 0 = 跟随推荐
const STORE_KEY = 'fanqie.device'; // host.storage 里的设备档案

// ── 错误 ────────────────────────────────────────────────────────────────

class FanqieError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FanqieError';
    this.code = code;
  }
}

function notReady(what) {
  // 骨架阶段：功能未接通时给出可读原因，而不是静默返回空。
  throw new FanqieError('NOT_READY', `番茄听书：${what} 尚未接通（v0.1 骨架）`);
}

// ── 设备档案 ────────────────────────────────────────────────────────────

function loadProfile() {
  const raw = host.storage.get(STORE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function saveProfile(p) {
  host.storage.set(STORE_KEY, JSON.stringify(p));
}

/**
 * 匿名设备注册。番茄对同一设备的请求频率有限制，被限时表现为
 * HTTP 200 + 空 body，所以这里保留「换设备重试」的入口。
 */
async function ensureDevice() {
  const existing = loadProfile();
  if (existing && existing.deviceId) return existing;
  notReady('匿名设备注册');
}

// ── 请求 ────────────────────────────────────────────────────────────────

async function signedGet(path, params) {
  const profile = await ensureDevice();
  const query = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const res = await fetch(`${API_HOST}${path}?${query}`, {
    headers: {
      // TODO: 七个签名头，由 sign() 生成
      'user-agent': profile.userAgent,
    },
  });
  const text = await res.text();
  if (!text) throw new FanqieError('EMPTY_BODY', `空响应：${path}（设备可能被限流）`);
  return JSON.parse(text);
}

// ── 映射 ────────────────────────────────────────────────────────────────

/** 番茄书 → mygo Show。 */
function toShow(book) {
  return {
    id: String(book.book_id ?? book.bookId),
    title: book.book_name ?? book.bookName ?? '',
    description: book.abstract ?? '',
    imageUrl: book.thumb_url ?? book.coverUrl ?? '',
    publisher: book.author ?? '',
  };
}

/** 番茄章 → mygo episode（Track + showId）。 */
function toEpisode(bookId, chapter) {
  return {
    id: String(chapter.item_id ?? chapter.itemId),
    title: chapter.title ?? '',
    showId: String(bookId),
    description: '',
    duration: 0, // 由 playinfo 的 video_duration 补齐
    imageUrl: '',
  };
}

// ── 导出：发现 ──────────────────────────────────────────────────────────

export async function search({ query, kind, offset }) {
  // kind: tracks | albums | artists | playlists | shows —— 这里只支持 shows
  if (kind && kind !== 'shows') return { shows: [], more: false };
  notReady('搜索');
}

export async function suggest({ query }) {
  if (!query) return [];
  notReady('搜索联想');
}

export async function home() {
  return { title: '番茄小说', sections: [] };
}

export async function browse({ page }) {
  if (page === 'shelf') return { title: '我的书架', sections: [] };
  return { title: '番茄小说', sections: [] };
}

// ── 导出：书籍与章节 ────────────────────────────────────────────────────

export async function shows() {
  notReady('书架');
}

export async function show({ id, offset }) {
  notReady('书籍详情');
}

// ── 导出：播放 ──────────────────────────────────────────────────────────

export async function stream({ id }) {
  notReady('播放');
}

export async function lyrics({ id }) {
  notReady('字幕');
}

// ── 导出：喜欢与订阅 ────────────────────────────────────────────────────

export async function liked({ offset }) {
  return { tracks: [], more: false };
}

export async function like({ id, on }) {
  notReady('喜欢（写入番茄书架）');
}

export async function subscribeShow({ id, on }) {
  notReady('订阅（写入番茄书架）');
}
