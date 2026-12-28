import * as vscode from 'vscode';
import { getSetting } from '../settings';

/** Test code is only loaded when one of these runs. */
const TEST_COMMANDS: Record<string, (context: vscode.ExtensionContext) => unknown> = {
    helloWorld: () => vscode.window.showInformationMessage('Hello from MQExplorer!'),
    testBrowseMessages: () => require('../test/browseMessageTest').testBrowseMessages(),
    debugBrowseTest: () => require('../test/debugBrowseTest').debugBrowseTest(),
    testMQFunctionality: () => require('../test/mqFunctionalityTest').testMQFunctionality(),
    testMQOperations: context => require('../test/mqOperationsTest').testMQOperations(context),
    testQueueDepth: context => require('../test/queueDepthTest').testQueueDepth(context),
    testRabbitMQOperations: context => require('../test/rabbitmqOperationsTest').testRabbitMQOperations(context),
    testKafkaOperations: context => require('../test/kafkaOperationsTest').testKafkaOperations(context),
    testActiveMQOperations: context => require('../test/activemqOperationsTest').testActiveMQOperations(context),
    testAzureServiceBusOperations: context => require('../test/azureServiceBusOperationsTest').testAzureServiceBusOperations(context),
    testAWSSQSOperations: context => require('../test/awsSQSOperationsTest').testAWSSQSOperations(context),
    testPutMessage: () => require('../test/putMessageTest').testPutMessage(),
    testPutAndBrowse: () => require('../test/putAndBrowseTest').runPutAndBrowseTest(),
    testRealIBMMQ: context => require('../test/realIBMMQTest').testRealIBMMQ(context)
};

export function registerDeveloperCommands(context: vscode.ExtensionContext): void {
    let registered: vscode.Disposable[] = [];

    const update = () => {
        const wanted = getSetting('developer.showTestCommands');
        if (wanted === registered.length > 0) {
            return;
        }
        registered.forEach(command => command.dispose());
        registered = !wanted ? [] : Object.entries(TEST_COMMANDS).map(([name, run]) =>
            vscode.commands.registerCommand(`mqexplorer.${name}`, async () => {
                await run(context);
                vscode.window.showInformationMessage(`${name} finished. See the output panel for results.`);
            }));
    };

    update();
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(update),
        { dispose: () => registered.forEach(command => command.dispose()) }
    );
}
