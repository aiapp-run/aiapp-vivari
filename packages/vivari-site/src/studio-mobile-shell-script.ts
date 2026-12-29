export const STUDIO_MOBILE_SHELL_SCRIPT_PATH = '/studio-mobile-shell.js';

export const STUDIO_MOBILE_PANELS = Object.freeze(['files', 'editor', 'preview', 'console'] as const);
export type StudioMobilePanel = (typeof STUDIO_MOBILE_PANELS)[number];

const STUDIO_MOBILE_SHELL_SCRIPT = `(() => {
  const VALID_PANELS = ['files', 'editor', 'preview', 'console'];
  const STORAGE_KEY = 'vivari_mobile_panel';
  const TOGGLE_LABELS = {
    files: { panelId: 'explorer', buttonLabel: 'Toggle Sidebar' },
    console: { panelId: 'terminal', buttonLabel: 'Toggle Panel' },
    preview: { panelId: 'preview', buttonLabel: 'Toggle Preview' },
  };

  const isValidPanel = (value) => typeof value === 'string' && VALID_PANELS.includes(value);

  const readStoredPanel = () => {
    try {
      const saved = window.sessionStorage?.getItem(STORAGE_KEY);
      if (isValidPanel(saved)) return saved;
    } catch {
      // sessionStorage may be unavailable in restricted contexts
    }
    return 'editor';
  };

  const writeStoredPanel = (panel) => {
    try {
      window.sessionStorage?.setItem(STORAGE_KEY, panel);
    } catch {
      // ignore storage quota or privacy-mode errors
    }
  };

  const isWorkspaceOpen = () => {
    const hasWorkspace =
      document.getElementById('center') !== null || document.getElementById('editor') !== null;
    if (!hasWorkspace) return false;
    const homeOverlay = document.querySelector('#root > div > div.absolute.inset-0.z-40');
    return homeOverlay === null;
  };

  const ensureStudioPanelMounted = (panel) => {
    const spec = TOGGLE_LABELS[panel];
    if (!spec) return;
    if (document.getElementById(spec.panelId) !== null) return;
    const toggleButton = document.querySelector('button[aria-label="' + spec.buttonLabel + '"]');
    if (toggleButton && toggleButton.getAttribute('aria-pressed') === 'false') {
      toggleButton.click();
    }
  };

  const notifyLayoutResize = () => {
    const fire = () => {
      try {
        window.dispatchEvent(new Event('resize'));
      } catch {
        // ignore synthetic resize dispatch failures
      }
    };
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(fire);
    } else {
      fire();
    }
    if (typeof window.setTimeout === 'function') {
      window.setTimeout(fire, 60);
    }
  };

  const start = () => {
    const nav = document.getElementById('vivari-mobile-panel-switcher');
    if (!nav) return;
    const tabs = Array.from(nav.querySelectorAll('[data-vivari-panel-tab]'));
    if (tabs.length === 0) return;

    let activePanel = readStoredPanel();

    const syncTabAttributes = () => {
      for (let i = 0; i < tabs.length; i += 1) {
        const tab = tabs[i];
        const panel = tab.getAttribute('data-vivari-panel-tab');
        const selected = panel === activePanel;
        tab.setAttribute('aria-selected', selected ? 'true' : 'false');
        tab.setAttribute('tabindex', selected ? '0' : '-1');
      }
    };

    const syncWorkspaceState = () => {
      const open = isWorkspaceOpen();
      document.documentElement.dataset.vivariWorkspaceOpen = open ? 'true' : 'false';
      if (open && !isValidPanel(document.documentElement.dataset.vivariMobilePanel)) {
        document.documentElement.dataset.vivariMobilePanel = activePanel;
      }
      syncTabAttributes();
    };

    const selectPanel = (panel, focusTab) => {
      if (!isValidPanel(panel)) return;
      activePanel = panel;
      document.documentElement.dataset.vivariMobilePanel = panel;
      writeStoredPanel(panel);
      syncTabAttributes();
      ensureStudioPanelMounted(panel);
      if (focusTab) {
        for (let i = 0; i < tabs.length; i += 1) {
          if (tabs[i].getAttribute('data-vivari-panel-tab') === panel) {
            tabs[i].focus();
            break;
          }
        }
      }
      notifyLayoutResize();
    };

    for (let i = 0; i < tabs.length; i += 1) {
      const tab = tabs[i];
      tab.addEventListener('click', () => {
        const panel = tab.getAttribute('data-vivari-panel-tab');
        if (isValidPanel(panel)) selectPanel(panel, false);
      });
    }

    nav.addEventListener('keydown', (event) => {
      const key = event && typeof event.key === 'string' ? event.key : '';
      const currentIdx = VALID_PANELS.indexOf(activePanel);
      if (key === 'ArrowRight') {
        event.preventDefault?.();
        selectPanel(VALID_PANELS[(currentIdx + 1) % VALID_PANELS.length], true);
      } else if (key === 'ArrowLeft') {
        event.preventDefault?.();
        selectPanel(VALID_PANELS[(currentIdx + VALID_PANELS.length - 1) % VALID_PANELS.length], true);
      } else if (key === 'Home') {
        event.preventDefault?.();
        selectPanel(VALID_PANELS[0], true);
      } else if (key === 'End') {
        event.preventDefault?.();
        selectPanel(VALID_PANELS[VALID_PANELS.length - 1], true);
      }
    });

    document.documentElement.dataset.vivariMobilePanel = activePanel;
    syncWorkspaceState();

    const footerLinks = typeof document.querySelectorAll === 'function'
      ? Array.from(document.querySelectorAll('footer.vivari-site-footer-pill a[data-vivari-aux-link="true"]'))
      : [];
    for (let i = 0; i < footerLinks.length; i += 1) {
      const link = footerLinks[i];
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }

    window.addEventListener('resize', syncWorkspaceState, { passive: true });
    const root = document.getElementById('root');
    if (typeof MutationObserver === 'function' && root) {
      const observer = new MutationObserver(syncWorkspaceState);
      observer.observe(root, { childList: true, subtree: true });
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
`;

export function buildStudioMobileShellScript(): string {
  return STUDIO_MOBILE_SHELL_SCRIPT;
}
