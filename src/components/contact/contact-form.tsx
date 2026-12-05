'use client';

/**
 * The contact form, used by both the public landing page and the in-app Help
 * page. One component so the validation, the honeypot and the success state
 * can't drift apart between the two.
 */
import { useState } from 'react';
import { Loader2, Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

interface ContactFormProps {
  /** Which form this is, stored alongside the message for context. */
  source: 'landing' | 'app';
  /** Prefilled when we already know the account's address. */
  defaultEmail?: string;
  /** The landing page renders on a dark background. */
  tone?: 'default' | 'dark';
  className?: string;
}

export function ContactForm({
  source,
  defaultEmail = '',
  tone = 'default',
  className,
}: ContactFormProps) {
  const [email, setEmail] = useState(defaultEmail);
  const [message, setMessage] = useState('');
  const [website, setWebsite] = useState(''); // honeypot
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dark = tone === 'dark';

  if (sent) {
    return (
      <div
        className={cn(
          'flex items-center gap-3 rounded-lg border p-4',
          dark
            ? 'border-white/10 bg-white/5 text-white'
            : 'border-emerald-200 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/30',
          className
        )}
      >
        <Check className={cn('h-5 w-5 shrink-0', dark ? 'text-emerald-400' : 'text-emerald-500')} />
        <p className="text-sm">
          Thanks — we&apos;ve got it. We&apos;ll reply to{' '}
          <span className="font-medium">{email}</span>.
        </p>
      </div>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);

    try {
      const res = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, message, source, website }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        setError(data.error || 'Something went wrong. Please try again.');
        return;
      }
      setSent(true);
    } catch {
      setError('Could not reach the server. Please check your connection.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className={cn('space-y-3', className)}>
      <Input
        type="email"
        required
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="you@example.com"
        autoComplete="email"
        aria-label="Your email"
        className={cn(dark && 'border-white/15 bg-white/5 text-white placeholder:text-white/40')}
      />

      <textarea
        required
        rows={4}
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        placeholder="What can we help with?"
        aria-label="Your message"
        maxLength={4000}
        className={cn(
          'w-full resize-y rounded-md border px-3 py-2 text-base shadow-xs outline-none transition md:text-sm',
          'focus-visible:ring-[3px] focus-visible:ring-ring/50',
          dark
            ? 'border-white/15 bg-white/5 text-white placeholder:text-white/40'
            : 'border-input bg-transparent placeholder:text-muted-foreground'
        )}
      />

      {/* Honeypot. Hidden from people, irresistible to bots — anything that
          fills it is discarded server-side. Not `display:none`, which some
          bots detect; off-screen and removed from the tab order instead. */}
      <div aria-hidden="true" className="absolute left-[-9999px] h-0 w-0 overflow-hidden">
        <label>
          Website
          <input
            type="text"
            tabIndex={-1}
            autoComplete="off"
            value={website}
            onChange={(e) => setWebsite(e.target.value)}
          />
        </label>
      </div>

      {error && (
        <p className={cn('text-sm', dark ? 'text-red-300' : 'text-destructive')} role="alert">
          {error}
        </p>
      )}

      <Button type="submit" disabled={busy} className={cn(dark && 'bg-white text-black hover:bg-white/90')}>
        {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
        Send message
      </Button>
    </form>
  );
}
