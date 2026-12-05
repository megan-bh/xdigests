'use client';

import { useState, useEffect } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Puzzle, Plus, Copy, Check, Trash2, Key } from 'lucide-react';
import { toast } from 'sonner';

interface ExtensionKey {
  id: string;
  key_prefix: string;
  name: string;
  last_used_at: string | null;
  created_at: string;
}

export function ExtensionKeysCard() {
  const [keys, setKeys] = useState<ExtensionKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [generating, setGenerating] = useState(false);

  useEffect(() => {
    fetchKeys();
  }, []);

  async function fetchKeys() {
    try {
      const res = await fetch('/api/extension/keys');
      const data = await res.json();
      setKeys(data.keys || []);
    } catch {
      // Silently fail
    } finally {
      setLoading(false);
    }
  }

  async function generateKey() {
    setGenerating(true);
    try {
      const res = await fetch('/api/extension/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Chrome Extension' }),
      });
      const data = await res.json();

      if (!res.ok) {
        toast.error(data.error || 'Failed to generate key');
        return;
      }

      setNewKey(data.key);
      await fetchKeys();
      toast.success('API key generated');
    } catch {
      toast.error('Failed to generate key');
    } finally {
      setGenerating(false);
    }
  }

  async function revokeKey(id: string) {
    try {
      const res = await fetch(`/api/extension/keys/${id}`, { method: 'DELETE' });
      if (!res.ok) {
        // A refused revoke means the key still works. Saying "revoked" here
        // would leave a browser connected that the user believes is cut off.
        const data = await res.json().catch(() => ({}));
        toast.error(data.error || 'Failed to revoke key');
        return;
      }
      await fetchKeys();
      toast.success('Key revoked');
    } catch {
      toast.error('Failed to revoke key');
    }
  }

  async function copyKey() {
    if (!newKey) return;
    await navigator.clipboard.writeText(newKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <div className="rounded-lg p-1.5 bg-violet-500/8 dark:bg-violet-500/15">
            <Puzzle className="h-4 w-4 text-violet-600 dark:text-violet-400" />
          </div>
          Chrome Extension
        </CardTitle>
        <CardDescription>
          Capture bookmarks directly from X — zero API cost
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* New key display (shown once after generation) */}
        {newKey && (
          <div className="p-3.5 bg-emerald-500/8 border border-emerald-500/20 rounded-lg space-y-2">
            <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
              Copy this key now — it won&apos;t be shown again
            </p>
            <p className="text-xs text-muted-foreground">
              Use it for scripts that call the import API directly. The Chrome extension doesn&apos;t
              need it: it connects from its own Connect with X button.
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 text-xs bg-background/50 rounded px-2 py-1.5 font-mono break-all select-all">
                {newKey}
              </code>
              <Button
                size="icon"
                variant="ghost"
                className="h-8 w-8 shrink-0"
                onClick={copyKey}
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
              </Button>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="text-xs text-muted-foreground"
              onClick={() => setNewKey(null)}
            >
              Dismiss
            </Button>
          </div>
        )}

        {/* Existing keys */}
        {!loading && keys.length > 0 && (
          <div className="rounded-lg border divide-y">
            {keys.map((key) => (
              <div key={key.id} className="flex items-center justify-between p-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Key className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <div className="min-w-0">
                    <p className="text-sm font-mono truncate">{key.key_prefix}...</p>
                    <p className="text-xs text-muted-foreground">
                      {key.last_used_at
                        ? `Used ${new Date(key.last_used_at).toLocaleDateString()}`
                        : 'Never used'}
                    </p>
                  </div>
                </div>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7 text-muted-foreground hover:text-destructive shrink-0"
                  aria-label={`Revoke key ${key.key_prefix}`}
                  onClick={() => revokeKey(key.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}

        {/* Generate button */}
        {!loading && keys.length < 3 && (
          <Button
            onClick={generateKey}
            disabled={generating}
            variant="outline"
            className="w-full"
          >
            <Plus className="h-3.5 w-3.5 mr-1.5" />
            {generating ? 'Generating...' : 'Generate API Key'}
          </Button>
        )}

        {/* The extension has no key field. It links itself: its popup's
            "Connect with X" opens /extension/connect, which mints the key and
            hands it over. Telling people to paste a key was a dead end. */}
        {!loading && !newKey && (
          <p className="text-xs text-muted-foreground text-center">
            To connect Chrome, click the xDigests icon in your toolbar and choose Connect with X.
            It links itself, with no key to copy. Each connected browser is listed here, and
            revoking one disconnects it.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
