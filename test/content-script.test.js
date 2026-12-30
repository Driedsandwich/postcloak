'use strict';

// content.js を、最小限の偽 DOM と偽 chrome の上で実際に走らせて確かめる。
//
// ここで確かめられるのは「同じ文脈へ2回読み込んだときの振る舞い」までで、
// Chrome が実際に既存タブへ入れ直したときの挙動そのものではない。
// 実ブラウザでの確認項目は SMOKE.md にある。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PARSER_SRC = fs.readFileSync(path.join(ROOT, 'post-url.js'), 'utf8');
const CONTENT_SRC = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');
// 古い側が自分の listener を外す直しより前の content.js（main の 646cca1 と同じ中身）。
// その版から更新したタブの動きを確かめるために使う。
// 名前を .js で終えないのは、test/ の下の .js を Node がテストとして走らせるため。
const CONTENT_BEFORE_FIX_SRC = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'content-before-reconnect-fix.js.txt'),
  'utf8'
);

function makeEl(tag) {
  return {
    tagName: tag.toUpperCase(),
    style: {},
    textContent: '',
    isConnected: false,
    parentElement: null,
    _attrs: {},
    setAttribute(key, value) {
      this._attrs[key] = value;
    },
    getAttribute(key) {
      return Object.prototype.hasOwnProperty.call(this._attrs, key) ? this._attrs[key] : null;
    },
    remove() {
      this.isConnected = false;
    },
  };
}

// <article> の中に「<time> を包むパーマリンク」が1本ある形だけを作る。
function makeArticle(href) {
  return makeArticleWithLinks([{ href, time: true }]);
}

// 文書順にリンクを置く。box は引用など、リンクを包む要素。
// 更新前の版も走らせるので、最初の1件を探す querySelector にも答える。
function makeArticleWithLinks(links) {
  const article = makeEl('article');
  article.contains = (el) => {
    for (; el; el = el.parentElement) {
      if (el === article) return true;
    }
    return false;
  };
  const els = links.map(({ href, time, box }) => {
    const a = makeEl('a');
    a.setAttribute('href', href);
    if (box) box.parentElement = article;
    a.parentElement = box || article;
    a.closest = (selector) => {
      for (let el = a; el; el = el.parentElement) {
        if (selector === 'article, [hidden]' &&
            (el.tagName === 'ARTICLE' || el.getAttribute('hidden') !== null)) return el;
        if (selector === 'div[role="link"]' &&
            el.tagName === 'DIV' && el.getAttribute('role') === 'link') return el;
      }
      return null;
    };
    a.querySelector = (selector) => {
      assert.equal(selector, 'time:not([hidden], [hidden] *)');
      return a._time || null;
    };
    if (time) {
      const t = makeEl('time');
      t.parentElement = a;
      t.closest = (sel) => (sel === 'a' ? a : null);
      a._time = t;
    }
    return a;
  });
  const isStatus = (a) => a.getAttribute('href').includes('/status/');
  article.querySelectorAll = (selector) => {
    assert.equal(selector, 'a[href*="/status/"]');
    return els.filter(isStatus);
  };
  article.querySelector = (selector) => {
    if (selector === 'a[href*="/status/"] time') {
      const a = els.find((el) => isStatus(el) && el._time);
      return a ? a._time : null;
    }
    if (selector === 'a[href*="/status/"]') return els.find(isStatus) || null;
    throw new Error(`偽 DOM が知らないセレクタ: ${selector}`);
  };
  return article;
}

// 本物の DOM と同じく、呼び出しの途中で外された listener は（まだ呼ばれていなければ）呼ばない。
function dispatch(domListeners, type, event) {
  for (const l of [...domListeners]) {
    if (l.type === type && domListeners.includes(l)) l.fn(event);
  }
}

