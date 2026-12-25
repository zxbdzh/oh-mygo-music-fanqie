// 插件导出层测试：假 host + 固定上游响应，只断言外部可观察的行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const PLUGIN = new URL('../index.js', import.meta.url).href;

function makeHost(overrides = {}) {
  const store = new Map();
  const spawned = [];
  const host = {
    platform: 'win32',
    arch: 'x64',
    dir: 'C:/plugin',
    dataDir: 'C:/plugin/data',
    storage: {
      get: (k) => store.get(k) || '',
      set: (k, v) => store.set(k, v),
      remove: (k) => store.delete(k),
      keys: () => [...store.keys()],
    },
    crypto: {
      randomHex: () => randomBytes(32).toString('hex'),
      md5: (s) => randomBytes(16).toString('hex'),
    },
    setting: () => '',
    spawn(program, args) {
      const calls = { program, args, input: '', killed: false };
      spawned.push(calls);
      return {
        write: (s) => (calls.input += s),
        closeStdin: () => {},
        kill: () => (calls.killed = true),
        errorOutput: () => calls.error || '',
        readLine: async () => calls.output ?? null,
      };
    },
    spawned,
    ...overrides,
  };
  return host;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// 注册接口走 POST，其余按路径分发；未命中的请求直接失败，避免测试偷偷联网。
function makeFetch(routes) {
  return async (url, init = {}) => {
    const text = String(url);
    if (text.includes('/service/2/device_register/')) {
      return json({ device_id_str: '1001', install_id_str: '2002' });
    }
    for (const [needle, answer] of Object.entries(routes)) {
      if (text.includes(needle)) return answer(text, init);
    }
    throw new Error('unexpected fetch: ' + text);
  };
}

const SEARCH_BODY = {
  code: 0,
  data: {
    search_tabs: [
      {
        tab_type: 2,
        data: [
          {
            book_data: [
              {
                book_id: '9001',
                book_name: '测试有声书',
                author: '作者甲',
                abstract: '一段简介',
                thumb_url: 'https://img.example/cover.jpg',
                tts_status: '1',
              },
            ],
          },
        ],
      },
    ],
  },
};

const CATALOG_BODY = {
  code: 0,
  data: {
    book_info: {
      book_id: '9001',
      book_name: '测试有声书',
      author: '作者甲',
      score: '9.1',
      read_cnt_text: '1.2万人在读',
      word_number: 456000,
      serial_count: 120,
      creation_status: '0',
      last_chapter_title: '第 120 章 大结局',
    },
    item_data_list: [
      { item_id: '8001', title: '第一章', chapter_word_number: 900 },
      { item_id: '8002', title: '第二章', chapter_word_number: 450 },
    ],
  },
};

const RANK_BODY = {
  data: {
    list: [
      {
        bookId: '9101',
        bookName: '榜首小说',
        thumbUri: 'https://img.example/rank.jpg',
        abstract: '榜首简介',
        author: '作者乙',
      },
    ],
  },
};

function playinfoBody() {
  const model = {
    video_duration: 600,
    key_seed: 'c2VlZA==',
    video_list: {
      video_1: {
        main_url: 'https://cdn.example/audio.m4a',
        spade_a: 'spade',
        kid: 'kid-1',
        size: 1234,
      },
    },
  };
  return { code: 0, data: [{ video_model: JSON.stringify(model) }] };
}

async function load(host, fetchImpl, tag = Math.random()) {
  // 每个用例用不同 query 重新 import，避开模块内的 client 单例与设备档案。
  globalThis.host = host;
  globalThis.fetch = fetchImpl;
  return import(`${PLUGIN}?case=${tag}`);
}

test('search maps audio books into shows', async () => {
  const host = makeHost();
  const plugin = await load(host, makeFetch({ '/search/tab/v': () => json(SEARCH_BODY) }));
  const result = await plugin.search({ query: '测试', kind: 'shows', offset: 0 });
  assert.equal(result.shows.length, 1);
  assert.deepEqual(
    {
      id: result.shows[0].id,
      name: result.shows[0].name,
      publisher: result.shows[0].publisher,
    },
    { id: '9001', name: '测试有声书', publisher: '作者甲' },
  );
  assert.equal(host.storage.get('fanqie.device').includes('1001'), true);
});

test('show pages chapters and encodes episode ids', async () => {
  const host = makeHost();
  const plugin = await load(host, makeFetch({ '/directory/all_items/v': () => json(CATALOG_BODY) }));
  const page = await plugin.show({ id: '9001', offset: 0 });
  assert.equal(page.show.name, '测试有声书');
  assert.equal(page.episodes.length, 2);
  assert.equal(page.episodes[0].id, '9001-8001');
  // 目录没有时长，按 4.5 字/秒估算。
  assert.equal(page.episodes[0].duration, 200000);
  assert.equal(page.more, false);
});

// 播放页的「简介」读章节描述，章节要带上书的简介，不能是空。
test('episodes carry the book intro for the player About tab', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({ '/directory/all_items/v': () => json(CATALOG_BODY) }),
  );
  const page = await plugin.show({ id: '9001', offset: 0 });
  assert.match(page.episodes[0].description, /评分 9.1/);
});

// 书没有用户选的音色时退回默认，缓存也落到默认音色的键上。
test('stream falls back to the default tone when the book lacks it', async () => {
  const host = makeHost({ setting: (key) => (key === 'tone:9001' ? '12' : '') });
  const plugin = await load(
    host,
    makeFetch({
      '/audio/playinfo/': (text) =>
        text.includes('tone_id=12')
          ? json({ code: 101019, message: 'NO_THIS_TONE', data: [] })
          : json(playinfoBody()),
    }),
  );
  host.spawn = () => ({
    write() {},
    closeStdin() {},
    kill() {},
    errorOutput: () => '',
    readLine: async () => JSON.stringify({ ok: true, bytes: 1 }),
  });
  const result = await plugin.stream({ id: '9001-8001' });
  assert.match(result.url, /8001.0.high.lc.m4a$/);
  const run = (op, extra = {}) => plugin.listening({ op, user: 'guest', binding: 'dav', id: '9001-8001', ...extra });
  run('enable');
  const device = 'a'.repeat(32);
  const imported = { device, chapter: '8001', tone: '12', positionMs: 30000, durationMs: 120000, updated: 7, clock: { [device]: 1 } };
  run('merge', { files: [{ device, books: { '9001': imported } }] });
  const start = run('checkpoint', { reason: 'start', position: 30000, duration: 100000 });
  assert.equal(start.position, 25000);
  assert.equal(start.fallback, true);
  assert.equal(run('resume').tone, '0');
});

test('show marks the chapter last heard and starts it where it was', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/directory/all_items/v': () => json(CATALOG_BODY),
      '/bookshelf/info': () => json({ code: 0, data: { book_shelf_info: [] } }),
      '/reader/book/progress': () =>
        json({ code: 0, data: [{ book_id: '9001', item_id: '8001', read_progress: 5000, read_timestamp: 1700000000 }] }),
    }),
  );
  const page = await plugin.show({ id: '9001', offset: 0 });
  assert.match(page.show.description, /上次听到 第一章 · 1:40/);
  const episode = page.episodes.find((item) => item.id === '9001-8001');
  // 900 字 ÷ 4.5 字/秒 = 200 秒，半程即 100 秒。
  assert.equal(episode.startAt, 100000);
  assert.equal(episode.resume, true);
  assert.equal(episode.name, '第一章');
  // 没听过的章不带续播点。
  assert.equal(page.episodes.find((item) => item.id === '9001-8002').startAt, undefined);
  assert.equal(page.episodes.find((item) => item.id === '9001-8002').resume, undefined);
});

