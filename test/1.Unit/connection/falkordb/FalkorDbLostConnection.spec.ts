import { randomInt } from 'crypto';
import { AddressInfo, createServer, Server, Socket } from 'net';
import { DatabaseType, FalkorDbConnectionProvider, QuerySpecification } from '@liberation-data/drivine';
import { DrivineLogger } from '@/logger';

/** What the server does with each statement it is sent, after the client's handshake. */
type Answer = (socket: Socket) => void;

const lost: Answer = (socket) => socket.destroy();
// FalkorDB's answer to a write that returns nothing: its statistics alone.
const written: Answer = (socket) => socket.write('*1\r\n*1\r\n+Nodes created: 1\r\n');

/** A server that speaks enough of Redis's protocol for FalkorDB's client, and answers each statement with the next answer. */
class FakeFalkorDb {
    readonly sent: string[] = [];
    private readonly sockets = new Set<Socket>();
    private refusing: boolean = false;
    private readonly server: Server = createServer((socket) => this.serve(socket));

    constructor(private readonly answers: Answer[]) {}

    async listen(port: number = 0): Promise<number> {
        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(port, '127.0.0.1', () => {
                this.server.off('error', reject);
                resolve();
            });
        });
        return (this.server.address() as AddressInfo).port;
    }

    /** Listens below the ports a system gives out by itself, so that none of those is this one while it is down. */
    async listenToReturn(): Promise<number> {
        for (;;) {
            try {
                return await this.listen(20_000 + randomInt(10_000));
            } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') {throw e;}
            }
        }
    }

    async close(): Promise<void> {
        this.drop();
        await new Promise((resolve) => this.server.close(resolve));
    }

    /** Goes down, its sessions with it: the port another server may come back on. */
    async restartable(): Promise<number> {
        const port: number = (this.server.address() as AddressInfo).port;
        await this.close();
        return port;
    }

    /** Drops each session as it asks what the server is, which a client does as it connects. */
    refuseHandshakes(refuse: boolean = true): void {
        this.refusing = refuse;
    }

    /** Ends every session, as a restart of the server does. */
    drop(): void {
        this.sockets.forEach((socket) => socket.destroy());
    }

    private serve(socket: Socket): void {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
        socket.on('error', () => undefined);
        let held = '';
        socket.on('data', (data) => {
            held += data.toString();
            for (let command = this.next(held); command; command = this.next(held)) {
                held = held.slice(command.length);
                this.answer(command.args, socket);
            }
        });
    }

    private next(held: string): { args: string[]; length: number } | undefined {
        const head = /^\*(\d+)\r\n/.exec(held);
        if (!head) {return undefined;}
        const args: string[] = [];
        let at = head[0].length;
        for (let i = 0; i < Number(head[1]); i++) {
            const size = /^\$(\d+)\r\n/.exec(held.slice(at));
            if (!size || held.length < at + size[0].length + Number(size[1]) + 2) {return undefined;}
            args.push(held.slice(at + size[0].length, at + size[0].length + Number(size[1])));
            at += size[0].length + Number(size[1]) + 2;
        }
        return { args, length: at };
    }

    private answer(args: string[], socket: Socket): void {
        if (this.refusing && args[0] === 'INFO') {
            socket.destroy();
        } else if (args[0] === 'GRAPH.QUERY') {
            this.sent.push(args[2]);
            (this.answers.shift() ?? written)(socket);
        } else {
            socket.write(args[0] === 'INFO' ? '$21\r\nredis_mode:standalone\r\n' : '+OK\r\n');
        }
    }
}

describe('A FalkorDB connection that is lost', () => {
    let server: FakeFalkorDb;
    let provider: FalkorDbConnectionProvider;
    let warned: jest.SpyInstance;

    const start = async (...answers: Answer[]): Promise<void> => {
        server = new FakeFalkorDb(answers);
        connectTo(await server.listen());
    };
    const connectTo = (port: number): void => {
        provider = new FalkorDbConnectionProvider('graph', DatabaseType.FALKORDB, 'g', { host: '127.0.0.1', port });
    };
    const create = async (): Promise<any[]> =>
        (await provider.connect()).query(new QuerySpecification().withStatement({ text: 'CREATE (n)', language: 'CYPHER' }));

    beforeEach(() => {
        warned = jest.spyOn(DrivineLogger.prototype, 'warn').mockImplementation(() => undefined);
    });

    afterEach(async () => {
        await provider.end();
        await server.close();
        warned.mockRestore();
    });

    it('rejects the statement running, sent once, and says so', async () => {
        await start(lost);
        await expect(create()).rejects.toThrow('Socket closed unexpectedly');
        expect(server.sent).toEqual(['CREATE (n)']);
        expect(warned).toHaveBeenCalledWith(expect.stringMatching(/^The connection to graph was lost.*Socket closed unexpectedly/));
    });

    it('connects again for the next statement, and is heard by one listener however often it is lost', async () => {
        await start(lost, written, lost, written);
        await expect(create()).rejects.toThrow('Socket closed unexpectedly');
        await expect(create()).resolves.toEqual([]);
        await expect(create()).rejects.toThrow('Socket closed unexpectedly');
        await expect(create()).resolves.toEqual([]);
        expect(server.sent).toHaveLength(4);
        expect((await (provider as any).client).listenerCount('error')).toBe(1);
    });

    it('is heard while it is idle', async () => {
        await start();
        await create();
        const heard = new Promise<string>((resolve) => warned.mockImplementation(resolve));
        server.drop();
        expect(await heard).toContain('The connection to graph was lost');
        await expect(create()).resolves.toEqual([]);
    });

    it('has a statement run meanwhile wait for the server to return, past the 5 seconds its client would', async () => {
        server = new FakeFalkorDb([]);
        connectTo(await server.listenToReturn());
        await create();
        const heard = new Promise<void>((resolve) => warned.mockImplementation(() => resolve()));
        const port = await server.restartable();
        await heard;
        const waiting = create();
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        server = new FakeFalkorDb([written]);
        await server.listen(port);
        await expect(waiting).resolves.toEqual([]);
        expect(server.sent).toEqual(['CREATE (n)']);
    }, 20_000);

    it('that is lost while the first connection is made fails it, and the next call tries again', async () => {
        await start();
        server.refuseHandshakes();
        await expect(provider.connect()).rejects.toThrow();
        await expect(provider.connect()).rejects.toThrow();
        server.refuseHandshakes(false);
        await expect(create()).resolves.toEqual([]);
    }, 20_000);

    it('says why where the error has no message, as of a host with several addresses, each refused', async () => {
        await start();
        await provider.connect();
        const refused = Object.assign(new Error(''), { code: 'ECONNREFUSED' });
        (await (provider as any).client).emit('error', refused);
        expect(warned).toHaveBeenCalledWith('The connection to graph was lost: ECONNREFUSED');
    });

    it('still fails the first connection where no server answers, and tries again at the next', async () => {
        await start();
        await server.close();
        await expect(provider.connect()).rejects.toThrow(/ECONNREFUSED/);
        await expect(provider.connect()).rejects.toThrow(/ECONNREFUSED/);
    });
});
