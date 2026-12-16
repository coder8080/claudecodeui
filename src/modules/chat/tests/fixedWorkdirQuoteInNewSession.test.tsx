import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { Project, ProjectSession } from '@/shared/types';

/**
 * Under CLOUDCLI_FIXED_WORKDIR the server refuses a new session anywhere but
 * the fixed folder, so a quote is offered a new session only in that project,
 * like the sidebar's and the palette's New session. Quoting into the current
 * reply stays available everywhere.
 */

type QuotePaneProps = {
  onQuoteInReply?: unknown;
  onQuoteInNewSession?: unknown;
};

const harness = vi.hoisted(() => ({
  lockedFolder: null as string | null,
  paneProps: null as QuotePaneProps | null,
}));

// Read back through a function: resetting paneProps narrows it to null at the call site.
const readPaneProps = (): QuotePaneProps | null => harness.paneProps;

vi.mock('@/shared/hooks/useFixedWorkdir', () => ({
  useFixedWorkdir: () => harness.lockedFolder,
}));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => {} }),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
  useSessionProtectionActions: () => ({
    markSessionProcessing: () => {},
    markSessionIdle: () => {},
    markSessionBackground: () => {},
    getSessionActivity: () => null,
  }),
}));
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: () => ({ scheduledMessages: [], schedule: async () => true, cancel: async () => false }),
}));
vi.mock('@/modules/chat/hooks/useChatProviderState', () => ({
  useChatProviderState: () => ({ provider: 'claude', pendingPermissionRequests: [] }),
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: [],
    currentSessionId: 'session-a',
    setCurrentSessionId: () => {},
    requestLatestMessages: async () => {},
  }),
}));
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({ useChatRealtimeHandlers: () => {} }));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: () => ({ input: '', setInput: () => {}, textareaRef: { current: null } }),
}));
vi.mock('@/modules/chat/hooks/useSessionStore', () => ({ useSessionStore: () => ({}) }));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({
  default: (props: QuotePaneProps) => {
    harness.paneProps = props;
    return null;
  },
}));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({ default: () => null }));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const session: ProjectSession = { id: 'session-a', provider: 'claude' };

const renderChatIn = (fullPath: string) => {
  const project: Project = { projectId: 'p1', displayName: 'repo', fullPath, path: fullPath };
  harness.paneProps = null;
  render(
    <ChatInterface
      isActive
      selectedProject={project}
      selectedSession={session}
      ws={null}
      sendMessage={() => {}}
      onStartNewSession={() => {}}
    />,
  );
  const paneProps = readPaneProps();
  assert.ok(paneProps, 'ChatInterface no longer renders ChatMessagesPane');
  return paneProps;
};

afterEach(() => {
  harness.lockedFolder = null;
});

test('without a fixed folder a quote can start a new session in any project', () => {
  const pane = renderChatIn('/work/repo');
  assert.equal(typeof pane.onQuoteInNewSession, 'function');
});

test('under a fixed folder a quote starts a new session only in that folder', () => {
  harness.lockedFolder = '/home/u/work';

  const elsewhere = renderChatIn('/work/repo');
  assert.equal(elsewhere.onQuoteInNewSession, undefined);
  assert.equal(typeof elsewhere.onQuoteInReply, 'function');

  const inFixedFolder = renderChatIn('/home/u/work/');
  assert.equal(typeof inFixedFolder.onQuoteInNewSession, 'function');
});
