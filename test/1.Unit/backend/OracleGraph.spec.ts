import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_GRAPH, OracleGraph } from '@/backend/oracle';
import { hasLabels, holdsLabel, serializedLabel } from '@/backend/oracle/OracleGraph';
import { storeStatements } from '@/backend/StoreStatements';

/** The start of the test of a later label, up to its needle. */
const HELD = `INSTR(',' || LTRIM(RTRIM(JSON_SERIALIZE(n.labels), ']'), '[') || ',"',`;

/** What drivine4j wrote of a store's schema on Oracle, and the names it gives objects (see its `source`). */
const DRIVINE4J = JSON.parse(fs.readFileSync(path.join(__dirname, '../golden/drivine4j-oracle-schema.json'), 'utf8'));

describe('OracleGraph', () => {
    it("should make the store with the shared module's statements, the property graph among them", () => {
        const graph = new OracleGraph('tenant_a');
        const module = storeStatements('oracle', 'tenant_a');
        expect(graph.ddl).toEqual(module.ddl);
        expect(graph.ensuring).toEqual(module.ensuring);
        expect(graph.ddl[0]).toMatch(/^CREATE TABLE IF NOT EXISTS tenant_a_node \(/);
        expect(graph.ddl.some((it) => it.startsWith('CREATE OR REPLACE PROPERTY GRAPH tenant_a'))).toBe(true);
    });

    it('should run the block again when a deadlock turned it away, and once when it failed for another reason', async () => {
        const failing = (...messages: string[]): { execute: () => Promise<void>; runs: number } => {
            const connection = {
                runs: 0,
                execute: async (): Promise<void> => {
                    const message = messages[connection.runs++];
                    return message ? Promise.reject(new Error(message)) : Promise.resolve();
                }
            };
            return connection;
        };
        const graph = new OracleGraph('tenant_a');
        const deadlocked = failing(
            'ORA-04020: deadlock detected while trying to lock object DRIVINE.TENANT_A_NODE',
            'ORA-06512: at line 22\nORA-00060: deadlock detected while waiting for resource'
        );
        await graph.ensure(deadlocked);
        expect(deadlocked.runs).toEqual(3);

        // A lock still busy has had its DDL_LOCK_TIMEOUT inside the block: waiting it again would hold the connection.
        const busy = failing(
            'ORA-06512: at line 22\nORA-00054: resource busy and acquire with NOWAIT specified or timeout expired'
        );
        await expect(graph.ensure(busy)).rejects.toThrow(/ORA-00054/);
        expect(busy.runs).toEqual(1);

        const refused = failing('ORA-01031: insufficient privileges');
        await expect(graph.ensure(refused)).rejects.toThrow(/ORA-01031/);
        expect(refused.runs).toEqual(1);
    });

    it("should name its tables after the graph, drivine's unless named", () => {
        expect(new OracleGraph().name).toEqual(DEFAULT_GRAPH);
        const graph = new OracleGraph('tenant_a');
        expect([graph.nodes, graph.edges, graph.catalog]).toEqual([
            'tenant_a_node',
            'tenant_a_edge',
            'tenant_a_schema'
        ]);
    });

    it('should take a name of letters, digits and underscores, beginning with a letter, of at most 112', () => {
        expect(new OracleGraph(`g${'x'.repeat(111)}`).name).toHaveLength(112);
        for (const name of [`g${'x'.repeat(112)}`, '1graph', 'my-graph', 'my graph', '']) {
            expect(() => new OracleGraph(name)).toThrow(/cannot name a graph on Oracle/);
        }
    });

    it('should give the longest name objects that fit within Oracle 128, with room for one beside them', () => {
        const graph = new OracleGraph(`g${'x'.repeat(111)}`);
        expect(graph.objectName('ix', ['Label', 'a']).length + 2).toBeLessThanOrEqual(128);
        expect(graph.vectors('Label', 'embedding').length + 2).toBeLessThanOrEqual(128);
        expect(graph.texts('Label', ['a', 'b']).length + 2).toBeLessThanOrEqual(128);
    });

    it("should name an earlier layout's objects as drivine4j named them, to the hash: Java's String.hashCode of the parts", () => {
        // drivine4j's names at 8aa41c8 are store layout 1's, without the layout's digit: this layout's are store.yaml's.
        const names: { graph: string; kind: string; parts: string[]; name: string }[] = DRIVINE4J.objectNames;
        expect(names.length).toBeGreaterThan(10);
        // A graph of 114, which layout 1 took, is past layout 2's 112: the digit lengthens each name by one.
        const taken = names.filter((it) => it.graph.length <= 112);
        expect(taken.length).toEqual(names.length - 1);
        for (const it of taken) {
            expect(new OracleGraph(it.graph).earlierLayoutName(it.kind, it.parts)).toEqual(it.name);
        }
    });

    it('should test the first label through the index over labels, and the rest by their text, as drivine4j does', () => {
        expect(hasLabels('n', ['A'])).toEqual(`JSON_EXISTS(n.labels, '$?(@ == "A")')`);
        expect(hasLabels('n', ['A', 'B', `it's "q"`])).toEqual(
            `JSON_EXISTS(n.labels, '$?(@ == "A")') AND ${HELD} ',"B","') > 0 AND ` + `${HELD} ',"it''s \\"q\\"","') > 0`
        );
    });

    it('should look for a later label as one whole label, among the labels made commas at each end', () => {
        expect(holdsLabel('c.labels', 'x","Dog')).toEqual(
            `INSTR(',' || LTRIM(RTRIM(JSON_SERIALIZE(c.labels), ']'), '[') || ',"', ',"x\\",\\"Dog","') > 0`
        );
        expect(hasLabels('n', ['A', 'Dog'])).toEqual(
            `JSON_EXISTS(n.labels, '$?(@ == "A")') AND ${holdsLabel('n.labels', 'Dog')}`
        );
    });

    it("should write a label as Oracle's JSON_SERIALIZE writes it, control characters and line separators escaped", () => {
        expect(serializedLabel(`plain é 😀 / '`)).toEqual(`"plain é 😀 / '"`);
        expect(serializedLabel('"\\')).toEqual('"\\"\\\\"');
        expect(serializedLabel('\b\t\n\f\r')).toEqual('"\\b\\t\\n\\f\\r"');
        expect(serializedLabel('\u0000\u0001\u000b\u001f\u007f')).toEqual('"\\u0000\\u0001\\u000B\\u001F\\u007F"');
        expect(serializedLabel('\u2028\u2029\u0080\u2027\u202a')).toEqual('"\\u2028\\u2029\u0080\u2027\u202a"');
    });
});
