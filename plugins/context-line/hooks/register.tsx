import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionPromptCache } from 'claude-code'

import type { Line } from '../types'

const line = atom({ plugin: 'context-line', key: 'line' } as const, null)

const POLL_MS = 5000
const BAR_CELLS = 20
const BAR_WIDTH = 160
const BAR_HEIGHT = 8

const STATUS_MS = 8000
const FAILURE_MS = 30000

const EMPTY: Line = { tokens: 0, window: 0, percent: 0, folder: '', branch: '', status: '', failed: false }

let inFlight = false
let isCompacting = false
let statusSeq = 0
let countedFor = -1
let counted = 0
// A breakdown estimates the whole context on every call, while the plain usage call is free. So the compaction window it measures
// against is read once per model window and again after every measurement, and the estimate only while there is no API figure.
let windowFor = -1
let compactWindow = 0
// The directory the folder and branch were read in. Desktop starts a spare session in its own folder (~/.claude/spares/spare-…) and moves
// it to the project when a new session claims it, after session.start has read the spare's folder, so the poll reads the place again once
// the directory changes.
let placeCwd: string | undefined

const format = (tokens: number): string => (tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : `${tokens}`)

const bar = (percent: number): { filled: string; empty: string } => {
    const cells = Math.min(BAR_CELLS, Math.max(0, Math.round((percent / 100) * BAR_CELLS)))

    return { filled: '█'.repeat(cells), empty: '░'.repeat(BAR_CELLS - cells) }
}

// Desktop draws the SVG as an image, so the track is a translucent grey that reads on a light and a dark theme alike.
const barSvg = (percent: number, tokens: number, window: number): string => {
    const [from, to] = percent >= 90 ? ['#dc2626', '#f87171'] : percent >= 70 ? ['#d97706', '#fbbf24'] : ['#2563eb', '#60a5fa']
    const ratio = window > 0 ? Math.min(1, Math.max(0, tokens / window)) : 0
    const fill = ratio === 0 ? 0 : Math.max(BAR_HEIGHT, Math.round(ratio * BAR_WIDTH))
    const radius = BAR_HEIGHT / 2

    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${BAR_WIDTH}" height="${BAR_HEIGHT}" viewBox="0 0 ${BAR_WIDTH} ${BAR_HEIGHT}">` +
        `<defs><linearGradient id="g" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs>` +
        `<rect width="${BAR_WIDTH}" height="${BAR_HEIGHT}" rx="${radius}" fill="#808080" fill-opacity="0.25"/>` +
        (fill > 0 ? `<rect width="${fill}" height="${BAR_HEIGHT}" rx="${radius}" fill="url(#g)"/>` : '') +
        '</svg>'
    )
}

type CacheFigures = {
    cacheMinutes: number | null
    cacheTtlMinutes: number
    cacheExpiresAt: number | null
    cacheRecacheTokens: number | null
}

type CacheView = { fraction: number; level: 'ok' | 'low' | 'cold'; alt: string; detail: string }

const RING_SIZE = 14
const RING_STROKE = 2.5
// The bar's own blue, amber and red, so the ring and the bar read as one set.
const RING_COLORS = { ok: '#3b82f6', low: '#f59e0b', cold: '#ef4444' } as const
const TEXT_COLORS = { ok: 'blue', low: 'yellow', cold: 'red' } as const

// Minutes are rounded up, so the ring only turns cold once the cache really is.
const cacheFigures = async ($: EngineInterface, cache: SessionPromptCache | undefined): Promise<CacheFigures> => {
    const cacheTtlMinutes = cache?.ttl === '5m' ? 5 : 60

    if (cache === undefined) {
        return { cacheMinutes: null, cacheTtlMinutes, cacheExpiresAt: null, cacheRecacheTokens: null }
    }

    const left = cache.isWarm && cache.expiresAt !== undefined ? cache.expiresAt - (await $.clock.now()) : 0

    return {
        cacheMinutes: left > 0 ? Math.ceil(left / 60000) : 0,
        cacheTtlMinutes,
        cacheExpiresAt: cache.expiresAt ?? null,
        cacheRecacheTokens: cache.recacheTokens ?? null,
    }
}

