/**
 * Functional tests: every declared tool is called through a real MCP client/server pair
 * (in-memory transport) on top of the mock adapter, and its result is verified.
 */
const assert = require('node:assert/strict');
const net = require('node:net');
const zlib = require('node:zlib');
const { McpServer } = require('../build/index.js');
const { createMockAdapter } = require('./mockAdapter');
const { startMcp, call, callOk, useTempFolder } = require('./helpers');

/** A self-signed certificate that was valid in January 2020 */
const EXPIRED_CERTIFICATE = [
    '-----BEGIN CERTIFICATE-----',
    'MIIBRDCB6qADAgECAgEBMAoGCCqGSM49BAMCMBoxGDAWBgNVBAMMD2V4cGlyZWQu',
    'ZXhhbXBsZTAeFw0yMDAxMDEwMDAwMDBaFw0yMDAyMDEwMDAwMDBaMBoxGDAWBgNV',
    'BAMMD2V4cGlyZWQuZXhhbXBsZTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABIz+',
    'z5vj/HfSTkVRSvUOF+GibtPELc13C3mZZasLGacR9XgLvjWRUcRHeBhTXr/XfjUq',
    'usPnyNJU8axhDhENj2qjITAfMB0GA1UdDgQWBBQaVf7Ap0m44mkRE4RRJnFH3fMf',
    'CzAKBggqhkjOPQQDAgNJADBGAiEA9/2gpBtTXx77ITBHhy/6UA5PMABzUQbExkhZ',
    'gGz7ytgCIQDIQYqVlASeaAEwq+sYfgRjTkBPx+TfY5ZgtrSdUh44KQ==',
    '-----END CERTIFICATE-----',
].join('\n');
/** A self-signed certificate that is valid until 2126 */
const VALID_CERTIFICATE = [
    '-----BEGIN CERTIFICATE-----',
    'MIIBiDCCAS2gAwIBAgIULoxxOOUbCf4KvwNP5p6nM1XM72QwCgYIKoZIzj0EAwIw',
    'GDEWMBQGA1UEAwwNdmFsaWQuZXhhbXBsZTAgFw0yNjEyMTYwOTI3MzFaGA8yMTI2',
    'MTEyMjA5MjczMVowGDEWMBQGA1UEAwwNdmFsaWQuZXhhbXBsZTBZMBMGByqGSM49',
    'AgEGCCqGSM49AwEHA0IABIz+z5vj/HfSTkVRSvUOF+GibtPELc13C3mZZasLGacR',
    '9XgLvjWRUcRHeBhTXr/XfjUqusPnyNJU8axhDhENj2qjUzBRMB0GA1UdDgQWBBQa',
    'Vf7Ap0m44mkRE4RRJnFH3fMfCzAfBgNVHSMEGDAWgBQaVf7Ap0m44mkRE4RRJnFH',
    '3fMfCzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0kAMEYCIQCe+9R2tz4+',
    'UaNn3GfarmspkUjKpFvpg4VG47YNT4Q0IAIhALz5piidcJ1A0Ea8JQ1WgeC3e2Cn',
    'PrRU/PDMyES7UbdW',
    '-----END CERTIFICATE-----',
].join('\n');

