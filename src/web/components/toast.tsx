import { useEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../lib/context';

// The toast (design/DESIGN.md, "Toasts"): only for a quick confirmation with
// no natural home, like "Signed out". One at a time. It leaves by itself
// after 5 seconds and waits while it is hovered or focused.

const TOAST_MS = 5000;

export function ToastRegion() {
  const { t, toast, dismissToast } = useApp();
  const [held, setHeld] = useState(false);
  const hovered = useRef(false);
  const focused = useRef(false);
  const update = () => setHeld(hovered.current || focused.current);

  useEffect(() => {
    if (!toast || held) return;
    const timer = window.setTimeout(dismissToast, TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toast, held, dismissToast]);

  useEffect(() => {
    hovered.current = false;
    focused.current = false;
    setHeld(false);
  }, [toast?.id]);

  return (
    // The live region is always in the page, so screen readers hear each new toast.
    <div role="status">
      {toast && (
        <div
          key={toast.id}
          class="toast"
          onMouseEnter={() => {
            hovered.current = true;
            update();
          }}
          onMouseLeave={() => {
            hovered.current = false;
            update();
          }}
          onFocusIn={() => {
            focused.current = true;
            update();
          }}
          onFocusOut={() => {
            focused.current = false;
            update();
          }}
        >
          <span>{toast.message}</span>
          <button type="button" class="toast__close" onClick={dismissToast}>
            {t('common.close')}
          </button>
        </div>
      )}
    </div>
  );
}
