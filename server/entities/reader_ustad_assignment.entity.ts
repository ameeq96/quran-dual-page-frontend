import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity({ name: 'reader_ustad_assignments', synchronize: false })
@Index('uq_ustad_assignment_request', ['linkId', 'clientRequestId'], { unique: true })
@Index('idx_ustad_assignment_link', ['linkId', 'createdAt'])
export class ReaderUstadAssignment {
  @PrimaryColumn({ type: 'char', length: 32 }) id!: string;
  @Column({ type: 'char', length: 32 }) linkId!: string;
  @Column({ type: 'char', length: 32 }) clientRequestId!: string;
  @Column({ type: 'varchar', length: 8 }) kind!: 'sabaq' | 'sabqi' | 'manzil';
  @Column({ type: 'varchar', length: 64 }) editionKey!: string;
  @Column({ type: 'int' }) startPage!: number;
  @Column({ type: 'int' }) endPage!: number;
  @Column({ type: 'varchar', length: 120 }) title!: string;
  @Column({ type: 'varchar', length: 1000 }) instructions!: string;
  @Column({ type: 'datetime', precision: 3, nullable: true }) dueAt!: Date | null;
  @Column({ type: 'varchar', length: 16, default: 'assigned' }) status!: 'assigned' | 'cancelled';
  @Column({ type: 'datetime', precision: 3 }) createdAt!: Date;
}