/** Format a time like js-controller does in the log file (local time). */
function logTime(ts) {
    const date = new Date(ts);
    const pad = (value, length = 2) => String(value).padStart(length, '0');
    return (
        `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    );
}

describe('reading tools', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('get_states returns the current values', async () => {
        const data = await callOk(ctx.mcp, 'get_states', { ids: ['hue.0.light.state', 'hue.0.light.brightness'] });
        assert.equal(data.states.length, 2);
        assert.equal(data.states[0].id, 'hue.0.light.state');
        assert.equal(data.states[0].value, false);
        assert.equal(data.states[1].value, 42);
    });

    it('get_states expands wildcards', async () => {
        const data = await callOk(ctx.mcp, 'get_states', { ids: ['hue.0.light.*'] });
        assert.deepEqual(data.states.map(state => state.id).sort(), ['hue.0.light.brightness', 'hue.0.light.state']);
    });

    it('get_states reports unknown ids instead of failing', async () => {
        const data = await callOk(ctx.mcp, 'get_states', { ids: ['does.not.0.exist'] });
        assert.equal(data.states.length, 1);
        assert.equal(data.states[0].value, null);
        assert.equal(data.states[0].exists, false);
        assert.equal(data.states[0].ts, undefined, 'no made-up timestamp for a missing state');
    });

    it('get_states tells an object without a value from a missing one', async () => {
        delete ctx.states['hue.0.light.state'];
        const data = await callOk(ctx.mcp, 'get_states', { ids: ['hue.0.light.state', 'hue.0.light'] });
        assert.equal(data.states[0].exists, true);
        assert.match(data.states[0].hint, /no value yet/);
        assert.equal(data.states[1].exists, true);
        assert.match(data.states[1].hint, /channel object, not a state/);
    });

    it('get_object reads an object and returns null for a missing one', async () => {
        const found = await callOk(ctx.mcp, 'get_object', { id: 'hue.0.light.state' });
        assert.equal(found.object._id, 'hue.0.light.state');
        assert.equal(found.object.common.role, 'switch.light');

        const missing = await callOk(ctx.mcp, 'get_object', { id: 'nope.0.nothing' });
        assert.equal(missing.object, null);
    });

    it('get_logs parses the host log and filters by level', async () => {
        const all = await callOk(ctx.mcp, 'get_logs', {});
        assert.equal(all.logs.length, 4);
        assert.equal(all.logs[0].level, 'error');
        assert.equal(all.logs[0].source, 'hm-rpc.0');
        assert.ok(all.logs[0].ts > 0);

        const errors = await callOk(ctx.mcp, 'get_logs', { level: ['error'] });
        assert.equal(errors.logs.length, 1);
        assert.equal(errors.logs[0].level, 'error');
    });

    it('get_logs reports the newest line and the size of the log file', async () => {
        const data = await callOk(ctx.mcp, 'get_logs', { level: ['error'] });
        assert.equal(data.logFile.size, 4096);
        // the newest line of the whole file, not of the filtered result
        assert.equal(data.logFile.newestLineTs, new Date('2026-06-12T11:46:42.000').getTime());
        assert.match(data.logFile.hint, /minutes old/);

        ctx.hostLogs.splice(-1, 0, `${logTime(Date.now())}  - info: hue.0 (1235) Fresh`);
        const fresh = await callOk(ctx.mcp, 'get_logs', {});
        assert.equal(fresh.logFile.hint, undefined);
    });

    it('get_logs filters by adapter', async () => {
        const data = await callOk(ctx.mcp, 'get_logs', { adapter: 'hue.0' });
        assert.equal(data.logs.length, 2);
        assert.ok(data.logs.every(entry => entry.source === 'hue.0'));
    });

    it('get_logs searches the messages for a text or a regular expression', async () => {
        const text = await callOk(ctx.mcp, 'get_logs', { search: 'BRIDGE' });
        assert.deepEqual(
            text.logs.map(entry => entry.message),
            ['hue.0 (1235) Bridge answered slowly'],
        );
        const regExp = await callOk(ctx.mcp, 'get_logs', { search: '/init not|listening/i' });
        assert.deepEqual(
            regExp.logs.map(entry => entry.source),
            ['hm-rpc.0', 'admin.0'],
        );
        const invalid = await call(ctx.mcp, 'get_logs', { search: '/(/' });
        assert.equal(invalid.isError, true);
        assert.match(invalid.json.error, /Invalid regular expression/);
    });

    it('get_logs stops a regular expression that does not come to an end', async () => {
        const original = ctx.hostLogs.splice(
            0,
            ctx.hostLogs.length,
            `2026-06-12 11:46:39.802  - info: hue.0 (1) ${'a'.repeat(60)}!`,
            '100',
        );
        try {
            const start = Date.now();
            const slow = await call(ctx.mcp, 'get_logs', { search: '/(a+)+$/' });
            assert.equal(slow.isError, true);
            assert.match(slow.json.error, /takes too long/);
            assert.ok(Date.now() - start < 5000, 'the regular expression was not stopped');
            const fine = await callOk(ctx.mcp, 'get_logs', { search: '/a{60}!$/' });
            assert.equal(fine.logs.length, 1);
        } finally {
            ctx.hostLogs.splice(0, ctx.hostLogs.length, ...original);
        }
        const long = await call(ctx.mcp, 'get_logs', { search: `/${'a'.repeat(1001)}/` });
        assert.equal(long.isError, true);
        assert.match(long.json.error, /longer than 1000/);
    });

    it('get_logs cuts very long messages', async () => {
        const original = ctx.hostLogs.splice(
            0,
            ctx.hostLogs.length,
            '2026-06-12 11:46:39.802  - error: hue.0 (1) failed',
            ...new Array(50).fill('x'.repeat(1000)),
            '2026-06-12 11:46:40.802  - info: hue.0 (1) next',
            '100',
        );
        try {
            const data = await callOk(ctx.mcp, 'get_logs', {});
            assert.deepEqual(
                data.logs.map(entry => entry.message.length <= 10_001),
                [true, true],
            );
            assert.ok(data.logs[0].message.startsWith('hue.0 (1) failed\nxxx'));
            assert.equal(data.logs[1].message, 'hue.0 (1) next');
        } finally {
            ctx.hostLogs.splice(0, ctx.hostLogs.length, ...original);
        }
    });

    describe('get_logs with rotated log files (#54)', () => {
        /** Start of the tail of the current log file in the mock */
        const tailStart = new Date('2026-06-12T11:46:39.802').getTime();
        /** Entries of the day before, as `searchLogs` returns them: oldest first, a stack trace joined by \n */
        const rotatedLines = [
            '2026-06-11 22:10:00.000  - \x1b[31merror\x1b[39m: hm-rpc.0 (1200) Init not possible',
            '2026-06-11 23:15:00.000  - warn: hm-rpc.0 (1200) Reconnect failed\nError: timeout\n    at socket.js:1:1',
            '2026-06-12 02:00:00.000  - info: hm-rpc.0 (1200) Connected',
            // also in the tail: `searchLogs` reads the current file too
            '2026-06-12 11:46:39.802  - error: hm-rpc.0 (1234) Init not possible',
        ];
        const fromTs = new Date('2026-06-11T22:00:00.000').getTime();

        /** Let the host of the mock run js-controller `version`, answering `searchLogs` like `answer` */
        const useHost = (version, answer) => {
            ctx.objects['system.host.testhost'].common.installedVersion = version;
            ctx.logSearch.answer = answer || null;
        };

        it('only reads the current file on js-controller 7 and tells that older entries need 8.0.0', async () => {
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs });
            assert.equal(data.logs.length, 4);
            assert.equal(data.rotatedFiles.searched, false);
            assert.match(data.rotatedFiles.hint, /js-controller 8\.0\.0 or newer.*installed: 7\.0\.6/);
            assert.deepEqual(ctx.logSearch.sent, []);

            // an alpha of 8.0.0 does not know `searchLogs`, it came with 8.0.0-beta.0
            useHost('8.0.0-alpha.5', () => ({ lines: [], truncated: false, files: 1, until: Date.now() }));
            const alpha = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs });
            assert.equal(alpha.rotatedFiles.searched, false);
            assert.deepEqual(ctx.logSearch.sent, []);
            useHost('8.0.0-beta.1-20261129-0123abc', () => ({ lines: [], truncated: false, files: 1, until: 0 }));
            const beta = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs });
            assert.equal(beta.rotatedFiles.searched, true);
        });

        it('does not search the rotated files when the current file reaches back to from_ts', async () => {
            useHost('8.0.0', () => ({ lines: rotatedLines, truncated: false, files: 2, until: Date.now() }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: tailStart });
            assert.equal(data.logs.length, 4);
            assert.equal(data.rotatedFiles, undefined);
            assert.deepEqual(ctx.logSearch.sent, []);
        });

        it('takes older entries from searchLogs and sends the filters that map exactly', async () => {
            useHost('8.0.0', () => ({ lines: rotatedLines, truncated: false, files: 2, until: Date.now() }));
            const before = Date.now();
            const data = await callOk(ctx.mcp, 'get_logs', {
                from_ts: fromTs,
                level: ['warn', 'error'],
                adapter: 'hm-rpc.0',
                search: 'n',
                limit: 50,
            });
            assert.equal(ctx.logSearch.sent.length, 1);
            const sent = ctx.logSearch.sent[0];
            assert.equal(sent.host, 'system.host.testhost');
            assert.equal(sent.level, 'warn');
            assert.equal(sent.source, 'hm-rpc.0');
            assert.equal(sent.text, 'n');
            // every filter maps exactly: limit, plus what is dropped as part of the tail (its 1 match and as many
            // as limit logged since the tail was read)
            assert.equal(sent.maxRows, 2 * 50 + 1);
            // from 22:00 of the day before until now, a little more
            const hours = (before - fromTs) / 3_600_000;
            assert.ok(sent.hours >= hours && sent.hours < hours + 0.1, `hours ${sent.hours}`);

            assert.deepEqual(
                data.logs.map(entry => [entry.level, entry.source, entry.message.split('\n')[0]]),
                [
                    ['error', 'hm-rpc.0', 'hm-rpc.0 (1200) Init not possible'],
                    ['warn', 'hm-rpc.0', 'hm-rpc.0 (1200) Reconnect failed'],
                    // from the tail, not twice
                    ['error', 'hm-rpc.0', 'hm-rpc.0 (1234) Init not possible'],
                ],
            );
            assert.equal(
                data.logs[1].message,
                'hm-rpc.0 (1200) Reconnect failed\nError: timeout\n    at socket.js:1:1',
            );
            assert.deepEqual(data.rotatedFiles, { searched: true, files: 2, truncated: false });
        });

        it('filters what searchLogs cannot filter and then asks for as many entries as possible', async () => {
            useHost('8.0.0', () => ({ lines: rotatedLines, truncated: false, files: 2, until: Date.now() }));
            const data = await callOk(ctx.mcp, 'get_logs', {
                from_ts: fromTs,
                level: ['error', 'info'],
                adapter: 'hm-rpc',
                search: '/init|connected/i',
            });
            const sent = ctx.logSearch.sent[0];
            assert.equal(sent.level, 'info', 'the least severe level of the list');
            assert.equal(sent.source, undefined, 'an adapter name without instance is no exact source');
            assert.equal(sent.text, undefined, 'a regular expression is no text');
            assert.equal(sent.maxRows, 5000);
            assert.deepEqual(
                data.logs.map(entry => entry.message),
                ['hm-rpc.0 (1200) Init not possible', 'hm-rpc.0 (1200) Connected', 'hm-rpc.0 (1234) Init not possible'],
            );
        });

        it('returns only the window from_ts..to_ts', async () => {
            useHost('8.0.0', () => ({ lines: rotatedLines, truncated: false, files: 2, until: Date.now() }));
            const data = await callOk(ctx.mcp, 'get_logs', {
                from_ts: fromTs,
                to_ts: new Date('2026-06-12T03:00:00.000').getTime(),
                limit: 10,
            });
            assert.equal(ctx.logSearch.sent[0].maxRows, 5000, 'searchLogs has no end of the window');
            assert.deepEqual(
                data.logs.map(entry => entry.ts),
                [
                    new Date('2026-06-11T22:10:00.000').getTime(),
                    new Date('2026-06-11T23:15:00.000').getTime(),
                    new Date('2026-06-12T02:00:00.000').getTime(),
                ],
            );

            const without = await call(ctx.mcp, 'get_logs', { to_ts: tailStart });
            assert.equal(without.isError, true);
            assert.match(without.json.error, /to_ts needs from_ts/);
            const reversed = await call(ctx.mcp, 'get_logs', { from_ts: tailStart, to_ts: fromTs });
            assert.equal(reversed.isError, true);
            assert.match(reversed.json.error, /not be earlier than from_ts/);
            // a window of one millisecond
            const instant = await callOk(ctx.mcp, 'get_logs', { from_ts: tailStart, to_ts: tailStart });
            assert.equal(instant.logs.length, 1);
        });

        it('tells when searchLogs returned only the newest entries and older ones of the window are missing', async () => {
            // only the newest entries, all of them after the end of the window
            useHost('8.0.0', () => ({ lines: rotatedLines.slice(2), truncated: true, files: 1, until: Date.now() }));
            const data = await callOk(ctx.mcp, 'get_logs', {
                from_ts: fromTs,
                to_ts: new Date('2026-06-12T01:00:00.000').getTime(),
            });
            assert.deepEqual(data.logs, []);
            assert.equal(data.rotatedFiles.truncated, true);
            assert.equal(data.rotatedFiles.oldestTs, new Date('2026-06-12T02:00:00.000').getTime());
            assert.match(data.rotatedFiles.hint, /are missing/);
            // searchLogs returns the newest matches: no from_ts or to_ts brings older ones, filters do
            assert.match(data.rotatedFiles.hint, /only the newest 5000/);
            assert.match(data.rotatedFiles.hint, /no from_ts or to_ts brings them/);

            // enough entries for `limit`: they are the newest of the window, nothing is missing
            // (4 entries of the current file and 1 of searchLogs)
            const full = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs, limit: 5 });
            assert.equal(full.logs.length, 5);
            assert.equal(full.rotatedFiles.truncated, true);
            assert.equal(full.rotatedFiles.hint, undefined);
        });

        it('asks for enough entries to fill limit when the newest ones belong to the current file', async () => {
            // what `searchLogs` finds: 3 older entries, the 4 of the tail and 3 logged after the tail was read
            const after = [1, 2, 3].map(n => `2026-06-12 11:47:0${n}.000  - info: hue.0 (1235) Later ${n}`);
            const all = [...rotatedLines.slice(0, 3), ...ctx.hostLogs.slice(0, 4), ...after];
            // like the host: only the newest maxRows
            useHost('8.0.0', message => ({
                lines: all.slice(-message.maxRows),
                truncated: all.length > message.maxRows,
                files: 2,
                until: Date.now(),
            }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs, limit: 9 });
            assert.equal(ctx.logSearch.sent[0].maxRows, 2 * 9 + 4);
            // the newest 9: the entries logged after the tail was read are real entries, not duplicates
            assert.deepEqual(
                data.logs.map(entry => entry.message.split(') ')[1]),
                [
                    'Reconnect failed\nError: timeout\n    at socket.js:1:1',
                    'Connected',
                    'Init not possible',
                    'Bridge answered slowly',
                    'Server listening on port 8081',
                    'Polling',
                    'Later 1',
                    'Later 2',
                    'Later 3',
                ],
            );
            assert.equal(data.rotatedFiles.hint, undefined);
        });

        it('returns the newest lines complete when searchLogs truncates and newer entries came after the tail', async () => {
            // warnings and errors: 2 in the rotated files, 2 in the tail and 10 logged after the tail was read
            const after = [...Array(10).keys()].map(n => `2026-06-12 11:47:1${n}.000  - warn: hue.0 (1235) Later ${n}`);
            const all = [...rotatedLines.slice(0, 2), ...ctx.hostLogs.slice(0, 2), ...after];
            useHost('8.0.0', message => ({
                lines: all.slice(-message.maxRows),
                truncated: all.length > message.maxRows,
                files: 2,
                until: Date.now(),
            }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs, level: ['warn', 'error'], limit: 3 });
            assert.equal(ctx.logSearch.sent[0].maxRows, 2 * 3 + 2);
            assert.equal(data.rotatedFiles.truncated, true);
            assert.deepEqual(
                data.logs.map(entry => entry.message),
                ['hue.0 (1235) Later 7', 'hue.0 (1235) Later 8', 'hue.0 (1235) Later 9'],
            );
            assert.equal(data.rotatedFiles.hint, undefined);
        });

        it('takes the current file from searchLogs when the host still reads the file before the rotation', async () => {
            // the tail is the file of the day before, searchLogs reads the new one too
            ctx.hostLogs.splice(0, 4, '2026-06-11 23:59:59.000  - info: hue.0 (1235) Last line of the old file');
            useHost('8.0.0', () => ({
                lines: [
                    '2026-06-11 23:59:59.000  - info: hue.0 (1235) Last line of the old file',
                    '2026-06-12 00:00:01.000  - info: hue.0 (1235) First line of the new file',
                ],
                truncated: false,
                files: 2,
                until: Date.now(),
            }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs });
            assert.deepEqual(
                data.logs.map(entry => entry.message),
                ['hue.0 (1235) Last line of the old file', 'hue.0 (1235) First line of the new file'],
            );
        });

        it('keeps an entry of the same millisecond as the start of the tail, but not twice', async () => {
            useHost('8.0.0', () => ({
                lines: [
                    '2026-06-12 11:46:39.802  - info: hm-rpc.0 (1234) Just before the tail',
                    '2026-06-12 11:46:39.802  - error: hm-rpc.0 (1234) Init not possible',
                ],
                truncated: false,
                files: 1,
                until: Date.now(),
            }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs, adapter: 'hm-rpc.0' });
            assert.deepEqual(
                data.logs.map(entry => entry.message),
                ['hm-rpc.0 (1234) Just before the tail', 'hm-rpc.0 (1234) Init not possible'],
            );
        });

        it('merges by the entries, as the log file is not strictly in time order', async () => {
            // the first line of the tail is newer than the next one, as when two processes write at the same time
            ctx.hostLogs.unshift('2026-06-12 11:46:39.900  - info: hue.0 (1235) Written first');
            useHost('8.0.0', () => ({
                lines: [
                    '2026-06-12 02:00:00.000  - info: hm-rpc.0 (1200) Connected',
                    // before the tail in the file, but newer than the first line of the tail
                    '2026-06-12 11:46:39.950  - info: admin.0 (1236) Just before the tail',
                    // part of the tail: older than its first line
                    '2026-06-12 11:46:39.802  - error: hm-rpc.0 (1234) Init not possible',
                ],
                truncated: false,
                files: 2,
                until: Date.now(),
            }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs, level: ['info', 'error'] });
            assert.deepEqual(
                data.logs.map(entry => entry.message),
                [
                    'hm-rpc.0 (1200) Connected',
                    'hm-rpc.0 (1234) Init not possible',
                    'hue.0 (1235) Written first',
                    'admin.0 (1236) Just before the tail',
                    'admin.0 (1236) Server listening on port 8081',
                ],
            );
        });

        it('does not attach an entry it cannot parse to the entry before it', async () => {
            useHost('8.0.0', () => ({
                lines: [
                    '2026-06-11 22:10:00.000  - error: hm-rpc.0 (1200) Init not possible',
                    // the host takes a time without milliseconds as the start of an entry, `get_logs` does not
                    '2026-06-11 23:00:00  - warn: hue.0 (1235) Without milliseconds',
                ],
                truncated: false,
                files: 1,
                until: Date.now(),
            }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs, to_ts: tailStart - 1 });
            assert.deepEqual(
                data.logs.map(entry => entry.message),
                ['hm-rpc.0 (1200) Init not possible'],
            );
        });

        it('does not search when the version of the host cannot be read', async () => {
            delete ctx.objects['system.host.testhost'].common.installedVersion;
            ctx.logSearch.answer = () => ({ lines: [], truncated: false, files: 1, until: Date.now() });
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs });
            assert.equal(data.rotatedFiles.searched, false);
            assert.match(data.rotatedFiles.hint, /version could not be read/);
            assert.deepEqual(ctx.logSearch.sent, []);
        });

        it('searches when the host still reads the file before the rotation and from_ts is after it', async () => {
            // the tail is the file of the day before: older than from_ts, its newest line old
            ctx.hostLogs.splice(0, 4, '2026-06-11 23:59:59.000  - info: hue.0 (1235) Last line of the old file');
            useHost('8.0.0', () => ({
                lines: ['2026-06-12 08:00:00.000  - info: hue.0 (1235) In the new file'],
                truncated: false,
                files: 2,
                until: Date.now(),
            }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: new Date('2026-06-12T06:00:00.000').getTime() });
            assert.equal(ctx.logSearch.sent.length, 1);
            assert.deepEqual(
                data.logs.map(entry => entry.message),
                ['hue.0 (1235) In the new file'],
            );
        });

        it('does not search when nothing was logged since from_ts on the day of the last line', async () => {
            // a client that polls with from_ts after the last line it got
            const polled = new Date('2026-06-12T11:46:42.001').getTime();
            const quiet = await callOk(ctx.mcp, 'get_logs', { from_ts: polled });
            assert.deepEqual(quiet.logs, []);
            assert.equal(quiet.rotatedFiles, undefined);
            useHost('8.0.0', () => ({ lines: rotatedLines, truncated: false, files: 2, until: Date.now() }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: polled });
            assert.deepEqual(data.logs, []);
            assert.equal(data.rotatedFiles, undefined);
            assert.deepEqual(ctx.logSearch.sent, []);
        });

        it('filters a host locally, so its compact groups are returned from the rotated files too', async () => {
            ctx.hostLogs.splice(0, 4, '2026-06-12 11:46:39.802  - info: host.testhost (1) In the tail');
            useHost('8.0.0', () => ({
                lines: [
                    '2026-06-11 23:00:00.000  - info: host.testhost.compactgroup0 (2) Compact group',
                    '2026-06-11 23:00:01.000  - info: hue.0 (1235) Other source',
                ],
                truncated: false,
                files: 2,
                until: Date.now(),
            }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs, adapter: 'host.testhost' });
            assert.equal(ctx.logSearch.sent[0].source, undefined);
            assert.equal(ctx.logSearch.sent[0].maxRows, 5000);
            assert.deepEqual(
                data.logs.map(entry => entry.source),
                ['host.testhost.compactgroup0', 'host.testhost'],
            );
        });

        it('takes an entry that was still written at the end of the tail only once', async () => {
            // the tail ends in the middle of a stack trace, searchLogs read it later and has all of it
            ctx.hostLogs.splice(4, 0, '2026-06-12 11:46:43.000  - error: hue.0 (1235) Crash', 'Error: x');
            useHost('8.0.0', () => ({
                lines: [
                    '2026-06-11 23:00:00.000  - error: hue.0 (1235) Before',
                    '2026-06-12 11:46:43.000  - error: hue.0 (1235) Crash\nError: x\n    at y (z.js:1:1)',
                ],
                truncated: false,
                files: 2,
                until: Date.now(),
            }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs, level: ['error'], adapter: 'hue.0' });
            assert.deepEqual(
                data.logs.map(entry => entry.message.split('\n')[0]),
                ['hue.0 (1235) Before', 'hue.0 (1235) Crash'],
            );
        });

        it('keeps every copy of a line logged several times in the same millisecond', async () => {
            // 3 copies: 1 in the tail, 2 before it (the tail starts between them)
            const line = '2026-06-12 11:46:39.802  - error: hm-rpc.0 (1234) Init not possible';
            useHost('8.0.0', () => ({ lines: [line, line, line], truncated: false, files: 1, until: Date.now() }));
            const data = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs, level: ['error'] });
            assert.equal(data.logs.filter(entry => entry.message === 'hm-rpc.0 (1234) Init not possible').length, 3);
        });

        it('tells when the log files do not reach back to from_ts', async () => {
            useHost('8.0.0', () => ({ lines: rotatedLines, truncated: false, files: 2, until: Date.now() }));
            ctx.logSearch.files = [
                'log/testhost/file1/iobroker.2026-06-11.log.gz',
                'log/testhost/file1/iobroker.2026-06-12.log',
                'log/testhost/file1/iobroker-audit.json',
            ];
            const threeWeeks = await callOk(ctx.mcp, 'get_logs', {
                from_ts: new Date('2026-05-22T00:00:00').getTime(),
            });
            assert.equal(threeWeeks.rotatedFiles.logsFrom, new Date('2026-06-11T00:00:00').getTime());
            // the day of the file name, not shifted by the time zone
            assert.match(threeWeeks.rotatedFiles.hint, /begin on 2026-06-11 .*log\.maxDays/);

            const inside = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs });
            assert.equal(inside.rotatedFiles.logsFrom, undefined);
            assert.equal(inside.rotatedFiles.hint, undefined);
        });

        it('returns the current file when searchLogs fails', async () => {
            useHost('8.0.0', () => ({ error: 'This host does not write a log file' }));
            const failed = await callOk(ctx.mcp, 'get_logs', { from_ts: fromTs });
            assert.equal(failed.logs.length, 4);
            assert.equal(failed.rotatedFiles.searched, false);
            assert.match(failed.rotatedFiles.hint, /could not be searched: This host does not write a log file/);
        });
    });

    it('system_info reports the js-controller version and instance count', async () => {
        const data = await callOk(ctx.mcp, 'system_info', {});
        assert.equal(data.js_controller, '7.0.6');
        assert.equal(data.instances, 2);
        assert.ok(data.hostname);
        assert.ok(data.mem.total_mb > 0);
    });

    it('search_objects matches ids and names', async () => {
        const byName = await callOk(ctx.mcp, 'search_objects', { query: 'brightness' });
        assert.equal(byName.results.length, 1);
        assert.equal(byName.results[0].id, 'hue.0.light.brightness');
        assert.equal(byName.results[0].adapter, 'hue.0');

        const byType = await callOk(ctx.mcp, 'search_objects', { query: 'light', type: 'channel' });
        assert.deepEqual(
            byType.results.map(one => one.id),
            ['hue.0.light'],
        );
    });

    it('search_objects filters by room and by adapter', async () => {
        const byRoom = await callOk(ctx.mcp, 'search_objects', { query: '', room: 'Living room' });
        assert.deepEqual(
            byRoom.results.map(one => one.id),
            ['hue.0.light'],
        );

        const byAdapter = await callOk(ctx.mcp, 'search_objects', { query: '', adapter: 'hue.0' });
        assert.equal(byAdapter.results.length, 3);
    });

    it('search_objects honours the limit', async () => {
        const data = await callOk(ctx.mcp, 'search_objects', { query: '', limit: 2 });
        assert.equal(data.results.length, 2);
    });

    it('list_devices groups detected devices by room', async () => {
        const data = await callOk(ctx.mcp, 'list_devices', {});
        assert.equal(data.rooms.length, 1);
        assert.equal(data.rooms[0].roomName, 'Living room');

        const device = data.rooms[0].devicesInRoom[0];
        assert.equal(device.deviceName, 'Ceiling lamp');
        assert.equal(device.deviceType, 'dimmer');
        assert.equal(device.functionality, 'Light');
        assert.equal(device.controls.ON_SET.stateId, 'hue.0.light.state');
    });

    it('list_devices localizes names and filters by room', async () => {
        const german = await callOk(ctx.mcp, 'list_devices', { language: 'de' });
        assert.equal(german.rooms[0].roomName, 'Wohnzimmer');

        const filtered = await callOk(ctx.mcp, 'list_devices', { room: 'Kitchen' });
        assert.deepEqual(filtered.rooms, []);
    });

    it('list_devices: a name on one state of a detected device names that device', async () => {
        // a name without a smartType on the level: the light keeps its switch, its type and its room
        ctx.objects['hue.0.light.brightness'].common.smartName = { ru: 'Свет', de: 'Küchenlicht' };
        const data = await callOk(ctx.mcp, 'list_devices', { language: 'ru' });
        assert.equal(data.rooms.length, 1);
        assert.notEqual(data.rooms[0].roomName, 'No room');
        assert.equal(data.rooms[0].devicesInRoom.length, 1);
        const device = data.rooms[0].devicesInRoom[0];
        assert.equal(device.deviceType, 'dimmer');
        assert.equal(device.controls.ON_SET.stateId, 'hue.0.light.state');
        assert.deepEqual(device.friendlyDeviceNames, ['Свет']);
    });

    it('list_devices: a named state outside any detected device is a device of its own, in its room', async () => {
        ctx.objects['enum.rooms.kitchen'] = {
            _id: 'enum.rooms.kitchen',
            type: 'enum',
            common: { name: { en: 'Kitchen' }, members: ['javascript.0.oven'] },
            native: {},
        };
        ctx.objects['javascript.0.oven'] = {
            _id: 'javascript.0.oven',
            type: 'state',
            common: { name: 'oven', type: 'number', role: 'level', read: true, write: true, smartName: { en: 'Oven' } },
            native: {},
        };
        const data = await callOk(ctx.mcp, 'list_devices', { room: 'Kitchen' });
        assert.equal(data.rooms.length, 1);
        const device = data.rooms[0].devicesInRoom[0];
        assert.deepEqual(device.friendlyDeviceNames, ['Oven']);
        assert.equal(device.deviceType, 'dimmer');
    });

    it('list_devices: a name with a smartType still makes a device of its own, in the room of its channel', async () => {
        ctx.objects['hue.0.light.state'].common.smartName = { en: 'Lamp switch', smartType: 'socket' };
        const data = await callOk(ctx.mcp, 'list_devices', {});
        const devices = data.rooms.flatMap(room => room.devicesInRoom);
        const named = devices.find(device => device.friendlyDeviceNames?.includes('Lamp switch'));
        assert.ok(named, 'named device missing');
        assert.equal(named.room, 'Living room');
    });

    /** An alias light whose states lie directly below a device, which is in the room */
    const addAliasLamp = () => {
        ctx.objects['enum.rooms.kitchen'] = {
            _id: 'enum.rooms.kitchen',
            type: 'enum',
            common: { name: { en: 'Kitchen' }, members: ['alias.0.lamps.Kitchen'] },
            native: {},
        };
        ctx.objects['alias.0.lamps.Kitchen'] = {
            _id: 'alias.0.lamps.Kitchen',
            type: 'device',
            common: { name: 'Kitchen lamp' },
            native: {},
        };
        const states = {
            state: { type: 'boolean', role: 'switch.light', read: true, write: true },
            brightness: { type: 'number', role: 'level.dimmer', read: true, write: true, min: 0, max: 100 },
            offline: { type: 'boolean', role: 'indicator.unreach', read: true, write: false },
        };
        for (const [name, common] of Object.entries(states)) {
            const id = `alias.0.lamps.Kitchen.${name}`;
            ctx.objects[id] = { _id: id, type: 'state', common: { name, ...common }, native: {} };
        }
    };

    it('list_devices: states directly below a device are not listed again on their own', async () => {
        addAliasLamp();
        const data = await callOk(ctx.mcp, 'list_devices', {});
        const lamps = data.rooms
            .flatMap(room => room.devicesInRoom)
            .filter(device => JSON.stringify(device.controls).includes('alias.0.lamps.Kitchen'));
        assert.equal(lamps.length, 1);
        assert.equal(lamps[0].room, 'Kitchen');
        assert.equal(lamps[0].deviceType, 'dimmer');
        assert.equal(lamps[0].controls.ON_SET.stateId, 'alias.0.lamps.Kitchen.state');
    });

    it('list_devices: a smartName on a device names the device detected in it', async () => {
        addAliasLamp();
        ctx.objects['alias.0.lamps.Kitchen'].common.smartName = { en: 'Kitchen light', smartType: 'dimmer' };
        const data = await callOk(ctx.mcp, 'list_devices', {});
        const lamps = data.rooms
            .flatMap(room => room.devicesInRoom)
            .filter(device => JSON.stringify(device.controls).includes('alias.0.lamps.Kitchen'));
        assert.equal(lamps.length, 1);
        assert.deepEqual(lamps[0].friendlyDeviceNames, ['Kitchen light']);
        assert.equal(lamps[0].room, 'Kitchen');
        // every control is a state, not the device itself
        for (const control of Object.values(lamps[0].controls)) {
            assert.equal(ctx.objects[control.stateId].type, 'state');
        }
    });

    it('list_devices: a room hidden from the smart home (smartName false) is still the room of its devices', async () => {
        ctx.objects['enum.rooms.living_room'].common.smartName = false;
        const data = await callOk(ctx.mcp, 'list_devices', {});
        assert.equal(data.rooms.length, 1);
        assert.equal(data.rooms[0].roomName, 'Living room');
    });

    it('history_query returns the recorded values', async () => {
        const data = await callOk(ctx.mcp, 'history_query', {
            id: 'hue.0.light.brightness',
            from: '2025-06-15T00:00:00Z',
            agg: 'avg',
            interval: '15m',
        });
        assert.equal(data.id, 'hue.0.light.brightness');
        assert.equal(data.values.length, 2);
        assert.equal(data.values[0].val, 20.5);
    });

    it('list_instances reports enabled/alive/connected', async () => {
        const data = await callOk(ctx.mcp, 'list_instances', {});
        const admin = data.instances.find(instance => instance.id === 'admin.0');
        assert.ok(admin, 'admin.0 missing');
        assert.equal(admin.enabled, true);
        assert.equal(admin.alive, true);
        assert.equal(admin.connected, true);
        assert.equal(admin.title, 'Admin');
    });

    it('list_hosts reports the host status', async () => {
        const data = await callOk(ctx.mcp, 'list_hosts', {});
        assert.equal(data.hosts.length, 1);
        assert.deepEqual(data.hosts[0], {
            id: 'testhost',
            alive: true,
            js_controller: '7.0.6',
            platform: 'linux',
        });
    });

    it('list_adapters lists what is installed', async () => {
        const data = await callOk(ctx.mcp, 'list_adapters', { language: 'en' });
        assert.equal(data.adapters.length, 1);
        assert.deepEqual(data.adapters[0], {
            name: 'admin',
            version: '7.4.10',
            title: 'Admin',
            description: 'The ioBroker administration UI',
            keywords: ['ui'],
            mode: 'daemon',
        });
    });

    it('search_adapter_repository finds installable adapters', async () => {
        const data = await callOk(ctx.mcp, 'search_adapter_repository', { query: 'hue' });
        assert.equal(data.adapters.length, 1);
        assert.equal(data.adapters[0].name, 'hue');
        assert.equal(data.adapters[0].title, 'Philips Hue');
        assert.equal(data.adapters[0].type, 'lighting');
        assert.equal(data.adapters[0].installed, false);
    });

    it('search_adapter_repository filters by type and skips meta keys', async () => {
        const data = await callOk(ctx.mcp, 'search_adapter_repository', { query: '', type: 'hardware' });
        assert.deepEqual(
            data.adapters.map(one => one.name),
            ['zigbee'],
        );

        const all = await callOk(ctx.mcp, 'search_adapter_repository', { query: '' });
        assert.ok(!all.adapters.some(one => one.name.startsWith('_')), 'repo meta keys leaked into the result');
    });

    it('search_adapter_repository reads the repository file of js-controller 8', async () => {
        const stable = ctx.objects['system.repositories'].native.repositories.stable;
        // js-controller 8 keeps the content as a gzipped file, `json` stays null
        ctx.files['system.repositories.files'] = { 'stable.json.gz': zlib.gzipSync(JSON.stringify(stable.json)) };
        ctx.objects['system.repositories'].native.repositories.stable = {
            link: 'http://x',
            json: null,
            file: 'stable.json.gz',
            repoInfo: { stable: true },
        };

        const data = await callOk(ctx.mcp, 'search_adapter_repository', { query: 'hue' });
        assert.deepEqual(
            data.adapters.map(one => one.name),
            ['hue'],
        );

        ctx.objects['system.adapter.hue'] = {
            _id: 'system.adapter.hue',
            type: 'adapter',
            common: { name: 'hue', version: '3.8.0' },
            native: {},
        };
        const updates = await callOk(ctx.mcp, 'list_adapter_updates', {});
        assert.deepEqual(
            updates.updates.map(one => [one.name, one.available]),
            [['hue', '3.9.0']],
        );
    });

    it('search_adapter_repository finds nothing if the repository file is missing', async () => {
        ctx.objects['system.repositories'].native.repositories.stable = {
            link: 'http://x',
            json: null,
            file: 'stable.json.gz',
        };

        const data = await callOk(ctx.mcp, 'search_adapter_repository', { query: 'hue' });
        assert.deepEqual(data.adapters, []);
    });

    it('list_rooms returns members with metadata', async () => {
        const data = await callOk(ctx.mcp, 'list_rooms', { language: 'en', withIcons: true });
        assert.equal(data.rooms.length, 1);
        assert.equal(data.rooms[0].id, 'enum.rooms.living_room');
        assert.equal(data.rooms[0].name, 'Living room');
        assert.equal(data.rooms[0].icon, 'room.png');
        assert.deepEqual(
            data.rooms[0].items.map(item => item.id),
            ['hue.0.light'],
        );
    });

    it('list_rooms omits icons unless asked and localizes', async () => {
        const data = await callOk(ctx.mcp, 'list_rooms', { language: 'de' });
        assert.equal(data.rooms[0].name, 'Wohnzimmer');
        assert.equal(data.rooms[0].icon, undefined);
    });

    it('list_functions returns the function enums', async () => {
        const data = await callOk(ctx.mcp, 'list_functions', { language: 'en' });
        assert.equal(data.functions.length, 1);
        assert.equal(data.functions[0].name, 'Light');
        assert.equal(data.functions[0].items[0].id, 'hue.0.light');
    });
});

describe('file tools', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('read_file returns the whole file when it fits', async () => {
        const data = await callOk(ctx.mcp, 'read_file', { path: '0_userdata.0/folder/test.json' });
        assert.equal(data.content, '{"hello":"world"}');
        assert.equal(data.encoding, 'utf8');
        assert.equal(data.size, 17);
        assert.equal(data.offset, 0);
        assert.equal(data.truncated, false);
        assert.equal(data.nextOffset, undefined);
        assert.equal(data.sha256, require('node:crypto').createHash('sha256').update(data.content).digest('hex'));
    });

    it('read_file reads large files in chunks', async () => {
        const first = await callOk(ctx.mcp, 'read_file', { path: '0_userdata.0/folder/test.json', length: 8 });
        assert.equal(first.truncated, true);
        assert.equal(first.length, 8);
        assert.equal(first.nextOffset, 8);

        const second = await callOk(ctx.mcp, 'read_file', {
            path: '0_userdata.0/folder/test.json',
            offset: first.nextOffset,
        });
        assert.equal(second.truncated, false);
        assert.equal(`${first.content}${second.content}`, '{"hello":"world"}');
    });

    it('read_file never splits a multibyte character', async () => {
        // "äöü-Straße" - the chunk boundary at byte 3 falls inside a two-byte character.
        const chunk = await callOk(ctx.mcp, 'read_file', { path: '0_userdata.0/folder/umlauts.txt', length: 3 });
        assert.equal(Buffer.byteLength(chunk.content), chunk.length);
        assert.ok(!chunk.content.includes('�'), 'a multibyte character was split');

        let content = '';
        let offset = 0;
        let truncated = true;
        while (truncated) {
            const part = await callOk(ctx.mcp, 'read_file', {
                path: '0_userdata.0/folder/umlauts.txt',
                offset,
                length: 3,
            });
            content += part.content;
            offset = part.nextOffset;
            truncated = part.truncated;
        }
        assert.equal(content, 'äöü-Straße');
    });

    it('read_file can return base64', async () => {
        const data = await callOk(ctx.mcp, 'read_file', { path: '0_userdata.0/folder/test.json', base64: true });
        assert.equal(data.encoding, 'base64');
        assert.equal(Buffer.from(data.content, 'base64').toString('utf8'), '{"hello":"world"}');
    });

    it('read_file fails for a missing file and for a path without a file name', async () => {
        const missing = await call(ctx.mcp, 'read_file', { path: '0_userdata.0/folder/nope.json' });
        assert.equal(missing.isError, true);

        const noFile = await call(ctx.mcp, 'read_file', { path: '0_userdata.0' });
        assert.equal(noFile.isError, true);
        assert.match(noFile.json.error, /file name/);
    });

    it('list_files lists a directory', async () => {
        const data = await callOk(ctx.mcp, 'list_files', { path: '0_userdata.0/folder' });
        assert.deepEqual(data.files.map(file => file.file).sort(), ['test.json', 'umlauts.txt']);
        assert.equal(data.files[0].isDir, false);
        assert.ok(data.files[0].size > 0);
    });

    it('file_exists answers for both cases', async () => {
        const yes = await callOk(ctx.mcp, 'file_exists', { path: '0_userdata.0/folder/test.json' });
        assert.equal(yes.exists, true);

        const no = await callOk(ctx.mcp, 'file_exists', { path: '0_userdata.0/folder/nope.json' });
        assert.equal(no.exists, false);
    });

    it('write_file stores text and base64 content', async () => {
        await callOk(ctx.mcp, 'write_file', { path: '0_userdata.0/folder/new.txt', content: 'hello' });
        assert.equal(ctx.files['0_userdata.0']['folder/new.txt'], 'hello');

        await callOk(ctx.mcp, 'write_file', {
            path: '0_userdata.0/folder/binary.bin',
            content: Buffer.from('binary').toString('base64'),
            base64: true,
        });
        assert.equal(ctx.files['0_userdata.0']['folder/binary.bin'].toString('utf8'), 'binary');
    });

    it('write_file returns size and sha256 of the previous file and refuses a stale write', async () => {
        const path = '0_userdata.0/folder/test.json';
        const read = await callOk(ctx.mcp, 'read_file', { path });

        const created = await callOk(ctx.mcp, 'write_file', { path: '0_userdata.0/folder/fresh.txt', content: 'a' });
        assert.equal(created.created, true);
        assert.equal(created.previous, undefined);

        const data = await callOk(ctx.mcp, 'write_file', { path, content: '{}', expectedSha256: read.sha256 });
        assert.equal(data.created, false);
        assert.deepEqual(data.previous, { size: 17, sha256: read.sha256 });

        const stale = await call(ctx.mcp, 'write_file', { path, content: '[]', expectedSha256: read.sha256 });
        assert.equal(stale.isError, true);
        assert.match(stale.json.error, /was changed since it was read/);
        assert.equal(ctx.files['0_userdata.0']['folder/test.json'], '{}');

        const gone = await call(ctx.mcp, 'write_file', {
            path: '0_userdata.0/folder/nope.txt',
            content: 'x',
            expectedSha256: read.sha256,
        });
        assert.equal(gone.isError, true);
        assert.match(gone.json.error, /does not exist/);
    });

    it('delete_file removes a file', async () => {
        await callOk(ctx.mcp, 'delete_file', { path: '0_userdata.0/folder/test.json' });
        assert.equal(ctx.files['0_userdata.0']['folder/test.json'], undefined);
    });

    it('rename_file moves within the same storage and refuses to cross storages', async () => {
        await callOk(ctx.mcp, 'rename_file', {
            path: '0_userdata.0/folder/test.json',
            new_path: '0_userdata.0/backup/test.json',
        });
        assert.equal(ctx.files['0_userdata.0']['backup/test.json'], '{"hello":"world"}');
        assert.equal(ctx.files['0_userdata.0']['folder/test.json'], undefined);

        const crossed = await call(ctx.mcp, 'rename_file', {
            path: '0_userdata.0/backup/test.json',
            new_path: 'vis-2.0/backup/test.json',
        });
        assert.equal(crossed.isError, true);
        assert.match(crossed.json.error, /across adapter storages/);
    });

    it('mkdir creates a directory and rejects a bare adapter path', async () => {
        await callOk(ctx.mcp, 'mkdir', { path: '0_userdata.0/new-folder' });
        assert.ok('new-folder/' in ctx.files['0_userdata.0']);

        const bare = await call(ctx.mcp, 'mkdir', { path: '0_userdata.0' });
        assert.equal(bare.isError, true);
    });
});

describe('writing tools', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('set_state coerces the value to the state type', async () => {
        const bool = await callOk(ctx.mcp, 'set_state', { id: 'hue.0.light.state', value: 'true' });
        assert.equal(bool.value, true);
        assert.equal(ctx.states['hue.0.light.state'].val, true);
        assert.equal(ctx.states['hue.0.light.state'].ack, false);

        const num = await callOk(ctx.mcp, 'set_state', { id: 'hue.0.light.brightness', value: '80' });
        assert.equal(num.value, 80);
    });

    it('set_state honours the ack option', async () => {
        await callOk(ctx.mcp, 'set_state', { id: 'hue.0.light.state', value: true, options: { ack: true } });
        assert.equal(ctx.states['hue.0.light.state'].ack, true);
    });

    /**
     * Let a simulated device adapter confirm every command after a delay.
     *
     * @param delay ms until the confirmation
     * @param value the confirmed value (default: the commanded one)
     */
    function confirmCommands(delay, value) {
        const setForeignStateAsync = ctx.adapter.setForeignStateAsync;
        ctx.adapter.setForeignStateAsync = async (id, val, ack, options) => {
            await setForeignStateAsync(id, val, ack, options);
            if (!ack) {
                setTimeout(() => setForeignStateAsync(id, value === undefined ? val : value, true), delay);
            }
        };
    }

    it('set_state waits for the confirmation of the device with wait_ack', async () => {
        // the device limits the brightness
        confirmCommands(300, 80);
        const data = await callOk(ctx.mcp, 'set_state', { id: 'hue.0.light.brightness', value: 100, wait_ack: 5 });
        assert.equal(data.value, 100);
        assert.equal(data.acked, true);
        assert.equal(data.state.val, 80);
        assert.equal(data.state.ack, true);
        assert.ok(data.waited_ms >= 250, `confirmed after ${data.waited_ms} ms already`);
    });

    it('set_state reports a command that was not confirmed in time', async () => {
        const data = await callOk(ctx.mcp, 'set_state', { id: 'hue.0.light.state', value: true, wait_ack: 0.3 });
        assert.equal(data.value, true);
        assert.equal(data.acked, false);
        assert.equal(data.state.ack, false);
        assert.match(data.hint, /not confirmed within 0\.3 s/);
    });

    it('set_state does not wait for a value written with ack=true', async () => {
        const data = await callOk(ctx.mcp, 'set_state', {
            id: 'hue.0.light.state',
            value: true,
            options: { ack: true },
            wait_ack: 5,
        });
        assert.deepEqual(data, { id: 'hue.0.light.state', value: true });
    });

    it('set_states writes a group in one call', async () => {
        const data = await callOk(ctx.mcp, 'set_states', {
            states: [
                { id: 'hue.0.light.state', value: 1 },
                { id: 'hue.0.light.brightness', value: true },
            ],
        });
        assert.equal(data.results.length, 2);
        assert.equal(data.results[0].value, true);
        assert.equal(data.results[1].value, 1);
        assert.equal(ctx.states['hue.0.light.brightness'].val, 1);
    });

    it('write_log writes to the ioBroker log', async () => {
        await callOk(ctx.mcp, 'write_log', { message: 'hello from mcp', level: 'warn' });
        assert.ok(
            ctx.logged.some(entry => entry.level === 'warn' && entry.message === 'hello from mcp'),
            'the message did not reach the adapter log',
        );
    });

    it('write_log takes no message without an end', async () => {
        const count = ctx.logged.length;
        await assert.rejects(async () => {
            const result = await call(ctx.mcp, 'write_log', { message: 'x'.repeat(10_001) });
            if (result.isError) {
                throw new Error('refused');
            }
        });
        assert.equal(ctx.logged.length, count);
    });

    it('set_object merges into an existing object', async () => {
        await callOk(ctx.mcp, 'set_object', {
            id: 'hue.0.light.state',
            obj: { common: { name: 'Renamed' }, native: { extra: 1 } },
        });
        assert.equal(ctx.objects['hue.0.light.state'].common.name, 'Renamed');
        assert.equal(ctx.objects['hue.0.light.state'].common.role, 'switch.light', 'existing common was dropped');
        assert.equal(ctx.objects['hue.0.light.state'].native.extra, 1);
    });

    it('set_object returns the replaced values and the new keys', async () => {
        const before = structuredClone(ctx.objects['hue.0.light.state']);
        const data = await callOk(ctx.mcp, 'set_object', {
            id: 'hue.0.light.state',
            obj: { common: { name: 'Renamed', role: 'switch' }, native: { extra: 1 } },
        });
        assert.equal(data.created, false);
        assert.deepEqual(data.previous, { common: { name: before.common.name, role: before.common.role } });
        assert.deepEqual(data.newKeys, ['native.extra']);
        assert.equal(data.ts, ctx.objects['hue.0.light.state'].ts);
    });

    it('set_object does not return old passwords', async () => {
        ctx.objects['system.adapter.hue.0'] = {
            _id: 'system.adapter.hue.0',
            type: 'instance',
            common: { name: 'hue', enabled: true },
            encryptedNative: ['user'],
            native: { user: 'encrypted(bridge-user)', host: '192.168.1.2' },
        };
        const data = await callOk(ctx.mcp, 'set_object', {
            id: 'system.adapter.hue.0',
            obj: { native: { user: 'bridge-2', host: '192.168.1.3' } },
        });
        assert.deepEqual(data.previous, { native: { host: '192.168.1.2' } });
        assert.deepEqual(data.previousOmitted, ['native.user']);
        assert.ok(!JSON.stringify(data).includes('bridge-user'));
    });

    it('set_object refuses a change when the object was changed or deleted since it was read', async () => {
        ctx.objects['hue.0.light.state'].ts = 1000;
        const { object } = await callOk(ctx.mcp, 'get_object', { id: 'hue.0.light.state' });
        assert.equal(object.ts, 1000);
        ctx.objects['hue.0.light.state'] = {
            ...ctx.objects['hue.0.light.state'],
            ts: object.ts + 5,
            user: 'system.user.someone',
        };
        const stale = await call(ctx.mcp, 'set_object', {
            id: 'hue.0.light.state',
            obj: { common: { name: 'Mine' } },
            expectedTs: object.ts,
        });
        assert.equal(stale.isError, true);
        assert.match(stale.json.error, /was changed since it was read.*system\.user\.someone/);
        assert.notEqual(ctx.objects['hue.0.light.state'].common.name, 'Mine');

        const fresh = await callOk(ctx.mcp, 'set_object', {
            id: 'hue.0.light.state',
            obj: { common: { name: 'Mine' } },
            expectedTs: object.ts + 5,
        });
        assert.equal(ctx.objects['hue.0.light.state'].common.name, 'Mine');
        assert.ok(fresh.ts > 0);

        const gone = await call(ctx.mcp, 'set_object', {
            id: '0_userdata.0.gone',
            obj: { common: { name: 'x' } },
            expectedTs: 1,
        });
        assert.equal(gone.isError, true);
        assert.match(gone.json.error, /does not exist/);
        assert.equal(ctx.objects['0_userdata.0.gone'], undefined);
    });

    it('set_object writes a changed object anew: from, user and ts of the old one are not kept', async () => {
        ctx.objects['hue.0.light.state'].from = 'system.adapter.hue.0';
        ctx.objects['hue.0.light.state'].ts = 1;
        await callOk(ctx.mcp, 'set_object', { id: 'hue.0.light.state', obj: { common: { name: 'New' } } });
        const stored = ctx.objects['hue.0.light.state'];
        assert.equal(stored.from, 'system.adapter.mcp.0.mcp');
        assert.equal(stored.user, 'system.user.admin');
        assert.ok(stored.ts > 1, 'the old timestamp was kept');
    });

    it('set_object marks a protected instance it merges into as written over MCP', async () => {
        ctx.objects['system.adapter.cloud.0'] = { ...protectedInstance(), from: 'system.adapter.admin.0', ts: 1 };
        await callOk(ctx.mcp, 'set_object', {
            id: 'system.adapter.cloud.0',
            obj: { native: { instance: 'web.1' } },
        });
        const stored = ctx.objects['system.adapter.cloud.0'];
        assert.equal(stored.from, 'system.adapter.mcp.0.mcp');
        assert.equal(stored.user, 'system.user.admin');
        assert.ok(stored.ts > 1, 'the old timestamp was kept');
    });

    /** An instance with protected settings, like cloud.0: what js-controller hides from other adapters */
    const protectedInstance = () => ({
        _id: 'system.adapter.cloud.0',
        type: 'instance',
        common: { name: 'cloud', enabled: true, titleLang: { en: 'Cloud', de: 'Cloud' } },
        protectedNative: ['login', 'pass', 'apikey'],
        encryptedNative: ['pass'],
        native: {
            login: 'user@example.com',
            pass: 'encrypted(old)',
            apikey: '@pro_key',
            instance: 'web.0',
            allowedServices: ['ifttt', 'text2command'],
            options: { a: 1, b: 2 },
        },
    });

    it('set_object keeps the protected settings of an instance it cannot read', async () => {
        ctx.objects['system.adapter.cloud.0'] = protectedInstance();
        const read = await callOk(ctx.mcp, 'get_object', { id: 'system.adapter.cloud.0' });
        assert.equal(JSON.stringify(read).includes('@pro_key'), false, 'get_object shows a protected field');

        // what restarted cloud.0 on vitanova and wiped its login: disabled and enabled again
        await callOk(ctx.mcp, 'set_object', { id: 'system.adapter.cloud.0', obj: { common: { enabled: false } } });
        await callOk(ctx.mcp, 'set_object', { id: 'system.adapter.cloud.0', obj: { common: { enabled: true } } });
        await callOk(ctx.mcp, 'set_object', {
            id: 'system.adapter.cloud.0',
            obj: { native: { instance: 'web.1', allowedServices: ['ifttt', 'text2command', 'simpleApi'] } },
        });

        const stored = ctx.objects['system.adapter.cloud.0'];
        assert.deepEqual(stored.native, {
            ...protectedInstance().native,
            instance: 'web.1',
            allowedServices: ['ifttt', 'text2command', 'simpleApi'],
        });
        assert.equal(stored.common.enabled, true);
        assert.deepEqual(stored.common.titleLang, { en: 'Cloud', de: 'Cloud' });
        assert.ok(ctx.extended.includes('system.adapter.cloud.0'), 'not merged by js-controller');
    });

    it('set_object refuses a change that the merge into a protected instance cannot make', async () => {
        ctx.objects['system.adapter.cloud.0'] = protectedInstance();
        for (const [native, kept] of [
            [{ allowedServices: ['ifttt'] }, 'native.allowedServices[1]'],
            [{ options: { a: 5 } }, 'native.options.b'],
        ]) {
            const result = await call(ctx.mcp, 'set_object', { id: 'system.adapter.cloud.0', obj: { native } });
            assert.equal(result.isError, true, `${kept}: not refused`);
            assert.ok(result.json.error.includes(`would keep ${kept}`), result.json.error);
        }
        const name = await call(ctx.mcp, 'set_object', {
            id: 'system.adapter.cloud.0',
            obj: { common: { titleLang: { en: 'Cloud' } } },
        });
        assert.match(name.json.error, /would keep common\.titleLang\.de/);
        assert.deepEqual(ctx.objects['system.adapter.cloud.0'], protectedInstance(), 'changed anyway');

        // replacing a value of another type, a longer list and all old keys are fine
        await callOk(ctx.mcp, 'set_object', {
            id: 'system.adapter.cloud.0',
            obj: { native: { options: { a: 5, b: 2, c: 3 }, allowedServices: null } },
        });
        assert.deepEqual(ctx.objects['system.adapter.cloud.0'].native.options, { a: 5, b: 2, c: 3 });
        assert.equal(ctx.objects['system.adapter.cloud.0'].native.allowedServices, null);
        assert.equal(ctx.objects['system.adapter.cloud.0'].native.apikey, '@pro_key');
    });

    it('set_object encrypts a new value of an encryptedNative field, but not the stored one', async () => {
        const instance = protectedInstance();
        // a field encrypted, but not protected: get_object shows its stored, encrypted value
        instance.encryptedNative.push('token');
        instance.native.token = 'encrypted(old-token)';
        ctx.objects['system.adapter.cloud.0'] = instance;

        await callOk(ctx.mcp, 'set_object', {
            id: 'system.adapter.cloud.0',
            obj: { native: { pass: 'new secret', token: 'encrypted(old-token)', instance: 'web.2' } },
        });
        const stored = ctx.objects['system.adapter.cloud.0'].native;
        assert.equal(stored.pass, 'encrypted(system-secret:new secret)');
        assert.equal(stored.token, 'encrypted(old-token)', 'the stored value was encrypted again');
        assert.equal(stored.instance, 'web.2');
        assert.equal(stored.login, 'user@example.com');

        // the same for an object without protected fields, written whole
        ctx.objects['system.adapter.hue.0'] = {
            _id: 'system.adapter.hue.0',
            type: 'instance',
            common: { name: 'hue', enabled: true },
            encryptedNative: ['user'],
            native: { user: 'encrypted(bridge-user)', host: '192.168.1.2' },
        };
        await callOk(ctx.mcp, 'set_object', { id: 'system.adapter.hue.0', obj: { native: { user: 'bridge-2' } } });
        assert.deepEqual(ctx.objects['system.adapter.hue.0'].native, {
            user: 'encrypted(system-secret:bridge-2)',
            host: '192.168.1.2',
        });
    });

    it('set_object creates a missing object', async () => {
        await callOk(ctx.mcp, 'set_object', {
            id: '0_userdata.0.fresh',
            obj: { type: 'state', common: { name: 'Fresh', type: 'string', role: 'state' }, native: {} },
        });
        assert.equal(ctx.objects['0_userdata.0.fresh'].common.name, 'Fresh');
        assert.equal(ctx.objects['0_userdata.0.fresh'].from, 'system.adapter.mcp.0.mcp');
    });

    it('set_object does not take from and user of a new object from the client', async () => {
        await callOk(ctx.mcp, 'set_object', {
            id: '0_userdata.0.fresh',
            obj: {
                type: 'state',
                common: { name: 'Fresh', type: 'string', role: 'state' },
                native: {},
                from: 'system.adapter.admin.0',
                user: 'system.user.someone',
                ts: 1,
            },
        });
        const stored = ctx.objects['0_userdata.0.fresh'];
        assert.equal(stored.from, 'system.adapter.mcp.0.mcp');
        assert.equal(stored.user, 'system.user.admin');
        assert.ok(stored.ts > 1, 'the given timestamp was kept');
    });

    it('delete_object removes an object and its children', async () => {
        await callOk(ctx.mcp, 'delete_object', { id: 'hue.0.light', recursive: true });
        assert.equal(ctx.objects['hue.0.light'], undefined);
        assert.equal(ctx.objects['hue.0.light.state'], undefined);
    });

    it('delete_object fails for an unknown object', async () => {
        const result = await call(ctx.mcp, 'delete_object', { id: 'nope.0.nothing' });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /does not exist/);
    });

    it('create_state creates the object and writes the default value', async () => {
        const data = await callOk(ctx.mcp, 'create_state', {
            id: '0_userdata.0.counter',
            name: 'Counter',
            type: 'number',
            role: 'value',
            unit: 'x',
            min: 0,
            max: 10,
            def: '3',
        });
        assert.equal(data.id, '0_userdata.0.counter');

        const created = ctx.objects['0_userdata.0.counter'];
        assert.equal(created.type, 'state');
        assert.equal(created.common.name, 'Counter');
        assert.equal(created.common.type, 'number');
        assert.equal(created.common.unit, 'x');
        assert.equal(created.common.max, 10);
        assert.equal(ctx.states['0_userdata.0.counter'].val, 3, 'def was not coerced to the state type');
        assert.equal(ctx.states['0_userdata.0.counter'].ack, true);
    });

    it('create_state refuses to overwrite an existing object', async () => {
        const result = await call(ctx.mcp, 'create_state', { id: 'hue.0.light.state' });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /already exists/);
    });

    it('create_scene builds a scene object for the scenes adapter', async () => {
        const data = await callOk(ctx.mcp, 'create_scene', {
            name: 'movie night',
            members: [
                { id: 'hue.0.light.state', value: true },
                { id: 'hue.0.light.brightness', value: 20 },
            ],
            description: 'dim everything',
        });
        assert.equal(data.id, 'scene.0.movie_night');
        assert.equal(data.members, 2);

        const scene = ctx.objects['scene.0.movie_night'];
        assert.equal(scene.common.role, 'scene.state');
        assert.equal(scene.common.engine, 'system.adapter.scene.0');
        assert.equal(scene.native.members.length, 2);
        assert.equal(scene.native.members[0].setIfTrue, true);
    });

    it('create_scene returns the replaced scene and refuses a stale change', async () => {
        const first = await callOk(ctx.mcp, 'create_scene', {
            name: 'evening',
            members: [{ id: 'hue.0.light.state', value: true }],
        });
        assert.equal(first.previous, undefined);
        const old = structuredClone(ctx.objects['scene.0.evening']);

        const second = await callOk(ctx.mcp, 'create_scene', {
            name: 'evening',
            members: [{ id: 'hue.0.light.state', value: false }],
            expectedTs: first.ts,
        });
        assert.deepEqual(second.previous, old);

        const stale = await call(ctx.mcp, 'create_scene', {
            name: 'evening',
            members: [],
            expectedTs: first.ts,
        });
        assert.equal(stale.isError, true);
        assert.equal(ctx.objects['scene.0.evening'].native.members.length, 1);
    });

    it('create_scene fails when the scene instance is missing', async () => {
        const result = await call(ctx.mcp, 'create_scene', {
            name: 'nope',
            members: [],
            instance: 'scene.9',
        });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /not installed/);
    });
});

describe('set_states permissions', () => {
    const user = 'system.user.mcp';
    let ctx;

    /**
     * Give a state an ACL: readable by everyone, writable only by the owner group.
     *
     * @param id state ID
     * @param ownerGroup the group that may write the state
     */
    function protect(id, ownerGroup) {
        ctx.objects[id].acl = { owner: 'system.user.admin', ownerGroup, object: 0x664, state: 0x664 };
    }

    beforeEach(async () => {
        ctx = await startMcp({
            defaultUser: user,
            permissions: {
                user,
                groups: ['system.group.mcp'],
                object: { read: true, list: true },
                state: { read: true, list: true, write: true },
            },
        });
        protect('hue.0.light.state', 'system.group.mcp');
        protect('hue.0.light.brightness', 'system.group.administrator');
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('writes when every state is writable', async () => {
        protect('hue.0.light.brightness', 'system.group.mcp');
        const data = await callOk(ctx.mcp, 'set_states', {
            states: [
                { id: 'hue.0.light.state', value: true },
                { id: 'hue.0.light.brightness', value: 10 },
            ],
        });
        assert.deepEqual(
            data.results.map(result => result.value),
            [true, 10],
        );
        assert.equal(ctx.states['hue.0.light.brightness'].val, 10);
    });

    it('rejects the whole batch if one state is not writable', async () => {
        const result = await call(ctx.mcp, 'set_states', {
            states: [
                { id: 'hue.0.light.state', value: true },
                { id: 'hue.0.light.brightness', value: 10 },
            ],
        });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /permissionError/);
        assert.match(result.json.error, /hue\.0\.light\.brightness/);
        assert.doesNotMatch(result.json.error, /hue\.0\.light\.state\b/);
        assert.equal(ctx.states['hue.0.light.state'].val, false, 'the allowed state was written anyway');
        assert.equal(ctx.states['hue.0.light.brightness'].val, 42);
    });

    it('rejects the batch if the user has no state write permission (any more)', async () => {
        // withdrawn after the tool was offered
        ctx.permissions[user].state.write = false;
        const result = await call(ctx.mcp, 'set_states', { states: [{ id: 'hue.0.light.state', value: true }] });
        assert.equal(result.isError, true);
        assert.equal(ctx.states['hue.0.light.state'].val, false);
    });

    it('rejects the batch if the user may not read a state object', async () => {
        ctx.objects['hue.0.light.brightness'].acl.object = 0x660;
        const result = await call(ctx.mcp, 'set_states', {
            states: [
                { id: 'hue.0.light.state', value: true },
                { id: 'hue.0.light.brightness', value: 10 },
            ],
        });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /hue\.0\.light\.brightness/);
        assert.equal(ctx.states['hue.0.light.state'].val, false);
    });

    it('checks the write target of an alias as well', async () => {
        ctx.objects['alias.0.lamp.level'] = {
            _id: 'alias.0.lamp.level',
            type: 'state',
            common: { name: 'Lamp level', type: 'number', role: 'level', alias: { id: 'hue.0.light.brightness' } },
            native: {},
        };
        protect('alias.0.lamp.level', 'system.group.mcp');
        const denied = await call(ctx.mcp, 'set_states', { states: [{ id: 'alias.0.lamp.level', value: 10 }] });
        assert.equal(denied.isError, true);
        assert.match(denied.json.error, /alias\.0\.lamp\.level/);

        protect('hue.0.light.brightness', 'system.group.mcp');
        await callOk(ctx.mcp, 'set_states', { states: [{ id: 'alias.0.lamp.level', value: 10 }] });
    });

    it('does not restrict states without ACL', async () => {
        delete ctx.objects['hue.0.light.brightness'].acl;
        await callOk(ctx.mcp, 'set_states', {
            states: [
                { id: 'hue.0.light.state', value: true },
                { id: 'hue.0.light.brightness', value: 10 },
            ],
        });
        assert.equal(ctx.states['hue.0.light.brightness'].val, 10);
    });

    it('skips the check for members of the administrator group', async () => {
        ctx.permissions[user].groups.push('system.group.administrator');
        await callOk(ctx.mcp, 'set_states', { states: [{ id: 'hue.0.light.brightness', value: 10 }] });
        assert.equal(ctx.states['hue.0.light.brightness'].val, 10);
    });

    it('check_permissions reports the rights of the user on objects', async () => {
        const data = await callOk(ctx.mcp, 'check_permissions', {
            ids: ['hue.0.light.state', 'hue.0.light.brightness', 'hue.0.light', 'nope.0.missing'],
        });
        assert.equal(data.user, user);
        assert.deepEqual(data.groups, ['system.group.mcp']);
        assert.equal(data.admin, false);
        assert.equal(data.rights.state.write, true);
        const [own, foreign, channel, missing] = data.objects;
        assert.deepEqual(own.object, { read: true, write: false, delete: false });
        assert.deepEqual(own.state, { read: true, write: true });
        assert.equal(own.acl.ownerGroup, 'system.group.mcp');
        assert.deepEqual(foreign.state, { read: true, write: false });
        assert.equal(channel.state, undefined);
        assert.equal(channel.object.read, true);
        assert.deepEqual(missing, { id: 'nope.0.missing', exists: false });
    });

    it('check_permissions hides the ACL of objects the user may not read', async () => {
        ctx.objects['hue.0.light.brightness'].acl.object = 0x660;
        const data = await callOk(ctx.mcp, 'check_permissions', { ids: ['hue.0.light.brightness'] });
        assert.equal(data.objects[0].object.read, false);
        assert.equal(data.objects[0].acl, undefined);
    });

    it('check_permissions grants everything to administrators', async () => {
        ctx.permissions[user].groups.push('system.group.administrator');
        const data = await callOk(ctx.mcp, 'check_permissions', { ids: ['hue.0.light.brightness'] });
        assert.equal(data.admin, true);
        assert.deepEqual(data.objects[0].object, { read: true, write: true, delete: true });
        assert.deepEqual(data.objects[0].state, { read: true, write: true });
    });
});

describe('ping_host', () => {
    let ctx;
    let server;
    let port;

    before(async () => {
        server = net.createServer(socket => socket.end());
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
    });

    after(async () => {
        await new Promise(resolve => server.close(resolve));
    });

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('probes an open TCP port', async () => {
        const data = await callOk(ctx.mcp, 'ping_host', { host: '127.0.0.1', port, count: 1, timeout: 1000 });
        assert.equal(data.host, '127.0.0.1');
        assert.equal(data.tcp.open, true, 'the local test server was not reachable');
        assert.equal(data.tcp.port, port);
        assert.equal(typeof data.reachable, 'boolean');
    });

    it('reports a closed TCP port', async () => {
        // Port 1 is not served by the test server, so the connect must fail (refused or timeout).
        const data = await callOk(ctx.mcp, 'ping_host', { host: '127.0.0.1', port: 1, count: 1, timeout: 1000 });
        assert.equal(data.tcp.open, false);
    });

    it('rejects a host that could be read as a ping option', async () => {
        const result = await call(ctx.mcp, 'ping_host', { host: '-rf /' });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /Invalid host/);
    });
});

describe('input validation', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    /**
     * Call a tool and assert the input schema rejected the arguments.
     *
     * @param name tool name
     * @param args deliberately invalid arguments
     * @param expected pattern the validation message must match
     */
    async function assertRejected(name, args, expected) {
        const result = await ctx.mcp.callTool(name, args);
        assert.equal(result.isError, true, `${name} accepted invalid arguments: ${result.text}`);
        assert.match(result.text, /Input validation error/);
        assert.match(result.text, expected);
    }

    it('rejects a call with a missing required argument', async () => {
        await assertRejected('get_states', {}, /ids/);
    });

    it('rejects a call with a wrongly typed argument', async () => {
        await assertRejected('get_states', { ids: 'hue.0.light.state' }, /ids/);
    });

    it('rejects a value outside the declared range', async () => {
        await assertRejected('ping_host', { host: '127.0.0.1', port: 70000 }, /port/);
    });

    it('rejects a value outside the declared enum', async () => {
        await assertRejected('write_log', { message: 'x', level: 'fatal' }, /level/);
    });

    it('rejects an unknown tool', async () => {
        const result = await ctx.mcp.callTool('no_such_tool', {});
        assert.equal(result.isError, true);
        assert.match(result.text, /not found/);
    });
});

describe('install_package', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    let ctx;
    let temp;

    beforeEach(async () => {
        temp = useTempFolder('install');
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
        temp.restore();
    });

    /** Read the package the command refers to by its path while the host is installing it */
    function readPackageOnInstall() {
        const read = { content: undefined };
        const send = ctx.adapter.sendToHost;
        ctx.adapter.sendToHost = (host, command, message, callback) => {
            if (command === 'cmdExec') {
                read.file = message.data.split(' ')[1];
                read.content = fs.readFileSync(read.file, 'utf8');
            }
            return send(host, command, message, callback);
        };
        return read;
    }

    it('installs from npm on the own host and restarts enabled instances', async () => {
        ctx.objects['system.adapter.hue.0'] = {
            _id: 'system.adapter.hue.0',
            type: 'instance',
            common: { name: 'hue', enabled: true },
            native: {},
        };
        const data = await callOk(ctx.mcp, 'install_package', { source: 'hue', start_timeout: 1 });
        assert.equal(ctx.cmdExec.sent.length, 1);
        assert.equal(ctx.cmdExec.sent[0].host, 'system.host.testhost');
        assert.equal(ctx.cmdExec.sent[0].data, 'url iobroker.hue --host testhost');
        assert.equal(data.success, true);
        assert.equal(data.exitCode, 0);
        assert.equal(data.adapter, 'hue');
        assert.deepEqual(data.restartedInstances, ['hue.0']);
        assert.deepEqual(ctx.extended, ['system.adapter.hue.0']);
        assert.deepEqual(data.output, ['install url iobroker.hue --host testhost']);
        assert.equal(data.instances[0].id, 'hue.0');
        assert.equal(data.instances[0].alive, false);
    });

    it('reports whether the restarted instances came up and their first log lines', async () => {
        ctx.objects['system.adapter.hue.0'] = {
            _id: 'system.adapter.hue.0',
            type: 'instance',
            common: { name: 'hue', enabled: true, mode: 'daemon' },
            native: {},
        };
        ctx.objects['system.adapter.hue.1'] = {
            _id: 'system.adapter.hue.1',
            type: 'instance',
            common: { name: 'hue', enabled: true, mode: 'schedule' },
            native: {},
        };
        // the heartbeat of the old process refreshes ts, but not lc
        ctx.states['system.adapter.hue.0.alive'] = { val: true, ack: true, ts: Date.now() + 10_000, lc: 1 };
        const extend = ctx.adapter.extendForeignObjectAsync;
        ctx.adapter.extendForeignObjectAsync = async (id, obj) => {
            const result = await extend(id, obj);
            setTimeout(() => {
                const now = Date.now();
                ctx.states[`${id}.alive`] = { val: true, ack: true, ts: now, lc: now };
                ctx.hostLogs.splice(-1, 0, `${logTime(now)}  - info: hue.0 (1240) starting. Version 3.9.1`);
            }, 700);
            return result;
        };
        const data = await callOk(ctx.mcp, 'install_package', { source: 'hue', start_timeout: 5 });
        assert.deepEqual(data.restartedInstances, ['hue.0', 'hue.1']);
        assert.equal(data.instances[0].alive, true);
        assert.match(data.instances[0].logs[0].message, /starting\. Version 3\.9\.1/);
        assert.equal(data.instances[1].mode, 'schedule');
        assert.equal(data.instances[1].alive, undefined);
    });

    it('gives a .tgz from the file storage to the own host by its path', async () => {
        ctx.files['0_userdata.0']['dev/iobroker.hue-3.9.1.tgz'] = Buffer.from('tgz-data');
        const read = readPackageOnInstall();
        const data = await callOk(ctx.mcp, 'install_package', {
            file_path: '0_userdata.0/dev/iobroker.hue-3.9.1.tgz',
            debug: true,
        });
        const sent = ctx.cmdExec.sent[0];
        assert.equal(sent.data, `url ${read.file} --host testhost --debug`);
        assert.equal(path.basename(read.file), 'iobroker.hue-3.9.1.tgz');
        assert.ok(read.file.startsWith(temp.folder), read.file);
        assert.equal(read.content, 'tgz-data');
        assert.equal(sent.files, undefined, 'the file went through the states database');
        assert.equal(fs.existsSync(read.file), false, 'the copy was kept after the installation');
        assert.equal(data.adapter, 'hue');
    });

    it('accepts an inline base64 .tgz', async () => {
        const read = readPackageOnInstall();
        await callOk(ctx.mcp, 'install_package', {
            file_name: 'my adapter.tgz',
            file_content: Buffer.from('x').toString('base64'),
        });
        assert.equal(path.basename(read.file), 'my_adapter.tgz');
        assert.equal(read.content, 'x');
    });

    it('sends a .tgz to another host along with the command', async () => {
        ctx.objects['system.host.other'] = { _id: 'system.host.other', type: 'host', common: {}, native: {} };
        ctx.files['0_userdata.0']['dev/iobroker.hue-3.9.1.tgz'] = Buffer.from('tgz-data');
        await callOk(ctx.mcp, 'install_package', {
            file_path: '0_userdata.0/dev/iobroker.hue-3.9.1.tgz',
            host: 'other',
        });
        const sent = ctx.cmdExec.sent[0];
        assert.equal(sent.host, 'system.host.other');
        assert.equal(sent.data, 'url iobroker.hue-3.9.1.tgz --host other');
        assert.deepEqual(sent.files, [
            { name: 'iobroker.hue-3.9.1.tgz', file: Buffer.from('tgz-data').toString('base64') },
        ]);
    });

    it('refuses a .tgz too large to be sent along with the command', async () => {
        ctx.objects['system.host.other'] = { _id: 'system.host.other', type: 'host', common: {}, native: {} };
        ctx.files['0_userdata.0']['dev/iobroker.big-1.0.0.tgz'] = Buffer.alloc(16 * 1024 * 1024 + 1, 1);
        const args = { file_path: '0_userdata.0/dev/iobroker.big-1.0.0.tgz' };
        const other = await call(ctx.mcp, 'install_package', { ...args, host: 'other' });
        assert.equal(other.isError, true);
        assert.match(other.json.error, /16\.0 MB, but at most 16 MB .* MCP server on host "other"/);
        assert.equal(ctx.cmdExec.sent.length, 0);

        // the own host gets it by its path
        await callOk(ctx.mcp, 'install_package', args);
        assert.equal(ctx.cmdExec.sent[0].files, undefined);
    });

    it('sends a .tgz along with the command if the path of the temporary folder has a space', async () => {
        temp.restore();
        temp = useTempFolder('with space');
        await callOk(ctx.mcp, 'install_package', {
            file_name: 'iobroker.hue-3.9.1.tgz',
            file_content: Buffer.from('x').toString('base64'),
        });
        assert.equal(ctx.cmdExec.sent[0].data, 'url iobroker.hue-3.9.1.tgz --host testhost');
        assert.equal(ctx.cmdExec.sent[0].files[0].name, 'iobroker.hue-3.9.1.tgz');

        ctx.files['0_userdata.0']['dev/iobroker.big-1.0.0.tgz'] = Buffer.alloc(16 * 1024 * 1024 + 1, 1);
        const big = await call(ctx.mcp, 'install_package', { file_path: '0_userdata.0/dev/iobroker.big-1.0.0.tgz' });
        assert.match(big.json.error, /contains a space/);
    });

    it('reports a failed installation and restarts nothing', async () => {
        ctx.cmdExec.exitCode = 1;
        const data = await callOk(ctx.mcp, 'install_package', { source: 'ioBroker/ioBroker.hue#main' });
        assert.equal(data.success, false);
        assert.equal(data.exitCode, 1);
        assert.deepEqual(ctx.extended, []);
    });

    it('returns after the timeout when the host does not answer', async () => {
        ctx.cmdExec.reply = false;
        const data = await callOk(ctx.mcp, 'install_package', { source: 'hue', timeout: 1 });
        assert.equal(data.finished, false);
        assert.match(data.note, /keeps running/);
    });

    it('rejects ambiguous, unsafe or unknown input', async () => {
        for (const args of [
            {},
            { source: 'hue', file_path: '0_userdata.0/x.tgz' },
            { source: 'hue --force' },
            { source: '--debug' },
            { source: 'hue', host: 'unknown' },
            { file_name: 'x.zip', file_content: 'eA==' },
            { file_content: 'eA==' },
        ]) {
            const result = await call(ctx.mcp, 'install_package', args);
            assert.equal(result.isError, true, `accepted ${JSON.stringify(args)}`);
        }
        assert.equal(ctx.cmdExec.sent.length, 0);
    });
});

describe('instance control', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
        ctx.objects['system.adapter.hue.0'] = {
            _id: 'system.adapter.hue.0',
            type: 'instance',
            common: { name: 'hue', enabled: true, host: 'testhost', loglevel: 'info' },
            native: { bridge: '1.2.3.4' },
        };
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('stop_instance and start_instance toggle common.enabled', async () => {
        let data = await callOk(ctx.mcp, 'stop_instance', { id: 'hue.0' });
        assert.deepEqual(data, { id: 'hue.0', enabled: false, changed: true });
        assert.equal(ctx.objects['system.adapter.hue.0'].common.enabled, false);
        assert.equal(ctx.objects['system.adapter.hue.0'].native.bridge, '1.2.3.4', 'native was lost');

        data = await callOk(ctx.mcp, 'start_instance', { id: 'system.adapter.hue.0' });
        assert.equal(data.changed, true);
        assert.equal(ctx.objects['system.adapter.hue.0'].common.enabled, true);

        data = await callOk(ctx.mcp, 'start_instance', { id: 'hue.0' });
        assert.equal(data.changed, false);
    });

    it('restart_instance touches the instance object, but only of a running instance', async () => {
        await callOk(ctx.mcp, 'restart_instance', { id: 'hue.0' });
        assert.deepEqual(ctx.extended, ['system.adapter.hue.0']);

        ctx.objects['system.adapter.hue.0'].common.enabled = false;
        const result = await call(ctx.mcp, 'restart_instance', { id: 'hue.0' });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /not enabled/);
    });

    it('set_log_level writes the logLevel state or the instance object', async () => {
        await callOk(ctx.mcp, 'set_log_level', { id: 'hue.0', level: 'debug' });
        assert.equal(ctx.states['system.adapter.hue.0.logLevel'].val, 'debug');
        assert.equal(ctx.states['system.adapter.hue.0.logLevel'].ack, false);
        assert.equal(ctx.objects['system.adapter.hue.0'].common.loglevel, 'info');

        await callOk(ctx.mcp, 'set_log_level', { id: 'hue.0', level: 'warn', persistent: true });
        assert.equal(ctx.objects['system.adapter.hue.0'].common.loglevel, 'warn');
    });

    it('marks every change of the instance object as written over MCP, for the audit log', async () => {
        const instance = ctx.objects['system.adapter.hue.0'];
        const check = async (tool, args) => {
            ctx.objects['system.adapter.hue.0'].from = 'system.adapter.admin.0';
            ctx.objects['system.adapter.hue.0'].ts = 1;
            await callOk(ctx.mcp, tool, args);
            const stored = ctx.objects['system.adapter.hue.0'];
            assert.equal(stored.from, 'system.adapter.mcp.0.mcp', tool);
            assert.equal(stored.user, 'system.user.admin', tool);
            assert.ok(stored.ts > 1, `${tool} kept the old timestamp`);
        };
        assert.ok(instance);
        await check('stop_instance', { id: 'hue.0' });
        await check('start_instance', { id: 'hue.0' });
        await check('restart_instance', { id: 'hue.0' });
        await check('set_log_level', { id: 'hue.0', level: 'warn', persistent: true });
    });

    it('refuses unknown or invalid instances', async () => {
        for (const id of ['nope.0', 'hue', 'hue.0; rm -rf']) {
            const result = await call(ctx.mcp, 'start_instance', { id });
            assert.equal(result.isError, true, `accepted ${id}`);
        }
    });
});

describe('adapter management', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
        ctx.objects['system.adapter.hue'] = {
            _id: 'system.adapter.hue',
            type: 'adapter',
            common: { name: 'hue', version: '3.8.0', titleLang: { en: 'Philips Hue' } },
            native: {},
        };
        ctx.objects['system.adapter.hue.0'] = {
            _id: 'system.adapter.hue.0',
            type: 'instance',
            common: { name: 'hue', enabled: true, host: 'testhost' },
            native: {},
        };
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('list_adapter_updates compares the installed with the repository version', async () => {
        const data = await callOk(ctx.mcp, 'list_adapter_updates', {});
        assert.deepEqual(data.updates, [
            {
                name: 'hue',
                installed: '3.8.0',
                available: '3.9.0',
                title: 'Philips Hue',
                news: [],
                newsComplete: false,
            },
        ]);
    });

    it('list_adapter_updates returns the release notes in between and the requirements', async () => {
        const hue = ctx.objects['system.repositories'].native.repositories.stable.json.hue;
        hue.version = '3.10.1';
        hue.node = '>=22';
        hue.dependencies = [{ 'js-controller': '>=6.0.11' }];
        hue.globalDependencies = [{ admin: '>=7.7.22' }, 'backitup'];
        hue.news = {
            '3.10.1': { en: 'Fixed the reconnect', de: 'Neuverbindung repariert' },
            '3.10.0-beta.1': 'Beta of the new API',
            '3.9.0': { en: 'Groups' },
            '3.8.0': { en: 'Scenes' },
            '3.7.0': { en: 'Old' },
        };
        const data = await callOk(ctx.mcp, 'list_adapter_updates', {});
        assert.deepEqual(data.updates, [
            {
                name: 'hue',
                installed: '3.8.0',
                available: '3.10.1',
                title: 'Philips Hue',
                requires: { node: '>=22', 'js-controller': '>=6.0.11', admin: '>=7.7.22', backitup: '*' },
                news: [
                    { version: '3.10.1', text: 'Fixed the reconnect' },
                    { version: '3.10.0-beta.1', text: 'Beta of the new API' },
                    { version: '3.9.0', text: 'Groups' },
                ],
                newsComplete: true,
            },
        ]);

        const german = await callOk(ctx.mcp, 'list_adapter_updates', { language: 'de' });
        assert.equal(german.updates[0].news[0].text, 'Neuverbindung repariert');
        assert.equal(german.updates[0].news[2].text, 'Groups');

        const short = await callOk(ctx.mcp, 'list_adapter_updates', { news: false });
        assert.equal(short.updates[0].news, undefined);
        assert.equal(short.updates[0].newsComplete, undefined);
        assert.deepEqual(short.updates[0].requires.node, '>=22');
    });

    it('list_adapter_updates filters by adapter', async () => {
        assert.equal((await callOk(ctx.mcp, 'list_adapter_updates', { adapter: 'hue' })).updates.length, 1);
        assert.deepEqual((await callOk(ctx.mcp, 'list_adapter_updates', { adapter: 'admin' })).updates, []);
        const invalid = await call(ctx.mcp, 'list_adapter_updates', { adapter: 'hue; rm' });
        assert.equal(invalid.isError, true);
    });

    it('add_instance runs "iobroker add" on the host', async () => {
        const data = await callOk(ctx.mcp, 'add_instance', { adapter: 'zigbee', instance: 1 });
        assert.equal(ctx.cmdExec.sent[0].data, 'add zigbee 1 --host testhost');
        // who asked for it, for the CLI to write as the author of what it changes
        assert.equal(ctx.cmdExec.sent[0].from, 'system.adapter.mcp.0.mcp');
        assert.equal(ctx.cmdExec.sent[0].user, 'system.user.admin');
        assert.equal(data.success, true);

        const result = await call(ctx.mcp, 'add_instance', { adapter: 'hue', instance: 0 });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /already exists/);
    });

    it('delete_instance runs "iobroker del" on the host of the instance', async () => {
        await callOk(ctx.mcp, 'delete_instance', { id: 'hue.0' });
        assert.equal(ctx.cmdExec.sent[0].host, 'system.host.testhost');
        assert.equal(ctx.cmdExec.sent[0].data, 'del hue.0');
    });

    it('upgrade_adapter upgrades to the repository or the given version', async () => {
        await callOk(ctx.mcp, 'upgrade_adapter', { adapter: 'iobroker.hue' });
        assert.equal(ctx.cmdExec.sent[0].data, 'upgrade hue@3.9.0');
        await callOk(ctx.mcp, 'upgrade_adapter', { adapter: 'hue', version: '3.9.1-beta.0' });
        assert.equal(ctx.cmdExec.sent[1].data, 'upgrade hue@3.9.1-beta.0');
    });

    it('refuses invalid adapters and versions', async () => {
        for (const [name, args] of [
            ['add_instance', { adapter: 'hue --force' }],
            ['upgrade_adapter', { adapter: 'zigbee' }],
            ['upgrade_adapter', { adapter: 'hue', version: '1.0.0 --force' }],
            ['delete_instance', { id: 'nope.0' }],
        ]) {
            const result = await call(ctx.mcp, name, args);
            assert.equal(result.isError, true, `${name} accepted ${JSON.stringify(args)}`);
        }
        assert.equal(ctx.cmdExec.sent.length, 0);
    });
});

describe('notifications', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('list_notifications flattens the notifications of the running hosts', async () => {
        const data = await callOk(ctx.mcp, 'list_notifications', { language: 'de' });
        assert.deepEqual(data.notifications, [
            {
                host: 'testhost',
                scope: 'system',
                category: 'diskSpaceIssues',
                instance: 'system.host.testhost',
                severity: 'alert',
                name: 'Speicherplatz knapp',
                description: 'Free some space',
                messages: [{ message: 'Only 2 % left', ts: 1_750_000_000_000 }],
            },
        ]);
    });

    it('clear_notifications forwards the filter to the host', async () => {
        await callOk(ctx.mcp, 'clear_notifications', { scope: 'system', instance: 'hue.0' });
        assert.deepEqual(ctx.messages.notificationsCleared, [
            {
                host: 'system.host.testhost',
                scope: 'system',
                category: null,
                instance: 'system.adapter.hue.0',
            },
        ]);
    });
});

describe('scripts', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
        ctx.objects['system.adapter.javascript.0'] = {
            _id: 'system.adapter.javascript.0',
            type: 'instance',
            common: { name: 'javascript', enabled: true },
            native: {},
        };
        ctx.objects['script.js.common'] = { _id: 'script.js.common', type: 'channel', common: { name: 'common' } };
        ctx.objects['script.js.common.lights'] = {
            _id: 'script.js.common.lights',
            type: 'script',
            common: {
                name: 'Lights',
                engineType: 'Javascript/js',
                enabled: true,
                engine: 'system.adapter.javascript.0',
                source: 'log("on");',
            },
            native: {},
        };
        ctx.objects['script.js.common.blocks'] = {
            _id: 'script.js.common.blocks',
            type: 'script',
            common: { name: 'Blocks', engineType: 'Blockly', enabled: false, source: '//xml' },
            native: {},
        };
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('list_scripts lists the scripts without source', async () => {
        const data = await callOk(ctx.mcp, 'list_scripts', {});
        assert.deepEqual(
            data.scripts.map(script => script.id),
            ['script.js.common.lights', 'script.js.common.blocks'],
        );
        assert.equal(data.scripts[0].engine, 'javascript.0');
        assert.equal(data.scripts[0].source, undefined);
    });

    it('get_script returns the source and accepts short ids', async () => {
        const data = await callOk(ctx.mcp, 'get_script', { id: 'lights' });
        assert.equal(data.id, 'script.js.common.lights');
        assert.equal(data.source, 'log("on");');
    });

    it('scriptId keeps full ids of scripts in the root folder', () => {
        assert.equal(McpServer.scriptId('script.js.MyScript'), 'script.js.MyScript');
        assert.equal(McpServer.scriptId('MyScript'), 'script.js.common.MyScript');
        assert.equal(McpServer.scriptId('common.MyScript'), 'script.js.common.MyScript');
        assert.equal(McpServer.scriptId('folder.MyScript'), 'script.js.folder.MyScript');
        assert.equal(McpServer.scriptId('script.js.common.MyScript'), 'script.js.common.MyScript');
        assert.throws(() => McpServer.scriptId('script.js.'), /Invalid script id/);
    });

    it('get_script and set_script address a script in the root folder by its full id', async () => {
        ctx.objects['script.js.Test'] = {
            _id: 'script.js.Test',
            type: 'script',
            common: { name: 'Test', engineType: 'Javascript/js', enabled: true, source: 'log("root");' },
            native: {},
        };
        const script = await callOk(ctx.mcp, 'get_script', { id: 'script.js.Test' });
        assert.equal(script.id, 'script.js.Test');
        assert.equal(script.source, 'log("root");');

        const data = await callOk(ctx.mcp, 'set_script', { id: 'script.js.Test', source: 'log("changed");' });
        assert.equal(data.id, 'script.js.Test');
        assert.equal(data.created, false);
        assert.equal(data.previous.source, 'log("root");');
        assert.equal(ctx.objects['script.js.Test'].common.source, 'log("changed");');
        assert.equal(ctx.objects['script.js.common.Test'], undefined);
    });

    it('set_script with a bare name creates the script in the common folder', async () => {
        const data = await callOk(ctx.mcp, 'set_script', { id: 'Test', source: 'log(1);' });
        assert.equal(data.id, 'script.js.common.Test');
        assert.equal(data.created, true);
        assert.equal(ctx.objects['script.js.common.Test'].common.source, 'log(1);');
        assert.equal(ctx.objects['script.js.Test'], undefined);
    });

    it('set_script creates a disabled script with its folders', async () => {
        const data = await callOk(ctx.mcp, 'set_script', { id: 'garden.water pump', source: 'log(1);' });
        assert.equal(data.id, 'script.js.garden.water_pump');
        assert.equal(data.created, true);
        assert.equal(data.ts, ctx.objects['script.js.garden.water_pump'].ts);
        assert.equal(data.previous, undefined);
        assert.equal(ctx.objects['script.js.garden'].type, 'channel');
        const common = ctx.objects['script.js.garden.water_pump'].common;
        assert.equal(common.enabled, false);
        assert.equal(common.engine, 'system.adapter.javascript.0');
        assert.equal(common.engineType, 'Javascript/js');
        assert.equal(common.source, 'log(1);');
    });

    it('set_script changes the source of a JavaScript, but not of a Blockly script', async () => {
        await callOk(ctx.mcp, 'set_script', { id: 'common.lights', source: 'log("off");' });
        assert.equal(ctx.objects['script.js.common.lights'].common.source, 'log("off");');
        assert.equal(ctx.objects['script.js.common.lights'].common.enabled, true);

        const result = await call(ctx.mcp, 'set_script', { id: 'common.blocks', source: 'x' });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /Blockly/);
    });

    it('set_script returns the previous version and refuses a stale change', async () => {
        ctx.objects['script.js.common.lights'].ts = 1000;
        const read = await callOk(ctx.mcp, 'get_script', { id: 'common.lights' });
        assert.equal(read.ts, 1000);

        const data = await callOk(ctx.mcp, 'set_script', {
            id: 'common.lights',
            source: 'log("off");',
            expectedTs: read.ts,
        });
        assert.equal(data.created, false);
        assert.deepEqual(data.previous, { source: 'log("on");', name: read.name, enabled: true });
        assert.equal(data.ts, ctx.objects['script.js.common.lights'].ts);

        // the script was changed since `read`: refused, nothing written
        const stale = await call(ctx.mcp, 'set_script', {
            id: 'common.lights',
            source: 'log("stale");',
            expectedTs: read.ts,
        });
        assert.equal(stale.isError, true);
        assert.match(stale.json.error, /was changed since it was read/);
        assert.equal(ctx.objects['script.js.common.lights'].common.source, 'log("off");');

        // undo with the previous source and the new ts
        await callOk(ctx.mcp, 'set_script', {
            id: 'common.lights',
            source: data.previous.source,
            expectedTs: data.ts,
        });
        assert.equal(ctx.objects['script.js.common.lights'].common.source, 'log("on");');
    });

    it('set_script gives only the size of a previous source too large to send along', async () => {
        ctx.objects['script.js.common.lights'].common.source = `// ${'x'.repeat(300 * 1024)}`;
        const data = await callOk(ctx.mcp, 'set_script', { id: 'common.lights', source: 'log(1);' });
        assert.equal(data.previous.source, undefined);
        assert.equal(data.previous.size, 300 * 1024 + 3);
        assert.equal(data.previous.sourceOmitted, true);
    });

    it('check_script checks the syntax of a JavaScript itself if the javascript adapter cannot check', async () => {
        const valid = await callOk(ctx.mcp, 'check_script', { source: 'const a = 1;\nawait wait(1);\nlog(a);' });
        assert.deepEqual(valid, {
            checked: true,
            checkedBy: 'mcp',
            engineType: 'Javascript/js',
            ok: true,
            wouldRun: true,
            problems: [],
        });

        const invalid = await callOk(ctx.mcp, 'check_script', { source: 'const a = 1;\nlog(a +);' });
        assert.equal(invalid.ok, false);
        assert.equal(invalid.problems.length, 1);
        assert.equal(invalid.problems[0].line, 2);
        assert.equal(invalid.problems[0].column, 8);
        assert.equal(invalid.problems[0].sourceLine, 'log(a +);');

        const unclosed = await callOk(ctx.mcp, 'check_script', { source: 'if (a) {\n    log(1);' });
        assert.equal(unclosed.problems[0].line, 2);
        assert.match(unclosed.problems[0].message, /not closed/);

        const typescript = await callOk(ctx.mcp, 'check_script', {
            source: 'const a: number = 1;',
            engineType: 'TypeScript/ts',
        });
        assert.equal(typescript.checked, false);
        assert.match(typescript.reason, /checkScript/);
        assert.deepEqual(ctx.messages.sent, [], 'asked an instance that does not announce help');
    });

    it('check_script uses checkScript of the javascript adapter if its help names it', async () => {
        ctx.objects['system.adapter.javascript.0'].common.supportedMessages = { help: true };
        ctx.messages.commands = ['execute'];
        const old = await callOk(ctx.mcp, 'check_script', { source: 'log(1);' });
        assert.equal(old.checkedBy, 'mcp');

        ctx.messages.commands = ['execute', 'checkScript'];
        ctx.messages.checkScriptAnswer = {
            ok: false,
            engineType: 'TypeScript/ts',
            wouldRun: false,
            problems: [
                {
                    severity: 'error',
                    line: 1,
                    column: 7,
                    message: 'not assignable',
                    sourceLine: 'const b: string = 1;',
                },
            ],
        };
        const data = await callOk(ctx.mcp, 'check_script', {
            source: 'const b: string = 1;',
            engineType: 'TypeScript/ts',
        });
        assert.equal(data.checked, true);
        assert.equal(data.checkedBy, 'javascript.0');
        assert.equal(data.ok, false);
        assert.equal(data.problems[0].message, 'not assignable');
        const sent = ctx.messages.sent.filter(one => one.command === 'checkScript');
        assert.deepEqual(sent[0].message, { source: 'const b: string = 1;', engineType: 'TypeScript/ts' });
        assert.equal(sent[0].instance, 'javascript.0');
    });

    it('set_script does not save a script with errors unless forced', async () => {
        const refused = await call(ctx.mcp, 'set_script', { id: 'common.lights', source: 'log("off";' });
        assert.equal(refused.isError, true);
        assert.match(refused.json.error, /not saved.*line 1, column \d+.*force=true/);
        assert.equal(ctx.objects['script.js.common.lights'].common.source, 'log("on");');
        assert.equal(ctx.objects['script.js.broken'], undefined);

        const forced = await callOk(ctx.mcp, 'set_script', { id: 'common.lights', source: 'log("off";', force: true });
        assert.equal(forced.check.ok, false);
        assert.equal(ctx.objects['script.js.common.lights'].common.source, 'log("off";');
    });

    it('set_script saves a TypeScript it cannot check and says so', async () => {
        const data = await callOk(ctx.mcp, 'set_script', {
            id: 'common.typed',
            source: 'const a: number = 1;',
            engineType: 'TypeScript/ts',
        });
        assert.equal(data.created, true);
        assert.equal(data.check.checked, false);
        assert.equal(ctx.objects['script.js.common.typed'].common.engineType, 'TypeScript/ts');
    });

    it('enable_script and delete_script', async () => {
        await callOk(ctx.mcp, 'enable_script', { id: 'common.lights', enabled: false });
        assert.equal(ctx.objects['script.js.common.lights'].common.enabled, false);
        await callOk(ctx.mcp, 'delete_script', { id: 'script.js.common.lights' });
        assert.equal(ctx.objects['script.js.common.lights'], undefined);
    });

    it('run_script sends the code to the javascript adapter', async () => {
        const data = await callOk(ctx.mcp, 'run_script', { source: 'log(1)', timeout: 100 });
        assert.equal(data.output, 'ran log(1)');
        const sent = ctx.messages.sent[0];
        assert.equal(sent.instance, 'javascript.0');
        assert.equal(sent.command, 'execute');
        assert.equal(sent.message.timeout, 100);
        assert.equal(sent.options.user, 'system.user.admin');
    });
});

