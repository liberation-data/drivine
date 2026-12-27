import { Statement, toPlatformDefault } from '@/query/Statement';
import { assert } from '@/utils/Assert';
import { ResultPostProcessor } from '@/mapper/ResultPostProcessor';
import { MapPostProcessor } from '@/mapper/MapPostProcessor';
import { TransformPostProcessor } from '@/mapper/TransformPostProcessor';
import { FilterPostProcessor } from '@/mapper/FilterPostProcessor';
import { QueryLanguage } from '@/query/QueryLanguage';
import type { CasingInline, SearchCatchUp, StoredFunctionCalls } from '@/backend/GraphStatement';

/** The count, if it is a whole number of at least 0: a value from a request, say, would otherwise be written as text. */
function wholeNumber(count: number | undefined, what: string): number | undefined {
    assert(
        count === undefined || (Number.isInteger(count) && count >= 0),
        `${what} must be a whole number of at least 0, not ${String(count)}.`
    );
    return count;
}

export type ClassType<T = any> = new (...args: any[]) => T;

/** A class, abstract or not: what the object manager takes to name a mapped class. */
export type ClassRef<T = any> = abstract new (...args: any[]) => T;

export class QuerySpecification<T> {
    statement: Statement;
    parameters: any[];
    postProcessors: ResultPostProcessor[];
    _skip?: number;
    _limit?: number;
    /**
     * Whether the statement's JSON is read with each whole number past 2^53 a `bigint` of its digits (see
     * parseExactIntegers), as the object manager's own statements are on Postgres (liberation-data/drivine#741). A
     * statement of a user's own is read as before.
     */
    _exactIntegers = false;
    /**
     * The stored functions of an Oracle graph the statement calls, where the object manager wrote it and the shared
     * module's fragments in it call any: the connection makes sure its session may call them first (see OracleConnection).
     */
    _storedFunctions?: StoredFunctionCalls;
    /**
     * Where the object manager wrote a SQLite search that reads an index's side table, a full-text index's FTS5 table or a
     * vector index's packed embeddings, what brings the table up to date before it runs: the connection's `query` runs it
     * (see SqliteConnection).
     */
    _searchCatchUp?: SearchCatchUp;
    /**
     * Where the object manager wrote an Oracle statement that calls the graph's functions of casing a second time, with
     * the casing written out: the connection runs that where its session may not call them (see OracleConnection).
     */
    _casingInline?: CasingInline;

    static withStatement<T>(statement?: string | Statement): QuerySpecification<T> {
        return new QuerySpecification<T>(statement);
    }

    constructor(statement?: string | Statement) {
        this.parameters = [];
        this.postProcessors = [];
        if (statement) {
            this.withStatement(statement);
        }
    }

    withStatement(statement: string | Statement): this {
        if (typeof statement === 'string') {
            this.statement = <Statement>{ text: statement, language: 'PLATFORM_DEFAULT' };
        } else {
            assert(statement.text, 'statement text is required');
            assert(statement.language, 'statement language is require');
            this.statement = statement;
        }
        return this;
    }

    /**
     * Bind parameters to the query.
     * @param parameters. If parameters are an array, index parameters are assumed. If an object, then named params.
     * If undefined or empty, does nothing.
     */
    bind(parameters?: any[] | any): this {
        if (parameters) {
            this.parameters = parameters;
        }
        return this;
    }

    addPostProcessors(...postProcessors: ResultPostProcessor[]): this {
        postProcessors.forEach((processor) => {
            this.postProcessors.push(processor);
        });
        return this;
    }

    map(mapper: (result: any) => T): this {
        this.postProcessors.push(new MapPostProcessor(mapper));
        return this;
    }

    transform(type: ClassType<T>): this {
        this.postProcessors.push(new TransformPostProcessor(type));
        return this;
    }

    filter(filter: (results: any) => boolean): this {
        this.postProcessors.push(new FilterPostProcessor(filter));
        return this;
    }

    /** Skips the first results. It is written into the statement, so it must be a whole number of at least 0. */
    skip(results: number | undefined): this {
        this._skip = wholeNumber(results, 'skip');
        return this;
    }

    /** Returns at most this many results. It is written into the statement, so it must be a whole number of at least 0. */
    limit(results: number | undefined): this {
        this._limit = wholeNumber(results, 'limit');
        return this;
    }

    /**
     * Returns a frozen copy, replacing 'PLATFORM_DEFAULT' on the statement's query language to the specified one.
     * @param language
     */
    finalizedCopy(language: QueryLanguage): QuerySpecification<T> {
        const copy = new QuerySpecification<T>()
            .withStatement(toPlatformDefault(language, this.statement))
            .skip(this._skip)
            .limit(this._limit)
            .bind(this.parameters)
            .addPostProcessors(...this.postProcessors);
        copy._exactIntegers = this._exactIntegers;
        copy._storedFunctions = this._storedFunctions;
        copy._searchCatchUp = this._searchCatchUp;
        copy._casingInline = this._casingInline;
        return Object.freeze(copy);
    }

    /**
     * A frozen copy of this, a finalized specification, that runs its {@link _casingInline} form: the statement as written
     * for a session that may not call the graph's functions of casing.
     */
    casingWrittenOut(): QuerySpecification<T> {
        const copy = new QuerySpecification<T>()
            .withStatement({ ...this.statement, text: this._casingInline!.text() })
            .skip(this._skip)
            .limit(this._limit)
            .bind(this.parameters)
            .addPostProcessors(...this.postProcessors);
        copy._exactIntegers = this._exactIntegers;
        copy._storedFunctions = this._storedFunctions;
        copy._searchCatchUp = this._searchCatchUp;
        return Object.freeze(copy);
    }

    /** Has the statement's JSON read with its whole numbers past 2^53 as bigints: see {@link _exactIntegers}. */
    exactIntegers(): this {
        this._exactIntegers = true;
        return this;
    }

    /** Says which stored functions of an Oracle graph the statement calls: see {@link _storedFunctions}. */
    callsStoredFunctions(calls: StoredFunctionCalls): this {
        this._storedFunctions = calls;
        return this;
    }

    /** Has an Oracle connection run `inline` where its session may not call the graph's functions of casing. */
    writesCasingOutAs(inline: CasingInline): this {
        this._casingInline = inline;
        return this;
    }

    /** Has a SQLite connection catch the search's side table up before it runs: see {@link _searchCatchUp}. */
    catchesUp(catchUp: SearchCatchUp): this {
        this._searchCatchUp = catchUp;
        return this;
    }
}
