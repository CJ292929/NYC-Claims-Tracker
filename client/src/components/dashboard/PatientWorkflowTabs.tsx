import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { trpc } from '@/lib/trpc';
import { formatCalendarDate, formatTimestamp } from '@/lib/date';
import { insurerMatchValues, normalizeInsurerName } from '@shared/insuranceCatalog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

function useChoices() {
  const { data: patients = [] } = trpc.patients.list.useQuery();
  const { data: insurers = [] } = trpc.insurance.list.useQuery();
  const { data: staff = [] } = trpc.patientWorkflows.staffChoices.useQuery();
  return { patients, insurers: insurers.filter(i => i.isActive), staff };
}
function Choice({ label, value, onChange, options, required = false }: {
  label: string; value: string; onChange: (v: string) => void; options: { id: string; name: string }[]; required?: boolean;
}) {
  return <label className="block text-sm">{label}<select className="mt-1 w-full rounded-md border bg-white p-2" value={value} onChange={e => onChange(e.target.value)} required={required}>
    <option value="">Select {label}</option>{options.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
  </select></label>;
}
function Field({ label, value, onChange, type = 'text', required = false }: { label: string; value: string; onChange: (v: string) => void; type?: string; required?: boolean }) {
  return <label className="block text-sm">{label}<Input className="mt-1" type={type} value={value} onChange={e => onChange(e.target.value)} required={required} /></label>;
}
function Remarks({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return <label className="block text-sm">Remarks<textarea className="mt-1 w-full min-h-20 rounded-md border p-2" value={value} onChange={e => onChange(e.target.value)} maxLength={5000} /></label>;
}
function errorToast(error: { message: string }) { toast.error(error.message); }

export function MedicalNecessityTab() {
  const { patients, insurers, staff } = useChoices();
  const utils = trpc.useUtils();
  const [filterInsurance, setFilterInsurance] = useState('');
  const [filterDate, setFilterDate] = useState('');
  const { data: rows = [] } = trpc.patientWorkflows.letters.useQuery({ insuranceId: filterInsurance || undefined, createdDate: filterDate || undefined });
  const [id, setId] = useState<string>();
  const [patientId, setPatientId] = useState(''); const [insuranceId, setInsuranceId] = useState('');
  const [dateOfService, setDateOfService] = useState(''); const [deadline, setDeadline] = useState('');
  const [vaAssigned, setVaAssigned] = useState(''); const [status, setStatus] = useState<'Not Started' | 'Draft' | 'Sent'>('Not Started');
  const [logged, setLogged] = useState(false); const [remarks, setRemarks] = useState(''); const [file, setFile] = useState<File | null>(null);
  const upload = trpc.patientWorkflows.uploadLetterAttachment.useMutation();
  const save = trpc.patientWorkflows.saveLetter.useMutation();
  function edit(r: (typeof rows)[number]) {
    setId(r.id); setPatientId(r.patient_id); setInsuranceId(r.insurance_id); setDateOfService(r.date_of_service);
    setDeadline(r.deadline); setVaAssigned(r.va_assigned ?? ''); setStatus(r.status); setLogged(r.logged_in_fax_tracker); setRemarks(r.remarks); setFile(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function reset() { setId(undefined); setPatientId(''); setInsuranceId(''); setDateOfService(''); setDeadline(''); setVaAssigned(''); setStatus('Not Started'); setLogged(false); setRemarks(''); setFile(null); }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!id && !file) { toast.error('Attach a file to the letter'); return; }
    if (file && (!['application/pdf', 'image/png', 'image/jpeg'].includes(file.type) || file.size > 10_485_760)) {
      toast.error('Choose a PDF, PNG or JPEG attachment up to 10 MB'); return;
    }
    try {
      const result = await save.mutateAsync({ id, patientId, insuranceId, dateOfService, deadline, vaAssigned, status, loggedInFaxTracker: logged, remarks });
      setId(result.id);
      if (file) {
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = reject; reader.readAsDataURL(file);
        });
        await upload.mutateAsync({ id: result.id, name: file.name, contentType: file.type as 'application/pdf' | 'image/png' | 'image/jpeg', base64 });
      }
      await utils.patientWorkflows.letters.invalidate(); reset(); toast.success('Letter saved');
    } catch (error) { errorToast(error as Error); }
  }
  async function openAttachment(recordId: string) {
    const tab = window.open('', '_blank');
    try { const result = await utils.client.patientWorkflows.letterAttachment.query({ id: recordId }); if (tab) tab.location.href = result.url; else window.location.assign(result.url); }
    catch (error) { tab?.close(); errorToast(error as Error); }
  }
  return <div className="space-y-6 p-4 md:p-6">
    <Card><CardHeader><CardTitle>{id ? 'Edit' : 'New'} Letter of Medical Necessity</CardTitle></CardHeader><CardContent>
      <form onSubmit={submit} className="grid gap-4 md:grid-cols-2">
        <Choice label="Patient Name" value={patientId} onChange={setPatientId} options={patients.map(p => ({ id: p.id, name: p.name }))} required />
        <Choice label="Insurance Company" value={insuranceId} onChange={setInsuranceId} options={insurers} required />
        <Field label="Date of Service" value={dateOfService} onChange={setDateOfService} type="date" required />
        <Field label="Deadline" value={deadline} onChange={setDeadline} type="date" required />
        <Choice label="VA Assigned" value={vaAssigned} onChange={setVaAssigned} options={staff} required />
        <label className="block text-sm">Status<select className="mt-1 w-full rounded-md border p-2" value={status} onChange={e => setStatus(e.target.value as typeof status)}><option>Not Started</option><option>Draft</option><option>Sent</option></select></label>
        <label className="block text-sm">File attachment (PDF, PNG or JPEG; max 10 MB)<Input className="mt-1" type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={e => setFile(e.target.files?.[0] ?? null)} /></label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={logged} onChange={e => setLogged(e.target.checked)} />Logged in Fax Tracker? Yes</label>
        <div className="md:col-span-2"><Remarks value={remarks} onChange={setRemarks} /></div>
        <div className="flex gap-2"><Button disabled={save.isPending || upload.isPending}>Save</Button>{id && <Button type="button" variant="outline" onClick={reset}>New record</Button>}</div>
      </form>
    </CardContent></Card>
    <Card><CardHeader><CardTitle>Letters</CardTitle></CardHeader><CardContent className="space-y-4">
      <div className="grid gap-3 md:grid-cols-2"><Choice label="Filter by Insurance Company" value={filterInsurance} onChange={setFilterInsurance} options={insurers} /><Field label="Filter by Date Created" value={filterDate} onChange={setFilterDate} type="date" /></div>
      <div className="space-y-2">{rows.map(r => <div key={r.id} className="rounded-md border p-3 text-sm flex flex-wrap justify-between gap-3">
        <div><strong>{r.patients?.name}</strong> · {r.insurer_catalog?.name} · {r.status}<div>Created {formatCalendarDate(r.created_at)} by {r.created_by} · Status updated {formatTimestamp(r.status_updated_at)}</div><div>Last updated by {r.last_updated_by} · VA {r.clinic_users?.name || r.clinic_users?.username || 'Unassigned'} · Fax Tracker: {r.logged_in_fax_tracker ? 'Yes' : 'No'}</div><div>Service {formatCalendarDate(r.date_of_service)} · Deadline {formatCalendarDate(r.deadline)}</div></div>
        <div className="flex gap-2"><Button size="sm" variant="outline" onClick={() => edit(r)}>Edit</Button>{r.attachment_path && <Button size="sm" variant="outline" onClick={() => openAttachment(r.id)}>Open attachment</Button>}</div>
      </div>)}{rows.length === 0 && <p>No records found.</p>}</div>
    </CardContent></Card>
  </div>;
}

