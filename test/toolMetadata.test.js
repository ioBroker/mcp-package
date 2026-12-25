/**
 * Contract tests for what the server advertises in `tools/list`.
 *
 * MCP hosts (and the public MCP directories) reject or downgrade servers whose tools lack a
 * description, an input schema or the four behaviour hints, so those are asserted for every tool.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startMcp, startMcpWithDefaults } = require('./helpers');

/** Every tool the server registers when all permission toggles are on. */
const ALL_TOOLS = [
    'add_instance',
    'check_permissions',
    'check_script',
    'clear_notifications',
    'create_alias',
    'create_scene',
    'create_state',
    'delete_file',
    'delete_instance',
    'delete_object',
    'delete_orphan_states',
    'delete_script',
    'enable_script',
    'explain_state',
    'file_exists',
    'find_orphan_states',
    'find_usages',
    'get_logs',
    'get_object',
    'get_script',
    'get_states',
    'history_query',
    'install_package',
    'list_adapter_updates',
    'list_adapters',
    'list_devices',
    'list_files',
    'list_functions',
    'list_hosts',
    'list_instances',
    'list_backups',
    'list_notifications',
    'diagnose',
    'list_rooms',
    'list_scripts',
    'mkdir',
    'ping_host',
    'read_file',
    'rename_file',
    'repair_history',
    'replace_id',
    'restart_instance',
    'run_script',
    'search_adapter_repository',
    'search_objects',
    'send_to',
    'set_log_level',
    'set_object',
    'set_script',
    'set_state',
    'set_states',
    'start_backup',
    'start_instance',
    'stop_instance',
    'storage_usage',
    'system_info',
    'upgrade_adapter',
    'wait_for_state',
    'write_file',
    'write_log',
];

/** Tools gated behind `allowSetState`. */
const STATE_WRITE_TOOLS = ['set_state', 'set_states', 'clear_notifications', 'start_backup'];

/** The state-writing tools whose destructive hint `setStateDestructive` controls. */
const SET_STATE_TOOLS = ['set_state', 'set_states'];

/** Tools gated behind `allowObjectChange`. */
const OBJECT_CHANGE_TOOLS = [
    'set_object',
    'delete_object',
    'delete_orphan_states',
    'replace_id',
    'repair_history',
    'create_state',
    'create_scene',
    'create_alias',
    'write_file',
    'delete_file',
    'rename_file',
    'mkdir',
];

/** Tools gated behind `allowPackageInstall`. */
const PACKAGE_INSTALL_TOOLS = ['install_package'];

/** Every opt-in permission with the tools it unlocks. */
const OPT_IN_TOOLS = {
    allowObjectChange: OBJECT_CHANGE_TOOLS,
    allowInstanceControl: ['start_instance', 'stop_instance', 'restart_instance', 'set_log_level'],
    allowAdapterManagement: ['add_instance', 'delete_instance', 'upgrade_adapter'],
    allowPackageInstall: PACKAGE_INSTALL_TOOLS,
    allowScriptChange: ['set_script', 'enable_script', 'delete_script', 'run_script'],
    sendToAllowlist: ['send_to'],
};

/** Tools that talk to the world outside of ioBroker (network, npm, other adapters' services). */
const OPEN_WORLD_TOOLS = ['ping_host', 'install_package', 'add_instance', 'upgrade_adapter', 'send_to'];

/** Tools that must not modify anything. */
const READ_ONLY_TOOLS = [
    'get_states',
    'get_logs',
    'ping_host',
    'system_info',
    'search_objects',
    'list_devices',
    'history_query',
    'list_instances',
    'list_hosts',
    'list_adapters',
    'search_adapter_repository',
    'list_rooms',
    'list_functions',
    'get_object',
    'check_permissions',
    'read_file',
    'list_files',
    'file_exists',
    'list_adapter_updates',
    'list_notifications',
    'diagnose',
    'list_scripts',
    'get_script',
    'check_script',
    'wait_for_state',
    'find_orphan_states',
    'find_usages',
    'explain_state',
    'storage_usage',
    'list_backups',
];

