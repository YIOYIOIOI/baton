import { createContext, useContext } from 'react';
import type { AgentCapabilities, CapabilitiesResponse } from '@baton/protocol';
import type { Agent } from './api';

export const CapabilitiesCtx = createContext<CapabilitiesResponse | null>(null);

export function useCapabilities(): CapabilitiesResponse | null {
  return useContext(CapabilitiesCtx);
}

export function useAgentCapability(agent: Agent | string | null | undefined): AgentCapabilities | null {
  const caps = useContext(CapabilitiesCtx);
  if (!agent || !caps?.agents) return null;
  return caps.agents[agent] ?? null;
}