// shareWith に別の harness を渡すと、その文書（DOM と listener の一覧）を共有し、
// chrome と JS の大域は別に持つ文脈を作る。拡張を更新したあとの既存タブで、
// 古い版と入れ直した新しい版が同じ文書に併存する場面を作るため。
//
// contentSrc に別の content.js の中身を渡すと、それを読み込む（古い版の再現用）。
function harness({ version = '9.9.9', shareWith, contentSrc = CONTENT_SRC } = {}) {
  const runtimeListeners = [];
  const sent = [];

  let created, domListeners, html, document;
  if (shareWith) {
    ({ created, domListeners, html } = shareWith);
    document = shareWith.sandbox.document;
  } else {
    created = [];
    domListeners = [];
    html = makeEl('html');
    const body = makeEl('body');
    body.parentElement = html;
    body.appendChild = (el) => {
      el.isConnected = true;
      return el;
    };

    document = {
      documentElement: html,
      body,
      createElement(tag) {
        const el = makeEl(tag);
        created.push(el);
        return el;
      },
      addEventListener(type, fn, capture) {
        domListeners.push({ type, fn, capture: Boolean(capture) });
      },
      removeEventListener(type, fn, capture) {
        const i = domListeners.findIndex(
          (l) => l.type === type && l.fn === fn && l.capture === Boolean(capture)
        );
        if (i !== -1) domListeners.splice(i, 1);
      },
      // 登録順にその場で呼ぶ（本物の dispatchEvent も同期）
      dispatchEvent(event) {
        dispatch(domListeners, event.type, event);
        return true;
      },
    };
  }

  const chrome = {
    runtime: {
      id: 'postcloak-test-id',
      getManifest: () => ({ version }),
      onMessage: {
        addListener(fn) {
          runtimeListeners.push(fn);
        },
      },
      sendMessage(payload) {
        sent.push(payload);
        return Promise.resolve();
      },
    },
    i18n: { getMessage: (key) => `msg:${key}` },
  };

  // 時計と timer は本物を使わない。60秒の消去を、待たずに確かめるため。
  let clock = 1_000_000;
  const timers = new Map();
  let nextTimerId = 1;

  const sandbox = {
    document,
    chrome,
    console,
    location: { href: 'https://x.com/home' },
    Node: { TEXT_NODE: 3 },
    URL,
    Event,
    Date: { now: () => clock },
    performance: { now: () => clock },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };
  sandbox.window = sandbox;
  // window の listener も同じ一覧に入れ、どちらで受けたかの印だけ付ける。
  sandbox.addEventListener = (type, fn, capture) => {
    domListeners.push({ type, fn, capture: Boolean(capture), onWindow: true });
  };
  sandbox.removeEventListener = document.removeEventListener;

  const ctx = vm.createContext(sandbox);

  return {
    html,
    created,
    domListeners,
    runtimeListeners,
    sent,
    sandbox,
    load() {
      this.loadParser();
      this.loadContent();
    },
    // post-url.js と content.js は別々に読めるようにしておく。
    // 「依存が入らなかった回」を再現するため。
    loadParser() {
      vm.runInContext(PARSER_SRC, ctx, { filename: 'post-url.js' });
    },
    loadContent() {
      vm.runInContext(contentSrc, ctx, { filename: 'content.js' });
    },
    // 実ブラウザのイベントは isTrusted が true。既定でそれに合わせ、
    // 合成イベントのテストだけ明示的に false を渡す。
    // event に渡した値はそのまま載るので、getModifierState のような関数も
    // 場面ごとに差し替えられる（AltGr の判定を撃つため）。
    fire(type, event) {
      dispatch(domListeners, type, { isTrusted: true, ...event });
    },
    // ページの処理が window でイベントを止めた場合。先に登録した window の listener にだけ届く。
    fireStoppedAtWindow(type, event) {
      dispatch(domListeners.filter((l) => l.onWindow), type, { isTrusted: true, ...event });
    },
    // 時計を進める（timer は自動では動かない）
    advance(ms) {
      clock += ms;
    },
    // 仕掛かっている timer を動かす。ms を渡すとその遅延のものだけを動かす。
    // 通知の帯（4000ms）と context の消去（60000ms）を撃ち分けるため。
    fireTimers(ms) {
      const target = [...timers.entries()].filter(([, t]) => ms === undefined || t.ms === ms);
      for (const [id, t] of target) {
        timers.delete(id);
        t.fn();
      }
      return target.length;
    },
    pendingTimers(ms) {
      return [...timers.values()].filter((t) => ms === undefined || t.ms === ms).length;
    },
    // 仕掛かっている timer の中身を取り出す（解除されたあとに遅れて動く場面を作るため）
    captureTimer(ms) {
      const found = [...timers.values()].find((t) => t.ms === ms);
      return found ? found.fn : null;
    },
    ask(message) {
      let response;
      for (const fn of runtimeListeners) fn(message, {}, (r) => (response = r));
      return response;
    },
    // <article> の中の要素を1つ作って文書につなぐ
    postElement(href) {
      const article = makeArticle(href);
      article.parentElement = html;
      const span = makeEl('span');
      span.parentElement = article;
      return span;
    },
    strayElement() {
      const div = makeEl('div');
      div.parentElement = html;
      return div;
    },
    // ポストの外に置いた <a>。Shift+Alt クリックの分岐を見るために使う。
    linkElement(href) {
      const a = makeEl('a');
      a.setAttribute('href', href);
      a.parentElement = html;
      return a;
    },
  };
}

test('同じ版を2回読み込んでも、登録される listener は1組だけ', () => {
  const h = harness();
  h.load();
  const afterFirst = { dom: h.domListeners.length, runtime: h.runtimeListeners.length };
  h.load();
  assert.equal(h.domListeners.length, afterFirst.dom, 'DOM の listener が増えた');
  assert.equal(h.runtimeListeners.length, afterFirst.runtime, 'runtime の listener が増えた');
  // 対照: そもそも1回目で登録されていなければ、この検査は何も見ていない
  assert.equal(afterFirst.dom, 3, 'contextmenu・click・入れ直しの知らせの3本が登録されていない');
  assert.equal(afterFirst.runtime, 1);
});

// vm の中で作られたオブジェクトはプロトタイプが別なので、deepEqual では比べない。
// 値そのものを1つずつ見る。

test('ポストの中を右クリックすると、正規化されたURLを返す', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/123?s=20') });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/123');
});

test('派生ページのパーマリンクでもポスト本体へ戻す', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/123/photo/1') });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/123');
});

test('パーマリンクは、文書順で先に来る /analytics のリンクより <time> を包むリンクを選ぶ', () => {
  // 先頭のリンクは別のポスト（引用元など）の /analytics。同じポストの /analytics だと
  // 派生ページとして本体へ戻され、どちらを選んでも同じ URL になって見分けられない。
  const h = harness();
  h.load();
  const article = makeArticleWithLinks([
    { href: '/bob/status/999/analytics' },
    { href: '/alice/status/123', time: true },
  ]);
  article.parentElement = h.html;
  const span = makeEl('span');
  span.parentElement = article;

  h.fire('contextmenu', { target: span });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/123');
});

test('<time> を包むリンクが無ければ、文書順で最初の /status/ リンクを採る', () => {
  const h = harness();
  h.load();
  const article = makeArticleWithLinks([
    { href: '/alice' },
    { href: '/bob/status/999' },
    { href: '/carol/status/1' },
  ]);
  article.parentElement = h.html;
  const span = makeEl('span');
  span.parentElement = article;

  h.fire('contextmenu', { target: span });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/bob/status/999');
});

test('本文のリンク選びで、先にある引用の時刻を外側の時刻と取り違えない', () => {
  const h = harness();
  h.load();
  const box = makeEl('div');
  box.setAttribute('role', 'link');
  const article = makeArticleWithLinks([
    { href: '/bob/status/999', time: true, box },
    { href: '/alice/status/123', time: true },
  ]);
  article.parentElement = h.html;
  h.fire('contextmenu', { target: article });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/123');
  assert.equal(shiftAltClick(h, box), true);
  assert.equal(h.sent[0].url, 'https://x.com/alice/status/123');

  // 引用の画像への直接のクリックは引用元を開く。
  const photo = h.linkElement('/bob/status/999/photo/1');
  photo.parentElement = box;
  assert.equal(shiftAltClick(h, photo), true);
  assert.equal(h.sent[1].url, 'https://x.com/bob/status/999');
});

