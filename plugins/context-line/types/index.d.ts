export type Line = {
    tokens: number
    window: number
    percent: number
    folder: string
    branch: string
    status: string
    failed: boolean
    // Whole minutes the prompt cache has left, 0 once it is cold; null before the first response. Absent in a line stored by 1.0.
    cacheMinutes?: number | null
    // How long the cache lives after a request, in minutes: 5 or 60.
    cacheTtlMinutes?: number
    // When the cache expires, in $.clock.now()'s milliseconds; null when nothing is cached.
    cacheExpiresAt?: number | null
    // What the next message writes to the cache again once it is cold; null where the engine has no figure (right after a compaction).
    cacheRecacheTokens?: number | null
}

declare module 'claude-code' {
    interface PluginState {
        'context-line': { line: Line | null }
    }
}
