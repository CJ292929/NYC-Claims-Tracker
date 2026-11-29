// @vitest-environment jsdom
/**
 * P4-P31: Mark Expired / reviewed Restore on one authorization period card.
 * The server procedure is mocked; the period-scoped write and its audit are
 * proven against real Postgres in server/expiredAuthorization.pg.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";

const h = vi.hoisted(() => {
  const invalidations: Array<[string, unknown]> = [];
  const inv = (name: string) => (arg?: unknown) => { invalidations.push([name, arg]); };
  return {
    invalidations,
    utils: {
      visits: {
        authAlerts: { invalidate: inv("authAlerts") }, listByPatient: { invalidate: inv("listByPatient") }, completedPatientIds: { invalidate: inv("completedPatientIds") },
        restoreOptions: { invalidate: inv("restoreOptions") }, historyForPatient: { invalidate: inv("historyForPatient") },
      },
      patients: { list: { invalidate: inv("patients.list") } },
      claims: { periodsForPatient: { invalidate: inv("periodsForPatient") }, getByPatientAndPeriod: { invalidate: inv("claims") } },
    },
    expire: { opts: null as any, inputs: [] as any[] },
    voidRestore: { opts: null as any, inputs: [] as any[] },
    voidOnly: { opts: null as any, inputs: [] as any[] },
    options: { data: undefined as any, isLoading: false, isError: false, queries: [] as any[] },
  };
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => h.utils,
    visits: {
      setPeriodExpired: {
        useMutation: (opts: any) => {
          h.expire.opts = opts;
          return { mutate: (input: any) => h.expire.inputs.push(input), isPending: false };
        },
      },
      voidPeriodAndRestore: {
        useMutation: (opts: any) => {
          h.voidRestore.opts = opts;
          return { mutate: (input: any) => h.voidRestore.inputs.push(input), isPending: false };
        },
      },
      voidPeriod: {
        useMutation: (opts: any) => {
          h.voidOnly.opts = opts;
          return { mutate: (input: any) => h.voidOnly.inputs.push(input), isPending: false };
        },
      },
      restoreOptions: {
        useQuery: (input: any, opts: any) => {
          if (opts?.enabled) h.options.queries.push(input);
          return opts?.enabled ? h.options : { data: undefined, isLoading: false, isError: false };
        },
      },
    },
  },
}));

import { PeriodExpiryControl } from "./AuthorizationActions";

const PATIENT = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  h.invalidations.length = 0;
  h.expire.inputs.length = 0;
  h.voidRestore.inputs.length = 0;
  h.voidOnly.inputs.length = 0;
  h.options.queries.length = 0;
  h.options.data = undefined;
});

const unusedLatest = { authPeriod: 1, expired: true, laterPeriods: [2], canRestoreDirectly: false, historicalCapacity: 77,
  voidLatest: { period: 2, eligible: true, blockers: [], canRestoreAfterVoid: true } };
const inUseLatest = { ...unusedLatest, voidLatest: { period: 2, eligible: false, canRestoreAfterVoid: false,
  blockers: [{ code: "has_visits", message: "Period 2 already has 3 recorded visits." }] } };
afterEach(cleanup);

describe("PeriodExpiryControl", () => {
  it("asks for confirmation, explains counts are kept, then expires only that period", () => {
    render(<PeriodExpiryControl patientId={PATIENT} patientName="Synthetic Patient" period={2} expired={false} authorized={16} completed={13} hasLaterPeriod={false} />);
    fireEvent.click(screen.getByRole("button", { name: /mark expired/i }));
    expect(h.expire.inputs).toHaveLength(0);

    expect(screen.getByText(/Mark Authorization Period 2 Expired\?/)).toBeTruthy();
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Only Period 2");
    expect(dialog.textContent).toMatch(/Authorized stays 16 and completed stays 13/);
    expect(dialog.textContent).toMatch(/3 unused session\(s\) stay visible as history/);

    const confirm = screen.getAllByRole("button", { name: /mark expired/i }).at(-1)!;
    fireEvent.click(confirm);
    fireEvent.click(confirm); // double click: single-flight guard
    expect(h.expire.inputs).toEqual([{ patientId: PATIENT, authPeriod: 2, expired: true }]);

    act(() => {
      h.expire.opts.onSettled();
      h.expire.opts.onSuccess({ success: true, changed: 16 }, h.expire.inputs[0]);
    });
    expect(h.invalidations).toContainEqual(["authAlerts", undefined]);
    expect(h.invalidations).toContainEqual(["listByPatient", { patientId: PATIENT }]);
  });

  it("Restore shows the effect, requires a reason, and sends it", () => {
    render(<PeriodExpiryControl patientId={PATIENT} patientName="Synthetic Patient" period={2} expired authorized={16} completed={13} hasLaterPeriod={false} />);
    expect(screen.queryByRole("button", { name: /clear expired/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /restore period/i }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toMatch(/Session statuses, dates, counts, claims and amounts were never changed/);
    expect(dialog.textContent).toMatch(/3 session\(s\) become available again/);

    const confirm = screen.getAllByRole("button", { name: /restore period/i }).at(-1)! as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(h.expire.inputs).toHaveLength(0);

    fireEvent.change(screen.getByLabelText(/reason for restoring/i), { target: { value: "  Marked by mistake  " } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    expect(h.expire.inputs).toEqual([{ patientId: PATIENT, authPeriod: 2, expired: false, reason: "Marked by mistake" }]);
  });

  it("newer period in use: it is kept, the reasons are listed, and Add Missing Session is offered", () => {
    h.options.data = inUseLatest;
    const onAdd = vi.fn();
    render(<PeriodExpiryControl patientId={PATIENT} patientName="Synthetic Patient" period={1} expired authorized={100} completed={23} hasLaterPeriod onAddMissingSession={onAdd} />);
    fireEvent.click(screen.getByRole("button", { name: /restore period/i }));
    expect(h.options.queries).toContainEqual({ patientId: PATIENT, authPeriod: 1 });
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toMatch(/Period 2 is in use, so it is kept/);
    expect(dialog.textContent).toMatch(/Period 2 already has 3 recorded visits/);
    expect(dialog.textContent).toMatch(/77 of 100 session\(s\) can still be recorded/);
    expect(within(dialog).queryByRole("button", { name: /void/i })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /add missing session/i }));
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(h.expire.inputs).toHaveLength(0);
    expect(h.voidRestore.inputs).toHaveLength(0);
  });

  it("newer period unused: explains the change, needs a reason, then voids it and restores in one request", () => {
    h.options.data = unusedLatest;
    render(<PeriodExpiryControl patientId={PATIENT} patientName="Synthetic Patient" period={1} expired authorized={100} completed={23} hasLaterPeriod />);
    fireEvent.click(screen.getByRole("button", { name: /restore period/i }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toMatch(/Period 2 has no recorded visits, claim lines, holds/);
    expect(dialog.textContent).toMatch(/Period 1 becomes the current period again with 77 of 100/);
    expect(dialog.textContent).toMatch(/If either step fails, neither is saved/);
    const both = within(dialog).getByRole("button", { name: /void period 2 and restore period 1/i }) as HTMLButtonElement;
    expect(both.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/reason/i), { target: { value: " Period 2 approved twice " } });
    fireEvent.click(both);
    fireEvent.click(both); // single-flight
    expect(h.voidRestore.inputs).toEqual([{ patientId: PATIENT, voidPeriod: 2, restorePeriod: 1, reason: "Period 2 approved twice" }]);
    act(() => {
      h.voidRestore.opts.onSettled();
      h.voidRestore.opts.onSuccess({ voidedPeriod: 2, restoredPeriod: 1 });
    });
    expect(h.invalidations).toEqual(expect.arrayContaining([
      ["listByPatient", { patientId: PATIENT }], ["authAlerts", undefined], ["restoreOptions", { patientId: PATIENT }],
    ]));
  });

  it("newer period unused: Void only voids the newer period without restoring", () => {
    h.options.data = unusedLatest;
    render(<PeriodExpiryControl patientId={PATIENT} patientName="Synthetic Patient" period={1} expired authorized={100} completed={23} hasLaterPeriod />);
    fireEvent.click(screen.getByRole("button", { name: /restore period/i }));
    fireEvent.change(screen.getByLabelText(/reason/i), { target: { value: "duplicate" } });
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /void period 2 only/i }));
    expect(h.voidOnly.inputs).toEqual([{ patientId: PATIENT, authPeriod: 2, reason: "duplicate" }]);
    expect(h.voidRestore.inputs).toHaveLength(0);
    expect(h.expire.inputs).toHaveLength(0);
  });

  it("cancel writes nothing", () => {
    render(<PeriodExpiryControl patientId={PATIENT} patientName="Synthetic Patient" period={1} expired={false} authorized={4} completed={4} hasLaterPeriod={false} />);
    fireEvent.click(screen.getByRole("button", { name: /mark expired/i }));
    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    expect(h.expire.inputs).toHaveLength(0);
  });

  // The session Auth Status dropdown opens this same dialog (controlled mode)
  // instead of a copy, so both entry points behave identically.
  describe("controlled by the Auth Status dropdown", () => {
    function Harness({ initialOpen = true }: { initialOpen?: boolean }) {
      const [open, setOpen] = useState(initialOpen);
      return (
        <>
          <span data-testid="open-state">{String(open)}</span>
          <PeriodExpiryControl patientId={PATIENT} patientName="Synthetic Patient" period={3} expired={false}
            authorized={12} completed={7} hasLaterPeriod={false} open={open} onOpenChange={setOpen} />
        </>
      );
    }

    it("opens without the header click, explains the ENTIRE period expires, and only confirm writes, for that period", () => {
      render(<Harness />);
      const dialog = screen.getByRole("alertdialog");
      expect(dialog.textContent).toMatch(/This expires the entire Authorization Period 3/);
      expect(h.expire.inputs).toHaveLength(0);
      fireEvent.click(within(dialog).getByRole("button", { name: /mark expired/i }));
      expect(h.expire.inputs).toEqual([{ patientId: PATIENT, authPeriod: 3, expired: true }]);
      act(() => {
        h.expire.opts.onSettled();
        h.expire.opts.onSuccess({ success: true, changed: 12 }, h.expire.inputs[0]);
      });
      expect(screen.getByTestId("open-state").textContent).toBe("false");
    });

    it("cancel closes it and writes nothing", () => {
      render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
      expect(h.expire.inputs).toHaveLength(0);
      expect(screen.getByTestId("open-state").textContent).toBe("false");
    });

    it("a failure keeps the dialog open and a retry sends again", () => {
      render(<Harness />);
      const dialog = screen.getByRole("alertdialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /mark expired/i }));
      act(() => {
        h.expire.opts.onError({ message: "Authorization period not found for this patient" });
        h.expire.opts.onSettled();
      });
      expect(screen.getByTestId("open-state").textContent).toBe("true");
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /mark expired/i }));
      expect(h.expire.inputs).toHaveLength(2);
      expect(h.expire.inputs[1]).toEqual({ patientId: PATIENT, authPeriod: 3, expired: true });
    });
  });
});