test('suggest returns the service word list', async () => {
  const host = makeHost();
  const plugin = await load(
    host,
    makeFetch({ 'suggest/v1': () => json({ code: 0, data: { query_result: ['番茄畅听', '番茄面馆'] } }) }),
  );
  assert.deepEqual(await plugin.suggest({ query: 'fanqie' }), ['番茄畅听', '番茄面馆']);
});

test('stream spawns the decryptor and answers a file URL', async () => {
  const host = makeHost();
  host.spawned.length = 0;
  const plugin = await load(
    host,
    makeFetch({ '/audio/playinfo/': () => json(playinfoBody()) }),
  );
  // spawn 的返回由 makeHost 的 readLine 提供，这里覆写成本地需要的结果。
  const original = host.spawn;
  host.spawn = (program, args) => {
    const handle = original(program, args);
    handle.readLine = async () => JSON.stringify({ ok: true, bytes: 4321 });
    return handle;
  };
  const result = await plugin.stream({ id: '9001-8001' });
  assert.equal(result.url, 'file:///C:/plugin/data/audio/9001/8001.0.high.lc.m4a');
  assert.equal(result.type, 'm4a');
  assert.equal(result.size, 4321);
  assert.equal(host.spawned.at(-1).args.includes('--if-exists'), true);
  assert.equal(host.spawned.at(-1).args.includes('--transcode'), true);
});

test('stream surfaces a decryptor failure with its code', async () => {
  const host = makeHost();
  const plugin = await load(
    host,
    makeFetch({ '/audio/playinfo/': () => json(playinfoBody()) }),
  );
  host.spawn = () => ({
    write() {},
    closeStdin() {},
    kill() {},
    errorOutput: () => 'boom',
    readLine: async () => JSON.stringify({ ok: false, code: 'DOWNLOAD', message: '下载失败' }),
  });
  await assert.rejects(plugin.stream({ id: '9001-8001' }), (err) => {
    assert.equal(err.code, 'DOWNLOAD');
    return true;
  });
});

