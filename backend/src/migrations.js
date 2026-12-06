'use strict';

/**
 * Módulo de Migrações e Auditoria de Esquema do PessoasAqui
 * 
 * DIRETRIZES CRÍTICAS:
 * 1. NUNCA executar migrações de forma automática e não-supervisionada no Supabase de produção.
 * 2. Em produção, a aplicação roda em modo SOMENTE-LEITURA de esquema,
 *    validando a compatibilidade sem executar DDL na subida.
 * 3. A função checkSchemaCompatibility() não retorna compatibilidade plena
 *    quando estruturas obrigatórias estiverem ausentes.
 * 4. Migrações administrativas manuais devem ser versionadas e rastreadas via tabela schema_migrations.
 */

const fs = require('fs');
const path = require('path');

// Explicit administrative allowlist. Staged SQL is never executable through
// this runner, even when remote-owner authorization flags are supplied.
const ADMIN_MIGRATIONS = new Set([
  '001_initial_schema.sql',
  '002_add_is_cancelled_to_e2ee_messages.sql',
  '003_connection_monotonic_revisions.sql'
]);

const SCHEMA_STATUS = {
  COMPATIBLE: 'COMPATIBLE',
  MIGRATION_PENDING: 'MIGRATION_PENDING',
  BLOCKING_INCOMPATIBLE: 'BLOCKING_INCOMPATIBLE'
};

// Tabelas essenciais requeridas para a operação básica do backend
const ESSENTIAL_TABLES = [
  'identities',
  'connections',
  'e2ee_messages',
  'identity_key_bindings',
  'recovery_delegations',
  'recovery_proof_nonces',
  'recovery_grants'
];

// Colunas essenciais por tabela
const REQUIRED_COLUMNS = {
  e2ee_messages: ['id', 'sender_identity', 'recipient_identity', 'ciphertext_payload', 'iv_nonce', 'is_delivered'],
  connections: ['from_identity', 'to_identity', 'is_mutual'],
  identities: ['id', 'public_key_ed25519', 'pin_salted_hash']
};

/**
 * Verifica a compatibilidade do esquema existente no banco de dados de forma estritamente somente-leitura.
 * Não executa nenhum comando DDL (CREATE, ALTER, DROP, TRUNCATE).
 */
