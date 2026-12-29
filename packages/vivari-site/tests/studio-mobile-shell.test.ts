import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handleVivariSiteFetch, handleVivariSiteRequest, type VivariSiteEnv } from '../src/worker.ts';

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
    assert.ok(enHtml.includes('href="/docs?lang=en"'));
    assert.ok(enHtml.includes('href="/terms?lang=en"'));
    assert.ok(enHtml.includes('href="/privacy?lang=en"'));

    const zhRes = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=zh-CN`), env);
    assert.equal(zhRes.status, 200);
    const zhHtml = await zhRes.text();
    assert.ok(zhHtml.includes('>文件</button>'));
    assert.ok(zhHtml.includes('>编辑器</button>'));
    assert.ok(zhHtml.includes('>预览</button>'));
    assert.ok(zhHtml.includes('>终端</button>'));
    assert.ok(zhHtml.includes('href="/docs?lang=zh-CN"'));
    assert.ok(zhHtml.includes('href="/terms?lang=zh-CN"'));
    assert.ok(zhHtml.includes('href="/privacy?lang=zh-CN"'));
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
  });
});
