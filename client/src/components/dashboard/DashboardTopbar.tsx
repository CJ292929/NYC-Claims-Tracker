import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Menu, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { ThemeToggle } from '@/components/ThemeToggle';
import { DARK_MODE_ENABLED } from '@/lib/theme';

export function DashboardTopbar({
  title,
  subtitle,
  actions,
  onOpenMobileNav,
  desktopSidebarOpen,
  onToggleDesktopSidebar,
  showThemeToggle = DARK_MODE_ENABLED,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  onOpenMobileNav: () => void;
  desktopSidebarOpen: boolean;
  onToggleDesktopSidebar: () => void;
  /** P4-P52: rendered only when VITE_ENABLE_DARK_MODE is on. */
  showThemeToggle?: boolean;
}) {
  return (
    <header className="sticky top-0 z-30 bg-card/95 backdrop-blur border-b border-border">
      <div className="flex items-center justify-between gap-3 px-4 sm:px-6 xl:px-8 py-3">
        <div className="flex items-center gap-3 min-w-0">
          <Button
            variant="ghost"
            size="icon"
            onClick={onOpenMobileNav}
            aria-label="Open navigation menu"
            className="lg:hidden -ml-2 text-brand-text"
          >
            <Menu className="w-5 h-5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={onToggleDesktopSidebar}
            aria-label={desktopSidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
            aria-expanded={desktopSidebarOpen}
            className="hidden lg:inline-flex -ml-2 text-brand-text"
          >
            {desktopSidebarOpen ? (
              <PanelLeftClose className="w-5 h-5" />
            ) : (
              <PanelLeftOpen className="w-5 h-5" />
            )}
          </Button>
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-semibold text-brand-text leading-tight truncate">{title}</h1>
            {subtitle && <p className="text-xs sm:text-sm text-muted-foreground truncate">{subtitle}</p>}
          </div>
        </div>
        {(actions || showThemeToggle) && (
          <div className="flex items-center gap-2 shrink-0">
            {showThemeToggle && <ThemeToggle />}
            {actions}
          </div>
        )}
      </div>
    </header>
  );
}
