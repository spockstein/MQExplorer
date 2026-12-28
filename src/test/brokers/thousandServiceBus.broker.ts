import { serviceBus } from '../support/brokers';
import { thousandMessages } from '../support/thousand';

thousandMessages(() => serviceBus('thousand'), { runs: true, drop: false });
