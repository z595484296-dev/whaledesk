import React from 'react';
import { selectLatestHostTurnFeed, type HostConversationSnapshotLike } from '../plugin/hostFeed';
import { CopilotDock } from './CopilotDock';

export type UseHostSessionHook = <T>(selector: (snapshot: HostConversationSnapshotLike) => T) => T;

export function HostSessionDock({ sessionId, useSession, onSwitchToHostChat }: {
  sessionId?: string;
  useSession: UseHostSessionHook;
  onSwitchToHostChat?: () => void;
}) {
  const running = useSession((snap) => snap.running);
  const nodes = useSession((snap) => snap.nodes);
  const partial = useSession((snap) => snap.partial);
  const runningCalls = useSession((snap) => snap.runningCalls);
  const promptError = useSession((snap) => snap.promptError);
  const lastAgentError = useSession((snap) => snap.lastAgentError);

  const hostFeed = React.useMemo(
    () =>
      selectLatestHostTurnFeed({
        sessionId,
        running,
        nodes,
        partial,
        runningCalls,
        promptError,
        lastAgentError,
      }),
    [sessionId, running, nodes, partial, runningCalls, promptError, lastAgentError],
  );

  return <CopilotDock hostFeed={hostFeed} onSwitchToHostChat={onSwitchToHostChat} />;
}
