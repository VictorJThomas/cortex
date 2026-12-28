'use client';

// Adapted from AppShell in the Design Intelligence library (see ui/README.md).
// The widths are fixed per breakpoint, so there is no collapse toggle or stored state.
import { ChartColumn, CircleUser, FlaskConical, FolderGit2, LogOut, Menu } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { startTransition, useState, type ReactNode } from 'react';
import { Drawer, DrawerBody, DrawerContent } from '@/components/ui/drawer';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { IconButton } from '@/components/ui/icon-button';
import { cn } from '@/components/ui/lib/cn';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { ShellMenuButton } from '@/components/shell-menu-button';
import { WorkspaceSwitcher } from '@/components/workspace-switcher';
import { navCurrent } from '@/lib/nav';

const NAV = [
  { label: 'Repositories', href: '/dashboard', Icon: FolderGit2 },
  { label: 'Evals', href: '/dashboard/evals', Icon: FlaskConical },
  { label: 'Usage', href: '/dashboard/usage', Icon: ChartColumn },
];

/** `rail`: the 56px column below xl, where labels stay as accessible names only. */
function Nav({ rail, onNavigate }: { rail: boolean; onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Main">
      <ul className="flex flex-col gap-0.5">
        {NAV.map(({ label, href, Icon }) => {
          const current = navCurrent(href, pathname);
          const link = (
            <Link
              href={href}
              aria-current={current}
              onClick={onNavigate}
              className={cn(
                'focus-ring transition-state flex h-control-md items-center gap-2.5 rounded-item px-2 text-body text-secondary hover:bg-hover hover:text-primary',
                current && 'bg-selected font-medium text-primary',
                rail && 'justify-center xl:justify-start',
              )}
            >
              <Icon aria-hidden className="size-4 shrink-0" />
              <span className={cn('truncate', rail && 'sr-only xl:not-sr-only')}>{label}</span>
            </Link>
          );
          return (
            <li key={href}>
              {rail ? (
                <Tooltip>
                  <TooltipTrigger asChild>{link}</TooltipTrigger>
                  <TooltipContent side="right" className="xl:hidden">{label}</TooltipContent>
                </Tooltip>
              ) : link}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

interface AccountProps {
  email: string;
  signOut: () => Promise<void>;
}

function AccountMenu({ rail, email, signOut }: AccountProps & { rail: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <ShellMenuButton rail={rail} label="Account" text={email} icon={<CircleUser aria-hidden />} trigger={DropdownMenuTrigger} menuOpen={open} />
      <DropdownMenuContent side={rail ? 'right' : 'top'} align={rail ? 'end' : 'start'}>
        <DropdownMenuLabel className="break-all">{email}</DropdownMenuLabel>
        <DropdownMenuItem icon={<LogOut />} onSelect={() => startTransition(signOut)}>Sign out</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AppShell({ email, signOut, children }: AccountProps & { children: ReactNode }) {
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <TooltipProvider>
      <a href="#main" className="focus-ring sr-only z-60 rounded-control bg-elevated px-3 py-2 text-body focus:not-sr-only focus:fixed focus:left-3 focus:top-3">
        Skip to content
      </a>
      {/* A page that scrolls its own panes marks its root with data-fill: the shell
          then takes exactly the viewport height. Other pages scroll the document.
          On a short screen (200% zoom) the panes keep a floor and the document scrolls. */}
      <div className="flex min-h-dvh bg-canvas has-[[data-fill]]:h-dvh has-[[data-fill]]:min-h-144 has-[[data-fill]]:overflow-hidden">
        <aside className="sticky top-0 hidden h-dvh w-14 shrink-0 flex-col border-r border-subtle md:flex xl:w-60">
          <div className="flex h-14 shrink-0 items-center justify-center text-title xl:justify-start xl:px-4">
            <span aria-hidden className="xl:hidden">C</span>
            <span className="sr-only xl:not-sr-only">Cortex</span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 xl:px-2.5">
            <Nav rail />
          </div>
          <div className="flex flex-col gap-0.5 border-t border-subtle px-2 py-2 xl:px-2.5">
            <WorkspaceSwitcher rail />
            <AccountMenu rail email={email} signOut={signOut} />
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-2 border-b border-subtle bg-canvas px-4 md:hidden">
            <IconButton label="Open navigation" size="sm" className="-ml-1.5" aria-haspopup="dialog" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
              <Menu aria-hidden />
            </IconButton>
            <span className="text-title">Cortex</span>
          </header>
          <main id="main" tabIndex={-1} className="min-h-0 min-w-0 flex-1 overflow-x-auto focus:outline-transparent">{children}</main>
        </div>
      </div>

      <Drawer open={menuOpen} onOpenChange={setMenuOpen}>
        <DrawerContent title="Navigation" side="left" bottomOnMobile={false} className="w-72">
          <DrawerBody className="flex flex-col gap-4 px-3 pb-3">
            <Nav rail={false} onNavigate={() => setMenuOpen(false)} />
            <div className="mt-auto flex flex-col gap-0.5 border-t border-subtle pt-3">
              <WorkspaceSwitcher rail={false} />
              <AccountMenu rail={false} email={email} signOut={signOut} />
            </div>
          </DrawerBody>
        </DrawerContent>
      </Drawer>
    </TooltipProvider>
  );
}