// 预取和播放会同时要同一章：只能跑一个解压器，否则半截缓存会被当成完成。
test('stream shares one decryptor run for concurrent requests', async () => {
  const host = makeHost();
  const plugin = await load(
    host,
    makeFetch({ '/audio/playinfo/': () => json(playinfoBody()) }),
  );
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let runs = 0;
  host.spawn = () => {
    runs++;
    return {
      write() {},
      closeStdin() {},
      kill() {},
      errorOutput: () => '',
      readLine: async () => {
        await gate;
        return JSON.stringify({ ok: true, bytes: 4321 });
      },
    };
  };
  const first = plugin.stream({ id: '9001-8001' });
  const second = plugin.stream({ id: '9001-8001' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runs, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.url, b.url);
  assert.equal(runs, 1);
});

test('lyrics turns speech_text into LRC', async () => {
  const host = makeHost();
  const speech = {
    code: 0,
    data: { speech_text: '[2310,0]<2310,0,0>第一句\n[61230,0]<61230,0,0>第二句' },
  };
  const plugin = await load(host, makeFetch({ 'speech/text/v1': () => json(speech) }));
  const result = await plugin.lyrics({ id: '9001-8001' });
  assert.equal(result.lrc, '[00:02.31]第一句\n[01:01.23]第二句');
});

// timepoint 给出音频毫秒与段落坐标的对应，按它切句直接就是对齐的歌词。
test('time point LRC cuts paragraphs by the audio alignment', async () => {
  const { timePointLRC } = await import(new URL('../src/lrc.js', import.meta.url).href);
  const paragraphs = ['第一句', '第二句', '第三句'];
  const points = [
    { is_title: true, start_time: 0, start_para: 10000, start_para_off: 0, end_para: 10000, end_para_off: 2 },
    { start_time: 1000, end_time: 3000, start_para: 0, start_para_off: 0, end_para: 0, end_para_off: 3 },
    { start_time: 3000, end_time: 5000, start_para: 1, start_para_off: 0, end_para: 2, end_para_off: 2 },
  ];
  assert.equal(timePointLRC(points, paragraphs), '[00:01.00]第一句\n[00:03.00]第二句第三');
  assert.equal(timePointLRC([], paragraphs), '');
  assert.equal(timePointLRC([{ start_time: 0, start_para: 99, end_para: 99 }], paragraphs), '');
});

// 文字版没有官方字幕，正文按字数比例铺满真实时长，生成估算时间轴。
test('estimated LRC spreads the chapter text over the duration', async () => {
  const { estimatedLRC } = await import(new URL('../src/lrc.js', import.meta.url).href);
  assert.equal(estimatedLRC(['一二三四', '  五六  '], 60000), '[00:00.00]一二三四\n[00:40.00]五六');
  // 逗号停顿折算后，「你好，世界」权重 5.5，比「再见」的 2 多占时间。
  assert.equal(estimatedLRC(['你好，世界', '再见'], 60000), '[00:00.00]你好，世界\n[00:44.00]再见');
  assert.equal(estimatedLRC([], 60000), '');
  assert.equal(estimatedLRC(['正文'], 0), '');
});

test('a throttled empty body retries with a fresh device', async () => {
  const host = makeHost();
  let calls = 0;
  const plugin = await load(host, async (url) => {
    const text = String(url);
    if (text.includes('/service/2/device_register/')) {
      calls++;
      return json({ device_id_str: String(1000 + calls), install_id_str: String(2000 + calls) });
    }
    if (calls === 1) return new Response('', { status: 200 }); // 第一次：被限流的空 body
    return json(SEARCH_BODY);
  });
  const result = await plugin.search({ query: '测试', kind: 'shows', offset: 0 });
  assert.equal(result.shows.length, 1);
  assert.equal(calls, 2);
});

// ── v0.2：登录、书架与进度 ────────────────────────────────────────────

const WEB_COOKIE = 'sessionid=abc123; passport_csrf_token=csrf456';
const USER_INFO = { code: 0, data: { id: 42, name: '番茄用户', avatar: 'https://img.example/avatar.jpg' } };
const SHELF_INFO = {
  code: 0,
  data: { book_shelf_info: [{ book_id: '7056', group_id: '', add_shelf_time: 1 }] },
};
const SHELF_DETAIL = {
  code: 0,
  data: {
    detail_list: [
      {
        book_id: '7056',
        book_name: '听书版遮天',
        item_show_title: '第 5 章 雨夜',
        thumb_url: 'https://img.example/shelf.jpg',
        abstract: '书架简介',
        serial_count: 1104,
      },
    ],
  },
};
// 目录接口按书返回：7056 的章节要和书架里的 item_show_title 对得上，
// 否则继续收听会拿错书的章名（用 CATALOG_BODY 兜底的是别的书）。
const SHELF_CATALOG = {
  code: 0,
  data: {
    book_info: { book_id: '7056', book_name: '听书版遮天', author: '作者乙' },
    item_data_list: [{ item_id: '8001', title: '第 5 章 雨夜', chapter_word_number: 900 }],
  },
};
// 书架那本书的目录：普通书 7056，对应的听书版是 7002。
const SHELF_PLAIN_CATALOG = {
  code: 0,
  data: {
    book_info: {
      book_id: '7056',
      book_name: '普通书名',
      book_type: '0',
      is_ebook: '1',
      related_audio_bookids: '[7002]',
    },
    item_data_list: [{ item_id: '8001', title: '第1章 普通', chapter_word_number: 900 }],
  },
};
// 同一部作品的两版：文字版（TTS）和音频版，书号、章节各自独立，不再互相映射。
const TEXT_CATALOG = {
  code: 0,
  data: {
    book_info: {
      book_id: '7001',
      book_name: '文字版',
      book_type: '0',
      is_ebook: '1',
      original_book_name: '音频版',
      related_audio_bookids: '[7002]',
    },
    item_data_list: [
      { item_id: '8001', title: '第1章 甲', chapter_word_number: 900 },
      { item_id: '8002', title: '第2章 乙', chapter_word_number: 900 },
    ],
  },
};
const AUDIO_CATALOG = {
  code: 0,
  data: {
    book_info: { book_id: '7002', book_name: '音频版', book_type: '1', author: '作者丙' },
    item_data_list: [
      { item_id: '9001', title: '001集 甲', chapter_word_number: 900 },
      { item_id: '9002', title: '002集 甲', chapter_word_number: 900 },
      { item_id: '9003', title: '003集 乙', chapter_word_number: 900 },
    ],
  },
};
const READ_PROGRESS = {
  code: 0,
  data: [{ book_id: '7056', item_id: '8001', index: 4, read_timestamp: 1700000000 }],
};

const BOOKMALL_BODY = {
  code: 0,
  data: {
    tab_item: [
      {
        cell_data: [
          {
            book_data: [
              {
                book_id: '9001',
                book_name: '测试有声书',
                author: '作者甲',
                thumb_url: 'https://img.example/cover.jpg',
                // 电台直接拿首章 id 拼曲目，不再逐本查目录。
                first_chapter_item_id: '8001',
              },
            ],
          },
        ],
      },
    ],
  },
};

function signedHost(overrides = {}) {
  const host = makeHost(overrides);
  host.storage.set('fanqie.web.cookie', WEB_COOKIE);
  host.storage.set('fanqie.user', '42');
  return host;
}

test('signIn keeps the web cookie and answers the account', async () => {
  const host = makeHost({ webSignIn: async () => ({ cookie: WEB_COOKIE }) });
  const plugin = await load(host, makeFetch({ '/api/user/info/v2': () => json(USER_INFO) }));
  const account = await plugin.signIn();
  assert.equal(account.name, '番茄用户');
  assert.equal(account.id, '42');
  assert.equal(host.storage.get('fanqie.web.cookie'), WEB_COOKIE);
});

test('listening keeps long user IDs, scopes migration and stops official updates', async () => {
  const host = signedHost();
  host.storage.set('fanqie.progress', { books: { '9001': { itemId: '8001', position: 7500, title: '第一章' } }, order: ['9001'] });
  const calls = [];
  const plugin = await load(host, async (url) => {
    calls.push(String(url));
    return new Response('{"code":0,"data":{"id":7321234567891234567}}');
  });
  const user = (await plugin.account()).id;
  assert.equal(user, '7321234567891234567');
  const run = (op, extra = {}) => plugin.listening({ op, user, binding: 'dav', ...extra });
  assert.equal(run('status').legacy, 1);
  assert.throws(() => run('enable'));
  run('enable', { legacy: 'import' });
  assert.equal(run('resume', { id: '9001-8001' }).queue[0].startAt, 7500);
  run('checkpoint', { id: '9001-8001', position: 0, reason: 'seek' });
  await plugin.played({ id: '9001-8001' });
  await plugin.progress({ id: '9001-8001', position: 60000 });
  await plugin.stopped({ id: '9001-8001', position: 9000, duration: 120000 });
  assert.equal(calls.length, 1);
  assert.equal(run('merge').file.books['9001'].positionMs, 0);
  await plugin.signOut();
  assert.equal(run('status').user, 'guest');
  assert.equal(run('status').legacy, 0);
  assert.throws(() => run('merge'));
  run('enable', { user: 'guest' });
  assert.deepEqual(run('merge', { user: 'guest' }).file.books, {});
});

// 开启同步后，即使从没听过这本书，详情页也要能列出章节。
test('show lists chapters with listening sync enabled and no history', async () => {
  const plugin = await load(makeHost(), makeFetch({ '/directory/all_items/v': () => json(CATALOG_BODY) }));
  plugin.listening({ op: 'enable', user: 'guest', binding: 'dav' });
  const page = await plugin.show({ id: '9001' });
  assert.deepEqual(page.episodes.map((episode) => episode.id), ['9001-8001', '9001-8002']);
  assert.ok(!page.episodes.some((episode) => episode.resume));
});

test('audiobook isolates legacy history without enabling sync or reading the shelf', async () => {
  const host = makeHost();
  host.storage.set('fanqie.progress', { books: { '9001': { itemId: '8002', title: '旧书', position: 7000, at: 9 } }, order: ['9001'] });
  const plugin = await load(host, makeFetch({}));
  const run = (op, extra = {}) => plugin.listening({ op, user: 'guest', binding: '', ...extra });
  assert.equal(run('status').latest, null);
  assert.equal(run('claim', { legacy: 'import' }).latest.startAt, 7000);
  assert.equal(run('status').legacy, 0);
  assert.equal(run('status').binding, '');
  run('checkpoint', { id: '9002-111', reason: 'pause', position: 12345 });
  assert.equal(run('status').latest.id, '9002-111');
  host.storage.set('fanqie.web.cookie', WEB_COOKIE);
  host.storage.set('fanqie.user', '42');
  assert.equal(run('status').latest, null);
  assert.throws(() => run('checkpoint', { id: '9002-111', position: 1 }));
});

test('audiobook checks the full catalog again after the last chapter', async () => {
  const body = structuredClone(CATALOG_BODY);
  const items = body.data.item_data_list;
  for (let i = 2; i < 100; i++) items.push({ item_id: String(8001 + i), title: String(i + 1) });
  const plugin = await load(makeHost(), makeFetch({ '/directory/all_items/v': () => json(body) }));
  const req = { user: 'guest', id: '9001-8100', finished: true };
  assert.equal((await plugin.audiobook(req)).end, true);
  items.push({ item_id: '8101', title: '更新' });
  const updated = await plugin.audiobook(req);
  assert.equal(updated.queue[updated.index].id, '9001-8101');
  assert.equal((await plugin.audiobook({ ...req, id: '9001-8888' })).missing, true);
  const result = plugin.listening({ op: 'checkpoint', user: 'guest', binding: '', id: '9001-8101', reason: 'finish', duration: 5000 });
  assert.equal(result.latest.finished, true);
  assert.equal(result.latest.startAt, 5000);
});

test('listening follows a remote chapter, keeps one mark per book', async () => {
  const host = makeHost();
  host.storage.set('fanqie.progress', { books: { '9001': { itemId: '8001', position: 777 } }, order: ['9001'] });
  const plugin = await load(host, makeFetch({ '/directory/all_items/v': () => json(CATALOG_BODY) }));
  const run = (op, extra = {}) => plugin.listening({ op, user: 'guest', binding: 'dav', id: '9001-8001', ...extra });
  const local = run('enable', { legacy: 'keep' }).device;
  assert.deepEqual(run('merge').file.books, {});
  const device = 'a'.repeat(32);
  const mark = { device, chapter: '8002', tone: '12', positionMs: 63817, durationMs: 112000, updated: 7, clock: { [device]: 1 } };
  const merge = (m, extra = {}) => run('merge', { files: [{ device, books: { '9001': m } }], ...extra });
  merge(mark);
  const page = await plugin.browse({ page: 'history' });
  assert.equal(page.sections[0].tracks[0].name, '第二章');
  const resume = run('resume');
  assert.equal(resume.queue[0].id, '9001-8002');
  assert.equal(resume.queue[0].startAt, 63817);
  assert.equal(resume.tone, '12');
  // 详情页应直接标出合并后的续听点，不再读取已移除的冲突列表。
  const detail = await plugin.show({ id: '9001' });
  const resumed = detail.episodes.filter((episode) => episode.resume);
  assert.deepEqual(resumed.map((episode) => [episode.id, episode.startAt]), [['9001-8002', 63817]]);
  // 本机暂停写了一条更新的记录：最新者胜，文件里就是本机这条，不再有冲突选择。
  run('checkpoint', { position: 1300, duration: 120000, reason: 'pause' });
  assert.equal(merge(mark).file.books['9001'].positionMs, 1300);
  assert.equal(merge(mark).file.books['9001'].clock[device], 1);

  // 远端又更新到 69000，且这本正在播：给出 follow，宿主据此换章定位。
  const second = { ...mark, positionMs: 69000, updated: Date.now() + 1000, clock: { [device]: 2 } };
  const followed = merge(second, { playing: '9001' });
  assert.deepEqual(followed.follow, { book: '9001', mark: second });
  // 胜出的是远端记录，本机这份同名记录被替换，文件里暂时没有这本书；续听位置按最新的走。
  assert.equal(run('status').marks['9001'].positionMs, 69000);
  assert.doesNotMatch(JSON.stringify(followed.file), /第一章|第二章|测试有声书|cookie|title|cover/);
  assert.equal(run('resume').queue[0].startAt, 69000);
  assert.equal(run('resume').queue[0].id, '9001-8002');
});
test('account stays null without a cookie', async () => {
  const plugin = await load(makeHost(), makeFetch({}));
  assert.equal(await plugin.account(), null);
});

test('shelf browse maps bookshelf details into shows with progress', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/bookshelf/info': () => json(SHELF_INFO),
      '/bookshelf/multidetail': () => json(SHELF_DETAIL),
      // 详情接口返回普通书信息，书架应优先用它而不是 multidetail 的听书版字段。
      '/bookapi/detail/v': () =>
        json({
          code: 0,
          data: { book_name: '普通版书名', thumb_url: 'https://img.example/text.jpg', book_abstract_v2: '普通版简介' },
        }),
      '/reader/book/progress': () => json(READ_PROGRESS),
    }),
  );
  const page = await plugin.browse({ page: 'shelf' });
  const show = page.sections[0].shows[0];
  assert.equal(show.id, '7056');
  assert.equal(show.name, '普通版书名');
  assert.equal(show.imageUrl, 'https://img.example/text.jpg');
  assert.match(show.description, /第 5 章/);
});

