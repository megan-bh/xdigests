import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LifeBuoy } from 'lucide-react';
import { ContactForm } from '@/components/contact/contact-form';

export const metadata = {
  title: 'Help',
};

/**
 * In-app contact form.
 *
 * The email field is deliberately left blank rather than prefilled: the only
 * address the app holds is the synthetic `<x_user_id>@x.user.local` used for
 * Supabase auth — X OAuth never gives us a real one — so prefilling it would
 * hand us an address we can't reply to.
 */
export default function HelpPage() {
  return (
    // The settings layout's <main> supplies no padding — each page owns its own
    // container. Matches /settings so the two sit at the same width and inset.
    <div className="mx-auto max-w-2xl space-y-8 px-4 py-8 sm:px-6">
      <div>
        <h1 className="text-2xl font-bold">Help</h1>
        <p className="text-muted-foreground text-sm">Questions, bugs, or requests</p>
      </div>

      {/* Width comes from the page container, so the card lines up with the
          heading above it rather than sitting narrower. */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <LifeBuoy className="h-5 w-5" />
            Contact us
          </CardTitle>
          <CardDescription>
            Tell us what&apos;s going on and where we can reach you. We read everything.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ContactForm source="app" />
        </CardContent>
      </Card>
    </div>
  );
}