const clockTime = (ms: number): string => {
    const at = new Date(ms)

    return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

// The ring empties as the cache ages: amber in the last tenth of its lifetime (a minute at least), red once cold, when the next
// message writes the whole context to the cache again.
const cacheView = (current: Line): CacheView | null => {
    const minutes = current.cacheMinutes

    if (minutes === null || minutes === undefined) {
        return null
    }

    if (minutes === 0) {
        const recache = format(current.cacheRecacheTokens ?? current.tokens)

        return { fraction: 0, level: 'cold', alt: 'Prompt cache cold', detail: `Cache cold  ·  next message re-caches ${recache}` }
    }

    const ttl = current.cacheTtlMinutes ?? 60
    const until = current.cacheExpiresAt === null || current.cacheExpiresAt === undefined ? '' : `  ·  until ${clockTime(current.cacheExpiresAt)}`

    return {
        fraction: Math.min(1, minutes / ttl),
        level: minutes <= Math.max(1, ttl / 10) ? 'low' : 'ok',
        alt: `Prompt cache ${minutes} min left`,
        detail: `Cache  ${minutes}m left${until}`,
    }
}

// A track like the bar's, the arc what is left of the lifetime from twelve o'clock; a cold cache is a red ring with no arc.
const ringSvg = (view: CacheView): string => {
    const centre = RING_SIZE / 2
    const radius = (RING_SIZE - RING_STROKE) / 2
    const length = 2 * Math.PI * radius
    const circle = `cx="${centre}" cy="${centre}" r="${radius}" fill="none" stroke-width="${RING_STROKE}"`
    const track = view.level === 'cold' ? `stroke="${RING_COLORS.cold}"` : 'stroke="#808080" stroke-opacity="0.3"'
    const arc =
        view.level === 'cold' || view.fraction <= 0
            ? ''
            : `<circle ${circle} stroke="${RING_COLORS[view.level]}" stroke-linecap="round" ` +
              `stroke-dasharray="${(view.fraction * length).toFixed(2)} ${length.toFixed(2)}" transform="rotate(-90 ${centre} ${centre})"/>`

    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${RING_SIZE}" height="${RING_SIZE}" viewBox="0 0 ${RING_SIZE} ${RING_SIZE}">` +
        `<circle ${circle} ${track}/>` +
        arc +
        '</svg>'
    )
}

const ringGlyph = (view: CacheView): string =>
    view.level === 'cold' ? '○' : view.fraction > 0.875 ? '●' : view.fraction > 0.625 ? '◕' : view.fraction > 0.375 ? '◑' : view.fraction > 0.125 ? '◔' : '○'

const refreshContext = async ($: EngineInterface): Promise<void> => {
    if (inFlight) {
        return
    }

    inFlight = true

    try {
        const { context, promptCache } = await $.session.usage()
        const api = context.tokens ?? 0
        let est = 0

        if (api === 0 || context.window !== windowFor) {
            const breakdown = (await $.session.usage({ breakdown: 'summary' })).context.breakdown

            est = breakdown?.totalTokens ?? 0
            compactWindow = breakdown?.rawMaxTokens ?? context.window
            windowFor = context.window
        }

        // Until the first response after a compaction there is no API figure and the local estimate overshoots by ~10%.
        // The token-count figure matches the Context card, so count it, and again only when the estimate moves. It sends a request
        // per tool and memory file, so a session nobody draws (a Desktop spare waiting to be claimed) keeps the estimate.
        if (api > 0) {
            countedFor = -1
        } else if (est !== countedFor && (await $.session.surfaces()).length > 0) {
            counted = (await $.session.usage({ breakdown: 'full' })).context.breakdown?.totalTokens ?? 0
            countedFor = est
        }

        const tokens = api > 0 ? api : countedFor === est && counted > 0 ? counted : est
        const window = compactWindow
        const percent = window > 0 ? Math.round((tokens / window) * 100) : 0
        const cache = await cacheFigures($, promptCache)
        const shown = await read($, line)

        // Every write redraws the band and Desktop drops the hover on a redraw, so a poll that found nothing new must not write.
        // The ring counts whole minutes, so between turns the countdown writes once a minute at most.
        if (
            shown !== null &&
            shown.tokens === tokens &&
            shown.window === window &&
            shown.percent === percent &&
            shown.cacheMinutes === cache.cacheMinutes &&
            shown.cacheTtlMinutes === cache.cacheTtlMinutes &&
            shown.cacheExpiresAt === cache.cacheExpiresAt &&
            shown.cacheRecacheTokens === cache.cacheRecacheTokens
        ) {
            return
        }

        await update($, line, previous => ({ ...(previous ?? EMPTY), tokens, window, percent, ...cache }))
    } finally {
        inFlight = false
    }
}

const refreshPlace = async ($: EngineInterface): Promise<void> => {
    const cwd = await $.session.cwd()

    placeCwd = cwd

    const folder = cwd.split('/').filter(Boolean).pop() ?? cwd
    const git = await $.process.run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd })
    const branch = git.exitCode === 0 ? git.stdout.trim() : ''

    await update($, line, previous => ({ ...(previous ?? EMPTY), folder, branch }))
}

const followPlace = async ($: EngineInterface): Promise<void> => {
    if ((await $.session.cwd()) !== placeCwd) {
        await refreshPlace($)
    }
}