test('本文のリンク選びで、再描画前の非表示の時刻を採らない', () => {
  const h = harness();
  h.load();
  const old = makeEl('div');
  old.setAttribute('hidden', '');
  const article = makeArticleWithLinks([
    { href: '/bob/status/999', time: true, box: old },
    { href: '/alice/status/123', time: true },
  ]);
  article.parentElement = h.html;
  assert.equal(shiftAltClick(h, article), true);
  assert.equal(h.sent[0].url, 'https://x.com/alice/status/123');
});

test('本文のリンク選びで、時刻がなくても別の article や対象外のリンクを飛ばす', () => {
  const h = harness();
  h.load();
  const article = makeArticleWithLinks([
    { href: '/bob/status/999/photo/1', box: makeEl('article') },
    { href: 'https://example.com/status/2' },
    { href: '/alice/status/123/analytics' },
  ]);
  article.parentElement = h.html;
  h.fire('contextmenu', { target: article });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/123');
});

test('本文のリンク選びで、引用の画像しかない間は外側のクリックを奪わない', () => {
  const h = harness();
  h.load();
  const box = makeEl('div');
  box.setAttribute('role', 'link');
  const article = makeArticleWithLinks([{ href: '/bob/status/999/photo/1', box }]);
  article.parentElement = h.html;
  assert.equal(shiftAltClick(h, article), false);
  assert.deepEqual(h.sent, []);
});

test('本文のリンク選びで、対象外の時刻リンクのあとも探す', () => {
  const h = harness();
  h.load();
  const article = makeArticleWithLinks([
    { href: 'https://example.com/status/2', time: true },
    { href: '/alice/status/123', time: true },
  ]);
  article.parentElement = h.html;
  h.fire('contextmenu', { target: article });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/123');
});

test('時刻リンクだけを包む箱は、ポスト本文からも使える', () => {
  const h = harness();
  h.load();
  const box = makeEl('div');
  box.setAttribute('role', 'link');
  const article = makeArticleWithLinks([{ href: '/alice/status/123', time: true, box }]);
  box.firstElementChild = article.querySelector('a[href*="/status/"]');
  box.childElementCount = 1;
  article.parentElement = h.html;
  assert.equal(shiftAltClick(h, article), true);
  assert.equal(h.sent[0].url, 'https://x.com/alice/status/123');
});

test('ポスト全体を包む箱と article の間に要素があっても本文から開ける', () => {
  const h = harness();
  h.load();
  const box = makeEl('div');
  box.setAttribute('role', 'link');
  const article = makeArticleWithLinks([{ href: '/alice/status/123', time: true, box }]);
  const body = makeEl('p');
  body.textContent = '外側の本文';
  body.parentElement = box;
  box.childElementCount = 2;
  box.textContent = '外側の本文 9:30';
  const wrapper = makeEl('div');
  box.parentElement = wrapper;
  wrapper.parentElement = article;
  wrapper.childElementCount = 1;
  wrapper.textContent = box.textContent;
  article.childElementCount = 1;
  article.textContent = box.textContent;
  article.parentElement = h.html;

  const expected = 'https://x.com/alice/status/123';
  assert.equal(shiftAltClick(h, body), true);
  assert.equal(h.sent[0].url, expected);
  h.fire('contextmenu', { target: body });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, expected);
});

test('時刻リンクだけを包む箱に要素が1枚増えても、別の画像より時刻を優先する', () => {
  const h = harness();
  h.load();
  const box = makeEl('div');
  box.setAttribute('role', 'link');
  const article = makeArticleWithLinks([
    { href: '/alice/status/123', time: true, box },
    { href: '/bob/status/999/photo/1' },
  ]);
  const link = article.querySelector('a[href*="/status/"]');
  link.textContent = '9:30';
  const wrapper = makeEl('span');
  link.parentElement = wrapper;
  wrapper.parentElement = box;
  wrapper.childElementCount = 1;
  wrapper.firstElementChild = link;
  wrapper.textContent = link.textContent;
  box.childElementCount = 1;
  box.firstElementChild = wrapper;
  box.textContent = link.textContent;
  article.childElementCount = 3;
  article.parentElement = h.html;
  const body = makeEl('p');
  body.parentElement = article;

  const expected = 'https://x.com/alice/status/123';
  assert.equal(shiftAltClick(h, body), true);
  assert.equal(h.sent[0].url, expected);
  h.fire('contextmenu', { target: body });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, expected);
});

test('本文が article 直下のテキストでも、引用の箱をポスト全体とみなさない', () => {
  const h = harness();
  h.load();
  const quote = makeEl('div');
  quote.setAttribute('role', 'link');
  quote.textContent = '引用文 9:30';
  const article = makeArticleWithLinks([{ href: '/bob/status/999', time: true, box: quote }]);
  article.childElementCount = 1;
  article.textContent = quote.textContent + ' 本文';
  article.parentElement = h.html;
  assert.equal(shiftAltClick(h, article), false);
  assert.deepEqual(h.sent, []);
});

test('一度渡したURLは捨てられ、二度目は返さない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/123') });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/123');
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
});

test('ポストの外を右クリックしたときは URL を返さず、画面に知らせる', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.strayElement() });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
  const toast = h.created.find((el) => el.tagName === 'DIV');
  assert.ok(toast, '通知の帯が作られていない');
  assert.equal(toast.textContent, 'msg:errorNoPostFound');
});

test('通知の帯に読み上げ用の属性が付いている', () => {
  const h = harness();
  h.load();
  h.ask({ type: 'notify', text: 'こんにちは' });
  const toast = h.created.find((el) => el.tagName === 'DIV');
  assert.ok(toast, '通知の帯が作られていない');
  assert.equal(toast.getAttribute('role'), 'status');
  assert.equal(toast.getAttribute('aria-live'), 'polite');
  assert.equal(toast.getAttribute('aria-atomic'), 'true');
  assert.equal(toast.textContent, 'こんにちは');
  // フォーカスを奪う要素にしない（押せる帯にしない）
  assert.equal(toast.getAttribute('tabindex'), null);
  assert.equal(toast.style.pointerEvents, 'none');
});

