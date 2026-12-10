import { expect, mock, test } from 'claude-code/testing'

const BAND = {
    plugin: 'context-line',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

const USAGE = {
    startedAt: 0,
    context: { tokens: 106500, window: 1000000, percent: 11, breakdown: { totalTokens: 106500, rawMaxTokens: 500000 } },
    rateLimits: [],
}

const COMPACTED = { text: 'Compacted' }

test('one press on the Compact button compacts and the outcome clears itself', async ($, on) => {
    const clock = mock.clock(on)
    const compactions: string[] = []

    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: '/work/app' }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'feature/login\n', stderr: '' } }))
    on('session.usage', () => ({ value: USAGE }))
    on('command.run', () => {
        compactions.push('compact')

        return COMPACTED
    })

    await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })

    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    expect((await ui.find({ type: 'Text', text: /^21%$/ }))?.text).toBe('21%')
    expect((await ui.find({ type: 'Text', text: /feature\/login/ }))?.text).toContain('app')
    expect((await ui.find({ key: 'compact' }))?.text).toBe('Compact')
    expect(await ui.find({ type: 'Svg' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Context$/ })).toBeUndefined()
    expect(JSON.stringify(await ui.drawn())).toContain('linearGradient')

    // The details and the button sit in a Box that is hidden until the pointer is over the keyed Box around the bar.
    const drawn = JSON.stringify(await ui.drawn())

    expect(drawn).toContain('Context  106.5k / 500.0k')
    expect(drawn).toContain('"display":"none"')
    expect(drawn).toContain('"hover":{"display":"flex"}')

    await ui.press({ key: 'compact' })
    expect(compactions).toHaveLength(1)
    expect((await ui.find({ type: 'Text', text: /^Compacted$/ }))?.text).toBe('Compacted')
    expect((await ui.find({ key: 'compact' }))?.text).toBe('Compact')

    await clock.advance(8000)
    expect(await ui.find({ type: 'Text', text: /^Compacted$/ })).toBeUndefined()

    await ui.unmount()
})

test('a poll with unchanged usage keeps the figure and one with new usage updates it', async ($, on) => {
    const clock = mock.clock(on)
    const polls: number[] = []
    let tokens = 106500

    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: '/work/app' }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'feature/login\n', stderr: '' } }))
    on('session.usage', () => {
        polls.push(tokens)

        return { value: { ...USAGE, context: { ...USAGE.context, tokens } } }
    })

    await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })

    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    await clock.advance(5000)
    await clock.advance(5000)
    expect(polls.length).toBeGreaterThan(2)
    expect((await ui.find({ type: 'Text', text: /^21%$/ }))?.text).toBe('21%')

    tokens = 120000
    await clock.advance(5000)
    expect((await ui.find({ type: 'Text', text: /^24%$/ }))?.text).toBe('24%')
    expect((await ui.find({ type: 'Text', text: /Context  120\.0k \/ 500\.0k/ }))?.text).toContain('120.0k')

    await ui.unmount()
})

test('the output of the compact command is shown in the band and clears itself', async ($, on) => {
    const clock = mock.clock(on)

    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: '/work/app' }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'feature/login\n', stderr: '' } }))
    on('session.usage', () => ({ value: USAGE }))
    on('command.run', () => ({ text: 'Nothing to compact' }))

    await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })

    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    await ui.press({ key: 'compact' })
    expect((await ui.find({ type: 'Text', text: /Nothing to compact/ }))?.text).toBe('Nothing to compact')

    await clock.advance(8000)
    expect(await ui.find({ type: 'Text', text: /Nothing to compact/ })).toBeUndefined()

    await ui.unmount()
})

test('a press while a turn runs does not compact and says to wait', async ($, on) => {
    const compactions: string[] = []

    mock.clock(on)
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: '/work/app' }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'feature/login\n', stderr: '' } }))
    on('session.usage', () => ({ value: USAGE }))
    on('command.run', () => {
        compactions.push('compact')

        return COMPACTED
    })

    await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })

    const ui = await $.ui.mount({ ...BAND, props: { ...BAND.props, isWorking: true }, surface: 'desktop' })

    await ui.press({ key: 'compact' })
    expect(compactions).toHaveLength(0)
    expect((await ui.find({ type: 'Text', text: /turn to finish/ }))?.text).toBe('Compact needs the turn to finish first')

    await ui.unmount()
})

test('the cache ring empties by the minute, turns amber near the end and red once cold, behind its own hover', async ($, on) => {
    const clock = mock.clock(on)
    const start = clock.now()
    let promptCache: { isWarm: boolean; expiresAt?: number; ttl: '5m' | '1h'; recacheTokens?: number } | undefined = undefined

    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: '/work/app' }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'feature/login\n', stderr: '' } }))
    on('session.usage', () => ({ value: promptCache === undefined ? USAGE : { ...USAGE, promptCache } }))

    await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })

    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    const cacheBox = async (): Promise<string> => JSON.stringify((await ui.find({ key: 'cache' })) ?? null)

    // Before the first response there is no cache to show.
    expect(await ui.find({ key: 'cache' })).toBeUndefined()

    promptCache = { isWarm: true, expiresAt: start + 42 * 60000 + 30000, ttl: '1h' }
    await clock.advance(5000)

    let drawn = await cacheBox()

    expect(drawn).toContain('Prompt cache 43 min left')
    expect(drawn).toContain('#3b82f6')
    expect(drawn).toContain('stroke-dasharray')
    expect(drawn).toMatch(/Cache {2}43m left {2}· {2}until \d\d:\d\d/)
    expect(drawn).toContain('"hover":{"display":"flex"}')

    // Each hover reveals its own details: the time over the ring, the figures and the button over the bar.
    const context = JSON.stringify(await ui.find({ key: 'context' }))

    expect(context).toContain('Context  106.5k / 500.0k')
    expect(context).not.toContain('Cache')
    expect(drawn).not.toContain('Compact')

    await clock.advance(60000)
    expect(await cacheBox()).toContain('Prompt cache 42 min left')

    promptCache = { isWarm: true, expiresAt: clock.now() + 5 * 60000, ttl: '1h' }
    await clock.advance(5000)
    drawn = await cacheBox()
    expect(drawn).toContain('Cache  5m left')
    expect(drawn).toContain('#f59e0b')
    expect(drawn).toContain('"color":"yellow"')

    promptCache = { isWarm: false, expiresAt: clock.now() - 1000, ttl: '1h', recacheTokens: 98000 }
    await clock.advance(5000)
    drawn = await cacheBox()
    expect(drawn).toContain('Prompt cache cold')
    expect(drawn).toContain('Cache cold  ·  next message re-caches 98.0k')
    expect(drawn).toContain('#ef4444')
    expect(drawn).not.toContain('stroke-dasharray')

    await ui.unmount()
})

