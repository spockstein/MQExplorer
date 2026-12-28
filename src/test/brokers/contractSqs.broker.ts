import { amazonSqs } from '../support/brokers';
import { contract } from '../support/contract';

contract('SQS', () => amazonSqs('contract'));