describe('send_to', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
        for (const id of ['telegram.0', 'backitup.0', 'backitup.1', 'hue.0']) {
            ctx.objects[`system.adapter.${id}`] = {
                _id: `system.adapter.${id}`,
                type: 'instance',
                common: { name: id.split('.')[0], enabled: true },
                native: {},
            };
        }
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('sends to allowed adapters and instances and returns the answer', async () => {
        const data = await callOk(ctx.mcp, 'send_to', {
            instance: 'telegram.0',
            command: 'send',
            message: { text: 'Hi' },
        });
        assert.deepEqual(data, { instance: 'telegram.0', command: 'send', response: { echo: { text: 'Hi' } } });
        await callOk(ctx.mcp, 'send_to', { instance: 'backitup.0', command: 'oneClick' });
    });

    it('refuses instances outside the allowlist', async () => {
        for (const instance of ['backitup.1', 'hue.0']) {
            const result = await call(ctx.mcp, 'send_to', { instance, command: 'x' });
            assert.equal(result.isError, true, `sent to ${instance}`);
            assert.match(result.json.error, /allowlist/);
        }
        assert.equal(ctx.messages.sent.length, 0);
    });
});

describe('"other" permissions of the user', () => {
    const user = 'system.user.mcp';
    let ctx;

    beforeEach(async () => {
        // The tools are offered at the start; the tests withdraw the rights afterwards, as an administrator may do
        // during a session, to check the calls themselves
        ctx = await startMcp({
            defaultUser: user,
            permissions: {
                user,
                groups: ['system.group.user'],
                object: { read: true, list: true, write: true },
                state: { read: true, list: true, write: true },
                other: { execute: true, http: true, sendto: true },
            },
        });
        for (const id of ['hue.0', 'telegram.0', 'javascript.0']) {
            ctx.objects[`system.adapter.${id}`] = {
                _id: `system.adapter.${id}`,
                type: 'instance',
                common: { name: id.split('.')[0], enabled: true, host: 'testhost' },
                native: {},
            };
        }
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('runs no host command without "execute"', async () => {
        ctx.permissions[user].other.execute = false;
        for (const [tool, args] of [
            ['install_package', { source: 'hue' }],
            ['add_instance', { adapter: 'hue' }],
            ['delete_instance', { id: 'hue.0' }],
        ]) {
            const result = await call(ctx.mcp, tool, args);
            assert.equal(result.isError, true, `${tool} was allowed`);
            assert.match(result.json.error, /permissionError: user "system\.user\.mcp" may not .*"execute"/);
        }
        assert.equal(ctx.cmdExec.sent.length, 0);
        assert.deepEqual(ctx.extended, []);
    });

    it('runs host commands with "execute"', async () => {
        const data = await callOk(ctx.mcp, 'install_package', { source: 'hue', start_timeout: 1 });
        assert.equal(data.success, true);
        assert.equal(ctx.cmdExec.sent.length, 1);
    });

    it('runs host commands for administrators', async () => {
        ctx.permissions[user].other.execute = false;
        ctx.permissions[user].groups = ['system.group.administrator'];
        await callOk(ctx.mcp, 'install_package', { source: 'hue', start_timeout: 1 });
        assert.equal(ctx.cmdExec.sent.length, 1);
    });

    it('sends no messages and runs no code without "sendto"', async () => {
        ctx.permissions[user].other.sendto = false;
        for (const [tool, args] of [
            ['send_to', { instance: 'telegram.0', command: 'send', message: { text: 'Hi' } }],
            ['run_script', { source: 'log(1)', timeout: 100 }],
        ]) {
            const result = await call(ctx.mcp, tool, args);
            assert.equal(result.isError, true, `${tool} was allowed`);
            assert.match(result.json.error, /permissionError: .*"sendto"/);
        }
        assert.equal(ctx.messages.sent.length, 0);
    });

    it('sends messages with "sendto"', async () => {
        await callOk(ctx.mcp, 'send_to', { instance: 'telegram.0', command: 'send', message: { text: 'Hi' } });
        assert.equal(ctx.messages.sent.length, 1);
    });

    it('reports an installation whose instances could not be restarted', async () => {
        ctx.adapter.extendForeignObjectAsync = () => Promise.reject(new Error('permissionError'));
        const data = await callOk(ctx.mcp, 'install_package', { source: 'hue' });
        assert.equal(data.success, true);
        assert.equal(data.exitCode, 0);
        assert.deepEqual(data.restartedInstances, []);
        assert.match(data.restartError, /^Installed, but the instances could not be restarted: permissionError/);
    });
});

describe('tools offered by the rights of the user', () => {
    const user = 'system.user.mcp';
    /** The writing tools a user needs a general right of its groups for */
    const RIGHTFUL_TOOLS = [
        'set_state',
        'set_states',
        'set_object',
        'create_state',
        'create_scene',
        'create_alias',
        'delete_object',
        'delete_orphan_states',
        'write_file',
        'rename_file',
        'mkdir',
        'delete_file',
        'start_instance',
        'stop_instance',
        'restart_instance',
        'set_log_level',
        'add_instance',
        'delete_instance',
        'upgrade_adapter',
        'install_package',
        'set_script',
        'enable_script',
        'delete_script',
        'run_script',
        'send_to',
    ];
    let ctx;

    afterEach(async () => {
        await ctx?.mcp.close();
        ctx = undefined;
    });

    const offeredTools = async () => (await ctx.mcp.listTools()).map(tool => tool.name);

    it('offers a user who may only read no tool that needs a right', async () => {
        ctx = await startMcp({
            defaultUser: user,
            permissions: {
                user,
                groups: ['system.group.user'],
                object: { read: true, list: true, write: false, delete: false },
                state: { read: true, list: true, write: false, delete: false },
                file: { read: true, list: true, write: false, delete: false },
                other: { execute: false, http: true, sendto: false },
            },
        });
        const offered = await offeredTools();
        assert.deepEqual(
            RIGHTFUL_TOOLS.filter(name => offered.includes(name)),
            [],
        );
        for (const name of ['get_states', 'wait_for_state', 'find_orphan_states', 'check_permissions', 'write_log']) {
            assert.ok(offered.includes(name), `${name} is not offered`);
        }
        assert.ok(
            ctx.logged.some(
                entry => entry.level === 'debug' && /^MCP tools not offered to system\.user\.mcp/.test(entry.message),
            ),
            'the hidden tools are not logged',
        );
    });

    it('offers the tools of the granted rights', async () => {
        ctx = await startMcp({
            defaultUser: user,
            permissions: { user, groups: ['system.group.user'], state: { write: true }, other: { execute: true } },
        });
        const offered = await offeredTools();
        assert.deepEqual(
            RIGHTFUL_TOOLS.filter(name => offered.includes(name)),
            [
                'set_state',
                'set_states',
                'set_log_level',
                'add_instance',
                'delete_instance',
                'upgrade_adapter',
                'install_package',
            ],
        );
    });

    it('refuses a call of a tool that is not offered', async () => {
        ctx = await startMcp({ defaultUser: user, permissions: { user, groups: [] } });
        const result = await ctx.mcp.callTool('set_state', { id: 'hue.0.light.state', value: true });
        assert.equal(result.isError, true);
        assert.match(result.text, /disabled/);
        assert.equal(ctx.states['hue.0.light.state'].val, false);
    });

    it('offers administrators every tool', async () => {
        ctx = await startMcp({ defaultUser: user, permissions: { user, groups: ['system.group.administrator'] } });
        const offered = await offeredTools();
        assert.deepEqual(
            RIGHTFUL_TOOLS.filter(name => !offered.includes(name)),
            [],
        );
    });

    it('offers every tool if the rights cannot be read', async () => {
        const { adapter, logged } = createMockAdapter();
        adapter.calculatePermissionsAsync = () => Promise.reject(new Error('no database'));
        const mcp = McpServer.createEmbedded({ adapter, defaultUser: user });
        try {
            assert.deepEqual(await mcp.hideToolsWithoutRights(mcp.createInProcessServer()), []);
            assert.ok(
                logged.some(
                    entry => entry.level === 'warn' && /rights of system\.user\.mcp.*no database/.test(entry.message),
                ),
                'the failure is not logged',
            );
        } finally {
            mcp.unload();
        }
    });
});

describe('wait_for_state', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    /**
     * Write a state like an adapter, later.
     *
     * @param delay ms until the write
     * @param id state ID
     * @param val the value
     * @param ack the acknowledge flag
     */
    const writeLater = (delay, id, val, ack = true) =>
        setTimeout(() => ctx.adapter.setForeignStateAsync(id, val, ack), delay);

    it('waits until the state has the value', async () => {
        writeLater(100, 'hue.0.light.brightness', 50);
        writeLater(400, 'hue.0.light.brightness', 80);
        const data = await callOk(ctx.mcp, 'wait_for_state', { id: 'hue.0.light.brightness', value: '80', timeout: 5 });
        assert.equal(data.reached, true);
        assert.equal(data.state.val, 80);
        assert.ok(data.waited_ms >= 350, `reached after ${data.waited_ms} ms already`);
    });

    it('returns at once if the state has the value already', async () => {
        const data = await callOk(ctx.mcp, 'wait_for_state', { id: 'hue.0.light.state', value: 'false' });
        assert.equal(data.reached, true);
        assert.equal(data.waited_ms < 200, true);
    });

    it('waits for the next update without a value', async () => {
        // the same value again
        writeLater(300, 'hue.0.light.brightness', 42);
        const data = await callOk(ctx.mcp, 'wait_for_state', { id: 'hue.0.light.brightness', timeout: 5 });
        assert.equal(data.reached, true);
        assert.equal(data.state.val, 42);
        assert.ok(data.waited_ms >= 250, `reached after ${data.waited_ms} ms already`);
    });

    it('accepts only a state with the requested ack', async () => {
        writeLater(100, 'hue.0.light.state', true, false);
        writeLater(400, 'hue.0.light.state', true, true);
        const data = await callOk(ctx.mcp, 'wait_for_state', {
            id: 'hue.0.light.state',
            value: true,
            ack: true,
            timeout: 5,
        });
        assert.equal(data.reached, true);
        assert.equal(data.state.ack, true);
        assert.ok(data.waited_ms >= 350, `reached after ${data.waited_ms} ms already`);
    });

    it('gives up after the timeout', async () => {
        const data = await callOk(ctx.mcp, 'wait_for_state', { id: 'hue.0.light.state', value: true, timeout: 0.3 });
        assert.equal(data.reached, false);
        assert.equal(data.state.val, false);
        assert.match(data.hint, /not reached within 0\.3 s/);
        assert.ok(data.waited_ms >= 300, `gave up after ${data.waited_ms} ms already`);
    });

    it('refuses to wait longer than clients wait for an answer', async () => {
        const result = await ctx.mcp.callTool('wait_for_state', { id: 'hue.0.light.state', timeout: 120 });
        assert.equal(result.isError, true);
    });
});

describe('diagnose', () => {
    let ctx;

    const state = (id, role, extra = {}) => ({
        _id: id,
        type: 'state',
        common: { name: id, type: 'boolean', role, read: true, write: false, ...extra },
        native: {},
    });
    const instance = (id, common) => ({ _id: `system.adapter.${id}`, type: 'instance', common, native: {} });

    beforeEach(async () => {
        ctx = await startMcp();
        const { objects, states } = ctx;
        const ts = Date.now();
        // hue.0 is enabled but does not run, zigbee.0 runs without connection, deconz.0 is disabled
        objects['system.adapter.hue.0'] = instance('hue.0', { name: 'hue', enabled: true, mode: 'daemon' });
        objects['system.adapter.zigbee.0'] = instance('zigbee.0', { name: 'zigbee', enabled: true, mode: 'daemon' });
        objects['system.adapter.deconz.0'] = instance('deconz.0', { name: 'deconz', enabled: false, mode: 'daemon' });
        states['system.adapter.zigbee.0.alive'] = { val: true, ack: true, ts };
        states['zigbee.0.info.connection'] = { val: false, ack: true, ts };
        // a zigbee device that cannot be reached and has a low battery; a device of the disabled instance is ignored
        objects['zigbee.0.00158d'] = {
            _id: 'zigbee.0.00158d',
            type: 'device',
            common: { name: 'Kitchen sensor' },
            native: {},
        };
        objects['zigbee.0.00158d.available'] = state('zigbee.0.00158d.available', 'indicator.reachable');
        objects['zigbee.0.00158d.battery_low'] = state('zigbee.0.00158d.battery_low', 'indicator.maintenance.lowbat');
        objects['deconz.0.lamp.reachable'] = state('deconz.0.lamp.reachable', 'indicator.maintenance.unreach');
        states['zigbee.0.00158d.available'] = { val: false, ack: true, ts };
        states['zigbee.0.00158d.battery_low'] = { val: true, ack: true, ts };
        states['deconz.0.lamp.reachable'] = { val: true, ack: true, ts };
        // a state about the instance, not a device: left to the instance check
        objects['zigbee.0.info.ready'] = state('zigbee.0.info.ready', 'indicator.reachable');
        states['zigbee.0.info.ready'] = { val: false, ack: true, ts };
        // an alias to a deleted state
        objects['alias.0.lamp'] = state('alias.0.lamp', 'switch', { alias: { id: 'hue.0.deleted' } });
        // a script with an error, and one of a javascript instance that does not exist
        objects['system.adapter.javascript.0'] = instance('javascript.0', { name: 'javascript', enabled: true });
        states['system.adapter.javascript.0.alive'] = { val: true, ack: true, ts };
        objects['script.js.broken'] = {
            _id: 'script.js.broken',
            type: 'script',
            common: {
                name: 'Broken',
                enabled: true,
                engine: 'system.adapter.javascript.0',
                engineType: 'Javascript/js',
                source: '',
            },
            native: {},
        };
        states['javascript.0.scriptProblem.broken'] = { val: true, ack: true, ts };
        objects['script.js.lost'] = {
            _id: 'script.js.lost',
            type: 'script',
            common: {
                name: 'Lost',
                enabled: true,
                engine: 'system.adapter.javascript.1',
                engineType: 'Javascript/js',
                source: '',
            },
            native: {},
        };
        // a room with a deleted member, and settings of a deleted history instance
        objects['enum.rooms.living_room'].common.members.push('hue.0.gone');
        objects['hue.0.light.state'].common.custom = { 'history.0': { enabled: true } };
        // the disk is almost full, the memory too
        states['system.host.testhost.diskFree'] = { val: 1000, ack: true, ts };
        states['system.host.testhost.diskSize'] = { val: 100000, ack: true, ts };
        states['system.host.testhost.mem'] = { val: 95, ack: true, ts };
        // an error in the log an hour ago (the other lines of the mock are older than a day)
        ctx.hostLogs.splice(
            ctx.hostLogs.length - 2,
            0,
            `${logTime(ts - 3_600_000)}  - error: hue.0 (1235) Bridge not found`,
        );
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('finds the problems of the installation, errors first', async () => {
        const data = await callOk(ctx.mcp, 'diagnose', {});
        assert.ok(!data.checked.includes('orphans'), 'orphans are only checked when asked for');
        assert.equal(data.failed, undefined, JSON.stringify(data.failed));
        const found = data.findings.map(finding => `${finding.severity} ${finding.scope} ${finding.message}`);
        const expected = [
            'error instances hue.0 is enabled but does not run',
            'warning instances zigbee.0 runs but is not connected to its device or service',
            'warning devices Kitchen sensor (zigbee.0.00158d): cannot be reached',
            'warning devices Kitchen sensor (zigbee.0.00158d): battery is low',
            'error aliases The alias alias.0.lamp points to hue.0.deleted, which does not exist',
            'error scripts The script "Broken" had an error, at its start or in a callback (see the log of javascript.0)',
            'warning scripts The script "Lost" is enabled, but its instance javascript.1 does not run',
            'warning enums "Living room" lists hue.0.gone, which does not exist',
            'warning custom 1 object(s) have settings for history.0, which does not exist',
            'warning hosts Only 1 % (1000 MB) of the disk of testhost are free',
            'warning hosts testhost uses 95 % of its memory',
            'info backup No backup adapter (backitup) is installed',
            'error notifications Disk space low: Only 2 % left',
            'warning logs hue.0 logged 1 error(s) in the last 24 hours',
        ];
        for (const line of expected) {
            assert.ok(found.includes(line), `missing: ${line}\nfound:\n${found.join('\n')}`);
        }
        assert.equal(found.length, expected.length, `unexpected findings:\n${found.join('\n')}`);
        assert.ok(!found.some(line => line.includes('deconz')), 'devices of disabled instances are ignored');
        assert.deepEqual(data.summary, { error: 4, warning: 9, info: 1 });
        const order = { error: 0, warning: 1, info: 2 };
        const severities = data.findings.map(finding => order[finding.severity]);
        assert.deepEqual(severities, severities.slice().sort(), 'sorted by severity');
        assert.equal(data.findings.find(finding => finding.scope === 'logs').details, 'Bridge not found');
    });

    it('runs only the checks named in scope, the orphans too', async () => {
        ctx.states['system.adapter.vis.0.alive'] = { val: false, ack: true, ts: 1_700_000_000_000 };
        const data = await callOk(ctx.mcp, 'diagnose', { scope: ['aliases', 'orphans'] });
        assert.deepEqual(data.checked, ['aliases', 'orphans']);
        assert.deepEqual(
            data.findings.map(finding => finding.scope),
            ['aliases', 'orphans'],
        );
        assert.match(data.findings[1].details, /system\.adapter\.vis\.0\.alive/);
    });

    it('reports an old backup and reports a failed check without failing the others', async () => {
        ctx.objects['system.adapter.backitup.0'] = instance('backitup.0', { name: 'backitup', enabled: true });
        ctx.states['backitup.0.history.iobrokerLastTime'] = {
            val: '1. Dezember 2026',
            ack: true,
            ts: Date.now() - 10 * 86_400_000,
        };
        ctx.hostLogs.length = 0;
        ctx.adapter.sendToHost = (host, command, message, callback) => callback({ error: 'host does not answer' });
        const data = await callOk(ctx.mcp, 'diagnose', { scope: ['backup', 'logs'] });
        assert.deepEqual(
            data.findings.map(finding => finding.message.replace(/ \(.*\)$/, '')),
            ['The last ioBroker backup is 10 days old'],
        );
        assert.deepEqual(data.failed, [{ scope: 'logs', error: 'host does not answer' }]);
    });

    it('checks the security of the installation without returning secrets', async () => {
        const { objects, states } = ctx;
        const server = (id, native, common = {}) => ({
            _id: `system.adapter.${id}`,
            type: 'instance',
            common: { name: id.split('.')[0], enabled: true, ...common },
            native,
        });
        // web.0 is open to the network and runs as admin; the MCP runs in it and has a public address
        objects['system.adapter.web.0'] = server('web.0', {
            bind: '0.0.0.0',
            port: 8082,
            auth: false,
            secure: false,
            defaultUser: 'admin',
        });
        objects['system.adapter.mcp.0'] = server('mcp.0', {
            bind: '0.0.0.0',
            port: 8093,
            auth: false,
            secure: false,
            webInstance: 'web.0',
            publicUrl: 'https://home.example.com',
        });
        // admin.0 with login but without HTTPS; simple-api only for the host itself; rest-api is disabled
        objects['system.adapter.admin.0'].native = { bind: '192.168.1.5', port: 8081, auth: true, secure: false };
        objects['system.adapter.simple-api.0'] = server('simple-api.0', {
            bind: '127.0.0.1',
            port: 8087,
            auth: false,
            secure: false,
        });
        objects['system.adapter.rest-api.0'] = server(
            'rest-api.0',
            { bind: '0.0.0.0', port: 8093, auth: false },
            {
                enabled: false,
            },
        );
        // HTTPS with an expired certificate, and with a valid one
        objects['system.adapter.lovelace.0'] = server('lovelace.0', {
            bind: '0.0.0.0',
            port: 8091,
            auth: true,
            secure: true,
            certPublic: 'old',
            certPrivate: 'oldPrivate',
        });
        objects['system.adapter.web.1'] = server('web.1', {
            bind: '0.0.0.0',
            port: 8443,
            auth: true,
            secure: true,
            certPublic: 'current',
        });
        objects['system.certificates'] = {
            _id: 'system.certificates',
            type: 'config',
            common: { name: 'Certificates' },
            native: {
                certificates: { old: EXPIRED_CERTIFICATE, current: VALID_CERTIFICATE, oldPrivate: 'PRIVATE KEY 1234' },
            },
        };
        // the objects database listens on all interfaces, the states database only on the host
        ctx.hostConfig.objects.host = '0.0.0.0';
        // admin has the default password; anna is an administrator too, old is disabled
        ctx.passwords.admin = 'iobroker';
        const user = (name, enabled = true) => ({
            _id: `system.user.${name}`,
            type: 'user',
            common: { name, enabled, password: 'HASH-OF-THE-PASSWORD' },
            native: {},
        });
        objects['system.user.admin'] = user('admin');
        objects['system.user.anna'] = user('anna');
        objects['system.user.old'] = user('old', false);
        objects['system.group.administrator'] = {
            _id: 'system.group.administrator',
            type: 'group',
            common: { name: 'Administrator', members: ['system.user.admin', 'system.user.anna', 'system.user.old'] },
            native: {},
        };
        // an OAuth client of web.0 and an open MCP session
        objects['web.0.oauth.clients.abc'] = {
            _id: 'web.0.oauth.clients.abc',
            type: 'config',
            common: { name: 'Claude' },
            native: {
                client: {
                    client_id: 'abc',
                    client_name: 'Claude',
                    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
                },
            },
        };
        objects['mcp.0.info.sessions'] = state('mcp.0.info.sessions', 'value', { type: 'number' });
        objects['mcp.0.info.clients'] = state('mcp.0.info.clients', 'json', { type: 'string' });
        states['mcp.0.info.clients'] = {
            val: JSON.stringify([
                { user: 'anna', client: 'Claude Code', since: Date.UTC(2026, 11, 16, 9, 30), lastRequest: null },
            ]),
            ack: true,
            ts: Date.now(),
        };

        const data = await callOk(ctx.mcp, 'diagnose', { scope: ['security'] });
        assert.equal(data.failed, undefined, JSON.stringify(data.failed));
        const found = data.findings.map(finding => `${finding.severity} ${finding.id}: ${finding.message}`);
        const expected = [
            'error web.0: web.0 listens on all interfaces (port 8082) without authentication: every request runs as ' +
                'admin, an administrator, and its public address is https://home.example.com',
            'info admin.0: admin.0 listens on 192.168.1.5 (port 8081) with authentication but without HTTPS: ' +
                'passwords and tokens are sent unencrypted',
            'error system.certificates: The certificate "old" of lovelace.0 expired on 2020-02-01',
            'error system.host.testhost: The objects database of testhost (jsonl) listens on all interfaces (port ' +
                '9001) without password: everyone in the network can read and change all objects',
            'info system.group.administrator: 2 user(s) are administrators: admin, anna',
            'error system.user.admin: The user admin still has the default password of the installation',
            'info web.0: 1 OAuth client(s) are registered at web.0: Claude (claude.ai)',
            'info mcp.0.info: 1 MCP session(s) are open at mcp.0.info: anna with Claude Code since 2026-12-16T09:30Z',
        ];
        for (const line of expected) {
            assert.ok(found.includes(line), `missing: ${line}\nfound:\n${found.join('\n')}`);
        }
        assert.equal(found.length, expected.length, `unexpected findings:\n${found.join('\n')}`);
        const text = JSON.stringify(data);
        for (const secret of ['PRIVATE KEY', 'HASH-OF-THE-PASSWORD', 'BEGIN CERTIFICATE', '"iobroker"']) {
            assert.ok(!text.includes(secret), `the result contains ${secret}`);
        }
    });

    it('reports a certificate that expires soon and a Redis database without password', async () => {
        const { objects } = ctx;
        objects['system.adapter.web.0'] = {
            _id: 'system.adapter.web.0',
            type: 'instance',
            common: { name: 'web', enabled: true },
            native: { bind: '0.0.0.0', port: 443, auth: true, secure: true, certPublic: 'own', leCollection: 'home' },
        };
        objects['system.certificates'] = {
            _id: 'system.certificates',
            type: 'config',
            common: { name: 'Certificates' },
            native: {
                certificates: { own: EXPIRED_CERTIFICATE },
                collections: { home: { cert: 'not a certificate', tsExpires: Date.now() + 3.5 * 86_400_000 } },
            },
        };
        ctx.hostConfig.states = { type: 'redis', host: '10.0.0.2', port: 6379, options: { auth_pass: null } };
        // a database server of another host (multihost): not this host's own
        ctx.hostConfig.objects.host = '10.0.0.3';
        const data = await callOk(ctx.mcp, 'diagnose', { scope: ['security'] });
        assert.deepEqual(
            data.findings.map(finding => `${finding.severity} ${finding.message.replace(/\d{4}-\d{2}-\d{2}/, 'DATE')}`),
            [
                'warning The Let\'s Encrypt certificate "home" of web.0 expires on DATE, in 3 day(s)',
                'warning testhost uses the Redis states database at 10.0.0.2 (port 6379) without password',
            ],
        );
    });

    it('leaves the security check out for a user who is not an administrator, and refuses it when named', async () => {
        await ctx.mcp.close();
        const user = 'system.user.anna';
        ctx = await startMcp({
            defaultUser: user,
            permissions: { user, groups: ['system.group.user'], object: { read: true, list: true } },
        });
        ctx.passwords.admin = 'iobroker';
        const all = await callOk(ctx.mcp, 'diagnose', {});
        assert.ok(!all.checked.includes('security'), JSON.stringify(all.checked));
        const named = await callOk(ctx.mcp, 'diagnose', { scope: ['security'] });
        assert.deepEqual(named.findings, []);
        assert.match(named.failed[0].error, /^permissionError: the security check is only for administrators/);
    });
});

describe('find_orphan_states', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
        // The states of admin.0 have objects, those of scene.0 and of the deleted vis.0 not
        for (const id of ['system.adapter.admin.0.alive', 'system.adapter.admin.0.connected']) {
            ctx.objects[id] = { _id: id, type: 'state', common: { name: id, type: 'boolean' }, native: {} };
        }
        ctx.states['system.adapter.vis.0.alive'] = {
            val: false,
            ack: true,
            ts: 1_700_000_000_000,
            from: 'system.host.testhost',
        };
        // the state of an object of another type is no orphan
        ctx.states['system.adapter.scene.0'] = { val: 1, ack: true, ts: 1_700_000_000_000 };
        // neither is the upload progress, which js-controller writes without object
        ctx.states['system.adapter.hue.upload'] = { val: 0, ack: true, ts: 1_700_000_000_000 };
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('finds the states without object', async () => {
        const data = await callOk(ctx.mcp, 'find_orphan_states', { pattern: 'system.adapter.*' });
        assert.equal(data.checked, 6);
        assert.deepEqual(data.orphans, [
            { id: 'system.adapter.scene.0.alive', val: true, ack: true, ts: 1_750_000_000_000 },
            {
                id: 'system.adapter.vis.0.alive',
                val: false,
                ack: true,
                ts: 1_700_000_000_000,
                from: 'system.host.testhost',
            },
        ]);
    });

    it('checks patterns with a wildcard inside and single states', async () => {
        const alive = await callOk(ctx.mcp, 'find_orphan_states', { pattern: 'system.adapter.*.alive' });
        assert.deepEqual(
            alive.orphans.map(orphan => orphan.id),
            ['system.adapter.scene.0.alive', 'system.adapter.vis.0.alive'],
        );
        const single = await callOk(ctx.mcp, 'find_orphan_states', { pattern: 'hue.0.light.state' });
        assert.equal(single.checked, 1);
        assert.deepEqual(single.orphans, []);
    });
});

describe('delete_orphan_states', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
        ctx.objects['system.adapter.admin.0.alive'] = {
            _id: 'system.adapter.admin.0.alive',
            type: 'state',
            common: { name: 'alive', type: 'boolean' },
            native: {},
        };
        ctx.states['system.adapter.admin.0.alive'] = { val: true, ack: true, ts: 1_750_000_000_000 };
        ctx.states['system.adapter.vis.0.alive'] = { val: false, ack: true, ts: 1_700_000_000_000 };
        ctx.states['system.adapter.vis.0.connected'] = { val: false, ack: true, ts: 1_700_000_000_000 };
        ctx.states['javascript.0.scriptEnabled.__execute_1'] = { val: false, ack: true, ts: 1_700_000_000_000 };
        ctx.states['system.adapter.hue.upload'] = { val: 0, ack: true, ts: 1_700_000_000_000 };
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('deletes the states without object of patterns and IDs', async () => {
        const data = await callOk(ctx.mcp, 'delete_orphan_states', {
            ids: ['system.adapter.vis.0.*', 'javascript.0.scriptEnabled.__execute_1', 'system.adapter.vis.0.alive'],
        });
        assert.deepEqual(data.deleted, [
            'javascript.0.scriptEnabled.__execute_1',
            'system.adapter.vis.0.alive',
            'system.adapter.vis.0.connected',
        ]);
        assert.deepEqual(data.skipped, []);
        assert.equal(data.failed, undefined);
        for (const id of data.deleted) {
            assert.equal(ctx.states[id], undefined, `${id} was not deleted`);
        }
    });

    it('never deletes a state with object or the upload progress', async () => {
        const data = await callOk(ctx.mcp, 'delete_orphan_states', {
            ids: ['system.adapter.admin.0.alive', 'system.adapter.hue.upload', 'system.adapter.nope.0.alive'],
        });
        assert.deepEqual(data.deleted, []);
        assert.deepEqual(
            data.skipped.map(entry => entry.id),
            ['system.adapter.admin.0.alive', 'system.adapter.hue.upload', 'system.adapter.nope.0.alive'],
        );
        assert.match(data.skipped[0].reason, /has an object/);
        assert.match(data.skipped[2].reason, /no such state/);
        assert.ok(ctx.states['system.adapter.admin.0.alive']);
        assert.ok(ctx.states['system.adapter.hue.upload']);

        // a pattern only selects the states without object
        const all = await callOk(ctx.mcp, 'delete_orphan_states', { ids: ['system.adapter.*'] });
        assert.ok(all.deleted.includes('system.adapter.vis.0.alive'));
        assert.ok(!all.deleted.includes('system.adapter.admin.0.alive'));
        assert.ok(!all.deleted.includes('system.adapter.hue.upload'));
        assert.ok(ctx.states['system.adapter.admin.0.alive']);
        assert.ok(ctx.states['system.adapter.hue.upload']);
    });

    it('skips a state whose object was created meanwhile', async () => {
        const getObject = ctx.adapter.getForeignObjectAsync;
        let reads = 0;
        // the object appears after the selection, e.g. while the user confirms
        ctx.adapter.getForeignObjectAsync = (id, options) => {
            if (id === 'system.adapter.vis.0.alive' && ++reads > 1) {
                return Promise.resolve({ _id: id, type: 'state', common: {}, native: {} });
            }
            return getObject(id, options);
        };
        const data = await callOk(ctx.mcp, 'delete_orphan_states', { ids: ['system.adapter.vis.0.alive'] });
        assert.deepEqual(data.deleted, []);
        assert.deepEqual(data.skipped, [
            { id: 'system.adapter.vis.0.alive', reason: 'The state got an object meanwhile' },
        ]);
        assert.ok(ctx.states['system.adapter.vis.0.alive']);
    });
});

describe('log of the tool calls', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
        ctx.objects['system.adapter.hue.0'] = {
            _id: 'system.adapter.hue.0',
            type: 'instance',
            common: { name: 'hue', enabled: true },
            native: {},
        };
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    const mcpLines = level => ctx.logged.filter(entry => entry.level === level && entry.message.startsWith('MCP '));

    it('logs a failed call with the tool and its arguments, without the message payload', async () => {
        await call(ctx.mcp, 'send_to', { instance: 'hue.0', command: 'x', message: { password: 'secret' } });
        const [line] = mcpLines('warn');
        assert.match(
            line.message,
            /^MCP tool error in send_to\(instance="hue\.0", command="x", message=<\d+ chars>\) by system\.user\.admin: .*allowlist/,
        );
        assert.doesNotMatch(line.message, /secret/);
    });

    it('logs who changed what at info level', async () => {
        await callOk(ctx.mcp, 'set_state', { id: 'hue.0.light.state', value: true });
        assert.deepEqual(
            mcpLines('info').map(entry => entry.message),
            ['MCP system.user.admin: set_state(id="hue.0.light.state", value=true)'],
        );
    });

    it('does not log reading calls', async () => {
        await callOk(ctx.mcp, 'get_states', { ids: ['hue.0.light.state'] });
        assert.deepEqual(mcpLines('info'), []);
        assert.deepEqual(mcpLines('warn'), []);
    });
});

