import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity({ name: 'reader_ustad_submissions', synchronize: false })
@Index('uq_ustad_upload_request', ['studentId', 'clientUploadId'], { unique: true })
@Index('idx_ustad_submission_assignment', ['assignmentId', 'createdAt'])
@Index('idx_ustad_submission_cleanup', ['state', 'expiresAt'])
export class ReaderUstadSubmission {
  @PrimaryColumn({ type: 'char', length: 32 }) id!: string;
  @Column({ type: 'char', length: 32 }) assignmentId!: string;
  @Column({ type: 'char', length: 32 }) linkId!: string;
  @Column({ type: 'int' }) studentId!: number;
  @Column({ type: 'char', length: 32 }) clientUploadId!: string;
  @Column({ type: 'char', length: 32 }) storageKey!: string;
  @Column({ type: 'char', length: 32, nullable: true }) pendingStorageKey!: string | null;
  @Column({ type: 'datetime', precision: 3, nullable: true }) pendingAt!: Date | null;
  @Column({ type: 'varchar', length: 20 }) mimeType!: string;
  @Column({ type: 'int', unsigned: true }) bytes!: number;
  @Column({ type: 'int', unsigned: true }) durationMillis!: number;
  @Column({ type: 'char', length: 64, nullable: true }) sha256!: string | null;
  @Column({ type: 'varchar', length: 16 }) state!: 'uploading' | 'ready' | 'deleting' | 'deleted';
  @Column({ type: 'varchar', length: 16, default: 'pending' }) feedbackStatus!: 'pending' | 'complete' | 'repeat';
  @Column({ type: 'varchar', length: 1000, default: '' }) feedbackNote!: string;
  @Column({ type: 'datetime', precision: 3 }) createdAt!: Date;
  @Column({ type: 'datetime', precision: 3 }) expiresAt!: Date;
  @Column({ type: 'datetime', precision: 3, nullable: true }) reviewedAt!: Date | null;
}
