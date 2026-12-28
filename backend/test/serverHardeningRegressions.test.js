'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('migrate.js blocks remote/production --apply and --rollback BEFORE opening any DB connection', () => {
  const migrateScript = path.resolve(__dirname, '../src/migrate.js');
  for (const args of [['--apply'], ['--rollback', '002_add_is_cancelled_to_e2ee_messages']]) {
    const res = spawnSync(process.execPath, [migrateScript, ...args], {
      env: {
        ...process.env,
        DATABASE_URL: 'postgresql://prod_user:TopSecretPass99@nonexistent-prod.invalid:5432/pessoasaqui',
        NODE_ENV: 'production'
      },
      encoding: 'utf8'
    });
    assert.equal(res.status, 2, `Expected exit 2 for ${args.join(' ')}, got ${res.status} stderr=${res.stderr}`);
    assert.match(res.stderr, /SEGURANÇA BLOQUEANTE/);
    assert.ok(!res.stderr.includes('TopSecretPass99'));
    assert.ok(!res.stdout.includes('TopSecretPass99'));
  }
});

test('server.js selects generation on /api/invites/redeem, hardens HTTP headers, and batches visibility checks', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../src/server.js'), 'utf8');
  assert.match(src, /SELECT public_key_spki, generation FROM identity_key_bindings WHERE identity_id = \$1/);
  assert.match(src, /app\.disable\('x-powered-by'\)/);
  assert.match(src, /X-Content-Type-Options', 'nosniff'/);
  assert.match(src, /res\.set\('X-Frame-Options','DENY'\)|res\.set\('X-Frame-Options', 'DENY'\)/);
  assert.match(src, /getConnectionStatusesForPeers\(identity, openPeers\.map/);
});

test('db.js withTransaction discards poisoned pg client if ROLLBACK fails', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../src/db.js'), 'utf8');
  assert.match(src, /let discard = false;/);
  assert.match(src, /try \{ await client\.query\('ROLLBACK'\); \} catch \(_\) \{ discard = true; \}/);
  assert.match(src, /client\.release\(discard\);/);
});
