import { amazonSqs } from '../support/brokers';
import { thousandMessages } from '../support/thousand';

thousandMessages(() => amazonSqs('thousand'), { runs: true, drop: false });
