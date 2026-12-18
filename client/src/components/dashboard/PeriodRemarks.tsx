import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { trpc } from '@/lib/trpc';
import { Button } from '@/components/ui/button';

export function PeriodRemarks({ patientId, period }: { patientId: string; period: number }) {
  const utils = trpc.useUtils();
  const { data = [] } = trpc.patientWorkflows.periodRemarks.useQuery({ patientId });
  const saved = data.find(row => row.auth_period === period)?.other_remarks ?? '';
  const [remarks, setRemarks] = useState(saved);
  useEffect(() => setRemarks(saved), [saved, patientId, period]);
  const save = trpc.patientWorkflows.savePeriodRemarks.useMutation({
    onSuccess: async () => { await utils.patientWorkflows.periodRemarks.invalidate({ patientId }); toast.success('Other Remarks saved'); },
    onError: error => toast.error(error.message),
  });
  return <div className="border-t px-6 py-4 space-y-2">
    <label className="block text-sm font-semibold" htmlFor={`period-remarks-${period}`}>Other Remarks — Period {period}</label>
    <textarea id={`period-remarks-${period}`} className="w-full min-h-20 rounded-md border p-2 text-sm" value={remarks} onChange={e => setRemarks(e.target.value)} maxLength={5000} />
    <Button size="sm" disabled={save.isPending || remarks === saved} onClick={() => save.mutate({ patientId, period, remarks })}>Save Other Remarks</Button>
  </div>;
}
