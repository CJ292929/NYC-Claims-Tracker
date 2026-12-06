import { isDarkModeFlagOn, THEME_STORAGE_KEY } from "./themeBoot";

export { THEME_STORAGE_KEY };

/**
 * VITE_ENABLE_DARK_MODE is a build-time flag. Unset (production) means dark
 * mode is off: light is forced and the toggle is hidden. Never set it in a
 * committed env file or in Vercel until P4-P55.
 */
export const DARK_MODE_ENABLED: boolean = isDarkModeFlagOn(
  import.meta.env.VITE_ENABLE_DARK_MODE
);

export type ThemeChoice = "light" | "dark" | "system";

export function themeProviderProps(enabled: boolean) {
  return {
    attribute: "class" as const,
    defaultTheme: "system",
    enableSystem: true,
    storageKey: THEME_STORAGE_KEY,
    disableTransitionOnChange: true,
    ...(enabled ? {} : { forcedTheme: "light" }),
  };
}
