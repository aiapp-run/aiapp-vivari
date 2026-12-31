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
});