describe('create_alias', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('creates an alias with the metadata of the target', async () => {
        const data = await callOk(ctx.mcp, 'create_alias', {
            id: 'livingroom.brightness',
            target: 'hue.0.light.brightness',
        });
        assert.equal(data.id, 'alias.0.livingroom.brightness');
        const common = ctx.objects['alias.0.livingroom.brightness'].common;
        assert.equal(common.alias.id, 'hue.0.light.brightness');
        assert.equal(common.type, 'number');
        assert.equal(common.role, 'level.dimmer');
        assert.equal(common.unit, ctx.objects['hue.0.light.brightness'].common.unit);
    });

    it('supports separate read and write states and refuses duplicates', async () => {
        await callOk(ctx.mcp, 'create_alias', {
            id: 'alias.0.lamp',
            target: 'hue.0.light.state',
            write_target: 'hue.0.light.brightness',
            name: 'Lamp',
        });
        assert.deepEqual(ctx.objects['alias.0.lamp'].common.alias.id, {
            read: 'hue.0.light.state',
            write: 'hue.0.light.brightness',
        });
        const result = await call(ctx.mcp, 'create_alias', { id: 'lamp', target: 'hue.0.light.state' });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /already exists/);
    });
});

describe('prompts and confirmations', () => {
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    const { ElicitRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
    const { McpServer } = require('../build/index.js');
    const { createMockAdapter } = require('./mockAdapter');

    /** Connect an SDK client that supports elicitation and answers it with `answer`. */
    async function connect(answer, options = {}) {
        const mock = createMockAdapter();
        const mcp = McpServer.createEmbedded({ adapter: mock.adapter, allowObjectChange: true, ...options });
        const server = mcp.createInProcessServer();
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: { elicitation: {} } });
        const asked = [];
        client.setRequestHandler(ElicitRequestSchema, request => {
            asked.push(request.params.message);
            return answer;
        });
        await client.connect(clientTransport);
        const close = async () => {
            await client.close();
            await server.close();
            mcp.unload();
        };
        return { mock, client, asked, close };
    }

    it('asks before deleting and stops when the user declines', async () => {
        const ctx = await connect({ action: 'decline' });
        try {
            const result = await ctx.client.callTool({ name: 'delete_object', arguments: { id: 'hue.0.light' } });
            assert.equal(result.isError, true);
            assert.match(result.content[0].text, /Cancelled by the user/);
            assert.ok(ctx.mock.objects['hue.0.light'], 'deleted although declined');
            assert.match(ctx.asked[0], /hue\.0\.light/);
        } finally {
            await ctx.close();
        }
    });

    it('explains a dismissed confirmation instead of blaming the user', async () => {
        const ctx = await connect({ action: 'cancel' });
        try {
            const result = await ctx.client.callTool({ name: 'delete_object', arguments: { id: 'hue.0.light' } });
            assert.equal(result.isError, true);
            assert.match(result.content[0].text, /dismissed without an answer/);
            assert.match(result.content[0].text, /Ask for confirmation before dangerous actions/);
            assert.ok(ctx.mock.objects['hue.0.light']);
        } finally {
            await ctx.close();
        }
    });

    it('deletes after the user confirmed', async () => {
        const ctx = await connect({ action: 'accept', content: { confirm: true } });
        try {
            const result = await ctx.client.callTool({ name: 'delete_object', arguments: { id: 'hue.0.light' } });
            assert.equal(result.isError, undefined);
            assert.equal(ctx.mock.objects['hue.0.light'], undefined);
        } finally {
            await ctx.close();
        }
    });

    it('asks before deleting states without object and names them', async () => {
        const ctx = await connect({ action: 'decline' });
        ctx.mock.states['system.adapter.vis.0.alive'] = { val: false, ack: true, ts: 1_700_000_000_000 };
        try {
            const result = await ctx.client.callTool({
                name: 'delete_orphan_states',
                arguments: { ids: ['system.adapter.vis.0.*'] },
            });
            assert.equal(result.isError, true);
            assert.match(ctx.asked[0], /^Delete 1 state\(s\) without object: system\.adapter\.vis\.0\.alive\?$/);
            assert.ok(ctx.mock.states['system.adapter.vis.0.alive'], 'deleted although declined');
        } finally {
            await ctx.close();
        }
    });

    it('does not ask when confirmDangerous is off', async () => {
        const ctx = await connect({ action: 'decline' }, { confirmDangerous: false });
        try {
            await ctx.client.callTool({ name: 'delete_object', arguments: { id: 'hue.0.light' } });
            assert.equal(ctx.asked.length, 0);
            assert.equal(ctx.mock.objects['hue.0.light'], undefined);
        } finally {
            await ctx.close();
        }
    });

    it('offers the prompts', async () => {
        const ctx = await connect({ action: 'decline' });
        try {
            const { prompts } = await ctx.client.listPrompts();
            assert.deepEqual(prompts.map(prompt => prompt.name).sort(), [
                'create_automation',
                'diagnose_adapter',
                'room_overview',
            ]);
            const prompt = await ctx.client.getPrompt({ name: 'diagnose_adapter', arguments: { instance: 'hue.0' } });
            assert.match(prompt.messages[0].content.text, /"hue\.0"/);
        } finally {
            await ctx.close();
        }
    });

    it('offers the installation notes of the administrator as prompt and resource', async () => {
        const notes = 'The garden lights are in room "Terrace". Never switch the freezer.';
        const ctx = await connect({ action: 'decline' }, { installationNotes: `  ${notes}\n` });
        try {
            const { prompts } = await ctx.client.listPrompts();
            assert.ok(prompts.some(prompt => prompt.name === 'installation_notes'));
            const prompt = await ctx.client.getPrompt({ name: 'installation_notes' });
            assert.equal(prompt.messages[0].role, 'user');
            assert.ok(prompt.messages[0].content.text.endsWith(`\n\n${notes}`));

            const { resources } = await ctx.client.listResources();
            assert.deepEqual(
                resources.map(resource => resource.uri),
                ['iobnotes://installation'],
            );
            const resource = await ctx.client.readResource({ uri: 'iobnotes://installation' });
            assert.equal(resource.contents[0].text, notes);
        } finally {
            await ctx.close();
        }
    });

    it('offers no installation notes when there are none, and cuts long ones', async () => {
        const empty = await connect({ action: 'decline' }, { installationNotes: '   ' });
        try {
            const { prompts } = await empty.client.listPrompts();
            assert.ok(!prompts.some(prompt => prompt.name === 'installation_notes'));
            assert.deepEqual((await empty.client.listResources()).resources, []);
        } finally {
            await empty.close();
        }

        const long = await connect({ action: 'decline' }, { installationNotes: 'x'.repeat(2500) });
        try {
            const resource = await long.client.readResource({ uri: 'iobnotes://installation' });
            assert.equal(resource.contents[0].text.length, 2000);
            assert.ok(long.mock.logged.some(line => line.level === 'warn' && /2500 characters/.test(line.message)));
        } finally {
            await long.close();
        }
    });
});

