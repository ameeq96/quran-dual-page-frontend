import React, { useEffect, useState } from 'react';
import {
  fetchPageReports,
  reviewPageReport,
  type PageReport,
  type PageReportStatus,
  type PaginationMeta,
} from '../api';
import PaginationControls from '../components/PaginationControls';
import PageIntro from '../components/PageIntro';
import {
  Button, Card, EmptyState, ErrorBanner, FieldLabel, Select, StatusPill, Textarea,
  cardHeaderClass, cardSubtitleClass, cardTitleClass, cardTitleGroupClass,
  formActionsClass, pageStackClass,
} from '../components/ui';

const statuses: { value: PageReportStatus; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'in_review', label: 'In review' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'rejected', label: 'Rejected' },
];

const issueLabels = {
  missing: 'Missing page',
  blurred: 'Blurred scan',
  wrong_page: 'Wrong page',
  other: 'Other issue',
};

function dateLabel(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

export default function PageReportsPage() {
  const [reports, setReports] = useState<PageReport[]>([]);
  const [meta, setMeta] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<PageReportStatus | ''>('open');
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [reviewStatus, setReviewStatus] = useState<PageReportStatus>('in_review');
  const [reviewNote, setReviewNote] = useState('');
  const busy = loading || saving;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setReports([]);
    setMeta(null);
    fetchPageReports({ page, pageSize: 10, status: status || undefined }, refresh > 0)
      .then((response) => {
        if (!active) return;
        if (response.meta.page > response.meta.totalPages) {
          setPage(Math.max(1, response.meta.totalPages));
          return;
        }
        setReports(response.items);
        setMeta(response.meta);
      })
      .catch((failure: unknown) => {
        if (active) setError(failure instanceof Error ? failure.message : 'Reports could not be loaded.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [page, status, refresh]);

  const openReview = (report: PageReport) => {
    if (busy) return;
    setSelectedId(selectedId === report.id ? null : report.id);
    setReviewStatus(report.status === 'open' ? 'in_review' : report.status);
    setReviewNote(report.reviewNote);
    setError(null);
    setNotice(null);
  };

  const saveReview = async (id: number) => {
    if (busy || selectedId !== id) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await reviewPageReport(id, { status: reviewStatus, reviewNote: reviewNote.trim() });
      setSelectedId(null);
      setNotice('Report #' + id + ' was reviewed.');
      setRefresh((value) => value + 1);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The review could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className={pageStackClass}>
      <PageIntro
        eyebrow="Reader feedback"
        title="Page reports"
        description="Review missing, unclear or incorrect scans. Check the original page before marking a report resolved."
        badge={meta ? meta.totalItems + ' reports' : undefined}
        actions={<Button variant="ghost" disabled={busy} onClick={() => setRefresh((value) => value + 1)}>Refresh</Button>}
      />
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {notice && <p role="status" className="rounded-xl bg-[#dcfae6] p-4 text-sm text-[#0f5132]">{notice}</p>}
      <Card>
        <div className="max-w-xs">
          <FieldLabel label="Report status">
            <Select
              value={status}
              disabled={busy}
              onChange={(event) => {
                setStatus(event.target.value as PageReportStatus | '');
                setPage(1);
                setSelectedId(null);
                setNotice(null);
              }}
            >
              <option value="">All reports</option>
              {statuses.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </Select>
          </FieldLabel>
        </div>
      </Card>
      {loading && <p role="status" className="text-sm text-[#59716a]">Loading page reports…</p>}
      <div className="grid gap-4" aria-busy={loading}>
        {reports.map((report) => (
          <Card key={report.id}>
            <div className={cardHeaderClass}>
              <div className={cardTitleGroupClass}>
                <h2 className={cardTitleClass}>Page {report.pageNumber} · {report.editionKey.replaceAll('_', ' ')}</h2>
                <p className={cardSubtitleClass}>#{report.id} · {issueLabels[report.issueType]} · {dateLabel(report.createdAt)}</p>
              </div>
              <StatusPill tone={report.status === 'resolved' ? 'active' : report.status === 'rejected' ? 'muted' : 'info'}>
                {statuses.find((item) => item.value === report.status)?.label ?? report.status}
              </StatusPill>
            </div>
            <p dir="auto" className="m-0 whitespace-pre-wrap break-words text-sm leading-7 text-[#10201c]">
              {report.description || 'No additional description.'}
            </p>
            {report.reviewNote && (
              <div className="mt-4 rounded-xl bg-[#f4f7f1] p-4">
                <p className="mb-1 text-xs font-semibold text-[#59716a]">Review note · {dateLabel(report.reviewedAt)}</p>
                <p dir="auto" className="m-0 whitespace-pre-wrap break-words text-sm leading-7">{report.reviewNote}</p>
              </div>
            )}
            <div className={formActionsClass}>
              <Button variant="ghost" disabled={busy} aria-expanded={selectedId === report.id} onClick={() => openReview(report)}>
                {selectedId === report.id ? 'Close review' : 'Review report'}
              </Button>
            </div>
            {selectedId === report.id && (
              <form className="grid gap-4 border-t border-[#dce5dc] pt-5" onSubmit={(event) => { event.preventDefault(); void saveReview(report.id); }}>
                <FieldLabel label="Review status">
                  <Select value={reviewStatus} disabled={saving} onChange={(event) => setReviewStatus(event.target.value as PageReportStatus)}>
                    {statuses.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                  </Select>
                </FieldLabel>
                <FieldLabel label="Review note">
                  <Textarea dir="auto" rows={4} maxLength={1000} value={reviewNote} disabled={saving}
                    onChange={(event) => setReviewNote(event.target.value)} placeholder="Record what you checked and any follow-up." />
                </FieldLabel>
                <p className="m-0 text-xs text-[#59716a]">Saving updates this report's status and note. It does not change Quran scans.</p>
                <div><Button type="submit" disabled={busy}>{saving ? 'Saving…' : 'Save review'}</Button></div>
              </form>
            )}
          </Card>
        ))}
      </div>
      {!loading && !error && reports.length === 0 && <EmptyState>No page reports match this status.</EmptyState>}
      <PaginationControls meta={meta} onPageChange={(next) => { if (!busy) { setPage(next); setSelectedId(null); } }} />
    </section>
  );
}