test('shelf browse falls back to multidetail when the detail lookup fails', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/bookshelf/info': () => json(SHELF_INFO),
      '/bookshelf/multidetail': () => json(SHELF_DETAIL),
      '/reader/book/progress': () => json(READ_PROGRESS),
    }),
  );
  const page = await plugin.browse({ page: 'shelf' });
  const show = page.sections[0].shows[0];
  assert.equal(show.name, '听书版遮天');
  assert.equal(show.imageUrl, 'https://img.example/shelf.jpg');
});

test('shelf browse asks to sign in without a cookie', async () => {
  const plugin = await load(makeHost(), makeFetch({}));
  const page = await plugin.browse({ page: 'shelf' });
  assert.match(page.sections[0].empty, /登录/);
});

test('history browse lists every book with progress', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/reader/book/progress': () =>
        json({ code: 0, data: [{ book_id: '9001', item_id: '8002', read_progress: 5000, read_timestamp: 1700000000 }] }),
      '/directory/all_items/v': () => json(CATALOG_BODY),
    }),
  );
  const page = await plugin.browse({ page: 'history' });
  assert.equal(page.title, '历史记录');
  const track = page.sections[0].tracks[0];
  assert.equal(track.id, '9001-8002');
  assert.equal(track.name, '第二章');
  // 5000/10000 × 450 字 ÷ 4.5 字/秒 = 50 秒
  assert.equal(track.startAt, 50000);
  // 从历史直接开播时播放页也要有简介，不能只有续播时间。
  assert.match(track.description, /评分 9\.1/);
});

test('history plays a text book in its own TTS version', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/directory/all_items/v': (url) =>
        json(String(url).includes('book_id=7001') ? TEXT_CATALOG : AUDIO_CATALOG),
      '/reader/book/progress': () =>
        json({
          code: 0,
          data: [{ book_id: '7001', item_id: '8002', read_progress: 5000, read_timestamp: 1700000000 }],
        }),
    }),
  );
  const page = await plugin.browse({ page: 'history' });
  const tracks = page.sections[0].tracks;
  assert.equal(tracks.length, 1);
  const track = tracks[0];
  // 历史按进度所属的版本播：普通书留在自己的书号和章节上，不映射到听书版。
  assert.equal(track.id, '7001-8002');
  assert.equal(track.showId, '7001');
  assert.equal(track.name, '第2章 乙');
  assert.equal(track.album.name, '文字版');
  // 章内万分比按本章字数换算：900 字 ≈ 200 秒，半程 100 秒。
  assert.equal(track.startAt, 100000);
});

test('my listening lists the shelf as audio books, history keeps every book', async () => {
  // 书架条目是普通书书号，听书版书号从普通书目录的 related_audio_bookids 里拿。
  const plainShelf = {
    code: 0,
    data: {
      book_info: {
        book_id: '7056',
        book_name: '普通书名',
        book_type: '0',
        is_ebook: '1',
        related_audio_bookids: '[7002]',
      },
      item_data_list: [{ item_id: '8001', title: '第1章 普通', chapter_word_number: 900 }],
    },
  };
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/bookshelf/info': () => json(SHELF_INFO),
      '/bookshelf/multidetail': () => json(SHELF_DETAIL),
      '/reader/book/progress': () =>
        json({
          code: 0,
          data: [
            { book_id: '6001', item_id: '6002', read_progress: 5000, read_timestamp: 1700000000 },
            { book_id: '7001', item_id: '8001', read_progress: 5000, read_timestamp: 1700000000 },
          ],
        }),
      '/directory/all_items/v': (url) =>
        json(String(url).includes('book_id=7002') ? AUDIO_CATALOG : plainShelf),
    }),
  );
  const listen = await plugin.browse({ page: 'listen' });
  assert.equal(listen.title, '我的听书');
  const shows = listen.sections[0].shows;
  // 我的听书列听书版书号，点开就是真人录音的集数，不是普通书的章节。
  assert.equal(shows.length, 1);
  assert.equal(shows[0].id, '7002');
  assert.equal(shows[0].name, '音频版');
  assert.equal(shows[0].episodeCount, 3);
  const history = await plugin.browse({ page: 'history' });
  assert.equal(history.title, '历史记录');
  // 普通书和听书版各留各的进度，不合并、也不换版本。
  assert.equal(history.sections[0].tracks.length, 2);
});

