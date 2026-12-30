// PostCloak – content.js
// 右クリックまたは Shift+Alt クリックした場所から「そのポストのURL」を割り出し、
// background へ渡す。ページの DOM は書き換えない（読み取りと、失敗時の通知だけ）。
//
// 全体を無名関数で包む。background から入れ直されたときに、
// 宣言済みの識別子と衝突して丸ごと落ちるのを防ぐため。
(() => {
  const VERSION = chrome.runtime.getManifest().version;
  // 同じ版が既にこのページで動いているなら何もしない（二重登録の防止）。
  if (window.__postCloakLoaded === VERSION) return;

  // URL の判定は post-url.js が持っている。manifest の content_scripts でも、
  // background の入れ直しでも、必ず post-url.js → content.js の順に読む。
  // 読めていないときに黙って死ぬと、原因の分からない無反応になるので出しておく。
  //
  // この確認は「読み込み済み」の印より先に置く。順序が逆だと、post-url.js だけ
  // 入らなかった回に「この版は読み込み済み」だけが残り、あとから post-url.js を
  // 入れて入れ直しても先頭で return して、二度と初期化できなくなる。
  if (typeof PostCloakUrl === 'undefined') {
    console.error('[PostCloak] post-url.js が読み込まれていません');
    return;
  }

  window.__postCloakLoaded = VERSION;

  /* ---------- 0. 定数 ---------- */

  // 画面へ出す文言は、読み込み時に控えておく。
  //
  // 拡張を更新・無効化すると、このタブに残った content script は文脈を失い、
  // そのとき chrome.i18n ごと消える（2026-08-06 実機で確認）。あとから
  // getMessage を呼ぶと、知らせるための処理そのものが例外で落ちて、
  // 帯が出ないまま終わる——「黙って何も起きない」を避けるための仕組みが、
  // いちばん必要な場面で動かなくなっていた。
  //
  // 控えは読み込み時なので、そのときは chrome.i18n が生きている。
  const TEXT = {
    noPost: message('errorNoPostFound', 'No post here. Right-click inside a post.'),
    disconnected: message('errorDisconnected', 'Lost the connection to the extension. Reload this page.'),
  };

  // 既定のロケールは en。読み込み時点で i18n が使えなかったときだけ控えを使う。
  function message(key, fallback) {
    try {
      const text = chrome.i18n && chrome.i18n.getMessage(key);
      return text || fallback;
    } catch (e) {
      return fallback;
    }
  }

  // 右クリックの直後にメニューが押される前提の仕組みなので、古い値は使わない。
  const CONTEXT_TTL_MS = 60_000;

  // 右クリック直前に割り出したURL。
  // メニューのクリックは background 側で起きるので、そこから問い合わせを受けて返す。
  // content script はページが開いている限り生き続けるため、
  // service worker のように途中で捨てられる心配がない。
  let lastContext = null; // { url, at, started, generation, source }
  let lastContextTimer = null;
  let contextGeneration = 0;

  // 参照そのものを消す。
  //
  // 問い合わせ時に経過時間を見るだけだと、60秒を過ぎた値は「使えない」が
  // 「消えていない」——次の操作が来るまで古い URL がメモリに残り続ける。
  // 文書に「60秒で捨てる」と書く以上、実際に捨てるようにする。
  function clearLastContext() {
    lastContext = null;
    if (lastContextTimer !== null) {
      clearTimeout(lastContextTimer);
      lastContextTimer = null;
    }
  }

  // 世代番号を見るのは、続けて右クリックしたときに、
  // 古いほうの timer が新しい context を消してしまわないようにするため。
  //
  // source は「リンクの上で右クリックしたか（link）」「ポストの中で
  // 右クリックしたか（fallback）」の別。消去の判定に使う。
  // background は前者を content script に聞かずに開けるので、
  // 遅れて届いた消去が後者を消してしまうのを防ぐ必要がある。
  function setLastContext(url, source) {
    clearLastContext();
    if (!url) return;

    const generation = ++contextGeneration;
    lastContext = { url, at: Date.now(), started: performance.now(), generation, source };

    // 自分の handle だけを片づける。
    //
    // 無条件に lastContextTimer = null とすると、停止中のタブなどで古い timer が
    // 遅れて動いたときに、そのとき動いている新しい timer の handle まで消えてしまう。
    // handle を失った timer は clearLastContext() で解除できなくなり、
    // 値を渡したあとも 60 秒後の callback だけが残る。
    const timerId = setTimeout(() => {
      if (lastContext && lastContext.generation === generation) {
        lastContext = null;
      }
      if (lastContextTimer === timerId) {
        lastContextTimer = null;
      }
    }, CONTEXT_TTL_MS);

    lastContextTimer = timerId;
  }

  /* ---------- 1. URL の割り出し ---------- */

  // 起点の要素から祖先をたどって、その要素が属するポストのURLを返す。見つからなければ null。
  //
  //   1. 途中の <a> が /status/ のリンクならそれを採る（タイムスタンプ、引用元の画像など）
  //   2. <article> に当たったら、その中のパーマリンクを採る
  //   3. どちらにも当たらずに文書の根まで来たら null（ポストの外だった）
  //
  // stopAtLink は、/status/ 以外のリンク（プロフィール、外部記事、ハッシュタグ）に
  // 当たったところで打ち切るかどうか。経路によって正解が違う。
  //
  //   Shift+Alt クリック  … 打ち切る。クリックは本来そのリンクへ遷移する操作なので、
  //                          それを奪ったうえで別のもの（囲みのポスト）を開かない
  //   右クリックメニュー  … 打ち切らない。利用者はメニューの
  //                          「このポストをシークレットウィンドウで開く」を選んでおり、
  //                          本来の遷移を奪ってもいない。文言どおりポストを返す
  function resolveStatusUrl(start, stopAtLink) {
    return resolveStatusTarget(start, stopAtLink).url;
  }

  // URL と、それをどこから採ったか（link / fallback）を返す。
  // 消去の判定に経路が要るので、割り出しの中で分かるここで記録する。
  function resolveStatusTarget(start, stopAtLink) {
    let el = start && start.nodeType === Node.TEXT_NODE ? start.parentElement : start;

    while (el && el !== document.documentElement) {
      // SVG の <a> もリンクとして扱う。古い href は接頭辞によらず名前空間で読む。
      // href の指定がない <a> はリンクではないので、本文の探索を続ける。
      const svgLink = el.localName === 'a' && el.namespaceURI === 'http://www.w3.org/2000/svg';
      if (el.tagName === 'A' || svgLink) {
        const href = el.getAttribute('href') ??
          (svgLink ? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') : null);
        if (href !== null) {
          const url = postUrl(href);
          if (url) return { url, source: 'link' };
          if (stopAtLink) return { url: null, source: null };
        }
      }
      if (el.tagName === 'ARTICLE') {
        return { url: permalinkUrl(el), source: 'fallback' };
      }
      el = el.parentElement;
    }
    return { url: null, source: null };
  }

  // article の中からパーマリンクを取り出す。
  // 「最初の /status/ リンク」ではなく <time> を包むリンクを先に見る。
  // 実測（2026-08-03・ログイン状態の x.com・52件）では両者は一致したが、
  // 画面によっては /analytics や引用元のリンクが文書順で先に来ることがある。
  function permalinkUrl(article) {
    let fallback = null;
    for (const link of article.querySelectorAll('a[href*="/status/"]')) {
      // 別のポストや、再描画で隠れた部分のリンクは本文の候補にしない。
      if (link.closest('article, [hidden]') !== article) continue;
      const url = postUrl(link.getAttribute('href'));
      if (!url) continue;
      const time = link.querySelector('time:not([hidden], [hidden] *)');
      const card = link.closest('div[role="link"]');
      if (card && article.contains(card)) {
        // ポスト全体を包む箱と、時刻リンクだけを包む箱は引用・カードと区別する。
        const wrapsPost = wrapsOnly(article, card);
        const wrapsTime = time && wrapsOnly(card, link);
        if (!wrapsPost && !wrapsTime) continue;
      }
      if (time) return url;
      if (!fallback) fallback = url;
    }
    return fallback;
  }

  // 途中に要素があっても、別の要素や本文が枝分かれしていなければ同じ囲み。
  function wrapsOnly(wrapper, inner) {
    for (let el = inner; el !== wrapper; el = el.parentElement) {
      if (el.parentElement.childElementCount !== 1) return false;
    }
    return wrapper.textContent.trim() === inner.textContent.trim();
  }

  // ページ内の href は相対形（/alice/status/123）で書かれているので、
  // このページのURLを基準として渡す。判定そのものは post-url.js が持つ。
  function postUrl(href) {
    return PostCloakUrl.toPostUrl(href, location.href);
  }

  /* ---------- 2. 右クリック ---------- */

  // capture 段で拾い、bubble 段での伝播停止の影響を受けにくくする。
  // ただし、より先に登録された window / document の capture listener による
  // 伝播停止まで防げるわけではない。
  // preventDefault はしない（Chrome 標準のメニューはそのまま出す）。
  // listener は外せるように名前を付けて持つ（6. を参照）。
  function onContextMenu(e) {
    // ページ側の script が作った合成イベントは受け取らない。
    // 共有された DOM の上では、ページ側が contextmenu を自分で dispatch できる。
    // それを利用者の操作として扱うと、望まないシークレットウィンドウが開いたり、
    // 直前の右クリック対象を横から書き換えられたりする。
    if (!e.isTrusted) return;

    // 右クリックは打ち切らない（メニューの文言どおりポストを返す）
    const target = resolveStatusTarget(e.target, false);
    setLastContext(target.url, target.source);
  }
  // document ではなく window で受ける。イベントは window に先に届くので、ページの処理が
  // window でイベントを止めると document には来ず、前の右クリックで控えたポストを開いてしまう。
  // この script は document_start で入るため、window ではページの処理より先に呼ばれる。
  window.addEventListener('contextmenu', onContextMenu, true);

  /* ---------- 3. Shift+Alt クリック ---------- */

  function onClick(e) {
    // 合成イベントは受け取らない（上の contextmenu と同じ理由）
    if (!e.isTrusted) return;
    // Ctrl / Command が一緒に押されているときは対象外。
    // Windows の多くのキーボード配列（US-International など）では AltGr が
    // Ctrl+Alt として届くので、これを除かないと AltGr で記号を打ちながら
    // クリックしただけで反応してしまう。文書どおり「Shift+Alt だけ」にする。
    //
    // AltGr が Ctrl+Alt として届かない配列・環境もあるので、修飾キーの状態を
    // 直接も見る。getModifierState は古い環境に無いことがあるため存在確認つき。
    const altGraph =
      typeof e.getModifierState === 'function' && e.getModifierState('AltGraph');
    if (e.ctrlKey || e.metaKey || altGraph) return;
    if (!e.shiftKey || !e.altKey) return;

    // Shift+Alt は本来の遷移を奪うので、/status/ 以外のリンク上では打ち切る
    const url = resolveStatusUrl(e.target, true);
    // 見つからないときは preventDefault しない。
    // ポスト以外の場所での Shift+Alt クリックを、拡張が黙って飲み込まないため。
    if (!url) return;

    // X の行クリックによる遷移は、click が既に defaultPrevented なら走らない。
    // stopPropagation は X 側の実装が変わったときの保険。
    e.preventDefault();
    e.stopPropagation();
    send({ type: 'open', url });
  }
  document.addEventListener('click', onClick, true);

  /* ---------- 4. background とのやりとり ---------- */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'getContextTarget') {
      const ctx = lastContext;
      // 一度渡した値は捨てる。取っておくと、次に右クリックが届かなかったときに
      // 前のポストを開いてしまう（旧実装のいちばん困る挙動と同じ症状になる）。
      // timer も一緒に解除する。
      clearLastContext();
      // timer は停止中のタブなどで遅れて動くことがあるので、時刻の判定も残す。
      // 時計の巻き戻しで期限が延びないよう、単調時計も見る。
      // スリープ中に単調時計が止まる環境のため、実時刻も引き続き確かめる。
      const age = ctx && Date.now() - ctx.at;
      const fresh = ctx && age >= 0 && age < CONTEXT_TTL_MS &&
        performance.now() - ctx.started < CONTEXT_TTL_MS;
      if (!fresh) notify(TEXT.noPost);
      sendResponse({ url: fresh ? ctx.url : null });
      return false;
    }
    // 右クリックした先が、それ自体ポストのURLだった場合、background は
    // このタブへ問い合わせずに開ける。その経路だと、直前の contextmenu で
    // 保存した値だけが残ってしまうので、開く前に消してもらう。
    // 画面には何も出さない（利用者から見れば操作は成功している）。
    if (msg && msg.type === 'clearContextTarget') {
      // 消す対象を指定しない消去は受け付けない。
      // 消去の依頼は非同期に届くので、遅れて着いた古い依頼が、その後に
      // 控えた別のポストを消してしまう。判定は「いま控えている値と、
      // 開こうとしている値が同じか」で行う。
      const expected = PostCloakUrl.toPostUrl(msg.expectedUrl, location.href);
      if (!expected) {
        sendResponse({ cleared: false, reason: 'invalid' });
      } else if (!lastContext) {
        sendResponse({ cleared: false, reason: 'empty' });
      } else if (lastContext.url !== expected) {
        sendResponse({ cleared: false, reason: 'mismatch' });
      } else if (lastContext.source !== 'link') {
        // URL は同じでも、これは「リンクの上での右クリック」で作られた値ではない。
        // 消去の依頼が飛んだあとに、同じポストの本文を右クリックした場合がこれで、
        // その値はメニューを押したときに必要になる。消してはいけない。
        sendResponse({ cleared: false, reason: 'superseded' });
      } else {
        clearLastContext();
        sendResponse({ cleared: true });
      }
      return false;
    }
    if (msg && msg.type === 'notify') {
      notify(msg.text || TEXT.noPost);
      return false;
    }
    return false;
  });

  // 拡張を更新・無効化した直後はこのタブの content script が孤立していることがある。
  // そのときの sendMessage は例外になるので、握り潰さず画面に出す。
  function send(payload) {
    try {
      const p = chrome.runtime.sendMessage(payload);
      if (p && typeof p.catch === 'function') p.catch(onSendError);
    } catch (e) {
      onSendError(e);
    }
  }

  function onSendError(e) {
    if (retired) return; // 外したあとに遅れて届いた失敗は出さない（6. を参照）
    console.error('[PostCloak] background へ渡せませんでした:', e);
    notify(TEXT.disconnected);
    // 文脈を失ったと分かった時点で、この版の listener を外す（6. を参照）。
    // 帯はこの回だけ出す。生きている版の一時的な失敗では外さない。
    if (!isContextAlive()) retire();
  }

  /* ---------- 5. 画面への通知 ---------- */

  // alert() は操作を止めてしまううえ、どこから出たのかも伝わらないので使わない。
  // 数秒で消える小さな帯を出す。スタイルは要素へ直接当てる
  // （ページ側の CSS とも Content-Security-Policy とも干渉しないため）。
  let toastEl = null;
  let toastTimer = null;

  function notify(text) {
    if (!text || !document.body) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      // 読み上げ環境へも同じ内容を届ける。role="status" は割り込まずに読ませる指定で、
      // フォーカスは動かない（この帯は操作対象ではなく、押せる要素も持たない）。
      toastEl.setAttribute('role', 'status');
      toastEl.setAttribute('aria-live', 'polite');
      toastEl.setAttribute('aria-atomic', 'true');
      Object.assign(toastEl.style, {
        position: 'fixed',
        left: '50%',
        bottom: '24px',
        transform: 'translateX(-50%)',
        maxWidth: 'min(90vw, 420px)',
        padding: '10px 16px',
        borderRadius: '9999px',
        background: 'rgba(15,20,25,.92)',
        color: '#fff',
        // Windows では Segoe UI、日本語が入る場合は Yu Gothic UI / Meiryo へ落とす。
        // ページ側の font-family を継承しないよう、ここで明示する。
        font: '14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Yu Gothic UI", Meiryo, Roboto, Arial, sans-serif',
        textAlign: 'center',
        // 他の拡張が最大値を使うことがあるので、こちらも最大値に揃える。
        zIndex: '2147483647',
        pointerEvents: 'none',
        boxShadow: '0 2px 12px rgba(0,0,0,.35)',
      });
    }
    toastEl.textContent = text;
    if (!toastEl.isConnected) document.body.appendChild(toastEl);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.remove(), 4000);
  }

  /* ---------- 6. 拡張を更新したあとの既存タブ ---------- */

  // 拡張を更新すると、このタブに残った古い版は文脈を失ったまま listener だけが残る。
  // そこへ background が新しい版を入れ直す（reviveContentScript）と、同じ文書に
  // 2つの版が併存し、1回の Shift+Alt クリックで新しい版がポストを開き、
  // 古い版が「拡張とつながっていません」の帯を出す——成功と失敗が同時に見える。
  //
  // 2つの版は文書を共有するが、chrome も JS の大域も共有しない（共有していれば
  // 古い版も送れているはずで、上の症状は出ない）。だから知らせは文書の上の
  // イベントで渡す。新しい版は読み込み時にこのイベントを出し、受け取った版は
  // 自分の文脈が死んでいるときだけ listener を外す。
  //
  // ページ側の script も同じイベントを dispatch できるので isTrusted は見ない
  // （script が出したイベントは常に false）。代わりに、生きている版は外さない。
  // ページから拡張を黙らせることはできない。
  const REVIVED_EVENT = 'postcloak-revived';

  // 文脈を失った content script では chrome.runtime.id が undefined になる。
  // chrome そのものに触れるだけで例外になる場合に備えて try で包む。
  function isContextAlive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  // 一度外した版は、遅れて届いた送信の失敗にも反応しない。外したあとに失敗が
  // 届く順序だと、新しい版が引き継いだ文書へ古い版の帯が新しく出てしまうため。
  let retired = false;

  // 新しい版が入ったら、古い版は listener を外し、自分の帯も片づける。
  // 送れずに外した版（onSendError）がその回に出した「つながっていません」の帯が
  // まだ出ていると、新しい版の「準備ができました」と同じ位置に重なるため。
  // このため、送れずに外した版もこの知らせの待ち受けだけは残し、
  // 片づけ終えたところで外す。
  function onRevived() {
    if (isContextAlive()) return;
    retire();
    dismissToast();
    document.removeEventListener(REVIVED_EVENT, onRevived);
  }

  // contextmenu と click の listener を外す。帯は消さない——送れずに外す回は、
  // 直前に出した帯をこの回だけは見せるため（消すのは onRevived）。
  function retire() {
    retired = true;
    window.removeEventListener('contextmenu', onContextMenu, true);
    document.removeEventListener('click', onClick, true);
    clearLastContext();
  }

  function dismissToast() {
    clearTimeout(toastTimer);
    toastTimer = null;
    if (toastEl) toastEl.remove();
  }

  document.addEventListener(REVIVED_EVENT, onRevived);
  document.dispatchEvent(new Event(REVIVED_EVENT));
})();
