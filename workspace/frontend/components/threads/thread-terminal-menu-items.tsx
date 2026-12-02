'use client';

// Fork-only: thread ⋮ menu items for agents running as live TUIs in tmux
// (packages/agent-connector/docs/claude-tmux.md). thread-row-menu.tsx only
// renders this component.

import { toast } from 'sonner';
import { RotateCcw, SquareTerminal } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { workspaceApi } from '@/lib/api';
import type { WorkspaceSession } from '@/lib/types';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { copyText } from '@/components/settings/members/copy-text';

export function ThreadTerminalMenuItems({ session }: { session: WorkspaceSession }) {
  const t = useT();
  if (session.participants.length === 0) return null;

  // Agents in tmux can be attached to from a terminal on their computer:
  // hand over the command rather than open one.
  const terminalCommand = `agn attach ${session.sessionId}`;
  const copyTerminalCommand = async () => {
    if (await copyText(terminalCommand)) toast.success(t('threads.terminalCommandCopied', { command: terminalCommand }));
    else toast.error(t('threads.terminalCommandCopyFailed', { command: terminalCommand }));
  };

  // Each agent resumes the terminal it began for this thread (one never
  // started is left alone); agents without live terminals ignore it.
  const restartTerminals = async () => {
    const results = await Promise.allSettled(session.participants.map((name) =>
      workspaceApi.sendAgentControl(name, 'restart_terminal', { channel: session.sessionId })));
    const sent = results.filter((r) => r.status === 'fulfilled').length;
    if (sent > 0) toast.success(t('threads.restartTerminalsSent', { count: sent }));
    else toast.error(t('threads.restartTerminalsFailed'));
  };

  return (
    <>
      <DropdownMenuItem onClick={(e) => { e.stopPropagation(); void copyTerminalCommand(); }}>
        <SquareTerminal />
        <span>{t('threads.copyTerminalCommand')}</span>
      </DropdownMenuItem>
      <DropdownMenuItem onClick={(e) => { e.stopPropagation(); void restartTerminals(); }}>
        <RotateCcw />
        <span>{t('threads.restartTerminals')}</span>
      </DropdownMenuItem>
    </>
  );
}
