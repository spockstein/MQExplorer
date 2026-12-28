import '../support/vscodeStub';
import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { CreateQueueCommand, DeleteQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { AWSSQSProvider } from '../../providers/AWSSQSProvider';

const QUEUE = 'mqx-delete-test';
const params = { region: 'us-east-1', endpoint: 'http://localhost:9324', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } };
const admin = new SQSClient(params);
const provider = new AWSSQSProvider();
let url: string;

before(async () => {
    url = (await admin.send(new CreateQueueCommand({ QueueName: QUEUE }))).QueueUrl!;
    await provider.connect(params);
});
after(async () => {
    await admin.send(new DeleteQueueCommand({ QueueUrl: url }));
    await provider.disconnect();
});

test('reports each message that could not be deleted', async () => {
    for (let i = 1; i <= 5; i++) {
        await provider.putMessage(QUEUE, `m${i}`);
    }
    const page = await provider.browseMessages(QUEUE, { limit: 10 });
    assert.equal(page.length, 5);
    page[1].properties.receiptHandle = 'not-a-receipt';

    await assert.rejects(
        provider.deleteMessages(QUEUE, [page[0].id, page[1].id, 'never-browsed', page[2].id]),
        /2 of 4 messages deleted/
    );
    await provider.deleteMessages(QUEUE, [page[3].id, page[4].id]);
});
