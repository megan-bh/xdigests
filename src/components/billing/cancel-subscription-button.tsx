'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { PLANS } from '@/lib/plans';
import { cn } from '@/lib/utils';

interface CancelSubscriptionButtonProps {
  /** Display name of the plan being cancelled, for the confirmation copy. */
  planName: string;
  /** Formatted end-of-period date, or null when we don't have one. */
  renewalDate: string | null;
  /** Performs the cancellation. Rejects with a user-facing message on failure. */
  onCancel: () => Promise<unknown>;
  className?: string;
}

/**
 * Cancel button plus its confirmation dialog.
 *
 * Extracted so Settings and Billing render the *same* control. Cancelling has
 * to be at least as easy as subscribing — an FTC negative-option requirement,
 * not just good manners — and two hand-maintained copies of that flow is how
 * one of them quietly drifts into being harder than the other, or stops being
 * rendered at all.
 */
export function CancelSubscriptionButton({
  planName,
  renewalDate,
  onCancel,
  className,
}: CancelSubscriptionButtonProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  return (
    <>
      {/* Plain and visible, not buried behind a portal. */}
      <Button
        variant="ghost"
        className={cn('text-muted-foreground hover:text-destructive', className)}
        onClick={() => setOpen(true)}
      >
        Cancel subscription
      </Button>

      {/* One step, states plainly what happens and when, and offers no
          retention obstacle course — the only choices are go back or confirm. */}
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel your subscription?</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 pt-2 text-sm">
                <p>
                  {renewalDate
                    ? `You'll keep full ${planName} access until ${renewalDate}, and you won't be charged again.`
                    : `You'll keep full ${planName} access until the end of the period you've paid for, and you won't be charged again.`}
                </p>
                <p>
                  After that your account moves to Free. Nothing is deleted when you cancel,
                  but Free syncs a library of {PLANS.free.libraryLimit.toLocaleString('en-US')}{' '}
                  bookmarks — while yours is bigger, syncing new ones can pause, and the
                  Chrome extension stops importing.
                </p>
                <p>You can resume any time before then, in one click.</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              Keep subscription
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onCancel();
                  setOpen(false);
                  toast.success(
                    renewalDate
                      ? `Cancelled. You keep access until ${renewalDate}.`
                      : 'Cancelled. You keep access until the end of the current period.'
                  );
                } catch (err) {
                  toast.error((err as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Cancel subscription
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
