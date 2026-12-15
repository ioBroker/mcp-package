/** Shared helpers for the MCP tool tests. */
const fs = require('node:fs');
const path = require('node:path');
const { createInProcessMcp } = require('../build/index.js');
const { createMockAdapter } = require('./mockAdapter');

/**
 * Start an in-process MCP server on top of a fresh mock adapter.
 *
 * @param options overrides for `createInProcessMcp` (by default every tool is enabled), and `permissions`: the
 *   rights of `defaultUser`, which decide about the offered tools already when the session starts
 * @returns the connection plus the mock's in-memory stores
 */
async function startMcp(options = {}) {
    const { permissions, ...mcpOptions } = options;
    const mock = createMockAdapter();
    if (permissions) {
        mock.permissions[mcpOptions.defaultUser] = permissions;
    }
    const mcp = await createInProcessMcp({
        adapter: mock.adapter,
        language: 'en',
        allowSetState: true,
        allowObjectChange: true,
        allowPackageInstall: true,
        allowInstanceControl: true,
        allowAdapterManagement: true,
        allowScriptChange: true,
        sendToAllowlist: 'telegram, backitup.0',
        clientName: 'mcp-test-client',
        ...mcpOptions,
    });
    return { ...mock, mcp };
}

/**
 * Start an in-process MCP server without passing any permission option, so the documented defaults
 * apply: state writing is opt-out (on), object/file changing and package installation are opt-in (off).
 *
 * @returns the connection plus the mock's in-memory stores
 */
async function startMcpWithDefaults() {
    const mock = createMockAdapter();
    const mcp = await createInProcessMcp({ adapter: mock.adapter });
    return { ...mock, mcp };
}

/**
 * Call a tool and parse its JSON payload.
 *
 * @param mcp the connection returned by {@link startMcp}
 * @param name tool name
 * @param args tool arguments
 * @returns `{ isError, text, json }` where `json` is the parsed tool result
 */
async function call(mcp, name, args) {
    const result = await mcp.callTool(name, args);
    let json;
    try {
        json = JSON.parse(result.text);
    } catch {
        throw new Error(`Tool "${name}" did not return JSON: ${result.text}`);
    }
    return { isError: result.isError, text: result.text, json };
}

/**
 * Call a tool and assert it succeeded, returning its `data` payload.
 *
 * @param mcp the connection returned by {@link startMcp}
 * @param name tool name
 * @param args tool arguments
 * @returns the `data` property of the tool result
 */
async function callOk(mcp, name, args) {
    const result = await call(mcp, name, args);
    if (result.isError || result.json.ok !== true) {
        throw new Error(`Tool "${name}" failed: ${result.text}`);
    }
    return result.json.data;
}

const TEMP_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'];

/**
 * Let `os.tmpdir()` return a new folder of the repository, e.g. one with a space in its path, as on Windows.
 *
 * @param name name of the folder below `tmp/`
 * @returns the folder and a function that restores the variables and removes the folder
 */
function useTempFolder(name) {
    const folder = path.join(__dirname, '..', 'tmp', name);
    fs.mkdirSync(folder, { recursive: true });
    const saved = TEMP_VARIABLES.map(key => process.env[key]);
    for (const key of TEMP_VARIABLES) {
        process.env[key] = folder;
    }
    return {
        folder,
        restore() {
            TEMP_VARIABLES.forEach((key, i) => {
                if (saved[i] === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = saved[i];
                }
            });
            fs.rmSync(folder, { recursive: true, force: true });
        },
    };
}

module.exports = { startMcp, startMcpWithDefaults, call, callOk, useTempFolder };
