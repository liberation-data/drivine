import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';
import { foundOf, linksTokenOf, lock, nodeTokenOf, onCreate, relink, restamp, unmark } from '@/backend/CypherStamps';
import { Stamps } from '@/model/Stamps';

/**
 * The spec's marker.yaml (test/cypher) `nodeStamps`: the stamp's form, what a save hands back, and the Cypher that marks a
 * stamp, as the shared module and drivine4j write them. This library keeps its own copy of each, as a save calls them for
 * every node, so each pin is run through that copy here, and a copy that drifts fails.
 */
const PINS = parse(fs.readFileSync(path.join(__dirname, '../../cypher/marker.yaml'), 'utf8')).nodeStamps;

describe("The spec's marker.yaml nodeStamps pins", () => {
    it('should all be read here, so a pin this library does not check fails', () => {
        expect(Object.keys(PINS).sort()).toEqual(
            ['clauses', 'handedBack', 'neverStamped', 'property', 'separator', 'stamps', 'token', 'tokens'].sort()
        );
    });

    it("should be the stamp's form", () => {
        expect(Stamps.PROPERTY).toEqual(PINS.property);
        expect(Stamps.TOKEN).toEqual(PINS.token);
        expect(Stamps.NEVER_STAMPED).toEqual(PINS.neverStamped);
        expect(Stamps.fresh()).toMatch(new RegExp(`^[0-9a-f]{${PINS.token}}${PINS.separator}[0-9a-f]{${PINS.token}}$`));
        // `tokens` pins the text of a token made from a 64-bit value; this library makes its tokens from random bytes,
        // so only their form, above, is its to keep.
    });

    // Each case is compared with what it was asked, so a failure names the pin.
    it('should take each stamp apart', () => {
        expect(PINS.stamps.length).toBeGreaterThan(0);
        for (const pin of PINS.stamps) {
            const stamp: string = pin.stamp;
            expect({
                stamp,
                nodeToken: Stamps.dataToken(stamp),
                linksToken: Stamps.linksToken(stamp) ?? null,
                withoutLinks: Stamps.withoutLinks(stamp)
            }).toEqual({ stamp, nodeToken: pin.nodeToken, linksToken: pin.linksToken, withoutLinks: pin.withoutLinks });
            // `twoTokens` and `hasNodeToken` are drivine4j's checks of a stamp in memory; this library checks a stored
            // stamp only in Cypher, by twoTokensOf, which `clauses` pins.
        }
    });

    it('should hand back what each pin says', () => {
        expect(PINS.handedBack.length).toBeGreaterThan(0);
        for (const { carried, found, now, handedBack } of PINS.handedBack) {
            expect({ carried, found, now, handedBack: Stamps.handedBack(carried ?? undefined, found, now) }).toEqual({
                carried,
                found,
                now,
                handedBack
            });
        }
    });

    it('should write each clause as pinned', () => {
        expect(PINS.clauses.length).toBeGreaterThan(0);
        for (const pin of PINS.clauses) {
            const written: Record<string, () => string> = {
                lock: () => lock(...pin.aliases),
                onCreate: () => onCreate(pin.alias),
                unmark: () => unmark(pin.alias),
                foundOf: () => foundOf(pin.alias),
                nodeTokenOf: () => nodeTokenOf(pin.alias),
                linksTokenOf: () => linksTokenOf(pin.alias),
                twoTokensOf: () => Stamps.twoTokensOf(pin.alias),
                restamp: () => restamp(pin.alias, pin.condition, pin.offered),
                relink: () => relink(pin.alias, pin.condition, pin.offered),
                setClause: () => Stamps.setClause(pin.alias),
                linksClause: () => Stamps.linksClause(pin.alias)
            };
            const write = written[pin.clause];
            expect({ ...pin, text: write ? write() : `no clause ${pin.clause}` }).toEqual(pin);
        }
    });
});
