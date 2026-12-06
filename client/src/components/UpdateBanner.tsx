import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { CURRENT_BUILD_ID, VERSION_CHECK_INTERVAL_MS, runVersionCheck } from '@/lib/versionCheck';

/** The banner itself. Exported for tests and screenshots. */
export function UpdateBannerView({ onReload }: { onReload: () => void }) {
  return (
    <div
      role="status"
      data-testid="update-banner"
      className="fixed inset-x-0 bottom-4 z-[100] mx-auto flex w-fit max-w-[calc(100%-2rem)] items-center gap-3 rounded-xl border border-border bg-popover px-4 py-2 text-sm text-popover-foreground shadow-lg"
    >
      <span>A new version is available —</span>
      <Button size="sm" onClick={onReload}>Reload</Button>
    </div>
  );
}

/**
 * P4-P56: checks /version.json on focus, on tab visible and every 5 minutes.
 * Reloads by itself when nothing is in progress; otherwise shows the banner
 * and waits for the user. Off in dev (no build id).
 */
export function UpdateBanner({ enabled = import.meta.env.PROD && CURRENT_BUILD_ID !== 'dev' }: { enabled?: boolean }) {
  const [show, setShow] = useState(false);
  const running = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const check = async () => {
      if (running.current) return;
      running.current = true;
      try {
        if ((await runVersionCheck()) === 'banner') setShow(true);
      } finally {
        running.current = false;
      }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') void check(); };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(check, VERSION_CHECK_INTERVAL_MS);
    void check();
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
  }, [enabled]);

  if (!show) return null;
  return <UpdateBannerView onReload={() => window.location.reload()} />;
}
