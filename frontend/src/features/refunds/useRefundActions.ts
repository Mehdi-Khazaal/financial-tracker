import { useState } from 'react';
import { useToast } from '../../context/ToastContext';
import type { ExpectedRefund } from '../../types';
import { refundReceived, stopExpectingRefund } from '../../utils/api';
import { errorText } from '../collections/errors';

/** The two ways a wait ends. Every list of refunds refreshes itself after a save. */
export function useRefundActions() {
  const toast = useToast();
  const [busy, setBusy] = useState<number | null>(null);
  const run = async (id: number, work: () => Promise<unknown>, done: string) => {
    setBusy(id);
    try {
      await work();
      toast.success(done);
    } catch (error) {
      toast.error(errorText(error, 'Could not save that. Nothing changed.'));
    } finally {
      setBusy(null);
    }
  };
  return {
    busy,
    received: (refund: ExpectedRefund, transactionId: number | null) =>
      run(refund.id, () => refundReceived(refund.id, transactionId), 'Refund marked as received'),
    stop: (refund: ExpectedRefund) => run(refund.id, () => stopExpectingRefund(refund.id), 'No longer waiting for it'),
  };
}