describe('tool metadata', () => {
    let mcp;
    let tools;

    before(async () => {
        ({ mcp } = await startMcp());
        tools = await mcp.listTools();
    });

    after(async () => {
        await mcp.close();
    });

    it('registers exactly the documented set of tools', () => {
        assert.deepEqual(
            tools.map(tool => tool.name).sort(),
            ALL_TOOLS.slice().sort(),
            'the advertised tools drifted from the documented list',
        );
    });

    it('gives every tool a title and a non-trivial description', () => {
        for (const tool of tools) {
            assert.ok(tool.title && tool.title.length > 2, `${tool.name}: missing title`);
            assert.ok(
                tool.description && tool.description.length > 20,
                `${tool.name}: missing or too short description`,
            );
        }
    });

    it('repeats the title in annotations.title, where the Claude connector directory reads it', () => {
        for (const tool of tools) {
            assert.equal(tool.annotations?.title, tool.title, `${tool.name}: annotations.title differs from title`);
        }
    });

    it('declares a type for every top-level argument, as the Claude connector directory requires', () => {
        for (const tool of tools) {
            for (const [name, schema] of Object.entries(tool.inputSchema.properties || {})) {
                const typed = !!schema.type || (Array.isArray(schema.anyOf) && schema.anyOf.every(item => item.type));
                assert.ok(typed, `${tool.name}.${name}: no type - do not use z.any()`);
            }
        }
    });

    it('describes what a tool does without addressing the model, as the Claude connector directory requires', () => {
        for (const tool of tools) {
            assert.doesNotMatch(
                tool.description,
                /\byou\b|\byour\b|\brelay\b|\bcurl\b/i,
                `${tool.name}: the description gives instructions instead of describing the tool`,
            );
        }
    });

    it('declares an object input schema for every tool', () => {
        for (const tool of tools) {
            assert.ok(tool.inputSchema, `${tool.name}: no inputSchema`);
            assert.equal(tool.inputSchema.type, 'object', `${tool.name}: inputSchema is not an object schema`);
            assert.ok(tool.inputSchema.properties, `${tool.name}: inputSchema has no properties`);
        }
    });

    it('declares all four behaviour hints as booleans on every tool', () => {
        const hints = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
        for (const tool of tools) {
            assert.ok(tool.annotations, `${tool.name}: no annotations`);
            for (const hint of hints) {
                assert.equal(
                    typeof tool.annotations[hint],
                    'boolean',
                    `${tool.name}: ${hint} is ${JSON.stringify(tool.annotations[hint])}, expected a boolean`,
                );
            }
        }
    });

    it('marks the reading tools read-only and the writing tools not', () => {
        const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
        for (const name of READ_ONLY_TOOLS) {
            assert.equal(byName[name].annotations.readOnlyHint, true, `${name} should be read-only`);
            assert.equal(byName[name].annotations.destructiveHint, false, `${name} must not be destructive`);
        }
        const writing = [...STATE_WRITE_TOOLS, ...Object.values(OPT_IN_TOOLS).flat(), 'write_log'];
        for (const name of writing) {
            assert.equal(byName[name].annotations.readOnlyHint, false, `${name} must not be read-only`);
        }
    });

    it('declares every writing tool destructive, except those that only add something', () => {
        // Clients may run a tool with destructiveHint=false without asking, so none of these may change,
        // replace, stop or delete anything that exists
        const additive = [
            'write_log',
            'create_state',
            'create_alias',
            'mkdir',
            'start_backup',
            'start_instance',
            'add_instance',
            'prepare_upload',
        ];
        for (const tool of tools.filter(tool => !tool.annotations.readOnlyHint)) {
            assert.equal(
                tool.annotations.destructiveHint,
                !additive.includes(tool.name),
                `${tool.name}: unexpected destructiveHint`,
            );
        }
    });

    it('flags only the network, npm and send_to tools as talking to the outside world', () => {
        for (const tool of tools) {
            assert.equal(
                tool.annotations.openWorldHint,
                OPEN_WORLD_TOOLS.includes(tool.name),
                `${tool.name}: unexpected openWorldHint`,
            );
        }
    });

    it('is exercised by the functional test suite - every tool is called there', () => {
        const source = fs.readFileSync(path.join(__dirname, 'tools.test.js'), 'utf8');
        for (const name of ALL_TOOLS) {
            assert.ok(source.includes(`'${name}'`), `${name} is declared but never called in tools.test.js`);
        }
    });

    it('offers state writing by default and keeps object changing opt-in', async () => {
        const { mcp: defaults } = await startMcpWithDefaults();
        try {
            const names = (await defaults.listTools()).map(tool => tool.name);
            for (const name of STATE_WRITE_TOOLS) {
                assert.ok(names.includes(name), `${name} must be offered by default - allowSetState is opt-out`);
            }
            for (const [option, optInTools] of Object.entries(OPT_IN_TOOLS)) {
                for (const name of optInTools) {
                    assert.ok(!names.includes(name), `${name} must stay off by default - ${option} is opt-in`);
                }
            }
        } finally {
            await defaults.close();
        }
    });

    it('hides the state-writing tools when allowSetState is off', async () => {
        const { mcp: limited } = await startMcp({ allowSetState: false });
        try {
            const names = (await limited.listTools()).map(tool => tool.name);
            for (const name of STATE_WRITE_TOOLS) {
                assert.ok(!names.includes(name), `${name} must not be offered when allowSetState is off`);
            }
            assert.ok(names.includes('get_states'), 'reading tools stay available');
        } finally {
            await limited.close();
        }
    });

    it('does not offer the tools turned off in the settings', async () => {
        const { mcp: limited } = await startMcp({ disabledTools: ' set_states,delete_object;; run_script ' });
        try {
            const names = (await limited.listTools()).map(tool => tool.name);
            for (const name of ['set_states', 'delete_object', 'run_script']) {
                assert.ok(!names.includes(name), `${name} is offered although turned off`);
            }
            assert.ok(names.includes('set_state') && names.includes('set_object'), 'other tools stay');
            const result = await limited.callTool('set_states', { states: [{ id: 'hue.0.light.state', value: true }] });
            assert.equal(result.isError, true);
        } finally {
            await limited.close();
        }

        const { mcp: list } = await startMcp({ disabledTools: ['get_logs'] });
        try {
            assert.ok(!(await list.listTools()).some(tool => tool.name === 'get_logs'));
        } finally {
            await list.close();
        }

        // the switches of a settings dialog: false turns a tool off, true and unnamed tools stay
        const { mcp: switches } = await startMcp({
            tools: { get_logs: false, set_state: true },
            disabledTools: 'write_log',
        });
        try {
            const names = (await switches.listTools()).map(tool => tool.name);
            assert.ok(!names.includes('get_logs') && !names.includes('write_log'), 'both settings apply');
            assert.ok(names.includes('set_state') && names.includes('get_states'));
        } finally {
            await switches.close();
        }
    });

    it('offers only the reading tools in read-only mode, whatever the other toggles allow', async () => {
        const { mcp: readOnly } = await startMcp({ readOnly: true });
        try {
            const offered = await readOnly.listTools();
            assert.deepEqual(
                offered.map(tool => tool.name).sort(),
                READ_ONLY_TOOLS.slice().sort(),
                'read-only mode must offer exactly the reading tools',
            );
        } finally {
            await readOnly.close();
        }
    });

    it('declares the state-writing tools destructive by default', () => {
        const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
        for (const name of SET_STATE_TOOLS) {
            assert.equal(byName[name].annotations.destructiveHint, true, `${name} must be destructive by default`);
        }
    });

    it('declares the state-writing tools non-destructive when setStateDestructive is off', async () => {
        const { mcp: relaxed } = await startMcp({ setStateDestructive: false });
        try {
            const byName = Object.fromEntries((await relaxed.listTools()).map(tool => [tool.name, tool]));
            for (const name of SET_STATE_TOOLS) {
                assert.equal(byName[name].annotations.destructiveHint, false, `${name} must not be destructive`);
                assert.equal(byName[name].annotations.readOnlyHint, false, `${name} still writes`);
            }
        } finally {
            await relaxed.close();
        }
    });

    it('hides the object/file changing tools when allowObjectChange is off', async () => {
        const { mcp: limited } = await startMcp({ allowObjectChange: false });
        try {
            const names = (await limited.listTools()).map(tool => tool.name);
            for (const name of OBJECT_CHANGE_TOOLS) {
                assert.ok(!names.includes(name), `${name} must not be offered when allowObjectChange is off`);
            }
            assert.ok(names.includes('get_object'), 'reading tools stay available');
        } finally {
            await limited.close();
        }
    });
    for (const [option, optInTools] of Object.entries(OPT_IN_TOOLS)) {
        it(`hides only its own tools when ${option} is off`, async () => {
            const { mcp: limited } = await startMcp({ [option]: option === 'sendToAllowlist' ? '' : false });
            try {
                const names = (await limited.listTools()).map(tool => tool.name);
                for (const name of ALL_TOOLS) {
                    assert.equal(
                        names.includes(name),
                        !optInTools.includes(name),
                        `${name} ${optInTools.includes(name) ? 'must not' : 'must'} be offered when ${option} is off`,
                    );
                }
            } finally {
                await limited.close();
            }
        });
    }

    /**
     * Both assertions below guard against a split zod installation. The MCP SDK converts and
     * re-wraps the registered schemas with the zod copy from its own dependency tree, which is
     * not necessarily the copy this package built them with. Two constructs do not survive that:
     *
     *   z.record(...)            -> its JSON Schema processor pushes onto a context field that
     *                               only newer zod versions create, so tools/list throws
     *                               "Cannot read properties of undefined (reading 'push')" and
     *                               the client ends up without any tool at all.
     *   top-level z.default(...) -> the SDK's object parser does not recognise a foreign
     *                               ZodDefault, treats the key as required and answers a call
     *                               that omits it with "expected nonoptional".
     *
     * Neither is visible in a deduplicated dev install, hence these contract tests on the
     * advertised schema: `propertyNames` is what a record emits, `default` what z.default() emits.
     */
    it('advertises no record-derived schema, which breaks across zod versions', () => {
        for (const tool of tools) {
            const found = [];
            const walk = (node, path) => {
                if (!node || typeof node !== 'object') {
                    return;
                }
                if (Object.prototype.hasOwnProperty.call(node, 'propertyNames')) {
                    found.push(path || '<root>');
                }
                for (const [key, value] of Object.entries(node)) {
                    walk(value, path ? `${path}.${key}` : key);
                }
            };
            walk(tool.inputSchema, '');
            assert.deepEqual(
                found,
                [],
                `${tool.name}: use z.looseObject({}) instead of z.record() at ${found.join(', ')}`,
            );
        }
    });

    it('advertises no default on a top-level argument, which breaks across zod versions', () => {
        for (const tool of tools) {
            const properties = tool.inputSchema.properties || {};
            for (const [name, schema] of Object.entries(properties)) {
                assert.ok(
                    !Object.prototype.hasOwnProperty.call(schema, 'default'),
                    `${tool.name}.${name}: make it .optional() and apply the default in the handler`,
                );
            }
        }
    });
});
