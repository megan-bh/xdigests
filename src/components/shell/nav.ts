import { BookOpen, LibraryBig, MessageCircle, type LucideIcon } from 'lucide-react';

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Paths that light this tab up. */
  match: (pathname: string) => boolean;
}

/**
 * The whole app, three destinations. The same list drives the phone tab bar
 * and the desktop top bar, so the two can never disagree.
 */
export const NAV_ITEMS: NavItem[] = [
  {
    // LibraryBig, not Bookmark — the bookmark ribbon is the brand mark.
    href: '/bookmarks',
    label: 'Library',
    icon: LibraryBig,
    match: (p) => p === '/bookmarks' || p.startsWith('/bookmarks/'),
  },
  { href: '/read', label: 'Read', icon: BookOpen, match: (p) => p === '/read' },
  { href: '/ask', label: 'Ask', icon: MessageCircle, match: (p) => p === '/ask' },
];
