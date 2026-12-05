'use client';

import { useEffect, useRef, useState } from 'react';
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
import { Download, FileJson, FileSpreadsheet, FileText, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

interface ExportDialogProps {
  filter?: string;
  selectedIds?: string[];
}

const FORMATS = [
  {
    id: 'json',
    name: 'JSON',
    description: 'Full data, great for backups',
    icon: FileJson,
  },
  {
    id: 'csv',
    name: 'CSV',
    description: 'Spreadsheet compatible',
    icon: FileSpreadsheet,
  },
  {
    id: 'markdown',
    name: 'Markdown',
    description: 'Readable, for notes apps',
    icon: FileText,
  },
];

/**
 * Export lifecycle, bound to the dialog session that started it:
 *
 *   idle      ──Download──────▶ exporting{id}
 *   exporting ──file saved────▶ idle, dialog closes     only if `id` is still current
 *   exporting ──error─────────▶ idle, error toast       only if `id` is still current
 *   exporting ──dialog closed─▶ idle                    request aborted; its late result is dropped
 *
 * Closing used to leave the request running, and its success path's
 * `setIsOpen(false)` then closed whatever dialog was open by the time it
 * finished — including one the user had just re-opened.
 */
type ExportState = { kind: 'idle' } | { kind: 'exporting'; id: number };

/**
 * The error message from a failed export response. The route answers JSON
 * `{ error }`, but a proxy or crashed function can answer an HTML page, and
 * `.json()` on that used to surface "Unexpected token '<'" as the toast.
 */
export async function readExportError(response: Response): Promise<string> {
  const fallback = 'Export failed. Please try again.';
  try {
    const data = JSON.parse(await response.text());
    return typeof data?.error === 'string' && data.error ? data.error : fallback;
  } catch {
    return fallback;
  }
}

export function ExportDialog({ filter, selectedIds }: ExportDialogProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [selectedFormat, setSelectedFormat] = useState('json');
  const [exportState, setExportState] = useState<ExportState>({ kind: 'idle' });
  const isExporting = exportState.kind === 'exporting';
  // Identity of the current export. Bumped on start and on close, so a
  // response can tell whether the export it belongs to is still the live one.
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      seqRef.current++;
      abortRef.current?.abort();
      abortRef.current = null;
      setExportState({ kind: 'idle' });
    }
    setIsOpen(open);
  };

  const handleExport = async () => {
    if (isExporting) return;
    const id = ++seqRef.current;
    const isCurrent = () => seqRef.current === id;
    const controller = new AbortController();
    abortRef.current = controller;
    setExportState({ kind: 'exporting', id });

    try {
      const params = new URLSearchParams({ format: selectedFormat });
      
      if (selectedIds && selectedIds.length > 0) {
        params.set('ids', selectedIds.join(','));
      } else if (filter) {
        params.set('filter', filter);
      }

      const response = await fetch(`/api/export?${params.toString()}`, { signal: controller.signal });

      if (!response.ok) {
        throw new Error(await readExportError(response));
      }

      // Get filename from Content-Disposition header
      const contentDisposition = response.headers.get('Content-Disposition');
      const filenameMatch = contentDisposition?.match(/filename="(.+)"/);
      const filename = filenameMatch?.[1] || `bookmarks.${selectedFormat}`;

      const blob = await response.blob();
      if (!isCurrent()) return; // closed mid-export: no download, and never touch a newer dialog

      // Download the file
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      toast.success('Export downloaded');
      setIsOpen(false);
    } catch (err) {
      if (!isCurrent()) return; // the abort we caused on close, or a superseded export
      toast.error(err instanceof Error ? err.message : 'Export failed');
    } finally {
      if (isCurrent()) {
        abortRef.current = null;
        setExportState({ kind: 'idle' });
      }
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Download className="h-4 w-4 mr-2" />
          Export
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Export Bookmarks</DialogTitle>
          <DialogDescription>
            {selectedIds && selectedIds.length > 0
              ? `Export ${selectedIds.length} selected bookmark${selectedIds.length !== 1 ? 's' : ''}`
              : filter
                ? `Export filtered bookmarks`
                : 'Export all your bookmarks'}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 py-4">
          {FORMATS.map((format) => (
            <button
              key={format.id}
              type="button"
              onClick={() => setSelectedFormat(format.id)}
              className={cn(
                'flex items-center gap-4 p-4 rounded-lg border transition-colors text-left',
                selectedFormat === format.id
                  ? 'border-primary bg-primary/5'
                  : 'border-border hover:border-primary/50'
              )}
            >
              <format.icon className="h-8 w-8 text-muted-foreground" />
              <div>
                <p className="font-medium">{format.name}</p>
                <p className="text-sm text-muted-foreground">{format.description}</p>
              </div>
            </button>
          ))}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleExport} disabled={isExporting}>
            {isExporting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Download {selectedFormat.toUpperCase()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
