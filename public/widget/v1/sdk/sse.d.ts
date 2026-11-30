/**
 * Reads server-sent events from a fetch response body (the platform sends `event:` and a single-line JSON `data:`
 * per event, and `:` comment heartbeats). Works in browsers and Node ≥ 18.
 */
export type ServerEvent = {
    event: string;
    data: unknown;
};
export declare function readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerEvent>;
