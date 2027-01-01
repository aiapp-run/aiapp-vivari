import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleVivariSiteFetch, handleVivariSiteRequest, type VivariSiteEnv } from '../src/worker.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..', '..', '..');

const ORIGIN = 'https://vivari.aiapp.run';

const STUDIO_INDEX_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Vivari Studio</title></head><body><div id="root"></div></body></html>';

function studioAssetsEnv(): VivariSiteEnv {
  return {
    ASSETS: {
      async fetch(request: Request): Promise<Response> {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/' || pathname === '/index.html') {
          return new Response(STUDIO_INDEX_HTML, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('Not Found\n', { status: 404 });
      },
    },
  };
}

describe('Vivari /studio/ narrow-viewport panel switcher and non-overlapping docked footer', () => {
  it('docks .vivari-site-footer-pill in flex column flow (never position:fixed overlapping console) and injects bilingual mobile panel tabs', async () => {
    const env = studioAssetsEnv();

    const enRes = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=en`), env);
    assert.equal(enRes.status, 200);
    const enHtml = await enRes.text();

    assert.equal(
      /\.vivari-site-footer-pill\{[^}]*position:\s*fixed/i.test(enHtml),
      false,
      '.vivari-site-footer-pill must not use position:fixed that overlaps console/editor bottom lines',
    );
    assert.match(enHtml, /body\{[^}]*display:\s*flex/i);
    assert.match(enHtml, /#root\{[^}]*flex:\s*1 1 0%/i);
    assert.match(enHtml, /@media\s*\(max-width:\s*768px\)/);
    assert.match(enHtml, /id="vivari-mobile-panel-switcher"/);
    assert.match(enHtml, /role="tablist"/);
    assert.ok(enHtml.includes('data-vivari-panel-tab="files"') && enHtml.includes('>Files</button>'));
    assert.ok(enHtml.includes('data-vivari-panel-tab="editor"') && enHtml.includes('>Editor</button>'));
    assert.ok(enHtml.includes('data-vivari-panel-tab="preview"') && enHtml.includes('>Preview</button>'));
    assert.ok(enHtml.includes('data-vivari-panel-tab="console"') && enHtml.includes('>Console</button>'));
    assert.ok(enHtml.includes('<script type="module" src="/studio-mobile-shell.js"></script>'));
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(enHtml), false, 'must not inject inline <script> tags');
    assert.equal(/\son\w+\s*=/i.test(enHtml), false, 'must not inject inline on* event handlers');
    assert.ok(enHtml.includes('href="/docs?lang=en" target="_blank" rel="noopener noreferrer"'));
    assert.ok(enHtml.includes('href="/terms?lang=en" target="_blank" rel="noopener noreferrer"'));
    assert.ok(enHtml.includes('href="/privacy?lang=en" target="_blank" rel="noopener noreferrer"'));
    assert.match(enHtml, /data-vivari-language-toggle="true"/);
    assert.match(enHtml, /data-testid="vivari-ide-locale-note" hidden/);
    assert.match(enHtml, /@media\s*\(max-width:\s*380px\)/);
    assert.ok(enHtml.includes('overflow-wrap:anywhere'));

    const zhRes = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=zh-CN`), env);
    assert.equal(zhRes.status, 200);
    const zhHtml = await zhRes.text();
    assert.ok(zhHtml.includes('>文件</button>'));
    assert.ok(zhHtml.includes('>编辑器</button>'));
    assert.ok(zhHtml.includes('>预览</button>'));
    assert.ok(zhHtml.includes('>终端</button>'));
    assert.ok(zhHtml.includes('href="/docs?lang=zh-CN" target="_blank" rel="noopener noreferrer"'));
    assert.ok(zhHtml.includes('href="/terms?lang=zh-CN" target="_blank" rel="noopener noreferrer"'));
    assert.ok(zhHtml.includes('href="/privacy?lang=zh-CN" target="_blank" rel="noopener noreferrer"'));
    assert.ok(zhHtml.includes('在新标签页打开，不中断当前工作区'));
    assert.ok(zhHtml.includes('data-testid="vivari-ide-locale-note">IDE 界面为英文</span>'));
  });

  it('serves /studio-mobile-shell.js with COEP/CORP same-origin headers for both direct and ASSETS routes', async () => {
    const directRes = handleVivariSiteRequest(new Request(`${ORIGIN}/studio-mobile-shell.js`), {});
    assert.equal(directRes.status, 200);
    assert.equal(directRes.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(directRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(directRes.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(directRes.headers.get('x-content-type-options'), 'nosniff');
    const directText = await directRes.text();
    assert.ok(directText.includes('vivari-mobile-panel-switcher'));

    const headRes = await handleVivariSiteFetch(
      new Request(`${ORIGIN}/studio-mobile-shell.js`, { method: 'HEAD' }),
      studioAssetsEnv(),
    );
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), '');
    assert.equal(headRes.headers.get('cross-origin-resource-policy'), 'same-origin');

    const assetsRes = await handleVivariSiteFetch(
      new Request(`${ORIGIN}/studio-mobile-shell.js`),
      studioAssetsEnv(),
    );
    assert.equal(assetsRes.status, 200);
    assert.equal(await assetsRes.text(), directText);
  });

  it('manages open project -> switch panels -> return Home -> reopen project lifecycle and uncollapses hidden Studio panels', async () => {
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/studio-mobile-shell.js`), {});
    const scriptSource = await res.text();

    interface FakeButton {
      readonly panel: string;
      readonly attrs: Map<string, string>;
      readonly listeners: Map<string, Array<(ev: unknown) => void>>;
      focused: boolean;
      getAttribute(name: string): string | null;
      setAttribute(name: string, val: string): void;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      click(): void;
      focus(): void;
    }

    const makeTab = (panel: string): FakeButton => {
      const attrs = new Map<string, string>([
        ['data-vivari-panel-tab', panel],
        ['role', 'tab'],
        ['aria-selected', panel === 'editor' ? 'true' : 'false'],
      ]);
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      return {
        panel,
        attrs,
        listeners,
        focused: false,
        getAttribute(name: string) {
          return attrs.get(name) ?? null;
        },
        setAttribute(name: string, val: string) {
          attrs.set(name, val);
        },
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        click() {
          for (const fn of listeners.get('click') ?? []) fn({ currentTarget: this });
        },
        focus() {
          this.focused = true;
        },
      };
    };

    const tabs = ['files', 'editor', 'preview', 'console'].map(makeTab);
    const dataset: Record<string, string> = {};
    let homeOverlayVisible = true;
    const mountedPanels = new Set<string>();
    const toggleClicks: string[] = [];
    const toggleButtons: Record<string, { getAttribute(n: string): string | null; click(): void }> = {
      'Toggle Sidebar': {
        getAttribute: (n) => (n === 'aria-pressed' ? (mountedPanels.has('explorer') ? 'true' : 'false') : null),
        click: () => {
          toggleClicks.push('Toggle Sidebar');
          mountedPanels.add('explorer');
        },
      },
      'Toggle Panel': {
        getAttribute: (n) => (n === 'aria-pressed' ? (mountedPanels.has('terminal') ? 'true' : 'false') : null),
        click: () => {
          toggleClicks.push('Toggle Panel');
          mountedPanels.add('terminal');
        },
      },
      'Toggle Preview': {
        getAttribute: (n) => (n === 'aria-pressed' ? (mountedPanels.has('preview') ? 'true' : 'false') : null),
        click: () => {
          toggleClicks.push('Toggle Preview');
          mountedPanels.add('preview');
        },
      },
    };

    const observerRef: { cb: (() => void) | null } = { cb: null };
    let resizeCount = 0;
    const navListeners = new Map<string, Array<(ev: unknown) => void>>();
    const navElement = {
      querySelectorAll(sel: string) {
        return sel.includes('data-vivari-panel-tab') ? tabs : [];
      },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = navListeners.get(type) ?? [];
        list.push(fn);
        navListeners.set(type, list);
      },
    };
    const rootElement = {};
    const storage = new Map<string, string>();
    const mockWindow = {
      innerWidth: 375,
      sessionStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
      },
      addEventListener() {},
      dispatchEvent(ev: { type?: string }) {
        if (ev.type === 'resize') resizeCount++;
        return true;
      },
      requestAnimationFrame(fn: () => void) {
        fn();
        return 1;
      },
      setTimeout(fn: () => void) {
        fn();
        return 1;
      },
    };
    const mockDocument = {
      readyState: 'complete',
      documentElement: { dataset },
      getElementById(id: string) {
        if (id === 'vivari-mobile-panel-switcher') return navElement;
        if (id === 'root') return rootElement;
        return mountedPanels.has(id) ? { id } : null;
      },
      querySelector(sel: string) {
        if (sel.includes('z-40')) return homeOverlayVisible ? { className: 'absolute inset-0 z-40' } : null;
        for (const [label, btn] of Object.entries(toggleButtons)) {
          if (sel.includes(label)) return btn;
        }
        return null;
      },
      addEventListener() {},
    };
    class MockMutationObserver {
      constructor(cb: () => void) {
        observerRef.cb = cb;
      }
      observe() {}
    }

    const runner = new Function('window', 'document', 'MutationObserver', 'Event', scriptSource);
    runner(
      mockWindow,
      mockDocument,
      MockMutationObserver,
      class MockEvent {
        readonly type: string;
        constructor(type: string) {
          this.type = type;
        }
      },
    );

    // 1. Initially on Home screen
    assert.equal(dataset['vivariWorkspaceOpen'], 'false');

    // 2. Open project: Home overlay disappears, center + editor mount (explorer/terminal/preview initially collapsed)
    homeOverlayVisible = false;
    mountedPanels.add('center');
    mountedPanels.add('editor');
    observerRef.cb?.();
    assert.equal(dataset['vivariWorkspaceOpen'], 'true');
    assert.equal(dataset['vivariMobilePanel'], 'editor');

    // 3. Switch panels: files -> preview -> console -> editor (auto-uncollapsing hidden panels!)
    tabs[0]?.click();
    assert.equal(dataset['vivariMobilePanel'], 'files');
    assert.equal(tabs[0]?.getAttribute('aria-selected'), 'true');
    assert.equal(tabs[1]?.getAttribute('aria-selected'), 'false');
    assert.deepEqual(toggleClicks, ['Toggle Sidebar']);

    tabs[2]?.click();
    assert.equal(dataset['vivariMobilePanel'], 'preview');
    assert.deepEqual(toggleClicks, ['Toggle Sidebar', 'Toggle Preview']);

    tabs[3]?.click();
    assert.equal(dataset['vivariMobilePanel'], 'console');
    assert.deepEqual(toggleClicks, ['Toggle Sidebar', 'Toggle Preview', 'Toggle Panel']);
    assert.ok(resizeCount > 0, 'switching panels must notify Monaco/xterm via resize event');

    // 4. Return to Home -> reopen project
    homeOverlayVisible = true;
    observerRef.cb?.();
    assert.equal(dataset['vivariWorkspaceOpen'], 'false');

    homeOverlayVisible = false;
    observerRef.cb?.();
    assert.equal(dataset['vivariWorkspaceOpen'], 'true');
    assert.equal(dataset['vivariMobilePanel'], 'console');

    // 5. Keyboard tablist navigation (ArrowRight, ArrowLeft, Home, End) across all 4 panels
    const fireKey = (key: string) => {
      for (const fn of navListeners.get('keydown') ?? []) fn({ key, preventDefault() {} });
    };
    fireKey('Home');
    assert.equal(dataset['vivariMobilePanel'], 'files');
    assert.equal(tabs[0]?.focused, true);
    fireKey('ArrowRight');
    assert.equal(dataset['vivariMobilePanel'], 'editor');
    fireKey('End');
    assert.equal(dataset['vivariMobilePanel'], 'console');
    fireKey('ArrowLeft');
    assert.equal(dataset['vivariMobilePanel'], 'preview');

    // 6. Narrow viewports (320 / 375 / 390) preserve workspace state across resize
    for (const width of [320, 375, 390]) {
      mockWindow.innerWidth = width;
      observerRef.cb?.();
      assert.equal(dataset['vivariWorkspaceOpen'], 'true');
      assert.equal(dataset['vivariMobilePanel'], 'preview');
    }
  });

  it('enforces target=_blank + rel=noopener noreferrer on aux footer links so open-project beforeunload never interrupts Docs/Terms/Privacy', async () => {
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/studio-mobile-shell.js`), {});
    const scriptSource = await res.text();

    const makeLink = (href: string) => {
      const attrs = new Map<string, string>([
        ['href', href],
        ['data-vivari-aux-link', 'true'],
      ]);
      return {
        attrs,
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: (name: string, val: string) => {
          attrs.set(name, val);
        },
      };
    };

    const auxLinks = [makeLink('/docs?lang=zh-CN'), makeLink('/terms?lang=zh-CN'), makeLink('/privacy?lang=zh-CN')];
    const mockTab = {
      getAttribute: (n: string) => (n === 'data-vivari-panel-tab' ? 'editor' : null),
      setAttribute() {},
      addEventListener() {},
      focus() {},
    };
    const mockDocument = {
      readyState: 'complete',
      documentElement: { dataset: {} as Record<string, string> },
      getElementById(id: string) {
        if (id === 'vivari-mobile-panel-switcher') {
          return {
            querySelectorAll: () => [mockTab],
            addEventListener() {},
          };
        }
        return id === 'center' ? { id } : null;
      },
      querySelector: () => null,
      querySelectorAll(sel: string) {
        return sel.includes('data-vivari-aux-link') ? auxLinks : [];
      },
      addEventListener() {},
    };
    const mockWindow = {
      innerWidth: 320,
      addEventListener() {},
      dispatchEvent: () => true,
    };
    class MockEvent {
      readonly type: string;
      constructor(type: string) {
        this.type = type;
      }
    }
    const runner = new Function('window', 'document', 'MutationObserver', 'Event', scriptSource);
    runner(mockWindow, mockDocument, undefined, MockEvent);

    for (const link of auxLinks) {
      assert.equal(link.getAttribute('target'), '_blank');
      assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    }
  });

  it('switches shell language in place without unloading an open project or touching its draft', async () => {
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/studio-mobile-shell.js`), {});
    const scriptSource = await res.text();
    type ClickListener = (event: {
      button?: number;
      defaultPrevented?: boolean;
      metaKey?: boolean;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      preventDefault(): void;
    }) => void;
    const makeLink = (href: string, label: string, extra: Record<string, string> = {}) => {
      const attrs = new Map<string, string>([['href', href], ...Object.entries(extra)]);
      const listeners = new Map<string, ClickListener>();
      return {
        attrs,
        listeners,
        textContent: label,
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: (name: string, val: string) => {
          attrs.set(name, val);
        },
        addEventListener: (name: string, listener: ClickListener) => {
          listeners.set(name, listener);
        },
      };
    };
    const makeNode = (textContent = '') => {
      const attrs = new Map<string, string>();
      return {
        attrs,
        textContent,
        hidden: false,
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: (name: string, val: string) => {
          attrs.set(name, val);
        },
      };
    };

    const docsLink = makeLink('/docs?lang=en', 'Docs', { 'data-vivari-aux-link': 'true' });
    const termsLink = makeLink('/terms?lang=en', 'Terms', { 'data-vivari-aux-link': 'true' });
    const privacyLink = makeLink('/privacy?lang=en', 'Privacy', { 'data-vivari-aux-link': 'true' });
    const languageToggle = makeLink('/studio/?lang=zh-CN', '中文', { 'data-vivari-language-toggle': 'true' });
    const footer = makeNode();
    const mobileHint = makeNode('Mobile single-panel view');
    const ideLocaleNote = makeNode('IDE 界面为英文');
    ideLocaleNote.hidden = true;
    const runtimeBoundary = makeNode('Browser-local');
    const boundaryToggle = makeNode('Local');
    const projectState = { unsavedDraft: 'keep this draft' };
    const mockTab = {
      getAttribute: (name: string) => (name === 'data-vivari-panel-tab' ? 'editor' : null),
      setAttribute() {},
      addEventListener() {},
      focus() {},
      textContent: 'Editor',
    };
    const mockDocument = {
      readyState: 'complete',
      cookie: '',
      title: 'Vivari Studio — Browser Full-Stack IDE',
      documentElement: { dataset: {} as Record<string, string>, lang: 'en' },
      getElementById(id: string) {
        if (id === 'vivari-mobile-panel-switcher') {
          return { querySelectorAll: () => [mockTab], addEventListener() {}, setAttribute() {} };
        }
        if (id === 'root') return projectState;
        return null;
      },
      querySelector(selector: string) {
        if (selector.includes('data-vivari-language-toggle')) return languageToggle;
        if (selector === 'footer.vivari-site-footer-pill') return footer;
        if (selector === '.vivari-site-mobile-hint') return mobileHint;
        if (selector.includes('vivari-ide-locale-note')) return ideLocaleNote;
        if (selector.includes('vivari-runtime-boundary')) return runtimeBoundary;
        if (selector.includes('vivari-boundary-toggle')) return boundaryToggle;
        return null;
      },
      querySelectorAll(selector: string) {
        return selector.includes('data-vivari-aux-link') ? [docsLink, termsLink, privacyLink] : [];
      },
      addEventListener() {},
    };
    const replacedUrls: string[] = [];
    const mockWindow = {
      innerWidth: 320,
      location: {
        href: `${ORIGIN}/studio/?draft=kept`,
        pathname: '/studio/',
        hostname: 'vivari.aiapp.run',
        protocol: 'https:',
      },
      history: {
        state: { activeProject: true },
        replaceState(_state: unknown, _title: string, url: string) {
          replacedUrls.push(url);
        },
      },
      addEventListener() {},
      dispatchEvent: () => true,
    };
    class MockEvent {
      readonly type: string;
      constructor(type: string) {
        this.type = type;
      }
    }
    const runner = new Function('window', 'document', 'MutationObserver', 'Event', scriptSource);
    runner(mockWindow, mockDocument, undefined, MockEvent);

    const clickToggle = (): boolean => {
      let prevented = false;
      const click = languageToggle.listeners.get('click');
      assert.ok(click, 'the language link must have an in-place handler');
      click({ button: 0, preventDefault: () => { prevented = true; } });
      return prevented;
    };

    assert.equal(clickToggle(), true);
    assert.equal(mockDocument.documentElement.lang, 'zh-CN');
    assert.equal(mockDocument.title, 'Vivari 工作台 — 浏览器全栈 IDE');
    assert.equal(mockTab.textContent, '编辑器');
    assert.equal(ideLocaleNote.hidden, false);
    assert.equal(ideLocaleNote.textContent, 'IDE 界面为英文');
    assert.match(runtimeBoundary.textContent, /本地边界/);
    assert.equal(boundaryToggle.textContent, '本地 · EN');
    assert.equal(docsLink.textContent, '文档');
    assert.equal(docsLink.getAttribute('href'), '/docs?lang=zh-CN');
    assert.equal(languageToggle.textContent, 'EN');
    assert.equal(languageToggle.getAttribute('href'), '/studio/?draft=kept&lang=en');
    assert.equal(replacedUrls[0], '/studio/?draft=kept&lang=zh-CN');
    assert.match(mockDocument.cookie, /^aiapp_locale=zh-CN; Path=\/; SameSite=Lax; Max-Age=31536000; Domain=\.aiapp\.run; Secure$/);
    assert.equal(mockWindow.location.href, `${ORIGIN}/studio/?draft=kept`, 'switching must not navigate or trigger beforeunload');
    assert.equal(projectState.unsavedDraft, 'keep this draft');

    assert.equal(clickToggle(), true);
    assert.equal(mockDocument.documentElement.lang, 'en');
    assert.equal(mockDocument.title, 'Vivari Studio — Browser Full-Stack IDE');
    assert.equal(mockTab.textContent, 'Editor');
    assert.equal(ideLocaleNote.hidden, true);
    assert.equal(boundaryToggle.textContent, 'Local');
    assert.equal(docsLink.textContent, 'Docs');
    assert.equal(docsLink.getAttribute('href'), '/docs?lang=en');
    assert.equal(languageToggle.textContent, '中文');
    assert.equal(replacedUrls[1], '/studio/?draft=kept&lang=en');
    assert.match(mockDocument.cookie, /^aiapp_locale=en;/);
    assert.equal(projectState.unsavedDraft, 'keep this draft');
  });

  it('compacts mobile footer/status bar into a single horizontal bar with bilingual boundary tooltip and expandable long project titles', async () => {
    const env = studioAssetsEnv();
    const enRes = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=en`), env);
    assert.equal(enRes.status, 200);
    const enHtml = await enRes.text();

    // Compact single-row mobile footer & compact status bar rules on <= 768px
    assert.match(enHtml, /\.vivari-site-footer-pill\{[^}]*flex-wrap:\s*nowrap/i);
    assert.match(enHtml, /#root > div > div\.h-6\{height:20px!important/);
    assert.match(enHtml, /data-testid="vivari-boundary-toggle"/);
    assert.ok(enHtml.includes('class="vivari-site-footer-links"'));
    assert.ok(enHtml.includes('data-vivari-title-expanded="true"'));

    const zhRes = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=zh-CN`), env);
    assert.equal(zhRes.status, 200);
    const zhHtml = await zhRes.text();
    assert.ok(zhHtml.includes('data-testid="vivari-boundary-toggle"'));
    assert.ok(zhHtml.includes('IDE 界面为英文'));
    assert.ok(zhHtml.includes('本地 · EN'));
    assert.ok(zhHtml.includes('href="/docs?lang=zh-CN" target="_blank" rel="noopener noreferrer"'));

    // Runtime verification: truncated long project name on 375px + compact boundary toggle
    const scriptRes = handleVivariSiteRequest(new Request(`${ORIGIN}/studio-mobile-shell.js`), {});
    const scriptSource = await scriptRes.text();

    interface MockMobileNode {
      textContent: string;
      parentElement: MockMobileNode | null;
      getAttribute(name: string): string | null;
      setAttribute(name: string, val: string): void;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      click(): void;
      keydown(key: string): void;
    }

    const makeMockNode = (initialText = ''): MockMobileNode => {
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      return {
        textContent: initialText,
        parentElement: null,
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: (name: string, val: string) => {
          attrs.set(name, val);
        },
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        click() {
          for (const fn of listeners.get('click') ?? []) fn({});
        },
        keydown(key: string) {
          for (const fn of listeners.get('keydown') ?? []) fn({ key, preventDefault() {} });
        },
      };
    };

    const headerBar = makeMockNode();
    const longName = 'sandbox-audit-1230-very-long-project-name-for-mobile-truncation-check';
    const projectTitleEl = makeMockNode(longName);
    projectTitleEl.parentElement = headerBar;
    const boundaryToggleBtn = makeMockNode('本地 · EN');
    const dataset: Record<string, string> = {};
    let homeOverlayVisible = false;
    let resizeCount = 0;
    const observerRef: { cb: (() => void) | null } = { cb: null };

    const mockTab = {
      getAttribute: (n: string) => (n === 'data-vivari-panel-tab' ? 'editor' : null),
      setAttribute() {},
      addEventListener() {},
      focus() {},
    };
    const mockDocument = {
      readyState: 'complete',
      documentElement: { lang: 'zh-CN', dataset },
      getElementById(id: string) {
        if (id === 'vivari-mobile-panel-switcher') {
          return { querySelectorAll: () => [mockTab], addEventListener() {} };
        }
        if (id === 'root' || id === 'center' || id === 'editor') return { id };
        return null;
      },
      querySelector(sel: string) {
        if (sel.includes('z-40')) return homeOverlayVisible ? { className: 'absolute inset-0 z-40' } : null;
        if (sel.includes('div.truncate')) return projectTitleEl;
        if (sel.includes('vivari-boundary-toggle')) return boundaryToggleBtn;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener() {},
    };
    const mockWindow = {
      innerWidth: 375,
      addEventListener() {},
      dispatchEvent(ev: { type?: string }) {
        if (ev.type === 'resize') resizeCount += 1;
        return true;
      },
      requestAnimationFrame(fn: () => void) {
        fn();
        return 1;
      },
      setTimeout(fn: () => void) {
        fn();
        return 1;
      },
    };
    class MockMutationObserver {
      constructor(cb: () => void) {
        observerRef.cb = cb;
      }
      observe() {}
    }
    class MockEvent {
      readonly type: string;
      constructor(type: string) {
        this.type = type;
      }
    }

    const runner = new Function('window', 'document', 'MutationObserver', 'Event', scriptSource);
    runner(mockWindow, mockDocument, MockMutationObserver, MockEvent);

    // 1. Long project name gets full tooltip, role=button, tabindex=0, and starts collapsed
    assert.equal(projectTitleEl.getAttribute('title'), longName);
    assert.equal(projectTitleEl.getAttribute('data-vivari-project-title'), 'true');
    assert.equal(projectTitleEl.getAttribute('role'), 'button');
    assert.equal(projectTitleEl.getAttribute('tabindex'), '0');
    assert.equal(projectTitleEl.getAttribute('aria-expanded'), 'false');
    assert.ok((projectTitleEl.getAttribute('aria-label') ?? '').includes(longName));

    // 2. Tap expands full project title cleanly on both title element and header bar
    projectTitleEl.click();
    assert.equal(projectTitleEl.getAttribute('data-vivari-title-expanded'), 'true');
    assert.equal(headerBar.getAttribute('data-vivari-title-expanded'), 'true');
    assert.equal(projectTitleEl.getAttribute('aria-expanded'), 'true');
    assert.ok(resizeCount > 0, 'expanding project title must trigger layout resize for Monaco/xterm');

    // 3. Escape collapses expanded title; Enter re-expands it
    projectTitleEl.keydown('Escape');
    assert.equal(projectTitleEl.getAttribute('data-vivari-title-expanded'), 'false');
    assert.equal(headerBar.getAttribute('data-vivari-title-expanded'), 'false');

    projectTitleEl.keydown('Enter');
    assert.equal(projectTitleEl.getAttribute('data-vivari-title-expanded'), 'true');

    // 4. Returning to Home automatically collapses expanded title; project rename updates tooltip
    homeOverlayVisible = true;
    observerRef.cb?.();
    assert.equal(projectTitleEl.getAttribute('data-vivari-title-expanded'), 'false');
    assert.equal(headerBar.getAttribute('data-vivari-title-expanded'), 'false');

    homeOverlayVisible = false;
    projectTitleEl.textContent = 'renamed-workspace-mobile-full-title-2026';
    observerRef.cb?.();
    assert.equal(projectTitleEl.getAttribute('title'), 'renamed-workspace-mobile-full-title-2026');

    // 5. Compact boundary toggle button expands/collapses bilingual boundary detail cleanly
    boundaryToggleBtn.click();
    assert.equal(dataset['vivariBoundaryExpanded'], 'true');
    assert.equal(boundaryToggleBtn.getAttribute('aria-expanded'), 'true');
    boundaryToggleBtn.keydown('Escape');
    assert.equal(dataset['vivariBoundaryExpanded'], 'false');
    assert.equal(boundaryToggleBtn.getAttribute('aria-expanded'), 'false');
  });

  it('scopes template-picker dialog/tabs overrides strictly to wrapped .flex-wrap TabsList and prevents 320px truncation of category tabs & language labels', async () => {
    const studioHtmlWithStylesheet =
      '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<link rel="stylesheet" crossorigin href="/assets/index-test.css">' +
      '</head><body><div id="root"></div></body></html>';

    const env: VivariSiteEnv = {
      ASSETS: {
        async fetch(request: Request): Promise<Response> {
          const pathname = new URL(request.url).pathname;
          if (pathname === '/' || pathname === '/index.html') {
            return new Response(studioHtmlWithStylesheet, {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
            });
          }
          return new Response('Not Found\n', { status: 404 });
        },
      },
    };

    const res = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=en`), env);
    assert.equal(res.status, 200);
    const html = await res.text();

    const styleMatch = /<style id="vivari-site-shell-enhancements">([\s\S]*?)<\/style>/i.exec(html);
    assert.ok(styleMatch, 'expected #vivari-site-shell-enhancements stylesheet in studio HTML');
    const css = styleMatch[1] ?? '';

    const stylesheetPos = html.indexOf('/assets/index-test.css');
    const enhancementPos = html.indexOf('id="vivari-site-shell-enhancements"');
    assert.ok(
      stylesheetPos >= 0 && enhancementPos > stylesheetPos,
      'enhancement stylesheet must appear after the upstream Studio CSS link to override fixed h-8',
    );

    // Must not scope dialog/tabs overrides under #root because Base UI DialogPortal mounts under <body>
    assert.equal(
      /#root[^{]*\[data-slot="tabs-list"\]/i.test(css),
      false,
      'tabs-list override must not be scoped under #root so DialogPortal template pickers match',
    );

    // Must NOT globally match unrelated dialogs or non-wrapped horizontal tabs (e.g. ImportRemoteDialog)
    assert.equal(
      /\[data-slot="dialog-content"\]\{/i.test(css),
      false,
      'must not apply broad global override to every [data-slot="dialog-content"]',
    );
    assert.equal(
      /\[data-slot="tabs"\]\[data-orientation="horizontal"\]\{/i.test(css),
      false,
      'must not apply broad global override to non-wrapped horizontal tabs',
    );
    assert.equal(
      /\[data-slot="tabs"\]\[data-orientation="horizontal"\]\s+\[data-slot="tabs-list"\]\{/i.test(css),
      false,
      'must not override non-wrapped [data-slot="tabs-list"] (e.g. ImportRemoteDialog GitHub/npm tabs)',
    );

    const tabsListRule =
      /\[data-slot="tabs"\]\[data-orientation="horizontal"\]\s+\[data-slot="tabs-list"\]\.flex-wrap\{([^}]*)\}/.exec(css);
    assert.ok(tabsListRule, 'expected scoped horizontal [data-slot="tabs-list"].flex-wrap override rule');
    const tabsListBody = tabsListRule[1] ?? '';
    assert.match(tabsListBody, /height:\s*auto!important/i);
    assert.match(tabsListBody, /min-height:\s*2rem!important/i);
    assert.match(tabsListBody, /flex-wrap:\s*wrap!important/i);
    assert.match(tabsListBody, /max-width:\s*100%!important/i);
    assert.match(tabsListBody, /gap:\s*6px 4px!important/i);
    assert.match(tabsListBody, /overflow:\s*visible!important/i);

    const tabsTriggerRule =
      /\[data-slot="tabs"\]\[data-orientation="horizontal"\]\s+\[data-slot="tabs-list"\]\.flex-wrap\s+\[data-slot="tabs-trigger"\]\{([^}]*)\}/.exec(css);
    assert.ok(tabsTriggerRule, 'expected scoped horizontal [data-slot="tabs-list"].flex-wrap [data-slot="tabs-trigger"] rule');
    const tabsTriggerBody = tabsTriggerRule[1] ?? '';
    assert.match(tabsTriggerBody, /height:\s*auto!important/i);
    assert.match(tabsTriggerBody, /min-height:\s*1\.75rem!important/i);
    assert.match(tabsTriggerBody, /flex:\s*0 0 auto!important/i);
    assert.match(tabsTriggerBody, /white-space:\s*nowrap!important/i);
    assert.match(tabsTriggerBody, /overflow:\s*visible!important/i);
    assert.match(tabsTriggerBody, /text-overflow:\s*clip!important/i);
    assert.match(tabsTriggerBody, /scroll-margin-block:\s*12px/i);

    assert.match(
      css,
      /\[data-slot="tabs"\]\[data-orientation="horizontal"\]\s+\[data-slot="tabs-list"\]\[data-variant="line"\]\.flex-wrap\s+\[data-slot="tabs-trigger"\]::after\{[^}]*bottom:\s*-2px!important/i,
      'active line indicator must sit snugly beneath wrapped tab rows without bleeding into cards below',
    );
    const dialogContainerRule =
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\{([^}]*)\}/.exec(css);
    assert.ok(dialogContainerRule, 'expected scoped flex-column template dialog container rule');
    const dialogContainerBody = dialogContainerRule[1] ?? '';
    assert.match(dialogContainerBody, /display:\s*flex!important/i);
    assert.match(dialogContainerBody, /flex-direction:\s*column!important/i);
    assert.match(dialogContainerBody, /max-height:\s*calc\(100vh - 16px\)!important/i);
    assert.match(dialogContainerBody, /max-height:\s*calc\(100dvh - 16px\)!important/i);
    assert.match(dialogContainerBody, /overflow:\s*hidden!important/i);
    assert.equal(
      /overflow-y:\s*auto/i.test(dialogContainerBody),
      false,
      'dialog container itself must use overflow:hidden so scrolling is isolated to the dedicated body',
    );

    const dialogHeaderRule =
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s*>\s*\[data-slot="dialog-header"\]\{([^}]*)\}/.exec(css);
    assert.ok(dialogHeaderRule, 'expected scoped fixed [data-slot="dialog-header"] rule');
    assert.match(dialogHeaderRule[1] ?? '', /flex:\s*0 0 auto!important/i);

    const dialogBodyRule =
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s*>\s*\[data-vivari-template-dialog-body="true"\]\{([^}]*)\}/.exec(css);
    assert.ok(dialogBodyRule, 'expected scoped scrollable [data-vivari-template-dialog-body="true"] rule');
    const dialogBodyCss = dialogBodyRule[1] ?? '';
    assert.match(dialogBodyCss, /flex:\s*1 1 auto!important/i);
    assert.match(dialogBodyCss, /min-height:\s*0!important/i);
    assert.match(dialogBodyCss, /overflow-y:\s*auto!important/i);
    assert.match(dialogBodyCss, /overflow-x:\s*hidden!important/i);
    assert.match(dialogBodyCss, /overscroll-behavior:\s*contain!important/i);
    assert.match(dialogBodyCss, /padding-bottom:\s*16px!important/i);

    const narrowMediaStart = css.indexOf('@media (max-width: 380px){');
    const wideMediaStart = css.indexOf('@media (min-width: 769px){');
    assert.ok(narrowMediaStart >= 0 && wideMediaStart > narrowMediaStart, 'expected @media (max-width: 380px) block');
    const narrowMediaCss = css.slice(narrowMediaStart, wideMediaStart);
    assert.match(
      narrowMediaCss,
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\{[^}]*max-width:\s*calc\(100vw - 16px\)!important/i,
      'narrow 320px template dialog must fit within viewport width with zero horizontal overflow',
    );
    assert.match(
      narrowMediaCss,
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s+div\.grid\.grid-cols-2\{[^}]*grid-template-columns:minmax\(0,1fr\)!important/i,
      'template card grid must stack cleanly at <=380px so JavaScript/TypeScript labels never truncate to JavaSc…/TypeScr…',
    );
    assert.match(
      narrowMediaCss,
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s+div\.grid\.grid-cols-2\s*>\s*button\s+\.truncate\{[^}]*overflow:\s*visible!important[^}]*text-overflow:\s*clip!important/i,
      'template card labels must not clip with ellipsis on 320px narrow viewports',
    );

    // Non-overlapping static flex-column footer scoped strictly to the template picker dialog (NEVER position:sticky)
    assert.equal(
      /position:\s*sticky/i.test(css),
      false,
      'template dialog footer must NOT use position:sticky that floats over Directory field or duplicate-name errors',
    );
    assert.equal(
      /\[data-slot="dialog-footer"\]\{/i.test(
        css.replace(/\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s+\[data-slot="dialog-footer"\]\{[^}]*\}/g, ''),
      ),
      false,
      'dialog-footer override must not globally apply to unrelated dialogs',
    );
    const footerRule =
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s+\[data-slot="dialog-footer"\]\{([^}]*)\}/.exec(css);
    assert.ok(footerRule, 'expected scoped non-overlapping [data-slot="dialog-footer"] rule for template picker dialog');
    const footerBody = footerRule[1] ?? '';
    assert.match(footerBody, /flex:\s*0 0 auto!important/i);
    assert.match(footerBody, /position:\s*static!important/i);
    assert.match(footerBody, /background:\s*var\(--background,var\(--popover,#09090b\)\)!important/i);
    assert.match(footerBody, /border-top:\s*1px solid var\(--border,rgba\(148,163,184,0\.2\)\)!important/i);
    assert.match(
      css,
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s+\[data-slot="dialog-footer"\]\s*>\s*button\{[^}]*min-height:\s*40px!important/i,
      'footer action buttons must maintain comfortable >=40px touch height',
    );
    assert.match(
      narrowMediaCss,
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s+\[data-slot="dialog-footer"\]\{[^}]*flex-direction:\s*row!important[^}]*flex-wrap:\s*wrap!important[^}]*justify-content:\s*flex-end!important/i,
      'narrow 320px template dialog footer should keep Cancel/Create compact in a non-overflowing row',
    );

    // When the built local studio bundle is present, verify injection against the real built index.html too
    const builtIndexPath = join(REPO_ROOT, '.local', 'studio-dist', 'index.html');
    if (existsSync(builtIndexPath)) {
      const builtHtml = readFileSync(builtIndexPath, 'utf8');
      const builtEnv: VivariSiteEnv = {
        ASSETS: {
          async fetch(request: Request): Promise<Response> {
            const pathname = new URL(request.url).pathname;
            if (pathname === '/' || pathname === '/index.html') {
              return new Response(builtHtml, {
                status: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
              });
            }
            return new Response('Not Found\n', { status: 404 });
          },
        },
      };
      const builtRes = await handleVivariSiteFetch(new Request(`${ORIGIN}/`), builtEnv);
      assert.equal(builtRes.status, 200);
      const enhancedBuiltHtml = await builtRes.text();
      const builtCssPos = enhancedBuiltHtml.indexOf('rel="stylesheet"');
      const builtEnhancePos = enhancedBuiltHtml.indexOf('id="vivari-site-shell-enhancements"');
      assert.ok(builtCssPos >= 0 && builtEnhancePos > builtCssPos);
      assert.ok(
        enhancedBuiltHtml.includes(
          '[data-slot="tabs"][data-orientation="horizontal"] [data-slot="tabs-list"].flex-wrap{width:100%!important;height:auto!important;min-height:2rem!important;',
        ),
      );
    }
  });

  it('wraps template dialog into a non-overlapping scrollable body, auto-scrolls selected fields & duplicate-name errors into view, and preserves 320x710 zero-overlap geometry', async () => {
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/studio-mobile-shell.js`), {});
    assert.equal(res.status, 200);
    const scriptSource = await res.text();

    interface ScrollRecord {
      readonly node: FakeDomElement;
      readonly opts: unknown;
    }

    const scrollRecords: ScrollRecord[] = [];
    let reducedMotion = false;

    class FakeDomElement {
      readonly tagName: string;
      readonly attrs = new Map<string, string>();
      readonly children: FakeDomElement[] = [];
      readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
      parentNode: FakeDomElement | null = null;
      textContent = '';
      value = '';
      clientHeight = 0;
      offsetHeight = 0;
      scrollTop = 0;
      scrollHeight = 0;
      offsetTop = 0;

      constructor(tagName: string, attrs?: Record<string, string>, text = '') {
        this.tagName = tagName.toUpperCase();
        this.textContent = text;
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            this.attrs.set(k, v);
          }
        }
      }

      get parentElement(): FakeDomElement | null {
        return this.parentNode;
      }

      get className(): string {
        return this.attrs.get('class') ?? '';
      }

      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }

      setAttribute(name: string, val: string): void {
        this.attrs.set(name, val);
      }

      removeAttribute(name: string): void {
        this.attrs.delete(name);
      }

      appendChild(child: FakeDomElement): FakeDomElement {
        if (child.parentNode) {
          const prevIdx = child.parentNode.children.indexOf(child);
          if (prevIdx >= 0) child.parentNode.children.splice(prevIdx, 1);
        }
        child.parentNode = this;
        this.children.push(child);
        return child;
      }

      insertBefore(newNode: FakeDomElement, refNode: FakeDomElement | null): FakeDomElement {
        if (refNode === null) return this.appendChild(newNode);
        const idx = this.children.indexOf(refNode);
        if (idx < 0) {
          throw new Error('NotFoundError: reference node is not a child of this node');
        }
        if (newNode.parentNode) {
          const prevIdx = newNode.parentNode.children.indexOf(newNode);
          if (prevIdx >= 0) {
            newNode.parentNode.children.splice(prevIdx, 1);
          }
        }
        const updatedIdx = this.children.indexOf(refNode);
        newNode.parentNode = this;
        this.children.splice(updatedIdx, 0, newNode);
        return newNode;
      }

      removeChild(child: FakeDomElement): FakeDomElement {
        const idx = this.children.indexOf(child);
        if (idx < 0) {
          throw new Error('NotFoundError: node to be removed is not a child of this node');
        }
        this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      }

      contains(target: FakeDomElement | null): boolean {
        let cur: FakeDomElement | null = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      }

      matches(selector: string): boolean {
        const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
        return parts.some((part) => this.matchesSingle(part));
      }

      private matchesSingle(sel: string): boolean {
        if (sel === 'div.grid.grid-cols-2 > button') {
          return (
            this.tagName === 'BUTTON' &&
            this.parentNode !== null &&
            this.parentNode.matchesSingle('div.grid.grid-cols-2')
          );
        }
        if (sel === '[data-vivari-panel-tab]') return this.getAttribute('data-vivari-panel-tab') !== null;
        if (sel === '[data-slot="dialog-content"]') return this.getAttribute('data-slot') === 'dialog-content';
        if (sel === '[data-slot="tabs-list"].flex-wrap') {
          return (
            this.getAttribute('data-slot') === 'tabs-list' &&
            this.className.split(/\s+/).includes('flex-wrap')
          );
        }
        if (sel === 'div.grid.grid-cols-2') {
          const classes = this.className.split(/\s+/);
          return this.tagName === 'DIV' && classes.includes('grid') && classes.includes('grid-cols-2');
        }
        if (sel === '.text-destructive') return this.className.split(/\s+/).includes('text-destructive');
        if (sel === '.font-medium') return this.className.split(/\s+/).includes('font-medium');
        if (sel === '[role="alert"]') return this.getAttribute('role') === 'alert';
        if (sel === '[data-vivari-error="true"]') return this.getAttribute('data-vivari-error') === 'true';
        if (sel === '[aria-invalid="true"]') return this.getAttribute('aria-invalid') === 'true';
        if (sel === 'input') return this.tagName === 'INPUT';
        if (sel === 'label') return this.tagName === 'LABEL';
        return false;
      }

      closest(selector: string): FakeDomElement | null {
        let cur: FakeDomElement | null = this;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parentNode;
        }
        return null;
      }

      querySelectorAll(selector: string): FakeDomElement[] {
        const out: FakeDomElement[] = [];
        const walk = (node: FakeDomElement) => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      }

      querySelector(selector: string): FakeDomElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
      }

      addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }

      dispatchClick(target: FakeDomElement = this): void {
        let cur: FakeDomElement | null = this;
        while (cur) {
          for (const fn of cur.listeners.get('click') ?? []) {
            fn({ target, currentTarget: cur });
          }
          cur = cur.parentNode;
        }
      }

      scrollIntoView(opts?: unknown): void {
        scrollRecords.push({ node: this, opts });
        // Update ancestor scrollable body scrollTop using block:'nearest' semantics
        let cur = this.parentNode;
        while (cur) {
          if (cur.getAttribute('data-vivari-template-dialog-body') === 'true' && cur.clientHeight > 0) {
            const elTop = this.offsetTop;
            const elBottom = this.offsetTop + this.offsetHeight;
            const viewTop = cur.scrollTop;
            const viewBottom = cur.scrollTop + cur.clientHeight;
            if (elBottom > viewBottom) {
              cur.scrollTop = Math.min(Math.max(0, cur.scrollHeight - cur.clientHeight), elBottom - cur.clientHeight + 16);
            } else if (elTop < viewTop) {
              cur.scrollTop = Math.max(0, elTop - 12);
            }
            break;
          }
          cur = cur.parentNode;
        }
      }
    }

    const bodyEl = new FakeDomElement('body');
    const rootEl = new FakeDomElement('div', { id: 'root' });
    bodyEl.appendChild(rootEl);

    const mockTab = new FakeDomElement('button', { 'data-vivari-panel-tab': 'editor', role: 'tab' });
    const navEl = new FakeDomElement('nav', { id: 'vivari-mobile-panel-switcher' });
    navEl.appendChild(mockTab);
    bodyEl.appendChild(navEl);

    interface ObserverEntry {
      target: FakeDomElement | null;
      cb: (mutations?: unknown[]) => void;
      disconnected: boolean;
    }
    const observers: ObserverEntry[] = [];
    class MockMutationObserver {
      readonly entry: ObserverEntry;
      constructor(cb: (mutations?: unknown[]) => void) {
        this.entry = { target: null, cb, disconnected: false };
        observers.push(this.entry);
      }
      observe(target: FakeDomElement): void {
        this.entry.target = target;
      }
      disconnect(): void {
        this.entry.disconnected = true;
      }
    }

    const dataset: Record<string, string> = {};
    const mockDocument = {
      readyState: 'complete',
      documentElement: { lang: 'en', dataset },
      body: bodyEl,
      createElement: (tag: string) => new FakeDomElement(tag),
      getElementById(id: string) {
        if (id === 'vivari-mobile-panel-switcher') return navEl;
        if (id === 'root') return rootEl;
        return null;
      },
      querySelector: (sel: string) => bodyEl.querySelector(sel),
      querySelectorAll: (sel: string) => bodyEl.querySelectorAll(sel),
      addEventListener() {},
    };
    const mockWindow = {
      innerWidth: 320,
      innerHeight: 710,
      matchMedia: (query: string) => ({
        matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
      }),
      addEventListener() {},
      dispatchEvent: () => true,
      requestAnimationFrame(fn: () => void) {
        fn();
        return 1;
      },
      setTimeout(fn: () => void) {
        fn();
        return 1;
      },
    };
    class MockEvent {
      readonly type: string;
      constructor(type: string) {
        this.type = type;
      }
    }

    const runner = new Function('window', 'document', 'MutationObserver', 'Event', scriptSource);
    runner(mockWindow, mockDocument, MockMutationObserver, MockEvent);

    const bodyObserver = observers.find((o) => o.target === bodyEl);
    assert.ok(bodyObserver, 'expected MutationObserver watching document.body for DialogPortal mounts');

    // 1. Mount an unrelated dialog (ImportRemoteDialog without .flex-wrap) — must remain untouched
    const importPortal = new FakeDomElement('div', { 'data-base-ui-portal': '' });
    const importDialog = new FakeDomElement('div', { 'data-slot': 'dialog-content' });
    const importTabs = new FakeDomElement('div', { 'data-slot': 'tabs', 'data-orientation': 'horizontal' });
    importTabs.appendChild(new FakeDomElement('div', { 'data-slot': 'tabs-list', class: 'inline-flex' }));
    importDialog.appendChild(new FakeDomElement('div', { 'data-slot': 'dialog-header' }));
    importDialog.appendChild(importTabs);
    importDialog.appendChild(new FakeDomElement('div', { 'data-slot': 'dialog-footer' }));
    importPortal.appendChild(importDialog);
    bodyEl.appendChild(importPortal);
    bodyObserver.cb([{ addedNodes: [importPortal], removedNodes: [] }]);
    assert.equal(importDialog.getAttribute('data-vivari-template-dialog'), null);
    assert.equal(
      importDialog.children.some((c) => c.getAttribute('data-vivari-template-dialog-body') === 'true'),
      false,
      'unrelated dialogs without .flex-wrap tabs must not be wrapped',
    );

    // 2. Mount NewTemplateDialog portal directly under document.body (outside #root)
    const templatePortal = new FakeDomElement('div', { 'data-base-ui-portal': '' });
    const dialog = new FakeDomElement('div', { 'data-slot': 'dialog-content' });
    const header = new FakeDomElement('div', { 'data-slot': 'dialog-header' }, 'Start from a template');
    const tabs = new FakeDomElement('div', { 'data-slot': 'tabs', 'data-orientation': 'horizontal' });
    tabs.appendChild(new FakeDomElement('div', { 'data-slot': 'tabs-list', class: 'flex-wrap' }));
    const cardsGrid = new FakeDomElement('div', { class: 'grid max-h-64 grid-cols-2 gap-1.5 overflow-auto' });
    const reactTsBtn = new FakeDomElement('button', { type: 'button' }, 'React TypeScript');
    const reactJsBtn = new FakeDomElement('button', { type: 'button' }, 'React JavaScript');
    cardsGrid.appendChild(reactTsBtn);
    cardsGrid.appendChild(reactJsBtn);
    const footer = new FakeDomElement('div', { 'data-slot': 'dialog-footer' });
    const cancelBtn = new FakeDomElement('button', { type: 'button' }, 'Cancel');
    const createBtn = new FakeDomElement('button', { type: 'button' }, 'Create');
    footer.appendChild(cancelBtn);
    footer.appendChild(createBtn);
    const closeBtn = new FakeDomElement('button', { 'data-slot': 'dialog-close' }, 'Close');

    dialog.appendChild(header);
    dialog.appendChild(tabs);
    dialog.appendChild(cardsGrid);
    dialog.appendChild(footer);
    dialog.appendChild(closeBtn);
    templatePortal.appendChild(dialog);
    bodyEl.appendChild(templatePortal);
    bodyObserver.cb([{ addedNodes: [templatePortal], removedNodes: [] }]);

    // Verify true flex-column DOM structure: [header, scrollable-body, footer, close]
    assert.equal(dialog.getAttribute('data-vivari-template-dialog'), 'true');
    assert.equal(dialog.children.length, 4);
    assert.equal(dialog.children[0], header);
    const scrollBody = dialog.children[1];
    assert.ok(scrollBody, 'expected scrollable body wrapper');
    assert.equal(scrollBody.getAttribute('data-vivari-template-dialog-body'), 'true');
    assert.equal(dialog.children[2], footer);
    assert.equal(dialog.children[3], closeBtn);
    assert.deepEqual(scrollBody.children, [tabs, cardsGrid]);

    // Assign realistic 320x710 bounded flex-column geometry:
    // viewport = 320x710, dialog = 304x694 (top=8, bottom=702)
    // header = 80px (y=8..88), footer = 60px (y=642..702, buttons min-height 40px)
    // scrollable body = 554px (y=88..642)
    const viewportWidth = 320;
    const viewportHeight = 710;
    const dialogWidth = viewportWidth - 16; // 304px
    const dialogTop = 8;
    const dialogHeight = viewportHeight - 16; // 694px
    const headerHeight = 80;
    const footerHeight = 60;
    const bodyTop = dialogTop + headerHeight; // 88
    const bodyClientHeight = dialogHeight - headerHeight - footerHeight; // 554
    const bodyBottom = bodyTop + bodyClientHeight; // 642
    const footerTop = bodyBottom; // 642 (flex-column sibling directly beneath body!)
    scrollBody.clientHeight = bodyClientHeight;
    scrollBody.scrollHeight = 680;
    scrollBody.scrollTop = 0;

    const portalObserver = observers.find((o) => o.target === templatePortal);
    assert.ok(portalObserver, 'expected scoped MutationObserver attached to template DialogPortal');

    // 3. User clicks "React TypeScript" -> React mounts formSection via dialog.insertBefore(formSection, footer)
    const formSection = new FakeDomElement('div', { class: 'flex flex-col gap-3 border-t pt-3' });
    formSection.offsetTop = 320;
    formSection.offsetHeight = 320;
    const formTitle = new FakeDomElement('span', { class: 'font-medium' }, 'React');
    const nameLabel = new FakeDomElement('label', { class: 'flex flex-col gap-1.5' });
    nameLabel.offsetTop = 360;
    nameLabel.offsetHeight = 64;
    const nameInput = new FakeDomElement('input', { type: 'text' });
    nameInput.value = 'react-ts-app';
    nameLabel.appendChild(new FakeDomElement('span', {}, 'Project name'));
    nameLabel.appendChild(nameInput);

    const dirLabel = new FakeDomElement('label', { class: 'flex flex-col gap-1.5' });
    dirLabel.offsetTop = 436;
    dirLabel.offsetHeight = 96;
    const dirHeading = new FakeDomElement('span', {}, 'Directory');
    const dirInput = new FakeDomElement('input', { type: 'text' });
    dirInput.value = '/workspace/projects/react-ts-app';
    dirLabel.appendChild(dirHeading);
    dirLabel.appendChild(dirInput);

    formSection.appendChild(formTitle);
    formSection.appendChild(nameLabel);
    formSection.appendChild(dirLabel);

    dialog.insertBefore(formSection, footer);
    assert.equal(formSection.parentNode, scrollBody, 'React insertBefore(form, footer) must route directly into scrollable body');
    assert.equal(dialog.children[2], footer, 'footer must remain a dedicated non-overlapping direct sibling of body');

    reactTsBtn.dispatchClick(reactTsBtn);
    portalObserver.cb();
    assert.ok(scrollRecords.length >= 1, 'selecting a template card must auto-scroll the form into view');
    assert.equal(scrollRecords[0]?.node, formSection);
    assert.deepEqual(scrollRecords[0]?.opts, { block: 'nearest', inline: 'nearest', behavior: 'smooth' });

    // 4. Live validation detects duplicate react-ts-app -> marks aria-invalid="true" and renders .text-destructive error
    scrollRecords.length = 0;
    scrollBody.scrollTop = 0; // simulate user at top of body before error renders
    dirInput.setAttribute('aria-invalid', 'true');
    const errorSpan = new FakeDomElement(
      'span',
      { class: 'text-xs text-destructive' },
      'A project already exists at /workspace/projects/react-ts-app',
    );
    errorSpan.offsetTop = 510;
    errorSpan.offsetHeight = 22;
    dirLabel.appendChild(errorSpan);
    portalObserver.cb();

    assert.equal(scrollRecords.length, 1, 'rendering duplicate-name error must scroll its field container into view once');
    assert.equal(scrollRecords[0]?.node, dirLabel, 'must scroll the Directory label container so both field and error are visible');
    assert.deepEqual(scrollRecords[0]?.opts, { block: 'nearest', inline: 'nearest', behavior: 'smooth' });

    // Verify zero-overlap 320x710 geometry & hit-target reachability after scroll
    const dirLabelViewportTop = bodyTop + dirLabel.offsetTop - scrollBody.scrollTop;
    const dirLabelViewportBottom = dirLabelViewportTop + dirLabel.offsetHeight;
    const dirLabelCenterY = dirLabelViewportTop + 8; // center of 16px Directory label text
    const errorViewportTop = bodyTop + errorSpan.offsetTop - scrollBody.scrollTop;
    const errorViewportBottom = errorViewportTop + errorSpan.offsetHeight;

    assert.ok(bodyBottom <= footerTop, 'scrollable body bottom must never overlap footer top');
    assert.ok(dirLabelViewportTop >= bodyTop, 'Directory label must stay below dialog header');
    assert.ok(dirLabelViewportBottom <= bodyBottom, 'Directory field + error must stay completely inside scrollable body');
    assert.ok(dirLabelCenterY < footerTop, 'Directory label hit-target center must never hit the footer');
    assert.ok(errorViewportBottom <= bodyBottom && errorViewportBottom <= footerTop, 'duplicate-name error must never be occluded by footer');
    assert.ok(dialogWidth <= viewportWidth, 'dialog width must fit cleanly inside 320px viewport with zero horizontal overflow');
    assert.ok(footerHeight >= 40, 'footer row must accommodate >=40px touch action buttons');

    // 5. Unrelated DOM mutations while the same error stays active must NOT re-hijack user scroll
    scrollRecords.length = 0;
    portalObserver.cb();
    assert.equal(scrollRecords.length, 0, 'identical error state must not spam redundant scrollIntoView calls');

    // 6. Clearing error and triggering a new error with reduced-motion enabled scrolls cleanly with behavior:'auto'
    reducedMotion = true;
    dirInput.removeAttribute('aria-invalid');
    dirLabel.removeChild(errorSpan);
    portalObserver.cb();

    dirInput.setAttribute('aria-invalid', 'true');
    const secondError = new FakeDomElement('span', { class: 'text-xs text-destructive' }, 'Directory is not empty');
    secondError.offsetTop = 510;
    secondError.offsetHeight = 20;
    dirLabel.appendChild(secondError);
    portalObserver.cb();
    assert.equal(scrollRecords.length, 1);
    assert.deepEqual(scrollRecords[0]?.opts, { block: 'nearest', inline: 'nearest', behavior: 'auto' });

    // 7. React reconciliation safety: reopening dialog runs useEffect(setSelected(null)) -> dialog.removeChild(formSection)
    assert.doesNotThrow(() => {
      const removed = dialog.removeChild(formSection);
      assert.equal(removed, formSection);
    }, 'React removeChild on a wrapped template form section must succeed without NotFoundError');
    assert.equal(scrollBody.children.includes(formSection), false);

    // 8. Removing portal from document.body cleanly disconnects the scoped portal observer
    bodyEl.removeChild(templatePortal);
    bodyObserver.cb([{ addedNodes: [], removedNodes: [templatePortal] }]);
    assert.equal(portalObserver.disconnected, true, 'portal MutationObserver must disconnect when portal unmounts');
  });

  it('unifies mobile single-panel controls at <=768px (hides redundant topbar pane toggles) and restores full desktop controls at >=769px', async () => {
    const env = studioAssetsEnv();
    const res = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=zh-CN`), env);
    assert.equal(res.status, 200);
    const html = await res.text();
    const styleMatch = /<style id="vivari-site-shell-enhancements">([\s\S]*?)<\/style>/i.exec(html);
    assert.ok(styleMatch, 'expected #vivari-site-shell-enhancements stylesheet');
    const css = styleMatch[1] ?? '';

    const mobileMediaStart = css.indexOf('@media (max-width: 768px){');
    const narrowMediaStart = css.indexOf('@media (max-width: 380px){');
    assert.ok(mobileMediaStart >= 0 && narrowMediaStart > mobileMediaStart);
    const mobileCss = css.slice(mobileMediaStart, narrowMediaStart);
    const beforeMobileCss = css.slice(0, mobileMediaStart);

    // Must hide redundant desktop split-pane toggles & divider strictly inside @media (max-width: 768px) when workspace is open
    assert.ok(
      mobileCss.includes('html[data-vivari-workspace-open="true"] #root > div > div.h-10.border-b button[aria-label="Toggle Sidebar"]'),
      'mobile single-panel CSS must hide Toggle Sidebar when workspace is open',
    );
    assert.ok(
      mobileCss.includes('html[data-vivari-workspace-open="true"] #root > div > div.h-10.border-b button[aria-label="Toggle Panel"]'),
      'mobile single-panel CSS must hide Toggle Panel when workspace is open',
    );
    assert.ok(
      mobileCss.includes('html[data-vivari-workspace-open="true"] #root > div > div.h-10.border-b button[aria-label="Toggle Preview"]'),
      'mobile single-panel CSS must hide Toggle Preview when workspace is open',
    );
    assert.ok(
      mobileCss.includes('html[data-vivari-workspace-open="true"] #root > div > div.h-10.border-b div[aria-hidden="true"].w-px{display:none!important}'),
      'mobile single-panel CSS must hide the orphaned vertical divider next to hidden pane toggles',
    );
    // Desktop (>=769px) must NEVER hide these toggles
    assert.equal(
      beforeMobileCss.includes('Toggle Sidebar') || beforeMobileCss.includes('Toggle Panel') || beforeMobileCss.includes('Toggle Preview'),
      false,
      'desktop viewport (>=769px) must keep topbar pane toggle controls visible',
    );

    // Runtime verification across mobile (375px / 768px) <-> desktop (769px / 1280px)
    const scriptRes = handleVivariSiteRequest(new Request(`${ORIGIN}/studio-mobile-shell.js`), {});
    const scriptSource = await scriptRes.text();

    const makeStatefulBtn = (label: string, panelId: string, mounted: Set<string>, clickLog: string[]) => {
      const attrs = new Map<string, string>([['aria-label', label]]);
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      return {
        getAttribute(name: string) {
          if (name === 'aria-pressed') return mounted.has(panelId) ? 'true' : 'false';
          return attrs.get(name) ?? null;
        },
        setAttribute(name: string, val: string) {
          attrs.set(name, val);
        },
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        click() {
          clickLog.push(label);
          if (mounted.has(panelId)) mounted.delete(panelId);
          else mounted.add(panelId);
          for (const fn of listeners.get('click') ?? []) fn({});
        },
      };
    };

    const mountedPanels = new Set<string>(['center', 'editor']);
    const toggleClickLog: string[] = [];
    const toggleButtons: Record<string, ReturnType<typeof makeStatefulBtn>> = {
      'Toggle Sidebar': makeStatefulBtn('Toggle Sidebar', 'explorer', mountedPanels, toggleClickLog),
      'Toggle Panel': makeStatefulBtn('Toggle Panel', 'terminal', mountedPanels, toggleClickLog),
      'Toggle Preview': makeStatefulBtn('Toggle Preview', 'preview', mountedPanels, toggleClickLog),
    };

    const makeTab = (panel: string) => {
      const attrs = new Map<string, string>([['data-vivari-panel-tab', panel]]);
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      return {
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: (name: string, val: string) => {
          attrs.set(name, val);
        },
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        click() {
          for (const fn of listeners.get('click') ?? []) fn({});
        },
        focus() {},
      };
    };
    const tabs = ['files', 'editor', 'preview', 'console'].map(makeTab);
    const dataset: Record<string, string> = {};
    const observerRef: { cb: (() => void) | null } = { cb: null };
    const windowListeners = new Map<string, Array<() => void>>();

    const mockWindow = {
      innerWidth: 375,
      addEventListener(type: string, fn: () => void) {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
      dispatchEvent: () => true,
      requestAnimationFrame(fn: () => void) {
        fn();
        return 1;
      },
      setTimeout(fn: () => void) {
        fn();
        return 1;
      },
    };
    const mockDocument = {
      readyState: 'complete',
      documentElement: { lang: 'zh-CN', dataset },
      getElementById(id: string) {
        if (id === 'vivari-mobile-panel-switcher') {
          return { querySelectorAll: () => tabs, addEventListener() {} };
        }
        if (id === 'root') return {};
        return mountedPanels.has(id) ? { id } : null;
      },
      querySelector(sel: string) {
        for (const [label, btn] of Object.entries(toggleButtons)) {
          if (sel.includes(label)) return btn;
        }
        return null;
      },
      querySelectorAll: () => [],
      addEventListener() {},
    };
    class MockMutationObserver {
      constructor(cb: () => void) {
        observerRef.cb = cb;
      }
      observe() {}
    }
    class MockEvent {
      readonly type: string;
      constructor(type: string) {
        this.type = type;
      }
    }

    const runner = new Function('window', 'document', 'MutationObserver', 'Event', scriptSource);
    runner(mockWindow, mockDocument, MockMutationObserver, MockEvent);

    // 1. Mobile single-panel mode active at 375px; bottom tabs mount & switch panels cleanly via hidden toggle buttons
    assert.equal(dataset['vivariWorkspaceOpen'], 'true');
    assert.equal(dataset['vivariSinglePanelMode'], 'true');
    assert.equal(dataset['vivariMobilePanel'], 'editor');

    tabs[2]?.click(); // preview
    assert.equal(dataset['vivariMobilePanel'], 'preview');
    assert.equal(mountedPanels.has('preview'), true);
    assert.deepEqual(toggleClickLog, ['Toggle Preview']);

    // 2. If keyboard shortcut / external action collapses active mobile panel, shell falls back cleanly to editor (no blank screen)
    mountedPanels.delete('preview');
    observerRef.cb?.();
    assert.equal(dataset['vivariMobilePanel'], 'editor');

    // 3. If an external script clicks a topbar toggle to open Files on mobile, bottom tab stays synchronized
    toggleButtons['Toggle Sidebar']?.click();
    assert.equal(mountedPanels.has('explorer'), true);
    assert.equal(dataset['vivariMobilePanel'], 'files');
    assert.equal(tabs[0]?.getAttribute('aria-selected'), 'true');

    // 4. Resizing to desktop (>= 769px) exits single-panel mode and leaves native desktop toggles alone
    mockWindow.innerWidth = 769;
    for (const fn of windowListeners.get('resize') ?? []) fn();
    assert.equal(dataset['vivariSinglePanelMode'], 'false');

    // Collapse explorer on desktop (native desktop behavior; must not force mobile tab changes)
    toggleButtons['Toggle Sidebar']?.click();
    assert.equal(mountedPanels.has('explorer'), false);
    assert.equal(dataset['vivariMobilePanel'], 'files');

    // 5. Resizing back to mobile (<= 768px) automatically re-mounts the active mobile tab's panel
    mockWindow.innerWidth = 768;
    for (const fn of windowListeners.get('resize') ?? []) fn();
    assert.equal(dataset['vivariSinglePanelMode'], 'true');
    assert.equal(mountedPanels.has('explorer'), true, 'returning to mobile must ensure active mobile tab panel is mounted');
  });

  it('mounts Preview run guidance and distinguishes active Debug services without auto-running or breaking React reconciliation', async () => {
    const env = studioAssetsEnv();
    const res = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=zh-CN`), env);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('#root #preview,#root #preview-body{position:relative}'));
    assert.ok(html.includes('.vivari-empty-run-banner{'));
    assert.ok(html.includes('.vivari-empty-run-banner--preview{position:absolute;bottom:16px;'));
    assert.ok(html.includes('.vivari-empty-run-banner--debug{'));
    assert.ok(html.includes('.vivari-empty-run-btn{'));

    const scriptRes = handleVivariSiteRequest(new Request(`${ORIGIN}/studio-mobile-shell.js`), {});
    const scriptSource = await scriptRes.text();

    class FakeEl {
      readonly tagName: string;
      readonly attrs = new Map<string, string>();
      readonly children: FakeEl[] = [];
      readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
      parentNode: FakeEl | null = null;
      textContent = '';
      disabled = false;

      constructor(tagName: string, attrs?: Record<string, string>, text = '') {
        this.tagName = tagName.toUpperCase();
        this.textContent = text;
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            this.attrs.set(k, v);
          }
        }
      }

      get parentElement(): FakeEl | null {
        return this.parentNode;
      }

      get id(): string {
        return this.attrs.get('id') ?? '';
      }

      get className(): string {
        return this.attrs.get('class') ?? '';
      }

      get src(): string {
        return this.attrs.get('src') ?? '';
      }

      set src(val: string) {
        this.attrs.set('src', val);
      }

      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }

      setAttribute(name: string, val: string): void {
        this.attrs.set(name, val);
      }

      removeAttribute(name: string): void {
        this.attrs.delete(name);
      }

      appendChild(child: FakeEl): FakeEl {
        if (child.parentNode) {
          const idx = child.parentNode.children.indexOf(child);
          if (idx >= 0) child.parentNode.children.splice(idx, 1);
        }
        child.parentNode = this;
        this.children.push(child);
        return child;
      }

      removeChild(child: FakeEl): FakeEl {
        const idx = this.children.indexOf(child);
        if (idx < 0) {
          throw new Error('NotFoundError: child is not mounted under this parent');
        }
        this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      }

      addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }

      click(): void {
        if (this.disabled) return;
        for (const fn of this.listeners.get('click') ?? []) {
          fn({ currentTarget: this, target: this, stopPropagation() {} });
        }
      }

      matches(selector: string): boolean {
        return selector
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .some((part) => this.matchesSingle(part));
      }

      private matchesSingle(sel: string): boolean {
        if (sel === '#root > div > div.h-10.border-b') {
          const cls = this.className.split(/\s+/);
          return this.tagName === 'DIV' && cls.includes('h-10') && cls.includes('border-b');
        }
        if (sel === '#root > div > div.h-10.border-b > div.truncate' || sel === '#root > div > div.h-10.border-b > div.flex-1') {
          const cls = this.className.split(/\s+/);
          return this.tagName === 'DIV' && (cls.includes('truncate') || cls.includes('flex-1')) && this.parentNode?.matchesSingle('#root > div > div.h-10.border-b') === true;
        }
        if (sel === '#root > div > div.h-6') {
          return this.tagName === 'DIV' && this.className.split(/\s+/).includes('h-6');
        }
        if (sel === '#root > div > div.absolute.inset-0.z-40') {
          const cls = this.className.split(/\s+/);
          return this.tagName === 'DIV' && cls.includes('z-40');
        }
        if (sel === 'button') return this.tagName === 'BUTTON';
        if (sel === 'iframe') return this.tagName === 'IFRAME';
        if (sel === 'table') return this.tagName === 'TABLE';
        if (sel === 'tr') return this.tagName === 'TR';
        if (sel === '.animate-spin') return this.className.split(/\s+/).includes('animate-spin');
        if (sel === '[data-vivari-panel-tab]') return this.getAttribute('data-vivari-panel-tab') !== null;
        if (sel === '[data-slot="command-item"]') return this.getAttribute('data-slot') === 'command-item';
        if (sel === '[cmdk-item]') return this.getAttribute('cmdk-item') !== null;
        if (sel === 'button[role="switch"][aria-label="Debug mode"]') {
          return (
            this.tagName === 'BUTTON' &&
            this.getAttribute('role') === 'switch' &&
            this.getAttribute('aria-label') === 'Debug mode'
          );
        }
        if (sel === 'button[aria-label="Open in new tab"]') {
          return this.tagName === 'BUTTON' && this.getAttribute('aria-label') === 'Open in new tab';
        }
        const attrMatch = /^\[([a-z0-9-]+)="([^"]+)"\]$/i.exec(sel);
        if (attrMatch) {
          return this.getAttribute(attrMatch[1] ?? '') === (attrMatch[2] ?? '');
        }
        const btnAriaMatch = /^button\[aria-label="([^"]+)"\]$/i.exec(sel);
        if (btnAriaMatch) {
          return this.tagName === 'BUTTON' && this.getAttribute('aria-label') === (btnAriaMatch[1] ?? '');
        }
        return false;
      }

      querySelectorAll(selector: string): FakeEl[] {
        const out: FakeEl[] = [];
        const walk = (node: FakeEl) => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      }

      querySelector(selector: string): FakeEl | null {
        return this.querySelectorAll(selector)[0] ?? null;
      }

      findById(id: string): FakeEl | null {
        if (this.id === id) return this;
        for (const child of this.children) {
          const found = child.findById(id);
          if (found) return found;
        }
        return null;
      }
    }

    // Build realistic Vivari Studio DOM tree
    const body = new FakeEl('body');
    const root = new FakeEl('div', { id: 'root' });
    const appShell = new FakeEl('div', { class: 'flex h-full flex-col' });
    const titleBar = new FakeEl('div', { class: 'flex h-10 border-b' });
    const titleEl = new FakeEl('div', { class: 'flex-1 truncate' }, 'demo-react-app');
    const topbarRunBtn = new FakeEl('button', { 'aria-label': 'Run', type: 'button' }, 'Run');
    let nativeRunClicks = 0;
    topbarRunBtn.addEventListener('click', () => {
      nativeRunClicks += 1;
    });
    titleBar.appendChild(titleEl);
    titleBar.appendChild(topbarRunBtn);

    const center = new FakeEl('div', { id: 'center' });
    const editor = new FakeEl('div', { id: 'editor' });
    center.appendChild(editor);

    const preview = new FakeEl('div', { id: 'preview' });
    const previewBody = new FakeEl('div', { id: 'preview-body', class: 'relative overflow-hidden' });
    const noPreviewOverlay = new FakeEl('div', { class: 'absolute inset-0 flex flex-col' });
    noPreviewOverlay.appendChild(new FakeEl('span', {}, 'No preview open.'));
    noPreviewOverlay.appendChild(new FakeEl('button', { type: 'button' }, 'New browser tab'));
    previewBody.appendChild(noPreviewOverlay);
    preview.appendChild(previewBody);

    const explorer = new FakeEl('div', { id: 'explorer' });
    const debugRoot = new FakeEl('div', { class: 'flex h-full flex-col overflow-hidden' });
    const debugHeader = new FakeEl('div', {}, 'Run and Debug');
    const debugToggleRow = new FakeEl('div', {});
    const debugSwitch = new FakeEl('button', {
      role: 'switch',
      'aria-label': 'Debug mode',
      'aria-checked': 'false',
    });
    let debugSwitchClicks = 0;
    debugSwitch.addEventListener('click', () => {
      debugSwitchClicks += 1;
      const next = debugSwitch.getAttribute('aria-checked') === 'true' ? 'false' : 'true';
      debugSwitch.setAttribute('aria-checked', next);
    });
    debugToggleRow.appendChild(debugSwitch);
    const debugOffHint = new FakeEl('div', {}, 'Turn on debug mode, then Run a project.');
    debugRoot.appendChild(debugHeader);
    debugRoot.appendChild(debugToggleRow);
    debugRoot.appendChild(debugOffHint);
    explorer.appendChild(debugRoot);

    const statusBar = new FakeEl('div', { class: 'flex h-6' });
    const terminalPanel = new FakeEl('div', { id: 'terminal' });
    appShell.appendChild(titleBar);
    appShell.appendChild(explorer);
    appShell.appendChild(center);
    appShell.appendChild(preview);
    appShell.appendChild(terminalPanel);
    appShell.appendChild(statusBar);
    root.appendChild(appShell);
    body.appendChild(root);

    const nav = new FakeEl('nav', { id: 'vivari-mobile-panel-switcher' });
    for (const p of ['files', 'editor', 'preview', 'console']) {
      nav.appendChild(new FakeEl('button', { 'data-vivari-panel-tab': p, role: 'tab' }, p));
    }
    body.appendChild(nav);

    const dataset: Record<string, string> = {};
    const docEl = { lang: 'zh-CN', dataset };
    const rootObserverRef: { cb: (() => void) | null } = { cb: null };
    let commandPaletteShortcutCount = 0;
    let commandPaletteRunClicks = 0;
    let palettePortal: FakeEl | null = null;

    class MockMutationObserver {
      private readonly cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe(target: FakeEl): void {
        if (target === root) rootObserverRef.cb = this.cb;
      }
      disconnect(): void {}
    }
    class MockEvent {
      readonly type: string;
      key: string | undefined;
      code: string | undefined;
      ctrlKey: boolean | undefined;
      shiftKey: boolean | undefined;
      constructor(type: string) {
        this.type = type;
      }
    }
    class MockKeyboardEvent extends MockEvent {
      constructor(type: string, init?: { key?: string; code?: string; ctrlKey?: boolean; shiftKey?: boolean }) {
        super(type);
        this.key = init?.key;
        this.code = init?.code;
        this.ctrlKey = init?.ctrlKey;
        this.shiftKey = init?.shiftKey;
      }
    }

    const mockWindow = {
      innerWidth: 390,
      KeyboardEvent: MockKeyboardEvent,
      addEventListener() {},
      dispatchEvent(ev: MockEvent) {
        if (ev.type === 'keydown' && ev.ctrlKey && ev.shiftKey && String(ev.key || '').toLowerCase() === 'p') {
          commandPaletteShortcutCount += 1;
          if (!palettePortal) {
            palettePortal = new FakeEl('div', { 'data-base-ui-portal': '' });
            const runCmdItem = new FakeEl(
              'div',
              { 'data-slot': 'command-item', 'cmdk-item': '', 'data-value': 'run project' },
              'Run Project',
            );
            runCmdItem.addEventListener('click', () => {
              commandPaletteRunClicks += 1;
              if (palettePortal?.parentNode) {
                palettePortal.parentNode.removeChild(palettePortal);
              }
              palettePortal = null;
            });
            palettePortal.appendChild(runCmdItem);
            body.appendChild(palettePortal);
          }
        }
        return true;
      },
      requestAnimationFrame(fn: () => void) {
        fn();
        return 1;
      },
      setTimeout(fn: () => void) {
        fn();
        return 1;
      },
    };
    const mockDocument = {
      readyState: 'complete',
      documentElement: docEl,
      body,
      createElement: (tag: string) => new FakeEl(tag),
      getElementById: (id: string) => body.findById(id),
      querySelector: (sel: string) => body.querySelector(sel),
      querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      addEventListener() {},
    };

    const runner = new Function('window', 'document', 'MutationObserver', 'Event', scriptSource);
    runner(mockWindow, mockDocument, MockMutationObserver, MockEvent);

    // 1. ZERO auto-run on initial mount!
    assert.equal(nativeRunClicks, 0, 'must NEVER auto-run project on load');
    assert.equal(commandPaletteShortcutCount, 0, 'must NEVER auto-trigger Command Palette on load');
    assert.equal(debugSwitchClicks, 0, 'must NEVER auto-toggle debug mode on load');
    const initialDebugBanner = debugRoot.querySelector('[data-vivari-empty-run-banner="debug"]');
    assert.ok(initialDebugBanner);
    assert.ok(
      (initialDebugBanner.children[0]?.textContent ?? '').includes('未检测到运行中的项目服务'),
      'without an active port or preview, state the observed absence of a service instead of claiming the project has never run',
    );

    // 2. Preview empty-state CTA mounted in zh-CN & idempotent across mutations
    const previewBanner = previewBody.querySelector('[data-vivari-empty-run-banner="preview"]');
    assert.ok(previewBanner, 'expected preview empty-state Run banner when workspace is open and idle');
    assert.equal(previewBanner.getAttribute('role'), 'region');
    const previewRunBtn = previewBanner.querySelector('button');
    assert.ok(previewRunBtn);
    assert.equal(previewRunBtn.textContent, '运行项目');
    assert.ok((previewBanner.children[0]?.textContent ?? '').includes('项目尚未运行'));

    rootObserverRef.cb?.();
    assert.equal(
      previewBody.querySelectorAll('[data-vivari-empty-run-banner="preview"]').length,
      1,
      'preview banner must stay idempotent without duplicating',
    );

    // 3. Explicit click delegates directly to native topbar Run button
    previewRunBtn.click();
    assert.equal(nativeRunClicks, 1, 'clicking preview Run CTA must delegate to native topbar Run button');

    // 4. Disabled topbar Run button hides empty-state CTA cleanly
    topbarRunBtn.disabled = true;
    rootObserverRef.cb?.();
    assert.equal(previewBody.querySelector('[data-vivari-empty-run-banner="preview"]'), null);
    topbarRunBtn.disabled = false;
    rootObserverRef.cb?.();
    assert.ok(previewBody.querySelector('[data-vivari-empty-run-banner="preview"]'));

    // 5. React reconciliation safety: RunProgress starts -> banner removes -> live iframe mounts -> returns to idle
    assert.doesNotThrow(() => {
      previewBody.removeChild(noPreviewOverlay);
    }, 'React removing No preview open overlay must never throw NotFoundError');
    const runProgress = new FakeEl('div', { class: 'absolute inset-0' }, 'Installing dependencies…');
    runProgress.appendChild(new FakeEl('span', { class: 'animate-spin' }));
    previewBody.appendChild(runProgress);
    rootObserverRef.cb?.();
    assert.equal(
      previewBody.querySelector('[data-vivari-empty-run-banner="preview"]'),
      null,
      'preview Run CTA must disappear while dev server is starting',
    );

    assert.doesNotThrow(() => {
      previewBody.removeChild(runProgress);
    });
    const liveFrame = new FakeEl('iframe', { src: '/preview/5173/' });
    previewBody.appendChild(liveFrame);
    rootObserverRef.cb?.();
    assert.equal(
      previewBody.querySelector('[data-vivari-empty-run-banner="preview"]'),
      null,
      'preview Run CTA must stay absent while a live preview iframe is active',
    );

    // Closing preview tab or opening an empty about:blank browser tab keeps idle Run CTA available (and switches locale to en cleanly)
    docEl.lang = 'en';
    assert.doesNotThrow(() => {
      previewBody.removeChild(liveFrame);
    });
    const blankFrame = new FakeEl('iframe', { src: 'about:blank' });
    const emptyTabOverlay = new FakeEl(
      'div',
      { class: 'absolute inset-0' },
      'Empty tab — type a local address like localhost:3000 and press Enter.',
    );
    previewBody.appendChild(blankFrame);
    previewBody.appendChild(emptyTabOverlay);
    rootObserverRef.cb?.();
    const enPreviewBanner = previewBody.querySelector('[data-vivari-empty-run-banner="preview"]');
    assert.ok(enPreviewBanner, 'preview Run CTA must appear on an Empty tab without a running server');
    assert.equal(enPreviewBanner.querySelector('button')?.textContent, 'Run project');
    previewBody.removeChild(blankFrame);
    previewBody.removeChild(emptyTabOverlay);
    previewBody.appendChild(noPreviewOverlay);
    rootObserverRef.cb?.();

    // 6. Upstream Vivari Studio path (no native topbar Run button): delegates via Command Palette "Run Project"
    titleBar.removeChild(topbarRunBtn);
    rootObserverRef.cb?.();
    const palettePreviewBtn = previewBody.querySelector('[data-vivari-empty-run-banner="preview"]')?.querySelector('button');
    assert.ok(palettePreviewBtn, 'preview Run CTA must still mount when upstream TitleBar omits Run button');
    assert.equal(commandPaletteRunClicks, 0);
    palettePreviewBtn.click();
    assert.equal(commandPaletteShortcutCount, 1, 'explicit click must open Command Palette via Ctrl+Shift+P');
    assert.equal(commandPaletteRunClicks, 1, 'explicit click must invoke Vivari Command Palette "Run Project"');

    // 7. Debug pane uses actual port state: enabling debug must not re-run an already-running project.
    docEl.lang = 'zh-CN';
    const portTable = new FakeEl('table');
    const portBody = new FakeEl('tbody');
    const portRow = new FakeEl('tr', {}, '3000 42 localhost:3000');
    portBody.appendChild(portRow);
    portTable.appendChild(portBody);
    terminalPanel.appendChild(portTable);
    rootObserverRef.cb?.();
    assert.equal(
      previewBody.querySelector('[data-vivari-empty-run-banner="preview"]'),
      null,
      'closing a preview does not stop a service that still appears in Ports',
    );
    palettePreviewBtn.click();
    assert.equal(commandPaletteRunClicks, 1, 'an obsolete preview button cannot start a second server');

    const debugBanner = debugRoot.querySelector('[data-vivari-empty-run-banner="debug"]');
    assert.ok(debugBanner, 'expected a debug status banner while the project service is running');
    assert.ok((debugBanner.children[0]?.textContent ?? '').includes('项目 demo-react-app'));
    assert.ok((debugBanner.children[0]?.textContent ?? '').includes('localhost:3000'));
    assert.ok((debugBanner.children[0]?.textContent ?? '').includes('后续启动'));
    assert.ok((debugBanner.children[0]?.textContent ?? '').includes('中断服务和预览'));
    assert.equal(debugBanner.querySelector('button')?.textContent, '开启调试');

    docEl.lang = 'en';
    rootObserverRef.cb?.();
    const englishDebugBanner = debugRoot.querySelector('[data-vivari-empty-run-banner="debug"]');
    assert.ok(englishDebugBanner);
    assert.ok((englishDebugBanner.children[0]?.textContent ?? '').includes('Project demo-react-app'));
    assert.ok((englishDebugBanner.children[0]?.textContent ?? '').includes('localhost:3000'));
    assert.ok((englishDebugBanner.children[0]?.textContent ?? '').includes('future launches'));
    assert.ok((englishDebugBanner.children[0]?.textContent ?? '').includes('interrupts the service and preview'));

    const debugBtn = englishDebugBanner.querySelector('button');
    assert.ok(debugBtn);
    assert.equal(debugBtn.textContent, 'Enable debug', 'active service must expose a toggle-only action');

    debugBtn.click();
    assert.equal(debugSwitchClicks, 1, 'clicking Enable debug must turn the Debug mode switch on');
    assert.equal(debugSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(commandPaletteRunClicks, 1, 'enabling debug while a service is active must not trigger Run Project');

    // Simulate React reconciling DebugPanel from off-hint to enabled toolbar ("no target")
    assert.doesNotThrow(() => {
      debugRoot.removeChild(debugOffHint);
    }, 'React removing DebugPanel off-hint must never throw NotFoundError');
    const debugToolbar = new FakeEl('div', {}, 'no target');
    debugRoot.appendChild(debugToolbar);
    rootObserverRef.cb?.();
    const noTargetBanner = debugRoot.querySelector('[data-vivari-empty-run-banner="debug"]');
    assert.ok(noTargetBanner, 'debug status must distinguish a running service from an attached debug target');
    assert.ok((noTargetBanner.children[0]?.textContent ?? '').includes('no debug target'));
    assert.ok((noTargetBanner.children[0]?.textContent ?? '').includes('interrupts the service and preview'));
    assert.equal(noTargetBanner.querySelector('button'), null, 'must not offer Run while the existing service has no debug target');

    terminalPanel.removeChild(portTable);
    rootObserverRef.cb?.();
    assert.equal(noTargetBanner.querySelector('button')?.textContent, 'Run project');
    debugSwitch.setAttribute('aria-checked', 'false');
    rootObserverRef.cb?.();
    const runWithDebug = noTargetBanner.querySelector('button');
    assert.equal(runWithDebug?.textContent, 'Enable debug & Run');
    runWithDebug?.click();
    assert.equal(debugSwitchClicks, 2);
    assert.equal(commandPaletteRunClicks, 2, 'explicitly starting an idle project still works');

    // Once target attaches ("running"), debug CTA cleanly removes itself
    debugToolbar.textContent = 'running';
    rootObserverRef.cb?.();
    assert.equal(
      debugRoot.querySelector('[data-vivari-empty-run-banner="debug"]'),
      null,
      'debug Run CTA must disappear once a debug target is running',
    );

    // 8. Returning to Home overlay removes preview CTA cleanly; no-project title suppresses CTA
    const homeOverlay = new FakeEl('div', { class: 'absolute inset-0 z-40' });
    appShell.appendChild(homeOverlay);
    rootObserverRef.cb?.();
    assert.equal(dataset['vivariWorkspaceOpen'], 'false');
    assert.equal(previewBody.querySelector('[data-vivari-empty-run-banner="preview"]'), null);

    appShell.removeChild(homeOverlay);
    titleEl.textContent = 'a real dev server, in your browser';
    rootObserverRef.cb?.();
    assert.equal(
      previewBody.querySelector('[data-vivari-empty-run-banner="preview"]'),
      null,
      'preview Run CTA must not mount when no project folder is open',
    );
  });
});
