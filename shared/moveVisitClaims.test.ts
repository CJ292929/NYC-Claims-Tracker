import { describe, expect, it } from "vitest";
import { linkedClaimsForDate, serviceDate } from "./moveVisitClaims";

describe("linkedClaimsForDate (P4-P41)", () => {
  const rows = [
    { id: "a", date_of_service: "2026-04-05" },
    { id: "b", date_of_service: "2026-04-05T00:00:00+00:00" },
    { id: "c", date_of_service: "2026-01-05" },
    { id: "d", date_of_service: null },
  ];
  it("matches snake_case server rows on the visit's calendar date", () => {
    expect(linkedClaimsForDate(rows, "2026-04-05").map(r => r.id)).toEqual(["a", "b"]);
  });
  it("ignores camelCase-only rows and empty inputs", () => {
    expect(linkedClaimsForDate([{ id: "x", dateOfService: "2026-04-05" } as any], "2026-04-05")).toEqual([]);
    expect(linkedClaimsForDate(undefined, "2026-04-05")).toEqual([]);
    expect(linkedClaimsForDate(rows, "")).toEqual([]);
  });
  it("serviceDate handles Date and string", () => {
    expect(serviceDate(new Date("2026-04-05T00:00:00Z"))).toBe("2026-04-05");
    expect(serviceDate("2026-04-05")).toBe("2026-04-05");
  });
});
