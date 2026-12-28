'use client';
import { useEffect, useState } from 'react';
import { Building2 } from 'lucide-react';
import { ShellMenuButton } from '@/components/shell-menu-button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { apiFetch } from '@/lib/api';

type Workspace = { id: string; name: string; role: string };

export function WorkspaceSwitcher({ rail }: { rail: boolean }) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    apiFetch('/workspaces')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { workspaces: Workspace[]; activeWorkspaceId: string | null } | null) => {
        if (!d) return;
        setWorkspaces(d.workspaces);
        setActiveId(d.activeWorkspaceId);
      })
      // Without the list there is nothing to switch to, so the control stays hidden.
      .catch(() => setWorkspaces([]));
  }, []);

  // Single workspace → nothing to switch.
  if (workspaces.length <= 1) return null;

  async function onChange(workspaceId: string) {
    if (workspaceId === activeId) return;
    setSwitching(true);
    setFailed(false);
    try {
      const res = await apiFetch('/workspaces/active', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId }),
      });
      // A full load, not a client navigation: the current page and every cached one
      // may belong to the previous workspace.
      if (res.ok) window.location.assign(`${window.location.origin}/dashboard`);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setSwitching(false);
    }
  }

  const active = workspaces.find((w) => w.id === activeId);

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <ShellMenuButton
          rail={rail}
          label="Workspace"
          text={failed ? 'Switch failed, try again' : (active?.name ?? 'Choose')}
          icon={<Building2 aria-hidden />}
          trigger={DropdownMenuTrigger}
          menuOpen={open}
          busy={switching}
        />
        <DropdownMenuContent side={rail ? 'right' : 'top'} align={rail ? 'end' : 'start'}>
          <DropdownMenuLabel>{failed ? 'Could not switch workspace' : 'Workspace'}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={activeId ?? ''} onValueChange={onChange}>
            {workspaces.map((w) => (
              <DropdownMenuRadioItem key={w.id} value={w.id}>{w.name}</DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <span role="status" className="sr-only">{failed ? 'Could not switch workspace' : ''}</span>
    </>
  );
}