test('on a terminal the cache is a coloured glyph with its time drawn beside it', async ($, on) => {
    const clock = mock.clock(on)
    let expiresAt = clock.now() + 4 * 60000

    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: '/work/app' }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'feature/login\n', stderr: '' } }))
    on('session.usage', () => ({ value: { ...USAGE, promptCache: { isWarm: true, expiresAt, ttl: '5m' } } }))

    await $.session.start({ cwd: '/work/app', surface: 'terminal', isInteractive: true })

    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

    expect((await ui.find({ type: 'Text', text: /^[●◕◑◔○]$/ }))?.text).toBe('◕')
    expect((await ui.find({ type: 'Text', text: /^Cache / }))?.text).toMatch(/^Cache {2}4m left/)
    expect(JSON.stringify(await ui.find({ key: 'cache' }))).toContain('"color":"blue"')

    // A five-minute cache turns amber only in its last minute.
    expiresAt = clock.now() + 40000
    await clock.advance(5000)
    expect((await ui.find({ type: 'Text', text: /^[●◕◑◔○]$/ }))?.text).toBe('◔')
    expect(JSON.stringify(await ui.find({ key: 'cache' }))).toContain('"color":"yellow"')

    await ui.unmount()
})

test('the terminal has no Svg and keeps the block bar', async ($, on) => {
    mock.clock(on)

    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: '/work/app' }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'feature/login\n', stderr: '' } }))
    on('session.usage', () => ({ value: USAGE }))

    await $.session.start({ cwd: '/work/app', surface: 'terminal', isInteractive: true })

    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

    expect(await ui.find({ type: 'Svg' })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /█/ }))?.text).toContain('█')

    // No pointer on a terminal, so the details and the button stay drawn.
    expect(JSON.stringify(await ui.drawn())).not.toContain('"display":"none"')
    expect((await ui.find({ type: 'Text', text: /Context  106\.5k \/ 500\.0k/ }))?.text).toContain('106.5k')
    expect((await ui.find({ key: 'compact' }))?.text).toBe('Compact')

    await ui.unmount()
})

test('a Desktop spare moved to the project shows the project folder and branch by the next poll', async ($, on) => {
    const clock = mock.clock(on)
    const spare = '/Users/someone/.claude/spares/spare-Z5d74l'
    let cwd = spare

    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: cwd }))
    on('process.run', () => ({
        value: cwd === spare ? { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' } : { exitCode: 0, stdout: 'dev\n', stderr: '' },
    }))
    on('session.usage', () => ({ value: USAGE }))

    await $.session.start({ cwd: spare, surface: 'desktop', isInteractive: true })

    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

    expect((await ui.find({ type: 'Text', text: /spare-/ }))?.text).toBe('spare-Z5d74l')

    // A new session claims the spare: the directory changes with no turn in between.
    cwd = '/work/salesforce'
    await clock.advance(5000)
    expect((await ui.find({ type: 'Text', text: /salesforce/ }))?.text).toBe('salesforce  ·  dev')
    expect(await ui.find({ type: 'Text', text: /spare-/ })).toBeUndefined()

    await ui.unmount()
})

test('a poll asks for the free usage and reads a breakdown only when its figures are needed', async ($, on) => {
    const clock = mock.clock(on)
    const asked: string[] = []
    let tokens: number | undefined = 106500
    let surfaces: ('desktop' | 'terminal')[] = []

    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.cwd', () => ({ value: '/work/app' }))
    on('session.surfaces', () => ({ value: surfaces }))
    on('session.measure', () => ({ changed: ['context'] }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'feature/login\n', stderr: '' } }))
    on('session.usage', (_, e) => {
        asked.push(e.breakdown ?? 'none')

        return { value: { ...USAGE, context: { ...USAGE.context, tokens } } }
    })

    await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
    expect(asked).toEqual(['none', 'summary'])

    asked.length = 0
    await clock.advance(5000)
    await clock.advance(5000)
    expect(asked).toEqual(['none', 'none'])

    // A measurement after a turn reads the compaction window again.
    asked.length = 0
    await $.session.measure({ context: USAGE.context, rateLimits: [], changed: ['context'] })
    expect(asked).toEqual(['none', 'summary'])

    // A compaction drops the API figure: each poll estimates, and with nobody drawing the session no token count is sent.
    tokens = undefined
    asked.length = 0
    await clock.advance(5000)
    expect(asked).toEqual(['none', 'summary'])

    // Once a surface draws it, the count is sent once for that estimate.
    surfaces = ['desktop']
    asked.length = 0
    await clock.advance(5000)
    await clock.advance(5000)
    expect(asked).toEqual(['none', 'summary', 'full', 'none', 'summary'])
})
