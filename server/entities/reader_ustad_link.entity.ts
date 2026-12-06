import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity({ name: 'reader_ustad_links', synchronize: false })
@Index('uq_ustad_invite_hash', ['inviteHash'], { unique: true })
@Index('idx_ustad_teacher', ['teacherId', 'status'])
@Index('idx_ustad_student', ['studentId', 'status'])
export class ReaderUstadLink {
  @PrimaryColumn({ type: 'char', length: 32 }) id!: string;
  @Column({ type: 'int' }) teacherId!: number;
  @Column({ type: 'int', nullable: true }) studentId!: number | null;
  @Column({ type: 'varchar', length: 80 }) teacherName!: string;
  @Column({ type: 'varchar', length: 80, nullable: true }) studentName!: string | null;
  @Column({ type: 'char', length: 64 }) inviteHash!: string;
  @Column({ type: 'varchar', length: 16, default: 'pending' }) status!: 'pending' | 'active' | 'revoked';
  @Column({ type: 'datetime', precision: 3 }) createdAt!: Date;
  @Column({ type: 'datetime', precision: 3 }) expiresAt!: Date;
  @Column({ type: 'datetime', precision: 3, nullable: true }) acceptedAt!: Date | null;
  @Column({ type: 'datetime', precision: 3, nullable: true }) revokedAt!: Date | null;
}
