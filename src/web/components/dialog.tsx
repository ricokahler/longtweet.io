import { useEffect, useId, useRef } from 'preact/hooks';
import { AlertIcon } from './icons';

// The confirm dialog (design/DESIGN.md, "Dialogs"): only for publishing and
// deleting. The native <dialog> traps focus and closes on Escape. The safe
// choice comes first and gets focus first; the action comes last.

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  text: string;
  cancelLabel: string;
  confirmLabel: string;
  busyLabel: string;
  busy?: boolean;
  /** Solid rubric action button, for deleting. */
  danger?: boolean;
  /** Shown under the text when the action failed. */
  error?: string | null;
  /** Shown under the text while a slow action is still running. */
  status?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDialog(props: ConfirmDialogProps) {
  const { open, busy = false, onCancel } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const textId = useId();
  const errorId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      cancelRef.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      class="dialog"
      aria-labelledby={titleId}
      aria-describedby={props.error ? `${textId} ${errorId}` : textId}
      onCancel={(event) => {
        // Escape: never while the action is running.
        event.preventDefault();
        if (!busy) onCancel();
      }}
      onClose={() => {
        // The browser can close a dialog on its own (a second Escape is not
        // always cancelable). Keep the page's state in step so it can open
        // again; a running action reports its result by opening it again.
        if (open) onCancel();
      }}
    >
      <h2 class="dialog__title" id={titleId}>
        {props.title}
      </h2>
      <p class="dialog__text" id={textId}>
        {props.text}
      </p>
      {props.status && (
        <p class="dialog__text" role="status">
          {props.status}
        </p>
      )}
      {props.error && (
        <p class="field-error" id={errorId} role="alert">
          <AlertIcon />
          <span>{props.error}</span>
        </p>
      )}
      <div class="actions actions--end actions--stack">
        <button
          ref={cancelRef}
          type="button"
          class="btn btn--secondary"
          aria-disabled={busy ? 'true' : undefined}
          onClick={() => {
            if (!busy) onCancel();
          }}
        >
          {props.cancelLabel}
        </button>
        <button
          type="button"
          class={`btn ${props.danger ? 'btn--danger-solid' : 'btn--primary'}`}
          aria-busy={busy ? 'true' : undefined}
          aria-disabled={busy ? 'true' : undefined}
          onClick={() => {
            if (!busy) props.onConfirm();
          }}
        >
          {busy ? props.busyLabel : props.confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
