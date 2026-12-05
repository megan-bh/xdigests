import { AppShell } from '@/components/shell/app-shell';
import { loadShellData } from '@/components/shell/shell-data';

/** Settings, Billing and Help sit in the same frame as the three destinations. */
export default async function SettingsLayout({ children }: { children: React.ReactNode }) {
  const shell = await loadShellData();
  return <AppShell {...shell}>{children}</AppShell>;
}
