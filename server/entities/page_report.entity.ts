import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type PageReportIssueType = 'missing' | 'blurred' | 'wrong_page' | 'other';
export type PageReportStatus = 'open' | 'in_review' | 'resolved' | 'rejected';

@Entity({ name: 'page_reports', synchronize: false })
@Index('uq_page_reports_client_report_id', ['clientReportId'], { unique: true })
@Index('idx_page_reports_status_created', ['status', 'createdAt', 'id'])
export class PageReport {
  @PrimaryGeneratedColumn({ type: 'int', unsigned: true })
  id!: number;

  @Column({ type: 'char', length: 32, charset: 'ascii', collation: 'ascii_bin' })
  clientReportId!: string;

  @Column({ type: 'varchar', length: 64 })
  editionKey!: string;

  @Column({ type: 'int', unsigned: true })
  pageNumber!: number;

  @Column({ type: 'varchar', length: 20 })
  issueType!: PageReportIssueType;

  @Column({ type: 'varchar', length: 1000 })
  description!: string;

  @Column({ type: 'varchar', length: 16, default: 'open' })
  status!: PageReportStatus;

  @Column({ type: 'varchar', length: 1000, default: '' })
  reviewNote!: string;

  @Column({ type: 'datetime', precision: 3, default: () => 'CURRENT_TIMESTAMP(3)' })
  createdAt!: Date;

  @Column({ type: 'datetime', precision: 3, nullable: true })
  reviewedAt!: Date | null;
}
