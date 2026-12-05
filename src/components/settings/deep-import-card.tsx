'use client';

import Link from 'next/link';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Layers, CheckCircle2, Download } from 'lucide-react';

interface DeepImportCardProps {
  /** True when a non-revoked extension key has actually been used. */
  connected: boolean;
  /** When the extension last talked to us. */
  lastUsedAt: string | null;
}

/**
 * Deep Import status. "Connected" deliberately means *used*, not *issued* —
 * a key that was generated but never called tells the user nothing about
 * whether their extension is actually working.
 */
export function DeepImportCard({ connected, lastUsedAt }: DeepImportCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <div className="rounded-lg p-1.5 bg-violet-500/8 dark:bg-violet-500/15">
            <Layers className="h-4 w-4 text-violet-600 dark:text-violet-400" />
          </div>
          Deep Import
          {connected && (
            <Badge variant="secondary" className="ml-auto bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20">
              Connected
            </Badge>
          )}
        </CardTitle>
        <CardDescription>
          Import bookmarks older than X&apos;s ~800-post API limit
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {connected ? (
          <div className="flex items-center gap-2.5 rounded-lg border p-3">
            <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium">Extension is capturing bookmarks</p>
              <p className="text-xs text-muted-foreground">
                {lastUsedAt
                  ? `Last active ${new Date(lastUsedAt).toLocaleDateString()}`
                  : 'Active'}
              </p>
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            The xDigests browser extension reads your full bookmark history straight from x.com —
            no API ceiling, no extra API cost.
          </p>
        )}

        <Button asChild variant="outline" className="w-full">
          <Link href="/extension/connect">
            <Download className="h-3.5 w-3.5" />
            {connected ? 'Reconnect extension' : 'Connect extension'}
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}
