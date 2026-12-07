/**
 * ChartPilot AI — page-bridge.js
 * 注入於 TradingView 頁面 MAIN World（真實 window 環境）。
 * 特色：
 *  1. 啟動時綁定一次性隨機 Nonce，防止外部網頁腳本偽造 postMessage 指令。
 *  2. 直接存取 window.TradingViewApi 與 Webpack 內部 Monaco Editor，達成毫秒級「秒讀 K 線、秒畫線」。
 *  3. 所有 AI 繪圖預設加上 lock / disableSelection / disableSave / disableUndo，零卡頓且對伺服器零存檔流量。
 *  4. 內建 draw_batch 批次繪圖引擎，一次完成整組支撐壓力區間、水平線、斐波那契與多空倉位框繪製。
 */

;(function () {
  'use strict';

  const currentScript = document.currentScript || document.getElementById('cp-page-bridge-script');
  const BRIDGE_NONCE = (currentScript && currentScript.dataset && currentScript.dataset.cpNonce) || '';
  if (currentScript && currentScript.dataset) {
    delete currentScript.dataset.cpNonce;
  }

  let monacoApi = null;
  let webpackRequire = null;
  const BRIDGE_ERR_TAG = '__cpBridgeError';

  function bridgeError(result, error) {
    return { [BRIDGE_ERR_TAG]: true, result, error };
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function normUnixSec(t) {
    const n = Number(t);
    if (!Number.isFinite(n)) return null;
    return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
  }

  function hexToRgba(hex, alpha = 0.18) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '').trim());
    if (!m) return hex;
    return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
  }

  // ── 1. 取得 Webpack Runtime 與內部 Monaco Editor ─────────────────────────────
  function captureWebpackRequire() {
    return new Promise((resolve, reject) => {
      try {
        const chunks = window.webpackChunktradingview;
        if (!chunks) {
          reject(new Error('找不到 webpackChunktradingview'));
          return;
        }
        const chunkId = 'cp_bridge_' + Date.now();
        chunks.push([
          [chunkId],
          {
            [chunkId]: function (_mod, _exp, req) {
              webpackRequire = req;
              resolve(req);
            },
          },
          function (req) {
            webpackRequire = req;
            try { req(chunkId); } catch (_) {}
          },
        ]);
        setTimeout(() => {
          if (!webpackRequire) reject(new Error('擷取 webpack runtime 逾時'));
        }, 3500);
      } catch (e) {
        reject(e);
      }
    });
  }

  function findMonacoInCache(req) {
    const cache = req && req.c;
    if (!cache) return null;
    for (const id in cache) {
      try {
        const exp = cache[id] && cache[id].exports;
        if (!exp) continue;
        if (
          exp.editor &&
          typeof exp.editor.create === 'function' &&
          typeof exp.editor.getModels === 'function' &&
          typeof exp.editor.getEditors === 'function'
        ) {
          return exp;
        }
        if (
          exp.default &&
          exp.default.editor &&
          typeof exp.default.editor.create === 'function' &&
          typeof exp.default.editor.getEditors === 'function'
        ) {
          return exp.default;
        }
      } catch (_) {}
    }
    return null;
  }

  const PINE_CONTAINER_SELECTORS =
    '.pine-editor-monaco, [data-qa-id="pine-editor-dialog"], [data-name="pine-dialog"], #pine-editor-bottom, [class*="pineEditor"]';

  function pineEditor() {
    try {
      if (!monacoApi && webpackRequire) {
        monacoApi = findMonacoInCache(webpackRequire);
      }
      const api = monacoApi || window.monaco;
      if (!(api && api.editor && typeof api.editor.getEditors === 'function')) return null;
      const eds = api.editor.getEditors();
      if (!eds || !eds.length) return null;

      // 優先選擇錨定在 Pine Editor 容器內且在畫面可見的編輯器實例
      for (let i = 0; i < eds.length; i++) {
        try {
          const dom = eds[i].getDomNode && eds[i].getDomNode();
          if (dom && dom.closest(PINE_CONTAINER_SELECTORS) && dom.offsetParent !== null) {
            return eds[i];
          }
        } catch (_) {}
      }
      for (let i = 0; i < eds.length; i++) {
        try {
          const dom = eds[i].getDomNode && eds[i].getDomNode();
          if (dom && dom.closest(PINE_CONTAINER_SELECTORS)) return eds[i];
        } catch (_) {}
      }
      for (let i = 0; i < eds.length; i++) {
        try {
          if ((eds[i].getValue() || '').includes('//@version')) return eds[i];
        } catch (_) {}
      }
      return eds[eds.length - 1];
    } catch (_) {
      return null;
    }
  }

  async function ensurePineOpen(maxWaitMs = 10000) {
    if (pineEditor() && document.querySelector('.monaco-mouse-cursor-text')) {
      return { opened: true, method: 'already_open' };
    }
    const btn =
      document.querySelector('[data-name="pine-dialog-button"]') ||
      document.querySelector('[data-name="scripteditor"]') ||
      document.querySelector('[data-name="show-pine-editor-button"]');
    if (btn) btn.click();

    let waited = 0;
    while (waited < maxWaitMs) {
      if (
        document.querySelector(
          '.monaco-mouse-cursor-text, [data-name="pine-dialog"] .monaco-editor, [data-qa-id="pine-editor-dialog"] .monaco-editor'
        )
      ) {
        if (!monacoApi && webpackRequire) {
          try { monacoApi = findMonacoInCache(webpackRequire); } catch (_) {}
        }
        if (pineEditor()) return { opened: true, method: btn ? 'clicked_button' : 'detected' };
      }
      await sleep(120);
      waited += 120;
    }
    return { opened: false, method: 'timeout' };
  }

  function pineEditorState() {
    const domOpen = !!document.querySelector(
      '#pine-editor-bottom .monaco-editor, [data-qa-id="pine-editor-dialog"] .monaco-editor, [data-name="pine-dialog"] .monaco-editor'
    );
    const state = { is_open: domOpen, is_read_only: null, script_name: null };
    try {
      const dlg = document.querySelector(
        '[data-qa-id="pine-editor-dialog"], [data-name="pine-dialog"], #pine-editor-bottom'
      );
      if (dlg) {
        const txt = (dlg.textContent || '').toLowerCase();
        if (txt.includes('read-only') || txt.includes('create a working copy') || txt.includes('唯讀')) {
          state.is_read_only = true;
        } else if (domOpen) {
          state.is_read_only = false;
        }
        const titleEl = dlg.querySelector('[class*="title"], [data-qa-id*="title"]');
        if (titleEl) state.script_name = (titleEl.textContent || '').trim() || null;
      }
    } catch (_) {}
    return state;
  }

  function backupPush() {
    try {
      const ed = pineEditor();
      const cur = ed ? ed.getValue() || '' : '';
      if (!cur.trim()) return;
      const stack = window.__cp_pine_backups || [];
      if (stack.length >= 20) stack.shift();
      stack.push(cur);
      window.__cp_pine_backups = stack;
    } catch (_) {}
  }

  function writeIntoEditor(ed, code) {
    const model = ed.getModel ? ed.getModel() : null;
    if (model && model.getFullModelRange && ed.executeEdits) {
      const fullRange = model.getFullModelRange();
      if (ed.focus) ed.focus();
      ed.executeEdits('chartpilot', [{ range: fullRange, text: code, forceMoveMarkers: true }]);
      try { ed.setPosition && ed.setPosition({ lineNumber: 1, column: 1 }); } catch (_) {}
      return true;
    }
    if (model && model.setValue) {
      model.setValue(code);
      return true;
    }
    if (ed.setValue) {
      ed.setValue(code);
      return true;
    }
    return false;
  }

  function applyEdits(edits) {
    const ed = pineEditor();
    if (!ed || !monacoApi) return false;
    const model = ed.getModel();
    if (!model || !Array.isArray(edits) || edits.length === 0) return false;
    const lineCount = model.getLineCount();
    const ops = [];
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i];
      const s = e.startLine;
      const en = e.endLine;
      if (s < 1 || en < s || en > lineCount) return false;
      const endCol = model.getLineContent(en).length + 1;
      const range = new monacoApi.Range(s, 1, en, endCol);
      ops.push({ range, text: e.text != null ? e.text : '', forceMoveMarkers: true });
    }
    ed.executeEdits('chartpilot-diff', ops);
    return true;
  }

  function getMarkers() {
    if (!monacoApi && webpackRequire) {
      try { monacoApi = findMonacoInCache(webpackRequire); } catch (_) {}
    }
    const ed = pineEditor();
    try {
      if (ed && typeof ed.getCurrentModelMarkers === 'function') {
        return ed.getCurrentModelMarkers().map((m) => ({
          message: m.message,
          startLineNumber: m.startLineNumber,
          endLineNumber: m.endLineNumber,
          startColumn: m.startColumn,
          severity: m.severity,
        }));
      }
      if (monacoApi && monacoApi.editor && typeof monacoApi.editor.getModelMarkers === 'function') {
        return monacoApi.editor.getModelMarkers({}).map((m) => ({
          message: m.message,
          startLineNumber: m.startLineNumber,
          endLineNumber: m.endLineNumber,
          startColumn: m.startColumn,
          severity: m.severity,
        }));
      }
    } catch (_) {}
    return [];
  }

  async function pineReadScript() {
    await ensurePineOpen(6000);
    const ed = pineEditor();
    if (ed) {
      const code = ed.getValue() || '';
      return { code, lines: code.split('\n').length, state: pineEditorState() };
    }
    const domLines = document.querySelectorAll('.monaco-editor .view-line');
    if (domLines.length > 0) {
      const code = Array.from(domLines).map((el) => el.textContent || '').join('\n');
      return { code, lines: domLines.length, state: pineEditorState() };
    }
    return bridgeError({ code: '', lines: 0 }, '無法讀取 Pine 編輯器內容，請先展開底部 Pine 編輯器面板。');
  }

  async function pineSetScript(p) {
    const code = p && typeof p.code === 'string' ? p.code : '';
    if (!code.trim()) return bridgeError(false, '未提供程式碼內容。');

    const openRes = await ensurePineOpen(8000);
    if (!openRes.opened) {
      return bridgeError(false, '無法自動開啟 Pine 編輯器，請先點擊底部「Pine 編輯器」分頁後再試。');
    }

    const st = pineEditorState();
    if (st.is_read_only === true) {
      return bridgeError(
        false,
        `目前編輯器載入的腳本${st.script_name ? `「${st.script_name}」` : ''}為唯讀狀態。請先在 Pine 編輯器點擊「建立工作副本」或從左上角選單建立全新的「指標 / 策略」後再載入。`
      );
    }

    const ed = pineEditor();
    if (!ed) return bridgeError(false, 'Pine 編輯器尚未就緒，請稍候再試。');

    backupPush();
    writeIntoEditor(ed, code);

    // 確認寫入是否未被 TradingView 雲端追蹤機制還原
    const sig = code.trim().slice(0, 60);
    let stuck = false;
    for (let i = 0; i < 8; i++) {
      await sleep(140);
      const cur = (pineEditor()?.getValue() || '').trim().slice(0, 60);
      if (cur === sig) {
        stuck = true;
        break;
      }
    }

    if (!stuck) {
      return bridgeError(
        false,
        'TradingView 拒絕覆寫目前已儲存的雲端腳本。請在 Pine 編輯器左上角選單點選「建立新腳本 (Create new) → 指標／策略」開啟空白腳本後，再按一次「載入編輯器」。'
      );
    }

    await sleep(350);
    const errs = getMarkers().filter((m) => m.severity >= 8);
    return {
      loaded: true,
      lines: code.split('\n').length,
      errors: errs.map((m) => ({ line: m.startLineNumber, message: m.message })),
    };
  }

  // ── 「載入編輯器」：一律開啟全新腳本再寫入，絕不覆蓋使用者原本開著的腳本 ──────────
  function currentEditorCode() {
    try {
      const ed = pineEditor();
      return ed ? ed.getValue() || '' : '';
    } catch (_) {
      return '';
    }
  }

  function countBodyLines(code) {
    return String(code || '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('//')).length;
  }

  function resolveScriptKind(code) {
    if (/(^|\n)\s*strategy\s*\(/.test(code)) return 'strategy';
    if (/(^|\n)\s*library\s*\(/.test(code)) return 'library';
    return 'indicator';
  }

  // 多語系選單文字（英文／繁中／簡中／日文／韓文）
  const RE_CREATE_NEW = /^(create new|new|新建|建立新的?|創建新的?|创建新的?|新增|新規作成|새로 만들기)(\s|…|\.{3}|$)/i;
  const RE_KIND = {
    indicator: /(indicator|指標|指标|インジケーター|지표)/i,
    strategy: /(strategy|策略|ストラテジー|전략)/i,
    library: /(library|程式庫|函式庫|库|ライブラリ|라이브러리)/i,
  };
  const RE_NEW_WORD = /(new|新建|建立|創建|创建|新增|新規|새로)/i;

  function menuItems() {
    return Array.from(
      document.querySelectorAll(
        '[role="menuitem"], [data-role="menuitem"], [class*="menuItem"], [class*="menu-item"], [class*="item-"][class*="menu"]'
      )
    ).filter((el) => el.offsetParent !== null);
  }

  function itemText(el) {
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function fireHover(el) {
    const r = el.getBoundingClientRect();
    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    const target = document.elementFromPoint(cx, cy) || el;
    const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, view: window };
    ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove'].forEach((t) => {
      try {
        const Ctor = t.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
        target.dispatchEvent(new Ctor(t, { ...opts, pointerType: 'mouse' }));
      } catch (_) {}
    });
    return target;
  }

  function closeMenus() {
    try {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    } catch (_) {}
  }

  function findPineMenuButton() {
    const dlg =
      document.querySelector('[data-qa-id="pine-editor-dialog"], [data-name="pine-dialog"], #pine-editor-bottom') ||
      document;
    let btn =
      dlg.querySelector('[data-qa-id="pine-script-title-button"]') ||
      dlg.querySelector('[data-name="scriptTitle"]') ||
      dlg.querySelector('[class*="titleWrapper"] [class*="arrow"]') ||
      dlg.querySelector('[class*="scriptName"]');
    if (!btn) {
      const wrap = dlg.querySelector('[class*="titlesWrapper"], [class*="titleWrapper"]');
      if (wrap) btn = wrap.querySelector('button, [role="button"]');
    }
    return btn;
  }

  /**
   * 透過 Pine 編輯器標題列選單「建立新的 → 指標／策略／程式庫」開啟空白腳本。
   * 只操作 TradingView 本身的選單，不會在伺服器上建立或儲存任何腳本。
   */
  async function openNewBlankScript(kind) {
    const want = RE_KIND[kind] ? kind : 'indicator';
    const menuBtn = findPineMenuButton();
    if (!menuBtn) return { clicked: false, reason: 'no_menu_button' };

    closeMenus();
    await sleep(120);
    menuBtn.click();
    await sleep(450);

    const findKindLeaf = (list) =>
      list.find((el) => {
        const t = itemText(el);
        return t.length < 24 && RE_KIND[want].test(t);
      });

    let items = menuItems();

    // 情況 A：選單直接有「New indicator / 新建指標」
    const direct = items.find((el) => {
      const t = itemText(el);
      return t.length < 30 && RE_NEW_WORD.test(t) && RE_KIND[want].test(t);
    });
    if (direct) {
      direct.click();
      return { clicked: true, path: 'direct' };
    }

    // 情況 B：「Create new / 建立新的」父選單 → 懸停或點擊展開子選單 → 點「指標／策略」
    const parent = items.find((el) => {
      const t = itemText(el);
      return t.length < 16 && RE_CREATE_NEW.test(t);
    });
    if (parent) {
      const row = parent.closest('[role="menuitem"], [class*="item-"], [class*="menuItem"]') || parent;
      fireHover(row);
      let leaf = null;
      for (let i = 0; i < 10 && !leaf; i++) {
        await sleep(200);
        leaf = findKindLeaf(menuItems().filter((el) => el !== row && !row.contains(el)));
        if (!leaf && i === 4) {
          try { row.click(); } catch (_) {}
        }
        if (!leaf) fireHover(row);
      }
      if (leaf) {
        leaf.click();
        return { clicked: true, path: 'submenu' };
      }
    }

    // 情況 C：部分版面把「建立新的」放在右上角「⋯」更多選項選單中
    const moreBtn = document.querySelector('[data-qa-id="script-more-options"]');
    if (moreBtn) {
      closeMenus();
      await sleep(120);
      moreBtn.click();
      await sleep(450);
      const mItems = menuItems();
      const mDirect = mItems.find((el) => {
        const t = itemText(el);
        return t.length < 30 && RE_NEW_WORD.test(t) && RE_KIND[want].test(t);
      });
      if (mDirect) {
        mDirect.click();
        return { clicked: true, path: 'more_direct' };
      }
      const mParent = mItems.find((el) => {
        const t = itemText(el);
        return t.length < 16 && RE_CREATE_NEW.test(t);
      });
      if (mParent) {
        const mRow = mParent.closest('[role="menuitem"], [class*="item-"], [class*="menuItem"]') || mParent;
        fireHover(mRow);
        let mLeaf = null;
        for (let i = 0; i < 8 && !mLeaf; i++) {
          await sleep(200);
          mLeaf = findKindLeaf(menuItems().filter((el) => el !== mRow && !mRow.contains(el)));
          if (!mLeaf && i === 3) {
            try { mRow.click(); } catch (_) {}
          }
          if (!mLeaf) fireHover(mRow);
        }
        if (mLeaf) {
          mLeaf.click();
          return { clicked: true, path: 'more_submenu' };
        }
      }
    }

    closeMenus();
    return { clicked: false, reason: 'menu_item_not_found', items: items.map(itemText).slice(0, 15) };
  }

  function isUntouchedBlankTemplate(code, state) {
    if (state && state.is_read_only === true) return false;
    const trimmed = String(code || '').trim();
    if (!trimmed) return true;
    const bodyCount = countBodyLines(trimmed);
    // TradingView 預設新建空白指標範本（indicator("My script") + plot(close)）
    if (bodyCount <= 3 && /indicator\s*\(\s*["'](My script|我的腳本|我的脚本)["']\s*\)/.test(trimmed)) {
      return true;
    }
    // TradingView 預設新建空白策略範本（strategy("My strategy", ...)）
    if (
      bodyCount <= 12 &&
      /strategy\s*\(\s*["'](My strategy|我的策略)["']/.test(trimmed) &&
      trimmed.includes('ta.crossover') &&
      trimmed.includes('ta.sma')
    ) {
      return true;
    }
    // TradingView 預設新建空白程式庫範本（library("My library")）
    if (bodyCount <= 6 && /library\s*\(\s*["'](My library|我的程式庫|我的库)["']/.test(trimmed)) {
      return true;
    }
    return false;
  }

  function unsavedPromptVisible() {
    const dlgs = document.querySelectorAll('[role="dialog"], [data-name*="dialog"], [class*="dialog"]');
    for (const d of dlgs) {
      if (d.offsetParent === null) continue;
      const t = (d.textContent || '').toLowerCase();
      if (/unsaved|save changes|儲存變更|保存更改|未儲存|未保存|変更を保存/.test(t)) return true;
    }
    return false;
  }

  async function loadPineAsNewScript(p) {
    const code = p && typeof p.code === 'string' ? p.code : '';
    if (!code.trim()) return bridgeError(false, '未提供程式碼內容。');

    const openRes = await ensurePineOpen(8000);
    if (!openRes.opened) {
      return bridgeError(false, '無法自動開啟 Pine 編輯器，請先點擊底部「Pine 編輯器」分頁後再試。');
    }

    const before = currentEditorCode();
    const beforeState = pineEditorState();
    const sig = code.trim().slice(0, 60);

    // 編輯器是空白／尚未改動的預設新建範本，或已經是同一段程式碼 → 直接寫入即可
    const alreadyOurs = before.trim() && before.trim().slice(0, 60) === sig;
    if (isUntouchedBlankTemplate(before, beforeState) || alreadyOurs) {
      const r = await pineSetScript({ code });
      return r && r[BRIDGE_ERR_TAG]
        ? r
        : {
            ...r,
            newScript: false,
            note: alreadyOurs
              ? '編輯器目前已經是這段程式碼，已更新完成。'
              : '編輯器目前為空白新建範本，已直接載入程式碼。請按 Ctrl+S 命名儲存或點擊「加入圖表」。',
          };
    }

    // 其餘情況一律先開新腳本，保護使用者原本的腳本
    const kind = resolveScriptKind(code);
    const kindZh = kind === 'strategy' ? '策略' : kind === 'library' ? '程式庫' : '指標';
    const opened = await openNewBlankScript(kind);

    // 等待編輯器內容切換成新的空白範本
    let switched = false;
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      const now = currentEditorCode();
      if (now !== before) {
        switched = true;
        break;
      }
      if (unsavedPromptVisible()) break;
    }

    if (!switched && unsavedPromptVisible()) {
      return bridgeError(
        false,
        'TradingView 詢問是否儲存目前腳本的變更。請先在畫面上選擇「儲存」或「不儲存」，再按一次「載入編輯器」。（本擴充功能不會替您決定，避免遺失您的程式碼）'
      );
    }

    // 安全閘：確認現在開著的是全新的空白範本才寫入，否則什麼都不寫
    const after = currentEditorCode();
    const st = pineEditorState();
    const isFresh = switched && after !== before && countBodyLines(after) <= 12 && st.is_read_only !== true;
    if (!isFresh) {
      return bridgeError(
        false,
        `無法自動開啟新的空白腳本，為避免覆蓋您目前的腳本${st.script_name ? `「${st.script_name}」` : ''}，本次沒有寫入任何內容。請在 Pine 編輯器左上角腳本名稱選單點選「建立新的 → ${kindZh}」後，再按一次「載入編輯器」。` +
          (opened.clicked ? '' : '（找不到建立新腳本的選單）')
      );
    }

    const r = await pineSetScript({ code });
    if (r && r[BRIDGE_ERR_TAG]) return r;
    return {
      ...r,
      newScript: true,
      kind,
      note: `已開啟新的${kindZh}腳本並載入程式碼，您原本的腳本未被更動。新腳本尚未儲存，請按 Ctrl+S 命名儲存。`,
    };
  }

  async function pineEditScript(p) {
    const oldText = p && p.old_text;
    const newText = p && p.new_text != null ? p.new_text : '';
    if (!oldText) return bridgeError(false, '必須提供 old_text。');
    if (oldText === newText) return bridgeError(false, 'old_text 與 new_text 內容相同。');

    await ensurePineOpen(6000);
    const st = pineEditorState();
    if (st.is_read_only === true) {
      return bridgeError(false, '目前腳本為唯讀狀態，請先建立工作副本或新腳本。');
    }

    const ed = pineEditor();
    if (!ed) return bridgeError(false, '無法存取 Pine 編輯器。');

    backupPush();
    const lf = (s) => String(s).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const src = lf(ed.getValue() || '');
    const target = lf(oldText);
    const replacement = lf(newText);

    if (!src.includes(target)) {
      return bridgeError(
        false,
        '在目前腳本中找不到完全相符的 old_text 區塊，請先呼叫 pine_read_script 確認最新程式碼內容。'
      );
    }
    const updated = src.replace(target, replacement);
    writeIntoEditor(ed, updated);
    return { edited: true, lines: updated.split('\n').length };
  }

  function pineGetErrors() {
    const ms = getMarkers();
    return {
      errors: ms
        .filter((m) => m.severity >= 8)
        .map((m) => ({ line: m.startLineNumber, column: m.startColumn, message: m.message })),
      warnings: ms
        .filter((m) => m.severity >= 4 && m.severity < 8)
        .map((m) => ({ line: m.startLineNumber, message: m.message })),
    };
  }

  async function pineRestoreBackup() {
    const stack = window.__cp_pine_backups || [];
    if (!stack.length) {
      return bridgeError(false, '目前沒有可還原的腳本備份。');
    }
    await ensurePineOpen(5000);
    const ed = pineEditor();
    if (!ed) return bridgeError(false, '無法存取 Pine 編輯器。');
    const prev = stack.pop();
    window.__cp_pine_backups = stack;
    writeIntoEditor(ed, prev);
    return { restored: true, remainingBackups: stack.length };
  }

  /**
   * 輕量語法編譯檢查（僅限呼叫 pine-facade/translate_light，絕不儲存或修改雲端檔案）
   */
  async function pineCheck(p) {
    const source = p && typeof p.source === 'string' ? p.source : '';
    if (!source.trim()) throw new Error('未提供要檢查的 Pine 程式碼。');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10000);
    try {
      const body = 'source=' + encodeURIComponent(source) + '&version=last&pine_id=new';
      const res = await fetch('https://pine-facade.tradingview.com/pine-facade/translate_light?v=3', {
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: ctl.signal,
      });
      if (!res.ok) {
        return { skipped: true, status: res.status };
      }
      return await res.json();
    } catch (_) {
      return { skipped: true };
    } finally {
      clearTimeout(timer);
    }
  }

  // ── 2. TradingView 圖表讀取與控制 API ───────────────────────────────────────
  function tvApi() {
    const api = window.TradingViewApi;
    if (!api) throw new Error('TradingViewApi 尚未就緒，請確認目前已打開圖表頁面。');
    return api;
  }

  function getActiveChart() {
    const api = window.TradingViewApi;
    if (!api) return null;
    try {
      if (typeof api.activeChart === 'function') return api.activeChart();
    } catch (_) {}
    try {
      return api._chartWidgetCollection.activeChartWidget._value;
    } catch (_) {}
    return null;
  }

  function getChartWidget() {
    const api = window.TradingViewApi;
    if (!api) return null;
    try {
      return api._chartWidgetCollection.activeChartWidget._value;
    } catch (_) {
      return null;
    }
  }

  function getSymbolInterval() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    let symbol = '';
    let interval = '';
    try { symbol = chart.symbol ? chart.symbol() : ''; } catch (_) {}
    try { interval = chart.resolution ? chart.resolution() : ''; } catch (_) {}
    return { symbol, interval };
  }

  function getAllCharts() {
    const api = window.TradingViewApi;
    if (!api || typeof api.chartsCount !== 'function') {
      const c = getActiveChart();
      if (!c) return { charts: [], activeIndex: 0, count: 0 };
      const si = getSymbolInterval();
      return {
        charts: [{ index: 0, symbol: si.symbol, interval: si.interval, is_active: true }],
        activeIndex: 0,
        count: 1,
      };
    }
    const count = api.chartsCount();
    const active = api.activeChartIndex();
    const list = [];
    for (let i = 0; i < count; i++) {
      try {
        api.setActiveChart(i);
        const m = api.activeChart();
        list.push({
          index: i,
          symbol: m.symbol(),
          interval: m.resolution(),
          is_active: i === active,
        });
      } catch (_) {
        list.push({ index: i, symbol: 'chart', interval: '', is_active: i === active });
      }
    }
    try { api.setActiveChart(active); } catch (_) {}
    return { charts: list, activeIndex: active, count };
  }

  function setActiveChartPane(p) {
    const api = tvApi();
    if (typeof api.setActiveChart !== 'function') return { activeIndex: 0 };
    const idx = Number(p?.index ?? 0);
    api.setActiveChart(idx);
    return { activeIndex: idx, ...getSymbolInterval() };
  }

  function readOhlcvBarsSync(p) {
    const widget = getChartWidget();
    if (!widget) throw new Error('找不到圖表元件，請確認 TradingView 圖表已開啟。');
    const bars = widget.model().mainSeries().bars();
    const last = bars.lastIndex();
    if (last == null) throw new Error('圖表 K 線尚未載入完成。');
    const first = bars.firstIndex() ?? 0;
    const want = Math.min(Math.max(Number(p?.count) || 100, 1), 500);
    const start = Math.max(first, last - want + 1);

    const out = [];
    for (let i = start; i <= last; i++) {
      const v = bars.valueAt(i);
      if (!v) continue;
      out.push({
        time: normUnixSec(v[0]) ?? v[0],
        open: v[1],
        high: v[2],
        low: v[3],
        close: v[4],
        volume: v[5] || 0,
      });
    }
    if (out.length === 0) throw new Error('無法讀取指定範圍的 K 線數據。');

    if (p && p.summary) {
      const f = out[0];
      const l = out[out.length - 1];
      let hi = -Infinity;
      let lo = Infinity;
      let vol = 0;
      for (const b of out) {
        if (b.high > hi) hi = b.high;
        if (b.low < lo) lo = b.low;
        vol += b.volume || 0;
      }
      return {
        bars: out.length,
        from: f.time,
        to: l.time,
        open: f.open,
        high: hi,
        low: lo,
        close: l.close,
        volume: vol,
        changePct: f.open ? Number((((l.close - f.open) / f.open) * 100).toFixed(2)) : null,
      };
    }
    return { bars: out, count: out.length };
  }

  async function getOhlcvBars(p) {
    let waited = 0;
    while (waited < 8000) {
      try {
        const w = getChartWidget();
        if (w && w.model().mainSeries().bars().lastIndex() != null) break;
      } catch (_) {}
      await sleep(200);
      waited += 200;
    }
    return readOhlcvBarsSync(p);
  }

  function getVisibleRange() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const r = chart.getVisibleRange();
    if (!r) throw new Error('無法取得可視時間範圍。');
    const out = {
      from: r.from,
      to: r.to,
      from_iso: typeof r.from === 'number' ? new Date(r.from * 1000).toISOString() : null,
      to_iso: typeof r.to === 'number' ? new Date(r.to * 1000).toISOString() : null,
    };
    try {
      const pr = chart.getPanes()[0].getMainSourcePriceScale().getVisiblePriceRange();
      if (pr) {
        out.price_from = pr.from;
        out.price_to = pr.to;
      }
    } catch (_) {}
    return out;
  }

  function getStudies() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const list = chart.getAllStudies() || [];
    return { studies: list.map((s) => ({ id: String(s.id), name: s.name })) };
  }

  function getAllStudyValues() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const studies = chart.getAllStudies() || [];
    const out = studies.map((s) => {
      let values = null;
      try {
        const sb = chart.getStudyById(s.id);
        const pl = sb?._study?.data?.();
        const li = pl?.lastIndex?.();
        if (li != null) {
          const v = pl.valueAt(li);
          if (Array.isArray(v)) {
            values = v
              .slice(1)
              .filter((x) => typeof x === 'number' && Number.isFinite(x))
              .map((x) => Number(x.toFixed(4)));
          }
        }
      } catch (_) {}
      return values ? { id: String(s.id), name: s.name, values } : { id: String(s.id), name: s.name };
    });
    return { studies: out, count: out.length };
  }

  async function addStudy(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!p?.name) throw new Error('請提供指標名稱。');
    const beforeCount = (chart.getAllStudies() || []).length;
    try {
      const studyId = await Promise.resolve(
        chart.createStudy(p.name, !!p.force_overlay, false, p.inputs || {})
      );
      return { studyId: String(studyId), name: p.name };
    } catch (err) {
      const msg = err?.message || String(err);
      if (beforeCount >= 2) {
        throw new Error(
          `無法新增指標「${p.name}」：目前圖表已有 ${beforeCount} 個指標，可能已達您目前 TradingView 方案的指標數量上限（${msg}）。`
        );
      }
      throw new Error(`無法新增指標「${p.name}」：${msg}`);
    }
  }

  function removeStudy(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!p?.study_id) throw new Error('請提供 study_id。');
    chart.removeEntity(p.study_id);
    return { removed: p.study_id };
  }

  function removeAllStudies() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    chart.removeAllStudies();
    return { removedAll: true };
  }

  async function changeSymbol(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!p?.symbol) throw new Error('請提供商品代號 symbol。');
    const target = String(p.symbol).trim().toUpperCase();
    const tickerOf = (s) => (s.includes(':') ? s.split(':').pop() : s);
    const lastBarFingerprint = () => {
      try {
        const b = getChartWidget().model().mainSeries().bars();
        const li = b.lastIndex();
        const v = li != null ? b.valueAt(li) : null;
        return v ? v.slice(1, 5).join('|') : null;
      } catch (_) {
        return null;
      }
    };
    const beforeFp = lastBarFingerprint();
    const startSym = String(chart.symbol() || '').toUpperCase();
    const sameTicker = tickerOf(startSym) === tickerOf(target);

    chart.setSymbol(String(p.symbol));
    let waited = 0;
    while (waited < 15000) {
      await sleep(120);
      waited += 120;
      const cur = String(chart.symbol() || '').toUpperCase();
      if (cur === target || tickerOf(cur) === tickerOf(target)) {
        const nowFp = lastBarFingerprint();
        if (nowFp && (sameTicker || nowFp !== beforeFp)) {
          await sleep(150);
          return { symbol: chart.symbol(), settled: true };
        }
      }
    }
    return { symbol: chart.symbol() || p.symbol, settled: false };
  }

  async function setResolution(p) {
    const widget = getChartWidget();
    if (!widget) throw new Error('找不到作用中的圖表。');
    const target = String(p?.resolution || '').trim();
    if (!target) throw new Error('請提供時框代碼 resolution。');
    widget.setResolution(target);

    let waited = 0;
    while (waited < 8000) {
      await sleep(120);
      waited += 120;
      try {
        const resOk = String(widget.getResolution()) === target;
        const barsOk = widget.model().mainSeries().bars().lastIndex() != null;
        if (resOk && barsOk) {
          await sleep(150);
          return { resolution: target, settled: true };
        }
      } catch (_) {}
    }
    return { resolution: target, settled: false };
  }

  // ── 3. 毫秒級「秒畫線」繪圖引擎（非互動鎖定模式，零雲端存檔副作用）────────────
  function toEntityId(v) {
    if (v == null) return null;
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    try {
      if (typeof v.toString === 'function') {
        const s = v.toString();
        if (s && s !== '[object Object]') return s;
      }
    } catch (_) {}
    return v.id !== undefined ? String(v.id) : String(v);
  }

  function pruneUndefined(obj) {
    const out = {};
    if (!obj) return out;
    for (const k of Object.keys(obj)) {
      if (obj[k] !== undefined) out[k] = obj[k];
    }
    return out;
  }

  function anchorTimeInView(chart, fractionFromRight = 0.28) {
    try {
      const vr = chart.getVisibleRange && chart.getVisibleRange();
      if (vr && Number.isFinite(vr.from) && Number.isFinite(vr.to) && vr.to > vr.from) {
        return Math.floor(vr.to - (vr.to - vr.from) * fractionFromRight);
      }
    } catch (_) {}
    try {
      const bars = readOhlcvBarsSync({ count: 5 }).bars;
      if (bars.length) return bars[bars.length - 1].time;
    } catch (_) {}
    return Math.floor(Date.now() / 1000);
  }

  function baseNonInteractiveFlags(p = {}) {
    return {
      lock: p.lock !== undefined ? p.lock : true,
      disableSelection: p.disableSelection !== undefined ? p.disableSelection : true,
      disableSave: p.disableSave !== undefined ? p.disableSave : true,
      disableUndo: p.disableUndo !== undefined ? p.disableUndo : true,
      showInObjectsTree: p.showInObjectsTree !== undefined ? p.showInObjectsTree : false,
    };
  }

  // 追蹤「僅由本擴充功能畫出」的暫存繪圖清單（絕不包含使用者原本在 TradingView 雲端自己畫的圖）
  // 每筆結構：{ entityIds: string[], symbol: string, spec: { action: string, payload: object } }
  const trackedAiDrawings = [];

  function currentSymbolKey() {
    try {
      const c = getActiveChart();
      return c && c.symbol ? String(c.symbol()).trim().toUpperCase() : '';
    } catch (_) {
      return '';
    }
  }

  function sameTicker(symA, symB) {
    if (!symA || !symB) return true;
    if (symA === symB) return true;
    const tA = symA.includes(':') ? symA.split(':').pop() : symA;
    const tB = symB.includes(':') ? symB.split(':').pop() : symB;
    return tA === tB;
  }

  function recordAiDrawing(entityIds, spec) {
    const cleanIds = (entityIds || []).filter(Boolean);
    if (!cleanIds.length) return;
    trackedAiDrawings.push({
      entityIds: cleanIds,
      symbol: currentSymbolKey(),
      spec,
    });
  }

  async function createShape(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!p?.point || p.point.price === undefined) throw new Error('point.price 為必填。');
    if (!p?.shape) throw new Error('shape 為必填。');

    const opts = {
      shape: p.shape,
      ...baseNonInteractiveFlags(p),
    };
    const ov = pruneUndefined(p.overrides || {});
    if (Object.keys(ov).length) opts.overrides = ov;
    if (typeof p.text === 'string' && p.text) opts.text = p.text;

    const isBody = /position|box|rect|range/i.test(p.shape);
    const pt = {
      price: Number(p.point.price),
      time:
        p.point.time != null
          ? normUnixSec(p.point.time)
          : anchorTimeInView(chart, isBody ? 0.3 : 0.06),
    };

    const rawId = await chart.createShape(pt, opts);
    const id = toEntityId(rawId);
    if (!id) throw new Error(`TradingView 無法建立圖形 "${p.shape}"。`);

    if (!p._skipTrack) {
      recordAiDrawing([id], {
        action: 'create_shape',
        payload: {
          shape: p.shape,
          point: pt,
          text: typeof p.text === 'string' && p.text ? p.text : undefined,
          overrides: Object.keys(ov).length ? ov : undefined,
        },
      });
    }
    return { entityId: id, shape: p.shape, point: pt };
  }

  async function createMultipointShape(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    if (!Array.isArray(p?.points) || p.points.length < 2) {
      throw new Error('points 至少需要 2 個座標點。');
    }
    const flags = baseNonInteractiveFlags(p);
    const opts = {
      shape: p.shape || 'trend_line',
      ...flags,
    };
    const ov = pruneUndefined(p.overrides || {});
    if (Object.keys(ov).length) opts.overrides = ov;

    const cleanPts = p.points.map((pt) => ({
      time: normUnixSec(pt.time) ?? anchorTimeInView(chart, 0.3),
      price: Number(pt.price),
    }));

    const rawId = await chart.createMultipointShape(cleanPts, opts);
    const mainId = toEntityId(rawId);
    const result = { entityId: mainId, shape: opts.shape };

    // 若為矩形區間且附帶 zoneLabel，自動在矩形正中央疊加文字標籤（繼承相同鎖定／存檔旗標）
    if (opts.shape === 'rectangle' && typeof p.zoneLabel === 'string' && p.zoneLabel.trim()) {
      try {
        const prices = cleanPts.map((x) => x.price);
        const times = cleanPts.map((x) => x.time);
        const midPrice = (Math.min(...prices) + Math.max(...prices)) / 2;
        const midTime = Math.floor((Math.min(...times) + Math.max(...times)) / 2);
        const labelOpts = {
          shape: 'text',
          text: p.zoneLabel.trim(),
          ...flags,
        };
        if (ov.color || ov.linecolor) {
          labelOpts.overrides = { color: ov.color || ov.linecolor, fontsize: 12 };
        }
        const labelId = await chart.createShape({ time: midTime, price: midPrice }, labelOpts);
        result.labelEntityId = toEntityId(labelId);
      } catch (_) {}
    }

    if (!p._skipTrack) {
      recordAiDrawing([mainId, result.labelEntityId], {
        action: 'create_multipoint_shape',
        payload: {
          shape: opts.shape,
          points: cleanPts,
          zoneLabel: typeof p.zoneLabel === 'string' && p.zoneLabel.trim() ? p.zoneLabel.trim() : undefined,
          overrides: Object.keys(ov).length ? ov : undefined,
        },
      });
    }
    return result;
  }

  function drawHline(p) {
    if (p?.price === undefined || p?.price === null) throw new Error('price 為必填。');
    return createShape({
      point: { price: Number(p.price) },
      shape: 'horizontal_line',
      overrides: pruneUndefined({
        linecolor: p.color || '#2962FF',
        linewidth: p.width || 2,
        linestyle: p.style ?? 0,
        showPrice: p.show_price !== false,
      }),
    });
  }

  function drawFib(p) {
    if (!p?.start || !p?.end) throw new Error('start 與 end 錨點為必填。');
    return createMultipointShape({
      shape: 'fib_retracement',
      points: [
        { time: normUnixSec(p.start.time), price: Number(p.start.price) },
        { time: normUnixSec(p.end.time), price: Number(p.end.price) },
      ],
      overrides: pruneUndefined(p.overrides || {}),
    });
  }

  function recentAtr14() {
    try {
      const rows = readOhlcvBarsSync({ count: 16 }).bars;
      if (rows.length < 2) return 0;
      let sum = 0;
      for (let i = 1; i < rows.length; i++) {
        const b = rows[i];
        const pv = rows[i - 1];
        sum += Math.max(b.high - b.low, Math.abs(b.high - pv.close), Math.abs(b.low - pv.close));
      }
      return sum / (rows.length - 1);
    } catch (_) {
      return 0;
    }
  }

  function priceToTicks() {
    try {
      const si = getChartWidget()?.model()?.mainSeries()?.symbolInfo?.();
      if (si?.pricescale && si?.minmov) return si.pricescale / si.minmov;
    } catch (_) {}
    return 100;
  }

  async function drawPosition(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const entry = Number(p?.entry);
    if (!Number.isFinite(entry)) throw new Error('entry 進場價為必填。');
    const isLong = p?.direction !== 'short';
    let stop = Number(p?.stop);
    let target = Number(p?.target);
    let defaulted = false;

    if (!Number.isFinite(stop) || !Number.isFinite(target)) {
      const atr = recentAtr14();
      if (atr > 0) {
        if (!Number.isFinite(stop)) stop = isLong ? entry - atr * 1.5 : entry + atr * 1.5;
        if (!Number.isFinite(target)) target = isLong ? entry + atr * 3.0 : entry - atr * 3.0;
        defaulted = true;
      }
    }

    const pt = {
      price: entry,
      time: p?.time != null ? normUnixSec(p.time) : anchorTimeInView(chart, 0.28),
    };
    const rawId = await chart.createShape(pt, {
      shape: isLong ? 'long_position' : 'short_position',
      ...baseNonInteractiveFlags(p),
    });
    const id = toEntityId(rawId);
    if (!id) throw new Error('無法在圖表上建立多空倉位框。');

    const tickScale = priceToTicks();
    const props = {};
    if (Number.isFinite(stop)) {
      props.stopLevel = Math.round(Math.abs(entry - stop) * tickScale);
    }
    if (Number.isFinite(target)) {
      props.profitLevel = Math.round(Math.abs(target - entry) * tickScale);
    }
    if (Object.keys(props).length > 0) {
      try { chart.getShapeById(id).setProperties(props); } catch (_) {}
    }

    const rr =
      props.stopLevel && props.profitLevel
        ? Number((props.profitLevel / props.stopLevel).toFixed(2))
        : null;

    if (!p._skipTrack) {
      recordAiDrawing([id], {
        action: 'draw_position',
        payload: {
          direction: isLong ? 'long' : 'short',
          entry,
          stop: Number.isFinite(stop) ? stop : undefined,
          target: Number.isFinite(target) ? target : undefined,
          time: pt.time,
        },
      });
    }

    return {
      entityId: id,
      direction: isLong ? 'long' : 'short',
      entry,
      stop: Number.isFinite(stop) ? stop : null,
      target: Number.isFinite(target) ? target : null,
      riskReward: rr,
      levelsDefaultedFromAtr: defaulted,
    };
  }

  /**
   * 批次毫秒級繪圖工具：單一指令瞬間畫出整組支撐壓力線、區間矩形、趨勢線、斐波那契與倉位框
   */
  async function drawBatch(p) {
    const items = Array.isArray(p?.items) ? p.items : [];
    if (!items.length) throw new Error('items 不可為空陣列。');
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');

    const vr = (() => {
      try { return chart.getVisibleRange(); } catch (_) { return null; }
    })();
    const defaultStart = vr ? Math.floor(vr.from + (vr.to - vr.from) * 0.22) : anchorTimeInView(chart, 0.6);
    const defaultEnd = vr ? vr.to : anchorTimeInView(chart, 0.02);

    const created = [];
    const errors = [];

    for (let i = 0; i < items.length; i++) {
      const it = items[i] || {};
      try {
        if (it.kind === 'hline') {
          const priceVal = it.price ?? it.midPrice ?? it.startPrice;
          const r = await drawHline({
            price: priceVal,
            color: it.color || '#2962FF',
            width: it.width || 2,
            style: it.style ?? 0,
          });
          created.push({ index: i, kind: 'hline', entityId: r.entityId });
        } else if (it.kind === 'zone' || it.kind === 'rectangle') {
          const col = it.color || '#089981';
          const pLow = Number(it.startPrice ?? it.zoneLow ?? it.low ?? it.bottom);
          const pHigh = Number(it.endPrice ?? it.zoneHigh ?? it.high ?? it.top);
          if (!Number.isFinite(pLow) || !Number.isFinite(pHigh)) {
            throw new Error('zone 必須提供 startPrice 與 endPrice。');
          }
          const r = await createMultipointShape({
            shape: 'rectangle',
            points: [
              { time: normUnixSec(it.startTime) || defaultStart, price: pLow },
              { time: normUnixSec(it.endTime) || defaultEnd, price: pHigh },
            ],
            zoneLabel: it.label || it.zoneLabel || it.text || '',
            overrides: {
              color: col,
              backgroundColor: hexToRgba(col, 0.18),
              fillBackground: true,
              transparency: 82,
              linewidth: 1,
            },
          });
          created.push({ index: i, kind: 'zone', entityId: r.entityId, labelId: r.labelEntityId });
        } else if (it.kind === 'trend_line') {
          const r = await createMultipointShape({
            shape: 'trend_line',
            points: [
              { time: normUnixSec(it.startTime) || defaultStart, price: Number(it.startPrice) },
              { time: normUnixSec(it.endTime) || defaultEnd, price: Number(it.endPrice) },
            ],
            overrides: {
              linecolor: it.color || '#2962FF',
              linewidth: it.width || 2,
              linestyle: it.style ?? 0,
            },
          });
          created.push({ index: i, kind: 'trend_line', entityId: r.entityId });
        } else if (it.kind === 'fib') {
          const r = await drawFib({
            start: { time: normUnixSec(it.startTime) || defaultStart, price: Number(it.startPrice) },
            end: { time: normUnixSec(it.endTime) || defaultEnd, price: Number(it.endPrice) },
          });
          created.push({ index: i, kind: 'fib', entityId: r.entityId });
        } else if (it.kind === 'position') {
          const r = await drawPosition({
            direction: it.direction || 'long',
            entry: it.entry,
            stop: it.stop,
            target: it.target,
            time: it.time,
          });
          created.push({ index: i, kind: 'position', entityId: r.entityId, riskReward: r.riskReward });
        } else if (it.kind === 'text') {
          const r = await createShape({
            shape: 'text',
            point: { price: Number(it.price ?? it.startPrice), time: it.time },
            text: it.label || it.text || '',
            overrides: it.color ? { color: it.color, fontsize: 12 } : { fontsize: 12 },
          });
          created.push({ index: i, kind: 'text', entityId: r.entityId });
        }
      } catch (err) {
        errors.push({ index: i, kind: it.kind, error: err?.message || String(err) });
      }
    }

    if (created.length === 0 && errors.length > 0) {
      throw new Error(`批次繪圖失敗：${errors[0].error}`);
    }

    return { drawnCount: created.length, created, errors };
  }

  // 每次 TradingView 頁面重新載入都會產生新的工作階段 ID（側邊欄用來判斷是否需要自動載入本機繪圖）
  const BRIDGE_SESSION_ID = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  /**
   * 取得目前圖表上「由本擴充功能畫出」的繪圖清單與可重播規格
   */
  function getAiDrawings() {
    const curSym = currentSymbolKey();
    const matched = trackedAiDrawings.filter((d) => sameTicker(d.symbol, curSym));
    return {
      symbol: curSym,
      bridgeSession: BRIDGE_SESSION_ID,
      count: matched.length,
      totalTracked: trackedAiDrawings.length,
      specs: matched.map((d) => d.spec),
    };
  }

  /**
   * 僅清除「由本擴充功能畫出」的圖形，絕不刪除使用者原本在 TradingView 雲端版面的繪圖
   */
  async function clearAiDrawings() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const curSym = currentSymbolKey();

    // 優先移除符合當前商品的 AI 繪圖；若找不到同商品記錄但有追蹤項目，安全比對後處理
    const toRemove = [];
    const remaining = [];
    for (const entry of trackedAiDrawings) {
      if (sameTicker(entry.symbol, curSym)) {
        toRemove.push(entry);
      } else {
        remaining.push(entry);
      }
    }

    let removedEntities = 0;
    for (const entry of toRemove) {
      for (const id of entry.entityIds) {
        try {
          const sh = chart.getShapeById(id);
          const props = sh?.getProperties?.();
          if (props?.lock?.setValue) props.lock.setValue(false);
        } catch (_) {}
        try {
          chart.removeEntity(id);
          removedEntities++;
        } catch (_) {}
      }
    }

    trackedAiDrawings.length = 0;
    for (const item of remaining) trackedAiDrawings.push(item);

    return {
      removedDrawings: toRemove.length,
      removedEntities,
      remainingTracked: trackedAiDrawings.length,
    };
  }

  /**
   * 依規格重播繪製（用於「載入本機 Chrome 擴充功能存檔」或「轉換存至 TV 雲端」）
   */
  async function replayDrawingSpec(spec, extraFlags = {}) {
    if (!spec || !spec.action || !spec.payload) return null;
    const merged = { ...spec.payload, ...extraFlags };
    if (spec.action === 'create_shape') {
      return createShape(merged);
    }
    if (spec.action === 'create_multipoint_shape') {
      return createMultipointShape(merged);
    }
    if (spec.action === 'draw_position') {
      return drawPosition(merged);
    }
    return null;
  }

  async function restoreAiDrawings(p) {
    const specs = Array.isArray(p?.specs) ? p.specs : [];
    if (!specs.length) return { restoredCount: 0, errors: [] };

    if (p?.replaceExisting !== false) {
      try { await clearAiDrawings(); } catch (_) {}
    }

    let restoredCount = 0;
    const errors = [];
    for (let i = 0; i < specs.length; i++) {
      try {
        await replayDrawingSpec(specs[i], {});
        restoredCount++;
      } catch (err) {
        errors.push({ index: i, error: err?.message || String(err) });
      }
    }
    return { restoredCount, errors };
  }

  /**
   * 將目前本擴充功能畫出的暫存圖形轉換為「可編輯、可存檔」的正式 TradingView 物件並同步儲存至 TV 雲端版面
   */
  async function saveAiDrawingsToTvCloud() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const curSym = currentSymbolKey();
    const matched = trackedAiDrawings.filter((d) => sameTicker(d.symbol, curSym));
    if (matched.length === 0) {
      return {
        savedCount: 0,
        cloudSaved: false,
        error: '目前圖表上沒有尚未儲存的 AI 繪圖。',
      };
    }

    const specsCopy = matched.map((d) => JSON.parse(JSON.stringify(d.spec)));

    // 1. 移除原本鎖定不存檔的暫存物件
    await clearAiDrawings();
    await sleep(80);

    // 2. 以可編輯、可存檔、顯示於物件樹的正式物件重新繪製（_skipTrack: true 表示此後歸屬於使用者的 TV 雲端繪圖）
    const cloudFlags = {
      _skipTrack: true,
      lock: false,
      disableSelection: false,
      disableSave: false,
      disableUndo: false,
      showInObjectsTree: true,
    };

    let savedCount = 0;
    const errors = [];
    for (let i = 0; i < specsCopy.length; i++) {
      try {
        await replayDrawingSpec(specsCopy[i], cloudFlags);
        savedCount++;
      } catch (err) {
        errors.push(err?.message || String(err));
      }
    }

    // 3. 嘗試呼叫 TradingViewApi.saveChartToServer() 立刻寫入雲端版面
    let cloudSaved = false;
    const api = window.TradingViewApi;
    if (savedCount > 0 && api && typeof api.saveChartToServer === 'function') {
      cloudSaved = await new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => {
          if (!done) { done = true; resolve(false); }
        }, 6000);
        try {
          api.saveChartToServer(
            () => {
              if (!done) { done = true; clearTimeout(timer); resolve(true); }
            },
            () => {
              if (!done) { done = true; clearTimeout(timer); resolve(false); }
            }
          );
        } catch (_) {
          if (!done) { done = true; clearTimeout(timer); resolve(false); }
        }
      });
    }

    return {
      savedCount,
      cloudSaved,
      errors,
      note: cloudSaved
        ? `已將 ${savedCount} 個 AI 繪圖轉為正式物件並儲存至 TradingView 雲端版面！`
        : `已將 ${savedCount} 個 AI 繪圖轉為可拖曳編輯的正式物件，請按 Ctrl+S 同步至 TradingView 雲端版面。`,
    };
  }

  function listDrawings() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const shapes = chart.getAllShapes() || [];
    return { drawings: shapes.map((s) => ({ id: toEntityId(s.id), name: s.name })) };
  }

  function removeDrawing(p) {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const id = p?.id || p?.drawing_id;
    if (!id) throw new Error('請提供繪圖 ID。');
    chart.removeEntity(id);
    // 同步從追蹤清單移除
    for (let i = trackedAiDrawings.length - 1; i >= 0; i--) {
      trackedAiDrawings[i].entityIds = trackedAiDrawings[i].entityIds.filter((eid) => eid !== String(id));
      if (trackedAiDrawings[i].entityIds.length === 0) trackedAiDrawings.splice(i, 1);
    }
    return { removed: id };
  }

  async function removeAllDrawings() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    const readShapes = () => {
      try { return chart.getAllShapes() || []; } catch (_) { return []; }
    };
    const before = readShapes();
    for (const item of before) {
      try {
        const sh = chart.getShapeById(toEntityId(item.id ?? item));
        const props = sh?.getProperties?.();
        if (props?.lock?.setValue) props.lock.setValue(false);
      } catch (_) {}
    }
    try { chart.removeAllShapes(); } catch (_) {}
    await sleep(120);
    let after = readShapes();
    if (after.length > 0) {
      for (const item of after) {
        try { chart.removeEntity(toEntityId(item.id ?? item)); } catch (_) {}
      }
      await sleep(120);
      after = readShapes();
    }
    return {
      removedAll: after.length === 0,
      removedCount: Math.max(0, before.length - after.length),
      remaining: after.length,
    };
  }

  async function clearChart() {
    const chart = getActiveChart();
    if (!chart) throw new Error('找不到作用中的圖表。');
    try { chart.removeAllStudies(); } catch (_) {}
    const drawRes = await removeAllDrawings();
    return {
      clearedStudies: true,
      clearedDrawings: drawRes.removedAll,
      drawingsRemaining: drawRes.remaining,
    };
  }

  async function takeScreenshot() {
    const api = tvApi();
    if (typeof api.takeClientScreenshot === 'function') {
      const canvas = await api.takeClientScreenshot({ legendMode: 'compact' });
      if (canvas) {
        return { image: canvas.toDataURL('image/jpeg', 0.86), width: canvas.width, height: canvas.height };
      }
    }
    throw new Error('Client screenshot unavailable');
  }

  // ── 4. 唯讀策略回測報告讀取（純本地記憶體讀取，零伺服器流量）──────────────────
  function getStrategySource() {
    try {
      const model = getChartWidget()?.model()?.model?.();
      return model?.activeStrategySource?.()?.value?.() || null;
    } catch (_) {
      return null;
    }
  }

  async function getStrategyReport() {
    const api = window.TradingViewApi;
    if (api && typeof api.backtestingStrategyApi === 'function') {
      try {
        const bt = await api.backtestingStrategyApi();
        const rep = bt.activeStrategyReportData?.value?.();
        const act = bt.activeStrategy?.value?.();
        if (rep) {
          return {
            strategy: act?.shortDescription || 'Active Strategy',
            performance: rep.performance || {},
            currency: rep.currency,
            tradeCount: Array.isArray(rep.trades) ? rep.trades.length : 0,
          };
        }
      } catch (_) {}
    }

    const src = getStrategySource();
    if (!src || typeof src.reportData !== 'function') {
      return { error: '目前圖表上沒有掛載策略或回測報告尚未產生。' };
    }
    const rep = src.reportData();
    if (!rep) return { error: '回測數據載入中或無可用報告。' };
    return {
      strategy: src.metaInfo?.()?.shortDescription || 'Active Strategy',
      performance: rep.performance || {},
      currency: rep.currency,
      tradeCount: Array.isArray(rep.trades) ? rep.trades.length : 0,
    };
  }

  async function getStrategyInputs() {
    const src = getStrategySource();
    if (!src) return { error: '目前圖表上沒有作用中的策略。' };
    const defs = src.metaInfo?.()?.inputs || [];
    const vals = src.inputs?.() || {};
    const inputs = {};
    for (const d of defs) {
      if (d.groupId || d.isHidden || d.id === 'first_visible_bar_time' || d.id === 'last_visible_bar_time') {
        continue;
      }
      const raw = vals[d.id];
      const val = raw !== null && typeof raw === 'object' && 'v' in raw ? raw.v : raw;
      inputs[d.internalID || d.id] = {
        id: d.id,
        name: d.name,
        type: d.type,
        value: val,
        defval: d.defval,
        min: d.min,
        max: d.max,
      };
    }
    return {
      strategy: src.metaInfo?.()?.shortDescription || 'Active Strategy',
      inputs,
    };
  }

  // ── 5. 註冊所有 Bridge Handlers 並監聽 Nonce 驗證訊息 ─────────────────────────
  const HANDLERS = {
    ping: () => ({ ready: !!monacoApi, editorFound: !!pineEditor() }),
    get_symbol_interval: () => getSymbolInterval(),
    get_all_charts: () => getAllCharts(),
    set_active_chart: (p) => setActiveChartPane(p),
    get_ohlcv_bars: (p) => getOhlcvBars(p),
    get_visible_range: () => getVisibleRange(),
    get_studies: () => getStudies(),
    get_all_study_values: () => getAllStudyValues(),
    add_study: (p) => addStudy(p),
    remove_study: (p) => removeStudy(p),
    remove_all_studies: () => removeAllStudies(),
    change_symbol: (p) => changeSymbol(p),
    set_resolution: (p) => setResolution(p),
    create_shape: (p) => createShape(p),
    create_multipoint_shape: (p) => createMultipointShape(p),
    draw_hline: (p) => drawHline(p),
    draw_fib: (p) => drawFib(p),
    draw_position: (p) => drawPosition(p),
    draw_batch: (p) => drawBatch(p),
    list_drawings: () => listDrawings(),
    get_ai_drawings: () => getAiDrawings(),
    clear_ai_drawings: () => clearAiDrawings(),
    restore_ai_drawings: (p) => restoreAiDrawings(p),
    save_ai_drawings_to_tv_cloud: () => saveAiDrawingsToTvCloud(),
    remove_drawing: (p) => removeDrawing(p),
    remove_all_drawings: async () => {
      const r = await removeAllDrawings();
      trackedAiDrawings.length = 0;
      return r;
    },
    clear_chart: () => clearChart(),
    take_screenshot: () => takeScreenshot(),
    get_strategy_report: () => getStrategyReport(),
    get_strategy_inputs: () => getStrategyInputs(),
    // Pine 編輯器操作
    getEditorValue: () => (pineEditor() ? pineEditor().getValue() : null),
    replaceAll: (p) => {
      const ed = pineEditor();
      if (!ed) return false;
      backupPush();
      return writeIntoEditor(ed, p.fullCode || '');
    },
    applyEdits: (p) => {
      backupPush();
      return applyEdits(p.edits || []);
    },
    getMarkers: () => getMarkers(),
    pine_read_script: () => pineReadScript(),
    pine_set_script: (p) => pineSetScript(p),
    load_pine: (p) => loadPineAsNewScript(p),
    pine_edit_script: (p) => pineEditScript(p),
    pine_get_errors: () => pineGetErrors(),
    pine_check: (p) => pineCheck(p),
    pine_restore_backup: () => pineRestoreBackup(),
  };

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'chartpilot-content') return;
    if (BRIDGE_NONCE && data.nonce !== BRIDGE_NONCE) return;

    const { id, action, payload } = data;
    let result = null;
    let error = null;

    try {
      const fn = HANDLERS[action];
      if (!fn) {
        error = `未知的橋接指令：${action}`;
      } else {
        const out = await fn(payload || {});
        if (out && out[BRIDGE_ERR_TAG]) {
          result = out.result;
          error = out.error || null;
        } else {
          result = out;
        }
      }
    } catch (err) {
      error = err?.message || String(err);
    }

    try {
      result = result === undefined ? null : JSON.parse(JSON.stringify(result));
    } catch (serErr) {
      result = null;
      if (!error) error = `回傳資料序列化失敗：${serErr?.message || String(serErr)}`;
    }

    window.postMessage(
      {
        source: 'chartpilot-page',
        nonce: BRIDGE_NONCE,
        id,
        result,
        error,
      },
      '*'
    );
  });

  function notifyReady() {
    window.postMessage(
      {
        source: 'chartpilot-page',
        nonce: BRIDGE_NONCE,
        action: 'ready',
        result: true,
      },
      '*'
    );
  }

  captureWebpackRequire()
    .then((req) => {
      monacoApi = findMonacoInCache(req);
      if (monacoApi) {
        notifyReady();
        return;
      }
      // 若 Pine 編輯器尚未展開導致 Monaco 延遲載入，監聽 chunk push 即時捕獲
      const chunks = window.webpackChunktradingview;
      if (chunks && typeof chunks.push === 'function') {
        const origPush = chunks.push.bind(chunks);
        chunks.push = function (chunk) {
          const ret = origPush(chunk);
          if (!monacoApi) {
            monacoApi = findMonacoInCache(req);
            if (monacoApi) {
              chunks.push = origPush;
              notifyReady();
            }
          }
          return ret;
        };
      }
      notifyReady();
    })
    .catch(() => {
      // 即使 Monaco 尚未取得，TradingViewApi 圖表繪圖與 K 線工具仍可正常運作
      notifyReady();
    });
})();
