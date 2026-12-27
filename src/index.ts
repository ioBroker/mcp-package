import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import os from 'node:os';
import net from 'node:net';
import dns from 'node:dns';
import fs from 'node:fs';
import nodePath from 'node:path';
import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gunzip as gunzipCallback } from 'node:zlib';
import { z } from 'zod';
import express, { type Express, type Request, type RequestHandler, type Response, type NextFunction } from 'express';

import { createOAuth2Server, type OAuth2Model } from '@iobroker/webserver';
import {
    McpServer as McpSdkServer,
    ResourceTemplate,
    type RegisteredTool,
} from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
    isInitializeRequest,
    SubscribeRequestSchema,
    UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { getAiFriendlyStructure, type Room } from './devices';
import { iobUriParse } from './iob-uri';
import { Script, runInNewContext } from 'node:vm';
import { readWindow } from './readWindow';
import {
    REPLACE_SCOPES,
    USAGE_SCOPES,
    assertValidId,
    idSearch,
    isScene,
    objectUsages,
    replaceInObject,
    replaceInScript,
    replaceInVis,
    scriptUsages,
    visUsages,
    type IdSearch,
    type Usage,
    type UsageScope,
} from './usages';
import { PERMISSION_KEYS, type McpConfig, type McpPermissions } from './types';
import { createInProcessMcp } from './inProcessClient';
import packageJson from '../package.json';

const SERVER_NAME = 'iobroker-mcp';
const SERVER_VERSION = packageJson.version;

/** Result shape expected by the MCP SDK tool callbacks. */
type ToolResult = {
    content: { type: 'text'; text: string }[];
    isError?: boolean;
};

/**
 * Express request after the shared ioBroker OAuth2 `authorize` middleware ran. `user` holds the
 * plain ioBroker user name (without the `system.user.` prefix) when a valid credential — a Bearer
 * access token, an `access_token` cookie, or HTTP Basic auth — was presented; otherwise it is unset.
 */
type AuthenticatedRequest = Request & { user?: string };

/** Map the human-friendly aggregation names from the manifest to ioBroker history values. */
const AGG_MAP: Record<string, ioBroker.GetHistoryOptions['aggregate']> = {
    raw: 'none',
    min: 'min',
    max: 'max',
    avg: 'average',
    sum: 'total',
    count: 'count',
    minmax: 'minmax',
    percentile: 'percentile',
    quantile: 'quantile',
    integral: 'integral',
};
const WEB_EXTENSION_PREFIX = 'mcp/';

/**
 * The meta object whose files hold the content of the adapter repositories, since js-controller 8 (feature
 * `CONTROLLER_REPOSITORY_FILES`). The entry of a repository in `system.repositories` names its file in `file`.
 */
const REPOSITORY_FILES_ID = 'system.repositories.files';

/** An entry of `native.repositories` of `system.repositories`, in the format of js-controller 7 or 8 */
type RepositoryEntry = {
    link?: string;
    /** js-controller 7: the content; js-controller 8: always null */
    json?: Record<string, any> | null;
    /** js-controller 8: name of the gzipped file of `system.repositories.files` with the content */
    file?: string;
};

const gunzip = promisify(gunzipCallback);

/**
 * Whether the repository was read: js-controller 7 has its content in `json`, js-controller 8 in a file
 *
 * @param entry the entry of the repository in `system.repositories`
 */
function isRepositoryRead(entry: RepositoryEntry | undefined): boolean {
    return !!entry && typeof entry === 'object' && !!(entry.json || entry.file);
}
/** Arguments of tool calls whose values are not written to the log, besides file contents (may hold secrets). */
const LOG_HIDDEN_ARGS: Record<string, string[]> = {
    send_to: ['message'],
    set_script: ['source'],
    run_script: ['source'],
};
/** Values of tool arguments are cut after this many characters in the log. */
const LOG_ARG_LENGTH = 200;

type Rights = ioBroker.PermissionSet;
const objectWrite = (rights: Rights): boolean => !!rights.object?.write;
const fileWrite = (rights: Rights): boolean => !!rights.file?.write;
const execute = (rights: Rights): boolean => !!rights.other?.execute;
const sendTo = (rights: Rights): boolean => !!rights.other?.sendto;
/**
 * The general rights (of the groups of the ioBroker user) without which a tool cannot succeed: such tools are not
 * offered to the sessions of the user. Tools not listed here are offered to everyone.
 */
const TOOL_RIGHTS: Record<string, (rights: Rights) => boolean> = {
    set_state: rights => !!rights.state?.write,
    set_states: rights => !!rights.state?.write,
    start_backup: rights => !!rights.state?.write,
    set_object: objectWrite,
    create_state: objectWrite,
    create_scene: objectWrite,
    create_alias: objectWrite,
    delete_object: rights => !!rights.object?.delete,
    delete_orphan_states: rights => !!rights.state?.delete,
    repair_history: sendTo,
    write_file: fileWrite,
    rename_file: fileWrite,
    mkdir: fileWrite,
    delete_file: rights => !!rights.file?.delete,
    start_instance: objectWrite,
    stop_instance: objectWrite,
    restart_instance: objectWrite,
    // persistently in the instance object, or temporarily in its logLevel state
    set_log_level: rights => objectWrite(rights) || !!rights.state?.write,
    add_instance: execute,
    delete_instance: execute,
    upgrade_adapter: execute,
    install_package: execute,
    // for write_file or install_package
    prepare_upload: rights => fileWrite(rights) || execute(rights),
    set_script: objectWrite,
    enable_script: objectWrite,
    delete_script: rights => !!rights.object?.delete,
    run_script: sendTo,
    send_to: sendTo,
};
/**
 * Schema of a state value: ioBroker stores only these types, objects and arrays are written as a JSON string.
 * An explicit type is required by the Claude connector directory (z.any() advertises a parameter without type).
 */
const stateValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
/** Where the file storage that the file tools work on is documented. */
const FILE_STORAGE_DOCS = ' Paths address the ioBroker file storage: https://www.iobroker.com/docs/dev/filestorage.md';
/** Default time `wait_for_state` waits (seconds). */
const DEFAULT_WAIT_TIMEOUT = 30;
/** Longest wait of `wait_for_state` and `set_state` (seconds): many MCP clients give up on a call after 60 s. */
const MAX_WAIT_TIMEOUT = 50;
/** How often a state is read while waiting for it (ms). */
const STATE_POLL_INTERVAL = 250;
/**
 * The upload progress of an adapter, which js-controller writes without object when it uploads the admin files:
 * no orphan.
 */
const UPLOAD_STATE = /^system\.adapter\.[^.]+\.upload$/;
/** How many IDs the confirmation of `delete_orphan_states` names. */
const CONFIRM_ID_COUNT = 10;
/** The instances of the adapters that keep the history of states, whose values `repair_history` changes */
const REPAIR_HISTORY = /^(history|sql|influxdb)\.\d+$/;
/** `repair_history` deletes by a limit or shifts at most this many values at once */
const REPAIR_MAX_VALUES = 10_000;
/** `repair_history` sends the values in parts of this size */
const REPAIR_CHUNK = 500;
/** How long a history adapter may take for one part (ms) */
const REPAIR_TIMEOUT = 30_000;
/** `repair_history` shows this many of the first and of the last values it would change */
const REPAIR_PREVIEW_COUNT = 5;

/** What `repair_history` changes */
interface HistoryRepairPlan {
    id: string;
    instance: string;
    action: 'delete' | 'shift';
    start: number;
    end: number;
    /** delete: only the values above or below a limit, e.g. "above 1000" */
    filter?: string;
    /** shift: what is added to each value */
    offset?: number;
    /** shift without a given offset: the value before start that the first one continues */
    before?: { ts: number; val: number };
    /** How many values change */
    count: number;
    /** delete of a whole range: there are more values than were read */
    more: boolean;
    /** The values that change, oldest first */
    values: { ts: number; val: unknown }[];
}
/** Maximum length of the installation notes of the administrator. */
const MAX_INSTALLATION_NOTES = 2000;
/** URI of the resource with the installation notes. */
const INSTALLATION_NOTES_URI = 'iobnotes://installation';
/** Up to this size the previous source of a changed script is returned; a larger one as a download link. */
const MAX_PREVIOUS_SOURCE_BYTES = 256 * 1024;
/** Description of the `expectedTs` parameter of the object writing tools. */
const EXPECTED_TS_DESCRIPTION =
    '`ts` of the object as last read: the change is refused if the object was changed since then';

/** A state without object, as `find_orphan_states` reports it. */
interface OrphanState {
    id: string;
    val?: ioBroker.StateValue;
    ack?: boolean;
    ts?: number;
    from?: string;
}
/** An ID that `delete_orphan_states` did not delete, and why. */
interface SkippedState {
    id: string;
    reason: string;
}

const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

/** True when the bind address only accepts connections from this machine (127.0.0.0/8, ::1, localhost). */
function isLoopbackBind(bind: string | undefined): boolean {
    const address = (bind || '')
        .trim()
        .toLowerCase()
        .replace(/^\[(.*)]$/, '$1');
    if (address === 'localhost') {
        return true;
    }
    const family = net.isIP(address);
    return !!family && LOOPBACK.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** Languages offered for localized names. */
const LANGUAGES = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'] as const;

/** Localize an ioBroker name to a plain string for the given language. */
function getText(text: ioBroker.StringOrTranslated | undefined, language: ioBroker.Languages): string {
    if (!text) {
        return '';
    }
    if (typeof text === 'string') {
        return text;
    }
    return text[language] || text.en || '';
}

/**
 * The release notes of an adapter (`news` of its repository entry) for the versions after `installed` up to
 * `available`, newest first. `newsComplete` tells whether the notes reach back to the installed version: the
 * repository keeps only the notes of the last versions.
 *
 * @param news `news` of the repository entry: version -> text or translations
 * @param installed the installed version
 * @param available the version in the repository
 * @param language language of the texts
 */
function releaseNotes(
    news: Record<string, ioBroker.StringOrTranslated> | undefined,
    installed: string,
    available: string,
    language: ioBroker.Languages,
): { news: { version: string; text: string }[]; newsComplete: boolean } {
    const versions = news && typeof news === 'object' ? Object.keys(news) : [];
    return {
        news: versions
            .filter(version => compareVersions(version, installed) > 0 && compareVersions(version, available) <= 0)
            .sort((a, b) => compareVersions(b, a))
            .map(version => ({ version, text: getText(news![version], language) })),
        newsComplete: versions.some(version => compareVersions(version, installed) <= 0),
    };
}

/**
 * What the version of an adapter in the repository requires: Node.js and the adapters of `dependencies`
 * (on the same host, e.g. js-controller) and `globalDependencies` (on any host), each with its version range.
 *
 * @param entry the repository entry of the adapter
 */
function repositoryRequirements(entry: Record<string, any>): Record<string, string> {
    const requires: Record<string, string> = {};
    if (typeof entry.node === 'string' && entry.node) {
        requires.node = entry.node;
    }
    for (const dependencies of [entry.dependencies, entry.globalDependencies]) {
        // A list of names or of {name: range}, or one {name: range} object
        const list: unknown[] = Array.isArray(dependencies) ? dependencies : dependencies ? [dependencies] : [];
        for (const dependency of list) {
            if (typeof dependency === 'string') {
                requires[dependency] ||= '*';
            } else if (dependency && typeof dependency === 'object') {
                for (const [name, range] of Object.entries(dependency)) {
                    requires[name] = typeof range === 'string' && range ? range : '*';
                }
            }
        }
    }
    return requires;
}

/** A problem of a script found by `check_script`, at its place in the source (lines and columns from 1). */
interface ScriptProblem {
    severity: 'error' | 'warning';
    line: number;
    column: number;
    message: string;
    sourceLine: string;
    approximate?: true;
}

/** Time limit of a regular expression of `get_logs` (ms) */
const LOG_REGEXP_TIMEOUT = 1000;

/**
 * Test many texts with a regular expression, all in one go with a time limit: `node:vm` can stop it.
 *
 * @param pattern the regular expression, without the flags `g` and `y`
 * @param texts the texts to test
 * @returns for every text whether it matches
 */
function testWithTimeout(pattern: RegExp, texts: string[]): boolean[] {
    try {
        return runInNewContext(
            'texts.map(text => pattern.test(text))',
            { pattern, texts },
            { timeout: LOG_REGEXP_TIMEOUT },
        ) as boolean[];
    } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
            throw new Error(
                `The regular expression ${pattern} takes too long and was stopped after ${LOG_REGEXP_TIMEOUT} ms. ` +
                    'Use a simpler one without nested repetitions, or a plain text.',
            );
        }
        throw e;
    }
}

/**
 * Check the syntax of a JavaScript like the javascript adapter compiles it: wrapped into an async function, so that
 * `await` is allowed at the top level. Only compiled, never run. For javascript adapters without `checkScript`.
 *
 * @param source the source of the script
 */
function checkJavaScriptSyntax(source: string): ScriptProblem[] {
    try {
        new Script(`(async () => {\n${source}\n})();`, { filename: 'check.js' });
        return [];
    } catch (err: unknown) {
        // The stack starts with "check.js:<line>", the line and a "^" under the column; the wrapper adds a line before
        const sourceLines = source.split('\n');
        const stack = String((err as Error)?.stack || '').split('\n');
        const found = stack[0]?.match(/^check\.js:(\d+)$/);
        const caret = stack[2]?.indexOf('^') ?? -1;
        let line = found ? parseInt(found[1], 10) - 1 : 1;
        let column = caret >= 0 ? caret + 1 : 1;
        let message = (err as Error)?.message || String(err);
        if (line < 1) {
            line = 1;
            column = 1;
        } else if (line > sourceLines.length) {
            line = sourceLines.length;
            column = sourceLines[line - 1].length + 1;
            message = `Unexpected end of the script: a "{", "(", "[" or string is not closed (${message})`;
        }
        return [{ severity: 'error', line, column, message, sourceLine: sourceLines[line - 1] ?? '' }];
    }
}
/** What `diagnose` checks. `orphans` reads every state, so it is only checked when asked for. */
const DIAGNOSIS_SCOPES = [
    'instances',
    'devices',
    'aliases',
    'scripts',
    'enums',
    'custom',
    'hosts',
    'backup',
    'notifications',
    'logs',
    'security',
    'orphans',
] as const;
type DiagnosisScope = (typeof DIAGNOSIS_SCOPES)[number];

/** A problem found by `diagnose` */
interface Finding {
    severity: 'error' | 'warning' | 'info';
    scope: DiagnosisScope;
    /** The object, instance or host it is about */
    id?: string;
    message: string;
    /** More details, e.g. the last log line */
    details?: string;
}

/** Roles of the states that are true when a device cannot be reached */
const UNREACH_ROLES = ['indicator.maintenance.unreach', 'indicator.unreach'];
/** Roles of the states that are false when a device cannot be reached (e.g. `available` of zigbee, `online` of shelly) */
const REACHABLE_ROLES = ['indicator.reachable'];
/** Roles of the states that tell that the battery of a device is low */
const LOWBAT_ROLES = ['indicator.maintenance.lowbat', 'indicator.lowbat'];
/** `explain_state` looks this many minutes before and after the time */
const EXPLAIN_MINUTES = 30;
/** `explain_state` returns at most this many values of the history, the ones closest to the time */
const EXPLAIN_MAX_CHANGES = 100;
/** `explain_state` returns at most this many log lines, the ones closest to the time */
const EXPLAIN_MAX_LOGS = 40;
/** `explain_state` returns at most this many places where the ID is used */
const EXPLAIN_MAX_USAGES = 30;
/** A command (ack=false) to a device that is not confirmed (ack=true) within this time is reported */
const EXPLAIN_CONFIRM_SECONDS = 30;
/** The instances of the adapters that keep the history of states */
const HISTORY_INSTANCE = /^(history|sql|influxdb)\.\d+$/;
/** An ioBroker backup older than this is reported */
const BACKUP_MAX_AGE_DAYS = 7;
/** Errors in the log of this many last hours are reported */
const LOG_ERROR_HOURS = 24;
/** A host that uses more of its memory is reported */
const MEMORY_WARNING_PERCENT = 90;
/** Free disk space below this share is reported, if the host has no `diskWarning` */
const DEFAULT_DISK_WARNING_PERCENT = 5;
/** A certificate that expires within this many days is reported */
const CERTIFICATE_WARNING_DAYS = 14;
/** The password js-controller gives the user `admin` at the installation */
const DEFAULT_ADMIN_PASSWORD = 'iobroker';
/** How many names a finding of the security check lists at most */
const SECURITY_LIST_COUNT = 10;

/** What `replace_id` changes, grouped by object or file, and what it leaves */
interface ReplacementPlan {
    id: string;
    newId: string;
    children: boolean;
    newIdExists: boolean;
    search: IdSearch;
    changes: { scope: UsageScope; id: string; places: Usage[] }[];
    notReplaced: (Usage & { reason: string })[];
    failed?: { scope: UsageScope; id: string; error: string }[];
}

/** Loose view over an object's `common` for cross-type metadata access. */
type AnyCommon = {
    name?: ioBroker.StringOrTranslated;
    color?: string;
    icon?: string;
    type?: ioBroker.CommonType;
    role?: string;
    unit?: string;
    min?: number;
    max?: number;
    step?: number;
    members?: string[];
};

interface EnumItem {
    id: string;
    name: ioBroker.StringOrTranslated;
    type: ioBroker.ObjectType;
    color?: string;
    icon?: string;
    stateType?: ioBroker.CommonType;
    role?: string;
    unit?: string;
    min?: number;
    max?: number;
    step?: number;
}
interface EnumResponse {
    id: string;
    name: ioBroker.StringOrTranslated;
    color?: string;
    icon?: string;
    items: EnumItem[];
}

/**
 * MCP (Model Context Protocol) server for ioBroker.
 *
 * Exposes ioBroker functionality as MCP tools over the "Streamable HTTP" transport
 * (POST/GET/DELETE on `/mcp`). Each client session gets its own SDK server instance
 * and transport, tracked by the `Mcp-Session-Id` header.
 */
/** Per-session context: its transport, SDK server and the set of subscribed resource URIs. */
interface SessionContext {
    transport: StreamableHTTPServerTransport;
    server: McpSdkServer;
    /** Canonical ioBroker URIs this session subscribed to (e.g. iobstate://id, iobobject://id, ioblog://all). */
    subscriptions: Set<string>;
    /** The ioBroker user that opened the session; all its requests run with this user's permissions. */
    user: `system.user.${string}`;
    /** When the last request of the session started or ended (ms), for {@link SESSION_IDLE_TIMEOUT}. */
    lastActivity: number;
    /** Requests of the session that are still open, e.g. the event stream (GET) or a long tool call. */
    openRequests: number;
    /** The MCP client as it introduced itself in `initialize`: `title` or `name` of its `clientInfo` */
    client: string;
    /** The version of the MCP client from `clientInfo` */
    clientVersion?: string;
    /** When the session was opened (ms) */
    since: number;
    /** When the client last accessed ioBroker, see {@link ACCESS_METHODS} (ms); null if not yet */
    lastRequest: number | null;
}

/**
 * An open session as written to the state `<prefix>.clients` (JSON array), see the option `activityStates`
 * of {@link McpServer}.
 */
export interface McpClientInfo {
    /** The ioBroker user of the session, without `system.user.`, e.g. `admin` */
    user: string;
    /** The MCP client as it introduced itself, e.g. `claude-ai` or `Claude Code` */
    client: string;
    /** The version of the MCP client, if it gave one */
    version?: string;
    /** When the session was opened (ms) */
    since: number;
    /** When the client last called a tool, read or subscribed a resource or got a prompt (ms); null if not yet */
    lastRequest: number | null;
}

/**
 * A session without an open request is closed after this time without requests (ms). Many clients never end
 * their sessions with DELETE; each session holds its own SDK server with all tools (about 0.5 MB), so without
 * this the memory grows with every new session. A client that comes back gets `404` and starts a new session.
 */
const SESSION_IDLE_TIMEOUT = 60 * 60_000;

/**
 * The requests that access ioBroker and so count for `lastRequest`. Not the ones every client sends on its own
 * when it connects or stays connected (`initialize`, `tools/list`, `ping`, notifications): Claude Code, for
 * example, connects to all its MCP servers at its start, whether it uses them or not.
 */
const ACCESS_METHODS = new Set(['tools/call', 'resources/read', 'resources/subscribe', 'prompts/get']);

/** The activity states are written at most this often (ms); opening and closing a session are written at once. */
const ACTIVITY_WRITE_INTERVAL = 10_000;

/** URI prefix for the (non-standard, ioBroker-specific) log stream resource. */
const LOG_URI_PREFIX = 'ioblog://';
/** How many recent log lines to keep for `ioblog://` resource reads. */
const LOG_BUFFER_SIZE = 200;
/**
 * Default maximum number of file bytes a single `read_file` call returns.
 * MCP clients (e.g. Claude.ai / Claude Desktop) reject tool results above 1 MiB; the content is embedded in a
 * JSON string (escaping) or base64 (+33%), so 512 KiB of raw data keeps the wrapped result safely below that cap.
 */
const DEFAULT_MAX_READ_BYTES = 512 * 1024;
/** Default time `install_package` waits for the installation to finish (seconds). */
const DEFAULT_INSTALL_TIMEOUT = 300;
/** How many output lines of an installation are returned to the client. */
const INSTALL_OUTPUT_LINES = 100;
/** Default time `install_package` waits for the restarted instances to come up (seconds). */
const DEFAULT_START_TIMEOUT = 20;
/** How many log lines of a restarted instance `install_package` returns. */
const START_LOG_LINES = 10;
/** A log whose newest line is older than this (ms) gets a hint that it may no longer be written. */
const STALE_LOG_AGE = 30 * 60_000;
/** What `storage_usage` measures; "history" makes the history adapters count all their values */
const STORAGE_SCOPES = ['objects', 'states', 'history'] as const;
type StorageScope = (typeof STORAGE_SCOPES)[number];
/** How many of the largest `storage_usage` lists by default */
const STORAGE_TOP = 20;
/** The instances of the history adapters `storage_usage` asks */
const STORAGE_HISTORY = /^(history|sql|influxdb)\.\d+$/;
/** How long a history adapter may count its values (ms): less than MCP clients wait for an answer */
const HISTORY_STATISTICS_TIMEOUT = 50_000;
/** The backups of backitup */
const BACKUP_TYPES = ['iobroker', 'ccu'] as const;
type BackupType = (typeof BACKUP_TYPES)[number];
/** `list_backups` lists at most this many runs, and files per storage and type */
const BACKUP_LIST_COUNT = 20;
/** How long backitup may take to list the stored backups (ms); it asks every storage */
const BACKUP_LIST_TIMEOUT = 50_000;
/** `searchLogs` of js-controller returns at most this many entries. */
const SEARCH_LOGS_MAX_ROWS = 5000;
/** The first js-controller with the host command `searchLogs` (feature `CONTROLLER_SEARCH_LOGS`). */
const SEARCH_LOGS_VERSION = '8.0.0-beta.0';
/** How long `get_logs` waits for `searchLogs`, which may have to unpack several rotated files (ms). */
const SEARCH_LOGS_TIMEOUT = 30_000;
/** Log levels from the least to the most severe, like js-controller. */
const LOG_LEVELS = ['silly', 'debug', 'info', 'warn', 'error'];
/** Longest regular expression `get_logs` takes as `search` */
const LOG_REGEXP_LENGTH = 1000;
/** Longest message of a log entry (characters): `write_log` takes no longer one, `get_logs` cuts longer ones */
const LOG_MESSAGE_LENGTH = 10_000;
/** The filters of `get_logs`. */
interface LogFilter {
    level?: string[];
    from_ts?: number;
    to_ts?: number;
    limit?: number;
    adapter?: string;
    search?: string;
}
/** What `get_logs` tells about the rotated log files (`rotatedFiles`). */
interface RotatedInfo {
    searched: boolean;
    files?: number;
    truncated?: boolean;
    oldestTs?: number | null;
    logsFrom?: number;
    hint?: string;
}
/** The result of searching the rotated log files. */
interface RotatedSearch {
    entries?: LogEntry[];
    info: RotatedInfo;
    /** From this time on the entries are complete */
    completeFrom?: number;
    maxRows?: number;
    exact?: boolean;
}
/** A parsed entry of the host log. */
interface LogEntry {
    ts: number;
    level: string;
    source: string;
    message: string;
}
/** The "everyone" read bit of an ioBroker ACL; the group and owner bits are shifted by 4 and 8. */
const ACL_READ = 0x4;
/** The "everyone" write bit of an ioBroker ACL; the group and owner bits are shifted by 4 and 8. */
const ACL_WRITE = 0x2;

/**
 * Maximum size of a tool result. MCP clients (Claude.ai / Claude Desktop / Claude Code) reject results above
 * 1 MiB, measured on the JSON-RPC message, in which the result text is escaped once more.
 */
const MAX_RESULT_BYTES = 900 * 1024;
/** How long a download or upload link stays valid (ms). */
const TRANSFER_TTL = 15 * 60_000;
/** Largest file that can be uploaded through a link. */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/**
 * Largest .tgz that `install_package` sends along with the command to a host. It travels base64-encoded (+33 %) in
 * one message through the states database. Redis disconnects a pub/sub client whose pending output reaches 32 MB
 * (`client-output-buffer-limit pubsub`, counted in the allocator's size classes, so a message of about 30 MB is
 * already too much) and the message is lost.
 */
const MAX_CMD_FILE_BYTES = 16 * 1024 * 1024;

/** Size of a text inside the JSON-RPC message, where it is escaped once more. */
function wireSize(text: string): number {
    return Buffer.byteLength(JSON.stringify(text));
}

/** SHA-256 of a file content as hex. */
function sha256Of(data: Buffer | string): string {
    return createHash('sha256').update(data).digest('hex');
}

/** A part of a list that fits into a tool result. */
interface Page<T> {
    items: T[];
    total: number;
    offset: number;
    nextOffset?: number;
    truncated: boolean;
}

/**
 * Take the items from `offset` on, as many as fit into a tool result next to the rest of the answer.
 * With `fromEnd`, the last items are kept instead (the newest log lines).
 */
function fitItems<T>(all: T[], offset = 0, fromEnd = false): Page<T> {
    const budget = MAX_RESULT_BYTES - 16 * 1024;
    const items = all.slice(offset);
    let size = 0;
    let count = 0;
    while (count < items.length) {
        const item = items[fromEnd ? items.length - 1 - count : count];
        size += wireSize(JSON.stringify(item)) + 1;
        if (size > budget) {
            break;
        }
        count++;
    }
    if (count === items.length) {
        return { items, total: all.length, offset, truncated: false };
    }
    return fromEnd
        ? { items: items.slice(items.length - count), total: all.length, offset, truncated: true }
        : { items: items.slice(0, count), total: all.length, offset, nextOffset: offset + count, truncated: true };
}

/** A download or upload link, see `McpServer.createTransfer`. */
interface Transfer {
    kind: 'download' | 'upload';
    /** File name as the client gave or gets it */
    name: string;
    /** The temporary file */
    file: string;
    contentType: string;
    /** When the link expires (ms) */
    expires: number;
    /** Size in bytes; undefined for an upload link that was not used yet */
    size?: number;
    /** The user that created the link; only this user can use an upload in a tool */
    user: `system.user.${string}`;
}

/** A running `cmdExec` on a host, started by `install_package`. */
interface CmdSession {
    /** Collected stdout/stderr lines, in the order they arrived */
    output: string[];
    /** Called with the exit code once the host reports `cmdExit` */
    onExit: (exitCode: number) => void;
}

/**
 * Extract the adapter name from an install source, like `iobroker.admin-7.8.6.tgz`,
 * `ioBroker/ioBroker.admin#main`, `iobroker.admin@7.8.6` or `admin`. Same rules as in ioBroker.admin.
 */
function extractAdapterName(source: string): string | null {
    // cut off the query string and the anchor, like in `.../ioBroker.xyz/tarball/main?token=1`
    const url = source.trim().split('?')[0].split('#')[0];

    const packed = url.match(/iobroker\.([a-z\d][a-z\d_-]*?)-\d+\.\d+\.\d+[^/\\]*\.tgz$/i);
    if (packed) {
        return packed[1].toLowerCase();
    }
    const named = url.match(/iobroker\.([a-z\d][a-z\d_-]*)/i);
    if (named) {
        return named[1].toLowerCase();
    }
    if (/^[a-z\d][a-z\d_-]*$/i.test(url)) {
        return url.toLowerCase();
    }
    return null;
}

/**
 * Compare two versions like `3.9.0` and `3.10.0-alpha.1`: > 0 if `a` is newer, < 0 if `b` is newer.
 * A pre-release is older than the release with the same numbers.
 */
function compareVersions(a: string, b: string): number {
    const [mainA, preA] = (a || '0').split('-', 2);
    const [mainB, preB] = (b || '0').split('-', 2);
    const partsA = mainA.split('.').map(part => parseInt(part, 10) || 0);
    const partsB = mainB.split('.').map(part => parseInt(part, 10) || 0);
    for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
        const diff = (partsA[i] || 0) - (partsB[i] || 0);
        if (diff) {
            return diff;
        }
    }
    if (preA === preB) {
        return 0;
    }
    if (!preA || !preB) {
        return preA ? -1 : 1;
    }
    return preA.localeCompare(preB, undefined, { numeric: true });
}

export default class McpServer {
    private readonly adapter: ioBroker.Adapter;
    /** The Express app we attach routes to. Undefined in embedded in-process mode (no HTTP). */
    private readonly app?: Express;
    /** Active sessions keyed by session id. */
    private readonly sessions: Record<string, SessionContext> = {};
    /** Closes the idle sessions, started with the first session. */
    private sessionTimer?: NodeJS.Timeout;
    /**
     * Where the sessions and the last access are reported: `<prefix>.sessions`, `<prefix>.lastRequest` and
     * `<prefix>.clients`. Undefined: not reported, e.g. in embedded in-process mode.
     */
    private readonly activityPrefix?: string;
    /** The pending write of the activity states. */
    private activityTimer?: NodeJS.Timeout;
    /** When the activity states were written last (ms). */
    private activityWritten = 0;
    /** When any client last accessed ioBroker (ms), see {@link ACCESS_METHODS}. */
    private lastRequest?: number;
    /** The value of {@link lastRequest} that was written last. */
    private lastRequestWritten?: number;
    /** The writes of the activity states, one after the other; starts with the creation of their objects. */
    private activityQueue: Promise<void> = Promise.resolve();
    /** Set by {@link unload}: closing the sessions must not write the states any more. */
    private unloaded = false;
    /** Ref-count of adapter-level subscriptions across all sessions, keyed by "<type>:<address>" or "log". */
    private readonly subscriptionCounts: Record<string, number> = {};
    /** Recent log lines kept for `ioblog://` resource reads (filled while there are log subscribers). */
    private readonly logBuffer: ioBroker.LogMessage[] = [];
    /** Tools turned off in the settings (`disabledTools`) */
    private readonly disabledTools: Set<string>;
    /** The tools of every server created by {@link createServer}, for {@link hideToolsWithoutRights}. */
    private readonly registeredTools = new WeakMap<McpSdkServer, Map<string, RegisteredTool>>();
    private config: McpConfig;
    private readonly extension: boolean;
    private readonly routerPrefix: string;
    /** The ioBroker user whose permissions MCP requests run with when no user is logged in. */
    private readonly defaultUser: `system.user.${string}`;
    /** The user of the MCP request being processed, set by {@link runAs} for each HTTP request. */
    private readonly requestUser = new AsyncLocalStorage<`system.user.${string}`>();
    /** Default language used to localize device/room/function names. */
    private readonly language: ioBroker.Languages;
    /**
     * Whether this instance has to authenticate incoming MCP requests itself. True only in standalone
     * mode with authentication enabled; as a web extension the host `web` adapter guards the routes.
     */
    private readonly authRequired: boolean;
    /**
     * Whether *we* run the OAuth2 authorization server (login and consent pages, token issuance).
     * Standalone mode only — as a web extension the host `web` instance owns those endpoints.
     */
    private readonly oauthProvider: boolean;
    /**
     * Whether the MCP endpoint is an OAuth-protected resource: we publish its metadata (RFC 9728),
     * point clients at the authorization server in the `401`, and reject tokens minted for something
     * else. True in standalone mode and as a web extension alike.
     */
    private readonly oauthResource: boolean;
    /** OAuth2 login/token server, created only when {@link authRequired} is true. */
    private oauth2?: OAuth2Model;
    /** Installations started by `install_package`, keyed by the `cmdExec` session id. */
    private readonly cmdSessions = new Map<string, CmdSession>();
    /** Path of the MCP endpoint, e.g. `/mcp`. */
    private readonly mcpPath: string;
    /**
     * Whether tools may hand out download/upload links (`<mcp>/transfer/<token>`). Needs our own HTTP
     * routes; not as a web extension with authentication, where the web adapter asks for a login first.
     */
    private readonly linksAvailable: boolean;
    /** Why links are not available, for the answer of the tools. */
    private readonly linksUnavailableReason: string;
    /** Active download and upload links, keyed by their token. */
    private readonly transfers = new Map<string, Transfer>();
    /** Temporary folder for the files of the links, created on first use. */
    private transferDir?: string;
    private transferTimer?: NodeJS.Timeout;
    /** `ts` of the last object this server wrote */
    private lastWrittenTs = 0;

    constructor(
        server: HttpServer | HttpsServer | null,
        // The permission toggles are explicit overrides for embedded mode (see `McpPermissions`)
        webSettings: {
            // `secure`/`port`/`auth` are accepted for backwards compatibility but not read here;
            // the HTTP specifics come from the adapter config. `defaultUser` accepts a plain user
            // name or a fully qualified `system.user.*` id — it is normalized below either way.
            secure?: boolean;
            port?: number | string;
            defaultUser?: string;
            auth?: boolean;
            language?: ioBroker.Languages;
            /**
             * Where to report the open sessions and the last access of a client: `<prefix>.sessions`,
             * `<prefix>.lastRequest` and `<prefix>.clients`, e.g. `admin.0.info.mcp`; `false` for nowhere. Default:
             * `info` of the mcp instance, e.g. `mcp.0.info`, also as a web extension. Only with an HTTP endpoint.
             */
            activityStates?: string | false;
            /** Notes of the administrator about the installation; overrides `installationNotes` of the config. */
            installationNotes?: string;
        } & Partial<McpPermissions>,
        adapter: ioBroker.Adapter,
        instanceSettings: ioBroker.InstanceObject | null,
        app?: Express,
    ) {
        this.app = app;
        this.adapter = adapter;
        if (app) {
            this.activityPrefix = McpServer.getActivityPrefix(webSettings.activityStates, adapter, instanceSettings);
        }
        // Clone the source config so we never mutate the host adapter's config object — important in
        // embedded in-process mode, where `adapter` is a foreign adapter (e.g. admin), not mcp itself.
        this.config = {
            ...((instanceSettings ? instanceSettings.native : adapter.config) as McpConfig),
        };
        this.extension = !!instanceSettings;
        this.routerPrefix = this.extension ? `/${WEB_EXTENSION_PREFIX}` : '/';
        // In standalone mode this is `/mcp`; as a web extension we own the `/<adapter>/` namespace
        // (e.g. `/mcp/`) within the shared web server, and strip the trailing slash so the route
        // matches both `/mcp` and `/mcp/` (Express, non-strict).
        this.mcpPath = this.extension ? this.routerPrefix.replace(/\/$/, '') : '/mcp';

        // Determine the ioBroker user whose permissions unauthenticated MCP requests run with.
        // As a web extension the host `web` instance decides about authentication, so its default
        // user wins there; otherwise prefer this adapter's own setting. Finally fall back to "admin".
        const rawUser =
            (this.extension
                ? webSettings.defaultUser || this.config.defaultUser
                : this.config.defaultUser || webSettings.defaultUser) || 'admin';
        this.defaultUser = McpServer.toUserId(rawUser);
        this.config.defaultUser = this.defaultUser;
        this.language = webSettings.language || 'en';

        // Embedded callers may set the permission toggles explicitly (they don't read the mcp config).
        for (const key of PERMISSION_KEYS) {
            if (webSettings[key] !== undefined) {
                (this.config as Partial<McpPermissions>)[key] = webSettings[key] as any;
            }
        }
        // Permission toggles: state writes are allowed by default, everything that changes the
        // system (objects, instances, adapters, packages, scripts, messages) is not.
        this.config.allowSetState = this.config.allowSetState !== false;
        this.config.allowObjectChange = this.config.allowObjectChange === true;
        this.config.allowInstanceControl = this.config.allowInstanceControl === true;
        this.config.allowAdapterManagement = this.config.allowAdapterManagement === true;
        this.config.allowPackageInstall = this.config.allowPackageInstall === true;
        this.config.allowScriptChange = this.config.allowScriptChange === true;
        this.config.sendToAllowlist = (this.config.sendToAllowlist || '').trim();
        // Confirmations via elicitation are on unless turned off explicitly
        this.config.confirmDangerous = this.config.confirmDangerous !== false;
        this.config.transferLinks = this.config.transferLinks !== false;
        const notes = String(webSettings.installationNotes ?? this.config.installationNotes ?? '').trim();
        if (notes.length > MAX_INSTALLATION_NOTES) {
            adapter.log.warn(
                `The installation notes have ${notes.length} characters, only the first ${MAX_INSTALLATION_NOTES} are used`,
            );
        }
        this.config.installationNotes = notes.slice(0, MAX_INSTALLATION_NOTES);
        this.config.readOnly = this.config.readOnly === true;
        const disabled = this.config.disabledTools;
        this.disabledTools = new Set(
            (Array.isArray(disabled) ? disabled : String(disabled || '').split(/[\s,;]+/))
                .map(name => String(name).trim())
                .filter(Boolean),
        );
        for (const [name, offered] of Object.entries(this.config.tools || {})) {
            if (offered === false) {
                this.disabledTools.add(name);
            }
        }
        if (this.disabledTools.size) {
            adapter.log.debug(`MCP tools turned off in the settings: ${[...this.disabledTools].join(', ')}`);
        }
        if (!this.app) {
            this.linksUnavailableReason = 'Links need the HTTP server of MCP, they are not available in this mode';
        } else if (!this.config.transferLinks) {
            this.linksUnavailableReason =
                'Links are turned off in the MCP adapter settings ("Allow download/upload links")';
        } else if (this.extension && webSettings.auth) {
            this.linksUnavailableReason =
                'Links are not available as a web extension with authentication enabled in the web adapter';
        } else {
            this.linksUnavailableReason = '';
        }
        this.linksAvailable = !this.linksUnavailableReason;
        if (this.linksAvailable) {
            this.removeStaleTransferDirs();
        }
        // State writes are declared destructive unless turned off explicitly
        this.config.setStateDestructive = this.config.setStateDestructive !== false;

        // Authentication is enforced by us only when we run standalone (we own the Express app) and
        // the user turned it on. As a web extension (`this.extension`) the host `web` adapter already
        // authenticates every request before it reaches our routes, and in embedded in-process mode
        // there is no HTTP layer at all (`this.app` is undefined).
        this.authRequired = !this.extension && !!this.app && !!this.config.auth;
        // We run the authorization server ourselves only when we own the Express app — it needs
        // `/oauth/*` and `/.well-known/oauth-authorization-server` at the origin root.
        this.oauthProvider = this.authRequired && !!this.config.oauth;
        // We act as an OAuth-protected resource in both HTTP modes: standalone on top of our own
        // authorization server, and as a web extension on top of the host `web` instance's one. In
        // both cases we publish the resource metadata for our endpoint and verify the audience.
        this.oauthResource = !!this.app && !!this.config.oauth && (this.authRequired || this.extension);
        if (this.config.oauth && !this.oauthResource && !!this.app) {
            this.adapter.log.warn(
                'OAuth is configured but ignored: it requires "Enable Authentication" in standalone mode',
            );
        }
        if (this.oauthResource && this.extension) {
            this.adapter.log.info(
                'MCP OAuth as a web extension: the host "web" instance provides the authorization server, ' +
                    'so OAuth must be enabled there as well',
            );
        }

        // Receive ioBroker log messages (only forwarded once a session subscribes via requireLog).
        this.adapter.on('log', this.onLog);
        if (this.config.allowPackageInstall || this.config.allowAdapterManagement) {
            // The host reports the progress of `cmdExec` (install_package etc.) as messages to this instance
            this.adapter.on('message', this.onMessage);
        }

        // Wire HTTP routes only when we own/share an Express app. In embedded in-process mode (no app)
        // the server is reached over an in-memory transport instead, see createInProcessServer().
        this.initRoutes();

        if (this.activityPrefix) {
            this.activityQueue = this.createActivityStates(this.activityPrefix);
            // After a restart no session is open any more
            this.scheduleActivityWrite(true);
        }
    }

    /**
     * Where to report the sessions and the last access: the prefix given by the host, otherwise `info` of the mcp
     * instance - the one whose settings a web extension gets, or the adapter itself in standalone mode.
     *
     * @param option the option `activityStates` of the host
     * @param adapter the adapter this server runs in
     * @param instanceSettings the mcp instance object as a web extension, otherwise null
     */
    private static getActivityPrefix(
        option: string | false | undefined,
        adapter: ioBroker.Adapter,
        instanceSettings: ioBroker.InstanceObject | null,
    ): string | undefined {
        if (option !== undefined) {
            return option || undefined;
        }
        if (!instanceSettings) {
            return `${adapter.namespace}.info`;
        }
        // admin passes a made-up instance object without an instance number for its own endpoint
        const instance = instanceSettings._id?.match(/^system\.adapter\.([^.]+\.\d+)$/);
        return instance ? `${instance[1]}.info` : undefined;
    }

    /**
     * Create the objects of the activity states if they are missing. As a web extension they belong to the mcp
     * instance, not to the web instance this server runs in.
     *
     * @param prefix the ID of the channel of the states
     */
    private async createActivityStates(prefix: string): Promise<void> {
        const states: Record<string, ioBroker.StateCommon> = {
            sessions: {
                name: 'Open MCP sessions',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
                def: 0,
            },
            lastRequest: {
                name: 'Last access of an MCP client (tool call, resource or prompt)',
                type: 'number',
                role: 'date',
                read: true,
                write: false,
            },
            clients: {
                name: 'Open MCP sessions: user, client and last access',
                type: 'string',
                role: 'json',
                read: true,
                write: false,
                def: '[]',
            },
        };
        try {
            await this.adapter.setForeignObjectNotExistsAsync(prefix, {
                type: 'channel',
                common: { name: 'MCP server' },
                native: {},
            });
            for (const [name, common] of Object.entries(states)) {
                await this.adapter.setForeignObjectNotExistsAsync(`${prefix}.${name}`, {
                    type: 'state',
                    common,
                    native: {},
                });
            }
        } catch (e) {
            this.adapter.log.warn(`Cannot create the MCP activity states in ${prefix}: ${e}`);
        }
    }

    /**
     * Write the activity states: at once for an opened or closed session, otherwise at most every
     * {@link ACTIVITY_WRITE_INTERVAL}, so that a client calling many tools does not write a state for each call.
     *
     * @param immediate write without waiting for the interval
     */
    private scheduleActivityWrite(immediate = false): void {
        if (!this.activityPrefix || this.unloaded) {
            return;
        }
        if (this.activityTimer) {
            if (!immediate) {
                // The pending write takes the newest values
                return;
            }
            clearTimeout(this.activityTimer);
        }
        const delay = immediate ? 0 : Math.max(0, this.activityWritten + ACTIVITY_WRITE_INTERVAL - Date.now());
        this.activityTimer = setTimeout(() => {
            this.activityTimer = undefined;
            // One write after the other, so that an older one cannot overwrite a newer one
            this.activityQueue = this.activityQueue.then(() => this.writeActivity());
        }, delay);
        this.activityTimer.unref?.();
    }

    /** Write the open sessions and the last access to the activity states. */
    private async writeActivity(): Promise<void> {
        const prefix = this.activityPrefix;
        if (!prefix || this.unloaded) {
            return;
        }
        this.activityWritten = Date.now();
        const sessions = Object.values(this.sessions);
        const clients: McpClientInfo[] = sessions.map(session => ({
            user: session.user.replace(/^system\.user\./, ''),
            client: session.client,
            ...(session.clientVersion ? { version: session.clientVersion } : {}),
            since: session.since,
            lastRequest: session.lastRequest,
        }));
        const values: [string, number | string][] = [
            ['sessions', sessions.length],
            ['clients', JSON.stringify(clients)],
        ];
        if (this.lastRequest !== undefined && this.lastRequest !== this.lastRequestWritten) {
            this.lastRequestWritten = this.lastRequest;
            values.push(['lastRequest', this.lastRequest]);
        }
        try {
            for (const [name, value] of values) {
                // unload() has written the final values meanwhile
                if (this.unloaded) {
                    return;
                }
                await this.adapter.setForeignStateAsync(`${prefix}.${name}`, value, true);
            }
        } catch (e) {
            this.adapter.log.debug(`Cannot write the MCP activity states in ${prefix}: ${e}`);
        }
    }

    /**
     * Note the time if the client accesses ioBroker with this request, see {@link ACCESS_METHODS}.
     *
     * @param session the session of the request
     * @param body the JSON-RPC message or batch of messages of the request
     */
    private noteAccess(session: SessionContext, body: unknown): void {
        const messages: unknown[] = Array.isArray(body) ? body : [body];
        const access = messages.some(
            message =>
                !!message &&
                typeof message === 'object' &&
                ACCESS_METHODS.has((message as { method?: unknown }).method as string),
        );
        if (access) {
            session.lastRequest = Date.now();
            this.lastRequest = session.lastRequest;
            this.scheduleActivityWrite();
        }
    }

    /**
     * Build a fresh MCP SDK server with all ioBroker tools registered, ready to be connected to an
     * arbitrary transport. Used for in-process embedding (e.g. by ioBroker.admin) over an
     * InMemoryTransport, where there is no HTTP server/session layer. The caller owns the lifecycle
     * of the returned server (connect it to a transport, and `close()` it when done). Call
     * {@link hideToolsWithoutRights} before connecting it to offer only the tools the user may use.
     */
    createInProcessServer(): McpSdkServer {
        return this.createServer(new Set<string>());
    }

    /**
     * Do not offer the tools the user cannot use, because its groups lack a general right the tool needs (e.g.
     * `install_package` without "execute"), so the client does not try them in vain. Administrators get all
     * tools. The rights are read once, before the server is connected: changed rights apply to new sessions,
     * and every call is checked anyway.
     *
     * @param server a server returned by {@link createInProcessServer}
     * @param user the ioBroker user of the session (default: the configured default user)
     * @returns the names of the hidden tools
     */
    async hideToolsWithoutRights(
        server: McpSdkServer,
        user: `system.user.${string}` = this.defaultUser,
    ): Promise<string[]> {
        const tools = this.registeredTools.get(server);
        if (!tools || user === 'system.user.admin') {
            return [];
        }
        let rights: Rights;
        try {
            rights = await this.adapter.calculatePermissionsAsync(user, []);
        } catch (e) {
            this.adapter.log.warn(
                `Cannot read the rights of ${user}, all tools are offered: ${e instanceof Error ? e.message : e}`,
            );
            return [];
        }
        if (rights.groups?.includes('system.group.administrator')) {
            return [];
        }
        const hidden: string[] = [];
        for (const [name, tool] of tools) {
            if (TOOL_RIGHTS[name] && !TOOL_RIGHTS[name](rights)) {
                tool.disable();
                hidden.push(name);
            }
        }
        if (hidden.length) {
            this.adapter.log.debug(`MCP tools not offered to ${user} for lack of rights: ${hidden.join(', ')}`);
        }
        return hidden;
    }

    /**
     * Convenience factory for embedding the MCP server inside another adapter's process (no HTTP).
     * The returned instance is not wired to any Express app; obtain a tool server via
     * {@link createInProcessServer} and connect it to an in-memory transport.
     *
     * @param options embedding options (host adapter, default user, language, permission toggles)
     * @param options.adapter The host adapter into which the MCP server is embedded. Used for receiving state/object changes and logs, and for performing actions with the host adapter's permissions.
     * @param options.defaultUser Default user
     * @param options.language Language
     */
    static createEmbedded(
        options: {
            adapter: ioBroker.Adapter;
            defaultUser?: `system.user.${string}`;
            language?: ioBroker.Languages;
            installationNotes?: string;
        } & Partial<McpPermissions>,
    ): McpServer {
        const { adapter, ...settings } = options;
        return new McpServer(null, { secure: false, port: 0, ...settings }, adapter, null);
    }

    private initRoutes(): void {
        const app = this.app;
        if (!app) {
            // Embedded in-process mode: no HTTP transport, so there is nothing to route.
            return;
        }
        const mcpPath = this.mcpPath;
        // The MCP transport needs a parsed JSON body; apply the parser per-route so we never
        // touch the body handling of the web adapter or other extensions when running embedded.
        const jsonParser = express.json({ limit: '4mb' });

        // Health endpoint inside our own namespace (`/status` standalone, `/mcp/status` embedded).
        app.get(`${this.routerPrefix}status`, (_req: Request, res: Response) => {
            res.json({
                status: 'ok',
                uptime: process.uptime(),
                timestamp: Date.now(),
                sessions: Object.keys(this.sessions).length,
                lastRequest: this.lastRequest ?? null,
            });
        });

        // Global middleware and root/info endpoints only when we own the whole app (standalone).
        // As an extension these would collide with the web adapter's own routes.
        if (!this.extension) {
            app.use((req: Request, _res: Response, next: NextFunction) => {
                // The token of a transfer link is a credential, so it does not go into the log
                const url = req.url.replace(/\/transfer\/[^/?]+/, '/transfer/***');
                this.adapter.log.debug(`${req.method} ${url} from ${req.ip}`);
                next();
            });

            app.get('/', (_req: Request, res: Response) => {
                res.json({
                    name: 'ioBroker MCP Server',
                    version: SERVER_VERSION,
                    status: 'running',
                    mcpEndpoint: '/mcp',
                });
            });

            app.get('/api/info', (_req: Request, res: Response) => {
                res.json({
                    adapter: 'mcp',
                    version: SERVER_VERSION,
                    secure: this.config.secure,
                    auth: this.config.auth,
                });
            });
        }

        // --- Authentication (standalone mode only) ---
        // As a web extension the host `web` adapter owns authentication for every route (ours
        // included), so installing a second OAuth2 server here would clash with it. When we run
        // standalone and the user enabled authentication, protect the MCP endpoint with the shared
        // ioBroker OAuth2 login: clients present a Bearer access token (obtained from
        // `POST /oauth/token`), an `access_token` cookie, or HTTP Basic auth (`user:password`).
        if (this.authRequired) {
            // The OAuth2 token endpoint (added by createOAuth2Server) needs its request body parsed.
            // Scope the parser to that path so the MCP transport keeps its own body handling.
            app.use('/oauth/token', express.urlencoded({ extended: false }), express.json());
            // The OAuth2 server only logs the user name of a wrong password; tell which client it was
            app.use(this.logFailedLogin);
            this.oauth2 = createOAuth2Server(this.adapter, {
                app,
                secure: !!this.config.secure,
                // Permit HTTP Basic auth so headless MCP clients can send `user:password` directly,
                // in addition to obtaining a Bearer access token from `POST /oauth/token`.
                noBasicAuth: false,
                // Browser-based login/consent for MCP clients that must not see the user's password.
                authorizationCode: this.oauthProvider,
                baseUrl: this.config.publicUrl || undefined,
                dynamicClientRegistration: this.config.oauthDynamicRegistration !== false,
                productName: 'ioBroker MCP',
            });
            this.adapter.log.info(
                'MCP authentication is enabled: requests to the MCP endpoint must present valid ioBroker credentials',
            );

            if (this.oauthProvider) {
                this.adapter.log.info(
                    'MCP OAuth is enabled: clients can connect through a browser login at /oauth/authorize',
                );
            }
        } else if (!this.extension && !this.config.auth && !isLoopbackBind(this.config.bind)) {
            // Bound to a loopback address, the endpoint is unreachable from the network, so skip the warning
            this.adapter.log.warn(
                'MCP authentication is disabled: the MCP endpoint is reachable without credentials. ' +
                    'Enable "Authentication" in the adapter settings when the port is exposed to untrusted networks.',
            );
        }

        // --- OAuth protected resource metadata (RFC 9728) ---
        // Tells the client which authorization server guards this endpoint. Clients derive the path
        // from the resource path, so `/mcp` is looked up under `/.well-known/oauth-protected-resource/mcp`.
        if (this.oauthResource) {
            const sendResourceMetadata = (req: Request, res: Response): void => {
                const baseUrl = this.getBaseUrl(req);
                res.set('Cache-Control', 'public, max-age=300');
                res.json({
                    resource: `${baseUrl}${mcpPath}`,
                    authorization_servers: [baseUrl],
                    bearer_methods_supported: ['header'],
                    resource_name: 'ioBroker MCP',
                });
            };
            app.get(`/.well-known/oauth-protected-resource${mcpPath}`, sendResourceMetadata);
            if (!this.extension) {
                // Older clients ask for the bare path. Only standalone: as an extension this document
                // describes the whole web server, which is not ours to answer for.
                app.get('/.well-known/oauth-protected-resource', sendResourceMetadata);
            }

            if (!this.config.publicUrl) {
                this.adapter.log.info(
                    'No public URL configured — OAuth discovery URLs are derived from each request. ' +
                        'Set it when this server runs behind a reverse proxy.',
                );
            }
            if (!this.extension && !this.config.secure && !this.config.publicUrl?.startsWith('https://')) {
                this.adapter.log.warn(
                    'MCP OAuth without HTTPS: remote MCP clients refuse plain http:// and will not be able to connect. ' +
                        'Enable SSL or put this server behind an https reverse proxy.',
                );
            }
        }

        // --- MCP Streamable HTTP transport ---
        // When authentication is required, `authGuard` runs first and rejects any request that the
        // OAuth2 `authorize` middleware could not associate with a user. As a web extension the host
        // already did that, but we still guard the endpoint to verify the token's audience.
        const guards: RequestHandler[] = this.authRequired || this.oauthResource ? [this.authGuard] : [];
        app.post(mcpPath, ...guards, jsonParser, (req: Request, res: Response) => {
            void this.handleMcpPost(req, res);
        });
        app.get(mcpPath, ...guards, (req: Request, res: Response) => {
            void this.handleMcpSessionRequest(req, res);
        });
        app.delete(mcpPath, ...guards, (req: Request, res: Response) => {
            void this.handleMcpSessionRequest(req, res);
        });

        // --- Download and upload links (see createTransfer) ---
        // No guards: the random token in the path is the credential. An authenticated MCP session got
        // it from a tool and hands it to a program without MCP access, e.g. curl in a shell.
        if (this.linksAvailable) {
            app.get(`${mcpPath}/transfer/:token`, (req: Request, res: Response) => this.handleDownload(req, res));
            app.put(`${mcpPath}/transfer/:token`, (req: Request, res: Response) => {
                void this.handleUpload(req, res);
            });
            app.post(`${mcpPath}/transfer/:token`, (req: Request, res: Response) => {
                void this.handleUpload(req, res);
            });
        }

        // Catch-all 404 + error handlers only in standalone mode; the web adapter provides its own.
        if (!this.extension) {
            app.use((req: Request, res: Response) => {
                res.status(404).json({ error: 'Not Found', path: req.url });
            });

            app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
                this.adapter.log.error(`Server error: ${err.message}`);
                if (!res.headersSent) {
                    res.status(500).json({ error: 'Internal Server Error', message: err.message });
                }
            });
        }
    }

    /**
     * Guard for the MCP endpoint when authentication is enabled (standalone mode). By the time this
     * runs, the global OAuth2 `authorize` middleware installed by {@link createOAuth2Server} has
     * already populated `req.user` from a Bearer token, an `access_token` cookie or HTTP Basic auth
     * — and answered with 401 itself if a *wrong* credential was supplied. A request with *no*
     * credential, however, falls through `authorize` with `req.user` still unset, so here we reject
     * anything that could not be tied to an authenticated ioBroker user.
     */
    private authGuard = (req: Request, res: Response, next: NextFunction): void => {
        void this.checkAuthentication(req, res, next);
    };

    /**
     * Log the address and the User-Agent of a request with a rejected password (HTTP Basic auth or the
     * password grant of `POST /oauth/token`), so a client that keeps retrying can be found. Rejected tokens
     * (e.g. expired ones, which clients refresh) are only logged in debug.
     */
    private logFailedLogin = (req: Request, res: Response, next: NextFunction): void => {
        const authorization = req.headers.authorization;
        const tokenRequest = req.path === '/oauth/token';
        if (authorization || tokenRequest) {
            res.on('finish', () => {
                if (res.statusCode !== 401 && !(tokenRequest && res.statusCode === 400)) {
                    return;
                }
                let username: string | undefined;
                if (tokenRequest) {
                    const body = req.body as { grant_type?: unknown; username?: unknown } | undefined;
                    username = body?.grant_type === 'password' ? String(body.username) : undefined;
                } else if (authorization?.startsWith('Basic ')) {
                    username = Buffer.from(authorization.substring(6), 'base64').toString().split(':')[0];
                }
                const client = `${req.ip} (User-Agent: "${req.headers['user-agent'] || 'unknown'}")`;
                if (username !== undefined) {
                    this.adapter.log.warn(`Rejected the password of "${username}" from ${client}`);
                } else {
                    this.adapter.log.debug(`Rejected credentials from ${client} on ${req.method} ${req.path}`);
                }
            });
        }
        next();
    };

    /**
     * The actual work behind {@link authGuard}: reject unauthenticated requests, and — when OAuth is
     * enabled — additionally reject tokens that were issued for a different resource.
     *
     * @param req The incoming request
     * @param res The response to write to
     * @param next Passed on when the request may proceed
     */
    private async checkAuthentication(req: Request, res: Response, next: NextFunction): Promise<void> {
        // Only reject a missing credential when authentication is ours to enforce. As a web extension
        // the host decides that — with its authentication off, unauthenticated access is intended.
        if (this.authRequired && !(req as AuthenticatedRequest).user) {
            this.adapter.log.debug(`Rejected unauthenticated MCP request ${req.method} ${req.url} from ${req.ip}`);
            if (!res.headersSent) {
                res.set('WWW-Authenticate', this.buildAuthenticateHeader(req));
                res.status(401).json({
                    jsonrpc: '2.0',
                    error: { code: -32001, message: 'Unauthorized: valid ioBroker credentials required' },
                    id: null,
                });
            }
            return;
        }

        // A token issued for some other service must not be usable here, even when it belongs to a
        // valid ioBroker user — otherwise that service could replay it against us (RFC 8707,
        // "confused deputy"). Tokens without an audience come from the password grant or Basic auth,
        // where no third party was ever involved.
        const authorization = req.headers.authorization;
        if (this.oauthResource && authorization?.startsWith('Bearer ')) {
            const info = await this.getTokenInfo(authorization.substring(7));
            if (info?.aud && !this.isOurAudience(info.aud, req)) {
                this.adapter.log.warn(
                    `Rejected MCP request from ${req.ip}: the access token was issued for "${info.aud}", not for this server`,
                );
                if (!res.headersSent) {
                    res.set(
                        'WWW-Authenticate',
                        this.buildAuthenticateHeader(req, 'invalid_token', 'token was issued for another resource'),
                    );
                    res.status(401).json({
                        jsonrpc: '2.0',
                        error: { code: -32001, message: 'Unauthorized: token was issued for another resource' },
                        id: null,
                    });
                }
                return;
            }
        }

        next();
    }

    /**
     * Read the stored record of an access token.
     *
     * Deliberately goes through the adapter's session storage rather than through an `OAuth2Model`:
     * as a web extension we have no model of our own, but `this.adapter` *is* the host `web` adapter
     * there, so this reads exactly the store its authorization server writes to.
     *
     * @param accessToken The Bearer token presented by the client
     */
    private getTokenInfo(accessToken: string): Promise<ioBroker.Session | null> {
        return new Promise(resolve => this.adapter.getSession(`a:${accessToken}`, data => resolve(data || null)));
    }

    /**
     * Build the `WWW-Authenticate` challenge. With OAuth enabled it carries `resource_metadata`
     * (RFC 9728), which is how an MCP client discovers where to log in — without it, clients cannot
     * start the flow on their own.
     *
     * @param req The incoming request, used to derive the public URL
     * @param error Optional RFC 6750 error code
     * @param description Optional human-readable detail for the error
     */
    private buildAuthenticateHeader(req: Request, error?: string, description?: string): string {
        const params = ['realm="ioBroker MCP"'];
        if (this.oauthResource) {
            params.push(`resource_metadata="${this.getBaseUrl(req)}/.well-known/oauth-protected-resource/mcp"`);
        }
        if (error) {
            params.push(`error="${error}"`);
            if (description) {
                params.push(`error_description="${description}"`);
            }
        }
        return `Bearer ${params.join(', ')}, Basic realm="ioBroker MCP"`;
    }

    /**
     * Whether an access token's audience refers to this MCP endpoint.
     *
     * @param aud The `resource` the token was issued for
     * @param req The incoming request, used to derive the public URL
     */
    private isOurAudience(aud: string, req: Request): boolean {
        const normalize = (uri: string): string => {
            try {
                const parsed = new URL(uri);
                return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`.toLowerCase();
            } catch {
                return uri.replace(/\/+$/, '').toLowerCase();
            }
        };
        const baseUrl = this.getBaseUrl(req);
        const expected = normalize(`${baseUrl}/mcp`);
        const actual = normalize(aud);
        // Accept the bare origin too: some clients send the server root rather than the endpoint path.
        return actual === expected || actual === normalize(baseUrl);
    }

    /**
     * The externally reachable base URL, without a trailing slash. Behind a reverse proxy the
     * request-derived value is wrong, which is what the `publicUrl` setting is for.
     *
     * @param req The incoming request
     */
    private getBaseUrl(req: Request): string {
        if (this.config.publicUrl) {
            return this.config.publicUrl.replace(/\/+$/, '');
        }
        return `${req.protocol}://${req.get('host') || 'localhost'}`;
    }

    /**
     * Called by the ioBroker web adapter to list this extension on its welcome/intro page.
     * Only relevant when running embedded.
     */
    welcomePage(): { link: string; name: string; img: string; color: string; order: number; pro: boolean } {
        return {
            link: WEB_EXTENSION_PREFIX,
            name: 'MCP Server',
            img: 'adapter/mcp/mcp.png',
            color: '#157ac9',
            order: 10,
            pro: false,
        };
    }

    /** Normalize a plain user name or a `system.user.*` id to the full id. */
    private static toUserId(user: string): `system.user.${string}` {
        return (user.startsWith('system.user.') ? user : `system.user.${user}`) as `system.user.${string}`;
    }

    /**
     * The ioBroker user a request runs as: the logged-in user when the request was authenticated (by
     * us or, as a web extension, by the host `web` instance), otherwise the default user.
     */
    private getRequestUser(req: Request): `system.user.${string}` {
        const user = (req as AuthenticatedRequest).user;
        return user ? McpServer.toUserId(user) : this.defaultUser;
    }

    /** The user the current tool call runs as. Outside a request (embedded mode) the default user. */
    private get user(): `system.user.${string}` {
        return this.requestUser.getStore() || this.defaultUser;
    }

    /**
     * Who wrote an object: the instance this server runs in with `.mcp` appended, e.g. `system.adapter.web.0.mcp`
     * or `system.adapter.admin.0.mcp`, like the CLI writes `system.host.<host>.cli`. js-controller logs it in the
     * audit log, so that a change made over MCP can be told apart from one made in admin or by the adapter.
     */
    private get objectFrom(): string {
        return `system.adapter.${this.adapter.namespace}.mcp`;
    }

    /**
     * `from`, `user` and `ts` of an object written now. js-controller sets them only if the object has none, so
     * they are always given: an object read before, or one sent by the client, must not keep the old or a made-up
     * author. `ts` grows with every write, also within one millisecond, so that `expectedTs` notices each change.
     */
    private writtenBy(): { from: string; user: `system.user.${string}`; ts: number } {
        this.lastWrittenTs = Math.max(Date.now(), this.lastWrittenTs + 1);
        return { from: this.objectFrom, user: this.user, ts: this.lastWrittenTs };
    }

    /** Create or overwrite an object as the user of the call, marked as written over MCP */
    private async writeObject(id: string, obj: ioBroker.SettableObject): Promise<number> {
        const written = this.writtenBy();
        await this.adapter.setForeignObjectAsync(id, { ...obj, ...written }, { user: this.user });
        return written.ts;
    }

    /**
     * Merge a change into an object as the user of the call, marked as written over MCP. An empty change rewrites
     * the object unchanged, which restarts an instance.
     */
    private async extendObject(id: string, change: ioBroker.PartialObject): Promise<number> {
        const written = this.writtenBy();
        await this.adapter.extendForeignObjectAsync(id, { ...change, ...written }, { user: this.user });
        return written.ts;
    }

    /**
     * Throws if the object was changed or deleted since the caller read it, i.e. if its `ts` is not `expectedTs`.
     *
     * @param id ID of the object
     * @param existing the object as read now
     * @param expectedTs `ts` of the object when the caller read it; nothing is checked without it
     */
    private static assertUnchanged(
        id: string,
        existing: ioBroker.Object | null | undefined,
        expectedTs?: number,
    ): void {
        if (expectedTs === undefined) {
            return;
        }
        if (!existing) {
            throw new Error(`Object "${id}" does not exist (anymore): read it again`);
        }
        if (existing.ts !== expectedTs) {
            const by = existing.user || existing.from;
            const when = existing.ts ? `${new Date(existing.ts).toISOString()}${by ? ` by ${by}` : ''}` : 'no time';
            throw new Error(
                `Object "${id}" was changed since it was read: its ts is ${existing.ts ?? 'not set'} ` +
                    `(${when}), not ${expectedTs}. ` +
                    'Read it again and redo the change on the current version',
            );
        }
    }

    /**
     * Process a request of a session with the permissions of the session's user. The SDK dispatches the
     * contained messages within this call, so every tool reached from here sees that user in {@link user}.
     */
    private runAs(user: `system.user.${string}`, handle: () => Promise<void>): Promise<void> {
        return this.requestUser.run(user, handle);
    }

    /**
     * Get the session of a request. A session is bound to the user that opened it: requests of another
     * user are answered like an unknown session, so that a leaked session id gives no access.
     */
    private getSession(req: Request, res: Response, sessionId: string): SessionContext | undefined {
        const session = this.sessions[sessionId];
        if (session && session.user !== this.getRequestUser(req)) {
            this.adapter.log.warn(
                `Rejected MCP request from ${req.ip}: session ${sessionId} belongs to another user than ${this.getRequestUser(req)}`,
            );
            this.sendSessionNotFound(res, sessionId);
            return undefined;
        }
        if (!session) {
            this.sendSessionNotFound(res, sessionId);
            return undefined;
        }
        // The session is busy until the response ends: an open event stream or tool call keeps it alive
        session.lastActivity = Date.now();
        session.openRequests++;
        res.once('close', () => {
            session.openRequests--;
            session.lastActivity = Date.now();
        });
        return session;
    }

    /**
     * Close the sessions without an open request that got no request for {@link SESSION_IDLE_TIMEOUT}.
     *
     * @param now the current time (ms)
     */
    private closeIdleSessions(now = Date.now()): void {
        for (const [sid, session] of Object.entries(this.sessions)) {
            if (!session.openRequests && now - session.lastActivity > SESSION_IDLE_TIMEOUT) {
                this.adapter.log.debug(
                    `MCP session ${sid} closed after ${SESSION_IDLE_TIMEOUT / 60_000} minutes without requests`,
                );
                // onclose of the transport removes the session and its subscriptions
                session.transport.close().catch(e => this.adapter.log.debug(`Cannot close MCP session ${sid}: ${e}`));
            }
        }
    }

    /** Handle client -> server messages (initialize, tools/call, ...). */
    private async handleMcpPost(req: Request, res: Response): Promise<void> {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        const user = this.getRequestUser(req);
        let transport: StreamableHTTPServerTransport | undefined;

        if (sessionId) {
            const session = this.getSession(req, res, sessionId);
            if (!session) {
                return;
            }
            transport = session.transport;
            this.noteAccess(session, req.body);
        } else {
            // No session yet: only an "initialize" request may create one.
            if (!isInitializeRequest(req.body)) {
                res.status(400).json({
                    jsonrpc: '2.0',
                    error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
                    id: null,
                });
                return;
            }

            const subscriptions = new Set<string>();
            const server = this.createServer(subscriptions, this.getBaseUrl(req));
            // The client names itself; it is shown to the user, so only a short text
            const clientInfo = req.body.params.clientInfo;
            const client = String(clientInfo?.title || clientInfo?.name || '').slice(0, 100);
            const clientVersion = clientInfo?.version ? String(clientInfo.version).slice(0, 50) : undefined;

            transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: () => randomUUID(),
                onsessioninitialized: (sid: string) => {
                    this.sessions[sid] = {
                        transport: transport!,
                        server,
                        subscriptions,
                        user,
                        lastActivity: Date.now(),
                        openRequests: 0,
                        client,
                        clientVersion,
                        since: Date.now(),
                        lastRequest: null,
                    };
                    if (!this.sessionTimer) {
                        this.sessionTimer = setInterval(() => this.closeIdleSessions(), 60_000);
                        this.sessionTimer.unref?.();
                    }
                    this.adapter.log.debug(`MCP session initialized: ${sid} (user ${user}, client ${client})`);
                    this.scheduleActivityWrite(true);
                },
            });

            transport.onclose = () => {
                const sid = transport!.sessionId;
                if (sid && this.sessions[sid]) {
                    void this.cleanupSession(this.sessions[sid]);
                    delete this.sessions[sid];
                    this.adapter.log.debug(`MCP session closed: ${sid}`);
                    this.scheduleActivityWrite(true);
                }
            };

            await this.hideToolsWithoutRights(server, user);
            await server.connect(transport);
        }

        const sessionTransport = transport;
        await this.runAs(user, () => sessionTransport.handleRequest(req, res, req.body));
    }

    /** Handle server -> client SSE stream (GET) and session termination (DELETE). */
    private async handleMcpSessionRequest(req: Request, res: Response): Promise<void> {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        if (!sessionId) {
            res.status(400).send('Invalid or missing session ID');
            return;
        }
        const session = this.getSession(req, res, sessionId);
        if (session) {
            await this.runAs(session.user, () => session.transport.handleRequest(req, res));
        }
    }

    /**
     * Answer a request of an unknown session, e.g. after a restart of the adapter or when the session was closed.
     * The Streamable HTTP specification requires 404 here: only then the client starts a new session with
     * "initialize". With 400 the client keeps using the dead session and every further request fails.
     */
    private sendSessionNotFound(res: Response, sessionId: string): void {
        this.adapter.log.debug(`MCP session not found: ${sessionId}`);
        res.status(404).json({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found' },
            id: null,
        });
    }

    /**
     * Forward an ioBroker state change to subscribed sessions.
     *
     * Called by our own adapter (standalone) or by the host web adapter (extension mode), which
     * invokes `stateChange` on every web extension that defines it.
     */
    stateChange(id: string, _state: ioBroker.State | null | undefined): void {
        this.notifySubscribers('state', id);
    }

    /**
     * Forward an ioBroker object change to subscribed sessions. Called by our own adapter
     * (standalone) or automatically by the host web adapter (extension mode).
     */
    objectChange(id: string, _obj: ioBroker.Object | null | undefined): void {
        this.notifySubscribers('object', id);
    }

    /** Push `resources/updated` to every session subscribed to the given state/object id. */
    private notifySubscribers(type: 'state' | 'object', id: string): void {
        for (const sid of Object.keys(this.sessions)) {
            const session = this.sessions[sid];
            for (const uri of session.subscriptions) {
                if (uri.startsWith(LOG_URI_PREFIX)) {
                    continue;
                }
                const parsed = iobUriParse(uri);
                if (parsed.type === type && parsed.address === id) {
                    session.server.server.sendResourceUpdated({ uri }).catch(e => {
                        this.adapter.log.debug(`Cannot notify session ${sid} about ${uri}: ${e}`);
                    });
                }
            }
        }
    }

    /** Receive an ioBroker log line: buffer it and push `resources/updated` to ioblog subscribers. */
    private onLog = (message: ioBroker.LogMessage): void => {
        this.logBuffer.push(message);
        if (this.logBuffer.length > LOG_BUFFER_SIZE) {
            this.logBuffer.splice(0, this.logBuffer.length - LOG_BUFFER_SIZE);
        }
        for (const sid of Object.keys(this.sessions)) {
            const session = this.sessions[sid];
            for (const uri of session.subscriptions) {
                if (!uri.startsWith(LOG_URI_PREFIX)) {
                    continue;
                }
                const source = uri.substring(LOG_URI_PREFIX.length) || 'all';
                if (source === 'all' || source === message.from) {
                    session.server.server.sendResourceUpdated({ uri }).catch(e => {
                        this.adapter.log.debug(`Cannot notify session ${sid} about ${uri}: ${e}`);
                    });
                }
            }
        }
    };

    /** Receive the progress of a `cmdExec` started by `install_package` (`cmdStdout`/`cmdStderr`/`cmdExit`). */
    private onMessage = (msg: ioBroker.Message): void => {
        const id = msg?.message?.id;
        const session = typeof id === 'string' ? this.cmdSessions.get(id) : undefined;
        if (!session) {
            // not ours, e.g. a cmdExec of admin or the second (repeated) cmdExit
            return;
        }
        if (msg.command === 'cmdStdout' || msg.command === 'cmdStderr') {
            session.output.push(String(msg.message.data ?? ''));
            if (session.output.length > INSTALL_OUTPUT_LINES) {
                session.output.splice(0, session.output.length - INSTALL_OUTPUT_LINES);
            }
        } else if (msg.command === 'cmdExit') {
            this.cmdSessions.delete(id);
            session.onExit(typeof msg.message.data === 'number' ? msg.message.data : -1);
        }
    };

    /** Classify a resource URI into its subscription kind, address and ref-count key. */
    private uriKind(uri: string): { kind: 'state' | 'object' | 'log' | 'other'; address: string; key: string } {
        if (uri.startsWith(LOG_URI_PREFIX)) {
            return { kind: 'log', address: uri.substring(LOG_URI_PREFIX.length) || 'all', key: 'log' };
        }
        const { type, address } = iobUriParse(uri);
        if (type === 'state' || type === 'object') {
            return { kind: type, address, key: `${type}:${address}` };
        }
        return { kind: 'other', address: '', key: '' };
    }

    /** Add an adapter-level subscription, subscribing on the adapter only on the first reference. */
    private async refSubscribe(uri: string): Promise<void> {
        const { kind, address, key } = this.uriKind(uri);
        if (kind === 'other') {
            return;
        }
        if (!this.subscriptionCounts[key]) {
            this.subscriptionCounts[key] = 0;
            if (kind === 'log') {
                await this.adapter.requireLog?.(true);
            } else if (kind === 'object') {
                await this.adapter.subscribeForeignObjectsAsync(address);
            } else {
                await this.adapter.subscribeForeignStatesAsync(address);
            }
        }
        this.subscriptionCounts[key]++;
    }

    /** Drop an adapter-level subscription, unsubscribing on the adapter when the last reference goes. */
    private async refUnsubscribe(uri: string): Promise<void> {
        const { kind, address, key } = this.uriKind(uri);
        if (kind === 'other' || !this.subscriptionCounts[key]) {
            return;
        }
        this.subscriptionCounts[key]--;
        if (this.subscriptionCounts[key] <= 0) {
            delete this.subscriptionCounts[key];
            if (kind === 'log') {
                await this.adapter.requireLog?.(false);
            } else if (kind === 'object') {
                await this.adapter.unsubscribeForeignObjectsAsync(address);
            } else {
                await this.adapter.unsubscribeForeignStatesAsync(address);
            }
        }
    }

    /** Release all subscriptions held by a session (on close). */
    private async cleanupSession(session: SessionContext): Promise<void> {
        for (const uri of session.subscriptions) {
            await this.refUnsubscribe(uri);
        }
        session.subscriptions.clear();
    }

    /**
     * Remember every tool registered on `server` afterwards (for {@link hideToolsWithoutRights}) and log its
     * calls: a failed call as a warning with the tool and its arguments, a successful call of a writing tool
     * (not `readOnlyHint`) at info level, so the log shows who changed what.
     *
     * @param server the server whose `registerTool` is wrapped
     */
    private trackTools(server: McpSdkServer): void {
        type Handler = (...params: unknown[]) => Promise<ToolResult>;
        const register = server.registerTool.bind(server) as (
            name: string,
            config: unknown,
            handler: Handler,
        ) => RegisteredTool;
        const tools = new Map<string, RegisteredTool>();
        this.registeredTools.set(server, tools);
        (server as unknown as { registerTool: unknown }).registerTool = (
            name: string,
            config: { title?: string; annotations?: { title?: string; readOnlyHint?: boolean } },
            handler: Handler,
        ): RegisteredTool => {
            // The Claude connector directory reads the display name from annotations.title
            if (config?.title && !config.annotations?.title) {
                config.annotations = { ...config.annotations, title: config.title };
            }
            if (this.disabledTools.has(name) || (this.config.readOnly && config?.annotations?.readOnlyHint !== true)) {
                // Turned off in the settings: removed again before the server is connected, so never offered
                const removed = register(name, config, handler);
                removed.remove();
                return removed;
            }
            const tool = register(name, config, async (...params) => {
                // Tools with an input schema get (args, extra), the others only (extra)
                const call = `${name}(${McpServer.describeArgs(name, params.length > 1 ? params[0] : undefined)})`;
                let result: ToolResult;
                try {
                    result = await handler(...params);
                } catch (e) {
                    this.adapter.log.warn(
                        `MCP tool error in ${call} by ${this.user}: ${e instanceof Error ? e.message : e}`,
                    );
                    throw e;
                }
                if (result?.isError) {
                    let error = result.content?.[0]?.text;
                    try {
                        error = JSON.parse(error).error ?? error;
                    } catch {
                        // not JSON: log the text as it is
                    }
                    this.adapter.log.warn(`MCP tool error in ${call} by ${this.user}: ${error}`);
                } else if (config?.annotations?.readOnlyHint === false) {
                    this.adapter.log.info(`MCP ${this.user}: ${call}`);
                }
                return result;
            });
            tools.set(name, tool);
            return tool;
        };
    }

    /**
     * The arguments of a tool call for the log: long values are shortened, and contents that may hold secrets
     * or large data (file contents, script code, message payloads) are replaced by their size.
     *
     * @param tool name of the tool
     * @param args arguments of the call
     */
    private static describeArgs(tool: string, args: unknown): string {
        if (!args || typeof args !== 'object') {
            return '';
        }
        const hidden = ['content', 'file_content', ...(LOG_HIDDEN_ARGS[tool] || [])];
        const parts: string[] = [];
        for (const [key, value] of Object.entries(args)) {
            if (value === undefined) {
                continue;
            }
            let text = JSON.stringify(value) ?? String(value);
            if (hidden.includes(key)) {
                text = `<${text.length} chars>`;
            } else if (text.length > LOG_ARG_LENGTH) {
                text = `${text.slice(0, LOG_ARG_LENGTH)}...`;
            }
            parts.push(`${key}=${text}`);
        }
        return parts.join(', ');
    }

    /**
     * Create a new MCP SDK server with all ioBroker tools registered.
     *
     * @param subscriptions the per-session set of subscribed state ids (mutated by subscribe/unsubscribe)
     * @param baseUrl public address of this server, for download/upload links (none in-process)
     */
    private createServer(subscriptions: Set<string>, baseUrl?: string): McpSdkServer {
        const server = new McpSdkServer(
            { name: SERVER_NAME, version: SERVER_VERSION },
            { capabilities: { tools: {}, resources: { subscribe: true } } },
        );
        this.trackTools(server);

        // Logged by trackTools, together with the tool and its arguments
        const fail = (error: unknown): ToolResult => {
            const message = error instanceof Error ? error.message : String(error);
            return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }], isError: true };
        };
        const canLink = this.linksAvailable && !!baseUrl;
        // A download link for data that is too large for a tool result
        const download = (name: string, data: string | Buffer, contentType: string): Record<string, unknown> => ({
            download_url: this.transferUrl(baseUrl!, this.createTransfer('download', name, data, contentType)),
            expires_in: TRANSFER_TTL / 1000,
        });
        const linkHint = 'fetch it with e.g. `curl -o <file> "<download_url>"` if you can run shell commands';
        // Clients reject results above 1 MiB without telling the server, so never send one
        const ok = (data: unknown): ToolResult => {
            const text = JSON.stringify(data);
            if (wireSize(text) <= MAX_RESULT_BYTES) {
                return { content: [{ type: 'text', text }] };
            }
            const size = `${Math.round(Buffer.byteLength(text) / 1024)} KB`;
            if (canLink) {
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                ok: true,
                                too_large: true,
                                size,
                                ...download('result.json', text, 'application/json'),
                                hint: `The result (${size}) is too large for one answer: narrow the request down, or ${linkHint}`,
                            }),
                        },
                    ],
                };
            }
            return fail(
                new Error(
                    `The result (${size}) is larger than ${MAX_RESULT_BYTES / 1024} KB, which MCP clients accept. ` +
                        'Narrow the request down (filters, wildcards, time range) or use offset/limit.',
                ),
            );
        };
        // Describe a cut list: how to get the rest, and a link to all of it (if it was cut for its size)
        const pageInfo = <T>(page: Page<T>, all: T[], name: string, link = true): Record<string, unknown> => {
            if (!page.truncated) {
                return {};
            }
            const info: Record<string, unknown> = { truncated: true, total: page.total };
            const ways: string[] = [];
            if (page.nextOffset !== undefined) {
                info.nextOffset = page.nextOffset;
                ways.push('call again with offset=nextOffset');
            }
            ways.push('narrow the request down');
            if (canLink && link) {
                Object.assign(info, download(name, JSON.stringify(all), 'application/json'));
                ways.push(`get all ${all.length} entries from download_url: ${linkHint}`);
            }
            info.hint = `${link ? 'Not everything fits into one answer' : 'There are more entries'}: ${ways.join(', or ')}`;
            return info;
        };
        const offsetSchema = z.number().int().min(0).optional().describe('Skip this many entries (for paging)');
        // Ask the user before a dangerous action, if the client can (MCP elicitation). Clients without
        // elicitation rely on the destructiveHint of the tool instead.
        const confirm = async (message: string): Promise<void> => {
            if (!this.config.confirmDangerous || !server.server.getClientCapabilities()?.elicitation?.form) {
                return;
            }
            // Some clients announce elicitation but cannot show the request and dismiss it on their own
            const noDialog =
                'If no confirmation dialog appeared, the MCP client cannot show confirmation requests (elicitation): ' +
                'turn off "Ask for confirmation before dangerous actions" in the settings of the MCP adapter, ' +
                'or use a client that supports elicitation.';
            let answer: Awaited<ReturnType<typeof server.server.elicitInput>>;
            try {
                answer = await server.server.elicitInput({
                    message,
                    requestedSchema: {
                        type: 'object',
                        properties: { confirm: { type: 'boolean', title: 'Yes, do it' } },
                        required: ['confirm'],
                    },
                });
            } catch (e) {
                throw new Error(
                    `The confirmation request failed: ${e instanceof Error ? e.message : String(e)}. ${noDialog}`,
                );
            }
            this.adapter.log.debug(`Confirmation "${message}" answered with "${answer.action}"`);
            if (answer.action === 'accept' && answer.content?.confirm === true) {
                return;
            }
            if (answer.action === 'cancel') {
                throw new Error(`The confirmation request was dismissed without an answer. ${noDialog}`);
            }
            throw new Error('Cancelled by the user');
        };

        server.registerTool(
            'get_states',
            {
                title: 'Get state values',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Retrieve the current value of one or multiple states. IDs may contain wildcards, ' +
                    'e.g. "hue.0.*.brightness" expands to all matching states. An ID without a state is ' +
                    'returned with exists=false (no such object) or with a hint (the object exists, but ' +
                    'has no value yet or is not a state).',
                inputSchema: {
                    ids: z.array(z.string()).describe('Array of state IDs (wildcards "*" allowed)'),
                    offset: offsetSchema,
                },
            },
            async ({ ids, offset }) => {
                try {
                    const states = await this.getStates(ids);
                    const page = fitItems(states, offset);
                    return ok({ ok: true, data: { states: page.items, ...pageInfo(page, states, 'states.json') } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'wait_for_state',
            {
                title: 'Wait for a state value',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Wait until a state has the given `value` - or, without `value`, until it is updated - and ' +
                    'return the state, e.g. to check that a device really switched or a process finished. ' +
                    `Gives up after \`timeout\` seconds (default ${DEFAULT_WAIT_TIMEOUT}) with reached=false. ` +
                    `The state is read every ${STATE_POLL_INTERVAL} ms, so a value that lasts shorter can be missed.`,
                inputSchema: {
                    id: z.string().describe('State ID'),
                    value: stateValueSchema
                        .optional()
                        .describe('Expected value (coerced to the state type); omit it to wait for the next update'),
                    ack: z
                        .boolean()
                        .optional()
                        .describe(
                            'Only accept a state with this flag: true = confirmed by the device, false = command',
                        ),
                    timeout: z
                        .number()
                        .min(0)
                        .max(MAX_WAIT_TIMEOUT)
                        .optional()
                        .describe(`Seconds to wait at most (default ${DEFAULT_WAIT_TIMEOUT})`),
                },
            },
            async ({ id, value, ack, timeout }, extra) => {
                try {
                    const seconds = timeout ?? DEFAULT_WAIT_TIMEOUT;
                    const obj = await this.adapter.getForeignObjectAsync(id, { user: this.user });
                    const expected = McpServer.coerceValue(value, (obj?.common as AnyCommon | undefined)?.type);
                    const initial = await this.adapter.getForeignStateAsync(id, { user: this.user });
                    const result = await this.waitForState(
                        id,
                        state =>
                            !!state &&
                            (ack === undefined || state.ack === ack) &&
                            (value === undefined
                                ? !initial || state.ts !== initial.ts
                                : McpServer.sameValue(state.val, expected)),
                        seconds,
                        extra.signal,
                    );
                    return ok({
                        ok: true,
                        data: {
                            id,
                            reached: result.reached,
                            state: result.state ?? null,
                            waited_ms: result.waited,
                            ...(result.reached
                                ? {}
                                : {
                                      hint: `${value === undefined ? 'Not updated' : 'The value was not reached'} within ${seconds} s`,
                                  }),
                        },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        const orphanDeletion = this.config.allowObjectChange
            ? 'Delete the found states with delete_orphan_states.'
            : 'Found states can be deleted on the host with `iobroker state del <id>`.';
        server.registerTool(
            'find_orphan_states',
            {
                title: 'Find states without object',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Find states that have no object, e.g. "system.adapter.vis.0.alive" left over from a deleted ' +
                    'instance. The other tools and admin do not show them, but scripts and visualizations may still ' +
                    'read their old values. `pattern` selects the states to check, e.g. "system.adapter.*" or ' +
                    '"hue.0.*"; "*" checks all states and objects, which takes a while on large installations. ' +
                    'The upload progress of the adapters ("system.adapter.<adapter>.upload") is not reported: ' +
                    `js-controller writes it without object on purpose. ${orphanDeletion}`,
                inputSchema: {
                    pattern: z
                        .string()
                        .min(1)
                        .describe('IDs of the states to check, wildcards "*" allowed, e.g. "system.adapter.*"'),
                    offset: offsetSchema,
                },
            },
            async ({ pattern, offset }) => {
                try {
                    const { checked, orphans } = await this.findOrphanStates(pattern);
                    const page = fitItems(orphans, offset);
                    return ok({
                        ok: true,
                        data: {
                            pattern,
                            checked,
                            orphans: page.items,
                            ...pageInfo(page, orphans, 'orphans.json'),
                        },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'find_usages',
            {
                title: 'Find where an ID is used',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    `Find where an ID is used, e.g. before a state or device is deleted or renamed: in the sources ` +
                    `of scripts (JavaScript, TypeScript, Blockly, Rules, function block diagrams), as target of ` +
                    `aliases, in scenes, in rooms and functions, in the views of vis and vis-2 projects and in the ` +
                    `settings of other objects, e.g. of instances. An ID is not found as part of a longer one ` +
                    `("hue.0.light" is not found in "hue.0.lights"); with children=true the IDs below it are found ` +
                    `too, e.g. all states of a device. "*" in the ID stands for any characters. IDs that a script ` +
                    `puts together at run time (e.g. "hue.0." + name) or selects by name or role are not found.${
                        this.config.allowObjectChange ? ' replace_id replaces the ID in these places.' : ''
                    }`,
                inputSchema: {
                    id: z.string().min(1).describe('The ID, e.g. "hue.0.light.state"; wildcards "*" allowed'),
                    children: z
                        .boolean()
                        .optional()
                        .describe('Also find the IDs below it, e.g. all states of a device'),
                    scope: z.array(z.enum(USAGE_SCOPES)).optional().describe('Where to look (default: everywhere)'),
                    offset: offsetSchema,
                },
            },
            async ({ id, children, scope, offset }) => {
                try {
                    const { checked, usages, failed } = await this.findUsages(id, !!children, scope || []);
                    const page = fitItems(usages, offset);
                    return ok({
                        ok: true,
                        data: {
                            id,
                            children: !!children,
                            checked,
                            count: usages.length,
                            summary: McpServer.usageSummary(usages),
                            usages: page.items,
                            ...pageInfo(page, usages, 'usages.json'),
                            ...(failed ? { failed } : {}),
                        },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        if (this.config.allowSetState) {
            server.registerTool(
                'set_state',
                {
                    title: 'Set a state value',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: this.config.setStateDestructive,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Set the value of a state. The value is coerced to the state type (boolean/number/string). ' +
                        'With `wait_ack`, wait until the adapter of the device confirms the command (ack=true) and ' +
                        'return the confirmed state - its value may differ from the written one, e.g. when the ' +
                        'device limits it.',
                    inputSchema: {
                        id: z.string().describe('State ID'),
                        value: stateValueSchema.describe(
                            'New value (type depends on the state; objects and arrays as JSON string)',
                        ),
                        options: z
                            // `.default()` is fine here because it sits inside a nested z.object():
                            // only the top-level fields of an inputSchema are re-wrapped by the SDK
                            // with its own zod copy, which does not recognise a foreign ZodDefault and
                            // then rejects the call with "expected nonoptional". See the top-level
                            // fields of the other tools, which pass their defaults in code instead.
                            .object({ ack: z.boolean().default(false), expire: z.number().int().nullable().optional() })
                            .optional(),
                        wait_ack: z
                            .number()
                            .min(0)
                            .max(MAX_WAIT_TIMEOUT)
                            .optional()
                            .describe(
                                'Wait up to this many seconds for the confirmation (ack=true) by the adapter of the ' +
                                    'device (only for a command, i.e. ack=false)',
                            ),
                    },
                },
                async ({ id, value, options, wait_ack }, extra) => {
                    try {
                        const ack = options?.ack ?? false;
                        const written = await this.setState(id, value, ack);
                        const data: Record<string, unknown> = { id, value: written };
                        if (wait_ack && !ack) {
                            try {
                                // Our command is stored with ack=false, so a state with ack=true is the answer
                                const result = await this.waitForState(
                                    id,
                                    state => !!state?.ack,
                                    wait_ack,
                                    extra.signal,
                                );
                                Object.assign(data, {
                                    acked: result.reached,
                                    state: result.state,
                                    waited_ms: result.waited,
                                    ...(result.reached
                                        ? {}
                                        : {
                                              hint:
                                                  `The value was written, but not confirmed within ${wait_ack} s: the ` +
                                                  'device may be unreachable, or no adapter processes this state',
                                          }),
                                });
                            } catch (e) {
                                data.acked = false;
                                data.ackError = `The value was written, but the confirmation cannot be read: ${e instanceof Error ? e.message : e}`;
                            }
                        }
                        return ok({ ok: true, data });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'set_states',
                {
                    title: 'Set multiple state values',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: this.config.setStateDestructive,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Set multiple states in one call (e.g. for scenes or group actions like "all lights off"). ' +
                        'Each value is coerced to its state type. The call is rejected as a whole and nothing is ' +
                        'written if any of the states may not be written by the configured ioBroker user; other ' +
                        'failures of single states are reported per item and do not abort the rest.',
                    inputSchema: {
                        states: z
                            .array(
                                z.object({
                                    id: z.string().describe('State ID'),
                                    value: stateValueSchema.describe(
                                        'New value (type depends on the state; objects and arrays as JSON string)',
                                    ),
                                    ack: z.boolean().optional().describe('Acknowledge flag (default false)'),
                                }),
                            )
                            .describe('Array of state/value pairs to write'),
                    },
                },
                async ({ states }) => {
                    try {
                        return ok({ ok: true, data: { results: await this.setStates(states) } });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );
        }

        server.registerTool(
            'get_logs',
            {
                title: 'Read the ioBroker log',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Retrieve recent ioBroker log lines from the host log file. Each entry has {ts, level, ' +
                    'source, message}. Optionally filter by `level` (error/warn/info/debug), by `adapter` ' +
                    '(source, e.g. "hm-rpc.0" or "hm-rpc"), by the time window `from_ts`..`to_ts` (ms), or by ' +
                    '`search` in the message. When a filter is set, a larger window of the log is scanned so the ' +
                    'matching lines are not hidden behind debug spam. If the current log file does not reach back ' +
                    'to `from_ts`, the rotated log files of the previous days are searched too (js-controller ' +
                    '8.0.0 or newer); `rotatedFiles` tells whether that happened, what may be missing and where the log files begin. ' +
                    '`logFile` tells the time of the newest line in the file and its size: if they do not change ' +
                    'between calls, the host does not see new log lines.',
                inputSchema: {
                    level: z.array(z.enum(['error', 'warn', 'info', 'debug'])).optional(),
                    from_ts: z.number().int().optional().describe('Only lines from this time on (ms)'),
                    to_ts: z
                        .number()
                        .int()
                        .optional()
                        .describe('Only lines up to this time (ms), e.g. to look at a past night; needs from_ts'),
                    limit: z.number().int().optional().describe('Maximum number of lines to return (default 200)'),
                    adapter: z.string().optional(),
                    search: z
                        .string()
                        .optional()
                        .describe(
                            'Only lines whose message contains this text (case-insensitive), or matches it as a ' +
                                'regular expression when written as /pattern/flags, e.g. "/timeout|ECONNREFUSED/i"',
                        ),
                },
            },
            async args => {
                try {
                    // Keep the newest lines if not all of them fit
                    const { logs, newestTs, fileSize, rotated } = await this.getLogs(args);
                    const page = fitItems(logs, 0, true);
                    const logFile: Record<string, unknown> = { newestLineTs: newestTs ?? null, size: fileSize ?? null };
                    if (newestTs !== undefined && Date.now() - newestTs > STALE_LOG_AGE) {
                        logFile.hint =
                            `The newest line of the log file is ${Math.round((Date.now() - newestTs) / 60_000)} ` +
                            'minutes old. If newer messages are expected, the host may still read an old log file ' +
                            '(e.g. the one before the daily rotation).';
                    }
                    return ok({
                        ok: true,
                        data: {
                            logs: page.items,
                            logFile,
                            ...(rotated ? { rotatedFiles: rotated } : {}),
                            ...pageInfo(page, logs, 'logs.json'),
                        },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'ping_host',
            {
                title: 'Ping a network host',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
                description:
                    'Check whether a network device is reachable — useful to diagnose adapter connection ' +
                    'errors (e.g. a "connect ETIMEDOUT 192.168.10.5:2001"). Runs an ICMP ping to `host` and, ' +
                    'if `port` is given, also a TCP connect to that port (which tests the actual service, not ' +
                    'just the host). `host` may be an IP or hostname. Returns the overall `reachable` verdict, ' +
                    'ICMP reachability/latency and, when requested, whether the TCP port is open. If the `ping` ' +
                    'command is NOT installed on the ioBroker host, ICMP is skipped (icmp.unavailable=true), ' +
                    'reachability is determined via a TCP fallback instead, and the result carries a `note` and a ' +
                    '`recommendation` with the exact command to install ping.',
                inputSchema: {
                    host: z.string(),
                    port: z.number().int().min(1).max(65535).optional(),
                    count: z.number().int().min(1).max(10).optional().describe('ICMP echo requests (default 2)'),
                    timeout: z.number().int().min(100).max(20000).optional().describe('Timeout in ms (default 2000)'),
                },
            },
            async args => {
                try {
                    return ok({ ok: true, data: await this.pingHost(args) });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'system_info',
            {
                title: 'System information',
                inputSchema: {},
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description: 'Get system and js-controller information',
            },
            async () => {
                try {
                    return ok({ ok: true, data: await this.getSystemInfo() });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'search_objects',
            {
                title: 'Search objects and states',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Search objects and states by keyword (matched against ID and name) with optional ' +
                    'filters for object type, role, room and source adapter instance',
                inputSchema: {
                    query: z.string().describe('Keyword to search for in object IDs and names'),
                    type: z
                        .string()
                        .optional()
                        .describe('Filter by object type, e.g. state, channel, device, enum, script, instance'),
                    role: z.string().optional(),
                    room: z.string().optional(),
                    adapter: z.string().optional().describe('Filter by source adapter instance, e.g. "hue.0"'),
                    limit: z.number().int().min(1).optional().describe('Maximum number of results (default 50)'),
                    offset: offsetSchema,
                },
            },
            async ({ limit = 50, offset = 0, ...filters }) => {
                try {
                    const matches = await this.searchObjects(filters);
                    const page = fitItems(matches.slice(0, offset + limit), offset);
                    const tooLarge = page.truncated;
                    if (!page.truncated && matches.length > offset + limit) {
                        page.truncated = true;
                        page.nextOffset = offset + limit;
                    }
                    page.total = matches.length;
                    return ok({
                        ok: true,
                        data: { results: page.items, ...pageInfo(page, matches, 'objects.json', tooLarge) },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_devices',
            {
                title: 'List devices by room',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'List detected devices grouped by room. Uses the ioBroker type-detector to turn ' +
                    'raw states/channels/devices into functional devices with named controls.',
                inputSchema: {
                    language: z
                        .enum(['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'])
                        .optional()
                        .describe('Language for device/room/function names (defaults to the adapter language)'),
                    room: z.string().optional().describe('Filter the result to a single room (by name)'),
                },
            },
            async args => {
                try {
                    return ok({ ok: true, data: { rooms: await this.listDevices(args) } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'history_query',
            {
                title: 'Query the history of a state',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description: 'Query historical values of a state (requires a history adapter)',
                inputSchema: {
                    id: z.string(),
                    from: z.string().optional().describe('Start time (ISO8601)'),
                    to: z.string().optional().describe('End time (ISO8601)'),
                    agg: z
                        .enum([
                            'raw',
                            'min',
                            'max',
                            'avg',
                            'sum',
                            'count',
                            'minmax',
                            'percentile',
                            'quantile',
                            'integral',
                        ])
                        .optional()
                        .describe('Aggregation method (default "raw")'),
                    percentile: z
                        .number()
                        .min(0)
                        .max(100)
                        .optional()
                        .describe('Percentile (0-100), only used with agg=percentile'),
                    quantile: z
                        .number()
                        .min(0)
                        .max(1)
                        .optional()
                        .describe('Quantile (0-1), only used with agg=quantile'),
                    interval: z.string().optional().describe('Aggregation interval, e.g. 15m, 1h'),
                    limit: z.number().int().optional().describe('Maximum number of values (default 1000)'),
                    offset: offsetSchema,
                },
            },
            async ({ offset, ...args }) => {
                try {
                    const result = await this.historyQuery(args);
                    const page = fitItems(result.values, offset);
                    return ok({
                        ok: true,
                        data: { ...result, values: page.items, ...pageInfo(page, result.values, 'history.json') },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'explain_state',
            {
                title: 'Explain a state change',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Explain why a state changed or did not change around a time. Returns the current value with ' +
                    'who wrote it (`from`, `user` and the script in `c`, resolved to an instance, user or ' +
                    'script); the values in the history around the time with `ack` and `from`, if a history ' +
                    'adapter (history, sql, influxdb) logs the state; commands (ack=false) the device did not ' +
                    `confirm within ${EXPLAIN_CONFIRM_SECONDS} s; whether the instance of the device is enabled, ` +
                    'runs and is connected; the scripts and scenes that use the ID, its alias target or its ' +
                    'aliases; and the log lines of that time that mention them, with the warnings and errors of ' +
                    'the instances involved. `findings` sums it up. The log reaches back as far as the log file ' +
                    'the host writes now, with js-controller 8.0.0 or newer as far as its rotated log files.',
                inputSchema: {
                    id: z.string().min(1).describe('State ID, e.g. "hue.0.light.on" or an alias'),
                    time: z
                        .string()
                        .optional()
                        .describe(
                            'The moment to explain, ISO 8601, e.g. "2026-12-16T03:00" (without a time zone the one ' +
                                'of the host). Default: the last change of the value (`lc`)',
                        ),
                    minutes: z
                        .number()
                        .int()
                        .min(1)
                        .max(1440)
                        .optional()
                        .describe(`Minutes before and after \`time\` to look at (default ${EXPLAIN_MINUTES})`),
                },
            },
            async args => {
                try {
                    return ok({ ok: true, data: await this.explainState(args) });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_instances',
            {
                title: 'List adapter instances',
                inputSchema: {},
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description: 'List all adapter instances with their status',
            },
            async () => {
                try {
                    return ok({ ok: true, data: { instances: await this.listInstances() } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_hosts',
            {
                title: 'List ioBroker hosts',
                inputSchema: {},
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description: 'List all ioBroker hosts with their status',
            },
            async () => {
                try {
                    return ok({ ok: true, data: { hosts: await this.listHosts() } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_adapters',
            {
                title: 'List installed adapters',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'List all installed adapters with metadata (version, title, description, keywords). ' +
                    'Unlike list_instances this lists what is installed, not what is running.',
                inputSchema: {
                    language: z
                        .enum(LANGUAGES)
                        .optional()
                        .describe('Language for title/description (defaults to the adapter language)'),
                },
            },
            async ({ language }) => {
                try {
                    return ok({ ok: true, data: { adapters: await this.listAdapters(language) } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'search_adapter_repository',
            {
                title: 'Search the adapter repository',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Search the ioBroker adapter REPOSITORY (all installable adapters, not just the ' +
                    'installed ones) by keyword, matched against the adapter name, title, description and ' +
                    'keywords. Use this to recommend which adapter to install for a device or service. ' +
                    'Reads the already-downloaded repository object (fast, no network).',
                inputSchema: {
                    query: z.string().describe('Keyword to search for, e.g. "philips hue", "zigbee", "mqtt"'),
                    type: z
                        .string()
                        .optional()
                        .describe('Filter by adapter category/type, e.g. "lighting", "climate-control", "hardware"'),
                    onlyNotInstalled: z
                        .boolean()
                        .optional()
                        .describe('If true, return only adapters that are not installed yet'),
                    language: z.enum(LANGUAGES).optional().describe('Language for title/description'),
                    limit: z.number().int().optional().describe('Maximum number of results (default 20)'),
                },
            },
            async args => {
                try {
                    return ok({ ok: true, data: { adapters: await this.searchAdapterRepository(args) } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_rooms',
            {
                title: 'List rooms',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description: 'List all rooms (enum.rooms.*) with their members and metadata',
                inputSchema: {
                    language: z
                        .enum(LANGUAGES)
                        .optional()
                        .describe('Language for names (defaults to the adapter language)'),
                    withIcons: z.boolean().optional().describe('Include the icons of the enum and its members'),
                },
            },
            async ({ language, withIcons }) => {
                try {
                    return ok({ ok: true, data: { rooms: await this.readEnums('rooms', language, withIcons) } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_functions',
            {
                title: 'List functions',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description: 'List all functions (enum.functions.*) with their members and metadata',
                inputSchema: {
                    language: z
                        .enum(LANGUAGES)
                        .optional()
                        .describe('Language for names (defaults to the adapter language)'),
                    withIcons: z.boolean().optional().describe('Include the icons of the enum and its members'),
                },
            },
            async ({ language, withIcons }) => {
                try {
                    return ok({
                        ok: true,
                        data: { functions: await this.readEnums('functions', language, withIcons) },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'get_object',
            {
                title: 'Read an object',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Read a single ioBroker object by its ID. For the source of a large script use get_script ' +
                    'with `offset`. Clients that can run code fetch an object too large for one answer in parts: ' +
                    '`offset: 0`, then `offset: nextOffset` with the `sha256` of the first part until `truncated` ' +
                    'is false; join the base64 parts and check their SHA-256 before parsing the JSON.',
                inputSchema: {
                    id: z.string().describe('Object ID, e.g. system.adapter.admin.0 or hm-rpc.0.ABC'),
                    offset: z
                        .number()
                        .int()
                        .min(0)
                        .optional()
                        .describe('Return the object JSON as base64 part from this byte on (0 for the first part)'),
                    length: z
                        .number()
                        .int()
                        .min(1)
                        .max(DEFAULT_MAX_READ_BYTES)
                        .optional()
                        .describe(
                            `Maximum bytes per part (default and at most ${DEFAULT_MAX_READ_BYTES}); needs offset`,
                        ),
                    sha256: z
                        .string()
                        .regex(/^[a-f0-9]{64}$/)
                        .optional()
                        .describe('The sha256 of the first part; needed for offset > 0 to detect a change in between'),
                },
            },
            async ({ id, offset, length, sha256 }) => {
                try {
                    if (offset === undefined && (length !== undefined || sha256 !== undefined)) {
                        throw new Error('`length` and `sha256` need `offset`');
                    }
                    if (offset !== undefined && offset > 0 && sha256 === undefined) {
                        throw new Error('Pass the `sha256` of the first part to read on from an `offset` above 0');
                    }
                    // Every part reads the object again with the rights of the session user, so a changed object
                    // or withdrawn rights are noticed; nothing is cached between the calls.
                    const object = await this.adapter.getForeignObjectAsync(id, { user: this.user });
                    if (offset === undefined) {
                        return ok({ ok: true, data: { object: object ?? null } });
                    }
                    if (!object) {
                        throw new Error(`Object "${id}" not found`);
                    }
                    const buffer = Buffer.from(JSON.stringify(object), 'utf8');
                    const digest = createHash('sha256').update(buffer).digest('hex');
                    if (sha256 !== undefined && sha256 !== digest) {
                        throw new Error(`Object "${id}" changed since the first part: read it again from offset 0`);
                    }
                    if (offset >= buffer.length) {
                        throw new Error(`\`offset\` must be less than the size of the object (${buffer.length} bytes)`);
                    }
                    return ok({
                        ok: true,
                        data: {
                            id,
                            sha256: digest,
                            ...readWindow(buffer, false, offset, length ?? DEFAULT_MAX_READ_BYTES),
                        },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'check_permissions',
            {
                title: 'Check permissions',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Show what the ioBroker user of this MCP session may do: its user and groups, the general ' +
                    'rights of its groups (object/state/file/users/other) and, for the given object IDs, whether ' +
                    'it may read/write/delete the object and read/write the state (by the ACL of the object). ' +
                    'Use it to find out in advance why an action would fail with a permissionError.',
                inputSchema: {
                    ids: z.array(z.string()).max(100).optional().describe('Object IDs to check (no wildcards)'),
                },
            },
            async ({ ids }) => {
                try {
                    return ok({ ok: true, data: await this.checkPermissions(ids || []) });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'read_file',
            {
                title: 'Read a file',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    `Read a file from an adapter file storage, e.g. "vis-2.0/main/vis-views.json". ` +
                    `At most \`length\` bytes (default ${DEFAULT_MAX_READ_BYTES}) are returned per call; ` +
                    `large files are read in chunks: when the result has \`truncated: true\`, call again with ` +
                    `\`offset\` set to the returned \`nextOffset\` until \`truncated\` is false. ` +
                    `\`size\` is the total file size in bytes. With \`download: true\` the result is a link to the whole ` +
                    `file instead, for clients that can download it themselves (e.g. Claude Code).${FILE_STORAGE_DOCS}`,
                inputSchema: {
                    path: z.string().describe('Path as "<adapter>/<dir>/<file>"'),
                    base64: z.boolean().optional().describe('Return binary content base64-encoded'),
                    offset: z
                        .number()
                        .int()
                        .min(0)
                        .optional()
                        .describe('Byte offset to start reading from (default 0)'),
                    length: z
                        .number()
                        .int()
                        .min(1)
                        .optional()
                        .describe(`Maximum number of bytes to return (default ${DEFAULT_MAX_READ_BYTES})`),
                    download: z
                        .boolean()
                        .optional()
                        .describe('Return a download link to the whole file instead of its content'),
                },
            },
            async ({ path, base64, offset, length, download: asLink }) => {
                try {
                    if (asLink) {
                        if (!canLink) {
                            throw new Error(this.linksUnavailableReason || 'Links are not available');
                        }
                        const { adapterName, fileName } = McpServer.parseFilePath(path);
                        const file = await this.adapter.readFileAsync(adapterName, fileName, {
                            user: this.user,
                        });
                        const data = Buffer.isBuffer(file.file) ? file.file : Buffer.from(file.file || '');
                        const mimeType = file.mimeType || 'application/octet-stream';
                        return ok({
                            ok: true,
                            data: {
                                path,
                                size: data.length,
                                sha256: sha256Of(data),
                                mimeType,
                                ...download(fileName.split('/').pop() || 'file', data, mimeType),
                                hint: linkHint,
                            },
                        });
                    }
                    return ok({ ok: true, data: await this.readFile(path, base64, offset, length) });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_files',
            {
                title: 'List a directory',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description: `List a directory in an adapter file storage, e.g. "vis-2.0/main" or "0_userdata.0".${
                    FILE_STORAGE_DOCS
                }`,
                inputSchema: { path: z.string().describe('Path as "<adapter>[/<dir>]"'), offset: offsetSchema },
            },
            async ({ path, offset }) => {
                try {
                    const files = await this.listFiles(path);
                    const page = fitItems(files, offset);
                    return ok({ ok: true, data: { path, files: page.items, ...pageInfo(page, files, 'files.json') } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'file_exists',
            {
                title: 'Check whether a file exists',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description: `Check whether a file exists in an adapter file storage.${FILE_STORAGE_DOCS}`,
                inputSchema: { path: z.string().describe('Path as "<adapter>/<dir>/<file>"') },
            },
            async ({ path }) => {
                try {
                    const { adapterName, fileName } = McpServer.parseFilePath(path);
                    const exists = await this.adapter.fileExistsAsync(adapterName, fileName, {
                        user: this.user,
                    });
                    return ok({ ok: true, data: { path, exists: !!exists } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        // Always-on log writing (does not change states or objects).
        server.registerTool(
            'write_log',
            {
                title: 'Write a log message',
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: false,
                },
                description: 'Write a message to the ioBroker log',
                inputSchema: {
                    message: z.string().max(LOG_MESSAGE_LENGTH),
                    level: z.enum(['error', 'warn', 'info', 'debug']).optional().describe('Log level (default "info")'),
                },
            },
            ({ message, level }): Promise<ToolResult> => {
                try {
                    const logLevel = level || 'info';
                    this.adapter.log[logLevel](message);
                    return Promise.resolve(ok({ ok: true, data: { message, level: logLevel } }));
                } catch (e) {
                    return Promise.resolve(fail(e));
                }
            },
        );

        // Object/file changes are gated behind the "allowObjectChange" option (off by default).
        if (this.config.allowObjectChange) {
            server.registerTool(
                'set_object',
                {
                    title: 'Create or update an object',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Create or update an ioBroker object. An existing object is updated by merging the ' +
                        'provided common/native: each of their keys replaces the old value, the other keys stay; ' +
                        'other fields are ignored. A missing one is created from the provided object. Fields named ' +
                        'in encryptedNative (passwords) are given in plain text and stored encrypted. The protected ' +
                        'settings of an instance (protectedNative, hidden from get_object) are kept. The result has ' +
                        'the new `ts`, the replaced values in `previous` and the keys the object did not have in ' +
                        '`newKeys`; old passwords are not returned (`previousOmitted`).',
                    inputSchema: {
                        id: z.string().describe('Object ID'),
                        // Deliberately `looseObject` and not `record`: the MCP SDK converts the tool
                        // schemas with the zod copy of its own dependency tree, which is not
                        // necessarily the one these schemas were built with. `record`'s JSON Schema
                        // processor relies on a context field that only newer zod versions create,
                        // so a split zod installation makes `tools/list` throw -32603 and the client
                        // ends up with no tools at all. `looseObject` produces the same
                        // `additionalProperties` schema and works across versions.
                        obj: z
                            .looseObject({})
                            .describe('Partial object, e.g. { "type": "state", "common": {...}, "native": {...} }'),
                        expectedTs: z.number().int().optional().describe(EXPECTED_TS_DESCRIPTION),
                    },
                },
                async ({ id, obj, expectedTs }) => {
                    try {
                        const result = await this.setObject(id, obj, expectedTs);
                        return ok({ ok: true, data: result });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'delete_object',
                {
                    title: 'Delete an object',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Delete an ioBroker object (and optionally all its children). ' +
                        'Be careful: deleting objects that were not created by the user can break adapters. ' +
                        'The result lists in `usages` where the object was still used (as find_usages finds it): ' +
                        'these places now refer to a missing object.',
                    inputSchema: {
                        id: z.string().describe('Object ID'),
                        recursive: z.boolean().optional().describe('Also delete all child objects'),
                    },
                },
                async ({ id, recursive }) => {
                    try {
                        const usages = await this.usagesBeforeDelete(id, !!recursive);
                        await confirm(
                            `Delete the object "${id}"${recursive ? ' and all its children' : ''}?${
                                usages.length
                                    ? ` It is still used in ${McpServer.usagePlaces(usages, CONFIRM_ID_COUNT)}.`
                                    : ''
                            }`,
                        );
                        await this.deleteObject(id, recursive);
                        return ok({
                            ok: true,
                            data: {
                                id,
                                deleted: true,
                                ...(usages.length
                                    ? {
                                          stillUsed: usages.length,
                                          usages: usages.slice(0, CONFIRM_ID_COUNT),
                                          hint: `These places now refer to a missing object${
                                              usages.length > CONFIRM_ID_COUNT
                                                  ? `; find_usages lists all ${usages.length}`
                                                  : ''
                                          }`,
                                      }
                                    : {}),
                            },
                        });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'replace_id',
                {
                    title: 'Replace an ID everywhere it is used',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Replace an ID with another one everywhere it is used, e.g. after a device was replaced and ' +
                        'got a new ID: in the sources of scripts (in the blocks of Blockly scripts too), as target ' +
                        'of aliases, in scenes, in rooms and functions and in the views of vis and vis-2 projects. ' +
                        'With children=true the IDs below it are replaced too and keep their rest ' +
                        '("zigbee.0.old.state" becomes "zigbee.0.new.state"). The objects themselves are not ' +
                        'renamed. An ID in the settings of other objects (e.g. of an instance) is not replaced but ' +
                        'listed in `notReplaced`. Running scripts restart with the changed source. ' +
                        `${this.config.allowScriptChange ? '' : 'Scripts are not changed: that needs "Allow changing scripts". '}` +
                        'With dryRun=true nothing is changed and the result lists the changes.',
                    inputSchema: {
                        id: z.string().min(1).describe('The ID to replace, e.g. "zigbee.0.00158d0001a2b3c4" (no "*")'),
                        newId: z.string().min(1).describe('The new ID'),
                        children: z.boolean().optional().describe('Replace the IDs below it too, keeping their rest'),
                        scope: z
                            .array(z.enum(REPLACE_SCOPES))
                            .optional()
                            .describe('Where to replace (default: everywhere it can)'),
                        dryRun: z.boolean().optional().describe('Only list the changes, change nothing'),
                    },
                },
                async ({ id, newId, children, scope, dryRun }) => {
                    try {
                        const plan = await this.planReplacement(id, newId, !!children, scope || []);
                        if (dryRun || !plan.changes.length) {
                            return ok({ ok: true, data: { ...McpServer.planResult(plan), dryRun: !!dryRun } });
                        }
                        const targets = plan.changes.map(change => change.id);
                        const more = targets.length - CONFIRM_ID_COUNT;
                        await confirm(
                            `Replace "${id}"${children ? ' and the IDs below it' : ''} with "${newId}" in ` +
                                `${targets.length} object(s) or file(s): ${targets.slice(0, CONFIRM_ID_COUNT).join(', ')}` +
                                `${more > 0 ? ` and ${more} more` : ''}?`,
                        );
                        return ok({ ok: true, data: await this.applyReplacement(plan, newId) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'repair_history',
                {
                    title: 'Repair the history of a state',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                    description:
                        'Repair the stored history of a state in history, sql or influxdb. action "delete" deletes ' +
                        'the values between `start` and `end`, with `above` or `below` only those above or below ' +
                        'a limit (e.g. the spikes of a sensor). action "shift" adds `offset` to the values between ' +
                        '`start` and `end`, e.g. to fix the jump of a meter reading after a reset or a new meter; ' +
                        'without `offset` the first value from `start` on continues the last one before it. Values ' +
                        'logged after `end` are not changed, nor the ones logged later. With dryRun=true nothing is changed and the result ' +
                        'shows the values it would change. Deleted values cannot be restored. Times are ISO 8601, ' +
                        'without a time zone in the one of the host.',
                    inputSchema: {
                        id: z.string().min(1).describe('State ID, e.g. "shelly.0.meter.energy"'),
                        action: z.enum(['delete', 'shift']).describe('"delete" values or "shift" them by an offset'),
                        start: z.string().min(1).describe('First moment of the range, e.g. "2026-12-01T00:00"'),
                        end: z.string().optional().describe('Last moment of the range (default: now)'),
                        above: z.number().optional().describe('delete: only the values above this'),
                        below: z.number().optional().describe('delete: only the values below this'),
                        offset: z
                            .number()
                            .optional()
                            .describe(
                                'shift: add this to each value (default: so that the jump at `start` disappears)',
                            ),
                        instance: z
                            .string()
                            .optional()
                            .describe('History instance, e.g. "sql.0" (default: the one that logs the state)'),
                        dryRun: z.boolean().optional().describe('Only show what would change, change nothing'),
                    },
                },
                async ({ dryRun, ...args }) => {
                    try {
                        const plan = await this.planHistoryRepair(args);
                        if (dryRun || !plan.count) {
                            return ok({ ok: true, data: { ...McpServer.repairPreview(plan), dryRun: !!dryRun } });
                        }
                        await confirm(
                            plan.action === 'delete'
                                ? `Delete ${plan.more ? 'more than ' : ''}${plan.count} value(s) of "${plan.id}" in ${plan.instance} between ` +
                                      `${McpServer.historyTime(plan.start)} and ${McpServer.historyTime(plan.end)}` +
                                      `${plan.filter ? ` (${plan.filter})` : ''}? Deleted values cannot be restored.`
                                : `Add ${plan.offset} to ${plan.count} value(s) of "${plan.id}" in ${plan.instance} ` +
                                      `between ${McpServer.historyTime(plan.start)} and ${McpServer.historyTime(plan.end)}?`,
                        );
                        return ok({ ok: true, data: await this.applyHistoryRepair(plan) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'delete_orphan_states',
                {
                    title: 'Delete states without object',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Delete states that have no object, as found by find_orphan_states, e.g. the states left ' +
                        'over from a deleted instance. `ids` are the IDs of the states, or patterns with "*" whose ' +
                        'states without object are all deleted, e.g. "system.adapter.vis.0.*". Every state is ' +
                        'checked again before it is deleted: a state with an object and the upload progress of an ' +
                        'adapter are skipped, so this tool never deletes the value of an existing state.',
                    inputSchema: {
                        ids: z
                            .array(z.string().min(1))
                            .min(1)
                            .describe('IDs of the states without object, wildcards "*" allowed'),
                    },
                },
                async ({ ids }) => {
                    try {
                        const selected = await this.selectOrphanStates(ids);
                        if (selected.orphans.length) {
                            const more = selected.orphans.length - CONFIRM_ID_COUNT;
                            await confirm(
                                `Delete ${selected.orphans.length} state(s) without object: ` +
                                    `${selected.orphans.slice(0, CONFIRM_ID_COUNT).join(', ')}` +
                                    `${more > 0 ? ` and ${more} more` : ''}?`,
                            );
                        }
                        const { deleted, skipped, failed } = await this.deleteOrphanStates(selected.orphans);
                        return ok({
                            ok: true,
                            data: {
                                deleted,
                                skipped: [...selected.skipped, ...skipped],
                                ...(failed.length ? { failed } : {}),
                            },
                        });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'create_state',
                {
                    title: 'Create a state',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: false,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                    description:
                        'Create a new state object (e.g. under "0_userdata.0."). Fails if the object already ' +
                        'exists - use set_object to modify existing objects.',
                    inputSchema: {
                        id: z.string().describe('Full state ID, e.g. "0_userdata.0.myState"'),
                        name: z.string().optional().describe('Display name (defaults to the last ID segment)'),
                        type: z
                            .enum(['boolean', 'number', 'string', 'array', 'object', 'mixed'])
                            .optional()
                            .describe('Value type of the state (default "mixed")'),
                        role: z
                            .string()
                            .optional()
                            .describe('Role, e.g. switch.light, value.temperature (default "state")'),
                        read: z.boolean().optional().describe('Readable (default true)'),
                        write: z.boolean().optional().describe('Writable (default true)'),
                        unit: z.string().optional(),
                        min: z.number().optional(),
                        max: z.number().optional(),
                        step: z.number().optional(),
                        def: stateValueSchema.optional().describe('Initial value (written with ack=true)'),
                        desc: z.string().optional().describe('Description'),
                    },
                },
                async args => {
                    try {
                        return ok({ ok: true, data: await this.createState(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'create_scene',
                {
                    title: 'Create or update a scene',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Create or update a scene for the ioBroker "scenes" adapter: a named collection of ' +
                        'state/value pairs applied together (e.g. "movie night" dims lights and closes blinds). ' +
                        'Activate the scene by setting its state to true. Requires an installed scene instance. ' +
                        'The result has the new `ts` and, when an existing scene was replaced, the old object in ' +
                        '`previous`.',
                    inputSchema: {
                        name: z.string().describe('Scene name, becomes part of the ID (e.g. "movie_night")'),
                        members: z
                            .array(
                                z.object({
                                    id: z.string().describe('State ID to set'),
                                    value: stateValueSchema.describe('Value applied when the scene is activated'),
                                }),
                            )
                            .describe('State/value pairs that define the scene'),
                        instance: z.string().optional().describe('Scene adapter instance (default "scene.0")'),
                        description: z.string().optional(),
                        expectedTs: z.number().int().optional().describe(EXPECTED_TS_DESCRIPTION),
                    },
                },
                async args => {
                    try {
                        return ok({ ok: true, data: await this.createScene(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'create_alias',
                {
                    title: 'Create an alias',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: false,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                    description:
                        'Create an alias state (alias.0.*) that points to another state, e.g. to give a device a ' +
                        'stable, readable id that survives replacing the hardware. Type, role, unit and limits are ' +
                        'copied from the target. With write_target, reading and writing use different states ' +
                        '(e.g. a thermostat with separate actual and set values). Fails if the alias exists.',
                    inputSchema: {
                        id: z.string().describe('Alias id, e.g. "livingroom.ceiling_light" (becomes alias.0.…)'),
                        target: z.string().describe('State the alias reads (and writes), e.g. "hue.0.light.state"'),
                        write_target: z.string().optional().describe('Different state for writing'),
                        name: z.string().optional().describe('Display name (default: name of the target)'),
                        role: z.string().optional().describe('Role (default: role of the target)'),
                        unit: z.string().optional().describe('Unit (default: unit of the target)'),
                    },
                },
                async args => {
                    try {
                        return ok({ ok: true, data: await this.createAlias(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'write_file',
                {
                    title: 'Write a file',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        `Write a file to an adapter file storage, e.g. "vis-2.0/main/vis-views.json". The content is ` +
                        `given directly or, for a large file, as the upload_id of a file uploaded via ` +
                        `prepare_upload. The result has \`size\` and \`sha256\` of the previous file in \`previous\`.${
                            FILE_STORAGE_DOCS
                        }`,
                    inputSchema: {
                        path: z.string().describe('Path as "<adapter>/<dir>/<file>"'),
                        content: z.string().optional().describe('File content (UTF-8, or base64 when base64=true)'),
                        base64: z.boolean().optional().describe('Treat content as base64-encoded binary'),
                        upload_id: z.string().optional().describe('Id of a file uploaded via prepare_upload'),
                        expectedSha256: z
                            .string()
                            .regex(/^[a-f0-9]{64}$/)
                            .optional()
                            .describe(
                                '`sha256` of the file as last read: the file is not written if it was changed since',
                            ),
                    },
                },
                async ({ path, content, base64, upload_id, expectedSha256 }) => {
                    try {
                        if ((content === undefined) === (upload_id === undefined)) {
                            throw new Error('Give either "content" or "upload_id"');
                        }
                        const previous = await this.fileDigest(path);
                        if (expectedSha256 !== undefined && previous?.sha256 !== expectedSha256) {
                            throw new Error(
                                previous
                                    ? `File "${path}" was changed since it was read: its sha256 is ${previous.sha256}. ` +
                                          'Read it again and redo the change on the current version'
                                    : `File "${path}" does not exist (anymore): read it again`,
                            );
                        }
                        const written = { path, created: !previous, ...(previous ? { previous } : {}) };
                        if (upload_id !== undefined) {
                            const upload = this.getUpload(upload_id);
                            const { adapterName, fileName } = McpServer.parseFilePath(path);
                            await this.adapter.writeFileAsync(adapterName, fileName, fs.readFileSync(upload.file), {
                                user: this.user,
                            });
                            this.removeTransfer(upload_id);
                            return ok({ ok: true, data: { ...written, size: upload.size } });
                        }
                        await this.writeFile(path, content!, base64);
                        return ok({ ok: true, data: written });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'delete_file',
                {
                    title: 'Delete a file',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description: `Delete a file from an adapter file storage.${FILE_STORAGE_DOCS}`,
                    inputSchema: { path: z.string().describe('Path as "<adapter>/<dir>/<file>"') },
                },
                async ({ path }) => {
                    try {
                        const { adapterName, fileName } = McpServer.parseFilePath(path);
                        await this.adapter.delFileAsync(adapterName, fileName, { user: this.user });
                        return ok({ ok: true, data: { path, deleted: true } });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'rename_file',
                {
                    title: 'Rename or move a file',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                    description:
                        `Rename or move a file/directory within the same adapter file storage, ` +
                        `e.g. "vis-2.0/main/a.json" -> "vis-2.0/backup/a.json".${FILE_STORAGE_DOCS}`,
                    inputSchema: {
                        path: z.string().describe('Current path as "<adapter>/<dir>/<file>"'),
                        new_path: z.string().describe('New path as "<adapter>/<dir>/<file>" (same adapter)'),
                    },
                },
                async ({ path, new_path }) => {
                    try {
                        await this.renameFile(path, new_path);
                        return ok({ ok: true, data: { path: new_path } });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'mkdir',
                {
                    title: 'Create a directory',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: false,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description: `Create a directory in an adapter file storage, e.g. "0_userdata.0/my-folder".${
                        FILE_STORAGE_DOCS
                    }`,
                    inputSchema: { path: z.string().describe('Path as "<adapter>/<dir>"') },
                },
                async ({ path }) => {
                    try {
                        const { adapterName, dirName } = McpServer.parseDirPath(path);
                        if (!dirName) {
                            throw new Error(
                                'Path must contain a directory after the adapter, e.g. "0_userdata.0/my-folder"',
                            );
                        }
                        await this.adapter.mkdirAsync(adapterName, dirName, { user: this.user });
                        return ok({ ok: true, data: { path } });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );
        }

        server.registerTool(
            'list_adapter_updates',
            {
                title: 'List adapter updates',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'List the installed adapters that have a newer version in the active repository: installed ' +
                    'and available version, the release notes of the versions in between (newest first) and what ' +
                    'the available version requires (Node.js, js-controller, other adapters). `newsComplete` is ' +
                    'false when the repository has no release notes back to the installed version. Reads the ' +
                    'already-downloaded repository (no network).',
                inputSchema: {
                    adapter: z.string().optional().describe('Only this adapter, e.g. "hue"'),
                    news: z.boolean().optional().describe('Include the release notes (default true)'),
                    language: z
                        .enum(LANGUAGES)
                        .optional()
                        .describe('Language of titles and release notes (defaults to the adapter language)'),
                    offset: offsetSchema,
                },
            },
            async ({ adapter, news, language, offset }) => {
                try {
                    const updates = await this.listAdapterUpdates({ adapter, news, language });
                    const page = fitItems(updates, offset);
                    return ok({
                        ok: true,
                        data: { updates: page.items, ...pageInfo(page, updates, 'updates.json') },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_notifications',
            {
                title: 'List system notifications',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'List the current system notifications of the hosts, as shown by the bell in ioBroker.admin ' +
                    '(e.g. disk space low, adapter crashed repeatedly, adapter updates). Each entry has host, ' +
                    'scope, category, severity, the affected instance and its messages.',
                inputSchema: {
                    host: z.string().optional().describe('Only this host (default: all running hosts)'),
                    language: z.enum(LANGUAGES).optional().describe('Language for names and descriptions'),
                },
            },
            async args => {
                try {
                    return ok({ ok: true, data: { notifications: await this.listNotifications(args) } });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'diagnose',
            {
                title: 'Find problems of the installation',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Find common problems of the installation in one call: instances that are enabled but do not ' +
                    'run or are not connected, unreachable devices and low batteries, aliases that point to ' +
                    'missing objects, scripts stopped by an error or whose javascript instance does not run, ' +
                    'members of rooms and functions that no longer exist, settings for instances that no longer ' +
                    'exist (e.g. history), hosts that do not run or are low on disk space or memory, missing or ' +
                    `old backups (backitup, older than ${BACKUP_MAX_AGE_DAYS} days), system notifications and ` +
                    `the errors in the log of the last ${LOG_ERROR_HOURS} hours. Each finding has severity ` +
                    '(error, warning, info), scope, the ID it is about and a message; sorted by severity. ' +
                    '"security" (administrators only) reports web servers reachable from the network without ' +
                    'login or HTTPS, expired certificates, database servers open to the network, the default ' +
                    'password of the user admin, the members of the group administrator, registered OAuth ' +
                    'clients and open MCP sessions; it returns no passwords or keys. ' +
                    '`scope` limits the checks; "orphans" (states without object, reads every state) is only ' +
                    'checked when named.',
                inputSchema: {
                    scope: z
                        .array(z.enum(DIAGNOSIS_SCOPES))
                        .optional()
                        .describe('Only these checks (default: all but "orphans")'),
                    offset: offsetSchema,
                },
            },
            async ({ scope, offset }) => {
                try {
                    const result = await this.diagnose(scope || []);
                    const page = fitItems(result.findings, offset);
                    return ok({
                        ok: true,
                        data: {
                            ...result,
                            findings: page.items,
                            ...pageInfo(page, result.findings, 'findings.json'),
                        },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_scripts',
            {
                title: 'List scripts',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'List the scripts of the javascript adapter (JavaScript, TypeScript, Blockly, Rules) with ' +
                    'id, name, type, whether they run, and the javascript instance - without the source.',
                inputSchema: {
                    folder: z.string().optional().describe('Only scripts in this folder, e.g. "common" or "lights"'),
                    offset: offsetSchema,
                },
            },
            async ({ folder, offset }) => {
                try {
                    const scripts = await this.listScripts(folder);
                    const page = fitItems(scripts, offset);
                    return ok({
                        ok: true,
                        data: { scripts: page.items, ...pageInfo(page, scripts, 'scripts.json') },
                    });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'get_script',
            {
                title: 'Read a script',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Read a script of the javascript adapter including its source code. A source too long for ' +
                    'one answer is read in parts: set `offset` to 0, and while the result has `truncated: true`, ' +
                    'call again with `offset` set to the returned `nextOffset`. `size` is the source size in bytes.',
                inputSchema: {
                    id: z
                        .string()
                        .describe(
                            'Script id, e.g. "script.js.common.lights" or "common.lights". A full id like ' +
                                '`script.js.MyScript` addresses the root folder; a bare name without folder ' +
                                'defaults to the `common` folder.',
                        ),
                    offset: z
                        .number()
                        .int()
                        .min(0)
                        .optional()
                        .describe('Return only a part of the source, from this byte on (0 for the first part)'),
                    length: z
                        .number()
                        .int()
                        .min(1)
                        .optional()
                        .describe(`Maximum number of source bytes to return (default ${DEFAULT_MAX_READ_BYTES})`),
                },
            },
            async ({ id, offset, length }) => {
                try {
                    const script = await this.getScriptObject(id);
                    const info = this.scriptInfo(script.id, script.obj, true);
                    if (offset === undefined && length === undefined) {
                        return ok({ ok: true, data: info });
                    }
                    const source = Buffer.from(info.source as string, 'utf8');
                    // Quotes and backslashes are escaped twice on the wire (up to 4 bytes each): halve the part
                    // until it fits into a tool result
                    let max = length ?? DEFAULT_MAX_READ_BYTES;
                    for (;;) {
                        const part = readWindow(source, true, offset ?? 0, max);
                        const result = {
                            ok: true,
                            data: {
                                ...info,
                                source: part.content,
                                size: part.size,
                                offset: part.offset,
                                length: part.length,
                                truncated: part.truncated,
                                ...(part.truncated ? { nextOffset: part.nextOffset } : {}),
                            },
                        };
                        if (max <= 1 || wireSize(JSON.stringify(result)) <= MAX_RESULT_BYTES) {
                            return ok(result);
                        }
                        // A part never splits a character, so it can be longer than `max`
                        max = Math.floor(Math.min(max, part.length) / 2);
                    }
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'check_script',
            {
                title: 'Check a script',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Check a JavaScript or TypeScript for the javascript adapter without saving or running it: ' +
                    'its syntax and, for TypeScript, the errors of the compiler with the declarations of the global ' +
                    'scripts. Each problem has its line and column (from 1) in the given source. `wouldRun` tells ' +
                    'whether the javascript instance would start it. With a javascript adapter that cannot check ' +
                    'scripts yet, a JavaScript is checked for its syntax only (`checkedBy: "mcp"`) and a TypeScript ' +
                    'is not checked (`checked: false`).',
                inputSchema: {
                    source: z.string().describe('The complete source code'),
                    engineType: z
                        .enum(['Javascript/js', 'TypeScript/ts'])
                        .optional()
                        .describe('Script language (default "Javascript/js")'),
                    instance: z.string().optional().describe('javascript instance (default "javascript.0")'),
                },
            },
            async args => {
                try {
                    return ok({ ok: true, data: await this.checkScript(args) });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'storage_usage',
            {
                title: 'Show what fills the databases',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Show what fills the databases of ioBroker: the objects and the states per adapter instance ' +
                    '(count and size as JSON, by object type) with the largest single objects and states (states ' +
                    'without object are not counted, find_orphan_states finds them), and with ' +
                    'scope "history" per history instance (history, sql, influxdb) the logged states with the most ' +
                    'values and bytes. "history" makes each history adapter count all its stored values, which can ' +
                    'take long on a large database, so it is only checked when named; it needs a history adapter ' +
                    'that answers the message getDpStatistics.',
                inputSchema: {
                    scope: z
                        .array(z.enum(STORAGE_SCOPES))
                        .optional()
                        .describe('What to measure (default: "objects" and "states")'),
                    top: z
                        .number()
                        .int()
                        .min(1)
                        .max(100)
                        .optional()
                        .describe(
                            `How many of the largest owners, objects, states and logged states (default ${STORAGE_TOP})`,
                        ),
                },
            },
            async ({ scope, top }) => {
                try {
                    return ok({ ok: true, data: await this.storageUsage(scope || [], top ?? STORAGE_TOP) });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        server.registerTool(
            'list_backups',
            {
                title: 'List the backups',
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
                description:
                    'Show the backups of the backup adapter (backitup): whether a backup runs now and its progress, ' +
                    'the last and the next run of the ioBroker backup and of the Homematic CCU backup, and the last ' +
                    `runs with time, storage, size and error (at most ${BACKUP_LIST_COUNT}). With \`stored\` also ` +
                    'the backup files in the storages (local, NAS, FTP, WebDAV, Dropbox, Google Drive, OneDrive), ' +
                    'newest first; backitup takes a few seconds per storage for that.',
                inputSchema: {
                    instance: z.string().optional().describe('backitup instance (default: the first one)'),
                    stored: z.boolean().optional().describe('Also list the backup files in the storages'),
                    storage: z
                        .string()
                        .optional()
                        .describe('Only the files of this storage, e.g. "local" or "dropbox" (implies stored)'),
                },
            },
            async args => {
                try {
                    return ok({ ok: true, data: await this.listBackups(args) });
                } catch (e) {
                    return fail(e);
                }
            },
        );

        if (this.config.allowSetState) {
            server.registerTool(
                'start_backup',
                {
                    title: 'Start a backup',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: false,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                    description:
                        'Start a backup of the backup adapter (backitup) now: "iobroker" (the installation and, as ' +
                        'set in backitup, its databases and other data) or "ccu" (a Homematic CCU). It runs for ' +
                        'minutes in the background, also if its schedule is off, and deletes no older backups; ' +
                        'list_backups shows whether it runs and its result. A backup that already runs is not ' +
                        'started again.',
                    inputSchema: {
                        type: z.enum(BACKUP_TYPES).optional().describe('What to back up (default "iobroker")'),
                        instance: z.string().optional().describe('backitup instance (default: the first one)'),
                    },
                },
                async args => {
                    try {
                        return ok({ ok: true, data: await this.startBackup(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'clear_notifications',
                {
                    title: 'Acknowledge notifications',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Acknowledge (delete) system notifications of a host - all, or only those of one scope, ' +
                        'category and/or instance as returned by list_notifications.',
                    inputSchema: {
                        host: z.string().optional().describe('Host (default: the host of this instance)'),
                        scope: z.string().optional().describe('e.g. "system"'),
                        category: z.string().optional().describe('e.g. "diskSpaceIssues"'),
                        instance: z.string().optional().describe('e.g. "hue.0"'),
                    },
                },
                async args => {
                    try {
                        return ok({ ok: true, data: await this.clearNotifications(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );
        }

        if (this.config.allowInstanceControl) {
            const instanceSchema = { id: z.string().describe('Instance, e.g. "hue.0"') };
            server.registerTool(
                'start_instance',
                {
                    title: 'Start an instance',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: false,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description: 'Start (enable) an adapter instance',
                    inputSchema: instanceSchema,
                },
                async ({ id }) => {
                    try {
                        return ok({ ok: true, data: await this.setInstanceEnabled(id, true) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'stop_instance',
                {
                    title: 'Stop an instance',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Stop (disable) an adapter instance. It stays stopped until it is started again, also ' +
                        'after a restart of ioBroker.',
                    inputSchema: instanceSchema,
                },
                async ({ id }) => {
                    try {
                        await confirm(`Stop the instance "${id}"?`);
                        return ok({ ok: true, data: await this.setInstanceEnabled(id, false) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'restart_instance',
                {
                    title: 'Restart an instance',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                    description: 'Restart a running adapter instance, e.g. after changing its configuration',
                    inputSchema: instanceSchema,
                },
                async ({ id }) => {
                    try {
                        return ok({ ok: true, data: await this.restartInstance(id) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'set_log_level',
                {
                    title: 'Set the log level of an instance',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Change the log level of an adapter instance, e.g. to "debug" to analyze a problem with ' +
                        'get_logs. By default only until the next start of the instance and without a restart; ' +
                        'with persistent=true it is stored in the instance configuration (restarts the instance).',
                    inputSchema: {
                        id: z.string().describe('Instance, e.g. "hue.0"'),
                        level: z.enum(['silly', 'debug', 'info', 'warn', 'error']),
                        persistent: z.boolean().optional().describe('Store it permanently (default false)'),
                    },
                },
                async ({ id, level, persistent }) => {
                    try {
                        return ok({ ok: true, data: await this.setLogLevel(id, level, persistent) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );
        }

        if (this.config.allowAdapterManagement) {
            const timeoutSchema = z
                .number()
                .int()
                .min(1)
                .max(3600)
                .optional()
                .describe(
                    `Seconds to wait (default ${DEFAULT_INSTALL_TIMEOUT}); the command keeps running on the host after that`,
                );

            server.registerTool(
                'add_instance',
                {
                    title: 'Add an adapter instance',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: false,
                        idempotentHint: false,
                        openWorldHint: true,
                    },
                    description:
                        'Create a new instance of an adapter from the repository (`iobroker add`). Installs the ' +
                        'adapter first if it is not installed yet. Find adapters with search_adapter_repository.',
                    inputSchema: {
                        adapter: z.string().describe('Adapter name, e.g. "hue"'),
                        instance: z.number().int().min(0).optional().describe('Instance number (default: next free)'),
                        host: z.string().optional().describe('Host (default: the host of this instance)'),
                        timeout: timeoutSchema,
                    },
                },
                async args => {
                    try {
                        return ok({ ok: true, data: await this.addInstance(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'delete_instance',
                {
                    title: 'Delete an adapter instance',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                    description:
                        'Delete an adapter instance with its configuration, objects and states (`iobroker del`). ' +
                        'This cannot be undone.',
                    inputSchema: {
                        id: z.string().describe('Instance, e.g. "hue.0"'),
                        timeout: timeoutSchema,
                    },
                },
                async args => {
                    try {
                        // Before asking: the user should not confirm what is denied anyway
                        await this.assertOtherPermission('execute', 'run commands on a host');
                        await confirm(
                            `Delete the instance "${args.id}" with its configuration, objects and states? This cannot be undone.`,
                        );
                        return ok({ ok: true, data: await this.deleteInstance(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'upgrade_adapter',
                {
                    title: 'Upgrade an adapter',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: true,
                    },
                    description:
                        'Upgrade an installed adapter to the version of the active repository or to the given ' +
                        'version (`iobroker upgrade`). Its instances are restarted. See list_adapter_updates.',
                    inputSchema: {
                        adapter: z.string().describe('Adapter name, e.g. "hue"'),
                        version: z.string().optional().describe('Version (default: the repository version)'),
                        host: z.string().optional().describe('Host (default: the host of this instance)'),
                        timeout: timeoutSchema,
                    },
                },
                async args => {
                    try {
                        await this.assertOtherPermission('execute', 'run commands on a host');
                        await confirm(
                            `Upgrade the adapter "${args.adapter}"${args.version ? ` to ${args.version}` : ''}?`,
                        );
                        return ok({ ok: true, data: await this.upgradeAdapter(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );
        }

        // Large files cannot pass through the model: the client uploads them with a separate program
        if (canLink && (this.config.allowObjectChange || this.config.allowPackageInstall)) {
            server.registerTool(
                'prepare_upload',
                {
                    title: 'Prepare a file upload',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: false,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                    description:
                        'Get a one-time link to upload a file that is too large for a tool argument, e.g. a .tgz ' +
                        'for install_package or a big file for write_file, for clients that can send local files ' +
                        '(e.g. Claude Code). The file is sent to the link with an HTTP PUT; the returned upload_id ' +
                        `is then accepted by install_package and write_file. Valid for ${TRANSFER_TTL / 60_000} minutes, ` +
                        `up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`,
                    inputSchema: {
                        name: z.string().describe('File name, e.g. "iobroker.hue-3.9.1.tgz"'),
                    },
                },
                ({ name }) => {
                    try {
                        const token = this.createTransfer('upload', name);
                        const url = this.transferUrl(baseUrl, token);
                        return Promise.resolve(
                            ok({
                                ok: true,
                                data: {
                                    upload_id: token,
                                    url,
                                    method: 'PUT',
                                    expires_in: TRANSFER_TTL / 1000,
                                    command: `curl -T "${name}" "${url}"`,
                                },
                            }),
                        );
                    } catch (e) {
                        return Promise.resolve(fail(e));
                    }
                },
            );
        }

        // Installing packages runs arbitrary code on the host, so it is a separate opt-in for developers.
        if (this.config.allowPackageInstall) {
            server.registerTool(
                'install_package',
                {
                    title: 'Install an adapter package',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: false,
                        openWorldHint: true,
                    },
                    description:
                        'Developer tool: install an ioBroker adapter package on a host, like "Install from custom ' +
                        'URL" / "file" in ioBroker.admin (`iobroker url`). Give exactly one of: `source` - an npm ' +
                        'package ("iobroker.hue@3.9.0" or just "hue"), a GitHub repository ' +
                        '("ioBroker/ioBroker.hue#main" or https URL), an https URL of a .tgz or a .tgz path on the ' +
                        'target host; `file_path` - a .tgz in the ioBroker file storage ("0_userdata.0/x.tgz"); or ' +
                        '`file_name` + `file_content` - a small .tgz as base64; or `upload_id` - a .tgz uploaded ' +
                        'via prepare_upload (for large files). A .tgz for another host than the one of this MCP ' +
                        `server is sent along with the command and can have at most ${MAX_CMD_FILE_BYTES / 1024 / 1024} MB. ` +
                        'Waits until the installation is ' +
                        'finished (or `timeout`), returns the exit code and the last output lines. Enabled instances ' +
                        'of the adapter are restarted afterwards; no new instance is created. `instances` tells for ' +
                        'each restarted instance whether it came up again (alive) within `start_timeout` and its ' +
                        'first log lines since the restart.',
                    inputSchema: {
                        source: z
                            .string()
                            .optional()
                            .describe('npm package, GitHub repository, https URL or path of a .tgz on the host'),
                        file_path: z
                            .string()
                            .optional()
                            .describe('.tgz in the ioBroker file storage as "<adapter>/<dir>/<file>.tgz"'),
                        file_name: z
                            .string()
                            .optional()
                            .describe('File name of the .tgz in file_content, e.g. "iobroker.hue-3.9.0.tgz"'),
                        file_content: z.string().optional().describe('The .tgz file as base64'),
                        upload_id: z.string().optional().describe('Id of a .tgz uploaded via prepare_upload'),
                        host: z.string().optional().describe('Target host (default: the host of this instance)'),
                        debug: z.boolean().optional().describe('Install with --debug for more output'),
                        restart_instances: z
                            .boolean()
                            .optional()
                            .describe('Restart enabled instances of the adapter after installing (default true)'),
                        start_timeout: z
                            .number()
                            .int()
                            .min(0)
                            .max(300)
                            .optional()
                            .describe(
                                `Seconds to wait for the restarted instances to come up (default ${DEFAULT_START_TIMEOUT}, 0 = do not wait)`,
                            ),
                        timeout: z
                            .number()
                            .int()
                            .min(1)
                            .max(3600)
                            .optional()
                            .describe(
                                `Seconds to wait for the installation (default ${DEFAULT_INSTALL_TIMEOUT}); it keeps running on the host after that`,
                            ),
                    },
                },
                async args => {
                    try {
                        await this.assertOtherPermission('execute', 'run commands on a host');
                        await confirm(
                            `Install the package "${args.source || args.file_path || args.file_name || args.upload_id}"? It runs with full rights on the host.`,
                        );
                        return ok({ ok: true, data: await this.installPackage(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );
        }

        if (this.config.allowScriptChange) {
            const engineTypeSchema = z
                .enum(['Javascript/js', 'TypeScript/ts'])
                .optional()
                .describe('Script language (default "Javascript/js")');
            const scriptIdHint =
                'A full id like `script.js.MyScript` addresses the root folder; a bare name without folder ' +
                'defaults to the `common` folder.';

            server.registerTool(
                'set_script',
                {
                    title: 'Create or change a script',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description:
                        'Create a JavaScript/TypeScript script of the javascript adapter or replace the source of ' +
                        'an existing one (a running script restarts with the new source). New scripts are created ' +
                        'disabled unless enabled=true; missing folders are created. Blockly and Rules scripts ' +
                        'cannot be changed. The source is checked first like check_script: with errors it is not ' +
                        'saved, unless force=true. Test code first with run_script. The result has the problems ' +
                        'found in `check`, the new `ts` and, for an existing script, the replaced `source`, `name` ' +
                        'and `enabled` in `previous` (a large source as a download link).',
                    inputSchema: {
                        id: z
                            .string()
                            .describe(`Script id, e.g. "common.lights" (folder "common") or "lights". ${scriptIdHint}`),
                        source: z.string().describe('The complete source code'),
                        engineType: engineTypeSchema,
                        name: z.string().optional().describe('Display name (default: last part of the id)'),
                        enabled: z.boolean().optional().describe('Start (true) or stop (false) the script'),
                        instance: z.string().optional().describe('javascript instance (default "javascript.0")'),
                        expectedTs: z
                            .number()
                            .int()
                            .optional()
                            .describe('`ts` of the script as last read: the change is refused if it was changed since'),
                        force: z.boolean().optional().describe('Save also if check_script finds errors'),
                    },
                },
                async args => {
                    try {
                        const check = await this.checkScriptBeforeSaving(args);
                        await confirm(`Save the script "${args.id}"${args.enabled ? ' and start it' : ''}?`);
                        const result = await this.setScript(args);
                        const previous = result.previous as { source: string } | undefined;
                        if (previous && wireSize(previous.source) > MAX_PREVIOUS_SOURCE_BYTES) {
                            // Too large to send along: as a link, or only its size
                            const size = Buffer.byteLength(previous.source);
                            result.previous = canLink
                                ? {
                                      ...previous,
                                      source: undefined,
                                      size,
                                      ...download('previous-source.js', previous.source, 'text/plain'),
                                  }
                                : { ...previous, source: undefined, size, sourceOmitted: true };
                        }
                        return ok({ ok: true, data: check ? { ...result, check } : result });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'enable_script',
                {
                    title: 'Start or stop a script',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description: 'Start (enabled=true) or stop (enabled=false) a script of the javascript adapter',
                    inputSchema: {
                        id: z.string().describe(`Script id, e.g. "script.js.common.lights". ${scriptIdHint}`),
                        enabled: z.boolean(),
                    },
                },
                async ({ id, enabled }) => {
                    try {
                        return ok({ ok: true, data: await this.enableScript(id, enabled) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'delete_script',
                {
                    title: 'Delete a script',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: true,
                        openWorldHint: false,
                    },
                    description: 'Delete a script of the javascript adapter',
                    inputSchema: {
                        id: z.string().describe(`Script id, e.g. "script.js.common.lights". ${scriptIdHint}`),
                    },
                },
                async ({ id }) => {
                    try {
                        await confirm(`Delete the script "${id}"?`);
                        return ok({ ok: true, data: await this.deleteScript(id) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );

            server.registerTool(
                'run_script',
                {
                    title: 'Run code once',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: false,
                        openWorldHint: false,
                    },
                    description:
                        'Run JavaScript/TypeScript once in the javascript adapter, with the same API as a script ' +
                        '(getState, setState, log, ...), and return everything it logged. Nothing is stored; ' +
                        'timers and subscriptions end after `timeout`. Use it to test code before set_script. ' +
                        'Requires javascript adapter 10.1.0 or newer.',
                    inputSchema: {
                        source: z.string().describe('The code, e.g. log(getState("hue.0.light.state").val)'),
                        engineType: engineTypeSchema,
                        timeout: z
                            .number()
                            .int()
                            .min(0)
                            .max(60000)
                            .optional()
                            .describe('Milliseconds to collect asynchronous output (default 5000)'),
                        instance: z.string().optional().describe('javascript instance (default "javascript.0")'),
                    },
                },
                async args => {
                    try {
                        await this.assertOtherPermission('sendto', 'send messages to adapters');
                        await confirm('Run the code in the javascript adapter?');
                        return ok({ ok: true, data: await this.runScript(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );
        }

        if (this.config.sendToAllowlist) {
            server.registerTool(
                'send_to',
                {
                    title: 'Send a message to an adapter',
                    annotations: {
                        readOnlyHint: false,
                        destructiveHint: true,
                        idempotentHint: false,
                        openWorldHint: true,
                    },
                    description:
                        'Send a message to an adapter instance (`sendTo`) and return its answer, e.g. a Telegram ' +
                        'message ({instance:"telegram.0", command:"send", message:{text:"Hi"}}) or a backup ' +
                        `(backitup.0, "oneClick"). Allowed instances: ${this.config.sendToAllowlist}. The commands ` +
                        'and the message format are described in the documentation of each adapter.',
                    inputSchema: {
                        instance: z.string().describe('Instance, e.g. "telegram.0"'),
                        command: z.string().describe('Command, e.g. "send"'),
                        message: z
                            .union([z.looseObject({}), z.string()])
                            .optional()
                            .describe('Message payload (object or string)'),
                        timeout: z
                            .number()
                            .int()
                            .min(100)
                            .max(120000)
                            .optional()
                            .describe('Milliseconds to wait for the answer (default 10000)'),
                    },
                },
                async args => {
                    try {
                        await this.assertOtherPermission('sendto', 'send messages to adapters');
                        await confirm(`Send "${args.command}" to "${args.instance}"?`);
                        return ok({ ok: true, data: await this.sendToInstance(args) });
                    } catch (e) {
                        return fail(e);
                    }
                },
            );
        }

        // --- Prompts: ready-made workflows that MCP clients offer as slash commands ---
        server.registerPrompt(
            'diagnose_adapter',
            {
                title: 'Diagnose an adapter',
                description: 'Find out why an adapter instance does not work and suggest a fix',
                argsSchema: { instance: z.string().describe('Instance, e.g. "hue.0"') },
            },
            ({ instance }) => ({
                messages: [
                    {
                        role: 'user',
                        content: {
                            type: 'text',
                            text:
                                `Diagnose the ioBroker instance "${instance}". Check with list_instances whether it ` +
                                `is enabled, alive and connected, read its errors and warnings with get_logs ` +
                                `(adapter "${instance}"), look at list_notifications and, if the log names a device ` +
                                `or service address, test it with ping_host. Compare its version with ` +
                                `list_adapter_updates. Explain the cause in plain words and suggest the fix; ask ` +
                                `before you change anything.`,
                        },
                    },
                ],
            }),
        );

        server.registerPrompt(
            'room_overview',
            {
                title: 'Room overview',
                description: 'Summarize the devices of a room and their current state',
                argsSchema: { room: z.string().describe('Room name, e.g. "Living room"') },
            },
            ({ room }) => ({
                messages: [
                    {
                        role: 'user',
                        content: {
                            type: 'text',
                            text:
                                `Give me an overview of the room "${room}" in ioBroker: use list_devices for the ` +
                                `room and get_states for the current values. Group them into lights, climate, ` +
                                `windows/doors and others and point out anything unusual (open windows, lights on, ` +
                                `low batteries, unreachable devices).`,
                        },
                    },
                ],
            }),
        );

        server.registerPrompt(
            'create_automation',
            {
                title: 'Create an automation',
                description: 'Turn a description into an ioBroker script',
                argsSchema: { description: z.string().describe('What should happen, e.g. "lights off at 23:00"') },
            },
            ({ description }) => ({
                messages: [
                    {
                        role: 'user',
                        content: {
                            type: 'text',
                            text:
                                `Create an ioBroker automation: ${description}\n` +
                                `Find the state ids with list_devices and search_objects, check the existing scripts ` +
                                `with list_scripts and write a JavaScript for the javascript adapter (on(), ` +
                                `schedule(), setState()). Check it with check_script, test parts with run_script if available, show me the code ` +
                                `and save it with set_script only after I agreed. If the script tools are not ` +
                                `available, show me the code so I can paste it into the script editor.`,
                        },
                    },
                ],
            }),
        );

        // Notes of the administrator about the installation, for the user to add to the conversation
        const installationNotes = this.config.installationNotes;
        if (installationNotes) {
            server.registerPrompt(
                'installation_notes',
                {
                    title: 'Notes about this installation',
                    description: 'The notes of the administrator about this ioBroker installation',
                },
                () => ({
                    messages: [
                        {
                            role: 'user',
                            content: {
                                type: 'text',
                                text: `Notes of the administrator about this ioBroker installation:\n\n${installationNotes}`,
                            },
                        },
                    ],
                }),
            );
            server.registerResource(
                'installation_notes',
                INSTALLATION_NOTES_URI,
                {
                    title: 'Notes about this installation',
                    description: 'The notes of the administrator about this ioBroker installation',
                    mimeType: 'text/plain',
                },
                uri => ({ contents: [{ uri: uri.href, mimeType: 'text/plain', text: installationNotes }] }),
            );
        }

        // --- Resources: expose states and objects via the canonical ioBroker URI scheme ---
        // States as `iobstate://<id>`, objects as `iobobject://<id>`. On change the server pushes a
        // `notifications/resources/updated` over the session's SSE stream and the client re-reads.
        server.registerResource(
            'state',
            new ResourceTemplate('iobstate://{id}', { list: undefined }),
            {
                title: 'ioBroker state',
                description: 'A single ioBroker state value, addressed as iobstate://<id>',
                mimeType: 'application/json',
            },
            async (uri, variables) => {
                const id = decodeURIComponent(String(variables.id));
                const state = await this.adapter.getForeignStateAsync(id, { user: this.user });
                const body = state
                    ? { id, val: state.val, ack: state.ack, ts: state.ts, lc: state.lc, q: state.q }
                    : { id, val: null };
                return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(body) }] };
            },
        );

        server.registerResource(
            'object',
            new ResourceTemplate('iobobject://{id}', { list: undefined }),
            {
                title: 'ioBroker object',
                description: 'A single ioBroker object, addressed as iobobject://<id>',
                mimeType: 'application/json',
            },
            async (uri, variables) => {
                const id = decodeURIComponent(String(variables.id));
                const obj = await this.adapter.getForeignObjectAsync(id, { user: this.user });
                return {
                    contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(obj ?? null) }],
                };
            },
        );

        // Log stream: `ioblog://all` for every source, or `ioblog://<source>` (e.g. ioblog://admin.0).
        // Subscribe to receive `resources/updated` on each new log line, then re-read for recent lines.
        server.registerResource(
            'log',
            new ResourceTemplate(`${LOG_URI_PREFIX}{source}`, { list: undefined }),
            {
                title: 'ioBroker log stream',
                description: 'Recent log lines, addressed as ioblog://all or ioblog://<source>',
                mimeType: 'application/json',
            },
            (uri, variables) => {
                const source = decodeURIComponent(String(variables.source)) || 'all';
                const logs = this.logBuffer
                    .filter(m => source === 'all' || m.from === source)
                    .map(m => ({ ts: m.ts, level: m.severity, source: m.from, message: m.message }));
                return Promise.resolve({
                    contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ source, logs }) }],
                });
            },
        );

        // Manual subscribe/unsubscribe handlers (the high-level McpServer does not provide them).
        // Subscriptions are stored as the full canonical URI; supported for states and objects.
        server.server.setRequestHandler(SubscribeRequestSchema, async request => {
            const uri = request.params.uri;
            if (this.uriKind(uri).kind !== 'other' && !subscriptions.has(uri)) {
                subscriptions.add(uri);
                await this.refSubscribe(uri);
            }
            return {};
        });
        server.server.setRequestHandler(UnsubscribeRequestSchema, async request => {
            const uri = request.params.uri;
            if (subscriptions.has(uri)) {
                subscriptions.delete(uri);
                await this.refUnsubscribe(uri);
            }
            return {};
        });

        return server;
    }

    // ---------------------------------------------------------------------
    // Tool implementations (return plain data; the wrappers serialize them)
    // ---------------------------------------------------------------------

    /** Build the result entry for one state. */
    private static stateEntry(id: string, state: ioBroker.State): Record<string, unknown> {
        const entry: Record<string, unknown> = { id, value: state.val, ack: state.ack, ts: state.ts };
        if (state.lc !== state.ts) {
            entry.lc = state.lc;
        }
        return entry;
    }

    private async getStates(ids: string[]): Promise<Record<string, unknown>[]> {
        const states: Record<string, unknown>[] = [];
        for (const id of ids) {
            try {
                if (id.includes('*')) {
                    // Wildcard pattern: expand to all matching states.
                    const matches = await this.adapter.getForeignStatesAsync(id, { user: this.user });
                    for (const [matchId, state] of Object.entries(matches || {})) {
                        if (state) {
                            states.push(McpServer.stateEntry(matchId, state));
                        }
                    }
                } else {
                    const state = await this.adapter.getForeignStateAsync(id, { user: this.user });
                    states.push(state ? McpServer.stateEntry(id, state) : await this.missingStateEntry(id));
                }
            } catch (e) {
                states.push({ id, value: null, error: e instanceof Error ? e.message : String(e) });
            }
        }
        return states;
    }

    /** Build the result entry for an ID without a state: tell a missing object from a state without a value. */
    private async missingStateEntry(id: string): Promise<Record<string, unknown>> {
        const obj = await this.adapter.getForeignObjectAsync(id, { user: this.user });
        if (!obj) {
            return { id, value: null, exists: false };
        }
        return {
            id,
            value: null,
            exists: true,
            hint:
                obj.type === 'state'
                    ? 'The object exists, but the state has no value yet'
                    : `"${id}" is a ${obj.type} object, not a state`,
        };
    }

    /**
     * Write multiple states as one operation: the write permission of every state is verified first, so a
     * batch containing a single state the user may not write fails as a whole and nothing is
     * written. Other failures of single states are reported per item and do not abort the rest.
     */
    private async setStates(
        items: { id: string; value: unknown; ack?: boolean }[],
    ): Promise<Record<string, unknown>[]> {
        await this.assertStatesWritable(items.map(item => item.id));
        const results: Record<string, unknown>[] = [];
        for (const item of items) {
            try {
                const written = await this.setState(item.id, item.value, item.ack ?? false);
                results.push({ id: item.id, value: written });
            } catch (e) {
                results.push({ id: item.id, error: e instanceof Error ? e.message : String(e) });
            }
        }
        return results;
    }

    /**
     * Verify a right of the "other" category of the user, like admin does for `cmdExec` (`execute`) and
     * `sendTo` (`sendto`). js-controller does not check them for messages, so without this an MCP user
     * could run what the ioBroker user may not.
     *
     * @param operation `execute` for CLI commands on a host, `sendto` for messages to adapters
     * @param action what was denied, for the error message (e.g. `run "iobroker url ..." on host "x"`)
     * @throws {Error} a permissionError before anything was done
     */
    private async assertOtherPermission(operation: 'execute' | 'sendto', action: string): Promise<void> {
        if (this.user === 'system.user.admin') {
            return;
        }
        const permissions = await this.adapter.calculatePermissionsAsync(this.user, []);
        if (permissions.groups?.includes('system.group.administrator') || permissions.other?.[operation]) {
            return;
        }
        throw new Error(
            `permissionError: user "${this.user}" may not ${action} (missing "${operation}" in the ` +
                '"other" permissions of its groups) - nothing was done',
        );
    }

    /**
     * Verify that the user of the request may write every given state, mirroring the checks js-controller runs in
     * `setForeignState`: the user must be able to read the object (needed for the type coercion in
     * {@link setState}) and the state ACL must allow writing — for an alias also on its write target.
     *
     * @param ids state IDs to check
     * @throws {Error} when at least one state may not be written; the message lists all of them
     */
    private async assertStatesWritable(ids: string[]): Promise<void> {
        if (this.user === 'system.user.admin') {
            return;
        }
        const permissions = await this.adapter.calculatePermissionsAsync(this.user, []);
        if (permissions.groups?.includes('system.group.administrator')) {
            return;
        }
        const denied: string[] = [];
        for (const id of new Set(ids)) {
            let obj: ioBroker.Object | null | undefined;
            try {
                obj = await this.adapter.getForeignObjectAsync(id, { user: this.user });
            } catch {
                denied.push(id);
                continue;
            }
            let writable = this.isStateWritable(obj, permissions);
            const alias = (obj?.common as { alias?: { id?: string | { read?: string; write?: string } } } | undefined)
                ?.alias;
            const targetId = typeof alias?.id === 'object' ? alias.id.write : alias?.id;
            if (writable && id.startsWith('alias.') && targetId) {
                // js-controller checks the target with the rights of the adapter itself, not the object read
                writable = this.isStateWritable(await this.adapter.getForeignObjectAsync(targetId), permissions);
            }
            if (!writable) {
                denied.push(id);
            }
        }
        if (denied.length) {
            throw new Error(
                `permissionError: user "${this.user}" may not write ${denied.join(', ')} - nothing was written`,
            );
        }
    }

    /**
     * The state ACL check of js-controller for `setState` on a single object.
     *
     * @param obj the state object (objects without ACL are not restricted by js-controller)
     * @param permissions the merged group permissions of the user
     */
    private isStateWritable(obj: ioBroker.Object | null | undefined, permissions: ioBroker.PermissionSet): boolean {
        const acl = obj?.acl as Partial<ioBroker.StateACL> | undefined;
        const stateAcl = acl?.state || acl?.object;
        if (!acl || !stateAcl) {
            return true;
        }
        return !!permissions.state?.write && this.aclGrants(acl, stateAcl, ACL_WRITE, permissions);
    }

    /**
     * The ACL bit check of js-controller: the owner, owner-group or everyone bits of `bits`, depending on
     * who the user of the request is.
     *
     * @param acl the ACL of the object (owner and owner group)
     * @param bits the `object` or `state` bits of the ACL
     * @param flag {@link ACL_READ} or {@link ACL_WRITE} (as the "everyone" bit)
     * @param permissions the merged group permissions of the user
     */
    private aclGrants(
        acl: Partial<ioBroker.StateACL>,
        bits: number,
        flag: number,
        permissions: ioBroker.PermissionSet,
    ): boolean {
        if (acl.owner === this.user) {
            return !!(bits & (flag << 8));
        }
        if (acl.ownerGroup && permissions.groups?.includes(acl.ownerGroup)) {
            return !!(bits & (flag << 4));
        }
        return !!(bits & flag);
    }

    /**
     * What the user of the request may do: the general rights of its groups and, per object, the result of
     * the ACL checks js-controller runs for reading, writing and deleting the object and its state.
     *
     * @param ids object IDs to check
     */
    private async checkPermissions(ids: string[]): Promise<Record<string, unknown>> {
        const permissions = await this.adapter.calculatePermissionsAsync(this.user, []);
        const admin = this.user === 'system.user.admin' || !!permissions.groups?.includes('system.group.administrator');
        const rights = {
            object: permissions.object,
            state: permissions.state,
            file: permissions.file,
            users: permissions.users,
            other: permissions.other,
        };
        const objects: Record<string, unknown>[] = [];
        for (const id of ids) {
            // Read with the rights of the adapter: the ACL of objects the user may not read is needed as well
            const obj = await this.adapter.getForeignObjectAsync(id);
            if (!obj) {
                objects.push({ id, exists: false });
                continue;
            }
            const acl = obj.acl as Partial<ioBroker.StateACL> | undefined;
            const allowed = (general: boolean | undefined, bits: number | undefined, flag: number): boolean =>
                admin || (!!general && (!acl || bits === undefined || this.aclGrants(acl, bits, flag, permissions)));
            const entry: Record<string, unknown> = {
                id,
                exists: true,
                type: obj.type,
                object: {
                    read: allowed(permissions.object?.read, acl?.object, ACL_READ),
                    write: allowed(permissions.object?.write, acl?.object, ACL_WRITE),
                    delete: allowed(permissions.object?.delete, acl?.object, ACL_WRITE),
                },
            };
            if (obj.type === 'state') {
                const stateBits = acl?.state ?? acl?.object;
                entry.state = {
                    read: allowed(permissions.state?.read, stateBits, ACL_READ),
                    write: allowed(permissions.state?.write, stateBits, ACL_WRITE),
                };
            }
            if (acl && (admin || (entry.object as { read: boolean }).read)) {
                entry.acl = { owner: acl.owner, ownerGroup: acl.ownerGroup, object: acl.object, state: acl.state };
            }
            objects.push(entry);
        }
        return {
            user: this.user,
            groups: permissions.groups || [],
            admin,
            rights,
            ...(ids.length ? { objects } : {}),
        };
    }

    /**
     * Parse the raw log-file lines returned by the host `getLogs` into structured entries.
     *
     * The host replies with an array of raw strings (the file size is appended as the last, numeric
     * element). Lines carry ANSI color codes and look like
     * `2026-06-12 11:46:39.802  - error: hm-rpc.0 (1234) Init not possible…`. This mirrors the admin
     * `LogsWorker` parsing: strip the color codes, then split timestamp / level / rest, and treat lines
     * without a leading timestamp as continuations (e.g. stack traces) of the previous entry.
     */
    private parseLogLines(rawLines: unknown[]): LogEntry[] {
        const entries: LogEntry[] = [];
        for (const raw of rawLines) {
            if (typeof raw !== 'string') {
                continue;
            }
            // Also strip the trailing CR: the host splits the CRLF log file on \n only, leaving a \r
            // that would otherwise break the `$` anchor of the line regex below.
            const clean = raw.replace(/\x1b\[\d+m/g, '').replace(/\r$/, ''); // eslint-disable-line no-control-regex
            const match = clean.match(
                /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s+-\s+(silly|debug|info|warn|error):\s*(.*)$/,
            );
            if (match) {
                const rest = match[3];
                const fromMatch = rest.match(/^(host\.[^\s]+|[-\w]+\.\d+)/);
                entries.push({
                    ts: new Date(match[1].replace(' ', 'T')).getTime(),
                    level: match[2],
                    source: fromMatch ? fromMatch[1] : '',
                    message: rest,
                });
            } else if (entries.length && clean.trim() && !/^\d+$/.test(clean.trim())) {
                // Continuation line (e.g. a stack trace). The trailing file-size element is a bare number,
                // which the `\d+` guard skips.
                const entry = entries[entries.length - 1];
                if (entry.message.length < LOG_MESSAGE_LENGTH) {
                    entry.message += `\n${clean}`;
                }
            }
        }
        for (const entry of entries) {
            if (entry.message.length > LOG_MESSAGE_LENGTH) {
                entry.message = `${entry.message.slice(0, LOG_MESSAGE_LENGTH)}…`;
            }
        }
        return entries;
    }

    /**
     * Read the log of this host and filter it.
     *
     * The tail of the current log file is read first. If it does not reach back to `from_ts` and holds fewer than
     * `limit` matching lines, the older entries are taken from the rotated log files with the host command
     * `searchLogs` - only on js-controller 8.0.0 or newer, older hosts do not answer it at all.
     *
     * @returns the matching lines plus the time of the newest line in the read window and the file size, so a
     *          log file that is no longer written (e.g. the host still reads the one before a rotation) shows, and
     *          `rotated`: whether the rotated files were searched and what is missing. `oldestTs`: from this time on
     *          the lines read are complete - the first line of the tail, or with the rotated files from_ts, the day of
     *          the oldest log file or the oldest entry `searchLogs` returned when it had to leave out older ones.
     */
    private async getLogs(params: LogFilter): Promise<{
        logs: Record<string, unknown>[];
        newestTs?: number;
        /** From this time on the returned log is complete: the start of the lines read, see `rotated` */
        oldestTs?: number;
        fileSize?: number;
        rotated?: RotatedInfo;
    }> {
        const limit = Math.max(1, params.limit || 200);
        if (params.to_ts !== undefined) {
            if (params.from_ts === undefined) {
                throw new Error('to_ts needs from_ts: the window has to start somewhere');
            }
            if (params.to_ts < params.from_ts) {
                throw new Error('to_ts must not be earlier than from_ts');
            }
        }
        // `search` is a text (case-insensitive) or a regular expression written as /pattern/flags
        let matches: ((messages: string[]) => boolean[]) | undefined;
        let searchIsText = false;
        if (params.search) {
            const regExp = params.search.match(/^\/(.+)\/([a-z]*)$/);
            if (regExp) {
                if (regExp[1].length > LOG_REGEXP_LENGTH) {
                    throw new Error(`The regular expression is longer than ${LOG_REGEXP_LENGTH} characters`);
                }
                let pattern: RegExp;
                try {
                    // without g/y: test() would continue from the last match
                    pattern = new RegExp(regExp[1], regExp[2].replace(/[gy]/g, ''));
                } catch (e) {
                    throw new Error(
                        `Invalid regular expression ${params.search}: ${e instanceof Error ? e.message : e}`,
                    );
                }
                matches = messages => testWithTimeout(pattern, messages);
            } else {
                const text = params.search.toLowerCase();
                matches = messages => messages.map(message => message.toLowerCase().includes(text));
                searchIsText = true;
            }
        }
        const filtering = !!(
            (params.level && params.level.length) ||
            params.adapter ||
            params.from_ts !== undefined ||
            matches
        );
        const filter = (entries: LogEntry[]): LogEntry[] => {
            const candidates = entries.filter(
                log =>
                    (!params.level?.length || params.level.includes(log.level)) &&
                    (params.from_ts === undefined || log.ts >= params.from_ts) &&
                    (params.to_ts === undefined || log.ts <= params.to_ts) &&
                    (!params.adapter || log.source === params.adapter || log.source.startsWith(`${params.adapter}.`)),
            );
            if (!matches) {
                return candidates;
            }
            const found = matches(candidates.map(log => log.message));
            return candidates.filter((_log, i) => found[i]);
        };

        // The host `getLogs` returns the tail of the log file (≈150 bytes per requested line). When a
        // filter is active, scan a much larger window so error/warn lines are not pushed out by a flood
        // of debug lines from a chatty adapter.
        const fetchLines = filtering ? Math.min(Math.max(limit * 10, 3000), 20000) : limit;
        const rawList = await new Promise<unknown[]>((resolve, reject) => {
            // The controller expects the line count as the plain message (a number) and replies with an
            // ARRAY of raw string lines — NOT an object with a `list` property.
            this.adapter.sendToHost(this.adapter.host || null, 'getLogs', fetchLines, (result: any) => {
                const list: unknown = Array.isArray(result) ? result : result?.list;
                if (Array.isArray(list)) {
                    resolve(list);
                } else if (result && result.error) {
                    reject(new Error(result.error));
                } else {
                    resolve([]);
                }
            });
        });
        const tail = this.parseLogLines(rawList);
        const newestTs = tail.length ? tail[tail.length - 1].ts : undefined;
        // The host appends the size of the log file as the last element: as a string after reading
        // the file, as a number only if reading failed
        const last = rawList[rawList.length - 1];
        const fileSize =
            typeof last === 'number' ? last : typeof last === 'string' && /^\d+$/.test(last) ? Number(last) : undefined;
        let logs = filter(tail);

        // Search the rotated log files if the tail has not enough matching lines to fill `limit` and
        // - it does not reach back to `from_ts`: the older lines are in the rotated files, or
        // - it ends on a day before the one of `from_ts`: the host may still read the file before the rotation at
        //   midnight (the case `logFile.hint` reports), and the window is in the current file. A tail that only ends
        //   before `from_ts` on the same day means that nothing was logged since, e.g. when a client polls.
        const fromTs = params.from_ts;
        // the first line of the tail, or where the search of the rotated files was complete
        let oldestTs = tail.length ? tail[0].ts : undefined;
        let rotated: RotatedInfo | undefined;
        if (
            fromTs !== undefined &&
            logs.length < limit &&
            (newestTs === undefined || tail[0].ts > fromTs || newestTs < new Date(fromTs).setHours(0, 0, 0, 0))
        ) {
            const result = await this.searchRotatedLogs(params, fromTs, limit, logs.length, searchIsText);
            rotated = result.info;
            // Both the tail and the search reach up to now. The tail adds to the search only if it is not older than
            // where the search is complete: a tail of the file before the rotation leaves a gap
            const completeFrom = result.completeFrom;
            if (result.entries && completeFrom !== undefined) {
                oldestTs =
                    oldestTs !== undefined && newestTs !== undefined && newestTs >= completeFrom
                        ? Math.min(oldestTs, completeFrom)
                        : completeFrom;
            }
            if (result.entries) {
                // `searchLogs` reads the current file too: take from it what is not in the tail. That includes what
                // was logged after the tail was read, and all of the current file if the host still read the one
                // before the rotation for `getLogs`. The file is not strictly in time order (several processes write
                // it), so compare the entries themselves instead of cutting at the time of the first line of the tail:
                // by their first line, as the last entry of the tail may still have been written when it was read
                // (a stack trace), and counted, as the same line can be logged several times in one millisecond.
                const key = (log: LogEntry): string => `${log.ts}|${log.level}|${log.message.split('\n', 1)[0]}`;
                const inTail = new Map<string, number>();
                for (const log of tail) {
                    inTail.set(key(log), (inTail.get(key(log)) || 0) + 1);
                }
                const older = result.entries.filter(log => {
                    const count = inTail.get(key(log)) || 0;
                    if (count) {
                        inTail.set(key(log), count - 1);
                        return false;
                    }
                    return true;
                });
                logs = filter(older)
                    .concat(logs)
                    .sort((a, b) => a.ts - b.ts);
                // `searchLogs` returned only its newest matches. As long as `limit` lines are left in the window,
                // they are the newest of the window; with fewer, older ones may be missing.
                const oldestTs = rotated.oldestTs;
                if (rotated.truncated && logs.length < limit && (oldestTs == null || oldestTs > fromTs)) {
                    rotated.hint =
                        `The log files hold more matching entries than searchLogs returns (only the newest ` +
                        `${result.maxRows}), so entries between from_ts and oldestTs are missing, and no from_ts or ` +
                        'to_ts brings them: searchLogs has no end of the window. Only filters that searchLogs applies ' +
                        'itself do: a more severe level (one level and the more severe ones), an instance (e.g. ' +
                        '"hm-rpc.0") instead of an adapter name, and a plain-text search instead of a regular expression.';
                }
            }
        }
        // Return the most recent `limit` matching lines.
        if (logs.length > limit) {
            logs = logs.slice(logs.length - limit);
            // with the rotated files, the lines returned are complete only from the first one left on
            if (rotated && oldestTs !== undefined) {
                oldestTs = Math.max(oldestTs, logs[0].ts);
            }
        }
        return {
            logs: logs.map(log => ({
                ts: log.ts,
                level: log.level,
                source: log.source,
                message: log.message,
                host: this.adapter.host,
            })),
            newestTs,
            oldestTs,
            fileSize,
            ...(rotated ? { rotated } : {}),
        };
    }

    /**
     * Search the rotated log files of this host with the host command `searchLogs` (js-controller 8.0.0 or newer).
     *
     * `searchLogs` knows no end of the window and returns at most {@link SEARCH_LOGS_MAX_ROWS} entries, the newest
     * ones. So every filter that it can apply exactly is sent along; the rest is filtered by the caller.
     *
     * @param params the filters of `get_logs`
     * @param fromTs start of the window (ms)
     * @param limit how many lines the caller returns
     * @param tailMatches how many lines of the tail of the current file match already
     * @param searchIsText `search` is a plain text, not a regular expression
     * @returns the entries, or none if the host cannot search, and what the caller should tell about it
     */
    private async searchRotatedLogs(
        params: LogFilter,
        fromTs: number,
        limit: number,
        tailMatches: number,
        searchIsText: boolean,
    ): Promise<RotatedSearch> {
        const host = this.adapter.host;
        const hostObj = host
            ? await this.adapter.getForeignObjectAsync(`system.host.${host}`, { user: this.user }).catch(() => null)
            : null;
        const version: string | undefined = hostObj?.common?.installedVersion;
        if (!host || !version || compareVersions(version, SEARCH_LOGS_VERSION) < 0) {
            // js-controller 7 does not answer an unknown command, the request would only end in a timeout
            return {
                info: {
                    searched: false,
                    hint:
                        `The current log file does not reach back to from_ts. Older entries may be in the rotated log ` +
                        `files, and reading them needs js-controller 8.0.0 or newer on host "${host || 'unknown'}" ${
                            version
                                ? `(installed: ${version}).`
                                : '(its version could not be read, so the rotated files were not searched).'
                        }`,
                },
            };
        }

        const message: { hours: number; level?: string; source?: string; text?: string; maxRows?: number } = {
            // a little more than the window, the clock goes on until the host reads the message
            hours: Math.max(1, (Date.now() - fromTs + 60_000) / 3_600_000),
        };
        let exact = true;
        const levels = params.level || [];
        if (levels.length) {
            // `searchLogs` takes a minimum level: the least severe one of the list
            const minimum = LOG_LEVELS.findIndex(level => levels.includes(level));
            message.level = LOG_LEVELS[minimum];
            exact &&= LOG_LEVELS.slice(minimum).every(level => levels.includes(level));
        }
        if (params.adapter) {
            // `searchLogs` compares the source exactly, so only an instance can be sent. Not a host: `get_logs` also
            // returns its compact groups (`host.<name>.compactgroup<n>`), as for any other prefix.
            if (/^[-\w]+\.\d+$/.test(params.adapter)) {
                message.source = params.adapter;
            } else {
                exact = false;
            }
        }
        if (params.search) {
            if (searchIsText) {
                message.text = params.search;
            } else {
                exact = false;
            }
        }
        // The newest matches come first: with an end of the window or a filter that is applied here, the newest
        // `limit` matches of `searchLogs` may all be dropped, so ask for as many as possible. Otherwise `limit` is
        // enough plus what is dropped as part of the tail: the matches of the tail and those logged since it was read.
        const maxRows =
            exact && params.to_ts === undefined
                ? Math.min(2 * limit + tailMatches, SEARCH_LOGS_MAX_ROWS)
                : SEARCH_LOGS_MAX_ROWS;
        message.maxRows = maxRows;

        let answer: unknown;
        try {
            answer = await new Promise<unknown>((resolve, reject) => {
                const timer = setTimeout(
                    () =>
                        reject(
                            new Error(`Host "${host}" did not answer "searchLogs" in ${SEARCH_LOGS_TIMEOUT / 1000} s`),
                        ),
                    SEARCH_LOGS_TIMEOUT,
                );
                this.adapter.sendToHost(`system.host.${host}`, 'searchLogs', message, (result: unknown) => {
                    clearTimeout(timer);
                    const error = result && typeof result === 'object' && 'error' in result ? result.error : undefined;
                    if (error) {
                        reject(new Error(typeof error === 'string' ? error : JSON.stringify(error)));
                    } else {
                        resolve(result);
                    }
                });
            });
        } catch (e) {
            return {
                info: {
                    searched: false,
                    hint: `The rotated log files could not be searched: ${e instanceof Error ? e.message : e}`,
                },
            };
        }
        const result: { lines?: unknown; truncated?: unknown; files?: unknown } =
            answer && typeof answer === 'object' ? answer : {};
        const lines: unknown[] = Array.isArray(result.lines) ? result.lines : [];
        // An entry of several lines (a stack trace) comes as one string joined by \n. Parse each string on its own:
        // the host recognizes the first line of an entry more widely than `parseLogLines` (e.g. without ms), and a
        // first line not understood here must not be attached to the entry before it.
        const entries = lines.flatMap(line => (typeof line === 'string' ? this.parseLogLines(line.split('\n')) : []));
        const info: RotatedInfo = {
            searched: true,
            files: typeof result.files === 'number' ? result.files : undefined,
            truncated: !!result.truncated,
        };
        let completeFrom: number | undefined;
        if (info.truncated) {
            info.oldestTs = entries.length ? entries[0].ts : null;
            completeFrom = entries.length ? entries[0].ts : undefined;
        } else {
            // Everything of the window that is in the log files was returned. Tell if the files do not reach back to
            // from_ts: the host deletes them after some days, and an empty result must not read as "nothing logged".
            const oldest = await this.oldestLogFileDay(host);
            completeFrom = oldest && oldest.ts > fromTs ? oldest.ts : fromTs;
            if (oldest && oldest.ts > fromTs) {
                info.logsFrom = oldest.ts;
                info.hint =
                    `The log files of host "${host}" begin on ${oldest.day}` +
                    ' (logsFrom): the host keeps them only for some days (log.maxDays of js-controller, 7 by ' +
                    'default), so nothing is known about the time between from_ts and logsFrom.';
            }
        }
        return { entries, info, completeFrom, maxRows, exact };
    }

    /**
     * The day of the oldest log file of a host, from the names of the files (`iobroker.2026-12-09.log.gz`).
     *
     * @param host name of the host
     * @returns that day as written in the name and its start in local time, or nothing if the host does not list
     *          its files
     */
    private async oldestLogFileDay(host: string): Promise<{ day: string; ts: number } | undefined> {
        let list: unknown;
        try {
            const result: unknown = await this.hostRequest(host, 'getLogFiles', {});
            list = result && typeof result === 'object' && 'list' in result ? result.list : undefined;
        } catch {
            return undefined;
        }
        let oldest: { day: string; ts: number } | undefined;
        for (const file of Array.isArray(list) ? list : []) {
            const name: unknown = file && typeof file === 'object' && 'fileName' in file ? file.fileName : undefined;
            const match =
                typeof name === 'string' ? name.match(/\.(\d{4})-(\d{2})-(\d{2})(?:\.\d+)?\.log(?:\.gz)?$/) : null;
            if (match) {
                const ts = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
                if (!oldest || ts < oldest.ts) {
                    oldest = { day: `${match[1]}-${match[2]}-${match[3]}`, ts };
                }
            }
        }
        return oldest;
    }

    /**
     * Diagnose whether a network device/service is reachable: an ICMP ping to `host` and, if `port`
     * is given, a TCP connect to that port. Used to investigate adapter connection errors.
     */
    private async pingHost(params: {
        host: string;
        port?: number;
        count?: number;
        timeout?: number;
    }): Promise<Record<string, unknown>> {
        const host = (params.host || '').trim();
        // Only allow plausible IP/hostname characters — and never a leading "-" — so the value can't be
        // injected as an option to the `ping` executable.
        if (!host || host.startsWith('-') || !/^[a-zA-Z0-9._:-]+$/.test(host)) {
            throw new Error(`Invalid host: ${params.host}`);
        }
        const count = Math.min(Math.max(params.count || 2, 1), 10);
        const timeout = Math.min(Math.max(params.timeout || 2000, 100), 20000);

        this.adapter.log.debug(
            `[ping_host] request host="${host}" port=${params.port ?? '-'} count=${count} timeout=${timeout}ms platform=${process.platform}`,
        );

        const resolvedIp = await new Promise<string | undefined>(resolve =>
            dns.lookup(host, (err, address) => resolve(err ? undefined : address)),
        );
        this.adapter.log.debug(`[ping_host] dns.lookup("${host}") -> ${resolvedIp ?? '(no resolution)'}`);

        const icmp = await this.icmpPing(host, count, timeout);
        const result: Record<string, unknown> = {
            host,
            ...(resolvedIp && resolvedIp !== host ? { resolved_ip: resolvedIp } : {}),
            icmp,
        };

        if (params.port !== undefined) {
            // Explicit port requested -> probe exactly that one.
            result.tcp = await this.tcpProbe(host, params.port, timeout);
        } else if (!icmp.reachable) {
            // ICMP did not confirm reachability — either the `ping` binary is missing (e.g. not installed
            // in the container) or ICMP is blocked/filtered by a firewall. Fall back to TCP connects on
            // common ports so a host that simply ignores ping (very common for routers) isn't wrongly
            // reported as "down".
            const tcpFallback = await this.tcpReachable(host, timeout);
            result.tcp_fallback = tcpFallback;
        }

        // Overall verdict: reachable if ICMP answered OR a TCP fallback port accepted the connection.
        const fb = result.tcp_fallback as { reachable?: boolean } | undefined;
        result.reachable = !!icmp.reachable || !!fb?.reachable;
        // If ICMP could not be used because `ping` is not installed, surface the recommendation at the
        // top level so the assistant relays it to the user (and the verdict is based on TCP only).
        if (icmp.unavailable && typeof icmp.recommendation === 'string') {
            result.method = 'tcp';
            result.note = icmp.recommendation;
        }
        this.adapter.log.debug(`[ping_host] result: ${JSON.stringify(result)}`);
        return result;
    }

    /** ICMP ping via the OS `ping` command (no elevated privileges needed). */
    private icmpPing(host: string, count: number, timeout: number): Promise<Record<string, unknown>> {
        const isWin = process.platform === 'win32';
        const bin = this.resolvePingBinary();
        // Windows: -n count, -w timeout(ms per reply). Unix: -c count, -W timeout(s per reply).
        const args = isWin
            ? ['-n', String(count), '-w', String(timeout), host]
            : ['-c', String(count), '-W', String(Math.max(1, Math.round(timeout / 1000))), host];
        this.adapter.log.debug(`[ping_host] icmp exec: ${bin} ${args.join(' ')}`);
        return new Promise(resolve => {
            execFile(bin, args, { timeout: timeout * count + 3000, windowsHide: true }, (err, stdout, stderr) => {
                const out = `${stdout || ''}${stderr || ''}`;
                const errCode = err ? `${(err as NodeJS.ErrnoException).code ?? err.message}` : 'none';
                this.adapter.log.debug(`[ping_host] icmp exitError=${errCode} raw output:\n${out}`);
                // ENOENT = the `ping` executable was not found at all. That is NOT "host unreachable";
                // report it explicitly so the caller can rely on the TCP fallback instead.
                if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
                    const install = this.suggestPingInstall();
                    this.adapter.log.warn(
                        `[ping_host] "ping" executable not found. ICMP check skipped — using TCP fallback. To enable ICMP, install it: ${install.command}`,
                    );
                    resolve({
                        reachable: false,
                        unavailable: true,
                        error: 'ping executable not found on this host',
                        recommendation: `ICMP ping is not available because the "ping" command is not installed on the ioBroker host. Reachability was therefore determined via TCP. To enable real ICMP ping, install it on the host (${install.os}): ${install.command}`,
                        install_command: install.command,
                    });
                    return;
                }
                // Number of received replies (Windows "Received = N", Unix "N received").
                const received = isWin
                    ? Number(out.match(/Received = (\d+)/)?.[1] ?? out.match(/Empfangen = (\d+)/)?.[1] ?? 0)
                    : Number(out.match(/(\d+) (?:packets )?received/)?.[1] ?? 0);
                // Average round-trip time, if reported.
                const avg = isWin
                    ? (out.match(/Average = (\d+)ms/)?.[1] ?? out.match(/Mittelwert = (\d+)ms/)?.[1])
                    : out.match(/=\s*[\d.]+\/([\d.]+)\//)?.[1];
                this.adapter.log.debug(
                    `[ping_host] icmp parsed: received=${received} (matchedWin=${isWin}) avg=${avg ?? '-'} -> reachable=${received > 0}`,
                );
                resolve({
                    reachable: received > 0,
                    sent: count,
                    received,
                    ...(avg ? { avg_ms: Math.round(parseFloat(avg)) } : {}),
                });
            });
        });
    }

    /**
     * Locate the `ping` executable. On Linux the adapter process sometimes runs with a minimal `PATH`
     * (e.g. only `/usr/bin`) while `ping` lives in `/bin` or `/sbin`, which makes a bare `ping` fail with
     * ENOENT. Probe the common absolute locations and fall back to the bare name otherwise.
     */
    private resolvePingBinary(): string {
        if (process.platform === 'win32') {
            return 'ping';
        }
        for (const candidate of ['/bin/ping', '/usr/bin/ping', '/sbin/ping', '/usr/sbin/ping']) {
            try {
                if (fs.existsSync(candidate)) {
                    return candidate;
                }
            } catch {
                // ignore and try the next candidate
            }
        }
        return 'ping';
    }

    /**
     * Build a distro-appropriate command to install the `ping` tool, used in the recommendation when the
     * binary is missing. The distro is detected from the package manager / release files present on disk.
     */
    private suggestPingInstall(): { os: string; command: string } {
        if (process.platform === 'win32') {
            return { os: 'Windows', command: 'ping is part of Windows — no installation needed' };
        }
        if (process.platform === 'darwin') {
            return { os: 'macOS', command: 'ping is part of macOS — no installation needed' };
        }
        const exists = (p: string): boolean => {
            try {
                return fs.existsSync(p);
            } catch {
                return false;
            }
        };
        if (exists('/etc/alpine-release') || exists('/sbin/apk')) {
            // Common on the official ioBroker Docker image (Alpine based).
            return { os: 'Alpine Linux', command: 'apk add --no-cache iputils-ping' };
        }
        if (exists('/etc/debian_version') || exists('/usr/bin/apt-get')) {
            return { os: 'Debian/Ubuntu', command: 'sudo apt-get update && sudo apt-get install -y iputils-ping' };
        }
        if (exists('/usr/bin/dnf')) {
            return { os: 'Fedora/RHEL', command: 'sudo dnf install -y iputils' };
        }
        if (exists('/usr/bin/yum')) {
            return { os: 'CentOS/RHEL', command: 'sudo yum install -y iputils' };
        }
        if (exists('/etc/arch-release') || exists('/usr/bin/pacman')) {
            return { os: 'Arch Linux', command: 'sudo pacman -S --noconfirm iputils' };
        }
        return { os: 'Linux', command: 'install the "iputils-ping" (or "iputils") package via your package manager' };
    }

    /**
     * Reachability fallback when ICMP is unavailable/blocked: try a TCP connect to a handful of ports
     * that are commonly open on routers/devices. The host counts as reachable as soon as one port either
     * accepts the connection or actively refuses it (a RST also proves the host is up).
     */
    private async tcpReachable(host: string, timeout: number): Promise<Record<string, unknown>> {
        const ports = [80, 443, 53, 22, 7547, 8080];
        const perPort = Math.min(Math.max(Math.round(timeout / 2), 500), 3000);
        this.adapter.log.debug(`[ping_host] tcp fallback on ports ${ports.join(',')} (perPort=${perPort}ms)`);
        for (const port of ports) {
            const probe = await this.tcpProbe(host, port, perPort);
            // "open" = accepted; a "connection refused" error proves the host is alive but the port closed.
            const refused = typeof probe.error === 'string' && /refused|ECONNREFUSED/i.test(probe.error);
            if (probe.open || refused) {
                return { reachable: true, port, open: !!probe.open, refused, latency_ms: probe.latency_ms };
            }
        }
        return { reachable: false, tried_ports: ports };
    }

    /** TCP connect probe — tests whether a specific service port accepts connections. */
    private tcpProbe(host: string, port: number, timeout: number): Promise<Record<string, unknown>> {
        this.adapter.log.debug(`[ping_host] tcp connect ${host}:${port} (timeout=${timeout}ms)`);
        return new Promise(resolve => {
            const start = Date.now();
            const socket = new net.Socket();
            let settled = false;
            const done = (open: boolean, error?: string): void => {
                if (settled) {
                    return;
                }
                settled = true;
                socket.destroy();
                const probe = { port, open, latency_ms: Date.now() - start, ...(error ? { error } : {}) };
                this.adapter.log.debug(`[ping_host] tcp result: ${JSON.stringify(probe)}`);
                resolve(probe);
            };
            socket.setTimeout(timeout);
            socket.once('connect', () => done(true));
            socket.once('timeout', () => done(false, 'timeout'));
            socket.once('error', (e: Error) => done(false, e.message));
            socket.connect(port, host);
        });
    }

    private async getSystemInfo(): Promise<Record<string, unknown>> {
        const hostObj = await this.adapter.getForeignObjectAsync(`system.host.${this.adapter.host}`, {
            user: this.user,
        });
        const jsControllerVersion = hostObj?.common?.installedVersion || 'unknown';
        const totalMem = Math.round(os.totalmem() / (1024 * 1024));
        const freeMem = Math.round(os.freemem() / (1024 * 1024));
        const instanceObjs = await this.adapter.getForeignObjectsAsync('system.adapter.*', 'instance', {
            user: this.user,
        });

        return {
            js_controller: jsControllerVersion,
            hostname: os.hostname(),
            platform: os.platform(),
            node: process.version.substring(1),
            cpu_load: parseFloat((os.loadavg()[0] || 0).toFixed(2)),
            mem: { total_mb: totalMem, used_mb: totalMem - freeMem },
            uptime_sec: Math.round(os.uptime()),
            instances: Object.keys(instanceObjs || {}).length,
        };
    }

    private async searchObjects(params: {
        query?: string;
        type?: string;
        role?: string;
        room?: string;
        adapter?: string;
    }): Promise<Record<string, unknown>[]> {
        const { query = '', type, role, room, adapter } = params;
        const result = await this.adapter.getObjectListAsync(
            {
                startkey: '',
                endkey: '\u9999',
            },
            { sorted: true, user: this.user },
        );
        const allObjects = result.rows;
        const roomMembers = room ? await this.getEnumMembers('enum.rooms.', room) : null;
        const needle = query.toLowerCase();

        const results: Record<string, unknown>[] = [];
        for (const obj of allObjects) {
            const o = obj.value;
            const name = this.getName(o?.common?.name);
            if (needle && !obj.value._id.toLowerCase().includes(needle) && !name.toLowerCase().includes(needle)) {
                continue;
            }
            if (type && o?.type !== type) {
                continue;
            }
            if (role && o?.common?.role !== role) {
                continue;
            }
            if (roomMembers && !roomMembers.includes(obj.value._id)) {
                continue;
            }
            const sourceAdapter = obj.value._id.match(/^([^.]+\.\d+)/)?.[1] || '';
            if (adapter && sourceAdapter !== adapter) {
                continue;
            }
            results.push({
                id: obj.value._id,
                type: o?.type || 'state',
                role: o?.common?.role || '',
                name,
                adapter: sourceAdapter,
            });
        }
        return results;
    }

    private async listDevices(params: { language?: ioBroker.Languages; room?: string }): Promise<Room[]> {
        const lang = params.language || this.language;
        const rooms = await getAiFriendlyStructure(this.adapter, lang, { user: this.user });
        if (params.room) {
            const needle = params.room.toLowerCase();
            return rooms.filter(r => r.roomName.toLowerCase() === needle);
        }
        return rooms;
    }

    private async historyQuery(params: {
        id: string;
        from?: string;
        to?: string;
        agg?: string;
        percentile?: number;
        quantile?: number;
        interval?: string;
        limit?: number;
    }): Promise<{ id: string; values: unknown[] } & Record<string, unknown>> {
        const options: ioBroker.GetHistoryOptions = {
            aggregate: AGG_MAP[params.agg || 'raw'] || 'none',
            count: params.limit ?? 1000,
            limit: params.limit ?? 1000,
        };
        if (params.from) {
            options.start = new Date(params.from).getTime();
        }
        if (params.to) {
            options.end = new Date(params.to).getTime();
        }
        if (params.percentile !== undefined) {
            (options as Record<string, unknown>).percentile = params.percentile;
        }
        if (params.quantile !== undefined) {
            (options as Record<string, unknown>).quantile = params.quantile;
        }
        const step = params.interval ? this.parseInterval(params.interval) : undefined;
        if (step) {
            options.step = step;
        }
        // GetHistoryOptions has no typed `user` field, but the controller honors it for ACL checks.
        (options as Record<string, unknown>).user = this.user;

        const res = await this.adapter.getHistoryAsync(params.id, options);
        return { id: params.id, values: res?.result || [] };
    }

    /** A time as ISO 8601 in the time zone of the host, e.g. "2026-12-16T03:00:12+01:00". */
    private static localTime(ts: number): string {
        const date = new Date(ts);
        const pad = (value: number): string => String(Math.trunc(Math.abs(value))).padStart(2, '0');
        const offset = -date.getTimezoneOffset();
        return (
            `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T` +
            `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
            `${offset < 0 ? '-' : '+'}${pad(offset / 60)}:${pad(offset % 60)}`
        );
    }

    /**
     * The instance whose device or service a state belongs to, e.g. "hue.0" for "hue.0.light.on". None for
     * aliases, user data, the states of scripts and system states: nobody confirms a command to them.
     */
    private static ownerInstance(id: string): string | undefined {
        const match = id.match(/^([^.]+)\.(\d+)\./);
        return match && !['alias', '0_userdata', 'javascript', 'system'].includes(match[1])
            ? `${match[1]}.${match[2]}`
            : undefined;
    }

    /**
     * Who wrote a state, from its `from`, `user` and `c`: an instance, the MCP, the command line, a script (the
     * javascript adapter puts the ID of the script into `c`) or a user interface.
     *
     * @param scriptNames the names of the scripts by their ID
     */
    private static describeWriter(
        scriptNames: Map<string, string>,
        from: unknown,
        user?: unknown,
        c?: unknown,
    ): string | undefined {
        if (typeof from !== 'string' || !from) {
            return undefined;
        }
        const byUser = typeof user === 'string' && user ? `, user ${user.replace(/^system\.user\./, '')}` : '';
        let match = from.match(/^system\.adapter\.([^.]+\.\d+)\.mcp$/);
        if (match) {
            return `MCP in ${match[1]}${byUser}`;
        }
        match = from.match(/^system\.adapter\.([^.]+)\.(\d+)$/);
        if (match) {
            const instance = `${match[1]}.${match[2]}`;
            if (match[1] === 'javascript') {
                if (typeof c === 'string' && c.startsWith('script.js.')) {
                    const name = scriptNames.get(c);
                    return `script ${name ? `"${name}" ` : ''}(${c}) in ${instance}`;
                }
                return `a script in ${instance}`;
            }
            if (match[1] === 'admin') {
                return `${instance}, by hand in admin${byUser}`;
            }
            if (match[1] === 'web') {
                return `${instance}, e.g. a vis view${byUser}`;
            }
            if (match[1] === 'scene') {
                return `${instance}, a scene`;
            }
            return `${instance}${byUser}`;
        }
        match = from.match(/^system\.host\.([^.]+)\.cli$/);
        if (match) {
            return `the command line on ${match[1]}${byUser}`;
        }
        match = from.match(/^system\.host\.([^.]+)$/);
        if (match) {
            return `js-controller on ${match[1]}`;
        }
        return `${from}${byUser}`;
    }

    /**
     * Why a state changed or did not change around a time: who wrote it, its history, commands that were not
     * confirmed, the instance of the device, the scripts, scenes and aliases that use it and the log of that time.
     */
    private async explainState(params: {
        id: string;
        time?: string;
        minutes?: number;
    }): Promise<Record<string, unknown>> {
        const id = params.id.trim();
        const obj = await this.adapter.getForeignObjectAsync(id, { user: this.user });
        if (!obj) {
            throw new Error(`Object "${id}" not found`);
        }
        if (obj.type !== 'state') {
            throw new Error(`"${id}" is a ${obj.type} object, not a state`);
        }
        const common = (obj.common || {}) as ioBroker.StateCommon;
        const state = await this.adapter.getForeignStateAsync(id, { user: this.user });
        let time = state?.lc || state?.ts || Date.now();
        if (params.time) {
            time = new Date(params.time).getTime();
            if (isNaN(time)) {
                throw new Error(`Invalid time "${params.time}": expected ISO 8601, e.g. "2026-12-16T03:00"`);
            }
        }
        const minutes = params.minutes ?? EXPLAIN_MINUTES;
        const start = time - minutes * 60_000;
        const end = time + minutes * 60_000;

        // An alias writes to its target; the target is written through its aliases too
        const aliasId = (common as { alias?: { id?: unknown } }).alias?.id;
        const target =
            typeof aliasId === 'string'
                ? aliasId
                : aliasId && typeof aliasId === 'object'
                  ? ((aliasId as { write?: string; read?: string }).write ??
                    (aliasId as { write?: string; read?: string }).read)
                  : undefined;

        // One pass over all objects: the scripts with their names, the aliases of the ID, the scenes
        const list = await this.adapter.getObjectListAsync(
            { startkey: '', endkey: '香' },
            { sorted: true, user: this.user },
        );
        const objects = list.rows.map(row => row.value).filter((one): one is ioBroker.Object => !!one?._id);
        const scriptNames = new Map<string, string>();
        for (const one of objects) {
            if (one.type === 'script') {
                scriptNames.set(one._id, this.getName(one.common?.name) || one._id);
            }
        }
        const ids = [id, ...(target ? [target] : [])];
        const aliasScope = new Set<UsageScope>(['aliases']);
        const idSearches = ids.map(searched => idSearch(searched, false));
        const aliases = objects
            .filter(
                one =>
                    one._id.startsWith('alias.') &&
                    one._id !== id &&
                    idSearches.some(search => objectUsages(one, search, aliasScope).length),
            )
            .map(one => one._id);
        const searches = [...ids, ...aliases].map(searched => ({ searched, search: idSearch(searched, false) }));
        const sceneScope = new Set<UsageScope>(['scenes']);
        const usedBy: Record<string, unknown>[] = [];
        for (const one of objects) {
            for (const { searched, search } of searches) {
                const via = searched === id ? {} : { via: searched };
                if (one.type === 'script') {
                    const scriptCommon = one.common as Partial<ioBroker.ScriptCommon>;
                    for (const usage of scriptUsages(
                        one._id,
                        typeof scriptCommon.source === 'string' ? scriptCommon.source : '',
                        scriptCommon.engineType || 'Javascript/js',
                        search,
                    )) {
                        usedBy.push({
                            scope: 'scripts',
                            id: one._id,
                            name: scriptNames.get(one._id),
                            enabled: !!scriptCommon.enabled,
                            instance: (scriptCommon.engine || '').replace(/^system\.adapter\./, ''),
                            place: usage.place,
                            ...(usage.text ? { text: usage.text } : {}),
                            ...via,
                        });
                    }
                } else if (isScene(one)) {
                    for (const usage of objectUsages(one, search, sceneScope)) {
                        usedBy.push({
                            scope: 'scenes',
                            id: one._id,
                            name: this.getName(one.common?.name) || one._id,
                            enabled: (one.common as { enabled?: boolean }).enabled !== false,
                            place: usage.place,
                            ...via,
                        });
                    }
                }
            }
        }

        const describe = (from: unknown, user?: unknown, c?: unknown): string | undefined =>
            McpServer.describeWriter(scriptNames, from, user, c);

        // The changes in the history, if a history adapter logs the state
        const historyInstance = Object.entries(common.custom || {}).find(
            ([instance, settings]) => HISTORY_INSTANCE.test(instance) && (settings as { enabled?: boolean })?.enabled,
        )?.[0];
        let changes: { ts: number; val: unknown; ack?: boolean; from?: string }[] = [];
        let historyError: string | undefined;
        if (historyInstance) {
            try {
                const options: Record<string, unknown> = {
                    instance: historyInstance,
                    start,
                    end,
                    aggregate: 'none',
                    count: EXPLAIN_MAX_CHANGES * 5,
                    ack: true,
                    from: true,
                    returnNewestEntries: true,
                    // not a typed field, but the controller honors it for the ACL checks
                    user: this.user,
                };
                const res = await this.adapter.getHistoryAsync(id, options);
                // history keeps `ack` and `from` only if set up so, and `ack` as 1 or 0
                changes = ((res?.result || []) as { ts: number; val: unknown; ack?: unknown; from?: string }[])
                    .filter(entry => typeof entry?.ts === 'number' && entry.ts >= start && entry.ts <= end)
                    .map(entry => ({
                        ...entry,
                        ack: entry.ack === undefined || entry.ack === null ? undefined : !!entry.ack,
                    }))
                    .sort((a, b) => a.ts - b.ts);
                if (changes.length > EXPLAIN_MAX_CHANGES) {
                    // the ones closest to the time
                    changes = changes
                        .slice()
                        .sort((a, b) => Math.abs(a.ts - time) - Math.abs(b.ts - time))
                        .slice(0, EXPLAIN_MAX_CHANGES)
                        .sort((a, b) => a.ts - b.ts);
                }
            } catch (e) {
                historyError = e instanceof Error ? e.message : String(e);
            }
        }

        // The instance of the device, of the target for an alias
        const owner = McpServer.ownerInstance(target || id);
        let device: Record<string, unknown> | undefined;
        if (owner) {
            const instanceObj = objects.find(one => one._id === `system.adapter.${owner}`);
            if (!instanceObj) {
                device = { instance: owner, exists: false };
            } else {
                const states = await this.readStates([`system.adapter.${owner}.alive`, `${owner}.info.connection`]);
                const connection = states[`${owner}.info.connection`];
                device = {
                    instance: owner,
                    enabled: !!instanceObj.common?.enabled,
                    alive: !!states[`system.adapter.${owner}.alive`]?.val,
                    ...(connection ? { connected: !!connection.val } : {}),
                };
            }
        }

        // Commands (ack=false) to a device that it did not confirm (ack=true). The states tell it for the last
        // command. In the history only a different value reported right after a command tells it: a history that
        // logs changes only leaves out a confirmation with the same value.
        const unconfirmed: Record<string, unknown>[] = [];
        if (owner) {
            changes.forEach((change, index) => {
                const next = changes[index + 1];
                if (
                    change.ack === false &&
                    next?.ack === true &&
                    next.ts - change.ts <= EXPLAIN_CONFIRM_SECONDS * 1000 &&
                    JSON.stringify(next.val) !== JSON.stringify(change.val)
                ) {
                    unconfirmed.push({
                        ts: change.ts,
                        time: McpServer.localTime(change.ts),
                        value: change.val,
                        by: describe(change.from),
                        reported: next.val,
                    });
                }
            });
            if (state?.ack === false && Date.now() - state.ts > EXPLAIN_CONFIRM_SECONDS * 1000) {
                unconfirmed.push({
                    ts: state.ts,
                    time: McpServer.localTime(state.ts),
                    value: state.val,
                    by: describe(state.from, state.user, state.c),
                    current: true,
                });
            }
        }

        // The log of that time: lines that mention the ID, its target or aliases or a script that uses it, and the
        // warnings and errors of the instance of the device and of the instances that wrote the state
        const mentions = [
            ...ids,
            ...aliases,
            ...new Set(usedBy.filter(w => w.scope === 'scripts').map(w => w.id as string)),
        ];
        const writerInstances = new Set<string>(
            [state?.from, ...changes.map(change => change.from)]
                .map(from =>
                    typeof from === 'string' ? from.match(/^system\.adapter\.([^.]+\.\d+)$/)?.[1] : undefined,
                )
                .filter((instance): instance is string => !!instance && !instance.startsWith('javascript.')),
        );
        if (owner) {
            writerInstances.add(owner);
        }
        let logs: Record<string, unknown>[] = [];
        let logsFrom: number | undefined;
        let logError: string | undefined;
        try {
            const read = await this.getLogs({ from_ts: start, limit: 5000 });
            logsFrom = read.oldestTs;
            logs = read.logs.filter(log => {
                const ts = log.ts as number;
                const message = (log.message as string) || '';
                return (
                    ts <= end &&
                    (mentions.some(one => message.includes(one)) ||
                        (writerInstances.has(log.source as string) && (log.level === 'warn' || log.level === 'error')))
                );
            });
            if (logs.length > EXPLAIN_MAX_LOGS) {
                logs = logs
                    .slice()
                    .sort((a, b) => Math.abs((a.ts as number) - time) - Math.abs((b.ts as number) - time))
                    .slice(0, EXPLAIN_MAX_LOGS)
                    .sort((a, b) => (a.ts as number) - (b.ts as number));
            }
            logs = logs.map(log => {
                const entry: Record<string, unknown> = { ...log, time: McpServer.localTime(log.ts as number) };
                delete entry.host;
                return entry;
            });
        } catch (e) {
            logError = e instanceof Error ? e.message : String(e);
        }

        // In short
        const findings: string[] = [];
        const value = (val: unknown): string => JSON.stringify(val);
        if (state) {
            const by = describe(state.from, state.user, state.c);
            findings.push(
                `The value is ${value(state.val)} (ack=${state.ack}) since ${McpServer.localTime(state.lc || state.ts)}` +
                    `, last written at ${McpServer.localTime(state.ts)}${by ? ` by ${by}` : ''}`,
            );
        } else {
            findings.push('The state has no value');
        }
        if (target) {
            findings.push(`${id} is an alias of ${target}`);
        }
        if (!historyInstance) {
            findings.push(
                'No history adapter (history, sql, influxdb) logs this state, so only the last write is known',
            );
        } else if (historyError) {
            findings.push(`The history of ${historyInstance} cannot be read: ${historyError}`);
        } else if (!changes.length) {
            findings.push(
                `${historyInstance} has no value of this state between ${McpServer.localTime(start)} and ` +
                    `${McpServer.localTime(end)}: it was not written then, or not logged`,
            );
        } else {
            const closest = changes.reduce((best, change) =>
                Math.abs(change.ts - time) < Math.abs(best.ts - time) ? change : best,
            );
            const by = describe(closest.from);
            findings.push(
                `${changes.length} value(s) in the history of ${historyInstance}; the one closest to ` +
                    `${McpServer.localTime(time)}: ${value(closest.val)} (ack=${closest.ack}) at ` +
                    `${McpServer.localTime(closest.ts)}${by ? ` by ${by}` : ''}`,
            );
        }
        if (device) {
            if (device.exists === false) {
                findings.push(`The instance ${owner} does not exist`);
            } else if (!device.enabled) {
                findings.push(`The instance ${owner} is disabled: commands to the device are not sent`);
            } else if (!device.alive) {
                findings.push(`The instance ${owner} does not run: commands to the device are not sent`);
            } else if (device.connected === false) {
                findings.push(`The instance ${owner} is not connected to its device or service`);
            }
        }
        for (const entry of unconfirmed) {
            findings.push(
                `The command ${value(entry.value)} at ${entry.time as string}${entry.by ? ` by ${entry.by as string}` : ''} ${
                    entry.current
                        ? `is still not confirmed (ack=true) by ${owner}`
                        : `was answered by ${owner} with ${value(entry.reported)} instead`
                }`,
            );
        }
        const scripts = [...new Set(usedBy.filter(w => w.scope === 'scripts').map(w => w.id as string))];
        const scenes = [...new Set(usedBy.filter(w => w.scope === 'scenes').map(w => w.id as string))];
        if (scripts.length || scenes.length) {
            const disabled = scripts.filter(one => usedBy.some(w => w.id === one && !w.enabled));
            findings.push(
                `${scripts.length} script(s) and ${scenes.length} scene(s) use the ID${
                    aliases.length ? ` or its aliases ${aliases.join(', ')}` : ''
                }${disabled.length ? `; disabled: ${disabled.join(', ')}` : ''}`,
            );
        } else if (aliases.length) {
            findings.push(`Aliases of the ID: ${aliases.join(', ')}; no script or scene uses them`);
        }
        if (logError) {
            findings.push(`The log cannot be read: ${logError}`);
        } else if (logsFrom !== undefined && logsFrom > start) {
            findings.push(`The log that was read reaches back to ${McpServer.localTime(logsFrom)} only`);
        }

        return {
            id,
            name: this.getName(common.name),
            type: common.type,
            role: common.role,
            ...(common.unit ? { unit: common.unit } : {}),
            ...(target ? { aliasOf: target } : {}),
            ...(aliases.length ? { aliases } : {}),
            time: McpServer.localTime(time),
            window: { from: McpServer.localTime(start), to: McpServer.localTime(end) },
            findings,
            state: state
                ? {
                      value: state.val,
                      ack: state.ack,
                      ts: state.ts,
                      lc: state.lc,
                      from: state.from,
                      ...(state.user ? { user: state.user } : {}),
                      ...(state.c ? { c: state.c } : {}),
                      ...(state.q ? { q: state.q } : {}),
                      by: describe(state.from, state.user, state.c),
                  }
                : null,
            ...(device ? { device } : {}),
            history: historyInstance || null,
            changes: changes.map(change => ({
                ts: change.ts,
                time: McpServer.localTime(change.ts),
                value: change.val,
                ack: change.ack,
                ...(change.from ? { from: change.from, by: describe(change.from) } : {}),
            })),
            ...(unconfirmed.length ? { unconfirmed } : {}),
            usedBy: usedBy.slice(0, EXPLAIN_MAX_USAGES),
            ...(usedBy.length > EXPLAIN_MAX_USAGES ? { usedByTotal: usedBy.length } : {}),
            logs,
        };
    }

    private async listInstances(): Promise<Record<string, unknown>[]> {
        const objs = await this.adapter.getForeignObjectsAsync('system.adapter.*', 'instance', {
            user: this.user,
        });
        const result: Record<string, unknown>[] = [];
        for (const [fullId, obj] of Object.entries(objs || {})) {
            const id = fullId.replace('system.adapter.', '');
            const aliveState = await this.adapter.getForeignStateAsync(`${fullId}.alive`, { user: this.user });
            const connState = await this.adapter.getForeignStateAsync(`${fullId}.connected`, {
                user: this.user,
            });
            result.push({
                id,
                enabled: !!obj?.common?.enabled,
                alive: !!aliveState?.val,
                connected: connState ? !!connState.val : null,
                version: obj?.common?.version || '',
                title: this.getName(obj?.common?.titleLang || obj?.common?.title),
            });
        }
        return result;
    }

    /** List installed adapters (system.adapter.<name> objects, no instances). */
    private async listAdapters(language?: ioBroker.Languages): Promise<Record<string, unknown>[]> {
        const lang = language || this.language;
        const view = await this.adapter.getObjectViewAsync(
            'system',
            'adapter',
            { startkey: 'system.adapter.', endkey: 'system.adapter.香' },
            { user: this.user },
        );
        return view.rows.map(row => {
            const common = (row.value?.common || {}) as Record<string, any>;
            return {
                name: common.name || row.id.replace('system.adapter.', ''),
                version: common.version || '',
                title: getText(common.titleLang || common.title, lang),
                description: getText(common.desc, lang),
                keywords: common.keywords || [],
                mode: common.mode || '',
            };
        });
    }

    /**
     * Search the adapter repository (all installable adapters) by keyword. Reads the already-downloaded
     * repository object `system.repositories` — fast, no network — and matches against name, title,
     * description and keywords, with an optional category `type` filter and an `installed` flag.
     */
    private async searchAdapterRepository(params: {
        query?: string;
        type?: string;
        onlyNotInstalled?: boolean;
        language?: ioBroker.Languages;
        limit?: number;
    }): Promise<Record<string, unknown>[]> {
        const lang = params.language || this.language;
        const needle = (params.query || '').toLowerCase();
        const limit = params.limit ?? 20;

        const json = await this.getRepositoryJson();
        if (!Object.keys(json).length) {
            return [];
        }

        // Determine which adapters are already installed.
        const installedView = await this.adapter.getObjectViewAsync(
            'system',
            'adapter',
            { startkey: 'system.adapter.', endkey: 'system.adapter.香' },
            { user: this.user },
        );
        const installed = new Set(
            installedView.rows.map(row => row.value?.common?.name || row.id.replace('system.adapter.', '')),
        );

        const results: Record<string, unknown>[] = [];
        for (const [name, entry] of Object.entries(json)) {
            if (name.startsWith('_')) {
                continue; // skip _repoInfo and similar meta keys
            }
            const e = entry as Record<string, any>;
            const title = getText(e.titleLang || e.title, lang);
            const desc = getText(e.desc, lang);
            const keywords: string[] = Array.isArray(e.keywords) ? e.keywords : [];
            const type = (e.type as string) || '';

            if (params.type && type !== params.type) {
                continue;
            }
            const isInstalled = installed.has(name);
            if (params.onlyNotInstalled && isInstalled) {
                continue;
            }
            if (needle && !`${name} ${title} ${desc} ${keywords.join(' ')}`.toLowerCase().includes(needle)) {
                continue;
            }
            results.push({
                name,
                title,
                description: desc,
                keywords,
                type,
                version: (e.version as string) || '',
                installed: isInstalled,
            });
            if (results.length >= limit) {
                break;
            }
        }
        return results;
    }

    private async listHosts(): Promise<Record<string, unknown>[]> {
        const objs = await this.adapter.getForeignObjectsAsync('system.host.*', 'host', { user: this.user });
        const result: Record<string, unknown>[] = [];
        for (const [fullId, obj] of Object.entries(objs || {})) {
            const aliveState = await this.adapter.getForeignStateAsync(`${fullId}.alive`, { user: this.user });
            result.push({
                id: fullId.replace('system.host.', ''),
                alive: !!aliveState?.val,
                js_controller: obj?.common?.installedVersion || '',
                platform: obj?.native?.os?.platform || '',
            });
        }
        return result;
    }

    /**
     * Read the rooms/functions enums with localized names and details about each member object
     * (ported from the ioBroker n8n node's `readIobEnums`).
     */
    private async readEnums(
        type: 'rooms' | 'functions',
        language?: ioBroker.Languages,
        withIcons?: boolean,
    ): Promise<EnumResponse[]> {
        const enums = await this.adapter.getObjectViewAsync(
            'system',
            'enum',
            { startkey: `enum.${type}.`, endkey: `enum.${type}.香` },
            { user: this.user },
        );

        const result: EnumResponse[] = [];
        // Cache member objects so a member shared by several enums is read only once.
        const cache: Record<string, ioBroker.Object | null | false> = {};

        for (const row of enums.rows) {
            const enumObj = row.value;
            const common = (enumObj.common || {}) as AnyCommon;
            const oneEnum: EnumResponse = {
                id: enumObj._id,
                name: (language ? getText(common.name, language) : common.name) || enumObj._id.split('.').pop() || '',
                color: common.color,
                icon: withIcons ? common.icon : undefined,
                items: [],
            };
            result.push(oneEnum);

            for (const member of common.members || []) {
                let obj = cache[member];
                if (obj === undefined) {
                    try {
                        cache[member] =
                            (await this.adapter.getForeignObjectAsync(member, { user: this.user })) || false;
                    } catch {
                        cache[member] = false;
                    }
                    obj = cache[member];
                }
                if (obj) {
                    const c = (obj.common || {}) as AnyCommon;
                    oneEnum.items.push({
                        id: member,
                        type: obj.type,
                        name: (language ? getText(c.name, language) : c.name) || member.split('.').pop() || '',
                        color: c.color,
                        icon: withIcons ? c.icon : undefined,
                        stateType: c.type,
                        min: c.min,
                        max: c.max,
                        unit: c.unit,
                        role: c.role,
                        step: c.step,
                    });
                }
            }
        }
        return result;
    }

    /** Write a state, coercing the value to the state's declared type (boolean/number/string). */
    private async setState(id: string, value: unknown, ack: boolean): Promise<ioBroker.StateValue> {
        const obj = await this.adapter.getForeignObjectAsync(id, { user: this.user });
        const stateType = (obj?.common as AnyCommon | undefined)?.type;
        const coerced = McpServer.coerceValue(value, stateType);
        await this.adapter.setForeignStateAsync(id, coerced, ack, { user: this.user });
        return coerced;
    }

    /**
     * Read a state until `reached` accepts it, the time is up or the client cancels the call.
     *
     * @param id state ID
     * @param reached the condition
     * @param timeoutSeconds how long to wait at most
     * @param signal aborted when the client cancels the call
     * @returns whether the condition was met, the last read state and how long it took (ms)
     */
    private async waitForState(
        id: string,
        reached: (state: ioBroker.State | null | undefined) => boolean,
        timeoutSeconds: number,
        signal?: AbortSignal,
    ): Promise<{ reached: boolean; state: ioBroker.State | null | undefined; waited: number }> {
        const start = Date.now();
        const deadline = start + timeoutSeconds * 1000;
        for (;;) {
            const state = await this.adapter.getForeignStateAsync(id, { user: this.user });
            const done = reached(state);
            if (done || Date.now() >= deadline || signal?.aborted) {
                return { reached: done, state, waited: Date.now() - start };
            }
            await new Promise(resolve => setTimeout(resolve, Math.min(STATE_POLL_INTERVAL, deadline - Date.now())));
        }
    }

    /**
     * Whether a state value is the expected one, also if one of them is stored as a string ("21.5" and 21.5,
     * '{"a":1}' and {a: 1}).
     */
    private static sameValue(actual: unknown, expected: unknown): boolean {
        if (actual === null || actual === undefined || expected === null || expected === undefined) {
            return actual === expected;
        }
        const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));
        return text(actual) === text(expected);
    }

    /**
     * Who an object or state belongs to, for `storage_usage`: the adapter instance ("hue.0", also for
     * "system.adapter.hue.0.alive"), the host, "script.js", "enum" or the first part of the ID.
     */
    private static storageOwner(id: string): string {
        const instance = id.match(/^system\.adapter\.([^.]+\.\d+)(?:\.|$)/)?.[1];
        if (instance) {
            return instance;
        }
        const host = id.match(/^(system\.host\.[^.]+)/)?.[1];
        if (host) {
            return host;
        }
        if (id.startsWith('script.js.')) {
            return 'script.js';
        }
        return id.match(/^([^.]+\.\d+)(?:\.|$)/)?.[1] || id.split('.')[0];
    }

    /** Count and size per owner, and the largest single entries, of objects or states. */
    private static storageTally(
        entries: Iterable<[string, unknown]>,
        top: number,
    ): {
        count: number;
        bytes: number;
        owners: number;
        byOwner: { owner: string; count: number; bytes: number }[];
        largest: { id: string; bytes: number }[];
    } {
        const owners = new Map<string, { count: number; bytes: number }>();
        const sizes: { id: string; bytes: number }[] = [];
        let count = 0;
        let bytes = 0;
        for (const [id, value] of entries) {
            const size = Buffer.byteLength(JSON.stringify(value) ?? '');
            count++;
            bytes += size;
            const owner = McpServer.storageOwner(id);
            const sum = owners.get(owner) || { count: 0, bytes: 0 };
            sum.count++;
            sum.bytes += size;
            owners.set(owner, sum);
            sizes.push({ id, bytes: size });
        }
        return {
            count,
            bytes,
            owners: owners.size,
            byOwner: [...owners]
                .map(([owner, sum]) => ({ owner, ...sum }))
                .sort((a, b) => b.bytes - a.bytes)
                .slice(0, top),
            largest: sizes.sort((a, b) => b.bytes - a.bytes).slice(0, top),
        };
    }

    /**
     * What fills the databases: objects and states per owner with the largest ones, and the statistics of the
     * history adapters. A part that fails is named in `failed`, the others are still measured.
     *
     * @param scopes what to measure; none: objects and states
     * @param top how many of the largest to list
     */
    private async storageUsage(scopes: StorageScope[], top: number): Promise<Record<string, unknown>> {
        const wanted = scopes.length ? [...new Set(scopes)] : STORAGE_SCOPES.filter(scope => scope !== 'history');
        const result: Record<string, unknown> = { checked: wanted };
        const failed: { scope: StorageScope; instance?: string; error: string }[] = [];
        const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

        if (wanted.includes('objects')) {
            try {
                const list = await this.adapter.getObjectListAsync(
                    { startkey: '', endkey: '香' },
                    { sorted: true, user: this.user },
                );
                const byType: Record<string, number> = {};
                const objects: [string, unknown][] = [];
                for (const row of list.rows) {
                    const obj = row.value;
                    if (!obj?._id || obj._id.startsWith('_design/')) {
                        continue;
                    }
                    byType[obj.type] = (byType[obj.type] || 0) + 1;
                    objects.push([obj._id, obj]);
                }
                result.objects = { ...McpServer.storageTally(objects, top), byType };
            } catch (e) {
                failed.push({ scope: 'objects', error: message(e) });
            }
        }

        if (wanted.includes('states')) {
            try {
                const states = await this.adapter.getForeignStatesAsync('*', { user: this.user });
                result.states = McpServer.storageTally(
                    Object.entries(states || {}).filter(([, state]) => state),
                    top,
                );
            } catch (e) {
                failed.push({ scope: 'states', error: message(e) });
            }
        }

        if (wanted.includes('history')) {
            const view = await this.adapter.getObjectViewAsync(
                'system',
                'instance',
                { startkey: 'system.adapter.', endkey: 'system.adapter.香' },
                { user: this.user },
            );
            const instances = view.rows
                .map(row => row.value)
                .filter(obj => obj?.common?.enabled && STORAGE_HISTORY.test(obj._id.replace(/^system\.adapter\./, '')));
            if (!instances.length) {
                failed.push({ scope: 'history', error: 'No history adapter (history, sql, influxdb) is enabled' });
            } else {
                await this.assertOtherPermission('sendto', 'ask the history adapters for their statistics');
            }
            result.history = (
                await Promise.all(
                    instances.map(async obj => {
                        const instance = { id: obj._id.replace(/^system\.adapter\./, ''), obj };
                        try {
                            return await this.historyStatistics(instance, top);
                        } catch (e) {
                            failed.push({ scope: 'history', instance: instance.id, error: message(e) });
                            return null;
                        }
                    }),
                )
            ).filter(Boolean);
        }
        return { ...result, ...(failed.length ? { failed } : {}) };
    }

    /**
     * The statistics of a history instance (message `getDpStatistics` of history, sql and influxdb): how many logged
     * states, values and bytes, and the states with the most of them. sql estimates the bytes, influxdb has none.
     */
    private async historyStatistics(
        instance: { id: string; obj: ioBroker.InstanceObject },
        top: number,
    ): Promise<Record<string, unknown>> {
        if (!(await this.answersCommand(instance, 'getDpStatistics'))) {
            throw new Error(
                `${instance.id} cannot count its values: it does not answer the message getDpStatistics (an older ` +
                    'version)',
            );
        }
        const answer = (await this.adapter.sendToAsync(
            instance.id,
            'getDpStatistics',
            {},
            { timeout: HISTORY_STATISTICS_TIMEOUT, user: this.user },
        )) as {
            error?: string;
            result?: Record<string, unknown>[];
            summary?: Record<string, unknown>;
        } | null;
        if (!answer || answer.error || !Array.isArray(answer.result)) {
            throw new Error(answer?.error || `${instance.id} did not answer getDpStatistics`);
        }
        const size = (entry: Record<string, unknown>): number | undefined => {
            const bytes = entry.bytes ?? entry.estimatedBytes;
            return typeof bytes === 'number' ? bytes : undefined;
        };
        const count = (entry: Record<string, unknown>): number => (typeof entry.count === 'number' ? entry.count : 0);
        const bySize = answer.result.some(entry => size(entry) !== undefined);
        const largest = answer.result
            .slice()
            .sort((a, b) => (bySize ? (size(b) ?? 0) - (size(a) ?? 0) : count(b) - count(a)))
            .slice(0, top)
            .map(entry => ({
                id: entry.id,
                values: entry.count ?? null,
                ...(size(entry) !== undefined ? { bytes: size(entry) } : {}),
                from: entry.firstTs ?? null,
                to: entry.lastTs ?? null,
                status: entry.status,
            }));
        return { instance: instance.id, summary: answer.summary || {}, largest };
    }

    /** The backitup instance to use: the given one, or the first one (an enabled one before a disabled one). */
    private async backupInstance(id?: string): Promise<{ id: string; obj: ioBroker.InstanceObject }> {
        if (id) {
            const instance = await this.getInstance(id);
            if (instance.obj.common?.name !== 'backitup') {
                throw new Error(`"${instance.id}" is not an instance of the backup adapter backitup`);
            }
            return instance;
        }
        const view = await this.adapter.getObjectViewAsync(
            'system',
            'instance',
            { startkey: 'system.adapter.backitup.', endkey: 'system.adapter.backitup.香' },
            { user: this.user },
        );
        const instances = view.rows
            .map(row => row.value)
            .filter(obj => obj?._id && /^system\.adapter\.backitup\.\d+$/.test(obj._id))
            .sort((a, b) => Number(!!b.common?.enabled) - Number(!!a.common?.enabled));
        if (!instances.length) {
            throw new Error('No backup adapter (backitup) is installed');
        }
        return { id: instances[0]._id.replace(/^system\.adapter\./, ''), obj: instances[0] };
    }

    /**
     * The backups of backitup: whether one runs, the last and next runs, the history of the runs and, with `stored`
     * or `storage`, the backup files in the storages (message `list`).
     */
    private async listBackups(params: {
        instance?: string;
        stored?: boolean;
        storage?: string;
    }): Promise<Record<string, unknown>> {
        const instance = await this.backupInstance(params.instance);
        const ns = instance.id;
        const states = await this.readStates([
            `system.adapter.${ns}.alive`,
            `${ns}.output.line`,
            `${ns}.history.json`,
            ...BACKUP_TYPES.flatMap(type => [
                `${ns}.oneClick.${type}`,
                `${ns}.history.${type}LastTime`,
                `${ns}.history.${type}Success`,
                `${ns}.info.${type}NextTime`,
            ]),
        ]);
        const val = (id: string): unknown => states[id]?.val ?? null;
        const alive = !!val(`system.adapter.${ns}.alive`);
        const native = (instance.obj.native || {}) as Record<string, unknown>;
        const backups: Record<string, unknown> = {};
        for (const type of BACKUP_TYPES) {
            // the CCU backup only if it is set up
            if (type === 'ccu' && !native.ccuEnabled) {
                continue;
            }
            backups[type] = {
                running: val(`${ns}.oneClick.${type}`) === true,
                lastTime: val(`${ns}.history.${type}LastTime`),
                lastSuccess: val(`${ns}.history.${type}Success`),
                nextTime: val(`${ns}.info.${type}NextTime`),
            };
        }
        let runs: Record<string, unknown>[] = [];
        try {
            const parsed: unknown = JSON.parse(String(states[`${ns}.history.json`]?.val ?? '[]'));
            runs = Array.isArray(parsed) ? parsed : [];
        } catch {
            // no history yet
        }
        const result: Record<string, unknown> = {
            instance: ns,
            enabled: !!instance.obj.common?.enabled,
            alive,
            backups,
            progress: val(`${ns}.output.line`),
            runs: runs.slice(0, BACKUP_LIST_COUNT).map(run => ({
                date: run.date,
                name: run.name,
                type: run.type,
                storage: run.storage,
                size: run.filesizeBytes ?? run.filesize ?? null,
                ...(run.error && run.error !== 'none' ? { error: run.error } : {}),
                ...(typeof run.timestamp === 'number' ? { ts: run.timestamp } : {}),
            })),
        };
        if (params.stored || params.storage) {
            if (!alive) {
                result.storedError = `${ns} does not run, so it cannot list the stored backups`;
                return result;
            }
            await this.assertOtherPermission('sendto', `ask "${ns}" for its backups`);
            const answer = (await this.adapter.sendToAsync(ns, 'list', params.storage || null, {
                timeout: BACKUP_LIST_TIMEOUT,
                user: this.user,
            })) as {
                error?: unknown;
                data?: Record<string, Record<string, { path?: string; name?: string; size?: number }[]>>;
            };
            if (answer?.error) {
                result.storedError = typeof answer.error === 'string' ? answer.error : JSON.stringify(answer.error);
            }
            const stored: Record<string, Record<string, unknown>> = {};
            for (const [storage, types] of Object.entries(answer?.data || {})) {
                for (const [type, files] of Object.entries(types || {})) {
                    if (!Array.isArray(files) || !files.length) {
                        continue;
                    }
                    // the names hold the time, so the newest come first by name
                    const sorted = files
                        .slice()
                        .sort((a, b) => String(b.name || b.path).localeCompare(String(a.name || a.path)));
                    stored[storage] ||= {};
                    stored[storage][type] = {
                        count: files.length,
                        bytes: files.reduce((sum, file) => sum + (typeof file.size === 'number' ? file.size : 0), 0),
                        files: sorted.slice(0, BACKUP_LIST_COUNT).map(file => ({
                            name: file.name,
                            path: file.path,
                            size: file.size ?? null,
                        })),
                    };
                }
            }
            result.stored = stored;
        }
        return result;
    }

    /** Start a backup of backitup by its state `oneClick.<type>`, as the button in its tab does. */
    private async startBackup(params: { type?: BackupType; instance?: string }): Promise<Record<string, unknown>> {
        const instance = await this.backupInstance(params.instance);
        const type = params.type || 'iobroker';
        if (type === 'ccu' && !(instance.obj.native as Record<string, unknown> | undefined)?.ccuEnabled) {
            throw new Error(`The backup of a Homematic CCU is not set up in ${instance.id}`);
        }
        const id = `${instance.id}.oneClick.${type}`;
        await this.assertStatesWritable([id]);
        const states = await this.readStates([`system.adapter.${instance.id}.alive`, id]);
        if (!states[`system.adapter.${instance.id}.alive`]?.val) {
            throw new Error(`${instance.id} does not run, so it cannot make a backup`);
        }
        if (states[id]?.val === true) {
            return { started: false, running: true, instance: instance.id, type, reason: 'This backup runs already' };
        }
        await this.setState(id, true, false);
        return { started: true, instance: instance.id, type, state: id, progress: `${instance.id}.output.line` };
    }

    /**
     * The states without object. For a pattern, js-controller returns only the states of existing state objects,
     * except in its maintenance mode (only for the admin user), which reads the keys of the states database. The
     * objects are read with the rights of the adapter, as an object the user may not see is still an object. A
     * state without object has no ACL, so js-controller lets every user read it anyway.
     *
     * @param pattern IDs of the states to check, wildcards allowed
     * @returns how many states were checked, and the states without object
     */
    private async findOrphanStates(pattern: string): Promise<{ checked: number; orphans: OrphanState[] }> {
        // not a literal argument: the types of the adapter do not know `maintenance`
        const maintenance = { user: 'system.user.admin', maintenance: true } as const;
        const states = await this.adapter.getForeignStatesAsync(pattern, maintenance);
        // The state objects of all IDs the pattern may match
        const prefix = pattern.split('*')[0];
        const view = await this.adapter.getObjectViewAsync('system', 'state', {
            startkey: prefix,
            endkey: `${prefix}香`,
        });
        const objects = new Set(view.rows.map(row => row.id));
        const orphans: OrphanState[] = [];
        for (const id of Object.keys(states).sort()) {
            // the rare state of an object of another type is no orphan either
            if (UPLOAD_STATE.test(id) || objects.has(id) || (await this.adapter.getForeignObjectAsync(id))) {
                continue;
            }
            const state = states[id];
            orphans.push({ id, val: state?.val, ack: state?.ack, ts: state?.ts, from: state?.from });
        }
        return { checked: Object.keys(states).length, orphans };
    }

    /**
     * The states without object among the given IDs, for deleting them. A pattern selects its states without object
     * like {@link findOrphanStates}; an ID without wildcard is skipped, with the reason, if it is no such state.
     *
     * @param ids IDs of the states, wildcards allowed
     * @returns the sorted IDs of the states without object, and the skipped IDs
     */
    private async selectOrphanStates(ids: string[]): Promise<{ orphans: string[]; skipped: SkippedState[] }> {
        const orphans = new Set<string>();
        const skipped: SkippedState[] = [];
        for (const id of ids) {
            if (id.includes('*')) {
                for (const orphan of (await this.findOrphanStates(id)).orphans) {
                    orphans.add(orphan.id);
                }
            } else if (UPLOAD_STATE.test(id)) {
                skipped.push({ id, reason: 'The upload progress of an adapter has no object on purpose' });
            } else if (await this.adapter.getForeignObjectAsync(id)) {
                skipped.push({ id, reason: 'The state has an object' });
            } else if (!(await this.adapter.getForeignStateAsync(id))) {
                skipped.push({ id, reason: 'There is no such state' });
            } else {
                orphans.add(id);
            }
        }
        return { orphans: [...orphans].sort(), skipped };
    }

    /**
     * Delete states without object. Each one is checked once more right before, as an adapter may have created its
     * object meanwhile, e.g. while the user was asked for confirmation.
     *
     * @param ids IDs of the states without object
     */
    private async deleteOrphanStates(
        ids: string[],
    ): Promise<{ deleted: string[]; skipped: SkippedState[]; failed: { id: string; error: string }[] }> {
        const deleted: string[] = [];
        const skipped: SkippedState[] = [];
        const failed: { id: string; error: string }[] = [];
        for (const id of ids) {
            try {
                if (await this.adapter.getForeignObjectAsync(id)) {
                    skipped.push({ id, reason: 'The state got an object meanwhile' });
                    continue;
                }
                await this.adapter.delForeignStateAsync(id, { user: this.user });
                deleted.push(id);
            } catch (e) {
                failed.push({ id, error: e instanceof Error ? e.message : String(e) });
            }
        }
        return { deleted, skipped, failed };
    }

    /** Coerce an arbitrary value to the given ioBroker state type. */
    private static coerceValue(value: unknown, type: ioBroker.CommonType | undefined): ioBroker.StateValue {
        if (value === null || value === undefined) {
            return value as ioBroker.StateValue;
        }
        if (type === 'number') {
            if (typeof value === 'number') {
                return value;
            }
            if (typeof value === 'boolean') {
                return value ? 1 : 0;
            }
            if (typeof value === 'string') {
                const n = parseFloat(value);
                return isNaN(n) ? value : n;
            }
            return value as ioBroker.StateValue;
        }
        if (type === 'boolean') {
            if (typeof value === 'boolean') {
                return value;
            }
            if (typeof value === 'number') {
                return !!value;
            }
            if (typeof value === 'string') {
                return value.toLowerCase() === 'true' || value === '1';
            }
            return value as ioBroker.StateValue;
        }
        if (type === 'string') {
            if (typeof value === 'string') {
                return value;
            }
            if (typeof value === 'number' || typeof value === 'boolean') {
                return value.toString();
            }
            return JSON.stringify(value);
        }
        return value as ioBroker.StateValue;
    }

    /**
     * Read a (window of a) file from an adapter file storage.
     *
     * At most `length` bytes starting at byte `offset` are returned, so files of any size can be fetched in chunks
     * without exceeding the tool-result size limit of MCP clients. For UTF-8 text the window edges are moved to
     * character boundaries, so a multibyte character is never split; `nextOffset` always points at the first byte
     * that was not returned and can be passed as `offset` of the next call.
     */
    private async readFile(
        path: string,
        base64?: boolean,
        offset = 0,
        length = DEFAULT_MAX_READ_BYTES,
    ): Promise<{
        path: string;
        mimeType?: string;
        encoding: 'utf8' | 'base64';
        content: string;
        /** Total file size in bytes */
        size: number;
        /** Byte offset of the first returned byte */
        offset: number;
        /** Number of file bytes contained in `content` (before base64 encoding) */
        length: number;
        /** `true` when the file has more bytes after this chunk */
        truncated: boolean;
        /** Offset for the next call to continue reading; only present when `truncated` */
        nextOffset?: number;
        /** SHA-256 of the whole file, for `expectedSha256` of `write_file` */
        sha256: string;
    }> {
        const { adapterName, fileName } = McpServer.parseFilePath(path);
        const data = await this.adapter.readFileAsync(adapterName, fileName, { user: this.user });
        const file = (data as { file?: string | Buffer })?.file;
        const mimeType = (data as { mimeType?: string })?.mimeType;
        if (file === undefined || file === null) {
            throw new Error(`File "${path}" not found`);
        }
        const asText = !base64 && typeof file === 'string';
        const buffer = Buffer.isBuffer(file) ? file : Buffer.from(file);
        return { path, mimeType, ...readWindow(buffer, asText, offset, length), sha256: sha256Of(buffer) };
    }

    /** Write a file to an adapter file storage. */
    /** Size and SHA-256 of a file, or null if it does not exist. */
    private async fileDigest(path: string): Promise<{ size: number; sha256: string } | null> {
        const { adapterName, fileName } = McpServer.parseFilePath(path);
        if (!(await this.adapter.fileExistsAsync(adapterName, fileName, { user: this.user }))) {
            return null;
        }
        const data = await this.adapter.readFileAsync(adapterName, fileName, { user: this.user });
        const file = (data as { file?: string | Buffer })?.file;
        if (file === undefined || file === null) {
            return null;
        }
        const buffer = Buffer.isBuffer(file) ? file : Buffer.from(file);
        return { size: buffer.length, sha256: sha256Of(buffer) };
    }

    private async writeFile(path: string, content: string, base64?: boolean): Promise<void> {
        const { adapterName, fileName } = McpServer.parseFilePath(path);
        const data: string | Buffer = base64 ? Buffer.from(content, 'base64') : content;
        await this.adapter.writeFileAsync(adapterName, fileName, data, { user: this.user });
    }

    /** List a directory in an adapter file storage. */
    private async listFiles(path: string): Promise<Record<string, unknown>[]> {
        const { adapterName, dirName } = McpServer.parseDirPath(path);
        const entries = await this.adapter.readDirAsync(adapterName, dirName, { user: this.user });
        return (entries || []).map(entry => ({
            file: entry.file,
            isDir: !!entry.isDir,
            size: entry.stats?.size,
            modified: entry.modifiedAt,
        }));
    }

    /** Rename/move a file within the same adapter file storage. */
    private async renameFile(path: string, newPath: string): Promise<void> {
        const from = McpServer.parseFilePath(path);
        const to = McpServer.parseFilePath(newPath);
        if (from.adapterName !== to.adapterName) {
            throw new Error('Renaming across adapter storages is not supported; both paths must share the adapter');
        }
        await this.adapter.renameAsync(from.adapterName, from.fileName, to.fileName, { user: this.user });
    }

    /**
     * Create or update an object (n8n `setIobObject`). An existing object gets the given `common` and `native`: each
     * of their keys replaces the old value as a whole, the other keys stay; the other fields of `obj` are ignored.
     *
     * js-controller hides the `protectedNative` fields (passwords, keys) of instances and adapters from the other
     * adapters: they are missing in `native` of what this adapter reads. Written back whole, such an object would
     * lose them. So it is changed with `extendForeignObject`, which merges the change into the stored object. That
     * merge goes deep; a change it cannot make as asked (a shorter list, a key less in a nested object) is refused.
     *
     * A new value of an `encryptedNative` field is encrypted, as admin stores it.
     */
    private async setObject(
        id: string,
        obj: Partial<ioBroker.Object>,
        expectedTs?: number,
    ): Promise<Record<string, unknown>> {
        const existing = await this.adapter.getForeignObjectAsync(id, { user: this.user });
        McpServer.assertUnchanged(id, existing, expectedTs);
        if (!existing) {
            return { id, created: true, ts: await this.writeObject(id, obj as ioBroker.Object) };
        }
        const native = obj.native ? this.encryptNative(existing, obj.native) : undefined;
        const result: Record<string, unknown> = { id, created: false, ...McpServer.previousValues(existing, obj) };

        if (McpServer.mayHideNative(id, existing)) {
            const change: Partial<ioBroker.Object> = {};
            if (obj.common) {
                McpServer.assertDeepMergeReplaces(id, 'common', existing.common, obj.common);
                change.common = obj.common as ioBroker.ObjectCommon;
            }
            if (native) {
                McpServer.assertDeepMergeReplaces(id, 'native', existing.native, native);
                change.native = native;
            }
            result.ts = await this.extendObject(id, change);
            return result;
        }

        // writeObject gives it the new from, user and ts
        const merged: ioBroker.Object = { ...existing };
        if (obj.common) {
            merged.common = { ...existing.common, ...obj.common } as ioBroker.ObjectCommon;
        }
        if (native) {
            merged.native = { ...existing.native, ...native };
        }
        result.ts = await this.writeObject(id, merged);
        return result;
    }

    /**
     * The values that `set_object` replaces, to undo the change: `previous` with the old value of each given key of
     * `common` and `native`, `newKeys` with the given keys the object did not have. The old values of
     * `encryptedNative` fields (passwords) are not returned but listed in `previousOmitted`.
     *
     * @param existing the object before the change
     * @param obj the change
     */
    private static previousValues(existing: ioBroker.Object, obj: Partial<ioBroker.Object>): Record<string, unknown> {
        const encrypted = (existing as { encryptedNative?: unknown }).encryptedNative;
        const secret = new Set(Array.isArray(encrypted) ? encrypted : []);
        const previous: Record<string, Record<string, unknown>> = {};
        const newKeys: string[] = [];
        const omitted: string[] = [];
        for (const part of ['common', 'native'] as const) {
            const given = obj[part] as Record<string, unknown> | undefined;
            if (!given || typeof given !== 'object') {
                continue;
            }
            const old = (existing[part] || {}) as Record<string, unknown>;
            for (const key of Object.keys(given)) {
                if (!(key in old)) {
                    newKeys.push(`${part}.${key}`);
                } else if (part === 'native' && secret.has(key)) {
                    omitted.push(`${part}.${key}`);
                } else {
                    (previous[part] ||= {})[key] = old[key];
                }
            }
        }
        return {
            ...(Object.keys(previous).length ? { previous } : {}),
            ...(newKeys.length ? { newKeys } : {}),
            ...(omitted.length ? { previousOmitted: omitted } : {}),
        };
    }

    /**
     * May js-controller have hidden fields of this object from the adapter? It removes the `protectedNative` fields
     * from `native` of `system.adapter.*` objects for all adapters but the own one, admin, iot, cloud and discovery.
     *
     * @param id ID of the object
     * @param obj the object as read
     */
    private static mayHideNative(id: string, obj: ioBroker.Object): boolean {
        const fields = (obj as { protectedNative?: unknown }).protectedNative;
        return id.startsWith('system.adapter.') && Array.isArray(fields) && fields.length > 0;
    }

    /**
     * Throws if the deep merge of js-controller (`extend(true, old, change)`) would not give the replacement
     * `set_object` stands for: if it would keep a key of a nested object or an element of a list that the new
     * value has not. The keys of `common` and `native` themselves are merged anyway. `common.members` and
     * `native.repositories`, `native.certificates` and `native.devices` are replaced by js-controller.
     *
     * @param id ID of the object
     * @param part "common" or "native"
     * @param oldPart the part as read
     * @param newPart the given part
     */
    private static assertDeepMergeReplaces(
        id: string,
        part: 'common' | 'native',
        oldPart: Record<string, unknown> | undefined,
        newPart: Record<string, unknown>,
    ): void {
        const replaced = part === 'common' ? ['members'] : ['repositories', 'certificates', 'devices'];
        for (const [key, value] of Object.entries(newPart)) {
            const kept = replaced.includes(key)
                ? undefined
                : McpServer.keptByDeepMerge(`${part}.${key}`, oldPart?.[key], value);
            if (kept) {
                throw new Error(
                    `Cannot replace ${part}.${key} of "${id}": its protected settings (passwords, keys) are hidden ` +
                        `from this adapter, so the change is merged into the stored object, and that would keep ` +
                        `${kept}. Give the whole value with all its old keys and at least as many list entries, ` +
                        `or change it in admin`,
                );
            }
        }
    }

    /**
     * Where the deep merge of js-controller would keep a part of the old value that the new value has not: a key
     * of an object or an element of a list behind its end. Undefined if the merge gives the new value.
     *
     * @param path path of the value, for the message
     * @param oldValue the value as read
     * @param newValue the given value
     */
    private static keptByDeepMerge(path: string, oldValue: unknown, newValue: unknown): string | undefined {
        if (Array.isArray(newValue)) {
            if (!Array.isArray(oldValue)) {
                return undefined;
            }
            if (newValue.length < oldValue.length) {
                return `${path}[${newValue.length}]`;
            }
            for (let i = 0; i < oldValue.length; i++) {
                const kept = McpServer.keptByDeepMerge(`${path}[${i}]`, oldValue[i], newValue[i]);
                if (kept) {
                    return kept;
                }
            }
            return undefined;
        }
        if (!McpServer.isPlainObject(newValue) || !McpServer.isPlainObject(oldValue)) {
            return undefined;
        }
        for (const [key, value] of Object.entries(oldValue)) {
            if (!(key in newValue)) {
                return `${path}.${key}`;
            }
            const kept = McpServer.keptByDeepMerge(`${path}.${key}`, value, newValue[key]);
            if (kept) {
                return kept;
            }
        }
        return undefined;
    }

    private static isPlainObject(value: unknown): value is Record<string, unknown> {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }

    /**
     * The given `native` with each new value of an `encryptedNative` field encrypted with the system secret, as
     * admin stores it and the adapter expects it. A value that is the stored one stays: it is encrypted already
     * (e.g. copied from `get_object`).
     *
     * @param existing the object as read
     * @param native the given `native`
     */
    private encryptNative(existing: ioBroker.Object, native: Record<string, any>): Record<string, any> {
        const fields = (existing as { encryptedNative?: unknown }).encryptedNative;
        if (!Array.isArray(fields) || !fields.length) {
            return native;
        }
        const result = { ...native };
        for (const field of fields) {
            const value = typeof field === 'string' ? result[field] : undefined;
            if (typeof value === 'string' && value && value !== existing.native?.[field]) {
                result[field] = this.adapter.encrypt(value);
            }
        }
        return result;
    }

    /** Split a file path "<adapter>/<dir>/<file>" into adapter name and file name. */
    private static parseFilePath(path: string): { adapterName: string; fileName: string } {
        const [adapterName, ...rest] = path.replace(/^\//, '').split('/');
        if (!adapterName) {
            throw new Error('Path must start with an adapter name, e.g. "vis-2.0/main/vis-views.json"');
        }
        const fileName = rest.join('/');
        if (!fileName) {
            throw new Error('Path must contain a file name after the adapter, e.g. "vis-2.0/main/vis-views.json"');
        }
        return { adapterName, fileName };
    }

    /** Split a directory path "<adapter>[/<dir>]" into adapter name and (possibly empty) directory. */
    private static parseDirPath(path: string): { adapterName: string; dirName: string } {
        const [adapterName, ...rest] = path.replace(/^\//, '').replace(/\/$/, '').split('/');
        if (!adapterName) {
            throw new Error('Path must start with an adapter name, e.g. "vis-2.0/main" or "0_userdata.0"');
        }
        return { adapterName, dirName: rest.join('/') };
    }

    /** Delete an object, optionally with all its children. */
    private async deleteObject(id: string, recursive?: boolean): Promise<void> {
        const existing = await this.adapter.getForeignObjectAsync(id, { user: this.user });
        if (!existing) {
            throw new Error(`Object "${id}" does not exist`);
        }
        await this.adapter.delForeignObjectAsync(id, { user: this.user, recursive: !!recursive });
    }

    /** Create a new state object; refuses to overwrite an existing object. */
    private async createState(params: {
        id: string;
        name?: string;
        type?: ioBroker.CommonType;
        role?: string;
        read?: boolean;
        write?: boolean;
        unit?: string;
        min?: number;
        max?: number;
        step?: number;
        def?: unknown;
        desc?: string;
    }): Promise<{ id: string }> {
        const existing = await this.adapter.getForeignObjectAsync(params.id, { user: this.user });
        if (existing) {
            throw new Error(`Object "${params.id}" already exists - use set_object to modify it`);
        }
        const common: ioBroker.StateCommon = {
            name: params.name || params.id.split('.').pop() || params.id,
            type: params.type || 'mixed',
            role: params.role || 'state',
            read: params.read !== false,
            write: params.write !== false,
        };
        if (params.unit !== undefined) {
            common.unit = params.unit;
        }
        if (params.min !== undefined) {
            common.min = params.min;
        }
        if (params.max !== undefined) {
            common.max = params.max;
        }
        if (params.step !== undefined) {
            common.step = params.step;
        }
        if (params.desc !== undefined) {
            common.desc = params.desc;
        }
        await this.writeObject(params.id, { type: 'state', common, native: {} });
        if (params.def !== undefined) {
            const coerced = McpServer.coerceValue(params.def, common.type);
            await this.adapter.setForeignStateAsync(params.id, coerced, true, { user: this.user });
        }
        return { id: params.id };
    }

    /** Create or update a scene object for the ioBroker "scenes" adapter. */
    private async createScene(params: {
        name: string;
        members: { id: string; value: unknown }[];
        instance?: string;
        description?: string;
        expectedTs?: number;
    }): Promise<Record<string, unknown>> {
        const instance = params.instance || 'scene.0';
        const instanceObj = await this.adapter.getForeignObjectAsync(`system.adapter.${instance}`, {
            user: this.user,
        });
        if (!instanceObj) {
            throw new Error(
                `Scene adapter instance "${instance}" is not installed. Install the ioBroker "scenes" adapter first.`,
            );
        }
        // Scene IDs may not contain the characters that are forbidden in ioBroker IDs.
        const sceneName = params.name.replace(/[\s.*?"'[\]]/g, '_');
        const id = `${instance}.${sceneName}`;

        const sceneObj: ioBroker.SettableObject = {
            type: 'state',
            common: {
                name: params.name,
                type: 'boolean',
                role: 'scene.state',
                desc: params.description || '',
                read: true,
                write: true,
                def: false,
                engine: `system.adapter.${instance}`,
                enabled: true,
            } as ioBroker.StateCommon,
            native: {
                onTrue: { trigger: {}, cron: null, astro: null },
                onFalse: { enabled: false, trigger: {}, cron: null, astro: null },
                members: params.members.map(member => ({
                    id: member.id,
                    setIfTrue: member.value,
                    setIfFalse: null,
                    stopAllDelays: true,
                    delay: 0,
                    disabled: false,
                })),
                burstInterval: 0,
            },
        };
        const existing = await this.adapter.getForeignObjectAsync(id, { user: this.user });
        McpServer.assertUnchanged(id, existing, params.expectedTs);
        const ts = await this.writeObject(id, sceneObj);
        return { id, members: params.members.length, ts, ...(existing ? { previous: existing } : {}) };
    }

    /**
     * Install an adapter package on a host via `cmdExec` (`iobroker url ...`), the same way
     * ioBroker.admin installs from a custom URL or a .tgz file, and wait for the result.
     */
    private async installPackage(params: {
        source?: string;
        file_path?: string;
        file_name?: string;
        file_content?: string;
        upload_id?: string;
        host?: string;
        debug?: boolean;
        restart_instances?: boolean;
        start_timeout?: number;
        timeout?: number;
    }): Promise<Record<string, unknown>> {
        const given = [params.source, params.file_path, params.file_content, params.upload_id].filter(
            one => one !== undefined,
        );
        if (given.length !== 1) {
            throw new Error('Give exactly one of "source", "file_path", "file_name" + "file_content" or "upload_id"');
        }
        const host = await this.resolveHost(params.host);
        let upload: Transfer | undefined;
        if (params.upload_id !== undefined) {
            upload = this.getUpload(params.upload_id);
            if (!upload.name.toLowerCase().endsWith('.tgz')) {
                throw new Error('Only .tgz files can be installed');
            }
        }

        let source: string;
        let files: { name: string; file: string }[] | undefined;
        /** A temporary copy of the package for the host (link token), removed when the installation is done */
        let copy: string | undefined;
        if (params.source !== undefined) {
            source = params.source.trim();
            // The host splits the command at spaces, so a source must be one argument and no option
            if (!source || /\s/.test(source) || source.startsWith('-')) {
                throw new Error(`Invalid source "${params.source}"`);
            }
            // a pure adapter name, like in the "Custom URL" tab of admin
            if (!/[./:]/.test(source)) {
                source = `iobroker.${source}`;
            }
        } else {
            let fileName: string;
            let data: Buffer | undefined;
            if (params.file_path !== undefined) {
                const { adapterName, fileName: storageName } = McpServer.parseFilePath(params.file_path);
                const result = await this.adapter.readFileAsync(adapterName, storageName, { user: this.user });
                data = Buffer.isBuffer(result.file) ? result.file : Buffer.from(result.file || '');
                fileName = storageName.split('/').pop() || '';
            } else if (upload) {
                fileName = upload.name;
            } else {
                if (!params.file_name) {
                    throw new Error('"file_content" requires "file_name"');
                }
                data = Buffer.from(params.file_content!, 'base64');
                fileName = params.file_name;
            }
            if (!fileName.toLowerCase().endsWith('.tgz')) {
                throw new Error('Only .tgz files can be installed');
            }
            const size = data ? data.length : upload?.size || 0;
            if (!size) {
                throw new Error('The .tgz file is empty');
            }
            // The CLI on the host of this MCP server gets the file by its path. Sent along with the command, the
            // file travels base64-encoded in one message through the states database, and Redis drops a
            // subscriber that does not take such a message fast enough: then the host never gets the command.
            // The host splits the command at spaces, so the path must not contain any.
            const folder = this.transferDir ?? os.tmpdir();
            if (host === this.adapter.host && !/\s/.test(folder)) {
                if (upload) {
                    source = upload.file;
                } else {
                    copy = this.createTransfer('upload', fileName, data);
                    source = this.transfers.get(copy)!.file;
                }
            } else {
                if (size > MAX_CMD_FILE_BYTES) {
                    const instead =
                        host === this.adapter.host
                            ? `The temporary folder "${folder}" of this MCP server contains a space, so the file ` +
                              'cannot be given to the host by its path. Give'
                            : `Install it through an MCP server on host "${host}", which gives the file to the ` +
                              'host by its path, or give';
                    throw new Error(
                        `The .tgz file has ${(size / 1024 / 1024).toFixed(1)} MB, but at most ` +
                            `${MAX_CMD_FILE_BYTES / 1024 / 1024} MB can be sent along with the command: the ` +
                            `states database (Redis) drops larger messages. ${instead} an https URL of the file ` +
                            'as "source".',
                    );
                }
                if (!this.adapter.supportsFeature?.('CONTROLLER_CMD_EXEC_FILES')) {
                    throw new Error('Installing a .tgz file requires a js-controller that supports files in cmdExec');
                }
                data ??= fs.readFileSync(upload!.file);
                // The command refers to the file by name, so it must not contain spaces, "/" or "\"
                source = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
                files = [{ name: source, file: data.toString('base64') }];
            }
        }

        const result = await this.runHostCommand(
            host,
            `url ${source} --host ${host}${params.debug ? ' --debug' : ''}`,
            params.timeout,
            files,
        );
        // An unfinished installation may still read the file: it is removed when its link expires
        if (result.finished) {
            if (upload) {
                this.removeTransfer(params.upload_id!);
            }
            if (copy) {
                this.removeTransfer(copy);
            }
        }
        const adapterName = extractAdapterName(
            params.file_path || params.file_name || upload?.name || params.source || '',
        );
        // The package is installed at this point: errors from here on are reported, not thrown, so the
        // caller still learns that the installation happened
        const restartTs = Date.now();
        const restarted: string[] = [];
        let restartError: string | undefined;
        if (result.success && adapterName && params.restart_instances !== false) {
            try {
                await this.restartAdapterInstances(adapterName, restarted);
            } catch (e) {
                restartError = `Installed, but the instances could not be restarted: ${e instanceof Error ? e.message : e}`;
            }
        }
        const startTimeout = params.start_timeout ?? DEFAULT_START_TIMEOUT;
        let instances: Record<string, unknown>[] | undefined;
        if (restarted.length && startTimeout) {
            try {
                instances = await this.waitForStart(restarted, restartTs, startTimeout);
            } catch (e) {
                restartError ??= `Installed, but the start of the instances could not be checked: ${e instanceof Error ? e.message : e}`;
            }
        }
        return {
            ...result,
            adapter: adapterName,
            restartedInstances: restarted,
            ...(restartError ? { restartError } : {}),
            ...(instances ? { instances } : {}),
        };
    }

    /**
     * Wait until restarted instances report `alive` again, then collect their first log lines since the restart.
     * Instances that are not daemons (schedule, once, ...) do not stay alive and are not waited for.
     *
     * @param ids instance ids like `hue.0`
     * @param since time of the restart (ms); only an `alive` and log lines after it count
     * @param timeoutSeconds how long to wait for all instances together
     */
    private async waitForStart(
        ids: string[],
        since: number,
        timeoutSeconds: number,
    ): Promise<Record<string, unknown>[]> {
        const results: Record<string, unknown>[] = [];
        const deadline = since + timeoutSeconds * 1000;
        for (const id of ids) {
            const obj = await this.adapter.getForeignObjectAsync(`system.adapter.${id}`, { user: this.user });
            const mode = (obj?.common as ioBroker.InstanceCommon | undefined)?.mode;
            if (mode && mode !== 'daemon') {
                results.push({ id, mode, note: `Not checked: a ${mode} instance does not stay running` });
                continue;
            }
            let alive = false;
            for (;;) {
                const state = await this.adapter.getForeignStateAsync(`system.adapter.${id}.alive`, {
                    user: this.user,
                });
                // `lc`, not `ts`: the heartbeat of the old process refreshes `ts` until it is stopped
                alive = !!state?.val && (state.lc ?? state.ts) >= since;
                if (alive || Date.now() >= deadline) {
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 500));
            }
            results.push({ id, alive, ...(alive ? {} : { note: `Not alive after ${timeoutSeconds}s` }) });
        }
        // The first lines since the restart show whether the start went well
        try {
            for (const entry of results) {
                if (entry.mode) {
                    continue;
                }
                const { logs } = await this.getLogs({ adapter: entry.id as string, from_ts: since, limit: 500 });
                entry.logs = logs.slice(0, START_LOG_LINES).map(log => ({
                    ts: log.ts,
                    level: log.level,
                    message: log.message,
                }));
            }
        } catch (e) {
            this.adapter.log.debug(`Cannot read the log after the restart: ${e instanceof Error ? e.message : e}`);
        }
        return results;
    }

    /** Normalize a host name (with or without `system.host.`) and check that the host exists. */
    private async resolveHost(host?: string): Promise<string> {
        const name = (host || this.adapter.host || '').replace(/^system\.host\./, '');
        if (!name || /\s/.test(name)) {
            throw new Error(`Invalid host "${name}"`);
        }
        const hostObj = await this.adapter.getForeignObjectAsync(`system.host.${name}`, { user: this.user });
        if (hostObj?.type !== 'host') {
            throw new Error(`Host "${name}" not found`);
        }
        return name;
    }

    /**
     * Run an ioBroker CLI command on a host via `cmdExec` and wait for its exit code. The host reports
     * the output and the exit code as messages to this instance, see {@link onMessage}.
     *
     * @param host host name without `system.host.`
     * @param command the CLI arguments, e.g. `upgrade hue@3.9.0`
     * @param timeoutSeconds how long to wait; the command keeps running on the host after that
     * @param files files sent along with the command (the command refers to them by name)
     */
    private async runHostCommand(
        host: string,
        command: string,
        timeoutSeconds?: number,
        files?: { name: string; file: string }[],
    ): Promise<Record<string, unknown> & { success?: boolean }> {
        await this.assertOtherPermission('execute', `run "iobroker ${command}" on host "${host}"`);
        const id = `mcp-${randomUUID()}`;
        const timeout = (timeoutSeconds ?? DEFAULT_INSTALL_TIMEOUT) * 1000;
        const output: string[] = [];

        this.adapter.log.info(`[cmdExec] ${host}: iobroker ${command}`);
        const exitCode = await new Promise<number | null>(resolve => {
            const timer = setTimeout(() => {
                this.cmdSessions.delete(id);
                resolve(null);
            }, timeout);
            this.cmdSessions.set(id, {
                output,
                onExit: code => {
                    clearTimeout(timer);
                    resolve(code);
                },
            });
            // from and user: a js-controller that knows them lets the CLI write them as the author of what it
            // changes, so that the audit log shows that the command came over MCP; an older one ignores them
            this.adapter.sendToHost(`system.host.${host}`, 'cmdExec', {
                data: command,
                id,
                files,
                from: this.objectFrom,
                user: this.user,
            });
        });

        return {
            host,
            command: `iobroker ${command}`,
            ...(exitCode === null
                ? {
                      finished: false,
                      note: `No result after ${timeout / 1000}s - the command keeps running on the host, check the log`,
                  }
                : { finished: true, success: exitCode === 0, exitCode }),
            output,
        };
    }

    /** Request something from a host (`getNotifications`, ...) and wait for the answer. */
    private hostRequest(host: string, command: string, message: unknown): Promise<any> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Host "${host}" did not answer "${command}"`)), 10_000);
            this.adapter.sendToHost(`system.host.${host}`, command, message, (result: any) => {
                clearTimeout(timer);
                if (result?.error) {
                    reject(new Error(result.error));
                } else {
                    resolve(result);
                }
            });
        });
    }

    /**
     * Like admin after an installation: touching the instance objects makes the controller restart them.
     *
     * @param adapterName adapter whose enabled instances are restarted
     * @param restarted receives the ids of the restarted instances, also those before an error
     */
    private async restartAdapterInstances(adapterName: string, restarted: string[]): Promise<void> {
        const instances = await this.adapter.getForeignObjectsAsync(`system.adapter.${adapterName}.*`, 'instance', {
            user: this.user,
        });
        for (const [instanceId, instance] of Object.entries(instances || {})) {
            if (instance?.common?.enabled) {
                await this.extendObject(instanceId, {});
                restarted.push(instanceId.replace('system.adapter.', ''));
            }
        }
    }

    /** Read an instance object by its short id (`hue.0`) or full id (`system.adapter.hue.0`). */
    private async getInstance(id: string): Promise<{ id: string; fullId: string; obj: ioBroker.InstanceObject }> {
        const shortId = id.replace(/^system\.adapter\./, '');
        if (!/^[a-z0-9][a-z0-9_-]*\.\d+$/i.test(shortId)) {
            throw new Error(`Invalid instance "${id}", expected e.g. "hue.0"`);
        }
        const fullId = `system.adapter.${shortId}`;
        const obj = await this.adapter.getForeignObjectAsync(fullId, { user: this.user });
        if (obj?.type !== 'instance') {
            throw new Error(`Instance "${shortId}" not found`);
        }
        return { id: shortId, fullId, obj: obj };
    }

    /** Start (enable) or stop (disable) an instance. */
    private async setInstanceEnabled(id: string, enabled: boolean): Promise<Record<string, unknown>> {
        const instance = await this.getInstance(id);
        const changed = !!instance.obj.common.enabled !== enabled;
        if (changed) {
            await this.extendObject(instance.fullId, { common: { enabled } });
        }
        return { id: instance.id, enabled, changed };
    }

    /** Restart a running instance. */
    private async restartInstance(id: string): Promise<Record<string, unknown>> {
        const instance = await this.getInstance(id);
        if (!instance.obj.common.enabled) {
            throw new Error(`Instance "${instance.id}" is not enabled - start it instead`);
        }
        await this.extendObject(instance.fullId, {});
        return { id: instance.id, restarted: true };
    }

    /**
     * Change the log level of an instance: temporarily via its `logLevel` state (no restart, until the
     * next start), or persistently in the instance object (restarts the instance).
     */
    private async setLogLevel(
        id: string,
        level: ioBroker.LogLevel,
        persistent?: boolean,
    ): Promise<Record<string, unknown>> {
        const instance = await this.getInstance(id);
        if (persistent) {
            await this.extendObject(instance.fullId, { common: { loglevel: level } });
        } else {
            await this.adapter.setForeignStateAsync(`${instance.fullId}.logLevel`, level, false, {
                user: this.user,
            });
        }
        return { id: instance.id, level, persistent: !!persistent };
    }

    /** Check an adapter name, as the CLI receives it as an argument. */
    private static checkAdapterName(name: string): string {
        const adapterName = name
            .trim()
            .replace(/^iobroker\./i, '')
            .toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(adapterName)) {
            throw new Error(`Invalid adapter name "${name}"`);
        }
        return adapterName;
    }

    /** Create an instance of an adapter (installs the adapter from the repository if necessary). */
    private async addInstance(params: {
        adapter: string;
        instance?: number;
        host?: string;
        timeout?: number;
    }): Promise<Record<string, unknown>> {
        const adapterName = McpServer.checkAdapterName(params.adapter);
        const host = await this.resolveHost(params.host);
        if (params.instance !== undefined) {
            const existing = await this.adapter.getForeignObjectAsync(
                `system.adapter.${adapterName}.${params.instance}`,
                { user: this.user },
            );
            if (existing) {
                throw new Error(`Instance "${adapterName}.${params.instance}" already exists`);
            }
        }
        return this.runHostCommand(
            host,
            `add ${adapterName}${params.instance !== undefined ? ` ${params.instance}` : ''} --host ${host}`,
            params.timeout,
        );
    }

    /** Delete an instance with its objects and states (on the host it runs on). */
    private async deleteInstance(params: { id: string; timeout?: number }): Promise<Record<string, unknown>> {
        const instance = await this.getInstance(params.id);
        const host = await this.resolveHost(instance.obj.common.host);
        return this.runHostCommand(host, `del ${instance.id}`, params.timeout);
    }

    /** Upgrade an installed adapter to the repository version (or the given one). */
    private async upgradeAdapter(params: {
        adapter: string;
        version?: string;
        host?: string;
        timeout?: number;
    }): Promise<Record<string, unknown>> {
        const adapterName = McpServer.checkAdapterName(params.adapter);
        if (params.version !== undefined && !/^\d+\.\d+\.\d+[\w.+-]*$/.test(params.version)) {
            throw new Error(`Invalid version "${params.version}"`);
        }
        const adapterObj = await this.adapter.getForeignObjectAsync(`system.adapter.${adapterName}`, {
            user: this.user,
        });
        if (adapterObj?.type !== 'adapter') {
            throw new Error(`Adapter "${adapterName}" is not installed - use add_instance to install it`);
        }
        const version = params.version || (await this.getRepositoryJson())[adapterName]?.version;
        if (!version) {
            throw new Error(`Adapter "${adapterName}" is not in the active repository, give a version`);
        }
        const host = await this.resolveHost(params.host);
        return this.runHostCommand(host, `upgrade ${adapterName}@${version}`, params.timeout);
    }

    /**
     * List the installed adapters that have a newer version in the active repository, with the release notes
     * of the versions in between and the requirements of the available version.
     *
     * @param params filter and options
     * @param params.adapter only this adapter
     * @param params.news include the release notes (default true)
     * @param params.language language of titles and release notes
     */
    private async listAdapterUpdates(
        params: { adapter?: string; news?: boolean; language?: ioBroker.Languages } = {},
    ): Promise<Record<string, unknown>[]> {
        const lang = params.language || this.language;
        const only = params.adapter !== undefined ? McpServer.checkAdapterName(params.adapter) : undefined;
        const repo = await this.getRepositoryJson();
        const result: Record<string, unknown>[] = [];
        for (const adapter of await this.listAdapters(lang)) {
            const name = adapter.name as string;
            if (only && name !== only) {
                continue;
            }
            const entry = repo[name] as Record<string, any> | undefined;
            const available = entry?.version as string | undefined;
            const installed = adapter.version as string;
            if (!entry || !available || compareVersions(available, installed) <= 0) {
                continue;
            }
            const update: Record<string, unknown> = { name, installed, available, title: adapter.title };
            const requires = repositoryRequirements(entry);
            if (Object.keys(requires).length) {
                update.requires = requires;
            }
            if (params.news !== false) {
                Object.assign(update, releaseNotes(entry.news, installed, available, lang));
            }
            result.push(update);
        }
        return result;
    }

    /**
     * Read the JSON of the active repositories from `system.repositories` (or of all repositories if none
     * is marked active). An adapter present in several repos is kept once (first/active repo wins). This
     * matters when the user has custom repos active next to the default one.
     */
    private async getRepositoryJson(): Promise<Record<string, any>> {
        const reposObj = await this.adapter.getForeignObjectAsync('system.repositories', { user: this.user });
        const repositories = (reposObj?.native?.repositories || {}) as Record<string, RepositoryEntry>;

        const sysCfg = await this.adapter.getForeignObjectAsync('system.config', { user: this.user });
        const active = sysCfg?.common?.activeRepo;
        const activeNames = Array.isArray(active) ? active : active ? [active] : [];

        const activeRead = activeNames.filter(name => isRepositoryRead(repositories[name]));
        const sources = (
            await Promise.all(
                (activeRead.length ? activeRead.map(name => repositories[name]) : Object.values(repositories)).map(
                    repo => this.readRepositoryContent(repo),
                ),
            )
        ).filter((j): j is Record<string, any> => !!j);
        const json: Record<string, any> = {};
        for (const src of sources) {
            for (const key of Object.keys(src)) {
                if (!(key in json)) {
                    json[key] = src[key];
                }
            }
        }
        return json;
    }

    /**
     * The content of one repository. js-controller 7 keeps it in `json` of its entry in `system.repositories`;
     * js-controller 8 keeps it as a gzipped file of `system.repositories.files`, named in `file` of the entry,
     * and `json` stays `null`.
     *
     * @param entry the entry of the repository in `system.repositories`
     * @returns the content, or null if the repository was not read yet or its file cannot be read
     */
    private async readRepositoryContent(entry: RepositoryEntry | undefined): Promise<Record<string, any> | null> {
        if (!entry || typeof entry !== 'object') {
            return null;
        }
        if (entry.json) {
            return entry.json;
        }
        if (!entry.file) {
            return null;
        }
        try {
            const { file } = await this.adapter.readFileAsync(REPOSITORY_FILES_ID, entry.file, { user: this.user });
            if (!file) {
                return null;
            }
            const buffer = typeof file === 'string' ? Buffer.from(file, 'binary') : file;
            return JSON.parse((await gunzip(buffer)).toString('utf8'));
        } catch (e) {
            this.adapter.log.debug(`Cannot read the repository file "${entry.file}": ${(e as Error).message}`);
            return null;
        }
    }

    /**
     * Find common problems of the installation. A check that fails is named in `failed`, the others still run.
     *
     * @param scopes the checks to run; none: all but "orphans"
     */
    private async diagnose(scopes: DiagnosisScope[]): Promise<{
        checked: DiagnosisScope[];
        summary: Record<Finding['severity'], number>;
        findings: Finding[];
        failed?: { scope: DiagnosisScope; error: string }[];
    }> {
        let wanted = scopes.length ? [...new Set(scopes)] : DIAGNOSIS_SCOPES.filter(scope => scope !== 'orphans');
        if (!scopes.length && !(await this.isAdministrator())) {
            // Only for administrators: named, the check fails with the reason, otherwise it is left out
            wanted = wanted.filter(scope => scope !== 'security');
        }
        const objects = new Map<string, ioBroker.Object>();
        if (wanted.some(scope => !['notifications', 'logs', 'orphans'].includes(scope))) {
            const list = await this.adapter.getObjectListAsync(
                { startkey: '', endkey: '\u9999' },
                { sorted: true, user: this.user },
            );
            for (const row of list.rows) {
                if (row.value?._id) {
                    objects.set(row.value._id, row.value);
                }
            }
        }
        const checks: Record<DiagnosisScope, () => Promise<Finding[]>> = {
            instances: () => this.diagnoseInstances(objects),
            devices: () => this.diagnoseDevices(objects),
            aliases: () => Promise.resolve(McpServer.diagnoseAliases(objects)),
            scripts: () => this.diagnoseScripts(objects),
            enums: () => Promise.resolve(this.diagnoseEnums(objects)),
            custom: () => Promise.resolve(McpServer.diagnoseCustom(objects)),
            hosts: () => this.diagnoseHosts(objects),
            backup: () => this.diagnoseBackup(objects),
            notifications: () => this.diagnoseNotifications(),
            logs: () => this.diagnoseLogs(),
            security: () => this.diagnoseSecurity(objects),
            orphans: () => this.diagnoseOrphans(),
        };
        const findings: Finding[] = [];
        const failed: { scope: DiagnosisScope; error: string }[] = [];
        for (const scope of wanted) {
            try {
                findings.push(...(await checks[scope]()));
            } catch (e) {
                failed.push({ scope, error: e instanceof Error ? e.message : String(e) });
            }
        }
        const order: Record<Finding['severity'], number> = { error: 0, warning: 1, info: 2 };
        findings.sort((a, b) => order[a.severity] - order[b.severity]);
        const summary = { error: 0, warning: 0, info: 0 };
        for (const finding of findings) {
            summary[finding.severity]++;
        }
        return { checked: wanted, summary, findings, ...(failed.length ? { failed } : {}) };
    }

    /** The states of the given IDs, read in parts; a missing state is absent from the result. */
    private async readStates(ids: string[]): Promise<Record<string, ioBroker.State | null | undefined>> {
        const result: Record<string, ioBroker.State | null | undefined> = {};
        for (let i = 0; i < ids.length; i += 500) {
            Object.assign(result, await this.adapter.getForeignStatesAsync(ids.slice(i, i + 500), { user: this.user }));
        }
        return result;
    }

    /** Whether the instance of an object ID (e.g. "hue.0" of "hue.0.light.state") is enabled; true if unknown. */
    private static instanceEnabled(objects: Map<string, ioBroker.Object>, id: string): boolean {
        const instance = id.match(/^([^.]+\.\d+)\./)?.[1];
        const obj = instance ? objects.get(`system.adapter.${instance}`) : undefined;
        return obj?.type !== 'instance' || !!obj.common?.enabled;
    }

    /** The name of the device, channel or object an ID belongs to, e.g. for "zigbee.0.00158d.available". */
    private deviceName(objects: Map<string, ioBroker.Object>, id: string): string {
        const parts = id.split('.');
        for (let length = parts.length - 1; length > 2; length--) {
            const parent = objects.get(parts.slice(0, length).join('.'));
            if (parent && (parent.type === 'device' || parent.type === 'channel')) {
                const name = this.getName(parent.common?.name);
                return name ? `${name} (${parent._id})` : parent._id;
            }
        }
        const name = this.getName(objects.get(id)?.common?.name);
        return name ? `${name} (${id})` : id;
    }

    /** Enabled instances that do not run (daemons) or report no connection to their device or service. */
    private async diagnoseInstances(objects: Map<string, ioBroker.Object>): Promise<Finding[]> {
        const instances = [...objects.values()].filter(obj => obj.type === 'instance' && obj.common?.enabled);
        const states = await this.readStates(
            instances.flatMap(obj => [
                `${obj._id}.alive`,
                `${obj._id.replace(/^system\.adapter\./, '')}.info.connection`,
            ]),
        );
        const findings: Finding[] = [];
        for (const obj of instances) {
            const id = obj._id.replace(/^system\.adapter\./, '');
            const alive = !!states[`${obj._id}.alive`]?.val;
            const mode = (obj.common as ioBroker.InstanceCommon).mode || 'daemon';
            if (mode === 'daemon' && !alive) {
                findings.push({
                    severity: 'error',
                    scope: 'instances',
                    id,
                    message: `${id} is enabled but does not run`,
                });
            } else if (alive && states[`${id}.info.connection`]?.val === false) {
                findings.push({
                    severity: 'warning',
                    scope: 'instances',
                    id,
                    message: `${id} runs but is not connected to its device or service`,
                });
            }
        }
        return findings;
    }

    /**
     * Devices that cannot be reached or whose battery is low, of enabled instances. The `info` states of an instance
     * (e.g. `info.connection`) are left out: they tell about the instance, which {@link diagnoseInstances} checks.
     */
    private async diagnoseDevices(objects: Map<string, ioBroker.Object>): Promise<Finding[]> {
        const roles = [...UNREACH_ROLES, ...REACHABLE_ROLES, ...LOWBAT_ROLES];
        const indicators = [...objects.values()].filter(
            obj =>
                obj.type === 'state' &&
                roles.includes(obj.common?.role) &&
                !/^[^.]+\.\d+\.info\./.test(obj._id) &&
                McpServer.instanceEnabled(objects, obj._id),
        );
        const states = await this.readStates(indicators.map(obj => obj._id));
        const findings: Finding[] = [];
        for (const obj of indicators) {
            const val = states[obj._id]?.val;
            if (val === undefined || val === null) {
                continue;
            }
            const set = val === true || val === 1 || val === 'true';
            const role = obj.common.role as string;
            const reachable = REACHABLE_ROLES.includes(role);
            if (reachable ? set : !set) {
                continue;
            }
            const unreach = reachable || UNREACH_ROLES.includes(role);
            findings.push({
                severity: 'warning',
                scope: 'devices',
                id: obj._id,
                message: `${this.deviceName(objects, obj._id)}: ${unreach ? 'cannot be reached' : 'battery is low'}`,
            });
        }
        return findings;
    }

    /** Aliases whose target (or read/write target) does not exist. */
    private static diagnoseAliases(objects: Map<string, ioBroker.Object>): Finding[] {
        const findings: Finding[] = [];
        for (const obj of objects.values()) {
            const target = (obj.common as { alias?: { id?: string | { read?: string; write?: string } } })?.alias?.id;
            if (!obj._id.startsWith('alias.') || !target) {
                continue;
            }
            const targets = typeof target === 'string' ? [target] : [target.read, target.write];
            for (const id of new Set(targets.filter((one): one is string => !!one))) {
                if (!objects.has(id)) {
                    findings.push({
                        severity: 'error',
                        scope: 'aliases',
                        id: obj._id,
                        message: `The alias ${obj._id} points to ${id}, which does not exist`,
                    });
                }
            }
        }
        return findings;
    }

    /** Enabled scripts that had an error, or whose javascript instance does not run. */
    private async diagnoseScripts(objects: Map<string, ioBroker.Object>): Promise<Finding[]> {
        const scripts = [...objects.values()].filter(
            obj => obj.type === 'script' && obj.common?.enabled && (obj.common as ioBroker.ScriptCommon).engine,
        );
        // The javascript instance sets `scriptProblem.<id without script.js.>` on an error at the start or in a callback
        const problemId = (obj: ioBroker.Object): string =>
            `${(obj.common as ioBroker.ScriptCommon).engine.replace(/^system\.adapter\./, '')}.scriptProblem.${obj._id.replace(/^script\.js\./, '')}`;
        const engines = [...new Set(scripts.map(obj => (obj.common as ioBroker.ScriptCommon).engine))];
        const states = await this.readStates([...scripts.map(problemId), ...engines.map(engine => `${engine}.alive`)]);
        const findings: Finding[] = [];
        for (const obj of scripts) {
            const engine = (obj.common as ioBroker.ScriptCommon).engine;
            const name = this.getName(obj.common.name) || obj._id;
            const instance = engine.replace(/^system\.adapter\./, '');
            if (!objects.get(engine)?.common?.enabled || !states[`${engine}.alive`]?.val) {
                findings.push({
                    severity: 'warning',
                    scope: 'scripts',
                    id: obj._id,
                    message: `The script "${name}" is enabled, but its instance ${instance} does not run`,
                });
            } else if (states[problemId(obj)]?.val === true) {
                findings.push({
                    severity: 'error',
                    scope: 'scripts',
                    id: obj._id,
                    message: `The script "${name}" had an error, at its start or in a callback (see the log of ${instance})`,
                });
            }
        }
        return findings;
    }

    /** Members of rooms and functions that no longer exist. */
    private diagnoseEnums(objects: Map<string, ioBroker.Object>): Finding[] {
        const findings: Finding[] = [];
        for (const obj of objects.values()) {
            if (obj.type !== 'enum' || !/^enum\.(rooms|functions)\./.test(obj._id)) {
                continue;
            }
            const name = this.getName(obj.common?.name) || obj._id;
            for (const member of ((obj.common as ioBroker.EnumCommon).members || []).filter(id => !objects.has(id))) {
                findings.push({
                    severity: 'warning',
                    scope: 'enums',
                    id: obj._id,
                    message: `"${name}" lists ${member}, which does not exist`,
                });
            }
        }
        return findings;
    }

    /** Settings (`common.custom`) for instances that no longer exist, one finding per instance. */
    private static diagnoseCustom(objects: Map<string, ioBroker.Object>): Finding[] {
        const missing = new Map<string, string[]>();
        for (const obj of objects.values()) {
            const custom = (obj.common as { custom?: Record<string, unknown> } | undefined)?.custom;
            if (!custom || typeof custom !== 'object') {
                continue;
            }
            for (const [instance, settings] of Object.entries(custom)) {
                const enabled = (settings as { enabled?: unknown } | null)?.enabled !== false;
                if (settings && enabled && !objects.has(`system.adapter.${instance}`)) {
                    missing.set(instance, [...(missing.get(instance) || []), obj._id]);
                }
            }
        }
        return [...missing].map(([instance, ids]) => ({
            severity: 'warning',
            scope: 'custom',
            id: instance,
            message: `${ids.length} object(s) have settings for ${instance}, which does not exist`,
            details: ids.slice(0, 10).join(', ') + (ids.length > 10 ? ', ...' : ''),
        }));
    }

    /** Hosts that do not run, or are low on disk space or memory. */
    private async diagnoseHosts(objects: Map<string, ioBroker.Object>): Promise<Finding[]> {
        const hosts = [...objects.values()].filter(obj => obj.type === 'host');
        const states = await this.readStates(
            hosts.flatMap(obj =>
                ['alive', 'diskFree', 'diskSize', 'diskWarning', 'mem'].map(name => `${obj._id}.${name}`),
            ),
        );
        const findings: Finding[] = [];
        for (const obj of hosts) {
            const host = obj.common?.name || obj._id.replace(/^system\.host\./, '');
            const value = (name: string): number | undefined => {
                const val = states[`${obj._id}.${name}`]?.val;
                return typeof val === 'number' ? val : typeof val === 'string' && val ? Number(val) : undefined;
            };
            if (!states[`${obj._id}.alive`]?.val) {
                findings.push({
                    severity: 'error',
                    scope: 'hosts',
                    id: obj._id,
                    message: `The host ${host} does not run`,
                });
                continue;
            }
            const free = value('diskFree');
            const size = value('diskSize');
            const warning = value('diskWarning') || DEFAULT_DISK_WARNING_PERCENT;
            if (free !== undefined && size) {
                const percent = (free / size) * 100;
                if (percent < warning) {
                    findings.push({
                        severity: 'warning',
                        scope: 'hosts',
                        id: obj._id,
                        message: `Only ${Math.round(percent * 10) / 10} % (${Math.round(free)} MB) of the disk of ${host} are free`,
                    });
                }
            }
            const mem = value('mem');
            if (mem !== undefined && mem >= MEMORY_WARNING_PERCENT) {
                findings.push({
                    severity: 'warning',
                    scope: 'hosts',
                    id: obj._id,
                    message: `${host} uses ${Math.round(mem)} % of its memory`,
                });
            }
        }
        return findings;
    }

    /** Whether the backup adapter (backitup) is there, enabled and made an ioBroker backup recently. */
    private async diagnoseBackup(objects: Map<string, ioBroker.Object>): Promise<Finding[]> {
        const instances = [...objects.values()].filter(
            obj => obj.type === 'instance' && obj._id.startsWith('system.adapter.backitup.'),
        );
        if (!instances.length) {
            return [{ severity: 'info', scope: 'backup', message: 'No backup adapter (backitup) is installed' }];
        }
        const enabled = instances.filter(obj => obj.common?.enabled);
        if (!enabled.length) {
            return [
                {
                    severity: 'warning',
                    scope: 'backup',
                    id: instances[0]._id.replace(/^system\.adapter\./, ''),
                    message: 'The backup adapter (backitup) is installed, but no instance is enabled',
                },
            ];
        }
        const ids = enabled.map(obj => `${obj._id.replace(/^system\.adapter\./, '')}.history.iobrokerLastTime`);
        const states = await this.readStates(ids);
        // The state holds a text for display; when it was written is the time of the backup
        const last = Math.max(0, ...ids.map(id => states[id]?.ts || 0));
        if (!last) {
            return [{ severity: 'warning', scope: 'backup', message: 'No ioBroker backup was made yet (backitup)' }];
        }
        const days = Math.floor((Date.now() - last) / 86_400_000);
        if (days >= BACKUP_MAX_AGE_DAYS) {
            return [
                {
                    severity: 'warning',
                    scope: 'backup',
                    message: `The last ioBroker backup is ${days} days old (${new Date(last).toISOString()})`,
                },
            ];
        }
        return [];
    }

    /** The system notifications of the hosts. */
    private async diagnoseNotifications(): Promise<Finding[]> {
        return (await this.listNotifications({})).map(entry => {
            const messages = entry.messages as { message: string; ts: number }[];
            return {
                severity: entry.severity === 'alert' ? 'error' : entry.severity === 'notify' ? 'warning' : 'info',
                scope: 'notifications',
                id: (entry.instance as string) || (entry.host as string),
                message: `${entry.name as string}: ${messages[messages.length - 1]?.message ?? ''}`,
                ...(messages.length > 1 ? { details: `${messages.length} messages` } : {}),
            };
        });
    }

    /** The sources that logged errors in the last hours, with their count and last message. */
    private async diagnoseLogs(): Promise<Finding[]> {
        const { logs } = await this.getLogs({
            level: ['error'],
            from_ts: Date.now() - LOG_ERROR_HOURS * 3_600_000,
            limit: 2000,
        });
        const sources = new Map<string, { count: number; last: string }>();
        for (const log of logs) {
            const source = (log.source as string) || 'unknown';
            const entry = sources.get(source) || { count: 0, last: '' };
            entry.count++;
            // without the source and its process ID in front, e.g. "hue.0 (1235) "
            entry.last = ((log.message as string) || '').replace(/^\S+ \(\d+\) /, '');
            sources.set(source, entry);
        }
        return [...sources].map(([source, { count, last }]) => ({
            severity: 'warning',
            scope: 'logs',
            id: source,
            message: `${source} logged ${count} error(s) in the last ${LOG_ERROR_HOURS} hours`,
            details: last.length > 300 ? `${last.slice(0, 300)}...` : last,
        }));
    }

    /** Whether the user of the request is an administrator: `admin` or a member of the group administrator. */
    private async isAdministrator(): Promise<boolean> {
        if (this.user === 'system.user.admin') {
            return true;
        }
        const permissions = await this.adapter.calculatePermissionsAsync(this.user, []);
        return !!permissions.groups?.includes('system.group.administrator');
    }

    /** Whether only the host itself can reach this address. */
    private static isLoopback(address: string): boolean {
        return /^(127\.|::ffff:127\.)/.test(address) || address === '::1' || address === 'localhost';
    }

    /** Whether a bind address means all interfaces. */
    private static isAnyAddress(address: string): boolean {
        return !address || address === '0.0.0.0' || address === '::';
    }

    /** The first {@link SECURITY_LIST_COUNT} names and how many more there are. */
    private static nameList(names: string[]): string {
        const more = names.length - SECURITY_LIST_COUNT;
        return names.slice(0, SECURITY_LIST_COUNT).join(', ') + (more > 0 ? ` and ${more} more` : '');
    }

    /**
     * The security of the installation: web servers, certificates, databases, users, OAuth clients and MCP sessions.
     * It reads the settings of the hosts and checks the password of `admin`, so it is only for administrators. No
     * password, key or token is returned.
     */
    private async diagnoseSecurity(objects: Map<string, ioBroker.Object>): Promise<Finding[]> {
        if (!(await this.isAdministrator())) {
            throw new Error(
                `permissionError: the security check is only for administrators, "${this.user}" is not in the ` +
                    'group administrator',
            );
        }
        return [
            ...McpServer.securityWebServers(objects),
            ...McpServer.securityCertificates(objects),
            ...(await this.securityDatabases(objects)),
            ...(await this.securityUsers(objects)),
            ...(await this.securitySessions(objects)),
        ];
    }

    /**
     * Enabled instances with a web server of their own (`bind` and `port` in their settings, and `auth` or `secure`)
     * that can be reached from the network without login, or with login but without HTTPS. An instance that runs in
     * a web instance (`webInstance`) is checked with that one. An address made public (`publicUrl`, for OAuth) at
     * the instance or at an extension that runs in it makes the finding more severe.
     */
    private static securityWebServers(objects: Map<string, ioBroker.Object>): Finding[] {
        const instances = [...objects.values()].filter(obj => obj.type === 'instance' && obj.common?.enabled);
        const administrators: string[] =
            (objects.get('system.group.administrator')?.common as ioBroker.GroupCommon | undefined)?.members || [];
        const findings: Finding[] = [];
        for (const obj of instances) {
            const native = (obj.native || {}) as Record<string, any>;
            if (
                typeof native.bind !== 'string' ||
                native.port === undefined ||
                native.port === '' ||
                !('auth' in native || 'secure' in native) ||
                native.webInstance ||
                McpServer.isLoopback(native.bind)
            ) {
                continue;
            }
            const id = obj._id.replace(/^system\.adapter\./, '');
            const where = `${McpServer.isAnyAddress(native.bind) ? 'on all interfaces' : `on ${native.bind}`} (port ${native.port})`;
            const publicUrl: string | undefined =
                native.publicUrl ||
                instances
                    .map(other => other.native as Record<string, any> | undefined)
                    .find(other => other?.publicUrl && (other.webInstance === id || other.webInstance === '*'))
                    ?.publicUrl;
            const publicly = publicUrl ? `, and its public address is ${publicUrl}` : '';
            if (!native.auth) {
                const user =
                    typeof native.defaultUser === 'string' && native.defaultUser
                        ? McpServer.toUserId(native.defaultUser)
                        : undefined;
                const asAdministrator = user === 'system.user.admin' || (!!user && administrators.includes(user));
                const runsAs = user
                    ? `: every request runs as ${user.replace(/^system\.user\./, '')}${asAdministrator ? ', an administrator' : ''}`
                    : '';
                findings.push({
                    severity: publicUrl ? 'error' : 'warning',
                    scope: 'security',
                    id,
                    message: `${id} listens ${where} without authentication${runsAs}${publicly}`,
                });
            } else if (!native.secure) {
                findings.push({
                    severity: publicUrl ? 'warning' : 'info',
                    scope: 'security',
                    id,
                    message: `${id} listens ${where} with authentication but without HTTPS: passwords and tokens are sent unencrypted${publicly}`,
                });
            }
        }
        return findings;
    }

    /**
     * Certificates of the enabled instances with HTTPS that expired or expire soon: the one named in `certPublic`,
     * or with `leCollection` the collections of Let's Encrypt (acme adapter), both in `system.certificates`.
     * A certificate given as a path to a file is not checked.
     */
    private static securityCertificates(objects: Map<string, ioBroker.Object>): Finding[] {
        const stored = (objects.get('system.certificates')?.native || {}) as {
            certificates?: Record<string, unknown>;
            collections?: Record<string, { cert?: unknown; tsExpires?: unknown } | undefined>;
        };
        const named = new Map<string, string[]>();
        const collections = new Map<string, string[]>();
        const add = (map: Map<string, string[]>, name: string, id: string): void => {
            map.set(name, [...(map.get(name) || []), id]);
        };
        for (const obj of objects.values()) {
            const native = (obj.native || {}) as Record<string, any>;
            if (obj.type !== 'instance' || !obj.common?.enabled || !native.secure || native.webInstance) {
                continue;
            }
            const id = obj._id.replace(/^system\.adapter\./, '');
            const used = native.leCollection
                ? (typeof native.leCollection === 'string'
                      ? [native.leCollection]
                      : Object.keys(stored.collections || {})
                  ).filter(name => stored.collections?.[name])
                : [];
            for (const name of used) {
                add(collections, name, id);
            }
            // without a collection the instance uses its own certificate
            if (!used.length && typeof native.certPublic === 'string' && native.certPublic) {
                add(named, native.certPublic, id);
            }
        }
        const findings: Finding[] = [];
        const check = (what: string, users: string[], pem: unknown, expires?: unknown): void => {
            let validTo = NaN;
            if (typeof pem === 'string' && pem.includes('-----BEGIN CERTIFICATE-----')) {
                try {
                    validTo = Date.parse(new X509Certificate(pem).validTo);
                } catch {
                    // not readable: the time stored with a collection is taken, if any
                }
            }
            if (isNaN(validTo) && typeof expires === 'number') {
                validTo = expires;
            }
            if (isNaN(validTo)) {
                return;
            }
            const date = new Date(validTo).toISOString().slice(0, 10);
            const days = Math.floor((validTo - Date.now()) / 86_400_000);
            if (validTo <= Date.now()) {
                findings.push({
                    severity: 'error',
                    scope: 'security',
                    id: 'system.certificates',
                    message: `${what} of ${users.join(', ')} expired on ${date}`,
                });
            } else if (days < CERTIFICATE_WARNING_DAYS) {
                findings.push({
                    severity: 'warning',
                    scope: 'security',
                    id: 'system.certificates',
                    message: `${what} of ${users.join(', ')} expires on ${date}, in ${days} day(s)`,
                });
            }
        };
        for (const [name, users] of named) {
            check(`The certificate "${name}"`, users, stored.certificates?.[name]);
        }
        for (const [name, users] of collections) {
            const collection = stored.collections?.[name];
            check(`The Let's Encrypt certificate "${name}"`, users, collection?.cert, collection?.tsExpires);
        }
        return findings;
    }

    /**
     * The databases of objects and states in the settings of each running host (`iobroker.json`, read with the host
     * command `readBaseSettings`). The database server of js-controller (jsonl, file) knows no password, so one that
     * listens on the network lets everybody there read and change everything; a Redis that is not on the host
     * itself should have a password. Only whether a password is set is looked at.
     */
    private async securityDatabases(objects: Map<string, ioBroker.Object>): Promise<Finding[]> {
        const hosts = [...objects.values()].filter(obj => obj.type === 'host');
        const alive = await this.readStates(hosts.map(obj => `${obj._id}.alive`));
        const findings: Finding[] = [];
        for (const obj of hosts) {
            // a host that does not run is reported by the check "hosts"
            if (!alive[`${obj._id}.alive`]?.val) {
                continue;
            }
            const host = obj._id.replace(/^system\.host\./, '');
            let config: Record<string, any> | undefined;
            try {
                config = (await this.hostRequest(host, 'readBaseSettings', null))?.config;
            } catch (e) {
                findings.push({
                    severity: 'info',
                    scope: 'security',
                    id: obj._id,
                    message: `The database settings of ${host} cannot be read: ${e instanceof Error ? e.message : String(e)}`,
                });
                continue;
            }
            // The addresses of the host tell its own database server from the one of another host it connects to
            const own = new Set<string>();
            const interfaces = ((obj.native as Record<string, any>)?.hardware?.networkInterfaces || {}) as Record<
                string,
                { address?: string }[] | undefined
            >;
            for (const list of Object.values(interfaces)) {
                for (const one of list || []) {
                    if (one?.address) {
                        own.add(one.address);
                    }
                }
            }
            const multihost = !!config?.multihostService?.enabled;
            for (const kind of ['objects', 'states'] as const) {
                const db = config?.[kind] as
                    | {
                          type?: string;
                          host?: string | string[];
                          port?: number | number[];
                          options?: { auth_pass?: unknown };
                      }
                    | undefined;
                if (!db) {
                    continue;
                }
                const addresses = (Array.isArray(db.host) ? db.host : [db.host ?? '']).map(String);
                const port = Array.isArray(db.port) ? db.port.join(', ') : db.port;
                if (db.type === 'jsonl' || db.type === 'file') {
                    const address = addresses[0];
                    const all = McpServer.isAnyAddress(address);
                    if (McpServer.isLoopback(address) || (!all && !own.has(address))) {
                        continue;
                    }
                    findings.push({
                        severity: multihost ? 'warning' : 'error',
                        scope: 'security',
                        id: obj._id,
                        message:
                            `The ${kind} database of ${host} (${db.type}) listens ${all ? 'on all interfaces' : `on ${address}`} ` +
                            `(port ${port}) without password: everyone in the network can read and change all ${kind}${
                                multihost
                                    ? '. Multihost needs it; only the other hosts should reach the port (firewall)'
                                    : ''
                            }`,
                    });
                } else if (
                    db.type === 'redis' &&
                    !db.options?.auth_pass &&
                    addresses.some(address => !McpServer.isLoopback(address))
                ) {
                    findings.push({
                        severity: 'warning',
                        scope: 'security',
                        id: obj._id,
                        message: `${host} uses the Redis ${kind} database at ${addresses.join(', ')} (port ${port}) without password`,
                    });
                }
            }
        }
        return findings;
    }

    /** The members of the group administrator, and whether the user admin still has the default password. */
    private async securityUsers(objects: Map<string, ioBroker.Object>): Promise<Finding[]> {
        const findings: Finding[] = [];
        const members: string[] =
            (objects.get('system.group.administrator')?.common as ioBroker.GroupCommon | undefined)?.members || [];
        const enabled = members.filter(id => {
            const user = objects.get(id);
            return user?.type === 'user' && user.common?.enabled !== false;
        });
        if (enabled.length) {
            findings.push({
                severity: 'info',
                scope: 'security',
                id: 'system.group.administrator',
                message: `${enabled.length} user(s) are administrators: ${McpServer.nameList(enabled.map(id => id.replace(/^system\.user\./, '')))}`,
            });
        }
        const admin = objects.get('system.user.admin');
        if (admin?.type === 'user' && admin.common?.enabled !== false) {
            // js-controller compares the password; the hash is not read here
            const answer: unknown = await this.adapter.checkPasswordAsync('admin', DEFAULT_ADMIN_PASSWORD);
            if (Array.isArray(answer) ? answer[0] === true : answer === true) {
                findings.push({
                    severity: 'error',
                    scope: 'security',
                    id: 'system.user.admin',
                    message: 'The user admin still has the default password of the installation',
                });
            }
        }
        return findings;
    }

    /**
     * The OAuth clients registered at the web servers (`<instance>.oauth.clients.<id>`), and the open MCP sessions
     * the MCP servers report in `<prefix>.clients`.
     */
    private async securitySessions(objects: Map<string, ioBroker.Object>): Promise<Finding[]> {
        const findings: Finding[] = [];
        const clients = new Map<string, string[]>();
        for (const obj of objects.values()) {
            const instance = obj._id.match(/^([^.]+\.\d+)\.oauth\.clients\.[^.]+$/)?.[1];
            const client = (obj.native as Record<string, any> | undefined)?.client;
            if (!instance || !client?.client_id) {
                continue;
            }
            const hosts = [
                ...new Set(
                    (Array.isArray(client.redirect_uris) ? client.redirect_uris : []).map((uri: unknown) => {
                        try {
                            return new URL(String(uri)).host;
                        } catch {
                            return '';
                        }
                    }),
                ),
            ].filter(Boolean);
            const name = String(client.client_name || client.client_id);
            clients.set(instance, [
                ...(clients.get(instance) || []),
                hosts.length ? `${name} (${hosts.join(', ')})` : name,
            ]);
        }
        for (const [instance, names] of clients) {
            findings.push({
                severity: 'info',
                scope: 'security',
                id: instance,
                message: `${names.length} OAuth client(s) are registered at ${instance}: ${McpServer.nameList(names)}`,
            });
        }
        const ids = [...objects.keys()].filter(
            id =>
                id.endsWith('.clients') &&
                objects.get(id)?.type === 'state' &&
                objects.has(`${id.slice(0, -'.clients'.length)}.sessions`),
        );
        const states = await this.readStates(ids);
        for (const id of ids) {
            let sessions: unknown;
            try {
                sessions = JSON.parse(String(states[id]?.val ?? '[]'));
            } catch {
                continue;
            }
            if (!Array.isArray(sessions) || !sessions.length) {
                continue;
            }
            const prefix = id.slice(0, -'.clients'.length);
            const names = (sessions as Partial<McpClientInfo>[]).map(
                session =>
                    `${session.user} with ${session.client}${
                        session.since ? ` since ${new Date(session.since).toISOString().slice(0, 16)}Z` : ''
                    }`,
            );
            findings.push({
                severity: 'info',
                scope: 'security',
                id: prefix,
                message: `${sessions.length} MCP session(s) are open at ${prefix}: ${McpServer.nameList(names)}`,
            });
        }
        return findings;
    }

    /** States without object (left over from deleted objects or instances). */
    private async diagnoseOrphans(): Promise<Finding[]> {
        const { orphans } = await this.findOrphanStates('*');
        if (!orphans.length) {
            return [];
        }
        return [
            {
                severity: 'info',
                scope: 'orphans',
                message: `${orphans.length} state(s) have no object`,
                details:
                    orphans
                        .slice(0, 10)
                        .map(orphan => orphan.id)
                        .join(', ') + (orphans.length > 10 ? ', ...' : ''),
            },
        ];
    }

    /**
     * Where an ID is used: in the sources of scripts, aliases, scenes, rooms and functions, the views of vis and
     * vis-2 projects and the settings of other objects. The objects are read once; a vis project that cannot be read
     * is reported in `failed`.
     *
     * @param id the ID, wildcards "*" allowed
     * @param children whether the IDs below it count as well
     * @param scopes where to look (empty: everywhere)
     */
    private async findUsages(
        id: string,
        children: boolean,
        scopes: readonly UsageScope[],
    ): Promise<{
        checked: UsageScope[];
        usages: Usage[];
        failed?: { scope: UsageScope; id: string; error: string }[];
    }> {
        const wanted = new Set<UsageScope>(scopes.length ? scopes : USAGE_SCOPES);
        const search = idSearch(id, children);
        const usages: Usage[] = [];
        const failed: { scope: UsageScope; id: string; error: string }[] = [];
        const visInstances: string[] = [];
        const list = await this.adapter.getObjectListAsync(
            { startkey: '', endkey: '香' },
            { sorted: true, user: this.user },
        );
        for (const row of list.rows) {
            const obj = row.value;
            if (!obj?._id) {
                continue;
            }
            if (obj.type === 'script') {
                if (wanted.has('scripts')) {
                    const common = obj.common as Partial<ioBroker.ScriptCommon>;
                    const source = typeof common.source === 'string' ? common.source : '';
                    usages.push(...scriptUsages(obj._id, source, common.engineType || 'Javascript/js', search));
                }
                continue;
            }
            usages.push(...objectUsages(obj, search, wanted));
            if (obj.type === 'instance' && /^system\.adapter\.vis(-2)?\.\d+$/.test(obj._id)) {
                visInstances.push(obj._id.substring('system.adapter.'.length));
            }
        }
        if (wanted.has('vis')) {
            for (const instance of visInstances) {
                let files: string[];
                try {
                    files = await this.visProjectFiles(instance);
                } catch (e) {
                    failed.push({ scope: 'vis', id: instance, error: e instanceof Error ? e.message : String(e) });
                    continue;
                }
                for (const file of files) {
                    try {
                        usages.push(...visUsages(file, await this.readTextFile(file), search));
                    } catch (e) {
                        failed.push({ scope: 'vis', id: file, error: e instanceof Error ? e.message : String(e) });
                    }
                }
            }
        }
        return {
            checked: USAGE_SCOPES.filter(scope => wanted.has(scope)),
            usages,
            ...(failed.length ? { failed } : {}),
        };
    }

    /** The files of the projects of a vis or vis-2 instance, e.g. "vis-2.0/main/vis-views.json". */
    private async visProjectFiles(instance: string): Promise<string[]> {
        const entries = await this.adapter.readDirAsync(instance, '', { user: this.user });
        const files: string[] = [];
        for (const entry of entries || []) {
            if (entry.isDir && (await this.adapter.fileExistsAsync(instance, `${entry.file}/vis-views.json`))) {
                files.push(`${instance}/${entry.file}/vis-views.json`);
            }
        }
        return files;
    }

    /** The content of a file of an adapter file storage as text. */
    private async readTextFile(path: string): Promise<string> {
        const { adapterName, fileName } = McpServer.parseFilePath(path);
        const data = await this.adapter.readFileAsync(adapterName, fileName, { user: this.user });
        const file = (data as { file?: string | Buffer })?.file;
        if (file === undefined || file === null) {
            throw new Error(`File "${path}" not found`);
        }
        return Buffer.isBuffer(file) ? file.toString('utf8') : String(file);
    }

    /** How many usages each scope has. */
    private static usageSummary(usages: Usage[]): Partial<Record<UsageScope, number>> {
        const summary: Partial<Record<UsageScope, number>> = {};
        for (const usage of usages) {
            summary[usage.scope] = (summary[usage.scope] || 0) + 1;
        }
        return summary;
    }

    /** "script.js.lights (line 3), alias.0.lamp and 2 more" for a confirmation. */
    private static usagePlaces(usages: Usage[], max: number): string {
        const places = [
            ...new Set(usages.map(usage => (usage.scope === 'scripts' ? `${usage.id} (${usage.place})` : usage.id))),
        ];
        const more = places.length - max;
        return `${places.slice(0, max).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
    }

    /**
     * Where an object that is about to be deleted is still used (with `recursive`, also its children). Empty if
     * that cannot be found out: the deletion does not depend on it.
     */
    private async usagesBeforeDelete(id: string, recursive: boolean): Promise<Usage[]> {
        try {
            return (await this.findUsages(id, recursive, [])).usages;
        } catch (e) {
            this.adapter.log.debug(`Cannot find the usages of "${id}": ${e instanceof Error ? e.message : String(e)}`);
            return [];
        }
    }

    /**
     * What `replace_id` changes: the usages of the ID grouped by object or file, and the usages it does not change
     * (in the settings of other objects, or in scripts without "Allow changing scripts").
     *
     * @param id the ID to replace
     * @param newId the new ID
     * @param children whether the IDs below it are replaced too
     * @param scopes where to replace (empty: everywhere it can)
     */
    private async planReplacement(
        id: string,
        newId: string,
        children: boolean,
        scopes: readonly UsageScope[],
    ): Promise<ReplacementPlan> {
        assertValidId(id, 'id');
        assertValidId(newId, 'newId');
        if (id === newId) {
            throw new Error('id and newId are the same');
        }
        const { usages, failed } = await this.findUsages(
            id,
            children,
            scopes.length ? scopes : [...REPLACE_SCOPES, 'objects'],
        );
        const changes = new Map<string, ReplacementPlan['changes'][number]>();
        const notReplaced: ReplacementPlan['notReplaced'] = [];
        for (const usage of usages) {
            if (usage.scope === 'objects') {
                notReplaced.push({ ...usage, reason: 'a setting of the object: it is not changed by replace_id' });
            } else if (usage.scope === 'scripts' && !this.config.allowScriptChange) {
                notReplaced.push({ ...usage, reason: 'changing scripts needs "Allow changing scripts"' });
            } else {
                const key = `${usage.scope}\u0000${usage.id}`;
                const change = changes.get(key) || { scope: usage.scope, id: usage.id, places: [] };
                change.places.push(usage);
                changes.set(key, change);
            }
        }
        let newIdExists = false;
        try {
            newIdExists = !!(await this.adapter.getForeignObjectAsync(newId, { user: this.user }));
        } catch {
            // may not be read: as if it did not exist
        }
        return {
            id,
            newId,
            children,
            newIdExists,
            search: idSearch(id, children),
            changes: [...changes.values()],
            notReplaced,
            ...(failed ? { failed } : {}),
        };
    }

    /** The result of `replace_id` with dryRun, or when there is nothing to replace. */
    private static planResult(plan: ReplacementPlan): Record<string, unknown> {
        return {
            id: plan.id,
            newId: plan.newId,
            children: plan.children,
            newIdExists: plan.newIdExists,
            changes: plan.changes.map(change => ({
                scope: change.scope,
                id: change.id,
                places: change.places.map(({ place, found, text }) => ({ place, found, ...(text ? { text } : {}) })),
            })),
            ...(plan.notReplaced.length ? { notReplaced: plan.notReplaced } : {}),
            ...(plan.failed ? { failed: plan.failed } : {}),
        };
    }

    /**
     * Replace the ID as planned. Each object and file is read again just before it is changed, so a change made since
     * the plan is kept; one that fails is reported in `failed` and the others are still changed.
     *
     * @param plan what to change
     * @param newId the new ID
     */
    private async applyReplacement(plan: ReplacementPlan, newId: string): Promise<Record<string, unknown>> {
        const replaced: { scope: UsageScope; id: string; count: number }[] = [];
        const failed: { scope: UsageScope; id: string; error: string }[] = [...(plan.failed || [])];
        for (const change of plan.changes) {
            try {
                const count = await this.replaceIn(change.scope, change.id, plan.search, newId);
                if (count) {
                    replaced.push({ scope: change.scope, id: change.id, count });
                }
            } catch (e) {
                failed.push({ scope: change.scope, id: change.id, error: e instanceof Error ? e.message : String(e) });
            }
        }
        return {
            id: plan.id,
            newId,
            children: plan.children,
            newIdExists: plan.newIdExists,
            replaced,
            ...(plan.notReplaced.length ? { notReplaced: plan.notReplaced } : {}),
            ...(failed.length ? { failed } : {}),
            ...(plan.newIdExists ? {} : { hint: `There is no object "${newId}" (yet)` }),
        };
    }

    /**
     * Replace the ID in one script, alias, scene, room or function, or vis project.
     *
     * @returns how many IDs were replaced
     */
    private async replaceIn(scope: UsageScope, id: string, search: IdSearch, newId: string): Promise<number> {
        if (scope === 'vis') {
            const { adapterName, fileName } = McpServer.parseFilePath(id);
            const replaced = replaceInVis(await this.readTextFile(id), search, newId);
            if (replaced.count) {
                await this.adapter.writeFileAsync(adapterName, fileName, replaced.text, { user: this.user });
            }
            return replaced.count;
        }
        const obj = await this.adapter.getForeignObjectAsync(id, { user: this.user });
        if (!obj) {
            throw new Error(`Object "${id}" does not exist (anymore)`);
        }
        let count: number;
        if (scope === 'scripts') {
            const common = obj.common as Partial<ioBroker.ScriptCommon>;
            const replaced = replaceInScript(
                typeof common.source === 'string' ? common.source : '',
                common.engineType || 'Javascript/js',
                search,
                newId,
            );
            common.source = replaced.source;
            count = replaced.count;
        } else {
            count = replaceInObject(obj, scope, search, newId);
        }
        if (count) {
            await this.writeObject(id, obj);
        }
        return count;
    }

    /** Read the current notifications of one or all hosts, one entry per category and instance. */
    private async listNotifications(params: {
        host?: string;
        language?: ioBroker.Languages;
    }): Promise<Record<string, unknown>[]> {
        const lang = params.language || this.language;
        const hosts = params.host
            ? [await this.resolveHost(params.host)]
            : (await this.listHosts()).filter(host => host.alive).map(host => host.id as string);

        const result: Record<string, unknown>[] = [];
        for (const host of hosts) {
            const answer = await this.hostRequest(host, 'getNotifications', {});
            const scopes = (answer?.result || {}) as Record<string, any>;
            for (const [scope, scopeObj] of Object.entries(scopes)) {
                const categories = (scopeObj?.categories || {}) as Record<string, any>;
                for (const [category, categoryObj] of Object.entries(categories)) {
                    const instances = (categoryObj?.instances || {}) as Record<string, any>;
                    for (const [instance, instanceObj] of Object.entries(instances)) {
                        const messages = (instanceObj?.messages || []) as { message: string; ts: number }[];
                        if (!messages.length) {
                            continue;
                        }
                        result.push({
                            host,
                            scope,
                            category,
                            instance: instance.replace(/^system\.adapter\./, ''),
                            severity: categoryObj.severity,
                            name: getText(categoryObj.name, lang),
                            description: getText(categoryObj.description, lang),
                            messages: messages.map(one => ({ message: one.message, ts: one.ts })),
                        });
                    }
                }
            }
        }
        return result;
    }

    /** Acknowledge (delete) notifications on a host, optionally only of one scope/category/instance. */
    private async clearNotifications(params: {
        host?: string;
        scope?: string;
        category?: string;
        instance?: string;
    }): Promise<Record<string, unknown>> {
        const host = await this.resolveHost(params.host);
        const instance = params.instance ? `system.adapter.${params.instance.replace(/^system\.adapter\./, '')}` : null;
        await this.hostRequest(host, 'clearNotifications', {
            scope: params.scope || null,
            category: params.category || null,
            instance,
        });
        return { host, cleared: true };
    }

    /**
     * Normalize a script id: `script.js.common.lights`, `common.lights` or `lights` (folder `common`).
     * A full id like `script.js.lights` addresses the root folder.
     * Every segment is reduced to the characters the javascript editor uses for ids.
     */
    private static scriptId(id: string): string {
        const trimmed = id.trim();
        const isFullId = trimmed.startsWith('script.js.');
        let path = trimmed.replace(/^script\.js\./, '');
        if (!isFullId && !path.includes('.')) {
            path = `common.${path}`;
        }
        const segments = path.split('.').map(segment => segment.trim().replace(/[^\p{L}\p{N}_-]/gu, '_'));
        if (segments.some(segment => !segment)) {
            throw new Error(`Invalid script id "${id}"`);
        }
        return `script.js.${segments.join('.')}`;
    }

    /** Summary of a script object, optionally with its source. */
    private scriptInfo(id: string, obj: ioBroker.Object, withSource?: boolean): Record<string, unknown> {
        const common = (obj.common || {}) as Partial<ioBroker.ScriptCommon>;
        return {
            id,
            name: this.getName(common.name),
            engineType: common.engineType || 'Javascript/js',
            enabled: !!common.enabled,
            engine: (common.engine || '').replace(/^system\.adapter\./, ''),
            ...(withSource ? { ts: obj.ts, source: common.source || '' } : {}),
        };
    }

    /** Read a script object, failing if it is missing or not a script. */
    private async getScriptObject(id: string): Promise<{ id: string; obj: ioBroker.Object }> {
        const scriptId = McpServer.scriptId(id);
        const obj = await this.adapter.getForeignObjectAsync(scriptId, { user: this.user });
        if (obj?.type !== 'script') {
            throw new Error(`Script "${scriptId}" not found`);
        }
        return { id: scriptId, obj };
    }

    /** List the scripts of the javascript adapter (without their source). */
    private async listScripts(folder?: string): Promise<Record<string, unknown>[]> {
        const prefix = folder ? `script.js.${folder.replace(/^script\.js\./, '').replace(/\.$/, '')}.` : 'script.js.';
        const objs = await this.adapter.getForeignObjectsAsync(`${prefix}*`, 'script', { user: this.user });
        return Object.entries(objs || {}).map(([id, obj]) => this.scriptInfo(id, obj));
    }

    /**
     * Create a script or change the source of an existing one. Blockly and Rules scripts keep their
     * blocks in the source, so they are not changed. New scripts start disabled unless `enabled` is given.
     */
    private async setScript(params: {
        id: string;
        source: string;
        engineType?: 'Javascript/js' | 'TypeScript/ts';
        name?: string;
        enabled?: boolean;
        instance?: string;
        expectedTs?: number;
    }): Promise<Record<string, unknown>> {
        const scriptId = McpServer.scriptId(params.id);
        const existing = await this.adapter.getForeignObjectAsync(scriptId, { user: this.user });
        McpServer.assertUnchanged(scriptId, existing, params.expectedTs);
        if (existing && existing.type !== 'script') {
            throw new Error(`"${scriptId}" exists and is not a script`);
        }
        if (existing) {
            const engineType = (existing.common as Partial<ioBroker.ScriptCommon>).engineType || 'Javascript/js';
            if (!/^(javascript|typescript)/i.test(engineType)) {
                throw new Error(`"${scriptId}" is a ${engineType} script; only JavaScript/TypeScript can be changed`);
            }
            const common: Partial<ioBroker.ScriptCommon> = { source: params.source };
            if (params.name !== undefined) {
                common.name = params.name;
            }
            if (params.enabled !== undefined) {
                common.enabled = params.enabled;
            }
            const old = existing.common as Partial<ioBroker.ScriptCommon>;
            const ts = await this.extendObject(scriptId, { common });
            return {
                id: scriptId,
                created: false,
                ts,
                previous: { source: old.source || '', name: old.name, enabled: !!old.enabled },
            };
        }

        const engine = (await this.getInstance(params.instance || 'javascript.0')).id;
        // The parent folders are channels, like the javascript editor creates them
        const segments = scriptId.split('.');
        for (let i = 3; i < segments.length; i++) {
            const folderId = segments.slice(0, i).join('.');
            if (!(await this.adapter.getForeignObjectAsync(folderId, { user: this.user }))) {
                await this.writeObject(folderId, { type: 'channel', common: { name: segments[i - 1] }, native: {} });
            }
        }
        const ts = await this.writeObject(scriptId, {
            type: 'script',
            common: {
                name: params.name || segments[segments.length - 1],
                expert: true,
                engineType: params.engineType || 'Javascript/js',
                enabled: !!params.enabled,
                engine: `system.adapter.${engine}`,
                source: params.source,
                debug: false,
                verbose: false,
            },
            native: {},
        } as unknown as ioBroker.ScriptObject);
        return { id: scriptId, created: true, ts };
    }

    /** Enable (start) or disable (stop) a script. */
    private async enableScript(id: string, enabled: boolean): Promise<Record<string, unknown>> {
        const script = await this.getScriptObject(id);
        await this.extendObject(script.id, { common: { enabled } });
        return { id: script.id, enabled };
    }

    /** Delete a script. */
    private async deleteScript(id: string): Promise<Record<string, unknown>> {
        const script = await this.getScriptObject(id);
        await this.adapter.delForeignObjectAsync(script.id, { user: this.user });
        return { id: script.id, deleted: true };
    }

    /**
     * Run code once in the javascript adapter (its `execute` message) and return what it logged. Nothing
     * is stored; timers and subscriptions are cleaned up after `timeout`.
     */
    /**
     * Check a script without saving or running it: with the message `checkScript` of the javascript adapter if it
     * has it (its answer to `help` names it), else a JavaScript for its syntax here and a TypeScript not at all.
     *
     * @param params the script
     * @param params.source the source
     * @param params.engineType the language (default JavaScript)
     * @param params.instance the javascript instance (default javascript.0)
     */
    private async checkScript(params: {
        source: string;
        engineType?: 'Javascript/js' | 'TypeScript/ts';
        instance?: string;
    }): Promise<Record<string, unknown>> {
        const engineType = params.engineType || 'Javascript/js';
        const instance = await this.getInstance(params.instance || 'javascript.0');
        let unavailable = `"${instance.id}" cannot check scripts: the javascript adapter needs the message checkScript`;
        if (await this.answersCommand(instance, 'checkScript')) {
            await this.assertOtherPermission('sendto', `send messages to "${instance.id}"`);
            const result = await this.adapter.sendToAsync(
                instance.id,
                'checkScript',
                { source: params.source, engineType },
                { timeout: 60_000, user: this.user },
            );
            if (result && typeof result === 'object' && Array.isArray((result as { problems?: unknown }).problems)) {
                return { checked: true, checkedBy: instance.id, ...(result as Record<string, unknown>) };
            }
            unavailable = `"${instance.id}" did not answer the check`;
        }
        if (engineType === 'TypeScript/ts') {
            return { checked: false, engineType, reason: unavailable, problems: [] };
        }
        const problems = checkJavaScriptSyntax(params.source);
        return {
            checked: true,
            checkedBy: 'mcp',
            engineType,
            ok: !problems.length,
            wouldRun: !problems.length,
            problems,
        };
    }

    /**
     * Whether an instance answers a message: it announces `help` (common.supportedMessages) and its answer to `help`
     * lists the command. False if the user may not send messages.
     *
     * @param instance the instance
     * @param instance.id its ID, e.g. "javascript.0"
     * @param instance.obj its object
     * @param command the command
     */
    private async answersCommand(
        instance: { id: string; obj: ioBroker.InstanceObject },
        command: string,
    ): Promise<boolean> {
        const supported = (instance.obj.common as { supportedMessages?: Record<string, unknown> }).supportedMessages;
        if (!supported?.help) {
            return false;
        }
        try {
            await this.assertOtherPermission('sendto', 'send messages');
            const answer = (await this.adapter.sendToAsync(
                instance.id,
                'help',
                {},
                { timeout: 5_000, user: this.user },
            )) as { commands?: { command?: string }[] } | undefined;
            return !!answer?.commands?.some(one => one?.command === command);
        } catch {
            return false;
        }
    }

    /**
     * The check of a script before `set_script` saves it: throws if it finds errors, unless `force` is set. Blockly
     * and Rules scripts are refused by `setScript` anyway, so they are not checked.
     *
     * @param params the arguments of set_script
     * @param params.id the script ID
     * @param params.source the new source
     * @param params.engineType the language of a new script
     * @param params.instance the javascript instance of a new script
     * @param params.force save also with errors
     * @returns what the check found, if it found a problem or could not check; else nothing
     */
    private async checkScriptBeforeSaving(params: {
        id: string;
        source: string;
        engineType?: 'Javascript/js' | 'TypeScript/ts';
        instance?: string;
        force?: boolean;
    }): Promise<Record<string, unknown> | undefined> {
        const existing = await this.adapter.getForeignObjectAsync(McpServer.scriptId(params.id), { user: this.user });
        const common = existing?.type === 'script' ? (existing.common as Partial<ioBroker.ScriptCommon>) : undefined;
        const engineType = (common?.engineType || params.engineType || 'Javascript/js') as string;
        if (!/^(javascript|typescript)/i.test(engineType)) {
            return undefined;
        }
        const check = await this.checkScript({
            source: params.source,
            engineType: /^typescript/i.test(engineType) ? 'TypeScript/ts' : 'Javascript/js',
            instance: params.instance || common?.engine?.replace(/^system\.adapter\./, '') || undefined,
        });
        const problems = (check.problems || []) as ScriptProblem[];
        const errors = problems.filter(problem => problem.severity === 'error');
        if (errors.length && !params.force) {
            const list = errors
                .slice(0, 10)
                .map(error => `line ${error.line}, column ${error.column}: ${error.message}`)
                .join('; ');
            throw new Error(
                `The script was not saved: the check found ${errors.length} error(s): ${list}. ` +
                    'Fix them, or save it anyway with force=true',
            );
        }
        return problems.length || check.checked === false ? check : undefined;
    }

    private async runScript(params: {
        source: string;
        engineType?: 'Javascript/js' | 'TypeScript/ts';
        timeout?: number;
        instance?: string;
    }): Promise<Record<string, unknown>> {
        const instance = await this.getInstance(params.instance || 'javascript.0');
        await this.assertOtherPermission('sendto', `run code in "${instance.id}"`);
        const timeout = params.timeout ?? 5000;
        const result = await this.adapter.sendToAsync(
            instance.id,
            'execute',
            { source: params.source, engineType: params.engineType, timeout, verbose: false, logLevel: 'info' },
            { timeout: timeout + 15_000, user: this.user },
        );
        if (!result || typeof result !== 'object') {
            throw new Error(`"${instance.id}" did not answer - javascript adapter 10.1.0 or newer is required`);
        }
        return result as Record<string, unknown>;
    }

    /** A time of the history as ISO 8601 in the time zone of the host, e.g. "2026-12-16T03:00:12+01:00". */
    private static historyTime(ts: number): string {
        const date = new Date(ts);
        const pad = (value: number): string => String(Math.trunc(Math.abs(value))).padStart(2, '0');
        const offset = -date.getTimezoneOffset();
        return (
            `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T` +
            `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
            `${offset < 0 ? '-' : '+'}${pad(offset / 60)}:${pad(offset % 60)}`
        );
    }

    /** A time given as ISO 8601 (without a time zone in the one of the host, a day alone at midnight), in ms. */
    private static parseTime(text: string, name: string): number {
        const trimmed = text.trim();
        // JavaScript reads a day alone as UTC, a day with a time as local time
        const ts = new Date(/^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00` : trimmed).getTime();
        if (isNaN(ts)) {
            throw new Error(`Invalid ${name} "${text}": expected ISO 8601, e.g. "2026-12-01T00:00"`);
        }
        return ts;
    }

    /** a + b without the noise of floating point numbers: rounded to the decimals of the two. */
    private static addNumbers(a: number, b: number): number {
        const decimals = (value: number): number => (String(value).split('.')[1] || '').length;
        const digits = Math.min(10, Math.max(decimals(a), decimals(b)));
        return Math.round((a + b) * 10 ** digits) / 10 ** digits;
    }

    /**
     * The history instance whose values of a state are repaired: the given one, or the one that logs the state.
     *
     * @param obj the object of the state
     * @param instance the instance given in the request
     */
    private async repairInstance(obj: ioBroker.Object, instance?: string): Promise<string> {
        if (instance) {
            const found = await this.getInstance(instance);
            if (!REPAIR_HISTORY.test(found.id)) {
                throw new Error(`"${found.id}" is not an instance of history, sql or influxdb`);
            }
            return found.id;
        }
        const logging = Object.entries((obj.common as { custom?: Record<string, unknown> })?.custom || {})
            .filter(([id, settings]) => REPAIR_HISTORY.test(id) && (settings as { enabled?: boolean })?.enabled)
            .map(([id]) => id);
        if (!logging.length) {
            throw new Error(`No history instance logs "${obj._id}": name the one with its values in \`instance\``);
        }
        if (logging.length > 1) {
            throw new Error(`"${obj._id}" is logged by ${logging.join(', ')}: name one in \`instance\``);
        }
        return logging[0];
    }

    /** Throw if the history instance does not support a command of `features`, e.g. "update". */
    private async assertHistoryFeature(instance: string, feature: string): Promise<void> {
        let answer: { supportedFeatures?: unknown } | null = null;
        try {
            answer = (await this.adapter.sendToAsync(
                instance,
                'features',
                {},
                { timeout: 10_000, user: this.user },
            )) as { supportedFeatures?: unknown } | null;
        } catch {
            // reported below
        }
        if (!Array.isArray(answer?.supportedFeatures) || !answer.supportedFeatures.includes(feature)) {
            throw new Error(
                `${instance} does not support "${feature}"${answer ? '' : ' (it does not answer the message features)'}`,
            );
        }
    }

    /**
     * The stored values of a state between start and end (without the values around them that are added for
     * charts), oldest first; `more` if there are more than {@link REPAIR_MAX_VALUES}.
     */
    private async readHistoryValues(
        id: string,
        instance: string,
        start: number,
        end: number,
    ): Promise<{ values: { ts: number; val: unknown }[]; more: boolean }> {
        const options: Record<string, unknown> = {
            instance,
            start,
            end,
            aggregate: 'none',
            count: REPAIR_MAX_VALUES + 1,
            removeBorderValues: true,
            // not a typed field, but the controller honors it for the ACL checks
            user: this.user,
        };
        const res = await this.adapter.getHistoryAsync(id, options);
        const values = ((res?.result || []) as { ts: number; val: unknown }[])
            .filter(entry => typeof entry?.ts === 'number' && entry.ts >= start && entry.ts <= end)
            .sort((a, b) => a.ts - b.ts)
            .map(entry => ({ ts: entry.ts, val: entry.val }));
        return { values: values.slice(0, REPAIR_MAX_VALUES), more: values.length > REPAIR_MAX_VALUES };
    }

    /** The newest stored number of a state before a time, if any. */
    private async lastHistoryNumberBefore(
        id: string,
        instance: string,
        before: number,
    ): Promise<{ ts: number; val: number } | undefined> {
        const options: Record<string, unknown> = {
            instance,
            end: before - 1,
            aggregate: 'none',
            count: 10,
            returnNewestEntries: true,
            removeBorderValues: true,
            user: this.user,
        };
        const res = await this.adapter.getHistoryAsync(id, options);
        return ((res?.result || []) as { ts: number; val: unknown }[])
            .filter(
                (entry): entry is { ts: number; val: number } => entry?.ts < before && typeof entry.val === 'number',
            )
            .sort((a, b) => b.ts - a.ts)[0];
    }

    /** What `repair_history` would change: the values in the range that are deleted or shifted. */
    private async planHistoryRepair(params: {
        id: string;
        action: 'delete' | 'shift';
        start: string;
        end?: string;
        above?: number;
        below?: number;
        offset?: number;
        instance?: string;
    }): Promise<HistoryRepairPlan> {
        const id = params.id.trim();
        const start = McpServer.parseTime(params.start, 'start');
        const end = params.end ? McpServer.parseTime(params.end, 'end') : Date.now();
        if (end < start) {
            throw new Error('`end` is before `start`');
        }
        const limited = params.above !== undefined || params.below !== undefined;
        if (params.action === 'shift' && limited) {
            throw new Error('`above` and `below` are for the action "delete"');
        }
        if (params.action === 'delete' && params.offset !== undefined) {
            throw new Error('`offset` is for the action "shift"');
        }
        const obj = await this.adapter.getForeignObjectAsync(id, { user: this.user });
        if (!obj) {
            throw new Error(`Object "${id}" not found`);
        }
        const instance = await this.repairInstance(obj, params.instance);
        await this.assertOtherPermission('sendto', `change the history in "${instance}"`);
        await this.assertHistoryFeature(
            instance,
            params.action === 'shift' ? 'update' : limited ? 'delete' : 'deleteRange',
        );
        const read = await this.readHistoryValues(id, instance, start, end);
        const plan: HistoryRepairPlan = {
            id,
            instance,
            action: params.action,
            start,
            end,
            count: 0,
            more: read.more,
            values: read.values,
        };
        const tooMany = (): Error =>
            new Error(
                `More than ${REPAIR_MAX_VALUES} values of "${id}" between ${McpServer.historyTime(start)} and ` +
                    `${McpServer.historyTime(end)}: choose a shorter range`,
            );
        if (params.action === 'delete') {
            if (limited) {
                if (read.more) {
                    throw tooMany();
                }
                const { above, below } = params;
                plan.values = read.values.filter(
                    entry =>
                        typeof entry.val === 'number' &&
                        ((above !== undefined && entry.val > above) || (below !== undefined && entry.val < below)),
                );
                plan.filter = [above !== undefined ? `above ${above}` : '', below !== undefined ? `below ${below}` : '']
                    .filter(Boolean)
                    .join(' or ');
            }
        } else {
            if (read.more) {
                throw tooMany();
            }
            // nothing to shift in a value without a number (null)
            plan.values = read.values.filter(entry => entry.val !== null && entry.val !== undefined);
            const other = plan.values.find(entry => typeof entry.val !== 'number');
            if (other) {
                throw new Error(`Only numbers can be shifted, "${id}" has the value ${JSON.stringify(other.val)}`);
            }
            if (params.offset !== undefined) {
                plan.offset = params.offset;
            } else if (plan.values.length) {
                const before = await this.lastHistoryNumberBefore(id, instance, start);
                if (!before) {
                    throw new Error(
                        `"${id}" has no value before ${McpServer.historyTime(start)} to continue: give \`offset\``,
                    );
                }
                plan.before = before;
                plan.offset = McpServer.addNumbers(before.val, -(plan.values[0].val as number));
            } else {
                plan.offset = 0;
            }
            if (!plan.offset) {
                plan.values = [];
            }
        }
        plan.count = plan.values.length;
        return plan;
    }

    /** The answer of `repair_history` without changing anything: the range and some of the values. */
    private static repairPreview(plan: HistoryRepairPlan): Record<string, unknown> {
        const shown =
            plan.values.length > 2 * REPAIR_PREVIEW_COUNT
                ? [...plan.values.slice(0, REPAIR_PREVIEW_COUNT), ...plan.values.slice(-REPAIR_PREVIEW_COUNT)]
                : plan.values;
        return {
            id: plan.id,
            instance: plan.instance,
            action: plan.action,
            start: McpServer.historyTime(plan.start),
            end: McpServer.historyTime(plan.end),
            ...(plan.filter ? { filter: plan.filter } : {}),
            ...(plan.action === 'shift' ? { offset: plan.offset } : {}),
            ...(plan.before
                ? {
                      before: {
                          ts: plan.before.ts,
                          time: McpServer.historyTime(plan.before.ts),
                          value: plan.before.val,
                      },
                  }
                : {}),
            count: plan.count,
            ...(plan.more ? { more: true } : {}),
            values: shown.map(entry => ({
                ts: entry.ts,
                time: McpServer.historyTime(entry.ts),
                value: entry.val,
                ...(plan.action === 'shift'
                    ? { newValue: McpServer.addNumbers(entry.val as number, plan.offset || 0) }
                    : {}),
            })),
            ...(shown.length < plan.values.length ? { valuesShown: shown.length } : {}),
        };
    }

    /** Delete or shift the values of the plan, in parts; an error tells how many were done before. */
    private async applyHistoryRepair(plan: HistoryRepairPlan): Promise<Record<string, unknown>> {
        const send = async (command: string, message: unknown): Promise<void> => {
            const answer = (await this.adapter.sendToAsync(plan.instance, command, message, {
                timeout: REPAIR_TIMEOUT,
                user: this.user,
            })) as { success?: boolean; error?: unknown } | null;
            if (!answer || answer.error || answer.success === false) {
                const error = answer?.error;
                throw new Error(
                    `${plan.instance} did not ${command}: ${
                        typeof error === 'string' ? error : error ? JSON.stringify(error) : 'no answer'
                    }`,
                );
            }
        };
        const done = { ...McpServer.repairPreview(plan), values: undefined, valuesShown: undefined };
        if (plan.action === 'delete' && !plan.filter) {
            await send('deleteRange', { id: plan.id, start: plan.start, end: plan.end });
            return { ...done, deleted: plan.count, ...(plan.more ? { deletedMore: true } : {}) };
        }
        let count = 0;
        try {
            for (let i = 0; i < plan.values.length; i += REPAIR_CHUNK) {
                const chunk = plan.values.slice(i, i + REPAIR_CHUNK);
                if (plan.action === 'delete') {
                    await send(
                        'delete',
                        chunk.map(entry => ({ id: plan.id, ts: entry.ts })),
                    );
                } else {
                    await send(
                        'update',
                        chunk.map(entry => ({
                            id: plan.id,
                            state: { ts: entry.ts, val: McpServer.addNumbers(entry.val as number, plan.offset || 0) },
                        })),
                    );
                }
                count += chunk.length;
            }
        } catch (e) {
            throw new Error(
                `${e instanceof Error ? e.message : String(e)} - ${count} of ${plan.count} value(s) were ` +
                    `${plan.action === 'delete' ? 'deleted' : 'changed'} before`,
            );
        }
        return { ...done, [plan.action === 'delete' ? 'deleted' : 'changed']: count };
    }

    /** Whether `send_to` may address this instance (by adapter name, instance or `*`). */
    private isSendToAllowed(instance: string): boolean {
        const allowed = (this.config.sendToAllowlist || '')
            .split(/[\s,;]+/)
            .map(one => one.replace(/^system\.adapter\./, ''))
            .filter(Boolean);
        return allowed.includes('*') || allowed.includes(instance) || allowed.includes(instance.split('.')[0]);
    }

    /** Send a message to an adapter instance (`sendTo`) and return its answer. */
    private async sendToInstance(params: {
        instance: string;
        command: string;
        message?: unknown;
        timeout?: number;
    }): Promise<Record<string, unknown>> {
        const instance = await this.getInstance(params.instance);
        if (!this.isSendToAllowed(instance.id)) {
            throw new Error(`"${instance.id}" is not in the allowlist of send_to`);
        }
        await this.assertOtherPermission('sendto', `send messages to "${instance.id}"`);
        const response = await this.adapter.sendToAsync(
            instance.id,
            params.command,
            (params.message ?? {}) as ioBroker.MessagePayload,
            { timeout: params.timeout ?? 10_000, user: this.user },
        );
        return { instance: instance.id, command: params.command, response: response ?? null };
    }

    /**
     * Create an alias (`alias.0.*`) that points to another state. Type, role, unit and limits are copied
     * from the target unless given.
     */
    private async createAlias(params: {
        id: string;
        target: string;
        write_target?: string;
        name?: string;
        role?: string;
        unit?: string;
    }): Promise<Record<string, unknown>> {
        const id = params.id.startsWith('alias.') ? params.id : `alias.0.${params.id}`;
        if (!/^alias\.\d+\.[^*\s]+$/.test(id)) {
            throw new Error(`Invalid alias id "${params.id}"`);
        }
        if (await this.adapter.getForeignObjectAsync(id, { user: this.user })) {
            throw new Error(`Object "${id}" already exists`);
        }
        const target = await this.adapter.getForeignObjectAsync(params.target, { user: this.user });
        if (target?.type !== 'state') {
            throw new Error(`Target "${params.target}" is not a state`);
        }
        if (params.write_target) {
            const writeTarget = await this.adapter.getForeignObjectAsync(params.write_target, {
                user: this.user,
            });
            if (writeTarget?.type !== 'state') {
                throw new Error(`Write target "${params.write_target}" is not a state`);
            }
        }
        const source = target.common as ioBroker.StateCommon;
        const common: Record<string, unknown> = {
            name: params.name || source.name || id.split('.').pop(),
            type: source.type || 'mixed',
            role: params.role || source.role || 'state',
            read: source.read !== false,
            write: params.write_target ? true : source.write !== false,
            alias: {
                id: params.write_target ? { read: params.target, write: params.write_target } : params.target,
            },
        };
        for (const key of ['min', 'max', 'step', 'states'] as const) {
            if (source[key] !== undefined) {
                common[key] = source[key];
            }
        }
        if (params.unit !== undefined || source.unit !== undefined) {
            common.unit = params.unit ?? source.unit;
        }
        await this.writeObject(id, { type: 'state', common, native: {} } as unknown as ioBroker.StateObject);
        return { id, target: params.target, ...(params.write_target ? { write_target: params.write_target } : {}) };
    }

    /**
     * Create a download link for `data`, or an upload link when `data` is undefined, and return its
     * token. The file lives in a temporary folder until the link expires (or the upload is used).
     */
    private createTransfer(
        kind: Transfer['kind'],
        name: string,
        data?: string | Buffer,
        contentType = 'application/octet-stream',
    ): string {
        this.cleanupTransfers();
        if (!this.transferDir) {
            this.transferDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'iobroker-mcp-'));
            this.transferTimer = setInterval(() => this.cleanupTransfers(), 60_000);
            this.transferTimer.unref?.();
        }
        const token = randomBytes(32).toString('hex');
        // One folder per link, so the file keeps its name (`npm` needs the .tgz extension)
        const folder = nodePath.join(this.transferDir, token);
        // recursive: another MCP server may have removed our folder as stale (see removeStaleTransferDirs)
        fs.mkdirSync(folder, { recursive: true });
        const file = nodePath.join(folder, name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'file');
        if (data !== undefined) {
            fs.writeFileSync(file, data);
        }
        this.transfers.set(token, {
            kind,
            name,
            file,
            contentType,
            expires: Date.now() + TRANSFER_TTL,
            size: data !== undefined ? Buffer.byteLength(data) : undefined,
            user: this.user,
        });
        return token;
    }

    /**
     * Remove the transfer folders that a process left behind when it was killed. Other MCP servers on this
     * host (web extension, standalone, admin) use the same temp folder, so only folders unchanged for longer
     * than a link lives are removed: every new link creates a subfolder and so touches its folder.
     */
    private removeStaleTransferDirs(): void {
        const tmp = os.tmpdir();
        try {
            for (const name of fs.readdirSync(tmp)) {
                if (!name.startsWith('iobroker-mcp-')) {
                    continue;
                }
                const dir = nodePath.join(tmp, name);
                try {
                    const stat = fs.statSync(dir);
                    if (stat.isDirectory() && Date.now() - stat.mtimeMs > TRANSFER_TTL) {
                        fs.rmSync(dir, { recursive: true, force: true });
                        this.adapter.log.debug(`Removed stale transfer folder "${dir}"`);
                    }
                } catch (e) {
                    this.adapter.log.debug(`Cannot remove stale transfer folder "${dir}": ${e}`);
                }
            }
        } catch (e) {
            this.adapter.log.debug(`Cannot read "${tmp}": ${e}`);
        }
    }

    /** The public URL of a download or upload link. */
    private transferUrl(baseUrl: string, token: string): string {
        return `${baseUrl}${this.mcpPath}/transfer/${token}`;
    }

    /** Remove a link and its file. */
    private removeTransfer(token: string): void {
        const transfer = this.transfers.get(token);
        if (transfer) {
            this.transfers.delete(token);
            try {
                fs.rmSync(nodePath.dirname(transfer.file), { recursive: true, force: true });
            } catch (e) {
                this.adapter.log.warn(`Cannot delete "${transfer.file}": ${e}`);
            }
        }
    }

    /** Remove the expired links. */
    private cleanupTransfers(): void {
        const now = Date.now();
        for (const [token, transfer] of this.transfers) {
            if (transfer.expires < now) {
                this.removeTransfer(token);
            }
        }
    }

    /** `GET <mcp>/transfer/<token>`: send the file of a download link. */
    private handleDownload(req: Request, res: Response): void {
        const transfer = this.transfers.get(String(req.params.token));
        if (!transfer || transfer.kind !== 'download' || transfer.expires < Date.now()) {
            res.status(404).json({ error: 'Unknown or expired link' });
            return;
        }
        res.setHeader('Content-Type', transfer.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${nodePath.basename(transfer.file)}"`);
        if (transfer.size !== undefined) {
            res.setHeader('Content-Length', transfer.size);
        }
        fs.createReadStream(transfer.file).pipe(res);
    }

    /** `PUT`/`POST <mcp>/transfer/<token>`: receive the file of an upload link (raw body, e.g. `curl -T`). */
    private async handleUpload(req: Request, res: Response): Promise<void> {
        const token = String(req.params.token);
        const transfer = this.transfers.get(token);
        if (!transfer || transfer.kind !== 'upload' || transfer.expires < Date.now()) {
            res.status(404).json({ error: 'Unknown or expired link' });
            return;
        }
        if (transfer.size !== undefined) {
            res.status(409).json({ error: 'This link was already used' });
            return;
        }
        try {
            transfer.size = await McpServer.receiveBody(req, transfer.file);
            this.adapter.log.info(`Received upload "${transfer.name}" (${transfer.size} bytes)`);
            res.json({ ok: true, upload_id: token, name: transfer.name, size: transfer.size });
        } catch (e) {
            const error = e as Error & { status?: number };
            fs.rmSync(transfer.file, { force: true });
            res.status(error.status || 400).json({ error: error.message });
        }
    }

    /** Write the raw body of a request to a file and return its size. */
    private static receiveBody(req: Request, file: string): Promise<number> {
        const tooLarge = (): Error =>
            Object.assign(new Error(`The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`), { status: 413 });

        // The body parsers of the web adapter may have read the stream already and kept the bytes
        const read = (req as Request & { rawBody?: Buffer }).rawBody ?? (Buffer.isBuffer(req.body) ? req.body : null);
        if (read) {
            if (read.length > MAX_UPLOAD_BYTES) {
                return Promise.reject(tooLarge());
            }
            fs.writeFileSync(file, read);
            return Promise.resolve(read.length);
        }

        return new Promise((resolve, reject) => {
            const out = fs.createWriteStream(file);
            let size = 0;
            req.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > MAX_UPLOAD_BYTES) {
                    req.unpipe(out);
                    out.destroy();
                    reject(tooLarge());
                }
            });
            req.on('error', reject);
            out.on('error', reject);
            out.on('finish', () => resolve(size));
            req.pipe(out);
        });
    }

    /**
     * Get a received upload by its id, failing if it is unknown, expired or still empty. An upload of
     * another user is reported as unknown, so a leaked id gives neither access nor a hint that it exists.
     */
    private getUpload(uploadId: string): Transfer {
        const transfer = this.transfers.get(uploadId);
        if (!transfer || transfer.kind !== 'upload' || transfer.expires < Date.now() || transfer.user !== this.user) {
            throw new Error(`Unknown or expired upload "${uploadId}" - create a new one with prepare_upload`);
        }
        if (transfer.size === undefined) {
            throw new Error(`Nothing was uploaded to "${uploadId}" yet - upload the file to its url first`);
        }
        return transfer;
    }

    // --- helpers ---

    /** Resolve the member ids of a room/function enum matched by id or (localized) name. */
    private async getEnumMembers(prefix: string, nameOrId: string): Promise<string[]> {
        const enums = await this.adapter.getForeignObjectsAsync(`${prefix}*`, 'enum', { user: this.user });
        const needle = nameOrId.toLowerCase();
        for (const [id, obj] of Object.entries(enums || {})) {
            if (id.toLowerCase() === needle || this.getName(obj?.common?.name).toLowerCase() === needle) {
                return (obj?.common?.members as string[]) || [];
            }
        }
        return [];
    }

    /** Normalize an ioBroker name (string or {en, de, ...}) to a plain string. */
    private getName(name: ioBroker.StringOrTranslated | undefined): string {
        if (!name) {
            return '';
        }
        if (typeof name === 'string') {
            return name;
        }
        return name.en || Object.values(name)[0] || '';
    }

    /** Parse an interval like "15m", "1h", "30s" into milliseconds. */
    private parseInterval(interval: string): number | undefined {
        const m = interval.match(/^(\d+)\s*(s|m|h|d)$/i);
        if (!m) {
            return undefined;
        }
        const value = parseInt(m[1], 10);
        const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase()]!;
        return value * unit;
    }

    unload(): void {
        try {
            this.adapter.removeListener('log', this.onLog);
            this.adapter.removeListener('message', this.onMessage);
        } catch {
            // ignore
        }
        if (this.transferTimer) {
            clearInterval(this.transferTimer);
            this.transferTimer = undefined;
        }
        if (this.sessionTimer) {
            clearInterval(this.sessionTimer);
            this.sessionTimer = undefined;
        }
        if (this.transferDir) {
            fs.rmSync(this.transferDir, { recursive: true, force: true });
            this.transferDir = undefined;
            this.transfers.clear();
        }
        this.unloaded = true;
        if (this.activityTimer) {
            clearTimeout(this.activityTimer);
            this.activityTimer = undefined;
        }
        if (this.activityPrefix) {
            // The sessions end with the server. Written at once: the host adapter stops right after this.
            const values: [string, number | string][] = [
                ['sessions', 0],
                ['clients', '[]'],
            ];
            if (this.lastRequest !== undefined && this.lastRequest !== this.lastRequestWritten) {
                values.push(['lastRequest', this.lastRequest]);
            }
            for (const [name, value] of values) {
                this.adapter
                    .setForeignStateAsync(`${this.activityPrefix}.${name}`, value, true)
                    .catch(e => this.adapter.log.debug(`Cannot write ${this.activityPrefix}.${name}: ${e}`));
            }
        }
        for (const session of Object.values(this.sessions)) {
            try {
                void session.transport.close();
            } catch {
                // ignore
            }
        }
        this.adapter.log.info('MCP server unloading');
    }
}

export { McpServer, createInProcessMcp };
export type { McpConfig } from './types';
export type {
    InProcessMcp,
    InProcessMcpOptions,
    InProcessToolAnnotations,
    InProcessToolInfo,
    InProcessToolResult,
} from './inProcessClient';
