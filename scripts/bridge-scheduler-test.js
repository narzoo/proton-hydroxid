const assert = require('node:assert/strict');
const { readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

process.env.PROTON_BRIDGE_ERROR_WINDOW_MS = '1000';
const testDirectory = join(process.cwd(), '.tmp-bridge-scheduler-test');
process.env.PROTON_HEALTH_FILE = join(testDirectory, 'quarantine.json');

async function main() {
	rmSync(testDirectory, { recursive: true, force: true });
	const {
		scheduleBridgeTask,
		getBridgeStatusSnapshot,
	} = require('../dist/nodes/shared/bridgeScheduler.js');

	const bridgeKey = `test-bridge-${Date.now()}`;
	let probeCalls = 0;

	const timeoutError = () => new Error('connection timed out. timeout = 45000 ms');

	const first = await scheduleBridgeTask({
		bridgeKey,
		dedupeKey: 'a-1',
		nodeName: 'test',
		accountLabel: 'Account A',
		mailbox: 'INBOX',
		run: async () => {
			throw timeoutError();
		},
		probe: async () => {
			probeCalls += 1;
		},
	});

	assert.equal(first.kind, 'bridge-error');
	assert.equal(getBridgeStatusSnapshot(bridgeKey).status, 'idle');

	const second = await scheduleBridgeTask({
		bridgeKey,
		dedupeKey: 'b-1',
		nodeName: 'test',
		accountLabel: 'Account B',
		mailbox: 'INBOX',
		run: async () => {
			throw timeoutError();
		},
		probe: async () => {
			probeCalls += 1;
		},
	});

	assert.equal(second.kind, 'bridge-error');
	assert.equal(getBridgeStatusSnapshot(bridgeKey).status, 'idle');

	await delay(1100);

	const third = await scheduleBridgeTask({
		bridgeKey,
		dedupeKey: 'c-1',
		nodeName: 'test',
		accountLabel: 'Account C',
		mailbox: 'INBOX',
		run: async () => {
			throw timeoutError();
		},
		probe: async () => {
			probeCalls += 1;
		},
	});

	assert.equal(
		third.kind,
		'bridge-error',
		'An old timeout history should expire instead of forcing global cooldown',
	);
	assert.equal(
		getBridgeStatusSnapshot(bridgeKey).status,
		'idle',
		'Bridge should stay idle after a single fresh timeout once the old window expired',
	);
	assert.equal(probeCalls, 0);

	const health = JSON.parse(readFileSync(process.env.PROTON_HEALTH_FILE, 'utf8'));
	assert.equal(
		health.events.filter((event) => event.type === 'bridge_timeout').length,
		3,
		'Each non-global account timeout should create a bridge timeout health event',
	);
	assert.equal(
		health.events.filter((event) => event.type === 'bridge_cooldown').length,
		0,
		'Expired timeout history should not create a cooldown health event',
	);

	const cooldownBridgeKey = `test-cooldown-bridge-${Date.now()}`;
	for (const accountLabel of ['Account A', 'Account B', 'Account C']) {
		const result = await scheduleBridgeTask({
			bridgeKey: cooldownBridgeKey,
			dedupeKey: `cooldown-${accountLabel}`,
			nodeName: 'test',
			accountLabel,
			mailbox: 'INBOX',
			run: async () => {
				throw timeoutError();
			},
			probe: async () => {
				probeCalls += 1;
			},
		});
		assert.equal(result.kind, 'bridge-error');
	}

	const updatedHealth = JSON.parse(readFileSync(process.env.PROTON_HEALTH_FILE, 'utf8'));
	assert.equal(
		updatedHealth.events.filter((event) => event.type === 'bridge_cooldown').length,
		1,
		'Three fresh timeout accounts should create one bridge cooldown health event',
	);

	console.log('bridge-scheduler-test: ok');
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
