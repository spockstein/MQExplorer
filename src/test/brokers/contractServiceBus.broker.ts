import { serviceBus } from '../support/brokers';
import { contract } from '../support/contract';

contract('Service Bus', () => serviceBus('contract'));
