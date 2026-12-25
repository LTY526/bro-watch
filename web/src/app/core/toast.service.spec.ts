import { describe, expect, it } from 'bun:test';
import { ToastService } from './toast.service';

describe('ToastService', () => {
  it('supports optional Undo action and dismisses before invoking action once', () => {
    const toast = new ToastService();
    let invocations = 0;

    const id = toast.show('Hid "Dune"', 'default', {
      durationMs: 0,
      action: {
        label: 'Undo',
        onAction: () => {
          invocations += 1;
        },
      },
    });

    expect(toast.toasts().length).toBe(1);
    expect(toast.toasts()[0]?.action?.label).toBe('Undo');

    toast.triggerAction(id);
    expect(invocations).toBe(1);
    expect(toast.toasts().length).toBe(0);

    // Repeating triggerAction after dismiss is a safe no-op
    toast.triggerAction(id);
    expect(invocations).toBe(1);
  });
});
