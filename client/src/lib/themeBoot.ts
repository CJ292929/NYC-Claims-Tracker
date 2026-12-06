/**
 * P4-P52 no-flash theme boot.
 *
 * `applyInitialTheme` is serialised with Function#toString and injected as a
 * blocking inline <script> at the top of <head> (see vite.config.ts), so it
 * must stay self-contained: no imports, no references to outer bindings.
 *
 * Flag off  -> never adds `dark`, whatever the OS or storage says.
 * Flag on   -> stored "light" | "dark" wins; "system" or no key follows
 *              prefers-color-scheme.
 */
export const THEME_STORAGE_KEY = "nychr-claims-theme";

export function applyInitialTheme(enabled: boolean, storageKey: string): void {
  var root = document.documentElement;
  if (!enabled) {
    root.classList.remove("dark");
    return;
  }
  var choice: string | null = null;
  try {
    choice = window.localStorage.getItem(storageKey);
  } catch (e) {
    choice = null;
  }
  var dark =
    choice === "dark" ||
    (choice !== "light" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.classList.remove(dark ? "light" : "dark");
  root.classList.add(dark ? "dark" : "light");
  root.style.colorScheme = dark ? "dark" : "light";
}

/** The inline script body placed in <head> before any stylesheet. */
export function themeBootScript(enabled: boolean): string {
  return (
    "(" +
    applyInitialTheme.toString() +
    ")(" +
    JSON.stringify(enabled) +
    "," +
    JSON.stringify(THEME_STORAGE_KEY) +
    ");"
  );
}

/** Build-time flag parser. Only an explicit "true" / "1" turns dark mode on. */
export function isDarkModeFlagOn(value: unknown): boolean {
  return value === true || value === "true" || value === "1";
}