async function checkSchemaCompatibility(queryFn) {
  try {
    const tableRes = await queryFn(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
    `);
    const existingTables = new Set(tableRes.rows.map(r => r.table_name.toLowerCase()));

    // 1. Verifica se há tabelas essenciais ausentes
    const missingTables = ESSENTIAL_TABLES.filter(t => !existingTables.has(t));
    if (missingTables.length > 0) {
      return {
        status: SCHEMA_STATUS.BLOCKING_INCOMPATIBLE,
        compatible: false,
        isFullyCompatible: false,
        isLegacySupported: false,
        isBlocked: true,
        tables: existingTables,
        missingStructures: missingTables.map(t => `tabela: ${t}`),
        pendingMigrations: ['001_initial_schema.sql', '002_add_is_cancelled_to_e2ee_messages.sql']
      };
    }

    // 2. Consulta colunas das tabelas fundamentais
    const colRes = await queryFn(`
      SELECT table_name, column_name, data_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('e2ee_messages', 'connections', 'identities')
    `);
    const colsByTable = new Map();
    for (const r of colRes.rows) {
      const t = r.table_name.toLowerCase();
      if (!colsByTable.has(t)) colsByTable.set(t, new Map());
      colsByTable.get(t).set(r.column_name.toLowerCase(), {
        dataType: r.data_type,
        isNullable: r.is_nullable
      });
    }

    // 3. Verifica colunas essenciais
    const missingCols = [];
    for (const [tbl, cols] of Object.entries(REQUIRED_COLUMNS)) {
      const existingCols = colsByTable.get(tbl) || new Map();
      for (const reqCol of cols) {
        if (!existingCols.has(reqCol)) {
          missingCols.push(`${tbl}.${reqCol}`);
        }
      }
    }

    if (missingCols.length > 0) {
      return {
        status: SCHEMA_STATUS.BLOCKING_INCOMPATIBLE,
        compatible: false,
        isFullyCompatible: false,
        isLegacySupported: false,
        isBlocked: true,
        tables: existingTables,
        missingStructures: missingCols.map(c => `coluna essencial: ${c}`),
        pendingMigrations: ['001_initial_schema.sql']
      };
    }

    const e2eeCols = colsByTable.get('e2ee_messages') || new Map();
    const connCols = colsByTable.get('connections') || new Map();

    const hasIsCancelled = e2eeCols.has('is_cancelled');
    const hasCancelledAt = e2eeCols.has('cancelled_at');
    const hasFromIdentity = connCols.has('from_identity');

    // 4. Se estruturas fundamentais existem, mas as colunas da migração aditiva faltam:
    if (!hasIsCancelled || !hasCancelledAt) {
      return {
        status: SCHEMA_STATUS.MIGRATION_PENDING,
        compatible: false, // NÃO É compatibilidade plena!
        isFullyCompatible: false,
        isLegacySupported: true,
        isBlocked: false,
        tables: existingTables,
        hasIsCancelled,
        hasCancelledAt,
        hasFromIdentity,
        pendingMigrations: ['002_add_is_cancelled_to_e2ee_messages.sql'],
        unsupportedOperations: ['CANCELLATION_VERIFICATION', 'UNFILTERED_PENDING_DRAIN']
      };
    }

    // As tabelas da Etapa 4 so se tornam obrigatorias quando o novo
    // protocolo tiver sido explicitamente ativado APOS a migracao 003.
    // Preservar a compatibilidade das instalacoes legadas sem o flag.
    if (process.env.CONNECTION_REVISIONS_ENABLED === 'true') {
      const missingRevisionTables = ['connection_revisions', 'connection_events']
        .filter(table => !existingTables.has(table));
      if (missingRevisionTables.length > 0) {
        return {
          status: SCHEMA_STATUS.BLOCKING_INCOMPATIBLE,
          compatible: false,
          isFullyCompatible: false,
          isLegacySupported: false,
          isBlocked: true,
          tables: existingTables,
          missingStructures: missingRevisionTables.map(t => `tabela: ${t}`),
          pendingMigrations: ['003_connection_monotonic_revisions.sql']
        };
      }
    }

    // 5. Compatibilidade plena
    return {
      status: SCHEMA_STATUS.COMPATIBLE,
      compatible: true,
      isFullyCompatible: true,
      isLegacySupported: false,
      isBlocked: false,
      tables: existingTables,
      hasIsCancelled: true,
      hasCancelledAt: true,
      hasFromIdentity: true,
      pendingMigrations: []
    };
  } catch (err) {
    return {
      status: SCHEMA_STATUS.BLOCKING_INCOMPATIBLE,
      compatible: false,
      isFullyCompatible: false,
      isLegacySupported: false,
      isBlocked: true,
      error: err.message
    };
  }
}

/**
 * Garante a criação da tabela de rastreamento de migrações schema_migrations
 */
async function ensureSchemaMigrationsTable(queryFn) {
  await queryFn(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version VARCHAR(64) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

/**
 * Retorna as migrações já registradas no banco
 */
async function getAppliedMigrations(queryFn) {
  const exists = await queryFn("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present");
  if (exists.rows?.[0]?.present === false) return new Set();
  if (exists.rows?.[0]?.present !== true) throw Error('MIGRATION_LEDGER_CHECK_FAILED');
  const res = await queryFn('SELECT version FROM public.schema_migrations ORDER BY version ASC');
  return new Set(res.rows.map(r => r.version));
}

/**
 * Extrai comandos SQL da seção UP de um arquivo de migração
 */
function parseUpSql(content) {
  const lines = content.split('\n');
  const upLines = [];
  let inUp = false;
  let inDown = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('-- UP:') || trimmed.startsWith('-- =========================================================================') && !inDown) {
      inUp = true;
    }
    if (trimmed.startsWith('-- DOWN:')) {
      inDown = true;
      inUp = false;
      break;
    }
    if (inUp && !trimmed.startsWith('--')) {
      upLines.push(line);
    }
  }

  // Se não houver marcação explícita UP/DOWN, pega todo o conteúdo antes de qualquer bloco DOWN
  if (upLines.length === 0) {
    for (const line of lines) {
      if (line.trim().startsWith('-- DOWN:')) break;
      if (!line.trim().startsWith('--')) upLines.push(line);
    }
  }

  return upLines.join('\n');
}

/**
 * Extrai comandos SQL da seção DOWN de um arquivo de migração
 */
function parseDownSql(content) {
  const lines = content.split('\n');
  const downLines = [];
  let inDown = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('-- DOWN:')) {
      inDown = true;
      continue;
    }
    if (inDown && !trimmed.startsWith('--')) {
      downLines.push(line);
    }
  }

  return downLines.join('\n');
}

/**
 * Executa migrações pendentes em ordem estrita dentro de transação, registrando em schema_migrations.
 * NUNCA chamado no fluxo normal de inicialização do backend.
 */
async function runPendingMigrations(queryFn, { withTransactionFn } = {}) {
  if (typeof withTransactionFn !== 'function') throw Error('MIGRATION_PINNED_TRANSACTION_REQUIRED');
  const migrationsDir = path.resolve(__dirname, '../migrations');
  if (!fs.existsSync(migrationsDir)) return { applied: [] };
  const files = fs.readdirSync(migrationsDir).filter(f => ADMIN_MIGRATIONS.has(f)).sort();
  // Only reviewed 001-003 are admitted. Remove the known outer wrapper of
  // 003, not arbitrary SQL tokens; the pinned transaction owns COMMIT.
  const plan = files.map(file => {
    let sql = parseUpSql(fs.readFileSync(path.join(migrationsDir, file), 'utf8')).trim();
    if (file === '003_connection_monotonic_revisions.sql') {
      if (!/^BEGIN;\s/i.test(sql) || !/COMMIT;\s*$/i.test(sql))
        throw Error('MIGRATION_WRAPPER_CHANGED');
      sql = sql.replace(/^BEGIN;\s*/i, '').replace(/COMMIT;\s*$/i, '').trim();
    }
    if (!sql || /^(?:BEGIN|COMMIT|ROLLBACK|END|START TRANSACTION)\s*;/im.test(sql))
      throw Error('MIGRATION_UNEXPECTED_TRANSACTION_CONTROL');
    return {version:path.basename(file,'.sql'),sql};
  });
  return withTransactionFn(async tx => {
    // Serialize all administrative schema writes, including rollback.
    await tx("SELECT pg_advisory_xact_lock(187654321, 20261206)");
    await ensureSchemaMigrationsTable(tx);
    const applied = await getAppliedMigrations(tx);
    const newlyApplied = [];
    for (const item of plan) {
      if (applied.has(item.version)) continue;
      // Simple-query protocol handles complete reviewed SQL, including
      // semicolons in literals. No manual SQL splitting.
      await tx(item.sql);
      await tx('INSERT INTO public.schema_migrations (version) VALUES ($1)', [item.version]);
      newlyApplied.push(item.version);
    }
    return {applied:newlyApplied};
  });
}

/**
 * Only explicitly reviewed executable DOWN blocks are accepted.
 * Existing commented rollback instructions remain documentation.
 */
async function rollbackMigration(queryFn, targetVersion, { withTransactionFn } = {}) {
  const file = `${targetVersion}.sql`;
  if (!ADMIN_MIGRATIONS.has(file)) throw Error('MIGRATION_NOT_ADMIN_APPROVED');
  if (typeof withTransactionFn !== 'function') throw Error('MIGRATION_PINNED_TRANSACTION_REQUIRED');
  const filePath = path.resolve(__dirname, '../migrations', file);
  const sql = parseDownSql(fs.readFileSync(filePath, 'utf8')).trim();
  if (!sql) throw Error('MIGRATION_NO_EXECUTABLE_DOWN');
  if (/^(?:BEGIN|COMMIT|ROLLBACK|END|START TRANSACTION)\s*;/im.test(sql))
    throw Error('MIGRATION_UNEXPECTED_TRANSACTION_CONTROL');
  return withTransactionFn(async tx => {
    await tx("SELECT pg_advisory_xact_lock(187654321, 20261206)");
    const applied = await getAppliedMigrations(tx);
    if (!applied.has(targetVersion)) throw Error('MIGRATION_NOT_APPLIED');
    await tx(sql);
    await tx('DELETE FROM public.schema_migrations WHERE version=$1',[targetVersion]);
    return {rolledBack:targetVersion};
  });
}

module.exports = {
  SCHEMA_STATUS,
  checkSchemaCompatibility,
  ensureSchemaMigrationsTable,
  getAppliedMigrations,
  runPendingMigrations,
  rollbackMigration
};
