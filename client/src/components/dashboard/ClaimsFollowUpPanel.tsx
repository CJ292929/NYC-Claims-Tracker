import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { LIVE_DASHBOARD_QUERY } from '@/lib/liveRefresh';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { trpc } from '@/lib/trpc';
import {
  getClaimsFollowUpViewState,
  getFollowUpRowStyle,
  formatChargeAmount,
  formatReimbursement,
  formatDateOrDash,
} from './claimsFollowUpViewState';

/**
 * previewLimit: show only the first N (most urgent) rows, labelled
 * "Showing X of Y" with a View All action. The full list (no limit) lives on
 * /claims/follow-up. Rows and count come from one query, so they always agree.
 */
export function ClaimsFollowUpPanel({ insurance, onSelectPatient, previewLimit, onViewAll }: {
  insurance?: string;
  onSelectPatient: (id: string) => void;
  previewLimit?: number;
  onViewAll?: () => void;
}) {
  const utils = trpc.useUtils();
  // Scoped by the same insurance filter as the Claims Status counts and the
  // Patients list, so this panel can never disagree with them on screen.
  const queryInput = { insurance: insurance || undefined };
  const { data: followUpClaims = [], isLoading, isError } = trpc.claims.getFollowUpClaims.useQuery(queryInput, LIVE_DASHBOARD_QUERY);
  const markResolved = trpc.claims.markResolved.useMutation({
    onMutate: async ({ id }) => {
      // Optimistically remove the card immediately
      await utils.claims.getFollowUpClaims.cancel(queryInput);
      const prev = utils.claims.getFollowUpClaims.getData(queryInput);
      utils.claims.getFollowUpClaims.setData(queryInput, (old) =>
        (old ?? []).filter((c) => c.id !== id)
      );
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      // Rollback on error
      if (ctx?.prev) utils.claims.getFollowUpClaims.setData(queryInput, ctx.prev);
    },
    onSettled: () => {
      utils.claims.getFollowUpClaims.invalidate();
      utils.claims.getStatusCounts.invalidate();
      // Also invalidate the claims tracker queries so the table rows
      // immediately reflect the updated 'pending' status
      utils.claims.getByPatientAndPeriod.invalidate();
    },
  });

  const viewState = getClaimsFollowUpViewState({ isLoading, isError, data: followUpClaims });
  const visibleClaims = previewLimit != null ? followUpClaims.slice(0, previewLimit) : followUpClaims;
  const isPreview = visibleClaims.length < followUpClaims.length;
  // P4-P49: the Dashboard preview drops Submitted and Reimbursed so the
  // table fits its column unclipped; the full page keeps every column.
  const compactColumns = previewLimit != null;
  const cell = compactColumns ? 'px-2 py-2' : 'px-3 py-2';

  const handleResolve = (e: React.MouseEvent, claimId: string) => {
    e.stopPropagation();
    markResolved.mutate({ id: claimId });
  };

  return (
    <Card className="border-border shadow-sm rounded-xl flex flex-col py-0 gap-0 overflow-hidden">
      <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border px-4 py-3 shrink-0 [.border-b]:pb-3">
        <CardTitle className="flex items-center gap-2 text-sm font-semibold text-brand-text">
          <AlertCircle className="w-4 h-4 text-warning" />
          Claims Follow-Up Needed
          {/* Always name the scope: this list follows the Insurance filter,
              while the Dashboard KPI counts all insurances. */}
          <span className="font-normal text-muted-foreground">· {insurance ? insurance : 'All insurances'}</span>
        </CardTitle>
        {viewState === 'data' && (
          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold bg-warning-soft text-warning">
            {followUpClaims.length}
          </span>
        )}
      </CardHeader>
      {viewState === 'data' && (isPreview || onViewAll) && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 text-xs text-muted-foreground border-b border-border">
          <span data-testid="follow-up-showing">Showing {visibleClaims.length} of {followUpClaims.length}</span>
          {onViewAll && (
            <Button variant="link" size="sm" className="h-auto p-0 text-xs text-brand-text" onClick={onViewAll}>
              View all claims follow-up →
            </Button>
          )}
        </div>
      )}
      <CardContent className={`p-0 overflow-y-auto ${previewLimit != null ? 'max-h-[420px]' : 'max-h-[70vh]'}`}>
        {viewState === 'loading' ? (
          <div className="p-4 text-sm text-muted-foreground">Loading claims…</div>
        ) : viewState === 'error' ? (
          <div className="flex items-start gap-2.5 p-4 text-sm">
            <AlertCircle className="w-4 h-4 text-delta-down shrink-0 mt-0.5" />
            <p className="text-delta-down">Unable to load claims follow-up. Please refresh.</p>
          </div>
        ) : viewState === 'empty' ? (
          <div className="flex items-start gap-2.5 p-4 text-sm">
            <CheckCircle2 className="w-4 h-4 text-delta-up shrink-0 mt-0.5" />
            <p className="text-delta-up">All billed claims have received insurance reimbursement. No follow-up needed.</p>
          </div>
        ) : (
          <>
            {/* Narrow/tablet: stacked cards. The panel only gets ~650-780px at lg
                (8/12 of the content grid), too tight for a 9-column table. */}
            <div className="xl:hidden divide-y divide-border">
              {visibleClaims.map((claim) => {
                const status = claim.claimStatus ?? 'submitted';
                const s = getFollowUpRowStyle(status);
                return (
                  <div
                    key={claim.id}
                    onClick={() => onSelectPatient(claim.patientId)}
                    className={`cursor-pointer p-3 space-y-2 transition-colors ${s.row}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium text-brand-text truncate">{claim.patientName}</p>
                        {claim.followUpReason && (
                          <span className="block text-[10px] font-semibold uppercase tracking-wide text-warning">
                            {claim.followUpReason}
                          </span>
                        )}
                      </div>
                      <span className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-bold capitalize ${s.badge}`}>
                        {status}
                      </span>
                    </div>
                    <Separator />
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <div>
                        <span className="text-muted-foreground">DOS: </span>
                        {formatDateOrDash(claim.dateOfService)}
                      </div>
                      <div className="truncate">
                        <span className="text-muted-foreground">Insurance: </span>
                        {claim.insurance}
                      </div>
                      <div>
                        <span className="text-muted-foreground">CPT: </span>
                        {claim.cptCodes || '—'}
                      </div>
                      <div>
                        <span className="text-muted-foreground">Submitted: </span>
                        {formatDateOrDash(claim.claimSubmittedDate)}
                      </div>
                      <div className="font-medium text-foreground">
                        <span className="font-normal text-muted-foreground">Charged: </span>
                        {formatChargeAmount(claim.chargeAmount)}
                      </div>
                      <div className="font-medium text-foreground">
                        <span className="font-normal text-muted-foreground">Reimbursed: </span>
                        {formatReimbursement(claim.insuranceReimbursement)}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={(e) => handleResolve(e, claim.id)}
                      disabled={markResolved.isPending}
                      aria-label={`Mark claim for ${claim.patientName} as resolved`}
                      title="Mark as resolved and remove from follow-up list"
                      className="w-full h-7 text-xs"
                    >
                      ✓ Resolved
                    </Button>
                  </div>
                );
              })}
            </div>

            {/* Wide desktop: compact table */}
            <div className="hidden xl:block overflow-x-auto">
              <table className="w-full text-xs" data-testid="follow-up-table">
                <thead className="sticky top-0 bg-surface-2/70 backdrop-blur z-10">
                  <tr className="text-left text-[10px] font-semibold uppercase tracking-wide text-brand-text">
                    <th className={`${cell}`}>Patient</th>
                    <th className={`${cell}`}>DOS</th>
                    <th className={`${cell}`}>CPT</th>
                    <th className={`${cell}`}>Insurance</th>
                    {!compactColumns && <th className={`${cell}`}>Submitted</th>}
                    <th className={`${cell} text-right`}>Charged</th>
                    {!compactColumns && <th className={`${cell} text-right`}>Reimbursed</th>}
                    <th className={`${cell}`}>Status</th>
                    <th className={`${cell} text-right sticky right-0 bg-surface-2`}>Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {visibleClaims.map((claim) => {
                    const status = claim.claimStatus ?? 'submitted';
                    const s = getFollowUpRowStyle(status);
                    return (
                      <tr
                        key={claim.id}
                        onClick={() => onSelectPatient(claim.patientId)}
                        className={`cursor-pointer transition-colors ${s.row}`}
                      >
                        <td className={`${cell} font-medium text-brand-text whitespace-nowrap ${compactColumns ? 'max-w-[150px]' : 'max-w-[160px]'} truncate`}>
                          {claim.patientName}
                          {claim.followUpReason && (
                            <span title={claim.followUpReason} className="block truncate text-[10px] font-semibold uppercase tracking-wide text-warning">
                              {claim.followUpReason}
                            </span>
                          )}
                        </td>
                        <td className={`${cell} whitespace-nowrap text-muted-foreground`}>
                          {formatDateOrDash(claim.dateOfService)}
                        </td>
                        <td className={`${cell} whitespace-nowrap text-muted-foreground`}>{claim.cptCodes || '—'}</td>
                        <td className={`${cell} whitespace-nowrap text-muted-foreground ${compactColumns ? 'max-w-[120px]' : 'max-w-[140px]'} truncate`} title={claim.insurance ?? undefined}>{claim.insurance}</td>
                        {!compactColumns && (
                        <td className={`${cell} whitespace-nowrap text-muted-foreground`}>
                          {formatDateOrDash(claim.claimSubmittedDate)}
                        </td>
                        )}
                        <td className={`${cell} whitespace-nowrap text-right font-medium text-foreground`}>
                          {formatChargeAmount(claim.chargeAmount)}
                        </td>
                        {!compactColumns && (
                        <td className={`${cell} whitespace-nowrap text-right font-medium text-foreground`}>
                          {formatReimbursement(claim.insuranceReimbursement)}
                        </td>
                        )}
                        <td className={`${cell} whitespace-nowrap`}>
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold capitalize ${s.badge}`}>{status}</span>
                        </td>
                        <td className={`${cell} whitespace-nowrap text-right sticky right-0 bg-card/95 shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.15)]`}>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={(e) => handleResolve(e, claim.id)}
                            disabled={markResolved.isPending}
                            aria-label={`Mark claim for ${claim.patientName} as resolved`}
                            title="Mark as resolved and remove from follow-up list"
                            className="h-7 px-2 text-xs"
                          >
                            ✓ Resolved
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
