// In-process event bus: tracking, encoding and flag events go out to the live dashboard and Telegram.
import { EventEmitter } from 'node:events';
export const bus = new EventEmitter();
bus.setMaxListeners(200);
