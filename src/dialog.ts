import { useEffect } from 'react';
import type { RefObject } from 'react';

/**
 * Moves the keyboard into a dialog when it opens, and back to whatever opened
 * it when it closes. The dialog's own element needs tabIndex={-1}.
 */
export function useDialogFocus(dialog: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const opener = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [dialog]);
}
