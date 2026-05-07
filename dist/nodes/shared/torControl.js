"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getTorRecoveryDocsUrl = getTorRecoveryDocsUrl;
exports.probeTorControl = probeTorControl;
exports.requestTorNewnym = requestTorNewnym;
const promises_1 = __importDefault(require("node:fs/promises"));
const node_net_1 = __importDefault(require("node:net"));
const DEFAULT_TOR_CONTROL_HOST = 'n8n-tor';
const DEFAULT_TOR_CONTROL_PORT = 9051;
const DEFAULT_TOR_CONTROL_TIMEOUT_MS = 5_000;
const DEFAULT_TOR_CONTROL_COOKIE_PATH = '/var/lib/tor-control/control_auth_cookie';
const PROTON_TOR_README_URL = 'https://github.com/narzoo/proton-hydroxid#tor-recovery-environment';
function readEnv(name, fallbackName) {
    return process.env[name]?.trim() || process.env[fallbackName]?.trim() || undefined;
}
function getTorControlConfig() {
    return {
        host: readEnv('PROTON_TOR_CONTROL_HOST', 'MAILO_TOR_CONTROL_HOST') || DEFAULT_TOR_CONTROL_HOST,
        port: Number(readEnv('PROTON_TOR_CONTROL_PORT', 'MAILO_TOR_CONTROL_PORT') ||
            DEFAULT_TOR_CONTROL_PORT),
        timeoutMs: Number(readEnv('PROTON_TOR_CONTROL_TIMEOUT_MS', 'MAILO_TOR_CONTROL_TIMEOUT_MS') ||
            DEFAULT_TOR_CONTROL_TIMEOUT_MS),
        cookiePath: readEnv('PROTON_TOR_CONTROL_COOKIE_PATH', 'MAILO_TOR_CONTROL_COOKIE_PATH') ||
            DEFAULT_TOR_CONTROL_COOKIE_PATH,
        password: readEnv('PROTON_TOR_CONTROL_PASSWORD', 'MAILO_TOR_CONTROL_PASSWORD'),
    };
}
function getTorRecoveryDocsUrl() {
    return PROTON_TOR_README_URL;
}
async function readCookieHex(cookiePath) {
    const cookie = await promises_1.default.readFile(cookiePath);
    return cookie.toString('hex').toUpperCase();
}
class TorControlClient {
    socket;
    buffer = '';
    pendingResolvers = [];
    pendingRejectors = [];
    constructor(socket) {
        this.socket = socket;
        this.socket.setEncoding('utf8');
        this.socket.on('data', (chunk) => {
            this.buffer += chunk;
            this.flushResponses();
        });
        this.socket.on('error', (error) => this.rejectAll(error));
        this.socket.on('close', () => this.rejectAll(new Error('Tor control socket closed unexpectedly')));
    }
    async send(command) {
        return await new Promise((resolve, reject) => {
            this.pendingResolvers.push(resolve);
            this.pendingRejectors.push(reject);
            this.socket.write(`${command}\r\n`, (error) => {
                if (error) {
                    this.rejectNext(error);
                }
            });
        });
    }
    flushResponses() {
        while (this.pendingResolvers.length > 0) {
            const endIndex = this.findResponseBoundary(this.buffer);
            if (endIndex === -1) {
                return;
            }
            const response = this.buffer.slice(0, endIndex).trim();
            this.buffer = this.buffer.slice(endIndex);
            const resolve = this.pendingResolvers.shift();
            this.pendingRejectors.shift();
            resolve?.(response);
        }
    }
    findResponseBoundary(buffer) {
        let offset = 0;
        while (offset < buffer.length) {
            const lineEnd = buffer.indexOf('\r\n', offset);
            if (lineEnd === -1) {
                return -1;
            }
            const line = buffer.slice(offset, lineEnd);
            offset = lineEnd + 2;
            if (/^\d{3} /.test(line)) {
                return offset;
            }
        }
        return -1;
    }
    rejectNext(error) {
        const reject = this.pendingRejectors.shift();
        this.pendingResolvers.shift();
        reject?.(error);
    }
    rejectAll(error) {
        while (this.pendingRejectors.length > 0) {
            const reject = this.pendingRejectors.shift();
            this.pendingResolvers.shift();
            reject?.(error);
        }
    }
}
function assertTorControlOk(response, command) {
    if (!/^250(?:-| )/.test(response)) {
        throw new Error(`Tor control command "${command}" failed: ${response}`);
    }
}
async function buildAuthCommand(config) {
    if (config.password) {
        return {
            command: `AUTHENTICATE ${JSON.stringify(config.password)}`,
            authMode: 'password',
        };
    }
    return {
        command: `AUTHENTICATE ${await readCookieHex(config.cookiePath)}`,
        authMode: 'cookie',
    };
}
async function withTorControl(callback) {
    const config = getTorControlConfig();
    const { command: authCommand, authMode } = await buildAuthCommand(config);
    return await new Promise((resolve, reject) => {
        const socket = node_net_1.default.connect({
            host: config.host,
            port: config.port,
            timeout: config.timeoutMs,
        });
        socket.setTimeout(config.timeoutMs);
        socket.once('timeout', () => {
            socket.destroy(new Error('Tor control connection timed out'));
        });
        socket.once('error', reject);
        socket.once('connect', async () => {
            socket.removeListener('error', reject);
            const client = new TorControlClient(socket);
            try {
                const authResponse = await client.send(authCommand);
                assertTorControlOk(authResponse, 'AUTHENTICATE');
                const result = await callback(client, authMode);
                const quitResponse = await client.send('QUIT');
                assertTorControlOk(quitResponse, 'QUIT');
                socket.end();
                resolve(result);
            }
            catch (error) {
                socket.destroy();
                reject(error);
            }
        });
    });
}
async function probeTorControl() {
    try {
        return await withTorControl(async (client, authMode) => {
            const response = await client.send('GETINFO version');
            assertTorControlOk(response, 'GETINFO version');
            return {
                available: true,
                authMode,
                message: `Tor ControlPort is reachable via ${authMode} auth.`,
            };
        });
    }
    catch (error) {
        return {
            available: false,
            authMode: readEnv('PROTON_TOR_CONTROL_PASSWORD', 'MAILO_TOR_CONTROL_PASSWORD')
                ? 'password'
                : 'cookie',
            message: error instanceof Error ? error.message : String(error),
        };
    }
}
async function requestTorNewnym() {
    await withTorControl(async (client) => {
        const response = await client.send('SIGNAL NEWNYM');
        assertTorControlOk(response, 'SIGNAL NEWNYM');
    });
}
//# sourceMappingURL=torControl.js.map