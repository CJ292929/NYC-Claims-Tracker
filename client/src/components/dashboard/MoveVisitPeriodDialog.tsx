import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "sonner";

type Visit = { id: string; authPeriod: number | null; dateOfService: unknown };
const serviceDate = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);

export function MoveVisitPeriodDialog({ patientId, period, visits }: { patientId: string; period: number; visits: Visit[] }) {
  const [open, setOpen] = useState(false);
  const [visitId, setVisitId] = useState("");
  const [destination, setDestination] = useState("");
  const utils = trpc.useUtils();
  const claims = trpc.claims.getByPatientAndPeriod.useQuery({ patientId, authPeriod: period }, { enabled: open });
  const dated = visits.filter(v => v.authPeriod === period && v.dateOfService);
  const selected = dated.find(v => v.id === visitId);
  const date = selected ? serviceDate(selected.dateOfService) : "";
  const linked = claims.data?.filter(c => c.dateOfService && serviceDate(c.dateOfService) === date) ?? [];
  const mutation = trpc.visits.moveToPeriod.useMutation({
    onSuccess: async () => {
      await utils.invalidate();
      setOpen(false);
      toast.success("Visit and linked claims moved. Both periods refreshed.");
    },
    onError: error => toast.error(error.message),
  });
  if (!dated.length || new Set(visits.map(v => v.authPeriod)).size < 2) return null;
  return <>
    <Button variant="outline" className="mb-3" onClick={() => { setVisitId(""); setDestination(""); setOpen(true); }}>Move to another period</Button>
    <Dialog open={open} onOpenChange={next => { if (!mutation.isPending) setOpen(next); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>Move to another period</DialogTitle></DialogHeader>
        <p>Source: Period {period}. The visit and every linked claim line move together.</p>
        <label>Date of Service
          <select aria-label="Date of Service to move" className="w-full border rounded p-2" value={visitId} disabled={mutation.isPending} onChange={e => setVisitId(e.target.value)}>
            <option value="">Choose service date…</option>
            {dated.map(v => <option key={v.id} value={v.id}>{serviceDate(v.dateOfService)}</option>)}
          </select>
        </label>
        <label>Destination period
          <select aria-label="Destination period" className="w-full border rounded p-2" value={destination} disabled={mutation.isPending} onChange={e => setDestination(e.target.value)}>
            <option value="">Choose period…</option>
            {Array.from(new Set(visits.map(v => v.authPeriod))).filter(p => p != null && p !== period).sort((a, b) => a! - b!).map(p => <option key={p} value={p!}>Period {p}</option>)}
          </select>
        </label>
        {selected && <div className="space-y-2 text-sm">
          <p>{date}: Period {period} → {destination ? `Period ${destination}` : "choose destination"}</p>
          <p>Linked claims ({linked.length})</p>
          {claims.isFetching ? <p>Loading claims…</p> : claims.isError ? <p role="alert">Could not load linked claims. Close and retry.</p> : linked.map(c => <div key={c.id} className="break-all border rounded p-2">
            <p>{c.cptCodes || "No CPT"} · Claim {c.id}</p>
            <p>Charge: {c.chargeAmount ?? "—"} · Posted reimbursement: {c.insuranceReimbursement ?? "—"} · Payment: {c.paymentReceived ?? "—"}</p>
          </div>)}
          <p>Service date, billing details and posted payments are preserved. Other service dates stay in their periods.</p>
        </div>}
        {mutation.error && <p role="alert" className="text-red-700">{mutation.error.message}</p>}
        <Button disabled={!selected || !destination || !claims.data || claims.isFetching || claims.isError || mutation.isPending} onClick={() => mutation.mutate({
          patientId, visitId, sourcePeriod: period, destinationPeriod: Number(destination), dateOfService: date, claimIds: linked.map(c => c.id),
        })}>{mutation.isPending ? "Moving…" : "Confirm move"}</Button>
      </DialogContent>
    </Dialog>
  </>;
}
