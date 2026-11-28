/**
 * Protocol v1 Single Source of Truth types (§9.6).
 *
 * `npm run protocol:gen` emits `packages/protocol/index.d.ts` directly from this file
 * via `tsc --declaration --emitDeclarationOnly` so clients never hand-copy types (Q11).
 */

export { ERROR_CATALOG, errorBody, errorEntry } from './errors.js';

/**
 * @typedef {object} WireError
 * @property {string} code
 * @property {string} message
 * @property {string} fix
 * @property {boolean} [retryable]
 */

/**
 * @typedef {{ error: WireError }} ErrorResponse
 */

/**
 * @typedef {{ fileId: string, offset: number }} TranscriptCursor
 */

/**
 * @typedef {object} BatonEvent
 * @property {string} id
 * @property {string} kind
 * @property {string} [role]
 * @property {string} [ts]
 * @property {string} [text]
 * @property {number} [offset]
 * @property {string} [origin]
 * @property {string} [model]
 * @property {{ name: string, callId?: string, input?: any, output?: any, failed?: boolean, truncated?: boolean, totalChars?: number }} [tool]
 */

/**
 * @typedef {object} AgentCapabilities
 * @property {string} id
 * @property {string} displayName
 * @property {boolean} available
 * @property {string | null} degraded
 * @property {boolean} stop
 * @property {boolean} ask
 * @property {boolean} hostProbe
 * @property {boolean} fork
 * @property {boolean} handoff
 * @property {{ supported: boolean, driver: 'agent' | 'baton' }} goal
 * @property {boolean} effort
 * @property {string} mentionSigil
 * @property {boolean} titleTier1
 * @property {boolean} usage
 * @property {boolean} terminal
 * @property {string[]} permissionModes
 */

/**
 * @typedef {object} CapabilitiesResponse
 * @property {{ version: string, protocol: number, readOnly: boolean, features: string[] }} server
 * @property {{ id: string, isOwner: boolean, capabilities: string[] }} principal
 * @property {Record<string, AgentCapabilities>} agents
 */

/**
 * @typedef {object} HealthResponse
 * @property {boolean} ok
 * @property {string} version
 * @property {number} protocol
 * @property {string | null} deviceId
 * @property {boolean} allowSend
 * @property {boolean} isLocal
 * @property {boolean} canOpenTerminal
 * @property {Record<string, string>} permissionModes
 * @property {string} permissionMode
 * @property {boolean} canSetPermissionMode
 * @property {Record<string, string | null>} degraded
 * @property {{ id: string, generation?: string, isOwner: boolean }} principal
 */

/**
 * @typedef {object} SessionMember
 * @property {string} key
 * @property {string} agent
 * @property {string} providerId
 * @property {string | null} rolloutId
 * @property {number} size
 * @property {number} mtimeMs
 * @property {string | null} parentId
 * @property {string | null} cwd
 * @property {string | null} firstTs
 * @property {string | null} lastTs
 * @property {string} title
 * @property {1 | 2 | 3} titleTier
 * @property {string} project
 * @property {boolean} isArchived
 * @property {boolean} supportsTerminal
 * @property {boolean} running
 * @property {boolean} waiting
 */

/**
 * @typedef {object} SessionChain
 * @property {string} chainKey
 * @property {string} agent
 * @property {number} lastActivityMs
 * @property {SessionMember[]} members
 */

/**
 * @typedef {{ chains: SessionChain[], cwds: string[] }} SessionsResponse
 */

/**
 * @typedef {object} TurnView
 * @property {string} id
 * @property {string} turnId
 * @property {string} key
 * @property {string} agent
 * @property {string} status
 * @property {'dispatching' | 'running' | 'stopping' | 'orphaned' | 'ended'} state
 * @property {'owned' | 'monitored' | 'adopted' | null} sub
 * @property {string | null} outcome
 * @property {boolean} derived
 * @property {boolean} canStop
 * @property {boolean} stopping
 * @property {string} [channel]
 * @property {string} [stopReason]
 * @property {string} [prompt]
 * @property {string} [error]
 * @property {Record<string, any>} [tokens]
 * @property {number} eventCount
 * @property {number} startedAt
 * @property {number | null} endedAt
 */

/**
 * @typedef {{ id: string, text: string, fork: boolean, queuedAt: number }} QueueItemView
 */

/**
 * @typedef {object} AskView
 * @property {string} askId
 * @property {string} key
 * @property {string} turnId
 * @property {string} question
 * @property {Array<{ label: string, description: string | null }>} options
 * @property {boolean} multiSelect
 * @property {string | null} header
 * @property {number} openedAt
 * @property {number} expiresAt
 */

/**
 * @typedef {object} SessionSnapshot
 * @property {string} key
 * @property {string} agent
 * @property {boolean} running
 * @property {boolean} waiting
 * @property {'idle' | 'busy' | 'waiting' | 'unknown'} host
 * @property {number | null} [hostStartedAt]
 * @property {TurnView | null} turn
 * @property {QueueItemView[]} queued
 * @property {number} queueLength
 * @property {AskView | null} pendingAsk
 * @property {TranscriptCursor | null} cursor
 */

/**
 * @typedef {object} EventsPageResponse
 * @property {BatonEvent[]} events
 * @property {number | null} nextBefore
 * @property {number} [endOffset]
 * @property {TranscriptCursor | null} [cursor]
 * @property {boolean} [hasMore]
 * @property {boolean} [gap]
 */

/**
 * @typedef {object} SendMessageRequest
 * @property {string} [text]
 * @property {string} [message]
 * @property {'auto' | 'now' | 'interrupt'} [when]
 * @property {boolean} [fork]
 * @property {string} [requestId]
 */

/**
 * @typedef {object} SendMessageResponse
 * @property {boolean} queued
 * @property {string} [turnId]
 * @property {string} [queueId]
 * @property {boolean} [replayed]
 * @property {boolean} [interrupting]
 * @property {string | null} [afterTurnId]
 * @property {number} [queueLength]
 * @property {string} [note]
 */

/**
 * @typedef {object} SseFrameV1
 * @property {1} v
 * @property {number} seq
 * @property {TranscriptCursor} [cursor]
 * @property {BatonEvent[]} [events]
 * @property {TurnView | null} [turn]
 * @property {QueueItemView[]} [queued]
 * @property {number} [queueLength]
 * @property {AskView} [ask]
 * @property {string} [askId]
 * @property {'idle' | 'busy' | 'waiting' | 'unknown'} [host]
 * @property {number | null} [hostStartedAt]
 * @property {string} [successorKey]
 * @property {string} [reason]
 * @property {SessionSnapshot} [snapshot]
 * @property {TranscriptCursor | null} [resumeCursor]
 */

export const PROTOCOL_V1 = 1;