export function PriorAuthorizationTab() {
  const { patients, insurers, staff } = useChoices(); const utils = trpc.useUtils();
  const { data: rows = [] } = trpc.patientWorkflows.priorAuthorizations.useQuery();
  const [id, setId] = useState<string>(); const [patientId, setPatientId] = useState(''); const [insuranceId, setInsuranceId] = useState('');
  const [initialEvaluationDate, setDate] = useState(''); const [timeline, setTimeline] = useState<'Before First Session' | 'Within 24 Hours After First Session' | 'Other'>('Before First Session');
  const [otherExplanation, setExplanation] = useState(''); const [status, setStatus] = useState<'Not Started' | 'Requested' | 'Approved'>('Not Started');
  const [vaAssigned, setVaAssigned] = useState(''); const [remarks, setRemarks] = useState('');
  const save = trpc.patientWorkflows.savePriorAuthorization.useMutation();
  function edit(r: (typeof rows)[number]) { setId(r.id); setPatientId(r.patient_id); setInsuranceId(r.insurance_id); setDate(r.initial_evaluation_date); setTimeline(r.timeline); setExplanation(r.other_explanation); setStatus(r.status); setVaAssigned(r.va_assigned ?? ''); setRemarks(r.remarks); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  function reset() { setId(undefined); setPatientId(''); setInsuranceId(''); setDate(''); setTimeline('Before First Session'); setExplanation(''); setStatus('Not Started'); setVaAssigned(''); setRemarks(''); }
  async function submit(e: FormEvent) { e.preventDefault(); try { await save.mutateAsync({ id, patientId, insuranceId, initialEvaluationDate, timeline, otherExplanation, status, vaAssigned, remarks }); await utils.patientWorkflows.priorAuthorizations.invalidate(); reset(); toast.success('Prior authorization tracking saved'); } catch (error) { errorToast(error as Error); } }
  return <div className="space-y-6 p-4 md:p-6"><Card><CardHeader><CardTitle>{id ? 'Edit' : 'New'} Prior Authorization</CardTitle></CardHeader><CardContent>
    <form className="grid gap-4 md:grid-cols-2" onSubmit={submit}>
      <Choice label="Patient Name" value={patientId} onChange={setPatientId} options={patients.map(p => ({ id: p.id, name: p.name }))} required />
      <Choice label="Insurance" value={insuranceId} onChange={setInsuranceId} options={insurers} required />
      <Field label="Date of Initial Evaluation" type="date" value={initialEvaluationDate} onChange={setDate} required />
      <label className="block text-sm">Prior Authorization Timeline<select className="mt-1 w-full rounded-md border p-2" value={timeline} onChange={e => setTimeline(e.target.value as typeof timeline)}><option>Before First Session</option><option>Within 24 Hours After First Session</option><option>Other</option></select></label>
      {timeline === 'Other' && <Field label="Other explanation" value={otherExplanation} onChange={setExplanation} required />}
      <label className="block text-sm">Prior Authorization Status<select className="mt-1 w-full rounded-md border p-2" value={status} onChange={e => setStatus(e.target.value as typeof status)}><option>Not Started</option><option>Requested</option><option>Approved</option></select></label>
      <Choice label="VA Assigned" value={vaAssigned} onChange={setVaAssigned} options={staff} required />
      <div className="md:col-span-2"><Remarks value={remarks} onChange={setRemarks} /></div>
      <div className="flex gap-2"><Button disabled={save.isPending}>Save</Button>{id && <Button type="button" variant="outline" onClick={reset}>New record</Button>}</div>
    </form>
  </CardContent></Card><Card><CardHeader><CardTitle>Prior Authorization Records</CardTitle></CardHeader><CardContent className="space-y-2">
    {rows.map(r => <div key={r.id} className="rounded-md border p-3 text-sm flex flex-wrap justify-between gap-3"><div><strong>{r.patients?.name}</strong> · {r.insurer_catalog?.name} · {r.status}<div>{r.timeline}{r.timeline === 'Other' ? `: ${r.other_explanation}` : ''}</div><div>Initial evaluation {formatCalendarDate(r.initial_evaluation_date)} · VA {r.clinic_users?.name || r.clinic_users?.username || 'Unassigned'}</div><div>Created by {r.created_by} · Last updated by {r.last_updated_by}</div><div>{r.remarks}</div></div><Button size="sm" variant="outline" onClick={() => edit(r)}>Edit</Button></div>)}
    {rows.length === 0 && <p>No records found.</p>}
  </CardContent></Card></div>;
}

function TrackingRemarks({ id, initial }: { id: string; initial: string }) {
  const [value, setValue] = useState(initial);
  useEffect(() => setValue(initial), [initial, id]);
  const utils = trpc.useUtils();
  const update = trpc.patientWorkflows.updateTracking.useMutation({ onSuccess: () => { utils.patientWorkflows.tracking.invalidate(); toast.success('Remarks saved'); }, onError: errorToast });
  return <div className="flex gap-1"><Input aria-label="Tracking Remarks" value={value} onChange={e => setValue(e.target.value)} maxLength={5000} /><Button size="sm" variant="outline" disabled={update.isPending || value === initial} onClick={() => update.mutate({ id, remarks: value })}>Save</Button></div>;
}

export function PatientTrackingTab() {
  const { patients, insurers } = useChoices();
  const [insuranceId, setInsuranceId] = useState(''); const [patientId, setPatientId] = useState('');
  const utils = trpc.useUtils();
  const { data: fetched = [] } = trpc.patientWorkflows.tracking.useQuery({ insuranceId }, { enabled: !!insuranceId, retry: false });
  const [rows, setRows] = useState(fetched); const [dragged, setDragged] = useState<string | null>(null);
  useEffect(() => setRows(fetched), [fetched, insuranceId]);
  const add = trpc.patientWorkflows.addTracking.useMutation({ onSuccess: () => { setPatientId(''); utils.patientWorkflows.tracking.invalidate(); }, onError: errorToast });
  const update = trpc.patientWorkflows.updateTracking.useMutation({ onSuccess: () => utils.patientWorkflows.tracking.invalidate(), onError: errorToast });
  const reorder = trpc.patientWorkflows.reorderTracking.useMutation();
  const selectedInsurer = insurers.find(i => i.id === insuranceId);
  const eligiblePatients = selectedInsurer ? patients.filter(p =>
    insurerMatchValues(selectedInsurer).some(name => normalizeInsurerName(name) === normalizeInsurerName(p.insurance))) : [];
  async function move(from: number, to: number) {
    if (!insuranceId || from === to || to < 0 || to >= rows.length) return;
    const before = rows;
    const next = [...rows]; const [item] = next.splice(from, 1); next.splice(to, 0, item);
    setRows(next);
    try { await reorder.mutateAsync({ insuranceId, ids: next.map(r => r.id) }); await utils.patientWorkflows.tracking.invalidate({ insuranceId }); }
    catch (error) { setRows(before); errorToast(error as Error); }
  }
  return <div className="space-y-6 p-4 md:p-6"><Card><CardHeader><CardTitle>Patient Tracking</CardTitle></CardHeader><CardContent className="space-y-4">
    <div className="grid gap-3 md:grid-cols-3"><Choice label="Insurance Company" value={insuranceId} onChange={v => { setInsuranceId(v); setPatientId(''); }} options={insurers} />
      <Choice label="Add Patient" value={patientId} onChange={setPatientId} options={eligiblePatients.map(p => ({ id: p.id, name: p.name }))} />
      <div className="flex items-end"><Button disabled={!insuranceId || !patientId || add.isPending} onClick={() => add.mutate({ insuranceId, patientId })}>Add patient</Button></div>
    </div>
    {!insuranceId ? <p>Select an insurance company to view your list.</p> : <div className="overflow-x-auto"><table className="w-full min-w-[700px] text-sm"><thead><tr className="border-b text-left"><th>Patient #</th><th>Patient Name</th><th>Latest Visit Date</th><th>Last Checked</th><th>Remarks</th></tr></thead><tbody>
      {rows.map((r, index) => <tr key={r.id} className="border-b" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); if (dragged) { const from = rows.findIndex(row => row.id === dragged); if (from >= 0) void move(from, index); setDragged(null); } }}>
        <td className="py-2 pr-3"><div className="flex items-center gap-1"><button type="button" draggable aria-label={`Drag ${r.patients?.name || 'patient'} to reorder`} title="Drag to reorder" className="cursor-grab rounded border px-2 py-1" onDragStart={() => setDragged(r.id)} onDragEnd={() => setDragged(null)}>☰</button><span>{index + 1}</span><button type="button" aria-label={`Move ${r.patients?.name || 'patient'} up`} disabled={index === 0 || reorder.isPending} onClick={() => move(index, index - 1)}>↑</button><button type="button" aria-label={`Move ${r.patients?.name || 'patient'} down`} disabled={index === rows.length - 1 || reorder.isPending} onClick={() => move(index, index + 1)}>↓</button></div></td>
        <td className="pr-3">{r.patients?.name}</td><td className="pr-3">{r.latest_visit_date ? formatCalendarDate(r.latest_visit_date) : ''}</td>
        <td className="pr-3">{r.last_checked_at ? formatTimestamp(r.last_checked_at) : ''}<Button size="sm" variant="outline" className="ml-2" onClick={() => update.mutate({ id: r.id, markChecked: true })}>Mark checked</Button></td>
        <td><TrackingRemarks id={r.id} initial={r.remarks} /></td>
      </tr>)}</tbody></table>{rows.length === 0 && <p className="py-4">No patients in this list.</p>}</div>}
  </CardContent></Card></div>;
}