test('Shift+Alt クリックはポストのURLを background へ渡し、本来の遷移を止める', () => {
  const h = harness();
  h.load();
  let prevented = false;
  h.fire('click', {
    shiftKey: true,
    altKey: true,
    target: h.postElement('/alice/status/123'),
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {},
  });
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].type, 'open');
  assert.equal(h.sent[0].url, 'https://x.com/alice/status/123');
  assert.equal(prevented, true);
});

test('ポストの外での Shift+Alt クリックは、何も送らず遷移も止めない', () => {
  const h = harness();
  h.load();
  let prevented = false;
  h.fire('click', {
    shiftKey: true,
    altKey: true,
    target: h.strayElement(),
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {},
  });
  assert.deepEqual(h.sent, []);
  assert.equal(prevented, false, 'ポスト以外のクリックを飲み込んでいる');
});

// ---- 60秒で参照そのものが消えるか ----

const TTL = 60_000;

test('60秒未満なら1回だけ返し、二度目は返さない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/123') });
  h.advance(TTL - 1);
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/123');
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
});

test('時計が60秒を超えていれば返さない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/123') });
  h.advance(TTL + 1);
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
});

test('時計の巻き戻しで、遅れた timer の控えの期限が延びない', () => {
  const h = harness();
  let elapsed = 0;
  h.sandbox.performance.now = () => elapsed;
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/123') });
  // 65秒の間に時計が10秒戻り、見かけの経過時間は55秒。timer はまだ動かない。
  elapsed = 65_000;
  h.advance(55_000);
  assert.equal(h.pendingTimers(TTL), 1);
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
  assert.equal(h.pendingTimers(TTL), 0);
  assert.equal(h.created.at(-1).textContent, 'msg:errorNoPostFound');
});

test('時計の巻き戻しで、記録時よりも前になったら控えを使わない', () => {
  const h = harness();
  // スリープ中に経過時間の計測も止まった場合。
  h.sandbox.performance.now = () => 0;
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/123') });
  h.advance(-1);
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
});

test('経過時間の計測だけ止まっていても、時計が60秒進んだら控えを使わない', () => {
  const h = harness();
  h.sandbox.performance.now = () => 0;
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/123') });
  h.advance(TTL);
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
});

test('timer が動けば、時計が60秒未満でも参照は消えている', () => {
  // 「経過時間の判定」ではなく「timer が実際に消したこと」を見る。
  // 時計を進めないので、判定だけの実装ならここで URL が返ってしまう。
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/123') });
  assert.equal(h.pendingTimers(TTL), 1, '消去用の timer が仕掛かっていない');
  assert.equal(h.fireTimers(TTL), 1);
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null, 'timer が参照を消していない');
});

test('古い timer が、あとから保存した context を消さない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });
  const staleTimer = h.captureTimer(TTL); // A の timer を控える
  h.fire('contextmenu', { target: h.postElement('/bob/status/2') }); // B で上書き
  staleTimer(); // 解除済みの A の timer が遅れて動いたとみなす
  assert.equal(
    h.ask({ type: 'getContextTarget' }).url,
    'https://x.com/bob/status/2',
    '古い timer が新しい context を消した'
  );
  // 値だけでなく handle も見る。古い callback が B の handle まで null にしていると、
  // B を渡したあとの解除が空振りして、60秒後の callback だけが残る。
  assert.equal(h.pendingTimers(TTL), 0, '古い timer が B の handle を失わせた');
});

test('新しい context の timer は、その context を消す', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });
  h.fire('contextmenu', { target: h.postElement('/bob/status/2') });
  assert.equal(h.pendingTimers(TTL), 1, '古い timer が解除されていない');
  h.fireTimers(TTL);
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
});

test('ポストの外を右クリックすると、前の context も timer も消える', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });
  h.fire('contextmenu', { target: h.strayElement() });
  assert.equal(h.pendingTimers(TTL), 0, 'timer が残っている');
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
});

test('clearContextTarget は、リンク上の右クリックで控えた同じ値だけを消す', () => {
  // 消去が飛ぶのは、右クリックした先がポストのリンクだったときだけ。
  // そのとき content 側も、そのリンクから値を採っている。
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.linkElement('/alice/status/1') });
  assert.equal(h.pendingTimers(TTL), 1, '対照: timer が仕掛かっていない');

  const res = h.ask({ type: 'clearContextTarget', expectedUrl: 'https://x.com/alice/status/1' });

  assert.equal(res.cleared, true);
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null, '値が残っている');
  assert.equal(h.pendingTimers(TTL), 0, 'timer が残っている');
});

test('古い消去は、同じURLでも、あとから本文で控えた値を消さない', () => {
  // A: ポストのリンクを右クリック（background は content に聞かず直接開ける）
  // その消去が届く前に、B: 同じポストの本文を右クリック。
  // B はメニューを押したときに必要な値なので、URL が同じでも消してはいけない。
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.linkElement('/alice/status/1') });
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });

  const res = h.ask({ type: 'clearContextTarget', expectedUrl: 'https://x.com/alice/status/1' });

  assert.equal(res.cleared, false, '同じURLの新しい値を消した');
  assert.equal(res.reason, 'superseded');
  assert.equal(
    h.ask({ type: 'getContextTarget' }).url,
    'https://x.com/alice/status/1',
    '本文で控えた値が消えている'
  );
});

test('本文で控えた値は、そもそも消去の対象にしない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });

  const res = h.ask({ type: 'clearContextTarget', expectedUrl: 'https://x.com/alice/status/1' });

  assert.equal(res.cleared, false);
  assert.equal(res.reason, 'superseded');
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/1');
});

test('遅れて届いた古い消去は、あとから控えた別の値を消さない', () => {
  // A を右クリック → A を直接開く経路で消去が飛ぶ → その到着より前に B を右クリック。
  // 対象を見ないで消すと、ここで B が消える。
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });
  h.fire('contextmenu', { target: h.postElement('/bob/status/2') });

  const res = h.ask({ type: 'clearContextTarget', expectedUrl: 'https://x.com/alice/status/1' });

  assert.equal(res.cleared, false);
  assert.equal(res.reason, 'mismatch');
  assert.equal(
    h.ask({ type: 'getContextTarget' }).url,
    'https://x.com/bob/status/2',
    '古い消去が新しい値を消した'
  );
});

