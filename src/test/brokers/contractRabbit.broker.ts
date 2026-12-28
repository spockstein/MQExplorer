import { rabbit } from '../support/brokers';
import { contract } from '../support/contract';

contract('RabbitMQ 4', () => rabbit('contract'));
contract('RabbitMQ 3.12', () => rabbit('contract', 5674));
