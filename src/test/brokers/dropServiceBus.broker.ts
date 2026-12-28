import { serviceBus } from '../support/brokers';
import { thousandMessages } from '../support/thousand';

// Its own file, because hidden messages can take two minutes to come back
thousandMessages(() => serviceBus('drop'), { runs: false, drop: true });
