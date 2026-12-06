import { useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "sonner";
import { laterVisitsInPeriod, linkedClaimsForDate, serviceDate } from "@shared/moveVisitClaims";

type Visit = { id: string; authPeriod: number | null; dateOfService: unknown };
type Scope = "" | "only" | "tail";

export function MoveVisitPeriodDialog({ patientId, period, visits }: { patientId: string; period: number; visits: Visit[] }) {
  const [open, setOpen] = useState(false);
  const [visitId, setVisitId] = useState("");
  const [destination, setDestination] = useState("");
  const [scope, setScope] = useState<Scope>("");
  const submitting = useRef(false);
  const utils = trpc.useUtils();
  const claims = trpc.claims.getByPatientAndPeriod.useQuery({ patientId, authPeriod: period }, { enabled: open });
  const dated = visits.filter(v => v.authPeriod === period && v.dateOfService);
  const selected = dated.find(v => v.id === visitId);
  const date = selected ? serviceDate(selected.dateOfService) : "";
  // Server rows are snake_case (raw claims_records); see shared/moveVisitClaims.ts.
  const linked = linkedClaimsForDate(claims.data, date);
  // P4-P45: later visits in this period can move together with the selected one.
  const later = laterVisitsInPeriod(visits, period, date).map(v => {
    const d = serviceDate(v.dateOfService);
    return { id: v.id, date: d, claims: linkedClaimsForDate(claims.data, d) };
  });
  const tail = later.length > 0 && scope === "tail";
  const batch = [{ id: visitId, date, claims: linked }, ...(tail ? later : [])].sort((a, b) => a.date.localeCompare(b.date));
  const totalLines = batch.reduce((n, v) => n + v.claims.length, 0);
  const mutation = trpc.visits.moveToPeriod.useMutation({
    onSuccess: async data => {
      await utils.invalidate();
      setOpen(false);
      const n = data?.moved?.length ?? 1;
      toast.success(n > 1 ? `${n} visits and their linked claims moved. Both periods refreshed.` : "Visit and linked claims moved. Both periods refreshed.");
    },
    onError: error => toast.error(error.message),
    onSettled: () => { submitting.current = false; },
  });
  if (!dated.length || new Set(visits.map(v => v.authPeriod)).size < 2) return null;
  const busy = mutation.isPending;
  const reset = () => { if (mutation.error) mutation.reset(); };
  const confirm = () => {
    if (submitting.current || busy) return;
    submitting.current = true;
    mutation.mutate({
      patientId, visitId, sourcePeriod: period, destinationPeriod: Number(destination), dateOfService: date, claimIds: linked.map(c => c.id),
      ...(tail ? { includeLater: true, laterVisits: later.map(v => ({ visitId: v.id, dateOfService: v.date, claimIds: v.claims.map(c => c.id) })) } : {}),
    });
  };
  return <>
    <Button variant="outline" className="mb-3" onClick={() => { setVisitId(""); setDestination(""); setScope(""); reset(); setOpen(true); }}>Move to another period</Button>
    <Dialog open={open} onOpenChange={next => { if (!busy) setOpen(next); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>Move to another period</DialogTitle></DialogHeader>
        <p>Source: Period {period}. Each visit and every linked claim line move together.</p>
        <label>Date of Service
          <select aria-label="Date of Service to move" className="w-full border rounded p-2" value={visitId} disabled={busy} onChange={e => { reset(); setScope(""); setVisitId(e.target.value); }}>
            <option value="">Choose service date…</option>
            {dated.map(v => <option key={v.id} value={v.id}>{serviceDate(v.dateOfService)}</option>)}
          </select>
        </label>
        <label>Destination period
          <select aria-label="Destination period" className="w-full border rounded p-2" value={destination} disabled={busy} onChange={e => { reset(); setDestination(e.target.value); }}>
            <option value="">Choose period…</option>
            {Array.from(new Set(visits.map(v => v.authPeriod))).filter(p => p != null && p !== period).sort((a, b) => a! - b!).map(p => <option key={p} value={p!}>Period {p}</option>)}
          </select>
        </label>
        {selected && later.length > 0 && <fieldset className="space-y-1 text-sm" disabled={busy}>
          <legend>Period {period} has {later.length} later visit{later.length === 1 ? "" : "s"}. What should move?</legend>
          <label className="flex gap-2"><input type="radio" name="move-scope" checked={scope === "only"} onChange={() => { reset(); setScope("only"); }} />Only this visit</label>
          <label className="flex gap-2"><input type="radio" name="move-scope" checked={scope === "tail"} onChange={() => { reset(); setScope("tail"); }} />This visit and all later visits ({later.length + 1})</label>
        </fieldset>}
        {selected && tail && <div className="space-y-1 text-sm" data-testid="tail-list">
          <p>{batch.length} visits: Period {period} → {destination ? `Period ${destination}` : "choose destination"}</p>
          <ul className="list-disc pl-5">
            {batch.map(v => <li key={v.id}>{v.date} · {v.claims.length} linked claim{v.claims.length === 1 ? "" : "s"}</li>)}
          </ul>
          <p>Total claim lines: {totalLines}</p>
        </div>}
        {selected && !tail && <div className="space-y-2 text-sm">
          <p>{date}: Period {period} → {destination ? `Period ${destination}` : "choose destination"}</p>
          <p>Linked claims ({linked.length})</p>
          {claims.isFetching ? <p>Loading claims…</p> : claims.isError ? <p role="alert">Could not load linked claims. Close and retry.</p> : linked.map(c => <div key={c.id} className="break-all border rounded p-2">
            <p>{c.cpt_codes || "No CPT"} · Claim {c.id}</p>
            <p>Charge: {c.charge_amount ?? "—"} · Posted reimbursement: {c.insurance_reimbursement ?? "—"} · Payment: {c.payment_received ?? "—"}</p>
          </div>)}
        </div>}
        {selected && <p className="text-sm">Service dates, billing details and posted payments are preserved. Other service dates stay in their periods.</p>}
        {mutation.error && <p role="alert" className="text-red-700">{mutation.error.message}</p>}
        <Button disabled={!selected || !destination || (later.length > 0 && !scope) || !claims.data || claims.isFetching || claims.isError || busy} onClick={confirm}>
          {busy ? "Moving…" : tail ? `Confirm move of ${batch.length} visits` : "Confirm move"}
        </Button>
      </DialogContent>
    </Dialog>
  </>;
}
