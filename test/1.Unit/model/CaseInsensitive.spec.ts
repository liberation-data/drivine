import {
    anyOf,
    CaseInsensitive,
    ConstraintManager,
    CYPHER_LOWER_COPIES,
    CypherBackend,
    DatabaseType,
    GraphProperty,
    GraphRelationship,
    GraphView,
    IndexManager,
    inventoryKey,
    itemName,
    JsonPacked,
    LowerCopies,
    LowerCopyCatalog,
    madeAs,
    ModelRegistry,
    NEO4J_GRAMMAR,
    NodeFragment,
    NodeId,
    NodeLabels,
    NodeStamp,
    not,
    OracleBackend,
    OracleGraph,
    PostgresBackend,
    PostgresGraph,
    PropertyBag,
    RangeIndex,
    rangeIndex,
    Root,
    SchemaCatalog,
    SchemaExecutor,
    schemaGrammarFor,
    TargetModel,
    Unique,
    uniquenessConstraint
} from '@liberation-data/drivine';
import { DrivineLogger } from '@/logger/DrivineLogger';
import {
    currentCopy,
    LOWERING,
    LOWERING_STAMP,
    loweredEntry,
    LowerCopyStatements,
    RecordedCopy
} from '@/schema/LowerCopyCatalog';
import { oracleLowering } from '@/backend/StoreStatements';
import { casingFunctions } from '@/backend/oracle/OracleStoredFunctions';
import { called } from '@/backend/oracle/OracleFragments';
import { SqliteGraph } from '@/backend/sqlite/SqliteGraph';
import { planningOn } from '../schema/Planning';
import { loweredQuery, loweredWhere } from '@/dsl/LowerCopyLookups';

@NodeFragment({ labels: ['CiAccount'] })
class CiAccount {
    @NodeId() id: string;
    @CaseInsensitive() email?: string;
    @CaseInsensitive() @GraphProperty('display_name') displayName?: string;
    name?: string;
    @PropertyBag({ flat: true }) extra: Record<string, any> = {};
    @NodeStamp() stamp?: string;
}

@NodeFragment({ labels: ['CiMember'] })
class CiMember {
    @NodeId() id: string;
    @CaseInsensitive() @Unique({ ignoreCase: true }) email?: string;
    @CaseInsensitive() @RangeIndex({ ignoreCase: true }) @GraphProperty('handle_name') handle?: string;
}

/** A property whose name begins with `$`, which a SQL store holds as `$$mail` (drivine-cypher-spec#355). */
@NodeFragment({ labels: ['CiDollar'] })
class CiDollar {
    @NodeId() id: string;
    @CaseInsensitive() @GraphProperty('$mail') mail?: string;
}

/** No field keeps a copy. */
@NodeFragment({ labels: ['CiNoCopy'] })
class CiNoCopy {
    @NodeId() id: string;
    name?: string;
}

@GraphView()
class CiAccountView {
    @Root() account: CiAccount;
    @GraphRelationship({ type: 'CI_KNOWS', target: () => CiAccount }) friends: CiAccount[];
}

const registry = new ModelRegistry();

/** An executor that records each statement it is given, and answers none. */
function recording(ran: string[]): SchemaExecutor {
    return {
        run: async (statement: string): Promise<any[]> => {
            ran.push(statement);
            return Promise.resolve([]);
        }
    } as any as SchemaExecutor;
}
const account: TargetModel = { kind: 'NODE_FRAGMENT', model: registry.fragment(CiAccount) };
const view: TargetModel = { kind: 'GRAPH_VIEW', model: registry.view(CiAccountView) };