test('消去の対象が指定されていない・壊れているときは何もしない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });

  for (const expectedUrl of [undefined, '', 'https://evil.example/alice/status/1', 'not a url']) {
    const res = h.ask({ type: 'clearContextTarget', expectedUrl });
    assert.equal(res.cleared, false, `消してしまった: ${String(expectedUrl)}`);
    assert.equal(res.reason, 'invalid');
  }
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/1', '値が消えた');
});

test('控えている値が無いときの消去は、何もせず reason を返す', () => {
  const h = harness();
  h.load();
  const res = h.ask({ type: 'clearContextTarget', expectedUrl: 'https://x.com/alice/status/1' });
  assert.equal(res.cleared, false);
  assert.equal(res.reason, 'empty');
  assert.equal(h.pendingTimers(TTL), 0);
});

test('clearContextTarget は、画面へ何も出さない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });
  h.ask({ type: 'clearContextTarget', expectedUrl: 'https://x.com/alice/status/1' });
  h.ask({ type: 'clearContextTarget', expectedUrl: 'https://x.com/alice/status/1' });
  assert.equal(h.created.length, 0, '通知の帯を作ってしまった');
});

test('消去は派生ページのURLでも、同じポストなら一致とみなす', () => {
  // background は info.linkUrl を正規化してから開く。content 側も同じ判定器を
  // 通すので、/photo/1 のようなリンクを右クリックした回でも一致する。
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.linkElement('/alice/status/1/photo/1') });
  const res = h.ask({ type: 'clearContextTarget', expectedUrl: 'https://x.com/alice/status/1' });
  assert.equal(res.cleared, true, '同じポストなのに消せていない');
});

test('一度渡したら timer も解除される', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });
  h.ask({ type: 'getContextTarget' });
  assert.equal(h.pendingTimers(TTL), 0, '渡したあとに timer が残っている');
});

// ---- 拡張を更新・無効化したあと（文脈を失った content script）----
//
// 実機で見つかった不具合。拡張を読み込み直すと、そのタブに残った content script は
// 文脈を失い、chrome.i18n ごと消える。そのとき getMessage を呼ぶと、
// 「利用者に知らせる」ための処理自体が例外で落ちて、帯が出ないまま終わっていた。

function breakExtensionContext(h) {
  // 文脈を失った状態を作る。chrome.i18n が消え、runtime.id も消え、
  // sendMessage は例外を投げる。
  h.sandbox.chrome.i18n = undefined;
  h.sandbox.chrome.runtime.id = undefined;
  h.sandbox.chrome.runtime.sendMessage = () => {
    throw new Error('Extension context invalidated.');
  };
}

test('文脈を失ったあとの Shift+Alt クリックでも、帯が出る', () => {
  const h = harness();
  h.load();

  // 対照: 壊す前は普通に送れている
  shiftAltClick(h, h.postElement('/alice/status/1'));
  assert.equal(h.sent.length, 1, '対照が成立していない（送れていない）');

  breakExtensionContext(h);
  shiftAltClick(h, h.postElement('/alice/status/2'));

  const toast = h.created.find((el) => el.tagName === 'DIV');
  assert.ok(toast, '帯が作られていない（知らせる処理が落ちている）');
  assert.equal(toast.textContent, 'msg:errorDisconnected', '読み込み時に控えた文言が出ていない');
});

// 拡張を更新したあとの既存タブ。古い版は文脈を失ったまま残り、そこへ background が
// 新しい版を入れ直す（reviveContentScript）。文書は共有され、chrome と JS の大域は別。
// 古い版の listener が残っていると、1回の Shift+Alt クリックで新しい版がポストを開き、
// 同時に古い版が「拡張とつながっていません」の帯を出してしまう。
function updatedTab(oldSrc = CONTENT_SRC) {
  const oldH = harness({ version: '9.9.9', contentSrc: oldSrc });
  oldH.load();
  breakExtensionContext(oldH);
  const newH = harness({ version: '9.9.10', shareWith: oldH });
  newH.load();
  return { oldH, newH };
}

test('更新後に新しい版が入れ直された文書では、Shift+Alt クリックで帯を出さずに開く', () => {
  const { oldH, newH } = updatedTab();

  const prevented = shiftAltClick(newH, newH.postElement('/alice/status/1'));

  assert.equal(newH.sent.length, 1, '新しい版が background へ渡していない');
  assert.equal(newH.sent[0].type, 'open');
  assert.equal(newH.sent[0].url, 'https://x.com/alice/status/1');
  assert.equal(prevented, true, '本来の遷移を止めていない');
  assert.equal(oldH.sent.length, 0);
  const toast = newH.created.find((el) => el.tagName === 'DIV');
  assert.equal(toast, undefined, `開いたのに帯も出た: ${toast && toast.textContent}`);
});

test('新しい版が入ると、文脈を失った古い版は自分の listener を外す', () => {
  const { newH } = updatedTab();
  // 残るのは新しい版の分だけ＝新しい版だけを読み込んだ文書と同じ本数
  const alone = harness();
  alone.load();
  assert.equal(newH.domListeners.length, alone.domListeners.length, '古い版の listener が残っている');
});

// 古い側が listener を外す作りは、古い側のコードにある。だから、この直しより前の版
// （main の content.js）から更新した最初の1回は、古い版が listener を残したままになり、
// 開くのと同時に帯も出る。そのタブを読み直すまで続く。README と STORE_LISTING.md に
// 書いた「最初の1回は読み直しが要る」は、この2つのテストが期待値として確かめている。
test('直す前の版から更新したタブでは、読み直すまで開くのと同時に帯も出て、古い版の listener が残る', () => {
  const { oldH, newH } = updatedTab(CONTENT_BEFORE_FIX_SRC);

  const prevented = shiftAltClick(newH, newH.postElement('/alice/status/1'));

  // 新しい版はポストを開く
  assert.equal(newH.sent.length, 1, '新しい版が background へ渡していない');
  assert.equal(newH.sent[0].type, 'open');
  assert.equal(newH.sent[0].url, 'https://x.com/alice/status/1');
  assert.equal(prevented, true);
  assert.equal(oldH.sent.length, 0);
  // 古い版は送れずに「つながっていません」の帯を出す（文書は共有なので created も共有）
  const toast = newH.created.find((el) => el.tagName === 'DIV');
  assert.ok(toast, '古い版が帯を出していない（前提が変わった）');
  assert.equal(toast.textContent, 'msg:errorDisconnected');
  // 古い版の listener は外れずに残る＝古い版と新しい版を別々に読み込んだ本数の和
  const oldAlone = harness({ contentSrc: CONTENT_BEFORE_FIX_SRC });
  oldAlone.load();
  const newAlone = harness();
  newAlone.load();
  assert.equal(
    newH.domListeners.length,
    oldAlone.domListeners.length + newAlone.domListeners.length,
    '古い版の listener が外れている（前提が変わった）'
  );
});

