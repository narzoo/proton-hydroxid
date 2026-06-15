const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const testDirectory = mkdtempSync(join(tmpdir(), 'proton-health-'));
process.env.PROTON_HEALTH_FILE = join(testDirectory, 'quarantine.json');

const {
	recordAccountAuthFailure,
	recordAccountSuccess,
	resetAccountHealthStoreForTests,
	shouldAttemptAccount,
} = require('../dist/nodes/shared/accountHealthStore');

const identity = {
	bridgeKey: 'hydroxide:1143',
	account: 'account@example.test',
	label: 'Test account',
	password: 'bridge-password-v1',
};

try {
	resetAccountHealthStoreForTests();

	for (let failure = 1; failure <= 4; failure += 1) {
		const record = recordAccountAuthFailure(
			identity,
			new Error('[9001] CAPTCHA required'),
		);
		assert.equal(record.consecutiveFailures, failure);
		assert.equal(record.status, 'pending');
		assert.equal(shouldAttemptAccount(identity).allowed, true);
	}

	const quarantined = recordAccountAuthFailure(
		identity,
		new Error('[9001] CAPTCHA required'),
	);
	assert.equal(quarantined.consecutiveFailures, 5);
	assert.equal(quarantined.status, 'quarantined');
	assert.ok(quarantined.nextRetryAt);
	assert.ok(quarantined.notifyAfter);
	assert.equal(shouldAttemptAccount(identity).allowed, false);

	const document = JSON.parse(readFileSync(process.env.PROTON_HEALTH_FILE, 'utf8'));
	const stored = Object.values(document.accounts)[0];
	assert.equal(stored.account, identity.account);
	assert.equal(stored.reasonCode, '9001');
	assert.equal(stored.password, undefined);
	assert.equal(document.events.length, 1);
	assert.equal(document.events[0].type, 'quarantined');

	const changedCredential = { ...identity, password: 'bridge-password-v2' };
	assert.equal(shouldAttemptAccount(changedCredential).allowed, true);
	const afterCredentialChange = JSON.parse(
		readFileSync(process.env.PROTON_HEALTH_FILE, 'utf8'),
	);
	assert.equal(afterCredentialChange.events.length, 0);

	for (let failure = 0; failure < 5; failure += 1) {
		recordAccountAuthFailure(changedCredential, new Error('[8002] Incorrect login credentials'));
	}
	const dueDocument = JSON.parse(readFileSync(process.env.PROTON_HEALTH_FILE, 'utf8'));
	const dueRecord = Object.values(dueDocument.accounts)[0];
	dueRecord.notifyAfter = '2000-01-01T00:00:00.000Z';
	dueDocument.events[0].notifyAfter = '2000-01-01T00:00:00.000Z';
	require('node:fs').writeFileSync(
		process.env.PROTON_HEALTH_FILE,
		`${JSON.stringify(dueDocument, null, 2)}\n`,
	);
	const recovered = recordAccountSuccess(changedCredential);
	assert.equal(recovered.status, 'recovered');
	assert.equal(recovered.consecutiveFailures, 0);
	assert.ok(recovered.eventId.includes(':recovered:'));

	const recoveredDocument = JSON.parse(
		readFileSync(process.env.PROTON_HEALTH_FILE, 'utf8'),
	);
	assert.deepEqual(
		recoveredDocument.events.map((event) => event.type),
		['quarantined', 'recovered'],
	);

	console.log('Account health store tests passed.');
} finally {
	rmSync(testDirectory, { recursive: true, force: true });
}
