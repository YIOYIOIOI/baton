export type LinkAxis = 'ok' | 'retrying' | 'offline' | 'origin' | 'intercepted';
export type ConnectionState = 'online' | 'reconnecting' | 'resyncing' | 'unauthorized' | 'unreachable' | 'intercepted';

export type Probe =
  | { networkError: true }
  | {
      networkError?: false;
      status: number;
      header: (name: string) => string | null;
      type?: string;
    };

export declare class BatonApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fix: string;
  readonly retryable: boolean;
  constructor(status: number, code: string, message: string, fix?: string, retryable?: boolean);
}

export declare class BatonLinkError extends Error {
  readonly link: LinkAxis;
  constructor(link: LinkAxis, message: string);
}

export declare const HEARTBEAT_MS: number;
export declare const STALE_AFTER_MS: number;
export declare function classifyProbe(p: Probe): LinkAxis;
export declare function probeOf(res: Response): Probe;
export declare function isStopwatchStale(lastHeardAt: number, now?: number): boolean;
export declare function linkToConnectionState(
  link: LinkAxis,
  opts?: { authorized?: boolean; resyncing?: boolean },
): ConnectionState;

export interface ConnectionSnapshot {
  readonly state: ConnectionState;
  readonly lastHeardAt: number;
  readonly reason: string | null;
  readonly attempt: number;
}

export interface ConnectionMachine {
  getSnapshot(): ConnectionSnapshot;
  subscribe(listener: (snap: ConnectionSnapshot) => void): () => void;
  markOnline(now?: number): ConnectionSnapshot;
  markHeard(now?: number): ConnectionSnapshot;
  markReconnecting(reason?: string | null): ConnectionSnapshot;
  markResyncing(reason?: string | null): ConnectionSnapshot;
  markUnauthorized(reason?: string | null): ConnectionSnapshot;
  markUnreachable(reason?: string | null): ConnectionSnapshot;
  markIntercepted(reason?: string | null): ConnectionSnapshot;
  applyLink(link: LinkAxis, reason?: string | null): ConnectionSnapshot;
}

export declare const CONNECTION_STATES: Readonly<{
  ONLINE: 'online';
  RECONNECTING: 'reconnecting';
  RESYNCING: 'resyncing';
  UNAUTHORIZED: 'unauthorized';
  UNREACHABLE: 'unreachable';
  INTERCEPTED: 'intercepted';
}>;

export declare function createConnectionMachine(initialState?: ConnectionState): ConnectionMachine;

export interface TranscriptCursor {
  fileId: string;
  offset: number;
}

export interface SseV1Frame {
  id: string | null;
  type: string;
  data: any;
}

export interface SseParseResult {
  frames: SseV1Frame[];
  heardFromServer: boolean;
  rest: string;
  lastId: string | null;
}

export declare function parseSseV1Chunk(buffered: string): SseParseResult;
export declare function readSseV1Frames(
  body: ReadableStream<Uint8Array>,
  onHeartbeat?: () => void,
  onId?: (id: string) => void,
): AsyncGenerator<SseV1Frame>;
export declare function formatCursor(cursor: TranscriptCursor | null | undefined): string | null;
export declare function parseCursor(raw: string | null | undefined): TranscriptCursor | null;
export declare function mergeEventsById<T extends { id: string }>(
  existing: T[],
  incoming: T[],
): { events: T[]; added: T[] };
export declare function normalizeClientTurn(v1Turn: any, fallbackKey?: string): any;
export declare function createSessionStream(opts: Record<string, any>): {
  reconnectNow(): void;
  setCursor(next: TranscriptCursor | null): void;
  getCursor(): TranscriptCursor | null;
  getLastEventId(): string | null;
  stop(): void;
};

export type SendMode = 'auto' | 'interrupt';
export type SendIntent = { id: string; message: string; fork: boolean; when: SendMode; startedAt?: number };
export declare function sendIntent(
  previous: SendIntent | null,
  message: string,
  fork: boolean,
  when: SendMode,
): SendIntent;
export declare function isSendAccepted(value: unknown): boolean;
export declare function canRetrySend(startedAt: unknown, now?: number): boolean;
export declare function historyAfter<E extends { id: string; offset: number }>(
  from: number,
  read: (before?: number) => Promise<{ events: E[]; nextBefore: number | null; endOffset: number }>,
  active: () => boolean,
): Promise<{ events: E[]; endOffset: number }>;