test('直す前の版から更新したタブも、読み直したあとは帯を出さずに開く', () => {
  // 読み直すと文書が作り直され、manifest の content_scripts で新しい版だけが入る。
  const reloaded = harness({ version: '9.9.10' });
  reloaded.load();

  shiftAltClick(reloaded, reloaded.postElement('/alice/status/1'));

  assert.equal(reloaded.sent.length, 1);
  assert.equal(reloaded.sent[0].type, 'open');
  const toast = reloaded.created.find((el) => el.tagName === 'DIV');
  assert.equal(toast, undefined, `読み直したのに帯が出た: ${toast && toast.textContent}`);
});

test('送れずに文脈を失ったと分かった版は、帯を出したうえで listener を外す', () => {
  // 新しい版が入らないまま（入れ直しの知らせが無いまま）古い版だけが残った場合。
  // 帯はこの1回だけ出し、以後は反応しない。
  const h = harness();
  h.load();
  breakExtensionContext(h);
  shiftAltClick(h, h.postElement('/alice/status/1'));
  const toast = h.created.find((el) => el.tagName === 'DIV');
  assert.ok(toast, '帯が作られていない');
  assert.equal(toast.textContent, 'msg:errorDisconnected');
  // 2026-10-31 に期待を変えた: 以前は listener を 0 本にしていたが、入れ直しの知らせの
  // 待ち受けだけは残す（新しい版が入ったときに、この帯を片づけるため）。
  // 操作に反応する contextmenu と click は外れている。
  assert.deepEqual(
    h.domListeners.map((l) => l.type),
    ['postcloak-revived'],
    '文脈を失った版に、操作へ反応する listener が残っている'
  );
  shiftAltClick(h, h.postElement('/alice/status/2'));
  assert.equal(h.sent.length, 0, '外したあとも反応している');
});

test('送れずに外した版の帯は、外したその回は消さずに見せる', () => {
  const h = harness();
  h.load();
  breakExtensionContext(h);
  shiftAltClick(h, h.postElement('/alice/status/1'));
  const toast = h.created.find((el) => el.tagName === 'DIV');
  assert.ok(toast, '帯が作られていない');
  assert.equal(toast.isConnected, true, '外すのと同時に帯まで消えた');
  assert.equal(h.pendingTimers(4000), 1, '帯を消す timer が仕掛かっていない');
});

test('送れずに外した版の帯は、新しい版が入ると片づけられ、知らせの待ち受けも外れる', () => {
  const oldH = harness({ version: '9.9.9' });
  oldH.load();
  breakExtensionContext(oldH);
  shiftAltClick(oldH, oldH.postElement('/alice/status/1'));
  const oldToast = oldH.created.find((el) => el.tagName === 'DIV');
  assert.ok(oldToast && oldToast.isConnected, '前提: 古い版の帯が出ていない');

  const newH = harness({ version: '9.9.10', shareWith: oldH });
  newH.load();

  assert.equal(oldToast.isConnected, false, '新しい版が入っても古い版の帯が残っている');
  assert.equal(oldH.pendingTimers(4000), 0, '古い版の帯の timer が残っている');
  const alone = harness();
  alone.load();
  assert.equal(newH.domListeners.length, alone.domListeners.length, '古い版の listener が残っている');
});

test('入れ直しで外した版に、外す前の送信の失敗が遅れて届いても帯を出さない', async () => {
  // 生きているうちに送った → 返事が来る前に拡張が更新され、新しい版が入った →
  // そのあとで失敗が届く、という順序。新しい版が引き継いだ文書へ
  // 古い版の「つながっていません」を新しく出してはいけない。
  const oldH = harness({ version: '9.9.9' });
  oldH.load();
  let rejectSend;
  oldH.sandbox.chrome.runtime.sendMessage = () =>
    new Promise((resolve, reject) => {
      rejectSend = reject;
    });
  shiftAltClick(oldH, oldH.postElement('/alice/status/1'));
  assert.equal(typeof rejectSend, 'function', '前提: 送っていない');

  breakExtensionContext(oldH);
  const newH = harness({ version: '9.9.10', shareWith: oldH });
  newH.load();

  rejectSend(new Error('Extension context invalidated.'));
  await new Promise((resolve) => setImmediate(resolve));

  const toast = oldH.created.find((el) => el.tagName === 'DIV');
  assert.equal(toast, undefined, `外したあとに遅れて帯が出た: ${toast && toast.textContent}`);
});

test('対照: 外す前に届いた送信の失敗は、今までどおり帯を出す', async () => {
  // 上のテストの対照。同じ遅れた失敗でも、新しい版が入る前に届けば帯を出す。
  const oldH = harness({ version: '9.9.9' });
  oldH.load();
  let rejectSend;
  oldH.sandbox.chrome.runtime.sendMessage = () =>
    new Promise((resolve, reject) => {
      rejectSend = reject;
    });
  shiftAltClick(oldH, oldH.postElement('/alice/status/1'));
  breakExtensionContext(oldH);

  rejectSend(new Error('Extension context invalidated.'));
  await new Promise((resolve) => setImmediate(resolve));

  const toast = oldH.created.find((el) => el.tagName === 'DIV');
  assert.ok(toast, '外す前の失敗なのに帯が出ていない');
  assert.equal(toast.textContent, 'msg:errorDisconnected');
});

