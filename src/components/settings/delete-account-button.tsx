'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Loader2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

interface DeleteAccountButtonProps {
  type: 'bookmarks' | 'account';
}

export function DeleteAccountButton({ type }: DeleteAccountButtonProps) {
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);

  const confirmText = type === 'account' ? 'DELETE' : 'delete bookmarks';

  const handleDelete = async () => {
    if (confirmation !== confirmText) return;

    setIsDeleting(true);

    try {
      const endpoint = type === 'account' ? '/api/account' : '/api/bookmarks';
      const response = await fetch(endpoint, {
        method: 'DELETE',
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Delete failed');
      }

      toast.success(
        type === 'account'
          ? 'Account deleted successfully'
          : 'All bookmarks deleted'
      );

      setIsOpen(false);

      if (type === 'account') {
        router.push('/login');
      } else {
        router.refresh();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogTrigger asChild>
        <Button variant="destructive" size="sm">
          <Trash2 className="h-4 w-4 mr-1" />
          Delete
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {type === 'account' ? 'Delete Account' : 'Delete All Bookmarks'}
          </DialogTitle>
          <DialogDescription>
            {type === 'account'
              ? 'This permanently deletes your account and associated app data. Any active paid subscription will be cancelled immediately and your paid access will end now. This action cannot be undone.'
              : 'This will delete all synced bookmarks from this app. Your bookmarks on X will not be affected.'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          <p className="text-sm text-muted-foreground">
            Type <span className="font-mono font-bold">{confirmText}</span> to confirm:
          </p>
          <Input
            value={confirmation}
            onChange={(e) => setConfirmation(e.target.value)}
            placeholder={confirmText}
          />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => setIsOpen(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={handleDelete}
            disabled={confirmation !== confirmText || isDeleting}
          >
            {isDeleting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {type === 'account' ? 'Delete Account' : 'Delete Bookmarks'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
