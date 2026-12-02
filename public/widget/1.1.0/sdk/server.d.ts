import { type SearchResult } from './types';
export { AISearchError } from './types';
export type { Conversation, SearchResult, Source, Usage } from './types';
/**
 * Server SDK for Node ≥ 18 (PLAN_V2 §12): mint access tokens for your pages, search from your backend, read this
 * month's usage, and tell the platform about changed pages (signed site webhooks). Keep the secret key and the
 * webhook secret in server-side configuration only.
 */
export type AISearchServerOptions = {
    /** The platform's address, e.g. https://ai.example.com. */
    baseUrl: string;
    secretKey: string;
    /** For notifyPageChanged: the website's webhook source ID and secret (dashboard → Crawler → Page-update webhook). */
    webhook?: {
        sourceId: string;
        secret: string;
    };
    fetch?: typeof fetch;
};
export type AccessToken = {
    accessToken: string;
    tokenType: 'Bearer';
    expiresAt: string;
};
export type UsageReport = {
    period: string;
    website: {
        searches: number;
        tokens: number;
        quota: {
            searches: number | null;
            tokens: number | null;
        };
    };
    client: {
        searches: number;
        tokens: number;
        quota: {
            searches: number | null;
            tokens: number | null;
        };
        overQuota: 'reject' | 'throttle';
    };
    remaining: {
        searches: number | null;
        tokens: number | null;
    };
};
export type PageEvent = {
    event: 'page.created' | 'page.updated' | 'page.deleted';
    url: string;
};
export type PageEventResult = {
    url: string;
    outcome: 'queued' | 'ignored';
    reason?: string;
};
/** At most this many events go in one webhook request (the API's limit). */
export declare const MAX_EVENTS_PER_REQUEST = 50;
/** `v1=<hex HMAC-SHA-256(secret, "<timestamp>.<body>")>`, as the platform verifies it. */
export declare function signWebhook(secret: string, timestamp: number, body: string): string;
export declare class AISearchServer {
    #private;
    constructor(o: AISearchServerOptions);
    /**
     * A short-lived token for one page view. `origin` binds it to your site's origin (it must be on the website's
     * allowed origins); `subject` (e.g. your user ID) enables per-visitor limits and is stored only as an HMAC.
     */
    createAccessToken(o?: {
        ttlSeconds?: number;
        origin?: string;
        subject?: string;
    }): Promise<AccessToken>;
    /** One answer; pass the previous answer's `conversation.token` for a follow-up. */
    search(query: string, opts?: {
        conversation?: string;
    }): Promise<SearchResult>;
    usage(): Promise<UsageReport>;
    /**
     * Reports created, updated or deleted pages, signed with the webhook secret. The platform fetches each page
     * itself; deleted pages are checked, not trusted. Sent in batches of 50; returns one result per URL.
     */
    notifyPageChanged(events: PageEvent | PageEvent[]): Promise<PageEventResult[]>;
}
