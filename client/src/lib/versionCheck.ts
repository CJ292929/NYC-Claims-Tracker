/**
 * P4-P56 — pick up new releases without a hard refresh.
 *
 * The build's git SHA is compiled in (__BUILD_ID__, vite.config.ts) and the
 * same id is served at /version.json (no-cache, vercel.json). The app checks
 * on window focus, when the tab becomes visible and every 5 minutes. When the
 * served id differs from the running one:
 *   • nothing in progress (no dialog open, no field being edited, no form
 *     marked data-unsaved) → reload once;
 *   • otherwise → a persistent banner "A new version is available — Reload".
 * Loop guard: the id we reloaded for is kept in sessionStorage; if the page
 * still runs an older build after that reload (e.g. a stale CDN copy), we show
 * the banner instead of reloading again.
 */
declare const __BUILD_ID__: string | undefined;

export const CURRENT_BUILD_ID: string = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";
export const VERSION_CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const RELOAD_GUARD_KEY = "nyc:auto-reloaded-for";

export type VersionDecision = "none" | "reload" | "banner";

export function decideVersionAction(input: {
  current: string;
  served: string | null;
  busy: boolean;
  alreadyReloadedFor: string | null;
}): VersionDecision {
  const { current, served, busy, alreadyReloadedFor } = input;
  if (!served || served === current) return "none";
  if (busy) return "banner";
  if (alreadyReloadedFor === served) return "banner"; // reloaded once already: never loop
  return "reload";
}

const EDITABLE = "input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable=''], [contenteditable='true']";

/** Something the user could lose by an automatic reload. */
export function isUserBusy(doc: Document = document): boolean {
  if (doc.querySelector("[role='dialog'], [role='alertdialog'], [data-unsaved='true']")) return true;
  const el = doc.activeElement;
  return !!el && el !== doc.body && el.matches(EDITABLE);
}

export async function fetchServedBuildId(fetchImpl: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetchImpl(`/version.json?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as { buildId?: unknown };
    return typeof body.buildId === "string" && body.buildId ? body.buildId : null;
  } catch {
    return null;
  }
}

function readGuard(storage: Storage | undefined): string | null {
  try { return storage?.getItem(RELOAD_GUARD_KEY) ?? null; } catch { return null; }
}

/**
 * One check. Returns what happened so callers (and tests) can react. On
 * "reload" the guard is written before reloading.
 */
export async function runVersionCheck(deps: {
  current?: string;
  fetchServed?: () => Promise<string | null>;
  isBusy?: () => boolean;
  storage?: Storage;
  reload?: () => void;
} = {}): Promise<VersionDecision> {
  const current = deps.current ?? CURRENT_BUILD_ID;
  const storage = deps.storage ?? (typeof sessionStorage !== "undefined" ? sessionStorage : undefined);
  const served = await (deps.fetchServed ?? (() => fetchServedBuildId()))();
  const decision = decideVersionAction({
    current,
    served,
    busy: (deps.isBusy ?? (() => isUserBusy()))(),
    alreadyReloadedFor: readGuard(storage),
  });
  if (decision === "reload") {
    // Without a writable guard a reload could repeat: ask the user instead.
    try {
      if (!storage) return "banner";
      storage.setItem(RELOAD_GUARD_KEY, served!);
    } catch {
      return "banner";
    }
    (deps.reload ?? (() => window.location.reload()))();
  }
  return decision;
}
