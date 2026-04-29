const {
	normalizeCredentialData,
	getConfiguredAccounts,
	withHydroxideConnection,
	parseCustomEmailRules,
} = require('../dist/nodes/shared/protonHydroxideTransport');

async function main() {
	const credential = normalizeCredentialData({
		hydroxideHost: process.env.HYDROXIDE_HOST || '127.0.0.1',
		hydroxidePort: Number(process.env.HYDROXIDE_PORT || 1143),
		connectionTimeoutMs: Number(process.env.HYDROXIDE_CONNECTION_TIMEOUT_MS || 20000),
		authTimeoutMs: Number(process.env.HYDROXIDE_AUTH_TIMEOUT_MS || 20000),
		socketTimeoutMs: Number(process.env.HYDROXIDE_SOCKET_TIMEOUT_MS || 30000),
		concurrencyLimit: 1,
		accounts: {
			account: [
				{
					label: 'proton-1',
					username: process.env.PROTON_1_USERNAME,
					password: process.env.PROTON_1_PASSWORD,
				},
				{
					label: 'proton-2',
					username: process.env.PROTON_2_USERNAME,
					password: process.env.PROTON_2_PASSWORD,
				},
			].filter((account) => account.username && account.password),
		},
	});

	const accounts = getConfiguredAccounts(credential);
	if (!accounts.length) {
		throw new Error('No Proton accounts supplied via env vars.');
	}

	const searchCriteria = parseCustomEmailRules('["UNSEEN","UNFLAGGED"]');

	for (const context of accounts) {
		console.log(`\n=== ${context.account.label} <${context.account.username}> ===`);

		await withHydroxideConnection(credential, context, async (connection) => {
			await connection.openBox(context.mailbox);
			const messages = await connection.search(searchCriteria, {
				bodies: ['HEADER', 'TEXT', ''],
				struct: true,
				markSeen: false,
			});

			console.log(`Messages matched: ${messages.length}`);
			if (messages[0]) {
				console.log('First UID:', messages[0].attributes.uid);
			}
		});
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
