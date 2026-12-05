import { Suspense } from 'react';
import { createClient } from '@/lib/supabase/server';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { User, Trash2, Database, Orbit, Clock } from 'lucide-react';
import { DeleteAccountButton } from '@/components/settings/delete-account-button';
import { resolveTier, isPro, SELF_HOSTED } from '@/lib/plans';
import { ExtensionKeysCard } from '@/components/settings/extension-keys-card';
import { DeepImportCard } from '@/components/settings/deep-import-card';
import { SubscriptionCard } from '@/components/settings/subscription-card';
import { ExportDialog } from '@/components/export/export-dialog';

async function SettingsContent() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) return null;

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', user.id)
    .single();

  const { count: bookmarkCount } = await supabase
    .from('bookmarks')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', user.id);

  const { count: categorizedCount } = await supabase
    .from('bookmarks')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', user.id)
    // "Categorized" = filed, the same definition the Uncategorized view uses
    // (`user_category_id IS NULL`). Counting the AI text (`category`) instead
    // called a row categorized after its category was deleted or removed.
    .not('user_category_id', 'is', null);

  // The extension is Pro-only, so Free gets no Chrome cards at all — not even
  // as an upsell; that lives on the bookmarks-page banner and /pricing.
  const { data: subscription } = await supabase
    .from('subscriptions')
    .select('plan_tier, status')
    .eq('user_id', user.id)
    .maybeSingle();
  const pro = isPro(resolveTier(subscription));

  // "Connected" means a live key has actually been used — an issued-but-unused
  // key says nothing about whether the extension is really running.
  const { data: activeExtensionKey } = await supabase
    .from('extension_api_keys')
    .select('last_used_at')
    .eq('user_id', user.id)
    .is('revoked_at', null)
    .not('last_used_at', 'is', null)
    .order('last_used_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  return (
    <div className="space-y-6">
      {/* Account */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <div className="rounded-lg p-1.5 bg-primary/8 dark:bg-primary/15">
              <User className="h-4 w-4 text-primary" />
            </div>
            Account
          </CardTitle>
          <CardDescription>Your connected X account</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {profile?.x_username ? (
            <div className="flex items-center gap-4 rounded-lg border p-4">
              {profile.x_avatar_url && (
                <img
                  src={profile.x_avatar_url}
                  alt={profile.x_username}
                  className="w-12 h-12 rounded-full ring-2 ring-border"
                />
              )}
              <div className="flex-1 min-w-0">
                <p className="font-semibold">{profile.x_name || profile.x_username}</p>
                <p className="text-sm text-muted-foreground">@{profile.x_username}</p>
              </div>
              <Badge variant="secondary" className="bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20">Connected</Badge>
            </div>
          ) : (
            <p className="text-muted-foreground">No X account connected</p>
          )}

          {profile?.last_sync_at && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground px-1">
              <Clock className="h-3.5 w-3.5" />
              Last synced: {new Date(profile.last_sync_at).toLocaleString()}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Data */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <div className="rounded-lg p-1.5 bg-blue-500/8 dark:bg-blue-500/15">
              <Database className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            </div>
            Your Data
          </CardTitle>
          <CardDescription>Bookmark storage and AI processing status</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-3">
            <div className="text-center p-4 rounded-lg border bg-card hover:shadow-sm transition-shadow">
              <p className="text-2xl font-bold tracking-tight">{bookmarkCount || 0}</p>
              <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mt-1">Bookmarks</p>
            </div>
            <div className="text-center p-4 rounded-lg border bg-card hover:shadow-sm transition-shadow">
              <p className="text-2xl font-bold tracking-tight">{categorizedCount || 0}</p>
              <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mt-1">Categorized</p>
            </div>
          </div>

          {(bookmarkCount || 0) > (categorizedCount || 0) ? (
            <div className="mt-4 p-3.5 bg-amber-500/8 border border-amber-500/20 rounded-lg flex items-start gap-2.5">
              <div className="rounded-md p-1 bg-amber-500/10 mt-0.5">
                <Orbit className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
              </div>
              <p className="text-sm text-amber-800 dark:text-amber-300">
                Some bookmarks are still being sorted into topics. That happens on its own — check back in a few minutes.
              </p>
            </div>
          ) : null}

          <div className="mt-4 flex items-center justify-between gap-4 border-t pt-4">
            <p className="text-sm text-muted-foreground">Download everything you&apos;ve saved as JSON, CSV or Markdown.</p>
            <ExportDialog />
          </div>
        </CardContent>
      </Card>

      {/* Subscription — every tier, so cancelling is never harder to find than
          subscribing was. The full plan comparison stays on /billing. */}
      {!SELF_HOSTED && <SubscriptionCard />}

      {/* Deep Import + Chrome Extension — Pro only */}
      {pro && (
        <>
          <DeepImportCard
            connected={!!activeExtensionKey}
            lastUsedAt={activeExtensionKey?.last_used_at ?? null}
          />
          <ExtensionKeysCard />
        </>
      )}

      {/* Danger Zone */}
      <Card className="border-destructive/30">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-destructive">
            <div className="rounded-lg p-1.5 bg-destructive/8 dark:bg-destructive/15">
              <Trash2 className="h-4 w-4" />
            </div>
            Danger Zone
          </CardTitle>
          <CardDescription>Irreversible actions</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="rounded-lg border border-destructive/15 overflow-hidden divide-y divide-destructive/10">
            <div className="flex items-center justify-between p-4 hover:bg-destructive/[0.02] transition-colors">
              <div>
                <p className="font-medium text-sm">Delete All Bookmarks</p>
                <p className="text-sm text-muted-foreground">
                  Remove all synced bookmarks from this app (doesn&apos;t affect X)
                </p>
              </div>
              <DeleteAccountButton type="bookmarks" />
            </div>
            <div className="flex items-center justify-between p-4 hover:bg-destructive/[0.02] transition-colors">
              <div>
                <p className="font-medium text-sm">Delete Account</p>
                <p className="text-sm text-muted-foreground">
                  Permanently delete your account and all data
                </p>
              </div>
              <DeleteAccountButton type="account" />
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export default function SettingsPage() {
  return (
    <div className="mx-auto max-w-2xl px-4 py-8 sm:px-6">
      <div className="mb-8">
        <h1 className="text-2xl font-bold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">Manage your account and preferences</p>
      </div>

      <Suspense fallback={
        <div className="space-y-4">
          <Skeleton className="h-48" />
          <Skeleton className="h-48" />
          <Skeleton className="h-48" />
        </div>
      }>
        <SettingsContent />
      </Suspense>
    </div>
  );
}
