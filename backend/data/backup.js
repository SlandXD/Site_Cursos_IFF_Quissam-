/**
 * Backup semanal do banco de dados (PostgreSQL/Neon) para arquivo JSON.
 *
 * Estratégia: um "snapshot" completo (users, courses, progress, activity_log)
 * é gravado em backend/backups/backup-<timestamp>.json a cada 7 dias.
 * A verificação roda a cada hora; se o backup mais recente tiver mais de
 * 7 dias, um novo é gerado. Assim o ciclo semanal sobrevive a reinícios
 * do servidor (a data do último backup é o próprio arquivo).
 */
const fs   = require('fs');
const path = require('path');
const { Pool } = require('pg');

const BACKUP_DIR    = path.join(__dirname, '..', 'backups');
const WEEK_MS      = 7 * 24 * 60 * 60 * 1000;
const CHECK_MS      = 60 * 60 * 1000; // verifica a cada hora
const KEEP_COUNT    = 10;              // mantém os 10 backups mais recentes

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 2,
});

function backupFiles() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .filter(f => /^backup-.*\.json$/.test(f))
    .sort()
    .map(f => ({ file: f, mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }));
}

async function dumpTable(sql) {
  const { rows } = await pool.query(sql);
  return rows;
}

/** Gera um backup completo agora e retorna o caminho do arquivo. */
async function runBackup() {
  const [users, courses, progress, activityLog] = await Promise.all([
    dumpTable('SELECT * FROM users'),
    dumpTable('SELECT * FROM courses'),
    dumpTable('SELECT * FROM progress'),
    dumpTable('SELECT * FROM activity_log ORDER BY id ASC'),
  ]);

  const now      = new Date();
  const iso      = now.toISOString();
  const fileName = `backup-${iso.replace(/[:.]/g, '-')}.json`;
  const filePath = path.join(BACKUP_DIR, fileName);
  const payload  = {
    createdAt: iso,
    version: 1,
    tables: { users, courses, progress, activityLog },
  };

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');

  pruneOldBackups();

  console.log(`✓ Backup do banco gerado: ${fileName} ` +
    `(users=${users.length}, courses=${courses.length}, progress=${progress.length}, log=${activityLog.length})`);
  return filePath;
}

/** Mantém apenas os KEEP_COUNT backups mais recentes. */
function pruneOldBackups() {
  const files = backupFiles();
  if (files.length <= KEEP_COUNT) return;
  for (const f of files.slice(0, files.length - KEEP_COUNT)) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, f.file)); } catch (_) {}
  }
}

/**
 * Agendador: a cada CHECK_MS verifica se o backup mais recente
 * tem mais de 7 dias; se sim, gera um novo. Retorna o timer.
 */
function scheduleWeeklyBackup() {
  async function check() {
    try {
      const files = backupFiles();
      const last  = files.length ? files[files.length - 1].mtime : 0;
      if (Date.now() - last >= WEEK_MS) {
        await runBackup();
      }
    } catch (err) {
      console.warn('[backup] Falha ao gerar backup semanal:', err.message);
    }
  }

  check(); // verifica também no boot
  const timer = setInterval(check, CHECK_MS);
  if (timer.unref) timer.unref();
  console.log(`💾 Backup semanal ativado → ${BACKUP_DIR} (a cada 7 dias)`);
  return timer;
}

module.exports = { runBackup, scheduleWeeklyBackup, backupFiles, BACKUP_DIR, WEEK_MS };