describe('large results', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    /** Add `count` states with a long name, about 1 KB per search result. */
    function addBigObjects(count) {
        for (let i = 0; i < count; i++) {
            const id = `big.0.state${String(i).padStart(4, '0')}`;
            ctx.objects[id] = {
                _id: id,
                type: 'state',
                common: { name: `Big state ${i} ${'x'.repeat(1000)}`, type: 'number', role: 'value', read: true },
                native: {},
            };
        }
    }

    it('search_objects tells when the limit cut the results', async () => {
        const data = await callOk(ctx.mcp, 'search_objects', { query: '', limit: 2 });
        assert.equal(data.results.length, 2);
        assert.equal(data.truncated, true);
        assert.equal(data.nextOffset, 2);
        assert.ok(data.total > 2);
        assert.equal(data.download_url, undefined);

        const next = await callOk(ctx.mcp, 'search_objects', { query: '', limit: 2, offset: 2 });
        assert.notEqual(next.results[0].id, data.results[0].id);
    });

    it('search_objects pages a result that is too large for one answer', async () => {
        addBigObjects(1500);
        const first = await callOk(ctx.mcp, 'search_objects', { query: 'big.0.', limit: 9999 });
        assert.equal(first.truncated, true);
        assert.equal(first.total, 1500);
        assert.ok(first.results.length > 100 && first.results.length < 1500, `${first.results.length} results`);
        assert.equal(first.nextOffset, first.results.length);
        // In-process there is no HTTP server for links
        assert.equal(first.download_url, undefined);
        assert.match(first.hint, /offset=nextOffset/);

        const ids = first.results.map(result => result.id);
        let offset = first.nextOffset;
        while (offset !== undefined) {
            const page = await callOk(ctx.mcp, 'search_objects', { query: 'big.0.', limit: 9999, offset });
            ids.push(...page.results.map(result => result.id));
            offset = page.nextOffset;
        }
        assert.equal(new Set(ids).size, 1500);
    });

    it('never returns a result above the size limit of the clients', async () => {
        ctx.objects['big.0.huge'] = {
            _id: 'big.0.huge',
            type: 'state',
            common: {},
            native: { blob: 'x'.repeat(2_000_000) },
        };
        const result = await call(ctx.mcp, 'get_object', { id: 'big.0.huge' });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /larger than 900 KB/);
    });

    it('read_file with download needs links', async () => {
        const result = await call(ctx.mcp, 'read_file', { path: '0_userdata.0/folder/test.json', download: true });
        assert.equal(result.isError, true);
        assert.match(result.json.error, /not available in this mode/);
    });

    it('write_file needs either content or upload_id', async () => {
        const none = await call(ctx.mcp, 'write_file', { path: '0_userdata.0/folder/x.txt' });
        assert.equal(none.isError, true);
        assert.match(none.json.error, /either "content" or "upload_id"/);
        const unknown = await call(ctx.mcp, 'write_file', { path: '0_userdata.0/folder/x.txt', upload_id: 'abc' });
        assert.equal(unknown.isError, true);
        assert.match(unknown.json.error, /Unknown or expired upload/);
    });

    it('offers no prepare_upload in-process', async () => {
        const tools = await ctx.mcp.listTools();
        assert.ok(tools.length > 0);
        assert.ok(!tools.some(tool => tool.name === 'prepare_upload'));
    });
});

