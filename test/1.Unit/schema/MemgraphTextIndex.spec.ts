import { fullTextIndex, MEMGRAPH_SCHEMA } from '@liberation-data/drivine';

/**
 * Memgraph's text index is named in its DDL: a name that needs quoting is quoted when the index is dropped as when it is
 * made, or Memgraph refuses the drop and the index can't be taken out (#976).
 */
describe("Memgraph's text index statements", () => {
    it('quote a name that needs quoting when the index is dropped, as when it is made', () => {
        const spec = fullTextIndex("It's \\label", 'body');
        const [created] = MEMGRAPH_SCHEMA.createFullText(spec);
        expect(created).toBe("CREATE TEXT INDEX `It's \\label_body_fulltext` ON :`It's \\label`(body)");
        expect(MEMGRAPH_SCHEMA.dropFullText(spec)).toEqual(["DROP TEXT INDEX `It's \\label_body_fulltext`"]);
    });

    it('quote a name read from the store that needs quoting, and leave a plain one as it is', () => {
        const spec = fullTextIndex('Article', 'body');
        expect(MEMGRAPH_SCHEMA.dropFullText(spec, 'old index')).toEqual(['DROP TEXT INDEX `old index`']);
        expect(MEMGRAPH_SCHEMA.dropFullText(spec, 'old`index')).toEqual(['DROP TEXT INDEX `old``index`']);
        expect(MEMGRAPH_SCHEMA.dropFullText(spec)).toEqual(['DROP TEXT INDEX Article_body_fulltext']);
    });
});
