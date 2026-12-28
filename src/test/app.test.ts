import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as amqplib from 'amqplib';

// Drives the built extension in VS Code, against the RabbitMQ 4 broker of test-env.
// Set MQX_BROKERS=1 to run it. Prompts are answered here instead of by a user.
const QUEUE = 'mqx-app-orders';
const DEAD = 'mqx-app-dead';

suite('MQ Explorer', () => {
	// VS Code has started the extension by now, so its code is loaded a second time
	test('starts in under 300 ms, and loads no broker library', async () => {
		const extension = vscode.extensions.getExtension('praxai.mqexplorer')!;
		await extension.activate();
		const file = path.join(extension.extensionPath, 'dist', 'extension.js');
		const libraries = () => Object.keys(require.cache).filter(f => /node_modules.(ibmmq|kafkajs|stompit|@azure|@aws-sdk)/.test(f));
		const before = libraries().length;
		delete require.cache[file];
		const start = performance.now();
		const fresh = require(file);
		const took = Math.round(performance.now() - start);
		console.log(`      loading took ${took} ms`);
		assert.strictEqual(typeof fresh.activate, 'function');
		assert.ok(took < 300, `took ${took} ms`);
		assert.strictEqual(libraries().length, before);
	});
});

(process.env.MQX_BROKERS ? suite : suite.skip)('MQ Explorer with a broker', function () {
	this.timeout(60000);
	const window = vscode.window as any;
	const original: Record<string, unknown> = {};
	const shown: string[] = [];
	let answers: Record<string, (text: string, ...rest: any[]) => unknown> = {};
	let connection: amqplib.ChannelModel;
	let channel: amqplib.Channel;
	const profileId = 'mqx-app-test';
	const run = (command: string, item: object = {}) => vscode.commands.executeCommand(`mqexplorer.${command}`, { profileId, ...item });
	const queue = { type: 'queue', queueName: QUEUE, ref: { kind: 'queue', name: QUEUE } };
	const tabs = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).map(t => t.label);
	const depth = async (name: string) => (await channel.checkQueue(name)).messageCount;

	suiteSetup(async () => {
		for (const name of ['showInputBox', 'showWarningMessage', 'showErrorMessage', 'showInformationMessage', 'showOpenDialog', 'showQuickPick']) {
			original[name] = window[name];
			window[name] = async (first: any, ...rest: any[]) => {
				const text = typeof first === 'string' ? first : first?.title ?? first?.prompt ?? '';
				shown.push(`${name}: ${text}`);
				return answers[name]?.(text, first, ...rest);
			};
		}
		connection = await amqplib.connect('amqp://guest:guest@localhost:5673');
		channel = await connection.createChannel();
		await channel.assertQueue(DEAD);
		await channel.assertQueue(QUEUE, { arguments: { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': DEAD } });
		await channel.purgeQueue(QUEUE);
		await channel.purgeQueue(DEAD);
		for (let i = 0; i < 3; i++) {
			channel.sendToQueue(QUEUE, Buffer.from(`{"n":${i}}`), { messageId: `m${i}` });
		}

		const file = path.join(os.tmpdir(), 'mqx-app-test.json');
		fs.writeFileSync(file, JSON.stringify([{
			id: profileId, name: 'App test', providerType: 'rabbitmq', environment: 'prod',
			connectionParams: { host: 'localhost', port: 5673, vhost: '/', username: 'guest', managementUrl: 'http://localhost:15673' }
		}]));
		answers = { showOpenDialog: () => [vscode.Uri.file(file)], showInputBox: () => 'guest' };
		await run('importConnectionProfiles');
		fs.unlinkSync(file);
	});

	suiteTeardown(async () => {
		answers = { showWarningMessage: () => 'Delete' };
		await run('deleteConnectionProfile');
		Object.assign(window, original);
		await channel.deleteQueue(QUEUE);
		await channel.deleteQueue(DEAD);
		await connection.close();
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('every command in the manifest is registered', async () => {
		const extension = vscode.extensions.getExtension('praxai.mqexplorer')!;
		await extension.activate();
		const registered = new Set(await vscode.commands.getCommands(true));
		const developer = new Set(extension.packageJSON.contributes.menus.commandPalette
			.filter((m: any) => String(m.when).includes('showTestCommands')).map((m: any) => m.command));
		const missing = extension.packageJSON.contributes.commands.map((c: any) => c.command)
			.filter((c: string) => !registered.has(c) && !developer.has(c));
		assert.deepStrictEqual(missing, []);
		assert.deepStrictEqual([...developer].filter(c => registered.has(c as string)), [], 'test commands are off by default');
	});

	test('connects, and a locked prod profile blocks every change', async () => {
		answers = {};
		await run('connect');
		assert.ok(!shown.some(s => s.startsWith('showErrorMessage')), shown.join('\n'));
		shown.length = 0;
		await run('clearQueue', queue);
		assert.ok(shown.some(s => /showWarningMessage: .*read-only/.test(s)), shown.join('\n'));
		assert.strictEqual(await depth(QUEUE), 3);
	});

	test('unlocking needs the profile name, and clearing the queue name', async () => {
		answers = { showInputBox: () => 'wrong' };
		await run('unlockProfile');
		await run('clearQueue', queue);
		assert.strictEqual(await depth(QUEUE), 3, 'a wrong name unlocks nothing');
		answers = { showInputBox: () => 'App test' };
		await run('unlockProfile');
		await run('clearQueue', queue);
		assert.strictEqual(await depth(QUEUE), 3, 'the profile name is not the queue name');
		answers = { showInputBox: () => QUEUE };
		await run('clearQueue', queue);
		assert.strictEqual(await depth(QUEUE), 0);
	});

	test('opens the browser, the dead letters, the send form and the Watch view', async () => {
		answers = {};
		shown.length = 0;
		await run('browseMessages', queue);
		await run('browseDeadLetters', { type: 'deadLetters', ref: { kind: 'queue', name: DEAD }, source: queue.ref });
		await run('putMessage', queue);
		await run('pinQueue', queue);
		await new Promise(resolve => setTimeout(resolve, 2500));
		assert.deepStrictEqual([QUEUE, DEAD, `Send to ${QUEUE}`].filter(label => !tabs().includes(label)), []);
		assert.ok(!shown.some(s => s.startsWith('showErrorMessage')), shown.join('\n'));
		assert.strictEqual(await depth(QUEUE) + await depth(DEAD), 0);
	});

	test('the audit log has the clear, without message content', async () => {
		await run('showAuditLog');
		const text = vscode.window.activeTextEditor!.document.getText();
		const entries = text.trim().split('\n').map(line => JSON.parse(line)).filter(e => e.queue === QUEUE);
		assert.deepStrictEqual(entries.slice(-2).map(e => [e.action, e.phase]), [['clearQueue', 'started'], ['clearQueue', 'finished']]);
		assert.ok(!text.includes('"n":'));
	});
});
