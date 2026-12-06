import { ensuringRefused, missingListText, STORE_LAYOUT_URL } from '@/connection/StoreLayout';
import { DrivineError } from '@/DrivineError';

describe('missingListText', () => {
    const says = `needs ensuring by a user with DDL rights - see ${STORE_LAYOUT_URL}`;

    it("names the graph's list's text function, and what to do, where Postgres has no such function", () => {
        const e = Object.assign(new Error('function g_list_text(jsonb) does not exist'), { code: '42883' });
        const error = missingListText(e, 'Postgres', 'g');
        expect(error).toBeInstanceOf(DrivineError);
        expect(error!.message).toBe(
            `The Postgres graph 'g' has no function g_list_text, which toString() of a list calls: the store was made by ` +
                `an earlier version of Drivine, and ${says}`
        );
    });

    it.each([904, 6575])('says so where Oracle has none, ORA-%s, whatever the case of its name', (errorNum) => {
        const e = Object.assign(new Error(`ORA-00904: "DRIVINE"."G_LIST_TEXT": invalid identifier`), { errorNum });
        expect(missingListText(e, 'Oracle', 'g')!.message).toContain(
            `The Oracle graph 'g' has no function g_list_text`
        );
    });

    it('leaves any other failure as it is', () => {
        expect(
            missingListText(
                Object.assign(new Error('function g_other(jsonb) does not exist'), { code: '42883' }),
                'Postgres',
                'g'
            )
        ).toBeUndefined();
        expect(
            missingListText(
                Object.assign(new Error('g_list_text: division by zero'), { code: '22012' }),
                'Postgres',
                'g'
            )
        ).toBeUndefined();
        expect(
            missingListText(Object.assign(new Error('G_LIST_TEXT'), { errorNum: 3113 }), 'Oracle', 'g')
        ).toBeUndefined();
        expect(
            missingListText(new Error('function h_list_text(jsonb) does not exist'), 'Postgres', 'g')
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