test('my listening asks to sign in without a cookie', async () => {
  const plugin = await load(makeHost(), makeFetch({}));
  const page = await plugin.browse({ page: 'listen' });
  assert.match(page.sections[0].empty, /登录/);
});

test('history browse asks to sign in without a cookie', async () => {
  const plugin = await load(makeHost(), makeFetch({}));
  const page = await plugin.browse({ page: 'history' });
  assert.match(page.sections[0].empty, /登录/);
});

test('subscribeShow writes the book to the shelf', async () => {
  const calls = [];
  const plugin = await load(signedHost(), async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return json({ code: 0, data: {} });
  });
  await plugin.subscribeShow({ id: '7056', on: true });
  assert.match(calls[0].url, /bookshelf\/add/);
  assert.equal(calls[0].init.headers.cookie, WEB_COOKIE);
  assert.equal(calls[0].init.headers['x-secsdk-csrf-token'], 'csrf456');
  assert.equal(JSON.parse(calls[0].init.body).identify_data[0].book_id, '7056');

  await plugin.subscribeShow({ id: '7056', on: false });
  assert.match(calls[1].url, /bookshelf\/delete/);
  // 实测删除必须带版本 query，且听书版 book_type=1（0 会 PARAM_INVALID）。
  assert.match(calls[1].url, /aid=1967/);
  assert.match(calls[1].url, /version_code=57700/);
  assert.equal(JSON.parse(calls[1].init.body).identify_data[0].book_type, 1);
  assert.equal(JSON.parse(calls[1].init.body).identify_data[0].remove_type, 1);
});

test('isLiked marks the shelf book and its audio version', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/bookshelf/info': () => json(SHELF_INFO),
      '/bookshelf/multidetail': () => json(SHELF_DETAIL),
      '/directory/all_items/v': (url) =>
        json(String(url).includes('book_id=7002') ? AUDIO_CATALOG : SHELF_PLAIN_CATALOG),
    }),
  );
  const liked = await plugin.isLiked({ ids: ['7056-8001', '7002-9001', '7002-9999', '9999-1'] });
  assert.equal(liked['7056-8001'], true);
  // 听书版是另一本书号，但同一部作品在书架里，听书章节的红心也要亮。
  assert.equal(liked['7002-9001'], true);
  assert.equal(liked['7002-9999'], true);
  assert.equal(liked['9999-1'], false);
});

test('liking an audio chapter writes its plain book to the shelf', async () => {
  const calls = [];
  const plugin = await load(signedHost(), async (url, init = {}) => {
    const text = String(url);
    calls.push({ url: text, init });
    if (text.includes('/service/2/device_register/')) {
      return json({ device_id_str: '1001', install_id_str: '2002' });
    }
    if (text.includes('/bookshelf/info')) return json(SHELF_INFO);
    if (text.includes('/bookshelf/multidetail')) return json(SHELF_DETAIL);
    if (text.includes('/directory/all_items/v')) {
      return json(text.includes('book_id=7002') ? AUDIO_CATALOG : SHELF_PLAIN_CATALOG);
    }
    return json({ code: 0, data: {} });
  });
  await plugin.likeEpisode({ id: '7002-9001', on: true });
  const add = calls.find((call) => call.url.includes('bookshelf/add'));
  assert.ok(add);
  assert.equal(JSON.parse(add.init.body).identify_data[0].book_id, '7056');

  await plugin.like({ id: '7002-9001', on: false });
  const del = calls.find((call) => call.url.includes('bookshelf/delete'));
  assert.ok(del);
  assert.equal(JSON.parse(del.init.body).identify_data[0].book_id, '7056');
});

test('liked lists shelf books as their listening chapters', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/bookshelf/info': () => json(SHELF_INFO),
      '/bookshelf/multidetail': () => json(SHELF_DETAIL),
      '/directory/all_items/v': (url) =>
        json(String(url).includes('book_id=7002') ? AUDIO_CATALOG : SHELF_PLAIN_CATALOG),
    }),
  );
  const page = await plugin.liked({ offset: 0 });
  assert.equal(page.tracks.length, 1);
  assert.equal(page.tracks[0].id, '7002-9001');
  assert.equal(page.tracks[0].showId, '7002');
  assert.equal(page.tracks[0].name, '001集 甲');
  assert.equal(page.tracks[0].album.name, '音频版');
  assert.equal(page.more, false);
});

test('liked stays empty without a cookie', async () => {
  const plugin = await load(makeHost(), makeFetch({}));
  assert.deepEqual(await plugin.liked({ offset: 0 }), { tracks: [], more: false });
});

test('stopped reports progress with index 0 once signed in', async () => {  let reported = '';
  let method = '';
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/directory/all_items/v': () => json(CATALOG_BODY),
      update_progress: (url, init = {}) => {
        reported = String(url);
        method = init.method || 'GET';
        return json({ code: 0 });
      },
    }),
  );
  await plugin.stopped({ id: '9001-8002', heard: 5000, duration: 9000, finished: false });
  assert.match(reported, /book_id=9001/);
  assert.match(reported, /item_id=8002/);
  // 实测官方 App 上报的 index 恒为 0（章内段/页序号），不是章节序号。
  assert.match(reported, /index=0/);
  // 官方上报必须是 POST；GET 会落到网页 404。
  assert.equal(method, 'POST');
  // 官方 read_progress 是章内万分比：5 秒 / 9 秒 ≈ 5556。
  assert.match(reported, /read_progress=5556/);
  assert.match(reported, /read_timestamp=\d+/);
});

test('progress keeps the official position following the play', async () => {
  const host = signedHost();
  host.storage.set('fanqie.listening.42.history', {
    books: { '9001': { itemId: '8001', title: '第一章', bookName: '测试有声书', position: 0, duration: 200000, at: 1 } },
    order: ['9001'],
  });
  let reported = '';
  const plugin = await load(
    host,
    makeFetch({
      '/directory/all_items/v': () => json(CATALOG_BODY),
      update_progress: (url) => {
        reported = String(url);
        return json({ code: 0 });
      },
    }),
  );
  await plugin.progress({ id: '9001-8001', position: 60000 });
  // 60 秒 / 200 秒 = 30% → 3000；本地也同步到这一秒。
  assert.match(reported, /read_progress=3000/);
  assert.equal(host.storage.get('fanqie.listening.42.history').books['9001'].position, 60000);
});

test('the newer official position wins over the local one', async () => {
  const host = signedHost();
  const now = Math.floor(Date.now() / 1000) + 10;
  host.storage.set('fanqie.listening.42.history', {
    books: { '7056': { itemId: '8001', title: '第 5 章 雨夜', bookName: '书架小说', position: 600000, duration: 0, at: Date.now() - 60000 } },
    order: ['7056'],
  });
  const plugin = await load(
    host,
    makeFetch({
      '/bookmall/tab/v': () => json(BOOKMALL_BODY),
      '/bookshelf/info': () => json(SHELF_INFO),
      '/bookshelf/multidetail': () => json(SHELF_DETAIL),
      // 章节字数用来估算章长：900 字 / 4.5 ≈ 200 秒。
      '/directory/all_items/v': () => json(CATALOG_BODY),
      // 官方刚在别处读到章内 900/9999 ≈ 9%，目录估算本章 200 秒。
      '/reader/book/progress': () =>
        json({ code: 0, data: [{ book_id: '7056', item_id: '8001', read_progress: 900, read_timestamp: now }] }),
    }),
  );
  const page = await plugin.browse({ page: 'history' });
  const track = page.sections[0].tracks[0];
  assert.equal(track.startAt, 18000);
  assert.match(track.description, /^上次听到 0:18\n评分 9\.1/);
});

