import assert from 'node:assert/strict';
import test from 'node:test';
import { createRemoteVivariBridge } from '../../vivari-dsh-bundle/src/host.ts';
import { handleVivariSiteFetch } from '../src/worker.ts';

test('vivari-site POST /service/vivari serves L3 vivariSyncFiles, vivariRunCommand, vivariPreviewStatus, and vivariReadConsole', async () => {
  const bridge = createRemoteVivariBridge({
    serviceOrigin: 'https://vivari.example.invalid',
    serviceAlias: 'vivari',
    bearerToken: 'tok-vivari-1',
    fetchImpl: async (input, init) => {
      const req = new Request(String(input), init);
      return handleVivariSiteFetch(req, { VIVARI_REQUIRE_AUTH: '1' });
    },
  });

  const initialPreview = await bridge.previewStatus();
  assert.equal(initialPreview.state, 'idle');

  const applied = await bridge.syncFiles(
    [{ path: 'src/index.ts', content: 'export const ok = true;\n' }],
    [],
  );
  assert.deepEqual(applied, ['src/index.ts']);

  const readyPreview = await bridge.previewStatus();
  assert.equal(readyPreview.state, 'ready');
  assert.equal(readyPreview.url, '/embed/');

  const lsRes = await bridge.runCommand('ls', [], 5000);
  assert.equal(lsRes.exitCode, 0);
  assert.equal(lsRes.stdout, 'src/index.ts');

  const catRes = await bridge.runCommand('cat', ['src/index.ts'], 5000);
  assert.equal(catRes.exitCode, 0);
  assert.equal(catRes.stdout, 'export const ok = true;\n');

  const consoleEntries = await bridge.readConsole(10);
  assert.ok(consoleEntries.length >= 2);

  // Unauthenticated POST /service/vivari when VIVARI_REQUIRE_AUTH=1 fails closed with 401
  const unauthRes = await handleVivariSiteFetch(
    new Request('https://vivari.example.invalid/service/vivari', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'vivariPreviewStatus', payload: {} }),
    }),
    { VIVARI_REQUIRE_AUTH: '1' },
  );
  assert.equal(unauthRes.status, 401);
});
