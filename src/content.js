// MD Reader Comfortable — content script
//
// Chrome が file:///…/*.md をプレーンテキストとして描画した <pre> を乗っ取り、
// 「目次 | 本文」の 2 カラムに描き直す。
//
// 流れ:
//   1. Markdown ソースを取得（background 経由で UTF-8 として読み直し、失敗時は <pre> の中身）
//   2. marked + KaTeX で HTML 化し、```mermaid を図にする
//   3. 本文の <img> / <table> を番号付きの図表としてまとめる（本文中のその位置に置く）
//   4. 本文中の「図1」「表2」を図表へのリンクにする
//   5. 見出しから目次を作る
//   6. 本文のスクロールに合わせて目次の現在位置を強調する
//   7. 本文を拡大縮小する（CSS zoom。倍率は保存する）
//   8. 本文右上のメニューから「左右の余白を縮小する」を選ぶと、本文を横幅いっぱいに広げる
//      （Notion の同名の設定と同じ。保存する）
//   9. 本文右上のメニューから「編集」を選んだときだけ、本文を Markdown の入力欄に切り替える
//      （保存は File System Access API。初回だけ保存先ダイアログで同じファイルを選ぶ）
(() => {
  'use strict';

  // Chrome のプレーンテキスト表示は <body><pre>…</pre></body> の形
  const pre = document.querySelector('body > pre');
  if (!pre || document.body.children.length > 2) return;
  if (!/\.(md|markdown)$/i.test(location.pathname)) return;

  const LAYOUT_KEY = 'mrc:layout';
  const POLL_MS = 2000;
  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 3;
  const ZOOM_STEP = 0.1;
  const BODY_FONT_PX = 16; // viewer.css の body font-size と合わせる
  const HANDLE_DB = 'mrc-handles'; // 保存先のファイルハンドルを URL ごとに覚えておく IndexedDB

  const state = {
    source: null,
    bgFetchWorks: false,
    items: new Map(), // key ("fig:1" / "tab:2") -> { el, label, kind }
    headings: [],
    activeHeading: null,
    layout: loadLayout(),
    edit: {
      on: false,
      base: null, // 編集を始めた時点（または最後に保存した時点）のファイルの中身
      dirty: false,
      diskChanged: false, // 編集中にファイルが外部で書き換わった
      handle: null, // 保存先の FileSystemFileHandle
      bodyScroll: 0,
      saving: false,
    },
    el: {},
  };

  // ---------------------------------------------------------------- utils

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  function loadLayout() {
    // wide: 左右の余白を縮小して本文を横幅いっぱいに広げるか
    const def = { tocW: 240, tocOn: true, bodyZoom: 1, wide: false };
    try {
      return { ...def, ...JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') };
    } catch {
      return def;
    }
  }

  function saveLayout() {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(state.layout));
    } catch {
      /* private window など */
    }
  }

  // container のスクロール座標系における el の上端
  function offsetIn(el, container) {
    return el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
  }

  function rafThrottle(fn) {
    let queued = false;
    return () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        fn();
      });
    };
  }

  // ---------------------------------------------------------------- source

  async function fetchViaBackground() {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'mrc:fetch', url: location.href });
      if (r && r.ok && typeof r.text === 'string') return r.text;
    } catch {
      /* background が無い / file access 無効 */
    }
    return null;
  }

  async function loadSource() {
    const text = await fetchViaBackground();
    if (text !== null) {
      state.bgFetchWorks = true;
      return text;
    }
    return pre.textContent;
  }

  // ---------------------------------------------------------------- markdown

  function renderTex(tex, display) {
    try {
      return katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: 'ignore' });
    } catch (e) {
      return `<code class="mrc-math-error">${escapeHtml(tex)}</code>`;
    }
  }

  function mathSpan(tex, display) {
    return `<span class="mrc-math${display ? ' mrc-math-display' : ''}" data-tex="${escapeHtml(tex)}">${renderTex(tex, display)}</span>`;
  }

  function setupMarked() {
    const blockMath = {
      name: 'blockMath',
      level: 'block',
      start(src) {
        const m = /^\$\$/m.exec(src);
        return m ? m.index : undefined;
      },
      tokenizer(src) {
        const m = /^\$\$\n?([\s\S]+?)\n?\$\$(?:\n+|$)/.exec(src);
        if (m) return { type: 'blockMath', raw: m[0], text: m[1].trim() };
        return undefined;
      },
      renderer(token) {
        return `<div class="mrc-math-block">${mathSpan(token.text, true)}</div>\n`;
      },
    };

    const inlineMath = {
      name: 'inlineMath',
      level: 'inline',
      start(src) {
        const i = src.indexOf('$');
        return i === -1 ? undefined : i;
      },
      tokenizer(src) {
        // GitHub 形式 $`...`$ — 中身をそのまま数式として扱う
        let m = /^\$`([^`\n]+?)`\$/.exec(src);
        if (m) return { type: 'inlineMath', raw: m[0], text: m[1] };
        // 通常の $...$ — 開き直後・閉じ直前が空白でないもの、閉じの後ろが数字でないもの
        m = /^\$((?:\\\$|[^$\n])+?)\$(?!\d)/.exec(src);
        if (m && !/^\s/.test(m[1]) && !/\s$/.test(m[1])) {
          return { type: 'inlineMath', raw: m[0], text: m[1].replace(/\\\$/g, '$') };
        }
        return undefined;
      },
      renderer(token) {
        return mathSpan(token.text, false);
      },
    };

    marked.use({ gfm: true, breaks: false, extensions: [blockMath, inlineMath] });
  }

  // 段落や箇条書きの中身が数式 1 つだけなら display モードで描き直す
  function promoteSoloMath(article) {
    for (const span of article.querySelectorAll('.mrc-math:not(.mrc-math-display)')) {
      const parent = span.parentElement;
      if (!parent || !/^(P|LI|TD|TH)$/.test(parent.tagName)) continue;
      const others = Array.from(parent.childNodes).filter((n) => {
        if (n === span) return false;
        if (n.nodeType === Node.TEXT_NODE) return n.textContent.trim() !== '';
        return !(n.tagName === 'UL' || n.tagName === 'OL'); // 子リストは無視
      });
      if (others.length) continue;
      span.classList.add('mrc-math-display', 'mrc-math-solo');
      span.innerHTML = renderTex(span.dataset.tex, true);
    }
  }

  const DIAGRAM_OPEN_HTML =
    '<button type="button" class="mrc-mermaid-open" title="全画面で表示" aria-label="図を全画面で表示"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4"/></svg></button>';

  // ```mermaid のコードブロックを図に描き直す。描画は非同期なので、終わったものから差し替える。
  // 書き間違いがあれば、エラーと元のコードをその場に出す（他の図や本文の描画は止めない）
  let mermaidReady = false;
  let mermaidSeq = 0;
  function renderMermaid(article) {
    if (typeof mermaid === 'undefined') return;
    if (!mermaidReady) {
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default' });
      mermaidReady = true;
    }
    for (const code of article.querySelectorAll('pre > code.language-mermaid')) {
      const pre = code.parentElement;
      const src = code.textContent;
      const box = document.createElement('div');
      box.className = 'mrc-mermaid';
      if (pre.dataset.mrcLine !== undefined) box.dataset.mrcLine = pre.dataset.mrcLine;
      pre.replaceWith(box);
      box.appendChild(pre); // 描けるまでは元のコードを見せておく
      const id = `mrc-mermaid-${++mermaidSeq}`;
      mermaid
        .render(id, src)
        .then(({ svg }) => {
          box.innerHTML = `<div class="mrc-mermaid-view">${svg}</div>${DIAGRAM_OPEN_HTML}`;
        })
        .catch((e) => {
          document.getElementById(id)?.remove();
          document.getElementById(`d${id}`)?.remove();
          const err = document.createElement('p');
          err.className = 'mrc-mermaid-error';
          err.textContent = `Mermaid の図を描けませんでした: ${String(e && e.message ? e.message : e).split('\n')[0]}`;
          box.prepend(err);
        });
    }
  }

  // ---------------------------------------------------------------- shell

  function buildShell() {
    const meta = document.createElement('meta');
    meta.setAttribute('charset', 'utf-8');
    document.head.appendChild(meta);
    const scheme = document.createElement('meta');
    scheme.name = 'color-scheme';
    scheme.content = 'light dark';
    document.head.appendChild(scheme);
    const katexCss = document.createElement('link');
    katexCss.rel = 'stylesheet';
    katexCss.href = chrome.runtime.getURL('vendor/katex/katex.min.css');
    document.head.appendChild(katexCss);

    document.documentElement.classList.add('mrc');
    document.body.className = 'mrc';
    document.body.innerHTML = `
      <div class="mrc-root">
        <aside class="mrc-pane mrc-toc" aria-label="目次">
          <div class="mrc-pane-head"><span>目次</span></div>
          <nav class="mrc-pane-body mrc-toc-list"></nav>
        </aside>
        <div class="mrc-gutter" data-target="toc"></div>
        <main class="mrc-pane mrc-body">
          <div class="mrc-zoom-bar">${zoomControlHtml('body')}${menuHtml()}</div>
          <article class="mrc-article"></article>
          <div class="mrc-editor" hidden>
            <div class="mrc-editor-bar">
              <button type="button" class="mrc-editor-save" title="ファイルに保存（⌘S / Ctrl+S）">保存</button>
              <button type="button" class="mrc-editor-close" title="編集をやめて閲覧に戻る">閲覧に戻る</button>
              <span class="mrc-editor-status" aria-live="polite"></span>
            </div>
            <textarea class="mrc-editor-text" spellcheck="false" aria-label="Markdown"></textarea>
          </div>
        </main>
      </div>
      <div class="mrc-toolbar">
        <button type="button" data-action="toc" title="目次の表示 / 非表示（[ キー）">目次</button>
        <span class="mrc-toolbar-status" title="ファイルの更新を監視中"></span>
      </div>
      <div class="mrc-lightbox" hidden><div class="mrc-lightbox-inner"></div></div>
      <div class="mrc-diagram" role="dialog" aria-modal="true" aria-label="図の全画面表示" hidden>
        <div class="mrc-diagram-stage"></div>
        <div class="mrc-diagram-bar">
          <button type="button" data-diagram="out" title="縮小（- キー）" aria-label="縮小">−</button>
          <button type="button" data-diagram="fit" class="mrc-diagram-value" title="画面に合わせる（0 キー）"></button>
          <button type="button" data-diagram="in" title="拡大（+ キー）" aria-label="拡大">+</button>
          <button type="button" data-diagram="close" title="閉じる（Esc）">閉じる</button>
        </div>
      </div>
    `;

    state.el = {
      root: document.querySelector('.mrc-root'),
      toc: document.querySelector('.mrc-toc-list'),
      tocPane: document.querySelector('.mrc-toc'),
      body: document.querySelector('.mrc-body'),
      article: document.querySelector('.mrc-article'),
      toolbar: document.querySelector('.mrc-toolbar'),
      status: document.querySelector('.mrc-toolbar-status'),
      lightbox: document.querySelector('.mrc-lightbox'),
      diagram: document.querySelector('.mrc-diagram'),
      zooms: Array.from(document.querySelectorAll('.mrc-zoom')),
      menuBtn: document.querySelector('.mrc-menu-btn'),
      menu: document.querySelector('.mrc-menu'),
      editor: document.querySelector('.mrc-editor'),
      editorText: document.querySelector('.mrc-editor-text'),
      editorStatus: document.querySelector('.mrc-editor-status'),
    };

    applyLayout();
    setupGutters();
    setupToolbar();
    setupZoom();
    setupLightbox();
    setupDiagram();
    setupFigureEvents();
    setupMenu();
    setupEditor();
    setupKeys();
  }

  function applyLayout() {
    const { root } = state.el;
    const L = state.layout;
    root.style.setProperty('--mrc-toc-w', `${L.tocW}px`);
    root.style.setProperty('--mrc-body-zoom', String(L.bodyZoom));
    root.classList.toggle('mrc-toc-off', !L.tocOn);
    root.classList.toggle('mrc-wide', L.wide);
    for (const b of state.el.toolbar.querySelectorAll('button[data-action="toc"]')) {
      b.classList.toggle('is-on', L.tocOn);
      b.setAttribute('aria-pressed', String(L.tocOn));
    }
    // 本文の倍率は文字サイズ（px）で表示する
    for (const z of state.el.zooms) {
      const v = z.querySelector('.mrc-zoom-value');
      v.textContent = `${Math.round(BODY_FONT_PX * L[`${z.dataset.zoom}Zoom`])}px`;
      v.title = `本文の文字サイズ。クリックで ${BODY_FONT_PX}px に戻す`;
    }
  }

  function setupGutters() {
    for (const g of document.querySelectorAll('.mrc-gutter')) {
      g.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const startX = e.clientX;
        const startW = state.layout.tocW;
        document.body.classList.add('mrc-resizing');
        const onMove = (ev) => {
          const w = Math.max(140, Math.min(window.innerWidth * 0.6, startW + ev.clientX - startX));
          state.layout.tocW = w;
          applyLayout();
        };
        const onUp = () => {
          document.body.classList.remove('mrc-resizing');
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          saveLayout();
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      });
    }
  }

  function toggle(action) {
    const L = state.layout;
    if (action === 'toc') L.tocOn = !L.tocOn;
    else if (action === 'wide') L.wide = !L.wide;
    applyLayout();
    saveLayout();
  }

  function setupToolbar() {
    state.el.toolbar.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-action]');
      if (b) toggle(b.dataset.action);
    });
  }

  // 本文の拡大縮小。target は 'body'（倍率は layout[`${target}Zoom`] に持つ）
  function zoomControlHtml(target) {
    const icon = (extra) =>
      `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.5"/><path d="M9.8 9.8 14 14"/>${extra}</svg>`;
    return `
      <div class="mrc-zoom" data-zoom="${target}" role="group" aria-label="拡大縮小">
        <button type="button" data-step="-1" title="縮小">${icon('<path d="M4.5 6.5h4"/>')}</button>
        <button type="button" class="mrc-zoom-value" title="100% に戻す"></button>
        <button type="button" data-step="1" title="拡大">${icon('<path d="M4.5 6.5h4M6.5 4.5v4"/>')}</button>
      </div>`;
  }

  function setZoom(target, value) {
    const z = Math.round(Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, value)) * 10) / 10;
    state.layout[`${target}Zoom`] = z;
    applyLayout();
    saveLayout();
  }

  function setupZoom() {
    for (const z of state.el.zooms) {
      const target = z.dataset.zoom;
      z.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        const cur = state.layout[`${target}Zoom`];
        setZoom(target, b.dataset.step ? cur + Number(b.dataset.step) * ZOOM_STEP : 1);
      });
    }
  }

  function setupKeys() {
    window.addEventListener('keydown', (e) => {
      if (state.edit.on && (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveEdit();
        return;
      }
      if (diagram) {
        onDiagramKey(e);
        return;
      }
      if (e.key === 'Escape') closeMenu();
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.key === '[') toggle('toc');
      else if (e.key === ']') toggle('wide');
      else if (e.key === 'Escape') closeLightbox();
    });
  }

  // 図表の画像・表をクリックすると拡大表示する
  function setupLightbox() {
    const { lightbox, article } = state.el;
    const inner = lightbox.querySelector('.mrc-lightbox-inner');
    const onClick = (e) => {
      const img = e.target.closest('.mrc-fig img');
      const table = img ? null : e.target.closest('.mrc-fig-table table');
      if (!img && !table) return;
      inner.innerHTML = '';
      if (img) {
        const big = document.createElement('img');
        big.src = img.src;
        big.alt = img.alt;
        inner.appendChild(big);
      } else {
        inner.appendChild(table.cloneNode(true));
      }
      lightbox.classList.toggle('is-table', !!table);
      lightbox.hidden = false;
    };
    article.addEventListener('click', onClick);
    lightbox.addEventListener('click', (e) => {
      // 表の中を選択・スクロールできるよう、表の外側のクリックだけで閉じる
      if (e.target.closest('table')) return;
      closeLightbox();
    });
  }

  function closeLightbox() {
    state.el.lightbox.hidden = true;
  }

  // ---------------------------------------------------------------- diagram

  // Mermaid の図の全画面表示。transform ではなく SVG の幅・高さを変えるので、拡大してもぼやけない。
  // 開いている間だけ diagram に { svg, w, h, scale, x, y, fitted, opener } を持つ（x, y は図の左上の位置）
  const DIAGRAM_MAX = 8;
  const DIAGRAM_STEP = 1.25;
  const DIAGRAM_PAD = 32;
  let diagram = null;

  function setupDiagram() {
    const el = state.el.diagram;
    const stage = el.querySelector('.mrc-diagram-stage');
    state.el.article.addEventListener('click', (e) => {
      const b = e.target.closest('.mrc-mermaid-open');
      if (b) openDiagram(b);
    });
    el.querySelector('.mrc-diagram-bar').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-diagram]');
      if (!b || !diagram) return;
      if (b.dataset.diagram === 'in') zoomDiagram(DIAGRAM_STEP);
      else if (b.dataset.diagram === 'out') zoomDiagram(1 / DIAGRAM_STEP);
      else if (b.dataset.diagram === 'fit') fitDiagram();
      else closeDiagram();
    });
    // 2 本指スクロール・ホイールで移動、ピンチ（ctrlKey 付きの wheel として届く）か ⌘ + ホイールで拡大縮小
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (!diagram) return;
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.clientHeight : 1;
        if (e.ctrlKey || e.metaKey) {
          const d = Math.max(-50, Math.min(50, e.deltaY * unit));
          zoomDiagram(Math.exp(-d * 0.01), e.clientX, e.clientY);
        } else {
          moveDiagram(-e.deltaX * unit, -e.deltaY * unit);
        }
      },
      { passive: false },
    );
    let last = null;
    stage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      last = { x: e.clientX, y: e.clientY };
      stage.setPointerCapture(e.pointerId);
    });
    stage.addEventListener('pointermove', (e) => {
      if (!last || !diagram) return;
      moveDiagram(e.clientX - last.x, e.clientY - last.y);
      last = { x: e.clientX, y: e.clientY };
    });
    stage.addEventListener('lostpointercapture', () => {
      last = null;
    });
    window.addEventListener('resize', () => {
      if (diagram && diagram.fitted) fitDiagram();
    });
    // 全画面中の Esc はブラウザが受け取り keydown が届かないので、全画面が終わったことで閉じる
    document.addEventListener('fullscreenchange', () => {
      if (diagram && !document.fullscreenElement) closeDiagram();
    });
  }

  function openDiagram(opener) {
    const src = opener.closest('.mrc-mermaid').querySelector('.mrc-mermaid-view svg');
    if (!src) return;
    const el = state.el.diagram;
    const svg = src.cloneNode(true);
    const vb = src.viewBox.baseVal;
    const rect = src.getBoundingClientRect();
    const w = (vb && vb.width) || rect.width || 1;
    const h = (vb && vb.height) || rect.height || 1;
    if (!vb || !vb.width) svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.style.maxWidth = 'none';
    el.querySelector('.mrc-diagram-stage').replaceChildren(svg);
    el.hidden = false;
    diagram = { svg, w, h, scale: 1, x: 0, y: 0, fitted: true, opener };
    fitDiagram();
    el.querySelector('[data-diagram="close"]').focus({ preventScroll: true });
    // 全画面にできない環境では、ウィンドウいっぱいの表示のまま使う
    el.requestFullscreen?.().then(
      () => {
        if (!diagram) document.exitFullscreen().catch(() => {}); // 全画面になる前に閉じられた
      },
      () => {},
    );
  }

  function closeDiagram() {
    if (!diagram) return;
    const { opener } = diagram;
    diagram = null;
    const el = state.el.diagram;
    el.hidden = true;
    el.querySelector('.mrc-diagram-stage').replaceChildren();
    if (document.fullscreenElement === el) document.exitFullscreen().catch(() => {});
    if (opener.isConnected) opener.focus({ preventScroll: true });
  }

  function diagramFitScale() {
    const { clientWidth, clientHeight } = state.el.diagram;
    const fit = Math.min((clientWidth - DIAGRAM_PAD * 2) / diagram.w, (clientHeight - DIAGRAM_PAD * 2) / diagram.h);
    return Math.max(0.01, Math.min(DIAGRAM_MAX, fit));
  }

  function fitDiagram() {
    const { clientWidth, clientHeight } = state.el.diagram;
    diagram.scale = diagramFitScale();
    diagram.x = (clientWidth - diagram.w * diagram.scale) / 2;
    diagram.y = (clientHeight - diagram.h * diagram.scale) / 2;
    diagram.fitted = true;
    drawDiagram();
  }

  // (cx, cy) の下にある点を動かさずに拡大縮小する。省略時は画面の中央
  function zoomDiagram(factor, cx = state.el.diagram.clientWidth / 2, cy = state.el.diagram.clientHeight / 2) {
    const min = Math.min(0.25, diagramFitScale());
    const next = Math.max(min, Math.min(DIAGRAM_MAX, diagram.scale * factor));
    const k = next / diagram.scale;
    diagram.x = cx - (cx - diagram.x) * k;
    diagram.y = cy - (cy - diagram.y) * k;
    diagram.scale = next;
    moveDiagram(0, 0);
  }

  // 図を見失わないよう、端から少なくとも 80px は画面に残す
  function moveDiagram(dx, dy) {
    const { clientWidth, clientHeight } = state.el.diagram;
    const clamp = (pos, size, view) => {
      const keep = Math.min(80, size);
      return Math.max(keep - size, Math.min(view - keep, pos));
    };
    diagram.x = clamp(diagram.x + dx, diagram.w * diagram.scale, clientWidth);
    diagram.y = clamp(diagram.y + dy, diagram.h * diagram.scale, clientHeight);
    diagram.fitted = false;
    drawDiagram();
  }

  function drawDiagram() {
    const { svg, w, h, scale, x, y } = diagram;
    svg.style.width = `${w * scale}px`;
    svg.style.height = `${h * scale}px`;
    svg.style.transform = `translate(${x}px, ${y}px)`;
    state.el.diagram.querySelector('.mrc-diagram-value').textContent = `${Math.round(scale * 100)}%`;
  }

  function onDiagramKey(e) {
    if (e.key === 'Escape') closeDiagram();
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '+' || e.key === '=') zoomDiagram(DIAGRAM_STEP);
    else if (e.key === '-') zoomDiagram(1 / DIAGRAM_STEP);
    else if (e.key === '0') fitDiagram();
  }

  // ---------------------------------------------------------------- menu

  function menuHtml() {
    return `
      <div class="mrc-menu-wrap">
        <button type="button" class="mrc-menu-btn" title="メニュー" aria-haspopup="menu" aria-expanded="false">
          <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="13" cy="8" r="1.3"/></svg>
        </button>
        <div class="mrc-menu" role="menu" hidden>
          <button type="button" role="menuitemcheckbox" data-menu="wide" aria-checked="false" title="本文を横幅いっぱいに広げる（] キー）"><span class="mrc-menu-check" aria-hidden="true"></span>左右の余白を縮小する</button>
          <button type="button" role="menuitem" data-menu="edit"><span class="mrc-menu-check" aria-hidden="true"></span><span class="mrc-menu-label">編集</span></button>
        </div>
      </div>`;
  }

  function setupMenu() {
    const { menuBtn, menu } = state.el;
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (menu.hidden) openMenu();
      else closeMenu();
    });
    menu.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-menu]');
      if (!b) return;
      closeMenu();
      if (b.dataset.menu === 'wide') {
        keepReadingPosition(() => toggle('wide'));
      } else if (b.dataset.menu === 'edit') {
        if (state.edit.on) exitEdit();
        else enterEdit();
      }
    });
    document.addEventListener('click', (e) => {
      if (!menu.hidden && !e.target.closest('.mrc-menu-wrap')) closeMenu();
    });
  }

  // 本文の幅が変わると折り返しが変わって読んでいた位置がずれるので、画面上端にかかっている
  // ブロックの「どこまで読んでいたか」（高さに対する割合）を変更の前後で保つ
  function keepReadingPosition(change) {
    const { body, article } = state.el;
    if (state.edit.on || body.scrollTop <= 0) {
      change();
      return;
    }
    const top = body.getBoundingClientRect().top;
    const anchor = Array.from(article.children).find((c) => c.getBoundingClientRect().bottom > top);
    if (!anchor) {
      change();
      return;
    }
    const r0 = anchor.getBoundingClientRect();
    const frac = r0.height ? (top - r0.top) / r0.height : 0;
    change();
    const r1 = anchor.getBoundingClientRect();
    body.scrollTop += r1.top + frac * r1.height - top;
  }

  function openMenu() {
    const { menuBtn, menu } = state.el;
    menu.querySelector('[data-menu="edit"] .mrc-menu-label').textContent = state.edit.on ? '閲覧に戻る' : '編集';
    menu.querySelector('[data-menu="wide"]').setAttribute('aria-checked', String(state.layout.wide));
    menu.hidden = false;
    menuBtn.setAttribute('aria-expanded', 'true');
  }

  function closeMenu() {
    const { menuBtn, menu } = state.el;
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    menuBtn.setAttribute('aria-expanded', 'false');
  }

  // ---------------------------------------------------------------- edit
  //
  // 既定は閲覧専用。メニューで「編集」を選んだときだけ、本文カラムを生の Markdown の
  // 入力欄に置き換える。content script は file:// に書き込めないので、保存は
  // File System Access API で行う: 初回の保存で保存先ダイアログを出し、同じファイルを
  // 選んでもらう。選んだハンドルは URL ごとに IndexedDB に覚え、次回からは書き込み許可の
  // 確認だけで上書きできる。API が使えない環境ではダウンロードとして書き出す。

  function fileName() {
    return decodeURIComponent(location.pathname.split('/').pop());
  }

  function setupEditor() {
    const { editor, editorText } = state.el;
    editor.querySelector('.mrc-editor-save').addEventListener('click', saveEdit);
    editor.querySelector('.mrc-editor-close').addEventListener('click', exitEdit);
    editorText.addEventListener('input', () => {
      const dirty = editorText.value !== state.edit.base;
      if (dirty === state.edit.dirty) return;
      state.edit.dirty = dirty;
      setEditStatus(dirty ? '未保存の変更があります' : '');
    });
    window.addEventListener('beforeunload', (e) => {
      if (!state.edit.on || !state.edit.dirty) return;
      e.preventDefault();
      e.returnValue = '';
    });
  }

  function setEditStatus(text, tone) {
    const { editorStatus } = state.el;
    editorStatus.textContent = text;
    editorStatus.dataset.tone = tone || '';
  }

  function enterEdit() {
    if (state.edit.on) return;
    const { root, body, article, editor, editorText } = state.el;
    const line = readingLine(); // 本文を隠す前に測る
    Object.assign(state.edit, { on: true, base: state.source, dirty: false, diskChanged: false, bodyScroll: body.scrollTop });
    editorText.value = state.source;
    root.classList.add('mrc-editing');
    article.hidden = true;
    editor.hidden = false;
    setEditStatus('');
    // 閲覧中に本文の一番上に見えていた行を、エディタでも一番上に出す（カーソルもその行頭へ）
    const offset = lineOffset(editorText.value, line);
    editorText.focus({ preventScroll: true });
    editorText.setSelectionRange(offset, offset);
    const pad = parseFloat(getComputedStyle(editorText).paddingTop) || 0;
    editorText.scrollTop = Math.max(0, textOffsetTop(editorText, offset) - pad);
  }

  // 本文の表示領域の上端が Markdown の何行目にあたるか（ブロック内は高さの割合で行間を補間する）
  function readingLine() {
    const { body, article } = state.el;
    if (body.scrollTop <= 0) return 0;
    const top = body.getBoundingClientRect().top;
    const blocks = Array.from(article.querySelectorAll('[data-mrc-line]'))
      .map((el) => ({ line: +el.dataset.mrcLine, rect: el.getBoundingClientRect() }))
      .filter((b) => b.rect.height > 0);
    let cur = null;
    for (const b of blocks) if (b.rect.top <= top && (!cur || b.rect.top >= cur.rect.top)) cur = b;
    if (!cur) return 0;
    const lines = state.source.split('\n');
    let next = Math.min(lines.length, ...blocks.map((b) => b.line).filter((l) => l > cur.line));
    while (next - 1 > cur.line && !lines[next - 1].trim()) next--; // ブロック後ろの空行は除く
    const frac = Math.min(1, Math.max(0, (top - cur.rect.top) / cur.rect.height));
    return cur.line + Math.floor(frac * (next - cur.line));
  }

  function lineOffset(text, line) {
    let i = 0;
    for (let n = 0; n < line; n++) {
      const j = text.indexOf('\n', i);
      if (j === -1) return text.length;
      i = j + 1;
    }
    return i;
  }

  // textarea 内で offset 文字目がある行の上端（折り返し込み、padding を含む内容座標）
  function textOffsetTop(textarea, offset) {
    const cs = getComputedStyle(textarea);
    const mirror = document.createElement('div');
    for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'tabSize', 'paddingTop', 'paddingLeft', 'paddingRight', 'wordSpacing']) {
      mirror.style[k] = cs[k];
    }
    Object.assign(mirror.style, {
      position: 'absolute',
      visibility: 'hidden',
      top: '0',
      left: '0',
      boxSizing: 'border-box',
      width: `${textarea.clientWidth}px`,
      whiteSpace: 'pre-wrap',
      overflowWrap: 'break-word',
    });
    mirror.textContent = textarea.value.slice(0, offset);
    const mark = document.createElement('span');
    mark.textContent = '\u200b';
    mark.style.display = 'inline-block'; // 上端を行ボックスの上端にそろえる
    mirror.appendChild(mark);
    document.body.appendChild(mirror);
    const y = mark.offsetTop;
    mirror.remove();
    return y;
  }

  function exitEdit() {
    if (!state.edit.on) return;
    if (state.edit.dirty && !window.confirm('保存していない変更があります。破棄して閲覧に戻りますか？')) return;
    const { root, body, article, editor } = state.el;
    state.edit.on = false;
    state.edit.dirty = false;
    editor.hidden = true;
    article.hidden = false;
    root.classList.remove('mrc-editing');
    body.scrollTop = state.edit.bodyScroll;
    syncToc();
    // 編集中に外部で書き換わっていれば、次の監視周期で描き直される（state.source と違うため）
  }

  async function saveEdit() {
    if (!state.edit.on || state.edit.saving) return;
    const text = state.el.editorText.value;
    state.edit.saving = true;
    try {
      // 編集を始めてからファイルが外部で書き換わっていたら、上書きしてよいか確認する
      const disk = await fetchViaBackground();
      if (disk !== null && disk !== state.edit.base && disk !== text) {
        if (!window.confirm('編集を始めてからファイルが外部で更新されています。この内容で上書きしますか？')) return;
      }
      const result = await writeFile(text);
      if (result === 'cancel') return;
      state.edit.base = text;
      state.edit.dirty = state.el.editorText.value !== text;
      state.edit.diskChanged = false;
      if (result === 'download') {
        setEditStatus(`${fileName()} をダウンロードしました（開いているファイルは変更されていません）`, 'warn');
        return;
      }
      setEditStatus(`保存しました（${new Date().toLocaleTimeString()}）`, 'ok');
      // 目次・図表を新しい内容で描き直す（state.source も更新されるので監視は再描画しない）
      renderDocument(text);
    } catch (e) {
      setEditStatus(`保存できませんでした: ${e.message || e}`, 'error');
    } finally {
      state.edit.saving = false;
    }
  }

  // 'saved' | 'download' | 'cancel' を返す
  async function writeFile(text) {
    if (typeof window.showSaveFilePicker !== 'function') {
      downloadText(text);
      return 'download';
    }
    const handle = await getWritableHandle();
    if (!handle) return 'cancel';
    const w = await handle.createWritable();
    await w.write(text);
    await w.close();
    return 'saved';
  }

  async function getWritableHandle() {
    let h = state.edit.handle || (await loadHandle());
    if (h) {
      const opts = { mode: 'readwrite' };
      if ((await h.queryPermission(opts)) === 'granted' || (await h.requestPermission(opts)) === 'granted') {
        state.edit.handle = h;
        return h;
      }
    }
    setEditStatus(`保存先ダイアログで、いま開いている ${fileName()} を選んでください`);
    try {
      h = await window.showSaveFilePicker({
        suggestedName: fileName(),
        types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown'] } }],
      });
    } catch (e) {
      if (e.name === 'AbortError') {
        setEditStatus(state.edit.dirty ? '未保存の変更があります' : '');
        return null;
      }
      throw e;
    }
    // ダイアログからはパスが分からないので、名前で取り違えだけ防ぐ
    if (h.name !== fileName() && !window.confirm(`選んだファイル（${h.name}）は開いているファイル（${fileName()}）と名前が違います。そこに保存しますか？`)) {
      setEditStatus(state.edit.dirty ? '未保存の変更があります' : '');
      return null;
    }
    state.edit.handle = h;
    if (h.name === fileName()) storeHandle(h);
    return h;
  }

  function downloadText(text) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
    a.download = fileName();
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function openHandleDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(HANDLE_DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('handles');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadHandle() {
    try {
      const db = await openHandleDb();
      return await new Promise((resolve) => {
        const req = db.transaction('handles').objectStore('handles').get(location.href);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null; // IndexedDB が使えない環境では毎回選んでもらう
    }
  }

  async function storeHandle(h) {
    try {
      const db = await openHandleDb();
      db.transaction('handles', 'readwrite').objectStore('handles').put(h, location.href);
    } catch {
      /* 覚えられなくても保存自体はできている */
    }
  }

  // ---------------------------------------------------------------- figures

  const FIG_RE = /(図|Figure|Fig\.?)\s?([A-Z]?\d+)/i;
  const TAB_RE = /(表|Table)\s?([A-Z]?\d+)/i;

  function uniqueKey(base) {
    let k = base;
    let n = 2;
    while (state.items.has(k)) k = `${base}#${n++}`;
    return k;
  }

  function isStandalone(p) {
    return Array.from(p.childNodes).every((n) =>
      n.nodeType === Node.TEXT_NODE ? n.textContent.trim() === '' : n.tagName === 'IMG'
    );
  }

  function makeItem(kind, key, label, caption) {
    const el = document.createElement('section');
    el.className = `mrc-fig mrc-fig-${kind}`;
    el.dataset.key = key;
    el.innerHTML = `
      <header class="mrc-fig-head">
        <span class="mrc-fig-label"></span>
        <span class="mrc-fig-caption"></span>
      </header>
      <div class="mrc-fig-content"></div>
      <div class="mrc-fig-note" hidden></div>
    `;
    el.querySelector('.mrc-fig-label').textContent = label;
    el.querySelector('.mrc-fig-caption').textContent = caption || '';
    return { el, label, kind };
  }

  // 本文中の画像・表を番号付きの図表の枠に入れる（位置は本文中の元の場所のまま）
  function extractFigures() {
    const { article } = state.el;
    let figN = 0;
    let tabN = 0;

    for (const node of Array.from(article.querySelectorAll('img, table'))) {
      if (!node.isConnected) continue; // 既に別の項目として移動済み
      let item;

      // 番号が取れないものは "img:N" / "tbl:N" の別名前空間にして、
      // 本文の「図N」「表N」が誤ってそこへリンクしないようにする
      if (node.tagName === 'IMG') {
        // 論文の表をスクリーンショットで貼ることも多いので、alt が「表N」なら表として扱う
        const alt = node.getAttribute('alt') || '';
        const mf = FIG_RE.exec(alt);
        const mt = mf ? null : TAB_RE.exec(alt);
        const m = mf || mt;
        const label = m ? m[0].replace(/\s+/g, ' ') : `画像${++figN}`;
        const key = uniqueKey(mf ? `fig:${mf[2].toUpperCase()}` : mt ? `tab:${mt[2].toUpperCase()}` : `img:${figN}`);
        item = makeItem(mt ? 'table' : 'img', key, label, alt);

        const p = node.closest('p');
        const standalone = p && isStandalone(p) && p.parentElement === article;
        const container = standalone ? p : node;
        // 画像段落の直後の引用ブロックは、その図の注として扱う
        const note = standalone && p.nextElementSibling?.tagName === 'BLOCKQUOTE' ? p.nextElementSibling : null;

        container.replaceWith(item.el);
        item.el.querySelector('.mrc-fig-content').appendChild(node);
        if (note) {
          const noteEl = item.el.querySelector('.mrc-fig-note');
          noteEl.hidden = false;
          noteEl.appendChild(note);
        }
      } else {
        // 直前の短い段落が「表N …」を含んでいればキャプションとして取り込む
        const prev = node.previousElementSibling;
        const prevText = prev && prev.tagName === 'P' ? prev.textContent.trim() : '';
        const cap = prev && prev.tagName === 'P' && prevText.length <= 120 && TAB_RE.test(prevText) ? prev : null;
        const capText = cap ? prevText : (node.querySelector('caption')?.textContent.trim() || '');
        const m = TAB_RE.exec(capText);
        const label = m ? m[0].replace(/\s+/g, ' ') : `表組${++tabN}`;
        const key = uniqueKey(m ? `tab:${m[2].toUpperCase()}` : `tbl:${tabN}`);
        item = makeItem('table', key, label, cap ? '' : capText);

        node.replaceWith(item.el);
        if (cap) {
          const noteEl = item.el.querySelector('.mrc-fig-note');
          noteEl.hidden = false;
          noteEl.appendChild(cap);
        }
        const wrap = document.createElement('div');
        wrap.className = 'mrc-table-scroll';
        wrap.appendChild(node);
        item.el.querySelector('.mrc-fig-content').appendChild(wrap);
      }

      state.items.set(item.el.dataset.key, item);
    }
  }

  // 本文中の参照リンクのクリック。描き直しのたびに足さないよう 1 回だけ登録する
  function setupFigureEvents() {
    state.el.article.addEventListener('click', (e) => {
      const t = e.target.closest('.mrc-ref');
      if (!t) return;
      e.preventDefault();
      showFigure(t.dataset.key);
    });
  }

  function flash(el) {
    el.classList.add('is-flash');
    setTimeout(() => el.classList.remove('is-flash'), 1200);
  }

  // 本文中の「図1」「表2」「Fig. 3」を図表へのリンクにする
  function linkReferences() {
    const { article } = state.el;
    const RE = /(図|表|Figure|Fig\.?|Table)\s?([A-Z]?\d+)/g;
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.textContent || !/[図表]|Fig|Table/.test(n.textContent)) return NodeFilter.FILTER_REJECT;
        if (n.parentElement.closest('a, code, pre, .mrc-math, .mrc-fig-head, h1, h2, h3, h4, h5, h6')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const targets = [];
    while (walker.nextNode()) targets.push(walker.currentNode);

    for (const textNode of targets) {
      const text = textNode.textContent;
      let last = 0;
      let m;
      let frag = null;
      RE.lastIndex = 0;
      while ((m = RE.exec(text))) {
        const kind = /^(図|Fig)/i.test(m[1]) ? 'fig' : 'tab';
        const key = `${kind}:${m[2].toUpperCase()}`;
        if (!state.items.has(key)) continue;
        frag = frag || document.createDocumentFragment();
        frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const a = document.createElement('a');
        a.href = '#';
        a.className = 'mrc-ref';
        a.dataset.key = key;
        a.textContent = m[0];
        frag.appendChild(a);
        last = m.index + m[0].length;
      }
      if (frag) {
        frag.appendChild(document.createTextNode(text.slice(last)));
        textNode.replaceWith(frag);
      }
    }
  }

  // key の図表まで本文をスクロールして強調する（ユーザーのクリック操作でのみ呼ぶ）
  function showFigure(key) {
    const item = state.items.get(key);
    if (!item) return;
    scrollBodyTo(item.el);
    flash(item.el);
  }

  // ---------------------------------------------------------------- toc

  function buildToc() {
    const { article, toc } = state.el;
    const hs = Array.from(article.querySelectorAll('h1, h2, h3, h4'));
    state.headings = hs;
    if (!hs.length) {
      toc.innerHTML = '<p class="mrc-empty">見出しがありません</p>';
      return;
    }
    const ul = document.createElement('ul');
    hs.forEach((h, i) => {
      if (!h.id) h.id = `mrc-h${i + 1}`;
      const li = document.createElement('li');
      li.className = `mrc-toc-l${h.tagName[1]}`;
      const a = document.createElement('a');
      a.href = `#${h.id}`;
      a.textContent = h.textContent.trim();
      a.dataset.index = String(i);
      li.appendChild(a);
      ul.appendChild(li);
    });
    toc.appendChild(ul);
    toc.addEventListener('click', (e) => {
      const a = e.target.closest('a[data-index]');
      if (!a) return;
      e.preventDefault();
      scrollBodyTo(state.headings[Number(a.dataset.index)]);
    });
  }

  function scrollBodyTo(el) {
    if (state.edit.on) return; // 編集中は本文（描画結果）を隠している
    const { body } = state.el;
    body.scrollTo({ top: Math.max(0, offsetIn(el, body) - 16), behavior: 'smooth' });
  }

  // ---------------------------------------------------------------- sync

  // 本文の読んでいる位置（上から 35% の線）より上にある最後の見出しを目次で強調する。
  // 強調だけで、目次パネル自体はスクロールさせない（各カラムのスクロールは独立）。
  function syncToc() {
    if (!state.headings.length) return;
    const { body, toc } = state.el;
    const line = body.scrollTop + body.clientHeight * 0.35;
    let h = state.headings[0];
    for (const el of state.headings) {
      if (offsetIn(el, body) <= line) h = el;
      else break;
    }
    if (h === state.activeHeading) return;
    state.activeHeading = h;
    toc.querySelector('a.is-active')?.classList.remove('is-active');
    toc.querySelector(`a[href="#${CSS.escape(h.id)}"]`)?.classList.add('is-active');
  }

  function setupSync() {
    const onScroll = rafThrottle(syncToc);
    state.el.body.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    syncToc();
  }

  // ---------------------------------------------------------------- render

  function renderDocument(source) {
    const { article, toc } = state.el;
    state.source = source;
    state.items = new Map();
    state.headings = [];
    state.activeHeading = null;
    toc.innerHTML = '';

    article.innerHTML = parseWithLines(source);
    promoteSoloMath(article);
    renderMermaid(article);
    extractFigures();
    linkReferences();
    buildToc();
    applyLayout();

    const h1 = article.querySelector('h1');
    document.title = h1 ? h1.textContent.trim() : decodeURIComponent(location.pathname.split('/').pop());
  }

  // marked.parse と同じ結果を返しつつ、本文直下の各ブロックに Markdown 上の開始行（0 始まり）を
  // data-mrc-line として付ける。編集モードを閲覧中の位置で開くための対応表になる
  function parseWithLines(source) {
    const tokens = marked.lexer(source);
    const withMarks = Object.assign([], { links: tokens.links });
    let line = 0;
    for (const t of tokens) {
      withMarks.push({ type: 'html', block: true, pre: false, raw: '', text: `<!--mrc-line:${line}-->` }, t);
      line += (t.raw.match(/\n/g) || []).length;
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = marked.parser(withMarks);
    let cur = null;
    for (const node of Array.from(tpl.content.childNodes)) {
      if (node.nodeType === Node.COMMENT_NODE) {
        const m = /^mrc-line:(\d+)$/.exec(node.data);
        if (m) {
          cur = m[1];
          node.remove();
        }
      } else if (node.nodeType === Node.ELEMENT_NODE && cur !== null) {
        node.dataset.mrcLine = cur;
      }
    }
    const div = document.createElement('div');
    div.appendChild(tpl.content);
    return div.innerHTML;
  }

  // ファイルが書き換わったら描き直す（スクロール位置は保つ）
  function watchFile() {
    if (!state.bgFetchWorks) return;
    state.el.status.classList.add('is-on');
    setInterval(async () => {
      const text = await fetchViaBackground();
      if (text === null || text === state.source) return;
      // 編集中は入力内容を上書きしない。外部で書き換わったことだけ知らせ、保存時に確認する
      if (state.edit.on) {
        if (text !== state.edit.base && !state.edit.diskChanged) {
          state.edit.diskChanged = true;
          setEditStatus('ファイルが外部で更新されました（保存すると上書きします）', 'warn');
        }
        return;
      }
      const { body, toc } = state.el;
      const pos = { body: body.scrollTop, toc: toc.scrollTop };
      renderDocument(text);
      body.scrollTop = pos.body;
      toc.scrollTop = pos.toc;
      syncToc();
    }, POLL_MS);
  }

  // ---------------------------------------------------------------- main

  (async () => {
    const source = await loadSource();
    setupMarked();
    buildShell();
    renderDocument(source);
    setupSync();
    watchFile();

    // URL のハッシュで見出しを指定された場合
    if (location.hash) {
      const target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
      if (target) scrollBodyTo(target);
    }
  })();
})();
