import { type PublicConfig, type SearchOptions, type SearchResult, type StreamHandlers } from './types';
export { AISearchError } from './types';
export type { Conversation, PublicConfig, SearchOptions, SearchResult, Source, StreamHandlers, Usage, WidgetSettings } from './types';
/**
 * Browser SDK (PLAN_V2 §12). Uses either a publishable site key (rag_pk_…, only from the website's allowed origins)
 * or short-lived access tokens from the site's own backend. A secret key (rag_sk_…) is refused: it must never be in
 * a page. Tokens are kept in memory only; requests never send cookies.
 */
export type TokenResponse = {
    accessToken: string;
    expiresAt?: string;
};
export type AISearchOptions = {
    /** The platform's address, e.g. https://ai.example.com. */
    baseUrl: string;
    siteKey?: string;
    /** Returns a fresh access token (from your backend's token route). Called again 60 s before expiry. */
    getToken?: () => Promise<TokenResponse | string>;
    fetch?: typeof fetch;
};
/** A token is renewed this long before it expires. */
export declare const TOKEN_REFRESH_MARGIN_MS = 60000;
export declare class AISearch {
    #private;
    constructor(o: AISearchOptions);
    /** The website's public widget settings. */
    config(): Promise<PublicConfig>;
    /** One answer with its sources. Pass the previous answer's `conversation.token` as `conversation` for a follow-up. */
    search(query: string, opts?: SearchOptions): Promise<SearchResult>;
    /**
     * The same answer, streamed: progress, then the checked answer in pieces, then sources. Resolves with the full
     * result; rejects with AISearchError (also for an error that arrives after the stream opened).
     */
    searchStream(query: string, handlers?: StreamHandlers, opts?: SearchOptions): Promise<SearchResult>;
    /** Rates an answer (one rating per answer; the last one counts). */
    feedback(requestId: string, rating: 'up' | 'down', comment?: string): Promise<void>;
}
