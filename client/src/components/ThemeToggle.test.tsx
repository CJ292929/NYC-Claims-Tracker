// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ThemeProvider } from "@/contexts/ThemeContext";
import { DashboardTopbar } from "@/components/dashboard/DashboardTopbar";
import { THEME_STORAGE_KEY } from "@/lib/theme";

let osDark = false;
const listeners = new Set<() => void>();
function installMatchMedia() {
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    get matches() {
      return osDark && q.includes("dark");
    },
    media: q,
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
    addListener: (cb: () => void) => listeners.add(cb),
    removeListener: (cb: () => void) => listeners.delete(cb),
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const html = () => document.documentElement;

function renderApp(enabled: boolean, showThemeToggle = enabled) {
  return render(
    <ThemeProvider enabled={enabled}>
      <DashboardTopbar
        title="Dashboard"
        onOpenMobileNav={() => {}}
        desktopSidebarOpen
        onToggleDesktopSidebar={() => {}}
        showThemeToggle={showThemeToggle}
      />
    </ThemeProvider>
  );
}

function pick(label: "Light" | "Dark" | "System") {
  const trigger = screen.getByTestId("theme-toggle");
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(screen.getByRole("menuitemradio", { name: label }));
}

beforeEach(() => {
  osDark = false;
  listeners.clear();
  localStorage.clear();
  html().className = "";
  html().removeAttribute("style");
  installMatchMedia();
});
afterEach(cleanup);

describe("flag off (production)", () => {
  it("forces light even when the OS prefers dark and storage says dark", () => {
    osDark = true;
    localStorage.setItem(THEME_STORAGE_KEY, "dark");
    renderApp(false);
    expect(html().classList.contains("dark")).toBe(false);
    expect(html().classList.contains("light")).toBe(true);
  });

  it("does not render the toggle by default", () => {
    render(
      <ThemeProvider enabled={false}>
        <DashboardTopbar title="Dashboard" onOpenMobileNav={() => {}} desktopSidebarOpen onToggleDesktopSidebar={() => {}} />
      </ThemeProvider>
    );
    expect(screen.queryByTestId("theme-toggle")).toBeNull();
    expect(screen.queryByRole("button", { name: /change theme/i })).toBeNull();
  });
});

describe("flag on", () => {
  it("defaults to the OS setting", () => {
    osDark = true;
    renderApp(true);
    expect(html().classList.contains("dark")).toBe(true);
  });

  it("toggle is labelled and keyboard reachable", () => {
    renderApp(true);
    const trigger = screen.getByRole("button", { name: /change theme \(current: system\)/i });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(screen.getAllByRole("menuitemradio").map((el) => el.textContent)).toEqual(["Light", "Dark", "System"]);
  });

  it("Dark/Light persist across a reload; System returns to the OS", () => {
    osDark = false;
    const first = renderApp(true);
    pick("Dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(html().classList.contains("dark")).toBe(true);
    first.unmount();

    // "Reload": fresh provider reads the stored choice.
    html().className = "";
    const second = renderApp(true);
    expect(html().classList.contains("dark")).toBe(true);

    pick("Light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    second.unmount();
    html().className = "";
    osDark = true;
    renderApp(true);
    expect(html().classList.contains("dark")).toBe(false);

    pick("System");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
    expect(html().classList.contains("dark")).toBe(true);
  });
});
