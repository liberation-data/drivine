import { LogLevel } from '@/logger/LogLevel';
import { jsonText } from '@/utils/JsonText';

export class LogMessage {
    constructor(
        readonly level: LogLevel,
        readonly time: Date,
        readonly message: any,
        readonly context?: string
    ) {}

    write(stream: { write(text: string): unknown }): void {
        stream.write(this.toConsole());
    }

    /** The message as a line of the console, an object as its JSON, a `bigint` in it, such as a parameter, its digits. */
    toConsole(): string {
        let messageText;
        if (typeof this.message === 'object' && this.message !== null) {
            messageText = this.level.color(jsonText(this.message, undefined, 2));
        } else {
            messageText = this.level.color(this.message);
        }

        let text = this.level.color(`[${this.level.consoleString}] [${this.time.toISOString()}] `);

        if (this.context) {
            text += this.level.color(`[${this.context}] `);
        }
        text += this.level.color(`${messageText}\n`);
        return text;
    }
}
