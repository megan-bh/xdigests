import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Toaster } from "@/components/ui/sonner";
import { KeyboardShortcuts } from "@/components/keyboard-shortcuts";
import { ThemeProvider } from "@/components/theme-provider";
import { ServiceWorkerRegistration } from "@/components/service-worker-registration";
import { OG_IMAGE, SITE_DESCRIPTION, SITE_NAME, SITE_TITLE, TWITTER_IMAGE, siteUrl } from "@/components/landing/meta";
import { BRAND_FONT_CSS, BRAND_FONT_HREF } from "@/lib/brand-font";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#fafafa" },
    { media: "(prefers-color-scheme: dark)", color: "#0a0a0a" },
  ],
  width: "device-width",
  initialScale: 1,
  // No maximumScale / userScalable: pinch-zoom stays available (WCAG 1.4.4).
  // Text inputs are 16px on phones so iOS doesn't zoom on focus.
  viewportFit: "cover",
};

// Link previews: every page inherits these (absolute URLs via metadataBase),
// so a shared /pricing or /privacy link still unfurls with the card. The
// landing page repeats them with its own canonical URL.
export const metadata: Metadata = {
  metadataBase: siteUrl(),
  title: SITE_NAME,
  description: SITE_DESCRIPTION,
  keywords: ["x", "twitter", "bookmarks", "read later", "ai", "search"],
  applicationName: SITE_NAME,
  openGraph: {
    type: "website",
    siteName: SITE_NAME,
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [TWITTER_IMAGE],
  },
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "xDigests",
  },
  icons: {
    icon: [
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [
      { url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    ],
  },
  formatDetection: {
    telephone: false,
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // suppressHydrationWarning: next-themes' blocking script sets `class` and
    // `style="color-scheme"` on <html> before React hydrates (that's what
    // prevents a theme flash), so the server HTML can never match here. This
    // is next-themes' documented setup; it suppresses only <html>'s own
    // attributes, one level deep — mismatches in children still report.
    <html lang="en" suppressHydrationWarning>
      {/* Brand wordmark font, only when the licensed file is present
          (src/lib/brand-font.ts). Without it .font-logo falls back to Geist. */}
      {BRAND_FONT_HREF && BRAND_FONT_CSS && (
        <head>
          <link rel="preload" href={BRAND_FONT_HREF} as="font" type="font/woff2" crossOrigin="anonymous" />
          <style dangerouslySetInnerHTML={{ __html: BRAND_FONT_CSS }} />
        </head>
      )}
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          {children}
          <Toaster position="bottom-right" richColors mobileOffset={{ bottom: 'calc(var(--tabbar-h) + 8px)' }} />
          <KeyboardShortcuts />
          <ServiceWorkerRegistration />
        </ThemeProvider>
      </body>
    </html>
  );
}
