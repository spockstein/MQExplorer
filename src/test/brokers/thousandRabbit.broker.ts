import { rabbit } from '../support/brokers';
import { thousandMessages } from '../support/thousand';

thousandMessages(() => rabbit('thousand'), { runs: true, drop: false });
