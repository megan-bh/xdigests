import { AppShell } from '@/components/shell/app-shell';
import { loadShellData } from '@/components/shell/shell-data';

/** Library, Read and Ask share one frame. Redirects to /login when signed out. */
export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const shell = await loadShellData();
  return <AppShell {...shell}>{children}</AppShell>;
}
