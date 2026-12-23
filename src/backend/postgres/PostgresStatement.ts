import { FullTextCatchUp, GraphStatement } from '@/backend/GraphStatement';
import { QuerySpecification } from '@/query/QuerySpecification';

/**
 * A statement of the Postgres backend. Postgres gives a row as a record of its columns, which the plain SQL a
 * Postgres persistence manager runs reads as it is; the object manager reads a row of one column as that column's value,
 * as a record of one column is on the graph engines and on Oracle. So this statement's rows are read so.
 */
export class PostgresStatement extends GraphStatement {
    /** The statement, its rows read as a Postgres backend's are. */
    static of(statement: GraphStatement): PostgresStatement {
        return new PostgresStatement(statement.text, statement.bindings, undefined, statement.catchUp);
    }

    /**
     * @param idKey what the id given as `$id` is bound as: see keyingId. Unset, it is bound as it is given.
     * @param catchUp what a SQLite full-text search runs first, where it reads its FTS5 table (see FullTextCatchUp)
     */
    constructor(
        text: string,
        bindings: Record<string, any> = {},
        private readonly idKey?: (id: unknown) => string,
        catchUp?: FullTextCatchUp
    ) {
        super(text, bindings, undefined, catchUp);
    }

    spec<T>(more: Record<string, any> = {}): QuerySpecification<T> {
        const given = this.idKey && more.id != null ? { ...more, id: this.idKey(more.id) } : more;
        return super.spec<T>(given).map(columnValue);
    }

    /**
     * This statement, which finds a node by the id bound as `$id`, binding the id it is given as `key` writes it: the JSON
     * text the node holds its id as (see NodeIds), so a float id is found as it is held, not by the text the driver writes
     * the number as (`1e-7`), and a temporal id by its tag. A null id is bound as it is, and finds no node.
     */
    keyingId(key: (id: unknown) => string): PostgresStatement {
        return new PostgresStatement(this.text, this.bindings, key);
    }
}

/**
 * A row of one column as that column's value, as the graph engines and Oracle give a record of one column: Postgres
 * gives a row as a record of its columns.
 */
export function columnValue(row: any): any {
    const keys = row !== null && typeof row === 'object' ? Object.keys(row) : [];
    return keys.length === 1 ? row[keys[0]] : row;
}