test('a newer local position beats an older official one', async () => {
  const host = signedHost();
  host.storage.set('fanqie.listening.42.history', {
    books: { '7056': { itemId: '8001', title: '第 5 章 雨夜', bookName: '书架小说', position: 600000, duration: 0, at: Date.now() - 60000 } },
    order: ['7056'],
  });
  const plugin = await load(
    host,
    makeFetch({
      '/bookmall/tab/v': () => json(BOOKMALL_BODY),
      '/bookshelf/info': () => json(SHELF_INFO),
      '/bookshelf/multidetail': () => json(SHELF_DETAIL),
      '/reader/book/progress': () => json(READ_PROGRESS),
    }),
  );
  const page = await plugin.browse({ page: 'history' });
  const track = page.sections[0].tracks[0];
  assert.equal(track.startAt, 600000);
});

// 官方进度可能是在手机上读书读到的另一章：本地有收听记录时不能换章。
test('official progress in another chapter does not move the local listening chapter', async () => {
  const host = signedHost();
  host.storage.set('fanqie.listening.42.history', {
    books: { '9001': { itemId: '8001', title: '第一章', bookName: '测试有声书', position: 120000, duration: 200000, at: Date.now() - 60000 } },
    order: ['9001'],
  });
  const plugin = await load(
    host,
    makeFetch({
      '/directory/all_items/v': () => json(CATALOG_BODY),
      // 官方在另一章（8002）、时间更新。
      '/reader/book/progress': () =>
        json({ code: 0, data: [{ book_id: '9001', item_id: '8002', read_progress: 5000, read_timestamp: Math.floor(Date.now() / 1000) }] }),
    }),
  );
  const page = await plugin.show({ id: '9001' });
  const first = page.episodes.find((episode) => episode.id === '9001-8001');
  const second = page.episodes.find((episode) => episode.id === '9001-8002');
  // 续播点留在本地那一章，位置也用本地秒数。
  assert.equal(first.resume, true);
  assert.equal(first.startAt, 120000);
  assert.equal(second.resume, undefined);
  assert.match(page.show.description, /^上次听到 第一章 · 2:00/);
  // 历史记录同样保留本地那一章。
  const history = await plugin.browse({ page: 'history' });
  assert.equal(history.sections[0].tracks[0].id, '9001-8001');
});

// 从「继续收听」直接开播没有详情页，本地进度也要补上简介供播放页显示。
test('local progress keeps the book intro for the player About tab', async () => {
  const host = makeHost();
  host.storage.set('fanqie.listening.guest.history', {
    books: { '9001': { itemId: '8001', title: '第一章', bookName: '测试有声书', position: 1000, duration: 0, at: 1 } },
    order: ['9001'],
  });
  const plugin = await load(host, makeFetch({ '/directory/all_items/v': () => json(CATALOG_BODY) }));
  await plugin.progress({ id: '9001-8001', position: 2000 });
  assert.match(host.storage.get('fanqie.listening.guest.history').books['9001'].intro, /评分 9\.1/);
});

test('stopped does nothing without a cookie', async () => {
  const urls = [];
  const plugin = await load(makeHost(), async (url) => {
    urls.push(String(url));
    return json(CATALOG_BODY);
  });
  await plugin.stopped({ id: '9001-8002', heard: 5000, duration: 9000, finished: false });
  // 本地记位置可以补拉目录，但不能向番茄回传进度。
  assert.equal(urls.some((url) => url.includes('update_progress') || url.includes('/reader/book/progress')), false);
});

test('stopped remembers the second and history offers to continue', async () => {
  const host = signedHost();
  const plugin = await load(
    host,
    makeFetch({
      '/directory/all_items/v': () => json(CATALOG_BODY),
      '/bookmall/tab/v': () => json(BOOKMALL_BODY),
      '/bookshelf/info': () => json(SHELF_INFO),
      '/bookshelf/multidetail': () => json(SHELF_DETAIL),
      '/reader/book/progress': () => json(READ_PROGRESS),
      update_progress: () => json({ code: 0 }),
    }),
  );
  await plugin.show({ id: '9001', offset: 0 });
  await plugin.stopped({
    id: '9001-8001',
    heard: 30000,
    duration: 200000,
    position: 120000,
    finished: false,
  });
  const home = await plugin.browse({ page: 'home' });
  // 首页不再放继续收听大卡，信息都在历史记录页。
  assert.equal(home.sections.some((section) => section.title === '继续收听'), false);
  const page = await plugin.browse({ page: 'history' });
  const tracks = page.sections[0].tracks;
  // 本地这条带秒数排最前，官方进度的另一本补在后面。
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].id, '9001-8001');
  assert.equal(tracks[0].startAt, 120000);
  assert.equal(tracks[0].album.name, '测试有声书');
  // 列表副标题给上次听到的位置，并带上书的简介供播放页使用。
  assert.match(tracks[0].description, /^上次听到 2:00\n评分 9\.1/);
  // 宿主没给总长时按目录字数估算，列表才不是 0:00。
  assert.equal(tracks[0].duration, 200000);
  assert.equal(tracks[1].id, '7056-8001');
});

test('history shows official progress when nothing is local', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/directory/all_items/v': (url) =>
        json(String(url).includes('book_id=7056') ? SHELF_CATALOG : CATALOG_BODY),
      '/bookmall/tab/v': () => json(BOOKMALL_BODY),
      '/bookshelf/info': () => json(SHELF_INFO),
      '/bookshelf/multidetail': () => json(SHELF_DETAIL),
      '/reader/book/progress': () => json(READ_PROGRESS),
    }),
  );
  const page = await plugin.browse({ page: 'history' });
  const tracks = page.sections[0].tracks;
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].id, '7056-8001');
  assert.equal(tracks[0].name, '第 5 章 雨夜');
  assert.equal(tracks[0].album.name, '听书版遮天');
  // 官方条目本身没有总长，按目录字数补，列表不再显示 0:00。
  assert.equal(tracks[0].duration, 200000);
});

test('a finished chapter moves the listening point to the next one', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({
      '/directory/all_items/v': () => json(CATALOG_BODY),
      '/bookmall/tab/v': () => json(BOOKMALL_BODY),
    }),
  );
  await plugin.show({ id: '9001', offset: 0 });
  await plugin.stopped({
    id: '9001-8001',
    heard: 200000,
    duration: 200000,
    position: 200000,
    finished: true,
  });
  const page = await plugin.browse({ page: 'history' });
  const track = page.sections[0].tracks[0];
  assert.equal(track.id, '9001-8002');
  assert.equal(track.startAt, 0);
});