test('生きている版は、送るのに失敗しても listener を外さない', () => {
  const h = harness();
  h.load();
  const before = h.domListeners.length;
  h.sandbox.chrome.runtime.sendMessage = () => Promise.reject(new Error('一時的な失敗'));
  shiftAltClick(h, h.postElement('/alice/status/1'));
  return new Promise((resolve) => setImmediate(resolve)).then(() => {
    assert.equal(h.domListeners.length, before, '生きている版の listener が外れた');
  });
});

test('文脈が生きている版は、入れ直しの知らせを受けても listener を外さない', () => {
  // ページ側の script も同じ名前のイベントを dispatch できる。
  // 生きている版がそれで止まると、ページから拡張を黙らせられてしまう。
  const liveH = harness({ version: '9.9.9' });
  liveH.load();
  const otherH = harness({ version: '9.9.10', shareWith: liveH });
  otherH.load();
  const alone = harness();
  alone.load();
  assert.equal(liveH.domListeners.length, alone.domListeners.length * 2, '生きている版の listener が外れた');
  shiftAltClick(liveH, liveH.postElement('/alice/status/1'));
  assert.equal(liveH.sent.length, 1, '生きている版が送らなくなった');
});

test('文脈を失っても、知らせる処理そのものは例外にならない', () => {
  const h = harness();
  h.load();
  breakExtensionContext(h);

  // 例外が漏れると、この呼び出し自体が落ちる
  shiftAltClick(h, h.postElement('/alice/status/1'));
  assert.equal(h.sent.length, 0, '壊した後に送れてしまっている');
});

test('文言は読み込み時に控える（あとで i18n が消えても影響しない）', () => {
  const h = harness();
  h.load();
  h.sandbox.chrome.i18n = undefined;

  // ポストの外を右クリックしてから問い合わせる経路でも、文言が出る
  h.fire('contextmenu', { target: h.strayElement() });
  h.ask({ type: 'getContextTarget' });

  const toast = h.created.find((el) => el.tagName === 'DIV');
  assert.ok(toast, '帯が作られていない');
  assert.equal(toast.textContent, 'msg:errorNoPostFound');
});

// ---- ページ側が作った合成イベントを受け取らない ----

test('合成の contextmenu は、context を作らず既存も上書きしない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });
  // ページ側 script が作ったイベントのつもり
  h.fire('contextmenu', { isTrusted: false, target: h.postElement('/evil/status/999') });
  assert.equal(
    h.ask({ type: 'getContextTarget' }).url,
    'https://x.com/alice/status/1',
    '合成イベントに上書きされた'
  );
});

test('合成の contextmenu 単独では、context を作らない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { isTrusted: false, target: h.postElement('/evil/status/999') });
  assert.equal(h.pendingTimers(TTL), 0);
  assert.equal(h.ask({ type: 'getContextTarget' }).url, null);
});

test('合成の Shift+Alt クリックは、何も送らず遷移も止めない', () => {
  const h = harness();
  h.load();
  let prevented = false;
  h.fire('click', {
    isTrusted: false,
    shiftKey: true,
    altKey: true,
    target: h.postElement('/alice/status/123'),
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {},
  });
  assert.deepEqual(h.sent, [], '合成イベントで background へ送った');
  assert.equal(prevented, false, '合成イベントで本来の遷移を止めた');
});

// ---- 依存が入らなかったときに立ち直れるか（印を立てる順序） ----

test('post-url.js が入らなかった回は、印を残さず listener も登録しない', () => {
  const h = harness();
  h.loadContent(); // 依存なしで content.js だけ実行
  assert.equal(h.domListeners.length, 0, 'listener を登録してしまった');
  assert.equal(h.runtimeListeners.length, 0, 'listener を登録してしまった');
  assert.equal(h.sandbox.__postCloakLoaded, undefined, '読み込み済みの印だけが残った');
});

test('あとから post-url.js を入れて入れ直せば、正常に初期化できる', () => {
  const h = harness();
  h.loadContent(); // 依存なしで失敗する回
  h.loadParser(); // 依存を入れる
  h.loadContent(); // 入れ直し
  assert.equal(h.domListeners.length, 3, '立ち直れていない');
  assert.equal(h.runtimeListeners.length, 1, '立ち直れていない');
  assert.equal(h.sandbox.__postCloakLoaded, '9.9.9');
  // そのうえで、もう一度読んでも二重登録しない
  h.loadContent();
  assert.equal(h.domListeners.length, 3);
  assert.equal(h.runtimeListeners.length, 1);
});

// ---- リンクの上での Shift+Alt クリック（文書の記述と一致させる） ----

function shiftAltClick(h, target) {
  let prevented = false;
  h.fire('click', {
    shiftKey: true,
    altKey: true,
    target,
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {},
  });
  return prevented;
}

function svgLinkElement(h, attribute, href) {
  const link = h.linkElement(null);
  link.tagName = 'a';
  link.localName = 'a';
  link.namespaceURI = 'http://www.w3.org/2000/svg';
  if (attribute === 'href') link.setAttribute('href', href);
  link.getAttributeNS = (namespace, localName) => {
    assert.equal(namespace, 'http://www.w3.org/1999/xlink');
    assert.equal(localName, 'href');
    // DOM は属性の接頭辞によらず、名前空間とローカル名で一致させる。
    return attribute.endsWith(':href') ? href : null;
  };
  return link;
}

test('リンクの判定で、SVG のプロフィールへの遷移を奪わない', () => {
  const h = harness();
  h.load();
  const link = svgLinkElement(h, 'href', '/alice');
  link.parentElement = h.postElement('/alice/status/123');
  const icon = makeEl('path');
  icon.parentElement = link;
  assert.equal(shiftAltClick(h, icon), false);
  assert.deepEqual(h.sent, []);
  h.fire('contextmenu', { target: icon });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/alice/status/123');
});

test('リンクの判定で、SVG の画像リンクは囲みのポストより優先する', () => {
  const h = harness();
  h.load();
  for (const attr of ['href', 'xlink:href', 'old:href']) {
    const link = svgLinkElement(h, attr, '/bob/status/999/photo/1');
    link.parentElement = h.postElement('/alice/status/123');
    assert.equal(shiftAltClick(h, link), true);
    assert.equal(h.sent.at(-1).url, 'https://x.com/bob/status/999');
    h.fire('contextmenu', { target: link });
    assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/bob/status/999');
  }
});