// The outcome is drawn in the band, not as a toast: a plugin shows one toast at a time, so a second one sent right after the first never appears.
// A newer status wins over the timer of an older one.
const setStatus = async ($: EngineInterface, status: string, failed: boolean, clearAfterMs?: number): Promise<void> => {
    statusSeq += 1

    const seq = statusSeq

    await update($, line, previous => ({ ...(previous ?? EMPTY), status, failed }))

    if (clearAfterMs !== undefined) {
        $.clock.after(clearAfterMs, () => {
            if (seq === statusSeq) {
                void update($, line, previous => ({ ...(previous ?? EMPTY), status: '', failed: false }))
            }
        })
    }
}

const pressCompact = async ($: EngineInterface, isWorking: boolean): Promise<void> => {
    if (isCompacting) {
        return
    }

    if (isWorking) {
        await setStatus($, 'Compact needs the turn to finish first', true, STATUS_MS)

        return
    }

    isCompacting = true

    try {
        // $.session.compact() is refused on Desktop ("not available in a headless session yet"), so run the slash command as typed.
        const result = await $.command.run({ command: 'compact' })

        await setStatus($, result.text?.trim() || 'Compacted', false, STATUS_MS)
    } catch (error) {
        await setStatus($, `Compaction failed: ${error instanceof Error ? error.message : String(error)}`, true, FAILURE_MS)
    } finally {
        isCompacting = false
    }

    await refreshContext($)
}

export const register: Register = on => {
    on('session.start', async ($, e, next) => {
        await refreshPlace($)
        await refreshContext($)

        // A compaction fires neither session.measure nor turn.complete, and under a managed install session.compact and session.append
        // never reach this plugin, so re-read the usage on a timer.
        $.clock.every(POLL_MS, () => {
            void followPlace($)
            void refreshContext($)
        })

        return next(e)
    })

    on('session.measure', async ($, e, next) => {
        // /autocompact or a settings change may have moved the compaction window, which the model's window does not show.
        windowFor = -1
        await refreshContext($)

        return next(e)
    })

    on('turn.complete', async ($, e, next) => {
        await refreshPlace($)
        await refreshContext($)

        return next(e)
    })

    on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
        const current = await read($, line)

        if (e.props.hasSurvey || current === null || current.window === 0) {
            return next(e)
        }

        const elements = $.ui.resolve(e)
        const { Box, Button, Text } = elements
        // The terminal's table carries an Svg that draws nothing, so it keeps the block bar.
        const Svg = e.surface !== 'terminal' && 'Svg' in elements ? elements.Svg : undefined
        const color = current.percent >= 90 ? 'red' : current.percent >= 70 ? 'yellow' : undefined
        const place = [current.folder, current.branch].filter(Boolean).join('  ·  ')
        // Each keyed Box reveals its own details while the pointer is over it: the cache's time over the ring, the context's figures
        // and the Compact button over the bar. A terminal has no pointer, so it keeps them drawn.
        const reveal = e.surface === 'terminal' ? {} : ({ display: 'none', hover: { display: 'flex' } } as const)
        const { filled, empty } = bar(current.percent)
        const cache = cacheView(current)

        return (
            <Box width="100%">
                <Box flexGrow={1} gap={2}>
                    <Text dimColor>{place}</Text>
                    {current.status === '' ? null : (
                        <Text color={current.failed ? 'red' : undefined} dimColor={!current.failed}>
                            {current.status}
                        </Text>
                    )}
                </Box>
                {cache === null ? null : (
                    <Box key="cache" gap={2} alignItems="center" marginRight={2}>
                        <Box {...reveal}>
                            <Text color={cache.level === 'ok' ? undefined : TEXT_COLORS[cache.level]} dimColor={cache.level === 'ok'}>
                                {cache.detail}
                            </Text>
                        </Box>
                        {Svg === undefined ? (
                            <Text color={TEXT_COLORS[cache.level]}>{ringGlyph(cache)}</Text>
                        ) : (
                            <Svg source={ringSvg(cache)} alt={cache.alt} width={RING_SIZE} height={RING_SIZE} />
                        )}
                    </Box>
                )}
                <Box key="context" gap={2} alignItems="center">
                    <Box gap={2} alignItems="center" {...reveal}>
                        <Text color={color} dimColor={color === undefined}>
                            {`Context  ${format(current.tokens)} / ${format(current.window)}`}
                        </Text>
                        <Button
                            key="compact"
                            label="Compact"
                            plain
                            dimColor
                            onPress={() => {
                                void pressCompact($, e.props.isWorking)
                            }}
                        />
                    </Box>
                    <Box gap={1} alignItems="center">
                        {Svg === undefined ? (
                            <Box>
                                <Text color={color}>{filled}</Text>
                                <Text dimColor>{empty}</Text>
                            </Box>
                        ) : (
                            <Svg
                                source={barSvg(current.percent, current.tokens, current.window)}
                                alt={`Context ${current.percent}% used`}
                                width={BAR_WIDTH}
                                height={BAR_HEIGHT}
                            />
                        )}
                        <Text color={color} dimColor={color === undefined}>
                            {current.percent}%
                        </Text>
                    </Box>
                </Box>
            </Box>
        )
    })
}