test('show keeps a text book in its own TTS chapters', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/directory/all_items/v': (url) =>
        json(String(url).includes('book_id=7001') ? TEXT_CATALOG : AUDIO_CATALOG),
      '/bookshelf/info': () => json({ code: 0, data: { book_shelf_info: [] } }),
      '/reader/book/progress': () =>
        json({ code: 0, data: [{ book_id: '7001', item_id: '8002', read_progress: 5000, read_timestamp: 1700000000 }] }),
    }),
  );
  const page = await plugin.show({ id: '7001', offset: 0 });
  // 普通书列自己的 TTS 章节，章节 id 和书号都不换成听书版。
  assert.equal(page.show.name, '文字版');
  assert.equal(page.episodes.length, 2);
  assert.equal(page.episodes[0].id, '7001-8001');
  const resume = page.episodes.find((episode) => episode.resume);
  assert.equal(resume.id, '7001-8002');
  assert.equal(resume.name, '第2章 乙');
  assert.equal(resume.startAt, 100000);
});

test('show marks a book already on the shelf', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/directory/all_items/v': () => json(CATALOG_BODY),
      '/bookshelf/info': () =>
        json({ code: 0, data: { book_shelf_info: [{ book_id: '9001' }] } }),
    }),
  );
  const page = await plugin.show({ id: '9001', offset: 0 });
  assert.equal(page.show.subscribed, true);
});

test('show description carries score, size and update state', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({ '/directory/all_items/v': () => json(CATALOG_BODY) }),
  );
  const page = await plugin.show({ id: '9001', offset: 0 });
  const desc = page.show.description;
  assert.match(desc, /评分 9\.1/);
  assert.match(desc, /1\.2万人在读/);
  assert.match(desc, /45\.6 万字/);
  assert.match(desc, /已完结/);
  assert.match(desc, /最新：第 120 章 大结局/);
});

test('show offers related books without repeating itself', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({
      '/directory/all_items/v': () => json(CATALOG_BODY),
      '/bookmall/tab/v': () => json(BOOKMALL_BODY),
      '/search/tab/v': () =>
        json({
          code: 0,
          data: {
            search_tabs: [
              {
                tab_type: 2,
                data: [
                  {
                    book_data: [
                      { book_id: '9201', book_name: '同作者新书', author: '作者甲', thumb_url: 'https://img.example/b.jpg' },
                      { book_id: '9001', book_name: '测试有声书', author: '作者甲', thumb_url: 'https://img.example/cover.jpg' },
                    ],
                  },
                ],
              },
            ],
          },
        }),
    }),
  );
  const page = await plugin.show({ id: '9001', offset: 0 });
  // 同作者的书排前面，自己（9001）在搜索和书城里都要被排除掉。
  assert.deepEqual(page.related.map((show) => show.id), ['9201']);
  assert.equal(page.related[0].name, '同作者新书');
});

test('a book remembers its own voice, over the global default', async () => {
  const host = makeHost({ setting: (key) => (key === 'tone:9001' ? '4' : '0') });
  host.spawned.length = 0;
  const plugin = await load(
    host,
    makeFetch({ '/audio/playinfo/': () => json(playinfoBody()) }),
  );
  const original = host.spawn;
  host.spawn = (program, args) => {
    const handle = original(program, args);
    handle.readLine = async () => JSON.stringify({ ok: true, bytes: 4321 });
    return handle;
  };
  const result = await plugin.stream({ id: '9001-8001' });
  // 书级音色进缓存键，免得复用全局音色落下的文件。
  assert.equal(result.url, 'file:///C:/plugin/data/audio/9001/8001.4.high.lc.m4a');
});

test('a zero stop report does not erase the saved position', async () => {
  const host = makeHost();
  // 宿主起播瞬间可能报 0；同一章已有位置时不能被冲掉。
  host.storage.set('fanqie.listening.guest.history', {
    books: { '9001': { itemId: '8001', position: 42000, duration: 0, at: 1 } },
    order: ['9001'],
  });
  const plugin = await load(host, makeFetch({}));
  await plugin.stopped({ id: '9001-8001', heard: 3000, duration: 0, position: 0, finished: false });
  const saved = host.storage.get('fanqie.listening.guest.history');
  assert.equal(saved.books['9001'].position, 42000);
});

test('history hides a progress entry with no title or book name', async () => {
  const host = signedHost();
  host.storage.set('fanqie.listening.42.history', {
    books: { '9001': { itemId: '8001', title: '', bookName: '', position: 0, duration: 0, at: 1 } },
    order: ['9001'],
  });
  const plugin = await load(host, makeFetch({ '/reader/book/progress': () => json({ code: 0, data: [] }) }));
  const page = await plugin.browse({ page: 'history' });
  assert.equal(page.sections[0].empty, '还没有收听记录');
});

test('playing without a show page fills in chapter and book name', async () => {
  const host = makeHost();
  const plugin = await load(host, makeFetch({ '/directory/all_items/v': () => json(CATALOG_BODY) }));
  // 直接从「继续收听」开播时没有详情页缓存，played 要自己补目录。
  await plugin.played({ id: '9001-8001' });
  const saved = host.storage.get('fanqie.listening.guest.history').books['9001'];
  assert.equal(saved.title, '第一章');
  assert.equal(saved.bookName, '测试有声书');
});

test('an immediate stop with no listening keeps the saved position', async () => {
  const host = makeHost();
  host.storage.set('fanqie.listening.guest.history', {
    books: { '9001': { itemId: '8001', title: '第一章', position: 42000, duration: 0, at: 1 } },
    order: ['9001'],
  });
  const plugin = await load(host, makeFetch({}));
  // 点开续播后马上切走：heard 和 position 都是 0，不能拿它覆盖 42 秒。
  await plugin.stopped({ id: '9001-8001', heard: 0, duration: 0, position: 0, finished: false });
  const saved = host.storage.get('fanqie.listening.guest.history');
  assert.equal(saved.books['9001'].position, 42000);
});

test('commentsOf maps book reviews for the show page', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({
      '/reading/ugc/novel_comment/book/v1': () =>
        json({
          comment_cnt: 42,
          has_more: true,
          comment: [
            {
              comment_id: 'c1',
              text: '很好听',
              create_timestamp: 1700000000,
              digg_count: 7,
              user_digg: true,
              user_info: { user_name: '读者甲', user_avatar: 'https://img.example/a.jpg' },
            },
          ],
        }),
    }),
  );
  const page = await plugin.commentsOf({ kind: 'show', id: '9001', offset: 0 });
  assert.equal(page.total, 42);
  assert.equal(page.more, true);
  assert.deepEqual(
    {
      id: page.comments[0].id,
      author: page.comments[0].author,
      text: page.comments[0].text,
      likes: page.comments[0].likes,
      liked: page.comments[0].liked,
    },
    { id: 'c1', author: '读者甲', text: '很好听', likes: 7, liked: true },
  );
  assert.equal(page.comments[0].time, 1700000000000);
});

test('discover pages list the listening tabs with filters', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({ '/bookmall/tab/v': () => json(BOOKMALL_BODY) }),
  );
  const page = await plugin.browse({ page: 'discover:5' });
  assert.equal(page.title, '听书');
  assert.equal(page.sections.length, 1);
  assert.equal(page.sections[0].shows[0].name, '测试有声书');
  assert.equal(page.sections[0].filters.length, 4);
  assert.equal(page.sections[0].filters.find((f) => f.active).page, 'discover:5');
});

test('home shows the listening tabs one row at a time', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({ '/bookmall/tab/v': () => json(BOOKMALL_BODY) }),
  );
  const page = await plugin.browse({ page: 'home' });
  const titles = page.sections.map((section) => section.title);
  assert.deepEqual(titles, ['听书', '经典', '知识', '推荐']);
  assert.equal(page.sections[0].oneRow, true);
  assert.equal(page.sections[0].morePage, 'discover:5');
});

