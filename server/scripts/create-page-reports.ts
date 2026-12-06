import { AppDataSource } from '../db.js';

async function main() {
  AppDataSource.setOptions({ synchronize: false, migrationsRun: false, dropSchema: false });
  try {
    await AppDataSource.initialize();
    const runner = AppDataSource.createQueryRunner();
    try {
      await runner.query(`CREATE TABLE IF NOT EXISTS page_reports (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        clientReportId CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        editionKey VARCHAR(64) NOT NULL,
        pageNumber INT UNSIGNED NOT NULL,
        issueType VARCHAR(20) NOT NULL,
        description VARCHAR(1000) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'open',
        reviewNote VARCHAR(1000) NOT NULL DEFAULT '',
        createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        reviewedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_page_reports_client_report_id (clientReportId),
        KEY idx_page_reports_status_created (status, createdAt, id)
      ) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      const table = await runner.getTable('page_reports');
      const expected: Record<string, { type: string; length?: string; nullable?: boolean; unsigned?: boolean; precision?: number }> = {
        id: { type: 'int', unsigned: true }, clientReportId: { type: 'char', length: '32' },
        editionKey: { type: 'varchar', length: '64' }, pageNumber: { type: 'int', unsigned: true },
        issueType: { type: 'varchar', length: '20' }, description: { type: 'varchar', length: '1000' },
        status: { type: 'varchar', length: '16' }, reviewNote: { type: 'varchar', length: '1000' },
        createdAt: { type: 'datetime', precision: 3 }, reviewedAt: { type: 'datetime', precision: 3, nullable: true },
      };
      const columnsMatch = table && table.columns.length === Object.keys(expected).length &&
        Object.entries(expected).every(([name, shape]) => {
          const column = table.findColumnByName(name);
          return column && column.type === shape.type && column.isNullable === (shape.nullable ?? false) &&
            (shape.length === undefined || column.length === shape.length) &&
            (shape.unsigned === undefined || column.unsigned === shape.unsigned) &&
            (shape.precision === undefined || column.precision === shape.precision);
        });
      const clientId = table?.findColumnByName('clientReportId');
      const primary = table?.primaryColumns;
      const hasUniqueId = table?.indices.some((index) => index.isUnique && index.columnNames.length === 1 && index.columnNames[0] === 'clientReportId') ||
        table?.uniques.some((index) => index.columnNames.length === 1 && index.columnNames[0] === 'clientReportId');
      const hasListingIndex = table?.indices.some((index) => index.columnNames.join(',') === 'status,createdAt,id');
      if (!columnsMatch || primary?.length !== 1 || primary[0].name !== 'id' || !primary[0].isGenerated ||
          clientId?.charset !== 'ascii' || clientId.collation !== 'ascii_bin' || !hasUniqueId || !hasListingIndex) {
        throw new Error('The existing page_reports table does not match the required shape. No automatic repair was attempted.');
      }
      console.log('The page_reports table is ready. No other tables were changed.');
    } finally {
      await runner.release();
    }
  } finally {
    if (AppDataSource.isInitialized) await AppDataSource.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error && error.message.startsWith('The existing page_reports table')
    ? error.message : 'Page-report table setup failed. No schema synchronization or automatic repair was attempted.');
  process.exitCode = 1;
});
