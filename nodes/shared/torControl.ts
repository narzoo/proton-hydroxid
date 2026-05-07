import fs from 'node:fs/promises';
import net from 'node:net';

const DEFAULT_TOR_CONTROL_HOST = 'n8n-tor';
const DEFAULT_TOR_CONTROL_PORT = 9051;
const DEFAULT_TOR_CONTROL_TIMEOUT_MS = 5_000;
const DEFAULT_TOR_CONTROL_COOKIE_PATH = '/var/lib/tor-control/control_auth_cookie';
const PROTON_TOR_README_URL =
	'https://github.com/narzoo/proton-hydroxid#tor-recovery-environment';

interface TorControlConfig {
	host: string;
	port: number;
	timeoutMs: number;
	cookiePath: string;
	password?: string;
}

export interface TorControlProbeResult {
	available: boolean;
	authMode: 'password' | 'cookie';
	message: string;
}

function readEnv(name: string, fallbackName: string): string | undefined {
	return process.env[name]?.trim() || process.env[fallbackName]?.trim() || undefined;
}

function getTorControlConfig(): TorControlConfig {
	return {
		host: readEnv('PROTON_TOR_CONTROL_HOST', 'MAILO_TOR_CONTROL_HOST') || DEFAULT_TOR_CONTROL_HOST,
		port: Number(
			readEnv('PROTON_TOR_CONTROL_PORT', 'MAILO_TOR_CONTROL_PORT') ||
				DEFAULT_TOR_CONTROL_PORT,
		),
		timeoutMs: Number(
			readEnv('PROTON_TOR_CONTROL_TIMEOUT_MS', 'MAILO_TOR_CONTROL_TIMEOUT_MS') ||
				DEFAULT_TOR_CONTROL_TIMEOUT_MS,
		),
		cookiePath:
			readEnv('PROTON_TOR_CONTROL_COOKIE_PATH', 'MAILO_TOR_CONTROL_COOKIE_PATH') ||
			DEFAULT_TOR_CONTROL_COOKIE_PATH,
		password: readEnv('PROTON_TOR_CONTROL_PASSWORD', 'MAILO_TOR_CONTROL_PASSWORD'),
	};
}

export function getTorRecoveryDocsUrl(): string {
	return PROTON_TOR_README_URL;
}

async function readCookieHex(cookiePath: string): Promise<string> {
	const cookie = await fs.readFile(cookiePath);
	return cookie.toString('hex').toUpperCase();
}

class TorControlClient {
	private readonly socket: net.Socket;
	private buffer = '';
	private readonly pendingResolvers: Array<(value: string) => void> = [];
	private readonly pendingRejectors: Array<(reason?: unknown) => void> = [];

	constructor(socket: net.Socket) {
		this.socket = socket;
		this.socket.setEncoding('utf8');
		this.socket.on('data', (chunk: string) => {
			this.buffer += chunk;
			this.flushResponses();
		});
		this.socket.on('error', (error) => this.rejectAll(error));
		this.socket.on('close', () => this.rejectAll(new Error('Tor control socket closed unexpectedly')));
	}

	async send(command: string): Promise<string> {
		return await new Promise<string>((resolve, reject) => {
			this.pendingResolvers.push(resolve);
			this.pendingRejectors.push(reject);
			this.socket.write(`${command}\r\n`, (error) => {
				if (error) {
					this.rejectNext(error);
				}
			});
		});
	}

	private flushResponses() {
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

	private findResponseBoundary(buffer: string): number {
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

	private rejectNext(error: unknown) {
		const reject = this.pendingRejectors.shift();
		this.pendingResolvers.shift();
		reject?.(error);
	}

	private rejectAll(error: unknown) {
		while (this.pendingRejectors.length > 0) {
			const reject = this.pendingRejectors.shift();
			this.pendingResolvers.shift();
			reject?.(error);
		}
	}
}

function assertTorControlOk(response: string, command: string) {
	if (!/^250(?:-| )/.test(response)) {
		throw new Error(`Tor control command "${command}" failed: ${response}`);
	}
}

async function buildAuthCommand(config: TorControlConfig): Promise<{
	command: string;
	authMode: 'password' | 'cookie';
}> {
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

async function withTorControl<T>(
	callback: (client: TorControlClient, authMode: 'password' | 'cookie') => Promise<T>,
): Promise<T> {
	const config = getTorControlConfig();
	const { command: authCommand, authMode } = await buildAuthCommand(config);

	return await new Promise<T>((resolve, reject) => {
		const socket = net.connect({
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
			} catch (error) {
				socket.destroy();
				reject(error);
			}
		});
	});
}

export async function probeTorControl(): Promise<TorControlProbeResult> {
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
	} catch (error) {
		return {
			available: false,
			authMode: readEnv('PROTON_TOR_CONTROL_PASSWORD', 'MAILO_TOR_CONTROL_PASSWORD')
				? 'password'
				: 'cookie',
			message: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function requestTorNewnym(): Promise<void> {
	await withTorControl(async (client) => {
		const response = await client.send('SIGNAL NEWNYM');
		assertTorControlOk(response, 'SIGNAL NEWNYM');
	});
}
