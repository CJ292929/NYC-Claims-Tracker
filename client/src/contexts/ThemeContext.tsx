import type { ReactNode } from "react";
import { ThemeProvider as NextThemesProvider } from "next-themes";
import { DARK_MODE_ENABLED, themeProviderProps } from "@/lib/theme";

/**
 * P4-P52: next-themes replaces the template's custom context.
 * The blocking inline script from lib/themeBoot.ts sets the <html> class
 * before first paint; this provider takes over after mount.
 */
export function ThemeProvider({
  children,
  enabled = DARK_MODE_ENABLED,
}: {
  children: ReactNode;
  enabled?: boolean;
}) {
  return <NextThemesProvider {...themeProviderProps(enabled)}>{children}</NextThemesProvider>;
}
