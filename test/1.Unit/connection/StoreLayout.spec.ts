import { ensuringRefused, missingStoreFunction, STORE_LAYOUT, STORE_LAYOUT_URL } from '@/connection/StoreLayout';
import { storeStatements } from '@/backend/StoreStatements';
import { DrivineError } from '@/DrivineError';

describe('missingStoreFunction', () => {
    it("links the page of the store layout the module's statements mark a graph with", () => {
        expect(STORE_LAYOUT_URL).toBe('https://drivine.org/store-layout/23/');
        expect(storeStatements('postgres', 'drivine').ddl).toContain(
            `COMMENT ON TABLE drivine_node IS '${STORE_LAYOUT}'`
        );
    });

    it("names the graph's list's text function, and what to do, where Postgres has no such function", () => {
        const e = Object.assign(new Error('function g_list_text(jsonb) does not exist'), { code: '42883' });
        const error = missingStoreFunction(e, 'g');
        expect(error).toBeInstanceOf(DrivineError);
        expect(error!.message).toBe(
            `The graph 'g' needs ensuring by a user with DDL rights: its function g_list_text, which toString() of a list ` +
                `calls, is missing (it came with the store layout drivine:17) - see ${STORE_LAYOUT_URL}`
        );
    });

    it("names the graph's text's float function, and the layout it came with, where Postgres has no such function", () => {
        const e = Object.assign(new Error('function g_to_float(text) does not exist'), { code: '42883' });
        expect(missingStoreFunction(e, 'g')!.message).toBe(
            `The graph 'g' needs ensuring by a user with DDL rights: its function g_to_float, which toFloat() of a text ` +
                `calls, is missing (it came with the store layout drivine:18) - see ${STORE_LAYOUT_URL}`
        );
    });

    it.each([
        ['function g_key_text(text) does not exist', 'g_key_text', 'toString() of a map'],
        ['function g_lower(text) does not exist', 'g_lower', 'toLower() of a text, or a lowercased copy']
    ])("names store layout drivine:23's functions where Postgres has none: %s", (message, name, calledBy) => {
        const e = Object.assign(new Error(message), { code: '42883' });
        expect(missingStoreFunction(e, 'g')!.message).toBe(
            `The graph 'g' needs ensuring by a user with DDL rights: its function ${name}, which ${calledBy} ` +
                `calls, is missing (it came with the store layout drivine:23) - see ${STORE_LAYOUT_URL}`
        );
    });

    it.each([
        ['G_LOWER_SHORT', 'g_lower_short', 'toLower() of a text, or a lowercased copy'],
        ['G_UPPER_SHORT', 'g_upper_short', 'toUpper() of a text'],
        ['G_LOWER', 'g_lower', 'toLower() of a text, or a lowercased copy'],
        ['G_UPPER', 'g_upper', 'toUpper() of a text'],
        ['G_KEY_TEXT', 'g_key_text', 'toString() of a map']
    ])("names Oracle's %s by its whole name, not a shorter one it holds", (oracleName, name, calledBy) => {
        const e = Object.assign(new Error(`ORA-06575: Package or function ${oracleName} is in an invalid state`), {
            errorNum: 6575
        });
        expect(missingStoreFunction(e, 'g')!.message).toContain(
            `its function ${name}, which ${calledBy} calls, is missing (it came with the store layout drivine:23)`
        );
    });

    it.each([904, 6575])('says so where Oracle has none, ORA-%s, whatever the case of its name', (errorNum) => {
        const e = Object.assign(new Error(`ORA-00904: "DRIVINE"."G_LIST_TEXT": invalid identifier`), { errorNum });
        expect(missingStoreFunction(e, 'g')!.message).toContain(
            `its function g_list_text, which toString() of a list calls, is missing`
        );
    });

    it("says so where a compiled write's PL/SQL block calls one Oracle has none of, ORA-06550", () => {
        const e = Object.assign(
            new Error(
                'ORA-06550: line 12, column 16:\nPL/SQL: ORA-00904: "G_LOWER_SHORT": invalid identifier\n' +
                    'ORA-06550: line 12, column 9:\nPL/SQL: SQL Statement ignored'
            ),
            { errorNum: 6550 }
        );
        expect(missingStoreFunction(e, 'g')!.message).toContain(
            `its function g_lower_short, which toLower() of a text, or a lowercased copy calls, is missing`
        );
        expect(
            missingStoreFunction(
                Object.assign(
                    new Error(
                        "ORA-06550: line 3, column 5:\nPLS-00306: wrong number or types of arguments in call to 'G_LOWER'"
                    ),
                    { errorNum: 6550 }
                ),
                'g'
            )
        ).toBeUndefined();
    });

    it('leaves any other failure as it is', () => {
        expect(
            missingStoreFunction(
                Object.assign(new Error('function g_other(jsonb) does not exist'), { code: '42883' }),
                'g'
            )
        ).toBeUndefined();
        expect(
            missingStoreFunction(Object.assign(new Error('g_list_text: division by zero'), { code: '22012' }), 'g')
        ).toBeUndefined();
        expect(missingStoreFunction(Object.assign(new Error('G_LIST_TEXT'), { errorNum: 3113 }), 'g')).toBeUndefined();
        expect(missingStoreFunction(new Error('function h_list_text(jsonb) does not exist'), 'g')).toBeUndefined();
        expect(
            missingStoreFunction(
                Object.assign(new Error('function h_to_float(text) does not exist'), { code: '42883' }),
                'g'
            )
        ).toBeUndefined();
    });
});

describe('ensuringRefused', () => {
    it('says what to do where Postgres refuses the ensuring block for want of privilege', () => {
        const e = Object.assign(new Error('permission denied for schema public'), { code: '42501' });
        expect(ensuringRefused(e, 'Postgres', 'g')!.message).toBe(
            `The Postgres graph 'g' is of an earlier version of Drivine's store, which this user may not bring up to date ` +
                `(permission denied for schema public): it needs ensuring by a user with DDL rights - see ${STORE_LAYOUT_URL}`
        );
    });

    it('leaves any other failure as it is', () => {
        expect(
            ensuringRefused(Object.assign(new Error('deadlock'), { code: '40P01' }), 'Postgres', 'g')
        ).toBeUndefined();
    });
});