export type CreationStatus = {
  turnId: string;
  creationId?: string;
  status: 'unconfirmed' | 'identified' | 'landed' | 'failed';
  key: string | null;
  sessionId: string | null;
  error?: string;
};
export type CreationReceipt = { turnId: string; statusUrl: string | undefined };
export declare function watchCreation(
  receipt: CreationReceipt,
  read: (url: string, signal: AbortSignal) => Promise<CreationStatus>,
  onIdentified: (key: string) => void,
  onFailure: (message: string) => void,
): () => void;

export type BrowserLock = 'pending' | 'locked' | 'pairing' | null;
export declare const LOCK_KEY: string;
export declare function getBrowserLock(): BrowserLock;
export declare function onBrowserLock(change: () => void): () => void;
export declare function draftScope(origin: string, principal: string, generation?: string): string;
export declare function rememberBrowserScope(scope: string): void;
export declare function lockBrowser(): Promise<void>;
export declare function unlockPairedBrowser(): void;
export declare function pairBrowser(pair: () => Promise<{ ok: true; deviceId?: string } | null>): Promise<void>;
export declare function retryBrowserUnpair(): Promise<boolean>;

export type ToolKind = 'read' | 'search' | 'edit' | 'shell' | 'web' | 'agent' | 'ask' | 'other';
export type Bead = 'read' | 'edit' | 'shell' | 'ask' | 'other';
export declare function coerce(v: unknown): unknown;
export declare function displayName(name: string): string;
export declare function shortPath(p: string): string;
export declare function kindOf(name: string | null | undefined, input: unknown): ToolKind;
export declare function beadOf(kind: ToolKind): Bead;
export declare function filesOf(name: string | null | undefined, input: unknown): string[];
export declare function commandOf(name: string | null | undefined, input: unknown): string | null;
export declare function webQuery(name: string | null | undefined, input: unknown, rec?: Record<string, unknown> | null): string | null;
export declare function groupEvents<T extends { id: string; kind: string; tool?: any; error?: any }>(events: T[]): any[];
export declare function segmentEvents<T extends { id: string; kind: string; tool?: any; error?: any }>(events: T[]): any[];
export declare function summarizeTools(items: any[], locale?: 'en' | 'zh'): string;
export declare function liveLabel(steps: any[]): string;
export declare function failedOf(pair: { call: any; result?: any }): boolean;
export declare function doingOf(events: any[]): string | null;
export declare function argOf(name: string | null | undefined, input: unknown): string;

export type Token = { start: number; end: number; query: string; atStart: boolean };
export type SlashGroup = 'builtin' | 'skill' | 'plugin';
export type SlashChip = { mention: string; name: string; desc: string | null; group: SlashGroup };
export type SlashIconName =
  | 'timer' | 'compress' | 'gauge' | 'refresh' | 'list' | 'clock' | 'shield' | 'spark'
  | 'globe' | 'sliders' | 'wrench' | 'users' | 'bolt' | 'doc' | 'plug' | 'command';
export declare function mentionMarksFor(agentCap?: { mentionSigil?: string } | null): string;
export declare function tokenAt(value: string, caret: number, marks?: string): Token | null;
export declare function replaceToken(value: string, t: Token, insert: string): { value: string; caret: number };
export declare function stripToken(value: string, t: Token): { body: string; caret: number };
export declare function splitLeadingCommands(
  value: string,
  known: ReadonlyMap<string, SlashChip>,
  marks?: string,
): { chips: SlashChip[]; body: string };
export declare function joinCommandDraft(chips: readonly SlashChip[], body: string): string;
export declare function commandIcon(name: string, group: SlashGroup): SlashIconName;

export type SentFile = { relative: string; label: string; isImage: boolean };
export declare const ATTACH_HEADING: string;
export declare function fmtBytes(n: number): string;
export declare function isImageName(name: string): boolean;
export declare function attachmentSuffix(list: { relative: string; bytes: number }[]): string;
export declare function splitAttachments(text: string): { body: string; files: SentFile[] };

export declare function createBatonClient(opts?: Record<string, any>): any;