describe('failed logins', () => {
    const { EventEmitter } = require('node:events');
    const { McpServer } = require('../build/index.js');
    const { createMockAdapter } = require('./mockAdapter');

    /** Run a request through the logging middleware and answer it with `status`. */
    function login(mock, req, status) {
        const mcp = McpServer.createEmbedded({ adapter: mock.adapter });
        const res = new EventEmitter();
        res.statusCode = status;
        let passed = false;
        mcp.logFailedLogin({ method: 'POST', ip: '192.168.1.7', ...req }, res, () => (passed = true));
        res.emit('finish');
        mcp.unload();
        assert.ok(passed, 'the request must be passed on');
        return mock.logged.filter(entry => entry.message.includes('Rejected'));
    }

    it('names the address and the client of a wrong Basic auth password', () => {
        const mock = createMockAdapter();
        const logged = login(
            mock,
            {
                path: '/mcp',
                headers: {
                    authorization: `Basic ${Buffer.from('mcp:wrong').toString('base64')}`,
                    'user-agent': 'Claude-User',
                },
            },
            401,
        );
        assert.equal(logged.length, 1);
        assert.equal(logged[0].level, 'warn');
        assert.match(logged[0].message, /"mcp" from 192\.168\.1\.7 \(User-Agent: "Claude-User"\)/);
        assert.doesNotMatch(logged[0].message, /wrong/, 'the password must not be logged');
    });

    it('names the client of a failed password grant', () => {
        const mock = createMockAdapter();
        const logged = login(
            mock,
            { path: '/oauth/token', headers: {}, body: { grant_type: 'password', username: 'mcp', password: 'x' } },
            400,
        );
        assert.equal(logged[0].level, 'warn');
        assert.match(logged[0].message, /"mcp" from 192\.168\.1\.7/);
    });

    it('logs a rejected token only in debug', () => {
        const mock = createMockAdapter();
        const logged = login(mock, { path: '/mcp', headers: { authorization: 'Bearer expired' } }, 401);
        assert.equal(logged[0].level, 'debug');
    });

    it('does not log successful requests', () => {
        const mock = createMockAdapter();
        const logged = login(mock, { path: '/mcp', headers: { authorization: 'Bearer valid' } }, 200);
        assert.equal(logged.length, 0);
    });
});

