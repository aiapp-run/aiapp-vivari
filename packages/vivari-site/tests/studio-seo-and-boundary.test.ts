import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDocsPage, buildStudioShell } from '../src/shells.ts';
import { handleVivariSiteFetch, type VivariSiteEnv } from '../src/worker.ts';

describe('Vivari Studio initial HTML SEO h1 and local-vs-remote boundary clarity', () => {
  it('injects a visually harmonious semantic h1, canonical/og:url, and local-vs-remote boundary note into served Studio SPA HTML', async () => {
    const env: VivariSiteEnv = {
      ASSETS: {
        async fetch(): Promise<Response> {
          return new Response(
            '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Vivari Studio</title></head><body><div id="root"></div></body></html>',
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        },
      },
    };

    const zhRes = await handleVivariSiteFetch(
      new Request('https://vivari.aiapp.run/studio/?lang=zh-CN'),
      env,
    );
    assert.equal(zhRes.status, 200);
    const zhHtml = await zhRes.text();
    assert.equal((zhHtml.match(/<h1\b/gi) ?? []).length, 1, 'Studio initial HTML must have exactly one semantic h1');
    assert.match(zhHtml, /<link rel="canonical" href="https:\/\/vivari\.aiapp\.run\/studio\/" \/>/);
    assert.match(zhHtml, /<meta property="og:url" content="https:\/\/vivari\.aiapp\.run\/studio\/" \/>/);
    assert.ok(
      zhHtml.includes('新建项目模板/编辑/终端与预览均在浏览器本地运行') && zhHtml.includes('外部'),
      'zh Studio shell must clarify local browser execution vs external network operations',
    );

    const enRes = await handleVivariSiteFetch(
      new Request('https://vivari.aiapp.run/?lang=en'),
      env,
    );
    assert.equal(enRes.status, 200);
    const enHtml = await enRes.text();
    assert.equal((enHtml.match(/<h1\b/gi) ?? []).length, 1, 'Root Studio initial HTML must have exactly one semantic h1');
    assert.match(enHtml, /<link rel="canonical" href="https:\/\/vivari\.aiapp\.run\/studio\/" \/>/);
    assert.match(enHtml, /<meta property="og:url" content="https:\/\/vivari\.aiapp\.run\/studio\/" \/>/);
    assert.ok(
      enHtml.includes('Browser-local') && enHtml.includes('network'),
      'en Studio shell must clarify local browser execution vs external network operations',
    );
  });

  it('documents local vs remote project creation boundaries in both buildStudioShell and buildDocsPage', () => {
    const zhShell = buildStudioShell('zh', 'https://vivari.aiapp.run/studio/');
    assert.ok(zhShell.includes('新建项目') && zhShell.includes('本地') && zhShell.includes('联网'));

    const enShell = buildStudioShell('en', 'https://vivari.aiapp.run/studio/');
    assert.ok(enShell.includes('New Project') && enShell.includes('browser-local') && /network/i.test(enShell));

    const zhDocs = buildDocsPage('zh', 'https://vivari.aiapp.run/docs');
    assert.ok(zhDocs.includes('新建项目') && zhDocs.includes('仅在本机浏览器运行') && zhDocs.includes('外部'));

    const enDocs = buildDocsPage('en', 'https://vivari.aiapp.run/docs');
    assert.ok(enDocs.includes('New Project') && enDocs.includes('strictly locally in the browser') && /network/i.test(enDocs));
    assert.ok(enDocs.includes('href="/favicon.ico"'));
    assert.equal(enDocs.includes('data:image/svg+xml'), false);
  });

  it('allows same-origin /favicon.ico under /docs and /terms CSP without data-URI violations', async () => {
    for (const path of ['/docs', '/terms', '/privacy']) {
      const res = await handleVivariSiteFetch(new Request(`https://vivari.aiapp.run${path}`), {});
      assert.equal(res.status, 200);
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /img-src 'self'/);
      const html = await res.text();
      assert.ok(html.includes('href="/favicon.ico"'));
      assert.equal(html.includes('data:image/svg+xml'), false);
    }
  });
});
