/** Tests of the activity states: open sessions, their clients and the last access over MCP. */
const assert = require('node:assert/strict');
const express = require('express');
const { McpServer } = require('../build/index.js');
const { createMockAdapter } = require('./mockAdapter');

const INITIALIZE = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'mcp-test-client', title: 'MCP Test Client', version: '1.0.0' },
    },
};

/**
 * Wait until the condition is true
 *
 * @param condition checked every 10 ms
 */
async function waitFor(condition) {
    for (let i = 0; i < 200 && !condition(); i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(condition(), 'condition not reached within 2 s');
}

/**
 * Start an MCP server with an HTTP endpoint on a free port
 *
 * @param webSettings the second argument of the McpServer constructor
 * @param instance the mcp instance object as a web extension, otherwise null
 * @param namespace the namespace of the adapter the server runs in
 */
async function start(webSettings, instance, namespace) {
    const mock = createMockAdapter();
    mock.adapter.config = { bind: '127.0.0.1' };
    if (namespace) {
        mock.adapter.namespace = namespace;
    }
    const app = express();
    const mcpServer = new McpServer(null, webSettings, mock.adapter, instance, app);
    const httpServer = await new Promise(resolve => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server));
    });
    const url = `http://127.0.0.1:${httpServer.address().port}/mcp`;

    async function send(method, sessionId, body) {
        const headers = { accept: 'application/json, text/event-stream' };
        if (sessionId) {
            headers['mcp-session-id'] = sessionId;
        }
        if (body) {
            headers['content-type'] = 'application/json';
        }
        const response = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
        return { status: response.status, sessionId: response.headers.get('mcp-session-id'), text: await response.text() };
    }

    async function initialize() {
        const init = await send('POST', undefined, INITIALIZE);
        assert.equal(init.status, 200, init.text);
        await send('POST', init.sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' });
        return init.sessionId;
    }

    async function stop() {
        mcpServer.unload();
        httpServer.closeAllConnections();
        await new Promise(resolve => httpServer.close(resolve));
    }

    return { ...mock, mcpServer, send, initialize, stop };
}

