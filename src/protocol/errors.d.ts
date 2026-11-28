/**
 * Look up catalog metadata for an error code.
 * @param {string} code
 * @returns {Readonly<ErrorCatalogEntry> | null}
 */
export function errorEntry(code: string): Readonly<ErrorCatalogEntry> | null;
/**
 * Construct canonical P4 wire error envelope `{ error: { code, message, fix } }`.
 * Falls back to ERROR_CATALOG defaults when `message` or `fix` is omitted.
 *
 * @param {string} code
 * @param {string} [message]
 * @param {string} [fix]
 * @param {Record<string, unknown>} [extra]
 */
export function errorBody(code: string, message?: string, fix?: string, extra?: Record<string, unknown>): {
    error: {
        retryable?: boolean | undefined;
        code: string;
        message: string;
        fix: string;
    };
};
/**
 * Centralized error code catalog (§9.4, P4).
 *
 * Single source of truth for error codes, HTTP status, i18n keys, retryability,
 * and default human-readable `message` / `fix` strings. Exported into `@baton/protocol`
 * so clients map codes cleanly while still working with server-supplied prose (P4).
 */
/**
 * @typedef {{
 *   code: string,
 *   httpStatus: number,
 *   i18nKey: string,
 *   retryable: boolean,
 *   message: string,
 *   fix: string,
 * }} ErrorCatalogEntry
 */
/** @type {Readonly<Record<string, Readonly<ErrorCatalogEntry>>>} */
export const ERROR_CATALOG: Readonly<Record<string, Readonly<ErrorCatalogEntry>>>;
export type ErrorCatalogEntry = {
    code: string;
    httpStatus: number;
    i18nKey: string;
    retryable: boolean;
    message: string;
    fix: string;
};
