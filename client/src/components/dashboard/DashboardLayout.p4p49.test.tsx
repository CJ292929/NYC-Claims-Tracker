// @vitest-environment jsdom
/**
 * P4-P49 (presentation only): compact KPI cards keep their links, compact
 * alert rows keep the same Mark Requested / Hold handlers, Bulk Upload
 * renders both the PDF and the CSV sections, and the shared Dialog applies
 * the "wide" size class.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const h = vi.hoisted(() => ({ alerts: [] as any[], markCalls: [] as any[] }));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/trpc", () => {
  const noop = () => {};
  const mutation = { useMutation: () => ({ mutate: noop, isPending: false }) };
  return {
    trpc: {
      useUtils: () => ({
        visits: { authAlerts: { invalidate: noop }, listByPatient: { invalidate: noop }, completedPatientIds: { invalidate: noop } },
        patients: { list: { invalidate: noop } },
        claims: { periodsForPatient: { invalidate: noop } },
      }),
      insurance: { list: { useQuery: () => ({ data: [] }) } },
      visits: {
        authAlerts: { useQuery: () => ({ data: h.alerts, isLoading: false, error: null }) },
        markAsRequested: { useMutation: () => ({ mutate: (v: unknown) => h.markCalls.push(v), isPending: false }) },
        approveAuthorization: mutation,
        holdAuthorizationRequest: mutation,
      },
    },
  };
});

import { MetricCard } from "./MetricCard";
import { AuthAlertPanel } from "./AuthAlertPanel";
import { ClaimBulkUploadPanel } from "@/components/claims/ClaimBulkUploadPanel";
import { Dialog, DialogContent, DialogTitle, DIALOG_SIZE_CLASS } from "@/components/ui/dialog";

const alert = (name: string, over: Record<string, unknown> = {}) => ({
  patientId: name, patientName: name, insurance: "Aetna", sessionsAuthorized: 4, sessionsRemaining: 0,
  authStatus: "approved", dateAshSubmitted: null, urgency: "exhausted", authValidUntil: null, authExpiryWarning: false,
  authPeriod: 2, latestAuthPeriod: 2, periodExpired: false, unusedExpiredSessions: 0, isActive: true, hold: null, ...over,
});

afterEach(() => { cleanup(); h.alerts = []; h.markCalls = []; });

describe("P4-P49 compact dashboard layout", () => {
  it("KPI card keeps its link target and value", () => {
    render(<MetricCard label="Authorization Attention" value={34} sub="Needs action, all insurances" tone="destructive" href="/authorizations/attention" />);
    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toBe("/authorizations/attention");
    expect(link.getAttribute("aria-label")).toBe("Authorization Attention: 34 — Needs action, all insurances. Open list");
    expect(screen.getByText("34")).toBeTruthy();
  });

  it("compact alert row calls the same Mark Requested and Hold handlers", () => {
    h.alerts = [alert("Demo, Row")];
    const onSelect = vi.fn();
    render(<AuthAlertPanel onSelectPatient={onSelect} />);
    expect(screen.getAllByTestId("auth-alert-row")).toHaveLength(1);
    expect(screen.getByText("0 left")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Mark Requested/ }));
    expect(h.markCalls).toEqual([{ patientId: "Demo, Row" }]);
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Hold Request/ }));
    expect(screen.getByText("Hold Request for Authorization")).toBeTruthy();

    fireEvent.click(screen.getByText("Demo, Row"));
    expect(onSelect).toHaveBeenCalledWith("Demo, Row");
  });

  it("pending authorization keeps Approved / Re-request in the compact row", () => {
    h.alerts = [alert("Demo, Pending", { authStatus: "pending", urgency: "pending" })];
    render(<AuthAlertPanel onSelectPatient={() => {}} />);
    expect(screen.getByRole("button", { name: /Approved/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Re-request/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Mark Requested/ })).toBeNull();
  });

  it("Bulk Upload panel renders both PDF and CSV sections side by side from lg", () => {
    render(<ClaimBulkUploadPanel kind="cms1500" onPdfs={() => {}} onCsv={() => {}} />);
    expect(screen.getByTestId("claim-bulk-pdf-section-cms1500").textContent).toContain("Upload PDFs");
    expect(screen.getByTestId("claim-bulk-csv-section-cms1500").textContent).toMatch(/Or import a CSV/i);
    expect(screen.getByTestId("claim-bulk-columns-cms1500").className).toContain("lg:grid-cols-2");
  });

  it("Dialog size='wide' applies the wide class; default does not", () => {
    render(
      <Dialog open>
        <DialogContent size="wide"><DialogTitle>Wide</DialogTitle></DialogContent>
      </Dialog>,
    );
    const wide = document.querySelector('[data-slot="dialog-content"]')!;
    expect(wide.getAttribute("data-size")).toBe("wide");
    expect(wide.className).toContain("sm:max-w-[min(1100px,92vw)]");
    expect(wide.className).toContain("max-h-[88vh]");
    expect(DIALOG_SIZE_CLASS.default).toBe("");
  });
  it("Dialog size='medium' applies min(720px, 92vw), 88vh and internal scroll", () => {
    render(
      <Dialog open>
        <DialogContent size="medium"><DialogTitle>Medium</DialogTitle></DialogContent>
      </Dialog>,
    );
    const el = document.querySelector('[data-slot="dialog-content"]')!;
    expect(el.getAttribute("data-size")).toBe("medium");
    expect(el.className).toContain("sm:max-w-[min(720px,92vw)]");
    expect(el.className).toContain("max-h-[88vh]");
    expect(el.className).toContain("overflow-y-auto");
    expect(el.className).not.toContain("1100px");
  });

  it("Move / Add Missing Session / Approve use medium; Bulk Upload and ClaimImportDialog stay wide (P4-P49B)", () => {
    const src = (rel: string) => readFileSync(resolve(__dirname, rel), "utf8");
    for (const f of ["./MoveVisitPeriodDialog.tsx", "./AddMissingSessionDialog.tsx", "./AuthorizationActions.tsx"]) {
      expect(src(f)).toContain('<DialogContent size="medium"');
      expect(src(f)).not.toContain('size="wide"');
    }
    expect(src("../../pages/Dashboard.tsx")).toMatch(/<DialogContent size="wide" className="bg-white">\s*<DialogHeader>\s*<DialogTitle className="text-brand-blue">Bulk Upload/);
    const imp = src("../claims/ClaimImportDialog.tsx");
    expect(imp).toContain('size="wide"');
    expect(imp).toContain("sm:max-w-[min(1152px,92vw)]");
  });

  it("KPI label wraps to 2 lines instead of truncating; card fills the row height", () => {
    render(<MetricCard label="Pending Authorization Request" value={3} sub="On hold — request deferred" tone="gold" href="/authorizations/on-hold" />);
    const label = screen.getByTestId("metric-card-label");
    expect(label.textContent).toBe("Pending Authorization Request");
    expect(label.className).toContain("line-clamp-2");
    expect(label.className).toContain("max-sm:line-clamp-3");
    expect(label.className).not.toContain("truncate");
    expect(screen.getByRole("link").className).toContain("h-full");
  });
});