test('home ends with the web rank, which has its own page', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({
      '/bookmall/tab/v': () => json(BOOKMALL_BODY),
      '/api/rank/list': () => json(RANK_BODY),
    }),
  );
  const home = await plugin.browse({ page: 'home' });
  const rank = home.sections.find((section) => section.title === '榜单');
  assert.equal(rank.shows[0].name, '榜首小说');
  assert.equal(rank.morePage, 'rank');
  const page = await plugin.browse({ page: 'rank' });
  assert.equal(page.sections[0].shows[0].id, '9101');
  assert.equal(page.sections[0].oneRow, false);
});

test('a failed rank does not break home', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({ '/bookmall/tab/v': () => json(BOOKMALL_BODY) }),
  );
  // 未注册的 /api/rank/list 会抛错，首页应静默跳过榜单区块。
  const page = await plugin.browse({ page: 'home' });
  assert.equal(page.sections.some((section) => section.title === '榜单'), false);
});



// ── v0.4.4：评论区与漫游电台 ──────────────────────────────────────────

const COMMENT_BODY = {
  code: 0,
  data: {
    comment_cnt: 2,
    has_more: true,
    comment: [
      {
        comment_id: 'c1',
        text: '好听',
        create_timestamp: 1700000000,
        digg_count: 3,
        user_digg: true,
        user_info: { user_name: '读者甲', user_avatar: 'https://img.example/a.jpg' },
      },
    ],
  },
};

test('comments reads the book comments behind a chapter id', async () => {
  let asked = '';
  const plugin = await load(
    makeHost(),
    makeFetch({
      '/reading/ugc/novel_comment/book/v1': (url) => {
        asked = String(url);
        return json(COMMENT_BODY);
      },
    }),
  );
  const page = await plugin.comments({ trackId: '9001-8001', offset: 0 });
  // 章节 id 前面的书号才是评论归属；匿名也能读，查询参数缺一个就 101003。
  assert.match(asked, /book_id=9001/);
  assert.match(asked, /query_type=0/);
  assert.match(asked, /sort=create_time/);
  assert.equal(page.total, 2);
  assert.equal(page.more, true);
  assert.deepEqual(
    { id: page.comments[0].id, text: page.comments[0].text, likes: page.comments[0].likes, liked: page.comments[0].liked },
    { id: 'c1', text: '好听', likes: 3, liked: true },
  );
});

test('likeComment digs and undigs with the book id', async () => {
  const calls = [];
  const plugin = await load(signedHost(), async (url, init = {}) => {
    const text = String(url);
    calls.push({ url: text, init });
    if (text.includes('/service/2/device_register/')) {
      return json({ device_id_str: '1001', install_id_str: '2002' });
    }
    // 点赞接口成功时可能只回空 body，不能当失败。
    if (text.includes('novel_comment/digg')) return new Response('', { status: 200 });
    return json({ code: 0, data: {} });
  });
  await plugin.likeComment({ trackId: '9001-8001', commentId: 'c1', on: true });
  await plugin.likeComment({ trackId: '9001-8001', commentId: 'c1', on: false });
  const digg = calls.filter((call) => call.url.includes('novel_comment/digg'));
  assert.equal(digg.length, 2);
  assert.equal(digg[0].init.method, 'POST');
  assert.equal(digg[0].init.headers.cookie, WEB_COOKIE);
  // DiggActionType：1=赞，3=取消；target_type=1 是评论。
  assert.equal(JSON.parse(digg[0].init.body).digg_type, 1);
  assert.equal(JSON.parse(digg[1].init.body).digg_type, 3);
  assert.equal(JSON.parse(digg[0].init.body).target_type, 1);
  assert.equal(JSON.parse(digg[0].init.body).book_id, '9001');
});

test('likeComment asks to sign in without a cookie', async () => {
  const plugin = await load(makeHost(), makeFetch({}));
  await assert.rejects(
    () => plugin.likeComment({ trackId: '9001-8001', commentId: 'c1', on: true }),
    /登录/,
  );
});

test('postComment writes a book comment and answers it', async () => {
  let sent = null;
  const plugin = await load(signedHost(), async (url, init = {}) => {
    const text = String(url);
    if (text.includes('/service/2/device_register/')) {
      return json({ device_id_str: '1001', install_id_str: '2002' });
    }
    if (text.includes('novel_comment/add')) {
      sent = { url: text, body: JSON.parse(init.body) };
      return json({ code: 0, data: { comment_id: 'new1' } });
    }
    return json({ code: 0, data: {} });
  });
  const comment = await plugin.postComment({ trackId: '9001-8001', text: '  写点感想  ' });
  assert.equal(comment.id, 'new1');
  assert.equal(comment.text, '写点感想');
  assert.equal(sent.body.group_id, '9001');
  assert.equal(sent.body.group_type, 1);
  assert.equal(sent.body.commit_source, 1);
  assert.equal(sent.body.data_type, 2);
  assert.equal(sent.body.business_param.book_id, '9001');
  assert.equal(sent.body.text, '写点感想');
});

test('postComment rejects an empty comment before calling up', async () => {
  const plugin = await load(signedHost(), makeFetch({}));
  await assert.rejects(() => plugin.postComment({ trackId: '9001-8001', text: '   ' }), /不能为空/);
});

test('stations lists the bookmall tabs as radios', async () => {
  const plugin = await load(makeHost(), makeFetch({}));
  const list = await plugin.stations();
  assert.deepEqual(
    list.map((station) => station.id),
    ['tab:5', 'tab:11', 'tab:12', 'tab:2'],
  );
  assert.equal(list[0].name, '听书');
});

test('stations adds the author of the last listened book when signed in', async () => {
  const plugin = await load(
    signedHost(),
    makeFetch({
      '/reader/book/progress': () =>
        json({ code: 0, data: [{ book_id: '9001', item_id: '8001', read_timestamp: 1700000000 }] }),
      '/directory/all_items/v': () => json(CATALOG_BODY),
    }),
  );
  const list = await plugin.stations();
  const author = list.find((station) => station.id === 'author:9001');
  assert.ok(author);
  assert.match(author.name, /作者甲/);
});

test('stationNext turns a bookmall page into its first chapter', async () => {
  const plugin = await load(
    makeHost(),
    makeFetch({ '/bookmall/tab/v': () => json(BOOKMALL_BODY) }),
  );
  const tracks = await plugin.stationNext({ id: 'tab:5' });
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].id, '9001-8001');
  assert.equal(tracks[0].showId, '9001');
  assert.equal(tracks[0].name, '测试有声书');
  assert.equal(tracks[0].album.name, '测试有声书');
  // 同一本书在后续几页不再重复推。
  assert.equal((await plugin.stationNext({ id: 'tab:5' })).length, 0);
  // 书城各页轮完（8 页）后清空去重，从头再来一轮，续播不会永久卡住。
  let wrapped = 0;
  for (let i = 0; i < 7 && wrapped === 0; i += 1) wrapped = (await plugin.stationNext({ id: 'tab:5' })).length;
  assert.equal(wrapped, 1);
});

test('stationNext ignores unknown station ids', async () => {
  const plugin = await load(makeHost(), makeFetch({}));
  assert.deepEqual(await plugin.stationNext({ id: 'nope' }), []);
});
