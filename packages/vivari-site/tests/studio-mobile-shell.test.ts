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
    assert.match(
      css,
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\{[^}]*max-height:\s*calc\(100dvh - 1\.5rem\)!important[^}]*overflow-y:\s*auto!important[^}]*overflow-x:\s*hidden!important/i,
      'template picker dialog content must scroll vertically within narrow/zoomed viewports without horizontal overflow',
    );
    const narrowMediaStart = css.indexOf('@media (max-width: 380px){');
    const wideMediaStart = css.indexOf('@media (min-width: 769px){');
    assert.ok(narrowMediaStart >= 0 && wideMediaStart > narrowMediaStart, 'expected @media (max-width: 380px) block');
    const narrowMediaCss = css.slice(narrowMediaStart, wideMediaStart);
    assert.match(
      narrowMediaCss,
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s*>\s*div\.grid\.grid-cols-2\{grid-template-columns:minmax\(0,1fr\)!important\}/i,
      'template card grid must stack cleanly at <=380px so JavaScript/TypeScript labels never truncate to JavaSc…/TypeScr…',
    );
    assert.match(
      narrowMediaCss,
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s*>\s*div\.grid\.grid-cols-2\s*>\s*button\s+\.truncate\{[^}]*overflow:\s*visible!important[^}]*text-overflow:\s*clip!important/i,
      'template card labels must not clip with ellipsis on 320px narrow viewports',
    );

    // Sticky footer scoped strictly to the template picker dialog so Cancel/Create stay visible & clickable on 320x700
    assert.equal(
      /\[data-slot="dialog-footer"\]\{[^}]*position:\s*sticky/i.test(css.replace(/\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s+\[data-slot="dialog-footer"\]\{[^}]*\}/g, '')),
      false,
      'sticky dialog-footer override must not globally apply to unrelated dialogs',
    );
    const stickyFooterRule =
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s+\[data-slot="dialog-footer"\]\{([^}]*)\}/.exec(css);
    assert.ok(stickyFooterRule, 'expected scoped sticky [data-slot="dialog-footer"] rule for template picker dialog');
    const stickyFooterBody = stickyFooterRule[1] ?? '';
    assert.match(stickyFooterBody, /position:\s*sticky!important/i);
    assert.match(stickyFooterBody, /bottom:\s*0!important/i);
    assert.match(stickyFooterBody, /z-index:\s*2/i);
    assert.match(stickyFooterBody, /padding-top:\s*0\.75rem!important/i);
    assert.match(stickyFooterBody, /background:\s*var\(--background,var\(--popover,#09090b\)\)!important/i);
    assert.match(stickyFooterBody, /border-top:\s*1px solid var\(--border,rgba\(148,163,184,0\.2\)\)!important/i);
    assert.match(
      narrowMediaCss,
      /\[data-slot="dialog-content"\]:has\(\[data-slot="tabs-list"\]\.flex-wrap\)\s+\[data-slot="dialog-footer"\]\{[^}]*flex-direction:\s*row!important[^}]*justify-content:\s*flex-end!important/i,
      'narrow 320px template dialog footer should keep Cancel/Create compact in a single row',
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
});
