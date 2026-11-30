/** Shapes of the client API v1 (PLAN_V2 §11), shared by the browser SDK, the server SDK and the widget. */
export type Source = {
    id: string;
    pageId: string;
    title: string | null;
    url: string;
    snippet: string;
    similarity: number | null;
};
/** Tokens of the answer model as the provider reported them. */
export type Usage = {
    inputTokens: number;
    outputTokens: number;
    estimated: boolean;
};
export type SearchResult = {
    requestId: string;
    /** Plain text with [cN] markers pointing at `sources`. */
    answer: string;
    /** True with the fixed "not enough information" answer and no sources. */
    insufficientContext: boolean;
    sources: Source[];
    usage: Usage;
};
export type WidgetSettings = {
    assistantName: string;
    welcomeMessage: string;
    placeholder: string;
    suggestedQuestions: string[];
    language: string;
    theme: 'light' | 'dark' | 'auto';
    primaryColor: string;
    logoUrl: string | null;
    position: 'bottom-right' | 'bottom-left' | 'inline';
    showSources: boolean;
    feedback: boolean;
    poweredBy: boolean;
};
export type PublicConfig = {
    website: {
        name: string;
    };
    widget: WidgetSettings;
    limits: {
        maxQueryChars: number;
    };
    streaming: boolean;
};
export type SearchStage = 'retrieving' | 'generating';
export type StreamHandlers = {
    onStatus?: (stage: SearchStage) => void;
    /** A piece of the checked answer, and the answer so far. */
    onDelta?: (delta: string, answerSoFar: string) => void;
    onSources?: (sources: Source[]) => void;
};
/** Every refused request: the API's error code and message, the HTTP status, and the request ID to quote. */
export declare class AISearchError extends Error {
    readonly code: string;
    readonly status: number;
    readonly requestId: string | null;
    readonly retryAfterSeconds: number | null;
    name: string;
    constructor(code: string, message: string, status: number, requestId?: string | null, retryAfterSeconds?: number | null);
}
/** Turns a non-2xx response into an AISearchError (the body may not be JSON, e.g. from a proxy). */
export declare function errorFrom(res: Response): Promise<AISearchError>;
/** The platform's origin from a URL; refuses anything but http(s). */
export declare function originOf(baseUrl: string): string;
