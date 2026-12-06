import { AppDataSource } from '../db.js';
import { ReaderUstadLink, ReaderUstadAssignment, ReaderUstadSubmission } from '../entities/index.js';

const tables = [
  { entity: ReaderUstadLink, sql: `CREATE TABLE IF NOT EXISTS reader_ustad_links (
    id CHAR(32) NOT NULL PRIMARY KEY, teacherId INT NOT NULL, studentId INT NULL,
    teacherName VARCHAR(80) NOT NULL, studentName VARCHAR(80) NULL, inviteHash CHAR(64) NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending', createdAt DATETIME(3) NOT NULL, expiresAt DATETIME(3) NOT NULL,
    acceptedAt DATETIME(3) NULL, revokedAt DATETIME(3) NULL,
    UNIQUE KEY uq_ustad_invite_hash (inviteHash), KEY idx_ustad_teacher (teacherId,status), KEY idx_ustad_student (studentId,status)
  ) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci` },
  { entity: ReaderUstadAssignment, sql: `CREATE TABLE IF NOT EXISTS reader_ustad_assignments (
    id CHAR(32) NOT NULL PRIMARY KEY, linkId CHAR(32) NOT NULL, clientRequestId CHAR(32) NOT NULL,
    kind VARCHAR(8) NOT NULL, editionKey VARCHAR(64) NOT NULL, startPage INT NOT NULL, endPage INT NOT NULL,
    title VARCHAR(120) NOT NULL, instructions VARCHAR(1000) NOT NULL, dueAt DATETIME(3) NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'assigned', createdAt DATETIME(3) NOT NULL,
    UNIQUE KEY uq_ustad_assignment_request (linkId,clientRequestId), KEY idx_ustad_assignment_link (linkId,createdAt)
  ) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci` },
  { entity: ReaderUstadSubmission, sql: `CREATE TABLE IF NOT EXISTS reader_ustad_submissions (
    id CHAR(32) NOT NULL PRIMARY KEY, assignmentId CHAR(32) NOT NULL, linkId CHAR(32) NOT NULL, studentId INT NOT NULL,
    clientUploadId CHAR(32) NOT NULL, storageKey CHAR(32) NOT NULL, pendingStorageKey CHAR(32) NULL, pendingAt DATETIME(3) NULL,
    mimeType VARCHAR(20) NOT NULL, bytes INT UNSIGNED NOT NULL, durationMillis INT UNSIGNED NOT NULL,
    sha256 CHAR(64) NULL, state VARCHAR(16) NOT NULL, feedbackStatus VARCHAR(16) NOT NULL DEFAULT 'pending',
    feedbackNote VARCHAR(1000) NOT NULL DEFAULT '', createdAt DATETIME(3) NOT NULL, expiresAt DATETIME(3) NOT NULL,
    reviewedAt DATETIME(3) NULL, UNIQUE KEY uq_ustad_upload_request (studentId,clientUploadId),
    KEY idx_ustad_submission_assignment (assignmentId,createdAt), KEY idx_ustad_submission_cleanup (state,expiresAt)
  ) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci` },
];

async function main() {
  AppDataSource.setOptions({ synchronize: false, migrationsRun: false, dropSchema: false });
  try {
    await AppDataSource.initialize();
    const runner = AppDataSource.createQueryRunner();
    try {
      for (const item of tables) {
        await runner.query(item.sql);
        const metadata = AppDataSource.getMetadata(item.entity);
        const table = await runner.getTable(metadata.tableName);
        const valid = table && table.columns.length === metadata.columns.length && metadata.columns.every((expected) => {
          const column = table.findColumnByName(expected.databaseName);
          return column && column.type === expected.type && column.isNullable === expected.isNullable && column.isPrimary === expected.isPrimary &&
            (!expected.length || column.length === expected.length) && (expected.precision === undefined || column.precision === expected.precision) && column.unsigned === expected.unsigned;
        }) && metadata.indices.every((index) => table.indices.some((actual) => actual.isUnique === index.isUnique && actual.columnNames.join(',') === index.columns.map((column) => column.databaseName).join(',')) ||
          index.isUnique && table.uniques.some((actual) => actual.columnNames.join(',') === index.columns.map((column) => column.databaseName).join(',')));
        if (!valid) throw new Error('An existing private lesson table has an incompatible shape. No automatic repair was attempted.');
      }
      console.log('The three private lesson tables are ready. No other tables were changed.');
    } finally { await runner.release(); }
  } finally { if (AppDataSource.isInitialized) await AppDataSource.destroy(); }
}
main().catch((error: unknown) => {
  console.error(error instanceof Error && error.message.startsWith('An existing private lesson table') ? error.message : 'Private lesson table setup failed. No schema synchronization was attempted.');
  process.exitCode = 1;
});
