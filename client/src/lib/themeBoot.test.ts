// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDarkModeFlagOn, themeBootScript, THEME_STORAGE_KEY } from "./themeBoot";
import { themeProviderProps } from "./theme";

function mockOsDark(dark: boolean) {
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: dark && q.includes("dark"),
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

// Runs the exact string Vite injects into <head>, as the browser would.
function runInlineScript(enabled: boolean) {
  new Function(themeBootScript(enabled))();
}

const html = () => document.documentElement;

beforeEach(() => {
  localStorage.clear();
  html().className = "";
  html().style.colorScheme = "";
});
afterEach(() => vi.restoreAllMocks());

describe("VITE_ENABLE_DARK_MODE flag", () => {
  it("is off unless explicitly true", () => {
    expect(isDarkModeFlagOn(undefined)).toBe(false);
    expect(isDarkModeFlagOn("")).toBe(false);
    expect(isDarkModeFlagOn("false")).toBe(false);
    expect(isDarkModeFlagOn("%VITE_ENABLE_DARK_MODE%")).toBe(false);
    expect(isDarkModeFlagOn("true")).toBe(true);
    expect(isDarkModeFlagOn("1")).toBe(true);
  });

  it("is off in this test build (no env set)", async () => {
    const { DARK_MODE_ENABLED } = await import("./theme");
    expect(DARK_MODE_ENABLED).toBe(false);
  });

  it("forces light in the provider when off, follows system when on", () => {
    expect(themeProviderProps(false)).toMatchObject({ forcedTheme: "light", storageKey: THEME_STORAGE_KEY });
    const on = themeProviderProps(true);
    expect(on).toMatchObject({ attribute: "class", defaultTheme: "system", enableSystem: true });
    expect("forcedTheme" in on).toBe(false);
  });
});

describe("no-flash inline script", () => {
  it("flag off: never dark, even with OS dark and a stored dark choice", () => {
    mockOsDark(true);
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    html().classList.add("dark");
    runInlineScript(false);
    expect(html().classList.contains("dark")).toBe(false);
  });

  it("flag on, no choice: follows OS", () => {
    mockOsDark(true);
    runInlineScript(true);
    expect(html().className).toBe("dark");
    expect(html().style.colorScheme).toBe("dark");

    html().className = "";
    mockOsDark(false);
    runInlineScript(true);
    expect(html().className).toBe("light");
  });

  it("flag on: a stored choice beats the OS, and 'system' returns to the OS", () => {
    mockOsDark(false);
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    runInlineScript(true);
    expect(html().className).toBe("dark");

    mockOsDark(true);
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    runInlineScript(true);
    expect(html().className).toBe("light");

    localStorage.setItem(THEME_STORAGE_KEY, "system");
    runInlineScript(true);
    expect(html().className).toBe("dark");
  });

  it("is injected before any stylesheet by the Vite plugin", async () => {
    const fs = await import("node:fs");
    const cfg = fs.readFileSync("vite.config.ts", "utf8");
    expect(cfg).toMatch(/injectTo: "head-prepend"/);
    expect(cfg).toMatch(/vitePluginThemeBoot\(\)\]/);
  });
});
