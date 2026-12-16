/**
 * 番茄 Web 端（fanqienovel.com）的账号请求。
 *
 * 书架、喜欢与阅读进度只走 Web 接口：鉴权是桌面 Cookie + CSRF，
 * 不需要 App 网关的七个签名头。Cookie 由 host.webSignIn 登录后取得。
 */

const ORIGIN = 'https://fanqienovel.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

// Cookie 存插件自己的 storage，登出时删掉。
export const COOKIE_KEY = 'fanqie.web.cookie';

// 书架相关接口共用的一组版本参数，实测 Web 端固定传这几个值。
const SHELF_QUERY = [
  ['aid', '1967'],
  ['iid', '0'],
  ['version_code', '57700'],
  ['update_version_code', '57700'],
];

function failure(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function signedIn() {
  return Boolean(host.storage.get(COOKIE_KEY) || '');
}

function cookieValue(cookie, name) {
  for (const part of String(cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}

/**
 * webFetch 发一个有登录态的 Web 请求。
 * body 为空走 GET，否则 POST JSON；接口参数可以放 query（进度上报就是这种）。
 * auth=false 允许匿名读（评论列表），referer 可换成具体页面。
 */
async function webFetch(path, { query = [], body, auth = true, allowEmpty = false, referer = ORIGIN + '/bookshelf?enter_from=menu' } = {}) {
  const cookie = String(host.storage.get(COOKIE_KEY) || '');
  if (!cookie && auth) throw failure('signIn', '请先登录番茄账号');

  const url = new URL(ORIGIN + path);
  for (const [key, value] of query) url.searchParams.set(key, String(value));

  const headers = {
    origin: ORIGIN,
    referer,
    'user-agent': UA,
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
  };
  // 匿名读时不带空 cookie 头；登录态的写请求才需要 CSRF。
  if (cookie) {
    headers.cookie = cookie;
    headers['x-secsdk-csrf-token'] = cookieValue(cookie, 'passport_csrf_token');
  }
  const hasBody = body !== undefined;
  if (hasBody) headers['content-type'] = 'application/json';

  const res = await fetch(url, {
    method: hasBody ? 'POST' : 'GET',
    headers,
    body: hasBody ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) throw failure('signIn', '登录已失效，请重新登录番茄账号');
  if (!res.ok) throw failure('unavailable', `番茄接口返回 ${res.status}`);

  // 点赞/发评这类写接口成功时可能只回空 body，按空对象处理。
  const raw = await res.text();
  if (!raw && !allowEmpty) throw failure('unavailable', '番茄接口没有返回 JSON');
  let data;
  try {
    // 账号和书号可能超过 JS 安全整数，散列前须与安卓取得完全一致的十进制串。
    data = raw ? JSON.parse(raw.replace(/("(?:id|user_id|item_id|book_id)"\s*:\s*)(\d{16,})(?=\s*[,}])/g, '$1"$2"')) : {};
  } catch {
    throw failure('unavailable', '番茄接口没有返回 JSON');
  }
  if (data && data.code !== undefined && data.code !== 0) {
    throw failure('unavailable', data.message || `番茄接口返回 ${data.code}`);
  }
  return data && data.data !== undefined ? data.data : data;
}

// ── 登录 ────────────────────────────────────────────────────────────────

export async function signIn() {
  // 在番茄自己的页面登录，等到 sessionid 出现就关窗；cookie 随后只存在插件数据里。
  const { cookie } = await host.webSignIn({
    url: ORIGIN + '/',
    cookiesOf: ORIGIN + '/',
    until: ['sessionid'],
    userAgent: UA,
  });
  host.storage.remove('fanqie.user');
  host.storage.set(COOKIE_KEY, cookie);
  return account();
}

export async function signOut() {
  host.storage.remove(COOKIE_KEY);
  host.storage.remove('fanqie.user');
}

export async function account() {
  if (!signedIn()) return null;
  try {
    const session = host.storage.get(COOKIE_KEY);
    const user = await webFetch('/api/user/info/v2');
    const id = String(user.id || user.user_id || 'fanqie');
    if (session === host.storage.get(COOKIE_KEY) && /^\d{1,24}$/.test(id) && id !== '0') host.storage.set('fanqie.user', id);
    return {
      id,
      name: user.name || user.user_name || '番茄账号',
      imageUrl: user.avatar || user.avatar_url || '',
      page: 'shelf',
    };
  } catch {
    // 用户信息接口偶尔抽风时，登录本身仍然有效，别把账号变成未登录。
    return { id: 'fanqie', name: '番茄账号', imageUrl: '', page: 'shelf' };
  }
}

// ── 书架 ────────────────────────────────────────────────────────────────

// read progress 是另一套编号，失败时书架照样能显示，只是没有「听到第几章」。
async function progressByBook() {
  const map = new Map();
  try {
    const list = await webFetch('/api/reader/book/progress');
    for (const item of Array.isArray(list) ? list : []) {
      if (item && item.book_id) map.set(String(item.book_id), item);
    }
  } catch {
    /* 没有进度就只显示书 */
  }
  return map;
}

// 全部阅读进度（不限书架）：App 的「继续听」按最近阅读排，插件首页也照这个来。
// 接口只给 book_id/item_id/read_progress/read_timestamp，书名和章节要另查目录。
export async function recentProgress() {
  const list = await webFetch('/api/reader/book/progress');
  return (Array.isArray(list) ? list : [])
    .filter((item) => item && item.book_id && String(item.item_id || '0') !== '0')
    .sort((a, b) => Number(b.read_timestamp || 0) - Number(a.read_timestamp || 0));
}

/**
 * shelfBooks 取书架列表，再用 multidetail 批量补书名和封面。
 * 书架 info 本身只有 id，19 本书也只多一跳，不必逐本查详情。
 */
export async function shelfBooks() {
  const shelf = await webFetch('/reading/bookapi/bookshelf/info/v:version/', { query: SHELF_QUERY });
  const items = Array.isArray(shelf && shelf.book_shelf_info) ? shelf.book_shelf_info : [];
  if (items.length === 0) return [];

  const progress = await progressByBook();
  const books = [];
  for (let i = 0; i < items.length; i += 20) {
    const batch = items.slice(i, i + 20).map((item) => ({
      book_id: String(item.book_id),
      item_id: String((progress.get(String(item.book_id)) || {}).item_id || '0'),
    }));
    const detail = await webFetch('/api/bookshelf/multidetail', { body: { books: batch } });
    const list = Array.isArray(detail && detail.detail_list) ? detail.detail_list : [];
    for (const book of list) {
      books.push({ ...book, progress: progress.get(String(book.book_id)) || null });
    }
  }
  return books;
}

// 书详情页要显示是否已订阅，只需要书架里的书 id。
export async function shelfBookIds() {
  const shelf = await webFetch('/reading/bookapi/bookshelf/info/v:version/', { query: SHELF_QUERY });
  const items = Array.isArray(shelf && shelf.book_shelf_info) ? shelf.book_shelf_info : [];
  return new Set(items.map((item) => String(item.book_id)));
}

export async function addToShelf(bookId) {
  await webFetch('/reading/bookapi/bookshelf/add/v:version/', {
    query: SHELF_QUERY,
    body: {
      identify_data: [
        { book_id: String(bookId), book_type: 0, asterisked: false, modify_time: Date.now() },
      ],
      add_book_source: 0,
    },
  });
}

export async function removeFromShelf(bookId) {
  // 实测删除必须带版本查询参数，且听书版 book_type 是 1（0 会 PARAM_INVALID）。
  await webFetch('/reading/bookapi/bookshelf/delete/v:version/', {
    query: SHELF_QUERY,
    body: {
      identify_data: [
        { book_id: String(bookId), book_type: 1, remove_type: 1, modify_time: Date.now() },
      ],
    },
  });
}

// ── 进度 ────────────────────────────────────────────────────────────────

// 番茄进度以「章内文字位置」为准：read_progress 是字数偏移，index 实测恒为 0。
// 听书位置由调用方按朗读速度换算后传入，官方 App 才能看到真实进度。
// 必须 POST：同路径的 GET 会落到 404 的网页路由。
export async function reportProgress(bookId, itemId, index, readProgress = 0) {
  await webFetch('/api/reader/book/update_progress', {
    query: [
      ['book_id', String(bookId)],
      ['item_id', String(itemId)],
      ['read_progress', String(readProgress)],
      ['index', String(index)],
      ['read_timestamp', String(Math.floor(Date.now() / 1000))],
      ['genre_type', '1'],
    ],
    body: {},
  });
}

// ── 评论 ────────────────────────────────────────────────────────────────

// 评论列表匿名可读；带上 cookie 时 user_digg 才会显示自己的点赞状态。
// 这几个查询参数缺一个都会退化成 101003，实测必须齐全。
export async function bookCommentList(bookId, offset, count = 20) {
  return webFetch('/reading/ugc/novel_comment/book/v1', {
    query: [
      ['query_type', '0'],
      ['offset', String(Math.max(0, Number(offset) || 0))],
      ['count', String(count)],
      ['sort', 'create_time'],
      ['need_hot_comment', '0'],
      ['book_id', String(bookId)],
      ['aid', '1967'],
    ],
    auth: false,
    referer: ORIGIN + '/',
  });
}

// 评论点赞：DiggActionType 1=赞、3=取消；DiggTargetType 1=评论。
export async function diggBookComment(bookId, commentId, on) {
  await webFetch('/reading/ugc/novel_comment/digg/v:version/', {
    query: [['aid', '1967']],
    body: {
      comment_id: String(commentId),
      digg_type: on ? 1 : 3,
      target_type: 1,
      book_id: String(bookId),
    },
    allowEmpty: true,
    referer: ORIGIN + '/',
  });
}

// 发书评：commit_source=1（NovelBookCommentAdd）、group_type=1（Book）、
// data_type=2（Book）、comment_type=0（用户真实评论）。
export async function addBookComment(bookId, text) {
  return webFetch('/reading/ugc/novel_comment/add/v:version/', {
    query: [['aid', '1967']],
    body: {
      business_param: { book_id: String(bookId), score: 0 },
      comment_type: 0,
      commit_source: 1,
      data_type: 2,
      group_id: String(bookId),
      group_type: 1,
      text: String(text),
    },
    allowEmpty: true,
    referer: ORIGIN + '/',
  });
}