describe('@CaseInsensitive', () => {
    describe('the model', () => {
        it('should name the stored properties a save keeps lowercased copies of, in the order of their fields', () => {
            expect(registry.fragment(CiAccount).lowerCopied).toEqual(['display_name', 'email']);
            expect(registry.fragment(CiMember).lowerCopied).toEqual(['email', 'handle_name']);
        });

        it('should keep a copy under __drivine.lower.<stored name>, written from the property by the store', () => {
            expect(LowerCopies.of('email')).toEqual('__drivine.lower.email');
            expect(LowerCopies.setClause('a', 'email')).toEqual('a.`__drivine.lower.email` = toLower(a.email)');
            expect(LowerCopies.clause('n', [])).toBeUndefined();
        });

        it('should refuse a field that is not text stored as a property of its own', () => {
            const refused =
                (type: Function): (() => void) =>
                () =>
                    new ModelRegistry().fragment(type as any);
            @NodeFragment({ labels: ['CiNumber'] })
            class CiNumber {
                @NodeId() id: string;
                @CaseInsensitive() age: number;
            }
            @NodeFragment({ labels: ['CiStamp'] })
            class CiStamp {
                @NodeId() id: string;
                @CaseInsensitive() @NodeStamp() stamp?: string;
            }
            @NodeFragment({ labels: ['CiBag'] })
            class CiBag {
                @NodeId() id: string;
                @CaseInsensitive() @PropertyBag() bag: Record<string, any> = {};
            }
            @NodeFragment({ labels: ['CiLabels'] })
            class CiLabels {
                @NodeId() id: string;
                @CaseInsensitive() @NodeLabels() kinds: string[] = [];
            }
            @NodeFragment({ labels: ['CiPacked'] })
            class CiPacked {
                @NodeId() id: string;
                @CaseInsensitive() @JsonPacked() packed: string;
            }
            expect(refused(CiNumber)).toThrow(/@CaseInsensitive CiNumber.age is a Number/);
            expect(refused(CiStamp)).toThrow(/is a @NodeStamp field/);
            expect(refused(CiBag)).toThrow(/is a @PropertyBag field/);
            expect(refused(CiLabels)).toThrow(/is a @NodeLabels field/);
            expect(refused(CiPacked)).toThrow(/is a @JsonPacked field/);
        });
    });

    describe('the writes', () => {
        const cypher = new CypherBackend(NEO4J_GRAMMAR);
        const object = Object.assign(new CiAccount(), { id: 'a1', email: 'Ada@X.com' });

        it('should write the copies in a SET of their own after the properties, on every Cypher write path', () => {
            const copies =
                'SET n.`__drivine.lower.display_name` = toLower(n.display_name), ' +
                'n.`__drivine.lower.email` = toLower(n.email)';
            const save = cypher.save(account, object, {}, false, registry).text;
            expect(save).toContain(`SET n += $root.props\n${copies}`);
            expect(cypher.save(account, object, {}, true, registry).text).toContain(copies);
            expect(cypher.fragmentBatch([{ model: account.model as any, objects: [object] }], {}).text).toContain(
                `SET n += row.props ${copies})`
            );
            const patched =
                'FOREACH (x IN CASE WHEN changed THEN [n] ELSE [] END | SET x.`__drivine.lower.display_name` = ' +
                'toLower(x.display_name), x.`__drivine.lower.email` = toLower(x.email))';
            expect(cypher.patchOne(account.model as any).text).toContain(patched);
            expect(cypher.patchMany(account.model as any).text).toContain(patched);
        });

        it('should write the copies of a related node a view saves', () => {
            const saved = Object.assign(new CiAccountView(), {
                account: object,
                friends: [Object.assign(new CiAccount(), { id: 'a2', email: 'Bo@X.com' })]
            });
            expect(cypher.save(view, saved, {}, false, registry).text).toContain(
                'SET t1 += row1.props SET t1.`__drivine.lower.display_name` = toLower(t1.display_name), ' +
                    't1.`__drivine.lower.email` = toLower(t1.email) MERGE'
            );
        });

        it("should write the copies of a subclass's own fields on a related node a view saves, on every store", () => {
            @NodeFragment({ labels: ['CiVip'] })
            class CiVip extends CiAccount {
                @CaseInsensitive() nickname?: string;
            }
            const saved = Object.assign(new CiAccountView(), {
                account: object,
                friends: [Object.assign(new CiVip(), { id: 'a2', email: 'Bo@X.com', nickname: 'Bobby' })]
            });
            expect(registry.fragment(CiVip).lowerCopied).toEqual(['display_name', 'email', 'nickname']);
            expect(cypher.save(view, saved, {}, false, registry).text).toContain(
                't1.`__drivine.lower.nickname` = toLower(t1.nickname)'
            );
            const oracle = new OracleBackend(new OracleGraph()).save(view, saved, {}, false, registry);
            expect(Object.values(oracle.bindings)).toContain('["display_name","email","nickname"]');
            const postgres: any = new PostgresBackend(new PostgresGraph())
                .save(view, saved, {}, false, registry)
                .spec();
            const plan: any[] = JSON.parse(postgres.parameters._plan);
            expect(plan.map((it) => it.lower).filter(Boolean)).toContainEqual(['display_name', 'email', 'nickname']);
        });

        it('should write no copy for a fragment with none', () => {
            @NodeFragment({ labels: ['CiPlain'] })
            class CiPlain {
                @NodeId() id: string;
                email?: string;
            }
            const plain: TargetModel = { kind: 'NODE_FRAGMENT', model: registry.fragment(CiPlain) };
            const text = cypher.save(plain, Object.assign(new CiPlain(), { id: 'p1' }), {}, false, registry).text;
            expect(text).not.toContain('__drivine.lower');
            expect(new OracleBackend(new OracleGraph()).save(plain, { id: 'p1' }, {}, false).text).not.toContain(
                'lower_node'
            );
        });

        it("should name the copies in Postgres's node and patch steps, which drivine4j's write function writes", () => {
            const postgres = new PostgresBackend(new PostgresGraph());
            const plan = (spec: any): any[] => JSON.parse(spec.parameters._plan);
            expect(plan(postgres.save(account, object, {}, false, registry).spec())[0].lower).toEqual([
                'display_name',
                'email'
            ]);
            const patch = postgres.patchOne(account.model as any).spec({ id: 'a1', set: { email: 'x' }, vectors: {} });
            expect(plan(patch)[0]).toMatchObject({ op: 'patch', lower: ['display_name', 'email'] });
        });

        it("should have Oracle's block write the copies once a save's change is told, and a patch's only when it changed", () => {
            const oracle = new OracleBackend(new OracleGraph());
            const save = oracle.save(account, object, {}, false, registry);
            expect(save.text).toContain('PROCEDURE lower_node(p NUMBER, p_keys VARCHAR2)');
            expect(save.text).toMatch(/OR v_made\);\n\s+lower_node\(v_root, \$x_\d+\);/);
            expect(Object.values(save.bindings)).toContain('["display_name","email"]');
            const patch = oracle.patchOne(account.model as any);
            expect(patch.text).toMatch(/IF v_changed THEN lower_node\(v_root, \$x_lower\d+\); END IF;/);
        });

        it("should have Oracle's block name a $-named property as the node holds it, and its copy for the user's name", () => {
            const oracle = new OracleBackend(new OracleGraph());
            const dollar: TargetModel = { kind: 'NODE_FRAGMENT', model: registry.fragment(CiDollar) };
            const save = oracle.save(
                dollar,
                Object.assign(new CiDollar(), { id: 'd1', mail: 'A@X' }),
                {},
                false,
                registry
            );
            expect(Object.values(save.bindings)).toContain('["$$mail"]');
            expect(save.text).toContain(
                "c := '__drivine.lower.' || CASE WHEN SUBSTR(k, 1, 2) = '$$' THEN SUBSTR(k, 2) ELSE k END;"
            );
            const patch = oracle.patchOne(dollar.model as any).spec({ id: 'd1', set: { $mail: 'B@X' }, vectors: {} });
            expect(Object.values(patch.parameters)).toContain('["$$mail"]');
        });

        it("should have Oracle's block read and write the copy as a CLOB, so a text past 32 KB has its copy too", () => {
            const text = new OracleBackend(new OracleGraph()).save(account, object, {}, false, registry).text;
            expect(text).toContain('        t CLOB;\n        v CLOB;\n');
            expect(text).toContain('THEN\n                t := o.get_clob(k);\n');
            // Oracle keeps an empty text as null, so an empty property has no copy.
            expect(text).toContain('IF v IS NULL OR LENGTH(v) = 0 THEN');
            expect(text).not.toContain('VARCHAR2(32767)');
        });

        it("should have Oracle's block lower each copy by the store's <graph>_lower, and carry a form that writes it out", () => {
            // drivine-cypher-spec#953: never Oracle's own LOWER; the module's loweredInto over the property read first.
            const oracle = new OracleBackend(new OracleGraph());
            const save = oracle.save(account, object, {}, false, registry);
            expect(oracleLowering('drivine', 't', true, 'v')).toEqual('v := drivine_lower(t);');
            expect(save.text).toContain('t := o.get_clob(k);\n                v := drivine_lower(t);\n');
            expect(save.text).not.toContain('LOWER(o.get_clob');
            // Written a second time with casingStored false (drivine-cypher-spec#919), for a session that may not call the
            // graph's functions of casing: the lowering written out, a query of it into the variable, and nothing else of
            // the block changed.
            const lowering = oracleLowering('drivine', 't', false, 'v');
            expect(lowering).toMatch(/^SELECT [^]* INTO v FROM DUAL;$/);
            const inline = save.casingInline!;
            expect(inline.graph).toEqual('drivine');
            expect(inline.text()).toEqual(save.text.replace('v := drivine_lower(t);', lowering));
            expect(inline.text()).not.toContain('drivine_lower');
            // The specification carries it to the connection, which runs the form its session may.
            const spec = save.spec();
            expect(spec._casingInline).toBe(inline);
            expect(spec.finalizedCopy('SQL').casingWrittenOut().statement.text).toEqual(inline.text());
            // A patch's block, and patchAll's, carry it too, the patch's with what its fragments note taken out as from the
            // first form; a block that writes no copy carries none.
            const patch = oracle.patchOne(account.model as any, '1 = 1');
            expect(patch.casingInline!.text()).toEqual(patch.text.replace('v := drivine_lower(t);', lowering));
            const many = oracle.patchMany(account.model as any);
            expect(many.casingInline!.text()).toEqual(many.text.replace('v := drivine_lower(t);', lowering));
            const plain: TargetModel = { kind: 'NODE_FRAGMENT', model: registry.fragment(CiDollar) };
            expect(
                oracle.save(plain, Object.assign(new CiDollar(), { id: 'd1' }), {}, false, registry).casingInline
            ).toBeDefined();
            expect(oracle.patchOne(registry.fragment(CiNoCopy)).casingInline).toBeUndefined();
            // Postgres's write function lowers by the store's own <graph>_lowered: one form.
            expect(
                new PostgresBackend(new PostgresGraph()).save(account, object, {}, false, registry).casingInline
            ).toBeUndefined();
        });
    });

    describe('the lookup', () => {
        const filled = new Set(['email', 'display_name']);
        const render = (fn: (q: any) => any, target: TargetModel = account, copies: Set<string> = filled) =>
            new CypherBackend(NEO4J_GRAMMAR).renderQuery(loweredQuery(fn, target, copies), target);

        it('should compare eqIgnoreCase and containsIgnoreCase with the copy, the value lowercased by the store', () => {
            const rendered = render((q) => ({
                where: [q.email.eqIgnoreCase('Ada@X.com'), q.displayName.containsIgnoreCase('AD')]
            }));
            expect(rendered.where).toEqual(
                'n.`__drivine.lower.email` = toLower($_q0) AND n.`__drivine.lower.display_name` CONTAINS toLower($_q1)'
            );
            expect(rendered.bindings).toEqual({ _q0: 'Ada@X.com', _q1: 'AD' });
        });

        it('should rewrite within anyOf and not, and leave a property without a filled copy, or an empty value', () => {
            const rendered = render(
                (q) => ({
                    where: [anyOf(q.email.eqIgnoreCase('a'), q.name.eqIgnoreCase('b')), not(q.email.eqIgnoreCase(''))]
                }),
                account,
                new Set(['email'])
            );
            expect(rendered.where).toEqual(
                '(n.`__drivine.lower.email` = toLower($_q0) OR toLower(n.name) = toLower($_q1)) AND NOT (toLower(n.email) = toLower($_q2))'
            );
        });

        it("should rewrite a view's root and not a related node, which a load reads as the map it projects", () => {
            const rendered = render(
                (q) => ({ where: [q.account.email.eqIgnoreCase('A'), q.friends.email.eqIgnoreCase('B')] }),
                view
            );
            expect(rendered.where).toContain('n.`__drivine.lower.email` = toLower($_q0)');
            expect(rendered.where).toContain('WHERE toLower(_x0.email) = toLower($_q1)');
        });

        it('should leave the query as it is until the copies are filled in', () => {
            const fn = (q: any): any => ({ where: q.email.eqIgnoreCase('A') });
            expect(loweredQuery(fn, account, new Set())).toBe(fn);
            expect(render(fn, account, new Set()).where).toEqual('toLower(n.email) = toLower($_q0)');
            // The value is bound as given, and lowered by the store as the property is (#991).
            const unfilled = render((q: any) => ({ where: q.email.eqIgnoreCase('Ada@X.com') }), account, new Set());
            expect(unfilled.bindings).toEqual({ _q0: 'Ada@X.com' });
            const contains = render((q: any) => ({ where: q.email.containsIgnoreCase('ADA') }), account, new Set());
            expect(contains.where).toEqual('toLower(n.email) CONTAINS toLower($_q0)');
            expect(contains.bindings).toEqual({ _q0: 'ADA' });
        });

        it("should rewrite a patch's condition too", () => {
            const where = new CypherBackend(NEO4J_GRAMMAR).renderWhere(
                loweredWhere((q: any) => q.email.eqIgnoreCase('A'), account, filled),
                account
            );
            expect(where.where).toEqual('n.`__drivine.lower.email` = toLower($_q0)');
        });

        it("should lowercase the value in the store on Oracle and Postgres, and read Oracle's copy through its index", () => {
            const fn = (q: any): any => ({ where: q.email.eqIgnoreCase('A') });
            const oracle = new OracleBackend(new OracleGraph());
            // Oracle's is the module's fragment over the row `n_`: the copy compared with the value lowered, by the
            // graph's functions of casing (drivine-cypher-spec#919), which the statement notes for the connection.
            const plain = oracle.renderQuery(loweredQuery(fn, account, filled), account);
            expect(plain.where).toContain(`n_.props, '$."__drivine.lower.email"`);
            expect(plain.where).toContain('drivine_lower_short(');
            expect(plain.callsStoredCasing).toBe(true);
            expect(plain.where).not.toContain(`'$[*]?(@ == "CiAccount")'`);
            expect(plain.labelsTested).toEqual([]);
            // Through the labelled index over the copy, which the module's equality reads; each branch of its term, past
            // 4,000 bytes too, holds only for a node of the label, which the module says it implies, so the statement
            // tests the label no more (drivine-cypher-spec#373).
            const indexed = oracle.renderQuery(loweredQuery(fn, account, filled), account, [
                { label: 'CiAccount', properties: ['__drivine.lower.email'] }
            ]);
            expect(indexed.where).toContain(`CASE WHEN JSON_EXISTS(n_.labels, '$[*]?(@ == "CiAccount")') THEN`);
            expect(indexed.labelsTested).toEqual(['CiAccount']);
            // Postgres's is the module's fragment over the row `n_`: the copy compared, as JSON, with the value lowered.
            const postgres = new PostgresBackend(new PostgresGraph());
            // Lowered as compiled toLower() lowers it, Java's casing around Postgres's own lower (drivine-cypher-spec#953).
            const lowered = postgres.renderQuery(loweredQuery(fn, account, filled), account).where!;
            expect(lowered).toContain(`(n_.props -> '__drivine.lower.email') = to_jsonb(CASE WHEN `);
            expect(lowered).toContain(`THEN (SELECT lower(`);
        });

        it("should write Oracle's casing out where the session may not call the graph's functions of casing, and not note them", () => {
            // drivine-cypher-spec#919: the module's fragments compiled with casingStored false, as it holds them to their
            // terms before the functions; the same statement but for the lowering.
            const oracle = new OracleBackend(new OracleGraph());
            const names = casingFunctions('drivine');
            for (const fn of [
                (q: any): any => ({ where: q.email.eqIgnoreCase('Ann@X.com') }),
                (q: any): any => ({ where: q.email.containsIgnoreCase('NN@') })
            ]) {
                for (const copies of [filled, new Set<string>()]) {
                    const stored = oracle.renderQuery(loweredQuery(fn, account, copies), account);
                    expect(stored.callsStoredCasing).toBe(true);
                    expect(called(stored.where!, 'drivine').calls).toMatchObject({ casing: true });
                    const inline = oracle.renderQuery(loweredQuery(fn, account, copies), account, [], false);
                    expect(inline.callsStoredCasing).toBe(false);
                    expect(names.filter((it) => inline.where!.includes(`${it}(`))).toEqual([]);
                    expect(inline.where).toContain('LOWER(');
                    expect(inline.where).not.toContain('/*drivine:calls');
                    expect(inline.bindings).toEqual(stored.bindings);
                }
                const where = oracle.renderWhere(
                    loweredWhere((q: any) => fn(q).where, account, filled),
                    account,
                    false
                );
                expect(where.callsStoredCasing).toBe(false);
                expect(names.filter((it) => where.where.includes(`${it}(`))).toEqual([]);
            }
            // A lookup that calls none says so.
            expect(oracle.renderQuery((q: any) => ({ where: q.name.eq('Ann') }), account).callsStoredCasing).toBe(
                false
            );
        });
    });

    describe('the schema', () => {
        it("should make an item that ignores case over the copies, under its own name, as drivine4j's made() does", () => {
            const range = rangeIndex('Account', 'email', { ignoreCase: true });
            expect(itemName(range)).toEqual('Account_email_ci_range');
            expect(madeAs(range)).toEqual({
                kind: 'RANGE',
                label: 'Account',
                properties: ['__drivine.lower.email'],
                name: 'Account_email_ci_range'
            });
            expect(inventoryKey(range)).toEqual('RANGE_INDEX:Account:__drivine.lower.email:Account_email_ci_range');
            const unique = uniquenessConstraint('Account', 'email', { ignoreCase: true, nodeIdProperty: 'id' });
            expect(inventoryKey(unique)).toEqual(
                'UNIQUENESS_CONSTRAINT:Account:__drivine.lower.email:Account_email_ci_unique'
            );
            // Apart from an item over the property itself.
            expect(inventoryKey(rangeIndex('Account', 'email'))).toEqual(
                'RANGE_INDEX:Account:email:Account_email_range'
            );
            expect(madeAs(rangeIndex('Account', 'email'))).toEqual(rangeIndex('Account', 'email'));
        });

        it('should read ignoreCase from the decorators, over the stored names', () => {
            const items = SchemaCatalog.fromFragments(undefined, CiMember).items;
            // The indexes before the constraints, as drivine4j's catalog gives them (drivine-cypher-spec#135).
            expect(items).toEqual([
                rangeIndex('CiMember', 'handle_name', { ignoreCase: true }),
                // The @NodeId's own, which no item that ignores case serves.
                rangeIndex('CiMember', 'id'),
                uniquenessConstraint('CiMember', 'email', { ignoreCase: true, nodeIdProperty: 'id' })
            ]);
        });

        it('should refuse an item that ignores case over a field that keeps no copy', () => {
            @NodeFragment({ labels: ['CiUncopied'] })
            class CiUncopied {
                @NodeId() id: string;
                @Unique({ ignoreCase: true }) email?: string;
            }
            expect(() => SchemaCatalog.fromFragments(undefined, CiUncopied)).toThrow(
                /ignores case, and 'email' is not the property of a @CaseInsensitive field/
            );
        });

        it('should refuse on FalkorDB a constraint over a copy, before anything is filled in (FalkorDB#551)', async () => {
            const ran: string[] = [];
            const executor = recording(ran);
            const filled: string[] = [];
            const copies = {
                fillIn: async (label: string): Promise<void> => {
                    filled.push(label);
                    return Promise.resolve();
                }
            };
            const constraints = new ConstraintManager(planningOn('falkordb', executor, copies));
            await expect(
                constraints.ensure(uniquenessConstraint('Account', 'email', { ignoreCase: true }))
            ).rejects.toThrow(/FalkorDB cannot make the UNIQUENESS_CONSTRAINT Account_email_ci_unique/);
            expect(filled).toEqual([]);
            // The listings are read first, as drivine4j's plan reads them; nothing is made.
            expect(ran.filter((it) => !it.startsWith('CALL db.'))).toEqual([]);
        });

        it('should fill the copies in before it makes an index that ignores case, again where it is made anew', async () => {
            const ran: string[] = [];
            const executor = recording(ran);
            const fills: [string, string[], boolean][] = [];
            const copies = {
                fillIn: async (label: string, properties: string[], again: boolean): Promise<void> => {
                    fills.push([label, properties, again]);
                    return Promise.resolve();
                }
            };
            const indexes = new IndexManager(planningOn('neo4j', executor, copies));
            const result = await indexes.ensure(rangeIndex('Account', 'email', { ignoreCase: true }));
            expect(result.status).toEqual('CREATED');
            expect(result.spec).toEqual(rangeIndex('Account', 'email', { ignoreCase: true }));
            expect(fills).toEqual([['Account', ['email'], true]]);
            expect(ran.filter((it) => it.startsWith('CREATE'))).toEqual([
                'CREATE INDEX `Account_email_ci_range` IF NOT EXISTS FOR (n:`Account`) ON (n.`__drivine.lower.email`)'
            ]);
            await indexes.recreate(rangeIndex('Account', 'email', { ignoreCase: true }));
            expect(fills[1]).toEqual(['Account', ['email'], true]);
        });

        it('should refuse an item that ignores case where there is no store to fill the copies in through', async () => {
            const executor = recording([]);
            await expect(
                new IndexManager(planningOn('neo4j', executor)).ensure(
                    rangeIndex('Account', 'email', { ignoreCase: true })
                )
            ).rejects.toThrow(/ignores case, and this manager has no store to fill the lowercased copies in through/);
        });
    });

    describe('the record of copies filled in', () => {
        it('should write an entry as drivine4j does: the JSON array of label and property, only \\ and " escaped', () => {
            expect(loweredEntry('Account', 'email')).toEqual('["Account","email"]');
            expect(loweredEntry('A"c', 'e\\m')).toEqual('["A\\"c","e\\\\m"]');
            expect(CYPHER_LOWER_COPIES.entries([{ e: '["Account","email"]' }, 'not json', '["x"]'])).toEqual([
                { label: 'Account', property: 'email' }
            ]);
            // The graph engines' record holds no lowering, and every record counts.
            expect(CYPHER_LOWER_COPIES.stamped).toBeFalsy();
            expect(currentCopy(CYPHER_LOWER_COPIES, { label: 'Account', property: 'email' })).toBe(true);
        });

        it('should fill in batch by batch until one writes fewer, then record, and know it at once', async () => {
            const ran: [string, Record<string, any> | undefined][] = [];
            const written = [3, 3, 1];
            const run = async (statement: string, bindings?: Record<string, any>): Promise<any[]> => {
                ran.push([statement, bindings]);
                return Promise.resolve(statement.includes('RETURN count(n)') ? [{ count: written.shift() }] : []);
            };
            let resolved = 0;
            const resolve = async (): Promise<number> => Promise.resolve(resolved++);
            const catalog = new LowerCopyCatalog(run, CYPHER_LOWER_COPIES, resolve, 60_000, Date.now, 3);
            await catalog.fillIn('Account', ['email'], false);
            expect(ran.filter(([it]) => it.includes('LIMIT 3'))).toHaveLength(3);
            expect(resolved).toEqual(1);
            expect(ran[ran.length - 1][1]).toEqual({ entry: '["Account","email"]' });
            expect(await catalog.filledIn('Account', 'email')).toBe(true);
        });

        it('should read what another manager recorded once, then again in the background after maxAge', async () => {
            let now = 0;
            let entries = ['["Account","email"]'];
            let reads = 0;
            const run = async (): Promise<any[]> => {
                reads++;
                return Promise.resolve(entries.map((e) => ({ e })));
            };
            const none = async (): Promise<void> => Promise.resolve();
            const catalog = new LowerCopyCatalog(run, CYPHER_LOWER_COPIES, none, 1000, () => now);
            expect(await catalog.filled(['Account'], ['email', 'name'])).toEqual(new Set(['email']));
            expect(reads).toEqual(1);
            entries = ['["Account","email"]', '["Account","name"]'];
            expect(await catalog.filledIn('Account', 'name')).toBe(false);
            expect(reads).toEqual(1);
            now = 1000;
            // Read again in the background; meanwhile, what was read last.
            expect(await catalog.filledIn('Account', 'name')).toBe(false);
            await new Promise((resolve) => setImmediate(resolve));
            expect(await catalog.filledIn('Account', 'name')).toBe(true);
            expect(reads).toEqual(2);
        });

        it('should leave a property the store records as filled in alone, unless asked to fill it in again', async () => {
            const fills: string[] = [];
            const run = async (statement: string): Promise<any[]> => {
                if (statement === CYPHER_LOWER_COPIES.read) {
                    return Promise.resolve([{ e: '["Account","email"]' }]);
                }
                if (statement.includes('RETURN count(n)')) {
                    fills.push(statement.includes('__drivine.lower.email') ? 'email' : 'name');
                    return Promise.resolve([{ count: 0 }]);
                }
                return Promise.resolve([]);
            };
            const none = async (): Promise<void> => Promise.resolve();
            const catalog = new LowerCopyCatalog(run, CYPHER_LOWER_COPIES, none);
            await catalog.fillIn('Account', ['email', 'name'], false);
            expect(fills).toEqual(['name']);
            await catalog.fillIn('Account', ['email'], true);
            expect(fills).toEqual(['name', 'email']);
        });

        it('should count a property as not filled in where the record cannot be read, and keep what was read last', async () => {
            let now = 0;
            let failing = true;
            const run = async (): Promise<any[]> =>
                failing ? Promise.reject(new Error('unreadable')) : Promise.resolve([{ e: '["Account","email"]' }]);
            const none = async (): Promise<void> => Promise.resolve();
            const catalog = new LowerCopyCatalog(run, CYPHER_LOWER_COPIES, none, 1000, () => now);
            expect(await catalog.filledIn('Account', 'email')).toBe(false);
            failing = false;
            now = 1000;
            await catalog.filledIn('Account', 'email');
            await new Promise((resolve) => setImmediate(resolve));
            expect(await catalog.filledIn('Account', 'email')).toBe(true);
            failing = true;
            now = 2000;
            await catalog.filledIn('Account', 'email');
            await new Promise((resolve) => setImmediate(resolve));
            expect(await catalog.filledIn('Account', 'email')).toBe(true);
        });

        it("should have Oracle's fill read the property and its copy as CLOBs, so a text past 4,000 bytes has its copy too", () => {
            const copies = schemaGrammarFor(DatabaseType.ORACLE, new OracleGraph()).lowerCopies!;
            const fill = copies.fill('CiAccount', 'email', 10_000);
            // Lowered by the store's drivine_lower, never by Oracle's own LOWER (drivine-cypher-spec#953).
            expect(fill).toContain(
                `SET n.props = JSON_TRANSFORM(n.props, SET '$."__drivine.lower.email"' = drivine_lower(JSON_VALUE(n.props, '$.email' RETURNING CLOB)) REMOVE ON NULL)`
            );
            expect(fill).toContain(
                `AND DBMS_LOB.COMPARE(JSON_VALUE(n.props, '$."__drivine.lower.email"' RETURNING CLOB) || ' ', drivine_lower(JSON_VALUE(n.props, '$.email' RETURNING CLOB)) || ' ') <> 0`
            );
            expect(fill).toContain('AND ROWNUM <= 10000');
            expect(fill).not.toContain('LOWER(');
            // Written twice (drivine-cypher-spec#919): casingStored's form calls drivine_lower, the module's lowering, and
            // the form a session runs where it may not call the graph's functions of casing writes it out, as the module
            // writes it with the flag false; nothing else of the fill differs.
            const value = `JSON_VALUE(n.props, '$.email' RETURNING CLOB)`;
            expect(fill).toContain(oracleLowering('drivine', value, true));
            const inline = copies.fillCasingInline!('CiAccount', 'email', 10_000);
            expect(inline.graph).toEqual('drivine');
            expect(inline.text()).toEqual(
                fill.split(oracleLowering('drivine', value, true)).join(oracleLowering('drivine', value, false))
            );
            expect(inline.text()).not.toContain('drivine_lower');
            // Postgres's and SQLite's fills call no function of casing, and have one form.
            expect(
                schemaGrammarFor(DatabaseType.POSTGRES, new PostgresGraph()).lowerCopies!.fillCasingInline
            ).toBeUndefined();
        });

        it('should run the form of the fill the session may, given both, as the connection finds when it runs', async () => {
            const copies = schemaGrammarFor(DatabaseType.ORACLE, new OracleGraph()).lowerCopies!;
            const given: [string, any][] = [];
            const run = async (statement: string, _bindings?: Record<string, any>, inline?: any): Promise<any[]> => {
                given.push([statement, inline]);
                return Promise.resolve(statement === copies.read ? [] : [{ written: 0 }]);
            };
            await new LowerCopyCatalog(run, copies, async () => Promise.resolve()).fillIn('CiAccount', ['email'], true);
            const [fill, inline] = given[0];
            expect(fill).toEqual(copies.fill('CiAccount', 'email', 10_000));
            expect(inline.text()).toEqual(copies.fillCasingInline!('CiAccount', 'email', 10_000).text());
            // The record is one form.
            expect(given[1][1]).toBeUndefined();
        });

        it("should have each SQL store's fill read a $-named property where the node holds it, and name its copy for the user's name", () => {
            const fill = (type: DatabaseType, graph: any): string =>
                schemaGrammarFor(type, graph).lowerCopies!.fill('CiDollar', '$mail', 100);
            const oracle = fill(DatabaseType.ORACLE, new OracleGraph());
            expect(oracle).toContain(
                `SET '$."__drivine.lower.$mail"' = drivine_lower(JSON_VALUE(n.props, '$."$$mail"' RETURNING CLOB))`
            );
            expect(oracle).toContain(
                `DBMS_LOB.COMPARE(JSON_VALUE(n.props, '$."__drivine.lower.$mail"' RETURNING CLOB) || ' ', drivine_lower(JSON_VALUE(n.props, '$."$$mail"' RETURNING CLOB)) || ' ') <> 0`
            );
            // Lowered by the store's drivine_lower, compiled toLower()'s lowering, never Postgres's own lower (#953).
            const postgres = fill(DatabaseType.POSTGRES, new PostgresGraph());
            expect(postgres).toContain(
                `jsonb_build_object('__drivine.lower.$mail', drivine_lower(n.props ->> '$$mail'))`
            );
            expect(postgres).toContain(`IS DISTINCT FROM drivine_lower((m.props ->> '$$mail'))`);
            expect(postgres).not.toMatch(/[^_]lower\(/);
        });

        it('should fill a $-named property in again on a SQL store though recorded, to heal its copy, and not on a graph engine', async () => {
            const fills = async (statements: any, read: any[]): Promise<number> => {
                let count = 0;
                const run = async (statement: string): Promise<any[]> => {
                    if (statement === statements.read) {
                        return Promise.resolve(read);
                    }
                    if (
                        statement === statements.fill('CiDollar', '$mail', 3) ||
                        statement === statements.fill('CiDollar', 'email', 3)
                    ) {
                        count++;
                        return Promise.resolve([{ written: 0 }]);
                    }
                    return Promise.resolve([]);
                };
                const none = async (): Promise<void> => Promise.resolve();
                await new LowerCopyCatalog(run, statements, none, 60_000, Date.now, 3).fillIn(
                    'CiDollar',
                    ['$mail', 'email'],
                    false
                );
                return count;
            };
            const postgres = schemaGrammarFor(DatabaseType.POSTGRES, new PostgresGraph()).lowerCopies!;
            const recorded = [
                { label: 'CiDollar', properties: '["$mail"]', lowering: LOWERING },
                { label: 'CiDollar', properties: '["email"]', lowering: LOWERING }
            ];
            // A heal that writes nothing, as on every ensure after the first, is logged at verbose, not INFO.
            const info = jest.spyOn(DrivineLogger.prototype, 'log').mockImplementation(() => undefined);
            const verbose = jest.spyOn(DrivineLogger.prototype, 'verbose').mockImplementation(() => undefined);
            try {
                expect(await fills(postgres, recorded)).toEqual(1);
                expect(verbose).toHaveBeenCalledWith(expect.stringContaining('CiDollar.$mail on 0 node(s)'));
                expect(info).not.toHaveBeenCalledWith(expect.stringContaining('$mail'));
            } finally {
                info.mockRestore();
                verbose.mockRestore();
            }
            expect(
                await fills(CYPHER_LOWER_COPIES, [{ e: '["CiDollar","$mail"]' }, { e: '["CiDollar","email"]' }])
            ).toEqual(0);
            // The schema planner fills in only what the read leaves out: a $-named record is left out on a SQL store.
            const read = async (statements: any, rows: any[]): Promise<[string, string, string | null][]> =>
                new LowerCopyCatalog(
                    async () => Promise.resolve(rows),
                    statements,
                    async () => Promise.resolve()
                ).storedCopies();
            expect(await read(postgres, recorded)).toEqual([['CiDollar', 'email', LOWERING]]);
            expect(
                await read(CYPHER_LOWER_COPIES, [{ e: '["CiDollar","$mail"]' }, { e: '["CiDollar","email"]' }])
            ).toEqual([
                ['CiDollar', '$mail', null],
                ['CiDollar', 'email', null]
            ]);
        });

        it("should keep a SQL store's record in its catalog with the lowering its copies were filled in by, as drivine4j does", () => {
            // The module's LowerCopies.LOWERING, which host.yaml's drivine_lower case pins (see HostSpec).
            expect(LOWERING_STAMP).toEqual(`{"lowering":"${LOWERING}"}`);
            const oracle = schemaGrammarFor(DatabaseType.ORACLE, new OracleGraph()).lowerCopies!;
            expect(oracle.stamped).toBe(true);
            const merged = oracle.record('Account', 'email').statement;
            expect(merged).toContain(
                "USING (SELECT 'LOWER_COPY' AS kind, 'Account' AS label, '[\"email\"]' AS properties FROM dual) k"
            );
            expect(merged).toContain(`WHEN MATCHED THEN UPDATE SET c.details = '${LOWERING_STAMP}'`);
            expect(merged).toContain(`VALUES (k.kind, k.label, k.properties, NULL, NULL, '${LOWERING_STAMP}')`);
            expect(merged.indexOf('WHEN MATCHED')).toBeLessThan(merged.indexOf('WHEN NOT MATCHED'));
            expect(oracle.read).toEqual(
                `SELECT label AS "label", properties AS "properties", JSON_VALUE(details, '$.lowering') AS "lowering" ` +
                    "FROM drivine_schema WHERE kind = 'LOWER_COPY'"
            );
            const postgres = schemaGrammarFor(DatabaseType.POSTGRES, new PostgresGraph()).lowerCopies!;
            expect(postgres.stamped).toBe(true);
            expect(postgres.record('Account', 'email').statement).toEqual(
                'INSERT INTO drivine_schema (kind, label, properties, name, object_name, details) VALUES ' +
                    `('LOWER_COPY', 'Account', '["email"]', NULL, NULL, '${LOWERING_STAMP}') ` +
                    'ON CONFLICT (kind, label, properties) DO UPDATE SET details = excluded.details'
            );
            expect(postgres.read).toEqual(
                `SELECT label AS "label", properties AS "properties", details ->> 'lowering' AS "lowering" ` +
                    "FROM drivine_schema WHERE kind = 'LOWER_COPY'"
            );
            expect(
                postgres.entries([
                    { label: 'Account', properties: '["email"]', lowering: LOWERING },
                    { label: 'Old', properties: '["email"]', lowering: null },
                    { label: 'Other' }
                ])
            ).toEqual([
                { label: 'Account', property: 'email', lowering: LOWERING },
                { label: 'Old', property: 'email', lowering: null }
            ]);
            const sqlite = schemaGrammarFor(DatabaseType.SQLITE, new SqliteGraph()).lowerCopies!;
            expect(sqlite.stamped).toBe(true);
            expect(sqlite.record('Account', 'email').statement).toEqual(
                'INSERT INTO drivine_schema (kind, label, properties, name, object_name, details) VALUES ' +
                    `('LOWER_COPY', 'Account', '["email"]', NULL, NULL, json_object('lowering', '${LOWERING}')) ` +
                    'ON CONFLICT (kind, label, properties) DO UPDATE SET details = excluded.details'
            );
            expect(sqlite.read).toEqual(
                `SELECT label AS "label", properties AS "properties", json_extract(details, '$.lowering') AS "lowering" ` +
                    "FROM drivine_schema WHERE kind = 'LOWER_COPY'"
            );
        });

        /**
         * A record written before the stamp, `{}`, or by another lowering, was lowered otherwise: JavaScript's, an older
         * table's or the database's own `lower` (liberation-data/drivine-cypher-spec#960, #953). It counts as not filled
         * in, for a lookup, for the planner and for a fill, and the fill stamps it again.
         */
        it('should take a SQL record with no lowering or another as not filled in, leave it out of what the planner reads, and fill it in and stamp it again', async () => {
            for (const [type, graph] of [
                [DatabaseType.POSTGRES, new PostgresGraph()],
                [DatabaseType.ORACLE, new OracleGraph()],
                [DatabaseType.SQLITE, new SqliteGraph()]
            ] as const) {
                const statements: LowerCopyStatements = schemaGrammarFor(type, graph as any).lowerCopies!;
                const rows = [
                    { label: 'Stale', properties: '["email"]', lowering: '0123456789abcdef' },
                    { label: 'Unstamped', properties: '["email"]', lowering: null },
                    { label: 'Current', properties: '["email"]', lowering: LOWERING }
                ];
                const labels = ['Stale', 'Unstamped', 'Current'];
                const fills = new Map(labels.map((it) => [statements.fill(it, 'email', 10_000), it]));
                const records = new Map(labels.map((it) => [statements.record(it, 'email').statement, it]));
                const filled: string[] = [];
                const recorded: string[] = [];
                const run = async (statement: string): Promise<any[]> => {
                    if (statement === statements.read) {
                        return Promise.resolve(rows);
                    }
                    if (fills.has(statement)) {
                        filled.push(fills.get(statement)!);
                        return Promise.resolve([{ written: 0 }]);
                    }
                    if (records.has(statement)) {
                        recorded.push(records.get(statement)!);
                    }
                    return Promise.resolve([]);
                };
                const catalog = new LowerCopyCatalog(run, statements, async () => Promise.resolve());

                expect(await catalog.filledIn('Stale', 'email')).toBe(false);
                expect(await catalog.filledIn('Unstamped', 'email')).toBe(false);
                expect(await catalog.filledIn('Current', 'email')).toBe(true);
                expect(await catalog.storedCopies()).toEqual([['Current', 'email', LOWERING]]);
                expect(statements.entries(rows).map((it: RecordedCopy) => currentCopy(statements, it))).toEqual([
                    false,
                    false,
                    true
                ]);

                for (const label of labels) {
                    await catalog.fillIn(label, ['email'], false);
                }
                expect(filled).toEqual(['Stale', 'Unstamped']);
                expect(recorded).toEqual(['Stale', 'Unstamped']);
                // Recorded by this process with the current lowering, each is filled in now.
                expect(await catalog.filledIn('Stale', 'email')).toBe(true);
            }
        });
    });
});
