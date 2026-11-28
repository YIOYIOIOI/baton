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
 * @property {string} [successorKey]
 * @property {string} [reason]
 * @property {SessionSnapshot} [snapshot]
 * @property {TranscriptCursor | null} [resumeCursor]
 */
export const PROTOCOL_V1: 1;
export type WireError = {
    code: string;
    message: string;
    fix: string;
    retryable?: boolean | undefined;
};
export type ErrorResponse = {
    error: WireError;
};
export type TranscriptCursor = {
    fileId: string;
    offset: number;
};
export type BatonEvent = {
    id: string;
    kind: string;
    role?: string | undefined;
    ts?: string | undefined;
    text?: string | undefined;
    offset?: number | undefined;
    origin?: string | undefined;
    model?: string | undefined;
    tool?: {
        name: string;
        callId?: string;
        input?: any;
        output?: any;
        failed?: boolean;
        truncated?: boolean;
        totalChars?: number;
    } | undefined;
};
export type AgentCapabilities = {
    id: string;
    displayName: string;
    available: boolean;
    degraded: string | null;
    stop: boolean;
    ask: boolean;
    hostProbe: boolean;
    fork: boolean;
    handoff: boolean;
    goal: {
        supported: boolean;
        driver: "agent" | "baton";
    };
    effort: boolean;
    mentionSigil: string;
    titleTier1: boolean;
    usage: boolean;
    terminal: boolean;
    permissionModes: string[];
};
export type CapabilitiesResponse = {
    server: {
        version: string;
        protocol: number;
        readOnly: boolean;
        features: string[];
    };
    principal: {
        id: string;
        isOwner: boolean;
        capabilities: string[];
    };
    agents: Record<string, AgentCapabilities>;
};
export type HealthResponse = {
    ok: boolean;
    version: string;
    protocol: number;
    deviceId: string | null;
    allowSend: boolean;
    isLocal: boolean;
    canOpenTerminal: boolean;
    permissionModes: Record<string, string>;
    permissionMode: string;
    canSetPermissionMode: boolean;
    degraded: Record<string, string | null>;
    principal: {
        id: string;
        generation?: string;
        isOwner: boolean;
    };
};
export type SessionMember = {
    key: string;
    agent: string;
    providerId: string;
    rolloutId: string | null;
    size: number;
    mtimeMs: number;
    parentId: string | null;
    cwd: string | null;
    firstTs: string | null;
    lastTs: string | null;
    title: string;
    titleTier: 1 | 2 | 3;
    project: string;
    isArchived: boolean;
    supportsTerminal: boolean;
    running: boolean;
    waiting: boolean;
};
export type SessionChain = {
    chainKey: string;
    agent: string;
    lastActivityMs: number;
    members: SessionMember[];
};
export type SessionsResponse = {
    chains: SessionChain[];
    cwds: string[];
};
export type TurnView = {
    id: string;
    turnId: string;
    key: string;
    agent: string;
    status: string;
    state: "dispatching" | "running" | "stopping" | "orphaned" | "ended";
    sub: "owned" | "monitored" | "adopted" | null;
    outcome: string | null;
    derived: boolean;
    canStop: boolean;
    stopping: boolean;
    channel?: string | undefined;
    stopReason?: string | undefined;
    prompt?: string | undefined;
    error?: string | undefined;
    tokens?: Record<string, any> | undefined;
    eventCount: number;
    startedAt: number;
    endedAt: number | null;
};
export type QueueItemView = {
    id: string;
    text: string;
    fork: boolean;
    queuedAt: number;
};
export type AskView = {
    askId: string;
    key: string;
    turnId: string;
    question: string;
    options: Array<{
        label: string;
        description: string | null;
    }>;
    multiSelect: boolean;
    header: string | null;
    openedAt: number;
    expiresAt: number;
};
export type SessionSnapshot = {
    key: string;
    agent: string;
    running: boolean;
    waiting: boolean;
    host: "idle" | "busy" | "waiting" | "unknown";
    turn: TurnView | null;
    queued: QueueItemView[];
    queueLength: number;
    pendingAsk: AskView | null;
    cursor: TranscriptCursor | null;
};
export type EventsPageResponse = {
    events: BatonEvent[];
    nextBefore: number | null;
    endOffset?: number | undefined;
    cursor?: TranscriptCursor | null | undefined;
    hasMore?: boolean | undefined;
    gap?: boolean | undefined;
};
export type SendMessageRequest = {
    text?: string | undefined;
    message?: string | undefined;
    when?: "auto" | "now" | "interrupt" | undefined;
    fork?: boolean | undefined;
    requestId?: string | undefined;
};
export type SendMessageResponse = {
    queued: boolean;
    turnId?: string | undefined;
    queueId?: string | undefined;
    replayed?: boolean | undefined;
    interrupting?: boolean | undefined;
    afterTurnId?: string | null | undefined;
    queueLength?: number | undefined;
    note?: string | undefined;
};
export type SseFrameV1 = {
    v: 1;
    seq: number;
    cursor?: TranscriptCursor | undefined;
    events?: BatonEvent[] | undefined;
    turn?: TurnView | null | undefined;
    queued?: QueueItemView[] | undefined;
    queueLength?: number | undefined;
    ask?: AskView | undefined;
    askId?: string | undefined;
    host?: "idle" | "busy" | "waiting" | "unknown" | undefined;
    successorKey?: string | undefined;
    reason?: string | undefined;
    snapshot?: SessionSnapshot | undefined;
    resumeCursor?: TranscriptCursor | null | undefined;
};
export { ERROR_CATALOG, errorBody, errorEntry } from "./errors.js";