describe('Activity states', () => {
    describe('standalone', () => {
        let server;
        const clients = () => JSON.parse(server.states['mcp.0.info.clients'].val);

        before(async () => {
            server = await start({}, null);
        });

        after(() => server?.stop());

        it('creates the states in info of the instance and reports no session after the start', async () => {
            await waitFor(() => server.states['mcp.0.info.sessions']);
            assert.equal(server.objects['mcp.0.info.sessions'].type, 'state');
            assert.equal(server.objects['mcp.0.info.lastRequest'].common.role, 'date');
            assert.equal(server.objects['mcp.0.info.clients'].common.role, 'json');
            assert.deepEqual(server.states['mcp.0.info.sessions'], {
                val: 0,
                ack: true,
                ts: server.states['mcp.0.info.sessions'].ts,
            });
            assert.equal(server.states['mcp.0.info.clients'].val, '[]');
            assert.equal(server.states['mcp.0.info.lastRequest'], undefined);
        });

        it('reports an opened session with its user and client at once', async () => {
            const sessionId = await server.initialize();
            await waitFor(() => server.states['mcp.0.info.sessions'].val === 1);
            const [client] = clients();
            assert.equal(client.user, 'admin');
            assert.equal(client.client, 'MCP Test Client');
            assert.equal(client.version, '1.0.0');
            assert.equal(client.lastRequest, null);
            assert.ok(Math.abs(client.since - Date.now()) < 5000);

            // Listing the tools is no access: every client does it when it connects
            const list = await server.send('POST', sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
            assert.equal(list.status, 200, list.text);
            assert.equal(server.mcpServer.lastRequest, undefined);
            assert.equal(server.mcpServer.sessions[sessionId].lastRequest, null);

            const closed = await server.send('DELETE', sessionId);
            assert.equal(closed.status, 200, closed.text);
            await waitFor(() => server.states['mcp.0.info.sessions'].val === 0);
            assert.equal(server.states['mcp.0.info.clients'].val, '[]');
        });

        it('reports a tool call as access, at most every 10 seconds', async () => {
            const sessionId = await server.initialize();
            await waitFor(() => server.states['mcp.0.info.sessions'].val === 1);
            // The session was just written: the access waits for the interval
            const call = {
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: { name: 'get_states', arguments: { ids: ['hue.0.light.state'] } },
            };
            const before = Date.now();
            assert.equal((await server.send('POST', sessionId, call)).status, 200);
            assert.ok(server.mcpServer.lastRequest >= before);
            assert.ok(server.mcpServer.activityTimer, 'no write scheduled');
            assert.equal(server.states['mcp.0.info.lastRequest'], undefined);

            // A second access within the interval is written with the pending write
            const pending = server.mcpServer.activityTimer;
            assert.equal((await server.send('POST', sessionId, { ...call, id: 4 })).status, 200);
            assert.equal(server.mcpServer.activityTimer, pending);

            // Without waiting for the interval
            clearTimeout(pending);
            server.mcpServer.activityTimer = undefined;
            server.mcpServer.activityWritten = 0;
            assert.equal((await server.send('POST', sessionId, { ...call, id: 5 })).status, 200);
            await waitFor(() => server.states['mcp.0.info.lastRequest']);
            assert.equal(server.states['mcp.0.info.lastRequest'].val, server.mcpServer.lastRequest);
            await waitFor(() => clients()[0].lastRequest === server.mcpServer.lastRequest);

            await server.send('DELETE', sessionId);
            await waitFor(() => server.states['mcp.0.info.sessions'].val === 0);
            // The time of the last access stays
            assert.equal(server.states['mcp.0.info.lastRequest'].val, server.mcpServer.lastRequest);
        });

        it('counts resource reads and requests in a batch as access, a ping not', async () => {
            const sessionId = await server.initialize();
            const session = server.mcpServer.sessions[sessionId];
            await server.send('POST', sessionId, { jsonrpc: '2.0', id: 5, method: 'ping' });
            assert.equal(session.lastRequest, null);
            await server.send('POST', sessionId, [
                { jsonrpc: '2.0', id: 6, method: 'ping' },
                { jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: 'iobstate://hue.0.light.state' } },
            ]);
            assert.ok(session.lastRequest > 0);
            await server.send('DELETE', sessionId);
        });
    });

    it('reports no session when the server stops', async () => {
        const server = await start({}, null);
        await server.initialize();
        await waitFor(() => server.states['mcp.0.info.sessions']?.val === 1);
        await server.stop();
        await waitFor(() => server.states['mcp.0.info.sessions'].val === 0);
        assert.equal(server.states['mcp.0.info.clients'].val, '[]');
    });

    it('writes to info of the mcp instance as a web extension, not to the web instance', async () => {
        const instance = { _id: 'system.adapter.mcp.1', common: {}, native: {} };
        const server = await start({}, instance, 'web.0');
        try {
            await server.initialize();
            await waitFor(() => server.states['mcp.1.info.sessions']?.val === 1);
            assert.equal(Object.keys(server.states).filter(id => id.startsWith('web.0.')).length, 0);
        } finally {
            await server.stop();
        }
    });

    it('writes to the prefix given by the host, e.g. admin for its own endpoint', async () => {
        const instance = { _id: 'system.adapter.mcp', common: {}, native: {} };
        const server = await start({ activityStates: 'admin.0.info.mcp' }, instance, 'admin.0');
        try {
            await server.initialize();
            await waitFor(() => server.states['admin.0.info.mcp.sessions']?.val === 1);
            assert.equal(server.objects['admin.0.info.mcp'].type, 'channel');
        } finally {
            await server.stop();
        }
    });

    it('writes nothing without an instance, with activityStates false or without an HTTP endpoint', async () => {
        const fake = await start({}, { _id: 'system.adapter.mcp', common: {}, native: {} }, 'admin.0');
        const off = await start({ activityStates: false }, null);
        try {
            await fake.initialize();
            await off.initialize();
            await new Promise(resolve => setTimeout(resolve, 100));
            const written = mock => Object.keys(mock.states).filter(id => /\.(sessions|clients|lastRequest)$/.test(id));
            assert.deepEqual(written(fake), []);
            assert.deepEqual(written(off), []);
            assert.equal(fake.mcpServer.activityPrefix, undefined);
        } finally {
            await fake.stop();
            await off.stop();
        }

        const { adapter } = createMockAdapter();
        const embedded = McpServer.createEmbedded({ adapter });
        assert.equal(embedded.activityPrefix, undefined);
        embedded.unload();
    });
});