test('リンクの判定で、href のない a は本文として扱う', () => {
  const h = harness();
  h.load();
  const placeholder = makeEl('a');
  placeholder.parentElement = h.postElement('/alice/status/123');
  assert.equal(shiftAltClick(h, placeholder), true);
  assert.equal(h.sent[0].url, 'https://x.com/alice/status/123');
  // href が空文字のリンクは指定そのものがない場合と区別する。
  placeholder.setAttribute('href', '');
  assert.equal(shiftAltClick(h, placeholder), false);
  assert.equal(h.sent.length, 1);
});

test('Shift+Alt クリックがポストのリンクの上なら、そのポストを開く', () => {
  const h = harness();
  h.load();
  const prevented = shiftAltClick(h, h.linkElement('/alice/status/123'));
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].type, 'open');
  assert.equal(h.sent[0].url, 'https://x.com/alice/status/123');
  assert.equal(prevented, true, '本来の遷移を止めていない');
});

test('ポストの画像など派生リンクの上でも、ポスト本体を開く', () => {
  const h = harness();
  h.load();
  shiftAltClick(h, h.linkElement('/alice/status/123/photo/1'));
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].url, 'https://x.com/alice/status/123');
});

test('Shift+Alt クリックがポストでないリンクの上なら、何もせず遷移も止めない', () => {
  const h = harness();
  h.load();
  let anyPrevented = false;
  for (const href of ['/alice', '/hashtag/Space', 'https://example.com/article', '/i/lists/1']) {
    if (shiftAltClick(h, h.linkElement(href))) anyPrevented = true;
  }
  assert.deepEqual(h.sent, [], 'ポストでないリンクで background へ送った');
  assert.equal(anyPrevented, false, '本来の遷移を奪っている');
});

test('ポストの外での Shift+Alt クリックは、案内の帯も出さない', () => {
  // 右クリックのメニュー経路では帯を出すが、Shift+Alt では出さない。
  // 文書がこの2つを混ぜて書いていたので、違いをテストで固定する。
  const h = harness();
  h.load();
  shiftAltClick(h, h.strayElement());
  assert.equal(h.created.length, 0, '通知の帯を作ってしまった');
  assert.deepEqual(h.sent, []);
});

test('Ctrl や Command が一緒に押されていたら反応しない（Windows の AltGr 対策）', () => {
  // Windows の多くの配列では AltGr が Ctrl+Alt として届く。
  // これを除かないと、AltGr で記号を打ちながらクリックしただけで反応してしまう。
  const h = harness();
  h.load();
  let prevented = false;
  for (const mods of [
    { shiftKey: true, altKey: true, ctrlKey: true }, // Shift+AltGr 相当
    { shiftKey: true, altKey: true, metaKey: true }, // macOS の Cmd 併用
  ]) {
    h.fire('click', {
      ...mods,
      target: h.postElement('/alice/status/123'),
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
    });
  }
  assert.deepEqual(h.sent, [], 'AltGr / Command 併用で反応した');
  assert.equal(prevented, false, '本来の動作を止めてしまった');
});

test('AltGraph が押されていたら、Ctrl も Command も無くても反応しない', () => {
  // AltGr が Ctrl+Alt として届かない配列・環境がある。
  // そこでは ctrlKey / metaKey がどちらも false のまま Shift+AltGr が届くので、
  // 修飾キーの状態を直接見ないと素通りする。
  const h = harness();
  h.load();
  let prevented = false;
  let stopped = false;
  h.fire('click', {
    shiftKey: true,
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    getModifierState: (key) => key === 'AltGraph',
    target: h.postElement('/alice/status/123'),
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  });
  assert.deepEqual(h.sent, [], 'AltGr 単独で反応した');
  assert.equal(prevented, false, '本来の動作を止めてしまった');
  assert.equal(stopped, false, '伝播を止めてしまった');
});

test('AltGraph 以外の修飾キーが押されていても、Shift+Alt クリックは通る', () => {
  // 上の除外が「getModifierState があれば止める」になっていないことを見る。
  // 問い合わせる key が 'AltGraph' でなければ、この場面で反応が消える。
  const h = harness();
  h.load();
  const asked = [];
  h.fire('click', {
    shiftKey: true,
    altKey: true,
    getModifierState: (key) => {
      asked.push(key);
      return key === 'CapsLock';
    },
    target: h.postElement('/alice/status/123'),
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(h.sent.length, 1, 'AltGraph 以外で反応が消えた');
  assert.equal(h.sent[0].type, 'open');
  assert.equal(h.sent[0].url, 'https://x.com/alice/status/123');
  assert.deepEqual(asked, ['AltGraph'], "問い合わせた修飾キーが 'AltGraph' ではない");
});

test('getModifierState が無いイベントでも Shift+Alt クリックは通る', () => {
  // 古い環境では getModifierState が無いことがある。
  // 存在確認を外すと、ここで例外になって拡張ごと黙って止まる。
  const h = harness();
  h.load();
  h.fire('click', {
    shiftKey: true,
    altKey: true,
    getModifierState: undefined,
    target: h.postElement('/alice/status/123'),
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(h.sent.length, 1, 'getModifierState が無いと反応しなくなった');
  assert.equal(h.sent[0].url, 'https://x.com/alice/status/123');
});

test('修飾キーが揃っていないクリックには反応しない', () => {
  const h = harness();
  h.load();
  for (const mods of [{ shiftKey: true, altKey: false }, { shiftKey: false, altKey: true }]) {
    h.fire('click', {
      ...mods,
      target: h.postElement('/alice/status/123'),
      preventDefault() {
        assert.fail('反応してはいけない');
      },
      stopPropagation() {},
    });
  }
  assert.deepEqual(h.sent, []);
});

test('ページが右クリックを window で止めても、前のポストを開かない', () => {
  const h = harness();
  h.load();
  h.fire('contextmenu', { target: h.postElement('/alice/status/1') });
  h.fireStoppedAtWindow('contextmenu', { target: h.postElement('/bob/status/2') });
  assert.equal(h.ask({ type: 'getContextTarget' }).url, 'https://x.com/bob/status/2');
});
