'use strict';

// Executa as duas suítes modernas test/ e tests/, sem invocar test.js legado.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const suites = [];
for (const directory of ['test', 'tests']) {
  const absolute = path.join(__dirname, directory);
  if (!fs.existsSync(absolute)) {
    console.error('Diretório obrigatório de testes ausente: ' + directory);
    process.exit(1);
  }
  const files = fs.readdirSync(absolute, {withFileTypes:true})
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.js'))
    .map(entry => entry.name).sort();
  if (files.length === 0) {
    console.error('Nenhuma suíte encontrada em backend/' + directory);
    process.exit(1);
  }
  console.log('[TEST] backend/' + directory + ': ' + files.length + ' arquivos');
  suites.push(...files.map(file => path.join(absolute,file)));
}

// Testes devem partir da raiz do workspace. Executar com cwd=backend faria
// dotenv carregar backend/.env e poderia conectar os testes locais ao Supabase.
// DATABASE_URL é removida explicitamente: suítes que precisam de PostgreSQL
// criam e configuram seu próprio banco isolado durante o teste.
const testEnv = { ...process.env };
delete testEnv.DATABASE_URL;
delete testEnv.CONNECTION_REVISIONS_ENABLED; // suites existentes usam esquema legado isolado
delete testEnv.PESSOASAQUI_R2_REVOCATION_TX_ENABLED;
delete testEnv.PESSOASAQUI_R2_STAGE_ROLLOUT_APPROVED;
delete testEnv.PESSOASAQUI_R2_WINNER_TERMINAL_TX_ENABLED;
// Optional real PostgreSQL tests must use an explicitly local test database.
if (testEnv.PESSOASAQUI_TEST_PG_URL) {
  try {
    const url = new URL(testEnv.PESSOASAQUI_TEST_PG_URL);
    if (!['postgres:','postgresql:'].includes(url.protocol) ||
        !['localhost','127.0.0.1','[::1]'].includes(url.hostname) ||
        url.search || url.hash) throw Error('Unsafe test database target');
  } catch (_) {
    console.error('PESSOASAQUI_TEST_PG_URL deve apontar para PostgreSQL local sem parâmetros adicionais.');
    process.exit(1);
  }
}

const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...suites], {
  cwd: path.resolve(__dirname, '..'),
  env: testEnv,
  stdio: 'inherit'
});

if (result.error) {
  console.error('Falha ao iniciar testes:', result.error.message);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