describe('find_usages and replace_id', () => {
    let ctx;

    /** The last line of a Blockly script, as the editor writes it */
    const blocks = xml => `//${Buffer.from(encodeURIComponent(xml)).toString('base64')}`;
    const decodeBlocks = source =>
        decodeURIComponent(Buffer.from(source.split('\n').pop().substring(2), 'base64').toString('latin1'));
    const script = (id, engineType, source) => ({
        _id: id,
        type: 'script',
        common: { name: id, enabled: true, engine: 'system.adapter.javascript.0', engineType, source },
        native: {},
    });
    const VIEWS = {
        Main: {
            settings: { style: {} },
            widgets: {
                w00001: { tpl: 'tplValue', data: { oid: 'hue.0.light.state' }, style: {} },
                w00002: { tpl: 'tplHtml', data: { html: 'Brightness: {hue.0.light.brightness} %' }, style: {} },
            },
        },
    };

    async function setup(options) {
        ctx = await startMcp(options);
        const { objects, files } = ctx;
        objects['script.js.lights'] = script(
            'script.js.lights',
            'Javascript/js',
            [
                "const id = 'hue.0.light.state';",
                "on({ id: 'hue.0.lights' }, () => {});",
                "setState('hue.0.light.state', true);",
                '// hue.0.light.state_old is gone',
            ].join('\n'),
        );
        objects['script.js.blocks'] = script(
            'script.js.blocks',
            'Blockly',
            `setState('hue.0.light.state', true);\n${blocks(
                '<xml xmlns="https://developers.google.com/blockly/xml"><block type="control">' +
                    '<field name="OID">hue.0.light.state</field></block></xml>',
            )}`,
        );
        objects['script.js.rules'] = script(
            'script.js.rules',
            'Rules',
            'setState("hue.0.light.state", false);\n//{"rules":[{"oid":"hue.0.light.state"}]}',
        );
        objects['alias.0.lamp'] = {
            _id: 'alias.0.lamp',
            type: 'state',
            common: {
                name: 'Lamp',
                type: 'boolean',
                role: 'switch',
                read: true,
                write: true,
                alias: { id: { read: 'hue.0.light.state', write: 'hue.0.light.state' } },
            },
            native: {},
        };
        objects['scene.0.evening'] = {
            _id: 'scene.0.evening',
            type: 'state',
            common: { name: 'Evening', type: 'boolean', role: 'scene.state', engine: 'system.adapter.scene.0' },
            native: {
                onTrue: { trigger: { id: 'hue.0.light.brightness' } },
                members: [{ id: 'hue.0.light.state', setIfTrue: true }],
            },
        };
        objects['enum.functions.light'].common.members = ['hue.0.light', 'hue.0.light.state'];
        objects['system.adapter.telegram.0'] = {
            _id: 'system.adapter.telegram.0',
            type: 'instance',
            common: { name: 'telegram', enabled: true },
            native: { stateId: 'hue.0.light.state' },
        };
        objects['system.adapter.vis-2.0'] = {
            _id: 'system.adapter.vis-2.0',
            type: 'instance',
            common: { name: 'vis-2', enabled: true },
            native: {},
        };
        files['vis-2.0'] = {
            'main/vis-views.json': JSON.stringify(VIEWS, null, 2),
            'main/img/lamp.png': 'png',
        };
    }

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('find_usages finds an ID in scripts, aliases, scenes, rooms and functions, vis and settings', async () => {
        await setup();
        const data = await callOk(ctx.mcp, 'find_usages', { id: 'hue.0.light.state' });
        assert.deepEqual(data.checked, ['scripts', 'aliases', 'scenes', 'enums', 'vis', 'objects']);
        assert.deepEqual(data.summary, { scripts: 6, aliases: 2, scenes: 1, enums: 1, vis: 1, objects: 1 });
        assert.equal(data.count, 12);
        const places = data.usages.map(usage => `${usage.id} ${usage.place}`);
        assert.deepEqual(places.filter(place => place.startsWith('script.js.')).sort(), [
            'script.js.blocks blocks',
            'script.js.blocks line 1',
            'script.js.lights line 1',
            'script.js.lights line 3',
            'script.js.rules line 1',
            'script.js.rules rules',
        ]);
        const line = data.usages.find(usage => usage.id === 'script.js.lights' && usage.place === 'line 3');
        assert.equal(line.text, "setState('hue.0.light.state', true);");
        assert.deepEqual(line.found, ['hue.0.light.state']);
        assert.ok(places.includes('alias.0.lamp common.alias.id.read'));
        assert.ok(places.includes('alias.0.lamp common.alias.id.write'));
        assert.ok(places.includes('scene.0.evening native.members[0].id'));
        assert.ok(places.includes('enum.functions.light common.members'));
        assert.ok(places.includes('vis-2.0/main/vis-views.json view "Main", widget w00001, data.oid'));
        assert.ok(places.includes('system.adapter.telegram.0 native.stateId'));
    });

    it('find_usages finds the IDs below one with children, and with wildcards', async () => {
        await setup();
        const children = await callOk(ctx.mcp, 'find_usages', {
            id: 'hue.0.light',
            children: true,
            scope: ['scenes', 'enums', 'vis'],
        });
        assert.deepEqual(children.checked, ['scenes', 'enums', 'vis']);
        assert.deepEqual(children.summary, { scenes: 2, enums: 2, vis: 2 });
        const binding = children.usages.find(usage => usage.place.includes('w00002'));
        assert.deepEqual(binding.found, ['hue.0.light.brightness']);
        const functions = children.usages.find(usage => usage.id === 'enum.functions.light');
        assert.deepEqual(functions.found, ['hue.0.light', 'hue.0.light.state']);

        const exact = await callOk(ctx.mcp, 'find_usages', { id: 'hue.0.light', scope: ['enums', 'scripts'] });
        assert.deepEqual(exact.summary, { enums: 2 }, '"hue.0.lights" and "hue.0.light.state" are other IDs');

        const wildcard = await callOk(ctx.mcp, 'find_usages', { id: 'hue.0.*.state', scope: ['scripts'] });
        assert.equal(wildcard.summary.scripts, 6);
    });

    it('replace_id with dryRun lists the changes and changes nothing', async () => {
        await setup();
        const before = JSON.stringify(ctx.objects);
        const data = await callOk(ctx.mcp, 'replace_id', {
            id: 'hue.0.light.state',
            newId: 'zigbee.0.lamp.state',
            dryRun: true,
        });
        assert.equal(data.dryRun, true);
        assert.equal(data.newIdExists, false);
        assert.deepEqual(data.changes.map(change => `${change.scope} ${change.id}`).sort(), [
            'aliases alias.0.lamp',
            'enums enum.functions.light',
            'scenes scene.0.evening',
            'scripts script.js.blocks',
            'scripts script.js.lights',
            'scripts script.js.rules',
            'vis vis-2.0/main/vis-views.json',
        ]);
        assert.equal(data.notReplaced.length, 1);
        assert.equal(data.notReplaced[0].id, 'system.adapter.telegram.0');
        assert.equal(JSON.stringify(ctx.objects), before);
    });

    it('replace_id replaces the ID everywhere it can, in the blocks of Blockly too', async () => {
        await setup();
        const data = await callOk(ctx.mcp, 'replace_id', { id: 'hue.0.light.state', newId: 'zigbee.0.lamp.state' });
        assert.deepEqual(Object.fromEntries(data.replaced.map(one => [one.id, one.count])), {
            'script.js.lights': 2,
            'script.js.blocks': 2,
            'script.js.rules': 2,
            'alias.0.lamp': 2,
            'scene.0.evening': 1,
            'enum.functions.light': 1,
            'vis-2.0/main/vis-views.json': 1,
        });
        assert.match(data.hint, /no object "zigbee.0.lamp.state"/);
        assert.equal(data.notReplaced[0].id, 'system.adapter.telegram.0');

        const { objects, files } = ctx;
        assert.equal(
            objects['script.js.lights'].common.source,
            [
                "const id = 'zigbee.0.lamp.state';",
                "on({ id: 'hue.0.lights' }, () => {});",
                "setState('zigbee.0.lamp.state', true);",
                '// hue.0.light.state_old is gone',
            ].join('\n'),
        );
        const blockly = objects['script.js.blocks'].common.source;
        assert.ok(blockly.startsWith("setState('zigbee.0.lamp.state', true);\n//"));
        assert.match(decodeBlocks(blockly), /<field name="OID">zigbee\.0\.lamp\.state<\/field>/);
        assert.equal(
            objects['script.js.rules'].common.source,
            'setState("zigbee.0.lamp.state", false);\n//{"rules":[{"oid":"zigbee.0.lamp.state"}]}',
        );
        assert.deepEqual(objects['alias.0.lamp'].common.alias.id, {
            read: 'zigbee.0.lamp.state',
            write: 'zigbee.0.lamp.state',
        });
        assert.equal(objects['scene.0.evening'].native.members[0].id, 'zigbee.0.lamp.state');
        assert.equal(objects['scene.0.evening'].native.onTrue.trigger.id, 'hue.0.light.brightness');
        assert.deepEqual(objects['enum.functions.light'].common.members, ['hue.0.light', 'zigbee.0.lamp.state']);
        assert.equal(objects['alias.0.lamp'].from, 'system.adapter.mcp.0.mcp');
        const views = JSON.parse(files['vis-2.0']['main/vis-views.json']);
        assert.equal(views.Main.widgets.w00001.data.oid, 'zigbee.0.lamp.state');
        assert.equal(views.Main.widgets.w00002.data.html, VIEWS.Main.widgets.w00002.data.html);
        assert.equal(objects['system.adapter.telegram.0'].native.stateId, 'hue.0.light.state');

        const left = await callOk(ctx.mcp, 'find_usages', { id: 'hue.0.light.state' });
        assert.deepEqual(left.summary, { objects: 1 });
    });

    it('replace_id with children keeps the rest of the IDs below, and a room gets a member only once', async () => {
        await setup();
        const data = await callOk(ctx.mcp, 'replace_id', {
            id: 'hue.0.light',
            newId: 'hue.1.lamp',
            children: true,
            scope: ['vis', 'enums'],
        });
        assert.equal(data.replaced.length, 3);
        const views = JSON.parse(ctx.files['vis-2.0']['main/vis-views.json']);
        assert.equal(views.Main.widgets.w00001.data.oid, 'hue.1.lamp.state');
        assert.equal(views.Main.widgets.w00002.data.html, 'Brightness: {hue.1.lamp.brightness} %');
        assert.deepEqual(ctx.objects['enum.functions.light'].common.members, ['hue.1.lamp', 'hue.1.lamp.state']);
        assert.equal(ctx.objects['script.js.lights'].common.source.includes('hue.0.light.state'), true);

        await callOk(ctx.mcp, 'replace_id', { id: 'hue.1.lamp.state', newId: 'hue.1.lamp', scope: ['enums'] });
        assert.deepEqual(ctx.objects['enum.functions.light'].common.members, ['hue.1.lamp']);
    });

    it('replace_id leaves scripts without "Allow changing scripts" and refuses invalid IDs', async () => {
        await setup({ allowScriptChange: false });
        const data = await callOk(ctx.mcp, 'replace_id', { id: 'hue.0.light.state', newId: 'zigbee.0.lamp.state' });
        assert.equal(
            data.replaced.some(one => one.scope === 'scripts'),
            false,
        );
        const scripts = data.notReplaced.filter(one => one.scope === 'scripts');
        assert.equal(scripts.length, 6);
        assert.match(scripts[0].reason, /Allow changing scripts/);
        assert.equal(ctx.objects['script.js.lights'].common.source.includes('zigbee'), false);

        for (const [id, newId, error] of [
            ['hue.0.*', 'hue.1.x', /not a valid ID/],
            ['hue.0.light', 'hue.1.light*', /not a valid ID/],
            ['hue.0.light', 'hue.0.light', /the same/],
        ]) {
            const result = await call(ctx.mcp, 'replace_id', { id, newId });
            assert.equal(result.isError, true);
            assert.match(result.json.error, error);
        }
    });

    it('delete_object tells where the deleted object was still used', async () => {
        await setup();
        const data = await callOk(ctx.mcp, 'delete_object', { id: 'hue.0.light.state' });
        assert.equal(data.deleted, true);
        assert.equal(data.stillUsed, 12);
        assert.equal(data.usages.length, 10);
        assert.match(data.hint, /find_usages lists all 12/);

        const brightness = await callOk(ctx.mcp, 'delete_object', { id: 'hue.0.light.brightness' });
        assert.deepEqual(brightness.usages.map(usage => usage.scope).sort(), ['scenes', 'vis']);
        assert.equal(brightness.hint, 'These places now refer to a missing object');

        ctx.objects['0_userdata.0.unused'] = { _id: '0_userdata.0.unused', type: 'state', common: {}, native: {} };
        const unused = await callOk(ctx.mcp, 'delete_object', { id: '0_userdata.0.unused' });
        assert.deepEqual(unused, { id: '0_userdata.0.unused', deleted: true });
    });
});
describe('explain_state', () => {
    let ctx;
    const now = Date.now();
    /** The moment to explain: ten minutes ago */
    const time = now - 10 * 60_000;

    beforeEach(async () => {
        ctx = await startMcp();
        const { objects, states } = ctx;
        objects['system.adapter.hue.0'] = {
            _id: 'system.adapter.hue.0',
            type: 'instance',
            common: { name: 'hue', enabled: true, mode: 'daemon' },
            native: {},
        };
        states['system.adapter.hue.0.alive'] = { val: true, ack: true, ts: now };
        states['hue.0.info.connection'] = { val: true, ack: true, ts: now };
        objects['script.js.common.night'] = {
            _id: 'script.js.common.night',
            type: 'script',
            common: {
                name: 'Night light',
                enabled: true,
                engine: 'system.adapter.javascript.0',
                engineType: 'Javascript/js',
                source: "schedule('0 3 * * *', () => {\n    setState('hue.0.light.state', true);\n});",
            },
            native: {},
        };
        objects['script.js.common.dimmer'] = {
            _id: 'script.js.common.dimmer',
            type: 'script',
            common: {
                name: 'Dimmer',
                enabled: false,
                engine: 'system.adapter.javascript.0',
                engineType: 'Javascript/js',
                source: "setState('hue.0.light.brightness', 80);",
            },
            native: {},
        };
        // an alias of the light, switched by a scene
        objects['alias.0.kitchen.light'] = {
            _id: 'alias.0.kitchen.light',
            type: 'state',
            common: {
                name: 'Kitchen light',
                type: 'boolean',
                role: 'switch',
                read: true,
                write: true,
                alias: { id: 'hue.0.light.state' },
            },
            native: {},
        };
        objects['scene.0.evening'] = {
            _id: 'scene.0.evening',
            type: 'state',
            common: {
                name: 'Evening',
                type: 'boolean',
                role: 'scene.state',
                engine: 'system.adapter.scene.0',
                enabled: true,
            },
            native: { members: [{ id: 'alias.0.kitchen.light', setIfTrue: true }] },
        };
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('explains a change: who wrote it, the history, the device, the scripts and scenes, and the log', async () => {
        const { objects, states } = ctx;
        objects['hue.0.light.state'].common.custom = { 'history.0': { enabled: true } };
        // switched on by the script, confirmed by hue.0
        states['hue.0.light.state'] = { val: true, ack: true, ts: time + 1000, lc: time, from: 'system.adapter.hue.0' };
        let options;
        ctx.adapter.getHistoryAsync = (id, opts) => {
            options = opts;
            // history keeps ack as 1 or 0; a command from vis that the lamp answered with another value
            return Promise.resolve({
                result: [
                    { val: true, ts: time - 20 * 60_000, ack: 0, from: 'system.adapter.web.0' },
                    { val: false, ts: time - 20 * 60_000 + 2000, ack: 1, from: 'system.adapter.hue.0' },
                    { val: true, ts: time, ack: 0, from: 'system.adapter.javascript.0' },
                    // outside the window
                    { val: false, ts: time - 2 * 3_600_000, ack: 1, from: 'system.adapter.hue.0' },
                ],
            });
        };
        ctx.hostLogs.splice(
            ctx.hostLogs.length - 2,
            0,
            `${logTime(time - 2 * 3_600_000)}  - error: hue.0 (1235) Too old`,
            `${logTime(time + 500)}  - info: javascript.0 (1240) script.js.common.night: switched on`,
            `${logTime(time + 700)}  - warn: hue.0 (1235) Bridge answered slowly`,
            `${logTime(time + 800)}  - info: hue.0 (1235) Polling`,
            `${logTime(time + 900)}  - error: zigbee.0 (1236) Something else`,
        );

        const data = await callOk(ctx.mcp, 'explain_state', {
            id: 'hue.0.light.state',
            time: new Date(time).toISOString(),
        });

        assert.equal(options.instance, 'history.0');
        assert.equal(options.ack, true);
        assert.equal(options.from, true);
        assert.equal(options.start, time - 30 * 60_000);
        assert.equal(options.end, time + 30 * 60_000);
        assert.equal(data.time, McpServer.localTime(time));
        assert.equal(data.state.by, 'hue.0');
        assert.equal(data.history, 'history.0');
        assert.deepEqual(
            data.changes.map(change => [change.value, change.ack, change.by]),
            [
                [true, false, 'web.0, e.g. a vis view'],
                [false, true, 'hue.0'],
                [true, false, 'a script in javascript.0'],
            ],
        );
        assert.deepEqual(
            data.unconfirmed.map(entry => [entry.value, entry.reported, entry.by]),
            [[true, false, 'web.0, e.g. a vis view']],
        );
        assert.deepEqual(data.device, { instance: 'hue.0', enabled: true, alive: true, connected: true });
        assert.deepEqual(data.aliases, ['alias.0.kitchen.light']);
        assert.deepEqual(
            data.usedBy.map(usage => [usage.scope, usage.id, usage.place, usage.via]),
            [
                ['scenes', 'scene.0.evening', 'native.members[0].id', 'alias.0.kitchen.light'],
                ['scripts', 'script.js.common.night', 'line 2', undefined],
            ],
        );
        assert.equal(data.usedBy[1].name, 'Night light');
        assert.equal(data.usedBy[1].instance, 'javascript.0');
        assert.deepEqual(
            data.logs.map(log => log.message),
            ['javascript.0 (1240) script.js.common.night: switched on', 'hue.0 (1235) Bridge answered slowly'],
        );
        const findings = data.findings.join('\n');
        assert.match(findings, /^The value is true \(ack=true\) since .*, last written at .* by hue\.0$/m);
        assert.match(
            findings,
            /^3 value\(s\) in the history of history\.0; the one closest to .*: true \(ack=false\) at .* by a script in javascript\.0$/m,
        );
        assert.match(
            findings,
            /^The command true at .* by web\.0, e\.g\. a vis view was answered by hue\.0 with false instead$/m,
        );
        assert.match(findings, /^1 script\(s\) and 1 scene\(s\) use the ID or its aliases alias\.0\.kitchen\.light$/m);
        assert.doesNotMatch(findings, /log that was read reaches back/);
    });

    it('explains a state that did not change: no history, the instance does not run, the command is not confirmed', async () => {
        const { states } = ctx;
        states['system.adapter.hue.0.alive'] = { val: false, ack: true, ts: now };
        const ts = now - 5 * 60_000;
        states['hue.0.light.brightness'] = {
            val: 80,
            ack: false,
            ts,
            lc: ts,
            from: 'system.adapter.javascript.0',
            user: 'system.user.admin',
            c: 'script.js.common.dimmer',
        };
        ctx.adapter.getHistoryAsync = () => Promise.reject(new Error('must not be asked without a history adapter'));

        // without time: the last change
        const data = await callOk(ctx.mcp, 'explain_state', { id: 'hue.0.light.brightness', minutes: 10 });

        assert.equal(data.time, McpServer.localTime(ts));
        assert.equal(data.window.from, McpServer.localTime(ts - 10 * 60_000));
        assert.equal(data.history, null);
        assert.deepEqual(data.changes, []);
        assert.equal(data.state.by, 'script "Dimmer" (script.js.common.dimmer) in javascript.0');
        assert.equal(data.state.c, 'script.js.common.dimmer');
        assert.deepEqual(data.device, { instance: 'hue.0', enabled: true, alive: false, connected: true });
        assert.deepEqual(data.unconfirmed, [
            {
                ts,
                time: McpServer.localTime(ts),
                value: 80,
                by: 'script "Dimmer" (script.js.common.dimmer) in javascript.0',
                current: true,
            },
        ]);
        const findings = data.findings.join('\n');
        assert.match(findings, /^No history adapter \(history, sql, influxdb\) logs this state/m);
        assert.match(findings, /^The instance hue\.0 does not run: commands to the device are not sent$/m);
        assert.match(
            findings,
            /^The command 80 at .* by script "Dimmer" \(script\.js\.common\.dimmer\) in javascript\.0 is still not confirmed \(ack=true\) by hue\.0$/m,
        );
        assert.match(findings, /^1 script\(s\) and 0 scene\(s\) use the ID; disabled: script\.js\.common\.dimmer$/m);
    });

    it('reads the log of an older time from the rotated files and tells where the log files begin (#54)', async () => {
        const { states, objects } = ctx;
        const old = now - 3 * 86_400_000;
        states['hue.0.light.brightness'] = { val: 80, ack: true, ts: old, lc: old, from: 'system.adapter.hue.0' };
        ctx.adapter.getHistoryAsync = () => Promise.reject(new Error('no history adapter'));
        objects['system.host.testhost'].common.installedVersion = '8.0.0';
        // the current file holds only the last hour
        ctx.hostLogs.splice(0, ctx.hostLogs.length - 2, `${logTime(now - 3_600_000)}  - info: hue.0 (1235) Polling`);
        ctx.logSearch.answer = () => ({
            lines: [`${logTime(old + 1000)}  - warn: hue.0 (1235) hue.0.light.brightness not reachable`],
            truncated: false,
            files: 4,
            until: Date.now(),
        });
        const day = ts => {
            const date = new Date(ts);
            const pad = value => String(value).padStart(2, '0');
            return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
        };

        // the log files reach back further than the window
        ctx.logSearch.files = [`log/testhost/file1/iobroker.${day(now - 10 * 86_400_000)}.log.gz`];
        const complete = await callOk(ctx.mcp, 'explain_state', { id: 'hue.0.light.brightness', minutes: 10 });
        assert.deepEqual(
            complete.logs.map(log => log.message),
            ['hue.0 (1235) hue.0.light.brightness not reachable'],
        );
        assert.doesNotMatch(complete.findings.join('\n'), /log that was read reaches back/);

        // the oldest log file is of a later day than the window
        ctx.logSearch.files = [`log/testhost/file1/iobroker.${day(now - 86_400_000)}.log`];
        const partial = await callOk(ctx.mcp, 'explain_state', { id: 'hue.0.light.brightness', minutes: 10 });
        assert.match(partial.findings.join('\n'), /log that was read reaches back to .* only/);
    });

    it('tells from when the log is complete when the limit cuts off the window (#54)', async () => {
        const { states, objects } = ctx;
        const old = now - 3 * 86_400_000;
        states['hue.0.light.brightness'] = { val: 80, ack: true, ts: old, lc: old, from: 'system.adapter.hue.0' };
        ctx.adapter.getHistoryAsync = () => Promise.reject(new Error('no history adapter'));
        objects['system.host.testhost'].common.installedVersion = '8.0.0';
        ctx.hostLogs.splice(0, ctx.hostLogs.length - 2, `${logTime(now - 3_600_000)}  - info: hue.0 (1235) Polling`);
        // one entry in the window and 4999 after it: with the line of the current file the limit of 5000 drops the
        // one of the window, so the log is complete only from the first of the later ones on
        const later = now - 7_200_000;
        ctx.logSearch.answer = () => ({
            lines: [
                `${logTime(old)}  - warn: hue.0 (1235) hue.0.light.brightness not reachable`,
                ...Array.from({ length: 4999 }, (_, i) => `${logTime(later + i)}  - info: hue.0 (1235) Later`),
            ],
            truncated: true,
            files: 4,
            until: Date.now(),
        });
        const data = await callOk(ctx.mcp, 'explain_state', { id: 'hue.0.light.brightness', minutes: 10 });
        assert.deepEqual(data.logs, []);
        const finding = data.findings.join('\n').match(/log that was read reaches back to (\S+) only/);
        assert.ok(finding, data.findings.join('\n'));
        assert.equal(Date.parse(finding[1]), Math.floor(later / 1000) * 1000);
    });

    it('explains an alias by its target, and refuses what is not a state or not a time', async () => {
        ctx.states['hue.0.light.state'] = { val: true, ack: true, ts: now, lc: now, from: 'system.adapter.hue.0' };
        const data = await callOk(ctx.mcp, 'explain_state', { id: 'alias.0.kitchen.light' });
        assert.equal(data.aliasOf, 'hue.0.light.state');
        assert.equal(data.device.instance, 'hue.0');
        assert.ok(data.findings.includes('alias.0.kitchen.light is an alias of hue.0.light.state'));
        assert.deepEqual(
            data.usedBy.map(usage => [usage.scope, usage.id, usage.via]),
            [
                ['scenes', 'scene.0.evening', undefined],
                ['scripts', 'script.js.common.night', 'hue.0.light.state'],
            ],
        );

        const missing = await call(ctx.mcp, 'explain_state', { id: 'hue.0.nothing' });
        assert.ok(missing.isError);
        assert.match(missing.text, /Object \\"hue\.0\.nothing\\" not found/);
        const channel = await call(ctx.mcp, 'explain_state', { id: 'hue.0.light' });
        assert.match(channel.text, /is a channel object, not a state/);
        const badTime = await call(ctx.mcp, 'explain_state', { id: 'hue.0.light.state', time: 'yesterday night' });
        assert.match(badTime.text, /Invalid time \\"yesterday night\\"/);
    });
});

describe('storage_usage', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('measures the objects and states per owner, with the largest ones', async () => {
        const ts = Date.now();
        ctx.objects['0_userdata.0.big'] = {
            _id: '0_userdata.0.big',
            type: 'state',
            common: { name: 'Big', type: 'string', role: 'json', read: true, write: true },
            native: {},
        };
        ctx.states['0_userdata.0.big'] = { val: 'x'.repeat(10_000), ack: true, ts };
        ctx.objects['system.adapter.admin.0.alive'] = {
            _id: 'system.adapter.admin.0.alive',
            type: 'state',
            common: { name: 'alive', type: 'boolean', role: 'indicator.state', read: true, write: true },
            native: {},
        };
        const data = await callOk(ctx.mcp, 'storage_usage', { top: 3 });
        assert.deepEqual(data.checked, ['objects', 'states']);
        assert.equal(data.failed, undefined, JSON.stringify(data.failed));

        const ids = Object.keys(ctx.objects).filter(id => !id.startsWith('_design/'));
        assert.equal(data.objects.count, ids.length);
        assert.equal(data.objects.byType.state, ids.filter(id => ctx.objects[id].type === 'state').length);
        assert.equal(data.objects.byOwner.length, 3);
        const all = await callOk(ctx.mcp, 'storage_usage', { scope: ['objects'], top: 100 });
        const hue = all.objects.byOwner.find(owner => owner.owner === 'hue.0');
        assert.equal(hue?.count, 3, JSON.stringify(all.objects.byOwner));
        assert.ok(data.objects.bytes >= data.objects.byOwner.reduce((sum, owner) => sum + owner.bytes, 0));

        // like js-controller, only the states with an object
        assert.equal(data.states.count, Object.keys(ctx.states).filter(id => ctx.objects[id]?.type === 'state').length);
        assert.equal(data.states.byOwner[0].owner, '0_userdata.0');
        assert.equal(data.states.largest[0].id, '0_userdata.0.big');
        assert.ok(data.states.largest[0].bytes > 10_000);
        // the states of an instance belong to it, as its own objects do
        assert.ok(
            data.states.byOwner.some(owner => owner.owner === 'admin.0'),
            JSON.stringify(data.states.byOwner),
        );
    });

    it('asks the history adapters for their statistics only when named', async () => {
        const instance = (id, common) => ({ _id: `system.adapter.${id}`, type: 'instance', common, native: {} });
        ctx.objects['system.adapter.history.0'] = instance('history.0', {
            name: 'history',
            enabled: true,
            supportedMessages: { help: true },
        });
        // an older sql without the message help
        ctx.objects['system.adapter.sql.0'] = instance('sql.0', { name: 'sql', enabled: true });
        ctx.messages.commands = ['getDpStatistics'];
        const sendToAsync = ctx.adapter.sendToAsync;
        const asked = [];
        ctx.adapter.sendToAsync = (target, command, message, options) => {
            if (command === 'getDpStatistics') {
                asked.push(target);
                return Promise.resolve({
                    success: true,
                    result: [
                        { id: 'hue.0.light.state', count: 10, bytes: 100, firstTs: 1, lastTs: 2, status: 'active' },
                        { id: 'hue.0.gone', count: 5, bytes: 500, status: 'objectMissing' },
                    ],
                    summary: { datapoints: 2, values: 15, bytes: 600, byStatus: { active: 1, objectMissing: 1 } },
                });
            }
            return sendToAsync(target, command, message, options);
        };

        const without = await callOk(ctx.mcp, 'storage_usage', {});
        assert.equal(without.history, undefined);
        assert.deepEqual(asked, []);

        const data = await callOk(ctx.mcp, 'storage_usage', { scope: ['history'] });
        assert.deepEqual(data.checked, ['history']);
        assert.equal(data.objects, undefined);
        assert.deepEqual(asked, ['history.0']);
        assert.deepEqual(data.history, [
            {
                instance: 'history.0',
                summary: { datapoints: 2, values: 15, bytes: 600, byStatus: { active: 1, objectMissing: 1 } },
                largest: [
                    { id: 'hue.0.gone', values: 5, bytes: 500, from: null, to: null, status: 'objectMissing' },
                    { id: 'hue.0.light.state', values: 10, bytes: 100, from: 1, to: 2, status: 'active' },
                ],
            },
        ]);
        assert.equal(data.failed.length, 1);
        assert.equal(data.failed[0].instance, 'sql.0');
        assert.match(data.failed[0].error, /sql\.0 cannot count its values/);
    });
});

describe('list_backups and start_backup', () => {
    let ctx;

    beforeEach(async () => {
        ctx = await startMcp();
        const ts = Date.now();
        ctx.objects['system.adapter.backitup.0'] = {
            _id: 'system.adapter.backitup.0',
            type: 'instance',
            common: { name: 'backitup', enabled: true, supportedMessages: { help: true } },
            native: { ccuEnabled: false },
        };
        Object.assign(ctx.states, {
            'system.adapter.backitup.0.alive': { val: true, ack: true, ts },
            'backitup.0.oneClick.iobroker': { val: false, ack: true, ts },
            'backitup.0.output.line': { val: '[EXIT] 0', ack: true, ts },
            'backitup.0.history.iobrokerLastTime': { val: '16.12.2026 03:00', ack: true, ts },
            'backitup.0.history.iobrokerSuccess': { val: true, ack: true, ts },
            'backitup.0.info.iobrokerNextTime': { val: '17.12.2026 03:00', ack: true, ts },
            'backitup.0.history.json': {
                val: JSON.stringify([
                    {
                        date: '16.12.2026 03:00',
                        name: 'iobroker_2026_12_16-03_00_10_backupiobroker.tar.gz',
                        type: 'iobroker',
                        storage: 'local',
                        filesize: '5 MB',
                        filesizeBytes: 5_000_000,
                        error: 'none',
                        timestamp: 1_797_000_000_000,
                    },
                    {
                        date: '15.12.2026 03:00',
                        name: 'iobroker_2026_12_15-03_00_10_backupiobroker.tar.gz',
                        type: 'iobroker',
                        storage: 'dropbox',
                        filesize: 0,
                        error: 'ENOSPC',
                        timestamp: 1_796_900_000_000,
                    },
                ]),
                ack: true,
                ts,
            },
        });
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('lists the last and next runs, and with stored the files in the storages', async () => {
        const data = await callOk(ctx.mcp, 'list_backups', {});
        assert.equal(data.instance, 'backitup.0');
        assert.equal(data.alive, true);
        assert.deepEqual(data.backups, {
            iobroker: { running: false, lastTime: '16.12.2026 03:00', lastSuccess: true, nextTime: '17.12.2026 03:00' },
        });
        assert.equal(data.progress, '[EXIT] 0');
        assert.deepEqual(
            data.runs.map(run => [run.storage, run.size, run.error]),
            [
                ['local', 5_000_000, undefined],
                ['dropbox', 0, 'ENOSPC'],
            ],
        );
        assert.equal(data.stored, undefined);

        const sendToAsync = ctx.adapter.sendToAsync;
        const messages = [];
        ctx.adapter.sendToAsync = (target, command, message, options) => {
            if (command === 'list') {
                messages.push([target, message]);
                return Promise.resolve({
                    error: null,
                    data: {
                        local: {
                            iobroker: [
                                {
                                    path: '/backups/iobroker_2026_12_15-03_00_10_backupiobroker.tar.gz',
                                    name: 'iobroker_2026_12_15-03_00_10_backupiobroker.tar.gz',
                                    size: 100,
                                },
                                {
                                    path: '/backups/iobroker_2026_12_16-03_00_10_backupiobroker.tar.gz',
                                    name: 'iobroker_2026_12_16-03_00_10_backupiobroker.tar.gz',
                                    size: 200,
                                },
                            ],
                            ccu: [],
                        },
                    },
                });
            }
            return sendToAsync(target, command, message, options);
        };
        const stored = await callOk(ctx.mcp, 'list_backups', { stored: true });
        assert.deepEqual(stored.stored.local.iobroker.count, 2);
        assert.deepEqual(stored.stored.local.iobroker.bytes, 300);
        assert.deepEqual(
            stored.stored.local.iobroker.files.map(file => file.size),
            [200, 100],
        );
        assert.equal(stored.stored.local.ccu, undefined);
        await callOk(ctx.mcp, 'list_backups', { storage: 'local' });
        assert.deepEqual(messages, [
            ['backitup.0', null],
            ['backitup.0', 'local'],
        ]);
    });

    it('starts a backup once, and refuses what cannot run', async () => {
        const data = await callOk(ctx.mcp, 'start_backup', {});
        assert.deepEqual(data, {
            started: true,
            instance: 'backitup.0',
            type: 'iobroker',
            state: 'backitup.0.oneClick.iobroker',
            progress: 'backitup.0.output.line',
        });
        assert.equal(ctx.states['backitup.0.oneClick.iobroker'].val, true);
        assert.equal(ctx.states['backitup.0.oneClick.iobroker'].ack, false);

        const again = await callOk(ctx.mcp, 'start_backup', { type: 'iobroker' });
        assert.equal(again.started, false);
        assert.equal(again.running, true);

        const ccu = await call(ctx.mcp, 'start_backup', { type: 'ccu' });
        assert.ok(ccu.isError);
        assert.match(ccu.text, /Homematic CCU is not set up in backitup\.0/);

        ctx.states['backitup.0.oneClick.iobroker'].val = false;
        ctx.states['system.adapter.backitup.0.alive'].val = false;
        const stopped = await call(ctx.mcp, 'start_backup', {});
        assert.match(stopped.text, /backitup\.0 does not run/);

        const other = await call(ctx.mcp, 'list_backups', { instance: 'admin.0' });
        assert.match(other.text, /is not an instance of the backup adapter backitup/);
        delete ctx.objects['system.adapter.backitup.0'];
        const none = await call(ctx.mcp, 'list_backups', {});
        assert.match(none.text, /No backup adapter \(backitup\) is installed/);
    });
});

describe('repair_history', () => {
    let ctx;
    /** The messages sent to the history instance, except `features` */
    let sent;
    /** The options of the reads of the history */
    let reads;
    /** The stored values of the state */
    let stored;
    const minute = 60_000;
    const start = Date.UTC(2026, 11, 1, 0, 0);
    const iso = ts => new Date(ts).toISOString();

    beforeEach(async () => {
        ctx = await startMcp();
        ctx.objects['hue.0.light.brightness'].common.custom = { 'history.0': { enabled: true } };
        ctx.objects['system.adapter.history.0'] = {
            _id: 'system.adapter.history.0',
            type: 'instance',
            common: { name: 'history', enabled: true },
            native: {},
        };
        sent = [];
        reads = [];
        stored = [];
        ctx.adapter.getHistoryAsync = (id, options) => {
            reads.push(options);
            if (options.returnNewestEntries) {
                return Promise.resolve({
                    result: stored.filter(entry => entry.ts <= options.end).slice(-options.count),
                });
            }
            // like history: with the value before start that is added for charts
            return Promise.resolve({
                result: stored
                    .filter(entry => entry.ts <= options.end)
                    .filter((entry, index, all) => {
                        const next = all[index + 1];
                        return entry.ts >= options.start || (next && next.ts >= options.start);
                    }),
            });
        };
        const sendToAsync = ctx.adapter.sendToAsync;
        ctx.features = ['update', 'delete', 'deleteRange', 'deleteAll', 'storeState'];
        ctx.adapter.sendToAsync = (target, command, message, options) => {
            if (command === 'features') {
                return Promise.resolve({ supportedFeatures: ctx.features });
            }
            if (['delete', 'deleteRange', 'update'].includes(command)) {
                sent.push({ target, command, message });
                return Promise.resolve({ success: true });
            }
            return sendToAsync(target, command, message, options);
        };
    });

    afterEach(async () => {
        await ctx.mcp.close();
    });

    it('deletes a range after a preview', async () => {
        stored = [-1, 0, 1, 2, 3].map(i => ({ ts: start + i * minute, val: 10 + i }));
        const args = {
            id: 'hue.0.light.brightness',
            action: 'delete',
            start: iso(start),
            end: iso(start + 2 * minute),
        };
        const preview = await callOk(ctx.mcp, 'repair_history', { ...args, dryRun: true });
        assert.equal(preview.dryRun, true);
        assert.equal(preview.instance, 'history.0');
        assert.equal(preview.count, 3);
        assert.deepEqual(
            preview.values.map(entry => entry.value),
            [10, 11, 12],
        );
        assert.equal(preview.start, McpServer.historyTime(start));
        assert.equal(reads[0].instance, 'history.0');
        assert.equal(reads[0].aggregate, 'none');
        assert.deepEqual(sent, []);

        const data = await callOk(ctx.mcp, 'repair_history', args);
        assert.equal(data.deleted, 3);
        assert.equal(data.values, undefined);
        assert.deepEqual(sent, [
            {
                target: 'history.0',
                command: 'deleteRange',
                message: { id: 'hue.0.light.brightness', start, end: start + 2 * minute },
            },
        ]);
    });

    it('deletes only the values above or below a limit', async () => {
        stored = [10, 99_999, 12, -5000, 13].map((val, i) => ({ ts: start + i * minute, val }));
        const data = await callOk(ctx.mcp, 'repair_history', {
            id: 'hue.0.light.brightness',
            action: 'delete',
            start: iso(start),
            above: 1000,
            below: 0,
        });
        assert.equal(data.filter, 'above 1000 or below 0');
        assert.equal(data.deleted, 2);
        assert.deepEqual(sent, [
            {
                target: 'history.0',
                command: 'delete',
                message: [
                    { id: 'hue.0.light.brightness', ts: start + minute },
                    { id: 'hue.0.light.brightness', ts: start + 3 * minute },
                ],
            },
        ]);
    });

    it('shifts the values after a meter reset so that the jump disappears', async () => {
        stored = [
            { ts: start - 60 * minute, val: 11_999.5 },
            { ts: start - minute, val: 12_000 },
            { ts: start, val: 5 },
            { ts: start + minute, val: 7.5 },
            { ts: start + 2 * minute, val: 10.2 },
        ];
        const args = { id: 'hue.0.light.brightness', action: 'shift', start: iso(start) };
        const preview = await callOk(ctx.mcp, 'repair_history', { ...args, dryRun: true });
        assert.equal(preview.offset, 11_995);
        assert.deepEqual(preview.before, {
            ts: start - minute,
            time: McpServer.historyTime(start - minute),
            value: 12_000,
        });
        assert.deepEqual(
            preview.values.map(entry => [entry.value, entry.newValue]),
            [
                [5, 12_000],
                [7.5, 12_002.5],
                [10.2, 12_005.2],
            ],
        );
        assert.deepEqual(sent, []);

        const data = await callOk(ctx.mcp, 'repair_history', args);
        assert.equal(data.changed, 3);
        assert.deepEqual(sent, [
            {
                target: 'history.0',
                command: 'update',
                message: [
                    { id: 'hue.0.light.brightness', state: { ts: start, val: 12_000 } },
                    { id: 'hue.0.light.brightness', state: { ts: start + minute, val: 12_002.5 } },
                    { id: 'hue.0.light.brightness', state: { ts: start + 2 * minute, val: 12_005.2 } },
                ],
            },
        ]);

        sent.length = 0;
        const given = await callOk(ctx.mcp, 'repair_history', { ...args, offset: 0.1, end: iso(start) });
        assert.equal(given.changed, 1);
        assert.deepEqual(sent[0].message, [{ id: 'hue.0.light.brightness', state: { ts: start, val: 5.1 } }]);
    });

    it('refuses what it cannot do', async () => {
        stored = [{ ts: start, val: 'on' }];
        const error = async (args, pattern) => {
            const result = await call(ctx.mcp, 'repair_history', {
                id: 'hue.0.light.brightness',
                action: 'delete',
                start: iso(start),
                ...args,
            });
            assert.ok(result.isError, result.text);
            assert.match(result.text, pattern);
        };
        await error({ action: 'shift' }, /Only numbers can be shifted/);
        await error({ offset: 1 }, /`offset` is for the action \\"shift\\"/);
        await error({ action: 'shift', above: 1 }, /`above` and `below` are for the action \\"delete\\"/);
        await error({ end: iso(start - minute) }, /`end` is before `start`/);
        await error({ start: 'last week' }, /Invalid start/);
        // a day alone is midnight in the time zone of the host, as with a time
        stored = [];
        const day = await callOk(ctx.mcp, 'repair_history', {
            id: 'hue.0.light.brightness',
            action: 'delete',
            start: '2026-12-01',
            end: '2026-12-01T12:00',
            dryRun: true,
        });
        assert.equal(day.start, McpServer.historyTime(new Date(2026, 11, 1).getTime()));
        assert.equal(day.count, 0);
        await error({ instance: 'admin.0' }, /"admin\.0\\" is not an instance of history, sql or influxdb/);
        ctx.features = ['deleteAll'];
        await error({}, /history\.0 does not support \\"deleteRange\\"/);
        delete ctx.objects['hue.0.light.brightness'].common.custom;
        await error({}, /No history instance logs \\"hue\.0\.light\.brightness\\"/);
        ctx.objects['hue.0.light.brightness'].common.custom = {
            'history.0': { enabled: true },
            'sql.0': { enabled: true },
        };
        await error({}, /is logged by history\.0, sql\.0: name one/);
        assert.deepEqual(sent, []);
    });
});
