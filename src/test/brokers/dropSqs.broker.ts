import { amazonSqs } from '../support/brokers';
import { thousandMessages } from '../support/thousand';

// Its own file, because hidden messages can take two minutes to come back
thousandMessages(() => amazonSqs('drop'), { runs: false, drop: true });
